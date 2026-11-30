/* =========================================================
   THE ASSET LOADER: everything ready before it is needed

   Art and sound used to be fetched the first time they were used, so an
   animation could run and finish before its frames or sound arrived. Now,
   from the moment the page opens (the title intro), this works through
   assets-manifest.json (written by tools/check-assets.mjs on every deploy):
   tier 1 (anything a battle needs) and then tier 2 (soon), a few files at a
   time. Each image is downloaded AND decoded (img.decode()), so it is ready
   to draw on its first frame; each effect sound is decoded into a Web Audio
   buffer (AudioManager.preloadEffects); music and ambience are only warmed.
   Tier 3 (legacy) is never preloaded.

   What it fetches it also puts in the service worker's cache for this build
   ('fc-<commit>', sw.js), so the next visit opens from the phone.

   - A thin brass line under the title shows the progress and hides when
     done. The menus stay usable throughout.
   - gateBattle: a battle that starts before tier 1 is ready waits for it
     under "Preparing the field…". Tier 2 never blocks. Once tier 1 is ready
     (and whenever the loader is not running at all: headless, the simulator,
     a page without the manifest) a battle starts at once, synchronously,
     exactly as before.
   - NATIONS (17 Oct 2026): only Britain's and France's figures and dice are
     tier 1; every other nation's are tier 3, fetched for the battle that uses
     them (prepareFiles), which gateBattle waits for, so a visitor downloads
     only the nations they play.
   - WHAT A BATTLE WAITS FOR (29 Nov 2026): only what is on screen when it
     opens. The board art, the menus and each army's standing figures (the
     idle frames, the sidecar files and the guns) are "first"; the rest of
     tier 1 and of a nation's files (firing, marching, falling and fleeing
     frames, the gun smoke, the dice (drawn as plain pips until their art
     arrives), the despatch case (it waits for its own pictures), every
     sound) are "after": fetched straight on, in the
     background, while the player deploys. A sound or frame asked for before
     it arrives is fetched there and then, as before. Each figure frame is a
     file of under a kilobyte, so the wait was almost all request overhead:
     a nation is 524 files, of which 104 are needed to begin.
   - ready(url) / whenReady(urls, ms): for animations that want their frames
     (render-figures): has this decoded yet, and wait for these up to ms.
     imageFor(url): the decoded Image itself, for drawing.
========================================================= */
import { sharedImage } from './image-store.js';
import { BUILD } from './build-info.js';
import { AudioManager } from './audio-manager.js';

/* On a slow phone line each request waits half a second before a byte
   arrives, so several run at once. GitHub Pages serves HTTP/2, where they all
   share one connection; an HTTP/1 browser queues past its own limit anyway. */
const CONCURRENCY = 12;
/* Not needed to open a battle (see WHAT A BATTLE WAITS FOR above). */
const AFTER = f => /^audio\//.test(f.path) || /^assets\/(terrain\/v2\/effects\/smoke|dice|ui\/despatch)\//.test(f.path) ||
  (f.path.startsWith('assets/units-pixel/') && !/\.json$/.test(f.path) && !/\/ARTILLERY_GUN\//.test(f.path) && !/\/idle_[^/]*$/.test(f.path));
const firstOf = list => list.filter(f => !AFTER(f)), afterOf = list => list.filter(AFTER);
const IMG = /\.(webp|png|jpe?g|gif|svg)$/i, EFFECT = /^audio\/(effects|ui)\/.*\.(wav|mp3|m4a|ogg)$/i;
const decoded = new Map();     // url -> Image (decoded) or true (other files)
const waiters = new Map();     // url -> [resolve]
let status = 'idle';           // idle | loading | done
let tier1Done = false, tier1Waiters = [];
let total = 0, doneCount = 0, tier1Total = 0, tier1Count = 0;
let cache = null;
let manifestFiles = [];          // every file in the manifest, for prepareFiles
export const CACHE_NAME = 'fc-' + (BUILD.commit || 'dev');

export const ready = url => decoded.has(url);
export const imageFor = url => { const v = decoded.get(url); return v && v !== true ? v : null; };
/* 'idle' counts as ready (headless, the simulator, no manifest), but not
   while the manifest is on its way: on a slow line that took seconds, and
   anything waiting on tier 1 (the sound preloads, boot.js and despatch.js)
   went ahead and shared the line with the art the battle needed. */
let starting = false;
export const tier1Ready = () => tier1Done || (status === 'idle' && !starting);
export function whenTier1(){ return tier1Ready() ? Promise.resolve() : new Promise(r => tier1Waiters.push(r)); }
/* Resolves when every url is ready, or after ms, whichever is first. */
export function whenReady(urls, ms = 300){
  const left = urls.filter(u => !decoded.has(u));
  if(!left.length || status === 'idle') return Promise.resolve(true);
  return Promise.race([
    Promise.all(left.map(u => new Promise(r => (waiters.get(u) || waiters.set(u, []).get(u)).push(r)))).then(() => true),
    new Promise(r => setTimeout(() => r(false), ms)),
  ]);
}
function mark(url, value){
  decoded.set(url, value);
  const w = waiters.get(url); if(w){ waiters.delete(url); w.forEach(r => r()); }
}

/* One file, downloaded and decoded. An image is asked for by its own URL, so
   the browser shares the download with the game's own request for it (the
   board tiles, the dice) rather than fetching it twice. While no service
   worker controls the page yet (the first visit's first seconds), what is
   loaded is also put into this build's cache by hand; after that the worker
   keeps everything that passes through it. A failure is passed over: the game
   then fetches that file on demand, as it always did. */
const controlled = () => typeof navigator !== 'undefined' && navigator.serviceWorker && navigator.serviceWorker.controller;
async function keep(url, res){
  if(!cache || controlled() || !res) return;
  try { if(res.ok && res.status === 200 && !(await cache.match(url))) await cache.put(url, res); }
  catch { cache = null; }   // out of room: stop caching, keep loading
}
/* After the first visit's loading: anything not yet in this build's cache (it
   was loaded before the service worker took charge) is copied in, from the
   browser's own cache where it still is, so the next visit has it all. */
async function backfill(files){
  if(!cache) return;
  for(const f of files){
    try {
      if(await cache.match(f.path)) continue;
      const r = await fetch(f.path, { cache: 'force-cache' });
      if(r.ok && r.status === 200) await cache.put(f.path, r);
    } catch { return; }   // out of room or offline: stop, keep what is there
  }
}
async function loadOne(f){
  const url = f.path;
  try {
    if(IMG.test(url)){
      const img = sharedImage(url);   // the same Image the game draws with: one download
      await img.decode();
      mark(url, img);
    } else if(EFFECT.test(url) && AudioManager.loadEffect){
      // Fetched and decoded into a Web Audio buffer, ready to play at once.
      await AudioManager.loadEffect(url).catch(() => {});
      mark(url, true);
    } else {
      const res = await fetch(url);
      if(!res.ok) throw new Error(res.status);
      const copy = res.clone();
      await res.arrayBuffer();
      mark(url, true);
      await keep(url, copy);
    }
  } catch {
    const w = waiters.get(url); if(w){ waiters.delete(url); w.forEach(r => r()); }
  }
  doneCount++;
  if(f.tier === 1 && !AFTER(f)) tier1Count++;
  progress();
}
/* While "Preparing the field" is up, background lists (what a battle does not
   wait for) start nothing new, so the line is the battle's alone: on a slow
   phone line they shared it and held the battle up for tens of seconds. */
let holdBackground = null, releaseBackground = null;
async function runTier(list, background = false){
  let i = 0;
  const worker = async () => {
    while(i < list.length){
      if(background) while(holdBackground) await holdBackground;
      if(i < list.length) await loadOne(list[i++]);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/* Starts the loading (boot.js, at once). Safe to call more than once. */
/* Files a battle need not wait for on this device (the 3D board, js/board3d.js,
   draws its own ground, so the flat board's painted tiles are only fetched in
   the background, in case the player switches to Classic). */
let deferred = [];
export function deferAssets(prefixes){ deferred = prefixes || []; }
export async function startAssetLoading(){
  if(status !== 'idle' || starting || typeof document === 'undefined' || typeof fetch !== 'function') return;
  if(typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent || '')) return;
  let m;
  starting = true;
  const giveUp = () => { starting = false; tier1Waiters.forEach(r => r()); tier1Waiters = []; };
  try { const r = await fetch('assets-manifest.json', { cache: 'no-cache' }); if(!r.ok) return giveUp(); m = await r.json(); }
  catch { return giveUp(); }
  status = 'loading';
  starting = false;
  try { performance.mark('fc:file list in, loading tier 1'); } catch { /* old browser */ }
  manifestFiles = m.files;
  try { if(typeof caches !== 'undefined') cache = await caches.open(CACHE_NAME); } catch { cache = null; }
  const later = f => deferred.some(p => f.path.startsWith(p));
  const t1all = m.files.filter(f => f.tier === 1 && !later(f)), t2 = m.files.filter(f => f.tier === 2 || (f.tier === 1 && later(f)));
  // The painted terrain first: the Classic title board waits for it (render-board playBoardIntroAnimation).
  const t1 = firstOf(t1all).sort((a, b) => b.path.startsWith('assets/terrain/') - a.path.startsWith('assets/terrain/')), t1after = afterOf(t1all);
  total = t1all.length + t2.length; tier1Total = t1.length;
  const t0 = performance.now();
  showProgress();
  await runTier(t1);
  tier1Done = true;
  loaderStats.tier1Ms = Math.round(performance.now() - t0);
  tier1Waiters.forEach(r => r()); tier1Waiters = [];
  try { performance.mark('fc:battle art ready (tier 1)'); } catch { /* old browser */ }
  await runTier(t1after, true);
  await runTier(t2, true);
  loaderStats.allMs = Math.round(performance.now() - t0);
  status = 'done';
  try { performance.mark('fc:everything loaded'); } catch { /* old browser */ }
  progress();
  await backfill([...t1all, ...t2]);
}
export const loaderStats = { tier1Ms: null, allMs: null, get done(){ return doneCount; }, get total(){ return total; } };

/* ---------- the progress line and the battle gate ---------- */
let bar = null, gateEl = null;
function showProgress(){
  if(bar) return;
  const style = document.createElement('style');
  style.textContent = `
#assetProgress{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(2px + env(safe-area-inset-bottom,0px));width:min(240px,40vw);height:2px;z-index:31;
  background:rgba(20,14,6,.45);border-radius:1px;overflow:hidden;pointer-events:none;transition:opacity .6s;}
#assetProgress i{display:block;height:100%;width:0;background:linear-gradient(90deg,#9a7a36,#e2c47a);transition:width .3s;}
html.title-away #assetProgress{opacity:0;}
#assetProgress.done{opacity:0;}
#assetGate{position:fixed;inset:0;z-index:95;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;
  background:rgba(18,12,6,.55);color:#f2e3c0;font:italic 600 19px 'Cormorant Garamond',Georgia,serif;text-shadow:0 1px 3px rgba(0,0,0,.7);}
#assetGate .g-line{width:min(240px,50vw);height:2px;background:rgba(255,255,255,.15);border-radius:1px;overflow:hidden;}
#assetGate .g-line i{display:block;height:100%;width:0;background:linear-gradient(90deg,#9a7a36,#e2c47a);transition:width .3s;}`;
  document.head.appendChild(style);
  bar = document.createElement('div');
  bar.id = 'assetProgress';
  bar.innerHTML = '<i></i>';
  document.body.appendChild(bar);
}
function progress(){
  const share = total ? Math.min(1, doneCount / total) : 1;
  if(bar){ bar.firstChild.style.width = (share * 100).toFixed(1) + '%'; if(status === 'done') bar.classList.add('done'); }
  if(gateEl){ gateEl.querySelector('i').style.width = (tier1Total ? tier1Count / tier1Total * 100 : 100).toFixed(1) + '%'; }
}
/* A battle's starting point calls this first: true means go on now; false
   means it has been put off and `run` will be called once tier 1 is ready. */
let pendingRun = null;
/* Downloads and decodes every manifest file under these path prefixes not
   already loaded (a nation's figures and dice). Resolves when done; at once
   when the loader is not running (headless, the simulator). */
const preparing = new Map();
export function prepareFiles(prefixes){
  if(status === 'idle' || !prefixes || !prefixes.length) return Promise.resolve();
  return whenTier1().then(() => Promise.all(prefixes.map(p => {
    if(!preparing.has(p)){
      // What the battle opens with is waited for; the rest follows on its own.
      const list = manifestFiles.filter(f => f.path.startsWith(p) && !decoded.has(f.path));
      const first = runTier(firstOf(list));
      first.then(() => runTier(afterOf(list), true));
      preparing.set(p, first);
    }
    return preparing.get(p);
  })));
}
const prepared = prefixes => status === 'idle' || !prefixes.length ||
  (tier1Ready() && firstOf(manifestFiles.filter(f => prefixes.some(p => f.path.startsWith(p)))).every(f => decoded.has(f.path)));
export function gateBattle(run, prefixes = []){
  if(tier1Ready() && prepared(prefixes)) return true;
  const first = !pendingRun;
  pendingRun = run;   // a second tap while waiting replaces the first, never doubles it
  if(!gateEl){
    gateEl = document.createElement('div');
    gateEl.id = 'assetGate';
    gateEl.innerHTML = '<div>Preparing the field…</div><div class="g-line"><i></i></div>';
    document.body.appendChild(gateEl);
    if(!holdBackground) holdBackground = new Promise(r => { releaseBackground = r; });
    progress();
  }
  try { performance.mark('fc:battle waiting: Preparing the field'); } catch { /* old browser */ }
  if(first) whenTier1().then(() => prepareFiles(prefixes)).then(() => {
    try { performance.mark('fc:battle starts'); } catch { /* old browser */ }
    if(gateEl){ gateEl.remove(); gateEl = null; }
    if(releaseBackground){ const r = releaseBackground; holdBackground = releaseBackground = null; r(); }
    const r = pendingRun; pendingRun = null;
    if(r) r();
  });
  return false;
}
