'use strict';
/**
 * overlay.js - Standalone transparent center gear overlay + optional right-hand BC card
 * for cluster-render (1920x720 panel). Pure Node 8 compatible.
 */
const { computeBCRect, buildBCCardModel, renderBCCardCanvas } = require('./bc');

const CLUSTER_W = 1920;
const CLUSTER_H = 720;
const CENTER_X = 960;
const CENTER_Y = 360;
const DEFAULT_OFFSET_Y = -170;
const BASE_SIZE = 140;
const SOCKET_PATH = '/dev/shm/cluster-render/render.sock';

const PALETTES = {
    white: { fg: '#ffffff', sub: '#e2e8f0', border: '#e2e8f0' },
    bmw_blue: { fg: '#38bdf8', sub: '#cbd5e1', border: '#38bdf8' },
    m_red: { fg: '#f43f5e', sub: '#fda4af', border: '#e11d48' },
    amber: { fg: '#fb923c', sub: '#fed7aa', border: '#f97316' },
};

function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

function isNum(v) {
    return typeof v === 'number' && isFinite(v);
}

/**
 * Compute overlay bounding box on the 1920x720 cluster panel.
 */
function computeRect(cfg) {
    const pct = clamp(Number(cfg.scalePct) || 100, 50, 200);
    const size = Math.round((BASE_SIZE * pct) / 100);
    const ox = cfg.offsetX === undefined ? 0 : (Number(cfg.offsetX) || 0);
    const oy = cfg.offsetY === undefined ? DEFAULT_OFFSET_Y : (Number(cfg.offsetY) || 0);
    const x = clamp(Math.round(CENTER_X + ox - size / 2), 0, CLUSTER_W - size);
    const y = clamp(Math.round(CENTER_Y + oy - size / 2), 0, CLUSTER_H - size);
    return { x, y, w: size, h: size };
}

/**
 * Derive primary gear label and secondary stage/mode tag from Car data + extra signals.
 */
function formatGearDisplay(data, cfg) {
    const showWhen = cfg.showWhen || 'all';
    const stage = data.stage || '';
    const speed = isNum(data.speed) ? data.speed : 0;
    const gear = isNum(data.gear) ? data.gear : null;
    const gearboxMode = data.gearboxMode || '';
    const driveMode = data.driveMode || '';

    let label = '--';
    if (stage === 'P' || stage === 'R' || stage === 'N') {
        label = stage;
    } else if (gear !== null && gear > 0) {
        label = String(gear);
    } else if (gear === -1) {
        label = 'R';
    } else if (stage === 'D') {
        label = 'D';
    }

    let sub = '';
    if (cfg.showSub === true) {
        if (stage === 'P') sub = 'PARK';
        else if (stage === 'R') sub = 'REV';
        else if (stage === 'N') sub = 'NEUTRAL';
        else if (gearboxMode === 'M' || gearboxMode === 'S') sub = gearboxMode + (gear && gear > 0 ? String(gear) : '');
        else if (driveMode) sub = driveMode.toUpperCase();
        else if (stage === 'D') sub = data.gearGuessed ? 'EST' : 'DRIVE';
        else if (data.demo) sub = 'DEMO';
    }

    let visible = true;
    if (showWhen === 'moving' && speed <= 2 && !data.demo) visible = false;
    else if (showWhen === 'drive' && (stage === 'P' || stage === 'N') && !data.demo) visible = false;

    const redline = Number(cfg.redline) || 6500;
    const hot = isNum(data.rpm) && data.rpm >= redline;
    const shiftWarn = isNum(data.rpm) && data.rpm >= redline - 400;

    return { label, sub, visible, hot, shiftWarn };
}

function drawGearBadge(cv, withAlpha, w, h, disp, cfg) {
    if (!disp || !disp.visible) return;

    const pal = PALETTES[cfg.colorScheme] || PALETTES.white;
    const fg = disp.hot ? '#ef4444' : disp.shiftWarn ? '#f59e0b' : pal.fg;
    const subCol = disp.hot ? '#fecaca' : pal.sub;
    const bgStyle = cfg.bgStyle || 'none';
    const pad = Math.max(4, Math.round(w * 0.04));
    const bw = w - pad * 2;
    const bh = h - pad * 2;
    const rad = Math.round(bw * 0.2);

    if (bgStyle === 'pill') {
        cv.roundRect(pad, pad, bw, bh, rad, [8, 12, 20, 175]);
        cv.strokeRoundRect(pad, pad, bw, bh, rad, Math.max(2, Math.round(w * 0.015)),
            withAlpha(disp.hot ? '#ef4444' : pal.border, 0.45));
    } else if (bgStyle === 'ring') {
        cv.roundRect(pad, pad, bw, bh, rad, [6, 10, 16, 95]);
        cv.strokeRoundRect(pad, pad, bw, bh, rad, Math.max(3, Math.round(w * 0.025)),
            withAlpha(disp.hot ? '#ef4444' : pal.border, 0.85));
    }

    const hasSub = !!disp.sub;
    const gearSize = Math.round(w * (hasSub ? 0.54 : 0.62));
    const gearY = Math.round(h * (hasSub ? 0.60 : 0.70));
    // Subtle dark drop shadow behind text so "Transparent only" stays legible over bright backgrounds
    if (bgStyle === 'none') {
        cv.text(disp.label, Math.round(w / 2) + 2, gearY + 2, gearSize, [0, 0, 0, 200], { align: 'center', font: 'gear' });
    }
    cv.text(disp.label, Math.round(w / 2), gearY, gearSize, fg, { align: 'center', font: 'gear' });

    if (hasSub) {
        const subSize = Math.max(13, Math.round(w * 0.13));
        const subY = Math.round(h * 0.85);
        if (bgStyle === 'none') {
            cv.text(disp.sub, Math.round(w / 2) + 1, subY + 1, subSize, [0, 0, 0, 200], { align: 'center', font: 'bold', spacing: 1 });
        }
        cv.text(disp.sub, Math.round(w / 2), subY, subSize, subCol, { align: 'center', font: 'bold', spacing: 1 });
    }
}

/**
 * Render the gear badge into a Canvas (used for cluster RGBA upload).
 */
function renderGearCanvas(Canvas, withAlpha, w, h, disp, cfg) {
    const cv = new Canvas(w, h);
    cv.clear([0, 0, 0, 0]);
    drawGearBadge(cv, withAlpha, w, h, disp, cfg);
    return cv;
}

class ClusterGearOverlay {
    constructor(opts) {
        this.ClusterRender = opts.ClusterRender;
        this.Canvas = opts.Canvas;
        this.withAlpha = opts.withAlpha;
        this.log = opts.log;
        this.socketPath = opts.socketPath || SOCKET_PATH;
        this.cr = null;
        this.layerRef = 0;
        this.layerSpecKey = '';
        this.lastDrawKey = '';
        this.bcLayerRef = 0;
        this.bcLayerSpecKey = '';
        this.lastBcDrawKey = '';
        this.stoppedByPanic = false;
        this.seenCondition = false;
        this.lastCondition = undefined;
        this.conditionKnown = true;
        this.status = {
            conn: 'disconnected',
            targetState: '-',
            holder: '-',
            layerState: '-',
            bcLayerState: '-',
            bcCard: '-',
            reason: '',
            rect: computeRect({}),
            bcRect: computeBCRect({}),
            guard: 'active',
        };
    }

    feedCondition(cond, condKnown) {
        this.seenCondition = true;
        this.lastCondition = cond;
        this.conditionKnown = condKnown !== false;
        if (this.shouldDrop()) {
            this.status.guard = 'dropped (cond=' + this.lastCondition + ')';
            this._dropLayer();
        } else if (this.shouldHold()) {
            this.status.guard = 'hold (cond=' + (this.conditionKnown ? this.lastCondition : 'unknown') + ')';
        } else {
            this.status.guard = 'allowed (cond=' + this.lastCondition + ')';
        }
    }

    shouldDrop() {
        return this.seenCondition && isNum(this.lastCondition) && (this.lastCondition <= 5 || this.lastCondition === 12);
    }

    shouldHold() {
        if (!this.seenCondition) return false;
        if (!this.conditionKnown) return true;
        return isNum(this.lastCondition) && (this.lastCondition <= 5 || this.lastCondition === 8 || this.lastCondition === 12);
    }

    setPanic(on) {
        this.stoppedByPanic = !!on;
        if (on) {
            this.status.guard = 'panic stop';
            this._dropLayer();
        }
    }

    _ensureClient() {
        if (this.cr) return;
        const cr = new this.ClusterRender('gear_overlay', this.socketPath);
        this.cr = cr;
        this.status.conn = 'connecting';
        cr.on('ready', () => {
            this.status.conn = 'ready (' + (cr.backend || 'cr') + ')';
            this.status.reason = '';
            this.lastDrawKey = '';
            this.lastBcDrawKey = '';
            this.log.info('cluster-render ready: backend=' + cr.backend + ' targets=' + cr.targets);
        });
        cr.on('disconnected', () => {
            this.status.conn = 'reconnecting';
            this.status.layerState = '-';
            this.status.bcLayerState = '-';
        });
        cr.on('target', (target, state, holder, reason) => {
            if (target === 'panel') {
                this.status.targetState = state || '-';
                this.status.holder = holder || '-';
                if (reason) this.status.reason = reason;
            }
        });
        cr.on('layer', (ref, state, reason) => {
            if (ref === this.layerRef) {
                this.status.layerState = state || '-';
                if (reason) this.status.reason = reason;
            } else if (ref === this.bcLayerRef) {
                this.status.bcLayerState = state || '-';
                if (reason) this.status.reason = reason;
            }
        });
        cr.on('refused', (op, ref, reason) => {
            this.status.reason = op + ': ' + (reason || 'refused');
            this.log.warn('cluster-render refused: ' + this.status.reason);
        });
        cr.connect();
    }

    _dropGearLayer() {
        if (this.cr && this.layerRef) {
            try { this.cr.drop(this.layerRef); } catch (e) {}
            this.layerRef = 0;
            this.layerSpecKey = '';
            this.lastDrawKey = '';
            this.status.layerState = 'dropped';
        }
    }

    _dropBcLayer(stateText) {
        if (this.cr && this.bcLayerRef) {
            try { this.cr.drop(this.bcLayerRef); } catch (e) {}
            this.bcLayerRef = 0;
            this.bcLayerSpecKey = '';
            this.lastBcDrawKey = '';
        }
        this.status.bcLayerState = stateText || 'dropped';
    }

    _dropLayer() {
        this._dropGearLayer();
        this._dropBcLayer('dropped');
    }

    _syncImageLayer(state, rect, klass, z, drawKey, renderFn, logTag) {
        const specKey = [rect.x, rect.y, rect.w, rect.h, klass, z].join(':');
        if (specKey !== state.specKey) {
            if (this.cr && state.ref) {
                try { this.cr.drop(state.ref); } catch (e) {}
            }
            state.ref = this.cr.image({
                target: 'panel',
                klass,
                z,
                x: rect.x,
                y: rect.y,
                w: rect.w,
                h: rect.h,
                iw: rect.w,
                ih: rect.h,
                visible: true,
            });
            state.specKey = specKey;
            state.drawKey = '';
            this.log.info(logTag + ' #' + state.ref + ' ' + klass + ' z=' + z + ' at ' + rect.x + ',' + rect.y + ' ' + rect.w + 'x' + rect.h);
        }
        const fullKey = specKey + '|' + drawKey;
        if (fullKey !== state.drawKey && state.ref) {
            state.drawKey = fullKey;
            const cv = renderFn();
            this.cr.set(state.ref, { visible: true });
            this.cr.pixels(state.ref, null, Buffer.from(cv.d));
        }
    }

    update(data, cfg, sigState, nowMs) {
        const rect = computeRect(cfg);
        const bcRect = computeBCRect(cfg);
        const disp = formatGearDisplay(data, cfg);
        const bcCard = buildBCCardModel(data, sigState, cfg, nowMs);
        this.status.rect = rect;
        this.status.bcRect = bcRect;
        this.status.bcCard = cfg.bcEnabled === false ? 'off' : bcCard.id;

        if (!cfg.overlayEnabled || this.stoppedByPanic || this.shouldDrop()) {
            this._dropLayer();
            if (!cfg.overlayEnabled) {
                this.status.guard = 'disabled';
                if (this.cr) {
                    try { this.cr.close(); } catch (e) {}
                    this.cr = null;
                    this.status.conn = 'off';
                }
            }
            return { rect, disp, bcRect, bcCard };
        }

        this._ensureClient();
        const klass = cfg.layerClass === 'content' ? 'content' : 'overlay';

        if (!disp.visible) {
            if (this.layerRef && this.cr) {
                this.cr.set(this.layerRef, { visible: false });
                this.status.layerState = 'hidden (filter)';
            }
        } else if (!this.shouldHold() || this.layerRef) {
            const gState = { ref: this.layerRef, specKey: this.layerSpecKey, drawKey: this.lastDrawKey };
            const gDrawKey = [disp.label, disp.sub, disp.hot, disp.shiftWarn, cfg.bgStyle, cfg.colorScheme].join('|');
            this._syncImageLayer(gState, rect, klass, 20, gDrawKey,
                () => renderGearCanvas(this.Canvas, this.withAlpha, rect.w, rect.h, disp, cfg), 'overlay layer');
            this.layerRef = gState.ref;
            this.layerSpecKey = gState.specKey;
            this.lastDrawKey = gState.drawKey;
        }

        if (cfg.bcEnabled === false || !bcCard.visible) {
            this._dropBcLayer(cfg.bcEnabled === false ? 'disabled' : 'blank (calm)');
        } else if (!this.shouldHold() || this.bcLayerRef) {
            const bState = { ref: this.bcLayerRef, specKey: this.bcLayerSpecKey, drawKey: this.lastBcDrawKey };
            const bDrawKey = [bcCard.drawSig, cfg.bcStyle || 'borderless'].join('|');
            this._syncImageLayer(bState, bcRect, klass, 19, bDrawKey,
                () => renderBCCardCanvas(this.Canvas, this.withAlpha, bcRect.w, bcRect.h, bcCard, cfg), 'bc layer');
            this.bcLayerRef = bState.ref;
            this.bcLayerSpecKey = bState.specKey;
            this.lastBcDrawKey = bState.drawKey;
        }

        return { rect, disp, bcRect, bcCard };
    }

    stop() {
        this._dropLayer();
        if (this.cr) {
            try { this.cr.close(); } catch (e) {}
            this.cr = null;
        }
    }
}

module.exports = {
    CLUSTER_W,
    CLUSTER_H,
    CENTER_X,
    CENTER_Y,
    computeRect,
    formatGearDisplay,
    drawGearBadge,
    renderGearCanvas,
    ClusterGearOverlay,
};
