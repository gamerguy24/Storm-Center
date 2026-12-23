/* ================================================================
   STORMCENTER — server.js
   Does two things:
     1. Serves overlay.html / control.html / css / js from ./public
     2. Relays WebSocket messages between connected clients on /ws

   Used two ways:
     node server.js     — development; reloads every connected overlay
                          and control panel whenever a file is saved
     StormCenter app    — electron/main.js calls startServer()
   Copyright (c) 2026 Echo Radar WX. All rights reserved.
   Protected by Coders Protection and the U.S. Copyright Act,
   17 U.S.C. § 101 et seq. No license is granted — see LICENSE.
   ================================================================ */
'use strict';

const http = require('http');
const path = require('path');
const { WebSocketServer } = require('ws');
const { cleanRelPath, diskSource } = require('./lib/files');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js':   'application/javascript; charset=utf-8',
    '.css':  'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg':  'image/svg+xml',
    '.png':  'image/png',
    '.jpg':  'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.ico':  'image/x-icon',
    '.woff': 'font/woff',
    '.woff2':'font/woff2',
};

function ts() { return new Date().toISOString().slice(11, 19); }
function defaultLog(msg) { console.log(`[${ts()}] ${msg}`); }

// Only pages served by this app may talk to it — stops other websites
// open in the same browser from driving the overlay.
function sameOrigin(req) {
    const origin = req.headers.origin;
    if (!origin) return true;   // OBS / curl / same-page requests without an Origin
    try { return new URL(origin).host === req.headers.host; } catch (_) { return false; }
}

/**
 * Start the file server + WebSocket relay.
 * Resolves with { broadcastAppStatus(), close() }; rejects if the port is taken.
 */
function startServer({
    port      = 8787,
    host      = '0.0.0.0',
    publicDir = path.join(__dirname, 'public'),
    version   = null,              // fixed version for packaged builds
    watch     = false,
    appInfo   = () => ({ mode: 'dev', version: require('./package.json').version, update: null }),
    onUpdateRestart = null,        // control panel "Restart to update" button
    log       = defaultLog,
} = {}) {
    const source = diskSource(publicDir, version);

    // ── HTTP ─────────────────────────────────────────────────────
    const server = http.createServer((req, res) => {
        let urlPath;
        try { urlPath = decodeURIComponent(req.url.split('?')[0]); }
        catch (_) { urlPath = req.url.split('?')[0]; }

        // Root → send them to the control panel (overlay URL is given to OBS directly)
        if (urlPath === '/' || urlPath === '') urlPath = '/control.html';

        if (urlPath === '/health') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            return res.end('ok');
        }

        if (urlPath === '/api/update/restart') {
            if (req.method !== 'POST' || !sameOrigin(req) || !onUpdateRestart) { res.writeHead(403); return res.end('Forbidden'); }
            res.writeHead(202); res.end();
            return onUpdateRestart();
        }

        const rel  = cleanRelPath(urlPath);
        const body = rel && source.read(rel);
        if (!body) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Not found');
        }
        res.writeHead(200, {
            'Content-Type':  MIME[path.extname(rel).toLowerCase()] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
        });
        res.end(body);
    });

    // ── WEBSOCKET RELAY ──────────────────────────────────────────
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', (req, socket, head) => {
        const pathname = req.url.split('?')[0];
        if (pathname === '/ws' && sameOrigin(req)) {
            wss.handleUpgrade(req, socket, head, (ws) => {
                wss.emit('connection', ws, req);
            });
        } else {
            socket.destroy();
        }
    });

    // Every client gets the files' version on connect and whenever it
    // changes; overlay + control reload themselves when it differs from
    // the version they loaded with, so OBS never needs a manual refresh.
    const versionMsg   = () => ({ type: 'VERSION', version: source.version });
    const appStatusMsg = () => ({ type: 'APP_STATUS', ...appInfo() });

    function broadcast(msg) {
        const data = JSON.stringify(msg);
        for (const client of wss.clients) {
            if (client.readyState === 1) { try { client.send(data); } catch (_) {} }
        }
    }

    wss.on('connection', (ws, req) => {
        const who = req.socket.remoteAddress;
        log(`+ ws client ${who}  (total: ${wss.clients.size})`);
        try {
            ws.send(JSON.stringify(versionMsg()));
            ws.send(JSON.stringify(appStatusMsg()));
        } catch (_) {}

        ws.on('message', (raw) => {
            const data = raw.toString();
            // Fan out to every OTHER client.
            for (const client of wss.clients) {
                if (client !== ws && client.readyState === 1) {
                    try { client.send(data); } catch (_) {}
                }
            }
        });

        ws.on('close', () => {
            log(`- ws client ${who}  (total: ${wss.clients.size})`);
        });

        ws.on('error', (err) => {
            log(`! ws error: ${err.message}`);
        });
    });

    if (watch) {
        source.watch(() => {
            log(`files changed → telling ${wss.clients.size} client(s) to reload`);
            broadcast(versionMsg());
        });
    }

    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
            server.removeListener('error', reject);
            resolve({
                broadcastAppStatus: () => broadcast(appStatusMsg()),
                close() {
                    for (const client of wss.clients) client.terminate();
                    server.close();
                },
            });
        });
    });
}

module.exports = { startServer };

// ── DEV ENTRY: node server.js ────────────────────────────────────
if (require.main === module) {
    const port = Number(process.env.PORT) || 8787;
    startServer({ port, watch: true }).then(() => {
        console.log(`StormCenter server listening on :${port}`);
        console.log(`  Control panel:  /control.html`);
        console.log(`  OBS overlay:    /overlay.html`);
        console.log(`  WebSocket:      /ws`);
    });
}
