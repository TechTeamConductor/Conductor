#![no_main]
// Arbitrary bytes as a page content stream inside an otherwise valid file.
use libfuzzer_sys::fuzz_target;

fn wrap(content: &[u8], font_extra: &str, font_stream: &[u8]) -> Vec<u8> {
    let mut pdf = b"%PDF-1.7\n".to_vec();
    let add = |pdf: &mut Vec<u8>, num: usize, dict: &str, stream: Option<&[u8]>| {
        pdf.extend_from_slice(format!("{num} 0 obj\n").as_bytes());
        match stream {
            None => pdf.extend_from_slice(format!("{dict}\nendobj\n").as_bytes()),
            Some(s) => {
                pdf.extend_from_slice(format!("<< {dict} /Length {} >>\nstream\n", s.len()).as_bytes());
                pdf.extend_from_slice(s);
                pdf.extend_from_slice(b"\nendstream\nendobj\n");
            }
        }
    };
    add(&mut pdf, 1, "<< /Type /Catalog /Pages 2 0 R >>", None);
    add(&mut pdf, 2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>", None);
    add(&mut pdf, 3, "<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>", None);
    add(&mut pdf, 4, &format!("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica {font_extra} >>"), None);
    add(&mut pdf, 5, "", Some(content));
    add(&mut pdf, 6, "", Some(font_stream));
    pdf.extend_from_slice(b"trailer\n<< /Root 1 0 R /Size 7 >>\n%%EOF\n");
    pdf
}

fuzz_target!(|data: &[u8]| {
    let doc = mkfastpdf::Document::from_bytes(wrap(data, "", b""));
    let _ = doc.all_text(1);
});
