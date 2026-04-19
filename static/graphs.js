/**
 * Live Frequency Graphs
 * =====================
 * Real-time scrolling oscilloscope for LOW / MID / HIGH bands.
 * Connects via WebSocket and renders 3 color-coded waveforms.
 */

class BandGraph {
    constructor(canvasId) {
        this.canvas = document.getElementById(canvasId);
        this.ctx = this.canvas.getContext('2d');
        this.dpr = window.devicePixelRatio || 1;

        // History buffer: 300 points = ~5 seconds at 60fps
        this.maxPoints = 300;
        this.history = [];

        this.colors = {
            low: '#ff00aa',
            mid: '#00f0ff',
            high: '#ffcc00',
            grid: 'rgba(255,255,255,0.06)',
            text: '#666',
        };

        this.sourceId = '-';
        this.connected = false;
        this.lastDataTime = 0;

        // DOM refs
        this.elSource = document.getElementById('sourceId');
        this.elLow = document.getElementById('valLow');
        this.elMid = document.getElementById('valMid');
        this.elHigh = document.getElementById('valHigh');
        this.elEnergy = document.getElementById('valEnergy');
        this.elConn = document.getElementById('connStatus');

        this.resize();
        window.addEventListener('resize', () => this.resize());

        this.connectWebSocket();
        this.loop();
    }

    resize() {
        const w = window.innerWidth;
        const h = window.innerHeight;
        this.canvas.width = w * this.dpr;
        this.canvas.height = h * this.dpr;
        this.canvas.style.width = w + 'px';
        this.canvas.style.height = h + 'px';
        this.ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        this.width = w;
        this.height = h;
    }

    connectWebSocket() {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const clientId = 'graph_' + Math.random().toString(36).substr(2, 8);
        const url = `${proto}//${window.location.host}/ws/${clientId}`;

        console.log('[Graph] Connecting to', url);
        this.ws = new WebSocket(url);

        this.ws.onopen = () => {
            console.log('[Graph] WebSocket connected');
            this.connected = true;
            this.elConn.textContent = '● Connected';
            this.elConn.className = 'connected';
        };

        this.ws.onmessage = (ev) => {
            const data = JSON.parse(ev.data);
            this.handleMessage(data);
        };

        this.ws.onclose = () => {
            console.log('[Graph] WebSocket closed, reconnecting...');
            this.connected = false;
            this.elConn.textContent = '● Disconnected';
            this.elConn.className = 'disconnected';
            setTimeout(() => this.connectWebSocket(), 3000);
        };

        this.ws.onerror = (err) => {
            console.error('[Graph] WebSocket error:', err);
        };
    }

    handleMessage(data) {
        if (data.type !== 'features_broadcast') return;

        const features = data.features || {};
        const bands = features.bands || {};

        // Debug: log first few messages to console
        if (this.history.length < 5) {
            console.log('[Graph] Received features:', {
                source: data.client_id,
                low: bands.low,
                mid: bands.mid,
                high: bands.high,
                beat: features.beat,
            });
        }

        this.sourceId = data.client_id || '-';
        this.lastDataTime = performance.now();

        // Push new point
        this.history.push({
            low: bands.low || 0,
            mid: bands.mid || 0,
            high: bands.high || 0,
            energy: features.energy || 0,
            beat: !!features.beat,
        });

        if (this.history.length > this.maxPoints) {
            this.history.shift();
        }

        // Update HUD
        this.elSource.textContent = this.sourceId;
        this.elLow.textContent = (bands.low || 0).toFixed(3);
        this.elMid.textContent = (bands.mid || 0).toFixed(3);
        this.elHigh.textContent = (bands.high || 0).toFixed(3);
        this.elEnergy.textContent = (features.energy || 0).toFixed(3);
    }

    drawGrid() {
        const ctx = this.ctx;
        const w = this.width;
        const h = this.height;
        const padTop = 80;
        const padBottom = 40;
        const graphH = h - padTop - padBottom;

        ctx.strokeStyle = this.colors.grid;
        ctx.lineWidth = 1;
        ctx.font = '11px monospace';
        ctx.fillStyle = this.colors.text;
        ctx.textAlign = 'right';

        // Horizontal grid lines (0.0, 0.25, 0.5, 0.75, 1.0)
        for (let i = 0; i <= 4; i++) {
            const y = padTop + graphH * (1 - i / 4);
            ctx.beginPath();
            ctx.moveTo(50, y);
            ctx.lineTo(w - 20, y);
            ctx.stroke();
            ctx.fillText((i / 4).toFixed(2), 45, y + 4);
        }

        // Vertical time labels
        ctx.textAlign = 'center';
        const secondsVisible = 5;
        for (let i = 0; i <= secondsVisible; i++) {
            const x = w - 20 - (i / secondsVisible) * (w - 70);
            ctx.fillText(`-${i}s`, x, h - 15);
        }
    }

    drawLine(bandName) {
        const ctx = this.ctx;
        const hist = this.history;
        if (hist.length < 2) return;

        const w = this.width;
        const h = this.height;
        const padTop = 80;
        const padBottom = 40;
        const graphH = h - padTop - padBottom;
        const graphW = w - 70;

        ctx.strokeStyle = this.colors[bandName];
        ctx.lineWidth = 2.5;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();

        const stepX = graphW / (this.maxPoints - 1);

        for (let i = 0; i < hist.length; i++) {
            const x = w - 20 - (hist.length - 1 - i) * stepX;
            const y = padTop + graphH * (1 - hist[i][bandName]);
            if (i === 0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
        }

        ctx.stroke();

        // Glow effect
        ctx.save();
        ctx.globalAlpha = 0.3;
        ctx.lineWidth = 8;
        ctx.stroke();
        ctx.restore();
    }

    drawBeats() {
        const ctx = this.ctx;
        const hist = this.history;
        const w = this.width;
        const h = this.height;
        const padTop = 80;
        const padBottom = 40;
        const graphH = h - padTop - padBottom;
        const graphW = w - 70;
        const stepX = graphW / (this.maxPoints - 1);

        for (let i = 0; i < hist.length; i++) {
            if (!hist[i].beat) continue;
            const x = w - 20 - (hist.length - 1 - i) * stepX;
            ctx.strokeStyle = 'rgba(255,255,255,0.6)';
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(x, padTop);
            ctx.lineTo(x, h - padBottom);
            ctx.stroke();
        }
    }

    drawNoData() {
        const ctx = this.ctx;
        const w = this.width;
        const h = this.height;

        ctx.fillStyle = 'rgba(255,255,255,0.08)';
        ctx.font = 'bold 16px monospace';
        ctx.textAlign = 'center';
        ctx.fillText('Waiting for audio data...', w / 2, h / 2);
        ctx.font = '12px monospace';
        ctx.fillStyle = 'rgba(255,255,255,0.04)';
        ctx.fillText('Run python audio_analyzer.py --stream', w / 2, h / 2 + 24);
    }

    loop() {
        const ctx = this.ctx;
        ctx.clearRect(0, 0, this.width, this.height);

        // Clear stale data if no signal for 3 seconds
        if (this.history.length > 0 && performance.now() - this.lastDataTime > 3000) {
            this.history = [];
        }

        this.drawGrid();

        if (this.history.length > 1) {
            this.drawBeats();
            this.drawLine('high');
            this.drawLine('mid');
            this.drawLine('low');
        } else {
            this.drawNoData();
        }

        requestAnimationFrame(() => this.loop());
    }
}

document.addEventListener('DOMContentLoaded', () => {
    new BandGraph('graphCanvas');
});
