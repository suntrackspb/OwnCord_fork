use super::sources::Source;
use std::sync::{
    mpsc::{sync_channel, Receiver},
    Arc,
};
use std::time::{Duration, Instant};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::{
    Capture::{Direct3D11CaptureFramePool, GraphicsCaptureSession},
    DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    SizeInt32,
};
use windows::Win32::{
    Foundation::HMODULE,
    Graphics::{Direct3D::D3D_DRIVER_TYPE_HARDWARE, Direct3D11::*, Dxgi::IDXGIDevice},
    System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    },
};
use windows_core::Interface;

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;

pub struct Capture {
    source: Arc<Source>,
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    runtime_device: IDirect3DDevice,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    arrived: Receiver<()>,
    token: i64,
    size: SizeInt32,
    staging: Option<ID3D11Texture2D>,
    last_read: Option<Instant>,
}

impl Capture {
    pub fn open(source: Arc<Source>) -> Result<Self, &'static str> {
        if source.closed() {
            return Err("gone");
        }
        let (mut device, mut context) = (None, None);
        // SAFETY: the API initializes the two output interfaces; the runtime
        // device shares this D3D device with the free-threaded capture pool.
        let (device, context, runtime_device) = unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&raw mut device),
                None,
                Some(&raw mut context),
            )
            .map_err(|_| "device")?;
            let device = device.ok_or("device")?;
            let dxgi: IDXGIDevice = device.cast().map_err(|_| "device")?;
            let runtime: IDirect3DDevice = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)
                .and_then(|v| v.cast())
                .map_err(|_| "device")?;
            (device, context.ok_or("device")?, runtime)
        };
        let size = source.item.Size().map_err(|_| "gone")?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err("gone");
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&runtime_device, FORMAT, 1, size)
            .map_err(|_| "device")?;
        let session = pool
            .CreateCaptureSession(&source.item)
            .map_err(|_| "gone")?;
        let (wake, arrived) = sync_channel(1);
        let token = pool
            .FrameArrived(&TypedEventHandler::new(move |_, _| {
                let _ = wake.try_send(());
                Ok(())
            }))
            .map_err(|_| "device")?;
        let capture = Self {
            source,
            device,
            context,
            runtime_device,
            pool,
            session,
            arrived,
            token,
            size,
            staging: None,
            last_read: None,
        };
        capture.session.StartCapture().map_err(|_| {
            if capture.source.closed() {
                "gone"
            } else {
                "capture"
            }
        })?;
        Ok(capture)
    }

    // At most one read is outstanding. An unchanged desktop may have no new
    // frame; wake periodically so a stopped JS track can release the resource.
    pub fn read(
        &mut self,
        width: u32,
        height: u32,
        fps: u32,
        wait: Duration,
    ) -> Result<Vec<u8>, &'static str> {
        if self.source.closed() {
            return Err("gone");
        }
        if let Some(last) = self.last_read {
            std::thread::sleep(
                Duration::from_secs_f64(1.0 / f64::from(fps.clamp(1, 120)))
                    .saturating_sub(last.elapsed()),
            );
        }
        if self.arrived.recv_timeout(wait).is_err() {
            return if self.source.closed() {
                Err("gone")
            } else {
                Ok(Vec::new())
            };
        }
        let frame = match self.pool.TryGetNextFrame() {
            Ok(frame) => frame,
            Err(_) if self.source.closed() => return Err("gone"),
            // A notification queued before pool recreation can have no frame.
            Err(e) if e.code() == windows::Win32::Foundation::E_POINTER => return Ok(Vec::new()),
            Err(_) => return Err("capture"),
        };
        let acquired = Instant::now();
        let size = frame.ContentSize().map_err(|_| "capture")?;
        if size.Width <= 0 || size.Height <= 0 {
            return Ok(Vec::new());
        }
        if size != self.size {
            drop(frame);
            self.pool
                .Recreate(&self.runtime_device, FORMAT, 1, size)
                .map_err(|_| "capture")?;
            self.size = size;
            self.staging = None;
            return Ok(Vec::new());
        }
        let access: IDirect3DDxgiInterfaceAccess = frame
            .Surface()
            .and_then(|s| s.cast())
            .map_err(|_| "capture")?;
        // SAFETY: the surface and our staging texture belong to the same
        // device. Map is held only while copying initialized BGRA rows.
        let data = unsafe {
            let texture: ID3D11Texture2D = access.GetInterface().map_err(|_| "capture")?;
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            texture.GetDesc(&raw mut desc);
            let (w, h) = (size.Width as u32, size.Height as u32);
            if w > desc.Width || h > desc.Height || u64::from(w) * u64::from(h) > 64 * 1024 * 1024 {
                return Err("size");
            }
            if self.staging.is_none() {
                desc.Usage = D3D11_USAGE_STAGING;
                desc.BindFlags = 0;
                desc.MiscFlags = 0;
                desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
                self.device
                    .CreateTexture2D(&raw const desc, None, Some(&raw mut self.staging))
                    .map_err(|_| "device")?;
            }
            let staging = self.staging.as_ref().ok_or("device")?;
            self.context.CopyResource(staging, &texture);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&raw mut mapped))
                .map_err(|_| "capture")?;
            let pitch = mapped.RowPitch as usize;
            let pixels = std::slice::from_raw_parts(mapped.pData.cast::<u8>(), pitch * h as usize);
            let result = pack(pixels, pitch, w, h, width, height);
            self.context.Unmap(staging, 0);
            result
        };
        self.last_read = Some(acquired);
        Ok(data)
    }
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.pool.RemoveFrameArrived(self.token);
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

// Little-endian width and height followed by tightly packed BGRA pixels.
fn pack(src: &[u8], pitch: usize, w: u32, h: u32, max_w: u32, max_h: u32) -> Vec<u8> {
    let scale = if max_w == 0 || max_h == 0 {
        1.0
    } else {
        (f64::from(max_w) / f64::from(w))
            .min(f64::from(max_h) / f64::from(h))
            .min(1.0)
    };
    let width = ((f64::from(w) * scale) as u32).max(1);
    let height = ((f64::from(h) * scale) as u32).max(1);
    let mut out = Vec::with_capacity(8 + width as usize * height as usize * 4);
    out.extend(width.to_le_bytes());
    out.extend(height.to_le_bytes());
    for y in 0..height {
        let row = (u64::from(y) * u64::from(h) / u64::from(height)) as usize * pitch;
        if width == w {
            out.extend_from_slice(&src[row..row + w as usize * 4]);
        } else {
            for x in 0..width {
                let offset = row + (u64::from(x) * u64::from(w) / u64::from(width)) as usize * 4;
                out.extend_from_slice(&src[offset..offset + 4]);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preview_preserves_aspect_ratio_and_omits_texture_padding() {
        let row = [
            1u8, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 99, 99, 99, 99,
        ];
        let pixels = [row, row].concat();
        assert_eq!(
            pack(&pixels, 20, 4, 2, 2, 2),
            [2, 0, 0, 0, 1, 0, 0, 0, 1, 2, 3, 4, 9, 10, 11, 12]
        );
        assert_eq!(
            &pack(&pixels, 20, 4, 2, 0, 0)[8..],
            [row[..16].to_vec(), row[..16].to_vec()].concat()
        );
    }
}
