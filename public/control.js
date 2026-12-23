/* ================================================================
   STORMCENTER — control.js
   Control Panel Logic
   Handles: UI controls, state management, NWS data, sync
   Copyright (c) 2026 Echo Radar WX. All rights reserved.
   Protected by Coders Protection and the U.S. Copyright Act,
   17 U.S.C. § 101 et seq. No license is granted — see LICENSE.
   ================================================================ */
'use strict';

// ── CONSTANTS ────────────────────────────────────────────────────
const NWS_URL      = 'https://api.weather.gov/alerts/active?event=Tornado%20Warning,Severe%20Thunderstorm%20Warning,Flash%20Flood%20Warning&status=actual&message_type=alert,update';
const REFRESH_MS   = 60000;
const CHANNEL_NAME = 'stormcenter-v1';
// WebSocket relay — reaches overlay.html running inside OBS's
// embedded browser (BroadcastChannel/localStorage do NOT cross that
// process boundary). Override with ?ws=ws://HOST:PORT in the URL.
const WS_URL = (() => {
    try {
        const p = new URLSearchParams(location.search).get('ws');
        if (p) return p;
        if (location.protocol === 'https:' || location.protocol === 'http:') {
            const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
            return `${proto}//${location.host}/ws`;
        }
    } catch (_) {}
    return 'ws://localhost:8787/ws';
})();

// ── STATE ────────────────────────────────────────────────────────
let STATE = {
    scene:           'alert-focus',
    filters:         { tornado: true, severe: true, flood: true },
    priorityAlertId: null,
    ticker:          { enabled: true, speed: 'medium' },
    banner:          { enabled: true, textOverride: '' },
    panels:          { chaserCams: true, alertPanel: true },
    streams:         ['', '', '', ''],
    autoRefresh:     true,
    branding:        null,   // filled from DEFAULT_BRANDING / saved settings in loadLook()
    transition:      { style: 'fade', duration: 'medium' }
};

const DEFAULT_BRANDING = { name: 'STORM', accentWord: 'CENTER', color: '#2f7bff', logo: '', tickerLabel: 'WEATHER ALERTS' };
// Branding + transition survive reloads of the control panel
const LOOK_KEY = 'stormcenter-control-look';

// ── RUNTIME ──────────────────────────────────────────────────────
let alerts     = { tornado: [], severe: [], flood: [] };
let allAlerts  = [];
let bc         = null;
let refreshTimer    = null;
let countdownTimer  = null;
let countdown       = 60;
let overlayStatus   = null;
let ws              = null;
let wsReconnectTimer = null;

// ── BROADCAST CHANNEL ────────────────────────────────────────────
function initBC() {
    try {
        bc = new BroadcastChannel(CHANNEL_NAME);
        console.log('Control: BroadcastChannel created successfully');
        bc.onmessage = (e) => {
            if (e.data && e.data.type === 'STATUS') {
                overlayStatus = e.data;
                updateStatusUI(true, e.data.lastUpdate);
            }
        };
    } catch (err) {
        console.log('Control: BroadcastChannel not supported, using localStorage fallback:', err);
        // localStorage fallback
        window.addEventListener('storage', (e) => {
            if (e.key === CHANNEL_NAME + '_status') {
                try {
                    overlayStatus = JSON.parse(e.newValue || '{}');
                    updateStatusUI(true, overlayStatus.lastUpdate);
                } catch (_) {}
            }
        });
    }
}

function sendEverywhere(msg) {
    // Same-browser transport (works when control + overlay are in the
    // same Chrome window during local testing).
    if (bc) {
        try { bc.postMessage(msg); } catch (_) {}
    } else {
        try { localStorage.setItem(CHANNEL_NAME + '_msg', JSON.stringify(msg)); } catch (_) {}
    }
    // Cross-process transport for OBS — REQUIRED for scene switches to
    // reach the OBS browser source, which lives in a separate process.
    if (ws && ws.readyState === 1 /* OPEN */) {
        try { ws.send(JSON.stringify(msg)); } catch (_) {}
    }
}

function broadcastState() {
    const msg = { type: 'STATE', state: STATE, timestamp: Date.now() };
    console.log('Control: Broadcasting state:', msg);
    sendEverywhere(msg);
}

function broadcastRefresh() {
    sendEverywhere({ type: 'REFRESH' });
}

// ── WEBSOCKET (to overlay in OBS) ────────────────────────────────
function initWebSocket() {
    if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
    try {
        ws = new WebSocket(WS_URL);
    } catch (err) {
        console.log('Control: WebSocket construct failed, retrying in 2s:', err.message);
        wsReconnectTimer = setTimeout(initWebSocket, 2000);
        return;
    }

    ws.onopen = () => {
        console.log('Control: WebSocket connected to', WS_URL);
        updateRelayPill(true);
        // Push current state immediately so an already-open overlay syncs.
        broadcastState();
    };

    ws.onmessage = (e) => {
        let msg;
        try { msg = JSON.parse(e.data); } catch (_) { return; }
        if (!msg || !msg.type) return;
        if (msg.type === 'STATUS') {
            overlayStatus = msg;
            updateStatusUI(true, msg.lastUpdate);
        } else if (msg.type === 'HELLO') {
            // Overlay (re)connected — re-send our state so it syncs.
            broadcastState();
        } else if (msg.type === 'APP_STATUS') {
            renderAppStatus(msg);
        } else if (msg.type === 'VERSION') {
            // Files updated on the server: reload, keeping the live state
            if (loadedVersion === null) loadedVersion = msg.version;
            else if (msg.version !== loadedVersion) reloadKeepingState();
        }
    };

    ws.onclose = () => {
        console.log('Control: WebSocket closed, retrying in 2s');
        ws = null;
        updateRelayPill(false);
        wsReconnectTimer = setTimeout(initWebSocket, 2000);
    };

    ws.onerror = () => {
        // onclose will follow; nothing to do here beyond quieting the log.
    };
}

// ── LIVE UPDATE ──────────────────────────────────────────────────
// Scene, filters, streams etc. aren't saved anywhere else, so carry them
// across an automatic reload; otherwise the reload would push defaults
// to the overlay on air.
const RELOAD_STATE_KEY = 'stormcenter-reload-state';
let loadedVersion = null;

function reloadKeepingState() {
    try { sessionStorage.setItem(RELOAD_STATE_KEY, JSON.stringify(STATE)); } catch (_) {}
    location.reload();
}

function restoreStateAfterReload() {
    try {
        const saved = JSON.parse(sessionStorage.getItem(RELOAD_STATE_KEY) || 'null');
        sessionStorage.removeItem(RELOAD_STATE_KEY);
        if (saved) STATE = { ...STATE, ...saved };
    } catch (_) {}
}

// Make the controls match STATE (used after a restore)
function syncControlsToState() {
    const tog = (id, on) => document.getElementById(id)?.classList.toggle('on', !!on);
    tog('tog-tornado', STATE.filters.tornado);
    tog('tog-severe', STATE.filters.severe);
    tog('tog-flood', STATE.filters.flood);
    tog('tog-ticker', STATE.ticker.enabled);
    tog('tog-banner', STATE.banner.enabled);
    tog('tog-cams', STATE.panels.chaserCams);
    tog('tog-alertpanel', STATE.panels.alertPanel);
    tog('tog-autorefresh', STATE.autoRefresh);
    document.querySelectorAll('.speed-btn').forEach(b => b.classList.toggle('active', b.dataset.speed === STATE.ticker.speed));
    document.querySelectorAll('.scene-btn').forEach(b => b.classList.toggle('active', b.dataset.scene === STATE.scene));
    const banner = document.getElementById('banner-override');
    if (banner) banner.value = STATE.banner.textOverride || '';
    document.querySelectorAll('.stream-input').forEach(input => {
        input.value = (STATE.streams || [])[parseInt(input.dataset.slot, 10)] || '';
    });
}

// ── APP VERSION / UPDATES (StormCenter.exe) ──────────────────────
function renderAppStatus(s) {
    const versionEl = document.getElementById('app-version');
    const banner    = document.getElementById('update-banner');
    const text      = document.getElementById('update-banner-text');
    const restart   = document.getElementById('btn-update-restart');
    const link      = document.getElementById('update-download-link');
    if (!versionEl || !banner) return;

    const u = s.update || {};
    if (s.mode === 'dev') {
        versionEl.textContent = 'DEV MODE';
        versionEl.title = 'Running from node server.js — updates come from the files on disk';
    } else {
        versionEl.textContent = u.state === 'downloading' ? `v${s.version} · DOWNLOADING UPDATE…` : `v${s.version}`;
        versionEl.title = u.state === 'error' ? 'Could not check for updates (no internet?)' : (u.message || 'Up to date');
    }

    const showRestart = u.state === 'restart-required';
    const showManual  = u.state === 'manual';
    banner.hidden  = !(showRestart || showManual);
    restart.hidden = !showRestart;
    link.hidden    = !showManual;
    document.body.classList.toggle('has-update-banner', !banner.hidden);
    if (showRestart) {
        text.innerHTML = `StormCenter v${esc(u.latest)} is ready to install.`
            + '<small>Restarting takes a few seconds — OBS and this page reconnect on their own.</small>';
        restart.disabled = false;
        restart.textContent = 'RESTART TO UPDATE';
    } else if (showManual) {
        text.innerHTML = `StormCenter v${esc(u.latest)} is available.`
            + '<small>It couldn\'t be installed automatically — download the new StormCenter.exe and replace the old one.</small>';
        link.href = u.releaseUrl || '#';
    }
}

function updateRelayPill(connected) {
    const el = document.getElementById('relay-status');
    if (!el) return;
    el.textContent = connected ? 'RELAY: CONNECTED' : 'RELAY: OFFLINE';
    el.style.color = connected ? 'var(--fld-green)' : 'var(--tor-red)';
}

// ── NWS FETCH ────────────────────────────────────────────────────
function getCategory(eventName) {
    if (!eventName) return null;
    const e = eventName.toLowerCase();
    if (e.includes('tornado'))             return 'tornado';
    if (e.includes('severe thunderstorm')) return 'severe';
    if (e.includes('flash flood'))         return 'flood';
    return null;
}

function parseAlert(feature) {
    const p   = feature.properties;
    const par = p.parameters || {};
    const firstParam = (key) => (par[key] && par[key][0]) || null;

    const expiresRaw  = p.expires || p.ends || null;
    const expiresDate = expiresRaw ? new Date(expiresRaw) : null;
    const diffMs      = expiresDate ? (expiresDate - Date.now()) : 0;
    const diffMin     = Math.max(0, Math.floor(diffMs / 60000));
    const expText = diffMs <= 0 ? 'EXPIRED'
        : diffMin < 60 ? `${diffMin} MIN`
        : `${Math.floor(diffMin / 60)}H ${String(diffMin % 60).padStart(2, '0')}M`;

    const areas = (p.areaDesc || '').split(';').map(s => s.trim()).filter(Boolean);

    let stateCode = 'N/A';
    const sn = p.senderName || '';
    const snParts = sn.trim().split(/\s+/);
    const last = snParts[snParts.length - 1];
    if (/^[A-Z]{2}$/.test(last)) stateCode = last;

    const nwsHdl = firstParam('NWSheadline');

    // Detection
    const torDetect = firstParam('tornadoDetection');
    const windThreat= firstParam('windThreat');
    const damThreat = firstParam('thunderstormDamageThreat');
    const fldDetect = firstParam('flashFloodDetection');
    let detText = torDetect || fldDetect || damThreat || windThreat || '';
    if (!detText && (p.certainty || '').toLowerCase() === 'observed') detText = 'OBSERVED';

    return {
        id:          feature.id || p.id,
        event:       p.event || 'Warning',
        category:    getCategory(p.event),
        stateCode,
        areas,
        areaDesc:    p.areaDesc || '',
        headline:    nwsHdl || p.headline || p.event || '',
        expiresIn:   expText,
        expiresAt:   expiresDate ? expiresDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).toUpperCase() : '',
        expired:     diffMs <= 0,
        expiringSoon: diffMs > 0 && diffMs < 15 * 60000,
        severity:    p.severity || '',
        certainty:   p.certainty || '',
        senderName:  sn,
        detText,
        windGust:    firstParam('maxWindGust'),
        hailSize:    firstParam('hailSize'),
    };
}

async function fetchAlerts() {
    updateStatusUI('loading');
    try {
        const res = await fetch(NWS_URL, {
            headers: { 'User-Agent': '(StormCenter Control, contact@stormcenter.app)', 'Accept': 'application/geo+json' }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();

        const parsed = (data.features || []).map(parseAlert).filter(a => !a.expired && a.category);
        alerts.tornado = parsed.filter(a => a.category === 'tornado' && STATE.filters.tornado);
        alerts.severe  = parsed.filter(a => a.category === 'severe'  && STATE.filters.severe);
        alerts.flood   = parsed.filter(a => a.category === 'flood'   && STATE.filters.flood);
        allAlerts      = [...alerts.tornado, ...alerts.severe, ...alerts.flood];

        updateStatusUI('connected');
        renderAll();
        broadcastRefresh(); // Tell overlay to also refresh
        countdown = 60;

    } catch (e) {
        console.error('Fetch error:', e);
        updateStatusUI('error');
    }
}

// ── STATUS UI ────────────────────────────────────────────────────
function updateStatusUI(state, lastUpdate) {
    const pill  = document.getElementById('status-pill');
    const dot   = document.getElementById('status-dot');
    const text  = document.getElementById('status-text');
    const upd   = document.getElementById('last-update-display');
    const cpLast = document.getElementById('cp-last-fetch');

    if (!pill) return;

    if (state === 'connected') {
        pill.className = 'ctrl-status-pill connected';
        dot.className  = 'status-dot pulse-anim';
        text.textContent = 'LIVE DATA CONNECTED';
    } else if (state === 'loading') {
        pill.className = 'ctrl-status-pill loading';
        dot.className  = 'status-dot pulse-anim';
        text.textContent = 'FETCHING DATA...';
    } else if (state === true && lastUpdate) {
        pill.className = 'ctrl-status-pill connected';
        dot.className  = 'status-dot pulse-anim';
        text.textContent = 'LIVE DATA CONNECTED';
    } else {
        pill.className = 'ctrl-status-pill disconnected';
        dot.className  = 'status-dot';
        text.textContent = 'DATA UNAVAILABLE';
    }

    const now = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    if (upd) upd.textContent = now;
    if (cpLast) cpLast.textContent = now;
}

// ── RENDER CONTROL UI ────────────────────────────────────────────
function renderAll() {
    updateFilterCounts();
    updateSummaryBadges();
    renderPriorityList();
    renderAlertLists();
    updateBannerPreview();
}

function updateFilterCounts() {
    const torCount = alerts.tornado.length + (alerts.tornado.length > 0 || !STATE.filters.tornado ? 0 : 0);
    const rawTor = (allAlerts.filter(a => a.category === 'tornado').length);
    const rawSev = (allAlerts.filter(a => a.category === 'severe').length);
    const rawFld = (allAlerts.filter(a => a.category === 'flood').length);

    const el_tor = document.getElementById('tog-tor-count');
    const el_sev = document.getElementById('tog-sev-count');
    const el_fld = document.getElementById('tog-fld-count');
    if (el_tor) el_tor.textContent = alerts.tornado.length;
    if (el_sev) el_sev.textContent = alerts.severe.length;
    if (el_fld) el_fld.textContent = alerts.flood.length;
}

function updateSummaryBadges() {
    const tor = alerts.tornado.length;
    const sev = alerts.severe.length;
    const fld = alerts.flood.length;
    setNum('sum-tor',   tor);
    setNum('sum-sev',   sev);
    setNum('sum-fld',   fld);
    setNum('sum-total', tor + sev + fld);
    setNum('cp-tor-count', tor);
    setNum('cp-sev-count', sev);
    setNum('cp-fld-count', fld);
}

function setNum(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    if (el.textContent != val) {
        el.textContent = val;
        el.style.transform = 'scale(1.2)';
        setTimeout(() => { el.style.transform = ''; el.style.transition = 'transform 0.3s ease'; }, 150);
    }
}

// ── PRIORITY LIST ────────────────────────────────────────────────
function renderPriorityList() {
    const list = document.getElementById('priority-list');
    if (!list) return;

    if (allAlerts.length === 0) {
        list.innerHTML = '<div class="no-alerts-msg">No active warnings to select</div>';
        return;
    }

    list.innerHTML = allAlerts.map(a => {
        const isSel = STATE.priorityAlertId === a.id;
        const areaShort = a.areas.slice(0, 3).join(', ') + (a.areas.length > 3 ? ` +${a.areas.length - 3}` : '');
        return `<div class="priority-item cat-${a.category}${isSel ? ' selected' : ''}"
                     data-alert-id="${escAttr(a.id)}"
                     onclick="selectPriority('${escAttr(a.id)}')">
            <div class="pi-event">${esc(a.event.toUpperCase())}</div>
            <div class="pi-area">${esc(areaShort)}</div>
            <div class="pi-exp">${esc(a.expiresIn)}</div>
            <div class="pi-state" style="font-family:var(--fd);font-weight:700;font-size:11px;color:rgba(255,255,255,0.4);flex-shrink:0;">${esc(a.stateCode)}</div>
            ${isSel ? '<div class="pi-selected-badge">FEATURED</div>' : ''}
        </div>`;
    }).join('');
}

function selectPriority(alertId) {
    if (STATE.priorityAlertId === alertId) {
        // Toggle off
        STATE.priorityAlertId = null;
    } else {
        STATE.priorityAlertId = alertId;
    }
    broadcastState();
    renderPriorityList();
}
window.selectPriority = selectPriority; // expose for onclick

// ── ALERT LISTS ──────────────────────────────────────────────────
function renderAlertLists() {
    renderList('cp-tor-list', alerts.tornado);
    renderList('cp-sev-list', alerts.severe);
    renderList('cp-fld-list', alerts.flood);
}

function renderList(id, alertList) {
    const el = document.getElementById(id);
    if (!el) return;
    if (alertList.length === 0) {
        el.innerHTML = '<div class="no-alerts-msg">No active warnings</div>';
        return;
    }
    el.innerHTML = alertList.map(a => {
        const areaStr = a.areas.slice(0, 3).join('; ') + (a.areas.length > 3 ? ` +${a.areas.length - 3}` : '');
        return `<div class="cp-alert-card cat-${a.category}">
            <div class="cp-alert-card-event">${esc(a.event.toUpperCase())}</div>
            <div class="cp-alert-card-area">${esc(areaStr)}</div>
            <div class="cp-alert-card-footer">
                <div class="cp-alert-card-exp">⏱ EXP: ${esc(a.expiresIn)}</div>
                <div class="cp-alert-card-state">${esc(a.stateCode)}</div>
                ${a.detText ? `<div style="font-family:var(--fd);font-weight:700;font-size:9px;letter-spacing:0.08em;padding:1px 5px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.12);border-radius:2px;color:rgba(255,255,255,0.5);">${esc(a.detText.toUpperCase().substring(0, 16))}</div>` : ''}
            </div>
        </div>`;
    }).join('');
}

// ── BANNER PREVIEW ───────────────────────────────────────────────
function updateBannerPreview() {
    const el = document.getElementById('banner-preview-text');
    if (!el) return;

    const override = STATE.banner.textOverride;
    if (override && override.trim()) {
        el.textContent = '🔒 OVERRIDE: ' + override.trim();
        el.className = 'banner-preview';
        return;
    }

    const topAlert = alerts.tornado[0] || alerts.severe[0] || alerts.flood[0];
    if (!topAlert) {
        el.textContent = 'Auto: NO ACTIVE WARNINGS';
        el.className = 'banner-preview';
        return;
    }

    // Mirrors buildBannerText() in overlay.js
    const more  = topAlert.areas.length > 4 ? ` +${topAlert.areas.length - 4}` : '';
    const until = topAlert.expiresAt ? ` — UNTIL ${topAlert.expiresAt}` : '';
    const text  = `${topAlert.event.toUpperCase()} | ${topAlert.areas.slice(0, 4).join(' · ').toUpperCase()}${more}${until}`;

    el.textContent = 'Auto: ' + text;
    el.className = `banner-preview ${topAlert.category === 'tornado' ? 'tor' : topAlert.category === 'severe' ? 'sev' : 'fld'}`;
}

// ── SCENE SWITCHING ──────────────────────────────────────────────
function setScene(sceneName) {
    STATE.scene = sceneName;
    console.log('Control: Switching scene to', sceneName, 'Broadcasting state:', STATE);
    broadcastState();

    document.querySelectorAll('.scene-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.scene === sceneName);
    });
}

// ── FILTER TOGGLES ───────────────────────────────────────────────
function applyFiltersToLists(rawAlerts) {
    alerts.tornado = rawAlerts.filter(a => a.category === 'tornado' && STATE.filters.tornado);
    alerts.severe  = rawAlerts.filter(a => a.category === 'severe'  && STATE.filters.severe);
    alerts.flood   = rawAlerts.filter(a => a.category === 'flood'   && STATE.filters.flood);
    allAlerts      = [...alerts.tornado, ...alerts.severe, ...alerts.flood];
}

let rawAlerts = [];
function toggleFilter(filterKey, row) {
    STATE.filters[filterKey] = !STATE.filters[filterKey];
    row.classList.toggle('on', STATE.filters[filterKey]);
    applyFiltersToLists(rawAlerts);
    broadcastState();
    renderAll();
}

// ── BRANDING + TRANSITIONS ───────────────────────────────────────
const RADAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="5.5" opacity="0.55"/><path d="M12 12 19 5"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/></svg>';

function loadLook() {
    STATE.branding = { ...DEFAULT_BRANDING };
    try {
        const saved = JSON.parse(localStorage.getItem(LOOK_KEY) || 'null');
        if (saved && saved.branding)   STATE.branding   = { ...STATE.branding,   ...saved.branding };
        if (saved && saved.transition) STATE.transition = { ...STATE.transition, ...saved.transition };
    } catch (_) {}
}

function saveLook() {
    try {
        localStorage.setItem(LOOK_KEY, JSON.stringify({ branding: STATE.branding, transition: STATE.transition }));
    } catch (_) {
        console.warn('Control: could not save branding (logo may be too large for browser storage)');
    }
}

function lookChanged() {
    saveLook();
    renderLookUI();
    broadcastState();
}

function renderLookUI() {
    const b = STATE.branding;
    document.querySelectorAll('#trans-styles .opt-btn').forEach(btn =>
        btn.classList.toggle('active', btn.dataset.trans === STATE.transition.style));
    document.querySelectorAll('#trans-durations .opt-btn').forEach(btn =>
        btn.classList.toggle('active', btn.dataset.dur === STATE.transition.duration));

    // Don't clobber a field the operator is typing in
    const setVal = (id, v) => { const el = document.getElementById(id); if (el && document.activeElement !== el) el.value = v; };
    setVal('brand-name', b.name);
    setVal('brand-accent-word', b.accentWord);
    setVal('brand-ticker', b.tickerLabel);
    setVal('brand-color', b.color);
    setVal('brand-logo-url', b.logo.startsWith('data:') ? '' : b.logo);
    const logoBtn = document.getElementById('brand-logo-btn');
    if (logoBtn) logoBtn.textContent = b.logo.startsWith('data:') ? 'REPLACE UPLOADED LOGO…' : 'UPLOAD IMAGE…';

    document.querySelectorAll('.brand-swatch').forEach(s =>
        s.classList.toggle('active', s.dataset.color.toLowerCase() === b.color.toLowerCase()));

    const preview = document.getElementById('brand-preview');
    if (preview) {
        preview.style.setProperty('--bp-accent', b.color);
        preview.innerHTML = (b.logo ? `<img src="${esc(b.logo)}" alt="">` : RADAR_SVG)
            + `<span>${esc(b.name)}<b>${esc(b.accentWord)}</b></span>`;
    }
}

// Scale an uploaded image down (max 160px tall) and return a PNG data URL
function readLogoFile(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = () => {
            const img = new Image();
            img.onerror = reject;
            img.onload = () => {
                const scale = Math.min(1, 160 / img.height, 640 / img.width);
                const canvas = document.createElement('canvas');
                canvas.width  = Math.max(1, Math.round(img.width * scale));
                canvas.height = Math.max(1, Math.round(img.height * scale));
                canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
                resolve(canvas.toDataURL('image/png'));
            };
            img.src = reader.result;
        };
        reader.readAsDataURL(file);
    });
}

function setupLookControls() {
    document.querySelectorAll('#trans-styles .opt-btn').forEach(btn => btn.addEventListener('click', () => {
        STATE.transition.style = btn.dataset.trans;
        lookChanged();
    }));
    document.querySelectorAll('#trans-durations .opt-btn').forEach(btn => btn.addEventListener('click', () => {
        STATE.transition.duration = btn.dataset.dur;
        lookChanged();
    }));

    // Text fields — debounced so typing doesn't flood the relay
    const bindText = (id, key, transform = v => v) => {
        const el = document.getElementById(id);
        if (!el) return;
        let t = null;
        el.addEventListener('input', () => {
            clearTimeout(t);
            t = setTimeout(() => { STATE.branding[key] = transform(el.value); lookChanged(); }, 250);
        });
    };
    bindText('brand-name', 'name', v => v.toUpperCase());
    bindText('brand-accent-word', 'accentWord', v => v.toUpperCase());
    bindText('brand-ticker', 'tickerLabel', v => v.toUpperCase());
    bindText('brand-logo-url', 'logo', v => v.trim());

    document.querySelectorAll('.brand-swatch').forEach(s => s.addEventListener('click', () => {
        STATE.branding.color = s.dataset.color;
        lookChanged();
    }));
    document.getElementById('brand-color')?.addEventListener('input', (e) => {
        STATE.branding.color = e.target.value;
        lookChanged();
    });

    const fileInput = document.getElementById('brand-logo-file');
    document.getElementById('brand-logo-btn')?.addEventListener('click', () => fileInput && fileInput.click());
    fileInput?.addEventListener('change', async () => {
        const file = fileInput.files && fileInput.files[0];
        fileInput.value = '';
        if (!file) return;
        try {
            STATE.branding.logo = await readLogoFile(file);
            lookChanged();
        } catch (err) {
            console.error('Control: could not read logo image', err);
        }
    });
    document.getElementById('brand-logo-clear')?.addEventListener('click', () => {
        STATE.branding.logo = '';
        lookChanged();
    });

    document.getElementById('brand-reset')?.addEventListener('click', () => {
        STATE.branding = { ...DEFAULT_BRANDING };
        ['brand-name', 'brand-accent-word', 'brand-ticker', 'brand-logo-url'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.blur();
        });
        lookChanged();
    });
}

// ── COUNTDOWN ────────────────────────────────────────────────────
function initCountdown() {
    countdown = 60;
    countdownTimer = setInterval(() => {
        countdown--;
        const el = document.getElementById('cp-countdown');
        if (el) {
            el.textContent = countdown;
            el.className = 'cp-countdown-num' + (countdown <= 10 ? ' urgent' : '');
        }
        if (countdown <= 0) {
            countdown = 60;
            if (STATE.autoRefresh) fetchAlerts();
        }
    }, 1000);
}

// ── EVENT LISTENERS ──────────────────────────────────────────────
function setupEventListeners() {

    // Scene buttons
    const sceneBtns = document.querySelectorAll('.scene-btn');
    console.log('Control: Found', sceneBtns.length, 'scene buttons');
    sceneBtns.forEach(btn => {
        const sceneValue = btn.dataset.scene;
        console.log('Control: Adding listener to button with scene:', sceneValue);
        btn.addEventListener('click', () => {
            console.log('Control: Scene button clicked, scene value:', sceneValue);
            setScene(sceneValue);
        });
    });

    // Filter toggles
    document.getElementById('tog-tornado')?.addEventListener('click', (e) => {
        toggleFilter('tornado', e.currentTarget);
    });
    document.getElementById('tog-severe')?.addEventListener('click', (e) => {
        toggleFilter('severe', e.currentTarget);
    });
    document.getElementById('tog-flood')?.addEventListener('click', (e) => {
        toggleFilter('flood', e.currentTarget);
    });

    // Ticker toggle
    document.getElementById('tog-ticker')?.addEventListener('click', (e) => {
        STATE.ticker.enabled = !STATE.ticker.enabled;
        e.currentTarget.classList.toggle('on', STATE.ticker.enabled);
        broadcastState();
    });

    // Speed buttons
    document.querySelectorAll('.speed-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            STATE.ticker.speed = btn.dataset.speed;
            document.querySelectorAll('.speed-btn').forEach(b => b.classList.toggle('active', b.dataset.speed === STATE.ticker.speed));
            broadcastState();
        });
    });

    // Banner toggle
    document.getElementById('tog-banner')?.addEventListener('click', (e) => {
        STATE.banner.enabled = !STATE.banner.enabled;
        e.currentTarget.classList.toggle('on', STATE.banner.enabled);
        broadcastState();
    });

    // Chaser cams toggle
    document.getElementById('tog-cams')?.addEventListener('click', (e) => {
        STATE.panels.chaserCams = !STATE.panels.chaserCams;
        e.currentTarget.classList.toggle('on', STATE.panels.chaserCams);
        broadcastState();
    });

    // Alert panel toggle
    document.getElementById('tog-alertpanel')?.addEventListener('click', (e) => {
        STATE.panels.alertPanel = !STATE.panels.alertPanel;
        e.currentTarget.classList.toggle('on', STATE.panels.alertPanel);
        broadcastState();
    });

    // Stream source inputs (debounced so we don't rebuild iframes mid-paste)
    document.querySelectorAll('.stream-input').forEach(input => {
        let t = null;
        const push = () => {
            const slot = parseInt(input.dataset.slot, 10);
            if (!Array.isArray(STATE.streams)) STATE.streams = ['', '', '', ''];
            STATE.streams[slot] = input.value.trim();
            broadcastState();
        };
        input.addEventListener('input', () => {
            clearTimeout(t);
            t = setTimeout(push, 400);
        });
        input.addEventListener('change', () => { clearTimeout(t); push(); });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { clearTimeout(t); push(); input.blur(); }
        });
    });
    document.querySelectorAll('.stream-clear').forEach(btn => {
        btn.addEventListener('click', () => {
            const slot = parseInt(btn.dataset.slot, 10);
            const input = document.querySelector(`.stream-input[data-slot="${slot}"]`);
            if (input) input.value = '';
            if (!Array.isArray(STATE.streams)) STATE.streams = ['', '', '', ''];
            STATE.streams[slot] = '';
            broadcastState();
        });
    });

    // Banner override input
    const bannerInput = document.getElementById('banner-override');
    if (bannerInput) {
        bannerInput.addEventListener('input', () => {
            STATE.banner.textOverride = bannerInput.value;
            broadcastState();
            updateBannerPreview();
        });
    }

    // Auto refresh toggle
    document.getElementById('tog-autorefresh')?.addEventListener('click', (e) => {
        STATE.autoRefresh = !STATE.autoRefresh;
        e.currentTarget.classList.toggle('on', STATE.autoRefresh);
        broadcastState();
    });

    // Refresh now
    document.getElementById('btn-refresh')?.addEventListener('click', () => {
        countdown = 60;
        fetchAlerts();
        const el = document.getElementById('cp-countdown');
        if (el) el.textContent = '60';
    });

    // OBS Browser source URL + copy button
    const obsUrl = document.getElementById('obs-url');
    if (obsUrl) {
        obsUrl.value = `${location.origin}/overlay.html`;
        obsUrl.addEventListener('focus', () => obsUrl.select());
    }
    document.getElementById('btn-copy-obs-url')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        try {
            await navigator.clipboard.writeText(obsUrl.value);
        } catch (_) {
            obsUrl.select();
            document.execCommand('copy');
        }
        btn.textContent = 'COPIED';
        setTimeout(() => { btn.textContent = 'COPY'; }, 1500);
    });

    // Install a downloaded app update (StormCenter.exe restarts itself)
    document.getElementById('btn-update-restart')?.addEventListener('click', (e) => {
        e.currentTarget.disabled = true;
        e.currentTarget.textContent = 'RESTARTING…';
        fetch('/api/update/restart', { method: 'POST' }).catch(() => {});
    });

    // Force the OBS overlay to reload (e.g. if a stream or font got stuck)
    document.getElementById('btn-reload-overlay')?.addEventListener('click', () => {
        sendEverywhere({ type: 'RELOAD' });
        flashBtn('btn-reload-overlay');
    });

    // Clear priority
    document.getElementById('btn-clear-priority')?.addEventListener('click', () => {
        STATE.priorityAlertId = null;
        broadcastState();
        renderPriorityList();
    });

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
        switch (e.key) {
            case '1': setScene('alert-focus'); break;
            case '2': setScene('current-situation'); break;
            case 'r':
            case 'R':
                countdown = 60;
                fetchAlerts();
                flashBtn('btn-refresh');
                break;
            case 't':
            case 'T':
                const togTicker = document.getElementById('tog-ticker');
                if (togTicker) togTicker.click();
                break;
            case 'b':
            case 'B':
                const togBanner = document.getElementById('tog-banner');
                if (togBanner) togBanner.click();
                break;
            case 'c':
            case 'C':
                const togCams = document.getElementById('tog-cams');
                if (togCams) togCams.click();
                break;
            case 'a':
            case 'A':
                const togAlertPanel = document.getElementById('tog-alertpanel');
                if (togAlertPanel) togAlertPanel.click();
                break;
        }
    });
}

function flashBtn(id) {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.style.background = '#2a8f55';
    setTimeout(() => { btn.style.background = ''; btn.style.transition = 'background 0.5s ease'; }, 300);
}

// ── ESCAPE UTILITIES ─────────────────────────────────────────────
function esc(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escAttr(str) {
    if (!str) return '';
    return String(str).replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

// ── INIT ─────────────────────────────────────────────────────────
function init() {
    loadLook();
    restoreStateAfterReload();   // before anything broadcasts
    initBC();
    initWebSocket();
    setupEventListeners();
    setupLookControls();
    syncControlsToState();
    renderLookUI();
    broadcastState(); // Send initial state to overlay
    fetchAlerts();
    initCountdown();
}

document.addEventListener('DOMContentLoaded', init);
