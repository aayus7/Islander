//! How sound becomes the six waveform bars, matched to iOS: the constants were fitted to
//! screen recordings of an iPhone's Dynamic Island against the music in those recordings.
//!
//! * The bars run bass → treble, left to right, each following its own slice of the sound.
//! * A bar's height is a fixed function of how loud its slice is. It is *not* measured
//!   against its own recent peak: a quiet intro stays small and the drop fills the bars,
//!   and a bar rests as a dot when nothing happens in its range.
//! * Hits stand out: whatever rises above a bar's last moment is exaggerated, so it moves as
//!   much as on the iPhone. Short glides round the turns.

pub const BANDS: usize = 6;
/// Each bar's range in Hz.
const RANGE: [(f32, f32); BANDS] = [(45.0, 95.0), (95.0, 200.0), (220.0, 520.0), (650.0, 2000.0), (2500.0, 5200.0), (5200.0, 15000.0)];
/// The amplitude that fills each bar (music has less energy the higher you go).
const FULL: [f32; BANDS] = [0.60, 0.66, 0.0945, 0.034, 0.0124, 0.0100];
const CURVE: f32 = 0.6;
/// Seconds of glide up and down, split over two stages so the turns are round.
const RISE: f32 = 0.025;
const FALL: f32 = 0.045;
/// How much a change is exaggerated, measured against the bar's average over PUNCH_OVER seconds.
const PUNCH: f32 = 0.8;
const PUNCH_OVER: f32 = 0.3;
/// Bars from this one up use a window a quarter as long: snares and hi-hats are over quickly,
/// and a long window smears them. (Bass needs the long one to be told apart.)
const QUICK: usize = 3;
/// Loudness (dBFS, RMS) of a normal song at full volume, what FULL is measured at.
const NORMAL: f32 = -8.0;
/// How far (dB) below the strongest range one must stay to count as cut out.
const MISSING: f32 = 24.0;

pub struct Waveform {
    a: [f32; BANDS],
    b: [f32; BANDS],
    /// Each bar's recent average height, before the exaggeration.
    avg: [f32; BANDS],
    /// How loud the music's loud parts are. An app turned down (or a quiet recording) is
    /// made up for with this; it moves slowly, so a song keeps its own quiet and loud parts.
    loud: f32,
    /// Extra gain (dB) per bar for a range the PC's sound is missing: see `mend`.
    lift: [f32; BANDS],
    /// Each range's recent high, relative to a full bar (dB).
    top: [f32; BANDS],
    /// Seconds each range has looked cut out.
    missing: [f32; BANDS],
}

/// Samples per analysis: about 45 ms of sound whatever the device's rate.
pub fn fft_size(rate: f32) -> usize {
    ((rate / 48_000.0).log2().round().max(-1.0).exp2() * 2048.0) as usize
}

/// |X|² of each FFT bin scaled to amplitude²: over the whole window, and over its newest quarter.
#[derive(Clone, Copy)]
pub struct Power<'a> {
    pub long: &'a [f32],
    pub short: &'a [f32],
    /// Width of a bin of `long` (one of `short` is four times as wide).
    pub bin_hz: f32,
}

/// How strong each bar's range is, as a share of what fills the bar.
pub fn amplitudes(power: Power) -> [f32; BANDS] {
    std::array::from_fn(|i| {
        // (Noise-like sound reads twice as strong through a quarter window.)
        let (p, bin_hz, scale) = if i < QUICK { (power.long, power.bin_hz, 1.0) } else { (power.short, power.bin_hz * 4.0, 0.5) };
        let lo = ((RANGE[i].0 / bin_hz) as usize).clamp(1, p.len() - 1);
        let hi = ((RANGE[i].1 / bin_hz).ceil() as usize).clamp(lo + 1, p.len());
        (p[lo..hi].iter().sum::<f32>() / (hi - lo) as f32).sqrt() * scale / FULL[i]
    })
}

impl Waveform {
    #[cfg(debug_assertions)]
    pub fn loudness(&self) -> f32 {
        self.loud
    }

    pub fn new() -> Self {
        Self { a: [0.0; BANDS], b: [0.0; BANDS], avg: [0.0; BANDS], loud: NORMAL, lift: [0.0; BANDS], top: [-20.0; BANDS], missing: [0.0; BANDS] }
    }

    pub fn reset(&mut self) {
        self.a = [0.0; BANDS];
        self.b = [0.0; BANDS];
        self.avg = [0.0; BANDS];
    }

    /// Audio drivers and headset software can cut a whole range (typically the bass, by 30 dB)
    /// before Islander hears it. Music with a missing range is told apart from music that is
    /// merely light on it by comparing the ranges with each other: the bass normally towers over
    /// the rest. Only a range that stays 20+ dB below the strongest one, for seconds on end, is
    /// brought back up, to where its loud moments nearly fill the bar.
    fn mend(&mut self, now: &[f32; BANDS], gain: f32, dt: f32) {
        for i in 0..BANDS {
            let db = (20.0 * (now[i] * gain).max(1e-5).log10()).clamp(-70.0, 6.0);
            self.top[i] = if db > self.top[i] { db } else { self.top[i] - 5.0 * dt };
        }
        let best = self.top.iter().copied().fold(-70.0, f32::max);
        for i in 0..BANDS {
            let short = best - self.top[i];
            // Only the two bass bars: that's what gets cut. (Measured before the lift, so once
            // found missing it stays found.)
            self.missing[i] = if i < 2 && short > MISSING { (self.missing[i] + dt).min(4.0) } else { (self.missing[i] - 2.0 * dt).max(0.0) };
            let want = if self.missing[i] > 1.5 { short - 2.0 } else { 0.0 };
            let step = 30.0 * dt;
            self.lift[i] += (want.min(45.0) - self.lift[i]).clamp(-step, step);
        }
    }

    /// One step of `dt` seconds. `power`: None = silence, `rms_db`: loudness of the same
    /// samples.
    pub fn step(&mut self, power: Option<Power>, rms_db: f32, dt: f32) -> [f32; BANDS] {
        let mut target = [0.0f32; BANDS];
        if let Some(p) = power.filter(|_| rms_db > -66.0) {
            if rms_db > self.loud {
                self.loud += (rms_db - self.loud) * (1.0 - (-dt / 0.25).exp());
            } else {
                // Half a dB a second; quicker when it's far too quiet to be a quiet passage.
                self.loud -= dt * (0.5 + 0.35 * (self.loud - rms_db - 16.0).max(0.0));
            }
            self.loud = self.loud.clamp(-60.0, 0.0);
            let gain = 10f32.powf((NORMAL - self.loud) / 20.0);
            let now = amplitudes(p);
            self.mend(&now, gain, dt);
            for i in 0..BANDS {
                let level = now[i] * gain;
                let height = (level * 10f32.powf(self.lift[i] / 20.0)).powf(CURVE).min(1.2);
                self.avg[i] += (height - self.avg[i]) * (1.0 - (-dt / PUNCH_OVER).exp());
                target[i] = (height + PUNCH * (height - self.avg[i])).clamp(0.0, 1.25);
            }
        }
        let glide = |seconds: f32| 1.0 - (-2.0 * dt / seconds).exp();
        let (rise, fall) = (glide(RISE), glide(FALL));
        let mut out = [0.0f32; BANDS];
        for i in 0..BANDS {
            let k = if target[i] > self.b[i] { rise } else { fall };
            self.a[i] += (target[i] - self.a[i]) * k;
            self.b[i] += (self.a[i] - self.b[i]) * k;
            if target[i] == 0.0 && self.b[i] < 0.004 {
                self.a[i] = 0.0;
                self.b[i] = 0.0;
            }
            out[i] = self.b[i].min(1.0);
        }
        out
    }
}
