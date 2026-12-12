#![allow(dead_code)] // each test file uses a different subset of these helpers
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub fn tests_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests")
}

/// Every PDF in the public corpus, sorted by name.
pub fn corpus() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = std::fs::read_dir(tests_dir().join("corpus"))
        .expect("tests/corpus exists (run python3 tests/make_corpus.py)")
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "pdf"))
        .collect();
    v.sort();
    v
}

pub fn golden(pdf: &Path) -> String {
    let name = pdf.file_stem().unwrap().to_string_lossy().into_owned();
    std::fs::read_to_string(tests_dir().join("golden").join(format!("{name}.txt")))
        .expect("golden text")
}

fn words(s: &str) -> HashMap<&str, usize> {
    let mut m = HashMap::new();
    for w in s.split_whitespace() {
        *m.entry(w).or_insert(0) += 1;
    }
    m
}

/// Word recall and precision of `ours` against `reference`, as percentages (multiset match).
pub fn score(ours: &str, reference: &str) -> (f64, f64) {
    let (a, b) = (words(ours), words(reference));
    let hit: usize = a
        .iter()
        .map(|(w, n)| (*n).min(*b.get(w).unwrap_or(&0)))
        .sum();
    let (na, nb): (usize, usize) = (a.values().sum(), b.values().sum());
    let pct = |x: usize, n: usize| {
        if n == 0 {
            100.0
        } else {
            x as f64 * 100.0 / n as f64
        }
    };
    (pct(hit, nb), pct(hit, na))
}
