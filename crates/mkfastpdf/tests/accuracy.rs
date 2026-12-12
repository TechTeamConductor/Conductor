//! Accuracy gate: word recall and precision against the golden text of every corpus file.
mod common;

#[test]
fn corpus_matches_golden() {
    for pdf in common::corpus() {
        let doc = mkfastpdf::Document::open(pdf.to_str().unwrap()).expect("open");
        let (text, unmapped) = doc.all_text(1);
        let golden = common::golden(&pdf);
        let (recall, precision) = common::score(&text, &golden);
        assert!(
            recall >= 99.9 && precision >= 99.9,
            "{}: recall {recall:.2}% precision {precision:.2}%",
            pdf.display()
        );
        assert_eq!(unmapped, 0, "{}: unmapped glyphs", pdf.display());
        assert_eq!(text, golden, "{}: text differs from golden", pdf.display());
    }
}

#[test]
fn threads_do_not_change_text() {
    for pdf in common::corpus() {
        let doc = mkfastpdf::Document::open(pdf.to_str().unwrap()).expect("open");
        assert_eq!(doc.all_text(1).0, doc.all_text(4).0, "{}", pdf.display());
    }
}
