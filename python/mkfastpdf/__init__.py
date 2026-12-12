"""mkfastpdf: fast PDF text extraction on a dependency-free Rust core.

    import mkfastpdf
    doc = mkfastpdf.open("file.pdf")
    doc.page_count, len(doc)
    doc[0].get_text()          # one page
    doc.get_text_all()         # all pages, one native call, pages joined by form feed
"""
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as _version

try:
    from ._native import Document as _Native
except ImportError:  # no compiled extension: fall back to the C interface via ctypes
    from ._ctypes import Document, Page, open
else:
    class Page:
        def __init__(self, doc, number):
            self.parent, self.number = doc, number
            self.unmapped = 0

        def get_text(self, option="text"):
            if option != "text":
                raise NotImplementedError("only get_text('text') is implemented")
            text, self.unmapped = self.parent._doc.page_text(self.number)  # unmapped = glyphs with no Unicode mapping
            return text

    class Document:
        def __init__(self, filename=None, stream=None):
            self._doc = _Native(path=None if filename is None else str(filename), data=None if stream is None else bytes(stream))
            self.name = filename
            self.unmapped = 0

        @property
        def page_count(self):
            return self._doc.page_count

        @property
        def is_encrypted(self):
            return self._doc.is_encrypted

        def __len__(self):
            return self.page_count

        def __getitem__(self, i):
            n = self.page_count
            if i < 0:
                i += n
            if not 0 <= i < n:
                raise IndexError("page number out of range")
            return Page(self, i)

        def __iter__(self):
            return (Page(self, i) for i in range(self.page_count))

        def load_page(self, i):
            return self[i]

        def get_text_all(self, threads=1):
            """All pages in one native call, joined by form feed. threads > 1 uses that many cores."""
            text, self.unmapped = self._doc.all_text(threads)
            return text

        def close(self):
            pass  # memory is released when the object is garbage collected

        def __enter__(self):
            return self

        def __exit__(self, *a):
            self.close()

    def open(filename=None, stream=None):
        return Document(filename, stream)

try:
    __version__ = _version("mkfastpdf")
except PackageNotFoundError:
    __version__ = "0+unknown"

__all__ = ["Document", "Page", "__version__", "open"]
