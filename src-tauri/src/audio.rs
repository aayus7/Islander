//! Real waveform: captures whatever the PC is playing (straight from the apps, see
//! loopback.rs; or, where Windows can't do that, loopback on the default output device), turns it into the six bars (waveform.rs), and emits "audio://levels"
//! as an array of 0..1 values. Silence → nothing is emitted after a few zero frames.

#[cfg(windows)]
mod imp {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use realfft::RealFftPlanner;
    use std::f32::consts::PI;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};

    use crate::waveform::{fft_size, Power, Waveform, BANDS};

    #[derive(Default)]
    struct Buf {
        samples: Vec<f32>,
        fresh: usize,
    }

    /// Where the sound comes from.
    enum Source {
        Apps(crate::loopback::AppsAudio),
        Device { _stream: cpal::Stream, id: Option<cpal::DeviceId> },
    }

    enum End {
        DeviceChanged,
        Deaf,
    }

    pub fn spawn(app: AppHandle) {
        std::thread::spawn(move || {
            // The apps' own sound first; the output device's when that fails or hears nothing.
            let mut apps = true;
            let mut patience = Duration::from_millis(2500);
            loop {
                match run(&app, apps, patience) {
                    Ok(End::DeviceChanged) => {}
                    // Something plays but this way hears nothing: try the other way, and wait
                    // longer each time (an app can report sound that nobody can hear).
                    Ok(End::Deaf) => {
                        apps = !apps;
                        patience = (patience * 2).min(Duration::from_secs(60));
                    }
                    Err(e) => {
                        crate::log_line(format!("waveform: capture stopped ({e})"));
                        apps = !apps;
                    }
                }
                let _ = app.emit("audio://levels", vec![0.0f32; BANDS]);
                // Device switched, unplugged, or failed: rebuild shortly.
                std::thread::sleep(Duration::from_millis(800));
            }
        });
    }

    /// Mix any sample format down to mono f32 and append.
    fn push_mono(data: &cpal::Data, ch: usize, out: &mut Vec<f32>) -> usize {
        macro_rules! take {
            ($t:ty, $conv:expr) => {
                if let Some(s) = data.as_slice::<$t>() {
                    let mut n = 0;
                    for frame in s.chunks(ch.max(1)) {
                        let sum: f32 = frame.iter().map(|x| $conv(*x)).sum();
                        out.push(sum / frame.len() as f32);
                        n += 1;
                    }
                    return n;
                }
            };
        }
        take!(f32, |x: f32| x);
        take!(i16, |x: i16| x as f32 / 32_768.0);
        take!(i32, |x: i32| x as f32 / 2_147_483_648.0);
        take!(u16, |x: u16| (x as f32 - 32_768.0) / 32_768.0);
        0
    }

    type Shared = (Arc<Mutex<Buf>>, Arc<AtomicBool>);

    /// Listen to the default output device (what you hear, driver effects included).
    fn open_device(host: &cpal::Host, (buf, failed): &Shared) -> Result<(Source, f32), String> {
        let device = host.default_output_device().ok_or("no output device")?;
        let device_id = device.id().ok();
        crate::log_line(format!("waveform: listening to the output device {device_id:?}"));
        let supported = device.default_output_config().map_err(|e| e.to_string())?;
        let channels = supported.channels() as usize;
        let rate = supported.sample_rate() as f32;
        let format = supported.sample_format();
        let size = fft_size(rate);

        let (b, f) = (buf.clone(), failed.clone());

        // An *input* stream on an *output* device = WASAPI loopback (what you hear).
        let stream = device
            .build_input_stream_raw(
                supported.config(),
                format,
                move |data: &cpal::Data, _| {
                    let mut g = b.lock().unwrap();
                    let n = push_mono(data, channels, &mut g.samples);
                    g.fresh += n;
                    let len = g.samples.len();
                    if len > size * 4 {
                        g.samples.drain(..len - size * 2);
                    }
                },
                move |e: cpal::Error| {
                    // Buffer under/overruns ("Xrun") are harmless glitches that happen when
                    // the PC is busy — keep going. Only rebuild when the device itself is gone.
                    use cpal::ErrorKind as K;
                    if matches!(e.kind(), K::DeviceNotAvailable | K::DeviceChanged | K::StreamInvalidated | K::HostUnavailable) {
                        eprintln!("audio stream lost: {e}");
                        f.store(true, Ordering::Relaxed);
                    }
                },
                None,
            )
            .map_err(|e| e.to_string())?;
        stream.play().map_err(|e| e.to_string())?;
        Ok((Source::Device { _stream: stream, id: device_id }, rate))
    }

    fn run(app: &AppHandle, apps: bool, patience: Duration) -> Result<End, String> {
        let host = cpal::default_host();
        let shared: Shared = Default::default();
        let (buf, failed) = shared.clone();
        let (source, rate) = if apps {
            let a = crate::loopback::AppsAudio::start().map_err(|e| e.to_string())?;
            crate::log_line("waveform: listening to the apps directly".into());
            (Source::Apps(a), crate::loopback::RATE as f32)
        } else {
            open_device(&host, &shared)?
        };
        let size = fft_size(rate);

        let fft = RealFftPlanner::<f32>::new().plan_fft_forward(size);
        let mut input = fft.make_input_vec();
        let mut spectrum = fft.make_output_vec();
        let mut power = vec![0.0f32; spectrum.len()];
        // The newest quarter once more by itself, for the quick treble bars.
        let quick = size / 4;
        let fft_quick = RealFftPlanner::<f32>::new().plan_fft_forward(quick);
        let mut input_quick = fft_quick.make_input_vec();
        let mut spectrum_quick = fft_quick.make_output_vec();
        let mut power_quick = vec![0.0f32; spectrum_quick.len()];
        let hann = |n: usize| -> Vec<f32> { (0..n).map(|i| 0.5 - 0.5 * (2.0 * PI * i as f32 / (n as f32 - 1.0)).cos()).collect() };
        let (window, window_quick) = (hann(size), hann(quick));
        let bin_hz = rate / size as f32;
        let mut bars = Waveform::new();
        let mut zero_frames = 0u32;
        let mut last_device_check = Instant::now();
        let mut last_frame = Instant::now();
        // When sound data last arrived, and when it last wasn't pure silence.
        let mut last_packet = Instant::now();
        let mut last_sound = Instant::now();
        // Development: note once what kind of sound comes in (driver effects show here).
        #[cfg(debug_assertions)]
        let mut heard_for = 0.0f32;
        #[cfg(debug_assertions)]
        let mut balance = [0.0f32; BANDS];

        loop {
            // 60 updates a second: the island eases between them at the screen's own refresh rate
            // (so 144/240 Hz stays smooth). Each one is a trip through the app's UI thread into
            // the page; twice as many looked the same and cost twice as much.
            // Silent for a moment (bars all down): 30 looks a second are plenty to catch sound
            // starting again, and let the CPU sleep while nothing plays.
            let pace = if zero_frames > 30 { Duration::from_millis(33) } else { Duration::from_micros(16_667) };
            std::thread::sleep(pace);
            if failed.load(Ordering::Relaxed) {
                return Err("stream stopped".into());
            }
            // The island is hidden (a fullscreen game, or hidden by you): nobody can see the
            // waveform, so skip the analysis and the updates until it's back.
            if !crate::ISLAND_SHOWN.load(Ordering::Relaxed) {
                buf.lock().unwrap().fresh = 0;
                if let Source::Apps(a) = &source {
                    // Keep emptying it, or it hands over stale sound on return.
                    let _ = a.read(&mut Vec::new());
                }
                last_sound = Instant::now();
                bars.reset();
                zero_frames = 0; // so a few zero frames go out on return (bars settle)
                std::thread::sleep(Duration::from_millis(100));
                last_frame = Instant::now();
                continue;
            }
            // Rebuild if the default output changes (e.g. you switch to headphones).
            if last_device_check.elapsed() > Duration::from_secs(1) {
                last_device_check = Instant::now();
                if let Source::Device { id, .. } = &source {
                    let now_id = host.default_output_device().and_then(|d| d.id().ok());
                    if now_id != *id {
                        crate::log_line(format!("waveform: output changed to {now_id:?}, switching"));
                        return Ok(End::DeviceChanged);
                    }
                }
                // Apps are playing sound but this capture has heard nothing for a while.
                if last_sound.elapsed() > patience && crate::audio::meters::anything_audible() {
                    crate::log_line(format!("waveform: heard nothing for {patience:?} while apps play sound (apps directly: {apps}), trying the other way"));
                    return Ok(End::Deaf);
                }
            }

            // Loopback delivers no packets while nothing plays → treat as silence.
            let dt = last_frame.elapsed().as_secs_f32().clamp(0.001, 0.1);
            last_frame = Instant::now();
            let mut energy = 0.0f32;
            let has_audio = {
                let mut g = buf.lock().unwrap();
                if let Source::Apps(a) = &source {
                    let n = a.read(&mut g.samples).map_err(|e| e.to_string())?;
                    g.fresh += n;
                    let len = g.samples.len();
                    if len > size * 4 {
                        g.samples.drain(..len - size * 2);
                    }
                }
                let fresh = g.fresh;
                g.fresh = 0;
                if fresh > 0 {
                    last_packet = Instant::now();
                }
                // Windows hands over sound every ~10 ms and this looks more often than that:
                // nothing new for a moment isn't silence (it used to make the bars twitch).
                if last_packet.elapsed() < Duration::from_millis(60) && g.samples.len() >= size {
                    let start = g.samples.len() - size;
                    for (i, s) in g.samples[start..].iter().enumerate() {
                        input[i] = s * window[i];
                        energy += s * s;
                    }
                    let start = g.samples.len() - quick;
                    for (i, s) in g.samples[start..].iter().enumerate() {
                        input_quick[i] = s * window_quick[i];
                    }
                    true
                } else {
                    false
                }
            };
            let rms_db = 10.0 * (energy / size as f32 + 1e-12).log10();
            let heard = has_audio && fft.process(&mut input, &mut spectrum).is_ok() && fft_quick.process(&mut input_quick, &mut spectrum_quick).is_ok();
            if heard {
                let norm = |n: usize| (2.0 / (n as f32 * 0.5)).powi(2); // amplitude², Hann-corrected
                for (p, c) in power.iter_mut().zip(&spectrum) {
                    *p = c.norm_sqr() * norm(size);
                }
                for (p, c) in power_quick.iter_mut().zip(&spectrum_quick) {
                    *p = c.norm_sqr() * norm(quick);
                }
            }
            let now = Power { long: &power, short: &power_quick, bin_hz };
            if rms_db > -90.0 {
                last_sound = Instant::now();
            }
            #[cfg(debug_assertions)]
            if rms_db > -66.0 && heard_for >= 0.0 {
                heard_for += dt;
                for (b, l) in balance.iter_mut().zip(crate::waveform::amplitudes(now)) {
                    *b = b.max(l);
                }
                if heard_for > 15.0 {
                    crate::log_line(format!("waveform: apps directly {apps}, loudness {:.0} dB, highs per bar (dB vs full) {:.0?}", bars.loudness(), balance.map(|v| 20.0 * v.max(1e-6).log10())));
                    heard_for = -1.0;
                }
            }
            let levels = bars.step(heard.then_some(now), rms_db, dt);
            let any = levels.iter().any(|&v| v > 0.0);

            if any {
                zero_frames = 0;
            } else {
                zero_frames += 1;
            }
            if zero_frames <= 3 {
                let _ = app.emit("audio://levels", levels.to_vec());
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn spawn(_app: tauri::AppHandle) {}
}

pub use imp::spawn;

/// Per-app audio meters: which programs are *actually making sound* right now.
/// Windows' own "current media session" guess is often wrong when several apps are
/// open; the island uses this to show the one you can hear.
#[cfg(windows)]
pub mod meters {
    use std::collections::{HashMap, HashSet};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};
    use windows::core::{Interface, PWSTR};
    use windows::Win32::Foundation::CloseHandle;
    use windows::Win32::Media::Audio::Endpoints::IAudioMeterInformation;
    use windows::Win32::Media::Audio::{eMultimedia, eRender, IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator, MMDeviceEnumerator};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_ALL, COINIT_MULTITHREADED};
    use windows::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};

    /// exe stem (lowercase, e.g. "spotify", "firefox") → last time it made sound.
    static HEARD: Mutex<Option<HashMap<String, Instant>>> = Mutex::new(None);
    /// exe stem → full exe path, for every app with an audio session (used for app icons).
    static PATHS: Mutex<Option<HashMap<String, String>>> = Mutex::new(None);

    pub fn exe_path(stem: &str) -> Option<String> {
        PATHS.lock().unwrap().as_ref().and_then(|m| m.get(stem).cloned())
    }
    /// Keep "audible" for a moment through quiet passages.
    const HOLD: Duration = Duration::from_millis(1500);

    pub fn audible(exe: &str) -> bool {
        let g = HEARD.lock().unwrap();
        g.as_ref().and_then(|m| m.get(exe)).map_or(false, |t| t.elapsed() < HOLD)
    }

    /// Is any app making sound on the default output right now?
    pub fn anything_audible() -> bool {
        let g = HEARD.lock().unwrap();
        g.as_ref().map_or(false, |m| m.values().any(|t| t.elapsed() < Duration::from_millis(600)))
    }

    /// How long (ms) since the app last made sound. None = we've never heard it (no
    /// audio on the default device, or it isn't an audio app).
    pub fn silent_ms(exe: &str) -> Option<f64> {
        let g = HEARD.lock().unwrap();
        g.as_ref().and_then(|m| m.get(exe)).map(|t| t.elapsed().as_secs_f64() * 1000.0)
    }

    /// A coarse picture of who is sounding: changes the moment any app starts or stops
    /// making sound (and when silence crosses the thresholds the media clock cares about),
    /// so the media watcher re-reads right away instead of waiting for the app to report.
    fn audible_set() -> HashSet<(String, u8)> {
        let g = HEARD.lock().unwrap();
        g.as_ref()
            .map(|m| {
                m.iter()
                    .map(|(k, t)| {
                        let ms = t.elapsed().as_millis();
                        let bucket = if ms < 180 { 0 } else if ms < HOLD.as_millis() { 1 } else if ms < 2600 { 2 } else { 3 };
                        (k.clone(), bucket)
                    })
                    .filter(|(_, b)| *b < 3)
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn spawn(on_change: fn()) {
        std::thread::spawn(move || {
            unsafe {
                let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            }
            let mut names: HashMap<u32, String> = HashMap::new();
            let mut enumerator: Option<IMMDeviceEnumerator> = None;
            // The session manager is cached and refreshed every couple of seconds (it follows
            // the default output device); the meters themselves are read every 100 ms.
            let mut mgr: Option<(IAudioSessionManager2, Instant)> = None;
            let mut last = HashSet::new();
            let mut quiet_since = Instant::now();
            loop {
                // 10 looks a second: which app is making sound changes on human timescales,
                // and the media list reacts within a tenth of a second. After ten quiet seconds
                // a quarter of a second is quick enough to notice something starting.
                std::thread::sleep(Duration::from_millis(if quiet_since.elapsed() > Duration::from_secs(10) { 250 } else { 100 }));
                if enumerator.is_none() {
                    enumerator = unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL).ok() };
                }
                let Some(en) = &enumerator else { continue };
                if mgr.as_ref().map_or(true, |(_, at)| at.elapsed() > Duration::from_secs(2)) {
                    mgr = unsafe { manager(en) }.ok().map(|m| (m, Instant::now()));
                }
                let ok = match &mgr {
                    Some((m, _)) => unsafe { tick(m, &mut names) }.is_ok(),
                    None => false,
                };
                if !ok {
                    enumerator = None;
                    mgr = None;
                }
                let now = audible_set();
                if !now.is_empty() {
                    quiet_since = Instant::now();
                }
                if now != last {
                    last = now;
                    on_change();
                }
                if names.len() > 256 {
                    names.clear();
                }
            }
        });
    }

    unsafe fn manager(en: &IMMDeviceEnumerator) -> windows::core::Result<IAudioSessionManager2> {
        let device = en.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
        device.Activate(CLSCTX_ALL, None)
    }

    unsafe fn tick(mgr: &IAudioSessionManager2, names: &mut HashMap<u32, String>) -> windows::core::Result<()> {
        let list = mgr.GetSessionEnumerator()?;
        let now = Instant::now();
        let mut heard = Vec::new();
        for i in 0..list.GetCount()? {
            let Ok(ctl) = list.GetSession(i) else { continue };
            let Ok(c2) = ctl.cast::<IAudioSessionControl2>() else { continue };
            let pid = c2.GetProcessId().unwrap_or(0);
            if pid == 0 {
                continue;
            }
            let name = names
                .entry(pid)
                .or_insert_with(|| {
                    let (stem, path) = exe_stem(pid);
                    if !stem.is_empty() {
                        PATHS.lock().unwrap().get_or_insert_with(HashMap::new).insert(stem.clone(), path);
                    }
                    stem
                })
                .clone();
            let Ok(meter) = ctl.cast::<IAudioMeterInformation>() else { continue };
            if meter.GetPeakValue().unwrap_or(0.0) >= 0.0008 && !name.is_empty() {
                heard.push(name);
            }
        }
        let mut g = HEARD.lock().unwrap();
        let map = g.get_or_insert_with(HashMap::new);
        for n in heard {
            map.insert(n, now);
        }
        map.retain(|_, t| t.elapsed() < Duration::from_secs(30));
        Ok(())
    }

    /// (lowercase exe stem, full exe path) for a process.
    pub fn exe_stem(pid: u32) -> (String, String) {
        unsafe {
            let Ok(h) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return Default::default() };
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, PWSTR(buf.as_mut_ptr()), &mut len).is_ok();
            let _ = CloseHandle(h);
            if !ok {
                return Default::default();
            }
            let path = String::from_utf16_lossy(&buf[..len as usize]);
            let stem = std::path::Path::new(&path)
                .file_stem()
                .map(|s| s.to_string_lossy().to_lowercase())
                .unwrap_or_default();
            (stem, path)
        }
    }
}

#[cfg(not(windows))]
pub mod meters {
    pub fn audible(_exe: &str) -> bool {
        false
    }
    #[allow(dead_code)]
    pub fn exe_path(_stem: &str) -> Option<String> {
        None
    }
    pub fn spawn(_on_change: fn()) {}
    pub fn silent_ms(_exe: &str) -> Option<f64> {
        None
    }
    pub fn anything_audible() -> bool {
        false
    }
}
