# mkfastpdf: design

Goal: the most-used text call, `page.get_text()`, done at least 10× faster than the standard full-featured extractor, in the lightest package possible, callable from Python.

## 1. Audit: what a conventional extractor does for `get_text()`

A conventional extractor runs a full text-device pipeline for every page:

1. Parse the xref and load the page tree.
2. Run the whole content stream through the interpreter, including every path, image and colour operator, even though text needs none of them.
3. **Load each embedded font program** to get glyph metrics and bounding boxes for every character.
4. Build a page model: one heap struct per character (bbox, quad, origin, font, colour), grouped into spans, lines and blocks.
5. Walk that structure to print text, then copy it into a Python string.

Steps 2–4 do work whose result plain text throws away: geometry for every char, fonts parsed only for metrics, and path operators interpreted only to be skipped.

Test files used here (all kept outside the repository, in `corpus/`):

| File | Pages | Size |
|---|---|---|
| textbook.pdf (dense text) | 625 | 2.6 MB |
| mega.pdf (514 real PDFs merged) | 1,493 | 27 MB |
| mega_objstm.pdf (same, object streams) | 1,493 | 24 MB |
| twemoji.pdf (vector heavy) | 3,689 | 6.9 MB |
| novato.pdf (CAD drawing set) | 12 | 14.6 MB |
| victorville.pdf (CAD drawing set) | 10 | 3.0 MB |

Comparisons against other extractors are in `README.md`.

## 2. The inversion

A conventional extractor models the page and then reads text off the model. **mkfastpdf streams the bytes and never models the page.**

- **No font programs.** Advances come from the font dict's `/Widths` (or `/W` for CID fonts), which the PDF already provides. Characters map through `/ToUnicode`, else `/Encoding` + `/Differences` glyph names, else the standard encodings. A font rasteriser is never needed.
- **No per-char objects.** Text is written straight into one output buffer. Only the current pen position and the previous glyph end are kept to decide on space and newline.
- **Skip, don't interpret.** The content scanner tokenises everything but acts on text operators only (`BT ET Tf Tj TJ ' " Td TD Tm T* TL Tc Tw Tz Ts cm q Q Do`). Numbers are parsed lazily, only when a text operator consumes them, so path-heavy drawings cost a byte scan.
- **Lazy document.** Read the xref (tables, streams, object streams), the page tree, and only the objects that page text touches. Each font decode table is built once per font object and shared across pages.
- **Pages are independent**, so they can be extracted in parallel. Single-thread speed is reported separately.

## 3. Budgets (hard numbers)

| Budget | Target |
|---|---|
| Speed, single thread | ≥ 10× the baseline extractor on textbook and mega |
| Speed, all cores | reported separately, never mixed into the 10× claim |
| Binary | ≤ 1 MB shared library, 0 Rust crate dependencies |
| Memory | ≤ file size + output size + 16 MB |
| Accuracy | ≥ 99% word recall and precision against the reference text on textbook and mega |
| Robustness | 0 crashes and 0 hangs on all 514 real PDFs in the corpus |
| Silent errors | a font that cannot be mapped is **reported** (count of unmapped glyphs per page), never guessed into wrong letters |

## 4. Rival designs and the deciding test

| | Design | Bet |
|---|---|---|
| A | Port the owned-object-tree reader from the door takeoff engine (HashMap dicts, own inflate) and add text operators | simplest; already proven on CAD sets |
| B | Zero-copy: the lexer borrows from the file buffer, dicts are small vectors, content scanner skips non-text ops without parsing numbers | removes allocation, the usual hidden cost |
| C | B + pages in parallel (std::thread, no crates) | uses all cores |

Inflate is a separate rival: **own inflate** vs **a system compression library via FFI** (keeps 0 crate deps). Decided by MB/s on the corpus streams.

**Deciding test:** same corpus, same output checks, median of 5 runs. Choose the fastest design that passes the accuracy gate. If no design reaches 10× single-thread, report the measured multiple honestly and name the remaining cost.

## 5. Output contract (matches the default `get_text()` shape)

- Content-stream order, not reading order.
- One `\n` per text line. A new line starts when the baseline moves by more than half the font size.
- A space is inserted when the gap to the previous glyph exceeds 0.15 × font size, or when the PDF draws a real space.
- Pages are joined with form feed `\f` in the batch call.

## 6. Python surface (small subset)

```python
import mkfastpdf
doc = mkfastpdf.open("file.pdf")
doc.page_count, len(doc)
doc[i].get_text()          # one page
doc.get_text_all()         # all pages, one native call (fastest path)
```

The binding is a C ABI shared library loaded with `ctypes`. It needs no PyO3 and no build step for the user. A maturin wheel is the packaging step once network access is available.

## 7. Gate (must pass before any speed claim)

1. Accuracy: word recall and precision against the reference text ≥ 99% on textbook and mega.
2. Robustness: every one of the 514 corpus PDFs opens and extracts with no crash, under a time limit.
3. Speed table: single-thread and multi-thread, median of 5.

## 8. Out of scope for this step

Rendering, images, editing, saving, encryption (beyond reporting it), `get_text("dict")` with bboxes, and reading-order sort. Those come after the core passes the gate.
