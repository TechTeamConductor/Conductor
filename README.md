# fastpdf

Fast PDF text extraction: the `page.get_text()` call, on a zero-dependency Rust core (about 500 KB).

```python
import fastpdf
doc = fastpdf.open("drawing.pdf")
for page in doc:
    print(page.get_text())
doc.get_text_all()            # all pages in one native call (fastest)
doc.get_text_all(threads=8)   # all cores
```

## Build

```bash
cd core && cargo build --release        # makes target/release/libfastpdf.{so,dylib} and the fastpdf CLI
python -c "import sys; sys.path.insert(0,'python'); import fastpdf; print(len(fastpdf.open('your.pdf')))"
```

CLI: `core/target/release/fastpdf file.pdf [-t threads] [-o out.txt] [--bench N] [--profile]`

`bench/score.py ours.txt reference.txt` prints word recall and precision between two text files.

See `DESIGN.md` for the architecture and `RESULTS.md` for the measured numbers.

## Comparison with other libraries

Measured on one machine (2 cores, x86-64), from Python, single thread, median of 5 runs, open plus text of every page. Accuracy is word recall / precision against a reference text produced by `pdftotext -raw` (NFKC, whitespace split, multiset). Versions: PyMuPDF 2.2 (MuPDF 1.28.6) and pdf_oxide 0.3.78.

### Speed

| File | Pages | fastpdf | PyMuPDF | pdf_oxide | vs PyMuPDF | vs pdf_oxide |
|---|---|---|---|---|---|---|
| Text book | 625 | 76 ms | 1,013 ms | 3,743 ms | 13.3× | 49× |
| 514 PDFs merged | 1,493 | 174 ms | 2,167 ms | 5,792 ms | 12.5× | 33× |
| Vector-heavy | 3,689 | 18 ms | 396 ms | 339 ms | 22× | 19× |
| CAD drawing set (12 sheets) | 12 | 21 ms | 137 ms | 241 ms | 6.7× | 11.7× |
| CAD drawing set (10 sheets) | 10 | 25 ms | 119 ms | 267 ms | 4.8× | 10.9× |

With both cores, fastpdf reaches about 10–13× over PyMuPDF on the two CAD sets. PyMuPDF and pdf_oxide are single-threaded here.

### Accuracy

| File | fastpdf | PyMuPDF | pdf_oxide |
|---|---|---|---|
| Text book | 99.2 / 99.2 | 100 / 100 | 99.2 / 99.2 |
| 514 PDFs merged | 99.3 / 99.8 | 87.4 / 95.3 | 98.3 / 97.3 |
| Vector-heavy | 100 / 100 | 100 / 100 | 100 / 100 |
| CAD drawing set (12 sheets) | 93.4 / 98.7 | 93.4 / 98.7 | 91.4 / 90.3 |
| CAD drawing set (10 sheets) | 98.6 / 99.7 | 98.6 / 99.7 | 97.0 / 98.6 |

- On the CAD sets fastpdf's words are identical to PyMuPDF's.
- On the merged set PyMuPDF leaves TeX accents unmerged and loses about half the words on 6 pages.
- On the text book PyMuPDF decodes the "ff" ligature in Type3 bitmap fonts, which fastpdf reports as unmapped.

### Size and structure

| | fastpdf | pdf_oxide |
|---|---|---|
| Code | 1,846 lines | 451,920 lines (core) |
| Dependencies | 0 | about 60 direct, 528 in the lock file |
| Library size | 514 KB | 26 MB |

### Why the gap

PyMuPDF and pdf_oxide model the page before reading text off it: they load embedded font files and create an object for every character, and both interpret every drawing instruction. fastpdf streams the content bytes, takes widths and mappings from the font dictionary, and skips everything that is not a text operator. The measured numbers above are the evidence; pdftotext is used only as the accuracy reference.
