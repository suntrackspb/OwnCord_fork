//! The picker and the running share retain the exact Windows Graphics Capture
//! item. A closed window can never resolve to a different window with a reused HWND.
mod frames;
mod preview;
mod sources;
#[cfg(test)]
mod tests;

use base64::Engine;
use frames::Capture;
use serde::Serialize;
use sources::Source;
use std::sync::{mpsc, Arc};
use std::time::Duration;
use tauri::{Manager, Resource, Webview};
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

struct Sources(Vec<Arc<Source>>);
impl Resource for Sources {}
struct FrameRequest {
    width: u32,
    height: u32,
    fps: u32,
    reply: tokio::sync::oneshot::Sender<Result<Vec<u8>, &'static str>>,
}
struct Stream(mpsc::SyncSender<FrameRequest>);
impl Resource for Stream {}

#[derive(Serialize)]
pub struct Row {
    id: String,
    kind: &'static str,
    title: String,
    thumbnail: Option<String>,
    #[serde(rename = "audioLabel")]
    audio_label: String,
}

#[derive(Serialize)]
pub struct List {
    rid: u32,
    sources: Vec<Row>,
    audio: bool,
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    tauri::async_runtime::spawn_blocking(move || {
        // SAFETY: the pool thread enters the MTA for this call and balances
        // successful initializations on the same thread.
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| "device")?;
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) {
                // SAFETY: balances the successful RoInitialize above.
                unsafe { RoUninitialize() };
            }
        }
        let _apartment = Apartment;
        f()
    })
    .await
    .map_err(|_| "internal")?
}

#[tauri::command]
pub async fn desktop_screen_list(webview: Webview) -> Result<List, &'static str> {
    if webview.label() != "main" {
        return Err("unavailable");
    }
    blocking(move || {
        let items = sources::enumerate().map_err(|_| "unavailable")?;
        let sources = items
            .iter()
            .enumerate()
            .map(|(index, source)| Row {
                id: index.to_string(),
                kind: source.kind,
                title: source
                    .item
                    .DisplayName()
                    .map(|s| s.to_string_lossy())
                    .unwrap_or_default(),
                audio_label: source.audio_label.clone(),
                thumbnail: None,
            })
            .collect();
        let rid = webview.resources_table().add(Sources(items));
        Ok(List {
            rid,
            sources,
            audio: crate::windows_app_audio::app_audio_available(),
        })
    })
    .await
}

fn selected(webview: &Webview, list: u32, index: usize) -> Result<Arc<Source>, &'static str> {
    let items = webview
        .resources_table()
        .get::<Sources>(list)
        .map_err(|_| "gone")?;
    items.0.get(index).cloned().ok_or("gone")
}

#[tauri::command]
pub async fn desktop_screen_preview(
    webview: Webview,
    list: u32,
    index: usize,
) -> Result<String, &'static str> {
    let source = selected(&webview, list, index)?;
    // PrintWindow can wait on another app's UI thread. Bound outstanding jobs
    // and let a slow app yield the preview queue to the next visible card.
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let permit = SLOTS.try_acquire().map_err(|_| "busy")?;
    let task = blocking(move || {
        let _permit = permit;
        let (width, height, rgb) = preview::snapshot(&source)?;
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .map_err(|_| "image")?
            .write_image_data(&rgb)
            .map_err(|_| "image")?;
        Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    });
    tokio::time::timeout(Duration::from_millis(650), task)
        .await
        .map_err(|_| "busy")?
}

#[tauri::command]
pub async fn desktop_screen_open(
    webview: Webview,
    list: u32,
    index: usize,
) -> Result<u32, &'static str> {
    let source = selected(&webview, list, index)?;
    let (requests, reader) = mpsc::sync_channel::<FrameRequest>(1);
    let (ready, opened) = tokio::sync::oneshot::channel();
    tauri::async_runtime::spawn(blocking(move || {
        let mut capture = match Capture::open(source) {
            Ok(capture) => capture,
            Err(e) => {
                let _ = ready.send(Err(e));
                return Ok(());
            }
        };
        if ready.send(Ok(())).is_err() {
            return Ok(());
        }
        // Keep D3D and the WGC session on a single MTA thread. Closing the
        // resource disconnects the receiver. A renderer reload or crash
        // that omits close also stops capture when its frame pulls cease.
        while let Ok(request) = reader.recv_timeout(Duration::from_secs(10)) {
            let result = capture.read(
                request.width,
                request.height,
                request.fps,
                Duration::from_millis(250),
            );
            let ended = result.is_err();
            if request.reply.send(result).is_err() || ended {
                break;
            }
        }
        Ok(())
    }));
    opened.await.map_err(|_| "device")??;
    Ok(webview.resources_table().add(Stream(requests)))
}

#[tauri::command]
pub async fn desktop_screen_frame(
    webview: Webview,
    rid: u32,
    width: u32,
    height: u32,
    fps: u32,
) -> Result<tauri::ipc::Response, &'static str> {
    let stream = webview
        .resources_table()
        .get::<Stream>(rid)
        .map_err(|_| "gone")?;
    let (reply, frame) = tokio::sync::oneshot::channel();
    stream
        .0
        .try_send(FrameRequest {
            width,
            height,
            fps,
            reply,
        })
        .map_err(|_| "gone")?;
    Ok(tauri::ipc::Response::new(frame.await.map_err(|_| "gone")??))
}
