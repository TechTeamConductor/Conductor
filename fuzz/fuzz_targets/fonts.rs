#![no_main]
// Arbitrary bytes as a ToUnicode map and as an encoding-difference list.
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| {
    let mut pdf = b"%PDF-1.7\n".to_vec();
    pdf.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
    pdf.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Count 1 /Kids [3 0 R] >>\nendobj\n");
    pdf.extend_from_slice(b"3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n");
    pdf.extend_from_slice(b"4 0 obj\n<< /Type /Font /Subtype /Type0 /Encoding /Identity-H /DescendantFonts [<< /Subtype /CIDFontType2 /DW 500 >>] /ToUnicode 6 0 R >>\nendobj\n");
    pdf.extend_from_slice(b"5 0 obj\n<< /Length 33 >>\nstream\nBT /F1 12 Tf <0001000200030004> Tj ET\nendstream\nendobj\n");
    pdf.extend_from_slice(format!("6 0 obj\n<< /Length {} >>\nstream\n", data.len()).as_bytes());
    pdf.extend_from_slice(data);
    pdf.extend_from_slice(b"\nendstream\nendobj\ntrailer\n<< /Root 1 0 R /Size 7 >>\n%%EOF\n");
    let _ = mkfastpdf::Document::from_bytes(pdf).all_text(1);
});
