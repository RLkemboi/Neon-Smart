/**
 * NEON Light Simulator v2.1
 * =========================
 * Full-screen Canvas light show driven by real-time audio features.
 *
 * Receives feature data via WebSocket and renders a grid of virtual LEDs.
 * v2.1: Added debug logging to trace data flow issues.
 */

function lerp(a, b, t) { return a + (b - a) * t; }
function clamp(v, mn, mx) { return Math.max(mn, Math.min(mx, v)); }

// ------------------------------------------------------------------
//  LED
// ------------------------------------------------------------------

class LED {
    constructor(c, r, x, y, radius) {
        this.c = c; this.r = r; this.x = x; this.y = y; this.radius = radius;
        this.rv = 8; this.gv = 8; this.bv = 20;
        this.intensity = 0;
        this.targetR = 8; this.targetG = 8; this.targetB = 20; this.targetI = 0;
    }

    addColor(dr, dg, db, boost) {
        this.targetR = Math.min(255, this.targetR + dr);
        this.targetG = Math.min(255, this.targetG + dg);
        this.targetB = Math.min(255, this.targetB + db);
        this.targetI = clamp(this.targetI + boost, 0, 1.2);
    }

    flash(brightness = 1.0) {
        this.targetR = 255; this.targetG = 255; this.targetB = 255; this.targetI = brightness;
    }

    update(decay = 0.82) {
        this.targetR = lerp(this.targetR, 8, 0.18);
        this.targetG = lerp(this.targetG, 8, 0.18);
        this.targetB = lerp(this.targetB, 20, 0.18);
        this.targetI = lerp(this.targetI, 0, 0.22);
        this.rv = lerp(this.rv, this.targetR, 0.45);
        this.gv = lerp(this.gv, this.targetG, 0.45);
        this.bv = lerp(this.bv, this.targetB, 0.45);
        this.intensity = lerp(this.intensity, this.targetI, 0.55);
    }

    draw(ctx) {
        if (this.intensity < 0.003) return;
        const a = this.intensity;
        const R = Math.floor(this.rv * a);
        const G = Math.floor(this.gv * a);
        const B = Math.floor(this.bv * a);

        const glowR = this.radius * (3 + a * 3);
        const g = ctx.createRadialGradient(this.x, this.y, 0, this.x, this.y, glowR);
        g.addColorStop(0, `rgba(${R},${G},${B},${a * 0.95})`);
        g.addColorStop(0.3, `rgba(${R},${G},${B},${a * 0.35})`);
        g.addColorStop(1, `rgba(${R},${G},${B},0)`);
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(this.x, this.y, glowR, 0, Math.PI * 2); ctx.fill();

        const cg = ctx.createRadialGradient(this.x, this.y, 0, this.x, this.y, this.radius);
        cg.addColorStop(0, `rgba(255,255,255,${a})`);
        cg.addColorStop(0.25, `rgba(${R},${G},${B},${a})`);
        cg.addColorStop(1, `rgba(${R},${G},${B},0)`);
        ctx.fillStyle = cg;
        ctx.beginPath(); ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2); ctx.fill();
    }
}

// ------------------------------------------------------------------
//  Particle
// ------------------------------------------------------------------

class Particle {
    constructor(x, y, color = '255,255,255') {
        this.x = x; this.y = y;
        const ang = Math.random() * Math.PI * 2;
        const spd = 3 + Math.random() * 10;
        this.vx = Math.cos(ang) * spd;
        this.vy = Math.sin(ang) * spd;
        this.life = 1.0;
        this.decay = 0.015 + Math.random() * 0.025;
        this.size = 2 + Math.random() * 4;
        this.color = color;
    }
    update() { this.x += this.vx; this.y += this.vy; this.life -= this.decay; return this.life > 0; }
    draw(ctx) {
        if (this.life <= 0) return;
        ctx.fillStyle = `rgba(${this.color},${this.life})`;
        ctx.beginPath(); ctx.arc(this.x, this.y, this.size * this.life, 0, Math.PI * 2); ctx.fill();
    }
}

// ------------------------------------------------------------------
//  Shockwave
// ------------------------------------------------------------------

class Shockwave {
    constructor(x, y, color = '255,255,255', speed = 18) {
        this.x = x; this.y = y;
        this.radius = 5;
        this.life = 1.0;
        this.decay = 0.02;
        this.color = color;
        this.speed = speed;
    }
    update() { this.radius += this.speed; this.life -= this.decay; return this.life > 0; }
    draw(ctx) {
        if (this.life <= 0) return;
        ctx.strokeStyle = `rgba(${this.color},${this.life * 0.5})`;
        ctx.lineWidth = 5 * this.life;
        ctx.beginPath(); ctx.arc(this.x, this.y, this.radius, 0, Math.PI * 2); ctx.stroke();
    }
}

// ------------------------------------------------------------------
//  Light Matrix
// ------------------------------------------------------------------

class LightMatrix {
    constructor(cols, rows) {
        this.cols = cols; this.rows = rows;
        this.leds = []; this.particles = []; this.shockwaves = [];
        this.beatFlash = 0;
        this.ambient = { r: 5, g: 5, b: 15 };
        this.idleTime = 0;
        this.resize();
    }

    resize() {
        const w = window.innerWidth, h = window.innerHeight;
        const mx = w * 0.06, my = h * 0.10;
        const gw = w - mx * 2, gh = h - my * 2;
        const sx = gw / (this.cols - 1), sy = gh / (this.rows - 1);
        const rad = Math.min(sx, sy) * 0.42;
        this.leds = [];
        for (let r = 0; r < this.rows; r++) {
            for (let c = 0; c < this.cols; c++) {
                this.leds.push(new LED(c, r, mx + c * sx, my + r * sy, rad));
            }
        }
        this.cx = w / 2; this.cy = h / 2;
    }

    getLED(c, r) {
        if (c < 0 || c >= this.cols || r < 0 || r >= this.rows) return null;
        return this.leds[r * this.cols + c];
    }

    applyBands(low, mid, high) {
        // LOW → bottom rows, deep red/purple
        if (low > 0.05) {
            const rowsLit = Math.ceil(low * 7);
            const start = this.rows - rowsLit;
            for (let r = start; r < this.rows; r++) {
                const rt = (r - start) / Math.max(1, rowsLit);
                const intensity = low * (1 - rt * 0.35);
                for (let c = 0; c < this.cols; c++) {
                    const led = this.getLED(c, r);
                    if (!led) continue;
                    const t = clamp((low - 0.15) / 0.7, 0, 1);
                    led.addColor(lerp(80, 255, t), lerp(0, 30, t * t), lerp(180, 100, t), intensity * 0.9);
                }
            }
        }

        // MID → center rows, warm cyan/gold
        if (mid > 0.05) {
            const centerRow = Math.floor(this.rows / 2);
            const spread = Math.ceil(mid * 4);
            for (let r = centerRow - spread; r <= centerRow + spread; r++) {
                for (let c = 0; c < this.cols; c++) {
                    const led = this.getLED(c, r);
                    if (!led) continue;
                    led.addColor(20, 200, 255, mid * 0.5);
                }
            }
        }

        // HIGH → top rows, sharp white/ice blue
        if (high > 0.03) {
            const rowsLit = Math.ceil(high * 5);
            for (let r = 0; r < rowsLit; r++) {
                const intensity = high * (1 - r / Math.max(1, rowsLit) * 0.5);
                for (let c = 0; c < this.cols; c++) {
                    const led = this.getLED(c, r);
                    if (!led) continue;
                    led.addColor(180, 220, 255, intensity * 0.8);
                }
            }
        }
    }

    applyEnergy(energy) {
        const t = clamp(energy * 6, 0, 1);
        this.ambient.r = lerp(5, 25, t);
        this.ambient.g = lerp(5, 30, t);
        this.ambient.b = lerp(15, 50, t);
        if (energy > 0.03) {
            for (const led of this.leds) {
                led.addColor(10, 30, 60, energy * 0.12);
            }
        }
    }

    applyBeat() {
        for (const led of this.leds) led.flash(1.2);
        this.shockwaves.push(new Shockwave(this.cx, this.cy, '255,255,255', 22));
        this.shockwaves.push(new Shockwave(this.cx, this.cy, '0,240,255', 16));
        this.shockwaves.push(new Shockwave(this.cx, this.cy, '255,0,170', 12));
        for (let i = 0; i < 40; i++) {
            const colors = ['255,255,255', '0,240,255', '255,0,170', '255,200,0'];
            this.particles.push(new Particle(this.cx, this.cy, colors[Math.floor(Math.random() * colors.length)]));
        }
        this.beatFlash = 1.0;
    }

    update() {
        for (const led of this.leds) led.update();
        this.particles = this.particles.filter(p => p.update());
        this.shockwaves = this.shockwaves.filter(s => s.update());
        this.beatFlash = lerp(this.beatFlash, 0, 0.22);
    }

    drawBackground(ctx) {
        const w = ctx.canvas.width / (window.devicePixelRatio || 1);
        const h = ctx.canvas.height / (window.devicePixelRatio || 1);
        ctx.fillStyle = '#020204';
        ctx.fillRect(0, 0, w, h);

        const grad = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.55);
        grad.addColorStop(0, `rgba(${this.ambient.r + 8},${this.ambient.g + 8},${this.ambient.b + 15},0.3)`);
        grad.addColorStop(0.5, `rgba(${this.ambient.r},${this.ambient.g},${this.ambient.b},0.1)`);
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, w, h);

        const vig = ctx.createRadialGradient(w / 2, h / 2, Math.max(w, h) * 0.25, w / 2, h / 2, Math.max(w, h) * 0.7);
        vig.addColorStop(0, 'rgba(0,0,0,0)');
        vig.addColorStop(1, 'rgba(0,0,0,0.75)');
        ctx.fillStyle = vig;
        ctx.fillRect(0, 0, w, h);
    }

    drawLEDs(ctx) {
        ctx.save();
        ctx.globalCompositeOperation = 'screen';
        for (const led of this.leds) led.draw(ctx);
        ctx.restore();
    }

    drawEffects(ctx) {
        for (const s of this.shockwaves) s.draw(ctx);
        for (const p of this.particles) p.draw(ctx);
        if (this.beatFlash > 0.005) {
            const w = ctx.canvas.width / (window.devicePixelRatio || 1);
            const h = ctx.canvas.height / (window.devicePixelRatio || 1);
            ctx.fillStyle = `rgba(255,255,255,${this.beatFlash * 0.18})`;
            ctx.fillRect(0, 0, w, h);
        }
    }

    drawIdle(ctx, time) {
        const w = ctx.canvas.width / (window.devicePixelRatio || 1);
        const h = ctx.canvas.height / (window.devicePixelRatio || 1);
        const cols = 24, rows = 14;
        const mx = w * 0.06, my = h * 0.10;
        const gw = w - mx * 2, gh = h - my * 2;
        const sx = gw / (cols - 1), sy = gh / (rows - 1);
        const rad = Math.min(sx, sy) * 0.25;

        ctx.save();
        ctx.globalCompositeOperation = 'screen';
        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const wave = Math.sin(c * 0.4 + time * 2) * Math.cos(r * 0.3 + time * 1.5);
                const intensity = (wave + 1) * 0.5 * 0.15;
                if (intensity < 0.02) continue;
                const x = mx + c * sx;
                const y = my + r * sy;
                const g = ctx.createRadialGradient(x, y, 0, x, y, rad * 3);
                g.addColorStop(0, `rgba(30,60,100,${intensity})`);
                g.addColorStop(1, 'rgba(30,60,100,0)');
                ctx.fillStyle = g;
                ctx.beginPath(); ctx.arc(x, y, rad * 3, 0, Math.PI * 2); ctx.fill();
            }
        }
        ctx.restore();
    }
}

// ------------------------------------------------------------------
//  Simulator
// ------------------------------------------------------------------

class Simulator {
    constructor() {
        this.matrix = new LightMatrix(24, 14);
        this.bgCanvas = document.getElementById('bgCanvas');
        this.ledCanvas = document.getElementById('ledCanvas');
        this.bgCtx = this.bgCanvas.getContext('2d');
        this.ledCtx = this.ledCanvas.getContext('2d');

        this.hudEnergy = document.getElementById('hudEnergy');
        this.hudBass = document.getElementById('hudBass');
        this.hudOnset = document.getElementById('hudOnset');
        this.hudSource = document.getElementById('hudSource');
        this.hudLow = document.getElementById('hudLow');
        this.hudMid = document.getElementById('hudMid');
        this.hudHigh = document.getElementById('hudHigh');
        this.fpsVal = document.getElementById('fpsVal');
        this.connDot = document.getElementById('connDot');
        this.connText = document.getElementById('connText');
        this.noSignalOverlay = document.getElementById('noSignal');

        this.ws = null;
        this.clientId = 'simulator_' + Math.random().toString(36).substr(2, 8);
        this.reconnectInterval = 3000;

        this.features = { energy: 0, bass: 0, onset: 0, beat: false, bands: {}, silent: false };
        this.sourceClient = '-';
        this.lastDataTime = 0;
        this.hasSignal = false;
        this.msgCount = 0;

        this.lastFrame = performance.now();
        this.frameCount = 0;
        this.fps = 0;

        this.resize();
        window.addEventListener('resize', () => this.resize());
        this.connectWebSocket();
        this.loop();
    }

    resize() {
        const dpr = window.devicePixelRatio || 1;
        const w = window.innerWidth, h = window.innerHeight;
        [this.bgCanvas, this.ledCanvas].forEach(c => {
            c.width = w * dpr; c.height = h * dpr;
            c.style.width = w + 'px'; c.style.height = h + 'px';
        });
        this.matrix.resize();
    }

    connectWebSocket() {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const url = `${proto}//${window.location.host}/ws/${this.clientId}`;
        console.log('[Simulator] Connecting to', url);

        this.ws = new WebSocket(url);

        this.ws.onopen = () => {
            console.log('[Simulator] WebSocket connected');
            this.connDot.classList.add('online');
            this.connText.textContent = 'Connected';
            this.connText.style.color = '#00ff88';
        };

        this.ws.onmessage = (ev) => {
            const data = JSON.parse(ev.data);
            this.msgCount++;

            // DEBUG: log first 5 messages and every 30th message
            if (this.msgCount <= 5 || this.msgCount % 30 === 0) {
                console.log(`[Simulator] msg #${this.msgCount} type=${data.type}`, data);
            }

            if (data.type === 'features_broadcast') {
                this.features = data.features || {};
                this.sourceClient = data.client_id || '-';
                this.lastDataTime = performance.now();
                this.hasSignal = true;

            } else if (data.type === 'global_beat') {
                console.log('[Simulator] Global beat from', data.client_id);
            }
        };

        this.ws.onclose = () => {
            console.log('[Simulator] WebSocket closed');
            this.connDot.classList.remove('online');
            this.connText.textContent = 'Disconnected';
            this.connText.style.color = '#888';
            this.hasSignal = false;
            setTimeout(() => this.connectWebSocket(), this.reconnectInterval);
        };

        this.ws.onerror = (err) => {
            console.error('[Simulator] WebSocket error:', err);
            this.hasSignal = false;
        };
    }

    loop() {
        const now = performance.now();
        this.frameCount++;
        if (now - this.lastFrame >= 1000) {
            this.fps = this.frameCount;
            this.frameCount = 0;
            this.lastFrame = now;
            this.fpsVal.textContent = this.fps;
        }

        // Signal timeout: if no data for 3 seconds, show idle/no-signal
        const signalTimeout = now - this.lastDataTime > 3000;
        if (signalTimeout && this.hasSignal) {
            console.log('[Simulator] Signal timeout - no data for 3s');
            this.hasSignal = false;
        }

        if (this.hasSignal && !this.features.silent) {
            const b = this.features.bands || {};
            this.matrix.applyBands(b.low || 0, b.mid || 0, b.high || 0);
            this.matrix.applyEnergy(this.features.energy || 0);
            if (this.features.beat) {
                this.matrix.applyBeat();
                this.features.beat = false;
            }
            this.noSignalOverlay.style.opacity = '0';
        } else {
            this.noSignalOverlay.style.opacity = '1';
        }

        this.matrix.update();

        const dpr = window.devicePixelRatio || 1;
        const w = window.innerWidth, h = window.innerHeight;

        // Background
        this.bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.matrix.drawBackground(this.bgCtx);
        if (!this.hasSignal) {
            this.matrix.drawIdle(this.bgCtx, now / 1000);
        }

        // LEDs
        this.ledCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        this.ledCtx.clearRect(0, 0, w, h);
        this.matrix.drawLEDs(this.ledCtx);
        this.matrix.drawEffects(this.ledCtx);

        // HUD
        const b = this.features.bands || {};
        this.hudEnergy.textContent = (this.features.energy || 0).toFixed(3);
        this.hudBass.textContent = (this.features.bass || 0).toFixed(3);
        this.hudOnset.textContent = (this.features.onset || 0).toFixed(3);
        this.hudLow.textContent = (b.low || 0).toFixed(3);
        this.hudMid.textContent = (b.mid || 0).toFixed(3);
        this.hudHigh.textContent = (b.high || 0).toFixed(3);
        this.hudSource.textContent = this.sourceClient;

        requestAnimationFrame(() => this.loop());
    }
}

document.addEventListener('DOMContentLoaded', () => {
    console.log('[Simulator] Initializing...');
    new Simulator();
});
