#!/usr/bin/env python3
"""Generate the public test corpus and its golden text. Standard library only.

    python3 tests/make_corpus.py                 # rewrites tests/corpus/*.pdf and tests/golden/*.txt
    python3 tests/make_corpus.py --big OUT.pdf   # one large synthetic file, for speed measurements

Every file is built from text this script knows, so the golden text is the true text, not another tool's output.
"""
import os
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
WIDTHS = "[" + " ".join(["278" if c == 32 else "556" for c in range(32, 127)]) + "]"


def esc(s):
    return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def page_lines(n):
    """(content-stream operators, expected text lines) for one page of the plain document."""
    ops, text = [], []

    def line(y, operator, expected):
        ops.append(f"1 0 0 1 72 {y} Tm {operator}")
        text.append(expected)

    line(720, f"({esc(f'Page {n} of the plain test document')}) Tj", f"Page {n} of the plain test document")
    line(700, "(The quick brown fox jumps over the lazy dog) Tj", "The quick brown fox jumps over the lazy dog")
    line(680, f"({esc('Total (net): 42 + 7 = 49')}) Tj", "Total (net): 42 + 7 = 49")
    line(660, "[(Kern) -20 (ing) ( works)] TJ", "Kerning works")
    line(640, "[(Hello) -300 (World)] TJ", "Hello World")
    return "BT /F1 12 Tf " + " ".join(ops) + " ET", text


class Pdf:
    """Minimal writer: numbered objects, a classic xref table or an xref stream with object streams."""

    def __init__(self):
        self.objs = {}  # number -> (dict text, stream bytes or None)

    def add(self, num, dict_text, stream=None):
        self.objs[num] = (dict_text, stream)

    def classic(self):
        out = bytearray(b"%PDF-1.7\n")
        offs = {}
        for n in sorted(self.objs):
            d, s = self.objs[n]
            offs[n] = len(out)
            out += f"{n} 0 obj\n".encode()
            if s is None:
                out += d.encode() + b"\nendobj\n"
            else:
                out += d[:-2].encode() + f" /Length {len(s)} >>\nstream\n".encode() + s + b"\nendstream\nendobj\n"
        size = max(self.objs) + 1
        xref = len(out)
        out += f"xref\n0 {size}\n0000000000 65535 f \n".encode()
        for n in range(1, size):
            out += f"{offs[n]:010d} 00000 n \n".encode()
        out += f"trailer\n<< /Size {size} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
        return bytes(out)

    def with_object_streams(self):
        """Dictionaries go into one compressed object stream; content streams stay direct."""
        direct = [n for n in sorted(self.objs) if self.objs[n][1] is not None]
        packed = [n for n in sorted(self.objs) if self.objs[n][1] is None]
        stm_num, xref_num = max(self.objs) + 1, max(self.objs) + 2
        head, body = "", ""
        for n in packed:
            head += f"{n} {len(body)} "
            body += self.objs[n][0] + "\n"
        data = zlib.compress((head + body).encode())
        out = bytearray(b"%PDF-1.7\n")
        offs = {}
        for n in direct:
            d, s = self.objs[n]
            offs[n] = len(out)
            out += f"{n} 0 obj\n".encode() + d[:-2].encode() + f" /Length {len(s)} >>\nstream\n".encode() + s + b"\nendstream\nendobj\n"
        offs[stm_num] = len(out)
        out += (f"{stm_num} 0 obj\n<< /Type /ObjStm /N {len(packed)} /First {len(head)} /Filter /FlateDecode /Length {len(data)} >>\nstream\n").encode()
        out += data + b"\nendstream\nendobj\n"
        rows = bytearray()
        for n in range(xref_num + 1):
            if n == 0:
                rows += bytes([0, 0, 0, 0])
            elif n in offs or n == xref_num:
                off = len(out) if n == xref_num else offs[n]
                rows += bytes([1]) + off.to_bytes(2, "big") + bytes([0])
            else:
                rows += bytes([2]) + stm_num.to_bytes(2, "big") + bytes([packed.index(n)])
        xdata = zlib.compress(bytes(rows))
        xoff = len(out)
        out += (f"{xref_num} 0 obj\n<< /Type /XRef /Size {xref_num + 1} /W [1 2 1] /Root 1 0 R /Filter /FlateDecode /Length {len(xdata)} >>\nstream\n").encode()
        out += xdata + b"\nendstream\nendobj\n"
        out += f"startxref\n{xoff}\n%%EOF\n".encode()
        return bytes(out)


def flate(text):
    return zlib.compress(text.encode("latin-1"))


def plain_document(pages, compress=False):
    """Pages with one simple Type1 font. Returns (Pdf, golden text)."""
    pdf = Pdf()
    kids = " ".join(f"{4 + 2 * i} 0 R" for i in range(pages))
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, f"<< /Type /Pages /Count {pages} /Kids [{kids}] >>")
    pdf.add(3, f"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 /Widths {WIDTHS} >>")
    golden = ""
    for i in range(pages):
        ops, lines = page_lines(i + 1)
        pdf.add(4 + 2 * i, f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {5 + 2 * i} 0 R >>")
        pdf.add(5 + 2 * i, "<< " + ("/Filter /FlateDecode " if compress else "") + ">>", flate(ops) if compress else ops.encode("latin-1"))
        golden += "\n".join(lines) + "\n\x0c"
    return pdf, golden


def vector_document():
    """Two path-only pages (no resources), then a page with a font and a drawing around one title."""
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Count 3 /Kids [4 0 R 6 0 R 8 0 R] >>")
    pdf.add(3, f"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 /Widths {WIDTHS} >>")
    path = "\n".join(f"{i} {i * 2} m {i + 40} {i * 2 + 10} l S 10 10 30 30 re f" for i in range(300))
    pdf.add(4, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>")
    pdf.add(5, "<< >>", path.encode())
    pdf.add(6, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R >>")
    pdf.add(7, "<< >>", path.encode())
    pdf.add(8, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 9 0 R >>")
    pdf.add(9, "<< >>", (path + "\nBT /F1 14 Tf 1 0 0 1 72 700 Tm (Drawing title) Tj ET\n" + path).encode())
    return pdf, "\x0c\x0cDrawing title\n\x0c"


def cid_document():
    """A two-byte font (Identity-H) with no embedded program: widths and Unicode come from the font dictionary."""
    text = "Hello CID font"
    chars = sorted(set(text))
    code = {c: i + 1 for i, c in enumerate(chars)}
    cmap = ("/CIDInit /ProcSet findresource begin 12 dict begin begincmap\n1 begincodespacerange <0000> <FFFF> endcodespacerange\n"
            f"{len(chars)} beginbfchar\n" + "\n".join(f"<{code[c]:04X}> <{ord(c):04X}>" for c in chars) + "\nendbfchar\nendcmap end end")
    pdf = Pdf()
    pdf.add(1, "<< /Type /Catalog /Pages 2 0 R >>")
    pdf.add(2, "<< /Type /Pages /Count 1 /Kids [3 0 R] >>")
    pdf.add(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 7 0 R >>")
    pdf.add(4, "<< /Type /Font /Subtype /Type0 /BaseFont /TestCID /Encoding /Identity-H /DescendantFonts [5 0 R] /ToUnicode 6 0 R >>")
    pdf.add(5, "<< /Type /Font /Subtype /CIDFontType2 /BaseFont /TestCID /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 600 >>")
    pdf.add(6, "<< >>", cmap.encode())
    hexa = "".join(f"{code[c]:04X}" for c in text)
    pdf.add(7, "<< >>", f"BT /F1 12 Tf 1 0 0 1 72 700 Tm <{hexa}> Tj ET".encode())
    return pdf, text + "\n\x0c"


def write(path, data, mode="wb"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, mode) as f:
        f.write(data)


def build_corpus():
    corpus, gold = os.path.join(HERE, "corpus"), os.path.join(HERE, "golden")
    pdf, g = plain_document(3)
    write(os.path.join(corpus, "plain.pdf"), pdf.classic())
    write(os.path.join(gold, "plain.txt"), g, "w")
    write(os.path.join(corpus, "flate.pdf"), plain_document(40, compress=True)[0].classic())
    write(os.path.join(gold, "flate.txt"), plain_document(40, compress=True)[1], "w")
    pdf, g = plain_document(12, compress=True)
    write(os.path.join(corpus, "objstm.pdf"), pdf.with_object_streams())
    write(os.path.join(gold, "objstm.txt"), g, "w")
    pdf, g = plain_document(3)
    broken = pdf.classic().replace(b"startxref\n", b"startxref\n9999")
    write(os.path.join(corpus, "broken.pdf"), broken)
    write(os.path.join(gold, "broken.txt"), g, "w")
    pdf, g = vector_document()
    write(os.path.join(corpus, "vector.pdf"), pdf.classic())
    write(os.path.join(gold, "vector.txt"), g, "w")
    pdf, g = cid_document()
    write(os.path.join(corpus, "cid.pdf"), pdf.classic())
    write(os.path.join(gold, "cid.txt"), g, "w")


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--big":
        write(sys.argv[2], plain_document(400, compress=True)[0].with_object_streams())
    else:
        build_corpus()
        print("wrote", len([f for f in os.listdir(os.path.join(HERE, "corpus")) if f.endswith(".pdf")]), "PDFs")
