# Audio Analysis Engine v1.0

Real-time audio feature extraction for audio-reactive lighting systems.

---

## What It Does

This program listens to your microphone, analyzes the incoming audio in real time, and extracts three key features:

1. **Bass Intensity** — Detects when low-frequency energy (20–150 Hz) is dominant.
2. **Overall Energy** — Measures the general volume level (RMS).
3. **Beat Detection** — Identifies rhythmic peaks using **spectral flux** with an adaptive threshold.

When a feature crosses its threshold, a message is printed to the console:

```
BEAT DETECTED | BASS HIT
HIGH ENERGY
BEAT DETECTED
```

---

## Project Structure

```
.
├── audio_analyzer.py   # Main program
├── requirements.txt    # Python dependencies
└── README.md           # This file
```

---

## Installation

### 1. Create a virtual environment (recommended)

```bash
python -m venv venv

# Windows
venv\Scripts\activate

# macOS / Linux
source venv/bin/activate
```

### 2. Install dependencies

```bash
pip install -r requirements.txt
```

> **Note for Windows users:** If `pip install pyaudio` fails, download a pre-built wheel from [https://www.lfd.uci.edu/~gohlke/pythonlibs/#pyaudio](https://www.lfd.uci.edu/~gohlke/pythonlibs/#pyaudio) matching your Python version, then install it:
> ```bash
> pip install PyAudio‑0.2.13‑cp311‑cp311‑win_amd64.whl
> ```

---

## Running the Engine

```bash
python audio_analyzer.py
```

Play some music near your microphone (or enable **Stereo Mix** / **Listen to this device** in Windows sound settings to feed system audio into the mic). You’ll see events printed live.

### Verbose Mode

To see raw numeric feature values (useful for tuning thresholds), edit the bottom of `audio_analyzer.py`:

```python
analyzer.run(verbose=True)
```

Example output:

```
BEAT DETECTED | BASS HIT   [energy=0.082 bass=0.412 onset=0.156]
HIGH ENERGY                [energy=0.061 bass=0.221 onset=0.042]
```

---

## How It Works (Step-by-Step)

### 1. Audio Capture

PyAudio opens the default microphone at **44.1 kHz** in **mono**. Audio is read in chunks of **2048 samples** (~46 ms), which provides a good balance between low latency and enough data for frequency analysis.

### 2. Feature Extraction

For every chunk of audio, three features are computed:

#### Overall Energy (`extract_energy`)
- Computes the **Root-Mean-Square (RMS)** of the time-domain waveform.
- A pure measure of "how loud is it right now?"

#### Bass Intensity (`extract_bass`)
1. Applies a **Hann window** to the audio frame to reduce spectral leakage.
2. Computes the **FFT** to get the frequency spectrum.
3. Isolates the **20–150 Hz** range.
4. Returns the **ratio** of bass energy to total energy.
   - This normalization makes it robust: if you turn the volume up or down, the *proportion* of bass stays accurate.

#### Onset Strength (`extract_onset`)
1. Computes the FFT magnitude spectrum of the current frame.
2. Compares it to the previous frame’s spectrum.
3. Sums only the **positive differences** (where frequencies got louder).
   - This is called **spectral flux**, and it spikes when drums, snares, or other rhythmic events occur.
4. Normalizes by total spectral energy so the value is comparable across songs.

### 3. Beat Detection (`detect_beat`)

- Keeps a rolling history of the last **20 onset values** (~1 second).
- Calculates a **dynamic threshold**: `median + 1.5 × standard deviation`.
  - This adapts automatically to quiet vs. loud sections of a song.
- If the current onset exceeds the threshold and enough time has passed since the last beat (`0.25 s` cooldown), a beat is registered.
  - The cooldown prevents double-triggering on long drum sounds.

### 4. Event Output

After each frame, the program checks:

- `beat == True` → print **"BEAT DETECTED"**
- `bass > 0.30` → print **"BASS HIT"**
- `energy > 0.05` → print **"HIGH ENERGY"**

Messages are combined with `|` if multiple fire at once.

---

## Architecture for Future Expansion

The code is intentionally modular so future steps can plug in easily:

### The `analyze_frame()` method returns a dictionary:

```python
{
    "timestamp": 1713520000.123,
    "energy": 0.082,
    "bass": 0.412,
    "onset": 0.156,
    "beat": True,
}
```

This is the **integration point** for your lighting controller. In the next step, you can:

1. Replace the `print()` statements with DMX / LED / serial output code.
2. Add more features (e.g., `mids`, `highs`, `pitch`, `tempo`) by writing new `extract_*` methods.
3. Feed the `features` dict into a machine-learning model or rule-based lighting scene selector.

---

## Tuning Tips

| If this happens… | Try this… |
|---|---|
| Too many false beats | Increase `BEAT_COOLDOWN` or raise the multiplier in `threshold = median + 1.5 * std` |
| Missing quiet beats | Lower the multiplier (e.g., `1.2`) or shorten `BEAT_COOLDOWN` |
| Bass trigger is too sensitive | Raise `BASS_THRESHOLD` |
| Bass never triggers | Lower `BASS_THRESHOLD` or check that your microphone actually captures low frequencies |
| High energy triggers constantly | Raise `ENERGY_THRESHOLD` |

Use `verbose=True` to see the actual numbers and tune accordingly.

---

## Next Steps (Future Roadmap)

- [ ] Feed system audio directly (WASAPI loopback on Windows)
- [ ] Add frequency-band splitters: `mids`, `highs`
- [ ] Extract tempo (BPM) using autocorrelation
- [ ] Build a lighting controller that consumes the `features` dict
- [ ] Add a lightweight GUI for live threshold adjustment

---

## License

MIT — built as a foundation for your AI lighting system. 🎶💡
