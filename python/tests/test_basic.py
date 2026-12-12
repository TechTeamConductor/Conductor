import pathlib

import mkfastpdf
import pytest

ROOT = pathlib.Path(__file__).resolve().parents[2] / "tests"
CORPUS = sorted((ROOT / "corpus").glob("*.pdf"))


def golden(name):
    return (ROOT / "golden" / f"{name}.txt").read_text(encoding="utf-8")


@pytest.mark.parametrize("pdf", CORPUS, ids=lambda p: p.name)
def test_matches_golden(pdf):
    doc = mkfastpdf.open(pdf)
    assert doc.get_text_all() == golden(pdf.stem)


@pytest.mark.parametrize("pdf", CORPUS, ids=lambda p: p.name)
def test_page_loop_matches_batch(pdf):
    doc = mkfastpdf.open(pdf)
    assert "".join(p.get_text() + "\x0c" for p in doc) == doc.get_text_all()


def test_threads_give_same_text():
    doc = mkfastpdf.open(CORPUS[0])
    assert doc.get_text_all(threads=4) == doc.get_text_all(threads=1)


def test_open_from_bytes():
    pdf = CORPUS[0]
    assert mkfastpdf.open(stream=pdf.read_bytes()).get_text_all() == golden(pdf.stem)


def test_missing_file():
    with pytest.raises(OSError):
        mkfastpdf.open("does-not-exist.pdf")


def test_page_index_bounds():
    doc = mkfastpdf.open(CORPUS[0])
    with pytest.raises(IndexError):
        doc[len(doc)]
    assert doc[-1].number == len(doc) - 1
