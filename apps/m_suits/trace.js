'use strict';
/**
 * trace.js - 5-minute ring-buffer telemetry recorder (2 Hz = 600 samples)
 * Captures Speed, RPM, Power (hp), Torque (Nm), and Gear Shifts (numbers only),
 * logs 3-day rolling daily CSV files (log_YYYY-MM-DD.csv, auto-pruned > 72h),
 * keeps last 10 saved trace snapshots, and exports CSV/records directly to USB.
 */
const fs = require('fs');
const path = require('path');
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');

const MAX_SAMPLES = 600;       // 5 min * 60 s * 2 Hz
const SAMPLE_MS = 500;
const MAX_SAVED = 10;
const FLUSH_MS = 10000;
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const USB_ROOTS = ['/media', '/run/media', '/mnt', '/var/opt/media'];

function dateStamp(ms) {
    const d = new Date(ms);
    const p = (n) => (n < 10 ? '0' + n : String(n));
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

function timeStamp(ms) {
    const d = new Date(ms);
    const p = (n) => (n < 10 ? '0' + n : String(n));
    return dateStamp(ms) + '_' + p(d.getHours()) + '-' + p(d.getMinutes()) + '-' + p(d.getSeconds());
}

function findUsbMounts() {
    const out = [];
    let text = '';
    try {
        text = fs.readFileSync('/proc/mounts', 'utf8');
    } catch (e) {
        return out;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const f = lines[i].split(' ');
        if (f.length < 4) continue;
        const mp = f[1].replace(/\\([0-7]{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8)));
        const opts = f[3].split(',');
        const parent = path.dirname(mp);
        if (USB_ROOTS.indexOf(parent) >= 0 && out.every((x) => x.path !== mp)) {
            out.push({ path: mp, label: path.basename(mp), ro: opts.indexOf('ro') >= 0 });
        }
    }
    return out;
}

class TraceLogger {
    constructor(dataDir) {
        this.dataDir = dataDir;
        this.file = path.join(dataDir, 'traces.json');
        this.samples = [];
        this.shifts = [];
        this.csvBuf = [];
        this.lastSampleAt = 0;
        this.lastFlushAt = 0;
        this.lastPruneAt = 0;
        this.lastGearLabel = null;
        this.viewIndex = -1;   // -1 = live, 0..9 = saved trace index
        this.exportOpen = false;
        this.exportStatus = null;
        this.saved = this._load();
        this.pruneOldCsv(Date.now());
    }

    _load() {
        try {
            const arr = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            return Array.isArray(arr) ? arr.slice(0, MAX_SAVED) : [];
        } catch (e) {
            return [];
        }
    }

    _persist() {
        try {
            fs.writeFileSync(this.file + '.tmp', JSON.stringify(this.saved.slice(0, MAX_SAVED)));
            fs.renameSync(this.file + '.tmp', this.file);
        } catch (e) { /* ignore disk errors */ }
    }

    pruneOldCsv(now) {
        this.lastPruneAt = now;
        try {
            const files = fs.readdirSync(this.dataDir);
            for (let i = 0; i < files.length; i++) {
                const name = files[i];
                if (!/^log_\d{4}-\d{2}-\d{2}\.csv$/.test(name)) continue;
                const full = path.join(this.dataDir, name);
                const st = fs.statSync(full);
                if (now - st.mtimeMs > THREE_DAYS_MS) {
                    fs.unlinkSync(full);
                }
            }
        } catch (e) { /* ignore */ }
    }

    _flushCsv(now) {
        if (!this.csvBuf.length) return;
        this.lastFlushAt = now;
        const fname = path.join(this.dataDir, 'log_' + dateStamp(now) + '.csv');
        const needHeader = !fs.existsSync(fname);
        const body = (needHeader ? 'timestamp_iso,speed_kmh,rpm,hp,torque_nm,gear\n' : '') + this.csvBuf.join('');
        this.csvBuf.length = 0;
        try {
            fs.appendFileSync(fname, body);
        } catch (e) { /* ignore */ }
    }

    build3DayCsv() {
        this._flushCsv(Date.now());
        this.pruneOldCsv(Date.now());
        const out = ['timestamp_iso,speed_kmh,rpm,hp,torque_nm,gear\n'];
        try {
            const files = fs.readdirSync(this.dataDir).filter((f) => /^log_\d{4}-\d{2}-\d{2}\.csv$/.test(f)).sort();
            for (let i = 0; i < files.length; i++) {
                const txt = fs.readFileSync(path.join(this.dataDir, files[i]), 'utf8');
                const idx = txt.indexOf('\n');
                if (idx >= 0 && idx + 1 < txt.length) out.push(txt.slice(idx + 1));
            }
        } catch (e) { /* ignore */ }
        return out.join('');
    }

    exportToUsb() {
        const now = Date.now();
        this._flushCsv(now);
        const csv = this.build3DayCsv();
        const mounts = findUsbMounts();
        if (!mounts.length) {
            return { ok: false, msg: 'No USB drive detected under /media, /run/media, or /mnt.' };
        }
        const stamp = timeStamp(now);
        let lastErr = '';
        for (let i = 0; i < mounts.length; i++) {
            const m = mounts[i];
            if (m.ro) {
                lastErr = m.label + ' is mounted read-only';
                continue;
            }
            try {
                const dir = path.join(m.path, 'm_suits_export');
                if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
                const csvPath = path.join(dir, 'm_suits_3day_' + stamp + '.csv');
                fs.writeFileSync(csvPath, csv, 'utf8');
                let hasRecords = false;
                const recSrc = path.join(this.dataDir, 'records.json');
                if (fs.existsSync(recSrc)) {
                    fs.writeFileSync(path.join(dir, 'm_suits_records_' + stamp + '.json'), fs.readFileSync(recSrc, 'utf8'), 'utf8');
                    hasRecords = true;
                }
                return {
                    ok: true,
                    label: m.label,
                    path: csvPath,
                    bytes: Buffer.byteLength(csv, 'utf8'),
                    hasRecords: hasRecords,
                };
            } catch (e) {
                lastErr = m.label + ': ' + String(e && e.message || e);
            }
        }
        return { ok: false, msg: 'USB write failed (' + (lastErr || 'not writable') + ')' };
    }

    toggleExport() {
        this.exportOpen = !this.exportOpen;
        if (this.exportOpen) {
            this.exportStatus = this.exportToUsb();
        }
    }

    feed(now, d, recording) {
        if (now - this.lastPruneAt > 3600000) this.pruneOldCsv(now);
        if (!recording) {
            if (this.csvBuf.length) this._flushCsv(now);
            return;
        }
        if (now - this.lastSampleAt < SAMPLE_MS) return;
        this.lastSampleAt = now;

        const gearLabel = d.gearLabel || '--';
        if (this.lastGearLabel && gearLabel !== '--' && this.lastGearLabel !== gearLabel) {
            this.shifts.push({ t: now, label: this.lastGearLabel + '>' + gearLabel });
            if (this.shifts.length > 60) this.shifts.shift();
        }
        if (gearLabel !== '--') this.lastGearLabel = gearLabel;

        const spd = G.isNum(d.speed) ? Math.round(d.speed * 10) / 10 : null;
        const rpm = G.isNum(d.rpm) ? Math.round(d.rpm) : null;
        const hp = G.isNum(d.hp) ? Math.round(d.hp * 10) / 10 : null;
        const tq = G.isNum(d.torque) ? Math.round(d.torque * 10) / 10 : null;

        this.samples.push({ t: now, spd, rpm, hp, tq });
        if (this.samples.length > MAX_SAMPLES) this.samples.shift();

        this.csvBuf.push(
            new Date(now).toISOString() + ',' +
            (spd === null ? '' : spd) + ',' +
            (rpm === null ? '' : rpm) + ',' +
            (hp === null ? '' : hp) + ',' +
            (tq === null ? '' : tq) + ',' +
            gearLabel + '\n'
        );
        if (now - this.lastFlushAt >= FLUSH_MS) this._flushCsv(now);

        const cutoff = now - 300000;
        while (this.shifts.length && this.shifts[0].t < cutoff) this.shifts.shift();
    }

    saveCurrent() {
        if (this.samples.length < 2) return false;
        const tEnd = this.samples[this.samples.length - 1].t;
        const tStart = this.samples[0].t;
        let peakSpd = 0, peakHp = 0, peakTq = 0;
        for (let i = 0; i < this.samples.length; i++) {
            const s = this.samples[i];
            if (s.spd > peakSpd) peakSpd = s.spd;
            if (s.hp > peakHp) peakHp = s.hp;
            if (s.tq > peakTq) peakTq = s.tq;
        }
        const dt = new Date();
        const pad = (n) => (n < 10 ? '0' + n : String(n));
        const stamp = pad(dt.getHours()) + ':' + pad(dt.getMinutes()) + ':' + pad(dt.getSeconds());
        this.saved.unshift({
            at: stamp,
            durSec: Math.max(1, Math.round((tEnd - tStart) / 1000)),
            peakSpd: Math.round(peakSpd),
            peakHp: Math.round(peakHp),
            peakTq: Math.round(peakTq),
            samples: this.samples.slice(),
            shifts: this.shifts.slice(),
        });
        if (this.saved.length > MAX_SAVED) this.saved.length = MAX_SAVED;
        this._persist();
        return true;
    }

    cycleView() {
        this.exportOpen = false;
        if (this.viewIndex < 0) {
            if (this.saved.length > 0) this.viewIndex = 0;
        } else if (this.viewIndex + 1 < this.saved.length) {
            this.viewIndex++;
        } else {
            this.viewIndex = -1;
        }
    }

    draw(cv, t, d, opts) {
        const recording = !!opts.recording;
        const maxHp = opts.maxHp || 252;
        const maxTq = opts.maxTq || 350;
        const maxRpm = opts.maxRpm || 7000;
        const maxSpd = opts.maxSpd || 260;

        const isLive = this.viewIndex < 0 || !this.saved[this.viewIndex];
        const src = isLive ? { samples: this.samples, shifts: this.shifts } : this.saved[this.viewIndex];
        const bottom = G.pageBottom(cv);

        const p = G.panel(cv, t, 24, G.TOP, 1552, bottom - G.TOP, isLive ? '5-Minute Trace' : ('Saved #' + (this.viewIndex + 1) + ' (' + src.at + ')'));

        const leg = [
            ['Speed', '#38bdf8'],
            ['RPM', '#e4002b'],
            ['Power', '#2fd27a'],
            ['Torque', '#ffb020'],
        ];
        let lx = 265;
        for (let i = 0; i < leg.length; i++) {
            cv.fillRect(lx, G.TOP + 22, 18, 4, leg[i][1]);
            cv.text(leg[i][0], lx + 24, G.TOP + 30, 17, t.text, { font: 'bold' });
            lx += 116;
        }

        G.button(cv, t, 855, G.TOP + 8, 150, 38, this.exportOpen ? 'Close' : 'Export USB', opts.onExport, { accent: this.exportOpen });
        G.button(cv, t, 1018, G.TOP + 8, 162, 38, 'Save Trace', opts.onSave, { accent: false });
        G.button(cv, t, 1193, G.TOP + 8, 175, 38, isLive ? ('Saved (' + this.saved.length + '/10)') : 'Live View', opts.onCycleSaved, { accent: !isLive });
        G.button(cv, t, 1381, G.TOP + 8, 172, 38, recording ? 'REC: ON' : 'REC: OFF', opts.onToggleRec, { accent: recording });

        if (this.exportOpen) {
            const qx = 120, qy = G.TOP + 100;
            const st = this.exportStatus || { ok: false, msg: 'No export status' };
            if (st.ok) {
                cv.text('Exported Last 3 Days CSV to USB (' + st.label + ')', qx, qy + 36, 30, '#2fd27a', { font: 'bold' });
                cv.text(st.path, qx, qy + 84, 22, '#38bdf8', { font: 'num' });
                cv.text(st.bytes + ' bytes written' + (st.hasRecords ? ' (+ records.json)' : ''), qx, qy + 126, 20, t.text);
                cv.text('Auto-prunes internal CSV logs older than 72 hours.', qx, qy + 162, 18, t.dim);
            } else {
                cv.text('USB Export Failed', qx, qy + 36, 30, t.warn, { font: 'bold' });
                cv.text(st.msg, qx, qy + 84, 22, t.text);
                cv.text('Plug in a FAT32/exFAT USB stick and press Export USB again.', qx, qy + 126, 20, t.dim);
            }
            return;
        }

        const gx = 160, gy = G.TOP + 76, gw = 1260, gh = p.y + p.h - gy - 44;

        cv.text('km/h', 82, gy - 12, 15, '#38bdf8', { align: 'right', font: 'bold' });
        cv.text('rpm', 148, gy - 12, 15, '#ff6b81', { align: 'right', font: 'bold' });
        cv.text('hp', gx + gw + 12, gy - 12, 15, '#2fd27a', { align: 'left', font: 'bold' });
        cv.text('Nm', gx + gw + 82, gy - 12, 15, '#ffb020', { align: 'left', font: 'bold' });

        const steps = [0, 0.25, 0.5, 0.75, 1];
        for (let i = 0; i < steps.length; i++) {
            const f = steps[i];
            const y = Math.round(gy + gh - f * gh);
            cv.fillRect(gx, y, gw, 1, withAlpha(t.tick, f === 0 ? 0.65 : 0.22));
            cv.text(String(Math.round(maxSpd * f)), 82, y + 6, 15, '#38bdf8', { align: 'right' });
            cv.text((maxRpm * f / 1000).toFixed(1) + 'k', 148, y + 6, 15, '#ff6b81', { align: 'right' });
            cv.text(String(Math.round(maxHp * f)), gx + gw + 12, y + 6, 15, '#2fd27a', { align: 'left' });
            cv.text(String(Math.round(maxTq * f)), gx + gw + 82, y + 6, 15, '#ffb020', { align: 'left' });
        }

        const xMarks = [['-5m', 0], ['-4m', 0.2], ['-3m', 0.4], ['-2m', 0.6], ['-1m', 0.8], ['Now', 1.0]];
        for (let i = 0; i < xMarks.length; i++) {
            const x = Math.round(gx + xMarks[i][1] * gw);
            cv.fillRect(x, gy, 1, gh, withAlpha(t.tick, 0.14));
            cv.text(xMarks[i][0], x, gy + gh + 24, 16, t.dim, { align: 'center' });
        }

        if (isLive && !recording && src.samples.length === 0) {
            cv.text('Recording is OFF — press REC: ON to capture 5-minute trace', gx + gw / 2, gy + gh / 2, 24, t.dim, { align: 'center' });
            return;
        }
        if (src.samples.length < 2) {
            cv.text('Collecting samples...', gx + gw / 2, gy + gh / 2, 24, t.dim, { align: 'center' });
            return;
        }

        const tEnd = src.samples[src.samples.length - 1].t;
        const tStart = tEnd - 300000;
        const X = (ts) => gx + Math.max(0, Math.min(1, (ts - tStart) / 300000)) * gw;
        const Y = (val, max) => gy + gh - Math.max(0, Math.min(1, val / max)) * gh;

        cv.clip(gx, gy - 4, gw, gh + 8);
        for (let i = 0; i < src.shifts.length; i++) {
            const sh = src.shifts[i];
            if (sh.t < tStart || sh.t > tEnd) continue;
            const sx = Math.round(X(sh.t));
            cv.fillRect(sx, gy, 1, gh, withAlpha('#ffffff', 0.35));
            cv.text(sh.label, sx + 4, gy + 16, 13, '#e2e8f0');
        }

        const buildPts = (key, max) => {
            const out = [];
            for (let i = 0; i < src.samples.length; i++) {
                const s = src.samples[i];
                if (G.isNum(s[key])) out.push([X(s.t), Y(s[key], max)]);
            }
            return out;
        };

        const sPts = buildPts('spd', maxSpd);
        const rPts = buildPts('rpm', maxRpm);
        const hPts = buildPts('hp', maxHp);
        const tPts = buildPts('tq', maxTq);

        if (sPts.length >= 2) cv.polyline(sPts, 2.5, '#38bdf8');
        if (rPts.length >= 2) cv.polyline(rPts, 2.5, '#e4002b');
        if (hPts.length >= 2) cv.polyline(hPts, 2.2, '#2fd27a');
        if (tPts.length >= 2) cv.polyline(tPts, 2.2, '#ffb020');
        cv.noclip();

        const summary = isLive
            ? ('Now: ' + G.fmt(d.speed, 0) + ' km/h | ' + G.fmt(d.rpm, 0) + ' rpm | ' + G.fmt(d.hp, 0) + ' hp | ' + G.fmt(d.torque, 0) + ' Nm | Gear ' + (d.gearLabel || '--'))
            : ('Peak: ' + src.peakSpd + ' km/h | ' + src.peakHp + ' hp | ' + src.peakTq + ' Nm | Duration ' + src.durSec + ' s');
        cv.text(summary, gx, gy + gh + 24, 16, t.dim, { align: 'left' });
    }
}

module.exports = { TraceLogger };
