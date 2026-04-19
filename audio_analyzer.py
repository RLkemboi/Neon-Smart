"""
Audio Analysis Engine v1.0
==========================
Real-time feature extraction for audio-reactive lighting systems.

Features:
    - Bass intensity (low-frequency energy ratio)
    - Overall energy (RMS volume)
    - Beat detection (adaptive spectral flux)

Designed as a clean foundation for future AI lighting integration.
"""

import numpy as np
import pyaudio
import time
from collections import deque
from typing import Dict


class AudioAnalyzer:
    """
    Real-time audio analyzer.

    Captures live microphone audio and extracts rhythmic features
    useful for driving lighting effects.
    """

    # -------------------- Audio I/O Settings --------------------
    CHUNK: int = 2048              # Samples per frame (~46 ms @ 44.1 kHz)
    FORMAT = pyaudio.paFloat32     # 32-bit float samples
    CHANNELS: int = 1              # Mono capture
    RATE: int = 44100              # Sample rate (Hz)

    # -------------------- Analysis Settings --------------------
    BASS_FREQ: tuple = (20, 150)   # Bass frequency range in Hz
    BASS_THRESHOLD: float = 0.30   # Bass ratio threshold (0.0 - 1.0)
    ENERGY_THRESHOLD: float = 0.05 # RMS energy threshold (0.0 - 1.0)
    BEAT_COOLDOWN: float = 0.25    # Minimum seconds between beats

    def __init__(self):
        """Initialize audio stream and analysis state."""
        # Beat-detection state
        self.last_beat_time: float = 0.0
        self.prev_spectrum: np.ndarray | None = None
        self.onset_history: deque[float] = deque(maxlen=20)

        # Initialize PyAudio input stream
        self._pa = pyaudio.PyAudio()
        self._stream = self._pa.open(
            format=self.FORMAT,
            channels=self.CHANNELS,
            rate=self.RATE,
            input=True,
            frames_per_buffer=self.CHUNK,
        )

    # ------------------------------------------------------------------
    #  Feature Extraction
    # ------------------------------------------------------------------

    def _spectrum(self, frame: np.ndarray) -> np.ndarray:
        """Compute magnitude spectrum using a Hann window to reduce leakage."""
        window = np.hanning(len(frame))
        return np.abs(np.fft.rfft(frame * window))

    def extract_bass(self, frame: np.ndarray) -> float:
        """
        Extract normalized bass intensity.

        Returns the ratio of low-frequency energy (20–150 Hz) to total
        spectral energy. This is robust against overall volume changes.
        """
        spec = self._spectrum(frame)
        freqs = np.fft.rfftfreq(len(frame), 1.0 / self.RATE)

        bass_mask = (freqs >= self.BASS_FREQ[0]) & (freqs <= self.BASS_FREQ[1])
        if not np.any(bass_mask):
            return 0.0

        bass_energy = np.mean(spec[bass_mask])
        total_energy = np.mean(spec) + 1e-10  # avoid div-by-zero

        return float(np.clip(bass_energy / total_energy, 0.0, 1.0))

    def extract_energy(self, frame: np.ndarray) -> float:
        """Extract overall signal energy as Root-Mean-Square (RMS)."""
        return float(np.sqrt(np.mean(frame ** 2)))

    def extract_onset(self, frame: np.ndarray) -> float:
        """
        Extract onset strength using spectral flux.

        Spectral flux measures how quickly the frequency spectrum is changing,
        which correlates strongly with rhythmic events like drum hits.
        The result is normalized by total spectral energy.
        """
        spec = self._spectrum(frame)

        if self.prev_spectrum is None:
            self.prev_spectrum = spec
            return 0.0

        # Positive differences only (we care about energy *increase*)
        diff = spec - self.prev_spectrum
        flux = np.sum(diff[diff > 0])

        # Normalize so the value is roughly 0–1 regardless of song volume
        normalized = flux / (np.sum(spec) + 1e-10)

        self.prev_spectrum = spec
        return float(normalized)

    def detect_beat(self, onset: float) -> bool:
        """
        Adaptive threshold beat detector.

        Maintains a short history of recent onset values and triggers a beat
        when the current onset significantly exceeds the recent median.
        A cooldown prevents double-triggering on long transients.
        """
        self.onset_history.append(onset)

        # Not enough history yet → no beat
        if len(self.onset_history) < self.onset_history.maxlen:
            return False

        # Dynamic threshold: median + 1.5 × standard deviation
        median = np.median(self.onset_history)
        std = np.std(self.onset_history)
        threshold = median + 1.5 * std

        now = time.time()
        if onset > threshold and (now - self.last_beat_time) > self.BEAT_COOLDOWN:
            self.last_beat_time = now
            return True

        return False

    def analyze_frame(self, frame: np.ndarray) -> Dict:
        """
        Run full analysis on a single audio frame.

        Returns a dictionary with all features. This is the primary API
        for integrating with downstream lighting controllers.
        """
        energy = self.extract_energy(frame)
        bass = self.extract_bass(frame)
        onset = self.extract_onset(frame)
        beat = self.detect_beat(onset)

        return {
            "timestamp": time.time(),
            "energy": energy,
            "bass": bass,
            "onset": onset,
            "beat": beat,
        }

    # ------------------------------------------------------------------
    #  Runtime Loop
    # ------------------------------------------------------------------

    def run(self, verbose: bool = False) -> None:
        """
        Start the real-time analysis loop.

        Args:
            verbose: If True, prints raw feature values alongside events.
        """
        print("╔══════════════════════════════════════════╗")
        print("║      🎵 Audio Analysis Engine v1.0       ║")
        print("╚══════════════════════════════════════════╝")
        print(f"Sample Rate : {self.RATE} Hz")
        print(f"Buffer Size : {self.CHUNK} samples ({1000 * self.CHUNK / self.RATE:.1f} ms)")
        print("Listening…  Press Ctrl+C to stop.\n")

        try:
            while True:
                # 1. Capture audio block (blocking read)
                raw = self._stream.read(self.CHUNK, exception_on_overflow=False)
                frame = np.frombuffer(raw, dtype=np.float32)

                # 2. Analyze
                features = self.analyze_frame(frame)

                # 3. Build event messages
                events = []
                if features["beat"]:
                    events.append("BEAT DETECTED")
                if features["bass"] > self.BASS_THRESHOLD:
                    events.append("BASS HIT")
                if features["energy"] > self.ENERGY_THRESHOLD:
                    events.append("HIGH ENERGY")

                # 4. Output
                if events:
                    line = " | ".join(events)
                    if verbose:
                        line += (
                            f"   [energy={features['energy']:.3f} "
                            f"bass={features['bass']:.3f} "
                            f"onset={features['onset']:.3f}]"
                        )
                    print(line)

        except KeyboardInterrupt:
            print("\n👋 Caught interrupt signal.")
        finally:
            self.cleanup()

    def cleanup(self) -> None:
        """Release audio resources cleanly."""
        self._stream.stop_stream()
        self._stream.close()
        self._pa.terminate()
        print("✅ Audio engine stopped.")


# ===================================================================
#  Entry Point
# ===================================================================

if __name__ == "__main__":
    # Set verbose=True to see raw feature numbers (useful for tuning thresholds)
    analyzer = AudioAnalyzer()
    analyzer.run(verbose=False)
