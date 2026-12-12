//! MK Fast PDF (`mkfastpdf`): fast, dependency-free PDF text extraction.
//!
//! ```no_run
//! let doc = mkfastpdf::Document::open("file.pdf").unwrap();
//! let (text, unmapped_glyphs) = doc.all_text(1);
//! println!("{} pages, {} chars, {} unmapped glyphs", doc.page_count(), text.len(), unmapped_glyphs);
//! ```
// Hot loops here are written for speed and checked by the speed gate; these style lints would rewrite
// them without a measured reason. The C interface takes raw pointers by design.
#![allow(
    clippy::needless_range_loop,
    clippy::manual_memcpy,
    clippy::type_complexity,
    clippy::single_match,
    clippy::collapsible_match,
    clippy::unnecessary_map_or,
    clippy::not_unsafe_ptr_arg_deref
)]
pub mod bytes;
pub mod doc;
pub mod font;
pub mod inflate;
pub mod lex;
pub mod text;

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

pub struct Document {
    pub doc: doc::Doc,
    pub pages: Vec<doc::PageRef>,
    cache: text::FontCache,
}

impl Document {
    pub fn open(path: &str) -> std::io::Result<Document> {
        Ok(Self::from_data(bytes::Bytes::open(path)?))
    }
    pub fn from_bytes(data: Vec<u8>) -> Document {
        Self::from_data(bytes::Bytes::Owned(data))
    }
    fn from_data(data: bytes::Bytes) -> Document {
        let d = doc::Doc::open(data);
        let pages = d.pages();
        Document {
            doc: d,
            pages,
            cache: Mutex::new(HashMap::new()),
        }
    }
    pub fn page_count(&self) -> usize {
        self.pages.len()
    }

    /// One page; a panic inside is caught and reported as empty text.
    pub fn page_text(&self, i: usize) -> text::PageText {
        let p = match self.pages.get(i) {
            Some(p) => *p,
            None => {
                return text::PageText {
                    text: String::new(),
                    unmapped: 0,
                }
            }
        };
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            text::page_text(&self.doc, &p, &self.cache)
        }))
        .unwrap_or(text::PageText {
            text: String::new(),
            unmapped: u32::MAX,
        })
    }

    /// All pages, `threads` workers (1 = single thread). Pages joined by form feed.
    pub fn all_text(&self, threads: usize) -> (String, u64) {
        let n = self.pages.len();
        let mut parts: Vec<Option<text::PageText>> = (0..n).map(|_| None).collect();
        if threads <= 1 || n < 2 {
            for i in 0..n {
                parts[i] = Some(self.page_text(i));
            }
        } else {
            let next = AtomicUsize::new(0);
            let slots: Vec<Mutex<Option<text::PageText>>> =
                (0..n).map(|_| Mutex::new(None)).collect();
            std::thread::scope(|s| {
                for _ in 0..threads.min(n) {
                    s.spawn(|| loop {
                        let i = next.fetch_add(1, Ordering::Relaxed);
                        if i >= n {
                            break;
                        }
                        let t = self.page_text(i);
                        *slots[i].lock().unwrap() = Some(t);
                    });
                }
            });
            for (i, s) in slots.into_iter().enumerate() {
                parts[i] = s.into_inner().unwrap();
            }
        }
        let total: usize = parts
            .iter()
            .map(|p| p.as_ref().map_or(0, |p| p.text.len() + 1))
            .sum();
        let mut out = String::with_capacity(total);
        let mut unm = 0u64;
        for p in parts.into_iter().flatten() {
            out.push_str(&p.text);
            out.push('\x0c');
            if p.unmapped != u32::MAX {
                unm += p.unmapped as u64;
            }
        }
        (out, unm)
    }
}

// ---------------- C ABI (used by the Python binding) ----------------
use std::ffi::{c_char, CStr};

#[no_mangle]
pub extern "C" fn mkfp_open(path: *const c_char) -> *mut Document {
    if path.is_null() {
        return std::ptr::null_mut();
    }
    let p = unsafe { CStr::from_ptr(path) }
        .to_string_lossy()
        .into_owned();
    match std::panic::catch_unwind(|| Document::open(&p)) {
        Ok(Ok(d)) => Box::into_raw(Box::new(d)),
        _ => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn mkfp_open_mem(data: *const u8, len: usize) -> *mut Document {
    if data.is_null() {
        return std::ptr::null_mut();
    }
    let v = unsafe { std::slice::from_raw_parts(data, len) }.to_vec();
    match std::panic::catch_unwind(|| Document::from_bytes(v)) {
        Ok(d) => Box::into_raw(Box::new(d)),
        Err(_) => std::ptr::null_mut(),
    }
}

#[no_mangle]
pub extern "C" fn mkfp_close(d: *mut Document) {
    if !d.is_null() {
        unsafe {
            drop(Box::from_raw(d));
        }
    }
}

#[no_mangle]
pub extern "C" fn mkfp_page_count(d: *const Document) -> i64 {
    if d.is_null() {
        -1
    } else {
        unsafe { &*d }.page_count() as i64
    }
}

#[no_mangle]
pub extern "C" fn mkfp_encrypted(d: *const Document) -> i32 {
    if d.is_null() {
        -1
    } else {
        unsafe { &*d }.doc.encrypted as i32
    }
}

fn give(s: String, len: *mut usize) -> *mut u8 {
    let mut b = s.into_bytes().into_boxed_slice();
    unsafe {
        *len = b.len();
    }
    let p = b.as_mut_ptr();
    std::mem::forget(b);
    p
}

/// UTF-8 text of one page. Free with mkfp_free(ptr, len).
#[no_mangle]
pub extern "C" fn mkfp_page_text(
    d: *const Document,
    i: usize,
    len: *mut usize,
    unmapped: *mut u32,
) -> *mut u8 {
    if d.is_null() || len.is_null() {
        return std::ptr::null_mut();
    }
    let t = unsafe { &*d }.page_text(i);
    if !unmapped.is_null() {
        unsafe {
            *unmapped = t.unmapped;
        }
    }
    give(t.text, len)
}

/// UTF-8 text of all pages joined by form feed. Free with mkfp_free.
#[no_mangle]
pub extern "C" fn mkfp_all_text(
    d: *const Document,
    threads: usize,
    len: *mut usize,
    unmapped: *mut u64,
) -> *mut u8 {
    if d.is_null() || len.is_null() {
        return std::ptr::null_mut();
    }
    let (t, u) = unsafe { &*d }.all_text(threads);
    if !unmapped.is_null() {
        unsafe {
            *unmapped = u;
        }
    }
    give(t, len)
}

#[no_mangle]
pub extern "C" fn mkfp_free(p: *mut u8, len: usize) {
    if !p.is_null() {
        unsafe {
            drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(p, len)));
        }
    }
}

/// Phase timings (ms): open, content decode, scan. For profiling only.
pub fn profile(path: &str) -> (f64, f64, f64, usize) {
    let t0 = std::time::Instant::now();
    let d = Document::open(path).unwrap();
    let open = t0.elapsed().as_secs_f64() * 1e3;
    let (mut dec, mut run, mut bytes) = (0.0, 0.0, 0usize);
    for p in &d.pages {
        let t = std::time::Instant::now();
        let c = d.doc.page_content(p);
        bytes += c.len();
        dec += t.elapsed().as_secs_f64() * 1e3;
        let t = std::time::Instant::now();
        let _ = text::page_text(&d.doc, p, &d.cache);
        run += t.elapsed().as_secs_f64() * 1e3;
    }
    (open, dec, run - dec, bytes)
}
