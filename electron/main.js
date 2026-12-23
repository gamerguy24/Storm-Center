/* ================================================================
   STORMCENTER — electron/main.js
   The desktop app: runs the overlay server inside the app, shows the
   control panel in its own window, lives in the system tray so the
   OBS overlay keeps working when the window is closed, and installs
   updates from GitHub Releases.
   Copyright (c) 2026 Echo Radar WX. All rights reserved.
   Protected by Coders Protection and the U.S. Copyright Act,
   17 U.S.C. § 101 et seq. No license is granted — see LICENSE.
   ================================================================ */
'use strict';

const { app, BrowserWindow, Tray, Menu, clipboard, dialog, shell, nativeImage } = require('electron');
const path = require('path');
const { autoUpdater } = require('electron-updater');
const { startServer } = require('../server');

const PORT        = Number(process.env.STORMCENTER_PORT) || 8787;
// Only this PC can reach the overlay (no Windows Firewall prompt).
// STORMCENTER_LAN=1 lets OBS on another computer connect.
const HOST        = process.env.STORMCENTER_LAN === '1' ? '0.0.0.0' : '127.0.0.1';
const CONTROL_URL = `http://localhost:${PORT}/control.html`;
const OVERLAY_URL = `http://localhost:${PORT}/overlay.html`;
const ICON        = path.join(__dirname, 'icon.png');
const UPDATE_CHECK_MS = 30 * 60 * 1000;

let win      = null;
let tray     = null;
let relay    = null;
let quitting = false;
let trayHintShown = false;
const update = { state: 'idle', latest: null, message: '' };

// ── SINGLE INSTANCE ──────────────────────────────────────────────
// Launching StormCenter again just brings the existing window forward.
if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.on('second-instance', showWindow);
    app.whenReady().then(start);
}

app.on('before-quit', () => { quitting = true; });
// Closing the window hides it to the tray — the app keeps running
app.on('window-all-closed', () => {});

async function start() {
    app.setAppUserModelId('com.gamerguy24.stormcenter');

    // Something already answering on our port (another copy, or the dev server)?
    if (await alreadyServing()) {
        dialog.showErrorBox('StormCenter is already running',
            `Another copy of StormCenter is already using port ${PORT}.\n\nClose it first (check the system tray), then open StormCenter again.`);
        app.exit(0);
        return;
    }

    try {
        relay = await startServer({
            port:      PORT,
            host:      HOST,
            publicDir: path.join(__dirname, '..', 'public'),
            version:   app.isPackaged ? app.getVersion() : null,
            watch:     !app.isPackaged,
            appInfo:   () => ({ mode: app.isPackaged ? 'app' : 'dev', version: app.getVersion(), update: { ...update } }),
            onUpdateRestart: installUpdate,
        });
    } catch (err) {
        dialog.showErrorBox('StormCenter could not start',
            err.code === 'EADDRINUSE'
                ? `Port ${PORT} is being used by another program, so the OBS overlay can't start.\n\nClose that program and open StormCenter again.`
                : err.message);
        app.exit(1);
        return;
    }

    createTray();
    createWindow();
    setupUpdates();
}

async function alreadyServing() {
    try {
        const res = await fetch(`http://127.0.0.1:${PORT}/health`, { signal: AbortSignal.timeout(800) });
        return (await res.text()) === 'ok';
    } catch (_) {
        return false;
    }
}

// ── WINDOW ───────────────────────────────────────────────────────
function createWindow() {
    win = new BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 1100,
        minHeight: 680,
        title: 'StormCenter',
        icon: ICON,
        backgroundColor: '#07090f',
        autoHideMenuBar: true,
        show: false,
        webPreferences: { contextIsolation: true, sandbox: true },
    });
    win.removeMenu();
    win.loadURL(CONTROL_URL);
    win.once('ready-to-show', () => win.show());

    // Links (e.g. "Download from GitHub") open in the normal browser
    win.webContents.setWindowOpenHandler(({ url }) => {
        shell.openExternal(url);
        return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (e, url) => {
        if (!url.startsWith(`http://localhost:${PORT}/`)) {
            e.preventDefault();
            shell.openExternal(url);
        }
    });

    win.on('close', (e) => {
        if (quitting) return;
        e.preventDefault();
        win.hide();
        if (!trayHintShown) {
            trayHintShown = true;
            tray.displayBalloon({
                iconType: 'info',
                title: 'StormCenter is still running',
                content: 'Your OBS overlay stays live. Right-click the StormCenter tray icon to quit.',
            });
        }
    });
}

function showWindow() {
    if (!relay) return;                          // still starting up
    if (!win || win.isDestroyed()) createWindow(); // e.g. the page closed itself
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
}

// ── TRAY ─────────────────────────────────────────────────────────
function createTray() {
    tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16 }));
    tray.setToolTip('StormCenter — OBS overlay running');
    tray.setContextMenu(Menu.buildFromTemplate([
        { label: 'Open StormCenter', click: showWindow },
        { label: 'Copy OBS overlay URL', click: () => clipboard.writeText(OVERLAY_URL) },
        { type: 'separator' },
        { label: 'Quit StormCenter', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', showWindow);
}

// ── UPDATES (GitHub Releases via electron-updater) ───────────────
function setUpdate(patch) {
    Object.assign(update, patch);
    if (relay) relay.broadcastAppStatus();
}

function setupUpdates() {
    if (!app.isPackaged) return;   // nothing to update when running from source

    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;   // also installs next time the app is quit

    autoUpdater.on('update-available', (info) =>
        setUpdate({ state: 'downloading', latest: info.version, message: `Downloading v${info.version}…` }));
    autoUpdater.on('update-not-available', () =>
        setUpdate({ state: 'up-to-date', message: '' }));
    autoUpdater.on('update-downloaded', (info) => {
        setUpdate({ state: 'restart-required', latest: info.version, message: `v${info.version} is ready to install` });
        if (tray) tray.displayBalloon({
            iconType: 'info',
            title: `StormCenter v${info.version} is ready`,
            content: 'Click "Restart to update" in the control panel, or it will install next time StormCenter closes.',
        });
    });
    autoUpdater.on('error', (err) => {
        console.error('Update check failed:', err && err.message);
        setUpdate({ state: 'error', message: 'Could not check for updates' });
    });

    const check = () => autoUpdater.checkForUpdates().catch(() => {});
    setTimeout(check, 5000);
    setInterval(check, UPDATE_CHECK_MS);
}

function installUpdate() {
    if (update.state !== 'restart-required') return;
    quitting = true;
    if (relay) relay.close();
    // Silent install, then relaunch — OBS and the control panel reconnect on their own
    autoUpdater.quitAndInstall(true, true);
}
