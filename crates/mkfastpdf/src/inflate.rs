//! Table-driven DEFLATE decoder. 64-bit bit buffer, 10-bit primary lookup,
//! canonical slow path for longer codes. Returns partial output on corrupt data.

const FAST: u32 = 10;

struct Huff {
    fast: Vec<u16>, // (sym << 4) | len, 0 = slow path
    count: [u16; 16],
    symbol: Vec<u16>,
}

fn build(lengths: &[u8]) -> Option<Huff> {
    let mut count = [0u16; 16];
    for &l in lengths {
        count[l as usize] += 1;
    }
    count[0] = 0;
    let mut offs = [0u16; 16];
    for i in 1..15 {
        offs[i + 1] = offs[i] + count[i];
    }
    let mut symbol = vec![0u16; lengths.len()];
    for (s, &l) in lengths.iter().enumerate() {
        if l != 0 {
            symbol[offs[l as usize] as usize] = s as u16;
            offs[l as usize] += 1;
        }
    }
    let mut fast = vec![0u16; 1 << FAST];
    let mut code: u32 = 0;
    let mut next = [0u32; 16];
    for len in 1..16 {
        code = (code + count[len - 1] as u32) << 1;
        next[len] = code;
    }
    for (s, &l) in lengths.iter().enumerate() {
        let l = l as u32;
        if l == 0 {
            continue;
        }
        let c = next[l as usize];
        next[l as usize] += 1;
        if l <= FAST {
            let rev = c.reverse_bits() >> (32 - l);
            let mut k = rev;
            while k < (1 << FAST) {
                fast[k as usize] = ((s as u16) << 4) | l as u16;
                k += 1 << l;
            }
        }
    }
    Some(Huff {
        fast,
        count,
        symbol,
    })
}

struct Bits<'a> {
    src: &'a [u8],
    pos: usize,
    buf: u64,
    cnt: u32,
    over: usize,
}

impl<'a> Bits<'a> {
    #[inline(always)]
    fn refill(&mut self) {
        if self.pos + 8 <= self.src.len() {
            let w = u64::from_le_bytes(self.src[self.pos..self.pos + 8].try_into().unwrap());
            self.buf |= w.wrapping_shl(self.cnt);
            self.pos += (63u32.wrapping_sub(self.cnt) >> 3) as usize;
            self.cnt |= 56;
        } else {
            while self.cnt <= 56 {
                if self.pos < self.src.len() {
                    self.buf |= (self.src[self.pos] as u64).wrapping_shl(self.cnt);
                    self.pos += 1;
                } else {
                    self.over += 1;
                }
                self.cnt = self.cnt.wrapping_add(8);
            }
        }
    }
    #[inline(always)]
    fn take(&mut self, n: u32) -> u32 {
        let v = (self.buf & ((1u64 << n) - 1)) as u32;
        self.buf >>= n;
        self.cnt = self.cnt.wrapping_sub(n); // truncated input may underflow; `over` reports it
        v
    }
    #[inline(always)]
    fn decode(&mut self, h: &Huff) -> Option<u16> {
        let e = h.fast[(self.buf & ((1 << FAST) - 1)) as usize];
        if e != 0 {
            let l = (e & 15) as u32;
            self.buf >>= l;
            self.cnt = self.cnt.wrapping_sub(l); // truncated input may underflow; `over` reports it
            return Some(e >> 4);
        }
        // slow canonical walk
        let (mut code, mut first, mut index) = (0i32, 0i32, 0i32);
        for len in 1..16u32 {
            code |= ((self.buf >> (len - 1)) & 1) as i32;
            let count = h.count[len as usize] as i32;
            if code - count < first {
                self.buf >>= len;
                self.cnt = self.cnt.wrapping_sub(len); // truncated input may underflow; `over` reports it
                return h.symbol.get((index + (code - first)) as usize).copied();
            }
            index += count;
            first += count;
            first <<= 1;
            code <<= 1;
        }
        None
    }
}

const LB: [u16; 29] = [
    3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
    163, 195, 227, 258,
];
const LE: [u8; 29] = [
    0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DB: [u16; 30] = [
    1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
    2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DE: [u8; 30] = [
    0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13,
    13,
];

fn fixed() -> &'static (Huff, Huff) {
    static F: std::sync::OnceLock<(Huff, Huff)> = std::sync::OnceLock::new();
    F.get_or_init(|| {
        let mut fl = [0u8; 288];
        for i in 0..144 {
            fl[i] = 8;
        }
        for i in 144..256 {
            fl[i] = 9;
        }
        for i in 256..280 {
            fl[i] = 7;
        }
        for i in 280..288 {
            fl[i] = 8;
        }
        (build(&fl).unwrap(), build(&[5u8; 30]).unwrap())
    })
}

fn codes(b: &mut Bits, out: &mut Vec<u8>, lc: &Huff, dc: &Huff) -> bool {
    loop {
        if out.capacity() - out.len() <= 1024 {
            let add = out.len().max(1 << 16);
            out.reserve(add);
        }
        let mut len_now = out.len();
        let cap_end = out.capacity() - 320;
        let base = out.as_mut_ptr();
        // inner loop: no capacity checks until close to the end of the reserved space
        let ok = loop {
            if len_now >= cap_end {
                break None;
            }
            b.refill();
            if b.over > 8 {
                break Some(false);
            }
            let sym = match b.decode(lc) {
                Some(s) => s as usize,
                None => break Some(false),
            };
            if sym < 256 {
                unsafe {
                    *base.add(len_now) = sym as u8;
                }
                len_now += 1;
                // a second literal often fits in the same refill
                if b.cnt >= 15 {
                    let e = lc.fast[(b.buf & ((1 << FAST) - 1)) as usize];
                    if e != 0 && (e >> 4) < 256 {
                        let l = (e & 15) as u32;
                        b.buf >>= l;
                        b.cnt -= l;
                        unsafe {
                            *base.add(len_now) = (e >> 4) as u8;
                        }
                        len_now += 1;
                    }
                }
                continue;
            }
            if sym == 256 {
                break Some(true);
            }
            let s = sym - 257;
            if s >= 29 {
                break Some(false);
            }
            let len = LB[s] as usize + b.take(LE[s] as u32) as usize;
            let ds = match b.decode(dc) {
                Some(d) => d as usize,
                None => break Some(false),
            };
            if ds >= 30 {
                break Some(false);
            }
            let dist = DB[ds] as usize + b.take(DE[ds] as u32) as usize;
            if dist > len_now || dist == 0 {
                break Some(false);
            }
            unsafe {
                let dst = base.add(len_now);
                let src = dst.sub(dist);
                if dist >= 8 {
                    let mut k = 0;
                    while k < len {
                        std::ptr::write_unaligned(
                            dst.add(k) as *mut u64,
                            std::ptr::read_unaligned(src.add(k) as *const u64),
                        );
                        k += 8;
                    }
                } else if dist == 1 {
                    std::ptr::write_bytes(dst, *src, len);
                } else {
                    for k in 0..len {
                        *dst.add(k) = *src.add(k);
                    }
                }
            }
            len_now += len;
        };
        unsafe {
            out.set_len(len_now);
        }
        match ok {
            Some(r) => return r,
            None => continue,
        }
    }
}

/// Raw DEFLATE. On corrupt input keeps what was decoded so far.
pub fn inflate_raw_into(src: &[u8], out: &mut Vec<u8>) -> bool {
    let mut b = Bits {
        src,
        pos: 0,
        buf: 0,
        cnt: 0,
        over: 0,
    };
    loop {
        b.refill();
        if b.over > 8 {
            return false;
        }
        let last = b.take(1);
        let typ = b.take(2);
        match typ {
            0 => {
                let drop = b.cnt & 7;
                b.take(drop);
                // remaining whole bytes in buffer are unread input: rewind
                let back = ((b.cnt / 8) as usize).saturating_sub(b.over);
                let p = b.pos - back;
                b.buf = 0;
                b.cnt = 0;
                b.over = 0;
                if p + 4 > src.len() {
                    return false;
                }
                let len = src[p] as usize | (src[p + 1] as usize) << 8;
                let s = p + 4;
                let e = (s + len).min(src.len());
                out.extend_from_slice(&src[s..e]);
                b.pos = e;
                if e < s + len {
                    return false;
                }
            }
            1 => {
                let f = fixed();
                if !codes(&mut b, out, &f.0, &f.1) {
                    return false;
                }
            }
            2 => {
                let nlen = b.take(5) as usize + 257;
                let ndist = b.take(5) as usize + 1;
                let ncode = b.take(4) as usize + 4;
                const ORD: [usize; 19] = [
                    16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
                ];
                let mut cl = [0u8; 19];
                b.refill();
                for i in 0..ncode {
                    cl[ORD[i]] = b.take(3) as u8;
                }
                let clh = match build(&cl) {
                    Some(h) => h,
                    None => return false,
                };
                let mut ll = [0u8; 320];
                let mut idx = 0;
                while idx < nlen + ndist {
                    b.refill();
                    if b.over > 8 {
                        return false;
                    }
                    let sym = match b.decode(&clh) {
                        Some(s) => s,
                        None => return false,
                    };
                    if sym < 16 {
                        ll[idx] = sym as u8;
                        idx += 1;
                        continue;
                    }
                    let (v, rep) = match sym {
                        16 => {
                            if idx == 0 {
                                return false;
                            }
                            (ll[idx - 1], 3 + b.take(2) as usize)
                        }
                        17 => (0, 3 + b.take(3) as usize),
                        _ => (0, 11 + b.take(7) as usize),
                    };
                    if idx + rep > nlen + ndist {
                        return false;
                    }
                    for _ in 0..rep {
                        ll[idx] = v;
                        idx += 1;
                    }
                }
                let lc = match build(&ll[..nlen]) {
                    Some(h) => h,
                    None => return false,
                };
                let dc = match build(&ll[nlen..nlen + ndist]) {
                    Some(h) => h,
                    None => return false,
                };
                if !codes(&mut b, out, &lc, &dc) {
                    return false;
                }
            }
            _ => return false,
        }
        if last == 1 {
            return true;
        }
    }
}

/// Deflate with a 2-byte header, or raw deflate; returns whatever could be decoded.
pub fn inflate(src: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(src.len() * 4 + 64);
    if src.len() >= 2 && (src[0] & 0x0f) == 8 && ((src[0] as u16) << 8 | src[1] as u16) % 31 == 0 {
        if inflate_raw_into(&src[2..], &mut out) || !out.is_empty() {
            return out;
        }
        out.clear();
    }
    inflate_raw_into(src, &mut out);
    out
}
