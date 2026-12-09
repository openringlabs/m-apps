'use strict';
/**
 * M Suits v1.0.2 - Custom iDrive 7 app:
 *   1. Sport       - RPM bar, gear number (1-8 / R / N / P), speed, configurable hp / Nm bars, Oil & Coolant
 *   2. Trace (5m)  - Switchable 5-minute scaled graph + 3-day CSV export + last 10 saved
 *   3. Records     - Standing-start 0-60 / 0-100 / 0-120 / 0-140 km/h + personal bests
 *   4. Diagnostics - Standard UDS DTC scan/clear, Check Control, 12V Battery Voltage, Ethanol in Fuel %
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const Car = require('./kit/car');
const { TraceLogger } = require('./trace');
const { RecordsTracker } = require('./records');
const { DiagnosticsView } = require('./diagnostics');

const W = 1600, H = 520;
const PAGES = ['Sport', 'Trace (5m)', 'Records', 'Diagnostics'];

mgu.run({
    async start(ctx) {
        const { ui, settings, log } = ctx;
        let page = 0;
        let recording = settings.get('traceRec') !== false;

        const car = new Car(ctx, ['rpm', 'speed', 'accel', 'temps', 'gear', 'torque'], {
            'de.bmw.infotainment.drivingexcitement.FES': {
                statusVehicleDynamicEngine: (v) => {
                    if (v && typeof v.displaySportEnginePower === 'number' && v.displaySportEnginePower >= 0 && v.displaySportEnginePower <= 100) {
                        car.extraPowerPct = v.displaySportEnginePower;
                    }
                },
            },
        });

        const trace = new TraceLogger(ctx.dataDir);
        const records = new RecordsTracker(ctx.dataDir);
        const diag = new DiagnosticsView(ctx);
        diag.initSignals();
        await diag.init();

        function buildData() {
            const raw = car.data();
            const maxHp = Number(settings.get('maxPower')) || 252;
            const maxTq = Number(settings.get('maxTorque')) || 350;
            let hp = null;
            if (G.isNum(car.extraPowerPct)) {
                hp = (car.extraPowerPct / 100) * maxHp;
            } else if (G.isNum(raw.torque) && G.isNum(raw.rpm)) {
                hp = Math.max(0, (raw.torque * raw.rpm) / 7127);
            }
            let gearLabel = '--';
            if (raw.stage === 'P' || raw.stage === 'R' || raw.stage === 'N') gearLabel = raw.stage;
            else if (G.isNum(raw.gear) && raw.gear > 0) gearLabel = String(raw.gear);
            else if (G.isNum(raw.gearGuess) && raw.gearGuess > 0) gearLabel = String(raw.gearGuess);

            return Object.assign({}, raw, {
                hp,
                gearLabel,
                maxHp,
                maxTq,
            });
        }

        function drawSport(cv, t, d) {
            const red = Number(settings.get('redline')) || 6500;
            const maxRpm = Math.max(7000, red + 500);
            const room = G.pageBottom(cv) - G.BOTTOM;

            G.segBar(cv, t, 24, G.TOP, 1552, 138 + Math.round(room * 0.25), {
                label: 'Engine speed', value: d.rpm, unit: 'rpm', decimals: 0, min: 0, max: maxRpm, step: 500,
                scale: { every: 1000, div: 1000 }, ramp: 'hot', limit: red, marks: [{ value: red, color: 'crit' }],
            });

            const midY = G.TOP + 162 + Math.round(room * 0.25);
            const midH = 204 + Math.round(room * 0.45);
            G.panel(cv, t, 24, midY, 560, midH, 'Gear & Speed');
            cv.text(d.gearLabel, 155, midY + 150, 120, '#38bdf8', { align: 'center', font: 'gear' });
            cv.text(G.fmt(d.speed, 0), 400, midY + 138, 90, t.text, { align: 'center', font: 'num' });
            cv.text(settings.get('speedUnit') === 'mph' ? 'mph' : 'km/h', 400, midY + 174, 22, t.dim, { align: 'center' });

            G.panel(cv, t, 608, midY, 968, midH, `Power & Torque (${d.maxHp} hp / ${d.maxTq} Nm)`);
            G.bar(cv, t, 632, midY + 48, 920, 68, { label: 'Power', value: d.hp, unit: 'hp', max: d.maxHp, ramp: 'hot' });
            G.bar(cv, t, 632, midY + 126, 920, 68, { label: 'Torque', value: d.torque, unit: 'Nm', max: d.maxTq, ramp: 'hot' });

            const footY = midY + midH + 14;
            const footH = G.pageBottom(cv) - footY;
            const items = [
                ['ENGINE OIL', G.fmt(d.oil, 0) + ' °C'],
                ['COOLANT', G.fmt(d.coolant, 0) + ' °C'],
            ];
            for (let i = 0; i < items.length; i++) {
                const fx = 24 + i * 788;
                G.panel(cv, t, fx, footY, 764, footH, items[i][0]);
                cv.text(items[i][1], fx + 740, footY + Math.round(footH * 0.72), 34, t.text, { align: 'right', font: 'num' });
            }
        }

        async function render() {
            const now = Date.now();
            const t = ctx.theme();
            const d = buildData();
            trace.feed(now, d, recording);
            records.feed(now, d, Number(settings.get('slopeLimit')) || 0);
            records.idle(now);
            if (page === 3) diag.pollDme(false);

            const cv = ctx.canvas(W, H).clear(t.bg);
            const scope = settings.get('dtcScope') === 'all' ? 'all' : 'active';
            if (page === 0) drawSport(cv, t, d);
            else if (page === 1) {
                trace.draw(cv, t, d, {
                    recording,
                    maxHp: d.maxHp,
                    maxTq: d.maxTq,
                    maxRpm: Math.max(7000, (Number(settings.get('redline')) || 6500) + 500),
                    maxSpd: 260,
                    onExport: () => { trace.toggleExport(); },
                    onSave: () => { trace.saveCurrent(); },
                    onCycleSaved: () => { trace.cycleView(); },
                    onToggleRec: () => { recording = !recording; },
                });
            } else if (page === 2) {
                records.draw(cv, t);
            } else if (page === 3) {
                diag.draw(cv, t, scope);
            }

            const badges = [];
            if (d.demo) badges.push({ text: 'DEMO', color: 'warn' });
            if (recording) badges.push({ text: 'REC 5M', color: 'crit' });
            G.frame(cv, t, PAGES, page, badges);
            await ui.image('MAIN_GFX', cv);
        }

        ui.onClick('BTN_PAGE', () => { page = (page + 1) % PAGES.length; if (page === 3) diag.pollDme(true); return render(); });
        ui.onClick('BTN_PREV', () => { page = (page + PAGES.length - 1) % PAGES.length; if (page === 3) diag.pollDme(true); return render(); });
        ui.onClick('BTN_ACTION', () => {
            if (page === 1) trace.saveCurrent();
            else if (page === 2) records.reset();
            else if (page === 3) diag.scan(settings.get('dtcScope') === 'all' ? 'all' : 'active');
            return render();
        });
        ctx.onTab((i) => { page = i; if (page === 3) diag.pollDme(true); return render(); });
        settings.onChange((k) => {
            if (k === 'traceRec') recording = settings.get('traceRec') !== false;
        });

        ctx.loop('MAIN', 10, render);
        log.info('M Suits v1.0.2 started');
        render().catch((e) => log.warn('render: ' + e));
    },
});
