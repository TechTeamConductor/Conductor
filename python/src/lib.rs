//! PyO3 binding. All extraction logic lives in the dependency-free `mkfastpdf` crate.
use pyo3::exceptions::PyOSError;
use pyo3::prelude::*;

#[pyclass(name = "Document", module = "mkfastpdf._native", frozen)]
struct Document {
    inner: mkfastpdf::Document,
}

#[pymethods]
impl Document {
    #[new]
    #[pyo3(signature = (path=None, data=None))]
    fn new(path: Option<String>, data: Option<Vec<u8>>) -> PyResult<Self> {
        let inner = match (path, data) {
            (_, Some(d)) => mkfastpdf::Document::from_bytes(d),
            (Some(p), None) => mkfastpdf::Document::open(&p)
                .map_err(|e| PyOSError::new_err(format!("cannot open {p:?}: {e}")))?,
            (None, None) => return Err(PyOSError::new_err("a path or data is required")),
        };
        Ok(Document { inner })
    }

    #[getter]
    fn page_count(&self) -> usize {
        self.inner.page_count()
    }

    #[getter]
    fn is_encrypted(&self) -> bool {
        self.inner.doc.encrypted
    }

    /// (text, unmapped glyph count) for one page.
    fn page_text(&self, py: Python<'_>, i: usize) -> (String, u32) {
        let t = py.detach(|| self.inner.page_text(i));
        (t.text, t.unmapped)
    }

    /// (text of all pages joined by form feed, unmapped glyph count).
    fn all_text(&self, py: Python<'_>, threads: usize) -> (String, u64) {
        py.detach(|| self.inner.all_text(threads.max(1)))
    }
}

#[pymodule]
fn _native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<Document>()?;
    Ok(())
}
