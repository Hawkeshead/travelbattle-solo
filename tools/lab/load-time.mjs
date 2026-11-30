/* =========================================================
   LOAD TIME CHECK (29 Nov 2026)

   Opens the game in headless Chromium on a throttled line, as a first visit
   (no service worker, nothing cached), and prints when each stage arrives:
   the title menu, "Preparing the field" shown and cleared, the 3D world
   built, the deployment screen ready, with the megabytes and files
   downloaded by then. Served by tools/lab/gzserve.mjs, which compresses
   code and data the way GitHub Pages does.

   Usage: node tools/lab/load-time.mjs [3d|classic] [Mbps]
          RTT=150 (round trip ms, default 60), CPU=4 (slow the processor),
          TRACE=1 (every file as it lands), GROUP=1 (what the title waited for)
========================================================= */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
const root = '/home/user/travelbattle-solo';
const board = process.argv[2] || '3d';
const mbps = +(process.argv[3] || 10);
const PORT = 4190 + (board === '3d' ? 0 : 1);
const srv = spawn('node', ['tools/lab/gzserve.mjs', root, String(PORT)], { cwd: root, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 2500));
const browser = await chromium.launch({ executablePath: '/opt/pw-browsers/chromium' });
const ctx = await browser.newContext({ viewport: { width: 852, height: 393 }, isMobile: true, hasTouch: true, serviceWorkers: process.env.SW ? 'allow' : 'block' });
await ctx.route(/fonts\.googleapis\.com|fonts\.gstatic\.com/, r => r.fulfill({ body: '', contentType: 'text/css' }));
const page = await ctx.newPage();
const cdp = await ctx.newCDPSession(page);
await cdp.send('Network.enable');
await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: +(process.env.RTT||60), downloadThroughput: mbps * 125000, uploadThroughput: 2e6 / 8 });
let bytes = 0, n = 0; const big = {};
cdp.on('Network.loadingFinished', e => { bytes += e.encodedDataLength; n++; });
cdp.on('Network.responseReceived', e => { big[e.requestId] = e.response.url; });
const sizes = [];
cdp.on('Network.loadingFinished', e => { sizes.push([e.encodedDataLength, big[e.requestId]]); if(process.env.TRACE) console.log('        ' + ((Date.now()-t0)/1000).toFixed(1) + 's ' + (e.encodedDataLength/1024).toFixed(0) + 'KB ' + (big[e.requestId]||'').replace(/^http:\/\/[^/]+\//,'')); });
if(process.env.SW){ await page.goto(`http://127.0.0.1:${PORT}/?board=${board}`); await page.locator('#titleMenu button').first().waitFor({ state: 'visible', timeout: 300000 }); await page.waitForTimeout(+(process.env.SW_WAIT||20000)); console.log('first visit done, workers:', await page.evaluate(() => navigator.serviceWorker.getRegistrations().then(r => r.length)), 'controlled:', await page.evaluate(() => !!navigator.serviceWorker.controller)); bytes = 0; n = 0; sizes.length = 0; }
const t0 = Date.now();
const mark = (s) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6) + 's  ' + s + `  (${(bytes / 1048576).toFixed(1)} MB, ${n} files)`);
page.on('load', () => mark('load event')); page.on('domcontentloaded', () => mark('DOMContentLoaded')); await page.goto(`http://127.0.0.1:${PORT}/?board=${board}`, { waitUntil: 'commit' });
mark('page loaded');
await page.locator('#titleMenu button').first().waitFor({ state: 'visible', timeout: 300000 });
mark('title menu visible');
if(process.env.GROUP){ const g={}; for(const [b,u] of sizes){ const k=(u||'').replace(/^http:\/\/[^/]+\//,'').split('/').slice(0,3).join('/'); g[k]=g[k]||[0,0]; g[k][0]+=b; g[k][1]++; } for(const [k,v] of Object.entries(g).sort((a,b)=>b[1][0]-a[1][0]).slice(0,14)) console.log('   ',(v[0]/1048576).toFixed(2),'MB',v[1],k); }
if(process.env.CPU) await cdp.send('Emulation.setCPUThrottlingRate', { rate: +process.env.CPU });
await page.evaluate(() => { const b = window.__board3d; if(!b) return; const o = b.ensureWorld.bind(b); window.__fcWorldMs = []; b.ensureWorld = function(){ const had = this.scene; const t = performance.now(); const r = o(); if(this.scene !== had) window.__fcWorldMs.push(Math.round(performance.now() - t)); return r; }; });
await page.getByRole('button', { name: 'Quick Battle' }).click();
await page.locator('#modeChoices .side-flag[aria-label="Coalition"]').click();

await page.locator('#modeChoices .brig-go').click();
mark('battle chosen');
// wait until deploy controls are visible (field ready)

await page.waitForFunction(() => !!document.getElementById('assetGate'), null, { timeout: 400, polling: 50 }).then(()=>{ mark('gate shown: Preparing the field');}).catch(()=>{});
await page.waitForFunction(() => !document.getElementById('assetGate'), null, { timeout: 300000, polling: 100 });
mark('gate cleared'); console.log('   loader', JSON.stringify(await page.evaluate(() => import('./js/asset-loader.js').then(m => ({ t1: m.loaderStats.tier1Ms, all: m.loaderStats.allMs, done: m.loaderStats.done, total: m.loaderStats.total })))));
if(process.env.GROUP2){ const g={}; for(const [b,u] of sizes){ const k=(u||'').replace(/^http:\/\/[^/]+\//,'').split('/').slice(0,3).join('/'); g[k]=g[k]||[0,0]; g[k][0]+=b; g[k][1]++; } for(const [k,v] of Object.entries(g).sort((a,b)=>b[1][0]-a[1][0]).slice(0,14)) console.log('   ',(v[0]/1048576).toFixed(2),'MB',v[1],k); }
if(board==='3d'){ await page.waitForFunction(() => window.__board3d && window.__board3d.world, null, { timeout: 300000, polling: 100 }); mark('3D world built'); }
await page.waitForFunction(() => { const b = document.getElementById('armyPickerDeployBtn') || document.getElementById('endDeployBtn'); return b && b.offsetParent !== null; }, null, { timeout: 300000, polling: 100 });
mark('deployment ready');
const w = await page.evaluate(() => window.__board3d ? { active: window.__board3d.active, on: !!window.__board3d.world, t: window.__fcWorldMs } : null);
console.log(JSON.stringify(w).slice(0, 400));
await page.waitForTimeout(8000);
mark('+8s idle');
sizes.sort((a, b) => b[0] - a[0]);
for(const [b, u] of sizes.slice(0, 15)) console.log((b / 1024).toFixed(0).padStart(7) + ' KB ' + (u || '').replace(/^http:\/\/[^/]+\//, ''));
await browser.close(); srv.kill();
