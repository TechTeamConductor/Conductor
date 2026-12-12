//! Text-only content stream scanner. Tokenises everything, acts only on text
//! operators; numbers are parsed lazily, so path-heavy pages cost a byte scan.

use crate::doc::{Doc, PageRef};
use crate::font::{self, Font};
use crate::lex::*;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub type FontCache = Mutex<HashMap<u32, Arc<Font>>>;

type M = [f64; 6];
const ID: M = [1.0, 0.0, 0.0, 1.0, 0.0, 0.0];
#[inline]
fn mul(a: &M, b: &M) -> M {
    [
        a[0] * b[0] + a[1] * b[2],
        a[0] * b[1] + a[1] * b[3],
        a[2] * b[0] + a[3] * b[2],
        a[2] * b[1] + a[3] * b[3],
        a[4] * b[0] + a[5] * b[2] + b[4],
        a[4] * b[1] + a[5] * b[3] + b[5],
    ]
}

#[derive(Clone)]
struct GS {
    ctm: M,
    tc: f64,
    tw: f64,
    th: f64,
    tl: f64,
    font: Option<Arc<Font>>,
    size: f64,
}

#[derive(Clone, Copy)]
enum Op<'c> {
    Num(&'c [u8]),
    Str(&'c [u8], bool),
    Name(&'c [u8]),
    Arr,
    Other,
}

pub struct PageText {
    pub text: String,
    pub unmapped: u32,
}

struct Ex<'d> {
    doc: &'d Doc,
    cache: &'d FontCache,
    local: HashMap<u32, Arc<Font>>,
    out: String,
    unmapped: u32,
    has_prev: bool,
    pex: f64,
    pey: f64,
    pdir: (f64, f64),
    pfs: f64,
    last_ws: bool,
    acc: Option<(usize, char)>,
    forms: Vec<u32>,
    sbuf: Vec<u8>,
}

impl<'d> Ex<'d> {
    fn font(&mut self, res: &Obj<'d>, name: &[u8]) -> Option<Arc<Font>> {
        let fonts = res
            .dict()
            .and_then(|r| dget(r, b"Font"))
            .map(|f| self.doc.resolve(f))?;
        let fo = dget(fonts.dict()?, name)?.clone();
        if let Obj::Ref(n, _) = fo {
            if let Some(f) = self.local.get(&n) {
                return Some(f.clone());
            }
            if let Some(f) = self.cache.lock().ok()?.get(&n).cloned() {
                self.local.insert(n, f.clone());
                return Some(f);
            }
            let f = Arc::new(font::load(self.doc, &fo));
            if let Ok(mut c) = self.cache.lock() {
                c.insert(n, f.clone());
            }
            self.local.insert(n, f.clone());
            Some(f)
        } else {
            Some(Arc::new(font::load(self.doc, &fo)))
        }
    }

    #[inline]
    fn newline(&mut self) {
        while self.out.ends_with(' ') {
            self.out.pop();
        }
        if !self.out.is_empty() && !self.out.ends_with('\n') {
            self.out.push('\n');
        }
        self.last_ws = true;
        self.acc = None;
    }

    /// Shared per-show-operator context: device matrix, direction, font size.
    fn ctx(gs: &GS, tm: &M) -> (M, (f64, f64), f64) {
        let c = mul(tm, &gs.ctm);
        let dl = (c[0] * c[0] + c[1] * c[1]).sqrt();
        let dir = if dl > 0.0 {
            (c[0] / dl, c[1] / dl)
        } else {
            (1.0, 0.0)
        };
        let mut fs = gs.size.abs() * (c[2] * c[2] + c[3] * c[3]).sqrt();
        if fs == 0.0 {
            fs = gs.size.abs() * dl;
        }
        (c, dir, fs)
    }

    /// Show one string at device origin (ox, oy); returns the advance in text space.
    fn show(
        &mut self,
        gs: &GS,
        cx: &(M, (f64, f64), f64),
        ox: f64,
        oy: f64,
        raw: &[u8],
        hex: bool,
    ) -> f64 {
        let f: &Font = match gs.font.as_deref() {
            Some(f) => f,
            None => return 0.0,
        };
        let (c, dir, fs) = (&cx.0, cx.1, cx.2);
        let mut sbuf = std::mem::take(&mut self.sbuf);
        let bytes: &[u8] = if !hex && !raw.iter().any(|&c| c == b'\\' || c == b'\r') {
            raw
        } else {
            sbuf.clear();
            if hex {
                unhex(raw, &mut sbuf)
            } else {
                unescape(raw, &mut sbuf)
            }
            &sbuf
        };
        let n = if f.two { bytes.len() / 2 } else { bytes.len() };
        if n == 0 {
            self.sbuf = sbuf;
            return 0.0;
        }
        let code_at = |k: usize| -> u32 {
            if f.two {
                (bytes[2 * k] as u32) << 8 | bytes[2 * k + 1] as u32
            } else {
                bytes[k] as u32
            }
        };
        let glyph = |code: u32| -> (f32, u32) { f.glyph(code) };

        // separator decision: only the first glyph of a string can start a new word or line,
        // the rest follow on exactly from the previous glyph's advance.
        let (_, ch0) = glyph(code_at(0));
        let first_space = ch0 == 0x20;
        let mut merge: Option<(usize, char)> = None;
        if self.has_prev {
            let (dx, dy) = (ox - self.pex, oy - self.pey);
            let along = dx * dir.0 + dy * dir.1;
            let perp = -dx * dir.1 + dy * dir.0;
            let m = fs.max(self.pfs).max(0.01);
            let turned = dir.0 * self.pdir.0 + dir.1 * self.pdir.1 < 0.95;
            if turned || perp.abs() > 0.5 * m || along < -1.5 * m {
                self.newline();
            } else if along < -0.05 * m && !first_space {
                if let Some(acc) = self.acc {
                    if char::from_u32(ch0).map_or(false, |c| combining(c).is_none()) {
                        merge = Some(acc);
                    }
                }
            } else if along > 0.15 * fs.min(self.pfs).max(0.01) && !self.last_ws && !first_space {
                self.out.push(' ');
                self.last_ws = true;
            }
        }
        self.acc = None;
        let (tc, tw, th, size) = (gs.tc, gs.tw, gs.th, gs.size);
        let mut total = 0.0f64;
        let mut last_acc: Option<(usize, char)> = None;
        for k in 0..n {
            let code = code_at(k);
            let (w, ch) = glyph(code);
            let mut tx = w as f64 * size + tc;
            if !f.two && code == 32 {
                tx += tw;
            }
            total += tx * th;
            last_acc = None;
            if ch == 0x20 {
                if !self.last_ws {
                    self.out.push(' ');
                    self.last_ws = true;
                }
                continue;
            }
            if k == 0 {
                if let Some((pos, cm)) = merge {
                    if let Some(b) = char::from_u32(ch) {
                        self.out.truncate(pos);
                        self.out.push(b);
                        self.out.push(cm);
                        self.last_ws = false;
                        continue;
                    }
                }
            }
            if ch != 0 && ch < 0x80 {
                // ASCII fast path
                unsafe {
                    self.out.as_mut_vec().push(ch as u8);
                }
                self.last_ws = false;
                if ch == 0x60 || ch == 0x5E {
                    last_acc = combining(ch as u8 as char).map(|cm| (self.out.len() - 1, cm));
                }
            } else if ch == 0 {
                self.unmapped += 1;
            } else if ch == 0xFFFF_FFFF {
                match f.multi(code) {
                    Some(s) => {
                        self.out.push_str(s);
                        self.last_ws = false;
                    }
                    None => self.unmapped += 1,
                }
            } else if let Some(c) = char::from_u32(ch) {
                let pos = self.out.len();
                self.out.push(c);
                self.last_ws = false;
                last_acc = combining(c).map(|cm| (pos, cm));
            } else {
                self.unmapped += 1;
            }
        }
        self.acc = last_acc;
        self.pex = ox + total * c[0];
        self.pey = oy + total * c[1];
        self.pdir = dir;
        self.pfs = fs;
        self.has_prev = true;
        self.sbuf = sbuf;
        total
    }

    /// Fast path for a string that continues the current line (single-byte font, no escapes).
    /// Returns the advance, or None when the general path is needed.
    #[inline]
    fn fast_str(&mut self, gs: &GS, raw: &[u8], hex: bool) -> Option<f64> {
        let f: &Font = gs.font.as_deref()?;
        if f.two || hex || raw.iter().any(|&c| c == b'\\' || c == b'\r') {
            return None;
        }
        let (tc, tw, size) = (gs.tc, gs.tw, gs.size);
        let mut total = 0.0f64;
        let out = unsafe { self.out.as_mut_vec() };
        let mut last_ws = self.last_ws;
        let mut acc: Option<(usize, char)> = None;
        for &b in raw {
            let (w, ch) = f.g[b as usize];
            total += w as f64 * size + tc + if b == 32 { tw } else { 0.0 };
            acc = None;
            if ch < 0x80 && ch != 0 {
                if ch == 0x20 {
                    if !last_ws {
                        out.push(b' ');
                        last_ws = true;
                    }
                    continue;
                }
                out.push(ch as u8);
                last_ws = false;
                if ch == 0x60 || ch == 0x5E {
                    acc = combining(ch as u8 as char).map(|cm| (out.len() - 1, cm));
                }
            } else if ch == 0 {
                self.unmapped += 1;
            } else if ch == 0xFFFF_FFFF {
                match f.multi(b as u32) {
                    Some(s) => {
                        out.extend_from_slice(s.as_bytes());
                        last_ws = false;
                    }
                    None => self.unmapped += 1,
                }
            } else if let Some(c) = char::from_u32(ch) {
                let pos = out.len();
                let mut buf = [0u8; 4];
                out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
                last_ws = false;
                acc = combining(c).map(|cm| (pos, cm));
            } else {
                self.unmapped += 1;
            }
        }
        self.last_ws = last_ws;
        self.acc = acc;
        Some(total * gs.th)
    }

    /// Tj / ' / " : one string, then advance the text matrix.
    fn show1(&mut self, gs: &GS, tm: &mut M, raw: &[u8], hex: bool) {
        if gs.font.is_none() {
            return;
        }
        let cx = Self::ctx(gs, tm);
        let adv = self.show(gs, &cx, cx.0[4], cx.0[5], raw, hex);
        tm[4] += adv * tm[0];
        tm[5] += adv * tm[1];
    }

    fn run(&mut self, d: &[u8], res: &Obj<'d>, gs0: GS) {
        let mut gs = gs0;
        let mut stack: Vec<GS> = Vec::new();
        let mut ops: Vec<Op> = Vec::with_capacity(16);
        let mut arr: Vec<Op> = Vec::new();
        let (mut tm, mut tlm) = (ID, ID);
        let mut fnames: Vec<(&[u8], Option<Arc<Font>>)> = Vec::new();
        let n = d.len();
        let mut i = 0;
        // numbers go to a ring of the last 8 (path coordinates never touch the operand stack)
        let mut nb: [&[u8]; 8] = [b""; 8];
        let mut nn = 0usize;
        macro_rules! num {
            ($cnt:expr, $k:expr) => {
                if nn >= $cnt {
                    parse_num(nb[(nn - $cnt + $k) & 7])
                } else {
                    0.0
                }
            };
        }
        while i < n {
            let c = d[i];
            if is_ws(c) {
                i += 1;
                continue;
            }
            match c {
                b'%' => {
                    while i < n && d[i] != b'\n' && d[i] != b'\r' {
                        i += 1;
                    }
                }
                b'/' => {
                    let s = i + 1;
                    i = s;
                    while i < n && is_reg(d[i]) {
                        i += 1;
                    }
                    ops.push(Op::Name(&d[s..i]));
                }
                b'(' => {
                    let e = lit_end(d, i);
                    ops.push(Op::Str(&d[i + 1..e.saturating_sub(1).max(i + 1)], false));
                    i = e;
                }
                b'<' => {
                    if i + 1 < n && d[i + 1] == b'<' {
                        i = skip_dict(d, i);
                        ops.push(Op::Other);
                    } else {
                        let s = i + 1;
                        let mut e = s;
                        while e < n && d[e] != b'>' {
                            e += 1;
                        }
                        ops.push(Op::Str(&d[s..e], true));
                        i = (e + 1).min(n);
                    }
                }
                b'[' => {
                    arr.clear();
                    i += 1;
                    loop {
                        while i < n && is_ws(d[i]) {
                            i += 1;
                        }
                        if i >= n {
                            break;
                        }
                        match d[i] {
                            b']' => {
                                i += 1;
                                break;
                            }
                            b'(' => {
                                let e = lit_end(d, i);
                                arr.push(Op::Str(&d[i + 1..e.saturating_sub(1).max(i + 1)], false));
                                i = e;
                            }
                            b'<' => {
                                let s = i + 1;
                                let mut e = s;
                                while e < n && d[e] != b'>' {
                                    e += 1;
                                }
                                arr.push(Op::Str(&d[s..e], true));
                                i = (e + 1).min(n);
                            }
                            b'0'..=b'9' | b'-' | b'+' | b'.' => {
                                let s = i;
                                while i < n && matches!(d[i], b'0'..=b'9' | b'-' | b'+' | b'.') {
                                    i += 1;
                                }
                                arr.push(Op::Num(&d[s..i]));
                            }
                            b'[' => {
                                let mut depth = 0;
                                while i < n {
                                    if d[i] == b'[' {
                                        depth += 1;
                                    } else if d[i] == b']' {
                                        depth -= 1;
                                        if depth == 0 {
                                            i += 1;
                                            break;
                                        }
                                    }
                                    i += 1;
                                }
                            }
                            _ => {
                                let s = i;
                                while i < n && is_reg(d[i]) {
                                    i += 1;
                                }
                                if i == s {
                                    i += 1;
                                }
                            }
                        }
                    }
                    ops.push(Op::Arr);
                }
                b'0'..=b'9' | b'-' | b'+' | b'.' => {
                    let s = i;
                    i += 1;
                    while i < n && is_numc(d[i]) && d[i] != b'-' && d[i] != b'+' {
                        i += 1;
                    }
                    nb[nn & 7] = &d[s..i];
                    nn += 1;
                }
                b']' | b')' | b'>' | b'{' | b'}' => {
                    i += 1;
                }
                _ => {
                    let s = i;
                    while i < n && is_reg(d[i]) {
                        i += 1;
                    }
                    let op = &d[s..i];
                    match op {
                        b"Tj" => {
                            if let Some(Op::Str(r, h)) = ops.last() {
                                self.show1(&gs, &mut tm, r, *h);
                            }
                        }
                        b"TJ" => {
                            if let (Some(Op::Arr), true) = (ops.last(), gs.font.is_some()) {
                                let cx = Self::ctx(&gs, &tm);
                                let (mut ox, mut oy) = (cx.0[4], cx.0[5]);
                                let mut adv = 0.0;
                                let kscale = -gs.size * gs.th / 1000.0;
                                // inside one TJ the strings share a matrix: the gap between them is just the kern
                                let unit = (cx.0[0] * cx.0[0] + cx.0[1] * cx.0[1]).sqrt().max(1e-9);
                                let sp_thr = 0.15 * cx.2 / unit;
                                let ov_thr = -0.05 * cx.2 / unit;
                                let mut pending = 0.0f64;
                                let mut started = false;
                                for k in 0..arr.len() {
                                    match arr[k] {
                                        Op::Num(s) => {
                                            pending += parse_num(s) * kscale;
                                        }
                                        Op::Str(r, h) => {
                                            let a = if started && pending >= ov_thr {
                                                if pending > sp_thr && !self.last_ws {
                                                    self.out.push(' ');
                                                    self.last_ws = true;
                                                    self.acc = None;
                                                }
                                                self.fast_str(&gs, r, h)
                                            } else {
                                                None
                                            };
                                            adv += pending;
                                            ox += pending * cx.0[0];
                                            oy += pending * cx.0[1];
                                            pending = 0.0;
                                            let a = match a {
                                                Some(a) => a,
                                                None => self.show(&gs, &cx, ox, oy, r, h),
                                            };
                                            adv += a;
                                            ox += a * cx.0[0];
                                            oy += a * cx.0[1];
                                            self.pex = ox;
                                            self.pey = oy;
                                            self.pdir = cx.1;
                                            self.pfs = cx.2;
                                            self.has_prev = true;
                                            started = true;
                                        }
                                        _ => {}
                                    }
                                }
                                adv += pending;
                                tm[4] += adv * tm[0];
                                tm[5] += adv * tm[1];
                            }
                        }
                        b"Td" => {
                            let (x, y) = (num!(2, 0), num!(2, 1));
                            tlm = mul(&[1.0, 0.0, 0.0, 1.0, x, y], &tlm);
                            tm = tlm;
                        }
                        b"TD" => {
                            let (x, y) = (num!(2, 0), num!(2, 1));
                            gs.tl = -y;
                            tlm = mul(&[1.0, 0.0, 0.0, 1.0, x, y], &tlm);
                            tm = tlm;
                        }
                        b"Tm" => {
                            tlm = [
                                num!(6, 0),
                                num!(6, 1),
                                num!(6, 2),
                                num!(6, 3),
                                num!(6, 4),
                                num!(6, 5),
                            ];
                            tm = tlm;
                        }
                        b"T*" => {
                            tlm = mul(&[1.0, 0.0, 0.0, 1.0, 0.0, -gs.tl], &tlm);
                            tm = tlm;
                        }
                        b"'" => {
                            tlm = mul(&[1.0, 0.0, 0.0, 1.0, 0.0, -gs.tl], &tlm);
                            tm = tlm;
                            if let Some(Op::Str(r, h)) = ops.last() {
                                self.show1(&gs, &mut tm, r, *h);
                            }
                        }
                        b"\"" => {
                            gs.tw = num!(2, 0);
                            gs.tc = num!(2, 1);
                            tlm = mul(&[1.0, 0.0, 0.0, 1.0, 0.0, -gs.tl], &tlm);
                            tm = tlm;
                            if let Some(Op::Str(r, h)) = ops.last() {
                                self.show1(&gs, &mut tm, r, *h);
                            }
                        }
                        b"Tf" => {
                            if let Some(Op::Name(nm)) =
                                ops.iter().rev().find(|o| matches!(o, Op::Name(_))).copied()
                            {
                                gs.font = match fnames.iter().find(|(k, _)| *k == nm) {
                                    Some((_, f)) => f.clone(),
                                    None => {
                                        let f = self.font(res, nm);
                                        fnames.push((nm, f.clone()));
                                        f
                                    }
                                };
                            }
                            gs.size = num!(1, 0);
                        }
                        b"Tc" => gs.tc = num!(1, 0),
                        b"Tw" => gs.tw = num!(1, 0),
                        b"Tz" => gs.th = num!(1, 0) / 100.0,
                        b"TL" => gs.tl = num!(1, 0),
                        b"BT" => {
                            tm = ID;
                            tlm = ID;
                        }
                        b"q" => {
                            if stack.len() < 256 {
                                stack.push(gs.clone());
                            }
                        }
                        b"Q" => {
                            if let Some(g) = stack.pop() {
                                gs = g;
                            }
                        }
                        b"cm" => {
                            if nn >= 6 {
                                let m = [
                                    num!(6, 0),
                                    num!(6, 1),
                                    num!(6, 2),
                                    num!(6, 3),
                                    num!(6, 4),
                                    num!(6, 5),
                                ];
                                gs.ctm = mul(&m, &gs.ctm);
                            }
                        }
                        b"Do" => {
                            if let Some(Op::Name(nm)) = ops.last() {
                                self.form(res, nm, &gs);
                            }
                        }
                        b"BI" => {
                            i = skip_inline_image(d, i);
                        }
                        _ => {}
                    }
                    ops.clear();
                    nn = 0;
                    if i == s {
                        i += 1;
                    }
                }
            }
        }
    }

    fn form(&mut self, res: &Obj<'d>, name: &[u8], gs: &GS) {
        if self.forms.len() >= 12 {
            return;
        }
        let doc = self.doc;
        let xo = match res
            .dict()
            .and_then(|r| dget(r, b"XObject"))
            .map(|x| doc.resolve(x))
        {
            Some(x) => x,
            None => return,
        };
        let r = match xo.dict().and_then(|x| dget(x, name)) {
            Some(Obj::Ref(n, _)) => *n,
            _ => return,
        };
        if self.forms.contains(&r) {
            return;
        }
        let o = doc.get(r);
        let (fd, raw) = match &o {
            Obj::Stream(fd, raw) => (fd, *raw),
            _ => return,
        };
        if dget(fd, b"Subtype").and_then(|s| s.name()) != Some(b"Form") {
            return;
        }
        let m = match dget(fd, b"Matrix").map(|x| doc.resolve(x)) {
            Some(Obj::Arr(a)) if a.len() == 6 => {
                let v: Vec<f64> = a
                    .iter()
                    .map(|x| doc.resolve(x).num().unwrap_or(0.0))
                    .collect();
                [v[0], v[1], v[2], v[3], v[4], v[5]]
            }
            _ => ID,
        };
        let fres = match dget(fd, b"Resources").map(|x| doc.resolve(x)) {
            Some(r @ Obj::Dict(_)) => r,
            _ => res.clone(),
        };
        let data = doc.decode_stream(fd, raw);
        let mut g = gs.clone();
        g.ctm = mul(&m, &gs.ctm);
        self.forms.push(r);
        self.run(&data, &fres, g);
        self.forms.pop();
    }
}

fn skip_dict(d: &[u8], mut i: usize) -> usize {
    let n = d.len();
    let mut depth = 0;
    while i < n {
        if d[i] == b'<' && i + 1 < n && d[i + 1] == b'<' {
            depth += 1;
            i += 2;
            continue;
        }
        if d[i] == b'>' && i + 1 < n && d[i + 1] == b'>' {
            depth -= 1;
            i += 2;
            if depth == 0 {
                return i;
            }
            continue;
        }
        if d[i] == b'(' {
            i = lit_end(d, i);
            continue;
        }
        i += 1;
    }
    n
}

fn skip_inline_image(d: &[u8], i: usize) -> usize {
    let n = d.len();
    let mut j = i;
    // find "ID" token
    while j + 2 <= n {
        if &d[j..j + 2] == b"ID"
            && (j == 0 || is_ws(d[j - 1]) || is_delim(d[j - 1]))
            && d.get(j + 2).map_or(true, |&c| is_ws(c))
        {
            j += 3;
            break;
        }
        j += 1;
    }
    // find whitespace + "EI" + delimiter
    while j + 2 <= n {
        if &d[j..j + 2] == b"EI"
            && j > 0
            && is_ws(d[j - 1])
            && d.get(j + 2).map_or(true, |&c| is_ws(c) || is_delim(c))
        {
            return j + 2;
        }
        j += 1;
    }
    n
}

pub fn page_text(doc: &Doc, p: &PageRef, cache: &FontCache) -> PageText {
    let res = doc.page_resources(p);
    // text needs a font resource (directly or inside a form XObject); no fonts, no forms: nothing to decode
    let has = |k: &[u8]| res.dict().map_or(false, |r| dget(r, k).is_some());
    if !has(b"Font") && !has(b"XObject") {
        return PageText {
            text: String::new(),
            unmapped: 0,
        };
    }
    let content = doc.page_content(p);
    let mut ex = Ex {
        doc,
        cache,
        local: HashMap::new(),
        out: String::with_capacity(content.len() / 4),
        unmapped: 0,
        has_prev: false,
        pex: 0.0,
        pey: 0.0,
        pdir: (1.0, 0.0),
        pfs: 0.0,
        last_ws: true,
        acc: None,
        forms: Vec::new(),
        sbuf: Vec::new(),
    };
    let gs = GS {
        ctm: ID,
        tc: 0.0,
        tw: 0.0,
        th: 1.0,
        tl: 0.0,
        font: None,
        size: 0.0,
    };
    ex.run(&content, &res, gs);
    ex.newline();
    PageText {
        text: ex.out,
        unmapped: ex.unmapped,
    }
}

/// Spacing accent or combining mark -> combining mark.
fn combining(c: char) -> Option<char> {
    let m = match c as u32 {
        0x60 | 0x2CB => 0x300,
        0xB4 | 0x2CA => 0x301,
        0x2C6 | 0x5E => 0x302,
        0x2DC => 0x303,
        0xAF | 0x2C9 => 0x304,
        0x2D8 => 0x306,
        0x2D9 => 0x307,
        0xA8 => 0x308,
        0x2DA => 0x30A,
        0x2DD => 0x30B,
        0x2C7 => 0x30C,
        0xB8 => 0x327,
        0x2DB => 0x328,
        0x300..=0x36F => c as u32,
        _ => return None,
    };
    char::from_u32(m)
}
