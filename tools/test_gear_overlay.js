'use strict';
const assert = require('assert');
const EventEmitter = require('events');
const { Canvas, withAlpha } = require('../kit/runtime/canvas');
const {
    computeRect,
    formatGearDisplay,
    renderGearCanvas,
    ClusterGearOverlay,
} = require('../apps/gear_overlay/overlay');

function testComputeRect() {
    const def = computeRect({});
    assert.deepStrictEqual(def, { x: 860, y: 260, w: 200, h: 200 });

    const scaled = computeRect({ scalePct: '150', offsetX: 40, offsetY: -20 });
    assert.deepStrictEqual(scaled, { x: 850, y: 190, w: 300, h: 300 });

    const clamped = computeRect({ offsetX: 5000, offsetY: -5000, scalePct: '100' });
    assert.deepStrictEqual(clamped, { x: 1720, y: 0, w: 200, h: 200 });
}

function testFormatGearDisplay() {
    const d1 = formatGearDisplay({ stage: 'D', gear: 4, speed: 60, rpm: 2800, gearboxMode: 'S' }, {});
    assert.strictEqual(d1.label, '4');
    assert.strictEqual(d1.sub, 'S4');
    assert.strictEqual(d1.visible, true);
    assert.strictEqual(d1.hot, false);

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
    const disp = formatGearDisplay({ stage: 'D', gear: 5, speed: 80, rpm: 3200 }, { bgStyle: 'none' });
    const cv = renderGearCanvas(Canvas, withAlpha, 200, 200, disp, { bgStyle: 'none', colorScheme: 'bmw_blue', showSub: true });
    assert.strictEqual(cv.d.length, 200 * 200 * 4);
    // Top-left corner pixel must be completely transparent
    assert.strictEqual(cv.d[3], 0);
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

testComputeRect();
testFormatGearDisplay();
testRenderCanvasPixels();
testOverlayStateMachine();
console.log('PASS: gear_overlay unit tests');
