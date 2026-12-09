'use strict';
/**
 * diagnostics.js - Standard UDS DTC Scanner (0x19 02 <mask>) + Clear All (0x14 FF FF FF),
 * Check Control messages, plus DME 12V Battery Voltage and Ethanol in Fuel (%).
 * Never fabricates or injects fake faults.
 */
const G = require('./kit/gauges');
const { Diag, parseDtcReply, statusInfo, hex } = require('./kit/diag');
const { DidReader } = require('./kit/dids');
const { ECU } = require('./kit/ecus');

const V12_CANDIDATES = [
    { ecu: 0x12, did: 'F442', bytes: 2, at: 0, factor: 0.001, min: 5, max: 18 },
    { ecu: 0x12, obd: '42', bytes: 2, at: 0, factor: 0.001, min: 5, max: 18 },
    { ecu: 0x12, did: '5853', bytes: 2, at: 0, factor: 0.001, min: 5, max: 18 },
    { ecu: 0x18, did: 'F442', bytes: 2, at: 0, factor: 0.001, min: 5, max: 18 },
    { ecu: 0x18, obd: '42', bytes: 2, at: 0, factor: 0.001, min: 5, max: 18 },
];

const ETHANOL_CANDIDATES = [
    { ecu: 0x12, obd: '52', bytes: 1, at: 0, factor: 100 / 255, min: 0, max: 100 },
    { ecu: 0x12, did: '550D', bytes: 1, at: 0, factor: 100 / 255, min: 0, max: 100 },
];

class DiagnosticsView {
    constructor(ctx) {
        this.ctx = ctx;
        this.diag = new Diag(ctx.signals, ctx.log);
        this.reader = new DidReader(this.diag, { ecu: 0x12 });
        this.ecus = [];
        this.ccMessages = [];
        this.phase = 'idle';
        this.clearArmed = false;
        this.v12 = null;
        this.soc12 = null;
        this.ethanol = null;
        this.lastPollAt = 0;
        this.polling = false;
        this.statusText = 'Initializing TASU diagnostics...';
    }

    async init() {
        await this.diag.init();
        this.statusText = this.diag.available
            ? 'Press Scan Now to query vehicle ECUs'
            : 'Waiting for TASU diagnostic link...';
        this.diag.on('available', (avail) => {
            if (this.phase === 'idle') {
                this.statusText = avail
                    ? 'Press Scan Now to query vehicle ECUs'
                    : 'Diagnostics unavailable (no TASU connection)';
            }
        });
    }

    initSignals() {
        const self = this;
        const walkCc = (v) => {
            if (!v || typeof v !== 'object') return;
            const arr = Array.isArray(v) ? v : (v.basicList || v.value || []);
            if (Array.isArray(arr)) {
                const list = [];
                for (let i = 0; i < arr.length; i++) {
                    const it = arr[i];
                    if (it && (it.cCIdentifer !== undefined || it.cCIdentifier !== undefined)) {
                        list.push(String(it.cCShortName || it.cCName || ('CC #' + (it.cCIdentifer || it.cCIdentifier))));
                    }
                }
                self.ccMessages = list;
            }
        };
        this.ctx.signals.watch('de.bmw.infotainment.checkcontrol.CheckControlMaster', '1', {
            basicList: walkCc,
        }, this.ctx.log);
        this.ctx.signals.watch('de.bmw.infotainment.vehicle.CDS', '1', {
            statusBattery2: (v) => {
                if (v && typeof v.conditionBatteryChargingCondition === 'number' && v.conditionBatteryChargingCondition >= 0 && v.conditionBatteryChargingCondition <= 100) {
                    self.soc12 = v.conditionBatteryChargingCondition;
                }
            },
        }, this.ctx.log);
    }

    async pollDme(force) {
        if (!this.diag.available || this.polling || this.phase === 'scanning') return;
        const now = Date.now();
        if (!force && now - this.lastPollAt < 3000) return;
        this.lastPollAt = now;
        this.polling = true;
        try {
            const v = await this.reader.value('v12', V12_CANDIDATES);
            if (v !== null) this.v12 = v;
            const eth = await this.reader.value('ethanol', ETHANOL_CANDIDATES);
            if (eth !== null) this.ethanol = eth;
        } catch (e) { /* keep last readings */ }
        this.polling = false;
    }

    async scan(scope) {
        if (this.phase === 'scanning') return;
        this.clearArmed = false;
        if (!this.diag.available) {
            this.ecus = [];
            this.statusText = 'Diagnostics unavailable (no TASU connection)';
            this.phase = 'idle';
            return;
        }
        this.phase = 'scanning';
        this.ecus = [];
        const mask = scope === 'all' ? 0xFF : 0x0C;
        this.statusText = 'Scanning 0xDF (mask 0x' + hex(mask) + ')...';
        try {
            const replies = await this.diag.functional(0x19, [0x02, mask], {
                idleMs: 2500,
                onReply: (_ecu, count) => {
                    this.statusText = 'Scanning 0xDF... ' + count + ' ECUs replied';
                },
            });
            const list = [];
            const keys = Object.keys(replies || {});
            for (let i = 0; i < keys.length; i++) {
                const addr = Number(keys[i]);
                const raw = replies[keys[i]];
                const dtcs = parseDtcReply(raw) || [];
                list.push({ addr, name: ECU[addr] || ('ECU 0x' + hex(addr)), dtcs });
            }
            list.sort((a, b) => b.dtcs.length - a.dtcs.length || a.addr - b.addr);
            this.ecus = list;
            const totalFaults = list.reduce((s, e) => s + e.dtcs.length, 0);
            this.statusText = 'Scanned ' + list.length + ' ECUs · ' + totalFaults + ' faults (0x' + hex(mask) + ')';
        } catch (e) {
            this.statusText = 'Scan error: ' + (e && e.message || e);
        }
        this.phase = 'done';
    }

    async clearAll(scope) {
        if (!this.diag.available) {
            this.statusText = 'Diagnostics unavailable (no TASU connection)';
            return;
        }
        if (!this.clearArmed) {
            this.clearArmed = true;
            this.statusText = 'Press Clear All again to confirm clearing all ECU fault memories';
            return;
        }
        this.clearArmed = false;
        this.statusText = 'Clearing all ECU fault memories (0x14 FF FF FF)...';
        try {
            await this.diag.functional(0x14, [0xFF, 0xFF, 0xFF], { idleMs: 4000 });
        } catch (e) { /* continue to re-scan */ }
        await this.scan(scope);
    }

    draw(cv, t, scope) {
        const bottom = G.pageBottom(cv);
        const p = G.panel(cv, t, 24, G.TOP, 1552, bottom - G.TOP, 'Diagnostics, 12V & Fuel');

        cv.text(this.statusText, 390, G.TOP + 34, 20, t.text);
        G.button(cv, t, 1170, G.TOP + 10, 175, 38, this.phase === 'scanning' ? 'Scanning...' : 'Scan Now', () => this.scan(scope), { accent: true });
        G.button(cv, t, 1360, G.TOP + 10, 190, 38, this.clearArmed ? 'Confirm Clear' : 'Clear All', () => this.clearAll(scope), { color: 'crit', accent: this.clearArmed });

        const stripY = G.TOP + 58;
        const vText = G.isNum(this.v12) ? this.v12.toFixed(2) + ' V' : '-- V';
        const socText = G.isNum(this.soc12) ? ' (' + Math.round(this.soc12) + '% SoC)' : '';
        const eText = G.isNum(this.ethanol) ? Math.round(this.ethanol) + ' %' : '-- %';
        G.panel(cv, t, 48, stripY, 740, 68, '12V Battery');
        cv.text(vText + socText, 768, stripY + 50, 28, G.isNum(this.v12) ? '#38bdf8' : t.dim, { align: 'right', font: 'num' });
        G.panel(cv, t, 812, stripY, 740, 68, 'Ethanol in Fuel');
        cv.text(eText, 1532, stripY + 50, 28, G.isNum(this.ethanol) ? '#2fd27a' : t.dim, { align: 'right', font: 'num' });

        const rows = [];
        for (let i = 0; i < this.ecus.length; i++) {
            const e = this.ecus[i];
            if (!e.dtcs.length) {
                rows.push([e.name, '0x' + hex(e.addr), { text: '0 Faults', color: '#2fd27a' }, 'OK']);
            } else {
                for (let j = 0; j < e.dtcs.length; j++) {
                    const dt = e.dtcs[j];
                    const st = typeof dt.status === 'number' && statusInfo ? statusInfo(dt.status) : null;
                    const stText = st ? st.words.join(', ') : ('0x' + hex(dt.status || 0));
                    rows.push([e.name, '0x' + hex(e.addr), { text: String(dt.code), color: t.warn }, stText]);
                }
            }
        }

        G.table(cv, t, 48, stripY + 80, 1504, [
            { label: 'Control Unit', w: 380 },
            { label: 'Addr', w: 140 },
            { label: 'Fault Code', w: 280 },
            { label: 'Status', w: 704 },
        ], rows.slice(0, 7), { empty: this.diag.available ? 'Press Scan Now to read ECUs' : 'Diagnostics unavailable (no TASU connection)' });

        if (this.ccMessages.length) {
            cv.text('Check Control: ' + this.ccMessages.slice(0, 3).join(' | '), 48, p.y + p.h - 14, 18, t.warn);
        }
    }
}

module.exports = { DiagnosticsView };
