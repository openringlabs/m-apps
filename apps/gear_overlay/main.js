'use strict';
/**
 * Center Gear Overlay v1.0.4 - Draws a standalone transparent gear indicator in the middle of BMW's standard iDrive 7 cluster.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { Canvas, withAlpha } = require('./kit/canvas');
const { ClusterRender } = require('./cluster_render_client');
const { CLUSTER_W, CLUSTER_H, toPanelCoords, drawGearBadge, ClusterGearOverlay } = require('./overlay');

const W = 1600, H = 520;
const MODE_NAMES = { 1: 'COMFORT', 2: 'SPORT', 3: 'ECO PRO', 4: 'ADAPTIVE', 5: 'SPORT+', 6: 'ECO+',
    COMFORT: 'COMFORT', SPORT: 'SPORT', ECO_PRO: 'ECO PRO', ADAPTIVE: 'ADAPTIVE' };

function createOverlayService(ctx) {
    const { settings, log } = ctx;
    let gearboxMode = '';
    let driveMode = '';
    let panicActive = false;

    const overlay = new ClusterGearOverlay({ ClusterRender, Canvas, withAlpha, log });

    const car = new Car(ctx, ['rpm', 'speed', 'gear', 'condition'], {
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
                const raw = v.statusFESVehicleDynamicSwitchHMI;
                if (MODE_NAMES[raw]) driveMode = MODE_NAMES[raw];
            },
        },
        'de.bmw.infotainment.misc.MDrive': {
            dataDisplayGearbox: (v) => {
                if (!v) return;
                const s = String(v.statusDisplayGearboxProgram || v.gearboxProgram || '');
                if (/^M/i.test(s) || s === '2') gearboxMode = 'M';
                else if (/^S/i.test(s) || s === '1') gearboxMode = 'S';
                else gearboxMode = '';
            },
        },
    });

    ctx.onPanic((on) => {
        panicActive = on;
        overlay.setPanic(on);
    });

    function currentCfg() {
        return {
            overlayEnabled: settings.get('overlayEnabled') !== false,
            target: settings.get('target') || 'panel',
            layerClass: settings.get('layerClass') || 'overlay',
            offsetX: settings.get('offsetX') === undefined ? 0 : (Number(settings.get('offsetX')) || 0),
            offsetY: settings.get('offsetY') === undefined ? -170 : Number(settings.get('offsetY')),
            scalePct: settings.get('scalePct') || '100',
            bgStyle: settings.get('bgStyle') || 'none',
            showWhen: settings.get('showWhen') || 'all',
            colorScheme: settings.get('colorScheme') || 'white',
            redline: Number(settings.get('redline')) || 6500,
            showSub: settings.get('showSub') === true,
        };
    }

    function tickOverlay() {
        const d = Object.assign({}, car.data(), { gearboxMode, driveMode });
        if (d.condition !== undefined) overlay.feedCondition(d.condition, d.conditionKnown);
        const cfg = currentCfg();
        const res = overlay.update(d, cfg);
        return { d, cfg, res };
    }

    const bgTimer = setInterval(tickOverlay, 100);
    if (bgTimer.unref) bgTimer.unref();
    settings.onChange(() => { tickOverlay(); });
    process.on('exit', () => { overlay.stop(); });
    tickOverlay();

    return {
        overlay,
        currentCfg,
        tickOverlay,
        isPanic: () => panicActive,
    };
}

mgu.run({
    async background(ctx) {
        const svc = createOverlayService(ctx);
        ctx.log.info('Center Gear Overlay v1.1.2 background active');
        return svc;
    },
    async start(ctx) {
        const { ui, settings, log } = ctx;
        const svc = ctx.background || createOverlayService(ctx);
        const { overlay, tickOverlay } = svc;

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
            const next = opts[(idx + 1) % opts.length];
            settings.set(key, next);
            log.info('UI setting ' + key + ' -> ' + next);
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

            // Left: scaled 1920x720 cluster wireframe showing exact overlay position
            G.panel(cv, t, 24, top, 780, panelH, 'Cluster Preview (1920x720 Standard)');
            const sc = 0.375; // 1920 * 0.375 = 720 px wide, 720 * 0.375 = 270 px tall
            const px = 54, py = top + 56;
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
            cv.line(cx - 14, cy, cx + 14, cy, 1, withAlpha('#ffffff', 0.2));
            cv.line(cx, cy - 14, cx, cy + 14, 1, withAlpha('#ffffff', 0.2));

            // Render actual gear badge inside preview using a cached Recorder layer
            const panelRect = toPanelCoords(res.rect, cfg.target);
            const bw = Math.max(32, Math.round(panelRect.w * sc));
            const bh = Math.max(32, Math.round(panelRect.h * sc));
            const bx = px + Math.round(panelRect.x * sc);
            const by = py + Math.round(panelRect.y * sc);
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
            cv.text('Target ' + cfg.target + ': x=' + res.rect.x + ' y=' + res.rect.y + ' (' + res.rect.w + 'x' + res.rect.h + ')',
                px, py + ph + 28, 19, t.dim);

            // Quick position/style buttons under preview
            const byRow = py + ph + 46;
            if (cv.own) {
                G.button(cv, t, px, byRow, 165, 44, cfg.overlayEnabled ? 'Overlay: ON' : 'Overlay: OFF', () => {
                    settings.set('overlayEnabled', !cfg.overlayEnabled);
                    tickOverlay();
                    render().catch(() => {});
                }, { primary: cfg.overlayEnabled, color: cfg.overlayEnabled ? '#22c55e' : t.warn });
                G.button(cv, t, px + 175, byRow, 80, 44, 'X -', () => nudge('offsetX', -20, X_STEPS), { key: 'xdec' });
                G.button(cv, t, px + 263, byRow, 80, 44, 'X +', () => nudge('offsetX', 20, X_STEPS), { key: 'xinc' });
                G.button(cv, t, px + 353, byRow, 80, 44, 'Y -', () => nudge('offsetY', -20, Y_STEPS), { key: 'ydec' });
                G.button(cv, t, px + 441, byRow, 80, 44, 'Y +', () => nudge('offsetY', 20, Y_STEPS), { key: 'yinc' });
                G.button(cv, t, px + 531, byRow, 189, 44, 'BG: ' + cfg.bgStyle.toUpperCase(), () => cycle('bgStyle', ['none', 'pill', 'ring']));
            } else {
                cv.text('Use Toggle Overlay / Settings buttons to adjust', px, byRow + 28, 19, t.dim);
            }

            // Right: Live diagnostics
            G.panel(cv, t, 824, top, 752, panelH, 'Live Cluster Diagnostics');
            const st = overlay.status;
            const rows = [
                ['cluster-render', st.conn, st.conn.indexOf('ready') === 0 ? '#22c55e' : t.warn],
                ['Target [' + st.target + ']', st.targetState + (st.holder && st.holder !== '-' ? ' (' + st.holder + ')' : ''), t.text],
                ['Layer state', st.layerState + ' [' + cfg.target + '/' + cfg.layerClass + ']', t.text],
                ['Guard / state', st.guard, t.text],
                ['Gear signal', res.disp.label + (res.disp.sub ? ' (' + res.disp.sub + ')' : '') + (d.demo ? ' [DEMO]' : ''), t.accent],
                ['Last note', st.reason || 'OK (waiting for MGU cluster-render)', st.reason ? t.warn : t.dim],
            ];
            let ry = top + 72;
            for (let i = 0; i < rows.length; i++) {
                cv.text(rows[i][0], 848, ry, 20, t.dim);
                cv.text(rows[i][1], 1030, ry, 20, rows[i][2]);
                ry += 44;
            }
            if (cv.own) {
                const r2 = top + panelH - 58;
                G.button(cv, t, 848, r2, 174, 44, 'Target: ' + cfg.target, () => cycle('target', ['panel', 'map']),
                    { primary: cfg.target === 'map', color: '#38bdf8' });
                G.button(cv, t, 1032, r2, 176, 44, 'Class: ' + cfg.layerClass, () => cycle('layerClass', ['overlay', 'content']));
                G.button(cv, t, 1218, r2, 152, 44, 'Size: ' + cfg.scalePct + '%', () => cycle('scalePct', ['75', '100', '125', '150']));
                G.button(cv, t, 1380, r2, 172, 44, 'Colour: ' + cfg.colorScheme, () => cycle('colorScheme', ['white', 'bmw_blue', 'm_red', 'amber']));
            }

            const badges = [];
            if (d.demo) badges.push({ text: 'DEMO', color: 'warn' });
            if (svc.isPanic()) badges.push({ text: 'PANIC', color: 'crit' });
            badges.push({ text: cfg.overlayEnabled ? 'OVERLAY ON' : 'OFF', color: cfg.overlayEnabled ? 'ok' : 'dim' });
            G.frame(cv, t, ['Cluster Gear Overlay'], 0, badges);
            await ui.image('MAIN_GFX', cv);
        }

        ui.onClick('BTN_ACTION', () => {
            settings.set('overlayEnabled', settings.get('overlayEnabled') === false);
            tickOverlay();
            return render();
        });

        ctx.loop('MAIN', 10, render);
        log.info('Center Gear Overlay v1.1.2 screen started');
        render().catch((e) => log.warn('render: ' + e));
    },
});
