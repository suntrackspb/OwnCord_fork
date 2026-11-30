use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::GraphicsCaptureItem;
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
use windows::Win32::Graphics::Gdi::HMONITOR;
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows_sys::Win32::Foundation::{HWND as RawWindow, LPARAM, RECT};
use windows_sys::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR as RawMonitor};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetWindowLongW, GetWindowTextLengthW, IsWindowVisible, GWL_EXSTYLE,
    WS_EX_TOOLWINDOW,
};

pub struct Source {
    pub item: GraphicsCaptureItem,
    pub kind: &'static str,
    pub audio_label: String,
    pub handle: usize,
    closed: Arc<AtomicBool>,
    token: i64,
}

impl Source {
    fn new(
        item: GraphicsCaptureItem,
        kind: &'static str,
        audio_label: String,
        handle: usize,
    ) -> windows_core::Result<Self> {
        let closed = Arc::new(AtomicBool::new(false));
        let flag = closed.clone();
        let token = item.Closed(&TypedEventHandler::new(move |_, _| {
            flag.store(true, Ordering::Release);
            Ok(())
        }))?;
        Ok(Self {
            item,
            kind,
            audio_label,
            handle,
            closed,
            token,
        })
    }

    pub fn closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

impl Drop for Source {
    fn drop(&mut self) {
        let _ = self.item.RemoveClosed(self.token);
    }
}

struct Listing {
    factory: IGraphicsCaptureItemInterop,
    items: Vec<Arc<Source>>,
}

unsafe extern "system" fn window(hwnd: RawWindow, param: LPARAM) -> i32 {
    // SAFETY: EnumWindows lends a live HWND, and calls us synchronously with
    // the exclusive Listing reference passed below.
    unsafe {
        if IsWindowVisible(hwnd) == 0
            || GetWindowTextLengthW(hwnd) == 0
            || GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOOLWINDOW != 0
        {
            return 1;
        }
        let mut cloaked = 0u32;
        let hwnd = HWND(hwnd);
        let _ = DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&raw mut cloaked).cast(), 4);
        if cloaked != 0 {
            return 1;
        }
        let list = &mut *(param as *mut Listing);
        if let Ok(source) = list.factory.CreateForWindow(hwnd).and_then(|item| {
            Source::new(
                item,
                "window",
                format!("window:{}:0", hwnd.0 as usize),
                hwnd.0 as usize,
            )
        }) {
            list.items.push(Arc::new(source));
        }
    }
    1
}

unsafe extern "system" fn monitor(handle: RawMonitor, _: HDC, _: *mut RECT, param: LPARAM) -> i32 {
    // SAFETY: same synchronous ownership as EnumWindows, with its enumerated monitor.
    unsafe {
        let list = &mut *(param as *mut Listing);
        if let Ok(source) = list
            .factory
            .CreateForMonitor(HMONITOR(handle))
            .and_then(|item| Source::new(item, "screen", String::new(), handle as usize))
        {
            list.items.push(Arc::new(source));
        }
    }
    1
}

pub fn enumerate() -> windows_core::Result<Vec<Arc<Source>>> {
    let mut list = Listing {
        factory: windows_core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?,
        items: Vec::new(),
    };
    let param = (&raw mut list) as LPARAM;
    // SAFETY: both functions complete every callback before returning.
    unsafe {
        EnumWindows(Some(window), param);
        EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(monitor), param);
    }
    Ok(list.items)
}
