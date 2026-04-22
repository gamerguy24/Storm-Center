/* ================================================================
   STORMCENTER — server.js
   One process that does two things:
     1. Serves overlay.html / control.html / css / js from ./public
     2. Relays WebSocket messages between connected clients on /ws

   Runs locally (node server.js → http://localhost:8787) AND on
   Render.com (Render sets PORT; the same URL works over HTTPS/WSS).
   ================================================================ */
'use strict';

const http = require('http');
const fs   = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT       = Number(process.env.PORT) || 8787;
const PUBLIC_DIR = path.join(__dirname, 'public');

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

// ── STATIC FILE SERVER ───────────────────────────────────────────
const server = http.createServer((req, res) => {
    let urlPath;
    try { urlPath = decodeURIComponent(req.url.split('?')[0]); }
    catch (_) { urlPath = req.url.split('?')[0]; }

    // Root → send them to the control panel (overlay URL is given to OBS directly)
    if (urlPath === '/' || urlPath === '') urlPath = '/control.html';

    // Quick health check for Render
    if (urlPath === '/health') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ok');
    }

    // Resolve inside PUBLIC_DIR, never outside (prevents path traversal)
    const filePath = path.join(PUBLIC_DIR, urlPath);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) && filePath !== PUBLIC_DIR) {
        res.writeHead(403); return res.end('Forbidden');
    }

    fs.stat(filePath, (err, stat) => {
        if (err || !stat.isFile()) {
            res.writeHead(404, { 'Content-Type': 'text/plain' });
            return res.end('Not found');
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, {
            'Content-Type':  MIME[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache',
        });
        fs.createReadStream(filePath).pipe(res);
    });
});

// ── WEBSOCKET RELAY ──────────────────────────────────────────────
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
    const pathname = req.url.split('?')[0];
    if (pathname === '/ws') {
        wss.handleUpgrade(req, socket, head, (ws) => {
            wss.emit('connection', ws, req);
        });
    } else {
        socket.destroy();
    }
});

wss.on('connection', (ws, req) => {
    const who = req.socket.remoteAddress;
    console.log(`[${ts()}] + ws client ${who}  (total: ${wss.clients.size})`);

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
        console.log(`[${ts()}] - ws client ${who}  (total: ${wss.clients.size})`);
    });

    ws.on('error', (err) => {
        console.error(`[${ts()}] ! ws error:`, err.message);
    });
});

// ── START ────────────────────────────────────────────────────────
server.listen(PORT, '0.0.0.0', () => {
    console.log(`StormCenter server listening on :${PORT}`);
    console.log(`  Control panel:  /control.html`);
    console.log(`  OBS overlay:    /overlay.html`);
    console.log(`  WebSocket:      /ws`);
});
