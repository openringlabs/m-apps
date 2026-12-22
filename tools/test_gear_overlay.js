'use strict';
const assert = require('assert');
const EventEmitter = require('events');
const { Canvas, withAlpha } = require('../kit/runtime/canvas');
const { Recorder } = require('../kit/runtime/record');
const G = require('../kit/runtime/gauges');
const {
    computeRect,
    toPanelCoords,
    formatGearDisplay,
    drawGearBadge,
    renderGearCanvas,
    ClusterGearOverlay,
} = require('../apps/gear_overlay/overlay');

function testComputeRect() {
    const def = computeRect({});
    assert.deepStrictEqual(def, { x: 890, y: 120, w: 140, h: 140 });

    const scaled = computeRect({ scalePct: '150', offsetX: 40, offsetY: -20 });
    assert.deepStrictEqual(scaled, { x: 895, y: 235, w: 210, h: 210 });

    const clamped = computeRect({ offsetX: 5000, offsetY: -5000, scalePct: '100' });
    assert.deepStrictEqual(clamped, { x: 1780, y: 0, w: 140, h: 140 });
}

function testFormatGearDisplay() {
    const d1 = formatGearDisplay({ stage: 'D', gear: 4, speed: 60, rpm: 2800, gearboxMode: 'S' }, {});
    assert.strictEqual(d1.label, '4');
    assert.strictEqual(d1.sub, '');
    assert.strictEqual(d1.visible, true);
    assert.strictEqual(d1.hot, false);

    const dSub = formatGearDisplay({ stage: 'D', gear: 4, speed: 60, rpm: 2800, gearboxMode: 'S' }, { showSub: true });
    assert.strictEqual(dSub.label, '4');
    assert.strictEqual(dSub.sub, 'S4');

    const park = formatGearDisplay({ stage: 'P', gear: 0, speed: 0, rpm: 650 }, { showWhen: 'drive' });
    assert.strictEqual(park.label, 'P');
    assert.strictEqual(park.visible, false);

    const moving = formatGearDisplay({ stage: 'D', gear: 1, speed: 1, rpm: 900 }, { showWhen: 'moving' });
    assert.strictEqual(moving.visible, false);

    const red = formatGearDisplay({ stage: 'D', gear: 3, speed: 95, rpm: 6600 }, { redline: '6500' });
    assert.strictEqual(red.hot, true);
    assert.strictEqual(red.shiftWarn, true);
}

function testRenderCanvasPixels() {
    const disp = formatGearDisplay({ stage: 'D', gear: 5, speed: 80, rpm: 3200 }, {});
    const cv = renderGearCanvas(Canvas, withAlpha, 140, 140, disp, { colorScheme: 'white', showSub: true });
    assert.strictEqual(cv.d.length, 140 * 140 * 4);
    // Top-left corner and outer edge pixel must remain completely transparent (default bgStyle: 'none')
    assert.strictEqual(cv.d[3], 0);
    assert.strictEqual(cv.d[(10 * 140 + 10) * 4 + 3], 0);
    // Must contain non-transparent rendered pixels in the center
    let nonZeroAlpha = 0;
    for (let i = 3; i < cv.d.length; i += 4) {
        if (cv.d[i] > 0) nonZeroAlpha++;
    }
    assert.ok(nonZeroAlpha > 500, 'Expected gear glyphs to render visible pixels');
}

function testOverlayStateMachine() {
    const calls = { images: [], sets: [], pixels: 0, drops: [], closes: 0 };
    class MockCR extends EventEmitter {
        constructor(app, sock) {
            super();
            this.app = app;
            this.sock = sock;
            this.backend = 'id7';
            this.targets = 'panel';
            this.next = 1;
        }
        connect() { this.emit('ready'); }
        image(opts) { const r = this.next++; calls.images.push({ ref: r, opts }); return r; }
        set(ref, opts) { calls.sets.push({ ref, opts }); }
        pixels() { calls.pixels++; return true; }
        drop(ref) { calls.drops.push(ref); }
        close() { calls.closes++; }
    }

    const noopLog = { info() {}, warn() {}, error() {} };
    const ov = new ClusterGearOverlay({ ClusterRender: MockCR, Canvas, withAlpha, log: noopLog });
    const cfg = { overlayEnabled: true, layerClass: 'overlay', offsetX: 0, offsetY: 0, scalePct: '100', bgStyle: 'pill', showWhen: 'all', colorScheme: 'bmw_blue', showSub: true };

    ov.update({ stage: 'D', gear: 3, speed: 50, rpm: 2400 }, cfg);
    assert.strictEqual(calls.images.length, 1);
    assert.strictEqual(calls.images[0].opts.target, 'panel');
    assert.strictEqual(calls.images[0].opts.klass, 'overlay');
    assert.strictEqual(calls.pixels, 1);

    // Same gear & config should not re-upload pixels
    ov.update({ stage: 'D', gear: 3, speed: 51, rpm: 2450 }, cfg);
    assert.strictEqual(calls.pixels, 1);

    // Changing gear triggers pixel update
    ov.update({ stage: 'D', gear: 4, speed: 62, rpm: 2600 }, cfg);
    assert.strictEqual(calls.pixels, 2);

    // Car switching off (condition 12) drops layer
    ov.feedCondition(12, true);
    assert.strictEqual(calls.drops.length, 1);
    ov.update({ stage: 'P', gear: 0, speed: 0, rpm: 0 }, cfg);
    assert.strictEqual(calls.images.length, 1);

    // Drive-ready (condition 10) recreates layer
    ov.feedCondition(10, true);
    ov.update({ stage: 'D', gear: 1, speed: 10, rpm: 1400 }, cfg);
    assert.strictEqual(calls.images.length, 2);

    // Disabling overlay drops layer and closes socket
    ov.update({ stage: 'D', gear: 1, speed: 10, rpm: 1400 }, Object.assign({}, cfg, { overlayEnabled: false }));
    assert.strictEqual(calls.drops.length, 2);
    assert.strictEqual(calls.closes, 1);
}

function testRecorderLayerBlit() {
    const disp = formatGearDisplay({ stage: 'D', gear: 6, speed: 110, rpm: 3500 }, {});
    const rec = new Recorder(1600, 520, { textScale: 1 });
    const badgeLayer = G.layer('test-gear-6', 52, 52, (c) => {
        drawGearBadge(c, withAlpha, 52, 52, disp, { bgStyle: 'none', colorScheme: 'white' });
    }, rec.textScale);
    rec.blit(badgeLayer, 100, 120);
    assert.ok(rec.layersUsed && rec.layersUsed.has(badgeLayer.layerId), 'Expected Recorder.blit to accept G.layer badge');
}

function testMapTargetAndLogs() {
    const mapRect = computeRect({ target: 'map' });
    assert.deepStrictEqual(mapRect, { x: 474, y: 0, w: 140, h: 140 });
    assert.deepStrictEqual(toPanelCoords(mapRect, 'map'), { x: 890, y: 120, w: 140, h: 140 });

    const mapClamped = computeRect({ target: 'map', offsetX: 5000, offsetY: 5000, scalePct: '100' });
    assert.deepStrictEqual(mapClamped, { x: 948, y: 340, w: 140, h: 140 });

    const calls = { images: [], drops: [] };
    const logs = [];
    class MockCR extends EventEmitter {
        constructor() { super(); this.backend = 'id7'; this.targets = 'panel,map'; this.next = 1; }
        connect() {
            this.emit('ready');
            this.emit('target', 'panel', 'active', 'gear_overlay', '', 0);
            this.emit('target', 'map', 'idle', '-', '', 0);
        }
        image(opts) { const r = this.next++; calls.images.push({ ref: r, opts }); return r; }
        set() {}
        pixels() { return true; }
        drop(ref) { calls.drops.push(ref); }
        close() {}
    }
    const log = {
        info(m) { logs.push('I:' + m); },
        warn(m) { logs.push('W:' + m); },
        error(m) { logs.push('E:' + m); },
    };
    const ov = new ClusterGearOverlay({ ClusterRender: MockCR, Canvas, withAlpha, log });
    ov.update({ stage: 'D', gear: 4, speed: 60, rpm: 2500 }, { overlayEnabled: true, target: 'panel', layerClass: 'overlay' });
    assert.strictEqual(calls.images[0].opts.target, 'panel');

    ov.cr.emit('layer', 1, 'shown', '');
    ov.cr.emit('budget', 120, 4096, 'ok');
    ov.cr.emit('status', 'slot=0x203');

    // Switch live from panel -> map
    ov.update({ stage: 'D', gear: 4, speed: 60, rpm: 2500 }, { overlayEnabled: true, target: 'map', layerClass: 'overlay' });
    assert.deepStrictEqual(calls.drops, [1]);
    assert.strictEqual(calls.images[1].opts.target, 'map');
    assert.strictEqual(calls.images[1].opts.x, 474);
    assert.strictEqual(calls.images[1].opts.y, 0);
    assert.ok(logs.some((l) => l.indexOf('target[map]:') >= 0));
    assert.ok(logs.some((l) => l.indexOf('cluster-render status: slot=0x203') >= 0));
    assert.ok(logs.some((l) => l.indexOf('target=map') >= 0));
}

testComputeRect();
testFormatGearDisplay();
testRenderCanvasPixels();
testOverlayStateMachine();
testRecorderLayerBlit();
testMapTargetAndLogs();
console.log('PASS: gear_overlay unit tests');
