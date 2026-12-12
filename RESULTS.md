# mkfastpdf: results

Workspace: 2 cores, x86-64. All times are the median of 5–9 runs and cover open + text of every page, single thread unless stated. Comparisons with other extractors are in `README.md`.

## Speed

| File | Pages | Size | **mkfastpdf** |
|---|---|---|---|
| textbook.pdf (dense text) | 625 | 2.6 MB | **68 ms** |
| mega.pdf (514 real PDFs merged) | 1,493 | 27 MB | **157 ms** |
| mega_objstm.pdf (same, object streams) | 1,493 | 24 MB | **160 ms** |
| twemoji.pdf (vector heavy) | 3,689 | 6.9 MB | **8.6 ms** |
| novato.pdf (CAD set) | 12 | 14.6 MB | **17.4 ms** |
| victorville.pdf (CAD set) | 10 | 3.0 MB | **20 ms** |

All cores (2 here; reported separately, never mixed into the single-thread claim): textbook 36 ms, mega 103 ms, twemoji 6.5 ms, victorville 10 ms.

From Python (the way a user calls it): textbook 72 ms, mega 166 ms, novato 20 ms, victorville 22 ms. The ctypes binding adds almost nothing.

## Accuracy (word multiset vs the reference text, NFKC)

| File | Recall | Precision |
|---|---|---|
| textbook | 99.20% | 99.23% |
| mega (514 documents, many font types) | 99.29% | 99.82% |
| victorville (CAD) | 98.64% | 99.66% |
| novato (CAD) | 93.39% | 98.68% |

- The textbook residue is a reference-text artefact: it emits raw control byte 0x1B for the "ff" ligature in Type3 bitmap fonts, and mkfastpdf reports that glyph as unmapped instead.
- On the CAD sets, the main difference is dimension strings. mkfastpdf keeps `13'-4"` as one word, and the reference text splits it into `13 ' - 4 "`. mkfastpdf also splits letter-spaced titles ("J O R D A N") by its 0.15 em rule. The reference is not ground truth.
- Unmapped glyphs are counted and returned (`page.unmapped`), never guessed into wrong letters.

## Robustness

All 523 real PDFs on this system gave 0 crashes, 0 hangs and 0 caught page panics in 3.2 s total, including process start-up. One further path was a broken symlink that cannot be opened by any tool.

## Footprint

| | mkfastpdf |
|---|---|
| Library | 514 KB shared library, 0 crate dependencies |
| Peak memory, textbook | 13 MB |
| Peak memory, mega | 30 MB |
| Peak memory, novato | 13 MB |
| Source | 1,846 lines of Rust |

## What moved the numbers (in order)

1. **Text-only scanner, no font programs, no page model.** First build: textbook 95 ms, mega 241 ms.
2. **Pages with no font and no form resources are skipped without decoding.** twemoji 128 → 10 ms.
3. **Only the first glyph of a string decides space or newline,** because the rest follow on from the advance. Inside one `TJ`, the gap between strings is just the kern number.
4. **Per-run font-name cache.** Font lookup was 45% of instructions on mega.
5. **Table-driven inflate** at 698 MB/s on CAD streams.
6. **Memory-mapped input,** so only touched pages are read. Novato open went from 7.2 to 1.1 ms.
7. **Number ring** instead of an operand stack, so path coordinates never allocate.

## What's left

- **Inflate is about 30–50% of the remaining time.** A faster decoder is the next lever, worth about 1.3×.
- **Type3 bitmap fonts with numeric glyph names** follow the base encoding. Ligature slots in Cork-encoded TeX fonts come out unmapped.
- **Not built yet:** `get_text("dict")` with boxes, reading-order sort, encryption, rendering. Encrypted files report `is_encrypted` and return no text.
