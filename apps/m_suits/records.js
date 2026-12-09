'use strict';
/**
 * records.js - Standing-start 0-60 / 0-100 / 0-120 / 0-140 km/h timer & personal bests.
 */
const fs = require('fs');
const path = require('path');
const G = require('./kit/gauges');
const { RunTimer } = require('./kit/run_timer');

const G0 = 9.80665;
const SPLITS = [
    { key: '0-60', label: '0-60 km/h', from: 0, to: 60 },
    { key: '0-100', label: '0-100 km/h', from: 0, to: 100 },
    { key: '0-120', label: '0-120 km/h', from: 0, to: 120 },
    { key: '0-140', label: '0-140 km/h', from: 0, to: 140 },
];

class RecordsTracker {
    constructor(dataDir) {
        this.file = path.join(dataDir, 'records.json');
        this.store = this._load();
        this.slopeSum = 0;
        this.slopeN = 0;
        this.lastV = null;
        this.lastT = null;
        this.lastResult = null;
        this.timer = new RunTimer(SPLITS, {
            onLaunch: () => { this.slopeSum = 0; this.slopeN = 0; },
            onDone: (res) => { this._onRunDone(res); },
        });
    }

    _load() {
        try {
            const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return { bests: j.bests || {}, runs: Array.isArray(j.runs) ? j.runs : [] };
        } catch (e) {
            return { bests: {}, runs: [] };
        }
    }

    _save() {
        try {
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.store));
            fs.renameSync(this.file + '.tmp', this.file);
        } catch (e) { /* ignore */ }
    }

    _onRunDone(res) {
        if (!res || !res.result || !Object.keys(res.result).length) return;
        const slope = this.slopeN > 0 ? this.slopeSum / this.slopeN : 0;
        const valid = !this.slopeLimit || slope >= -this.slopeLimit;
        const entry = { at: Date.now(), slope: Math.round(slope * 10) / 10, valid, result: res.result, vmax: Math.round(res.vmax || 0) };
        this.lastResult = entry;
        if (valid) {
            for (let i = 0; i < SPLITS.length; i++) {
                const k = SPLITS[i].key, v = res.result[k];
                if (G.isNum(v) && (!G.isNum(this.store.bests[k]) || v < this.store.bests[k])) {
                    this.store.bests[k] = v;
                }
            }
        }
        this.store.runs.unshift(entry);
        if (this.store.runs.length > 20) this.store.runs.length = 20;
        this._save();
    }

    feed(now, d, slopeLimit) {
        this.slopeLimit = slopeLimit;
        if (G.isNum(d.speed)) {
            if (this.timer.state === 'run' && G.isNum(d.gLong) && this.lastV !== null && this.lastT !== null && now > this.lastT) {
                const dv = (d.speed - this.lastV) / 3.6;
                const dt = (now - this.lastT) / 1000;
                const aCar = dv / dt;
                const aSensor = d.gLong * G0;
                const sinTheta = Math.max(-0.2, Math.min(0.2, (aSensor - aCar) / G0));
                this.slopeSum += sinTheta * 100;
                this.slopeN++;
            }
            this.lastV = d.speed;
            this.lastT = now;
            this.timer.feed(now, d.speed);
        }
    }

    idle(now) { this.timer.idle(now); }
    reset() { this.timer.reset(); this.lastResult = null; }

    draw(cv, t) {
        const now = Date.now();
        const st = this.timer.state;
        const bottom = G.pageBottom(cv);

        const stateLabel = st === 'ready' ? 'READY (LAUNCH)' : st === 'run' ? 'RUNNING' : 'STOP TO ARM';
        const stateCol = st === 'ready' ? '#2fd27a' : st === 'run' ? t.accent : t.dim;
        G.panel(cv, t, 24, G.TOP, 1552, 72, 'Performance Records');
        G.pill(cv, t, 310, G.TOP + 12, 250, 42, stateLabel, { color: stateCol });

        const slope = this.slopeN > 0 ? (this.slopeSum / this.slopeN) : (this.lastResult ? this.lastResult.slope : 0);
        const valid = !this.slopeLimit || slope >= -this.slopeLimit;
        cv.text('Slope: ' + slope.toFixed(1) + '% (' + (valid ? 'VALID' : 'DOWNHILL') + ')', 600, G.TOP + 42, 20, valid ? '#2fd27a' : t.warn);
        cv.text('Elapsed: ' + this.timer.elapsed(now).toFixed(2) + ' s', 1030, G.TOP + 42, 22, t.text, { font: 'num' });
        G.button(cv, t, 1360, G.TOP + 12, 188, 42, 'Reset Run', () => this.reset());

        // Compact 4 Split Cards so Launch Speed Trace has ~215 px height
        const res = st === 'run' ? this.timer.result : (this.lastResult ? this.lastResult.result : this.timer.result);
        const cardW = 370, gap = 24, cy = G.TOP + 86, ch = 140;
        for (let i = 0; i < SPLITS.length; i++) {
            const sp = SPLITS[i];
            const x = 24 + i * (cardW + gap);
            G.panel(cv, t, x, cy, cardW, ch, sp.label);
            const cur = res ? res[sp.key] : null;
            const pb = this.store.bests[sp.key];
            cv.text(G.isNum(cur) ? cur.toFixed(2) + ' s' : '--.-- s', x + 22, cy + 94, 46, G.isNum(cur) ? t.text : t.dim, { font: 'num' });
            cv.text('PB: ' + (G.isNum(pb) ? pb.toFixed(2) + ' s' : '--'), x + 22, cy + 126, 18, t.dim);
            if (G.isNum(cur) && G.isNum(pb)) {
                const diff = cur - pb;
                const dCol = diff <= 0 ? '#2fd27a' : t.warn;
                cv.text((diff >= 0 ? '+' : '') + diff.toFixed(2) + ' s', x + cardW - 22, cy + 126, 18, dCol, { align: 'right', font: 'num' });
            }
        }

        // Bottom: Taller Launch Speed Trace (no overlapping y-ticks)
        const ty = cy + ch + 14, th = bottom - ty;
        G.panel(cv, t, 24, ty, 1552, th, 'Launch Speed Trace');
        const pts = (this.timer.trace || []).map((p) => [p[0], p[1]]);
        G.chart(cv, t, 48, ty + 44, 1504, th - 54, {
            xMin: 0,
            xMax: Math.max(10, pts.length ? pts[pts.length - 1][0] : 10),
            yMin: 0,
            yMax: 160,
            yStep: 50,
            xUnit: 's',
            yUnit: 'km/h',
            series: [{ pts, color: t.accent, fill: 0.18 }],
            empty: 'Launch from standstill to record 0-60 / 0-100 / 0-120 / 0-140 km/h',
        });
    }
}

module.exports = { RecordsTracker };
