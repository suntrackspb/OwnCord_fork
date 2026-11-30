//! ScreenCaptureKit objects are owned by the webview resource table. The UI
//! receives list indices, never native pointers or a global current capture.
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::{ffi::c_void, ptr::NonNull};
use tauri::{Manager, Resource, Webview};

unsafe extern "C" {
    fn oc_screen_list(error: *mut i32) -> *mut c_void;
    fn oc_screen_rows(list: *mut c_void) -> *mut c_void;
    fn oc_screen_audio_available() -> bool;
    fn oc_screen_preview(list: *mut c_void, index: usize) -> *mut c_void;
    fn oc_screen_open(
        list: *mut c_void,
        index: usize,
        w: u32,
        h: u32,
        fps: u32,
        audio: bool,
        error: *mut i32,
    ) -> *mut c_void;
    fn oc_screen_packet(stream: *mut c_void, w: u32, h: u32, fps: u32) -> *mut c_void;
    fn oc_screen_stop(stream: *mut c_void);
    fn oc_screen_bytes(data: *mut c_void, len: *mut usize) -> *const u8;
    fn oc_screen_release(obj: *mut c_void);
}

struct Object(NonNull<c_void>);
// SAFETY: lists and NSData are immutable. The SCStream wrapper synchronizes
// its callback state and serializes packet readers. ARC releases on any thread.
unsafe impl Send for Object {}
unsafe impl Sync for Object {}
impl Object {
    fn owned(ptr: *mut c_void) -> Result<Self, &'static str> {
        NonNull::new(ptr).map(Self).ok_or("gone")
    }
    fn ptr(&self) -> *mut c_void {
        self.0.as_ptr()
    }
}
impl Drop for Object {
    fn drop(&mut self) {
        unsafe { oc_screen_release(self.ptr()) };
    }
}
struct Sources(Object);
impl Resource for Sources {}
struct Stream(Object);
impl Resource for Stream {}
impl Drop for Stream {
    fn drop(&mut self) {
        unsafe { oc_screen_stop(self.0.ptr()) };
    }
}

fn bytes(ptr: *mut c_void) -> Result<Vec<u8>, &'static str> {
    let data = Object::owned(ptr)?;
    let mut len = 0;
    let ptr = unsafe { oc_screen_bytes(data.ptr(), &mut len) };
    if len == 0 {
        return Ok(Vec::new());
    }
    // SAFETY: NSData owns len contiguous bytes until data drops below.
    Ok(unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec())
}
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, &'static str> + Send + 'static,
) -> Result<T, &'static str> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "internal")?
}
fn error(code: i32) -> &'static str {
    match code {
        1 => "permission",
        2 => "unsupported",
        3 => "gone",
        _ => "capture",
    }
}
#[derive(Serialize)]
pub struct List {
    rid: u32,
    sources: serde_json::Value,
    format: &'static str,
    audio: bool,
}
#[derive(Deserialize)]
pub struct Size {
    width: u32,
    height: u32,
    fps: u32,
}

#[tauri::command]
pub async fn desktop_screen_list(webview: Webview) -> Result<List, &'static str> {
    if webview.label() != "main" {
        return Err("unavailable");
    }
    blocking(move || {
        let mut code = 0;
        let list = Object::owned(unsafe { oc_screen_list(&mut code) }).map_err(|_| error(code))?;
        let rows = bytes(unsafe { oc_screen_rows(list.ptr()) })?;
        let sources = serde_json::from_slice(&rows).map_err(|_| "internal")?;
        let rid = webview.resources_table().add(Sources(list));
        Ok(List {
            rid,
            sources,
            format: "jpeg-pcm",
            audio: unsafe { oc_screen_audio_available() },
        })
    })
    .await
}
#[tauri::command]
pub async fn desktop_screen_preview(
    webview: Webview,
    list: u32,
    index: usize,
) -> Result<String, &'static str> {
    let list = webview
        .resources_table()
        .get::<Sources>(list)
        .map_err(|_| "gone")?;
    blocking(move || {
        let png = bytes(unsafe { oc_screen_preview(list.0.ptr(), index) })?;
        Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(png)
        ))
    })
    .await
}
#[tauri::command]
pub async fn desktop_screen_open(
    webview: Webview,
    list: u32,
    index: usize,
    size: Size,
    audio: bool,
) -> Result<u32, &'static str> {
    let list = webview
        .resources_table()
        .get::<Sources>(list)
        .map_err(|_| "gone")?;
    blocking(move || {
        let mut code = 0;
        let ptr = unsafe {
            oc_screen_open(
                list.0.ptr(),
                index,
                size.width,
                size.height,
                size.fps,
                audio,
                &mut code,
            )
        };
        let stream = Object::owned(ptr).map_err(|_| error(code))?;
        Ok(webview.resources_table().add(Stream(stream)))
    })
    .await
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
    blocking(move || {
        bytes(unsafe { oc_screen_packet(stream.0.ptr(), width, height, fps) })
            .map(tauri::ipc::Response::new)
    })
    .await
}
