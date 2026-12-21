'use strict';
const assert = require('assert');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Canvas, withAlpha } = require('../kit/runtime/canvas');
const { Recorder } = require('../kit/runtime/record');
const G = require('../kit/runtime/gauges');
const {
    computeRect,
    formatGearDisplay,
    drawGearBadge,
    renderGearCanvas,
    ClusterGearOverlay,
} = require('../apps/gear_overlay/overlay');
const {
    toKmPerL,
    enabledCards,
    nextCardId,
    computeBCRect,
    createSignalState,
    buildBCCardModel,
    renderBCCardCanvas,
    BCStalkWatcher,
} = require('../apps/gear_overlay/bc');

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
    const cfg = { overlayEnabled: true, bcEnabled: false, layerClass: 'overlay', offsetX: 0, offsetY: 0, scalePct: '100', bgStyle: 'pill', showWhen: 'all', colorScheme: 'bmw_blue', showSub: true };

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

function testBCCardParsersAndKmPerL() {
    // 10.0 L/100km -> 10.0 km/l
    assert.ok(Math.abs(toKmPerL(100, 'VERBRAUCH_IN_L_S_100KM') - 10.0) < 0.01);
    // 14.5 km/l direct
    assert.ok(Math.abs(toKmPerL(145, 'VERBRAUCH_IN_KM_S_L') - 14.5) < 0.01);
    // 30.0 mpg US -> ~12.75 km/l
    assert.ok(Math.abs(toKmPerL(300, 'VERBRAUCH_IN_MPG_US') - 12.754) < 0.05);
    // 35.0 mpg UK -> ~12.39 km/l
    assert.ok(Math.abs(toKmPerL(350, 'VERBRAUCH_IN_MPG_UK') - 12.39) < 0.05);
    // Invalid raw -> null
    assert.strictEqual(toKmPerL(4095, 1), null);

    const sig = createSignalState();
    sig.feedKombiAverage({
        consumptionAverage1BC1: 80, // 8.0 L/100km -> 12.5 km/l
        consumptionAverage2BC2: 65, // 6.5 L/100km -> 15.38 km/l
        speedAverage1BC1: 520,      // 52.0 km/h
        statusUnitOfMeasurementConsumptionBC: 'VERBRAUCH_IN_L_S_100KM',
        statusUnitOfMeasurementSpeedBC: 'KM_S_H__KM',
    });
    sig.feedKombiTravel({ rideDurationHours: 2, rideDurationMinutes: 5, wayPassed: 112 });
    sig.feedRangeTank({ fluidLevelFuelTank: 45, range: 510 });
    sig.feedExteriorTemp({ temperatureExterior: 128 }); // 128 * 0.5 - 40 = 24 C
    sig.feedMedia('meta', {
        sink: 'FRONT',
        firstLineText: 'Nightcall',
        firstLineType: 'TITLE',
        secondLineText: 'Kavinsky',
        secondLineType: 'ARTIST',
    });
    sig.feedMedia('progress', { sink: 'FRONT', elapsed: 65000, total: 258000, hasProgress: true }, 1000);

    const mMedia = buildBCCardModel({ demo: false }, sig.state, { bcCard: 'media' }, 1000);
    assert.strictEqual(mMedia.visible, true);
    assert.strictEqual(mMedia.trackTitle, 'Nightcall');
    assert.strictEqual(mMedia.artist, 'Kavinsky');
    assert.strictEqual(mMedia.elapsedStr, '1:05');
    assert.strictEqual(mMedia.totalStr, '4:18');

    const mBc1 = buildBCCardModel({ demo: false }, sig.state, { bcCard: 'bc1', speedUnit: 'kmh' });
    assert.strictEqual(mBc1.econStr, '12.5');
    assert.strictEqual(mBc1.speedStr, '52 km/h');
    assert.strictEqual(mBc1.distStr, '112 km');
    assert.strictEqual(mBc1.durStr, '2:05 h');
    assert.strictEqual(mBc1.rangeStr, '510 km');

    const mBc2 = buildBCCardModel({ demo: false }, sig.state, { bcCard: 'bc2', tankLitres: '59', tempUnit: 'C' });
    assert.strictEqual(mBc2.econStr, '15.4');
    assert.strictEqual(mBc2.fuelPct, 76);
    assert.strictEqual(mBc2.extStr, '24°C');

    // Card filtering & cycling
    const deck = enabledCards({ bcShowMedia: true, bcShowBc1: false, bcShowBc2: true, bcShowSport: false, bcShowTrack: true, bcShowBlank: true });
    assert.deepStrictEqual(deck, ['media', 'bc2', 'track', 'blank']);
    assert.strictEqual(nextCardId('media', { bcShowBc1: false }), 'bc2');
    assert.strictEqual(nextCardId('blank', { bcShowBc1: false }), 'media');
}

function testRenderAllBCCardsNoRPMOnTrack() {
    const cards = ['media', 'bc1', 'bc2', 'sport', 'track'];
    const baseData = { demo: true, stage: 'D', gear: 4, speed: 92, rpm: 4100, oil: 98, coolant: 90, gLat: -0.45, gLong: 0.31, torque: 310, gearboxMode: 'S' };
    const rect = computeBCRect({});
    assert.deepStrictEqual(rect, { x: 1485, y: 250, w: 330, h: 220 });

    for (let i = 0; i < cards.length; i++) {
        const id = cards[i];
        const cfg = { bcCard: id, bcStyle: i % 2 === 0 ? 'borderless' : 'glass', maxPower: 252, maxTorque: 350, tankLitres: 59 };
        const model = buildBCCardModel(baseData, null, cfg, 5000);
        if (id === 'track') {
            assert.strictEqual(model.rpm, undefined, 'Dynamics / Track model must not carry Engine RPM');
            assert.ok(model.drawSig.indexOf('4100') < 0, 'Dynamics / Track card must not include Engine RPM');
        }
        const cv = renderBCCardCanvas(Canvas, withAlpha, rect.w, rect.h, model, cfg);
        assert.strictEqual(cv.d.length, rect.w * rect.h * 4);
        let nonZero = 0;
        for (let a = 3; a < cv.d.length; a += 4) {
            if (cv.d[a] > 0) nonZero++;
        }
        assert.ok(nonZero > 400, 'Expected pixels for BC card ' + id);
    }

    const blankModel = buildBCCardModel(baseData, null, { bcCard: 'blank' }, 5000);
    assert.strictEqual(blankModel.visible, false);
}

function testDualLayerBCAndBlankDrop() {
    const calls = { images: [], drops: [], pixels: 0 };
    class MockCR extends EventEmitter {
        constructor() { super(); this.backend = 'id7'; this.targets = 'panel'; this.next = 1; }
        connect() { this.emit('ready'); }
        image(opts) { const r = this.next++; calls.images.push({ ref: r, z: opts.z, x: opts.x, y: opts.y }); return r; }
        set() {}
        pixels() { calls.pixels++; return true; }
        drop(ref) { calls.drops.push(ref); }
        close() {}
    }
    const noopLog = { info() {}, warn() {}, error() {} };
    const ov = new ClusterGearOverlay({ ClusterRender: MockCR, Canvas, withAlpha, log: noopLog });
    const cfg = { overlayEnabled: true, bcEnabled: true, bcCard: 'media', bcStyle: 'borderless', showWhen: 'all' };

    ov.update({ stage: 'D', gear: 2, speed: 30, rpm: 2000, demo: true }, cfg, null, 1000);
    assert.strictEqual(calls.images.length, 2);
    assert.strictEqual(calls.images[0].z, 20);
    assert.strictEqual(calls.images[1].z, 19);

    // Switching BC card to 'blank' drops ONLY the BC layer (ref #2), leaving Gear badge (ref #1)
    ov.update({ stage: 'D', gear: 2, speed: 30, rpm: 2000, demo: true }, Object.assign({}, cfg, { bcCard: 'blank' }), null, 1100);
    assert.deepStrictEqual(calls.drops, [2]);
    assert.strictEqual(ov.layerRef, 1);
    assert.strictEqual(ov.bcLayerRef, 0);

    // Switching back to 'bc1' recreates ONLY the BC layer
    ov.update({ stage: 'D', gear: 2, speed: 30, rpm: 2000, demo: true }, Object.assign({}, cfg, { bcCard: 'bc1' }), null, 1200);
    assert.strictEqual(calls.images.length, 3);
    assert.strictEqual(ov.bcLayerRef, 3);
}

function testBCStalkWatcherFileAndDebounce() {
    const tmpFile = path.join(os.tmpdir(), 'test_mgu_bc_state_' + process.pid + '.json');
    try {
        let advances = [];
        const w = new BCStalkWatcher({
            statePath: tmpFile,
            onAdvance: (src, val) => advances.push({ src, val }),
        });
        fs.writeFileSync(tmpFile, JSON.stringify({ widget: 1, seq: 0, at: 100 }));
        assert.strictEqual(w.pollFile(100), false); // initial snapshot should not trigger cycle
        assert.strictEqual(advances.length, 0);

        fs.writeFileSync(tmpFile, JSON.stringify({ widget: 2, seq: 1, at: 200 }));
        fs.utimesSync(tmpFile, new Date(2000), new Date(2000));
        assert.strictEqual(w.pollFile(600), true);
        assert.strictEqual(advances.length, 1);
        assert.strictEqual(advances[0].src, 'stalk-shm');

        // Direct signal shortly after within 350ms is debounced cleanly
        assert.strictEqual(w.feedDirectWidget(1, 700), false);
        assert.strictEqual(w.feedDirectWidget(3, 800), false);
        // After cooldown direct change fires cleanly
        assert.strictEqual(w.feedDirectWidget(4, 1500), true);
        assert.strictEqual(advances.length, 2);
    } finally {
        try { fs.unlinkSync(tmpFile); } catch (e) {}
    }
}

testComputeRect();
testFormatGearDisplay();
testRenderCanvasPixels();
testOverlayStateMachine();
testRecorderLayerBlit();
testBCCardParsersAndKmPerL();
testRenderAllBCCardsNoRPMOnTrack();
testDualLayerBCAndBlankDrop();
testBCStalkWatcherFileAndDebounce();
console.log('PASS: gear_overlay unit tests (all 9 passed)');
