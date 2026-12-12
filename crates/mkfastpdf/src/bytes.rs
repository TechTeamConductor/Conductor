//! File bytes: memory-mapped on Unix (only touched pages are read), owned otherwise.
use std::ops::Deref;

pub enum Bytes {
    Owned(Vec<u8>),
    #[cfg(unix)]
    Mapped(*const u8, usize),
}
unsafe impl Send for Bytes {}
unsafe impl Sync for Bytes {}

impl Deref for Bytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Bytes::Owned(v) => v,
            #[cfg(unix)]
            Bytes::Mapped(p, n) => unsafe { std::slice::from_raw_parts(*p, *n) },
        }
    }
}

#[cfg(unix)]
extern "C" {
    fn mmap(addr: *mut u8, len: usize, prot: i32, flags: i32, fd: i32, off: i64) -> *mut u8;
    fn munmap(addr: *mut u8, len: usize) -> i32;
}

impl Drop for Bytes {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Bytes::Mapped(p, n) = self {
            unsafe {
                munmap(*p as *mut u8, *n);
            }
        }
    }
}

impl Bytes {
    pub fn open(path: &str) -> std::io::Result<Bytes> {
        #[cfg(unix)]
        {
            use std::os::unix::io::AsRawFd;
            let f = std::fs::File::open(path)?;
            let n = f.metadata()?.len() as usize;
            if n > 0 {
                // PROT_READ = 1, MAP_PRIVATE = 2
                let p = unsafe { mmap(std::ptr::null_mut(), n, 1, 2, f.as_raw_fd(), 0) };
                if !p.is_null() && p as isize != -1 {
                    return Ok(Bytes::Mapped(p, n));
                }
            }
        }
        Ok(Bytes::Owned(std::fs::read(path)?))
    }
}
