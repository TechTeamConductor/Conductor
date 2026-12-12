use std::time::Instant;
fn main() {
    let a: Vec<String> = std::env::args().collect();
    if a.len() < 2 {
        eprintln!("usage: mkfastpdf file.pdf [-t threads] [-o out.txt] [--bench N]");
        std::process::exit(2);
    }
    let mut threads = 1;
    let mut out: Option<String> = None;
    let mut bench = 0usize;
    let mut i = 2;
    while i < a.len() {
        match a[i].as_str() {
            "-t" => {
                threads = a.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(1);
                i += 1;
            }
            "-o" => {
                out = a.get(i + 1).cloned();
                i += 1;
            }
            "--bench" => {
                bench = a.get(i + 1).and_then(|v| v.parse().ok()).unwrap_or(5);
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }
    if a.iter().any(|x| x == "--profile") {
        let p = mkfastpdf::profile(&a[1]);
        println!(
            "open {:.1} ms, decode {:.1} ms, scan {:.1} ms, content {} MB",
            p.0,
            p.1,
            p.2,
            p.3 / 1_000_000
        );
        return;
    }
    if bench > 0 {
        let mut ts = Vec::new();
        let mut last = (0usize, 0usize, 0u64);
        for _ in 0..bench {
            let t = Instant::now();
            let d = mkfastpdf::Document::open(&a[1]).expect("open");
            let (s, u) = d.all_text(threads);
            ts.push(t.elapsed().as_secs_f64() * 1000.0);
            last = (d.page_count(), s.len(), u);
        }
        ts.sort_by(|x, y| x.partial_cmp(y).unwrap());
        println!("{{\"file\":\"{}\",\"pages\":{},\"bytes\":{},\"unmapped\":{},\"threads\":{},\"median_ms\":{:.2},\"min_ms\":{:.2}}}", a[1], last.0, last.1, last.2, threads, ts[ts.len() / 2], ts[0]);
        return;
    }
    let d = mkfastpdf::Document::open(&a[1]).expect("open");
    let (s, u) = d.all_text(threads);
    if u > 0 {
        eprintln!("unmapped glyphs: {}", u);
    }
    match out {
        Some(o) => std::fs::write(o, s).expect("write"),
        None => print!("{}", s),
    }
}
