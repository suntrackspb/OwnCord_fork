//! Picker thumbnails. Only Go Live opens Windows Graphics Capture.
use super::sources::Source;
use std::{mem::size_of, ptr};
use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::Gdi::*,
    Storage::Xps::PrintWindow,
    UI::WindowsAndMessaging::{GetWindowDisplayAffinity, GetWindowRect, IsHungAppWindow, IsIconic},
};

struct DesktopDc(HDC);
impl Drop for DesktopDc {
    fn drop(&mut self) {
        unsafe { ReleaseDC(ptr::null_mut(), self.0) };
    }
}

struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
}

impl Surface {
    fn new(parent: HDC, width: i32, height: i32) -> Result<Self, &'static str> {
        // SAFETY: parent is live throughout. Drop restores the original bitmap.
        unsafe {
            let dc = CreateCompatibleDC(parent);
            if dc.is_null() {
                return Err("device");
            }
            let bitmap = CreateCompatibleBitmap(parent, width, height);
            if bitmap.is_null() {
                DeleteDC(dc);
                return Err("device");
            }
            let previous = SelectObject(dc, bitmap);
            if previous.is_null() {
                DeleteObject(bitmap);
                DeleteDC(dc);
                return Err("device");
            }
            Ok(Self {
                dc,
                bitmap,
                previous,
            })
        }
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            DeleteObject(self.bitmap);
            DeleteDC(self.dc);
        }
    }
}

pub(super) fn snapshot(source: &Source) -> Result<(u32, u32, Vec<u8>), &'static str> {
    if source.closed() {
        return Err("gone");
    }
    // SAFETY: these handles come only from the picker enumeration. All DCs and
    // bitmaps are thread-local. Never substitute desktop pixels for a window.
    unsafe {
        let dc = DesktopDc(GetDC(ptr::null_mut()));
        if dc.0.is_null() {
            return Err("device");
        }
        let mut rect = RECT::default();
        let window = source.kind == "window";
        let hwnd = source.handle as HWND;
        if window {
            let mut affinity = 0;
            if (GetWindowDisplayAffinity(hwnd, &mut affinity) != 0 && affinity != 0)
                || IsHungAppWindow(hwnd) != 0
                || IsIconic(hwnd) != 0
                || GetWindowRect(hwnd, &mut rect) == 0
            {
                return Err("empty");
            }
        } else {
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            if GetMonitorInfoW(source.handle as HMONITOR, &mut info) == 0 {
                return Err("gone");
            }
            rect = info.rcMonitor;
        }
        let w = rect.right.saturating_sub(rect.left);
        let h = rect.bottom.saturating_sub(rect.top);
        if w <= 0 || h <= 0 || i64::from(w) * i64::from(h) > 40_000_000 {
            return Err("empty");
        }
        let scale = (320.0 / f64::from(w)).min(180.0 / f64::from(h)).min(1.0);
        let width = ((f64::from(w) * scale) as i32).max(1);
        let height = ((f64::from(h) * scale) as i32).max(1);
        let thumb = Surface::new(dc.0, width, height)?;
        let original;
        let (from, x, y) = if window {
            original = Surface::new(dc.0, w, h)?;
            // PW_RENDERFULLCONTENT asks the window to paint its composited content.
            if PrintWindow(hwnd, original.dc, 2) == 0 {
                return Err("empty");
            }
            (original.dc, 0, 0)
        } else {
            (dc.0, rect.left, rect.top)
        };
        SetStretchBltMode(thumb.dc, HALFTONE);
        SetBrushOrgEx(thumb.dc, 0, 0, ptr::null_mut());
        if StretchBlt(thumb.dc, 0, 0, width, height, from, x, y, w, h, SRCCOPY) == 0
            || source.closed()
        {
            return Err("empty");
        }
        SelectObject(thumb.dc, thumb.previous);
        let mut info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut pixels = vec![0u8; (width * height * 4) as usize];
        if GetDIBits(
            dc.0,
            thumb.bitmap,
            0,
            height as u32,
            pixels.as_mut_ptr().cast(),
            &mut info,
            DIB_RGB_COLORS,
        ) != height
        {
            return Err("empty");
        }
        let rgb = pixels
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|p| [p[2], p[1], p[0]])
            .collect();
        Ok((width as u32, height as u32, rgb))
    }
}
