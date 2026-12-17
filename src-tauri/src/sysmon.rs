//! Hardware telemetry for the System tab: CPU, GPU, memory, disk and network,
//! read from Windows performance counters (the same ones Task Manager uses).
//! Only runs while the tab is open.
use serde::Serialize;
use std::sync::atomic::{AtomicU32, Ordering};
use tauri::{AppHandle, Emitter};

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Stats {
    pub cpu: f64,
    pub gpu: Option<f64>,
    pub ram_used: u64,
    /// Usable memory (what the percentage is of, like Task Manager).
    pub ram_total: u64,
    /// Installed memory (Task Manager's headline figure); 0 when unknown.
    pub ram_installed: u64,
    /// Every fixed drive, system drive first.
    pub drives: Vec<Drive>,
    pub down: f64,
    pub up: f64,
    /// Laptop battery, when there is one.
    pub battery: Option<crate::power::PowerStatus>,
}

#[derive(Serialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    pub name: String,
    pub used: u64,
    pub total: u64,
}

/// How many open System tabs want updates (the thread idles at 0).
static WATCHERS: AtomicU32 = AtomicU32::new(0);

pub fn watch(on: bool) {
    if on {
        WATCHERS.fetch_add(1, Ordering::Relaxed);
    } else {
        if WATCHERS.load(Ordering::Relaxed) > 0 {
            WATCHERS.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

#[cfg(windows)]
pub fn spawn(app: AppHandle) {
    std::thread::spawn(move || imp::run(app));
}
#[cfg(not(windows))]
pub fn spawn(_app: AppHandle) {}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::time::Duration;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetDriveTypeW, GetLogicalDrives};
    use windows::Win32::System::Performance::*;
    use windows::Win32::System::SystemInformation::{GetPhysicallyInstalledSystemMemory, GlobalMemoryStatusEx, MEMORYSTATUSEX};

    struct Pdh {
        query: PDH_HQUERY,
        cpu: PDH_HCOUNTER,
        gpu: Option<PDH_HCOUNTER>,
        down: PDH_HCOUNTER,
        up: PDH_HCOUNTER,
    }

    unsafe fn counter(q: PDH_HQUERY, path: PCWSTR) -> Option<PDH_HCOUNTER> {
        let mut c = PDH_HCOUNTER::default();
        (PdhAddEnglishCounterW(q, path, 0, &mut c) == 0).then_some(c)
    }

    unsafe fn open() -> Option<Pdh> {
        let mut query = PDH_HQUERY::default();
        if PdhOpenQueryW(PCWSTR::null(), 0, &mut query) != 0 {
            return None;
        }
        // "% Processor Utility" matches Task Manager on modern Windows; fall back to the classic one.
        let cpu = counter(query, w!("\\Processor Information(_Total)\\% Processor Utility"))
            .or_else(|| counter(query, w!("\\Processor(_Total)\\% Processor Time")))?;
        let gpu = counter(query, w!("\\GPU Engine(*engtype_3D)\\Utilization Percentage"));
        let down = counter(query, w!("\\Network Interface(*)\\Bytes Received/sec"))?;
        let up = counter(query, w!("\\Network Interface(*)\\Bytes Sent/sec"))?;
        PdhCollectQueryData(query);
        Some(Pdh { query, cpu, gpu, down, up })
    }

    unsafe fn single(c: PDH_HCOUNTER) -> Option<f64> {
        let mut v = PDH_FMT_COUNTERVALUE::default();
        if PdhGetFormattedCounterValue(c, PDH_FMT_DOUBLE, None, &mut v) != 0 {
            return None;
        }
        Some(v.Anonymous.doubleValue)
    }

    /// Sum over all instances of a wildcard counter.
    unsafe fn sum(c: PDH_HCOUNTER) -> Option<f64> {
        let mut size = 0u32;
        let mut count = 0u32;
        let r = PdhGetFormattedCounterArrayW(c, PDH_FMT(PDH_FMT_DOUBLE.0 | 0x8000), &mut size, &mut count, None);
        if r != PDH_MORE_DATA || size == 0 {
            return if r == 0 { Some(0.0) } else { None };
        }
        // Buffer of `size` bytes, aligned for the item struct.
        let n = (size as usize).div_ceil(std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>());
        let mut buf: Vec<PDH_FMT_COUNTERVALUE_ITEM_W> = Vec::with_capacity(n);
        let r = PdhGetFormattedCounterArrayW(c, PDH_FMT(PDH_FMT_DOUBLE.0 | 0x8000), &mut size, &mut count, Some(buf.as_mut_ptr()));
        if r != 0 {
            return None;
        }
        buf.set_len(count as usize);
        Some(buf.iter().filter(|i| i.FmtValue.CStatus == 0).map(|i| i.FmtValue.Anonymous.doubleValue).sum())
    }

    fn memory() -> (u64, u64, u64) {
        let mut m = MEMORYSTATUSEX { dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32, ..Default::default() };
        let mut kb = 0u64;
        unsafe {
            let installed = if GetPhysicallyInstalledSystemMemory(&mut kb).is_ok() { kb * 1024 } else { 0 };
            if GlobalMemoryStatusEx(&mut m).is_ok() {
                return (m.ullTotalPhys - m.ullAvailPhys, m.ullTotalPhys, installed.max(m.ullTotalPhys));
            }
        }
        (0, 0, 0)
    }

    /// Used/total for one drive root such as "C:".
    fn drive(name: &str) -> Option<Drive> {
        let path: Vec<u16> = format!("{name}\\").encode_utf16().chain(Some(0)).collect();
        let (mut free, mut total) = (0u64, 0u64);
        unsafe {
            GetDiskFreeSpaceExW(PCWSTR(path.as_ptr()), None, Some(&mut total), Some(&mut free)).ok()?;
        }
        (total > 0).then(|| Drive { name: name.to_string(), used: total.saturating_sub(free), total })
    }

    /// All fixed (internal) drives, the system drive first. Removable, network and
    /// optical drives are skipped: querying them can block or spin up hardware.
    fn drives() -> Vec<Drive> {
        let system = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into()).to_uppercase();
        let mask = unsafe { GetLogicalDrives() };
        let mut out: Vec<Drive> = Vec::new();
        for i in 0..26u32 {
            if mask & (1 << i) == 0 {
                continue;
            }
            let name = format!("{}:", (b'A' + i as u8) as char);
            let root: Vec<u16> = format!("{name}\\").encode_utf16().chain(Some(0)).collect();
            const DRIVE_FIXED: u32 = 3;
            if unsafe { GetDriveTypeW(PCWSTR(root.as_ptr())) } != DRIVE_FIXED {
                continue;
            }
            if let Some(d) = drive(&name) {
                out.push(d);
            }
        }
        if let Some(i) = out.iter().position(|d| d.name == system) {
            let d = out.remove(i);
            out.insert(0, d);
        } else if let Some(d) = drive(&system) {
            out.insert(0, d);
        }
        out
    }

    pub fn run(app: AppHandle) {
        let mut pdh: Option<Pdh> = None;
        let mut idle = true;
        // Free space barely moves: read the drives every few seconds, not every second
        // (each read touches every drive).
        let mut disks: (Vec<Drive>, Option<std::time::Instant>) = (Vec::new(), None);
        loop {
            if WATCHERS.load(Ordering::Relaxed) == 0 {
                idle = true;
                std::thread::sleep(Duration::from_millis(400));
                continue;
            }
            if pdh.is_none() {
                pdh = unsafe { open() };
                std::thread::sleep(Duration::from_millis(400)); // rates need two samples
                idle = false;
            }
            let Some(p) = &pdh else {
                std::thread::sleep(Duration::from_secs(2));
                continue;
            };
            if idle {
                // Panel just opened after a while: without a fresh first sample the rates
                // would be the average since it was last open (minutes of history).
                idle = false;
                unsafe {
                    PdhCollectQueryData(p.query);
                }
                std::thread::sleep(Duration::from_millis(400));
            }
            if disks.1.map_or(true, |t| t.elapsed() > Duration::from_secs(5)) {
                disks = (drives(), Some(std::time::Instant::now()));
            }
            unsafe {
                PdhCollectQueryData(p.query);
                let (ram_used, ram_total, ram_installed) = memory();
                let power = crate::power::status();
                let stats = Stats {
                    cpu: single(p.cpu).unwrap_or(0.0).clamp(0.0, 100.0),
                    gpu: p.gpu.and_then(|g| sum(g)).map(|v| v.clamp(0.0, 100.0)),
                    ram_used,
                    ram_total,
                    ram_installed,
                    drives: disks.0.clone(),
                    down: sum(p.down).unwrap_or(0.0).max(0.0),
                    up: sum(p.up).unwrap_or(0.0).max(0.0),
                    battery: power.has_battery.then_some(power),
                };
                let _ = app.emit("stats://update", stats);
            }
            // Once a second, like Task Manager: CPU and network rates averaged over a
            // full second read the same as Task Manager instead of jumping around.
            std::thread::sleep(Duration::from_millis(1000));
        }
    }
}
