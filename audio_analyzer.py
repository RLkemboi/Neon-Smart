"""
Audio Analysis Engine v2.5
==========================
Real-time feature extraction for audio-reactive lighting systems.
Uses sounddevice for robust capture on Windows.

Features:
    - Multi-band frequency analysis (LOW / MID / HIGH)
    - Per-band event detection with combined output
    - Silence calibration + absolute floor gating
    - Classic features: bass, energy, beat (preserved)
    - Windows WASAPI loopback support (via --loopback)

Designed as a clean foundation for future AI lighting integration.
"""

import argparse
import asyncio
import json
import queue
import threading
import time
from collections import deque
from typing import Dict, List

import numpy as np
import sounddevice as sd


# ===================================================================
#  Feature Streamer (WebSocket client in background thread)
# ===================================================================

class FeatureStreamer:
    """Sends feature dicts to the FastAPI WebSocket server."""

    def __init__(self, uri: str):
        self.uri = uri
        self._q: queue.Queue[dict] = queue.Queue(maxsize=10)
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        asyncio.run(self._loop())

    async def _loop(self) -> None:
        import websockets
        while True:
            try:
                async with websockets.connect(self.uri) as ws:
                    print(f"[Streamer] Connected to {self.uri}")
                    while True:
                        features = await asyncio.to_thread(self._q.get)
                        await ws.send(json.dumps({"type": "features", **features}))
            except Exception as e:
                print(f"[Streamer] Connection error: {e}. Retrying in 3s...")
                await asyncio.sleep(3)

    def send(self, features: dict) -> None:
        if self._q.full():
            try:
                self._q.get_nowait()
            except queue.Empty:
                pass
        self._q.put(features)


# ===================================================================
#  Audio Analyzer
# ===================================================================

class AudioAnalyzer:
    """Real-time audio analyzer with multi-band frequency analysis."""

    # Audio I/O
    CHUNK: int = 2048
    CHANNELS: int = 1
    RATE: int = 44100

    # Frequency Bands (Hz)
    BAND_LOW: tuple = (20, 250)
    BAND_MID: tuple = (250, 4000)
    BAND_HIGH: tuple = (4000, None)

    # Legacy detection
    BASS_FREQ: tuple = (20, 150)
    BASS_THRESHOLD: float = 0.30
    ENERGY_THRESHOLD: float = 0.05
    BEAT_COOLDOWN: float = 0.25

    # Band detection tuning
    LOW_SPIKE_MULT: float = 1.6
    HIGH_SPIKE_MULT: float = 2.0
    MID_SUSTAINED_THRESH: float = 0.10
    MID_SUSTAINED_FRAMES: int = 5

    # Absolute minimums — prevents triggering on statistical noise
    LOW_ABS_MIN: float = 0.08
    MID_ABS_MIN: float = 0.06
    HIGH_ABS_MIN: float = 0.04

    # Silence gate
    SILENCE_MULT: float = 1.2
    ABSOLUTE_SILENCE_ENERGY: float = 0.0005
    CALIBRATION_FRAMES: int = 50

    def __init__(self, streamer: FeatureStreamer | None = None, loopback: bool = False):
        self.streamer = streamer

        # Legacy state
        self.last_beat_time: float = 0.0
        self.prev_spectrum: np.ndarray | None = None
        self.onset_history: deque[float] = deque(maxlen=20)

        # Multi-band state
        self.band_histories: dict[str, deque[float]] = {
            "low": deque(maxlen=20),
            "mid": deque(maxlen=20),
            "high": deque(maxlen=20),
        }
        self.prev_band_levels: dict[str, float] = {"low": 0.0, "mid": 0.0, "high": 0.0}
        self.silence_floor: dict | None = None
        self.silence_frame_count: int = 0

        # sounddevice setup
        self.device_index = self._get_input_device(loopback=loopback)
        device_info = sd.query_devices(self.device_index)
        self.RATE = int(device_info.get("default_samplerate", 44100))
        self.CHANNELS = device_info.get("max_input_channels", 1)
        
        print(f"🎧 Capturing from: [{self.device_index}] {device_info['name']}")
        print(f"   Specs: {self.RATE} Hz, {self.CHANNELS} channels")

        self.audio_q = queue.Queue()
        self._stream = sd.InputStream(
            device=self.device_index,
            channels=self.CHANNELS,
            samplerate=self.RATE,
            blocksize=self.CHUNK,
            callback=self._audio_callback
        )

    def _audio_callback(self, indata, frames, time, status):
        if status:
            print(f"   [Audio Status] {status}")
        self.audio_q.put(indata.copy())

    def _get_input_device(self, loopback: bool) -> int | None:
        if loopback:
            print("🔍 Searching for WASAPI loopback devices...")
            devices = sd.query_devices()
            # Try to find Stereo Mix or FxSound or any WASAPI device with input channels
            for i, d in enumerate(devices):
                name = d['name'].lower()
                if d['max_input_channels'] > 0 and ("stereo mix" in name or "loopback" in name or "fxsound" in name):
                    print(f"   ✓ Found: [{i}] {d['name']}")
                    return i
            print("   ⚠️ No loopback device found. Falling back to default input.")
        
        default = sd.default.device[0]
        if default == -1: # No default found?
            return 0
        return default

    # ------------------------------------------------------------------
    #  I/O & Spectrum
    # ------------------------------------------------------------------

    def get_audio_input(self) -> np.ndarray:
        # Blocks until a chunk is available
        data = self.audio_q.get()
        # Average to mono
        if self.CHANNELS > 1:
            data = np.mean(data, axis=1)
        else:
            data = data.flatten()
        return data

    def compute_fft(self, frame: np.ndarray) -> np.ndarray:
        window = np.hanning(len(frame))
        return np.abs(np.fft.rfft(frame * window))

    def get_frequencies(self, frame_len: int) -> np.ndarray:
        return np.fft.rfftfreq(frame_len, 1.0 / self.RATE)

    # ------------------------------------------------------------------
    #  Frequency Band Splitting
    # ------------------------------------------------------------------

    def split_frequency_bands(
        self, spectrum: np.ndarray, freqs: np.ndarray
    ) -> dict[str, float]:
        total_energy = np.mean(spectrum) + 1e-10

        low_mask = (freqs >= self.BAND_LOW[0]) & (freqs < self.BAND_LOW[1])
        mid_mask = (freqs >= self.BAND_MID[0]) & (freqs < self.BAND_MID[1])
        high_mask = freqs >= self.BAND_HIGH[0]

        return {
            "low": float(np.mean(spectrum[low_mask]) / total_energy) if np.any(low_mask) else 0.0,
            "mid": float(np.mean(spectrum[mid_mask]) / total_energy) if np.any(mid_mask) else 0.0,
            "high": float(np.mean(spectrum[high_mask]) / total_energy) if np.any(high_mask) else 0.0,
        }

    # ------------------------------------------------------------------
    #  Legacy Features
    # ------------------------------------------------------------------

    def extract_energy(self, frame: np.ndarray) -> float:
        return float(np.sqrt(np.mean(frame ** 2)))

    def extract_bass_from_spectrum(
        self, spectrum: np.ndarray, freqs: np.ndarray
    ) -> float:
        bass_mask = (freqs >= self.BASS_FREQ[0]) & (freqs <= self.BASS_FREQ[1])
        if not np.any(bass_mask):
            return 0.0
        bass_energy = np.mean(spectrum[bass_mask])
        total_energy = np.mean(spectrum) + 1e-10
        return float(np.clip(bass_energy / total_energy, 0.0, 1.0))

    def extract_onset_from_spectrum(self, spectrum: np.ndarray) -> float:
        if self.prev_spectrum is None:
            self.prev_spectrum = spectrum.copy()
            return 0.0
        diff = spectrum - self.prev_spectrum
        flux = np.sum(diff[diff > 0])
        normalized = flux / (np.sum(spectrum) + 1e-10)
        self.prev_spectrum = spectrum.copy()
        return float(normalized)

    def detect_beat(self, onset: float) -> bool:
        self.onset_history.append(onset)
        if len(self.onset_history) < self.onset_history.maxlen:
            return False
        median = np.median(self.onset_history)
        std = np.std(self.onset_history)
        threshold = median + 1.5 * std
        now = time.time()
        if onset > threshold and (now - self.last_beat_time) > self.BEAT_COOLDOWN:
            self.last_beat_time = now
            return True
        return False

    # ------------------------------------------------------------------
    #  Multi-Band Event Detection
    # ------------------------------------------------------------------

    def detect_band_events(self, bands: dict[str, float], silent: bool) -> List[str]:
        events: List[str] = []

        if not silent:
            self.band_histories["low"].append(bands["low"])
        if len(self.band_histories["low"]) >= 10 and not silent:
            hist = self.band_histories["low"]
            median = np.median(hist)
            std = np.std(hist)
            thresh = max(median + self.LOW_SPIKE_MULT * std, self.LOW_ABS_MIN)
            if bands["low"] > thresh:
                events.append("LOW")

        if not silent:
            self.band_histories["mid"].append(bands["mid"])
        if len(self.band_histories["mid"]) >= self.MID_SUSTAINED_FRAMES and not silent:
            recent = list(self.band_histories["mid"])[-self.MID_SUSTAINED_FRAMES:]
            avg = np.mean(recent)
            if avg > max(self.MID_SUSTAINED_THRESH, self.MID_ABS_MIN):
                events.append("MID")

        high_diff = bands["high"] - self.prev_band_levels["high"]
        if not silent:
            self.band_histories["high"].append(bands["high"])
        if len(self.band_histories["high"]) >= 10 and not silent:
            hist = self.band_histories["high"]
            median = np.median(hist)
            std = np.std(hist)
            thresh = max(median + self.HIGH_SPIKE_MULT * std, self.HIGH_ABS_MIN)
            if bands["high"] > thresh and high_diff > 0:
                events.append("HIGH")

        self.prev_band_levels = dict(bands)
        return events

    # ------------------------------------------------------------------
    #  Silence Calibration & Gating
    # ------------------------------------------------------------------

    def calibrate_silence(self) -> None:
        print("🔇 Calibrating silence floor... please be quiet for 2 seconds.")
        energies = []
        band_samples: dict[str, List[float]] = {"low": [], "mid": [], "high": []}

        for _ in range(self.CALIBRATION_FRAMES):
            frame = self.get_audio_input()
            spec = self.compute_fft(frame)
            freqs = self.get_frequencies(len(frame))
            energies.append(self.extract_energy(frame))
            bands = self.split_frequency_bands(spec, freqs)
            for name, val in bands.items():
                band_samples[name].append(val)

        self.silence_floor = {
            "energy": float(np.mean(energies)),
            "bands": {name: float(np.mean(vals)) for name, vals in band_samples.items()},
        }

        print(f"   ✓ Energy floor: {self.silence_floor['energy']:.5f}")
        for name, val in self.silence_floor["bands"].items():
            print(f"   ✓ {name.upper()} floor:  {val:.5f}")
        print()

    def is_silence(self, energy: float, bands: dict[str, float]) -> bool:
        if self.silence_floor is None:
            return False

        floor = max(
            self.silence_floor["energy"] * self.SILENCE_MULT,
            self.ABSOLUTE_SILENCE_ENERGY,
        )

        if energy < floor:
            return True

        band_floor = 0.02
        if all(bands[b] < band_floor for b in bands):
            return True

        return False

    # ------------------------------------------------------------------
    #  Frame Analysis
    # ------------------------------------------------------------------

    def analyze_frame(self, frame: np.ndarray) -> Dict:
        energy = self.extract_energy(frame)
        spectrum = self.compute_fft(frame)
        freqs = self.get_frequencies(len(frame))
        bands = self.split_frequency_bands(spectrum, freqs)

        silent = self.is_silence(energy, bands)
        if silent:
            self.silence_frame_count += 1
        else:
            self.silence_frame_count = 0

        bass = self.extract_bass_from_spectrum(spectrum, freqs)
        onset = self.extract_onset_from_spectrum(spectrum)
        beat = self.detect_beat(onset) if not silent else False
        band_events = self.detect_band_events(bands, silent)

        return {
            "timestamp": time.time(),
            "energy": energy,
            "bass": bass,
            "onset": onset,
            "beat": beat,
            "bands": bands,
            "band_events": band_events,
            "silent": silent,
        }

    # ------------------------------------------------------------------
    #  Runtime Loop
    # ------------------------------------------------------------------

    def run(self, verbose: bool = False) -> None:
        print("╔══════════════════════════════════════════╗")
        print("║      🎵 Audio Analysis Engine v2.5       ║")
        print("╚══════════════════════════════════════════╝")
        print(f"Sample Rate : {self.RATE} Hz")
        print(f"Buffer Size : {self.CHUNK} samples ({1000 * self.CHUNK / self.RATE:.1f} ms)")
        if self.streamer:
            print("Mode        : Streaming to WebSocket server")
        print()

        with self._stream:
            self.calibrate_silence()

            print("Listening…  Press Ctrl+C to stop.\n")
            print(f"{'LOW':>6} | {'MID':>6} | {'HIGH':>6}  →  EVENTS")
            print("-" * 45)

            try:
                while True:
                    frame = self.get_audio_input()
                    features = self.analyze_frame(frame)

                    if self.streamer:
                        self.streamer.send(features)

                    bands = features["bands"]
                    band_events = features["band_events"]
                    silent = features["silent"]

                    line = (
                        f"{bands['low']:>6.3f} | {bands['mid']:>6.3f} | {bands['high']:>6.3f}"
                    )

                    if silent:
                        line += "  →  [silence]"
                    elif band_events:
                        line += f"  →  {' + '.join(band_events)}"
                    else:
                        line += "  →  -"

                    if verbose:
                        legacy = []
                        if features["beat"]:
                            legacy.append("BEAT")
                        if features["bass"] > self.BASS_THRESHOLD:
                            legacy.append("BASS")
                        if features["energy"] > self.ENERGY_THRESHOLD:
                            legacy.append("ENERGY")
                        if legacy:
                            line += f"   (legacy: {' '.join(legacy)})"

                    print(line)

            except KeyboardInterrupt:
                print("\n👋 Caught interrupt signal.")
            finally:
                self.cleanup()

    def cleanup(self) -> None:
        print("✅ Audio engine stopped.")


# ===================================================================
#  Entry Point
# ===================================================================

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Real-time audio analysis engine")
    parser.add_argument(
        "--stream",
        action="store_true",
        help="Stream features to the FastAPI WebSocket server (for /simulator)",
    )
    parser.add_argument(
        "--server",
        default="ws://localhost:8000/ws/local_analyzer",
        help="WebSocket server URI to stream to",
    )
    parser.add_argument(
        "--loopback",
        action="store_true",
        help="Use Windows WASAPI loopback to capture system audio (Speakers) instead of Mic",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print legacy feature tags alongside band output",
    )
    args = parser.parse_args()

    streamer = None
    if args.stream:
        streamer = FeatureStreamer(args.server)
        time.sleep(0.5)

    analyzer = AudioAnalyzer(streamer=streamer, loopback=args.loopback)
    analyzer.run(verbose=args.verbose)
