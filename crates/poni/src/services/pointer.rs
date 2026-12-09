//! The pointing overlay: a ring, a label and a small arrow drawn over the
//! element the user asked about.
//!
//! This is a single layered, topmost, click-through window around the target.
//! It never takes focus and never receives input, so typing and clicking keep
//! working underneath it. Nothing here moves the mouse: the gateway locates,
//! Poni only paints, and Escape or a timeout clears it.
//!
//! The window is kept out of screen capture, so the next screenshot never
//! contains the previous answer's ring.

use std::cell::RefCell;
use std::ffi::c_void;

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, DrawTextW,
    GetTextExtentPoint32W, SelectObject, SetBkMode, SetTextColor, AC_SRC_ALPHA, AC_SRC_OVER,
    ANTIALIASED_QUALITY, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, CLIP_DEFAULT_PRECIS,
    DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE,
    DT_VCENTER, FW_SEMIBOLD, HBITMAP, HDC, HGDIOBJ, OUT_DEFAULT_PRECIS, TRANSPARENT,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, GetSystemMetrics, GetWindowDisplayAffinity,
    KillTimer, RegisterClassExW, SetTimer, SetWindowDisplayAffinity, SetWindowPos, ShowWindow,
    UpdateLayeredWindowIndirect, CS_DBLCLKS, HTTRANSPARENT, HWND_TOPMOST, SM_CXSCREEN,
    SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
    SWP_NOACTIVATE, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE, ULW_ALPHA, UPDATELAYEREDWINDOWINFO,
    WDA_EXCLUDEFROMCAPTURE, WM_ERASEBKGND, WM_NCHITTEST, WM_TIMER, WNDCLASSEXW, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_EX_TRANSPARENT, WS_POPUP,
};

/// Where on the screenshot the element is, plus the frame size it came from.
#[derive(Clone, Debug)]
pub struct PointTarget {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub label: String,
    pub frame_width: f64,
    pub frame_height: f64,
}

const CLASS: PCWSTR = w!("Poni.Pointer");
const TIMER: usize = 1;
const TICK_MS: u32 = 16;
/// How long the ring stays before it clears itself.
const LIFETIME: f64 = 6.5;

thread_local! {
    static OVERLAY: RefCell<Option<Overlay>> = const { RefCell::new(None) };
}

struct Overlay {
    hwnd: HWND,
    mem_dc: HDC,
    dib: HBITMAP,
    old_bmp: HGDIOBJ,
    font: windows::Win32::Graphics::Gdi::HFONT,
    old_font: HGDIOBJ,
    bits: *mut u8,
    w: i32,
    h: i32,
    /// Ring centre inside the window, in pixels.
    ring: (f32, f32),
    /// Label pill inside the window.
    pill: RECT,
    /// Alpha coverage of the label, rendered once when the overlay appears.
    label_cov: Vec<u8>,
    /// Where Windows has the window (screen pixels).
    at: (i32, i32),
    /// Whether the first frame has been logged.
    painted: bool,
    started: f64,
}

impl Drop for Overlay {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.mem_dc, self.old_bmp);
            SelectObject(self.mem_dc, self.old_font);
            let _ = DeleteObject(self.dib);
            let _ = DeleteObject(self.font);
            let _ = DeleteDC(self.mem_dc);
        }
    }
}

/// Register the overlay's window class once, at startup.
pub fn register_class() -> windows::core::Result<()> {
    unsafe {
        let wc = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: CS_DBLCLKS,
            lpfnWndProc: Some(wndproc),
            hInstance: GetModuleHandleW(None)?.into(),
            lpszClassName: CLASS,
            ..Default::default()
        };
        if RegisterClassExW(&wc) == 0 {
            return Err(windows::core::Error::from_win32());
        }
    }
    Ok(())
}

/// Hide the current ring, if one is up.
pub fn dismiss() {
    let hwnd = OVERLAY.with(|slot| {
        let mut slot = slot.borrow_mut();
        let hwnd = slot.as_ref().map(|o| o.hwnd);
        slot.take();
        hwnd
    });
    if let Some(hwnd) = hwnd {
        unsafe {
            let _ = KillTimer(hwnd, TIMER);
            let _ = DestroyWindow(hwnd);
        }
    }
}

pub fn visible() -> bool {
    OVERLAY.with(|slot| slot.borrow().is_some())
}

/// Show one ring at the middle of the primary display. `NUMA_POINT_DEMO=1`
/// calls this at startup so the overlay can be checked without speaking.
///
/// The demo ring is left visible to screen capture (unlike the real one), so
/// a screenshot can show it; that is the only way to look at it from a test
/// harness, since an excluded window is invisible to every capture API.
pub fn demo() {
    let w = unsafe { GetSystemMetrics(SM_CXSCREEN) }.max(1) as f64;
    let h = unsafe { GetSystemMetrics(SM_CYSCREEN) }.max(1) as f64;
    show_ring(
        PointTarget {
            x: w / 2.0 - 40.0,
            y: h / 2.0 - 20.0,
            width: 80.0,
            height: 40.0,
            label: "NUMA pointer".into(),
            frame_width: w,
            frame_height: h,
        },
        false,
    );
}

/// Draw a ring around `target` for a few seconds.
pub fn show(target: PointTarget) {
    show_ring(target, true);
}

fn show_ring(target: PointTarget, exclude_from_capture: bool) {
    dismiss();

    let vx = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
    let vy = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
    let vw = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1);
    let vh = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1);

    let scale_x = vw as f64 / target.frame_width.max(1.0);
    let scale_y = vh as f64 / target.frame_height.max(1.0);
    let center_x = vx as f64 + (target.x + target.width / 2.0) * scale_x;
    let center_y = vy as f64 + (target.y + target.height / 2.0) * scale_y;
    let center_x = center_x.clamp(vx as f64, (vx + vw - 1) as f64);
    let center_y = center_y.clamp(vy as f64, (vy + vh - 1) as f64);

    let hwnd = match unsafe {
        CreateWindowExW(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            CLASS,
            w!("NUMA pointer"),
            WS_POPUP,
            0,
            0,
            1,
            1,
            None,
            None,
            GetModuleHandleW(None).unwrap_or_default(),
            None,
        )
    } {
        Ok(hwnd) => hwnd,
        Err(error) => {
            crate::pwarn!("pointer: could not create the overlay window ({error})");
            return;
        }
    };

    let dpi = unsafe { GetDpiForWindow(hwnd) }.max(96) as f32 / 96.0;
    let base_w = 300.0 * dpi;
    let base_h = 236.0 * dpi;
    let ring_y = 92.0 * dpi;

    // Keep the window on screen even when the target hugs an edge.
    let mut left = (center_x as f32 - base_w / 2.0).round() as i32;
    let mut top = (center_y as f32 - ring_y).round() as i32;
    left = left.clamp(vx, (vx + vw) - base_w as i32);
    top = top.clamp(vy, (vy + vh) - base_h as i32);
    let w = base_w.round() as i32;
    let h = base_h.round() as i32;

    let mut overlay = match Overlay::new(hwnd, w, h) {
        Some(o) => o,
        None => {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            return;
        }
    };
    // Clamp the ring inside the window after the window was pushed on screen.
    overlay.at = (left, top);
    overlay.ring = (
        (center_x as f32 - left as f32).clamp(ring_y * 0.8, w as f32 - ring_y * 0.8),
        (center_y as f32 - top as f32).clamp(ring_y * 0.7, h as f32 - 96.0 * dpi),
    );
    overlay.pill = overlay.measure_pill(dpi);
    let label = truncate(&target.label, 34);
    overlay.label_cov = render_label(overlay.mem_dc, &label, overlay.pill, overlay.font);
    overlay.started = crate::clock::mono();

    unsafe {
        if exclude_from_capture {
            let _ = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
            let mut affinity = 0u32;
            let _ = GetWindowDisplayAffinity(hwnd, &mut affinity);
            if affinity != WDA_EXCLUDEFROMCAPTURE.0 {
                crate::pwarn!(
                    "pointer: the overlay could appear in screenshots (affinity {affinity:#x})"
                );
            }
        }
        let _ = SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            left,
            top,
            w,
            h,
            SWP_NOACTIVATE | SWP_SHOWWINDOW,
        );
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = SetTimer(hwnd, TIMER, TICK_MS, None);
    }

    OVERLAY.with(|slot| *slot.borrow_mut() = Some(overlay));
    crate::pinfo!(
        "pointer: ring at ({:.0},{:.0}) labelled {:?}",
        center_x,
        center_y,
        target.label
    );
    tick(hwnd);
}

/// One animation frame; called from the overlay window's timer.
fn tick(hwnd: HWND) {
    let finished = OVERLAY.with(|slot| {
        let mut slot = slot.borrow_mut();
        let Some(overlay) = slot.as_mut() else {
            return true;
        };
        if overlay.hwnd != hwnd {
            return false;
        }
        let elapsed = crate::clock::mono() - overlay.started;
        overlay.draw(elapsed);
        elapsed >= LIFETIME
    });
    if finished {
        dismiss();
    }
}

impl Overlay {
    fn new(hwnd: HWND, w: i32, h: i32) -> Option<Self> {
        unsafe {
            let mem_dc = CreateCompatibleDC(None);
            if mem_dc.is_invalid() {
                crate::pwarn!("pointer: no memory device context");
                return None;
            }
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let dib = match CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(dib) => dib,
                Err(error) => {
                    crate::pwarn!("pointer: could not allocate the overlay bitmap ({error})");
                    let _ = DeleteDC(mem_dc);
                    return None;
                }
            };
            let old_bmp = SelectObject(mem_dc, dib);
            let scale = GetDpiForWindow(hwnd).max(96) as f32 / 96.0;
            let font = CreateFontW(
                -((18.0 * scale) as i32),
                0,
                0,
                0,
                FW_SEMIBOLD.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET.0 as u32,
                OUT_DEFAULT_PRECIS.0 as u32,
                CLIP_DEFAULT_PRECIS.0 as u32,
                ANTIALIASED_QUALITY.0 as u32,
                DEFAULT_PITCH.0 as u32,
                w!("Segoe UI"),
            );
            let old_font = SelectObject(mem_dc, font);
            SetBkMode(mem_dc, TRANSPARENT);
            Some(Self {
                hwnd,
                mem_dc,
                dib,
                old_bmp,
                font,
                old_font,
                bits: bits as *mut u8,
                w,
                h,
                ring: (w as f32 / 2.0, h as f32 * 0.4),
                pill: RECT::default(),
                label_cov: Vec::new(),
                at: (0, 0),
                painted: false,
                started: 0.0,
            })
        }
    }

    fn measure_pill(&self, dpi: f32) -> RECT {
        let mut size = SIZE::default();
        unsafe {
            let text: Vec<u16> = "NUMA pointer".encode_utf16().collect();
            let _ = GetTextExtentPoint32W(self.mem_dc, &text, &mut size);
        }
        let pad = (14.0 * dpi) as i32;
        let height = (30.0 * dpi) as i32;
        let width = (size.cx + pad * 2).clamp((80.0 * dpi) as i32, self.w - 16);
        let top = (self.ring.1 + 56.0 * dpi) as i32;
        let left = (self.ring.0 - width as f32 / 2.0) as i32;
        let left = left.clamp(8, self.w - width - 8);
        RECT {
            left,
            top,
            right: left + width,
            bottom: top + height,
        }
    }

    fn draw(&mut self, elapsed: f64) {
        let pixels =
            unsafe { std::slice::from_raw_parts_mut(self.bits, (self.w * self.h * 4) as usize) };
        pixels.fill(0);

        // A soft appear and a slow fade at the end: nothing pops.
        let appear = ease_out((elapsed / 0.22).clamp(0.0, 1.0) as f32);
        let fade = ((LIFETIME - elapsed) / 0.55).clamp(0.0, 1.0) as f32;
        let global = appear * fade;
        if global <= 0.0 {
            return;
        }

        let dpi = unsafe { GetDpiForWindow(self.hwnd) }.max(96) as f32 / 96.0;
        let (cx, cy) = self.ring;
        let base = 27.0 * dpi * (0.72 + 0.28 * appear);

        // Expanding pulse, one every 1.1 s.
        let phase = ((elapsed / 1.1) % 1.0) as f32;
        let pulse_r = base + (6.0 + 22.0 * phase) * dpi;
        let pulse_a = (1.0 - phase).powf(1.6) * 0.5 * global;
        ring(
            pixels,
            self.w,
            self.h,
            cx,
            cy,
            pulse_r,
            2.0 * dpi,
            [120, 226, 255],
            pulse_a,
        );

        // The ring itself, plus a faint outer glow.
        ring(
            pixels,
            self.w,
            self.h,
            cx,
            cy,
            base + 2.0 * dpi,
            5.0 * dpi,
            [120, 226, 255],
            0.16 * global,
        );
        ring(
            pixels,
            self.w,
            self.h,
            cx,
            cy,
            base,
            2.6 * dpi,
            [245, 252, 255],
            0.95 * global,
        );

        // Centre dot: the exact pixel the assistant means.
        disc(
            pixels,
            self.w,
            self.h,
            cx,
            cy,
            2.4 * dpi,
            [120, 226, 255],
            0.95 * global,
        );

        // Arrow that grows out of the label toward the ring.
        let travel = ease_out((elapsed / 0.3).clamp(0.0, 1.0) as f32);
        let tip = cy + base + 6.0 * dpi;
        let from = (self.pill.top as f32 - 4.0 * dpi) + 18.0 * dpi * (1.0 - travel);
        arrow(
            pixels,
            self.w,
            self.h,
            cx,
            from,
            cx,
            tip,
            7.0 * dpi,
            [120, 226, 255],
            0.9 * global,
        );

        // Label pill and its pre-rendered text.
        rounded_rect(
            pixels,
            self.w,
            self.h,
            self.pill,
            15.0 * dpi,
            [10, 14, 22],
            0.72 * global,
        );
        composite_label(pixels, self.w, self.h, &self.label_cov, self.pill, global);

        if !self.painted {
            // One line of proof that the overlay actually drew pixels, for the
            // log when someone is checking it on a real desktop.
            self.painted = true;
            let opaque = pixels.chunks_exact(4).filter(|px| px[3] > 0).count();
            crate::pinfo!("pointer: first frame painted {opaque} pixels");
        }

        unsafe {
            let blend = BLENDFUNCTION {
                BlendOp: AC_SRC_OVER as u8,
                BlendFlags: 0,
                SourceConstantAlpha: 255,
                AlphaFormat: AC_SRC_ALPHA as u8,
            };
            let (dst, size, src) = (
                POINT {
                    x: self.at.0,
                    y: self.at.1,
                },
                SIZE {
                    cx: self.w,
                    cy: self.h,
                },
                POINT { x: 0, y: 0 },
            );
            let info = UPDATELAYEREDWINDOWINFO {
                cbSize: std::mem::size_of::<UPDATELAYEREDWINDOWINFO>() as u32,
                hdcDst: HDC::default(),
                pptDst: &dst,
                psize: &size,
                hdcSrc: self.mem_dc,
                pptSrc: &src,
                crKey: COLORREF(0),
                pblend: &blend,
                dwFlags: ULW_ALPHA,
                prcDirty: std::ptr::null(),
            };
            if UpdateLayeredWindowIndirect(self.hwnd, &info).as_bool() {
                return;
            }
        }
    }
}

// ---------------------------------------------------------------- drawing

#[inline]
fn put(px: &mut [u8], w: i32, h: i32, x: i32, y: i32, color: [u8; 3], a: f32) {
    if x < 0 || y < 0 || x >= w || y >= h || a <= 0.0 {
        return;
    }
    let a = a.clamp(0.0, 1.0);
    let o = ((y * w + x) * 4) as usize;
    let inv = 1.0 - a;
    // Premultiplied BGRA, as a layered window expects.
    px[o] = (color[2] as f32 * a + px[o] as f32 * inv) as u8;
    px[o + 1] = (color[1] as f32 * a + px[o + 1] as f32 * inv) as u8;
    px[o + 2] = (color[0] as f32 * a + px[o + 2] as f32 * inv) as u8;
    px[o + 3] = (255.0 * a + px[o + 3] as f32 * inv) as u8;
}

fn ring(
    px: &mut [u8],
    w: i32,
    h: i32,
    cx: f32,
    cy: f32,
    radius: f32,
    width: f32,
    color: [u8; 3],
    alpha: f32,
) {
    if alpha <= 0.0 {
        return;
    }
    let r1 = (radius + width / 2.0 + 2.0).ceil() as i32;
    let half = width / 2.0;
    for y in (cy as i32 - r1).max(0)..=(cy as i32 + r1).min(h - 1) {
        for x in (cx as i32 - r1).max(0)..=(cx as i32 + r1).min(w - 1) {
            let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let edge = (half + 0.5 - (d - radius).abs()).clamp(0.0, 1.0);
            put(px, w, h, x, y, color, edge * alpha);
        }
    }
}

fn disc(px: &mut [u8], w: i32, h: i32, cx: f32, cy: f32, radius: f32, color: [u8; 3], alpha: f32) {
    let r = radius.ceil() as i32 + 1;
    for y in (cy as i32 - r).max(0)..=(cy as i32 + r).min(h - 1) {
        for x in (cx as i32 - r).max(0)..=(cx as i32 + r).min(w - 1) {
            let d = ((x as f32 + 0.5 - cx).powi(2) + (y as f32 + 0.5 - cy).powi(2)).sqrt();
            let a = (radius + 0.5 - d).clamp(0.0, 1.0) * alpha;
            put(px, w, h, x, y, color, a);
        }
    }
}

/// A triangle-headed arrow from (`x0`,`y0`) to the tip at (`x1`,`y1`).
fn arrow(
    px: &mut [u8],
    w: i32,
    h: i32,
    x0: f32,
    y0: f32,
    x1: f32,
    y1: f32,
    half_width: f32,
    color: [u8; 3],
    alpha: f32,
) {
    if alpha <= 0.0 {
        return;
    }
    let dir = (x1 - x0, y1 - y0);
    let len = (dir.0 * dir.0 + dir.1 * dir.1).sqrt().max(1.0);
    let (ux, uy) = (dir.0 / len, dir.1 / len);
    let (nx, ny) = (-uy, ux);
    let head_len = (half_width * 2.2).min(len);
    let (bx, by) = (x1 - ux * head_len, y1 - uy * head_len);
    let x0i = (x0.min(x1) - half_width - 2.0).floor() as i32;
    let x1i = (x0.max(x1) + half_width + 2.0).ceil() as i32;
    let y0i = (y0.min(y1) - half_width - 2.0).floor() as i32;
    let y1i = (y0.max(y1) + half_width + 2.0).ceil() as i32;
    for y in y0i.max(0)..=y1i.min(h - 1) {
        for x in x0i.max(0)..=x1i.min(w - 1) {
            let (fx, fy) = (x as f32 + 0.5, y as f32 + 0.5);
            let shaft = point_in_triangle(
                fx,
                fy,
                x0 - nx * half_width * 0.55,
                y0 - ny * half_width * 0.55,
                x0 + nx * half_width * 0.55,
                y0 + ny * half_width * 0.55,
                bx,
                by,
            );
            let head = point_in_triangle(
                fx,
                fy,
                bx + nx * half_width,
                by + ny * half_width,
                bx - nx * half_width,
                by - ny * half_width,
                x1,
                y1,
            );
            if shaft || head {
                put(px, w, h, x, y, color, alpha);
            }
        }
    }
}

fn point_in_triangle(
    px: f32,
    py: f32,
    ax: f32,
    ay: f32,
    bx: f32,
    by: f32,
    cx: f32,
    cy: f32,
) -> bool {
    let d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
    let d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
    let d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
    let has_neg = d1 < 0.0 || d2 < 0.0 || d3 < 0.0;
    let has_pos = d1 > 0.0 || d2 > 0.0 || d3 > 0.0;
    !(has_neg && has_pos)
}

fn rounded_rect(px: &mut [u8], w: i32, h: i32, r: RECT, radius: f32, color: [u8; 3], alpha: f32) {
    if alpha <= 0.0 {
        return;
    }
    for y in r.top.max(0)..=r.bottom.min(h - 1) {
        for x in r.left.max(0)..=r.right.min(w - 1) {
            let qx = (x as f32 + 0.5).clamp(r.left as f32 + radius, r.right as f32 - radius);
            let qy = (y as f32 + 0.5).clamp(r.top as f32 + radius, r.bottom as f32 - radius);
            let d = ((x as f32 + 0.5 - qx).powi(2) + (y as f32 + 0.5 - qy).powi(2)).sqrt() - radius;
            let a = (0.5 - d).clamp(0.0, 1.0) * alpha;
            put(px, w, h, x, y, color, a);
        }
    }
}

/// Render the label once into per-pixel alpha coverage.
fn render_label(
    mem_dc: HDC,
    text: &str,
    pill: RECT,
    font: windows::Win32::Graphics::Gdi::HFONT,
) -> Vec<u8> {
    let w = (pill.right - pill.left).max(1);
    let h = (pill.bottom - pill.top).max(1);
    let mut cov = vec![0u8; (w * h) as usize];
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    unsafe {
        let mut bits: *mut c_void = std::ptr::null_mut();
        let Ok(dib) = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) else {
            return cov;
        };
        let prev_bmp = SelectObject(mem_dc, dib);
        let prev_font = SelectObject(mem_dc, font);
        let pixels = std::slice::from_raw_parts_mut(bits as *mut u8, (w * h * 4) as usize);
        pixels.fill(0);
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: w,
            bottom: h,
        };
        let _ = SetTextColor(mem_dc, COLORREF(0x00FF_FFFF));
        let _ = DrawTextW(
            mem_dc,
            &mut wide,
            &mut rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );
        for (index, chunk) in pixels.chunks_exact(4).enumerate() {
            // Grayscale AA text on black: luminance is coverage.
            cov[index] = chunk[1];
        }
        SelectObject(mem_dc, prev_bmp);
        SelectObject(mem_dc, prev_font);
        let _ = DeleteObject(dib);
    }
    cov
}

fn composite_label(px: &mut [u8], w: i32, h: i32, cov: &[u8], pill: RECT, alpha: f32) {
    if cov.is_empty() || alpha <= 0.0 {
        return;
    }
    let pill_w = (pill.right - pill.left).max(1);
    for (index, &coverage) in cov.iter().enumerate() {
        if coverage == 0 {
            continue;
        }
        let x = index as i32 % pill_w;
        let y = index as i32 / pill_w;
        let a = coverage as f32 / 255.0 * alpha;
        put(px, w, h, pill.left + x, pill.top + y, [255, 255, 255], a);
    }
}

fn ease_out(t: f32) -> f32 {
    1.0 - (1.0 - t).powi(3)
}

fn truncate(text: &str, limit: usize) -> String {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.chars().count() <= limit {
        clean
    } else {
        let mut cut: String = clean.chars().take(limit.saturating_sub(1)).collect();
        cut.push('…');
        cut
    }
}

unsafe extern "system" fn wndproc(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> LRESULT {
    match msg {
        WM_TIMER => {
            tick(hwnd);
            LRESULT(0)
        }
        WM_NCHITTEST => LRESULT(HTTRANSPARENT as isize),
        WM_ERASEBKGND => LRESULT(1),
        _ => DefWindowProcW(hwnd, msg, wp, lp),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alpha(px: &[u8], w: i32, x: i32, y: i32) -> u8 {
        px[((y * w + x) * 4 + 3) as usize]
    }

    #[test]
    fn a_ring_draws_its_edge_and_leaves_the_centre_clear() {
        let (w, h) = (120, 120);
        let mut px = vec![0u8; (w * h * 4) as usize];
        ring(&mut px, w, h, 60.0, 60.0, 30.0, 3.0, [255, 255, 255], 1.0);
        assert!(
            alpha(&px, w, 90, 60) > 200,
            "the right edge of the ring is drawn"
        );
        assert!(
            alpha(&px, w, 60, 30) > 200,
            "the top edge of the ring is drawn"
        );
        assert_eq!(alpha(&px, w, 60, 60), 0, "the centre stays transparent");
        assert_eq!(alpha(&px, w, 5, 5), 0, "the corners stay transparent");
    }

    #[test]
    fn a_disc_is_solid_to_its_radius() {
        let (w, h) = (60, 60);
        let mut px = vec![0u8; (w * h * 4) as usize];
        disc(&mut px, w, h, 30.0, 30.0, 8.0, [255, 255, 255], 1.0);
        assert_eq!(alpha(&px, w, 30, 30), 255);
        assert!(alpha(&px, w, 34, 30) > 200);
        assert_eq!(alpha(&px, w, 30, 45), 0);
    }

    #[test]
    fn the_arrow_head_reaches_its_tip() {
        let (w, h) = (80, 120);
        let mut px = vec![0u8; (w * h * 4) as usize];
        arrow(
            &mut px,
            w,
            h,
            40.0,
            110.0,
            40.0,
            20.0,
            6.0,
            [255, 255, 255],
            1.0,
        );
        assert!(alpha(&px, w, 40, 22) > 150, "the head reaches the tip");
        assert!(alpha(&px, w, 40, 100) > 150, "the shaft is drawn");
        assert_eq!(alpha(&px, w, 5, 60), 0);
    }

    #[test]
    fn a_pill_has_rounded_corners() {
        let (w, h) = (120, 60);
        let mut px = vec![0u8; (w * h * 4) as usize];
        let rect = RECT {
            left: 10,
            top: 10,
            right: 110,
            bottom: 50,
        };
        rounded_rect(&mut px, w, h, rect, 12.0, [255, 255, 255], 1.0);
        assert_eq!(alpha(&px, w, 60, 30), 255, "the middle is filled");
        assert_eq!(alpha(&px, w, 11, 11), 0, "the corner is cut");
    }

    #[test]
    fn a_long_label_is_shortened_with_an_ellipsis() {
        let text = "an extremely long element name that will not fit";
        let cut = truncate(text, 12);
        assert_eq!(cut.chars().count(), 12);
        assert!(cut.ends_with('…'));
        assert_eq!(truncate("  Short   name ", 40), "Short name");
    }

    #[test]
    fn pixels_are_written_premultiplied() {
        let (w, h) = (2, 2);
        let mut px = vec![0u8; (w * h * 4) as usize];
        put(&mut px, w, h, 0, 0, [255, 255, 255], 0.5);
        assert_eq!(&px[0..4], &[127, 127, 127, 127]);
    }
}
