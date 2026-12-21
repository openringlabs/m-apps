'use strict';
/**
 * bc.js - Right-hand Bordcomputer (BC) card state, SOME/IP parsers, BC stalk watcher,
 * and RGBA vector renderer for Center Gear Overlay.
 *
 * Cards:
 *   media  - Now Playing (HmiMediaState)
 *   bc1    - Trip Computer BC1 (avg economy strictly in km/l, speed, distance, time, range)
 *   bc2    - Range & Economy BC2 (fuel range, tank level %, BC2 economy in km/l, exterior temp)
 *   sport  - M-Sport Vitals (oil temp, coolant temp, live power hp, live torque Nm)
 *   track  - Dynamics / Track (lat/long G, power/torque bars, gearbox mode - NO engine RPM)
 *   blank  - Calm view (drops only the BC layer; center gear badge remains)
 */
const fs = require('fs');

const BC_STATE_PATH = '/dev/shm/mgu-bc-state.json';
const BC_W = 330;
const BC_H = 220;
const BC_DEFAULT_X = 1485;
const BC_DEFAULT_Y = 250;

const CARD_ORDER = ['media', 'bc1', 'bc2', 'sport', 'track', 'blank'];

const CARD_META = {
    media: { id: 'media', title: 'NOW PLAYING', short: 'Media', accent: '#22c55e', toggleKey: 'bcShowMedia' },
    bc1: { id: 'bc1', title: 'TRIP · BC1', short: 'BC1 Trip', accent: '#38bdf8', toggleKey: 'bcShowBc1' },
    bc2: { id: 'bc2', title: 'RANGE · BC2', short: 'BC2 Range', accent: '#f59e0b', toggleKey: 'bcShowBc2' },
    sport: { id: 'sport', title: 'M-SPORT VITALS', short: 'Vitals', accent: '#ef4444', toggleKey: 'bcShowSport' },
    track: { id: 'track', title: 'DYNAMICS · TRACK', short: 'Track', accent: '#a855f7', toggleKey: 'bcShowTrack' },
    blank: { id: 'blank', title: 'CALM VIEW', short: 'Blank', accent: '#94a3b8', toggleKey: 'bcShowBlank' },
};

const MEDIA_TYPES = {
    0: 'NONE', 1: 'TITLE', 2: 'ARTIST', 3: 'ALBUM',
    NONE: 'NONE', TITLE: 'TITLE', ARTIST: 'ARTIST', ALBUM: 'ALBUM',
};

function isNum(x) {
    return typeof x === 'number' && !isNaN(x) && isFinite(x);
}

function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
}

function mediaText(x) {
    return x == null ? '' : String(x).replace(/[\r\n]+/g, ' ').trim();
}

/** Return the ordered list of BC cards enabled in user settings. */
function enabledCards(cfg) {
    const out = [];
    for (let i = 0; i < CARD_ORDER.length; i++) {
        const id = CARD_ORDER[i];
        const key = CARD_META[id].toggleKey;
        if (!cfg || cfg[key] !== false) out.push(id);
    }
    return out.length > 0 ? out : ['media'];
}

/** Resolve active card id, falling back to first enabled card if current is disabled. */
function resolveCardId(cfg) {
    const deck = enabledCards(cfg);
    const wanted = cfg && cfg.bcCard ? String(cfg.bcCard) : deck[0];
    return deck.indexOf(wanted) >= 0 ? wanted : deck[0];
}

/** Return the next enabled card id after curId. */
function nextCardId(curId, cfg) {
    const deck = enabledCards(cfg);
    const idx = deck.indexOf(curId);
    return deck[(idx >= 0 ? idx + 1 : 0) % deck.length];
}

/** Compute exact cluster placement rectangle for the right-hand BC card. */
function computeBCRect(cfg) {
    const ox = Number(cfg && cfg.bcOffsetX) || 0;
    const oy = Number(cfg && cfg.bcOffsetY) || 0;
    return {
        x: clamp(Math.round(BC_DEFAULT_X + ox), 0, 1920 - BC_W),
        y: clamp(Math.round(BC_DEFAULT_Y + oy), 0, 720 - BC_H),
        w: BC_W,
        h: BC_H,
    };
}

/** Convert KombiIF consumption raw*0.1 into km/l strictly. */
function toKmPerL(raw, unit) {
    if (!isNum(raw) || raw <= 0 || raw >= 4095) return null;
    const val = raw * 0.1;
    if (val <= 0) return null;
    if (unit === 4 || unit === 'VERBRAUCH_IN_KM_S_L') return val;
    if (unit === 2 || unit === 'VERBRAUCH_IN_MPG_UK') return val * 0.354006;
    if (unit === 3 || unit === 'VERBRAUCH_IN_MPG_US') return val * 0.425144;
    // VERBRAUCH_IN_L_S_100KM (1) or default metric
    return 100 / val;
}

/** Convert KombiIF speed raw*0.1 into km/h regardless of car's BC unit setting. */
function bcSpeedToKmh(raw, unit) {
    if (!isNum(raw) || raw < 0 || raw >= 4095) return null;
    const val = raw * 0.1;
    if (unit === 2 || unit === 'MPH__MLS') return val * 1.609344;
    return val;
}

/** Stateful holder for supplementary SOME/IP signals not tracked inside Car core. */
function createSignalState() {
    const st = {
        avgCons1KmL: null,
        avgSpeed1Kmh: null,
        avgCons2KmL: null,
        avgSpeed2Kmh: null,
        tripHours: null,
        tripMins: null,
        tripDistKm: null,
        fuelL: null,
        rangeKm: null,
        extTempC: null,
        sportPowerPct: null,
        sportTorquePct: null,
        maxPowerRaw: null,
        maxTorqueRaw: null,
        media: { title: '', artist: '', album: '', elapsed: 0, total: 0, at: 0, moved: 0 },
    };

    return {
        state: st,
        feedKombiAverage(v) {
            if (!v || typeof v !== 'object') return;
            const cUnit = v.statusUnitOfMeasurementConsumptionBC;
            const sUnit = v.statusUnitOfMeasurementSpeedBC;
            if (isNum(v.consumptionAverage1BC1) && v.consumptionAverage1BC1 !== 65535) {
                const c1 = toKmPerL(v.consumptionAverage1BC1, cUnit);
                if (c1 !== null) st.avgCons1KmL = c1;
            }
            if (isNum(v.consumptionAverage2BC2) && v.consumptionAverage2BC2 !== 65535) {
                const c2 = toKmPerL(v.consumptionAverage2BC2, cUnit);
                if (c2 !== null) st.avgCons2KmL = c2;
            }
            if (isNum(v.speedAverage1BC1) && v.speedAverage1BC1 !== 65535) {
                const s1 = bcSpeedToKmh(v.speedAverage1BC1, sUnit);
                if (s1 !== null) st.avgSpeed1Kmh = s1;
            }
            if (isNum(v.speedAverage2BC2) && v.speedAverage2BC2 !== 65535) {
                const s2 = bcSpeedToKmh(v.speedAverage2BC2, sUnit);
                if (s2 !== null) st.avgSpeed2Kmh = s2;
            }
        },
        feedKombiTravel(v) {
            if (!v || typeof v !== 'object') return;
            if (isNum(v.rideDurationHours) && isNum(v.rideDurationMinutes) &&
                v.rideDurationHours >= 0 && v.rideDurationHours < 65535 &&
                v.rideDurationMinutes >= 0 && v.rideDurationMinutes < 60) {
                st.tripHours = v.rideDurationHours;
                st.tripMins = v.rideDurationMinutes;
            }
            if (isNum(v.wayPassed) && v.wayPassed >= 0 && v.wayPassed < 65535) {
                st.tripDistKm = v.wayPassed;
            }
        },
        feedRangeTank(v) {
            if (!v || typeof v !== 'object') return;
            if (isNum(v.fluidLevelFuelTank) && v.fluidLevelFuelTank >= 0 && v.fluidLevelFuelTank < 255) {
                st.fuelL = v.fluidLevelFuelTank;
            }
            if (isNum(v.range) && v.range >= 0 && v.range < 4095) {
                st.rangeKm = v.range;
            }
        },
        feedExteriorTemp(v) {
            if (!v || typeof v !== 'object') return;
            const raw = v.temperatureExterior;
            if (isNum(raw) && raw !== 255) {
                st.extTempC = raw * 0.5 - 40;
            }
        },
        feedSportEngine(v) {
            if (!v || typeof v !== 'object') return;
            if (isNum(v.displaySportEnginePower) && v.displaySportEnginePower >= 0 && v.displaySportEnginePower <= 150) {
                st.sportPowerPct = v.displaySportEnginePower;
            }
            if (isNum(v.displaySportEngineTorque) && v.displaySportEngineTorque >= 0 && v.displaySportEngineTorque <= 150) {
                st.sportTorquePct = v.displaySportEngineTorque;
            }
        },
        feedSportEngineMax(v) {
            if (!v || typeof v !== 'object') return;
            if (isNum(v.displayMaximumValuePower) && v.displayMaximumValuePower > 0 && v.displayMaximumValuePower < 65535) {
                st.maxPowerRaw = v.displayMaximumValuePower;
            }
            if (isNum(v.displayMaximumValueTorque) && v.displayMaximumValueTorque > 0 && v.displayMaximumValueTorque < 65535) {
                st.maxTorqueRaw = v.displayMaximumValueTorque;
            }
        },
        feedMedia(kind, v, nowMs) {
            if (!v || typeof v !== 'object') return;
            if (v.sink !== undefined && v.sink !== 0 && v.sink !== 'FRONT') return;
            const m = st.media;
            const now = nowMs || Date.now();
            if (kind === 'meta') {
                const lines = [
                    [mediaText(v.firstLineText), MEDIA_TYPES[v.firstLineType] || String(v.firstLineType || '').toUpperCase()],
                    [mediaText(v.secondLineText), MEDIA_TYPES[v.secondLineType] || String(v.secondLineType || '').toUpperCase()],
                ];
                let title = '', artist = '', album = '';
                for (let i = 0; i < lines.length; i++) {
                    const txt = lines[i][0], ty = lines[i][1];
                    if (!txt) continue;
                    if (ty === 'TITLE' && !title) title = txt;
                    else if (ty === 'ARTIST' && !artist) artist = txt;
                    else if (ty === 'ALBUM' && !album) album = txt;
                }
                if (!title) {
                    for (let i = 0; i < lines.length; i++) {
                        if (lines[i][0] && lines[i][1] !== 'ARTIST' && lines[i][0] !== artist) { title = lines[i][0]; break; }
                    }
                }
                if (!artist) {
                    for (let i = 0; i < lines.length; i++) {
                        if (lines[i][0] && lines[i][0] !== title) { artist = lines[i][0]; break; }
                    }
                }
                if (!title && v.threeRowText) {
                    const rows = String(v.threeRowText).split(/[\r\n]+/).map(mediaText).filter(Boolean);
                    title = rows[0] || '';
                    artist = rows[1] || '';
                    album = rows[2] || '';
                }
                if (title !== m.title || artist !== m.artist) {
                    m.elapsed = 0;
                    m.total = 0;
                    m.moved = 0;
                }
                m.title = title;
                m.artist = artist;
                m.album = album;
            } else {
                const e = Number(v.elapsed), tot = Number(v.total);
                if (!isFinite(e) || !isFinite(tot) || tot <= 0 || v.hasProgress === false) {
                    m.total = 0;
                    return;
                }
                const div = tot > 10800 ? 1000 : 1;
                const nextElapsed = e / div;
                if (nextElapsed !== m.elapsed) m.moved = now;
                m.elapsed = nextElapsed;
                m.total = tot / div;
                m.at = now;
            }
        },
    };
}

/** Format seconds into mm:ss. */
function fmtClock(sec) {
    if (!isNum(sec) || sec < 0) return '0:00';
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m + ':' + (rem < 10 ? '0' : '') + rem;
}

/** Estimate elapsed playback seconds smoothly between SOME/IP updates. */
function mediaElapsedSec(m, nowMs) {
    if (!m || !isNum(m.total) || m.total <= 0) return 0;
    const now = nowMs || Date.now();
    const running = m.moved && (now - m.moved) < 2500 ? (now - m.at) / 1000 : 0;
    return clamp(m.elapsed + running, 0, m.total);
}

/** Format temperature into user setting unit (C/F). */
function fmtTemp(tempC, cfg) {
    if (!isNum(tempC)) return '--';
    const isF = cfg && cfg.tempUnit === 'F';
    const v = isF ? tempC * 9 / 5 + 32 : tempC;
    return Math.round(v) + (isF ? '°F' : '°C');
}

/** Format distance/speed according to speedUnit (kmh/mph), keeping economy in km/l. */
function fmtSpeed(kmh, cfg) {
    if (!isNum(kmh)) return '--';
    const isMph = cfg && cfg.speedUnit === 'mph';
    const v = isMph ? kmh * 0.621371 : kmh;
    return Math.round(v) + ' ' + (isMph ? 'mph' : 'km/h');
}

function fmtDist(km, cfg, decimals) {
    if (!isNum(km)) return '--';
    const isMph = cfg && cfg.speedUnit === 'mph';
    const v = isMph ? km * 0.621371 : km;
    const d = decimals ? v.toFixed(decimals) : String(Math.round(v));
    return d + ' ' + (isMph ? 'mi' : 'km');
}

function fmtKmPerL(kml) {
    if (!isNum(kml) || kml <= 0 || kml >= 99.9) return '--';
    return kml.toFixed(1);
}

function trimLabel(s, maxLen) {
    const str = String(s || '').trim();
    if (str.length <= maxLen) return str;
    return str.slice(0, Math.max(1, maxLen - 3)).trim() + '...';
}

/** Build display model for the active BC card, handling live signals and demo fallback. */
function buildBCCardModel(carData, sigState, cfg, nowMs) {
    const now = nowMs || Date.now();
    const id = resolveCardId(cfg);
    const meta = CARD_META[id] || CARD_META.media;
    const demo = !!(carData && carData.demo);
    const st = sigState || {};
    const maxPowerHp = Number(cfg && cfg.maxPower) || 252;
    const maxTorqueNm = Number(cfg && cfg.maxTorque) || 350;
    const tankCap = Number(cfg && cfg.tankLitres) || 59;

    // Live torque & power (prefer exact torque*rpm when non-negative, else sport% fallback)
    let torqueNm = isNum(carData && carData.torque) ? Math.max(0, carData.torque) : null;
    if (torqueNm === null && isNum(st.sportTorquePct)) {
        torqueNm = st.sportTorquePct / 100 * maxTorqueNm;
    }
    let powerHp = null;
    if (torqueNm !== null && isNum(carData && carData.rpm) && carData.rpm > 0) {
        powerHp = torqueNm * carData.rpm / 9549 * 1.34102;
    } else if (isNum(st.sportPowerPct)) {
        powerHp = st.sportPowerPct / 100 * maxPowerHp;
    }

    const oilC = isNum(carData && carData.oil) ? carData.oil : (demo ? 96 : null);
    const coolC = isNum(carData && carData.coolant) ? carData.coolant : (demo ? 89 : null);
    const gLat = isNum(carData && carData.gLat) ? carData.gLat : (demo ? 0.34 : null);
    const gLong = isNum(carData && carData.gLong) ? carData.gLong : (demo ? 0.22 : null);

    const avg1KmL = st.avgCons1KmL !== null && st.avgCons1KmL !== undefined ? st.avgCons1KmL : (demo ? 13.4 : null);
    const avg1Spd = st.avgSpeed1Kmh !== null && st.avgSpeed1Kmh !== undefined ? st.avgSpeed1Kmh : (demo ? 46.3 : null);
    const distKm = st.tripDistKm !== null && st.tripDistKm !== undefined ? st.tripDistKm : (demo ? 63 : null);
    const tripH = st.tripHours !== null && st.tripHours !== undefined ? st.tripHours : (demo ? 1 : null);
    const tripM = st.tripMins !== null && st.tripMins !== undefined ? st.tripMins : (demo ? 12 : null);
    const avg2KmL = st.avgCons2KmL !== null && st.avgCons2KmL !== undefined ? st.avgCons2KmL : (demo ? 14.1 : null);
    const fuelL = st.fuelL !== null && st.fuelL !== undefined ? st.fuelL : (demo ? 41 : null);
    const rangeKm = st.rangeKm !== null && st.rangeKm !== undefined ? st.rangeKm : (demo ? 452 : null);
    const extC = st.extTempC !== null && st.extTempC !== undefined ? st.extTempC : (demo ? 24 : null);

    const mediaSrc = st.media && st.media.title ? st.media : (demo ? {
        title: 'Midnight Drive',
        artist: 'OpenRing Synthwave',
        elapsed: Math.floor((now / 1000) % 218),
        total: 218,
        at: now,
        moved: now,
    } : st.media || { title: '', artist: '', elapsed: 0, total: 0 });

    const elapsedSec = mediaSrc && mediaSrc.title ? mediaElapsedSec(mediaSrc, now) : 0;
    const totalSec = mediaSrc && isNum(mediaSrc.total) ? mediaSrc.total : 0;
    const mediaBucket = Math.floor(elapsedSec); // redraw once per second while song moves

    const gbox = (carData && carData.gearboxMode) ? String(carData.gearboxMode) :
        ((carData && carData.stage) ? String(carData.stage) : (demo ? 'S' : 'D'));

    if (id === 'blank') {
        return {
            id,
            visible: false,
            title: meta.title,
            accent: meta.accent,
            drawSig: 'blank',
        };
    }

    const deck = enabledCards(cfg);
    const dotIndex = Math.max(0, deck.indexOf(id));

    const model = {
        id,
        visible: true,
        title: meta.title,
        accent: meta.accent,
        dotCount: deck.length,
        dotIndex,
        demo,
    };

    if (id === 'media') {
        model.trackTitle = mediaSrc && mediaSrc.title ? trimLabel(mediaSrc.title, 22) : 'No Active Media';
        model.artist = mediaSrc && mediaSrc.artist ? trimLabel(mediaSrc.artist, 26) : (mediaSrc && mediaSrc.title ? '' : 'Play music on phone or car');
        model.elapsedStr = totalSec > 0 ? fmtClock(elapsedSec) : '--:--';
        model.totalStr = totalSec > 0 ? fmtClock(totalSec) : '--:--';
        model.progress = totalSec > 0 ? clamp(elapsedSec / totalSec, 0, 1) : 0;
        model.active = !!(mediaSrc && mediaSrc.title);
        model.drawSig = [id, model.trackTitle, model.artist, mediaBucket, totalSec].join('|');
    } else if (id === 'bc1') {
        model.econStr = fmtKmPerL(avg1KmL);
        model.speedStr = fmtSpeed(avg1Spd, cfg);
        model.distStr = fmtDist(distKm, cfg, 0);
        model.durStr = isNum(tripH) && isNum(tripM) ? (tripH + ':' + (tripM < 10 ? '0' : '') + tripM + ' h') : '--:--';
        model.rangeStr = fmtDist(rangeKm, cfg, 0);
        model.drawSig = [id, model.econStr, model.speedStr, model.distStr, model.durStr, model.rangeStr].join('|');
    } else if (id === 'bc2') {
        model.rangeStr = fmtDist(rangeKm, cfg, 0);
        model.fuelPct = isNum(fuelL) ? clamp(Math.round(fuelL / tankCap * 100), 0, 100) : null;
        model.fuelStr = isNum(fuelL) ? (Math.round(fuelL) + ' / ' + tankCap + ' L') : '-- / ' + tankCap + ' L';
        model.econStr = fmtKmPerL(avg2KmL);
        model.extStr = fmtTemp(extC, cfg);
        model.drawSig = [id, model.rangeStr, model.fuelPct, model.fuelStr, model.econStr, model.extStr].join('|');
    } else if (id === 'sport') {
        model.oilC = oilC;
        model.oilStr = fmtTemp(oilC, cfg);
        model.coolStr = fmtTemp(coolC, cfg);
        model.powerStr = isNum(powerHp) ? Math.round(powerHp) + ' hp' : '-- hp';
        model.torqueStr = isNum(torqueNm) ? Math.round(torqueNm) + ' Nm' : '-- Nm';
        model.powerPct = isNum(powerHp) ? clamp(powerHp / maxPowerHp, 0, 1) : 0;
        model.torquePct = isNum(torqueNm) ? clamp(torqueNm / maxTorqueNm, 0, 1) : 0;
        model.drawSig = [id, model.oilStr, model.coolStr, model.powerStr, model.torqueStr].join('|');
    } else if (id === 'track') {
        model.gbox = gbox;
        model.gLat = gLat;
        model.gLong = gLong;
        model.gLatStr = isNum(gLat) ? (gLat >= 0 ? 'R ' : 'L ') + Math.abs(gLat).toFixed(2) + 'g' : '-- g';
        model.gLongStr = isNum(gLong) ? (gLong >= 0 ? '+' : '') + gLong.toFixed(2) + 'g' : '-- g';
        model.powerStr = isNum(powerHp) ? Math.round(powerHp) + ' hp' : '-- hp';
        model.torqueStr = isNum(torqueNm) ? Math.round(torqueNm) + ' Nm' : '-- Nm';
        model.powerPct = isNum(powerHp) ? clamp(powerHp / maxPowerHp, 0, 1) : 0;
        model.torquePct = isNum(torqueNm) ? clamp(torqueNm / maxTorqueNm, 0, 1) : 0;
        model.drawSig = [id, model.gbox, model.gLatStr, model.gLongStr, model.powerStr, model.torqueStr].join('|');
    }

    return model;
}

/** Shared horizontal progress/metric bar helper. */
function drawBar(cv, withAlpha, x, y, w, h, frac, color) {
    cv.roundRect(x, y, w, h, Math.floor(h / 2), withAlpha('#ffffff', 0.14));
    const fillW = Math.round(w * clamp(frac || 0, 0, 1));
    if (fillW > 1) {
        cv.roundRect(x, y, Math.max(h, fillW), h, Math.floor(h / 2), color);
    }
}

/** Shared BC card frame & header chrome (OEM Borderless vs Glass Card). */
function drawCardFrame(cv, withAlpha, w, h, card, style) {
    const isGlass = style === 'glass';
    if (isGlass) {
        cv.roundRect(2, 2, w - 4, h - 4, 14, [7, 11, 18, 200]);
        cv.strokeRoundRect(2, 2, w - 4, h - 4, 14, 1.5, withAlpha('#ffffff', 0.18));
        cv.roundRect(14, 3, w - 28, 3, 1.5, withAlpha(card.accent, 0.9));
    } else {
        // OEM Borderless: faint feathered vignette for legibility, no box border
        cv.roundRect(4, 4, w - 8, h - 8, 12, [4, 7, 13, 115]);
        cv.line(16, 36, w - 16, 36, 1, withAlpha(card.accent, 0.55));
    }

    cv.text(card.title, 18, 26, 13, card.accent, { font: 'bold', spacing: 1, literal: true });

    // Small deck indicator dots top-right
    const n = card.dotCount || 1;
    const dotStartX = w - 18 - (n - 1) * 10;
    for (let i = 0; i < n; i++) {
        const active = i === card.dotIndex;
        cv.circle(dotStartX + i * 10, 21, active ? 3.2 : 2.2,
            active ? card.accent : withAlpha('#ffffff', 0.25));
    }
}

/** Render one BC card onto any Canvas (sized w x h, canonical 330x220). */
function drawBCCard(cv, withAlpha, w, h, card, cfg) {
    if (!card || !card.visible) return;
    const style = (cfg && cfg.bcStyle) || 'borderless';
    drawCardFrame(cv, withAlpha, w, h, card, style);

    const pad = 18;
    const innerW = w - pad * 2;
    const dim = withAlpha('#cbd5e1', 0.72);

    if (card.id === 'media') {
        // Clean equalizer glyph bars on left of title
        const bx = pad, by = 58;
        cv.roundRect(bx, by + 10, 4, 14, 2, card.active ? card.accent : dim);
        cv.roundRect(bx + 7, by + 2, 4, 22, 2, card.active ? card.accent : dim);
        cv.roundRect(bx + 14, by + 7, 4, 17, 2, card.active ? card.accent : dim);

        cv.text(card.trackTitle, pad + 26, 78, 22, '#ffffff', { font: 'bold', literal: true });
        cv.text(card.artist, pad, 114, 16, dim, { font: 'label', literal: true });

        drawBar(cv, withAlpha, pad, 152, innerW, 7, card.progress, card.accent);
        cv.text(card.elapsedStr, pad, 184, 15, '#e2e8f0', { font: 'num', literal: true });
        cv.text(card.totalStr, w - pad, 184, 15, dim, { font: 'num', align: 'right', literal: true });
    } else if (card.id === 'bc1') {
        cv.text(card.econStr, pad, 92, 42, '#ffffff', { font: 'num', literal: true });
        const valW = cv.textWidth(card.econStr, 42, { font: 'num', literal: true });
        cv.text('km/l', pad + valW + 8, 90, 17, card.accent, { font: 'bold', literal: true });
        cv.text('AVG CONSUMPTION', pad, 112, 12, dim, { font: 'bold', spacing: 1, literal: true });

        cv.line(pad, 126, w - pad, 126, 1, withAlpha('#ffffff', 0.12));
        cv.text('SPEED', pad, 148, 12, dim, { font: 'bold', literal: true });
        cv.text(card.speedStr, pad, 170, 18, '#ffffff', { font: 'num', literal: true });

        cv.text('DIST', 138, 148, 12, dim, { font: 'bold', literal: true });
        cv.text(card.distStr, 138, 170, 18, '#ffffff', { font: 'num', literal: true });

        cv.text('TIME', w - pad, 148, 12, dim, { font: 'bold', align: 'right', literal: true });
        cv.text(card.durStr, w - pad, 170, 18, '#ffffff', { font: 'num', align: 'right', literal: true });

        cv.text('RANGE  ' + card.rangeStr, pad, 200, 14, dim, { font: 'bold', literal: true });
    } else if (card.id === 'bc2') {
        cv.text(card.rangeStr, pad, 92, 38, '#ffffff', { font: 'num', literal: true });
        cv.text('ESTIMATED RANGE', pad, 112, 12, dim, { font: 'bold', spacing: 1, literal: true });

        const pctFrac = card.fuelPct !== null ? card.fuelPct / 100 : 0;
        const barCol = card.fuelPct !== null && card.fuelPct <= 15 ? '#ef4444' : card.accent;
        drawBar(cv, withAlpha, pad, 128, innerW, 8, pctFrac, barCol);
        cv.text(card.fuelStr, pad, 154, 15, '#e2e8f0', { font: 'num', literal: true });
        cv.text(card.fuelPct !== null ? (card.fuelPct + '%') : '--%', w - pad, 154, 15, barCol, { font: 'bold', align: 'right', literal: true });

        cv.text('BC2 AVG', pad, 178, 12, dim, { font: 'bold', literal: true });
        cv.text(card.econStr + ' km/l', pad, 200, 18, '#ffffff', { font: 'num', literal: true });
        cv.text('EXT TEMP', w - pad, 178, 12, dim, { font: 'bold', align: 'right', literal: true });
        cv.text(card.extStr, w - pad, 200, 18, '#ffffff', { font: 'num', align: 'right', literal: true });
    } else if (card.id === 'sport') {
        const oilCol = !isNum(card.oilC) ? '#ffffff' : (card.oilC >= 132 ? '#ef4444' : (card.oilC < 60 || card.oilC >= 120) ? '#f59e0b' : '#22c55e');
        cv.text('OIL TEMP', pad, 64, 12, dim, { font: 'bold', literal: true });
        cv.text(card.oilStr, pad, 92, 26, oilCol, { font: 'num', literal: true });

        cv.text('COOLANT', w / 2 + 12, 64, 12, dim, { font: 'bold', literal: true });
        cv.text(card.coolStr, w / 2 + 12, 92, 26, '#e2e8f0', { font: 'num', literal: true });

        cv.text('POWER', pad, 134, 12, dim, { font: 'bold', literal: true });
        cv.text(card.powerStr, pad, 162, 24, '#ffffff', { font: 'num', literal: true });
        drawBar(cv, withAlpha, pad, 174, innerW / 2 - 10, 6, card.powerPct, '#ef4444');

        cv.text('TORQUE', w / 2 + 12, 134, 12, dim, { font: 'bold', literal: true });
        cv.text(card.torqueStr, w / 2 + 12, 162, 24, '#ffffff', { font: 'num', literal: true });
        drawBar(cv, withAlpha, w / 2 + 12, 174, innerW / 2 - 12, 6, card.torquePct, '#38bdf8');

        cv.text('M-SPORT LIVE OUTPUT', pad, 202, 11, dim, { font: 'bold', spacing: 1, literal: true });
    } else if (card.id === 'track') {
        // Note: intentionally NO Engine RPM on Dynamics/Track
        cv.text('MODE ' + card.gbox, pad, 64, 13, '#e2e8f0', { font: 'bold', literal: true });

        // Horizontal Lat-G slider + Long-G summary
        const gx = pad, gy = 74, gw = innerW, gh = 10;
        cv.roundRect(gx, gy, gw, gh, 5, withAlpha('#ffffff', 0.14));
        const midX = gx + Math.round(gw / 2);
        cv.line(midX, gy - 2, midX, gy + gh + 2, 1.5, withAlpha('#ffffff', 0.35));
        const latNorm = isNum(card.gLat) ? clamp(card.gLat / 1.2, -1, 1) : 0;
        const pipX = midX + Math.round(latNorm * (gw / 2 - 7));
        cv.circle(pipX, gy + Math.round(gh / 2), 6, card.accent);

        cv.text('LAT ' + card.gLatStr, pad, 108, 17, '#ffffff', { font: 'num', literal: true });
        cv.text('LONG ' + card.gLongStr, w - pad, 108, 17, '#e2e8f0', { font: 'num', align: 'right', literal: true });

        cv.text('POWER', pad, 138, 12, dim, { font: 'bold', literal: true });
        cv.text(card.powerStr, w - pad, 138, 15, '#ffffff', { font: 'num', align: 'right', literal: true });
        drawBar(cv, withAlpha, pad, 146, innerW, 7, card.powerPct, card.accent);

        cv.text('TORQUE', pad, 176, 12, dim, { font: 'bold', literal: true });
        cv.text(card.torqueStr, w - pad, 176, 15, '#ffffff', { font: 'num', align: 'right', literal: true });
        drawBar(cv, withAlpha, pad, 184, innerW, 7, card.torquePct, '#38bdf8');
    }
}

/** Render BC card onto a transparent Canvas of rect.w x rect.h for cluster upload. */
function renderBCCardCanvas(Canvas, withAlpha, w, h, card, cfg) {
    const cv = new Canvas(w, h);
    cv.clear([0, 0, 0, 0]);
    drawBCCard(cv, withAlpha, w, h, card, cfg);
    return cv;
}

/**
 * Watches `/dev/shm/mgu-bc-state.json` (written by mgu-bt-bridge pwf_watcher.js on HMIContext.currentICWidget)
 * plus optional direct SOME/IP currentICWidget callbacks, firing `onAdvance(source)` cleanly on BC stalk clicks.
 */
class BCStalkWatcher {
    constructor(opts) {
        const o = opts || {};
        this.statePath = o.statePath || BC_STATE_PATH;
        this.fsMod = o.fs || fs;
        this.onAdvance = typeof o.onAdvance === 'function' ? o.onAdvance : () => {};
        this.lastMtimeMs = -1;
        this.lastSeq = null;
        this.lastDirectKey = null;
        this.lastAdvanceAt = 0;
        this.lastWidget = null;
        this.source = 'idle';
    }

    _trigger(source, widgetVal, nowMs) {
        const now = nowMs || Date.now();
        if (now - this.lastAdvanceAt < 350) return false;
        this.lastAdvanceAt = now;
        this.source = source;
        this.onAdvance(source, widgetVal);
        return true;
    }

    /** Poll `/dev/shm/mgu-bc-state.json` lazily via stat mtimeMs check. */
    pollFile(nowMs) {
        try {
            const st = this.fsMod.statSync(this.statePath);
            const mt = typeof st.mtimeMs === 'number' ? st.mtimeMs : st.mtime.getTime();
            if (mt === this.lastMtimeMs) return false;
            this.lastMtimeMs = mt;
            const raw = JSON.parse(this.fsMod.readFileSync(this.statePath, 'utf8'));
            if (!raw || typeof raw.seq !== 'number') return false;
            if (raw.widget !== undefined) this.lastWidget = raw.widget;
            if (this.lastSeq === null) {
                this.lastSeq = raw.seq;
                this.source = 'shm-init';
                return false;
            }
            if (raw.seq !== this.lastSeq) {
                const prev = this.lastSeq;
                this.lastSeq = raw.seq;
                if (raw.seq > prev) {
                    return this._trigger('stalk-shm', raw.widget, nowMs);
                }
            }
        } catch (e) {
            // File may not exist before mgu-bt-bridge starts or on desktop tests
        }
        return false;
    }

    /** Optional direct SOME/IP `HMIContext.currentICWidget` sample handler. */
    feedDirectWidget(v, nowMs) {
        if (v === undefined || v === null) return false;
        const val = typeof v === 'object'
            ? (v.currentICWidget !== undefined ? v.currentICWidget : (v.widget !== undefined ? v.widget : JSON.stringify(v)))
            : v;
        const key = String(val);
        this.lastWidget = val;
        if (this.lastDirectKey === null) {
            this.lastDirectKey = key;
            return false;
        }
        if (key !== this.lastDirectKey) {
            this.lastDirectKey = key;
            return this._trigger('stalk-someip', val, nowMs);
        }
        return false;
    }
}

module.exports = {
    BC_STATE_PATH,
    BC_W,
    BC_H,
    BC_DEFAULT_X,
    BC_DEFAULT_Y,
    CARD_ORDER,
    CARD_META,
    enabledCards,
    resolveCardId,
    nextCardId,
    computeBCRect,
    toKmPerL,
    bcSpeedToKmh,
    createSignalState,
    buildBCCardModel,
    drawBCCard,
    renderBCCardCanvas,
    BCStalkWatcher,
};
