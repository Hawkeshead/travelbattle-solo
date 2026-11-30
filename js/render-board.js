import { sharedImage } from './image-store.js';
import { zeroedSquares } from './engine-rules.js';
import { drawSpotMen, drawSpotMenOverlay } from './spot-men.js';
import { AudioManager } from './audio-manager.js';
import { anyFiguresOn, clashActive, figuresOn, drawFigureBodies, figuresAnimating, hasFigures } from './render-figures.js';
import { CELL, COLS, HALF_COLS, ROWS, SIDES, SIDE_LABEL, TB_DATA, TERRAIN_STYLE, UNIT_TYPES, edgeKey, rotatePointCW, setCell, state } from './data-core.js';
import { drawGunfire, gunfireActive, spawnDeathSmoke, spawnGunfire } from './render-gunfire.js';
import { FARM_COUNT, GRASS_DETAIL_COUNT, HILL_COUNT, ROAD, WOODS_COUNT, buildRoadGraph, farmMirrored, farmOverlaySet, farmPicks, grassPicks, hillPick, roadChains, smoothChain, woodsPick } from './terrain-v2.js';
import { brigadierDisplacementCell, clearAmbushIfOutOfWoods, inBounds, inStoryArea, isVip, storyRule, removeUnit, isRoadLike, movableUnitsForSide, neighbors8, reconstructPath, terrainAt } from './engine-rules.js';
import { pathCrossesFord } from './engine-water.js';
import { log, logReplay } from './engine-state.js';
import { UNIT_IMAGES, drawColumnUnitPair, drawUnit, highlightCells } from './render-units.js';
import { renderAiDebugPanel } from './ui-battle.js';
import { dragState } from './ui-deployment.js';

/* =========================================================
   THE 3D BOARD (js/board3d.js, 7 Nov 2026)
   When it is on, the terrain and the figures are drawn in 3D and this
   canvas draws only what lies on the ground (highlights, the grid, action
   lines, craters, bodies, the Spyglass...), which the 3D board drapes over
   its ground. It registers itself here, so this module imports nothing of
   it: taps, the camera and anything placed over a square ask it through the
   few functions below.
========================================================= */
let board3d = null;
export function setBoard3D(d){ board3d = d || null; }
// Never while the rules manual borrows the drawing code for its diagrams (beginDiagramMode).
export const board3dOn = () => !!(board3d && board3d.active) && !diagramScopeActive;
/* A square's centre on the screen (client px) and one square's size there, at
   the current pan and zoom, flat or 3D. For anything placed over a square. */
export function squareToClient(x, y){
  if(board3dOn()) return board3d.project(x, y);
  const r = canvas.getBoundingClientRect(), cell = r.width / SCOLS(), s = toScreen(x, y);
  return { x: r.left + (s.x + 0.5) * cell, y: r.top + (s.y + 0.5) * cell, cell };
}

/* =========================================================
   RENDERING
========================================================= */
// You always sit behind your own troops on screen, regardless of which
// side you're playing. Purely a rendering/input transform — internal
// board coordinates, movement, LOS, and board rotation are untouched.
// Self-inverse (flipping twice returns the original), so the same
// function converts board->screen and screen->board.
export function screenFlipActive(){
  return state.mode==='ai' && state.aiSide===SIDES.RED; // human is playing France (Blue), whose zone is internally "top"
}
export function sy(y){
  return screenFlipActive() ? (ROWS-1-y) : y;
}

/* THE VIEW: which edge of the map sits at the bottom of this device's screen.
   'S' is the board as stored and 'N' is the long-standing vertical flip above
   (France vs the AI). 'E' and 'W' turn the board a quarter so a player whose
   army starts on the east or west edge also sits behind their own troops;
   they need a square board (the 20x20 map), since the canvas keeps its shape.

   Every square-to-screen conversion goes through toScreen / fromScreen. The
   art is never rotated: each tile is still drawn upright at its new position,
   and roads pick their tile from the directions they run ON SCREEN, which is
   how the rotated quadrants of the four-board map already work. Both are
   linear, so they take fractional squares (a unit mid-animation) too. */
export function viewEdge(){
  return state.viewEdge || (screenFlipActive() ? 'N' : 'S');
}
export function toScreen(x, y){
  switch(viewEdge()){
    case 'N': return { x, y: ROWS-1-y };
    case 'E': return { x: ROWS-1-y, y: x };
    case 'W': return { x: y, y: COLS-1-x };
    default:  return { x, y };
  }
}
export function fromScreen(sx_, sy_){
  switch(viewEdge()){
    case 'N': return { x: sx_, y: ROWS-1-sy_ };
    case 'E': return { x: sy_, y: ROWS-1-sx_ };
    case 'W': return { x: COLS-1-sy_, y: sx_ };
    default:  return { x: sx_, y: sy_ };
  }
}
/* The board's size AS SHOWN: a side view (edge E or W, the corridor battles)
   shows ROWS across and COLS down. */
const sideView = () => { const e = viewEdge(); return e === 'E' || e === 'W'; };
export const SCOLS = () => sideView() ? ROWS : COLS;
export const SROWS = () => sideView() ? COLS : ROWS;
const SX = (x, y) => toScreen(x, y).x;
/* Something drawn on the ground under the units, registered from outside
   (the Spyglass, js/spyglass.js) so this module imports nothing of it. */
let boardUnderlay = null;
export function setBoardUnderlay(fn){ boardUnderlay = fn || null; }
const SY = (x, y) => toScreen(x, y).y;

/* =========================================================
   UNIT MOVEMENT ANIMATION
   Units jumped instantly to their new square, which made rapid AI
   turns hard to follow. animateUnitTo() updates the logical position
   immediately (game logic never waits on animation) but the VISUAL
   position eases toward it over a short duration; drawUnit reads the
   interpolated position instead of u.x/u.y directly.
========================================================= */
export let unitAnimations = {}; // unitId -> {fromX, fromY, toX, toY, startTime, duration}
export let activeActionLine = null; // {fromX, fromY, toX, toY, color, expiresAt} — who's firing/fighting whom
export let deathEffects = []; // {x, y, startTime} — skull for 2s, then smoke fades over another 2s
export let animFrameHandle = null;

// Undo and the replay player both need to wipe every in-flight visual effect.
// They used to assign to these three bindings directly from another file;
// under ES modules that throws, so the reset lives here instead.
export function clearUnitAnimations(){
  unitAnimations = {};
}

export function clearTransientRenderState(){
  unitAnimations = {};
  activeActionLine = null;
  deathEffects = [];
}

export const DEATH_SKULL_MS = 2000, DEATH_SMOKE_MS = 2000;
const DEATH_SKULL_DISSOLVE_MS = 600;   // v2: the skull fades into its smoke over this long
export function addDeathEffect(x, y){
  deathEffects.push({x, y, startTime: Date.now()});
  /* The death cry belongs WITH the skull, not beside it.

     Sounding it here rather than in removeUnit means the two halves of the same
     effect can never come apart: anything that raises a skull makes the noise,
     and anything that does not, does not. That distinction already matters. A
     Brigadier whose Brigade breaks is removed but withdraws rather than dying,
     and removeUnit deliberately skips the death effect for him. He should not
     scream either.

     This does put an audio call in the renderer, which I avoided for the board
     ambience on the grounds that the renderer has no business knowing about
     sound. The difference is that addDeathEffect IS the effect rather than the
     board: skull, smoke and cry are one thing presented three ways. */
  // Panned to where the unit fell. panForBoardX is the coarse three-zone helper
  // the other positional effects use.
  AudioManager.playEffect('unit-destroyed', 'audio/effects/unit-destroyed.wav', 'majorCombat',
    { pan: AudioManager.panForBoardX(x), volumeScale: 1.2 });   // 20% louder, on request
  ensureAnimationLoopRunning();
}
export function addCrater(x, y){
  if(state.craters.some(c=>c.x===x && c.y===y)) return; // already scarred, don't stack markers
  state.craters.push({x, y});
}

/* =========================================================
   DISPLAY PATH — how a unit got there, not whether it could

   The engine has already ruled the move legal. This exists only so the icon
   travels through the squares it crossed instead of sliding across the board on
   a straight line.

   Deliberately NOT reconstructPath from the movement search. That search treats
   squares holding other units as blocked, because for legality they are. For
   DISPLAY they are not: a unit whose route runs through its own supports rides
   through those squares and out the far side, which is what actually happened.
   Routing around them, or failing to find a route and falling back to a straight
   line, would both be wrong.

   Terrain restrictions ARE respected, so cavalry never animates through a
   building it could not enter. Occupancy is the only thing ignored.
========================================================= */
/* Long enough for a ROUT, not just a move. The old value was 8 with the note
   "no legal move is longer", which is true and beside the point: a rout is not a
   legal move, it is a retreat to the unit's own board edge and can cross almost
   the whole board. Beyond the limit the search gave up and returned a two-point
   fallback, and the duration is derived from the path length, so a nine-tile
   retreat was timed as a one-tile step and crossed the board in 0.76s. That is
   what "the unit vanishes and reappears at the edge" actually was.

   COLS+ROWS is comfortably beyond any possible retreat on this board. */
const DISPLAY_PATH_MAX = COLS + ROWS;

export function displayPath(u, fromX, fromY, toX, toY){
  if(fromX===toX && fromY===toY) return [{x:fromX, y:fromY}];
  const t = UNIT_TYPES[u.type];
  const passable = (x,y)=>{
    if(!inBounds(x,y)) return false;
    const terr = terrainAt(x,y);
    return !(terr.restrictTo && !terr.restrictTo.includes(t.key));
  };
  /* The straight walk first. Movement is chebyshev, so stepping one square at a
     time toward the destination is ALWAYS optimal in step count, and it is the
     straightest possible route by construction. That settles the plan's
     tie-breaking rule (fewest direction changes) without needing to score
     alternatives: a search would find equal-cost routes that wander around
     occupied squares and pick between them arbitrarily, which is how a unit
     ends up appearing to sidestep its own supports.

     Only when terrain blocks the straight walk does the search below run. */
  const straight = [{x:fromX, y:fromY}];
  let sx = fromX, sy_ = fromY, straightOk = true;
  for(let i=0; i<DISPLAY_PATH_MAX; i++){
    if(sx===toX && sy_===toY) break;
    sx += Math.sign(toX-sx); sy_ += Math.sign(toY-sy_);
    const atGoal = (sx===toX && sy_===toY);
    if(!passable(sx, sy_) && !atGoal){ straightOk = false; break; }
    straight.push({x:sx, y:sy_});
    if(atGoal) break;
  }
  if(straightOk && straight.length &&
     straight[straight.length-1].x===toX && straight[straight.length-1].y===toY){
    return straight;
  }

  const startKey = fromX+','+fromY, goal = toX+','+toY;
  const cameFrom = new Map();
  const dist = new Map([[startKey, 0]]);
  const queue = [{x:fromX, y:fromY, d:0}];
  while(queue.length){
    const cur = queue.shift();
    if(cur.d >= DISPLAY_PATH_MAX) continue;
    for(const n of neighbors8(cur.x, cur.y)){
      const key = n.x+','+n.y, nd = cur.d+1;
      if(dist.has(key) && dist.get(key) <= nd) continue;
      if(!passable(n.x, n.y) && key !== goal) continue;   // the destination is legal by definition
      dist.set(key, nd);
      cameFrom.set(key, cur.x+','+cur.y);
      queue.push({x:n.x, y:n.y, d:nd});
    }
  }
  if(!cameFrom.has(goal)) return [{x:fromX,y:fromY},{x:toX,y:toY}];
  const out = [];
  let key = goal;
  for(let i=0; i<DISPLAY_PATH_MAX+2; i++){
    const [x,y] = key.split(',').map(Number);
    out.push({x, y});
    if(key === startKey) break;
    key = cameFrom.get(key);
    if(key === undefined) return [{x:fromX,y:fromY},{x:toX,y:toY}];
  }
  return out.reverse();
}

/* Distance along a polyline, so the tween is parametrised by how far the unit
   has travelled rather than by which segment it is on. Per-segment easing
   stutters at every waypoint; this does not. */
function polylineLength(path){
  let total = 0;
  for(let i=1;i<path.length;i++){
    total += Math.hypot(path[i].x-path[i-1].x, path[i].y-path[i-1].y);
  }
  return total;
}

/* Corner rounding. A sharp 90-degree turn reads as mechanical, and a fully
   smoothed spline reads as if the unit skipped squares, so the corner is eased
   only within CORNER_R of the waypoint. The icon still passes through the centre
   region of every square it enters. */
const CORNER_R = 0.30;

function roundCorner(path, i, local){
  const prev = path[i-1], here = path[i], next = path[i+1];
  if(!next) return null;
  const inDir  = { x: here.x-prev.x, y: here.y-prev.y };
  const outDir = { x: next.x-here.x, y: next.y-here.y };
  if(inDir.x===outDir.x && inDir.y===outDir.y) return null;  // straight through
  const distToCorner = 1 - local;
  if(distToCorner > CORNER_R) return null;
  // Quadratic bezier with the control point AT the corner, so the curve still
  // passes close to the square's centre rather than cutting it off.
  const b = (1 - distToCorner/CORNER_R) * 0.5 + 0.5;
  const p0 = { x: here.x - inDir.x*CORNER_R,  y: here.y - inDir.y*CORNER_R };
  const p2 = { x: here.x + outDir.x*CORNER_R, y: here.y + outDir.y*CORNER_R };
  const mt = 1-b;
  return { x: mt*mt*p0.x + 2*mt*b*here.x + b*b*p2.x,
           y: mt*mt*p0.y + 2*mt*b*here.y + b*b*p2.y };
}

function pointAlongPolyline(path, fraction, corners){
  if(path.length === 1) return { x:path[0].x, y:path[0].y };
  const target = polylineLength(path) * fraction;
  let walked = 0;
  for(let i=1;i<path.length;i++){
    const seg = Math.hypot(path[i].x-path[i-1].x, path[i].y-path[i-1].y);
    if(walked + seg >= target || i === path.length-1){
      const local = seg === 0 ? 0 : Math.min(1, (target - walked) / seg);
      if(corners){
        const c = roundCorner(path, i, local);
        if(c) return c;
      }
      return { x: path[i-1].x + (path[i].x-path[i-1].x)*local,
               y: path[i-1].y + (path[i].y-path[i-1].y)*local };
    }
    walked += seg;
  }
  return { x:path[path.length-1].x, y:path[path.length-1].y };
}

/* Vertical gait bob, DRAW TIME ONLY.

   Deliberately not part of getUnitVisualPos: that value feeds the depth sort,
   and a unit whose sort key bobbed would flicker in front of and behind terrain
   at a row boundary. Callers that need to sort ask for the position; callers
   that draw add this on top. */
/* ROAD DUST.

   Emitted only while the segment being crossed is a road square: that is where
   the extra square of movement came from, so the route should show it. One puff
   per square centre crossed rather than a continuous trail, which would read as
   a smoke plume instead of hooves on a dry road.

   Shares the look of the board intro's dust (same colour and ellipse) at lower
   opacity and a shorter life, so the two read as the same material. Kept here
   rather than extracted into a shared emitter: the intro's version is welded
   into its own rAF loop and pulling it out would touch the intro for no gain.
========================================================= */
export const ROAD_DUST = { alpha: 0.22, ms: 420, radius: 0.13 };
const roadDust = [];   // {x, y, startTime} in board coordinates

function emitRoadDustIfCrossing(u, anim, pos){
  if(!anim.path || anim.path.length < 2) return;
  // Which waypoint have we just passed? Only the moment of crossing emits.
  const idx = Math.round(pos.x) === pos.x && Math.round(pos.y) === pos.y ? -1 : Math.floor(
    (anim.path.length - 1) * Math.max(0, Math.min(1, (Date.now() - anim.startTime) / anim.duration)));
  if(idx < 0 || idx >= anim.path.length) return;
  const sq = anim.path[idx];
  if(!sq || anim.dustAt === idx) return;
  anim.dustAt = idx;
  if(!isRoadLike(terrainAt(sq.x, sq.y))) return;
  roadDust.push({ x: SX(sq.x,sq.y)*CELL + CELL/2, y: (SY(sq.x,sq.y)+1)*CELL, startTime: Date.now() });
}

export function drawRoadDust(){
  const now = Date.now();
  for(let i=roadDust.length-1; i>=0; i--){
    const p = roadDust[i];
    const age = now - p.startTime;
    if(age > ROAD_DUST.ms){ roadDust.splice(i,1); continue; }
    const t = age/ROAD_DUST.ms;
    ctx.save();
    ctx.globalAlpha = ROAD_DUST.alpha*(1-t);
    ctx.fillStyle = '#c9b98a';
    const r = CELL*ROAD_DUST.radius*(0.4+0.6*t);
    ctx.beginPath(); ctx.ellipse(p.x, p.y, r, r*0.45, 0, 0, Math.PI*2); ctx.fill();
    ctx.restore();
  }
  return roadDust.length > 0;
}

/* The kind of move a unit is animating ('march', 'rout', 'charge'...), or null
   when it is standing: the unit figures play march or flee from this. */
export function unitMoveKind(id){
  const a = unitAnimations[id];
  if(!a || Date.now() < a.startTime || Date.now() > a.startTime + a.duration) return null;
  return a.kind || 'march';
}

export function unitGaitOffset(u){
  const anim = unitAnimations[u.id];
  if(!anim) return 0;
  const g = GAIT[UNIT_TYPES[u.type].key];
  if(!g) return 0;
  if(Date.now() < anim.startTime) return 0;   // held before a delayed start
  const elapsed = (Date.now() - anim.startTime) / 1000;
  // Faded in and out so a unit does not appear to jolt as it starts and stops.
  const t = Math.min(1, (Date.now() - anim.startTime) / anim.duration);
  const fade = Math.sin(Math.PI * t);
  return -Math.abs(Math.sin(elapsed * Math.PI * g.hz)) * g.amp * fade;
}

/* =========================================================
   ROUT RENDER PROBE

   "The routed unit vanishes and reappears at the board edge" has survived three
   attempts to fix it, all of which reasoned about the code. It is still live.

   The instrumentation that exists (the routAnim replay event) records what the
   animation was SET UP with, and in every logged rout those numbers are
   correct: right number of path points, non-zero duration, destination not equal
   to origin. So the fault is downstream of setup, and nothing records what the
   renderer then did.

   This probe closes that gap. It samples the unit at the point it is actually
   drawn, so absence of samples is itself the answer. Four outcomes, each
   pointing somewhere completely different:

     no samples at all   -> drawUnit was never called: a culling or grouping
                            fault in draw(), not an animation fault
     NaN / off-board xy   -> being drawn where it cannot be seen
     xy already at target -> interpolation collapsing to the destination
     xy correct throughout-> drawn correctly, so something is covering it and
                            this is a compositing problem, not an animation one

   overlayUp is sampled alongside, because the last of those is otherwise
   indistinguishable from the first by eye.

   Deliberately cheap: at most MAX_SAMPLES entries, throttled, and only while a
   rout is in flight. It costs nothing on any other move.
========================================================= */
const ROUT_PROBE_MAX_SAMPLES = 10;
let routProbe = null;

export function beginRoutProbe(u, anim){
  routProbe = {
    unitId: u.id, label: u.historicalName || UNIT_TYPES[u.type].key,
    from: {x:anim.fromX, y:anim.fromY}, to: {x:anim.toX, y:anim.toY},
    startTime: anim.startTime, duration: anim.duration,
    pathPoints: anim.path ? anim.path.length : 0,
    samples: [], drawCalls: 0, frames: 0, grouped: null, flushed: false,
  };
}

// Called from drawUnit for every unit drawn, so the probe sees exactly what the
// renderer saw. Cheap early-out for the 99.9% of calls that are not a rout.
export function routProbeSample(u, vp, cx, cy){
  if(!routProbe || routProbe.unitId !== u.id || routProbe.flushed) return;
  routProbe.drawCalls++;
  if(routProbe.samples.length >= ROUT_PROBE_MAX_SAMPLES) return;
  const elapsed = Date.now() - routProbe.startTime;
  const t = routProbe.duration ? elapsed/routProbe.duration : 1;
  const last = routProbe.samples[routProbe.samples.length-1];
  if(last && t - last.t < 1/ROUT_PROBE_MAX_SAMPLES) return;   // throttle: even spread, not every frame
  routProbe.samples.push({
    t: +t.toFixed(3),
    vx: Number.isFinite(vp.x) ? +vp.x.toFixed(2) : String(vp.x),
    vy: Number.isFinite(vp.y) ? +vp.y.toFixed(2) : String(vp.y),
    cx: Number.isFinite(cx) ? Math.round(cx) : String(cx),
    cy: Number.isFinite(cy) ? Math.round(cy) : String(cy),
    overlayUp: ['diceOverlay','overlay'].some(id=>{
      const el = document.getElementById(id);
      return !!(el && el.classList.contains('show'));
    }),
  });
}

// Counts frames whether or not the unit was drawn, so "the loop stopped" and
// "the loop ran but skipped this unit" can be told apart.
export function routProbeTick(){
  if(!routProbe || routProbe.flushed) return;
  routProbe.frames++;
  if(Date.now() < routProbe.startTime + routProbe.duration + 250) return;
  routProbe.flushed = true;
  logReplay('routProbe', {
    unitId: routProbe.unitId, label: routProbe.label,
    from: routProbe.from, to: routProbe.to,
    duration: Math.round(routProbe.duration), pathPoints: routProbe.pathPoints,
    framesInWindow: routProbe.frames, drawCalls: routProbe.drawCalls,
    grouped: routProbe.grouped,
    samples: routProbe.samples,
  });
  routProbe = null;
}

// Which branch of the draw loop the unit fell into. 'moving' is correct for a
// unit mid-animation; anything else means it was grouped with the contents of
// its destination square and drawn underneath them.
export function routProbeGrouping(u, where){
  if(routProbe && routProbe.unitId === u.id && !routProbe.flushed) routProbe.grouped = where;
}

/* Unit ids are strings ('u17'), so anything doing arithmetic on one gets NaN.
   Cheap stable hash to a number instead: same unit always weaves the same way,
   different units differ, and no caller has to remember the id is not numeric. */
function routJitterSeed(id){
  const s = String(id);
  let h = 0;
  for(let i=0;i<s.length;i++) h = (h*31 + s.charCodeAt(i)) % 100000;
  return h;
}

export function getUnitVisualPos(u){
  const anim = unitAnimations[u.id];
  if(!anim) return {x:u.x, y:u.y};
  const elapsed = Math.max(0, Date.now() - anim.startTime);   // zero while held before a delayed start
  const t = Math.min(1, elapsed/anim.duration);
  if(t>=1){ delete unitAnimations[u.id]; return {x:u.x, y:u.y}; }
  const eased = 1 - Math.pow(1-t, 2); // ease-out — starts fast, settles gently
  // Walk the route if one was found, otherwise the old two-point slide. Eased
  // across the WHOLE polyline by distance travelled, not per segment, so a
  // three-square move reads as one continuous movement rather than three hops.
  const prof = anim.profile || MOVE_PROFILES.march;

  /* Overshoot and settle. A pushback is involuntary: the unit is shoved a little
     past where it ends up and staggers back, which reads differently from an
     ordered step of the same distance. */
  let travel = eased;
  if(prof.settle){
    const OVERSHOOT_UNTIL = 0.82;
    travel = t < OVERSHOOT_UNTIL
      ? eased * (1 + prof.settle)
      : (1 + prof.settle) + (1 - (1 + prof.settle)) * ((t - OVERSHOOT_UNTIL) / (1 - OVERSHOOT_UNTIL));
  }

  let pos = (anim.path && anim.path.length > 2)
    ? pointAlongPolyline(anim.path, Math.min(1, Math.max(0, travel)), prof.corners)
    : { x: anim.fromX + (anim.toX-anim.fromX)*travel, y: anim.fromY + (anim.toY-anim.fromY)*travel };

  /* A routing unit does not run in a clean line. Irregular rather than a sine,
     or it reads as a deliberate weave. Faded out at both ends so the unit still
     leaves and arrives on its squares exactly. */
  if(prof.jitter){
    /* THE VANISHING ROUT. Four sessions, three attempts by reasoning, found by
       the render probe in one match.

       This read `u.id*11.3`. Unit ids are STRINGS: engine-state.js builds them
       as 'u'+nextUid(), so they look like "u17". "u17" * 11.3 is NaN, the whole
       jitter term is NaN, and pos becomes {x:NaN, y:NaN}. Canvas silently draws
       nothing at a non-finite coordinate, so the unit disappeared for the entire
       run and reappeared the instant t reached 1, because the t>=1 branch above
       returns {u.x, u.y} and never touches jitter.

       Only routs broke because rout is the only profile with a non-zero jitter;
       every other move skips this block on a falsy value.

       It also explains why it survived so long. The ROUT ANIM instrumentation
       records the animation's SETUP, which was correct every single time: right
       path points, right duration, right destination. Nothing recorded what the
       renderer did with it. The probe samples inside drawUnit and reported ten
       consecutive NaN positions across 197 frames and 197 draw calls, which is
       "being drawn, at a position that cannot be seen" rather than "not drawn".

       The seed is now a stable number derived from the id, so each unit still
       weaves differently and identically from run to run. */
    const seed = routJitterSeed(u.id);
    const fade = Math.sin(Math.PI * t);
    const n = (Math.sin(t*37.1 + seed*11.3) + Math.sin(t*61.7 + seed*5.9)) * 0.5;
    pos = { x: pos.x + n * prof.jitter * fade, y: pos.y + n * prof.jitter * fade * 0.6 };
  }
  /* Belt and braces. A non-finite coordinate does not throw, it just silently
     draws nothing, which is the least debuggable failure the renderer has: the
     unit is simply absent and no error is raised anywhere. Falling back to the
     logical square makes any future arithmetic fault show up as a unit that
     fails to animate rather than one that ceases to exist. */
  if(!Number.isFinite(pos.x) || !Number.isFinite(pos.y)) pos = { x: u.x, y: u.y };
  emitRoadDustIfCrossing(u, anim, pos);
  return pos;
}

// A Brigadier is never blocked from having an enemy move into his square —
// he's simply shoved 1-2 squares clear. Called right before completing a
// move onto a square a lone enemy Brigadier currently occupies.
//
// An Operation VIP is the exception: his card's captureRule says a unit ending
// its move in his square takes him, so he is captured instead of displaced.
export function displaceBrigadierIfPresent(x, y, fromX, fromY){
  const occupant = state.units.find(o=>!o.removed && o.x===x && o.y===y && (o.type==='BRIGADIER' || isVip(o)));
  if(!occupant) return;
  /* ESCORTED (campaign battles): a commander with one of his own fighting units
     beside him is not taken but pushed aside, as Nostitz and the lancers saved
     Blucher and the 92nd sheltered Wellington. */
  const escorted = isVip(occupant) && state.scenario && state.scenario.judging === 'independent' &&
    state.units.some(o => !o.removed && o.side === occupant.side && o.type !== 'BRIGADIER' && Math.max(Math.abs(o.x - occupant.x), Math.abs(o.y - occupant.y)) <= 1);
  if(isVip(occupant) && !escorted){
    log(`${occupant.historicalName || SIDE_LABEL[occupant.side]+"'s VIP"} is captured!`, 'combat');
    removeUnit(occupant, 'captured');
    return;
  }
  const c = brigadierDisplacementCell(x, y, fromX, fromY);
  if(c){
    occupant.x = c.x; occupant.y = c.y;
    /* This writes the position DIRECTLY rather than going through
       animateUnitTo, so none of the per-move bookkeeping runs. The ambush
       clear is the part that matters: a Brigadier shoved out of woods would
       otherwise keep a hidden flag with no cover behind it until the next
       turn's sweep caught it. Called explicitly for the same reason the move
       path calls it, and named distinctly so the export shows which happened. */
    clearAmbushIfOutOfWoods(occupant, 'shoved clear of an occupied square');
    log(`${SIDE_LABEL[occupant.side]}'s Brigadier is shoved clear.`, 'system');
  }
}

// Single source of truth for how long a move animation actually takes —
// referenced by the AI's move-phase pacing (aiDoMovePhase in ai-strategy.js)
// so the two can never drift apart the way a duplicated magic number could.
export const UNIT_MOVE_ANIMATION_MS = 1040;

/* Constant speed per square, so a three-square road move takes three times as
   long as an infantry step and the difference is legible. Below the 900ms the
   plan proposed: at 900 a three-square move alone runs 2.7s and an average AI
   turn grows by a third, which works against the battle camera being able to
   keep up. Tunable. */
export const MOVE_MS_PER_SQUARE = 1680;  // doubled again on playtest feedback

/* Per-kind motion profiles. The point is that a player can tell what HAPPENED
   from how a unit moved, before reading any log line: an ordered advance, a
   charge, being shoved, or breaking and running are four different events and
   should not all look like a slide.

   speed   multiplies the duration (lower is faster)
   corners rounds the turns; a charge is a straight run with no pivot by
           definition, so rounding it would contradict the rules
   settle  a short overshoot past the destination, then back — involuntary
   jitter  irregular lateral wobble, as a fraction of a square */
/* Rout is the quickest profile of the four, and deliberately so. A unit that
   breaks does not withdraw in order, it runs, and the retreat can cross most of
   the board: at the march rate an eight-square rout took over ten seconds, which
   is a long time to watch and a long time to wait for the rally roll that follows
   it. */
export const MOVE_PROFILES = {
  march:              { speed: 1.00, corners: true,  settle: 0,    jitter: 0     },
  charge:             { speed: 0.80, corners: false, settle: 0,    jitter: 0     },
  pushback:           { speed: 0.55, corners: false, settle: 0.07, jitter: 0     },
  /* maxMs caps the WHOLE journey, which only a rout needs: it is the one move
     that can cross the board, and at the per-square rate a twelve-tile retreat
     ran to nine seconds. A unit that breaks is running, so a long retreat should
     be quicker per tile than a short one, not proportionally longer. */
  rout:               { speed: 0.45, corners: true,  settle: 0,    jitter: 0.02, maxMs: 3000 },
  advanceAfterCombat: { speed: 1.00, corners: true,  settle: 0,    jitter: 0     },
};

/* Gait, applied at DRAW time only. The intent is that the arm is readable from
   the movement alone, before the icon itself is legible: infantry plod, light
   cavalry skim, guns barely move.

   amplitude is a fraction of tile height, frequency is in Hz. Computed after
   the depth sort so a bobbing unit cannot z-fight with terrain at a row edge. */
export const GAIT = {
  INFANTRY:  { amp: 0.025, hz: 2.2 },
  GUARD:     { amp: 0.025, hz: 2.2 },
  LIGHT_CAV: { amp: 0.015, hz: 4.5 },
  HEAVY_CAV: { amp: 0.020, hz: 3.5 },
  ARTILLERY: { amp: 0.010, hz: 1.6 },
  BRIGADIER: { amp: 0.015, hz: 4.5 },
};

/* How long a given move will take, so the AI's pacing can wait exactly as long
   as the animation runs instead of a fixed guess. */
export function moveAnimationMs(steps){
  /* The floor was 0.55 of the old flat duration, which quietly undid the point
     of slowing things down: a ONE-square move, which is most of them, came out
     at 572ms against the original flat 1040ms, so movement got faster overall
     even as the per-square figure went up. The floor now scales with the
     per-square setting instead of being pinned to the old constant. */
  return Math.max(MOVE_MS_PER_SQUARE * 0.7, steps * MOVE_MS_PER_SQUARE);
}

/* opts.delayMs holds the unit where it stands for that long before it starts to
   move. The logical position still updates at once (game rules never wait on
   animation); only the drawing waits. Used for an AI unit answering its call
   before it marches. Every read of the animation clock clamps at zero, so a
   held unit draws exactly at its starting square until its start time arrives. */
export function animateUnitTo(u, newX, newY, kind, opts){
  const start = getUnitVisualPos(u); // current rendered position, in case a prior animation was still mid-flight
  const fromX = u.x, fromY = u.y;
  /* Every move now carries who moved, in what shape, and whether it ended on
     its Brigadier's chain, FOR BOTH SIDES. Previously only French moves carried
     any of this, and only in the separate AI log, so British formation was
     invisible: you could see from a combat bonus that infantry had been caught
     in line by cavalry, but not what formation any British unit was in at any
     other moment, which makes a mistake and a mid-manoeuvre cost look identical.

     Connection is read AFTER the position updates, since that is the state the
     unit ends its move in and the one that matters next turn. */
  /* An ambush cannot survive the unit walking out of the trees. Checked here
     because this is the one place every move passes through, so no caller can
     forget it. */
  clearAmbushIfOutOfWoods(u);
  /* Waded a ford on the way (engine-water.js): no volley, no square and no
     charge for the rest of this turn. Read from the route the move search
     took; a push-back is never a wade. */
  if(kind !== 'pushback'){
    const route = reconstructPath(u, newX, newY) || [{ x: fromX, y: fromY }, { x: newX, y: newY }];
    if(pathCrossesFord(route)) u._fordTurn = state.turnNumber;
  }
  const connectedAfter = movableUnitsForSide(u.side).has(u.id);
  logReplay('move', {
    unitId:u.id, side:u.side, from:{x:fromX,y:fromY}, to:{x:newX,y:newY},
    unitType: UNIT_TYPES[u.type].key,
    brigadeId: u.brigadeId,
    formation: u.formation || 'line',
    /* Carried so the diagnostics can tell WHY a unit moved, not just how far.
       Without it, section 6 had to guess from the geometry, and its guess was
       wrong often enough to send a whole analysis session down a blind alley.
       See the note on the movement-allowance flag in replay.js. */
    kind: kind || 'march',
    status: u.turnOnly ? 'PushedBack' : (u.rallying ? 'Rallied' : 'Active'),
    connected: connectedAfter,
  });
  u.x = newX; u.y = newY; // logical position updates immediately — game rules never wait on animation
  /* THE BAGGAGE (Vitoria, storyRule 'baggage'): a unit of the 'stops' side that
     marches onto it stops there for its next turn (engine-rules legalMoves). */
  const bag = storyRule('baggage');
  if(bag && u.side === bag.stops && kind !== 'pushback' && kind !== 'rout' && inStoryArea(bag.area, newX, newY) && !inStoryArea(bag.area, fromX, fromY)){
    u._baggageTurn = state.turnNumber;
    log(`${u.historicalName || u.type} stops to plunder the French baggage.`, 'combat');
    logReplay('storyRule', { rule: 'baggage', unitId: u.id, x: newX, y: newY });
  }
  if(FAST_ANIMATION_MODE){ delete unitAnimations[u.id]; return; } // test/simulation harnesses only — see setFastAnimationMode

  const path = displayPath(u, fromX, fromY, newX, newY);
  const squares = Math.max(Math.abs(newX-fromX), Math.abs(newY-fromY));
  /* A move of N squares must produce a path of N+1 points. Warn rather than
     silently sliding in a straight line, which is exactly the failure that is
     invisible until someone watches closely and wonders why a three-square move
     looks like a one-square one. */
  /* Not warned for a rout. The check exists to catch a MOVE silently sliding in
     a straight line, but a retreat legitimately runs the length of the board and
     may route around units and terrain, so N+1 is not the expectation there. A
     warning on every rout would train the eye to ignore it. */
  if(kind !== 'rout' && squares > 1 && path.length !== squares + 1){
    console.warn(`[move] ${u.historicalName || u.type}: ${squares}-square move produced a ` +
      `${path.length}-point path (expected ${squares + 1}): animating on a straight line`, path);
  }
  const profile = MOVE_PROFILES[kind] || MOVE_PROFILES.march;
  /* Timed on the distance ACTUALLY travelled, not the length of the path found.
     Those differ whenever the search falls back to two points, and the fallback
     is exactly the case where the unit has furthest to go. Taking the greater of
     the two means a fallback can no longer make a long journey instant. */
  const travelled = Math.max(squares, path.length - 1);
  /* A ROUT logs its animation parameters, because two attempts at fixing "the
     routed unit vanishes" have both failed by reasoning about the code. The
     position maths checks out, the render loop runs continuously, and the
     durations are right, so the next thing to do is record what actually
     happened rather than infer it a third time.

     Everything that could make a unit invisible is here: a zero or NaN duration
     would make it skip straight to the end, a one-point path would leave it
     standing still, and a destination equal to the origin would mean it never
     went anywhere. */
  if(kind === 'rout'){
    logReplay('routAnim', {
      unitId: u.id, side: u.side,
      from: {x:fromX, y:fromY}, to: {x:newX, y:newY},
      squares, pathPoints: path.length, travelled,
      fastMode: FAST_ANIMATION_MODE,
    });
  }
  let duration = moveAnimationMs(Math.max(1, travelled)) * profile.speed;
  if(profile.maxMs) duration = Math.min(duration, profile.maxMs);
  unitAnimations[u.id] = {
    fromX:start.x, fromY:start.y, toX:newX, toY:newY, path, profile, kind: kind || 'march',
    startTime:Date.now() + Math.max(0, (opts && opts.delayMs) || 0), duration,
  };
  if(kind === 'rout') beginRoutProbe(u, unitAnimations[u.id]);
  ensureAnimationLoopRunning();
}

// Mirrors FAST_DICE_MODE in dice.js exactly — never set by real gameplay, only
// by an automated harness that needs a full match to complete in a reasonable
// wall-clock time rather than waiting out 1040ms per unit move, many times a
// turn, many turns a match.
export let FAST_ANIMATION_MODE = false;
export function setFastAnimationMode(on){
  FAST_ANIMATION_MODE = !!on;
}
if(typeof window !== 'undefined'){
  window.__tbTest = Object.assign(window.__tbTest || {}, { setFastAnimationMode });
}

export function showActionLine(fromUnit, toUnit, color, durationMs, dashed){
  const lineMs = durationMs || 1800;
  activeActionLine = { fromX:fromUnit.x, fromY:fromUnit.y, toX:toUnit.x, toY:toUnit.y, color, dashed:!!dashed, durationMs: lineMs, expiresAt: Date.now()+lineMs };
  /* Recorded on state too, numbered, so an online opponent's phone (which
     receives the battle, not the drawing) can draw the same line when it sees
     a new number arrive. Harmless everywhere else: nothing else reads it. */
  state.lastActionLine = { n: ((state.lastActionLine && state.lastActionLine.n) || 0) + 1,
    fromX:fromUnit.x, fromY:fromUnit.y, toX:toUnit.x, toY:toUnit.y, color, dashed:!!dashed, durationMs: lineMs };
  ensureAnimationLoopRunning();
}
/* OPERATION AREAS (Operations and Campaigns brief, 2.7): every named area on
   the card outlined with a dashed parchment line round its outer edge, and
   tinted by whoever holds it now (red Britain, blue France; none if empty or
   contested). Line widths are in board units, so the outline scales with the
   zoom and stays legible. */
function drawOperationAreas(){
  const sc = state.scenario;
  if(!sc || !sc.map || !sc.map.areas) return;
  /* Only the places an objective names, and only small ones (12 squares or
     fewer): villages, farms, bridgeheads, crossroads. Starting areas and broad
     zones ("three units across the brook") are not painted on the board. */
  const named = new Set();
  for(const w of Object.values(sc.win || {})) for(const c of ((w && w.conditions) || [])){
    if(c.area) named.add(c.area);
    for(const a2 of (c.areas || [])) named.add(a2);
  }
  for(const [name, cells] of Object.entries(sc.map.areas)){
    if(!named.has(name) || cells.length > 12) continue;
    const set = new Set(cells.map(([x, y]) => x + ',' + y));
    const here = state.units.filter(u => !u.removed && u.type !== 'BRIGADIER' && set.has(u.x + ',' + u.y));
    const b = here.some(u => u.side === SIDES.RED), f = here.some(u => u.side === SIDES.BLUE);
    const tint = b && !f ? 'rgba(178,34,34,0.16)' : f && !b ? 'rgba(30,60,140,0.16)' : null;
    ctx.save();
    for(const [x, y] of cells){
      const px = SX(x, y) * CELL, py = SY(x, y) * CELL;
      if(tint){ ctx.fillStyle = tint; ctx.fillRect(px, py, CELL, CELL); }
    }
    ctx.strokeStyle = 'rgba(244,232,200,0.9)';
    ctx.lineWidth = Math.max(1.5, CELL * 0.05);
    ctx.setLineDash([CELL * 0.16, CELL * 0.1]);
    ctx.shadowColor = 'rgba(0,0,0,0.55)'; ctx.shadowBlur = CELL * 0.06;
    for(const [x, y] of cells){
      const px = SX(x, y) * CELL, py = SY(x, y) * CELL;
      // Draw each edge whose neighbour (in screen terms) is outside the area.
      const edges = [[0, -1, px, py, px + CELL, py], [0, 1, px, py + CELL, px + CELL, py + CELL], [-1, 0, px, py, px, py + CELL], [1, 0, px + CELL, py, px + CELL, py + CELL]];
      for(const [dx, dy, x1, y1, x2, y2] of edges){
        const nb = cells.find(([cx, cy]) => SX(cx, cy) === SX(x, y) + dx && SY(cx, cy) === SY(x, y) + dy);
        if(nb) continue;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      }
    }
    ctx.restore();
  }
}

/* PROMPT GLOW: while a Leadership or Ambush prompt is open (prompt-panel.js),
   the squares of the units it is about pulse a soft brass glow. The board is
   not dimmed. */
let promptGlowIds = null;
export function setPromptGlow(ids){
  promptGlowIds = ids && ids.length ? ids.slice() : null;
  ensureAnimationLoopRunning();
  draw();
}
function drawPromptGlow(){
  if(!promptGlowIds) return;
  const pulse = 0.5 + 0.5 * Math.sin(Date.now() / 260);
  for(const id of promptGlowIds){
    const u = state.units.find(x => x.id === id);
    if(!u || u.removed) continue;
    const vp = getUnitVisualPos(u);
    const x = SX(vp.x, vp.y) * CELL, y = SY(vp.x, vp.y) * CELL;
    ctx.save();
    ctx.shadowColor = `rgba(226,188,96,${0.55 + 0.35 * pulse})`;
    ctx.shadowBlur = CELL * (0.18 + 0.12 * pulse);
    ctx.strokeStyle = `rgba(232,196,106,${0.55 + 0.4 * pulse})`;
    ctx.lineWidth = Math.max(2, CELL * 0.06);
    const r = CELL * 0.12, i = CELL * 0.05, w = CELL - 2 * i;
    ctx.beginPath();
    if(ctx.roundRect) ctx.roundRect(x + i, y + i, w, w, r); else ctx.rect(x + i, y + i, w, w);
    ctx.stroke();
    ctx.restore();
  }
}

/* GUNFIRE (render-gunfire.js): the blast or flashes and the drifting smoke.
   Recorded on state, numbered like the action line, so an online opponent's
   phone plays the same shot when it sees a new number arrive. */
export function recordGunfire(kind, from, to){
  state.lastGunfire = { n: ((state.lastGunfire && state.lastGunfire.n) || 0) + 1, kind, fromX: from.x, fromY: from.y, toX: to.x, toY: to.y };
  replayGunfire(state.lastGunfire);
}
export function replayGunfire(g){
  if(!g) return;
  spawnGunfire(g.kind, { x: g.fromX, y: g.fromY }, { x: g.toX, y: g.toY }, { noSmoke: FAST_ANIMATION_MODE });
  ensureAnimationLoopRunning();
}
/* Draw a line recorded by the other phone (see showActionLine). */
export function replayActionLine(l){
  if(!l) return;
  activeActionLine = { fromX:l.fromX, fromY:l.fromY, toX:l.toX, toY:l.toY, color:l.color, dashed:!!l.dashed, durationMs:l.durationMs, expiresAt: Date.now()+(l.durationMs||1800) };
  ensureAnimationLoopRunning();
}

export function ensureAnimationLoopRunning(){
  if(animFrameHandle) return;
  function tick(){
    draw();
    routProbeTick();   // counts frames even when the unit is not drawn, and flushes the probe
    // Road dust outlives the move that kicked it up, so the loop keeps running
    // until the last puff has faded or it would freeze in mid-air.
    const stillAnimating = Object.keys(unitAnimations).length>0 || roadDust.length>0;
    const lineActive = activeActionLine && Date.now() < activeActionLine.expiresAt;
    if(!lineActive) activeActionLine = null;
    const now = Date.now();
    deathEffects = deathEffects.filter(d => now - d.startTime < DEATH_SKULL_MS + DEATH_SMOKE_MS);
    const deathActive = deathEffects.length>0;
    // British Line Infantry's sprite-sheet animation (see
    // drawBritishLineInfantryImage) needs continuous redraws to advance —
    // without this, it only re-renders (and so only appears to animate)
    // when some unrelated move/fight/death animation happens to be running,
    // freezing on whatever frame was current the rest of the time.
    const spriteAnimActive = anyFiguresOn() ? (state.units.some(u => !u.removed && figuresOn(u) && hasFigures(u)) || figuresAnimating())
      : state.units.some(u => !u.removed && (UNIT_TYPES[u.type].key==='INFANTRY' || UNIT_TYPES[u.type].key==='GUARD'));
    if(stillAnimating || lineActive || deathActive || spriteAnimActive || clashActive() || gunfireActive() || promptGlowIds){
      animFrameHandle = requestAnimationFrame(tick);
    } else {
      animFrameHandle = null;
    }
  }
  animFrameHandle = requestAnimationFrame(tick);
}

/* The render target is a live binding, not a constant.

   Every drawing helper in this module and in render-units.js writes to this one
   `ctx` and takes no context parameter, so as a `const` they could only ever
   draw to the battle board. ES modules export live bindings rather than copies,
   so reassigning it here redirects every importer at once, and every existing
   helper draws to the new target with no change to any of them. That is what
   lets the rules manual render its diagrams with the real terrain, unit art and
   tile canopies instead of a reimplementation that would drift out of step.

   Reassigned ONLY through setRenderTarget below, and only inside the
   begin/endDiagramMode pair. Nothing else should ever touch it. */
export let canvas = document.getElementById('board');
export let ctx = canvas.getContext('2d');

/* --- Diagram render scope ------------------------------------------------

   Swapping the render target while anything is drawing asynchronously would
   paint diagram content onto the battle board. There is exactly one such
   source: ensureAnimationLoopRunning's rAF loop, which calls draw() and which
   during a battle runs CONTINUOUSLY rather than occasionally, because
   spriteAnimActive is true whenever any Infantry or Guard unit is on the board.
   So the loop is cancelled for the duration of the swap and restored after,
   which the plan rightly called non-negotiable.

   (The ambient layer runs a second, independent rAF loop, but it owns its own
   canvases and never touches this ctx, so it is deliberately left running.)

   The nested guard is not paranoia: a diagram drawn while already swapped would
   restore the FIRST diagram's target on the inner end() and leave the battle
   board pointing at a detached canvas for the rest of the session, with no
   error at the point of failure. It throws instead. */
let diagramScopeActive = false;
let savedRenderScope = null;

export function setRenderTarget(nextCanvas){
  canvas = nextCanvas;
  ctx = nextCanvas.getContext('2d');
}

export function isDiagramScopeActive(){ return diagramScopeActive; }

/* Fields the render path reads off `state`. Verified by scanning every
   `state.*` reference in render-board.js and render-units.js rather than
   assumed, since a field missed here is a battle-state corruption that only
   shows up after the manual is closed. */
const DIAGRAM_SCOPED_STATE = [
  'terrain', 'units', 'selectedUnitId', 'mode', 'aiSide', 'phase',
  'grassStyles', 'buildingStyles', 'craters', 'excludedRoadEdges', 'boardMode',
];

export function beginDiagramMode(targetCanvas, cellPx, scopedState){
  if(diagramScopeActive){
    throw new Error('beginDiagramMode: already inside a diagram scope (nested swap)');
  }
  diagramScopeActive = true;

  savedRenderScope = {
    canvas, cell: CELL, animHandle: animFrameHandle,
    state: Object.fromEntries(DIAGRAM_SCOPED_STATE.map(k => [k, state[k]])),
  };

  // Stop the loop BEFORE anything is swapped, so no frame can straddle it.
  if(animFrameHandle){ cancelAnimationFrame(animFrameHandle); animFrameHandle = null; }

  setRenderTarget(targetCanvas);
  if(cellPx) setCell(cellPx);
  if(scopedState){
    for(const k of DIAGRAM_SCOPED_STATE){
      if(k in scopedState) state[k] = scopedState[k];
    }
  }
}

export function endDiagramMode(){
  if(!diagramScopeActive) return;         // idempotent: safe in a finally block
  const saved = savedRenderScope;
  diagramScopeActive = false;
  savedRenderScope = null;

  setRenderTarget(saved.canvas);
  setCell(saved.cell);
  // Restores an empty or null baseline as happily as a live battle, which is
  // the pre-battle case: on the rank and orientation screens state.terrain and
  // state.units are not yet populated.
  for(const k of DIAGRAM_SCOPED_STATE) state[k] = saved.state[k];

  // Only restart the loop if it was running. Restarting it unconditionally
  // would spin a rAF on a screen that had none.
  if(saved.animHandle) ensureAnimationLoopRunning();
}

/* SCREEN POSITION -> BOARD CELL, in one place.

   Both hit tests (battle clicks and deployment drag-hover) had their own copy
   of this arithmetic. The margin change needed them to agree, and they are left
   sharing one implementation now that the margin is gone, so there is still a
   single place to change if it ever comes back.

   The maths below is byte-for-byte what both call sites did before the margin:
   rect.width/COLS, rect.height/ROWS, floor. No behaviour change from the
   pre-margin build.

   Reading getBoundingClientRect each call is deliberate: it already reflects the
   CSS transform used for pinch-zoom and pan, so this needs no knowledge of
   either. Returns the UNFLIPPED screen row; callers apply sy() themselves. */
export function cellFromClient(clientX, clientY){
  if(board3dOn()) return board3d.pick(clientX, clientY);   // the square under the finger, through the 3D camera
  const rect = canvas.getBoundingClientRect();
  const cellPxX = rect.width / SCOLS(), cellPxY = rect.height / SROWS();
  const x = Math.floor((clientX - rect.left) / cellPxX);
  const screenY = Math.floor((clientY - rect.top) / cellPxY);
  if(x < 0 || x >= SCOLS() || screenY < 0 || screenY >= SROWS()) return null;
  return { x, screenY };
}

/* The board takes all the room it is given. It used to subtract a fixed 16px
   for padding and stop growing at 68px a square; it now reads the wrap's real
   padding (which, in landscape, includes the strip kept clear for the dials and
   the phase seal) and allows squares up to 112px, so a large screen gets a
   large board. The tile art is drawn at 323px wide, so 112 is still a
   downscale and stays crisp. */
export const MAX_CELL = 112;
const HUD_GUTTER = 72;   // the extra right padding .hud-gutter adds, over the plain 8px
export function computeCellSize(){
  const wrap = document.getElementById('boardWrap');
  /* Measured without the gutter first, so the decision below is made against
     the plain layout rather than whatever the last call chose. */
  wrap.classList.remove('hud-gutter');
  const cs = getComputedStyle(wrap);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const viewportW = document.documentElement.clientWidth || window.innerWidth;
  const availW = Math.max(200, Math.min(wrap.clientWidth, viewportW) - padX);
  const availH = Math.max(200, wrap.clientHeight - padY);
  const byHeight = Math.min(Math.floor(availH / SROWS()), MAX_CELL);
  const byWidth = Math.floor(availW / SCOLS());
  /* Keep the strip for the dials and seal only if the board is no smaller for
     it. Otherwise the board uses the full width and the dials sit over its
     right-hand edge, as they always did. */
  const byWidthWithGutter = Math.floor((availW - HUD_GUTTER) / SCOLS());
  /* With the dials in the camera strip (safe-area.js) the board side has no
     dials to make room for. */
  const dialsOffBoard = document.documentElement.classList.contains('island-left')
                     || document.documentElement.classList.contains('island-right');
  if(!dialsOffBoard && byWidthWithGutter >= byHeight){
    wrap.classList.add('hud-gutter');
    return Math.max(22, byHeight);
  }
  return Math.max(22, Math.min(byWidth, byHeight));
}

/* The board is sized from boardWrap's measured box, so it has to be measured
   AFTER the layout has settled. Calling sizeCanvas at the moment deployment
   finishes measures the box the wrapper had while the setup UI was still in it,
   which comes out too small; rotating the device forces a reflow and a
   re-measure, which is why turning the phone and back "fixed" it.

   A ResizeObserver removes the need to guess when layout is done: whenever the
   wrapper's box actually changes, the board is resized to match. That covers the
   end of deployment, rotation, the browser chrome hiding on scroll, and the
   split-screen and keyboard cases nobody has hit yet.

   Guarded against re-entry because sizeCanvas changes the canvas, which is
   inside the observed element, which would otherwise fire the observer again. */
let boardResizeObserver = null;
let resizingBoard = false;

export function observeBoardResize(){
  if(boardResizeObserver || typeof ResizeObserver === 'undefined') return;
  const wrap = document.getElementById('boardWrap');
  if(!wrap) return;
  boardResizeObserver = new ResizeObserver(()=>{
    if(resizingBoard) return;
    const want = computeCellSize();
    if(want === CELL) return;   // nothing to do; avoids a redraw on every scroll
    sizeCanvas();
  });
  boardResizeObserver.observe(wrap);
}

/* REVERTED: the board has no margin.

   A margin was added so that Hill/Building/Woods, which draw at WOODS_OVERSCAN
   (1.3 cells wide, 1.69 tall, bottom-anchored), were not clipped at the board
   edge. Row 0 loses 69% of its terrain height without it. That clipping is real
   and is now a KNOWN, ACCEPTED cosmetic fault rather than a bug to fix.

   Taken out because it broke the falling-tile intro. playBoardIntroAnimation
   snapshots the canvas and cuts each tile fragment from board coordinates
   starting at (0,0), but the margin was implemented as a translate baked into
   the base transform, which moves the board to (padX, padT) inside that
   snapshot. Every fragment sampled offset by the margin.

   Anyone reinstating this must fix the intro's fragment sampling in the same
   change: the snapshot offset has to be subtracted when cutting tiles. The
   translate approach is otherwise sound, and was chosen so the ~1700 lines of
   drawing code below could stay in board coordinates. */
/* =========================================================
   FLOATING TEXT LAYER GEOMETRY

   render-board owns CELL, the row flip and the map transform, so it owns
   putting the label layer where the board is. floating-text.js stays a leaf and
   is simply handed the function below.

   THE LAYER MIRRORS THE CANVAS TRANSFORM. #board carries a live
   translate/scale from the pinch-pan system, so a layer pinned to the wrapper
   with inset:0 would be correct only at zoom 1 with no pan, and would slide out
   of alignment the moment the player moved the board. Matching left/top/size to
   the canvas box and copying its transform keeps a label welded to its square
   at any zoom, and makes the labels scale with the board for free.
========================================================= */
export function syncFctLayer(){
  const el = document.getElementById('fct-layer');
  if(!el || !canvas) return;
  if(board3dOn()){ board3d.syncFct(el); return; }
  el.style.left   = canvas.offsetLeft + 'px';
  el.style.top    = canvas.offsetTop + 'px';
  el.style.width  = (SCOLS()*CELL) + 'px';
  el.style.height = (SROWS()*CELL) + 'px';
  el.style.transform = canvas.style.transform;
  el.style.setProperty('--fct-scale', CELL + 'px');
}

/* Square to pixel, in the LAYER's own untransformed space, since the layer
   carries the same transform as the canvas. atTopEdge reports whether the
   square is drawn at the top of the board rather than whether row === 0: the
   board can be screen-flipped, and a label needs to know where the room is. */
export function fctSquareToPixel(col, row){
  if(board3dOn()) return board3d.fctPoint(col, row);
  const p = toScreen(col, row), r = p.y;
  return {
    centreX: (p.x + 0.5) * CELL,
    top: r * CELL,
    bottom: (r + 1) * CELL,
    atTopEdge: r === 0,
  };
}

/* =========================================================
   ZOOM-AWARE BACKING RESOLUTION

   Pinch-zoom is a CSS transform on the canvas (see MAP ZOOM & PAN below), so
   at zoom > 1 the browser stretches pixels drawn for zoom 1: on an iPhone 15
   Pro a square drawn at about 120 device pixels was shown at about 275, which
   is why the board went soft and blocky when zoomed in.

   So the canvas's BACKING resolution follows the zoom: renderScale =
   min(devicePixelRatio x mapZoom, the largest scale that keeps the canvas
   under MAX_BACKING_PX pixels). Its CSS size, the CSS transform and every bit
   of hit-testing are exactly as before; only canvas.width/height and the base
   transform (setTransform(renderScale, ...)) change. It is not resized during
   a pinch, pan or camera move (the transform stretches as before, so gestures
   stay smooth); 150 ms after zoom settles at a new level, it is resized once
   and redrawn. Back at zoom 1 it is the normal dpr resolution again.

   If a canvas that large cannot be made (the browser refuses the memory), the
   limit drops to MAX_BACKING_PX_FALLBACK for the rest of the session.
========================================================= */
export const MAX_BACKING_PX = 12_000_000;
export const MAX_BACKING_PX_FALLBACK = 8_000_000;
let backingLimit = MAX_BACKING_PX;
export let renderScale = window.devicePixelRatio || 1;
export function targetRenderScale(zoom = mapZoom){
  const dpr = window.devicePixelRatio || 1;
  const cap = Math.sqrt(backingLimit / Math.max(1, SCOLS() * CELL * SROWS() * CELL));
  // Under the 3D board this canvas is a texture on the ground: about 64 pixels a square is plenty.
  if(board3dOn()) return Math.max(1, Math.min(dpr, 64 / Math.max(1, CELL), cap));
  return Math.min(dpr * Math.max(1, zoom), cap);
}
/* Sets the backing store to a scale, checking the browser really gave it the
   memory (on failure the canvas silently stays unusable), and falling back to
   the lower limit if not. Returns the scale in use. */
function applyRenderScale(scale){
  const set = sc => {
    canvas.width = Math.round(SCOLS() * CELL * sc);
    canvas.height = Math.round(SROWS() * CELL * sc);
    ctx.setTransform(sc, 0, 0, sc, 0, 0);
    ctx.getImageData(0, 0, 1, 1);          // throws if the backing store was not allocated
    return canvas.width === Math.round(SCOLS() * CELL * sc);
  };
  try { if(set(scale)){ renderScale = scale; return scale; } } catch { /* too big for this device */ }
  backingLimit = MAX_BACKING_PX_FALLBACK;
  const lower = Math.min(scale, targetRenderScale());
  try { if(set(lower)){ renderScale = lower; return lower; } } catch { /* fall through to dpr */ }
  const dpr = window.devicePixelRatio || 1;
  set(dpr); renderScale = dpr;
  return dpr;
}
let backingTimer = null;
/* Called whenever zoom or pan changes; acts only once things have settled. */
function scheduleBackingUpdate(){
  clearTimeout(backingTimer);
  backingTimer = setTimeout(() => {
    if(mapGesturePointers.size || cameraRaf){ scheduleBackingUpdate(); return; }   // still moving: wait
    const want = targetRenderScale();
    if(Math.abs(want - renderScale) < 0.01){ if(hiWanted()) ensureHiTiles(); return; }
    applyRenderScale(want);
    draw();
    if(hiWanted()) ensureHiTiles();   // sharper villages and details for this zoom (render-board v2 section)
  }, 150);
}

export function sizeCanvas(){
  setCell(computeCellSize());
  canvas.style.width = (SCOLS()*CELL) + 'px';
  canvas.style.height = (SROWS()*CELL) + 'px';
  applyRenderScale(targetRenderScale(1));   // a new board starts at zoom 1 (resetMapView below)
  resetMapView(); // board dimensions just changed (new match, resize, mode switch) — any prior zoom/pan is stale
  resizingBoard = true;
  syncFctLayer();
  draw();
  // Released on the next frame: the observer fires asynchronously after this
  // function has already returned, so clearing it here would not prevent the
  // re-entry it exists to stop.
  requestAnimationFrame(()=>{ resizingBoard = false; });
  try { syncAmbientClip(); } catch { /* clouds not created yet */ }
}

/* =========================================================
   MAP ZOOM & PAN
   Pinch-to-zoom and single-finger pan, scoped to the board canvas only —
   #board has touch-action:none so the browser's own page-pinch-zoom never
   fires when a gesture starts here, leaving the rest of the page's native
   zoom untouched. Implemented as a CSS transform on the canvas element
   itself; every existing click/drag handler reads canvas.getBoundingClientRect(),
   which already reflects the transform automatically, so none of that code
   needed to change.
========================================================= */
export const MAP_MIN_ZOOM = 1, MAP_MAX_ZOOM = 3;
export let mapZoom = 1, mapPanX = 0, mapPanY = 0;
export let mapGesturePointers = new Map();
export let mapPinchStartDist = null, mapPinchStartZoom = 1;
export let mapPanStart = null;
// Finger drift, in CSS px, before a touch stops counting as a tap. 6px was well
// under any reasonable touch slop — a phone tap routinely wanders 8-10px between
// down and up, especially one-handed — so ordinary taps were being read as pans.
export const TAP_SLOP_PX = 12;
// Past this, treat it as a deliberate drag and suppress the tap even if the
// board could not move, because nobody drags 32px meaning to tap.
export const TAP_ABANDON_PX = 32;

export let mapGestureMoved = false; // true once the current gesture passed the tap threshold — the click handler checks this to avoid selecting a cell after a pan/pinch

// Read-and-clear, for the board click handler in ui-battle.js. It used to read
// mapGestureMoved and reset it directly; an imported binding is read-only under
// ES modules, so the write has to happen in the file that owns the variable.
export function consumeGestureFlag(){
  const moved = mapGestureMoved;
  mapGestureMoved = false;
  return moved;
}

export function resetMapView(){
  // (The 3D board keeps its camera through layout changes; it resets itself when the map changes.)
  mapZoom = 1; mapPanX = 0; mapPanY = 0;
  mapGesturePointers.clear();
  mapPinchStartDist = null; mapPanStart = null; mapGestureMoved = false;
  applyMapTransform();
}

/* =========================================================
   BATTLE CAMERA

   During the AI's turn the board follows the action, so a player can see where
   the fighting is without hunting for it. Deliberately a REGION camera, not a
   unit camera: it frames the part of the map a Brigade is working in, at a
   modest zoom, rather than pushing right in on two units. Several fights
   usually happen inside one frame.

   It pans rather than cuts, with an ease-in-out so the movement reads as a
   camera being swung rather than the board teleporting. Because the AI moves
   Brigade by Brigade (orderAiUnitsForMove groups them, leftmost first) and
   cohesion keeps a Brigade's units together, this naturally works out at around
   three long pans per turn rather than one per unit.

   The player's own view is captured before the AI turn and restored after, so
   following the action never costs them where they were looking.
========================================================= */
export const CAMERA_ZOOM = 1.4;        // enough to frame a Brigade's area, not a duel
export const CAMERA_PAN_MS = 900;      // long enough to read as a pan, short enough not to drag
const CAMERA_PREF_KEY = 'fc:battleCamera';

export const CameraPref = {
  get enabled(){
    try { return localStorage.getItem(CAMERA_PREF_KEY) !== 'off'; } catch { return true; }
  },
  set enabled(v){
    try { localStorage.setItem(CAMERA_PREF_KEY, v ? 'on' : 'off'); } catch { /* private mode */ }
  },
};

let cameraRaf = null;
let playerView = null;   // the human's own zoom/pan, parked for the AI turn

// Ease-in-out cubic: accelerates away, coasts, settles. A linear pan reads as a
// mechanism moving; this reads as a camera operator.
function easeInOut(t){ return t < 0.5 ? 4*t*t*t : 1 - Math.pow(-2*t + 2, 3)/2; }

/* Centre the view on a board cell. Coordinates are in CELL space and converted
   here, so callers pass a square rather than pixels. */
export function cameraTo(cellX, cellY, opts = {}){
  if(!CameraPref.enabled) return;
  if(board3dOn()){ board3d.cameraTo(cellX, cellY, opts); return; }
  const wrap = document.getElementById('boardWrap');
  if(!wrap || !canvas) return;

  const zoom = opts.zoom != null ? opts.zoom : CAMERA_ZOOM;
  // The canvas is laid out at its CSS size; CELL is in canvas-internal units, so
  // scale between them before working out where the cell lands on screen.
  const scale = canvas.offsetWidth / (SCOLS() * CELL);
  const tp = toScreen(cellX, cellY);
  const targetX = (tp.x + 0.5) * CELL * scale * zoom;
  const targetY = (tp.y + 0.5) * CELL * scale * zoom;

  const fromX = mapPanX, fromY = mapPanY, fromZ = mapZoom;
  const toX = wrap.clientWidth/2 - targetX;
  const toY = wrap.clientHeight/2 - targetY;

  if(cameraRaf) cancelAnimationFrame(cameraRaf);
  const t0 = performance.now();
  const dur = opts.durationMs != null ? opts.durationMs : CAMERA_PAN_MS;

  function frame(now){
    const raw = Math.min(1, (now - t0) / dur);
    const t = easeInOut(raw);
    mapZoom = fromZ + (zoom - fromZ) * t;
    mapPanX = fromX + (toX - fromX) * t;
    mapPanY = fromY + (toY - fromY) * t;
    applyMapTransform();          // clamps, so the camera cannot swing off-board
    cameraRaf = raw < 1 ? requestAnimationFrame(frame) : null;
  }
  cameraRaf = requestAnimationFrame(frame);
}

/* =========================================================
   FRAME AN ACTION: the unit acting AND the unit it is acting on.

   cameraToUnits centres on a centroid at a FIXED zoom, which is right for a
   Brigade (they are clustered by cohesion) and wrong for a duel. A gun firing at
   range 5 and its target share a centroid that is three squares from both of
   them, so at CAMERA_ZOOM the shot lands with neither end on screen and the
   player sees an empty stretch of field while the dice panel explains what
   happened somewhere else.

   This fits the zoom to the pair instead: work out the zoom at which the whole
   bounding box plus a margin fits the viewport, take the tighter of the two
   axes, and clamp it. The upper clamp is CAMERA_ACTION_ZOOM so a melee between
   adjacent units gets a genuine close-up; the lower is MAP_MIN_ZOOM so a shot
   across half the board simply pulls back far enough to show both ends rather
   than picking one.
========================================================= */
export const CAMERA_ACTION_ZOOM = 2.2;   // closest the camera goes for a duel
/* Shorter than CAMERA_PAN_MS. A Brigade pan is scene-setting and can take its
   time; an action pan is the beat before a die is rolled, and the caller waits
   it out before resolving, so every millisecond here is added to the length of
   the AI's turn. */
export const CAMERA_ACTION_PAN_MS = 420;
const CAMERA_ACTION_MARGIN = 0.72;       // fraction of the viewport the action may fill

export function cameraToAction(units, opts = {}){
  if(!CameraPref.enabled) return;
  const live = (units || []).filter(u => u && !u.removed);
  if(!live.length) return;
  if(board3dOn()){ board3d.frame(live, opts); return; }
  const wrap = document.getElementById('boardWrap');
  if(!wrap || !canvas) return;

  const xs = live.map(u=>SX(u.x,u.y)), ys = live.map(u=>SY(u.x,u.y));
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  // +1 so the box covers the full squares at each end, not just their centres.
  const spanX = (maxX - minX) + 1, spanY = (maxY - minY) + 1;

  const scale = canvas.offsetWidth / (SCOLS() * CELL);
  const fitX = (wrap.clientWidth  * CAMERA_ACTION_MARGIN) / (spanX * CELL * scale);
  const fitY = (wrap.clientHeight * CAMERA_ACTION_MARGIN) / (spanY * CELL * scale);
  const zoom = Math.max(MAP_MIN_ZOOM, Math.min(CAMERA_ACTION_ZOOM, Math.min(fitX, fitY)));

  /* Centre on the box, not the centroid. With two units they are the same; with
     three in a stack they are not, and the box is what has to fit. sy() is
     already applied above, so the y handed back to cameraTo is un-flipped to
     avoid flipping it twice. */
  const centre = fromScreen((minX + maxX) / 2, (minY + maxY) / 2);
  cameraTo(centre.x, centre.y, Object.assign({ zoom }, opts));
}

/* Frame a group of units rather than a point: their centroid, so a Brigade
   spread over a few squares is centred on its middle. */
export function cameraToUnits(units, opts){
  const live = (units || []).filter(u => u && !u.removed);
  if(!live.length) return;
  const cx = live.reduce((s,u)=>s+u.x,0) / live.length;
  const cy = live.reduce((s,u)=>s+u.y,0) / live.length;
  cameraTo(cx, cy, opts);
}

/* Park the human's own view before the AI takes over, and give it back after.
   Following the action should never cost the player where they were looking. */
export function cameraParkPlayerView(){
  if(!CameraPref.enabled) return;
  if(board3dOn()){ board3d.park(); return; }
  if(playerView) return;                       // already parked; do not overwrite
  playerView = { zoom: mapZoom, x: mapPanX, y: mapPanY };
}

export function cameraRestorePlayerView(){
  if(board3dOn()){ if(CameraPref.enabled) board3d.restore(); return; }
  const v = playerView;
  playerView = null;
  if(!v || !CameraPref.enabled) return;
  if(cameraRaf) cancelAnimationFrame(cameraRaf);
  const fromX = mapPanX, fromY = mapPanY, fromZ = mapZoom;
  const t0 = performance.now();
  function frame(now){
    const raw = Math.min(1, (now - t0) / CAMERA_PAN_MS);
    const t = easeInOut(raw);
    mapZoom = fromZ + (v.zoom - fromZ) * t;
    mapPanX = fromX + (v.x - fromX) * t;
    mapPanY = fromY + (v.y - fromY) * t;
    applyMapTransform();
    cameraRaf = raw < 1 ? requestAnimationFrame(frame) : null;
  }
  cameraRaf = requestAnimationFrame(frame);
}

export function clampMapPan(){
  const wrap = document.getElementById('boardWrap');
  const scaledW = canvas.offsetWidth * mapZoom, scaledH = canvas.offsetHeight * mapZoom;
  const minX = Math.min(0, wrap.clientWidth - scaledW), maxX = 0;
  const minY = Math.min(0, wrap.clientHeight - scaledH), maxY = 0;
  mapPanX = Math.max(minX, Math.min(maxX, mapPanX));
  mapPanY = Math.max(minY, Math.min(maxY, mapPanY));
}

export function applyMapTransform(){
  clampMapPan();
  canvas.style.transform = `translate(${mapPanX}px, ${mapPanY}px) scale(${mapZoom})`;
  syncFctLayer();   // the label layer rides the same transform or it drifts off the board
  syncAmbientClip();   // clouds stay over the board, not the empty margins beside it
  // Anything pinned to squares (the dice on the board, dice.js) follows the board.
  try { window.dispatchEvent(new Event('fc-board-transform')); } catch { /* no window in Node */ }
  scheduleBackingUpdate();   // sharpen to the new zoom once it settles
}

/* CLOUDS ONLY OVER THE BOARD (5 Oct 2026). The cloud and cloud-shadow canvases
   (ambient-layer.js) cover the whole board area; on a single 10 x 10 board the
   board is narrower than that, and clouds drifted over the dark margins beside
   it. They are clipped to the board's visible rectangle with clip-path, set
   from here whenever the board is sized, panned or zoomed, so ambient-layer.js
   itself is untouched. */
export function syncAmbientClip(){
  const host = canvas.parentElement;
  if(!host) return;
  const hr = host.getBoundingClientRect(), br = canvas.getBoundingClientRect();
  const top = Math.max(0, br.top - hr.top), left = Math.max(0, br.left - hr.left);
  const right = Math.max(0, hr.right - br.right), bottom = Math.max(0, hr.bottom - br.bottom);
  const clip = board3dOn() ? 'inset(0px)' : `inset(${top}px ${right}px ${bottom}px ${left}px)`;   // the 3D board fills the wrap
  for(const id of ['ambientLayer', 'ambientShadows']){
    const el = document.getElementById(id);
    if(el && el.style.clipPath !== clip) el.style.clipPath = clip;
  }
}

/* A drag that starts on something the board itself should not pan for (a
   unit being rearranged during deployment, deploy-rearrange.js) claims the
   pointer here, and the pan gesture leaves it alone. */
let pointerClaim = null;
export function setPointerClaim(fn){ pointerClaim = fn; }
let claimedPointer = null;
/* Did the last pointerdown go to a claim (the 3D board leaves that finger alone)? */
export const pointerClaimed = id => claimedPointer === id;

canvas.addEventListener('pointerdown', (e)=>{
  claimedPointer = null;
  if(pointerClaim && mapGesturePointers.size === 0 && pointerClaim(e)){ claimedPointer = e.pointerId; return; }
  if(board3dOn()) return;   // the 3D board pans and zooms itself; this canvas stays put under it
  try { canvas.setPointerCapture(e.pointerId); } catch(_err) { /* not always available/needed — gesture tracking below still works without it */ }
  mapGesturePointers.set(e.pointerId, {x:e.clientX, y:e.clientY});
  mapGestureMoved = false;
  if(mapGesturePointers.size===1){
    mapPanStart = {x:e.clientX, y:e.clientY, panX:mapPanX, panY:mapPanY};
  } else if(mapGesturePointers.size===2){
    const pts = [...mapGesturePointers.values()];
    mapPinchStartDist = Math.hypot(pts[0].x-pts[1].x, pts[0].y-pts[1].y);
    mapPinchStartZoom = mapZoom;
    mapPanStart = null; // a second finger landed — hand off from pan to pinch
  }
});

canvas.addEventListener('pointermove', (e)=>{
  if(board3dOn() || !mapGesturePointers.has(e.pointerId)) return;
  mapGesturePointers.set(e.pointerId, {x:e.clientX, y:e.clientY});
  if(mapGesturePointers.size===2 && mapPinchStartDist){
    const pts = [...mapGesturePointers.values()];
    const dist = Math.hypot(pts[0].x-pts[1].x, pts[0].y-pts[1].y);
    mapZoom = Math.max(MAP_MIN_ZOOM, Math.min(MAP_MAX_ZOOM, mapPinchStartZoom * (dist/mapPinchStartDist)));
    mapGestureMoved = true;
    applyMapTransform();
  } else if(mapGesturePointers.size===1 && mapPanStart){
    const dx = e.clientX-mapPanStart.x, dy = e.clientY-mapPanStart.y;
    const drift = Math.hypot(dx,dy);
    if(drift > TAP_SLOP_PX){
      // Suppress the tap only if the board ACTUALLY moved. The old code set the
      // flag the moment the finger passed 6px, before clampMapPan had its say —
      // and at the default zoom the canvas fits its container, so minX/maxX both
      // collapse to 0 and the pan is pinned straight back to zero. The board
      // stayed put AND the tap was swallowed: tap a unit, nothing happens, tap
      // again, nothing happens. Comparing before and after the clamp means a
      // gesture that changed nothing on screen no longer eats the tap.
      const beforeX = mapPanX, beforeY = mapPanY;
      mapPanX = mapPanStart.panX + dx;
      mapPanY = mapPanStart.panY + dy;
      applyMapTransform();
      if(mapPanX !== beforeX || mapPanY !== beforeY) mapGestureMoved = true;
      // A drag this long was never a tap, whatever the clamp did with it.
      else if(drift > TAP_ABANDON_PX) mapGestureMoved = true;
    }
  }
});

export function mapPointerEnd(e){
  mapGesturePointers.delete(e.pointerId);
  if(mapGesturePointers.size<2) mapPinchStartDist = null;
  if(mapGesturePointers.size===0) mapPanStart = null;
}
canvas.addEventListener('pointerup', mapPointerEnd);
canvas.addEventListener('pointercancel', mapPointerEnd);
canvas.addEventListener('dblclick', () => { if(!board3dOn()) resetMapView(); }); // quick reset for anyone who finds pinch fiddly

export function terrainColor(key){
  return { OPEN: '#3c4a34', FIELD:'#8a7d3f', PLOUGHED_FIELD:'#b89a3f', ROAD:'#8a7350', WOODS:'#26361f', BUILDING:'#6b5847', HILL:'#5a5636' }[key];
}

// A faint, warm paper-grain texture, generated once and reused as a repeating
// pattern — gives the map a physical, aged-paper feel instead of a flat
// digital fill, at negligible per-frame cost since it's a single pattern fill.
export let PARCHMENT_TEXTURE_CACHE = null;
export function getParchmentTexturePattern(){
  if(PARCHMENT_TEXTURE_CACHE) return PARCHMENT_TEXTURE_CACHE;
  const tile = document.createElement('canvas');
  tile.width = 96; tile.height = 96;
  const tctx = tile.getContext('2d');
  const imgData = tctx.createImageData(96,96);
  for(let i=0;i<imgData.data.length;i+=4){
    const v = 210 + Math.floor((Math.random()-0.5)*70);
    imgData.data[i] = v; imgData.data[i+1] = v-6; imgData.data[i+2] = v-18; imgData.data[i+3] = 12;
  }
  tctx.putImageData(imgData,0,0);
  PARCHMENT_TEXTURE_CACHE = ctx.createPattern(tile, 'repeat');
  return PARCHMENT_TEXTURE_CACHE;
}

// Small hand-drawn map-symbol glyphs, in the ink/brass palette, standing in
// for the old emoji icons (which render inconsistently across platforms and
// read as a placeholder rather than a deliberate mark on an aged map).
export function drawHillGlyph(cx, cy, cell){
  // A soft double-peak contour, low-opacity — Hill already carries its own
  // fill colour and a rocky border around the whole landform, so this is a
  // light accent rather than the primary way hills read.
  ctx.save();
  ctx.translate(cx, cy);
  ctx.globalAlpha = 0.5;
  ctx.strokeStyle = '#e9e4d6';
  ctx.lineWidth = Math.max(1, cell*0.035);
  ctx.lineJoin = 'round';
  const w = cell*0.34, h = cell*0.22;
  ctx.beginPath();
  ctx.moveTo(-w, h*0.4);
  ctx.lineTo(-w*0.28, -h*0.7);
  ctx.lineTo(-w*0.02, -h*0.15);
  ctx.lineTo(w*0.32, -h);
  ctx.lineTo(w, h*0.4);
  ctx.stroke();
  ctx.restore();
}

/* =========================================================
   TERRAIN ART v2 (TERRAIN_STYLE 'v2', the default). From
   assets/terrain/v2/README.md; the layout rules live in js/terrain-v2.js.

   Every image is portrait: the bottom square of the canvas is one grid cell,
   the space above is overhang room. Every image is centred horizontally on
   its cell with its top edge at cellTop - 0.5 x CELL (so the canvas bottom
   sits on the bottom of the cell), always upright in screen space.

   | Set          | Files         | Canvas    | Draw width   | Draw height |
   | grass        | grass_1..6    | 1024x1536 | CELL         | CELL x 1.5  |  face 960x960 r56, inset 32, flush with the cell top; 64px drop-off below
   | grass/detail | grass_7..17   | 1024x1536 | CELL         | CELL x 1.5  |  one small feature at the back or side, centre kept clear
   | hill         | hill_1..7     | 1024x1536 | CELL         | CELL x 1.5  |  full tile, grass included; rises 0.19-0.29 cell behind
   | farm         | farm_1..4     | 1152x1536 | CELL x 1.125 | CELL x 1.5  |  overlay: 1 ploughed, 2 wheat, 3 young crop, 4 hay
   | woods        | woods_1..4    | 1152x1536 | CELL x 1.125 | CELL x 1.5  |  overlay, one set for both sides
   | building     | building_1..6 | 1152x1536 | CELL x 1.125 | CELL x 1.5  |  overlay: church, mill, manor, street, walled farm, crossroads
   | effects      | crater        | 501x394   | CELL x 0.5   | to aspect   |  centred on the face centre
   Board background #34241A. No grid lines. Face centre: 0.469 of a cell below the cell top.

   Draw order:
   1. Background fill.
   2. By screen row, back to front: that row's ground tiles (hill on HILL,
      grass everywhere else), then that row's farm and woods overlays.
   3. The road layer: one image for the whole map, built once per layout and
      viewpoint (drawRoadsV2) as part of the cached board.
   4. By screen row, back to front: building overlays.
   5. Craters (effects/crater), then units and UI as before.

   The v1 path below is the board exactly as it was at the visuals-v1 tag; it
   runs when TERRAIN_STYLE is 'v1' (data-core.js) and is otherwise untouched.
========================================================= */
const V2 = TERRAIN_STYLE === 'v2';
export const TERRAIN_V2_BG = '#34241A';
/* PERFORMANCE. The v2 art is large (1024 to 1152 pixels wide per tile), and
   drawing hundreds of those scaled down every frame, plus holding every one
   decoded at full size, made the game crawl on a phone (clouds stuttered and
   taps lagged). Two fixes:
   - each image is scaled once, as soon as it loads, to V2_TILE_PX wide (still
     sharper than any cell can show, even zoomed in), kept as an ImageBitmap,
     and the full-size original is let go;
   - the whole static board (ground, overlays, roads, villages) is drawn once
     into an offscreen canvas and copied each frame; it is redrawn only when the
     layout, viewpoint, cell size or the set of loaded images changes. */
const V2_TILE_PX = 384;
let v2LoadedCount = 0;
const V2_TILES = {};            // key -> the small copy (an ImageBitmap where the browser has them)
const V2_SRC = {};              // key -> the sharper file's URL (villages and details only), for when one is wanted

/* SHARPER COPIES WHEN ZOOMED IN, for the two kinds of tile where it shows.
   Villages and grass details have hard edges (roofs, windows, walls, a cart's
   wheels) and went soft when zoomed: their 384 px copy is resampled again to
   about 205 device px a square at the action camera's 2.2 zoom and 245 at 3
   on an iPhone 15 Pro, with too little headroom for edges. Grass, hills, woods
   and farms are soft by nature and stay on 384.
   At renderScale V2_HI_MIN_SCALE and above (zoom about 1.5 at dpr 3, so zoom
   1 and the Brigade camera's 1.4 never use them) those tiles draw from a
   V2_HI_PX copy, made from the 768 px file in the hi/ folder beside the tile
   (29 Nov 2026: fetched only now, so nobody downloads them who never zooms
   in; the tiles themselves ship at 384, tools/art/shrink-terrain-v2.sh)
   once the zoom has settled, one tile at a time, only for the villages and
   details on this board. Kept for the rest of the match (the action camera
   zooms in on every attack), released when a new board arrives. */
const V2_HI_PX = 768;
const V2_HI_KEYS = ['v2_building_', 'v2_detail_'];
const V2_HI_MIN_SCALE = 4.5;
const V2_HI = {};
let v2HiVersion = 0, v2HiBusy = false;
const hiWanted = () => renderScale >= V2_HI_MIN_SCALE;
/* The copy to draw a tile from at the current zoom. */
function v2Tile(key){
  if(hiWanted() && V2_HI[key] && V2_HI_KEYS.some(p => key.startsWith(p))) return V2_HI[key];
  return v2Img(key);
}
function hiKeysOnBoard(){
  const keys = new Set();
  const t = state.terrain, styles = state.buildingStyles;
  if(!t) return [];
  const lay = v2Layout();
  for(let y = 0; y < t.length; y++) for(let x = 0; x < t[0].length; x++){
    if(t[y][x] === 'BUILDING' && styles && styles[y][x]) keys.add('v2_building_' + styles[y][x]);
    const g = lay.grass[y] && lay.grass[y][x];
    if(g && g.detail >= 0 && t[y][x] === 'OPEN') keys.add('v2_detail_' + g.detail);
  }
  return [...keys];
}
async function makeHiCopy(src){
  const img = sharedImage(src);
  await (img.decode ? img.decode() : new Promise((ok, no) => { img.onload = ok; img.onerror = no; }));
  const scale = Math.min(1, V2_HI_PX / img.naturalWidth);
  const w = Math.round(img.naturalWidth * scale), h = Math.round(img.naturalHeight * scale);
  if(typeof createImageBitmap === 'function'){
    try { return await createImageBitmap(img, { resizeWidth: w, resizeHeight: h, resizeQuality: 'high' }); } catch { /* no resize options here: the canvas route below */ }
  }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d'); g.imageSmoothingQuality = 'high'; g.drawImage(img, 0, 0, w, h);
  if(typeof createImageBitmap === 'function'){ try { const b = await createImageBitmap(c); c.width = c.height = 1; return b; } catch { /* keep the canvas */ } }
  return c;
}
/* Makes the sharper copies this board needs, one after another (not all at
   once, to avoid a memory spike), then rebuilds the board once. */
export async function ensureHiTiles(){
  if(v2HiBusy || !V2 || !hiWanted() || v2IntroActive) return;
  const todo = hiKeysOnBoard().filter(k => !V2_HI[k] && V2_SRC[k]);
  if(!todo.length) return;
  v2HiBusy = true;
  const board = state.terrain;
  try {
    for(const key of todo){
      if(state.terrain !== board) return;          // a new match started meanwhile
      try { V2_HI[key] = await makeHiCopy(V2_SRC[key]); } catch { /* that tile stays on its base copy */ }
    }
    v2HiVersion += 1;
    try { draw(); } catch { /* board not up */ }
  } finally { v2HiBusy = false; }
}
function releaseHiTiles(){
  for(const k of Object.keys(V2_HI)){ const b = V2_HI[k]; if(b && b.close) b.close(); delete V2_HI[k]; }
  v2HiVersion += 1;
}
/* Bytes held by the tile copies (width x height x 4): for checks. */
export function v2TileBytes(){
  const sum = o => Object.values(o).reduce((n, b) => n + (b ? b.width * b.height * 4 : 0), 0);
  return { base: sum(V2_TILES), hi: sum(V2_HI) };
}
export let v2LastBuildMs = 0;
const v2Pending = new Set();
let v2RedrawTimer = null;
let v2IntroActive = false;       // the intro draws the board itself; nothing else may redraw over it
function v2Img(key){
  if(V2_TILES[key]) return V2_TILES[key];
  const img = UNIT_IMAGES[key];
  if(!img || v2Pending.has(key)) return null;
  if(!(img.complete && img.naturalWidth > 0)){
    /* Not downloaded yet. Prepare it the moment it arrives. Without this a
       tile that arrived after the board's last rebuild was never prepared:
       only a rebuild asks for tiles, and only a newly prepared tile triggers
       a rebuild, so on a slow connection squares could stay bare for good. */
    if(!img.__v2Waiting){ img.__v2Waiting = true; img.addEventListener('load', () => v2Img(key), { once: true }); }
    return null;
  }
  v2Pending.add(key);
  if(V2_HI_KEYS.some(p => key.startsWith(p))) V2_SRC[key] = img.src.replace(/\/([^/]+)$/, '/hi/$1');
  const scale = Math.min(1, V2_TILE_PX / img.naturalWidth);
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
  const g = c.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(img, 0, 0, c.width, c.height);
  const done = small => {
    V2_TILES[key] = small;
    v2Pending.delete(key);
    v2LoadedCount += 1;
    delete UNIT_IMAGES[key];          // let the full-size original go
    clearTimeout(v2RedrawTimer);
    v2RedrawTimer = setTimeout(() => { if(v2IntroActive) return; try { draw(); } catch { /* board not up yet */ } }, 60);
  };
  /* An ImageBitmap is the cheapest thing to draw from and keeps the tile out
     of the browser's canvas memory budget; the scratch canvas is released as
     soon as the bitmap exists. A browser without them keeps the small canvas. */
  if(typeof createImageBitmap === 'function'){
    createImageBitmap(c).then(bmp => { c.width = c.height = 1; done(bmp); }, () => done(c));
  } else done(c);
  return null;
}

/* One v2 image on a square: centred on it, bottom on the cell bottom, upright. */
function drawV2Tile(img, x, y, widthCells, mirror, dy = 0){
  const w = CELL * widthCells, hgt = CELL * 1.5;
  const left = SX(x,y)*CELL + (CELL - w)/2, top = SY(x,y)*CELL + CELL - hgt + dy;
  if(!mirror){ ctx.drawImage(img, left, top, w, hgt); return; }
  ctx.save(); ctx.translate(left + w, top); ctx.scale(-1, 1); ctx.drawImage(img, 0, 0, w, hgt); ctx.restore();
}

/* The farm overlay squares on the map in play, from the boards' own layout
   data, placed and rotated exactly as the boards are (two boards, or four). */
function farmOverlayForState(){
  const layouts = TB_DATA.terrainLayouts;
  let placements = null;
  if(state.boardMode === 'grand' && state.grandQuadrants){
    const q = state.grandQuadrants;
    placements = [['topLeft',0,0],['topRight',HALF_COLS,0],['bottomLeft',0,HALF_COLS],['bottomRight',HALF_COLS,HALF_COLS]]
      .map(([k, c, r]) => ({ board: q[k].board, rotation: q[k].rotation, colOffset: c, rowOffset: r }));
  } else if(state.boardAssignment){
    const a = state.boardAssignment, r = state.boardRotation || { red:0, blue:0 };
    placements = [{ board: a.red, rotation: r.red, colOffset: 0, rowOffset: 0 }, { board: a.blue, rotation: r.blue, colOffset: HALF_COLS, rowOffset: 0 }];
  }
  return placements ? farmOverlaySet(layouts, placements, HALF_COLS, rotatePointCW) : new Set();
}

/* Everything that depends only on the layout (not the viewpoint or the cell
   size) is worked out once per terrain and kept. */
let v2LayoutCache = null;
function v2Layout(){
  const t = state.terrain;
  const sig = JSON.stringify([state.boardMode, state.boardAssignment, state.boardRotation, state.grandQuadrants, state.mapSeeds || null]);
  if(v2LayoutCache && v2LayoutCache.terrain === t && v2LayoutCache.sig === sig) return v2LayoutCache;
  // A different board (a new match): the sharper copies made for the last one go.
  // Not for the Army Picker's preview, which draws the same board in a scope of its own.
  if(v2LayoutCache && v2LayoutCache.terrain !== t && !diagramScopeActive && !v2LayoutCache.diagram) releaseHiTiles();
  const overlay = farmOverlayForState();
  const farmCells = new Set(overlay);
  t.forEach((row, y) => row.forEach((k, x) => { if(k === 'PLOUGHED_FIELD') farmCells.add(x + ',' + y); }));
  const excluded = state.excludedRoadEdges || new Set();
  v2LayoutCache = {
    terrain: t, sig, overlay, diagram: diagramScopeActive,
    grass: grassPicks(t, overlay),
    farms: farmPicks(farmCells),
    roadChains: roadChains(buildRoadGraph(t, (x1, y1, x2, y2) => excluded.has(edgeKey(x1, y1, x2, y2)), state.roads || null)),
    roadLines: null,
  };
  return v2LayoutCache;
}

/* THE ROAD LAYER: every chain as three round-capped strokes and two faint
   ruts, drawn straight onto the board being built (it crosses the gaps
   between tiles). The smoothed lines are worked out once per layout and
   viewpoint. Road rules (movement, dust, roadConn) are untouched. */
function drawRoadsV2(lay){
  const key = viewEdge();
  if(!lay.roadLines || lay.roadLines.key !== key){
    const lines = lay.roadChains.map(ch => smoothChain(ch, toScreen));
    const ruts = lines.map(pts => [-1, 1].map(side => pts.map((p, i) => {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let tx = b[0] - a[0], ty = b[1] - a[1]; const n = Math.hypot(tx, ty) || 1; tx /= n; ty /= n;
      return [p[0] - ty * ROAD.RUTS.offset * side, p[1] + tx * ROAD.RUTS.offset * side];
    })));
    lay.roadLines = { key, lines, ruts };
  }
  const { lines, ruts } = lay.roadLines;
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const path = pts => { ctx.beginPath(); ctx.moveTo(pts[0][0]*CELL, pts[0][1]*CELL); for(let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0]*CELL, pts[i][1]*CELL); };
  for(const [w, col] of ROAD.STROKES){
    ctx.strokeStyle = col; ctx.lineWidth = w * CELL;
    for(const pts of lines){ path(pts); ctx.stroke(); }
  }
  ctx.strokeStyle = ROAD.RUTS.color; ctx.lineWidth = ROAD.RUTS.width * CELL;
  for(const pair of ruts) for(const pts of pair){ path(pts); ctx.stroke(); }
  ctx.restore();
}

/* The cached board: built once into a scratch canvas, then turned into an
   ImageBitmap (cheap to draw each frame, and outside the canvas memory budget
   that iPhones enforce) and the scratch canvas released. One per board canvas
   (the live board, and the army picker's preview). Rebuilt only when the
   layout, viewpoint, cell size, village styles or the set of loaded tiles
   changes. Craters, units and everything else still draw fresh each frame. */
const v2BoardCache = new WeakMap();
const fontsReady = () => (typeof document !== 'undefined' && document.fonts && document.fonts.status === 'loaded') ? 'f' : 'nf';
const waterKey = () => (state.places ? 'p' + state.places.length + fontsReady() : '') + (state.water ? (state.water.version || 0) + ':' + bridgeArtLoaded + ':' + JSON.stringify(state.water.spec && state.water.spec.course) : 'dry');
const V2_EXPECTED = 6 + GRASS_DETAIL_COUNT + HILL_COUNT + FARM_COUNT + WOODS_COUNT + 6 + 2;   // + crater and death skull   // every v2 image: derived, so a new art set cannot leave it stale
function drawTerrainV2(){
  const lay = v2Layout();
  const key = [viewEdge(), CELL, canvas.width, canvas.height, v2LoadedCount, V2_EXPECTED, v2HiVersion, hiWanted(), waterKey()].join('|');
  let entry = v2BoardCache.get(canvas);
  // While tiles are still arriving, rebuild at most every 400 ms rather than once per tile.
  const onlyMoreTiles = entry && entry.lay === lay && entry.styles === state.buildingStyles &&
    entry.key.split('|').slice(0, 4).join('|') === key.split('|').slice(0, 4).join('|');
  const tooSoon = onlyMoreTiles && v2LoadedCount < V2_EXPECTED && Date.now() - entry.built < 400;
  if(!tooSoon && (!entry || entry.key !== key || entry.lay !== lay || entry.styles !== state.buildingStyles)){
    const off = document.createElement('canvas');
    off.width = canvas.width; off.height = canvas.height;
    const g = off.getContext('2d');
    g.setTransform(ctx.getTransform());
    const liveCtx = ctx;
    ctx = g;
    const t0 = performance.now();
    try { drawTerrainV2Board(); } finally { ctx = liveCtx; }
    v2LastBuildMs = performance.now() - t0;
    if(entry && entry.image && entry.image.close) entry.image.close();
    entry = { key: [viewEdge(), CELL, canvas.width, canvas.height, v2LoadedCount, V2_EXPECTED, v2HiVersion, hiWanted(), waterKey()].join('|'), lay, styles: state.buildingStyles, image: off, built: Date.now() };
    v2BoardCache.set(canvas, entry);
    if(typeof createImageBitmap === 'function'){
      const mine = entry;
      createImageBitmap(off).then(bmp => {
        if(v2BoardCache.get(canvas) === mine || mine.image === off){ mine.image = bmp; off.width = off.height = 1; }
        else bmp.close();
      }, () => { /* keep drawing from the canvas */ });
    }
  }
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.drawImage(entry.image, 0, 0, canvas.width, canvas.height);
  ctx.restore();
}

/* One square's ground tile (hill, or grass with or without a detail) and its
   farm or woods overlay; dy lifts or drops them (the intro's falling tiles). */
function drawV2Ground(lay, terrain, x, y, dy){
  if(terrain[y][x] === 'HILL'){ const img = v2Img('v2_hill_' + hillPick(x, y)); if(img) drawV2Tile(img, x, y, 1, false, dy); return; }
  const g = lay.grass[y][x];
  const img = g.detail >= 0 ? v2Tile('v2_detail_' + g.detail) : v2Img('v2_grass_' + g.plain);
  /* GRASS VARIETY (4 Oct 2026): the six plain grass tiles are near-identical,
     so about half the plain squares are drawn mirrored left to right, picked
     by a fixed hash of the square so the same board always looks the same.
     Only plain grass: details (a cart, a stump) keep their drawn way round.
     Left-right only: the tiles' bevelled edge and the light (from the upper
     right, matching the cloud shadows) would show a top-bottom flip at once;
     a left-right one moves the light only a little on a tile this busy. */
  if(img) drawV2Tile(img, x, y, 1, g.detail < 0 && grassMirrored(x, y, g.plain), dy);
}
function grassMirrored(x, y, plain){
  let h = (x * 73856093) ^ (y * 19349663) ^ (plain * 83492791);
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
  return ((h ^ (h >>> 15)) & 1) === 1;
}
function drawV2Overlay(lay, terrain, x, y, dy){
  const farm = lay.farms.get(x + ',' + y);
  if(farm){ const img = v2Img('v2_farm_' + farm); if(img) drawV2Tile(img, x, y, 1.125, farmMirrored(x, y), dy); }
  else if(terrain[y][x] === 'WOODS'){ const img = v2Img('v2_woods_' + woodsPick(x, y)); if(img) drawV2Tile(img, x, y, 1.125, false, dy); }
}

/* Every v2 tile turned into its small copy, before anything is shown that
   needs them all at once (the intro). Waits up to timeoutMs for the art to
   download; a file that fails is skipped rather than waited for. */
const V2_ALL_KEYS = [
  ...[1,2,3,4,5,6].map(i => 'v2_grass_' + i), ...[...Array(GRASS_DETAIL_COUNT).keys()].map(i => 'v2_detail_' + i),
  ...[1,2,3,4,5,6,7].map(i => 'v2_hill_' + i), ...[1,2,3,4].map(i => 'v2_farm_' + i),
  ...[1,2,3,4].map(i => 'v2_woods_' + i), ...[1,2,3,4,5,6].map(i => 'v2_building_' + i), 'v2_crater', 'v2_death_skull',
];
export function v2Ready(timeoutMs = 10000){
  return new Promise(resolve => {
    const start = Date.now();
    const poll = () => {
      let done = true;
      for(const k of V2_ALL_KEYS){
        if(V2_TILES[k]) continue;
        v2Img(k);
        const img = UNIT_IMAGES[k];
        const failed = !img || (img.complete && img.naturalWidth === 0);
        if(!failed) done = false;
      }
      if(done || Date.now() - start > timeoutMs) resolve(); else setTimeout(poll, 80);
    };
    poll();
  });
}

/* THE V2 INTRO. The v1 intro cut a snapshot of the finished board into squares
   and dropped them; v2 tiles are not squares (each rises into the square
   behind, and the roads cross the gaps), so here each square's own ground tile
   and overlay fall in, back row to front row as the player sees it, and the
   roads and villages fade in once the ground has landed. Nothing is shown
   until every tile is ready, so no square ever lands empty. */
function introV2(onComplete){
  const terrain = state.terrain, lay = v2Layout();
  // Halved on 21 Oct 2026 (Matthew: the intro 50% faster): about five seconds for the whole board, was ten.
  const FALL_MS = 150, BOUNCE1_MS = 75, BOUNCE2_MS = 50, STAGGER_MS = 25, DUST_MS = 100, FADE_MS = 225;
  const fallDistance = window.innerHeight;
  const cells = [];
  for(let y = 0; y < ROWS; y++) for(let x = 0; x < COLS; x++) cells.push({ x, y, sx: SX(x, y), sy: SY(x, y) });
  cells.sort((a, b) => a.sy - b.sy || a.sx - b.sx);
  cells.forEach((c, i) => { c.delay = i * STAGGER_MS; c.dust = false; });
  const rows = [];
  for(const c of cells){ if(!rows.length || rows[rows.length - 1][0].sy !== c.sy) rows.push([]); rows[rows.length - 1].push(c); }
  const dust = [];
  const startTime = performance.now();
  let settledAt = null;
  const offsetFor = e => {
    if(e < 0) return null;
    if(e < FALL_MS){ const t = e / FALL_MS; return -fallDistance * (1 - (1 - Math.pow(1 - t, 2))); }
    const b1 = e - FALL_MS;
    if(b1 < BOUNCE1_MS) return -CELL * 0.15 * Math.sin(Math.PI * b1 / BOUNCE1_MS);
    const b2 = b1 - BOUNCE1_MS;
    if(b2 < BOUNCE2_MS) return -CELL * 0.05 * Math.sin(Math.PI * b2 / BOUNCE2_MS);
    return 0;
  };
  function tick(){
    const now = performance.now(), el = now - startTime;
    ctx.clearRect(0, 0, SCOLS()*CELL, SROWS()*CELL);
    ctx.fillStyle = TERRAIN_V2_BG;
    ctx.fillRect(0, 0, SCOLS()*CELL, SROWS()*CELL);
    let all = true;
    for(const row of rows){
      const live = [];
      for(const c of row){
        const e = el - c.delay, off = offsetFor(e);
        if(off === null){ all = false; continue; }
        if(e < FALL_MS + BOUNCE1_MS + BOUNCE2_MS) all = false;
        if(!c.dust && e >= FALL_MS){ c.dust = true; dust.push({ x: c.sx*CELL + CELL/2, y: (c.sy + 1)*CELL, t: now }); }
        live.push([c, off]);
      }
      for(const [c, off] of live) drawV2Ground(lay, terrain, c.x, c.y, off);
      for(const [c, off] of live) drawV2Overlay(lay, terrain, c.x, c.y, off);
    }
    for(let i = dust.length - 1; i >= 0; i--){
      const p = dust[i], age = now - p.t;
      if(age > DUST_MS){ dust.splice(i, 1); continue; }
      const t = age / DUST_MS;
      ctx.save(); ctx.globalAlpha = 0.30 * (1 - t); ctx.fillStyle = '#c9b98a';
      const r = CELL * 0.16 * (0.4 + 0.6 * t);
      ctx.beginPath(); ctx.ellipse(p.x, p.y, r, r * 0.45, 0, 0, Math.PI*2); ctx.fill(); ctx.restore();
    }
    if(all && settledAt === null) settledAt = now;
    if(settledAt !== null){
      // Roads and villages come in over the landed ground.
      const t = Math.min(1, (now - settledAt) / FADE_MS);
      ctx.save(); ctx.globalAlpha = t; drawTerrainV2(); ctx.restore();
      if(t >= 1 && !dust.length){ v2IntroActive = false; draw(); onComplete(); return; }
    }
    requestAnimationFrame(tick);
  }
  requestAnimationFrame(tick);
}

/* The whole v2 board, in the README's order. */
function drawTerrainV2Board(){
  const terrain = state.terrain;
  const lay = v2Layout();
  ctx.fillStyle = TERRAIN_V2_BG;
  ctx.fillRect(0, 0, SCOLS()*CELL, SROWS()*CELL);
  const rows = new Map();
  for(let y = 0; y < ROWS; y++) for(let x = 0; x < COLS; x++){
    const r = SY(x, y);
    if(!rows.has(r)) rows.set(r, []);
    rows.get(r).push([x, y]);
  }
  const order = [...rows.keys()].sort((a, b) => a - b);
  for(const r of order) rows.get(r).sort((a, b) => SX(a[0], a[1]) - SX(b[0], b[1]));
  // 2. ground, then farm and woods overlays, row by row
  for(const r of order){
    const cells = rows.get(r);
    for(const [x, y] of cells) drawV2Ground(lay, terrain, x, y, 0);
    for(const [x, y] of cells) drawV2Overlay(lay, terrain, x, y, 0);
  }
  // 3. the road layer
  drawRoadsV2(lay);
  // 4. villages, row by row
  for(const r of order){
    for(const [x, y] of rows.get(r)){
      if(terrain[y][x] !== 'BUILDING') continue;
      const style = state.buildingStyles && state.buildingStyles[y][x];
      const img = style ? v2Tile('v2_building_' + style) : null;
      if(img) drawV2Tile(img, x, y, 1.125);
    }
  }
  // 5. the river (engine-water.js), over the roads and the village edges, then its bridges
  drawWaterV2();
  drawBridgesV2();
  // 6. place names (hand-drawn maps), on top of the ground, under the units
  drawPlacesV2();
}

/* =========================================================
   THE RIVER (Matthew's narrow river, 17 to 18 Oct 2026). Painted like the
   roads: a layered stroke along the course, which runs between squares on the
   grid lines, with ripples and reeds, and the fords as paler shallows with
   sand bars and riffles. Deterministic (no Math.random), so every draw and
   every viewpoint matches. Part of the cached board.
========================================================= */
const RIVER = {
  STROKES: [[0.40, 'rgba(72,58,34,0.80)'], [0.32, 'rgba(98,86,52,1)'], [0.24, 'rgba(58,74,58,1)'], [0.16, 'rgba(72,92,72,1)'], [0.07, 'rgba(96,118,92,1)']],
};
function waterRng(seed){ let s = seed >>> 0 || 7; return () => (s = (s * 16807) % 2147483647) / 2147483647; }
/* A point in board line coordinates, to screen cell units (any viewpoint). */
function lineToScreen(x, y){ const s = toScreen(x - 0.5, y - 0.5); return [s.x + 0.5, s.y + 0.5]; }
function riverPoints(course){
  let pts = [];
  for(let i = 0; i < course.length - 1; i++){
    const [a, b] = [course[i], course[i + 1]];
    const n = Math.max(2, Math.round(Math.hypot(b[0] - a[0], b[1] - a[1]) * 12));
    for(let k = 0; k < n; k++) pts.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  pts.push(course[course.length - 1].slice());
  for(let pass = 0; pass < 2; pass++){
    const Wn = 4;
    pts = pts.map((p, i) => {
      if(i < Wn || i > pts.length - 1 - Wn) return p;
      let sx = 0, sy = 0; for(let k = -Wn; k <= Wn; k++){ sx += pts[i + k][0]; sy += pts[i + k][1]; }
      return [sx / (2 * Wn + 1), sy / (2 * Wn + 1)];
    });
  }
  const ch = p => { const o = [p[0]]; for(let i = 0; i < p.length - 1; i++){ const [a, b] = [p[i], p[i + 1]]; o.push([a[0]*.75 + b[0]*.25, a[1]*.75 + b[1]*.25], [a[0]*.25 + b[0]*.75, a[1]*.25 + b[1]*.75]); } o.push(p[p.length - 1]); return o; };
  pts = ch(ch(pts));
  const L = pts.length;
  return pts.map(([x, y], i) => {
    const t = i / (L - 1), ramp = Math.min(1, Math.min(t, 1 - t) / 0.05);
    const w = 0.05 * ramp * (Math.sin(t * Math.PI * 13) * 0.6 + Math.sin(t * Math.PI * 29 + 1.3) * 0.4);
    const j = Math.min(L - 1, i + 1), k = Math.max(0, i - 1);
    const dx = pts[j][0] - pts[k][0], dy = pts[j][1] - pts[k][1], d = Math.hypot(dx, dy) || 1;
    return [x - dy / d * w, y + dx / d * w];
  });
}
function drawWaterV2(){
  const w = state.water; if(!w || !w.spec) return;
  const spec = w.spec, rnd = waterRng(11);
  const board = riverPoints(spec.course);                 // board line coordinates
  const pts = board.map(([x, y]) => lineToScreen(x, y));  // screen cell units
  const L = pts.length;
  const path = () => { ctx.beginPath(); pts.forEach(([x, y], i) => i ? ctx.lineTo(x * CELL, y * CELL) : ctx.moveTo(x * CELL, y * CELL)); };
  ctx.save(); ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  for(const [wd, col] of RIVER.STROKES){ path(); ctx.lineWidth = wd * CELL; ctx.strokeStyle = col; ctx.stroke(); }
  for(let i = 4; i < L - 4; i += 2){
    if(rnd() < 0.55) continue;
    const [x, y] = pts[i], [x2, y2] = pts[i + 2]; const dx = x2 - x, dy = y2 - y, d = Math.hypot(dx, dy) || 1;
    const off = (rnd() - .5) * 0.17, cx = (x - dy / d * off) * CELL, cy = (y + dx / d * off) * CELL, len = CELL * (0.04 + rnd() * 0.05);
    ctx.strokeStyle = rnd() < 0.5 ? 'rgba(206,214,178,0.22)' : 'rgba(32,44,34,0.25)'; ctx.lineWidth = Math.max(1.2, CELL * 0.012);
    ctx.beginPath(); ctx.moveTo(cx - dx / d * len / 2, cy - dy / d * len / 2); ctx.lineTo(cx + dx / d * len / 2, cy + dy / d * len / 2); ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(64,74,30,0.85)'; ctx.lineWidth = Math.max(1.5, CELL * 0.012);
  for(let i = 8; i < L - 8; i += 9){
    if(rnd() < 0.45) continue;
    const [x, y] = pts[i], j = pts[i + 1]; const dx = j[0] - x, dy = j[1] - y, d = Math.hypot(dx, dy) || 1; const side = rnd() < .5 ? 1 : -1;
    const bx = (x - dy / d * side * 0.2) * CELL, by = (y + dx / d * side * 0.2) * CELL;
    for(let q = 0; q < 3; q++){ ctx.beginPath(); ctx.moveTo(bx + (q - 1) * CELL * 0.012, by); ctx.lineTo(bx + (q - 1) * CELL * 0.03 + (rnd() - .5) * CELL * 0.02, by - CELL * (0.05 + rnd() * 0.04)); ctx.stroke(); }
  }
  // fords: the stretches of the course inside each ford box, plus every broken bridge's crossing
  const fordRuns = (spec.fords || []).map(([x0, x1, y0, y1]) => board.map((p, i) => [p, i]).filter(([p]) => p[0] >= x0 && p[0] <= x1 && p[1] >= y0 && p[1] <= y1).map(([, i]) => pts[i]));
  for(const br of w.bridges.filter(b => b.broken)){
    const mx = (br.a.x + br.b.x) / 2 + 0.5, my = (br.a.y + br.b.y) / 2 + 0.5;
    fordRuns.push(board.map((p, i) => [p, i]).filter(([p]) => Math.abs(p[0] - mx) <= 0.6 && Math.abs(p[1] - my) <= 0.6).map(([, i]) => pts[i]));
  }
  for(const seg of fordRuns){
    if(seg.length < 6) continue;
    for(let k = 0; k < seg.length - 1; k++){
      const a = Math.sin(Math.PI * k / (seg.length - 1)) ** 0.6; const [x, y] = seg[k], [x2, y2] = seg[k + 1];
      ctx.strokeStyle = `rgba(118,132,92,${0.85 * a})`; ctx.lineWidth = CELL * 0.23; ctx.beginPath(); ctx.moveTo(x * CELL, y * CELL); ctx.lineTo(x2 * CELL, y2 * CELL); ctx.stroke();
      ctx.strokeStyle = `rgba(146,150,104,${0.5 * a})`; ctx.lineWidth = CELL * 0.11; ctx.beginPath(); ctx.moveTo(x * CELL, y * CELL); ctx.lineTo(x2 * CELL, y2 * CELL); ctx.stroke();
    }
    let side = 1; const bars = 4, bank = 0.15;
    for(let bI = 0; bI < bars; bI++){
      const c0 = Math.floor(seg.length * (0.12 + 0.78 * bI / bars)), c1 = Math.min(seg.length - 1, c0 + Math.floor(seg.length * 0.24));
      const outer = [], inner = [];
      for(let k = c0; k <= c1; k++){
        const [x, y] = seg[k], [x2, y2] = seg[Math.min(seg.length - 1, k + 1)]; const dx = (x2 - x) || 1e-6, dy = y2 - y, d = Math.hypot(dx, dy) || 1, nx = -dy / d, ny = dx / d;
        const depth = 0.12 * Math.sin(Math.PI * (k - c0) / Math.max(1, c1 - c0)) ** 0.8 * (0.8 + 0.4 * rnd());
        outer.push([(x + nx * side * bank) * CELL, (y + ny * side * bank) * CELL]); inner.push([(x + nx * side * (bank - depth)) * CELL, (y + ny * side * (bank - depth)) * CELL]);
      }
      const poly = [...outer, ...inner.reverse()];
      ctx.save(); ctx.shadowColor = 'rgba(170,146,96,0.9)'; ctx.shadowBlur = CELL * 0.03; ctx.fillStyle = 'rgba(166,142,94,0.95)';
      ctx.beginPath(); poly.forEach(([px, py], i) => i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)); ctx.closePath(); ctx.fill(); ctx.restore();
      for(let q = 0; q < 26; q++){
        const [px, py] = outer[Math.floor(rnd() * outer.length)], [ix, iy] = inner[Math.floor(rnd() * inner.length)]; const f = rnd() * 0.8;
        ctx.fillStyle = rnd() < .5 ? 'rgba(96,86,66,0.75)' : 'rgba(214,200,164,0.8)'; ctx.beginPath(); ctx.arc(px + (ix - px) * f, py + (iy - py) * f, Math.max(1, CELL * 0.006), 0, Math.PI * 2); ctx.fill();
      }
      side = -side;
    }
    ctx.strokeStyle = 'rgba(232,232,206,0.55)'; ctx.lineWidth = Math.max(1, CELL * 0.008);
    for(let k = 2; k < seg.length - 2; k += 3){
      const [x, y] = seg[k], [x2, y2] = seg[k + 1]; const dx = x2 - x, dy = y2 - y, d = Math.hypot(dx, dy) || 1, nx = -dy / d, ny = dx / d; const o = (rnd() - .5) * 0.08, len = 0.03 + rnd() * 0.04;
      ctx.beginPath(); ctx.moveTo((x + nx * (o - len)) * CELL, (y + ny * (o - len)) * CELL); ctx.quadraticCurveTo((x + nx * o + dx / d * 0.015) * CELL, (y + ny * o + dy / d * 0.015) * CELL, (x + nx * (o + len)) * CELL, (y + ny * (o + len)) * CELL); ctx.stroke();
    }
  }
  ctx.restore();
}
/* Bridges: Matthew's art (assets/terrain/bridges), spanning both bridge
   squares, turned to the road, with a cracked-stone mark for every hit taken. */
/* PLACE NAMES (Matthew, 18 Oct 2026): a hand-drawn map's villages, hills,
   roads and rivers named on the board in IM Fell English, the menus' face,
   parchment on a soft dark halo. Towns upright, features in smaller italics,
   water in pale green. Positions are board cell units ([name, x, y, kind]);
   the text stays upright whichever way the board is viewed. */
function drawPlacesV2(){
  const places = state.places; if(!places || !places.length) return;
  ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for(const [name, x, y, kind] of places){
    const [sx, sy] = lineToScreen(x, y);
    const town = kind === 'town';
    ctx.font = `${town ? '' : 'italic '}${Math.round(CELL * (town ? 0.30 : 0.25))}px "IM Fell English", Georgia, serif`;
    ctx.shadowColor = 'rgba(20,16,8,0.95)'; ctx.shadowBlur = CELL * 0.08;
    ctx.lineWidth = CELL * 0.05; ctx.strokeStyle = 'rgba(20,16,8,0.75)'; ctx.lineJoin = 'round';
    ctx.strokeText(name, sx * CELL, sy * CELL);
    ctx.shadowBlur = 0;
    ctx.fillStyle = kind === 'water' ? 'rgb(214,230,214)' : 'rgb(246,236,206)';
    ctx.fillText(name, sx * CELL, sy * CELL);
  }
  ctx.restore();
}
if(typeof document !== 'undefined' && document.fonts && document.fonts.ready) document.fonts.ready.then(() => draw());   // names redraw once IM Fell has loaded
const BRIDGE_ART = {};
let bridgeArtLoaded = 0;
function bridgeArt(name){
  if(BRIDGE_ART[name]) return BRIDGE_ART[name].complete && BRIDGE_ART[name].naturalWidth ? BRIDGE_ART[name] : null;
  if(typeof Image === 'undefined') return null;
  const img = new Image();
  img.onload = () => { bridgeArtLoaded++; draw(); };
  img.src = `assets/terrain/bridges/${name}.webp`;
  BRIDGE_ART[name] = img;
  return null;
}
function drawBridgesV2(){
  const w = state.water; if(!w || !w.bridges || !w.bridges.length) return;
  for(const br of w.bridges){
    const img = bridgeArt(br.broken ? 'destroyed' : br.art);
    const sa = toScreen(br.a.x, br.a.y), sb = toScreen(br.b.x, br.b.y);
    const cx = ((sa.x + sb.x) / 2 + 0.5) * CELL, cy = ((sa.y + sb.y) / 2 + 0.5) * CELL;
    const upright = sa.x === sb.x;          // the road runs up and down the screen: turn the bridge
    ctx.save(); ctx.translate(cx, cy); if(upright) ctx.rotate(Math.PI / 2);
    if(img){
      const len = 1.55 * CELL, h = len * img.naturalHeight / img.naturalWidth;
      ctx.save(); ctx.globalAlpha = 0.38; ctx.filter = `blur(${Math.max(1, CELL * 0.03)}px) brightness(0)`;
      ctx.drawImage(img, -len / 2 + CELL * 0.04 * (upright ? 1 : 1), -h / 2 + CELL * 0.07, len, h); ctx.restore();
      ctx.drawImage(img, -len / 2, -h / 2, len, h);
    }
    // damage: one cracked stone per hit, in a row along the deck's downstream side
    if(!br.broken && br.hits > 0){
      for(let i = 0; i < 5; i++){
        const x = (i - 2) * CELL * 0.12, y = CELL * 0.11, r = CELL * 0.045;
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = i < br.hits ? 'rgba(52,40,26,0.92)' : 'rgba(190,176,144,0.55)'; ctx.fill();
        ctx.lineWidth = Math.max(1, CELL * 0.01); ctx.strokeStyle = 'rgba(30,22,12,0.9)'; ctx.stroke();
        if(i < br.hits){ ctx.strokeStyle = 'rgba(214,196,150,0.9)'; ctx.beginPath(); ctx.moveTo(x - r * 0.5, y - r * 0.6); ctx.lineTo(x + r * 0.1, y); ctx.lineTo(x - r * 0.2, y + r * 0.6); ctx.stroke(); }
      }
    }
    ctx.restore();
  }
}

/* =========================================================
   TERRAIN RENDERING HELPERS
   The map is meant to read as geomorphic and analogue, not a rigid
   grid — the grid only matters for movement/LOS/combat range. These
   helpers group same-type terrain into connected regions and render
   them as one organic shape rather than a tile-by-tile stamp.
========================================================= */
export function findConnectedRegions(terrain, key){
  const h = terrain.length, w = terrain[0].length;
  const regions = [];
  const visited = new Set();
  for(let y=0;y<h;y++){
    for(let x=0;x<w;x++){
      if(terrain[y][x]!==key) continue;
      const k = x+','+y;
      if(visited.has(k)) continue;
      const region = [];
      const stack = [[x,y]];
      visited.add(k);
      while(stack.length){
        const [cx,cy] = stack.pop();
        region.push([cx,cy]);
        for(const [dx,dy] of [[0,-1],[0,1],[-1,0],[1,0]]){
          const nx=cx+dx, ny=cy+dy;
          if(nx<0||nx>=w||ny<0||ny>=h) continue;
          const nk = nx+','+ny;
          if(visited.has(nk) || terrain[ny][nx]!==key) continue;
          visited.add(nk);
          stack.push([nx,ny]);
        }
      }
      regions.push(region);
    }
  }
  return regions;
}
export function seededWobble(seed){
  const v = Math.sin(seed*12.9898)*43758.5453;
  return (v - Math.floor(v)) - 0.5; // -0.5..0.5
}
export function seededRand(seed){ return seededWobble(seed) + 0.5; } // 0..1, same generator
// Deterministic per-cell pick from the 6 Forest tile styles — each Woods cell
// independently "rolls" its own style, but stays stable across redraws since
// it's a function of the cell's own coordinates rather than stored RNG state.
// How far the Woods art is drawn beyond its cell so the treetops overhang
// the tile above (see the drawing loop for why the art needs it).
export const WOODS_OVERSCAN = 1.3;
export function woodsStyleIndex(x,y){
  return 1 + Math.floor(seededRand(x*97+y*131+5) * 6);
}
// Same idea for Hill — each cell independently picks one of 6 hill-mound
// tiles. Unlike Woods this trades away the old connected-region outline that
// made a hill mass read as one landform (each tile is a complete standalone
// mound, not a modular hillside chunk) — a deliberate trade Matthew chose
// for richer art. Different seed offsets from woodsStyleIndex so the two
// don't correlate on cells that happen to share coordinates.
export function hillStyleIndex(x,y){
  return 1 + Math.floor(seededRand(x*151+y*211+37) * 6);
}

// A faint repeating grass-blade texture for Open/Hill ground — cheap (one
// pattern fill covering the whole board) rather than per-tile stroke calls,
// which matters once Grand Strategy's 400-cell board is in play.
export let GRASS_TEXTURE_CACHE = null;
export function getGrassTexturePattern(){
  if(GRASS_TEXTURE_CACHE) return GRASS_TEXTURE_CACHE;
  const tile = document.createElement('canvas');
  const size = 72;
  tile.width = size; tile.height = size;
  const tctx = tile.getContext('2d');
  for(let i=0;i<26;i++){
    const bx = seededRand(i*7+1)*size, by = seededRand(i*13+2)*size;
    const len = 4 + seededRand(i*19+3)*6;
    const lean = (seededWobble(i*23+4))*len*0.7;
    const dark = seededWobble(i*29+5) > 0;
    tctx.strokeStyle = dark ? 'rgba(18,24,14,0.16)' : 'rgba(150,165,118,0.14)';
    tctx.lineWidth = 1.1;
    tctx.beginPath();
    tctx.moveTo(bx, by);
    tctx.quadraticCurveTo(bx+lean*0.5, by-len*0.6, bx+lean, by-len);
    tctx.stroke();
  }
  GRASS_TEXTURE_CACHE = ctx.createPattern(tile, 'repeat');
  return GRASS_TEXTURE_CACHE;
}

export function roundedBlobPath(ctx, x, y, w, h, r){
  ctx.beginPath();
  ctx.moveTo(x+r,y);
  ctx.arcTo(x+w,y,x+w,y+h,r);
  ctx.arcTo(x+w,y+h,x,y+h,r);
  ctx.arcTo(x,y+h,x,y,r);
  ctx.arcTo(x,y,x+w,y,r);
  ctx.closePath();
}

// A cluster of small overlapping canopy shapes, standing in for a single flat
// tree-blob — a few individual tree crowns rather than one solid mass, in
// varied green tones for depth. Seeded per cell so it's stable across redraws.
export function drawTreeCanopyCluster(cx, cy, cellSize, seed){
  const shades = ['#33472a','#243318','#3d5230'];
  const n = 4 + Math.floor(seededRand(seed*3+1)*2); // 4-5 canopies
  for(let i=0;i<n;i++){
    const ang = seededRand(seed*11+i*17+1) * Math.PI*2;
    const dist = seededRand(seed*13+i*19+2) * cellSize*0.28;
    const px = cx + Math.cos(ang)*dist, py = cy + Math.sin(ang)*dist*0.8;
    const r = cellSize*(0.16 + seededRand(seed*7+i*23+3)*0.10);
    ctx.fillStyle = shades[i % shades.length];
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI*2);
    ctx.fill();
  }
}

// A loose cluster of small varied cottages standing in for one uniform
// building icon — a hamlet rather than a single house, roof tones and sizes
// jittered per building so no two tiles look identical. Base positions are
// fixed per cluster size (not fully random) so houses reliably separate
// rather than landing on top of each other, with a little seeded jitter on
// top for an organic, not-quite-uniform arrangement.
export function drawBuildingCluster(cx, cy, cellSize, seed){
  const roofColors = ['#8a4f36','#6b5847','#7a6248'];
  const n = 2 + Math.floor(seededRand(seed*5+1)*2); // 2-3 houses
  const basePositions = n===2
    ? [[-0.24,0.08],[0.24,-0.12]]
    : [[-0.28,0.16],[0.26,0.12],[0.02,-0.26]];
  for(let i=0;i<n;i++){
    const [bx,by] = basePositions[i];
    const jx = seededWobble(seed*9+i*29+1) * cellSize*0.06;
    const jy = seededWobble(seed*17+i*31+2) * cellSize*0.06;
    const px = cx + bx*cellSize + jx, py = cy + by*cellSize + jy;
    const scale = 0.60 + seededRand(seed*21+i*37+3)*0.24;
    const w = cellSize*0.30*scale, hWall = cellSize*0.20*scale, hRoof = cellSize*0.18*scale;
    ctx.save();
    ctx.translate(px, py);
    ctx.fillStyle = '#e9e4d6';
    ctx.globalAlpha = 0.9;
    ctx.fillRect(-w*0.55, -hWall*0.05, w*1.1, hWall*1.05);
    ctx.fillStyle = roofColors[(i+Math.floor(seed))%roofColors.length];
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(-w*0.68, -hWall*0.05);
    ctx.lineTo(0, -hRoof-hWall*0.05);
    ctx.lineTo(w*0.68, -hWall*0.05);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#3a2f22';
    ctx.fillRect(-w*0.12, hWall*0.35, w*0.24, hWall*0.65);
    ctx.restore();
  }
}

/* ZEROED SQUARES (13 Oct 2026): the ranging medallion (assets/ui/zeroed.webp,
   Matthew's art) in the top right of every square a battery is ranged on,
   for both sides, with one brass stud under it for +1 to its next shot there
   and two for +2. Top right, because the top left is a Brigadier's portrait. */
const ZEROED_IMG = typeof Image !== 'undefined' ? Object.assign(new Image(), { src: 'assets/ui/zeroed.webp' }) : null;
function drawZeroedSquares(){
  if(!ZEROED_IMG || !ZEROED_IMG.complete || !ZEROED_IMG.naturalWidth) return;
  const seen = new Set();
  for(const z of zeroedSquares()){
    const k = z.x + ',' + z.y;
    if(seen.has(k)) continue; seen.add(k);
    const sx = SX(z.x, z.y) * CELL, sy = SY(z.x, z.y) * CELL, d = CELL * 0.30;
    const x = sx + CELL - d - CELL * 0.05, y = sy + CELL * 0.05;
    ctx.save(); ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = CELL * 0.04; ctx.shadowOffsetY = CELL * 0.015;
    ctx.drawImage(ZEROED_IMG, x, y, d, d); ctx.restore();
    for(let i = 0; i < z.bonus; i++){
      const cx = x + d / 2 + (z.bonus === 2 ? (i ? 1 : -1) * d * 0.17 : 0), cy = y + d + CELL * 0.035;
      ctx.beginPath(); ctx.arc(cx, cy, CELL * 0.03, 0, Math.PI * 2);
      const g = ctx.createRadialGradient(cx - CELL * 0.008, cy - CELL * 0.008, 0.5, cx, cy, CELL * 0.03);
      g.addColorStop(0, '#fff1b8'); g.addColorStop(1, '#a8802c'); ctx.fillStyle = g; ctx.fill();
      ctx.lineWidth = Math.max(1, CELL * 0.006); ctx.strokeStyle = '#3a2408'; ctx.stroke();
    }
  }
}

export function draw(){
  const debugPanel = document.getElementById('aiDebugPanel');
  if(debugPanel && debugPanel.style.display==='block') renderAiDebugPanel();
  ctx.clearRect(0,0,canvas.width,canvas.height);
  const terrain = state.terrain;
  const in3D = board3dOn();
  if(in3D) board3d.beforeDraw();
  /* Nor while the 3D board is still starting (three.js on its way): painting
     the flat ground then fetched every Classic terrain tile, megabytes, on the
     same phone line as what the battle was waiting for. If 3D cannot start,
     wanted goes false (board3d.js initBoard3D) and the ground is painted. */
  const awaiting3D = !in3D && !!(board3d && board3d.wanted && !board3d.active) && !diagramScopeActive;
  if(!in3D && !awaiting3D){   // the ground itself: the 3D board builds its own

  // base fill — road cells fill as open ground; Hill matches Open (elevation is
  // shown by its border, not a colour change); the ploughed-field/woods passes
  // paint over their own cells next. Kept as a fallback fill even for Open
  // cells (drawn over next, once the grass tile images are ready) so there's
  // no flash of blank canvas while those assets are still decoding.
  if(V2){ /* the whole v2 ground is drawn by drawTerrainV2, below */ }
  else for(let y=0;y<ROWS;y++){
    for(let x=0;x<COLS;x++){
      const key = terrain[y][x];
      ctx.fillStyle = terrainColor(key==='ROAD' ? 'OPEN' : key);
      ctx.fillRect(SX(x,y)*CELL, SY(x,y)*CELL,CELL,CELL);
    }
  }

  // Open ground: each cell independently shows one of 6 grassland tile
  // styles (assignGrassStyles, computed once per terrain generation — see
  // ui-menus.js) rather than a flat fill, patched together so same-style
  // cells clump into small "fields" instead of scattering as noise. These
  // tiles already fill their full square with real grass/flower detail, so
  // Road keeps the older flat-colour-plus-blade-texture treatment below
  // rather than doubling up on top of this.
  if(state.grassStyles && !V2){
    for(let y=0;y<ROWS;y++){
        for(let x=0;x<COLS;x++){
        // BUILDING as well as OPEN — see assignGrassStyles. Drawn before the
        // hamlet pass below, so the village plate lands on real grassland
        // instead of the flat fallback fill.
        if(terrain[y][x]!=='OPEN' && terrain[y][x]!=='BUILDING') continue;
        const style = state.grassStyles[y][x];
        if(!style) continue;
        const img = UNIT_IMAGES['grass_'+style];
        if(img && img.complete && img.naturalWidth>0){
          ctx.drawImage(img, SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
        }
      }
    }
  }

  // Grass texture — a repeating blade pattern clipped to Road cells only
  // now; Open and Hill ground get their detail from the tile images above.
  if(!V2){
  ctx.save();
  ctx.beginPath();
  for(let y=0;y<ROWS;y++){
    for(let x=0;x<COLS;x++){
      const key = terrain[y][x];
      if(key==='ROAD') ctx.rect(SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
    }
  }
  ctx.clip();
  ctx.fillStyle = getGrassTexturePattern();
  ctx.fillRect(0, 0, SCOLS()*CELL, SROWS()*CELL);
  ctx.restore();
  }

  // Ploughed fields: wheat yellow with furrow lines along the field's long axis,
  // computed per contiguous group so a whole field reads as one shape.
  const ploughRegions = findConnectedRegions(terrain, 'PLOUGHED_FIELD');
  /* The ploughed-field look, clipped to whichever cells are given. v1 draws a
     whole field at once; v2 draws it one cell at a time in row order (so the
     rise of a tile in front is not painted over), with the furrows still
     running along the whole field's long axis so the cells join up. */
  function drawPlough(region, cells){
    ctx.save();
    ctx.beginPath();
    for(const [x,y] of cells) ctx.rect(SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
    ctx.clip();
    const screenYs = region.map(([x,y])=>SY(x,y)), screenXs = region.map(([x,y])=>SX(x,y));
    const minX=Math.min(...screenXs), maxX=Math.max(...screenXs);
    const minSY=Math.min(...screenYs), maxSY=Math.max(...screenYs);
    const widthPx = (maxX-minX+1)*CELL, heightPx = (maxSY-minSY+1)*CELL;
    const horizontal = widthPx >= heightPx;
    ctx.strokeStyle = 'rgba(120,88,32,0.55)';
    ctx.lineWidth = Math.max(1, CELL*0.045);
    const spacing = CELL*0.24;
    if(horizontal){
      for(let ly=minSY*CELL; ly<(maxSY+1)*CELL; ly+=spacing){
        ctx.beginPath(); ctx.moveTo(minX*CELL,ly); ctx.lineTo((maxX+1)*CELL,ly); ctx.stroke();
      }
    } else {
      for(let lx=minX*CELL; lx<(maxX+1)*CELL; lx+=spacing){
        ctx.beginPath(); ctx.moveTo(lx,minSY*CELL); ctx.lineTo(lx,(maxSY+1)*CELL); ctx.stroke();
      }
    }
    ctx.restore();
  }
  if(!V2) for(const region of ploughRegions) drawPlough(region, region);

  // Roads: tile art for genuine 2+ way connections (straight, corner, T,
  // cross), matching whichever cardinal directions are connected on SCREEN —
  // not logical grid direction, since the board can flip vertically for the
  // human player's side (screenFlipActive) while the tile art itself has a
  // fixed visual orientation. X never flips in this game, only Y. A cell
  // with 0 or 1 connections (an isolated stub, or a genuine dead-end from
  // excludedRoadEdges) has no matching tile, so it just shows the grass
  // backdrop with nothing drawn over it.
  const excluded = state.excludedRoadEdges || new Set();
  const roadConn = {};
  for(let y=0;y<ROWS;y++) for(let x=0;x<COLS;x++){
    if(terrain[y][x]!=='ROAD') continue;
    const list = [];
    for(const [dx,dy] of [[0,-1],[0,1],[-1,0],[1,0]]){
      const nx=x+dx, ny=y+dy;
      if(!inBounds(nx,ny) || terrain[ny][nx]!=='ROAD') continue;
      const ekey = (x<nx || (x===nx && y<ny)) ? `${x},${y}-${nx},${ny}` : `${nx},${ny}-${x},${y}`;
      if(excluded.has(ekey)) continue;
      list.push({x:nx,y:ny});
    }
    roadConn[x+','+y] = list;
  }
  // For choosing tile ART only, a road running off the edge of the board counts
  // as a connection. The two boards are laid side by side in play, so a road
  // that reaches the edge continues onto its neighbour — drawing it as a stub
  // that stops short of the edge is what made joins look broken. Deliberately
  // kept separate from roadConn, which stays strictly in-bounds because the
  // stroke fallback and roadAnchor below both need real coordinates to draw to.
  //
  // Off-board neighbours are expressed as out-of-range coordinates on purpose:
  // sy() maps y=-1 to ROWS when the board is flipped, so an edge that is "up"
  // in grid space correctly becomes "down" on screen without a special case.
  function screenDir(dirs, x, y, nx, ny){
    const a = toScreen(x, y), b = toScreen(nx, ny);
    if(b.x < a.x) dirs.left = true;
    else if(b.x > a.x) dirs.right = true;
    else if(b.y < a.y) dirs.up = true;
    else if(b.y > a.y) dirs.down = true;
  }
  function roadArtDirs(x, y, list){
    const dirs = roadScreenDirs(x, y, list);
    for(const [dx,dy] of [[0,-1],[0,1],[-1,0],[1,0]]){
      const nx = x+dx, ny = y+dy;
      if(inBounds(nx,ny)) continue;          // real neighbour, already handled
      screenDir(dirs, x, y, nx, ny);
    }
    return dirs;
  }
  function roadScreenDirs(x, y, list){
    const dirs = { up:false, down:false, left:false, right:false };
    for(const n of list) screenDir(dirs, x, y, n.x, n.y);
    return dirs;
  }
  function roadTileKey(dirs){
    const count = (dirs.up?1:0)+(dirs.down?1:0)+(dirs.left?1:0)+(dirs.right?1:0);
    if(count===4) return 'road_cross';
    if(count===3){
      if(!dirs.up) return 'road_t_missing_up';
      if(!dirs.down) return 'road_t_missing_down';
      if(!dirs.left) return 'road_t_missing_left';
      return 'road_t_missing_right';
    }
    if(count===2){
      if(dirs.up && dirs.down) return 'road_straight_v';
      if(dirs.left && dirs.right) return 'road_straight_h';
      if(dirs.up && dirs.right) return 'road_corner_tr';
      if(dirs.down && dirs.right) return 'road_corner_br';
      if(dirs.down && dirs.left) return 'road_corner_bl';
      if(dirs.up && dirs.left) return 'road_corner_tl';
    }
    // A genuine dead end: the road arrives from one side and stops. Named for
    // the direction the road comes FROM, matching the T tiles' convention of
    // describing the art rather than the topology.
    if(count===1){
      if(dirs.up) return 'road_end_up';
      if(dirs.down) return 'road_end_down';
      if(dirs.left) return 'road_end_left';
      return 'road_end_right';
    }
    return null;
  }
  if(!V2) for(let y=0;y<ROWS;y++){
    for(let x=0;x<COLS;x++){
      if(terrain[y][x]!=='ROAD') continue;
      const list = roadConn[x+','+y] || [];
      const key = roadTileKey(roadArtDirs(x, y, list));
      if(!key){
        // 0 or 1 connections — no matching tile art, so this cell would
        // otherwise sit on the plain dark Open-terrain fallback fill with
        // nothing to soften it, unlike an actual Open cell (which gets a
        // proper grass tile). Give it the same grass backdrop Woods/Hill
        // use for their own per-cell art — a deterministic hash, not the
        // constrained patchwork algorithm, since this is just a rare
        // fallback backdrop, not a real "grass square" needing that
        // clustering behaviour. Nothing is drawn over it.
        const gimg = UNIT_IMAGES['grass_'+woodsStyleIndex(x,y)];
        if(gimg && gimg.complete && gimg.naturalWidth>0){
          ctx.drawImage(gimg, SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
        }
        continue;
      }
      const img = UNIT_IMAGES[key];
      if(img && img.complete && img.naturalWidth>0){
        ctx.drawImage(img, SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
      }
    }
  }
  /* ---------------------------------------------------------------------
     RAISED FEATURES — one pass, ordered by SCREEN ROW.

     Hill, Building and Woods all draw at WOODS_OVERSCAN: 1.3 cells wide,
     1.69 tall, bottom-anchored, so each bleeds 15% of a cell to either side
     and 0.69 of a cell upward over whatever is behind it.

     They used to be three separate passes, run in type order with Ploughed,
     the road texture and the road tile art interleaved between them. That
     ordering has nothing to do with what is in front of what, so it produced
     two visible faults once the tiles started bleeding:

       - a Building on row 2 painted over a Hill on row 10, because the
         Building pass simply ran later than the Hill pass
       - Roads and Ploughed fields, running after Buildings, painted their
         full CELL x CELL square straight over any village bleeding into
         them, cutting a hard rectangular seam across the artwork

     The second is why enlarging the hamlets appeared to fix some tiles and
     not others: a village surrounded by Open grass looked right, because
     grass draws before it. One touching a road or a field got a square
     stamped over its corner.

     Sorting by sy(y) rather than y is load-bearing. screenFlipActive()
     inverts the board for the second player, and sorting on the raw row
     would invert the entire depth order for them — everything in front
     drawn behind — which is a hard fault to spot because it only appears on
     a flipped board.

     Ground passes (base fill, grass, road texture, Ploughed, road art) all
     draw exactly CELL x CELL and stay where they are, above. Only these
     three bleed, so only these three need ordering.
  --------------------------------------------------------------------- */
  const raisedFeatures = [];
  for(let y=0;y<ROWS;y++){
    for(let x=0;x<COLS;x++){
      const key = terrain[y][x];
      if(key==='HILL' || key==='BUILDING' || key==='WOODS'){
        raisedFeatures.push({ x, y, key, sy_: SY(x,y), sx_: SX(x,y) });
      }
    }
  }
  // Lower screen row last, so it lands on top of anything behind it. The x
  // tiebreak only keeps the order deterministic within a row; nothing in a
  // single row can overlap anything else in that row by more than the 15%
  // side bleed, so it has no visual consequence.
  raisedFeatures.sort((a,b) => a.sy_ - b.sy_ || a.sx_ - b.sx_);

  if(V2) drawTerrainV2();
  else for(const f of raisedFeatures){
    const { x, y, key } = f;

    if(key === 'HILL'){
      const img = UNIT_IMAGES['hill_'+hillStyleIndex(x,y)];
      if(img && img.complete && img.naturalWidth>0){
        // The source art fits its whole composition (ground platform plus
        // trees) inside its bottom 1000x1000 square, leaving the 300px
        // overflow band empty — so drawn at exactly one cell wide the trees
        // stop dead at the cell's top edge and never overlap the tile above.
        const w = CELL*WOODS_OVERSCAN;
        const h = w*(img.naturalHeight/img.naturalWidth);
        ctx.drawImage(img, SX(x,y)*CELL-(w-CELL)/2, SY(x,y)*CELL+CELL-h, w, h);
      }

    } else if(key === 'BUILDING'){
      const style = state.buildingStyles && state.buildingStyles[y][x];
      if(!style) continue;
      const img = UNIT_IMAGES['building_'+style];
      if(img && img.complete && img.naturalWidth>0){
        // Drawn at WOODS_OVERSCAN like Hill and Woods. It used to draw at
        // exactly one cell wide while every other feature drew at 1.3, which
        // rendered hamlets at 77% the size of the terrain beside them. The old
        // height clamp went with it: at one cell wide min(CELL*1.3, w*ratio)
        // was a no-op because the art is exactly 1.3:1, but at 1.3 cells wide
        // the natural height is 1.69 cells and the clamp would have squashed
        // every hamlet by 23% instead of enlarging it.
        const w = CELL*WOODS_OVERSCAN;
        const h = w*(img.naturalHeight/img.naturalWidth);
        ctx.drawImage(img, SX(x,y)*CELL-(w-CELL)/2, SY(x,y)*CELL+CELL-h, w, h);
      }

    } else { // WOODS
      const imgKey = 'forest_notroops_' + woodsStyleIndex(x,y);
      const img = UNIT_IMAGES[imgKey];
      if(img && img.complete && img.naturalWidth>0){
        // Lay a grass tile down first. The forest art's own base doesn't quite
        // reach the cell's top corners (the treeline curves inward there), and
        // unlike an Open cell a Woods cell otherwise has nothing underneath —
        // so those corners showed the plain dark fallback fill. Confined to
        // this cell, so it cannot disturb anything already drawn beside it.
        const gimg = UNIT_IMAGES['grass_'+woodsStyleIndex(x,y)];
        if(gimg && gimg.complete && gimg.naturalWidth>0){
          ctx.drawImage(gimg, SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
        }
        const w = CELL*WOODS_OVERSCAN;
        const h = w*(img.naturalHeight/img.naturalWidth);
        ctx.drawImage(img, SX(x,y)*CELL-(w-CELL)/2, SY(x,y)*CELL+CELL-h, w, h);
      } else {
        // fallback while the image decodes: the old flat fill, no canopy detail
        ctx.fillStyle = terrainColor('WOODS');
        ctx.fillRect(SX(x,y)*CELL, SY(x,y)*CELL, CELL, CELL);
      }
    }
  }

  // Road and building connections are entirely tile art now — the old
  // hand-drawn brown strokes (per-edge curved road lines, the dot for an
  // isolated road cell, and the building-to-road connector lines) have all
  // been removed. Road cells that don't match one of the 11 tile patterns
  // (an isolated stub or a genuine dead-end from excludedRoadEdges) just
  // show the grass backdrop laid down above, with no stroke over it.

  }   // end of the ground (not drawn under the 3D board)

  // craters: every square Artillery has hit this match, above terrain, below units
  for(const c of state.craters){
    if(V2){
      // effects/crater: half a cell wide, centred on the face centre (0.469 of a cell down)
      const img = v2Img('v2_crater');
      if(img){
        const w = CELL*0.5, hgt = w*((img.naturalHeight || img.height)/(img.naturalWidth || img.width));   // an ImageBitmap has only width/height
        ctx.drawImage(img, SX(c.x,c.y)*CELL + CELL/2 - w/2, SY(c.x,c.y)*CELL + CELL*ROAD.FACE_CY - hgt/2, w, hgt);
      }
      continue;
    }
    const cx = SX(c.x,c.y)*CELL+CELL/2, cy = SY(c.x,c.y)*CELL+CELL/2;
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = '#1a1710';
    ctx.beginPath(); ctx.arc(cx, cy, CELL*0.20, 0, Math.PI*2); ctx.fill();
    ctx.globalAlpha = 0.28;
    ctx.fillStyle = '#3a332a';
    ctx.beginPath(); ctx.arc(cx, cy, CELL*0.30, 0, Math.PI*2); ctx.fill();
    ctx.restore();
  }

  // grid — always visible during deployment (placing units needs the whole
  // board legible); during battle it stays hidden until a unit is selected,
  // then only draws on the cells that unit can actually act on (so the board
  // reads as a clean map rather than permanent graph paper). Move squares
  // keep the standard gold, squares that would trigger a fight (a target or
  // a charge's resulting contact) draw in red so the consequence of tapping
  // that square is visible before you commit to it.
  const showFullGrid = state.phase==='deploy' && !V2;   // v2: the shadow gaps are the grid
  const showSelectionGrid = !showFullGrid && state.selectedUnitId && highlightCells && highlightCells.length;
  if(showFullGrid){
    ctx.strokeStyle = 'rgba(184,147,79,0.18)';
    ctx.lineWidth = 1;
    for(let x=0;x<=SCOLS();x++){ ctx.beginPath(); ctx.moveTo(x*CELL,0); ctx.lineTo(x*CELL,SROWS()*CELL); ctx.stroke(); }
    for(let y=0;y<=SROWS();y++){ ctx.beginPath(); ctx.moveTo(0,y*CELL); ctx.lineTo(SCOLS()*CELL,y*CELL); ctx.stroke(); }
  } else if(showSelectionGrid){
    /* A double stroke, dark under light. A single light outline disappears
       against the pale parts of the grass art and a single dark one disappears
       into woods and hedges, so each is drawn over the other: whichever the
       terrain swallows, the other survives. The highlight then never depends on
       what happens to be underneath it. */
    for(const c of highlightCells){
      const hx = SX(c.x,c.y)*CELL, hy = SY(c.x,c.y)*CELL;
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(24,20,14,0.55)';
      ctx.strokeRect(hx+1.5, hy+1.5, CELL-3, CELL-3);
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = c.kind==='move' ? 'rgba(253,246,227,0.95)' : 'rgba(255,150,140,0.95)';
      ctx.strokeRect(hx+1.5, hy+1.5, CELL-3, CELL-3);
    }
    ctx.lineWidth = 1;
  }

  // seam between the two physical boards — only relevant while still picking
  // orientation; once that's settled and deployment begins, the seam is no
  // longer meaningful and just clutters the board.
  if(state.phase==='orientation'){
    ctx.strokeStyle = 'rgba(233,228,214,0.35)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6,4]);
    ctx.beginPath(); ctx.moveTo(HALF_COLS*CELL,0); ctx.lineTo(HALF_COLS*CELL,SROWS()*CELL); ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineWidth = 1;
  }

  // deployment zone tint during deploy phase (Blue = top rows, Red = bottom rows;
  // depth is 2 for a standard match, 3 for Grand Strategy — see attemptDeployAt)
  if(state.phase==='deploy'){
    const deployRows = state.boardMode==='grand' ? 3 : 2;
    ctx.fillStyle = 'rgba(46,69,102,0.14)';
    for(let x = 0; x < COLS; x++) for(let y = 0; y < deployRows; y++){ const p = toScreen(x, y); ctx.fillRect(p.x*CELL, p.y*CELL, CELL, CELL); }
    // (red: the bottom rows, by cells as well)
    ctx.fillStyle = 'rgba(163,64,58,0.10)';
    for(let x = 0; x < COLS; x++) for(let y = ROWS - deployRows; y < ROWS; y++){ const p = toScreen(x, y); ctx.fillRect(p.x*CELL, p.y*CELL, CELL, CELL); }
  }

  /* Movement and target highlights.

     The move wash was gold rgba(184,147,79,0.35) over grass whose mean colour is
     #7a7816. Both are yellow-green, giving 1.18:1 contrast, which is invisible.
     Raising the alpha barely helped, because the HUE was the problem rather than
     the strength: gold at 60% still only reaches 1.34:1. Pale parchment reaches
     2.1:1 against the same grass while staying in the same family as the rest of
     the chrome.

     A corner tick is drawn as well. On a busy board an edge-to-edge wash gets
     lost in the tile art, but four short marks at the corners of a square are a
     SHAPE, and the eye picks a shape out regardless of what is underneath it. */
  if(highlightCells && highlightCells.length){
    for(const c of highlightCells){
      const hx = SX(c.x,c.y)*CELL, hy = SY(c.x,c.y)*CELL;
      ctx.fillStyle = c.kind==='move' ? 'rgba(253,246,227,0.30)'
        : c.kind==='charge' ? 'rgba(224,110,30,0.55)' : 'rgba(181,69,63,0.50)';
      ctx.fillRect(hx+3, hy+3, CELL-6, CELL-6);

      const tick = Math.max(5, CELL*0.18);
      ctx.strokeStyle = c.kind==='move' ? 'rgba(253,246,227,0.95)' : 'rgba(255,180,170,0.95)';
      ctx.lineWidth = Math.max(2, CELL*0.045);
      ctx.beginPath();
      for(const [cx,cy,dx,dy] of [[hx+4,hy+4,1,1],[hx+CELL-4,hy+4,-1,1],
                                  [hx+4,hy+CELL-4,1,-1],[hx+CELL-4,hy+CELL-4,-1,-1]]){
        ctx.moveTo(cx+dx*tick, cy); ctx.lineTo(cx, cy); ctx.lineTo(cx, cy+dy*tick);
      }
      ctx.stroke();
      ctx.lineWidth = 1;
    }
  }

  // drag-and-drop hover cell during deployment
  if(dragState && dragState.dragging && dragState.hoverCell){
    ctx.fillStyle = 'rgba(184,147,79,0.5)';
    ctx.fillRect(SX(dragState.hoverCell.x,dragState.hoverCell.y)*CELL+2, SY(dragState.hoverCell.x,dragState.hoverCell.y)*CELL+2, CELL-4, CELL-4);
    ctx.strokeStyle = 'rgba(253,246,227,0.9)'; ctx.lineWidth=2;
    ctx.strokeRect(SX(dragState.hoverCell.x,dragState.hoverCell.y)*CELL+2, SY(dragState.hoverCell.x,dragState.hoverCell.y)*CELL+2, CELL-4, CELL-4);
  }

  // who's firing/fighting whom — fades out on its own after a couple of seconds
  if(activeActionLine && Date.now() < activeActionLine.expiresAt){
    const ln = activeActionLine;
    const fx = SX(ln.fromX,ln.fromY)*CELL+CELL/2, fy = SY(ln.fromX,ln.fromY)*CELL+CELL/2;
    const tx = SX(ln.toX,ln.toY)*CELL+CELL/2, ty = SY(ln.toX,ln.toY)*CELL+CELL/2;
    /* Fade measured against the line's OWN duration, not a hardcoded 3800. With
       the artillery line extended to 5800 that constant would have held it at
       full opacity for most of its life and then snapped off, instead of holding
       and fading. */
    const remaining = (ln.expiresAt - Date.now()) / (ln.durationMs || 3800);
    const alpha = Math.max(0, Math.min(1, remaining*2.2)); // hold steady, then fade in the last stretch
    ctx.save();
    ctx.strokeStyle = ln.color;
    ctx.globalAlpha = alpha;
    if(ln.dashed){
      // Artillery firing line specifically — much bolder than the plain fight
      // line so it reads clearly across the board, not just up close.
      ctx.lineWidth = Math.max(5, CELL*0.16);
      ctx.setLineDash([CELL*0.18, CELL*0.09]);
      // A dark outer glow, so the red separates from pale plough and parched
      // grass as well as it already does from woods.
      ctx.shadowColor = 'rgba(0,0,0,0.85)';
      ctx.shadowBlur = Math.max(4, CELL*0.10);
    } else {
      ctx.lineWidth = Math.max(2, CELL*0.06);
    }
    ctx.beginPath(); ctx.moveTo(fx,fy); ctx.lineTo(tx,ty); ctx.stroke();
    ctx.setLineDash([]);
    ctx.shadowBlur = 0;   // cleared before the arrowhead, or the glow doubles on it
    // arrowhead at the target end
    const ang = Math.atan2(ty-fy, tx-fx);
    const ah = CELL*0.16;
    ctx.beginPath();
    ctx.moveTo(tx,ty);
    ctx.lineTo(tx-ah*Math.cos(ang-Math.PI/7), ty-ah*Math.sin(ang-Math.PI/7));
    ctx.lineTo(tx-ah*Math.cos(ang+Math.PI/7), ty-ah*Math.sin(ang+Math.PI/7));
    ctx.closePath();
    ctx.fillStyle = ln.color;
    ctx.fill();
    ctx.restore();
  }

  /* UNITS DRAW ABOVE EVERY MAP LAYER. Deliberate, and settled by testing.

     Sorting units into the depth-major terrain pass was tried (bc73cf51) so that
     a hill in front of a unit would hide its feet. In practice units vanished
     entirely behind hill and wood tile art rather than being partly occluded,
     because those tiles are drawn at WOODS_OVERSCAN (1.3x) and their canopy
     covers the whole square and then some. A unit standing one row behind a hill
     was simply gone.

     The rule is therefore: board units sit above all map layers. Only the
     ambient birds and clouds, which own their own canvases above this one, draw
     over them. Do not reintroduce depth sorting for units without solving the
     overscan problem first: the tile art, not the sort, is what hides them.

     Stacked squares (doubled infantry) are offset so both are visible. */
  drawOperationAreas();   // Operations: the named areas, under the units
  // The Spyglass (spyglass.js): the AI's weighed squares and objectives, on the ground under the troops.
  if(boardUnderlay) boardUnderlay(ctx, CELL, (x, y) => ({ x: SX(x, y)*CELL, y: SY(x, y)*CELL }));
  // Spot Men (spot-men.js): a Brigadier's command chain, on the ground under the troops.
  drawSpotMen(ctx, CELL, (x, y) => ({ x: SX(x, y)*CELL + CELL/2, y: SY(x, y)*CELL + CELL/2 }), highlightCells,
    state.selectedUnitId ? state.units.find(u => u.id === state.selectedUnitId) : null);
  // Unit figures: the fallen, above terrain and roads, below units and smoke.
  // A body in woods is hidden by the same rule as a concealed enemy unit.
  if(anyFiguresOn()) drawFigureBodies(ctx, canvas.width, canvas.height, viewEdge(), b => {
    const k = state.terrain && state.terrain[Math.round(b.by)] && state.terrain[Math.round(b.by)][Math.round(b.bx)];
    return k === 'WOODS' && state.mode === 'ai' && b.side === state.aiSide;
  });
  const stackGroups = {};
  for(const u of state.units){
    if(u.removed) continue;
    const key = u.x+','+u.y;
    (stackGroups[key] = stackGroups[key] || []).push(u);
  }
  const STACK_OFFSETS = [{dx:-0.15,dy:-0.15,scale:0.72},{dx:0.15,dy:0.15,scale:0.72}];
  /* A unit in mid-move is drawn last, above anything it rides through. Its
     LOGICAL square is already the destination, so without this it would be
     grouped with whatever stands there and could be drawn underneath a unit it
     is currently crossing. Held back and drawn after the rest. */
  // Dust sits above the ground and below the units that kicked it up.
  drawRoadDust();

  const moving = [];
  for(const key in stackGroups){
    const list = stackGroups[key];
    if(list.length===1 && unitAnimations[list[0].id]){ routProbeGrouping(list[0], 'moving'); moving.push(list[0]); continue; }
    if(list.length===1){ routProbeGrouping(list[0], 'single'); drawUnit(list[0]); }
    else if(list.length===2 && (list[0].type==='INFANTRY'||list[0].type==='GUARD') && (list[1].type==='INFANTRY'||list[1].type==='GUARD')){
      list.forEach(u=> routProbeGrouping(u, 'columnPair'));
      drawColumnUnitPair(list[0], list[1]);
    }
    else { list.forEach((u,i)=>{ routProbeGrouping(u, 'stacked'); drawUnit(u, STACK_OFFSETS[i % STACK_OFFSETS.length]); }); }
  }
  for(const u of moving) drawUnit(u);
  drawSpotMenOverlay(ctx);   // Spot Men's words and chain marks, above the troops
  drawZeroedSquares();       // the ranging medallion on squares a battery is zeroed on

  // death markers: skull holds for a beat, then fades into drifting smoke
  const now = Date.now();
  for(const d of deathEffects){
    const elapsed = now - d.startTime;
    const cx = SX(d.x,d.y)*CELL+CELL/2, cy = SY(d.x,d.y)*CELL+CELL/2;
    if(elapsed < DEATH_SKULL_MS){
      ctx.save();
      ctx.globalAlpha = 1;
      /* v2: the painted skull (effects/death_skull), 0.8 of a cell wide, centred
         on the face centre like the crater, with a soft dark shadow so it reads
         over woods and villages. v1, or before the image has loaded: the emoji,
         exactly as before. */
      const skull = V2 ? v2Img('v2_death_skull') : null;
      if(skull){
        const w = CELL * 0.8, hgt = w * ((skull.naturalHeight || skull.height) / (skull.naturalWidth || skull.width));   // an ImageBitmap has only width/height
        const fy = SY(d.x,d.y)*CELL + CELL*ROAD.FACE_CY;
        ctx.shadowColor = 'rgba(0,0,0,0.55)';
        ctx.shadowBlur = CELL * 0.12;
        ctx.drawImage(skull, cx - w/2, fy - hgt/2, w, hgt);
      } else {
        ctx.textAlign='center'; ctx.textBaseline='middle';
        ctx.font = Math.floor(CELL*0.5)+'px sans-serif';
        ctx.fillText('\u{1F480}', cx, cy);
      }
      ctx.restore();
    } else if(V2){
      /* v2: the skull dissolves into gunsmoke. As it starts to fade, two clouds
         are spawned into the drifting smoke (render-gunfire.js spawnDeathSmoke);
         the skull fades over the first DEATH_SKULL_DISSOLVE_MS while they fade
         in. With reduced motion or in fast animation mode, no clouds: the skull
         just fades. */
      if(!d.smokeSpawned){ d.smokeSpawned = true; if(!FAST_ANIMATION_MODE) spawnDeathSmoke({ x: d.x, y: d.y }); }
      const k = 1 - (elapsed - DEATH_SKULL_MS) / DEATH_SKULL_DISSOLVE_MS;
      const skull = k > 0 ? v2Img('v2_death_skull') : null;
      if(skull){
        const w = CELL * 0.8, hgt = w * ((skull.naturalHeight || skull.height) / (skull.naturalWidth || skull.width));
        const fy = SY(d.x,d.y)*CELL + CELL*ROAD.FACE_CY;
        ctx.save();
        ctx.globalAlpha = k;
        ctx.shadowColor = 'rgba(0,0,0,0.55)';
        ctx.shadowBlur = CELL * 0.12;
        ctx.drawImage(skull, cx - w/2, fy - hgt/2, w, hgt);
        ctx.restore();
      }
    } else {
      // v1: the old drifting grey circles, unchanged.
      const smokeT = (elapsed - DEATH_SKULL_MS) / DEATH_SMOKE_MS; // 0..1
      const fade = 1 - smokeT;
      ctx.save();
      ctx.fillStyle = '#d8d4c8';
      [[-0.15,-0.1,0.18],[0.15,-0.15,0.15],[0,0.05,0.20]].forEach(([ox,oy,r])=>{
        ctx.globalAlpha = 0.4*fade;
        const drift = smokeT*0.25;
        ctx.beginPath(); ctx.arc(cx+ox*CELL, cy+(oy-drift)*CELL, (r+smokeT*0.15)*CELL, 0, Math.PI*2); ctx.fill();
      });
      ctx.restore();
    }
  }

  drawPromptGlow();

  // Gunfire and battlefield smoke: above the units and effects, below the UI.
  // (The 3D board has its own, in the air.)
  if(!in3D){
  drawGunfire({ ctx, CELL, toScreen, zoom: mapZoom, units: state.units.filter(u => !u.removed) });

  // vignette: a soft darkening toward the board's outer edge, so the map reads
  // as a physical object sitting on a table rather than a flat filled rectangle
  const vw = SCOLS()*CELL, vh = SROWS()*CELL;
  ctx.fillStyle = getParchmentTexturePattern();
  ctx.fillRect(0, 0, vw, vh);
  const vignette = ctx.createRadialGradient(vw/2, vh/2, Math.min(vw,vh)*0.35, vw/2, vh/2, Math.hypot(vw,vh)*0.62);
  vignette.addColorStop(0, 'rgba(0,0,0,0)');
  vignette.addColorStop(1, 'rgba(10,8,4,0.30)');
  ctx.fillStyle = vignette;
  ctx.fillRect(0, 0, vw, vh);
  }   // end of the 2D board's smoke and vignette
  if(in3D) board3d.afterDraw();

  // Kick the animation loop if it isn't already running and British Line
  // Infantry are on the board — draw() itself gets called from plenty of
  // places that aren't already inside that loop (unit selection, menu
  // toggles...), and without this the sprite sheet would only start
  // advancing once some unrelated move/fight animation happened to trigger
  // it first, sitting frozen on frame 0 until then.
  if(!animFrameHandle && state.units.some(u => !u.removed && (UNIT_TYPES[u.type].key==='INFANTRY' || UNIT_TYPES[u.type].key==='GUARD'))){
    ensureAnimationLoopRunning();
  }
}

/* =========================================================
   BATTLE INTRO ANIMATION
   Plays once at the start of a standard (non-campaign) AI-opponent match,
   right when the board first becomes visible — every grid tile drops in
   from above and bounce-settles into place, top-left to bottom-right,
   left-to-right across each row. Cannot be skipped; the caller is expected
   to hold off anything else (the orientation dice roll, in practice) until
   the onComplete callback fires.

   Implementation: rather than threading a per-cell animated offset through
   every existing terrain-drawing pass (grass, hill, road, building, woods,
   craters, road-to-building connectors...), which would mean touching a
   lot of delicate, already-working code — this renders the final board
   exactly once with the normal draw(), captures that as a snapshot, then
   animates cropped per-cell fragments of that snapshot into place. The
   live terrain-rendering pipeline itself is never touched.
========================================================= */
export function playBoardIntroAnimation(onComplete){
  /* The intro measures REAL elapsed time: 200 tiles at a 25ms stagger is about
     five seconds no matter how fast frames are served. That is the
     point when a person is watching and pure dead weight in a batch run, so the
     harness flag skips straight to the finished board. Inert in real play, where
     FAST_ANIMATION_MODE is never set. */
  if(FAST_ANIMATION_MODE || board3dOn() || (board3d && board3d.wanted)){ draw(); if(onComplete) onComplete(); return; }   // no falling tiles on the 3D board
  if(V2){
    // Start from the bare board colour while the art finishes preparing.
    ctx.clearRect(0, 0, SCOLS()*CELL, SROWS()*CELL);
    ctx.fillStyle = TERRAIN_V2_BG; ctx.fillRect(0, 0, SCOLS()*CELL, SROWS()*CELL);
    v2IntroActive = true;
    /* 30 Nov 2026: waits up to 30 s for the art (was 10, after which the
       tiles fell in with gaps on a busy line), and paints the board once more
       at the end, so a tile that landed during the fall is never left out. */
    v2Ready(30000).then(() => { try { performance.mark('fc:title tiles ready, intro starts'); } catch { /* old browser */ } introV2(() => { v2IntroActive = false; try { draw(); } catch { /* board not up */ } if(onComplete) onComplete(); }); });
    return;
  }
  draw(); // render the true final board once, to capture as the source for every tile fragment
  const snapshot = document.createElement('canvas');
  snapshot.width = canvas.width;
  snapshot.height = canvas.height;
  snapshot.getContext('2d').drawImage(canvas, 0, 0);

  const dpr = renderScale;   // the snapshot's own pixels per CSS pixel (was devicePixelRatio; the same thing at zoom 1)
  const fallDistance = window.innerHeight; // always starts fully off the top of the current viewport, whatever the phone's orientation
  // Halved on 21 Oct 2026, as introV2.
  const FALL_MS = 150, BOUNCE1_MS = 75, BOUNCE2_MS = 50, STAGGER_MS = 25;
  const DUST_MS = 100;

  const tiles = [];
  for(let y=0;y<ROWS;y++){
    for(let x=0;x<COLS;x++){
      tiles.push({ x, y, startDelay:(y*COLS+x)*STAGGER_MS, dustSpawned:false });
    }
  }
  const dustParticles = []; // {x, y, startTime}
  const startTime = performance.now();

  function tileOffset(elapsed){
    if(elapsed < 0) return { offset:-fallDistance, phase:'waiting' };
    if(elapsed < FALL_MS){
      const t = elapsed/FALL_MS;
      const eased = 1 - Math.pow(1-t, 2); // ease-out, matching the codebase's existing move-animation easing
      return { offset:-fallDistance*(1-eased), phase:'falling' };
    }
    const b1 = elapsed - FALL_MS;
    if(b1 < BOUNCE1_MS){
      const t = b1/BOUNCE1_MS;
      return { offset:-CELL*0.15*Math.sin(Math.PI*t), phase:'bounce1' };
    }
    const b2 = b1 - BOUNCE1_MS;
    if(b2 < BOUNCE2_MS){
      const t = b2/BOUNCE2_MS;
      return { offset:-CELL*0.05*Math.sin(Math.PI*t), phase:'bounce2' };
    }
    return { offset:0, phase:'settled' };
  }

  function tick(){
    const now = performance.now();
    const elapsedGlobal = now - startTime;
    ctx.clearRect(0, 0, SCOLS()*CELL, SROWS()*CELL);

    let allSettled = true;
    for(const tile of tiles){
      const localElapsed = elapsedGlobal - tile.startDelay;
      const { offset, phase } = tileOffset(localElapsed);
      if(phase!=='settled') allSettled = false;
      if(phase!=='waiting'){
        const dx = tile.x*CELL, dy = tile.y*CELL + offset;
        const sx = tile.x*CELL*dpr, sy = tile.y*CELL*dpr;
        ctx.drawImage(snapshot, sx, sy, CELL*dpr, CELL*dpr, dx, dy, CELL, CELL);
      }
      if(!tile.dustSpawned && localElapsed >= FALL_MS){
        tile.dustSpawned = true;
        dustParticles.push({ x: tile.x*CELL+CELL/2, y: (tile.y+1)*CELL, startTime: now });
      }
    }

    let dustActive = false;
    for(let i=dustParticles.length-1; i>=0; i--){
      const p = dustParticles[i];
      const age = now - p.startTime;
      if(age > DUST_MS){ dustParticles.splice(i,1); continue; }
      dustActive = true;
      const t = age/DUST_MS;
      ctx.save();
      ctx.globalAlpha = 0.30*(1-t);
      ctx.fillStyle = '#c9b98a';
      const r = CELL*0.16*(0.4+0.6*t);
      ctx.beginPath(); ctx.ellipse(p.x, p.y, r, r*0.45, 0, 0, Math.PI*2); ctx.fill();
      ctx.restore();
    }

    if(!allSettled || dustActive){
      requestAnimationFrame(tick);
    } else {
      draw(); // one final normal render, guaranteed pixel-identical to live state
      onComplete();
    }
  }
  requestAnimationFrame(tick);
}

