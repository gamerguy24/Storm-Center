/* ================================================================
   STORMCENTER — lib/files.js
   Serves the overlay / control panel files from ./public and, in
   development, watches them so saving a file reloads every connected
   overlay and control panel.
   Copyright (c) 2026 Echo Radar WX. All rights reserved.
   Protected by Coders Protection and the U.S. Copyright Act,
   17 U.S.C. § 101 et seq. No license is granted — see LICENSE.
   ================================================================ */
'use strict';

const fs   = require('fs');
const path = require('path');

// "overlay.html" / "fonts/x.woff2" → safe relative path, or null for
// anything that tries to escape the root ("../server.js").
function cleanRelPath(urlPath) {
    const rel = path.posix.normalize(String(urlPath).replace(/\\/g, '/')).replace(/^\/+/, '');
    if (!rel || rel === '.' || rel.startsWith('..')) return null;
    return rel;
}

// Newest modification time in a folder — changes whenever a file is saved
function newestMtime(dir) {
    let newest = 0;
    for (const name of fs.readdirSync(dir)) {
        try { newest = Math.max(newest, fs.statSync(path.join(dir, name)).mtimeMs); } catch (_) {}
    }
    return String(Math.floor(newest));
}

// { version, read(rel) → Buffer | null, watch(onChange) }
function diskSource(dir, version) {
    const src = {
        // A packaged app's files never change, so it uses the app version;
        // during development the newest file time changes on every save.
        version: version || newestMtime(dir),
        read(rel) {
            const file = path.join(dir, rel);
            if (!file.startsWith(dir + path.sep)) return null;
            try { return fs.readFileSync(file); } catch (_) { return null; }
        },
        watch(onChange) {
            let timer = null;
            fs.watch(dir, () => {
                // Editors fire several events per save — settle before checking
                clearTimeout(timer);
                timer = setTimeout(() => {
                    const next = newestMtime(dir);
                    if (next === src.version) return;
                    src.version = next;
                    onChange();
                }, 400);
            });
        },
    };
    return src;
}

module.exports = { cleanRelPath, diskSource };
