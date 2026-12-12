//! Lazy PDF document: xref (tables, streams, object streams), with full-file
//! reconstruction when the xref is broken. Objects are parsed on demand.

use crate::inflate::inflate;
use crate::lex::*;
use std::borrow::Cow;
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug)]
enum X {
    Free,
    Off(usize),
    Stm(u32, u32),
}

struct ObjStm {
    data: Box<[u8]>,
    offs: Vec<usize>,
    first: usize,
}

pub struct Doc {
    pub data: crate::bytes::Bytes,
    xref: Vec<X>,
    stm: Vec<OnceLock<Option<ObjStm>>>,
    recon: OnceLock<Vec<X>>,
    pub root: Option<(u32, u16)>,
    pub info: Option<(u32, u16)>,
    pub encrypted: bool,
}

#[derive(Clone, Copy, Debug)]
pub struct PageRef {
    pub num: u32,
    pub res_from: u32,
}

fn find_rev(d: &[u8], pat: &[u8], from_end: usize) -> Option<usize> {
    let start = d.len().saturating_sub(from_end);
    d[start..]
        .windows(pat.len())
        .rposition(|w| w == pat)
        .map(|p| p + start)
}

fn find_from(d: &[u8], pat: &[u8], from: usize) -> Option<usize> {
    if from >= d.len() {
        return None;
    }
    d[from..]
        .windows(pat.len())
        .position(|w| w == pat)
        .map(|p| p + from)
}

impl Doc {
    pub fn open(data: crate::bytes::Bytes) -> Doc {
        let mut doc = Doc {
            data,
            xref: Vec::new(),
            stm: Vec::new(),
            recon: OnceLock::new(),
            root: None,
            info: None,
            encrypted: false,
        };
        let ok = doc.load_xref();
        let root_ok = ok
            && doc
                .root
                .map_or(false, |(r, _)| matches!(doc.get(r), Obj::Dict(_)));
        if !root_ok {
            let x = doc.reconstruct();
            doc.xref = x;
            doc.stm = (0..doc.xref.len()).map(|_| OnceLock::new()).collect();
            doc.recon = OnceLock::new();
            if doc
                .root
                .map_or(true, |(r, _)| !matches!(doc.get(r), Obj::Dict(_)))
            {
                doc.find_catalog();
            }
        }
        doc
    }

    fn set(&mut self, n: usize, x: X) {
        if n >= self.xref.len() {
            if n > 50_000_000 {
                return;
            }
            self.xref.resize(n + 1, X::Free);
        }
        if matches!(self.xref[n], X::Free) {
            self.xref[n] = x;
        }
    }

    fn load_xref(&mut self) -> bool {
        let sx = match find_rev(&self.data, b"startxref", 4096) {
            Some(p) => p,
            None => return false,
        };
        let mut lx = Lx::new(&self.data, sx + 9);
        let mut off = match lx.uint() {
            Some(o) => o as usize,
            None => return false,
        };
        let mut seen = Vec::new();
        let mut any = false;
        while off < self.data.len() && !seen.contains(&off) && seen.len() < 64 {
            seen.push(off);
            let next = if self.data[off..].starts_with(b"xref") || {
                let mut l = Lx::new(&self.data, off);
                l.skip_ws();
                self.data[l.p..].starts_with(b"xref")
            } {
                self.xref_table(off)
            } else {
                self.xref_stream(off)
            };
            match next {
                Some((p, ok)) => {
                    any |= ok;
                    match p {
                        Some(p) => off = p,
                        None => break,
                    }
                }
                None => break,
            }
        }
        self.stm = (0..self.xref.len()).map(|_| OnceLock::new()).collect();
        any
    }

    /// Returns (prev offset, ok)
    fn xref_table(&mut self, off: usize) -> Option<(Option<usize>, bool)> {
        let (entries, prev, xstm, root, info, enc) = {
            let d = &self.data;
            let mut lx = Lx::new(d, off);
            lx.skip_ws();
            lx.p += 4;
            let mut entries: Vec<(usize, X)> = Vec::new();
            loop {
                if lx.peek_kw(b"trailer") {
                    lx.p += 7;
                    break;
                }
                let start = match lx.uint() {
                    Some(v) => v as usize,
                    None => break,
                };
                let count = match lx.uint() {
                    Some(v) => v as usize,
                    None => break,
                };
                for i in 0..count.min(10_000_000) {
                    let o = lx.uint();
                    let _g = lx.uint();
                    let t = lx.word();
                    match (o, t) {
                        (Some(o), b"n") => entries
                            .push((start + i, if o == 0 { X::Free } else { X::Off(o as usize) })),
                        (Some(_), _) => entries.push((start + i, X::Free)),
                        _ => break,
                    }
                }
            }
            let t = match lx.parse() {
                Some(Obj::Dict(t)) => t,
                _ => Vec::new(),
            };
            let g = |k: &[u8]| dget(&t, k).and_then(|o| o.int()).map(|v| v as usize);
            let r = |k: &[u8]| {
                if let Some(Obj::Ref(n, g)) = dget(&t, k) {
                    Some((*n, *g))
                } else {
                    None
                }
            };
            (
                entries,
                g(b"Prev"),
                g(b"XRefStm"),
                r(b"Root"),
                r(b"Info"),
                dget(&t, b"Encrypt").is_some(),
            )
        };
        if self.root.is_none() {
            self.root = root;
        }
        if self.info.is_none() {
            self.info = info;
        }
        self.encrypted |= enc;
        let ok = !entries.is_empty();
        if let Some(xs) = xstm {
            let _ = self.xref_stream(xs);
        }
        for (n, x) in entries {
            if !matches!(x, X::Free) {
                self.set(n, x);
            }
        }
        Some((prev, ok))
    }

    fn xref_stream(&mut self, off: usize) -> Option<(Option<usize>, bool)> {
        let (entries, prev, root, info, enc) = {
            let mut lx = Lx::new(&self.data, off);
            lx.uint()?;
            lx.uint()?;
            if lx.word() != b"obj" {
                return None;
            }
            let o = self.parse_body(&mut lx)?;
            let (d, raw) = match &o {
                Obj::Stream(d, r) => (d, *r),
                _ => return None,
            };
            if dget(d, b"Type").and_then(|t| t.name()) != Some(b"XRef") {
                return None;
            }
            let data = self.decode_stream(d, raw);
            let w: Vec<usize> = dget(d, b"W")?
                .arr()?
                .iter()
                .map(|x| x.int().unwrap_or(0).max(0) as usize)
                .collect();
            if w.len() < 3 || w.iter().sum::<usize>() == 0 {
                return None;
            }
            let size = dget(d, b"Size").and_then(|x| x.int()).unwrap_or(0) as usize;
            let index: Vec<usize> = match dget(d, b"Index").and_then(|x| x.arr()) {
                Some(a) => a
                    .iter()
                    .map(|x| x.int().unwrap_or(0).max(0) as usize)
                    .collect(),
                None => vec![0, size],
            };
            let rw = w[0] + w[1] + w[2];
            let rd = |b: &[u8]| b.iter().fold(0usize, |a, &c| a << 8 | c as usize);
            let mut entries = Vec::new();
            let mut p = 0;
            for pair in index.chunks(2) {
                if pair.len() < 2 {
                    break;
                }
                for i in 0..pair[1] {
                    if p + rw > data.len() {
                        break;
                    }
                    let t = if w[0] == 0 { 1 } else { rd(&data[p..p + w[0]]) };
                    let f2 = rd(&data[p + w[0]..p + w[0] + w[1]]);
                    let f3 = rd(&data[p + w[0] + w[1]..p + rw]);
                    p += rw;
                    let x = match t {
                        1 => X::Off(f2),
                        2 => X::Stm(f2 as u32, f3 as u32),
                        _ => X::Free,
                    };
                    entries.push((pair[0] + i, x));
                }
            }
            let prev = dget(d, b"Prev").and_then(|o| o.int()).map(|v| v as usize);
            let root = if let Some(Obj::Ref(n, g)) = dget(d, b"Root") {
                Some((*n, *g))
            } else {
                None
            };
            let info = if let Some(Obj::Ref(n, g)) = dget(d, b"Info") {
                Some((*n, *g))
            } else {
                None
            };
            (entries, prev, root, info, dget(d, b"Encrypt").is_some())
        };
        if self.root.is_none() {
            self.root = root;
        }
        if self.info.is_none() {
            self.info = info;
        }
        self.encrypted |= enc;
        let ok = !entries.is_empty();
        for (n, x) in entries {
            if !matches!(x, X::Free) {
                self.set(n, x);
            }
        }
        Some((prev, ok))
    }

    /// Rebuild the xref by scanning the file; registers object-stream members too.
    fn reconstruct(&mut self) -> Vec<X> {
        let (x, stms, root, info, enc) = scan(&self.data);
        if root.is_some() {
            self.root = root;
        }
        if info.is_some() {
            self.info = info;
        }
        self.encrypted |= enc;
        let mut x = x;
        self.xref = x.clone();
        self.stm = (0..x.len()).map(|_| OnceLock::new()).collect();
        for s in stms {
            if let Some(os) = self.objstm(s as u32) {
                let mut lx = Lx::new(&os.data, 0);
                for k in 0..os.offs.len() {
                    let n = lx.uint();
                    let _ = lx.uint();
                    if let Some(n) = n {
                        let n = n as usize;
                        if n > 10_000_000 {
                            continue;
                        }
                        if n >= x.len() {
                            x.resize(n + 1, X::Free);
                        }
                        if matches!(x[n], X::Free) {
                            x[n] = X::Stm(s as u32, k as u32);
                        }
                    }
                }
            }
        }
        x
    }

    fn find_catalog(&mut self) {
        for n in 0..self.xref.len() {
            if let Obj::Dict(d) = self.get(n as u32) {
                if dget(&d, b"Type").and_then(|t| t.name()) == Some(b"Catalog") {
                    self.root = Some((n as u32, 0));
                    return;
                }
            }
        }
    }

    fn objstm(&self, s: u32) -> Option<&ObjStm> {
        let cell = self.stm.get(s as usize)?;
        cell.get_or_init(|| {
            let o = self.get_raw(s, true);
            let (d, raw) = match &o {
                Obj::Stream(d, r) => (d, *r),
                _ => return None,
            };
            let n = dget(d, b"N").and_then(|x| x.int()).unwrap_or(0).max(0) as usize;
            let first = dget(d, b"First").and_then(|x| x.int()).unwrap_or(0).max(0) as usize;
            let data = self.decode_stream(d, raw).into_boxed_slice();
            let mut offs = Vec::with_capacity(n);
            {
                let mut lx = Lx::new(&data, 0);
                for _ in 0..n.min(1_000_000) {
                    let _ = lx.uint();
                    match lx.uint() {
                        Some(o) => offs.push(o as usize),
                        None => break,
                    }
                }
            }
            Some(ObjStm { data, offs, first })
        })
        .as_ref()
    }

    /// Parse object body after "N G obj" (handles streams).
    fn parse_body<'s>(&'s self, lx: &mut Lx<'s>) -> Option<Obj<'s>> {
        let o = lx.parse()?;
        if let Obj::Dict(d) = &o {
            lx.skip_ws();
            if self
                .data
                .get(lx.p..)
                .is_some_and(|r| r.starts_with(b"stream"))
            {
                let mut s = lx.p + 6;
                if self.data.get(s) == Some(&b'\r') {
                    s += 1;
                }
                if self.data.get(s) == Some(&b'\n') {
                    s += 1;
                }
                let len = match dget(d, b"Length") {
                    Some(Obj::Int(l)) => Some(*l as usize),
                    Some(Obj::Ref(n, _)) => {
                        if *n != u32::MAX {
                            self.get_nostream(*n).int().map(|v| v as usize)
                        } else {
                            None
                        }
                    }
                    _ => None,
                };
                let dl = self.data.len();
                let good = len.filter(|&l| {
                    s + l <= dl && {
                        let mut q = s + l;
                        while q < dl && is_ws(self.data[q]) {
                            q += 1;
                        }
                        self.data[q..].starts_with(b"endstream")
                    }
                });
                let e = match good {
                    Some(l) => s + l,
                    None => {
                        let mut e = find_from(&self.data, b"endstream", s).unwrap_or(dl);
                        if e > s && self.data[e - 1] == b'\n' {
                            e -= 1;
                        }
                        if e > s && self.data[e - 1] == b'\r' {
                            e -= 1;
                        }
                        e
                    }
                };
                let d = match o {
                    Obj::Dict(d) => d,
                    _ => unreachable!(),
                };
                return Some(Obj::Stream(d, &self.data[s..e.max(s)]));
            }
        }
        Some(o)
    }

    fn get_nostream(&self, n: u32) -> Obj<'_> {
        match self.xref.get(n as usize) {
            Some(X::Off(o)) => {
                let mut lx = Lx::new(&self.data, *o);
                lx.uint();
                lx.uint();
                lx.word();
                lx.parse().unwrap_or(Obj::Null)
            }
            Some(X::Stm(..)) => self.get(n),
            _ => Obj::Null,
        }
    }

    fn get_at(&self, n: u32, off: usize) -> Option<Obj<'_>> {
        let mut lx = Lx::new(&self.data, off);
        let num = lx.uint()?;
        lx.uint()?;
        if num != n as u64 || lx.word() != b"obj" {
            return None;
        }
        self.parse_body(&mut lx)
    }

    fn get_raw(&self, n: u32, direct_only: bool) -> Obj<'_> {
        match self.xref.get(n as usize).copied() {
            Some(X::Off(o)) => {
                if let Some(v) = self.get_at(n, o) {
                    return v;
                }
                // xref offset wrong: fall back to reconstructed table
                let r = self.recon.get_or_init(|| scan(&self.data).0);
                if let Some(X::Off(o2)) = r.get(n as usize) {
                    if let Some(v) = self.get_at(n, *o2) {
                        return v;
                    }
                }
                Obj::Null
            }
            Some(X::Stm(s, i)) if !direct_only => {
                let os = match self.objstm(s) {
                    Some(o) => o,
                    None => return Obj::Null,
                };
                let off = match os.offs.get(i as usize) {
                    Some(o) => os.first + o,
                    None => return Obj::Null,
                };
                if off >= os.data.len() {
                    return Obj::Null;
                }
                Lx::new(&os.data, off).parse().unwrap_or(Obj::Null)
            }
            _ => Obj::Null,
        }
    }

    pub fn get(&self, n: u32) -> Obj<'_> {
        self.get_raw(n, false)
    }

    pub fn resolve<'s>(&'s self, o: &Obj<'s>) -> Obj<'s> {
        let mut cur = o.clone();
        let mut k = 0;
        while let Obj::Ref(n, _) = cur {
            cur = self.get(n);
            k += 1;
            if k > 16 {
                return Obj::Null;
            }
        }
        cur
    }

    pub fn deref<'b, 's: 'b>(&'s self, o: &'b Obj<'s>) -> Cow<'b, Obj<'s>> {
        match o {
            Obj::Ref(..) => Cow::Owned(self.resolve(o)),
            _ => Cow::Borrowed(o),
        }
    }

    pub fn decode_stream(&self, d: &Dict, raw: &[u8]) -> Vec<u8> {
        let filters: Vec<Obj> = match dget(d, b"Filter").map(|f| self.resolve(f)) {
            Some(Obj::Name(n)) => vec![Obj::Name(n)],
            Some(Obj::Arr(a)) => a.iter().map(|x| self.resolve(x)).collect(),
            _ => vec![],
        };
        let parms: Vec<Obj> = match dget(d, b"DecodeParms")
            .or_else(|| dget(d, b"DP"))
            .map(|f| self.resolve(f))
        {
            Some(Obj::Arr(a)) => a.iter().map(|x| self.resolve(x)).collect(),
            Some(o) => vec![o],
            None => vec![],
        };
        let mut cur: Cow<[u8]> = Cow::Borrowed(raw);
        for (i, f) in filters.iter().enumerate() {
            let p = parms.get(i).and_then(|p| p.dict());
            let n = f.name().unwrap_or(b"");
            let next = match n {
                b"FlateDecode" | b"Fl" => predict(inflate(&cur), p),
                b"LZWDecode" | b"LZW" => {
                    let early = p
                        .and_then(|p| dget(p, b"EarlyChange"))
                        .and_then(|x| x.int())
                        .unwrap_or(1);
                    predict(lzw(&cur, early != 0), p)
                }
                b"ASCIIHexDecode" | b"AHx" => {
                    let mut v = Vec::new();
                    unhex(&cur, &mut v);
                    v
                }
                b"ASCII85Decode" | b"A85" => a85(&cur),
                b"RunLengthDecode" | b"RL" => rle(&cur),
                _ => return Vec::new(), // image codecs: not text
            };
            cur = Cow::Owned(next);
        }
        cur.into_owned()
    }

    pub fn pages(&self) -> Vec<PageRef> {
        let mut out = Vec::new();
        let root = match self.root {
            Some((r, _)) => self.get(r),
            None => return out,
        };
        let pages = match root.dict().and_then(|d| dget(d, b"Pages")) {
            Some(Obj::Ref(n, _)) => *n,
            _ => return out,
        };
        let mut stack = vec![(pages, u32::MAX)];
        let mut seen = std::collections::HashSet::new();
        while let Some((n, res_from)) = stack.pop() {
            if !seen.insert(n) || seen.len() > 5_000_000 {
                continue;
            }
            let o = self.get(n);
            let d = match o.dict() {
                Some(d) => d,
                None => continue,
            };
            let rf = if dget(d, b"Resources").is_some() {
                n
            } else {
                res_from
            };
            let is_tree = dget(d, b"Kids").is_some()
                && dget(d, b"Type").and_then(|t| t.name()) != Some(b"Page");
            if is_tree {
                if let Some(k) = dget(d, b"Kids").map(|k| self.resolve(k)) {
                    if let Some(a) = k.arr() {
                        for kid in a.iter().rev() {
                            if let Obj::Ref(kn, _) = kid {
                                stack.push((*kn, rf));
                            }
                        }
                    }
                }
            } else {
                out.push(PageRef {
                    num: n,
                    res_from: rf,
                });
            }
        }
        out
    }

    pub fn page_resources<'s>(&'s self, p: &PageRef) -> Obj<'s> {
        if p.res_from == u32::MAX {
            return Obj::Null;
        }
        let o = self.get(p.res_from);
        match o.dict().and_then(|d| dget(d, b"Resources")) {
            Some(r) => self.resolve(r),
            None => Obj::Null,
        }
    }

    pub fn page_content(&self, p: &PageRef) -> Vec<u8> {
        let o = self.get(p.num);
        let d = match o.dict() {
            Some(d) => d,
            None => return Vec::new(),
        };
        let c = match dget(d, b"Contents") {
            Some(c) => self.resolve(c),
            None => return Vec::new(),
        };
        let mut out = Vec::new();
        let mut add = |s: &Obj| {
            if let Obj::Stream(sd, raw) = s {
                out.extend_from_slice(&self.decode_stream(sd, raw));
                out.push(b'\n');
            }
        };
        match &c {
            Obj::Arr(a) => {
                for x in a {
                    let r = self.resolve(x);
                    add(&r);
                }
            }
            s => add(s),
        }
        out
    }
}

fn predict(data: Vec<u8>, p: Option<&Dict>) -> Vec<u8> {
    let p = match p {
        Some(p) => p,
        None => return data,
    };
    let pred = dget(p, b"Predictor").and_then(|x| x.int()).unwrap_or(1);
    if pred < 10 {
        return data;
    }
    let colors = dget(p, b"Colors").and_then(|x| x.int()).unwrap_or(1).max(1) as usize;
    let bpc = dget(p, b"BitsPerComponent")
        .and_then(|x| x.int())
        .unwrap_or(8)
        .max(1) as usize;
    let cols = dget(p, b"Columns")
        .and_then(|x| x.int())
        .unwrap_or(1)
        .max(1) as usize;
    let bpp = (colors * bpc).div_ceil(8).max(1);
    let row = (colors * bpc * cols).div_ceil(8);
    let mut out = Vec::with_capacity(data.len());
    let mut prev = vec![0u8; row];
    for chunk in data.chunks(row + 1) {
        if chunk.len() < 2 {
            break;
        }
        let t = chunk[0];
        let mut cur = chunk[1..].to_vec();
        cur.resize(row, 0);
        for i in 0..row {
            let a = if i >= bpp { cur[i - bpp] as i32 } else { 0 };
            let b = prev[i] as i32;
            let c = if i >= bpp { prev[i - bpp] as i32 } else { 0 };
            let v = match t {
                1 => a,
                2 => b,
                3 => (a + b) / 2,
                4 => {
                    let pp = a + b - c;
                    let (pa, pb, pc) = ((pp - a).abs(), (pp - b).abs(), (pp - c).abs());
                    if pa <= pb && pa <= pc {
                        a
                    } else if pb <= pc {
                        b
                    } else {
                        c
                    }
                }
                _ => 0,
            };
            cur[i] = (cur[i] as i32 + v) as u8;
        }
        out.extend_from_slice(&cur);
        prev = cur;
    }
    out
}

fn lzw(src: &[u8], early: bool) -> Vec<u8> {
    let mut out = Vec::new();
    let mut dict: Vec<Vec<u8>> = Vec::new();
    let reset = |d: &mut Vec<Vec<u8>>| {
        d.clear();
        for i in 0..256 {
            d.push(vec![i as u8]);
        }
        d.push(vec![]);
        d.push(vec![]);
    };
    reset(&mut dict);
    let (mut bits, mut buf, mut nb, mut width) = (0usize, 0u32, 0u32, 9u32);
    let mut prev: Option<Vec<u8>> = None;
    loop {
        while nb < width {
            if bits >= src.len() {
                return out;
            }
            buf = buf << 8 | src[bits] as u32;
            bits += 1;
            nb += 8;
        }
        let code = ((buf >> (nb - width)) & ((1 << width) - 1)) as usize;
        nb -= width;
        if code == 256 {
            reset(&mut dict);
            width = 9;
            prev = None;
            continue;
        }
        if code == 257 {
            break;
        }
        let entry = if code < dict.len() {
            dict[code].clone()
        } else if let Some(p) = &prev {
            let mut e = p.clone();
            e.push(p[0]);
            e
        } else {
            break;
        };
        out.extend_from_slice(&entry);
        if let Some(p) = prev {
            let mut n = p;
            n.push(entry[0]);
            dict.push(n);
        }
        prev = Some(entry);
        let lim = dict.len() + if early { 1 } else { 0 };
        width = if lim >= 2048 {
            12
        } else if lim >= 1024 {
            11
        } else if lim >= 512 {
            10
        } else {
            9
        };
    }
    out
}

fn a85(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut grp = [0u32; 5];
    let mut n = 0;
    for &c in src {
        if c == b'~' {
            break;
        }
        if is_ws(c) {
            continue;
        }
        if c == b'z' && n == 0 {
            out.extend_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        if !(b'!'..=b'u').contains(&c) {
            continue;
        }
        grp[n] = (c - b'!') as u32;
        n += 1;
        if n == 5 {
            let v = grp
                .iter()
                .fold(0u32, |a, &d| a.wrapping_mul(85).wrapping_add(d));
            out.extend_from_slice(&v.to_be_bytes());
            n = 0;
        }
    }
    if n > 1 {
        for g in grp.iter_mut().skip(n) {
            *g = 84;
        }
        let v = grp
            .iter()
            .fold(0u32, |a, &d| a.wrapping_mul(85).wrapping_add(d));
        out.extend_from_slice(&v.to_be_bytes()[..n - 1]);
    }
    out
}

fn rle(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < src.len() {
        let l = src[i] as usize;
        i += 1;
        if l == 128 {
            break;
        }
        if l < 128 {
            let e = (i + l + 1).min(src.len());
            out.extend_from_slice(&src[i..e]);
            i = e;
        } else if i < src.len() {
            for _ in 0..(257 - l) {
                out.push(src[i]);
            }
            i += 1;
        }
    }
    out
}

/// Find every "N G obj" in the file. Returns (table, object-stream numbers, root, info, encrypted).
fn scan(
    d: &[u8],
) -> (
    Vec<X>,
    Vec<usize>,
    Option<(u32, u16)>,
    Option<(u32, u16)>,
    bool,
) {
    let mut x: Vec<X> = Vec::new();
    let mut stms = Vec::new();
    let mut i = 0;
    while let Some(p) = find_from(d, b"obj", i) {
        i = p + 3;
        if d.get(p + 3).map_or(false, |&c| is_reg(c)) {
            continue;
        }
        let mut j = p;
        while j > 0 && is_ws(d[j - 1]) {
            j -= 1;
        }
        let ge = j;
        while j > 0 && d[j - 1].is_ascii_digit() {
            j -= 1;
        }
        if j == ge {
            continue;
        }
        let gs = j;
        while j > 0 && is_ws(d[j - 1]) {
            j -= 1;
        }
        if j == gs {
            continue;
        }
        let ne = j;
        while j > 0 && d[j - 1].is_ascii_digit() {
            j -= 1;
        }
        if j == ne || ne - j > 9 {
            continue;
        }
        let n = parse_num(&d[j..ne]) as usize;
        if n > 10_000_000 {
            continue;
        }
        if n >= x.len() {
            x.resize(n + 1, X::Free);
        }
        x[n] = X::Off(j);
        let head = &d[p..(p + 300).min(d.len())];
        if head.windows(7).any(|w| w == b"/ObjStm") {
            stms.push(n);
        }
    }
    let (mut root, mut info, mut enc) = (None, None, false);
    let mut from = d.len();
    while let Some(tp) = find_rev(&d[..from], b"trailer", from) {
        let mut lx = Lx::new(d, tp + 7);
        if let Some(Obj::Dict(t)) = lx.parse() {
            if root.is_none() {
                if let Some(Obj::Ref(n, g)) = dget(&t, b"Root") {
                    root = Some((*n, *g));
                }
            }
            if info.is_none() {
                if let Some(Obj::Ref(n, g)) = dget(&t, b"Info") {
                    info = Some((*n, *g));
                }
            }
            enc |= dget(&t, b"Encrypt").is_some();
            if root.is_some() {
                break;
            }
        }
        from = tp;
    }
    (x, stms, root, info, enc)
}
