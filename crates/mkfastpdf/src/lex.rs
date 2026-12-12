//! Zero-copy PDF object lexer: every name, string and stream borrows from the source buffer.

#[derive(Clone, Debug)]
pub enum Obj<'a> {
    Null,
    Bool(bool),
    Int(i64),
    Real(f64),
    Str(&'a [u8], bool), // raw bytes (escapes not decoded), hex flag
    Name(&'a [u8]),
    Arr(Vec<Obj<'a>>),
    Dict(Dict<'a>),
    Ref(u32, u16),
    Stream(Dict<'a>, &'a [u8]),
}

pub type Dict<'a> = Vec<(&'a [u8], Obj<'a>)>;

pub fn dget<'b, 'a>(d: &'b Dict<'a>, k: &[u8]) -> Option<&'b Obj<'a>> {
    d.iter().find(|(n, _)| *n == k).map(|(_, v)| v)
}

impl<'a> Obj<'a> {
    pub fn num(&self) -> Option<f64> {
        match self {
            Obj::Int(i) => Some(*i as f64),
            Obj::Real(r) => Some(*r),
            _ => None,
        }
    }
    pub fn int(&self) -> Option<i64> {
        match self {
            Obj::Int(i) => Some(*i),
            Obj::Real(r) => Some(*r as i64),
            _ => None,
        }
    }
    pub fn name(&self) -> Option<&'a [u8]> {
        if let Obj::Name(n) = self {
            Some(n)
        } else {
            None
        }
    }
    pub fn dict(&self) -> Option<&Dict<'a>> {
        match self {
            Obj::Dict(d) | Obj::Stream(d, _) => Some(d),
            _ => None,
        }
    }
    pub fn arr(&self) -> Option<&Vec<Obj<'a>>> {
        if let Obj::Arr(a) = self {
            Some(a)
        } else {
            None
        }
    }
}

/// Byte classes: 1 = whitespace, 2 = delimiter, 4 = number char (digit . + -).
pub static CLASS: [u8; 256] = {
    let mut t = [0u8; 256];
    t[b' ' as usize] = 1;
    t[b'\n' as usize] = 1;
    t[b'\r' as usize] = 1;
    t[b'\t' as usize] = 1;
    t[0x0c] = 1;
    t[0] = 1;
    let d = b"()<>[]{}/%";
    let mut i = 0;
    while i < d.len() {
        t[d[i] as usize] = 2;
        i += 1;
    }
    let mut c = b'0';
    while c <= b'9' {
        t[c as usize] = 4;
        c += 1;
    }
    t[b'.' as usize] = 4;
    t[b'+' as usize] = 4;
    t[b'-' as usize] = 4;
    t
};
#[inline(always)]
pub fn is_ws(c: u8) -> bool {
    CLASS[c as usize] == 1
}
#[inline(always)]
pub fn is_delim(c: u8) -> bool {
    CLASS[c as usize] == 2
}
#[inline(always)]
pub fn is_reg(c: u8) -> bool {
    CLASS[c as usize] & 3 == 0
}
#[inline(always)]
pub fn is_numc(c: u8) -> bool {
    CLASS[c as usize] == 4
}

/// Fast number parse from bytes (PDF numbers: sign, digits, optional point).
const P10: [f64; 19] = [
    1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12, 1e13, 1e14, 1e15, 1e16,
    1e17, 1e18,
];
#[inline]
pub fn parse_num(s: &[u8]) -> f64 {
    let mut i = 0;
    let mut neg = false;
    while i < s.len() && (s[i] == b'-' || s[i] == b'+') {
        if s[i] == b'-' {
            neg = !neg;
        }
        i += 1;
    }
    let mut m: u64 = 0;
    let mut nd = 0usize;
    let mut frac = 0usize;
    let mut dot = false;
    while i < s.len() {
        let c = s[i].wrapping_sub(b'0');
        if c < 10 {
            if nd < 18 {
                m = m * 10 + c as u64;
                nd += 1;
                if dot {
                    frac += 1;
                }
            } else if !dot {
                m = m.saturating_mul(10);
            }
        } else if s[i] == b'.' && !dot {
            dot = true;
        } else {
            break;
        }
        i += 1;
    }
    let r = m as f64 / P10[frac];
    if neg {
        -r
    } else {
        r
    }
}

/// End index (exclusive, after ')') of a literal string starting at `i` ('(').
pub fn lit_end(d: &[u8], i: usize) -> usize {
    let mut depth = 0i32;
    let mut j = i;
    while j < d.len() {
        match d[j] {
            b'\\' => {
                j += 2;
                continue;
            }
            b'(' => depth += 1,
            b')' => {
                depth -= 1;
                if depth == 0 {
                    return j + 1;
                }
            }
            _ => {}
        }
        j += 1;
    }
    d.len()
}

/// Decode a literal string body (escapes) into `out`.
pub fn unescape(s: &[u8], out: &mut Vec<u8>) {
    let mut i = 0;
    while i < s.len() {
        let c = s[i];
        if c != b'\\' {
            if c == b'\r' {
                out.push(b'\n');
                if i + 1 < s.len() && s[i + 1] == b'\n' {
                    i += 1;
                }
            } else {
                out.push(c);
            }
            i += 1;
            continue;
        }
        i += 1;
        if i >= s.len() {
            break;
        }
        let e = s[i];
        match e {
            b'n' => out.push(b'\n'),
            b'r' => out.push(b'\r'),
            b't' => out.push(b'\t'),
            b'b' => out.push(8),
            b'f' => out.push(12),
            b'0'..=b'7' => {
                let mut v = 0u32;
                let mut k = 0;
                while k < 3 && i < s.len() && (b'0'..=b'7').contains(&s[i]) {
                    v = v * 8 + (s[i] - b'0') as u32;
                    i += 1;
                    k += 1;
                }
                out.push(v as u8);
                continue;
            }
            b'\r' => {
                if i + 1 < s.len() && s[i + 1] == b'\n' {
                    i += 1;
                }
            }
            b'\n' => {}
            _ => out.push(e),
        }
        i += 1;
    }
}

#[inline]
fn hexv(c: u8) -> Option<u8> {
    match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

pub fn unhex(s: &[u8], out: &mut Vec<u8>) {
    let mut hi: Option<u8> = None;
    for &c in s {
        if let Some(v) = hexv(c) {
            match hi {
                None => hi = Some(v),
                Some(h) => {
                    out.push(h << 4 | v);
                    hi = None;
                }
            }
        }
    }
    if let Some(h) = hi {
        out.push(h << 4);
    }
}

pub fn str_bytes(raw: &[u8], hex: bool) -> Vec<u8> {
    let mut v = Vec::with_capacity(raw.len());
    if hex {
        unhex(raw, &mut v)
    } else {
        unescape(raw, &mut v)
    }
    v
}

pub struct Lx<'a> {
    pub d: &'a [u8],
    pub p: usize,
}

impl<'a> Lx<'a> {
    pub fn new(d: &'a [u8], p: usize) -> Self {
        Lx { d, p }
    }

    pub fn skip_ws(&mut self) {
        while self.p < self.d.len() {
            let c = self.d[self.p];
            if is_ws(c) {
                self.p += 1;
            } else if c == b'%' {
                while self.p < self.d.len() && self.d[self.p] != b'\n' && self.d[self.p] != b'\r' {
                    self.p += 1;
                }
            } else {
                break;
            }
        }
    }

    pub fn peek_kw(&mut self, kw: &[u8]) -> bool {
        self.skip_ws();
        self.d[self.p..].starts_with(kw)
            && self.d.get(self.p + kw.len()).map_or(true, |&c| !is_reg(c))
    }

    pub fn uint(&mut self) -> Option<u64> {
        self.skip_ws();
        let s = self.p;
        let mut v = 0u64;
        while self.p < self.d.len() && self.d[self.p].is_ascii_digit() {
            v = v.wrapping_mul(10) + (self.d[self.p] - b'0') as u64;
            self.p += 1;
        }
        if self.p == s {
            None
        } else {
            Some(v)
        }
    }

    pub fn word(&mut self) -> &'a [u8] {
        self.skip_ws();
        let s = self.p;
        while self.p < self.d.len() && is_reg(self.d[self.p]) {
            self.p += 1;
        }
        &self.d[s..self.p]
    }

    pub fn parse(&mut self) -> Option<Obj<'a>> {
        self.parse_d(0)
    }

    fn parse_d(&mut self, depth: u32) -> Option<Obj<'a>> {
        if depth > 64 {
            return None;
        }
        self.skip_ws();
        let d = self.d;
        if self.p >= d.len() {
            return None;
        }
        let c = d[self.p];
        match c {
            b'/' => {
                let s = self.p + 1;
                self.p = s;
                while self.p < d.len() && is_reg(d[self.p]) {
                    self.p += 1;
                }
                Some(Obj::Name(&d[s..self.p]))
            }
            b'(' => {
                let e = lit_end(d, self.p);
                let s = self.p + 1;
                self.p = e;
                Some(Obj::Str(&d[s..e.saturating_sub(1).max(s)], false))
            }
            b'<' => {
                if d.get(self.p + 1) == Some(&b'<') {
                    self.p += 2;
                    let mut dict: Dict<'a> = Vec::new();
                    loop {
                        self.skip_ws();
                        if self.p >= d.len() {
                            break;
                        }
                        if d[self.p] == b'>' {
                            self.p += if d.get(self.p + 1) == Some(&b'>') {
                                2
                            } else {
                                1
                            };
                            break;
                        }
                        if d[self.p] != b'/' {
                            // junk key: skip a token
                            let before = self.p;
                            if self.parse_d(depth + 1).is_none() || self.p == before {
                                self.p += 1;
                            }
                            continue;
                        }
                        let k = match self.parse_d(depth + 1) {
                            Some(Obj::Name(n)) => n,
                            _ => break,
                        };
                        self.skip_ws();
                        if self.p < d.len() && d[self.p] == b'>' {
                            dict.push((k, Obj::Null));
                            continue;
                        }
                        let v = self.parse_d(depth + 1).unwrap_or(Obj::Null);
                        dict.push((k, v));
                    }
                    Some(Obj::Dict(dict))
                } else {
                    let s = self.p + 1;
                    let mut e = s;
                    while e < d.len() && d[e] != b'>' {
                        e += 1;
                    }
                    self.p = (e + 1).min(d.len());
                    Some(Obj::Str(&d[s..e], true))
                }
            }
            b'[' => {
                self.p += 1;
                let mut a = Vec::new();
                loop {
                    self.skip_ws();
                    if self.p >= d.len() {
                        break;
                    }
                    if d[self.p] == b']' {
                        self.p += 1;
                        break;
                    }
                    let before = self.p;
                    match self.parse_d(depth + 1) {
                        Some(o) => a.push(o),
                        None => {
                            if self.p == before {
                                self.p += 1;
                            }
                        }
                    }
                }
                Some(Obj::Arr(a))
            }
            b'0'..=b'9' | b'-' | b'+' | b'.' => {
                let s = self.p;
                while self.p < d.len() && matches!(d[self.p], b'0'..=b'9' | b'-' | b'+' | b'.') {
                    self.p += 1;
                }
                let t = &d[s..self.p];
                let is_int = !t.contains(&b'.');
                if is_int && t[0].is_ascii_digit() {
                    // try "N G R"
                    let save = self.p;
                    let n1 = parse_num(t) as u64;
                    if let Some(g) = self.uint() {
                        self.skip_ws();
                        if self.p < d.len()
                            && d[self.p] == b'R'
                            && d.get(self.p + 1).map_or(true, |&c| !is_reg(c))
                        {
                            self.p += 1;
                            return Some(Obj::Ref(n1 as u32, g as u16));
                        }
                    }
                    self.p = save;
                }
                if is_int {
                    Some(Obj::Int(parse_num(t) as i64))
                } else {
                    Some(Obj::Real(parse_num(t)))
                }
            }
            _ => {
                let s = self.p;
                while self.p < d.len() && is_reg(d[self.p]) {
                    self.p += 1;
                }
                let w = &d[s..self.p];
                match w {
                    b"true" => Some(Obj::Bool(true)),
                    b"false" => Some(Obj::Bool(false)),
                    b"null" => Some(Obj::Null),
                    _ => {
                        if self.p == s {
                            self.p += 1;
                        }
                        None
                    }
                }
            }
        }
    }
}
