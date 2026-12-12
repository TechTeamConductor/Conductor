#![no_main]
// Arbitrary bytes as a whole file: xref tables and streams, repair, the page tree.
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let doc = mkfastpdf::Document::from_bytes(data.to_vec());
    let _ = doc.page_count();
    let _ = doc.all_text(1);
});
