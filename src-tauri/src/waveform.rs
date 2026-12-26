//! How sound becomes the six waveform bars, matched to iOS: the constants were fitted to
//! screen recordings of an iPhone's Dynamic Island against the music in those recordings.
//!
//! * The bars run bass → treble, left to right, each following its own slice of the sound.
//! * A bar's height is a fixed function of how loud its slice is. It is *not* measured
//!   against its own recent peak: a quiet intro stays small and the drop fills the bars,
//!   and a bar rests as a dot when nothing happens in its range.
//! * They move with one rounded glide up and down (no snapping up on each hit).

pub const BANDS: usize = 6;
/// Each bar's range in Hz.
const RANGE: [(f32, f32); BANDS] = [(45.0, 95.0), (95.0, 200.0), (220.0, 520.0), (650.0, 2000.0), (2500.0, 5200.0), (5200.0, 15000.0)];
/// The amplitude that fills each bar (music has less energy the higher you go).
const FULL: [f32; BANDS] = [0.60, 0.66, 0.0945, 0.034, 0.0124, 0.0100];
const CURVE: f32 = 0.6;
/// Seconds of glide, split over two stages so the turns are round.
const GLIDE: f32 = 0.055;
/// Loudness (dBFS, RMS) of a normal song at full volume, what FULL is measured at.
const NORMAL: f32 = -8.0;

pub struct Waveform {
    a: [f32; BANDS],
    b: [f32; BANDS],
    /// How loud the music's loud parts are. An app turned down (or a quiet recording) is
    /// made up for with this; it moves slowly, so a song keeps its own quiet and loud parts.
    loud: f32,
}

/// Samples per analysis: about 45 ms of sound whatever the device's rate.
pub fn fft_size(rate: f32) -> usize {
    ((rate / 48_000.0).log2().round().max(-1.0).exp2() * 2048.0) as usize
}

impl Waveform {
    pub fn new() -> Self {
        Self { a: [0.0; BANDS], b: [0.0; BANDS], loud: NORMAL }
    }

    pub fn reset(&mut self) {
        self.a = [0.0; BANDS];
        self.b = [0.0; BANDS];
    }

    /// One step of `dt` seconds. `power`: |X|² of each FFT bin scaled to amplitude² (None =
    /// silence), `bin_hz`: a bin's width, `rms_db`: loudness of the same samples.
    pub fn step(&mut self, power: Option<&[f32]>, bin_hz: f32, rms_db: f32, dt: f32) -> [f32; BANDS] {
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
            for i in 0..BANDS {
                let lo = ((RANGE[i].0 / bin_hz) as usize).clamp(1, p.len() - 1);
                let hi = ((RANGE[i].1 / bin_hz).ceil() as usize).clamp(lo + 1, p.len());
                let amp = (p[lo..hi].iter().sum::<f32>() / (hi - lo) as f32).sqrt();
                target[i] = (amp * gain / FULL[i]).powf(CURVE).min(1.2);
            }
        }
        let k = 1.0 - (-2.0 * dt / GLIDE).exp();
        let mut out = [0.0f32; BANDS];
        for i in 0..BANDS {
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
