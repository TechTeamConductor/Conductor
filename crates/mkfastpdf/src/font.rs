//! Font decode tables built from the font dictionary only (no font programs):
//! ToUnicode > Encoding/Differences glyph names > base encoding. Widths from /Widths or /W.

use crate::doc::Doc;
use crate::lex::*;
use std::collections::HashMap;
use std::sync::OnceLock;

const MULTI: u32 = 0xFFFF_FFFF;

pub struct Font {
    pub two: bool,
    pub g: Vec<(f32, u32)>, // code -> (width, char or 0 / MULTI), one lookup per glyph
    uni: Vec<u32>,          // code -> char (0 = unmapped, MULTI = see multi)
    multi: HashMap<u32, Box<str>>, // code -> several chars
    widths: Vec<f32>,       // code -> width in text space per unit size
    default_w: f32,
}

impl Font {
    fn new(
        two: bool,
        uni: Vec<u32>,
        multi: HashMap<u32, Box<str>>,
        widths: Vec<f32>,
        default_w: f32,
    ) -> Font {
        let n = if two { 0 } else { 256 }; // two-byte fonts look up uni/widths directly
        let g = (0..n)
            .map(|c| {
                let w = widths
                    .get(c)
                    .copied()
                    .filter(|w| *w > 0.0)
                    .unwrap_or(default_w);
                (w, uni.get(c).copied().unwrap_or(0))
            })
            .collect();
        Font {
            two,
            g,
            uni,
            multi,
            widths,
            default_w,
        }
    }
    /// (width, char) for any code.
    #[inline]
    pub fn glyph(&self, code: u32) -> (f32, u32) {
        match self.g.get(code as usize) {
            Some(g) => *g,
            None => (
                self.width(code),
                self.uni.get(code as usize).copied().unwrap_or(0),
            ),
        }
    }
    /// Multi-char mapping for a code marked MULTI.
    #[inline]
    pub fn multi(&self, code: u32) -> Option<&str> {
        self.multi.get(&code).map(|s| &**s)
    }
    #[inline]
    pub fn width(&self, code: u32) -> f32 {
        self.widths
            .get(code as usize)
            .copied()
            .filter(|w| *w > 0.0)
            .unwrap_or(self.default_w)
    }
    /// Push the Unicode text of `code`; false when unmapped.
    #[inline]
    pub fn push(&self, code: u32, out: &mut String) -> bool {
        match self.uni.get(code as usize).copied().unwrap_or(0) {
            0 => false,
            MULTI => match self.multi.get(&code) {
                Some(s) => {
                    out.push_str(s);
                    true
                }
                None => false,
            },
            c => {
                if let Some(ch) = char::from_u32(c) {
                    out.push(ch);
                    true
                } else {
                    false
                }
            }
        }
    }
    /// The single char a code maps to, if it maps to exactly one.
    #[inline]
    pub fn single(&self, code: u32) -> Option<char> {
        match self.uni.get(code as usize).copied().unwrap_or(0) {
            0 | MULTI => None,
            c => char::from_u32(c),
        }
    }
    #[inline]
    pub fn is_space(&self, code: u32) -> bool {
        self.uni.get(code as usize) == Some(&0x20)
    }
}

fn set_uni(uni: &mut Vec<u32>, multi: &mut HashMap<u32, Box<str>>, code: u32, s: &str) {
    if code as usize >= uni.len() {
        if code > 0x10FFFF {
            return;
        }
        uni.resize(code as usize + 1, 0);
    }
    let mut it = s.chars();
    match (it.next(), it.next()) {
        (Some(c), None) => uni[code as usize] = c as u32,
        (Some(_), Some(_)) => {
            uni[code as usize] = MULTI;
            multi.insert(code, s.into());
        }
        _ => {}
    }
}

fn utf16be(b: &[u8]) -> String {
    let u: Vec<u16> = b
        .chunks(2)
        .map(|c| {
            if c.len() == 2 {
                (c[0] as u16) << 8 | c[1] as u16
            } else {
                c[0] as u16
            }
        })
        .collect();
    String::from_utf16_lossy(&u)
}

fn hexnum(b: &[u8]) -> u32 {
    b.iter().fold(0u32, |a, &c| a.wrapping_shl(8) | c as u32)
}

/// Parse a ToUnicode CMap (bfchar, bfrange incl. array form).
fn tounicode(data: &[u8], uni: &mut Vec<u32>, multi: &mut HashMap<u32, Box<str>>) -> Option<usize> {
    let mut lx = Lx::new(data, 0);
    let mut code_len: Option<usize> = None;
    let mut toks: Vec<Obj> = Vec::new();
    loop {
        lx.skip_ws();
        if lx.p >= data.len() {
            break;
        }
        let c = data[lx.p];
        if c == b'<' || c == b'[' || c == b'(' || c == b'/' || c.is_ascii_digit() {
            match lx.parse() {
                Some(o) => toks.push(o),
                None => {}
            }
            continue;
        }
        let w = lx.word();
        if w.is_empty() {
            lx.p += 1;
            continue;
        }
        match w {
            b"endcodespacerange" => {
                if let Some(Obj::Str(s, true)) = toks.first() {
                    let mut v = Vec::new();
                    unhex(s, &mut v);
                    code_len = Some(v.len());
                }
            }
            b"endbfchar" => {
                for p in toks.chunks(2) {
                    if let [Obj::Str(a, ah), Obj::Str(b, bh)] = p {
                        let k = hexnum(&str_bytes(a, *ah));
                        let v = utf16be(&str_bytes(b, *bh));
                        if code_len.is_none() {
                            code_len = Some(str_bytes(a, *ah).len());
                        }
                        set_uni(uni, multi, k, &v);
                    }
                }
            }
            b"endbfrange" => {
                for p in toks.chunks(3) {
                    if p.len() < 3 {
                        break;
                    }
                    let (lo, hi) = match (&p[0], &p[1]) {
                        (Obj::Str(a, ah), Obj::Str(b, bh)) => {
                            (hexnum(&str_bytes(a, *ah)), hexnum(&str_bytes(b, *bh)))
                        }
                        _ => continue,
                    };
                    if hi < lo || hi - lo > 65535 {
                        continue;
                    }
                    match &p[2] {
                        Obj::Str(d, dh) => {
                            let base = str_bytes(d, *dh);
                            if base.is_empty() {
                                continue;
                            }
                            let mut u: Vec<u16> = base
                                .chunks(2)
                                .map(|c| {
                                    if c.len() == 2 {
                                        (c[0] as u16) << 8 | c[1] as u16
                                    } else {
                                        c[0] as u16
                                    }
                                })
                                .collect();
                            for k in lo..=hi {
                                set_uni(uni, multi, k, &String::from_utf16_lossy(&u));
                                if let Some(l) = u.last_mut() {
                                    *l = l.wrapping_add(1);
                                }
                            }
                        }
                        Obj::Arr(a) => {
                            for (i, x) in a.iter().enumerate() {
                                if let Obj::Str(s, h) = x {
                                    set_uni(uni, multi, lo + i as u32, &utf16be(&str_bytes(s, *h)));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
        if w.starts_with(b"begin") || w.starts_with(b"end") {
            toks.clear();
        }
    }
    code_len
}

// ---- encodings ----

const STD_HI: &[(u8, u32)] = &[
    (0xA1, 0xA1),
    (0xA2, 0xA2),
    (0xA3, 0xA3),
    (0xA4, 0x2044),
    (0xA5, 0xA5),
    (0xA6, 0x192),
    (0xA7, 0xA7),
    (0xA8, 0xA4),
    (0xA9, 0x27),
    (0xAA, 0x201C),
    (0xAB, 0xAB),
    (0xAC, 0x2039),
    (0xAD, 0x203A),
    (0xAE, 0xFB01),
    (0xAF, 0xFB02),
    (0xB1, 0x2013),
    (0xB2, 0x2020),
    (0xB3, 0x2021),
    (0xB4, 0xB7),
    (0xB6, 0xB6),
    (0xB7, 0x2022),
    (0xB8, 0x201A),
    (0xB9, 0x201E),
    (0xBA, 0x201D),
    (0xBB, 0xBB),
    (0xBC, 0x2026),
    (0xBD, 0x2030),
    (0xBF, 0xBF),
    (0xC1, 0x60),
    (0xC2, 0xB4),
    (0xC3, 0x2C6),
    (0xC4, 0x2DC),
    (0xC5, 0xAF),
    (0xC6, 0x2D8),
    (0xC7, 0x2D9),
    (0xC8, 0xA8),
    (0xCA, 0x2DA),
    (0xCB, 0xB8),
    (0xCD, 0x2DD),
    (0xCE, 0x2DB),
    (0xCF, 0x2C7),
    (0xD0, 0x2014),
    (0xE1, 0xC6),
    (0xE3, 0xAA),
    (0xE8, 0x141),
    (0xE9, 0xD8),
    (0xEA, 0x152),
    (0xEB, 0xBA),
    (0xF1, 0xE6),
    (0xF5, 0x131),
    (0xF8, 0x142),
    (0xF9, 0xF8),
    (0xFA, 0x153),
    (0xFB, 0xDF),
];
const CP1252: [u32; 32] = [
    0x20AC, 0, 0x201A, 0x192, 0x201E, 0x2026, 0x2020, 0x2021, 0x2C6, 0x2030, 0x160, 0x2039, 0x152,
    0, 0x17D, 0, 0, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014, 0x2DC, 0x2122, 0x161,
    0x203A, 0x153, 0, 0x17E, 0x178,
];
const MACROMAN: &str = "ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªºΩæø¿¡¬√ƒ≈∆«»…\u{a0}ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄¤‹›ﬁﬂ‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\u{f8ff}ÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ";

#[derive(Clone, Copy, PartialEq)]
enum Base {
    Std,
    Win,
    Mac,
    Latin,
}

fn base_table(b: Base) -> [u32; 256] {
    let mut t = [0u32; 256];
    for c in 0x20..0x7F {
        t[c] = c as u32;
    }
    match b {
        Base::Std => {
            t[0x27] = 0x2019;
            t[0x60] = 0x2018;
            for &(c, u) in STD_HI {
                t[c as usize] = u;
            }
        }
        Base::Win => {
            for i in 0..32 {
                t[0x80 + i] = CP1252[i];
            }
            for c in 0xA0..0x100 {
                t[c] = c as u32;
            }
            t[0xAD] = 0x2D;
        }
        Base::Mac => {
            for (i, ch) in MACROMAN.chars().enumerate().take(128) {
                t[0x80 + i] = ch as u32;
            }
        }
        Base::Latin => {
            for c in 0xA0..0x100 {
                t[c] = c as u32;
            }
            for i in 0..32 {
                t[0x80 + i] = CP1252[i];
            }
        }
    }
    t
}

const AGL: &str = "space 20 exclam 21 quotedbl 22 numbersign 23 dollar 24 percent 25 ampersand 26 quoteright 2019 quotesingle 27 parenleft 28 parenright 29 asterisk 2A plus 2B comma 2C hyphen 2D period 2E slash 2F zero 30 one 31 two 32 three 33 four 34 five 35 six 36 seven 37 eight 38 nine 39 colon 3A semicolon 3B less 3C equal 3D greater 3E question 3F at 40 bracketleft 5B backslash 5C bracketright 5D asciicircum 5E underscore 5F quoteleft 2018 grave 60 braceleft 7B bar 7C braceright 7D asciitilde 7E \
exclamdown A1 cent A2 sterling A3 currency A4 yen A5 brokenbar A6 section A7 dieresis A8 copyright A9 ordfeminine AA guillemotleft AB guillemetleft AB logicalnot AC sfthyphen AD registered AE macron AF degree B0 plusminus B1 twosuperior B2 threesuperior B3 acute B4 mu B5 paragraph B6 periodcentered B7 cedilla B8 onesuperior B9 ordmasculine BA guillemotright BB guillemetright BB onequarter BC onehalf BD threequarters BE questiondown BF \
Agrave C0 Aacute C1 Acircumflex C2 Atilde C3 Adieresis C4 Aring C5 AE C6 Ccedilla C7 Egrave C8 Eacute C9 Ecircumflex CA Edieresis CB Igrave CC Iacute CD Icircumflex CE Idieresis CF Eth D0 Ntilde D1 Ograve D2 Oacute D3 Ocircumflex D4 Otilde D5 Odieresis D6 multiply D7 Oslash D8 Ugrave D9 Uacute DA Ucircumflex DB Udieresis DC Yacute DD Thorn DE germandbls DF \
agrave E0 aacute E1 acircumflex E2 atilde E3 adieresis E4 aring E5 ae E6 ccedilla E7 egrave E8 eacute E9 ecircumflex EA edieresis EB igrave EC iacute ED icircumflex EE idieresis EF eth F0 ntilde F1 ograve F2 oacute F3 ocircumflex F4 otilde F5 odieresis F6 divide F7 oslash F8 ugrave F9 uacute FA ucircumflex FB udieresis FC yacute FD thorn FE ydieresis FF \
Amacron 100 amacron 101 Abreve 102 abreve 103 Aogonek 104 aogonek 105 Cacute 106 cacute 107 Ccaron 10C ccaron 10D Dcaron 10E dcaron 10F Dcroat 110 dcroat 111 Emacron 112 emacron 113 Edotaccent 116 edotaccent 117 Eogonek 118 eogonek 119 Ecaron 11A ecaron 11B Gbreve 11E gbreve 11F Idotaccent 130 dotlessi 131 IJ 132 ij 133 Lacute 139 lacute 13A Lcaron 13D lcaron 13E Lslash 141 lslash 142 Nacute 143 nacute 144 Ncaron 147 ncaron 148 Eng 14A eng 14B Ohungarumlaut 150 ohungarumlaut 151 OE 152 oe 153 Racute 154 racute 155 Rcaron 158 rcaron 159 Sacute 15A sacute 15B Scedilla 15E scedilla 15F Scaron 160 scaron 161 Tcedilla 162 tcedilla 163 Tcaron 164 tcaron 165 Uring 16E uring 16F Uhungarumlaut 170 uhungarumlaut 171 Ydieresis 178 Zacute 179 zacute 17A Zdotaccent 17B zdotaccent 17C Zcaron 17D zcaron 17E florin 192 dotlessj 237 \
circumflex 2C6 caron 2C7 breve 2D8 dotaccent 2D9 ring 2DA ogonek 2DB tilde 2DC hungarumlaut 2DD \
endash 2013 emdash 2014 quotesinglbase 201A quotedblleft 201C quotedblright 201D quotedblbase 201E dagger 2020 daggerdbl 2021 bullet 2022 ellipsis 2026 perthousand 2030 minute 2032 second 2033 guilsinglleft 2039 guilsinglright 203A fraction 2044 Euro 20AC trademark 2122 minus 2212 \
fi FB01 fl FB02 ff FB00 ffi FB03 ffl FB04 nbspace A0 nonbreakingspace A0 visiblespace 2423 cwm 200C compwordmark 200C \
Alpha 391 Beta 392 Gamma 393 Delta 394 Epsilon 395 Zeta 396 Eta 397 Theta 398 Iota 399 Kappa 39A Lambda 39B Mu 39C Nu 39D Xi 39E Omicron 39F Pi 3A0 Rho 3A1 Sigma 3A3 Tau 3A4 Upsilon 3A5 Phi 3A6 Chi 3A7 Psi 3A8 Omega 3A9 \
alpha 3B1 beta 3B2 gamma 3B3 delta 3B4 epsilon 3B5 zeta 3B6 eta 3B7 theta 3B8 iota 3B9 kappa 3BA lambda 3BB nu 3BD xi 3BE omicron 3BF pi 3C0 rho 3C1 sigma1 3C2 sigma 3C3 tau 3C4 upsilon 3C5 phi 3C6 chi 3C7 psi 3C8 omega 3C9 theta1 3D1 phi1 3D5 omega1 3D6 epsilon1 3F5 \
arrowleft 2190 arrowup 2191 arrowright 2192 arrowdown 2193 arrowboth 2194 arrowupdn 2195 arrowdblleft 21D0 arrowdblup 21D1 arrowdblright 21D2 arrowdbldown 21D3 arrowdblboth 21D4 universal 2200 partialdiff 2202 existential 2203 emptyset 2205 nabla 2207 element 2208 notelement 2209 suchthat 220B product 220F summation 2211 asteriskmath 2217 radical 221A proportional 221D infinity 221E angle 2220 logicaland 2227 logicalor 2228 intersection 2229 union 222A integral 222B therefore 2234 similar 223C congruent 2245 approxequal 2248 notequal 2260 equivalence 2261 lessequal 2264 greaterequal 2265 propersubset 2282 propersuperset 2283 reflexsubset 2286 reflexsuperset 2287 circleplus 2295 circlemultiply 2297 perpendicular 22A5 dotmath 22C5 centigrade 2103 interrobang 203D musicalnote 266A peso 20B1 lira 20A4 won 20A9 naira 20A6 dong 20AB openbullet 25E6 bigcircle 25EF lozenge 25CA spade 2660 club 2663 heart 2665 diamond 2666 checkmark 2713 \
afii10017 410 afii10018 411 afii10019 412 afii10020 413 afii10021 414 afii10022 415 afii10024 416 afii10025 417 afii10026 418 afii10027 419 afii10028 41A afii10029 41B afii10030 41C afii10031 41D afii10032 41E afii10033 41F afii10034 420 afii10035 421 afii10036 422 afii10037 423 afii10038 424 afii10039 425 afii10040 426 afii10041 427 afii10042 428 afii10043 429 afii10044 42A afii10045 42B afii10046 42C afii10047 42D afii10048 42E afii10049 42F \
afii10065 430 afii10066 431 afii10067 432 afii10068 433 afii10069 434 afii10070 435 afii10072 436 afii10073 437 afii10074 438 afii10075 439 afii10076 43A afii10077 43B afii10078 43C afii10079 43D afii10080 43E afii10081 43F afii10082 440 afii10083 441 afii10084 442 afii10085 443 afii10086 444 afii10087 445 afii10088 446 afii10089 447 afii10090 448 afii10091 449 afii10092 44A afii10093 44B afii10094 44C afii10095 44D afii10096 44E afii10097 44F";

fn agl() -> &'static HashMap<&'static str, u32> {
    static T: OnceLock<HashMap<&'static str, u32>> = OnceLock::new();
    T.get_or_init(|| {
        let mut m = HashMap::new();
        let mut it = AGL.split_whitespace();
        while let (Some(n), Some(h)) = (it.next(), it.next()) {
            m.insert(n, u32::from_str_radix(h, 16).unwrap_or(0));
        }
        m
    })
}

/// Glyph name -> Unicode string (AGL subset, uniXXXX, uXXXX, suffixes, f_i ligature form).
pub fn glyph_name(name: &[u8]) -> Option<String> {
    let name = std::str::from_utf8(name).ok()?;
    let base = name.split('.').next().unwrap_or(name);
    if base.is_empty() {
        return None;
    }
    if base.contains('_') {
        let mut s = String::new();
        for part in base.split('_') {
            s.push_str(&glyph_name(part.as_bytes())?);
        }
        return Some(s);
    }
    if let Some(&u) = agl().get(base) {
        return char::from_u32(u).map(|c| c.to_string());
    }
    if base.len() == 1 && base.as_bytes()[0].is_ascii_alphabetic() {
        return Some(base.to_string());
    }
    if let Some(h) = base.strip_prefix("uni") {
        if h.len() >= 4 && h.len() % 4 == 0 && h.chars().all(|c| c.is_ascii_hexdigit()) {
            let mut s = String::new();
            for i in (0..h.len()).step_by(4) {
                s.push(char::from_u32(u32::from_str_radix(&h[i..i + 4], 16).ok()?)?);
            }
            return Some(s);
        }
    }
    if let Some(h) = base.strip_prefix('u') {
        if (4..=6).contains(&h.len()) && h.chars().all(|c| c.is_ascii_hexdigit()) {
            return char::from_u32(u32::from_str_radix(h, 16).ok()?).map(|c| c.to_string());
        }
    }
    // small-cap / oldstyle style names like "Asmall", "zerooldstyle"
    for suf in ["small", "oldstyle", "superior", "inferior"] {
        if let Some(b) = base.strip_suffix(suf) {
            if !b.is_empty() {
                return glyph_name(b.as_bytes());
            }
        }
    }
    None
}

fn num_arr(doc: &Doc, o: Option<&Obj>) -> Vec<f32> {
    match o.map(|x| doc.resolve(x)) {
        Some(Obj::Arr(a)) => a
            .iter()
            .map(|x| doc.resolve(x).num().unwrap_or(0.0) as f32)
            .collect(),
        _ => Vec::new(),
    }
}

pub fn load(doc: &Doc, fo: &Obj) -> Font {
    let fd = doc.resolve(fo);
    let d = match fd.dict() {
        Some(d) => d.clone(),
        None => return Font::new(false, Vec::new(), HashMap::new(), Vec::new(), 0.5),
    };
    let sub = dget(&d, b"Subtype").and_then(|s| s.name()).unwrap_or(b"");
    let mut uni: Vec<u32> = Vec::new();
    let mut multi = HashMap::new();
    let mut widths: Vec<f32> = Vec::new();
    let mut default_w = 0.5f32;
    let tu = dget(&d, b"ToUnicode").map(|t| doc.resolve(t));

    if sub == b"Type0" {
        let desc = dget(&d, b"DescendantFonts").map(|x| doc.resolve(x));
        let df = desc
            .as_ref()
            .and_then(|a| a.arr())
            .and_then(|a| a.first())
            .map(|x| doc.resolve(x));
        if let Some(dfd) = df.as_ref().and_then(|x| x.dict()) {
            default_w = dget(dfd, b"DW")
                .and_then(|x| doc.resolve(x).num())
                .unwrap_or(1000.0) as f32
                / 1000.0;
            if let Some(Obj::Arr(w)) = dget(dfd, b"W").map(|x| doc.resolve(x)) {
                let mut i = 0;
                while i + 1 < w.len() {
                    let c0 = doc.resolve(&w[i]).int().unwrap_or(0).max(0) as usize;
                    match doc.resolve(&w[i + 1]) {
                        Obj::Arr(ws) => {
                            for (k, x) in ws.iter().enumerate() {
                                let c = c0 + k;
                                if c > 0x10FFFF {
                                    break;
                                }
                                if c >= widths.len() {
                                    widths.resize(c + 1, 0.0);
                                }
                                widths[c] = doc.resolve(x).num().unwrap_or(0.0) as f32 / 1000.0;
                            }
                            i += 2;
                        }
                        o => {
                            if i + 2 >= w.len() {
                                break;
                            }
                            let c1 = o.int().unwrap_or(0).max(0) as usize;
                            let wv = doc.resolve(&w[i + 2]).num().unwrap_or(0.0) as f32 / 1000.0;
                            if c1 >= c0 && c1 - c0 < 70000 && c1 <= 0x10FFFF {
                                if c1 >= widths.len() {
                                    widths.resize(c1 + 1, 0.0);
                                }
                                for c in c0..=c1 {
                                    widths[c] = wv;
                                }
                            }
                            i += 3;
                        }
                    }
                }
            }
        }
        if let Some(Obj::Stream(td, raw)) = &tu {
            let data = doc.decode_stream(td, raw);
            tounicode(&data, &mut uni, &mut multi);
        }
        return Font::new(true, uni, multi, widths, default_w);
    }

    // simple font
    let scale = if sub == b"Type3" {
        match dget(&d, b"FontMatrix").map(|x| doc.resolve(x)) {
            Some(Obj::Arr(a)) if !a.is_empty() => doc.resolve(&a[0]).num().unwrap_or(0.001) as f32,
            _ => 0.001,
        }
    } else {
        0.001
    };
    let first = dget(&d, b"FirstChar")
        .and_then(|x| doc.resolve(x).int())
        .unwrap_or(0)
        .max(0) as usize;
    let ws = num_arr(doc, dget(&d, b"Widths"));
    widths = vec![0.0; 256];
    for (i, w) in ws.iter().enumerate() {
        if first + i < 256 {
            widths[first + i] = w * scale;
        }
    }
    let fdesc = dget(&d, b"FontDescriptor").map(|x| doc.resolve(x));
    let fdd = fdesc.as_ref().and_then(|x| x.dict());
    let missing = fdd
        .and_then(|x| dget(x, b"MissingWidth"))
        .and_then(|x| doc.resolve(x).num())
        .unwrap_or(0.0) as f32
        * scale;
    let base_font = dget(&d, b"BaseFont").and_then(|x| x.name()).unwrap_or(b"");
    default_w = if missing > 0.0 {
        missing
    } else if ws.is_empty() {
        if base_font.windows(7).any(|w| w == b"Courier") {
            0.6
        } else {
            0.5
        }
    } else {
        0.0
    };
    let flags = fdd
        .and_then(|x| dget(x, b"Flags"))
        .and_then(|x| doc.resolve(x).int())
        .unwrap_or(0);
    let symbolic = flags & 4 != 0 && flags & 32 == 0;

    let enc = dget(&d, b"Encoding").map(|x| doc.resolve(x));
    let (base, diffs) = match &enc {
        Some(Obj::Name(n)) => (Some(*n), None),
        Some(Obj::Dict(ed)) => (
            dget(ed, b"BaseEncoding").and_then(|x| x.name()),
            dget(ed, b"Differences").map(|x| doc.resolve(x)),
        ),
        _ => (None, None),
    };
    let b = match base {
        Some(b"WinAnsiEncoding") => Base::Win,
        Some(b"MacRomanEncoding") => Base::Mac,
        Some(b"StandardEncoding") => Base::Std,
        _ => {
            if sub == b"TrueType" || symbolic {
                Base::Latin
            } else {
                Base::Std
            }
        }
    };
    let t = base_table(b);
    uni = t.to_vec();
    if let Some(Obj::Arr(a)) = &diffs {
        let mut code = 0usize;
        for x in a {
            match doc.resolve(x) {
                Obj::Int(c) => code = c.max(0) as usize,
                Obj::Real(c) => code = c.max(0.0) as usize,
                Obj::Name(n) => {
                    if code < 256 {
                        match glyph_name(n) {
                            Some(s) => set_uni(&mut uni, &mut multi, code as u32, &s),
                            None => {
                                // names like /a27 or /g65 that carry their own code: keep the base-encoding char
                                let pre = n.iter().take_while(|c| c.is_ascii_alphabetic()).count();
                                let digits = &n[pre..];
                                let self_coded = (1..=2).contains(&pre)
                                    && !digits.is_empty()
                                    && digits.iter().all(|c| c.is_ascii_digit())
                                    && parse_num(digits) as usize == code;
                                if !self_coded {
                                    uni[code] = 0;
                                }
                            }
                        }
                    }
                    code += 1;
                }
                _ => {}
            }
        }
    }
    if let Some(Obj::Stream(td, raw)) = &tu {
        let data = doc.decode_stream(td, raw);
        tounicode(&data, &mut uni, &mut multi);
    }
    Font::new(false, uni, multi, widths, default_w)
}
