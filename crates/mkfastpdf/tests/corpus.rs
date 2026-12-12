//! Robustness gate: every corpus file opens and extracts without a panic, inside a time limit.
mod common;
use std::time::{Duration, Instant};

#[test]
fn no_panic_and_no_hang_on_any_file() {
    let files = common::corpus();
    assert!(!files.is_empty());
    for pdf in files {
        let t = Instant::now();
        let doc = mkfastpdf::Document::open(pdf.to_str().unwrap()).expect("open");
        for i in 0..doc.page_count() {
            let page = doc.page_text(i);
            assert_ne!(
                page.unmapped,
                u32::MAX,
                "{} page {i}: panic caught inside extraction",
                pdf.display()
            );
        }
        assert!(
            t.elapsed() < Duration::from_secs(10),
            "{} took {:?}",
            pdf.display(),
            t.elapsed()
        );
    }
}

#[test]
fn damaged_input_never_panics() {
    let good = std::fs::read(
        common::corpus()
            .iter()
            .find(|p| p.ends_with("plain.pdf"))
            .unwrap(),
    )
    .unwrap();
    for cut in [0, 1, 8, good.len() / 3, good.len() / 2, good.len() - 5] {
        let doc = mkfastpdf::Document::from_bytes(good[..cut].to_vec());
        let _ = doc.all_text(1);
    }
    let mut flipped = good.clone();
    for i in (0..flipped.len()).step_by(7) {
        flipped[i] ^= 0x55;
    }
    let _ = mkfastpdf::Document::from_bytes(flipped).all_text(1);
    let _ = mkfastpdf::Document::from_bytes(Vec::new()).all_text(1);
}

#[test]
fn empty_input_and_page_bounds() {
    let doc = mkfastpdf::Document::from_bytes(Vec::new());
    assert_eq!(doc.page_count(), 0);
    assert_eq!(doc.page_text(5).text, "");
}
