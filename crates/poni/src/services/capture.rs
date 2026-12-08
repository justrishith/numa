//! Hotkey-triggered virtual-screen capture for NUMA.
//!
//! This is intentionally a one-shot worker: no capture thread runs while the
//! notch is idle. The notch rectangle is masked before the frame leaves the
//! machine, so NUMA never uploads its own UI as screen context.

use crate::services::http::{Client, Method};
use serde::Serialize;
use std::ffi::c_void;
use std::time::Duration;
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HGDIOBJ,
    ROP_CODE, SRCCOPY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetSystemMetrics, GetWindowRect, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
};

const GATEWAY_URL: &str = "http://127.0.0.1:8900/v1/screen";
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Serialize)]
struct Frame<'a> {
    #[serde(rename = "imageBase64")]
    image_base64: &'a str,
    width: i32,
    height: i32,
    monitor: &'static str,
    #[serde(rename = "cursorX")]
    cursor_x: i32,
    #[serde(rename = "cursorY")]
    cursor_y: i32,
}

/// Capture the virtual desktop once and send it to the gateway.
pub fn capture_and_send(island: HWND) {
    let island = island.0 as usize;
    std::thread::spawn(move || match capture(HWND(island as *mut c_void)) {
        Ok((png, width, height, cursor_x, cursor_y)) => {
            let encoded = base64(&png);
            let body = match serde_json::to_string(&Frame {
                image_base64: &encoded,
                width,
                height,
                monitor: "virtual-desktop",
                cursor_x,
                cursor_y,
            }) {
                Ok(body) => body,
                Err(error) => {
                    crate::pwarn!("NUMA capture: could not encode request ({error})");
                    return;
                }
            };
            let _com = crate::services::http::MtaGuard::new();
            match Client::private("NUMA/0.2").and_then(|client| {
                client.send(Method::Post, GATEWAY_URL, &[], Some(&body), CAPTURE_TIMEOUT)
            }) {
                Ok(response) if response.status < 300 => {
                    crate::pinfo!("NUMA capture: sent {width}x{height} screen frame");
                }
                Ok(response) => {
                    crate::pwarn!("NUMA capture: gateway returned HTTP {}", response.status)
                }
                Err(error) => crate::pwarn!("NUMA capture: gateway unavailable ({error})"),
            }
        }
        Err(error) => crate::pwarn!("NUMA capture: {error}"),
    });
}

fn capture(island: HWND) -> Result<(Vec<u8>, i32, i32, i32, i32), String> {
    let x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let width = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) };
    let height = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) };
    if width <= 0 || height <= 0 {
        return Err("virtual desktop has no pixels".into());
    }

    let mut island_rect = RECT::default();
    let _ = unsafe { GetWindowRect(island, &mut island_rect) };
    let screen = unsafe { GetDC(HWND::default()) };
    if screen.is_invalid() {
        return Err("could not open the desktop device context".into());
    }
    let memory = unsafe { CreateCompatibleDC(screen) };
    let bitmap = unsafe { CreateCompatibleBitmap(screen, width, height) };
    if memory.is_invalid() || bitmap.is_invalid() {
        unsafe {
            if !memory.is_invalid() {
                let _ = DeleteDC(memory);
            }
            let _ = ReleaseDC(HWND::default(), screen);
        }
        return Err("could not allocate a screen bitmap".into());
    }
    let previous = unsafe { SelectObject(memory, bitmap) };
    let copied = unsafe {
        BitBlt(
            memory,
            0,
            0,
            width,
            height,
            screen,
            x,
            y,
            ROP_CODE(SRCCOPY.0),
        )
    }
    .is_ok();

    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    let mut info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let read = if copied {
        unsafe {
            GetDIBits(
                memory,
                bitmap,
                0,
                height as u32,
                Some(pixels.as_mut_ptr().cast()),
                &mut info,
                DIB_RGB_COLORS,
            )
        }
    } else {
        0
    };
    unsafe {
        let _ = SelectObject(memory, previous);
        let _ = DeleteObject(HGDIOBJ(bitmap.0));
        let _ = DeleteDC(memory);
        let _ = ReleaseDC(HWND::default(), screen);
    }
    if read == 0 {
        return Err("could not read the screen bitmap".into());
    }

    // Mask NUMA's own rectangle in BGRA pixels.
    let left = (island_rect.left - x).max(0).min(width);
    let top = (island_rect.top - y).max(0).min(height);
    let right = (island_rect.right - x).max(left).min(width);
    let bottom = (island_rect.bottom - y).max(top).min(height);
    for row in top..bottom {
        let start = (row as usize * width as usize + left as usize) * 4;
        let end = (row as usize * width as usize + right as usize) * 4;
        pixels[start..end].fill(0);
    }

    // GDI returns BGRA; convert to the straight RGBA layout used by the PNG
    // encoder before the frame leaves the machine.
    for pixel in pixels.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    let mut cursor = windows::Win32::Foundation::POINT::default();
    let _ = unsafe { GetCursorPos(&mut cursor) };
    let cursor_x = cursor.x - x;
    let cursor_y = cursor.y - y;
    let png = crate::png::encode_rgba(width as u32, height as u32, &pixels);
    Ok((png, width, height, cursor_x, cursor_y))
}

fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let a = chunk[0] as u32;
        let b = chunk.get(1).copied().unwrap_or(0) as u32;
        let c = chunk.get(2).copied().unwrap_or(0) as u32;
        let n = (a << 16) | (b << 8) | c;
        out.push(ALPHABET[((n >> 18) & 63) as usize] as char);
        out.push(ALPHABET[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            ALPHABET[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            ALPHABET[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}
