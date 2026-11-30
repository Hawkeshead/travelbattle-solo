import { clearFloatingText, initFloatingText } from './floating-text.js';
import { startAssetLoading, whenTier1 } from './asset-loader.js';
import { BUILD } from './build-info.js';
import { initDeployRearrange } from './deploy-rearrange.js';
import { setAnimatingProbe } from './match-save.js';
import { unitAnimations } from './render-board.js';
import { clashResult, clashStart, initFigures } from './render-figures.js';
import { initTelemetrySender } from './telemetry/sender.js';
import { recVisibility } from './telemetry/recorder.js';
import { loadCampaignProgress, resumeCampaignFromStorage } from './campaign.js';
import { cameraToAction, fctSquareToPixel, playBoardIntroAnimation, sizeCanvas, squareToClient } from './render-board.js';
import { setDiceClash, setDiceFrame, setDiceScreenPoint } from './dice.js';
import { initUnitMarkers } from './unit-markers.js';
import { COLS } from './data-core.js';
import { sharedArmiesEnabled } from './online-session.js';
import { initDesk } from './render-desk.js';
import { initBattleControls, initBoardInput } from './ui-battle.js';
import { CAMPAIGNS_ENABLED, MENU_ART, prepareTitleBoard, replayBattleFromNote, showModeSelect, startAmbientLayer } from './ui-menus.js';
import { REPLAY_NOTE } from './engine-objectives.js';
import { AudioManager } from './audio-manager.js';
import { initSafeArea } from './safe-area.js';
import { initBoard3D } from './board3d.js';
import { FOOT_ACK, FOOT_ACK_ALT, MUSKET_VOLLEY_TAKES, TURN_THEME, VOLLEY_COMMAND } from './ui-battle.js';
import { RALLY_CALL } from './engine-rules.js';
import { DESPATCH_SOUNDS, initDespatch } from './despatch.js';

/* LOAD LOG (30 Nov 2026): add ?loadlog to the address and a panel shows,
   live, how long each stage of loading took on this device and which files
   were slowest (from the browser's own timings). For diagnosing slow loads
   on a real machine; nothing else changes. */
export const loadMark = name => { try { performance.mark('fc:' + name); } catch { /* old browser */ } };
const LOAD_LOG = typeof location !== 'undefined' && /[?&]loadlog\b/.test(location.search);
if(LOAD_LOG) try { performance.setResourceTimingBufferSize(10000); } catch { /* old browser */ }   // the default keeps only 250
if(LOAD_LOG) setTimeout(() => {
  const el = document.createElement('pre');
  el.style.cssText = 'position:fixed;left:6px;top:6px;z-index:99999;max-width:min(640px,94vw);max-height:90vh;overflow:auto;margin:0;padding:8px 10px;background:rgba(0,0,0,.82);color:#e8ffd8;font:11px/1.35 ui-monospace,Menlo,Consolas,monospace;white-space:pre-wrap;pointer-events:none;border-radius:6px';
  document.body.appendChild(el);
  let gl = '';
  try { const g = document.createElement('canvas').getContext('webgl'); const x = g && g.getExtension('WEBGL_debug_renderer_info'); gl = g ? String(g.getParameter(x ? x.UNMASKED_RENDERER_WEBGL : g.RENDERER)) : 'none'; } catch { gl = '?'; }
  const nav = performance.getEntriesByType('navigation')[0] || {};
  const f = ms => (ms / 1000).toFixed(1) + 's';
  const tick = () => {
    const res = performance.getEntriesByType('resource');
    const net = res.filter(r => r.transferSize > 0), kb = Math.round(net.reduce((a, r) => a + r.transferSize, 0) / 1024);
    const slow = [...res].sort((a, b) => b.duration - a.duration).slice(0, 10)
      .map(r => `  ${f(r.duration).padStart(6)} ${(r.transferSize ? Math.round(r.transferSize / 1024) + 'KB' : 'cache').padStart(7)}  start ${f(r.startTime)}  ${r.name.replace(location.origin, '').split('?')[0].slice(-48)}`);
    const marks = performance.getEntriesByType('mark').filter(m => m.name.startsWith('fc:')).map(m => `  ${f(m.startTime).padStart(6)}  ${m.name.slice(3)}`);
    const c = navigator.connection || {};
    el.textContent = [`GROGNARDS LOAD LOG  ${f(performance.now())} since opening`,
      `page html ${f(nav.responseEnd || 0)}, scripts ready ${f(nav.domContentLoadedEventEnd || 0)}, all loaded ${f(nav.loadEventEnd || 0)}`,
      `offline copy (service worker): ${navigator.serviceWorker && navigator.serviceWorker.controller ? 'yes' : 'no'}   board: ${window.__board3d && window.__board3d.active ? '3D' : 'Classic'}`,
      `graphics: ${gl}   cores ${navigator.hardwareConcurrency || '?'}   memory ${navigator.deviceMemory || '?'}GB   line ${c.effectiveType || '?'} ${c.downlink ? c.downlink + 'Mbps' : ''}`,
      `files: ${res.length} asked for, ${net.length} from the internet (${kb} KB), the rest from the device`,
      'stages:', ...marks, 'slowest files:', ...slow].join('\n');
  };
  tick(); setInterval(tick, 500);
}, 0);

/* The title screen comes first (see THE TITLE SCREEN below). */
let titleFirst = false;
function startLoadingAfterTitle(){
  const imgs = [...document.querySelectorAll('#titleMenu img, #titleMark img')];
  const landed = i => i.complete ? Promise.resolve() : new Promise(r => { i.addEventListener('load', r, { once: true }); i.addEventListener('error', r, { once: true }); });
  Promise.race([Promise.all(imgs.map(landed)), new Promise(r => setTimeout(r, 5000))]).then(() => { loadMark('menu art in, background loading starts'); startAssetLoading(); });
}

/* =========================================================
   BOOT
   The single entry point. Everything above this file defines things;
   this file is the only one that *does* anything at start-up.

   Keeping start-up in one explicit function — rather than spread across
   whichever statements happened to sit at the top level of each file —
   means the order is visible here instead of being an emergent property
   of the script order in index.html.
========================================================= */

export function start(){
  // Input and control wiring first, so the DOM is fully live before any
  // screen is drawn.
  initDesk();
  initBoard3D();   // the 3D board, when this device can and the player has not chosen Classic (board3d.js)
  initBoardInput();
  initBattleControls();

  // Browsers block audio until a real user gesture — unlock on the very
  // first tap/click anywhere, regardless of which button starts the game.
  // Preload the effects a player is likely to trigger almost immediately
  // (selecting/moving a unit) right here too, so the very first click
  // doesn't also pay that effect's one-time fetch+decode cost on top of
  // unlocking — see AudioManager.playEffect's buffer cache.
  document.addEventListener('pointerdown', ()=>{
    AudioManager.unlock();
    /* No menu music (removed by request). The countryside ambience is queued
       before the title intro below; unlock() starts it on this first touch,
       since a browser will not play sound before one. */
    /* EVERY effect, not just two. Only the click and the march were preloaded,
       so each of the other eight paid a one-time fetch and decode the first time
       it was needed. That is why a unit had to be selected two or three times
       before its sound arrived: the first tap was fetching the file, not failing.
       They total well under a megabyte and this runs on the first gesture, when
       the player is still on the menus.
       29 Nov 2026: once the battle's art is in (whenTier1), not at once. The
       first touch is usually Quick Battle itself, and some 4 MB of sound
       arriving then shared the line with the art the battle was waiting for,
       holding "Preparing the field" up by seconds on a phone. A sound needed
       before it arrives is still fetched then and there. */
    whenTier1().then(() => AudioManager.preloadEffects([
      'audio/effects/chess-piece-placed.wav', 'audio/effects/infantry-marching.wav',
      'audio/effects/guard-march-french.mp3',
      'audio/effects/cavalry-select-sword.wav', 'audio/effects/cavalry-gallop.wav',
      'audio/effects/brigadier-select-attention.wav', 'audio/effects/brigadier-gallop.wav',
      'audio/effects/artillery-select.wav', 'audio/effects/artillery-move.wav',
      'audio/effects/artillery-fire.wav', 'audio/effects/artillery-impact.wav',
      'audio/effects/battle-resolve.wav',   // the fight's bed under the dice: decoded early so the first fight is not silent
      'audio/effects/dice-roll-1.mp3', 'audio/effects/dice-roll-2.mp3', 'audio/effects/dice-roll-3.mp3', 'audio/effects/dice-roll-4.mp3',   // the roll sounds
      'audio/effects/unit-destroyed.wav',
      /* The volley takes are four seconds each and much the largest effects in
         the set, so they are the ones that would most obviously arrive late if
         fetched on first use. Imported rather than listed again, so the preload
         set cannot drift from what actually plays. */
      ...MUSKET_VOLLEY_TAKES,
      /* Both sides' acknowledgements, flattened. An empty side contributes
         nothing, so this is already correct for the French takes arriving later
         without anyone having to remember to come back here. */
      ...Object.values(FOOT_ACK).flat(),
      ...Object.values(FOOT_ACK_ALT).flat(),
      // The despatch case that ends each phase (despatch.js).
      ...Object.values(DESPATCH_SOUNDS),
      ...Object.values(RALLY_CALL).flat(),
      // The volley order plays first, so it matters most that it is not late.
      ...Object.values(VOLLEY_COMMAND).filter(Boolean).map(c => c.file),
      // Turn themes open every turn, including the very first one.
      ...Object.values(TURN_THEME).filter(Boolean).map(t => t.file),
    ]));
  }, { once:true });

  // Then either resume the campaign in progress or show the title screen.
  //
  // The OPERATIONS_ENABLED check matters as much as withdrawing the menu button:
  // this path runs before any menu is drawn, so a player who already had a
  // campaign saved would otherwise be dropped straight back into a parked
  // feature on every single load, with no route out. The save itself is left
  // alone rather than cleared — it is their progress, and it should still be
  // there when Campaigns come back.
  /* 4 Oct 2026: Campaigns are back, played through campaign-play.js and its
     own progress (fc_campaign_v2), entered from the Campaigns menu, never by
     auto-resume. The old format's save (tbCampaignProgress, the retired
     campaign.js) is never resumed: its flow no longer exists. It is left in
     storage, untouched. An unfinished campaign battle comes back through the
     start screen's Resume Battle, like any other. */
  const savedCampaignProgress = null;
  void CAMPAIGNS_ENABLED; void loadCampaignProgress;
  /* THE CAMPAIGN MAP opens every battle, and returns from it, on a fresh page
     (as New Battle always has), so no state from one fight leaks into the
     next. It leaves a one-shot note in sessionStorage saying where to land:
     'battle' (start the pending battle) or 'map'. No title intro then. */
  let campaignMapLanding = null;
  try { campaignMapLanding = sessionStorage.getItem('fc_cmap_launch'); sessionStorage.removeItem('fc_cmap_launch'); } catch { /* no storage: the title screen as usual */ }
  /* REPLAY BATTLE (engine-objectives.js) leaves the same kind of one-shot
     note: the battle to start again, from the top. */
  let replayNote = null;
  try { replayNote = JSON.parse(sessionStorage.getItem(REPLAY_NOTE) || 'null'); sessionStorage.removeItem(REPLAY_NOTE); } catch { /* no storage or a bad note: the title screen */ }
  if(replayNote && !campaignMapLanding){
    document.documentElement.classList.add('title-away');
    prepareTitleBoard();
    sizeCanvas();
    replayBattleFromNote(replayNote);
  } else if(campaignMapLanding){
    document.documentElement.classList.add('title-away');
    prepareTitleBoard();
    sizeCanvas();
    // Back on the campaign map: the same countryside bed as the title screen.
    if(campaignMapLanding !== 'battle') AudioManager.playAmbience('audio/ambience/countryside.mp3');
    import('./campaign-map-ui.js').then(m => m.landAfterReload(campaignMapLanding));
  } else if(savedCampaignProgress){
    resumeCampaignFromStorage(savedCampaignProgress);
  } else {
    /* THE TITLE SCREEN (4 Oct 2026): a battlefield falls into place, the
       clouds come in, then the menu appears along the bottom. */
    prepareTitleBoard();
    sizeCanvas();
    // Birdsong and wind under the title: queued as the battlefield falls into
    // place, heard from the player's first touch.
    AudioManager.playAmbience('audio/ambience/countryside.mp3');
    /* 30 Nov 2026: the title's own pictures are asked for first, and the
       background loading (asset-loader) waits until the title is up with its
       menu art (startLoadingAfterTitle, below), so on a busy line the title
       board and the menu are never left half drawn behind sounds, figure
       frames and the 3D engine. */
    titleFirst = true;
    loadMark('title screen started');
    for(const src of ['assets/ui/title_grognards.webp', ...Object.values(MENU_ART).map(n => `assets/ui/menu/${n}.webp`)]){
      const img = new Image();
      try { img.fetchPriority = 'high'; } catch { /* older browser */ }
      img.src = src;
    }
    playBoardIntroAnimation(()=>{ loadMark('title intro finished, menu shown'); startAmbientLayer(); showModeSelect(true); startLoadingAfterTitle(); });
  }

  /* Layer init after sizeCanvas, which is what first places and sizes it.
     floating-text is a leaf: it is handed the element and the coordinate
     function and imports neither. */
  initFloatingText(document.getElementById('fct-layer'), fctSquareToPixel);
  /* Cleared on resize and orientation change rather than repositioned live: a
     label is a 1.1s transient, so redrawing it in a new geometry is more work
     and more ways to be wrong than simply letting the burst go. */
  window.addEventListener('resize', clearFloatingText);
  window.addEventListener('orientationchange', clearFloatingText);
}

start();

/* An invite link (?join=CODE) opens straight into the online lobby with the
   code filled in, joining at once if this phone already knows its player's
   name. Loaded on demand like the menu button. */
{
  const joinCode = new URLSearchParams(location.search).get('join');
  if(joinCode) import('./online.js').then(m => m.openLobby({ joinCode }));
  const groupCode = new URLSearchParams(location.search).get('group');
  if(groupCode) import('./online-group.js').then(m => m.openGroupLobby({ joinCode: groupCode }));
  // Shared armies (?shared=CODE&sharedArmies=1, behind the flag while reviewed).
  const sharedCode = new URLSearchParams(location.search).get('shared');
  if(sharedCode && sharedArmiesEnabled()) import('./online-shared.js').then(m => m.openSharedLobby({ joinCode: sharedCode }));
}

/* Before the board is first sized: it decides how much of the screen the board gets. */
initSafeArea();
initDespatch();
// Match telemetry: time with the app in the background is not playing time.
document.addEventListener('visibilitychange', () => recVisibility(document.hidden));
// ...and finished matches go to the outbox and on to Supabase (telemetry/sender.js).
initTelemetrySender();
// Unit figures: load the sprite-sheet sidecars (render-figures.js).
initFigures();
/* EVERYTHING READY BEFORE IT IS NEEDED (asset-loader.js, sw.js). The art and
   sounds a battle needs load and decode during the title screen, and the
   service worker keeps the game on the phone: from the second visit it opens
   from there. The worker's address carries the build, so each deploy installs
   a fresh one and clears the old build's files. */
if(!titleFirst) startAssetLoading();
else setTimeout(startAssetLoading, 40000);   // a safety net: never later than this (it runs once)
if(typeof navigator !== 'undefined' && navigator.serviceWorker && /^https?:$/.test(location.protocol)){
  navigator.serviceWorker.register('sw.js?v=' + encodeURIComponent(BUILD.commit || 'dev'), { scope: './' }).catch(() => { /* no worker: the game runs as before */ });
}
/* Dice on the board (dice.js): a square's centre in #diceOverlay's frame, which
   is #boardWrap's, and one square's size on screen, at the current pan and zoom. */
setDiceScreenPoint((x, y) => {
  const wrap = document.getElementById('boardWrap');
  const wr = wrap.getBoundingClientRect(), p = squareToClient(x, y);   // flat or 3D board, at its pan and zoom
  return { x: p.x - wr.left, y: p.y - wr.top, cell: p.cell };
});
/* Framing a fight for its dice: the units themselves plus two squares either
   side across the screen, where the dice groups sit, kept on the board. */
initUnitMarkers();   // the cockade over a selected or acting unit (unit-markers.js)
import('./spyglass.js');   // the Spyglass dial: follow the AI's thinking (solo games only)
setDiceFrame(points => {
  const pad = [];
  for(const p of points) for(const dx of [-2, 2]) pad.push({ x: Math.max(0, Math.min(COLS - 1, p.x + dx)), y: p.y });
  cameraToAction([...points, ...pad], { durationMs: 420 });
});
// The two units in a fight step together while its dice are up (render-figures).
setDiceClash({ start: clashStart, result: clashResult });
// Rearranging a complete deployment by drag or tap (deploy-rearrange.js).
initDeployRearrange();
// Match save: it may only save when no unit is mid-animation (match-save.js).
setAnimatingProbe(() => Object.keys(unitAnimations).length > 0);

/* ?fps in the address shows a small frame-rate meter in the corner, for
   checking smoothness on a real phone: frames per second over the last
   second, and the longest gap between frames (a stutter shows as a big one). */
if(new URLSearchParams(location.search).has('fps')){
  const el = document.createElement('div');
  el.style.cssText = 'position:fixed;left:calc(env(safe-area-inset-left,0px) + 70px);bottom:calc(env(safe-area-inset-bottom,0px) + 4px);z-index:99;' +
    'font:12px ui-monospace,monospace;color:#fff;background:rgba(0,0,0,.6);padding:2px 6px;border-radius:4px;pointer-events:none';
  document.body.appendChild(el);
  let frames = 0, worst = 0, last = performance.now(), windowStart = last;
  const tick = now => {
    frames++; worst = Math.max(worst, now - last); last = now;
    if(now - windowStart >= 1000){
      el.textContent = `${Math.round(frames * 1000 / (now - windowStart))} fps  worst ${Math.round(worst)} ms`;
      frames = 0; worst = 0; windowStart = now;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/* No browser menu on a long press or right click over the game (17 Oct 2026),
   except in typing fields, where copy and paste are wanted; and no dragging
   pictures off the page. */
if(typeof document !== 'undefined'){
  const typing = t => t && (t.closest && t.closest('input, textarea, [contenteditable="true"]'));
  document.addEventListener('contextmenu', e => { if(!typing(e.target)) e.preventDefault(); });
  // Nothing is dragged off the page: not pictures, links, drawings or the board (the game's own drags are pointer events, not this).
  document.addEventListener('dragstart', e => { if(!typing(e.target)) e.preventDefault(); });
  /* iPhone Safari pinch-zooms the page whatever touch-action says; its own
     gesture events stop that. The board's pinch-to-zoom is pointer events
     (render-board.js), so it is not affected. */
  for(const ev of ['gesturestart', 'gesturechange']) document.addEventListener(ev, e => e.preventDefault(), { passive: false });
}
