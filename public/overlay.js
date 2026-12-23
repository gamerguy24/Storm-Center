/* ================================================================
   STORMCENTER — overlay.js
   OBS Browser Source Logic
   Handles: NWS data, scene rendering, BroadcastChannel sync
   Copyright (c) 2026 Echo Radar WX. All rights reserved.
   Protected by Coders Protection and the U.S. Copyright Act,
   17 U.S.C. § 101 et seq. No license is granted — see LICENSE.
   ================================================================ */
'use strict';

// ── CONSTANTS ────────────────────────────────────────────────────
const NWS_URL = 'https://api.weather.gov/alerts/active?event=Tornado%20Warning,Severe%20Thunderstorm%20Warning,Flash%20Flood%20Warning&status=actual&message_type=alert,update';
const REFRESH_MS     = 60000;
const BANNER_ROTATE  = 7000;
const CHANNEL_NAME   = 'stormcenter-v1';
const PARAMS         = new URLSearchParams(location.search);
// ?demo=1 renders built-in sample warnings instead of live NWS data —
// handy for building OBS scenes on a quiet weather day.
const DEMO           = PARAMS.has('demo');
// WebSocket relay — lets us receive scene/state changes from the
// control panel, which lives in a *different* browser process than
// OBS's embedded CEF. Override with ?ws=ws://HOST:PORT on the URL
// (useful if OBS is on a different machine than the control panel).
const WS_URL = (() => {
    try {
        const p = PARAMS.get('ws');
        if (p) return p;
        if (location.protocol === 'https:' || location.protocol === 'http:') {
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            return `${proto}//${location.host}/ws`;
        }
    } catch (_) {}
    return 'ws://localhost:8787/ws';
})();

// ── SHARED STATE (defaults) ──────────────────────────────────────
let STATE = {
    scene:           'alert-focus',
    filters:         { tornado: true, severe: true, flood: true },
    priorityAlertId: null,
    ticker:          { enabled: true, speed: 'medium' },
    banner:          { enabled: true, textOverride: '' },
    panels:          { chaserCams: true, alertPanel: true },
    streams:         ['', '', '', ''],
    autoRefresh:     true,
    branding:        { name: 'STORM', accentWord: 'CENTER', color: '#2f7bff', logo: '', tickerLabel: 'WEATHER ALERTS' },
    transition:      { style: 'fade', duration: 'medium' }
};
// Last branding/transition received from the control panel, so OBS keeps
// the look even when the control panel isn't open.
const LOOK_KEY = 'stormcenter-overlay-look';

// ── RUNTIME ──────────────────────────────────────────────────────
let rawAlerts     = [];   // every parsed alert from the last fetch, unfiltered
let alerts        = { tornado: [], severe: [], flood: [] };
let allAlerts     = [];
let refreshTimer  = null;
let bannerTimer   = null;
let bannerIdx     = 0;
let clockTimer    = null;
let bc            = null;
let apiOk         = false;
let ws            = null;
let wsReconnectTimer = null;

// ── CATEGORY UTILS ───────────────────────────────────────────────
function getCategory(eventName) {
    if (!eventName) return null;
    const e = eventName.toLowerCase();
    if (e.includes('tornado'))            return 'tornado';
    if (e.includes('severe thunderstorm')) return 'severe';
    if (e.includes('flash flood'))         return 'flood';
    return null;
}

const CAT_SHORT = { tornado: 't-tor', severe: 't-sev', flood: 't-fld' };

// ── FORMATTING ───────────────────────────────────────────────────
// "5:45 PM EST" in the broadcaster's local time zone (matches the clock)
function fmtTime(date) {
    if (!date || isNaN(date)) return '';
    return date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).toUpperCase();
}

function fmtAreas(areas, max) {
    const shown = areas.slice(0, max).map(esc).join(' · ');
    const more  = areas.length > max ? ` <span class="more">+${areas.length - max} MORE</span>` : '';
    return shown + more;
}

// "70 MPH" → 70<small>MPH</small>; "1.75" → 1.75<small>IN</small>
function fmtMeasure(raw, defaultUnit) {
    if (!raw) return null;
    const m = String(raw).trim().match(/^([\d.]+)\s*([A-Za-z]*)/);
    if (!m || parseFloat(m[1]) === 0) return null;
    const unit = (m[2] || defaultUnit).toUpperCase();
    return `${esc(m[1])}<small>${esc(unit)}</small>`;
}

// ── ALERT PARSING ────────────────────────────────────────────────
function parseAlert(feature) {
    const p   = feature.properties;
    const par = p.parameters || {};

    const expiresRaw = p.expires || p.ends || null;
    const expiresDate = expiresRaw ? new Date(expiresRaw) : null;
    const nowMs = Date.now();
    const diffMs = expiresDate ? (expiresDate - nowMs) : 0;
    const diffMin = Math.max(0, Math.floor(diffMs / 60000));
    const expText = diffMs <= 0 ? 'EXPIRED'
        : diffMin < 60 ? `${diffMin} MIN`
        : `${Math.floor(diffMin / 60)}H ${String(diffMin % 60).padStart(2, '0')}M`;

    const areas = (p.areaDesc || '').split(';').map(s => s.trim()).filter(Boolean);

    // Extract state code from senderName ("NWS Norman OK" → OK)
    let stateCode = 'N/A';
    const sn = p.senderName || '';
    const snParts = sn.trim().split(/\s+/);
    const last = snParts[snParts.length - 1];
    if (/^[A-Z]{2}$/.test(last)) stateCode = last;

    // Parameters
    const firstParam = (key) => (par[key] && par[key][0]) || null;

    const torDetect = firstParam('tornadoDetection');
    const windGust  = firstParam('maxWindGust');
    const hailSize  = firstParam('hailSize');
    const windThreat= firstParam('windThreat');
    const hailThreat= firstParam('hailThreat');
    const damThreat = firstParam('thunderstormDamageThreat');
    const fldDetect = firstParam('flashFloodDetection');
    const nwsHdl    = firstParam('NWSheadline');
    const zoneCount = (p.geocode && p.geocode.UGC) ? p.geocode.UGC.length : areas.length;

    // Detection badge — only the meaningful tags, never generic certainty words
    let detBadge = null;
    const cert = (p.certainty || '').toLowerCase();
    const isObs = (s) => /OBSERVED|CONFIRMED/i.test(s || '');
    if (torDetect) {
        const t = torDetect.toUpperCase();
        detBadge = { text: t, cls: t.includes('CONFIRMED') ? 'badge-confirmed' : t.includes('OBSERVED') ? 'badge-observed' : 'badge-radar' };
    } else if (damThreat && /CONSIDERABLE|DESTRUCTIVE|CATASTROPHIC/i.test(damThreat)) {
        const t = damThreat.toUpperCase();
        detBadge = { text: `${t} DAMAGE THREAT`, cls: /DESTRUCTIVE|CATASTROPHIC/.test(t) ? 'badge-observed' : 'badge-radar' };
    } else if (fldDetect) {
        const t = fldDetect.toUpperCase();
        detBadge = { text: t, cls: isObs(t) ? 'badge-observed' : 'badge-radar' };
    } else if (cert === 'observed' || isObs(windThreat) || isObs(hailThreat)) {
        detBadge = { text: 'OBSERVED', cls: 'badge-observed' };
    }

    return {
        id:          feature.id || p.id,
        event:       p.event || 'Warning',
        category:    getCategory(p.event),
        stateCode,
        areas,
        areaDesc:    p.areaDesc || '',
        headline:    nwsHdl || p.headline || p.event || '',
        nwsHeadline: nwsHdl || '',
        sent:        p.sent,
        sentAt:      p.sent ? fmtTime(new Date(p.sent)) : '',
        expiresRaw,
        expiresDate,
        expiresAt:   fmtTime(expiresDate),
        expiresIn:   expText,
        expiringSoon: diffMs > 0 && diffMs < 15 * 60000,
        expired:     diffMs <= 0,
        severity:    p.severity || '',
        certainty:   p.certainty || '',
        senderName:  sn,
        zoneCount,
        torDetect, windGust, hailSize, windThreat, hailThreat, damThreat, fldDetect,
        detBadge,
    };
}

// ── NWS FETCH ────────────────────────────────────────────────────
async function fetchAlerts() {
    try {
        let features;
        if (DEMO) {
            features = buildDemoFeatures();
        } else {
            const res = await fetch(NWS_URL, {
                headers: { 'User-Agent': '(StormCenter Broadcast, contact@stormcenter.app)', 'Accept': 'application/geo+json' }
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            features = data.features || [];
        }

        rawAlerts = features.map(parseAlert).filter(a => !a.expired && a.category);
        applyFilters();

        apiOk = true;
        hideApiError();
        renderAll();
        renderUpdatedStamp();
        sendStatus();
    } catch (e) {
        // Keep the last good data on air; just flag the feed status.
        console.error('NWS fetch failed:', e);
        apiOk = false;
        showApiError();
        sendStatus();
    }
}

// ── PRIORITY ALERT ───────────────────────────────────────────────
function getPriorityAlert() {
    if (STATE.priorityAlertId) {
        const found = allAlerts.find(a => a.id === STATE.priorityAlertId);
        if (found) return found;
    }
    return alerts.tornado[0] || alerts.severe[0] || alerts.flood[0] || null;
}

// ── RENDER: BOTH SCENES ──────────────────────────────────────────
function renderAll() {
    renderBanners();
    renderSceneAlertFocus();
    renderSceneCurrentSituation();
    renderTicker();
    renderCamLocations();
    renderPanelVisibility();
    renderStreams();
}

// Only touch the DOM when markup actually changes — avoids replaying
// entry animations and resetting the ticker on every refresh.
function setHTML(el, html) {
    if (el._html === html) return false;
    el.innerHTML = html;
    el._html = html;
    return true;
}

function buildStreamHTML(rawUrl) {
    if (!rawUrl) return null;
    const u = String(rawUrl).trim();
    if (!u) return null;

    let m = u.match(/(?:youtube\.com\/(?:watch\?v=|live\/|embed\/|shorts\/)|youtu\.be\/)([\w-]{11})/);
    if (m) {
        return `<iframe class="cam-stream" src="https://www.youtube.com/embed/${m[1]}?autoplay=1&mute=1&controls=0&modestbranding=1&rel=0&playsinline=1" frameborder="0" allow="autoplay; encrypted-media" allowfullscreen></iframe>`;
    }

    m = u.match(/twitch\.tv\/([a-zA-Z0-9_]+)/);
    if (m) {
        const parent = location.hostname || 'localhost';
        return `<iframe class="cam-stream" src="https://player.twitch.tv/?channel=${m[1]}&parent=${parent}&autoplay=true&muted=true" frameborder="0" allow="autoplay" allowfullscreen></iframe>`;
    }

    if (/\.(mp4|webm|mov|m3u8)(\?|$)/i.test(u)) {
        return `<video class="cam-stream" src="${esc(u)}" autoplay muted loop playsinline></video>`;
    }

    return `<iframe class="cam-stream" src="${esc(u)}" frameborder="0" allow="autoplay; encrypted-media" allowfullscreen></iframe>`;
}

function renderStreams() {
    const streams = Array.isArray(STATE.streams) ? STATE.streams : [];
    for (let i = 0; i < 4; i++) {
        const cell = document.getElementById(`cam-${i}`);
        if (!cell) continue;
        const url = (streams[i] || '').trim();
        if ((cell.dataset.streamUrl || '') === url) continue;

        const old = cell.querySelector('.cam-stream');
        if (old) old.remove();

        const bg   = cell.querySelector('.cam-bg');
        const live = cell.querySelector('.cam-rec');
        const html = url ? buildStreamHTML(url) : null;
        if (html) cell.insertAdjacentHTML('afterbegin', html);
        // LIVE tag only when a real feed is loaded; otherwise a clean NO SIGNAL slate
        if (bg)   bg.style.display   = html ? 'none' : '';
        if (live) live.style.display = html ? 'flex' : '';
        cell.dataset.streamUrl = url;
    }
}

function renderPanelVisibility() {
    const cams   = document.getElementById('af-cams');
    const center = document.querySelector('.af-center');
    if (cams) {
        const on = STATE.panels.chaserCams;
        cams.style.opacity = on ? '1' : '0';
        cams.style.pointerEvents = on ? 'auto' : 'none';
    }
    if (center) {
        const on = STATE.panels.alertPanel;
        center.style.opacity = on ? '1' : '0';
        center.style.pointerEvents = on ? 'auto' : 'none';
        // Take over the cam column when the cams are hidden
        center.classList.toggle('af-center--left', !STATE.panels.chaserCams);
    }
}

// ── BANNER RENDER ────────────────────────────────────────────────
function renderBanners() {
    const all = allAlerts;
    if (bannerIdx >= all.length) bannerIdx = 0;
    const alert = all.length > 0 ? all[bannerIdx] : null;
    const override = (STATE.banner.textOverride || '').trim();

    for (const prefix of ['af', 'cs']) {
        const bannerEl  = document.getElementById(`${prefix}-banner`);
        const typeEl    = document.getElementById(`${prefix}-banner-type`);
        const textEl    = document.getElementById(`${prefix}-banner-text`);
        const countEl   = document.getElementById(`${prefix}-banner-time`);
        if (!bannerEl || !typeEl || !textEl) continue;

        if (!STATE.banner.enabled) {
            bannerEl.style.opacity = '0';
            bannerEl.style.pointerEvents = 'none';
            continue;
        }
        bannerEl.style.opacity = '1';
        bannerEl.style.pointerEvents = 'auto';

        let cls, type, text, count = '';
        if (alert) {
            cls  = `type-${alert.category}`;
            type = alert.event.toUpperCase();
            text = override || buildBannerText(alert);
            if (!override && all.length > 1) count = `${bannerIdx + 1} / ${all.length}`;
        } else {
            cls  = 'type-none';
            type = override ? 'UPDATE' : 'ALL CLEAR';
            text = override || 'No active severe weather warnings at this time';
        }

        bannerEl.className = `breaking-banner ${cls}`;
        typeEl.textContent = type;
        if (countEl) countEl.textContent = count;

        if (textEl.textContent !== text) {
            textEl.style.opacity = '0';
            setTimeout(() => {
                textEl.textContent = text;
                textEl.style.opacity = '1';
            }, 250);
        }
    }
}

function buildBannerText(alert) {
    const areas = alert.areas.slice(0, 4).join(' · ');
    const more  = alert.areas.length > 4 ? ` +${alert.areas.length - 4}` : '';
    const until = alert.expiresAt ? `  —  UNTIL ${alert.expiresAt}` : '';
    return `${areas}${more}${until}`;
}

function rotateBanner() {
    if (allAlerts.length <= 1) return;
    bannerIdx = (bannerIdx + 1) % allAlerts.length;
    renderBanners();
}

// ── RENDER: SCENE 1 — ALERT FOCUS ────────────────────────────────
function renderSceneAlertFocus() {
    renderMainAlertCard();
    renderSideStack();
}

function renderMainAlertCard() {
    const card = document.getElementById('af-main-card');
    if (!card) return;
    const a = getPriorityAlert();

    if (!a) {
        setHTML(card, `
<div class="main-alert-card cat-none">
    <div class="mac-head">
        <div class="mac-head-text">
            <div class="mac-kicker">National Weather Service</div>
            <div class="mac-event">No Active Warnings</div>
        </div>
    </div>
    <div class="mac-empty">
        <div class="mac-empty-sub">Monitoring tornado, severe thunderstorm and flash flood warnings nationwide.</div>
    </div>
</div>`);
        card.dataset.alertId = '';
        return;
    }

    const cat = a.category;
    const stat = (label, value, cls = '') =>
        `<div class="mac-stat">
            <div class="mac-label mac-stat-label">${label}</div>
            <div class="mac-stat-value ${value ? cls : 'is-empty'}">${value || '—'}</div>
        </div>`;

    let statsHtml = stat('ZONES', String(a.zoneCount), 'is-accent');
    if (cat === 'flood') {
        statsHtml += stat('STATE', a.stateCode !== 'N/A' ? esc(a.stateCode) : null);
        statsHtml += stat('SEVERITY', esc(a.severity.toUpperCase()));
    } else {
        statsHtml += stat('MAX HAIL', fmtMeasure(a.hailSize, 'IN'));
        statsHtml += stat('MAX WIND', fmtMeasure(a.windGust, 'MPH'));
    }

    // Details
    let detailsHtml = '';
    const addDetail = (key, valHtml) => {
        if (!valHtml) return;
        detailsHtml += `<div class="mac-detail-row">
            <div class="mac-label">${key}</div>
            <div class="mac-detail-val">${valHtml}</div>
        </div>`;
    };

    addDetail('AREAS', fmtAreas(a.areas, 6));
    const badgeText = a.detBadge ? a.detBadge.text : '';
    if (cat === 'severe') {
        if (a.windThreat) addDetail('WIND', esc(a.windThreat));
        if (a.hailThreat) addDetail('HAIL', esc(a.hailThreat));
        if (a.damThreat && !badgeText.startsWith(a.damThreat.toUpperCase())) addDetail('DAMAGE', esc(a.damThreat));
    }
    addDetail('ISSUED', esc(a.sentAt));

    const expClass = a.expiringSoon ? 'exp-soon' : '';
    const isNew = card.dataset.alertId !== String(a.id);

    const html = `
<div class="main-alert-card cat-${cat}${isNew ? ' is-new' : ''}">
    <div class="mac-head">
        <div class="mac-head-text">
            <div class="mac-kicker">${esc(a.senderName || 'National Weather Service')}</div>
            <div class="mac-event">${esc(a.event)}</div>
        </div>
        ${a.detBadge ? `<div class="mac-detection-badge ${a.detBadge.cls}">${esc(a.detBadge.text)}</div>` : ''}
    </div>
    <div class="mac-timebar">
        <div class="mac-expires ${expClass}">
            <span class="mac-label">EXPIRES IN</span>
            <span class="mac-expires-val">${esc(a.expiresIn)}</span>
        </div>
        ${a.expiresAt ? `<div class="mac-until">UNTIL ${esc(a.expiresAt)}</div>` : ''}
    </div>
    <div class="mac-stats-row">${statsHtml}</div>
    <div class="mac-details">${detailsHtml}</div>
</div>`;

    // Compare without the animation class so a countdown tick doesn't re-animate
    if (card._html && card._html.replace(' is-new', '') === html.replace(' is-new', '')) return;
    setHTML(card, html);
    card.dataset.alertId = String(a.id);
}

const SIDE_MAX = 5;

function renderSideStack() {
    const stack = document.getElementById('af-side-stack');
    if (!stack) return;

    const priority = getPriorityAlert();
    const others = allAlerts.filter(a => !priority || a.id !== priority.id);

    if (others.length === 0) {
        setHTML(stack, '');
        return;
    }

    let html = `<div class="af-side-label">OTHER ACTIVE WARNINGS</div>`;
    others.slice(0, SIDE_MAX).forEach(a => {
        html += `<div class="side-alert-card cat-${a.category}${a.expiringSoon ? ' exp-soon' : ''}">
            <div class="sac-main">
                <div class="sac-event">${esc(a.event)}</div>
                <div class="sac-area">${a.areas.slice(0, 3).map(esc).join(' · ')}</div>
            </div>
            <div class="sac-exp"><small>EXPIRES</small>${esc(a.expiresIn)}</div>
        </div>`;
    });
    if (others.length > SIDE_MAX) {
        html += `<div class="af-side-more">+ ${others.length - SIDE_MAX} MORE IN EFFECT</div>`;
    }
    setHTML(stack, html);
}

// ── RENDER: SCENE 2 — CURRENT SITUATION ─────────────────────────
const CS_MAX_ROWS = 9;

const STATE_NAMES = {
    AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado',
    CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia',
    HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois', IN: 'Indiana', IA: 'Iowa', KS: 'Kansas',
    KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts',
    MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana',
    NE: 'Nebraska', NV: 'Nevada', NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico',
    NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma',
    OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
    TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington',
    WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming', PR: 'Puerto Rico', GU: 'Guam',
    VI: 'U.S. Virgin Islands', AS: 'American Samoa',
};

// "Payne, OK; Lincoln, OK" → counties without the repeated state + "Oklahoma".
// Multi-state warnings keep the suffixes and list the states ("OK / TX").
function splitAreas(a) {
    const states = [];
    const names = a.areas.map(s => {
        const m = s.match(/^(.*),\s*([A-Z]{2})$/);
        if (!m) return s;
        if (!states.includes(m[2])) states.push(m[2]);
        return m[1];
    });
    if (states.length === 1) return { counties: names, state: STATE_NAMES[states[0]] || states[0] };
    if (states.length > 1)   return { counties: a.areas, state: states.map(s => states.length === 2 ? (STATE_NAMES[s] || s) : s).join(' / ') };
    return { counties: a.areas, state: a.stateCode !== 'N/A' ? (STATE_NAMES[a.stateCode] || a.stateCode) : '' };
}

function renderSceneCurrentSituation() {
    renderCSColumn('tor', alerts.tornado, STATE.filters.tornado);
    renderCSColumn('sev', alerts.severe,  STATE.filters.severe);
    renderCSColumn('fld', alerts.flood,   STATE.filters.flood);

    const totalEl = document.getElementById('cs-total');
    if (totalEl) {
        const n = allAlerts.length;
        totalEl.textContent = n === 0
            ? 'No tornado, severe thunderstorm or flash flood warnings in effect'
            : `${n} active warning${n === 1 ? '' : 's'} from the National Weather Service`;
    }
}

function renderCSColumn(key, alertList, enabled) {
    const countEl = document.getElementById(`cs-${key}-count`);
    const listEl  = document.getElementById(`cs-${key}-list`);
    if (!countEl || !listEl) return;

    // A filtered-out category shows "—", never a misleading 0
    countEl.textContent = enabled ? alertList.length : '—';

    if (alertList.length === 0) {
        setHTML(listEl, `<div class="cs-no-active">${enabled ? 'No warnings in effect' : 'Not shown'}</div>`);
        return;
    }

    let html = alertList.slice(0, CS_MAX_ROWS).map(a => {
        const { counties, state } = splitAreas(a);
        const shown = counties.slice(0, 4).map(esc).join(' · ');
        const more  = counties.length > 4 ? ` <span class="more">+${counties.length - 4}</span>` : '';
        // Only call out tags that change the story — not routine "radar indicated"
        const b = a.detBadge;
        const tag = b && (b.cls !== 'badge-radar' || /DAMAGE/.test(b.text)) ? b.text : '';
        return `<div class="cs-row${a.expiringSoon ? ' exp-soon' : ''}">
            <div class="cs-row-areas">${shown}${more}</div>
            <div class="cs-row-meta">
                ${state ? `<span class="cs-row-state">${esc(state)}</span>` : ''}
                ${tag ? `<span class="cs-row-tag">${esc(tag)}</span>` : ''}
                <span class="cs-row-until">Until <b>${esc(a.expiresAt || a.expiresIn)}</b></span>
            </div>
        </div>`;
    }).join('');
    if (alertList.length > CS_MAX_ROWS) {
        html += `<div class="cs-more">+ ${alertList.length - CS_MAX_ROWS} more in effect</div>`;
    }
    setHTML(listEl, html);
}

function renderUpdatedStamp() {
    const el = document.getElementById('cs-updated');
    if (el) el.innerHTML = `<strong>UPDATED ${esc(fmtTime(new Date()))}</strong>${DEMO ? 'Demo data' : 'Source: National Weather Service'}`;
}

// ── RENDER: TICKER ───────────────────────────────────────────────
// Scroll speed in pixels per second, so long and short tickers read
// at the same pace.
const TICKER_SPEEDS = { slow: 70, medium: 110, fast: 170 };

function renderTicker() {
    let half;
    if (allAlerts.length === 0) {
        half = '<span class="t-msg">NO ACTIVE SEVERE WEATHER WARNINGS NATIONWIDE AT THIS TIME</span><span class="t-sep"></span>';
    } else {
        half = allAlerts.map(a => {
            const areas = a.areas.slice(0, 3).map(esc).join(' · ');
            const until = a.expiresAt ? `<span class="t-exp">UNTIL ${esc(a.expiresAt)}</span>` : '';
            return `<span class="t-item ${CAT_SHORT[a.category]}"><span class="t-tag">${esc(a.event.toUpperCase())}</span><span class="t-area">${areas}</span>${until}</span><span class="t-sep"></span>`;
        }).join('');
    }

    for (const prefix of ['af', 'cs']) {
        const bar   = document.getElementById(`${prefix}-ticker-bar`);
        const track = document.getElementById(`${prefix}-ticker-track`);
        if (!bar || !track) continue;

        bar.style.opacity = STATE.ticker.enabled ? '1' : '0';
        // Two identical halves → translateX(-50%) loops seamlessly
        setHTML(track, half + half);
        sizeTicker(track);
    }
}

function sizeTicker(track) {
    const pxPerSec = TICKER_SPEEDS[STATE.ticker.speed] || TICKER_SPEEDS.medium;
    const halfWidth = track.scrollWidth / 2;
    if (halfWidth > 0) track.style.animationDuration = (halfWidth / pxPerSec).toFixed(1) + 's';
}

// ── RENDER: CAM LOCATIONS ────────────────────────────────────────
function renderCamLocations() {
    // Area names from NWS already include the state ("Payne, OK")
    for (let i = 0; i < 3; i++) {
        const el = document.getElementById(`cam-loc-${i}`);
        const a = allAlerts[i];
        if (el) el.textContent = (a && a.areas[0]) || 'STANDBY';
    }
}

// ── SCENE SWITCHING ──────────────────────────────────────────────
const TRANSITION_MS = { fast: 450, medium: 750, slow: 1100 };
const EASE_IN_OUT   = 'cubic-bezier(0.65, 0, 0.35, 1)';
let activeTransition = null;

function switchScene(sceneName, animate = false) {
    if (sceneName !== 'alert-focus' && sceneName !== 'current-situation') {
        console.error('switchScene: invalid sceneName:', sceneName);
        return;
    }
    // A new switch mid-transition snaps the running one to its end state
    if (activeTransition) activeTransition.finish();

    const to    = document.getElementById(`scene-${sceneName}`);
    const from  = document.querySelector('.scene.scene-active');
    const layer = document.getElementById('scene-transition');
    if (!to || from === to) return;

    const style = animate ? STATE.transition.style : 'cut';
    const ms    = TRANSITION_MS[STATE.transition.duration] || TRANSITION_MS.medium;

    const anims  = [];
    const timers = [];
    const t = {
        finish() {
            timers.forEach(clearTimeout);
            anims.forEach(a => a.cancel());
            document.querySelectorAll('.scene').forEach(s => {
                s.classList.toggle('scene-active', s === to);
                s.classList.remove('scene-top');
            });
            if (layer) delete layer.dataset.mode;
            if (activeTransition === t) activeTransition = null;
        }
    };

    if (style === 'cut' || !from || !to.animate || !layer) { t.finish(); return; }
    activeTransition = t;

    const run = (el, keyframes, opts) => anims.push(el.animate(keyframes, { easing: EASE_IN_OUT, ...opts }));

    if (style === 'stinger') {
        // Brand-colored panel leads in, logo panel follows; scenes swap while covered.
        // Easing sits on each keyframe so every move accelerates and settles.
        const total = Math.round(ms * 2.2);
        const X = 2400;
        layer.dataset.mode = 'stinger';
        run(layer.querySelector('.st-panel-a'), [
            { transform: `translateX(${-X}px)`, offset: 0, easing: EASE_IN_OUT },
            { transform: 'translateX(0)',       offset: 0.40, easing: EASE_IN_OUT },
            { transform: 'translateX(0)',       offset: 0.62, easing: EASE_IN_OUT },
            { transform: `translateX(${X}px)`,  offset: 1 },
        ], { duration: total, easing: 'linear' });
        run(layer.querySelector('.st-panel-b'), [
            { transform: `translateX(${-X}px)`, offset: 0, easing: EASE_IN_OUT },
            { transform: `translateX(${-X}px)`, offset: 0.06, easing: EASE_IN_OUT },
            { transform: 'translateX(0)',       offset: 0.44, easing: EASE_IN_OUT },
            { transform: 'translateX(0)',       offset: 0.56, easing: EASE_IN_OUT },
            { transform: `translateX(${X}px)`,  offset: 0.94 },
            { transform: `translateX(${X}px)`,  offset: 1 },
        ], { duration: total, easing: 'linear' });
        timers.push(setTimeout(() => {
            from.classList.remove('scene-active');
            to.classList.add('scene-active');
        }, total * 0.5));
    } else {
        to.classList.add('scene-active', 'scene-top');
        if (style === 'wipe') {
            layer.dataset.mode = 'wipe';
            run(to, [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }], { duration: ms });
            // Clip the outgoing scene in step so it can't show through transparent areas
            run(from, [{ clipPath: 'inset(0 0 0 0%)' }, { clipPath: 'inset(0 0 0 100%)' }], { duration: ms, fill: 'forwards' });
            run(layer.querySelector('.st-edge'), [{ transform: 'translateX(-10px)' }, { transform: 'translateX(1920px)' }], { duration: ms });
        } else if (style === 'slide') {
            run(to,   [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }],     { duration: ms });
            run(from, [{ transform: 'translateX(0)' },    { transform: 'translateX(-100%)' }], { duration: ms, fill: 'forwards' });
        } else { // fade
            run(to,   [{ opacity: 0 }, { opacity: 1 }], { duration: ms, easing: 'ease' });
            run(from, [{ opacity: 1 }, { opacity: 0 }], { duration: ms, easing: 'ease', fill: 'forwards' });
        }
    }

    Promise.all(anims.map(a => a.finished))
        .then(() => { if (activeTransition === t) t.finish(); })
        .catch(() => {}); // cancelled by a newer switch
}

// ── APPLY STATE (from BroadcastChannel / WebSocket) ─────────────
function applyState(newState) {
    if (!newState) return;

    const prevScene = STATE.scene;

    // Simple object merge - copy all top-level properties
    if (newState.scene !== undefined) STATE.scene = newState.scene;
    if (newState.priorityAlertId !== undefined) STATE.priorityAlertId = newState.priorityAlertId;
    if (newState.autoRefresh !== undefined) STATE.autoRefresh = newState.autoRefresh;
    if (newState.filters !== undefined) STATE.filters = { ...STATE.filters, ...newState.filters };
    if (newState.ticker !== undefined) STATE.ticker = { ...STATE.ticker, ...newState.ticker };
    if (newState.banner !== undefined) STATE.banner = { ...STATE.banner, ...newState.banner };
    if (newState.panels !== undefined) STATE.panels = { ...STATE.panels, ...newState.panels };
    if (Array.isArray(newState.streams)) STATE.streams = newState.streams.slice(0, 4);
    if (newState.branding !== undefined) STATE.branding = { ...STATE.branding, ...newState.branding };
    if (newState.transition !== undefined) STATE.transition = { ...STATE.transition, ...newState.transition };
    if (newState.branding !== undefined || newState.transition !== undefined) saveLook();

    // Re-filter alerts based on new filter settings
    applyFilters();

    renderBranding();
    if (STATE.scene !== prevScene) switchScene(STATE.scene, true);

    renderAll();
}

// ── BRANDING ─────────────────────────────────────────────────────
function loadLook() {
    try {
        const saved = JSON.parse(localStorage.getItem(LOOK_KEY) || 'null');
        if (saved && saved.branding)   STATE.branding   = { ...STATE.branding,   ...saved.branding };
        if (saved && saved.transition) STATE.transition = { ...STATE.transition, ...saved.transition };
    } catch (_) {}
}

function saveLook() {
    try { localStorage.setItem(LOOK_KEY, JSON.stringify({ branding: STATE.branding, transition: STATE.transition })); } catch (_) {}
}

// Blend a #rrggbb color toward white (amount 0–1)
function lighten(hex, amount) {
    const n = parseInt(hex.slice(1), 16);
    const mix = (c) => Math.round(c + (255 - c) * amount);
    return `rgb(${mix(n >> 16)}, ${mix((n >> 8) & 255)}, ${mix(n & 255)})`;
}

function renderBranding() {
    const b = STATE.branding;
    const root = document.getElementById('overlay-root');
    const color = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#2f7bff';
    if (root) {
        root.style.setProperty('--ov-brand', color);
        root.style.setProperty('--ov-brand-lite', lighten(color, 0.5));
    }

    const mark = b.logo
        ? `<img src="${esc(b.logo)}" alt="">`
        : '<svg><use href="#i-radar"/></svg>';
    const words = (b.name || b.accentWord)
        ? `<span>${esc(b.name)}<b>${esc(b.accentWord)}</b></span>`
        : '';
    const html = mark + words;
    document.querySelectorAll('.bn-brand, .st-brand').forEach(el => setHTML(el, html));

    const label = (b.tickerLabel || '').trim() || 'WEATHER ALERTS';
    document.querySelectorAll('.ticker-label').forEach(el => {
        if (el.textContent !== label) el.textContent = label;
    });
}

function applyFilters() {
    // Filter from the unfiltered list so re-enabling a category brings its alerts back
    alerts.tornado = rawAlerts.filter(a => a.category === 'tornado' && STATE.filters.tornado);
    alerts.severe  = rawAlerts.filter(a => a.category === 'severe'  && STATE.filters.severe);
    alerts.flood   = rawAlerts.filter(a => a.category === 'flood'   && STATE.filters.flood);
    allAlerts      = [...alerts.tornado, ...alerts.severe, ...alerts.flood];
}

// ── API ERROR ────────────────────────────────────────────────────
function showApiError() {
    const el = document.getElementById('api-error-overlay');
    if (el) el.classList.add('visible');
}
function hideApiError() {
    const el = document.getElementById('api-error-overlay');
    if (el) el.classList.remove('visible');
}

// ── BROADCAST CHANNEL ────────────────────────────────────────────
// Version of the overlay files this page loaded with (sent by server.js)
let loadedVersion = null;

function handleMessage(msg) {
    if (!msg || !msg.type) return;
    switch (msg.type) {
        case 'STATE':   applyState(msg.state); break;
        case 'REFRESH': fetchAlerts();         break;
        case 'RELOAD':  location.reload();     break;
        case 'VERSION':
            // Overlay files were updated on the server — pick them up automatically.
            // After reloading, the control panel re-sends its state on our HELLO.
            if (loadedVersion === null) loadedVersion = msg.version;
            else if (msg.version !== loadedVersion) location.reload();
            break;
    }
}

function initBroadcastChannel() {
    try {
        bc = new BroadcastChannel(CHANNEL_NAME);
        bc.onmessage = (e) => handleMessage(e.data);
    } catch (err) {
        // BroadcastChannel not supported — use localStorage fallback
        window.addEventListener('storage', (e) => {
            if (e.key !== CHANNEL_NAME + '_msg') return;
            try { handleMessage(JSON.parse(e.newValue || '{}')); }
            catch (parseErr) { console.error('Overlay: Error parsing localStorage message:', parseErr); }
        });
    }
}

function sendStatus() {
    const payload = {
        type: 'STATUS',
        connected: apiOk,
        alertCounts: {
            tornado: alerts.tornado.length,
            severe:  alerts.severe.length,
            flood:   alerts.flood.length,
        },
        lastUpdate: new Date().toISOString()
    };
    if (bc) {
        try { bc.postMessage(payload); } catch (_) {}
    } else {
        try { localStorage.setItem(CHANNEL_NAME + '_status', JSON.stringify(payload)); } catch (_) {}
    }
    if (ws && ws.readyState === 1 /* OPEN */) {
        try { ws.send(JSON.stringify(payload)); } catch (_) {}
    }
}

// ── WEBSOCKET (to control panel via relay) ───────────────────────
function initWebSocket() {
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    try {
        ws = new WebSocket(WS_URL);
    } catch (err) {
        console.log('Overlay: WebSocket construct failed, retrying in 2s:', err.message);
        wsReconnectTimer = setTimeout(initWebSocket, 2000);
        return;
    }

    ws.onopen = () => {
        console.log('Overlay: WebSocket connected to', WS_URL);
        // Announce ourselves so the control panel re-sends its current
        // STATE (covers the case where OBS loads after the controls).
        try { ws.send(JSON.stringify({ type: 'HELLO' })); } catch (_) {}
        sendStatus();
    };

    ws.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch (_) { return; }
        handleMessage(msg);
    };

    ws.onclose = () => {
        ws = null;
        wsReconnectTimer = setTimeout(initWebSocket, 2000);
    };

    ws.onerror = () => {
        // onclose follows — suppress noise here.
    };
}

// ── CLOCK ────────────────────────────────────────────────────────
function updateClocks() {
    const now = new Date();
    const timeStr = fmtTime(now);
    const dateStr = now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase();

    for (const prefix of ['af', 'cs']) {
        const t = document.getElementById(`${prefix}-ticker-time`);
        const d = document.getElementById(`${prefix}-ticker-date`);
        if (t && t.textContent !== timeStr) t.textContent = timeStr;
        if (d && d.textContent !== dateStr) d.textContent = dateStr;
    }
}

// ── DEMO DATA (?demo=1) ──────────────────────────────────────────
const DEMO_T0 = Date.now();
const DEMO_ALERTS = [
    { event: 'Tornado Warning', areas: 'Payne, OK; Lincoln, OK; Creek, OK', office: 'NWS Norman OK', min: 38,
      params: { tornadoDetection: 'OBSERVED', hailSize: '1.75', maxWindGust: '80 MPH' }, certainty: 'Observed', severity: 'Extreme' },
    { event: 'Tornado Warning', areas: 'Lowndes, MS; Noxubee, MS', office: 'NWS Jackson MS', min: 12,
      params: { tornadoDetection: 'RADAR INDICATED', hailSize: '1.00' }, certainty: 'Possible', severity: 'Extreme' },
    { event: 'Severe Thunderstorm Warning', areas: 'Tulsa, OK; Wagoner, OK; Rogers, OK; Okmulgee, OK; Mayes, OK', office: 'NWS Tulsa OK', min: 44,
      params: { maxWindGust: '70 MPH', hailSize: '1.25', windThreat: 'RADAR INDICATED', hailThreat: 'RADAR INDICATED', thunderstormDamageThreat: 'CONSIDERABLE' }, severity: 'Severe' },
    { event: 'Severe Thunderstorm Warning', areas: 'Sebastian, AR; Crawford, AR', office: 'NWS Tulsa OK', min: 55,
      params: { maxWindGust: '60 MPH', hailSize: '1.00', windThreat: 'RADAR INDICATED', hailThreat: 'RADAR INDICATED' }, severity: 'Severe' },
    { event: 'Severe Thunderstorm Warning', areas: 'Dallas, TX; Ellis, TX; Kaufman, TX', office: 'NWS Fort Worth TX', min: 72,
      params: { maxWindGust: '60 MPH', hailSize: '0.75', windThreat: 'OBSERVED', hailThreat: 'RADAR INDICATED' }, severity: 'Severe' },
    { event: 'Severe Thunderstorm Warning', areas: 'Shelby, TN; Fayette, TN', office: 'NWS Memphis TN', min: 31,
      params: { maxWindGust: '60 MPH', windThreat: 'RADAR INDICATED' }, severity: 'Severe' },
    { event: 'Flash Flood Warning', areas: 'Harris, TX; Fort Bend, TX', office: 'NWS Houston/Galveston TX', min: 160,
      params: { flashFloodDetection: 'RADAR INDICATED', NWSheadline: 'FLASH FLOOD WARNING FOR HARRIS AND FORT BEND COUNTIES — 2 TO 4 INCHES OF RAIN HAVE FALLEN' }, severity: 'Severe' },
    { event: 'Flash Flood Warning', areas: 'Jefferson, AL', office: 'NWS Birmingham AL', min: 110,
      params: { flashFloodDetection: 'OBSERVED' }, certainty: 'Observed', severity: 'Severe' },
];

function buildDemoFeatures() {
    return DEMO_ALERTS.map((d, i) => {
        const areas = d.areas.split(';');
        const params = {};
        for (const [k, v] of Object.entries(d.params)) params[k] = [v];
        return {
            id: `demo-${i}`,
            properties: {
                event: d.event,
                areaDesc: d.areas,
                senderName: d.office,
                sent: new Date(DEMO_T0 - (8 + i * 3) * 60000).toISOString(),
                expires: new Date(DEMO_T0 + d.min * 60000).toISOString(),
                certainty: d.certainty || 'Likely',
                severity: d.severity,
                parameters: params,
                geocode: { UGC: areas.map((_, j) => `Z${j}`) },
            }
        };
    });
}

// ── ESCAPE UTILITY ───────────────────────────────────────────────
function esc(str) {
    if (!str) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

// ── INIT ─────────────────────────────────────────────────────────
function init() {
    // ?scene=current-situation picks the starting scene (control panel can still switch it)
    const startScene = PARAMS.get('scene');
    if (startScene === 'alert-focus' || startScene === 'current-situation') STATE.scene = startScene;

    loadLook();
    renderBranding();

    initBroadcastChannel();
    initWebSocket();
    switchScene(STATE.scene);

    // Initial fetch
    fetchAlerts();

    // Auto-refresh
    refreshTimer = setInterval(() => {
        if (STATE.autoRefresh) fetchAlerts();
    }, REFRESH_MS);

    // Banner rotation
    bannerTimer = setInterval(rotateBanner, BANNER_ROTATE);

    // Clock
    updateClocks();
    clockTimer = setInterval(updateClocks, 1000);

    // Ticker widths change once web fonts finish loading
    if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(() => {
            document.querySelectorAll('.ticker-track').forEach(sizeTicker);
        });
    }
}

document.addEventListener('DOMContentLoaded', init);
