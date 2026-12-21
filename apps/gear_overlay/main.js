'use strict';
/**
 * Center Gear Overlay v1.1.0 - Draws a standalone transparent gear badge and customizable
 * right-hand BC card deck in BMW's standard iDrive 7 cluster via cluster-render.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { Canvas, withAlpha } = require('./kit/canvas');
const { ClusterRender } = require('./cluster_render_client');
const { CLUSTER_W, CLUSTER_H, drawGearBadge, ClusterGearOverlay } = require('./overlay');
const {
    resolveCardId,
    nextCardId,
    createSignalState,
    drawBCCard,
    BCStalkWatcher,
} = require('./bc');

const W = 1600, H = 520;
const MODE_NAMES = {
    1: 'COMFORT', 2: 'SPORT', 3: 'ECO PRO', 4: 'ADAPTIVE', 5: 'SPORT+', 6: 'ECO+',
    COMFORT: 'COMFORT', SPORT: 'SPORT', ECO_PRO: 'ECO PRO', ADAPTIVE: 'ADAPTIVE',
};

function watchOptional(ctx, iface, instance, handlers, opts) {
    if (!ctx || !ctx.signals || typeof ctx.signals.watch !== 'function') return;
    try {
        ctx.signals.watch(iface, instance, handlers, ctx.log, opts).catch(() => {});
    } catch (e) {
        // Optional SOME/IP watches must not block core gear overlay startup
    }
}

function createOverlayService(ctx) {
    const { settings, log } = ctx;
    let gearboxMode = '';
    let driveMode = '';
    let panicActive = false;
    let onUiRefresh = null;

    const overlay = new ClusterGearOverlay({ ClusterRender, Canvas, withAlpha, log });
    const sig = createSignalState();

    function currentCfg() {
        return {
            overlayEnabled: settings.get('overlayEnabled') !== false,
            layerClass: settings.get('layerClass') || 'overlay',
            offsetX: settings.get('offsetX') === undefined ? 0 : (Number(settings.get('offsetX')) || 0),
            offsetY: settings.get('offsetY') === undefined ? -170 : Number(settings.get('offsetY')),
            scalePct: settings.get('scalePct') || '100',
            bgStyle: settings.get('bgStyle') || 'none',
            showWhen: settings.get('showWhen') || 'all',
            colorScheme: settings.get('colorScheme') || 'white',
            redline: Number(settings.get('redline')) || 6500,
            showSub: settings.get('showSub') === true,
            bcEnabled: settings.get('bcEnabled') !== false,
            bcStyle: settings.get('bcStyle') || 'borderless',
            bcCard: settings.get('bcCard') || 'media',
            bcShowMedia: settings.get('bcShowMedia') !== false,
            bcShowBc1: settings.get('bcShowBc1') !== false,
            bcShowBc2: settings.get('bcShowBc2') !== false,
            bcShowSport: settings.get('bcShowSport') !== false,
            bcShowTrack: settings.get('bcShowTrack') !== false,
            bcShowBlank: settings.get('bcShowBlank') !== false,
            bcOffsetX: settings.get('bcOffsetX') === undefined ? 0 : (Number(settings.get('bcOffsetX')) || 0),
            bcOffsetY: settings.get('bcOffsetY') === undefined ? 0 : (Number(settings.get('bcOffsetY')) || 0),
            maxPower: Number(settings.get('maxPower')) || 252,
            maxTorque: Number(settings.get('maxTorque')) || 350,
            tankLitres: Number(settings.get('tankLitres')) || 59,
            speedUnit: settings.get('speedUnit') || 'kmh',
            tempUnit: settings.get('tempUnit') || 'C',
        };
    }

    function advanceCard(source) {
        const cfg = currentCfg();
        const cur = resolveCardId(cfg);
        const next = nextCardId(cur, cfg);
        settings.set('bcCard', next);
        log.info('BC card -> ' + next + (source ? ' (' + source + ')' : ''));
        tickOverlay();
        if (typeof onUiRefresh === 'function') onUiRefresh();
        return next;
    }

    const bcWatcher = new BCStalkWatcher({
        onAdvance: (source) => advanceCard(source),
    });

    const car = new Car(ctx, ['rpm', 'speed', 'temps', 'accel', 'gear', 'torque', 'condition'], {
        'de.bmw.infotainment.drivingexcitement.FES': {
            statusSwitchDriveDynamicSport2: (v) => {
                if (!v || v.statusSwitchDriveDynamicSport === undefined) return;
                const s = String(v.statusSwitchDriveDynamicSport).toUpperCase();
                if (s.indexOf('SPORT') >= 0) driveMode = 'SPORT';
                else if (s.indexOf('ECO') >= 0) driveMode = 'ECO';
                else if (s.indexOf('COMFORT') >= 0) driveMode = 'COMFORT';
            },
            statusFESVehicleDynamicSwitchHMI: (v) => {
                if (!v) return;
                const raw = v.actualValueModeDrivingExperience !== undefined
                    ? v.actualValueModeDrivingExperience
                    : v.statusFESVehicleDynamicSwitchHMI;
                if (MODE_NAMES[raw]) driveMode = MODE_NAMES[raw];
            },
            statusVehicleDynamicEngine: (v) => sig.feedSportEngine(v),
            statusVehicleDynamicEngineMaxValue: (v) => sig.feedSportEngineMax(v),
        },
        'de.bmw.infotainment.misc.MDrive': {
            dataDisplayGearbox: (v) => {
                if (!v) return;
                const s = String(v.displayProgramGearbox || v.statusDisplayGearboxProgram || v.gearboxProgram || '');
                if (/^M/i.test(s) || s === '2') gearboxMode = 'M';
                else if (/^S/i.test(s) || s === '1') gearboxMode = 'S';
                else gearboxMode = '';
            },
        },
        'de.bmw.infrastructure.EnvironmentalInformation': {
            ExteriorTemperature: (v) => sig.feedExteriorTemp(v),
        },
    });

    // KombiIF benefits from 10 s polling alongside change notifications
    watchOptional(ctx, 'de.bmw.infotainment.KombiIF', '1', {
        statusBordcomputerAverage: (v) => sig.feedKombiAverage(v),
        statusBordcomputerTravelData: (v) => sig.feedKombiTravel(v),
        statusRangeTankStatus: (v) => sig.feedRangeTank(v),
    }, { pollMs: 10000 });

    // Front CID Media State & direct HMIContext IC widget watch (fallback: /dev/shm/mgu-bc-state.json)
    watchOptional(ctx, 'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState', 'HMI_CID', {
        playerMetadata: (v) => sig.feedMedia('meta', v),
        trackProgress: (v) => sig.feedMedia('progress', v),
    });
    watchOptional(ctx, 'de.bmw.infotainment.hmi.hmicontext.HMIContext', 'HMI_CID', {
        currentICWidget: (v) => bcWatcher.feedDirectWidget(v),
    });

    ctx.onPanic((on) => {
        panicActive = on;
        overlay.setPanic(on);
    });

    function tickOverlay() {
        const now = Date.now();
        bcWatcher.pollFile(now);
        const d = Object.assign({}, car.data(), { gearboxMode, driveMode });
        if (d.condition !== undefined) overlay.feedCondition(d.condition, d.conditionKnown);
        const cfg = currentCfg();
        const res = overlay.update(d, cfg, sig.state, now);
        return { d, cfg, res };
    }

    const bgTimer = setInterval(tickOverlay, 100);
    if (bgTimer.unref) bgTimer.unref();
    settings.onChange(() => { tickOverlay(); });
    process.on('exit', () => { overlay.stop(); });
    tickOverlay();

    return {
        overlay,
        bcWatcher,
        currentCfg,
        tickOverlay,
        advanceCard,
        setUiRefresh: (fn) => { onUiRefresh = fn; },
        isPanic: () => panicActive,
    };
}

mgu.run({
    async background(ctx) {
        const svc = createOverlayService(ctx);
        ctx.log.info('Center Gear Overlay v1.1.0 background active');
        return svc;
    },
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const svc = ctx.background || createOverlayService(ctx);
        const { overlay, bcWatcher, tickOverlay, advanceCard } = svc;

        function nudge(key, delta, steps) {
            const cur = Number(settings.get(key)) || 0;
            const next = cur + delta;
            let best = steps[0];
            for (let i = 0; i < steps.length; i++) {
                if (Math.abs(steps[i] - next) < Math.abs(best - next)) best = steps[i];
            }
            settings.set(key, best);
            tickOverlay();
            render().catch(() => {});
        }

        function cycle(key, opts) {
            const cur = String(settings.get(key));
            const idx = opts.indexOf(cur);
            settings.set(key, opts[(idx + 1) % opts.length]);
            tickOverlay();
            render().catch(() => {});
        }

        const X_STEPS = [-300, -240, -180, -120, -80, -40, -20, 0, 20, 40, 80, 120, 180, 240, 300];
        const Y_STEPS = [-260, -240, -220, -200, -190, -170, -150, -120, -80, -40, 0, 40, 80, 120, 160, 200];

        async function render() {
            const { d, cfg, res } = tickOverlay();
            const t = ctx.theme();
            const cv = ctx.canvas(W, H).clear(t.bg);
            const top = G.TOP;
            const bot = G.pageBottom(cv);
            const panelH = bot - top - 8;

            // Left: scaled 1920x720 cluster wireframe showing gear badge + BC card placement
            G.panel(cv, t, 24, top, 780, panelH, 'Cluster Preview (1920x720 Standard)');
            const sc = 0.36; // 1920 * 0.36 = 691 px wide, 720 * 0.36 = 259 px tall
            const px = 68, py = top + 48;
            const pw = Math.round(CLUSTER_W * sc), ph = Math.round(CLUSTER_H * sc);
            cv.roundRect(px, py, pw, ph, 14, '#090d14');
            cv.strokeRoundRect(px, py, pw, ph, 14, 1.5, withAlpha('#ffffff', 0.16));
            // BMW standard gauge circles + central map window [416, 120, 1088, 480]
            cv.arc(px + Math.round(240 * sc), py + Math.round(360 * sc), Math.round(160 * sc), Math.round(170 * sc), 0, 360, withAlpha('#38bdf8', 0.25));
            cv.arc(px + Math.round(1680 * sc), py + Math.round(360 * sc), Math.round(160 * sc), Math.round(170 * sc), 0, 360, withAlpha('#f43f5e', 0.25));
            const wx = px + Math.round(416 * sc), wy = py + Math.round(120 * sc), ww = Math.round(1088 * sc), wh = Math.round(480 * sc);
            cv.strokeRoundRect(wx, wy, ww, wh, 10, 1, withAlpha('#ffffff', 0.12));

            // Center crosshair (960, 360)
            const cx = px + Math.round(960 * sc), cy = py + Math.round(360 * sc);
            cv.line(cx - 12, cy, cx + 12, cy, 1, withAlpha('#ffffff', 0.2));
            cv.line(cx, cy - 12, cx, cy + 12, 1, withAlpha('#ffffff', 0.2));

            // Preview Gear Badge
            const bw = Math.max(30, Math.round(res.rect.w * sc));
            const bh = Math.max(30, Math.round(res.rect.h * sc));
            const bx = px + Math.round(res.rect.x * sc);
            const by = py + Math.round(res.rect.y * sc);
            if (cfg.overlayEnabled && res.disp.visible) {
                const badgeKey = ['gear-badge', bw, bh, res.disp.label, res.disp.sub, cfg.bgStyle, cfg.colorScheme,
                    res.disp.hot ? 1 : 0, res.disp.shiftWarn ? 1 : 0].join('|');
                const badgeLayer = G.layer(badgeKey, bw, bh, (c) => {
                    drawGearBadge(c, withAlpha, bw, bh, res.disp, cfg);
                }, cv.textScale);
                cv.blit(badgeLayer, bx, by);
            } else {
                cv.strokeRoundRect(bx, by, bw, bh, 6, 1.5, withAlpha('#f59e0b', 0.6));
            }

            // Preview Right-Hand BC Card (scaled down inside the preview via Scaled/Layer or direct Canvas)
            const bcx = px + Math.round(res.bcRect.x * sc);
            const bcy = py + Math.round(res.bcRect.y * sc);
            const bcw = Math.round(res.bcRect.w * sc);
            const bch = Math.round(res.bcRect.h * sc);
            if (cfg.overlayEnabled && cfg.bcEnabled && res.bcCard.visible) {
                const fullBcKey = ['bc-card', res.bcCard.drawSig, cfg.bcStyle].join('|');
                const fullLayer = G.layer(fullBcKey, res.bcRect.w, res.bcRect.h, (c) => {
                    drawBCCard(c, withAlpha, res.bcRect.w, res.bcRect.h, res.bcCard, cfg);
                }, 1);
                cv.drawImage(fullLayer.d, fullLayer.w, fullLayer.h, bcx, bcy, bcw, bch);
            } else {
                cv.strokeRoundRect(bcx, bcy, bcw, bch, 6, 1, withAlpha('#94a3b8', 0.4));
            }

            cv.text('Gear: ' + res.rect.x + ',' + res.rect.y + '  |  BC: ' + res.bcRect.x + ',' + res.bcRect.y + ' (' + res.bcCard.id.toUpperCase() + ')',
                px, py + ph + 24, 17, t.dim, { literal: true });

            const byRow = top + panelH - 56;
            if (cv.own) {
                G.button(cv, t, 46, byRow, 134, 44, cfg.overlayEnabled ? 'Overlay: ON' : 'Overlay: OFF', () => {
                    settings.set('overlayEnabled', !cfg.overlayEnabled);
                    tickOverlay();
                    render().catch(() => {});
                }, { primary: cfg.overlayEnabled, color: cfg.overlayEnabled ? '#22c55e' : t.warn });
                G.button(cv, t, 188, byRow, 108, 44, cfg.bcEnabled ? 'BC: ON' : 'BC: OFF', () => {
                    settings.set('bcEnabled', !cfg.bcEnabled);
                    tickOverlay();
                    render().catch(() => {});
                }, { primary: cfg.bcEnabled, color: cfg.bcEnabled ? '#38bdf8' : t.dim });
                G.button(cv, t, 304, byRow, 114, 44, 'Next BC', () => advanceCard('ui'));
                G.button(cv, t, 426, byRow, 56, 44, 'X-', () => nudge('offsetX', -20, X_STEPS), { key: 'xdec' });
                G.button(cv, t, 488, byRow, 56, 44, 'X+', () => nudge('offsetX', 20, X_STEPS), { key: 'xinc' });
                G.button(cv, t, 550, byRow, 56, 44, 'Y-', () => nudge('offsetY', -20, Y_STEPS), { key: 'ydec' });
                G.button(cv, t, 612, byRow, 56, 44, 'Y+', () => nudge('offsetY', 20, Y_STEPS), { key: 'yinc' });
                G.button(cv, t, 676, byRow, 106, 44, 'BG: ' + cfg.bgStyle, () => cycle('bgStyle', ['none', 'pill', 'ring']));
            } else {
                cv.text('Use Toggle Overlay / Next BC Card / Settings hardware buttons', 46, byRow + 28, 18, t.dim);
            }

            // Right: Live diagnostics
            G.panel(cv, t, 824, top, 752, panelH, 'Live Cluster & BC Diagnostics');
            const st = overlay.status;
            const rows = [
                ['cluster-render', st.conn, st.conn.indexOf('ready') === 0 ? '#22c55e' : t.warn],
                ['Panel target', st.targetState + (st.holder && st.holder !== '-' ? ' (' + st.holder + ')' : ''), t.text],
                ['Layers', 'Gear: ' + st.layerState + '  |  BC: ' + st.bcLayerState, t.text],
                ['Guard / state', st.guard, t.text],
                ['Gear signal', res.disp.label + (res.disp.sub ? ' (' + res.disp.sub + ')' : '') + (d.demo ? ' [DEMO]' : ''), t.accent],
                ['BC card', res.bcCard.title + ' · ' + cfg.bcStyle + ' [' + bcWatcher.source + ']', '#38bdf8'],
                ['Last note', st.reason || 'OK', st.reason ? t.warn : t.dim],
            ];
            let ry = top + 64;
            for (let i = 0; i < rows.length; i++) {
                cv.text(rows[i][0], 848, ry, 18, t.dim);
                cv.text(rows[i][1], 1018, ry, 18, rows[i][2], { literal: true });
                ry += 38;
            }
            if (cv.own) {
                const r2 = top + panelH - 56;
                G.button(cv, t, 848, r2, 174, 44, 'Style: ' + cfg.bcStyle, () => cycle('bcStyle', ['borderless', 'glass']));
                G.button(cv, t, 1034, r2, 166, 44, 'Class: ' + cfg.layerClass, () => cycle('layerClass', ['overlay', 'content']));
                G.button(cv, t, 1212, r2, 146, 44, 'Size: ' + cfg.scalePct + '%', () => cycle('scalePct', ['75', '100', '125', '150']));
                G.button(cv, t, 1370, r2, 182, 44, 'Colour: ' + cfg.colorScheme, () => cycle('colorScheme', ['white', 'bmw_blue', 'm_red', 'amber']));
            }

            const badges = [];
            if (d.demo) badges.push({ text: 'DEMO', color: 'warn' });
            if (svc.isPanic()) badges.push({ text: 'PANIC', color: 'crit' });
            badges.push({ text: cfg.bcEnabled ? res.bcCard.id.toUpperCase() : 'BC OFF', color: cfg.bcEnabled ? 'ok' : 'dim' });
            badges.push({ text: cfg.overlayEnabled ? 'OVERLAY ON' : 'OFF', color: cfg.overlayEnabled ? 'ok' : 'dim' });
            G.frame(cv, t, ['Cluster Gear Overlay'], 0, badges);
            await ui.image('MAIN_GFX', cv);
        }

        svc.setUiRefresh(() => { render().catch(() => {}); });

        ui.onClick('BTN_ACTION', () => {
            settings.set('overlayEnabled', settings.get('overlayEnabled') === false);
            tickOverlay();
            return render();
        });
        ui.onClick('BTN_PAGE', () => advanceCard('btn_page') && render());

        ctx.loop('MAIN', 10, render);
        log.info('Center Gear Overlay v1.1.0 screen started');
        render().catch((e) => log.warn('render: ' + e));
    },
});
