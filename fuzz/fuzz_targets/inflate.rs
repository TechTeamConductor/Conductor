#![no_main]
// Arbitrary bytes as a compressed stream.
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let _ = mkfastpdf::inflate::inflate(data);
});
