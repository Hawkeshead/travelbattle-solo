// A static server that compresses text like GitHub Pages does (for load timing only).
import http from 'node:http'; import { readFile } from 'node:fs/promises'; import { gzipSync } from 'node:zlib'; import { extname, join } from 'node:path';
const root = process.argv[2], port = +process.argv[3];
const T = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.woff2': 'font/woff2' };
const zip = new Set(['.html', '.js', '.mjs', '.json', '.css', '.svg']);
const cache = new Map();
http.createServer(async (req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname); if(p.endsWith('/')) p += 'index.html';
  try {
    const ext = extname(p); let body = cache.get(p);
    if(!body){ body = await readFile(join(root, p)); if(zip.has(ext)) body = gzipSync(body, { level: 6 }); cache.set(p, body); }
    res.writeHead(200, { 'content-type': T[ext] || 'application/octet-stream', 'cache-control': 'no-cache', ...(zip.has(ext) ? { 'content-encoding': 'gzip' } : {}) });
    res.end(body);
  } catch { res.writeHead(404); res.end(); }
}).listen(port);
