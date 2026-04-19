/**
 * Browser Audio Analyzer
 * ======================
 * Captures microphone input via Web Audio API, extracts features
 * (energy, bass, onset/beat), and streams them to the FastAPI
 * backend via WebSocket.
 */

class BrowserAudioAnalyzer {
    constructor() {
        this.audioContext = null;
        this.analyser = null;
        this.microphone = null;
        this.isRunning = false;
        this.frameCount = 0;

        // Analysis config
        this.fftSize = 2048;
        this.sampleRate = null;           // Set from ACTUAL AudioContext
        this.bassRange = [20, 150];       // Hz
        this.energyThreshold = 0.05;
        this.bassThreshold = 0.30;
        this.beatCooldown = 0.25;

        // Beat detection state
        this.lastBeatTime = 0;
        this.prevSpectrum = null;
        this.onsetHistory = [];
        this.onsetHistorySize = 20;

        // WebSocket
        this.ws = null;
        this.clientId = this.generateId();
        this.reconnectInterval = 3000;

        // DOM refs
        this.startBtn = document.getElementById('startBtn');
        this.statusEl = document.getElementById('status');
        this.energyVal = document.getElementById('energyVal');
        this.bassVal = document.getElementById('bassVal');
        this.onsetVal = document.getElementById('onsetVal');
        this.energyBar = document.getElementById('energyBar');
        this.bassBar = document.getElementById('bassBar');
        this.onsetBar = document.getElementById('onsetBar');
        this.sessionIdEl = document.getElementById('sessionId');
        this.activeSessionsEl = document.getElementById('activeSessions');
        this.wsStatusEl = document.getElementById('wsStatus');
        this.eventsList = document.getElementById('eventsList');

        this.startBtn.addEventListener('click', () => this.start());
    }

    generateId() {
        return 'user_' + Math.random().toString(36).substr(2, 9);
    }

    // ------------------------------------------------------------------
    //  Audio Setup
    // ------------------------------------------------------------------

    async start() {
        try {
            this.statusEl.textContent = '🎤 Requesting microphone access...';

            // 1. Request microphone WITHOUT sampleRate constraint
            //    (Browsers handle resampling internally; constraints can cause failures)
            const stream = await navigator.mediaDevices.getUserMedia({
                audio: {
                    echoCancellation: false,
                    noiseSuppression: false,
                    autoGainControl: false,
                }
            });

            // 2. Create AudioContext — do NOT force sampleRate here either.
            //    Use the system's native rate to avoid resampling artifacts.
            this.audioContext = new AudioContext();
            this.sampleRate = this.audioContext.sampleRate;

            // ⚠️ CRITICAL: Resume the AudioContext after user gesture.
            //    Browsers start it in 'suspended' state.
            if (this.audioContext.state === 'suspended') {
                await this.audioContext.resume();
            }

            // 3. Build audio graph: mic -> analyser
            this.microphone = this.audioContext.createMediaStreamSource(stream);
            this.analyser = this.audioContext.createAnalyser();
            this.analyser.fftSize = this.fftSize;
            this.analyser.smoothingTimeConstant = 0.0;
            this.microphone.connect(this.analyser);

            // 4. Verify the stream is actually producing non-zero data
            await this.verifyAudioFlow();

            // 5. Connect to server
            this.connectWebSocket();

            // 6. UI updates
            this.isRunning = true;
            this.startBtn.disabled = true;
            this.startBtn.textContent = '⏹ Stop (Refresh page to stop)';
            this.statusEl.innerHTML = `🔴 Listening & analyzing @ <b>${this.sampleRate} Hz</b>`;
            this.sessionIdEl.textContent = this.clientId;

            // 7. Start analysis loop
            this.analyzeLoop();

        } catch (err) {
            console.error('Audio start error:', err);
            this.statusEl.textContent = '❌ Error: ' + err.message;
        }
    }

    async verifyAudioFlow() {
        /**
         * Quick sanity check: read one block and ensure we see non-zero data.
         * If all zeros, warn the user (usually means mic is muted or no source).
         */
        const tempData = new Float32Array(this.analyser.fftSize);
        this.analyser.getFloatTimeDomainData(tempData);

        let maxVal = 0;
        for (let i = 0; i < tempData.length; i++) {
            const abs = Math.abs(tempData[i]);
            if (abs > maxVal) maxVal = abs;
        }

        console.log(`[Audio] Max sample value in first block: ${maxVal.toFixed(6)}`);

        if (maxVal < 0.0001) {
            this.statusEl.innerHTML =
                '⚠️ Mic is silent. Make sure your microphone is unmuted and audio is playing nearby.';
            // Don't throw — let it run, but warn. Some mics take a moment to warm up.
        }
    }

    // ------------------------------------------------------------------
    //  WebSocket
    // ------------------------------------------------------------------

    connectWebSocket() {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsUrl = `${protocol}//${window.location.host}/ws/${this.clientId}`;

        this.ws = new WebSocket(wsUrl);

        this.ws.onopen = () => {
            console.log('[WS] Connected');
            this.wsStatusEl.textContent = 'Connected';
            this.wsStatusEl.className = 'code success';
        };

        this.ws.onmessage = (event) => {
            const data = JSON.parse(event.data);
            this.handleServerMessage(data);
        };

        this.ws.onclose = () => {
            console.log('[WS] Disconnected');
            this.wsStatusEl.textContent = 'Disconnected';
            this.wsStatusEl.className = 'code error';
            if (this.isRunning) {
                setTimeout(() => this.connectWebSocket(), this.reconnectInterval);
            }
        };

        this.ws.onerror = (err) => {
            console.error('[WS] Error:', err);
        };
    }

    handleServerMessage(data) {
        switch (data.type) {
            case 'ack':
                this.activeSessionsEl.textContent = data.active_sessions;
                break;
            case 'global_beat':
                this.showEvent(`🔥 GLOBAL BEAT from ${data.client_id}`, 'global');
                this.flashBackground('#ff0055');
                break;
            case 'room_joined':
                this.showEvent(`Joined room: ${data.room}`, 'info');
                break;
            case 'room_left':
                this.showEvent(`Left room: ${data.room}`, 'info');
                break;
        }
    }

    sendFeatures(payload) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(payload));
        }
    }

    // ------------------------------------------------------------------
    //  Feature Extraction
    // ------------------------------------------------------------------

    getEnergy(timeDomainData) {
        let sumSq = 0;
        for (let i = 0; i < timeDomainData.length; i++) {
            sumSq += timeDomainData[i] * timeDomainData[i];
        }
        return Math.sqrt(sumSq / timeDomainData.length);
    }

    getBassIntensity(freqData) {
        /**
         * Uses the ACTUAL sampleRate from the AudioContext to compute
         * the correct frequency-to-bin mapping.
         */
        const nyquist = this.sampleRate / 2;
        const binCount = freqData.length;
        const bassLowIdx = Math.floor(this.bassRange[0] / nyquist * binCount);
        const bassHighIdx = Math.ceil(this.bassRange[1] / nyquist * binCount);

        let bassSum = 0;
        let totalSum = 0;

        for (let i = 0; i < binCount; i++) {
            // getFloatFrequencyData returns dB. Convert to linear magnitude.
            const linear = Math.pow(10, freqData[i] / 20);
            totalSum += linear;
            if (i >= bassLowIdx && i <= bassHighIdx) {
                bassSum += linear;
            }
        }

        return totalSum > 0 ? bassSum / totalSum : 0;
    }

    getBands(freqData) {
        const nyquist = this.sampleRate / 2;
        const binCount = freqData.length;

        const lowStart = Math.floor(20 / nyquist * binCount);
        const lowEnd = Math.ceil(250 / nyquist * binCount);
        const midEnd = Math.ceil(4000 / nyquist * binCount);

        let lowSum = 0, midSum = 0, highSum = 0, totalSum = 0;
        let lowCount = 0, midCount = 0, highCount = 0;

        for (let i = 0; i < binCount; i++) {
            const linear = Math.pow(10, freqData[i] / 20);
            totalSum += linear;
            if (i >= lowStart && i < lowEnd) {
                lowSum += linear;
                lowCount++;
            } else if (i >= lowEnd && i < midEnd) {
                midSum += linear;
                midCount++;
            } else if (i >= midEnd) {
                highSum += linear;
                highCount++;
            }
        }

        const totalMean = totalSum / binCount + 1e-10;
        return {
            low: lowCount > 0 ? (lowSum / lowCount) / totalMean : 0,
            mid: midCount > 0 ? (midSum / midCount) / totalMean : 0,
            high: highCount > 0 ? (highSum / highCount) / totalMean : 0,
        };
    }

    getOnset(freqData) {
        const binCount = freqData.length;
        const spectrum = new Float32Array(binCount);
        for (let i = 0; i < binCount; i++) {
            spectrum[i] = Math.pow(10, freqData[i] / 20);
        }

        if (!this.prevSpectrum) {
            this.prevSpectrum = new Float32Array(spectrum);
            return 0;
        }

        let flux = 0;
        let spectralSum = 0;
        for (let i = 0; i < binCount; i++) {
            const diff = spectrum[i] - this.prevSpectrum[i];
            if (diff > 0) flux += diff;
            spectralSum += spectrum[i];
            this.prevSpectrum[i] = spectrum[i];
        }

        return spectralSum > 0 ? flux / spectralSum : 0;
    }

    detectBeat(onset) {
        this.onsetHistory.push(onset);
        if (this.onsetHistory.length > this.onsetHistorySize) {
            this.onsetHistory.shift();
        }

        if (this.onsetHistory.length < this.onsetHistorySize) {
            return false;
        }

        const sorted = [...this.onsetHistory].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];

        const mean = this.onsetHistory.reduce((a, b) => a + b, 0) / this.onsetHistory.length;
        const variance = this.onsetHistory.reduce((a, b) => a + (b - mean) ** 2, 0) / this.onsetHistory.length;
        const std = Math.sqrt(variance);

        const threshold = median + 1.5 * std;
        const now = performance.now() / 1000;

        if (onset > threshold && (now - this.lastBeatTime) > this.beatCooldown) {
            this.lastBeatTime = now;
            return true;
        }
        return false;
    }

    // ------------------------------------------------------------------
    //  Main Loop
    // ------------------------------------------------------------------

    analyzeLoop() {
        if (!this.isRunning) return;

        const timeData = new Float32Array(this.analyser.fftSize);
        const freqData = new Float32Array(this.analyser.frequencyBinCount);

        this.analyser.getFloatTimeDomainData(timeData);
        this.analyser.getFloatFrequencyData(freqData);

        const energy = this.getEnergy(timeData);
        const bass = this.getBassIntensity(freqData);
        const onset = this.getOnset(freqData);
        const beat = this.detectBeat(onset);
        const bands = this.getBands(freqData);
        const silent = energy < 0.0015 || (bands.low < 0.02 && bands.mid < 0.02 && bands.high < 0.02);

        this.updateUI(energy, bass, onset);

        const events = [];
        if (beat) events.push('BEAT DETECTED');
        if (bass > this.bassThreshold) events.push('BASS HIT');
        if (energy > this.energyThreshold) events.push('HIGH ENERGY');

        if (events.length > 0) {
            const msg = events.join(' | ');
            this.showEvent(msg, 'local');
            if (beat) this.flashBackground('#00ffff');
        }

        this.sendFeatures({
            type: 'features',
            energy: energy,
            bass: bass,
            onset: onset,
            beat: beat,
            bands: bands,
            silent: silent,
            timestamp: performance.now() / 1000,
        });

        requestAnimationFrame(() => this.analyzeLoop());
    }

    // ------------------------------------------------------------------
    //  UI Helpers
    // ------------------------------------------------------------------

    updateUI(energy, bass, onset) {
        this.energyVal.textContent = energy.toFixed(3);
        this.bassVal.textContent = bass.toFixed(3);
        this.onsetVal.textContent = onset.toFixed(3);

        this.energyBar.style.width = `${Math.min(energy * 500, 100)}%`;
        this.bassBar.style.width = `${Math.min(bass * 100, 100)}%`;
        this.onsetBar.style.width = `${Math.min(onset * 500, 100)}%`;
    }

    showEvent(text, type = 'local') {
        const div = document.createElement('div');
        div.className = `event event-${type}`;
        div.textContent = text;

        const time = document.createElement('span');
        time.className = 'event-time';
        time.textContent = new Date().toLocaleTimeString();
        div.appendChild(time);

        this.eventsList.prepend(div);

        while (this.eventsList.children.length > 20) {
            this.eventsList.lastChild.remove();
        }
    }

    flashBackground(color) {
        document.body.style.boxShadow = `inset 0 0 100px ${color}`;
        setTimeout(() => {
            document.body.style.boxShadow = 'none';
        }, 150);
    }
}

const analyzer = new BrowserAudioAnalyzer();
