/* ================================================================
   STORMCENTER — overlay.js
   OBS Browser Source Logic
   Handles: NWS data, scene rendering, BroadcastChannel sync
   ================================================================ */
'use strict';

// ── CONSTANTS ────────────────────────────────────────────────────
const NWS_URL = 'https://api.weather.gov/alerts/active?event=Tornado%20Warning,Severe%20Thunderstorm%20Warning,Flash%20Flood%20Warning&status=actual&message_type=alert';
const REFRESH_MS     = 60000;
const BANNER_ROTATE  = 7000;
const CHANNEL_NAME   = 'stormcenter-v1';
// WebSocket relay — lets us receive scene/state changes from the
// control panel, which lives in a *different* browser process than
// OBS's embedded CEF. Override with ?ws=ws://HOST:PORT on the URL
// (useful if OBS is on a different machine than the control panel).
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

// ── SHARED STATE (defaults) ──────────────────────────────────────
let STATE = {
    scene:           'alert-focus',
    filters:         { tornado: true, severe: true, flood: true },
    priorityAlertId: null,
    ticker:          { enabled: true, speed: 'medium' },
    banner:          { enabled: true, textOverride: '' },
    panels:          { chaserCams: true, alertPanel: true },
    streams:         ['', '', '', ''],
    autoRefresh:     true
};

// ── RUNTIME ──────────────────────────────────────────────────────
let alerts        = { tornado: [], severe: [], flood: [] };
let allAlerts     = [];
let refreshTimer  = null;
let bannerTimer   = null;
let bannerIdx     = 0;
let clockTimer    = null;
let storageTimer  = null;
let lastStorageValue = null;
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

function getCatColor(cat) {
    return cat === 'tornado' ? 'var(--tor-red)' : cat === 'severe' ? 'var(--sev-amber)' : 'var(--fld-green)';
}

function getCatLabel(cat) {
    return cat === 'tornado' ? 'TORNADO WARNING' : cat === 'severe' ? 'SEVERE T-STORM WARNING' : 'FLASH FLOOD WARNING';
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

    // Extract state code from senderName or zone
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

    // Detection badge
    let detBadge = null;
    const cert = (p.certainty || '').toLowerCase();
    if (torDetect) {
        const t = torDetect.toUpperCase();
        detBadge = { text: t, cls: t.includes('OBSERVED') ? 'badge-observed' : t.includes('CONFIRMED') ? 'badge-confirmed' : 'badge-radar' };
    } else if (cert === 'observed') {
        detBadge = { text: 'OBSERVED', cls: 'badge-observed' };
    } else if (windThreat || hailThreat || damThreat || fldDetect) {
        const tag = (damThreat || windThreat || hailThreat || fldDetect || '').toUpperCase();
        detBadge = { text: tag, cls: tag.includes('OBSERVED') || tag.includes('DESTRUCTIVE') ? 'badge-observed' : 'badge-radar' };
    }

    return {
        id:          feature.id || p.id,
        event:       p.event || 'Warning',
        category:    getCategory(p.event),
        stateCode,
        areas,
        areaDesc:    p.areaDesc || '',
        headline:    nwsHdl || p.headline || p.event || '',
        sent:        p.sent,
        expiresRaw,
        expiresDate,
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
        const res = await fetch(NWS_URL, {
            headers: { 'User-Agent': '(StormCenter Broadcast, contact@stormcenter.app)', 'Accept': 'application/geo+json' }
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const features = (data.features || []);

        const parsed = features.map(parseAlert).filter(a => !a.expired && a.category);

        alerts.tornado = parsed.filter(a => a.category === 'tornado' && STATE.filters.tornado);
        alerts.severe  = parsed.filter(a => a.category === 'severe'  && STATE.filters.severe);
        alerts.flood   = parsed.filter(a => a.category === 'flood'   && STATE.filters.flood);
        allAlerts      = [...alerts.tornado, ...alerts.severe, ...alerts.flood];

        apiOk = true;
        hideApiError();
        renderAll();
        sendStatus();
    } catch (e) {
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

        const bg  = cell.querySelector('.cam-bg');
        const rec = cell.querySelector('.cam-rec');
        if (url) {
            if (bg) bg.style.display = 'none';
            if (rec) rec.style.display = 'none';
            const html = buildStreamHTML(url);
            if (html) cell.insertAdjacentHTML('afterbegin', html);
        } else {
            if (bg) bg.style.display = '';
            if (rec) rec.style.display = '';
        }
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
    }
}

// ── BANNER RENDER ────────────────────────────────────────────────
function buildBannerAlertList() {
    return [...alerts.tornado, ...alerts.severe, ...alerts.flood];
}

function renderBanners() {
    const all = buildBannerAlertList();
    if (bannerIdx >= all.length) bannerIdx = 0;
    const alert = all.length > 0 ? all[bannerIdx] : null;

    for (const prefix of ['af', 'cs']) {
        const bannerEl  = document.getElementById(`${prefix}-banner`);
        const typeEl    = document.getElementById(`${prefix}-banner-type`);
        const textEl    = document.getElementById(`${prefix}-banner-text`);
        if (!bannerEl || !typeEl || !textEl) continue;

        if (!STATE.banner.enabled) {
            bannerEl.style.opacity = '0';
            bannerEl.style.pointerEvents = 'none';
            continue;
        }
        bannerEl.style.opacity = '1';
        bannerEl.style.pointerEvents = 'auto';

        if (!alert) {
            bannerEl.className = 'breaking-banner type-none';
            typeEl.textContent = 'STATUS';
            textEl.textContent = 'NO ACTIVE SEVERE WEATHER WARNINGS AT THIS TIME';
            continue;
        }

        const cat = alert.category;
        bannerEl.className = `breaking-banner type-${cat}`;
        typeEl.textContent = alert.event.toUpperCase();

        const rawText = STATE.banner.textOverride
            ? STATE.banner.textOverride
            : buildBannerText(alert);

        if (textEl.textContent !== rawText) {
            textEl.style.opacity = '0';
            setTimeout(() => {
                textEl.textContent = rawText;
                textEl.style.transition = 'opacity 0.35s ease';
                textEl.style.opacity = '1';
            }, 200);
        }
    }
}

function buildBannerText(alert) {
    const areas = alert.areas.slice(0, 4).join(' • ');
    const suffix = alert.stateCode !== 'N/A' ? ` — ${alert.stateCode}` : '';
    if (alert.headline && alert.headline.length < 100) return alert.headline.toUpperCase().replace(/\.\.\./g, ' — ');
    return `${alert.event.toUpperCase()}${suffix} — ${areas}`;
}

function rotateBanner() {
    const all = buildBannerAlertList();
    if (all.length <= 1) return;
    bannerIdx = (bannerIdx + 1) % all.length;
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
        card.innerHTML = `
<div class="main-alert-card cat-none" style="background:rgba(8,11,24,0.9);border:1px solid rgba(255,255,255,0.08);border-radius:4px;padding:24px 18px;">
    <div style="font-family:var(--fd);font-weight:800;font-size:18px;letter-spacing:0.08em;color:rgba(255,255,255,0.35);text-align:center;">
        NO ACTIVE WARNINGS
    </div>
    <div style="font-family:var(--fb);font-size:12px;color:rgba(255,255,255,0.2);text-align:center;margin-top:6px;">
        Monitoring NWS — next check in 60s
    </div>
</div>`;
        return;
    }

    const cat  = a.category;
    const cols = { tornado: 'sv-tor', severe: 'sv-sev', flood: 'sv-fld' };
    const colClass = cols[cat] || '';

    // Build stats row
    let statsHtml = `
<div class="mac-stat">
    <div class="mac-stat-label">ZONES</div>
    <div class="mac-stat-value ${colClass}">${a.zoneCount}</div>
</div>
<div class="mac-stat">
    <div class="mac-stat-label">STATE</div>
    <div class="mac-stat-value sv-data">${esc(a.stateCode)}</div>
</div>
<div class="mac-stat">
    <div class="mac-stat-label">SEVERITY</div>
    <div class="mac-stat-value">${esc(a.severity.toUpperCase() || 'N/A')}</div>
</div>`;

    // Build details
    let detailsHtml = '';
    const addDetail = (key, val) => {
        if (!val) return;
        detailsHtml += `<div class="mac-detail-row">
            <div class="mac-detail-key">${esc(key)}</div>
            <div class="mac-detail-val">${esc(val)}</div>
        </div>`;
    };

    const areasStr = a.areas.slice(0, 5).join(', ') + (a.areas.length > 5 ? ` +${a.areas.length - 5} more` : '');
    addDetail('AREAS', areasStr);
    addDetail('ISSUED BY', a.senderName);

    if (cat === 'tornado') {
        if (a.torDetect) addDetail('DETECTION', a.torDetect);
        if (a.hailSize) addDetail('HAIL SIZE', a.hailSize + ' in');
        if (a.windGust) addDetail('WIND', a.windGust);
    } else if (cat === 'severe') {
        if (a.windThreat || a.windGust) addDetail('WIND THREAT', a.windThreat || a.windGust);
        if (a.hailThreat || a.hailSize) addDetail('HAIL', `${a.hailSize ? a.hailSize + ' in' : ''}${a.hailThreat ? ' — ' + a.hailThreat : ''}`);
        if (a.damThreat) addDetail('DAMAGE', a.damThreat);
    } else {
        if (a.fldDetect) addDetail('DETECTION', a.fldDetect);
    }
    addDetail('CERTAINTY', a.certainty);

    const expClass = a.expiringSoon ? 'exp-soon' : '';

    card.innerHTML = `
<div class="main-alert-card cat-${cat}">
    <div class="mac-top-bar"></div>
    <div class="mac-header">
        <div>
            <div class="mac-event">${esc(a.event.toUpperCase())}</div>
            <div class="mac-expires ${expClass}">EXPIRES IN ${esc(a.expiresIn)}</div>
        </div>
        ${a.detBadge ? `<div class="mac-detection-badge ${a.detBadge.cls}">${esc(a.detBadge.text)}</div>` : ''}
    </div>
    <div class="mac-divider"></div>
    <div class="mac-stats-row">${statsHtml}</div>
    <div class="mac-divider"></div>
    <div class="mac-details">${detailsHtml}</div>
</div>`;
}

function renderSideStack() {
    const stack = document.getElementById('af-side-stack');
    if (!stack) return;

    const priority = getPriorityAlert();
    const others = allAlerts.filter(a => !priority || a.id !== priority.id).slice(0, 4);

    // Keep label
    let html = '<div class="af-side-label">OTHER ACTIVE WARNINGS</div>';

    if (others.length === 0) {
        if (stack.children.length > 1) stack.innerHTML = html;
        return;
    }

    others.forEach(a => {
        const areaShort = a.areas.slice(0, 2).join(', ') + (a.areas.length > 2 ? '…' : '');
        html += `<div class="side-alert-card cat-${a.category}">
            <div>
                <div class="sac-event">${esc(a.event.toUpperCase())}</div>
                <div class="sac-area">${esc(areaShort)}</div>
            </div>
            <div class="sac-exp">⏱ ${esc(a.expiresIn)}</div>
        </div>`;
    });
    stack.innerHTML = html;
}

// ── RENDER: SCENE 2 — CURRENT SITUATION ─────────────────────────
function renderSceneCurrentSituation() {
    renderCSColumn('tor', alerts.tornado);
    renderCSColumn('sev', alerts.severe);
    renderCSColumn('fld', alerts.flood);
}

function renderCSColumn(key, alertList) {
    const countEl = document.getElementById(`cs-${key}-count`);
    const listEl  = document.getElementById(`cs-${key}-list`);
    if (!countEl || !listEl) return;

    countEl.textContent = alertList.length;

    if (alertList.length === 0) {
        listEl.innerHTML = '<div class="cs-no-active">NO ACTIVE WARNINGS</div>';
        return;
    }

    listEl.innerHTML = alertList.map(a => {
        const areaStr = a.areas.slice(0, 4).join('; ') + (a.areas.length > 4 ? ` +${a.areas.length - 4} more` : '');
        const headlineShort = a.headline.length > 120 ? a.headline.substring(0, 117) + '…' : a.headline;
        const tagText = a.detBadge ? a.detBadge.text : (a.certainty || '').toUpperCase();
        return `<div class="cs-card">
            <div class="cs-card-areas">${esc(a.areas.slice(0, 3).join('; '))}${a.areas.length > 3 ? ` +${a.areas.length - 3}` : ''}</div>
            <div class="cs-card-desc">${esc(headlineShort)}</div>
            <div class="cs-card-footer">
                <div class="cs-card-exp">EXP: ${esc(a.expiresIn)}</div>
                ${tagText ? `<div class="cs-card-tag">${esc(tagText)}</div>` : ''}
            </div>
        </div>`;
    }).join('');
}

// ── RENDER: TICKER ───────────────────────────────────────────────
const TICKER_SPEEDS = { slow: 80, medium: 45, fast: 22 };

function renderTicker() {
    for (const prefix of ['af', 'cs']) {
        const bar   = document.getElementById(`${prefix}-ticker-bar`);
        const track = document.getElementById(`${prefix}-ticker-track`);
        if (!bar || !track) continue;

        if (!STATE.ticker.enabled) {
            bar.style.opacity = '0';
            continue;
        }
        bar.style.opacity = '1';

        if (allAlerts.length === 0) {
            track.innerHTML = '<span style="color:rgba(255,255,255,0.35);font-style:italic;">NO ACTIVE SEVERE WEATHER WARNINGS NATIONWIDE AT THIS TIME &nbsp;&nbsp;&nbsp; NO ACTIVE SEVERE WEATHER WARNINGS NATIONWIDE AT THIS TIME</span>';
            track.style.animationDuration = '25s';
            continue;
        }

        const segments = allAlerts.map(a => {
            const catCls = a.category === 'tornado' ? 't-tor' : a.category === 'severe' ? 't-sev' : 't-fld';
            const label  = a.event.toUpperCase();
            const areas  = a.areas.slice(0, 3).join(', ');
            return `<span class="${catCls}">⚠ ${esc(label)}</span> <span class="t-area">${esc(areas)}</span> <span class="t-exp">[EXP: ${esc(a.expiresIn)}]</span> <span class="t-sep">◆</span>`;
        }).join(' ');

        const doubled = segments + '&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;' + segments;
        const spd = TICKER_SPEEDS[STATE.ticker.speed] || TICKER_SPEEDS.medium;
        track.style.animationDuration = spd + 's';
        track.innerHTML = doubled;
    }
}

// ── RENDER: CAM LOCATIONS ────────────────────────────────────────
function renderCamLocations() {
    const camsAreas = allAlerts.slice(0, 3).map(a => {
        const area = a.areas[0] || 'UNKNOWN';
        return `${area.toUpperCase().substring(0, 20)}${a.stateCode !== 'N/A' ? ', ' + a.stateCode : ''}`;
    });

    for (let i = 0; i < 3; i++) {
        const el = document.getElementById(`cam-loc-${i}`);
        if (el && camsAreas[i]) el.textContent = camsAreas[i];
    }
}

// ── SCENE SWITCHING ──────────────────────────────────────────────
function switchScene(sceneName) {
    console.log('switchScene called with:', sceneName);
    
    if (!sceneName) {
        console.error('switchScene: no sceneName provided');
        return;
    }
    
    // Validate the sceneName
    if (sceneName !== 'alert-focus' && sceneName !== 'current-situation') {
        console.error('switchScene: invalid sceneName:', sceneName);
        return;
    }
    
    const targetId = `scene-${sceneName}`;
    console.log('Looking for element with id:', targetId);
    
    const scenes = document.querySelectorAll('.scene');
    console.log('Found total scenes:', scenes.length);
    
    // Show all scene IDs that exist
    scenes.forEach(s => {
        console.log('  - Scene found:', s.id, 'class:', s.className);
    });
    
    // Remove active class from all scenes
    scenes.forEach(s => {
        if (s.classList.contains('scene-active')) {
            console.log('Removing active from:', s.id);
            s.classList.remove('scene-active');
        }
    });
    
    // Add active to target scene
    const target = document.getElementById(targetId);
    if (target) {
        console.log('Found target scene, adding active class');
        target.classList.add('scene-active');
        console.log('Scene switched to:', sceneName);
        console.log('Target element opacity should be 1, class is now:', target.className);
    } else {
        console.error('switchScene: could not find element with id:', targetId);
        // Try to list all elements with id that starts with 'scene'
        const allScenes = document.querySelectorAll('[id^="scene"]');
        console.error('Found these scene elements:', allScenes.length);
        allScenes.forEach(s => console.error('  - ', s.id));
    }
}

// ── APPLY STATE (from BroadcastChannel) ─────────────────────────
function applyState(newState) {
    if (!newState) {
        console.log('applyState: no newState provided');
        return;
    }
    
    console.log('applyState: current scene:', STATE.scene, 'new state scene:', newState.scene);
    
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

    console.log('applyState: after merge, STATE.scene is:', STATE.scene);

    // Re-filter alerts based on new filter settings
    applyFilters();

    // Switch scene if it changed
    if (STATE.scene !== prevScene) {
        console.log('applyState: Scene changed from', prevScene, 'to', STATE.scene, '- calling switchScene');
        switchScene(STATE.scene);
    } else {
        console.log('applyState: Scene did not change');
    }
    
    renderAll();
}

function applyFilters() {
    // Re-segment from allAlerts raw list
    const rawAll = [...alerts.tornado, ...alerts.severe, ...alerts.flood];
    // Fetch was already done; just re-filter by toggles
    alerts.tornado = rawAll.filter(a => a.category === 'tornado' && STATE.filters.tornado);
    alerts.severe  = rawAll.filter(a => a.category === 'severe'  && STATE.filters.severe);
    alerts.flood   = rawAll.filter(a => a.category === 'flood'   && STATE.filters.flood);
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
function initBroadcastChannel() {
    try {
        bc = new BroadcastChannel(CHANNEL_NAME);
        console.log('Overlay: BroadcastChannel initialized successfully');
        bc.onmessage = (e) => {
            const msg = e.data;
            console.log('Overlay: Received via BroadcastChannel:', msg);
            if (!msg || !msg.type) return;
            switch (msg.type) {
                case 'STATE':
                    console.log('Overlay: STATE message received, applying:', msg.state);
                    applyState(msg.state);
                    break;
                case 'REFRESH':
                    console.log('Overlay: REFRESH message received');
                    fetchAlerts();
                    break;
            }
        };
    } catch (err) {
        console.log('Overlay: BroadcastChannel not available, setting up localStorage listener:', err.message);
        // BroadcastChannel not supported — use localStorage fallback
        window.addEventListener('storage', (e) => {
            console.log('Overlay: Storage event fired, key:', e.key);
            if (e.key === CHANNEL_NAME + '_msg') {
                try {
                    const msg = JSON.parse(e.newValue || '{}');
                    console.log('Overlay: Message from localStorage:', msg);
                    if (msg.type === 'STATE') {
                        console.log('Overlay: Applying STATE from localStorage');
                        applyState(msg.state);
                    }
                    if (msg.type === 'REFRESH') {
                        console.log('Overlay: Fetching alerts from localStorage signal');
                        fetchAlerts();
                    }
                } catch (parseErr) {
                    console.error('Overlay: Error parsing localStorage message:', parseErr);
                }
            }
        });
        console.log('Overlay: Storage listener configured for key:', CHANNEL_NAME + '_msg');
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
        if (!msg || !msg.type) return;
        console.log('Overlay: WS message received:', msg.type);
        switch (msg.type) {
            case 'STATE':
                applyState(msg.state);
                break;
            case 'REFRESH':
                fetchAlerts();
                break;
        }
    };

    ws.onclose = () => {
        console.log('Overlay: WebSocket closed, retrying in 2s');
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
    const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'short' });
    const dateStr = now.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase();

    for (const prefix of ['af', 'cs']) {
        const t = document.getElementById(`${prefix}-ticker-time`);
        const d = document.getElementById(`${prefix}-ticker-date`);
        const b = document.getElementById(`${prefix}-banner-time`);
        if (t) t.textContent = timeStr;
        if (d) d.textContent = dateStr;
        if (b) b.textContent = timeStr;
    }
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
    console.log('=== OVERLAY INIT START ===');
    console.log('Initial STATE:', STATE);
    
    initBroadcastChannel();
    console.log('BroadcastChannel initialized');

    initWebSocket();
    console.log('WebSocket initialized');

    switchScene(STATE.scene);
    console.log('Initial scene switched to:', STATE.scene);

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
    
    console.log('=== OVERLAY INIT COMPLETE ===');
}

document.addEventListener('DOMContentLoaded', init);
