# MK Fast PDF

[![CI](https://github.com/TechTeamConductor/mkfastpdf/actions/workflows/ci.yml/badge.svg)](https://github.com/TechTeamConductor/mkfastpdf/actions/workflows/ci.yml)
[![Security](https://github.com/TechTeamConductor/mkfastpdf/actions/workflows/security.yml/badge.svg)](https://github.com/TechTeamConductor/mkfastpdf/actions/workflows/security.yml)
[![License](https://img.shields.io/badge/license-MIT%20OR%20Apache--2.0-blue)](#license)

Fast PDF text extraction. `mkfastpdf` is a Rust library with **zero dependencies** (about 500 KB), a command-line tool, and a Python package that calls `page.get_text()` and gets the text back in a fraction of the usual time.

- **Fast.** It reads the content stream as bytes and never builds a page model: no embedded font files are loaded and no object is created per character. See [how it works](DESIGN.md).
- **Small.** About 1,800 lines of Rust, a 514 KB library, no third-party crates in the core.
- **Honest.** A glyph that cannot be mapped to Unicode is counted and reported, never guessed into a wrong letter.
- **Robust.** Damaged files are repaired where possible; no input panics or hangs the process. Tested on 523 real-world PDFs, with a fuzz run in CI on every parser change.

> Status: pre-release (0.x). Text extraction is complete for the common cases. Word and block positions, reading-order sorting and encryption are not built yet (see [RESULTS.md](RESULTS.md)).

## Install

Releases are published to PyPI and crates.io from 0.1.0. Until then, build from source:

```bash
cargo build --release                                   # core library and the mkfastpdf command
pip install maturin && maturin develop --release        # Python package, into the active virtualenv
```

When published:

```bash
pip install mkfastpdf          # Python 3.9 and newer, one wheel per platform
cargo add mkfastpdf            # Rust library
cargo install mkfastpdf-cli    # command-line tool
```

## Use

### Python

```python
import mkfastpdf

doc = mkfastpdf.open("drawing.pdf")
for page in doc:
    print(page.get_text())

doc.get_text_all()             # all pages in one native call (fastest), joined by form feed
doc.get_text_all(threads=8)    # all cores
doc.unmapped                   # glyphs with no Unicode mapping, counted not guessed
```

### Rust

```rust
let doc = mkfastpdf::Document::open("drawing.pdf")?;
let (text, unmapped) = doc.all_text(1);   // 1 thread; pages joined by form feed
```

### Command line

```bash
mkfastpdf file.pdf                  # text to standard output
mkfastpdf file.pdf -t 8 -o out.txt  # eight threads, to a file
```

## Output

Text is in content-stream order, one line per text line. A new line starts when the baseline moves by more than half the font size. A space is added when the gap to the previous glyph exceeds 0.15 of the font size. Details are in [DESIGN.md](DESIGN.md).

## Repository layout

| Path | What is in it |
|---|---|
| `crates/mkfastpdf` | the core library (no dependencies) and its C interface |
| `crates/mkfastpdf-cli` | the `mkfastpdf` command |
| `python` | the PyO3 binding and the Python package |
| `tests` | generated test corpus, golden text and the generator |
| `fuzz` | fuzz targets for the file, inflate, content and font code |
| `bench` | accuracy scoring and the instruction-count speed gate |

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup and the CI gates, [SECURITY.md](SECURITY.md) for reporting a vulnerability, and [CHANGELOG.md](CHANGELOG.md) for releases.

## License

Licensed under either of [Apache License 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT) at your option.

## Comparison with other libraries

Measured on one machine (2 cores, x86-64), from Python, single thread, median of 5 runs, open plus text of every page. Accuracy is word recall / precision against a reference text produced by `pdftotext -raw` (NFKC, whitespace split, multiset). Versions: PyMuPDF 2.2 (MuPDF 1.28.6) and pdf_oxide 0.3.78.

### Speed

| File | Pages | mkfastpdf | PyMuPDF | pdf_oxide | vs PyMuPDF | vs pdf_oxide |
|---|---|---|---|---|---|---|
| Text book | 625 | 76 ms | 1,013 ms | 3,743 ms | 13.3× | 49× |
| 514 PDFs merged | 1,493 | 174 ms | 2,167 ms | 5,792 ms | 12.5× | 33× |
| Vector-heavy | 3,689 | 18 ms | 396 ms | 339 ms | 22× | 19× |
| CAD drawing set (12 sheets) | 12 | 21 ms | 137 ms | 241 ms | 6.7× | 11.7× |
| CAD drawing set (10 sheets) | 10 | 25 ms | 119 ms | 267 ms | 4.8× | 10.9× |

With both cores, mkfastpdf reaches about 10–13× over PyMuPDF on the two CAD sets. PyMuPDF and pdf_oxide are single-threaded here.

### Accuracy

| File | mkfastpdf | PyMuPDF | pdf_oxide |
|---|---|---|---|
| Text book | 99.2 / 99.2 | 100 / 100 | 99.2 / 99.2 |
| 514 PDFs merged | 99.3 / 99.8 | 87.4 / 95.3 | 98.3 / 97.3 |
| Vector-heavy | 100 / 100 | 100 / 100 | 100 / 100 |
| CAD drawing set (12 sheets) | 93.4 / 98.7 | 93.4 / 98.7 | 91.4 / 90.3 |
| CAD drawing set (10 sheets) | 98.6 / 99.7 | 98.6 / 99.7 | 97.0 / 98.6 |

- On the CAD sets mkfastpdf's words are identical to PyMuPDF's.
- On the merged set PyMuPDF leaves TeX accents unmerged and loses about half the words on 6 pages.
- On the text book PyMuPDF decodes the "ff" ligature in Type3 bitmap fonts, which mkfastpdf reports as unmapped.

### Size and structure

| | mkfastpdf | pdf_oxide |
|---|---|---|
| Code | 1,846 lines | 451,920 lines (core) |
| Dependencies | 0 | about 60 direct, 528 in the lock file |
| Library size | 514 KB | 26 MB |

### Why the gap

PyMuPDF and pdf_oxide model the page before reading text off it: they load embedded font files and create an object for every character, and both interpret every drawing instruction. mkfastpdf streams the content bytes, takes widths and mappings from the font dictionary, and skips everything that is not a text operator. The measured numbers above are the evidence; pdftotext is used only as the accuracy reference.
