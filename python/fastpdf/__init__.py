"""fastpdf: simple text extraction on a dependency-free Rust core.

    import fastpdf
    doc = fastpdf.open("file.pdf")
    doc.page_count, len(doc)
    doc[0].get_text()          # one page
    doc.get_text_all()         # all pages, one native call, pages joined by form feed
"""
import ctypes, os, sys

_here = os.path.dirname(os.path.abspath(__file__))
_names = {"darwin": "libfastpdf.dylib", "win32": "fastpdf.dll"}.get(sys.platform, "libfastpdf.so")
_cands = [os.environ.get("FASTPDF_LIB", ""), os.path.join(_here, _names),
          os.path.join(_here, "..", "..", "core", "target", "release", _names)]
_lib = None
for _p in _cands:
    if _p and os.path.exists(_p):
        _lib = ctypes.CDLL(_p); break
if _lib is None:
    raise ImportError("fastpdf native library not found; build core/ with `cargo build --release` or set FASTPDF_LIB")

_vp, _sz = ctypes.c_void_p, ctypes.c_size_t
_lib.fp_open.restype = _vp; _lib.fp_open.argtypes = [ctypes.c_char_p]
_lib.fp_open_mem.restype = _vp; _lib.fp_open_mem.argtypes = [ctypes.c_char_p, _sz]
_lib.fp_close.argtypes = [_vp]
_lib.fp_page_count.restype = ctypes.c_int64; _lib.fp_page_count.argtypes = [_vp]
_lib.fp_encrypted.restype = ctypes.c_int; _lib.fp_encrypted.argtypes = [_vp]
_lib.fp_page_text.restype = ctypes.POINTER(ctypes.c_char)
_lib.fp_page_text.argtypes = [_vp, _sz, ctypes.POINTER(_sz), ctypes.POINTER(ctypes.c_uint32)]
_lib.fp_all_text.restype = ctypes.POINTER(ctypes.c_char)
_lib.fp_all_text.argtypes = [_vp, _sz, ctypes.POINTER(_sz), ctypes.POINTER(ctypes.c_uint64)]
_lib.fp_free.argtypes = [ctypes.POINTER(ctypes.c_char), _sz]


def _take(ptr, n):
    try:
        return ctypes.string_at(ptr, n.value).decode("utf-8", "replace")
    finally:
        _lib.fp_free(ptr, n.value)


class Page:
    def __init__(self, doc, number):
        self.parent, self.number = doc, number
        self.unmapped = 0

    def get_text(self, option="text"):
        if option != "text":
            raise NotImplementedError("only get_text('text') is implemented")
        n, u = _sz(), ctypes.c_uint32()
        s = _take(_lib.fp_page_text(self.parent._h, self.number, ctypes.byref(n), ctypes.byref(u)), n)
        self.unmapped = u.value  # glyphs with no Unicode mapping (reported, never guessed)
        return s


class Document:
    def __init__(self, filename=None, stream=None):
        if stream is not None:
            data = bytes(stream)
            self._h = _lib.fp_open_mem(data, len(data))
        else:
            self._h = _lib.fp_open(os.fsencode(filename))
        if not self._h:
            raise RuntimeError(f"cannot open {filename!r}")
        self.name = filename

    @property
    def page_count(self):
        return _lib.fp_page_count(self._h)

    @property
    def is_encrypted(self):
        return bool(_lib.fp_encrypted(self._h))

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
        """All pages in one native call; pages joined by form feed. threads>1 uses that many cores."""
        n, u = _sz(), ctypes.c_uint64()
        s = _take(_lib.fp_all_text(self._h, threads, ctypes.byref(n), ctypes.byref(u)), n)
        self.unmapped = u.value
        return s

    def close(self):
        if getattr(self, "_h", None):
            _lib.fp_close(self._h); self._h = None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()

    def __del__(self):
        self.close()


def open(filename=None, stream=None):
    return Document(filename, stream)
