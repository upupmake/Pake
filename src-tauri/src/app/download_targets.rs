//! One-shot destination override for a native WebView download (used by the
//! in-app save-as prompt for blob:/data: downloads and Windows native paths).

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const PENDING_TTL: Duration = Duration::from_secs(60);

fn pending() -> &'static Mutex<Option<(Instant, PathBuf)>> {
    static PENDING: OnceLock<Mutex<Option<(Instant, PathBuf)>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(None))
}

pub fn remember_native_download_path(path: PathBuf) {
    if let Ok(mut slot) = pending().lock() {
        *slot = Some((Instant::now(), path));
    }
}

pub fn take_native_download_path() -> Option<PathBuf> {
    let mut slot = pending().lock().ok()?;
    let (at, path) = slot.take()?;
    (at.elapsed() <= PENDING_TTL).then_some(path)
}
