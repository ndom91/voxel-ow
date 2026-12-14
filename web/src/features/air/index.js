// Planes overhead: real aircraft near the village, shown as slow stylised
// passes. Every 30 s (live clock, setting on, tab visible) the viewer asks
// our Worker (/api/air/positions, worker/index.js) for the aircraft within
// ~30 km. Each one whose track will pass within 3 km of the centre gets one
// pass along its real heading, offset to its real cross-track position
// (compressed: 3 km -> 650 m), timed so the pass is mid-scene when the
// real aircraft is abeam the village. The pass flies at a compressed height
// (120 m + 60 m * log2(1 + km), 120..320 m) and crosses the scene in
// 35-45 s instead of the real 7-15 s. At most two fly at once; the rest
// wait their turn (up to 2 min, then they're dropped).
//
// A click (planes come first: planes -> vehicles -> stops -> landmarks)
// opens the popover with the live data, the route and type from adsbdb and
// a photo from airport-data.com, all through the Worker and cached a day
// (cache.js). Frames are only requested while a plane is on screen.
// ?debug: window.owAir (inject(), state(), pick(), open()).
import { Raycaster, Vector2, Vector3 } from "three";
import { claimClick } from "../../core/clicks.js";
import { on } from "../../core/events.js";
import { every, invalidate, onFrame, signal } from "../../core/frame.js";
import { N, RES, U, heightAt, inGrid, toWorld } from "../../core/grid.js";
import { clamp } from "../../core/util.js";
import { canvasTexture, drawCanvas, drawPill, labelSprite, textWidth } from "../../render/sprites.js";
import { onEscape } from "../../ui/keys.js";
import { toCell } from "../buses/route.js";
import { cached, peek, put } from "./cache.js";
import { airlineColor } from "./data.js";
import { MAX_PLANES, SPAN_M, createPlaneMeshes } from "./model.js";
import { createPlanePopover, flightNo } from "./popover.js";

const POLL_MS = 30e3;
const MAX_VISIBLE = 2;
const NEAR_M = 3000; // real cross-track distance that earns a pass
const OFFSET_M = 650; // ... drawn at most this far from the centre
const HALF_PATH_M = 1250; // a pass starts and ends this far from its midpoint (outside the 1.6 km square)
const QUEUE_WAIT_MS = 120e3;
const LOOKAHEAD_S = 150; // schedule once the real aircraft is this close to abeam
const MIN_PX_PER_M = 0.75; // planes hidden when zoomed out further
const CONTRAIL_FT = 7600 / 0.3048; // above FL250
const TRAIL_S = 6; // contrail length in seconds of flight
const TRAIL_STEP_M = 4;
const CLICK_PX = { mouse: 5, pen: 8, touch: 12 };
const PICK_MIN_PX = 13; // pick sphere radius on screen at least (26 px across)

const kt = (v) => v * 0.514444; // knots -> m/s
const heightM = (ft) => clamp(120 + 60 * Math.log2(1 + Math.max(0, ft) * 0.0003048), 120, 320);
const getJSON = async (url) => {
  const r = await fetch(url, { credentials: "omit" });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
};

/** Pill with the flight number, in the bus pills' style (hover only). */
function flightPill(text) {
  const fs = 26, pad = 10, font = `800 ${fs}px system-ui, sans-serif`;
  const bh = fs + pad * 2, w = Math.ceil(textWidth(font, text)) + pad * 2 + 8, h = bh + 12;
  const c = drawCanvas(w, h, (g) => {
    drawPill(g, w, h, bh, { fill: "rgba(255,255,255,0.92)", tail: 7 });
    g.textBaseline = "middle";
    g.font = font; g.fillStyle = "#1f232a"; g.fillText(text, 4 + pad, bh / 2 + 1);
  });
  return labelSprite(canvasTexture(c), w, h, "air", 12);
}

export function setupAir({ scene, geo, clock, settings, lighting, nav, renderer }) {
  if (!geo) return null;
  const canvas = renderer.domElement;
  const meshes = createPlaneMeshes(U);
  meshes.group.visible = false;
  scene.add(meshes.group);
  const groundY = heightAt(N / 2, N / 2);
  const web = /^https?:$/.test(location.protocol); // the file:// preview has no API

  const live = new Map(); // hex -> latest record (Worker's trimmed form)
  const seen = new Map(); // hex -> pass time when it got its pass (one per hex, 30 min)
  let queue = []; // passes waiting for a slot
  let active = []; // passes flying
  let lastPoll = -Infinity, polling = false, polls = 0, lastError = null, stale = false;

  // Pass time: performance.now(), minus any time paused (owAir.pause, for screenshots).
  let pausedAt = null, pausedFor = 0;
  const clockMs = () => (pausedAt ?? performance.now()) - pausedFor;
  const enabled = () => Boolean(settings.values.planes);
  const canPoll = () => web && enabled() && clock.live && document.visibilityState === "visible";

  // ---- metadata (24 h cache). Never fetched while the setting is off.
  function loadMeta(pl) {
    if (!enabled()) return;
    const cs = pl.callsign;
    if (cs && /^[A-Z0-9]{2,8}$/.test(cs)) {
      cached(`cs:${cs}`, () => getJSON(`/api/air/callsign/${cs}`))
        .then((v) => { pl.route = v; changed(pl); }, () => { pl.route = { known: false }; changed(pl); });
    } else pl.route = { known: false };
    cached(`ac:${pl.hex}`, () => getJSON(`/api/air/aircraft/${pl.hex}`))
      .then((v) => { pl.ac = v; changed(pl); }, () => { pl.ac = { known: false }; changed(pl); });
  }
  function loadPhoto(pl) {
    if (!enabled() || pl.photo !== undefined) return;
    pl.photo = null;
    cached(`ph:${pl.hex}`, () => getJSON(`/api/air/photo/${pl.hex}`))
      .then((v) => { pl.photo = v; changed(pl); }, () => { pl.photo = { known: false }; changed(pl); });
  }
  function changed(pl) {
    const p = [...active, ...queue].find((x) => x.pl === pl);
    if (p) p.color = airlineColor(pl.route?.airline?.icao || pl.callsign);
    if (pop.open === pl) pop.refresh();
  }

  // ---- scheduling
  // Real track -> grid direction, cross-track and along-track metres from the centre.
  function geometry(a) {
    const [pi, pj] = toCell(geo, a.lat, a.lon);
    const r = (a.track * Math.PI) / 180, step = 0.01;
    const [qi, qj] = toCell(geo, a.lat + Math.cos(r) * step, a.lon + (Math.sin(r) * step) / Math.cos((a.lat * Math.PI) / 180));
    let di = qi - pi, dj = qj - pj;
    const l = Math.hypot(di, dj) || 1;
    di /= l; dj /= l;
    const ri = (pi - N / 2) * RES, rj = (pj - N / 2) * RES;
    return { di, dj, along: ri * di + rj * dj, cross: rj * di - ri * dj };
  }
  function consider(a, now, force) {
    if (seen.has(a.hex) || a.gs == null || a.gs < 60) return false;
    const g = geometry(a);
    if (Math.abs(g.cross) > NEAR_M || g.along > HALF_PATH_M) return false;
    const eta = -g.along / kt(a.gs); // s until abeam
    if (!force && eta > LOOKAHEAD_S) return false;
    const crossS = clamp(40 * Math.sqrt(450 / a.gs), 35, 45); // s to cross the 1.6 km scene
    const v = 1600 / crossS; // visual m/s
    const offset = clamp(g.cross * (OFFSET_M / NEAR_M), -OFFSET_M, OFFSET_M) / RES; // cells
    const mid = [N / 2 - g.dj * offset, N / 2 + g.di * offset];
    const half = HALF_PATH_M / RES;
    const want = force ? now : now + Math.max(0, eta - HALF_PATH_M / v) * 1000;
    const pl = { hex: a.hex, callsign: a.flight || null, live: a, route: undefined, ac: undefined, photo: undefined, gone: false, anchor: null };
    const pass = {
      hex: a.hex, pl, want, forced: force, slot: -1, start: 0, dur: ((2 * HALF_PATH_M) / v) * 1000,
      from: [mid[0] - g.di * half, mid[1] - g.dj * half], dir: [g.di, g.dj], len: 2 * half,
      y: groundY + heightM(a.alt) * U, contrail: a.alt > CONTRAIL_FT, color: airlineColor(a.flight),
      yaw: Math.atan2(g.dj, g.di), pos: new Vector3(), s: 0, onScreen: false, left: false,
    };
    seen.set(a.hex, now);
    queue.push(pass);
    queue.sort((x, y) => x.want - y.want);
    loadMeta(pl);
    return true;
  }
  function ingest(list, force = false) {
    const now = clockMs();
    for (const [hex, t] of seen) if (now - t > 30 * 60e3) seen.delete(hex);
    const added = [];
    for (const a of list || []) {
      if (!a?.hex || a.lat == null || a.lon == null || a.track == null) continue;
      live.set(a.hex, a);
      const p = [...active, ...queue].find((x) => x.hex === a.hex);
      if (p) { p.pl.live = a; if (pop.open === p.pl) pop.refresh(); }
      else if (consider(a, now, force)) added.push(a.hex);
    }
    return added;
  }

  async function poll() {
    if (polling || !canPoll()) return;
    polling = true;
    lastPoll = performance.now();
    try {
      const d = await getJSON("/api/air/positions");
      polls++;
      stale = Boolean(d.stale);
      lastError = null;
      if (canPoll()) ingest(d.ac);
    } catch (e) {
      lastError = String(e?.message || e);
    } finally { polling = false; }
  }
  every(5e3, () => { if (canPoll() && performance.now() - lastPoll >= POLL_MS) poll(); });
  document.addEventListener("visibilitychange", () => { if (canPoll() && performance.now() - lastPoll >= POLL_MS) poll(); }, { signal });

  // Setting off or a custom clock: every pass goes (injected test passes
  // stay on a custom clock).
  function clear(keepForced) {
    queue = queue.filter((p) => keepForced && p.forced);
    const keep = active.filter((p) => keepForced && p.forced);
    for (const p of active) if (!keep.includes(p) && pop.open === p.pl) pop.hide(false);
    active = keep;
    if (!active.length) { meshes.hide(); setHover(null); invalidate(); }
  }
  on("settings", (s) => { if (!s.planes) clear(false); else if (canPoll()) poll(); });
  on("clock", () => { if (!clock.live) clear(true); else if (canPoll() && performance.now() - lastPoll >= POLL_MS) poll(); });

  // ---- hover pill and picking
  const pills = new Map(); // text -> sprite
  let hover = null, pill = null;
  function setHover(p) {
    if (p === hover) return;
    hover = p;
    if (pill) { pill.visible = false; pill = null; }
    if (p) {
      const text = flightNo(p.pl);
      if (!pills.has(text)) { const s = flightPill(text); s.visible = false; scene.add(s); pills.set(text, s); }
      pill = pills.get(text);
    }
    canvas.style.cursor = p ? "pointer" : "";
    invalidate();
  }

  const rc = new Raycaster(), ndc = new Vector2(), tmp = new Vector3();
  const drawn = () => nav.pxPerUnit() * U >= MIN_PX_PER_M;
  /** The plane under client pixel (x, y): a ray against each plane's
   *  bounding sphere, enlarged to at least PICK_MIN_PX on screen; the
   *  nearest along the ray wins. -> { pass, hex } or null. */
  function pickPlane(x, y) {
    if (!active.length || !drawn()) return null;
    const r = canvas.getBoundingClientRect();
    ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    nav.cam.updateMatrixWorld();
    rc.setFromCamera(ndc, nav.cam);
    const rad = Math.max((SPAN_M / 2) * U, PICK_MIN_PX / nav.pxPerUnit());
    let best = null, bd = Infinity;
    for (const p of active) {
      if (p.s <= 0) continue;
      if (rc.ray.distanceSqToPoint(p.pos) > rad * rad) continue;
      const d = tmp.copy(p.pos).sub(rc.ray.origin).dot(rc.ray.direction);
      if (d < bd) { bd = d; best = p; }
    }
    return best && { pass: best, hex: best.hex };
  }

  // ---- popover
  const pop = createPlanePopover(nav.cam, invalidate);
  let fadeTimer = 0;
  function open(p, how) {
    clearTimeout(fadeTimer);
    pop.el.classList.remove("ap-fading");
    p.pl.anchor ??= anchorOf(p);
    loadPhoto(p.pl);
    pop.show(p.pl, how);
  }
  // Above the plane; mask: a square the size of its span, so the popover
  // clears the plane when it sits beside it (landmarks/popover.js halfWidth).
  const SPAN = SPAN_M * U;
  const anchorOf = (p) => {
    const x = p.pos.x + N / 2, y = N / 2 - p.pos.z;
    return { x, y, z: p.pos.y + 3 * U, mask: { i: x - SPAN / 2, j: y - SPAN / 2, w: SPAN, h: SPAN } };
  };
  // Out of the scene with the popover open: say so, fade, close.
  function goneFrom(p) {
    if (pop.open !== p.pl || p.pl.gone) return;
    p.pl.gone = true;
    // Shown where the plane was last on screen, so the note can be read.
    if (p.lastSeen) p.pl.anchor = p.lastSeen;
    pop.refresh();
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => {
      pop.el.classList.add("ap-fading");
      fadeTimer = setTimeout(() => { if (pop.open === p.pl) pop.hide(false); pop.el.classList.remove("ap-fading"); }, 1600);
    }, 1800);
  }
  onEscape(() => { if (!pop.open) return false; pop.hide(true); return true; }, 0);

  // Presses on the window (capture), registered before the other features'
  // so a plane hit can claim the click first; the same click rules as the
  // landmarks (trusted only, under 5/12 px of movement, under 700 ms).
  const down = new Map();
  let multi = false, ptr = null;
  const opts = { capture: true, signal };
  addEventListener("pointerdown", (e) => {
    if (!e.isTrusted || pop.contains(e.target)) return;
    down.set(e.pointerId, { x: e.clientX, y: e.clientY, t: performance.now(), moved: false, onMap: e.target === canvas, button: e.button, open: pop.open });
    if (down.size > 1) multi = true;
  }, opts);
  addEventListener("pointermove", (e) => {
    const p = down.get(e.pointerId);
    if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > (CLICK_PX[e.pointerType] ?? 6)) p.moved = true;
  }, opts);
  const lift = (e) => {
    const p = down.get(e.pointerId);
    down.delete(e.pointerId);
    const wasMulti = multi;
    if (!down.size) multi = false;
    if (!p || e.type === "pointercancel" || p.moved || wasMulti || performance.now() - p.t > 700) return;
    if (!p.onMap) { if (pop.open && pop.open === p.open && !pop.contains(e.target)) pop.hide(false); return; }
    if (p.button > 0) return;
    const hit = pickPlane(e.clientX, e.clientY);
    if (!hit) { pop.hide(false); return; }
    claimClick(e);
    // Bus stops open theirs in a timeout of the same click (buses/index.js);
    // opening after it keeps the plane on top until the pickers share one list.
    const at = [e.clientX, e.clientY];
    setTimeout(() => setTimeout(() => { if (active.includes(hit.pass)) open(hit.pass, { at }); }, 0), 0);
  };
  addEventListener("pointerup", lift, opts);
  addEventListener("pointercancel", lift, opts);
  canvas.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse" && !e.buttons) ptr = [e.clientX, e.clientY]; }, { signal });
  canvas.addEventListener("pointerleave", () => { ptr = null; setHover(null); }, { signal });

  // ---- per frame: start queued passes, move planes, trails, lights.
  // Nothing at all while no pass is queued or flying.
  onFrame((t) => {
    if (!active.length && !queue.length) { if (pop.open) pop.place(); return; }
    const now = clockMs();
    queue = queue.filter((p) => now - p.want < QUEUE_WAIT_MS);
    while (active.length < MAX_VISIBLE && queue.length && queue[0].want <= now) {
      const p = queue.shift();
      const used = new Set(active.map((x) => x.slot));
      p.slot = [...Array(MAX_PLANES).keys()].find((k) => !used.has(k));
      p.start = now;
      active.push(p);
    }
    if (!active.length) { if (pop.open) pop.place(); return; }
    const ppu = nav.pxPerUnit(), show = drawn();
    const night = lighting.night, strobe = (t / 1000) % 1 < 0.12 ? 1 : 0;
    let anyOnScreen = false, ended = false;
    const wasShown = meshes.group.visible;
    meshes.begin();
    for (const p of active) {
      const f = (now - p.start) / p.dur;
      if (f >= 1) { ended = true; continue; }
      p.s = f * p.len;
      const i = p.from[0] + p.dir[0] * p.s, j = p.from[1] + p.dir[1] * p.s;
      toWorld(i, j, p.y, p.pos);
      // In and out of the scene over 2 s (it starts and ends outside the square).
      const edge = Math.min(now - p.start, p.start + p.dur - now) / 2000;
      const scale = clamp(edge, 0, 1);
      if (p.pl.anchor || pop.open === p.pl) p.pl.anchor = p.pl.gone ? p.pl.anchor : anchorOf(p);
      const inside = inGrid(i, j);
      if (inside) p.entered = true;
      if (p.entered && !inside && !p.left) { p.left = true; goneFrom(p); }
      tmp.copy(p.pos).project(nav.cam);
      p.onScreen = Math.abs(tmp.x) < 1.2 && Math.abs(tmp.y) < 1.2;
      if (Math.abs(tmp.x) < 0.95 && Math.abs(tmp.y) < 0.95 && pop.open === p.pl && !p.pl.gone) p.lastSeen = p.pl.anchor;
      if (!show) continue;
      anyOnScreen ||= p.onScreen;
      meshes.plane(p.slot, { x: p.pos.x, y: p.pos.y, z: p.pos.z, yaw: p.yaw, scale, color: p.color, lights: { night, strobe, px: 1 / ppu } });
      if (p.contrail) meshes.trail(trailPoints(p, scale), p.yaw, (TRAIL_STEP_M / RES) * 1.02);
    }
    meshes.end();
    if (ended) {
      for (const p of active) if ((now - p.start) / p.dur >= 1) { goneFrom(p); if (hover === p) setHover(null); }
      active = active.filter((p) => (now - p.start) / p.dur < 1);
      if (!active.length) meshes.hide();
      invalidate();
    }
    // Hover: pick every frame while a plane moves on screen (cheap: a few spheres).
    if (show && ptr && !down.size) setHover(pickPlane(ptr[0], ptr[1])?.pass || null);
    else if (hover && !show) setHover(null);
    if (pill && hover) {
      pill.visible = show;
      pill.position.set(hover.pos.x, hover.pos.y + 7 * U, hover.pos.z);
      pill.scale.set(pill.userData.px[0] / ppu, pill.userData.px[1] / ppu, 1);
    }
    if (anyOnScreen || ended || meshes.group.visible !== wasShown) invalidate();
    if (pop.open) pop.place();
  });

  // Contrail voxels: two trails from the engines, on fixed steps along the
  // path (so they don't slide), shrinking towards the end.
  const fw = new Vector3(), right = new Vector3();
  function trailPoints(p, scale) {
    const step = TRAIL_STEP_M / RES, v = p.len / (p.dur / 1000); // cells per second
    const len = TRAIL_S * v, behind = 18 / RES; // starts a little behind the tail
    fw.set(Math.cos(p.yaw), 0, -Math.sin(p.yaw));
    right.set(Math.sin(p.yaw), 0, Math.cos(p.yaw));
    const pts = [];
    const lat = 4.5 * U * scale, y = p.pos.y - 3 * U * scale;
    for (let sk = Math.floor((p.s - behind) / step) * step; sk >= 0 && p.s - sk <= len; sk -= step) {
      const k = 1 - (p.s - sk) / len;
      const size = (0.3 + 0.8 * Math.sqrt(k)) * Math.min(1, scale + 0.2); // metres, thinning towards the end
      const back = p.s - sk;
      for (const side of [-1, 1]) {
        pts.push([p.pos.x - fw.x * back + right.x * lat * side, y, p.pos.z - fw.z * back + right.z * lat * side, size]);
      }
    }
    return pts;
  }

  const api = {
    /** Plane under client pixel (x, y) -> { pass, hex } | null (the click order's first picker). */
    pickPlane,
    get visible() { return active.length > 0; },
  };

  if (new URLSearchParams(location.search).has("debug")) {
    window.owAir = {
      /** Fake traffic, no network: state = { ac: [records like /api/air/positions],
       *  meta: { [hex]: { route, ac, photo } } }. Passes start at once (queued
       *  past two) and also fly on a custom clock; the setting must be on.
       *  -> hexes that got a pass. */
      inject(state = {}) {
        for (const [hex, m] of Object.entries(state.meta || {})) {
          const a = (state.ac || []).find((x) => x.hex === hex);
          if (m.route && a?.flight) put(`cs:${a.flight}`, m.route);
          if (m.ac) put(`ac:${hex}`, m.ac);
          if (m.photo) put(`ph:${hex}`, m.photo);
        }
        if (state.reset) { seen.clear(); clear(false); }
        if (!enabled()) return [];
        const added = ingest(state.ac, true);
        invalidate();
        return added;
      },
      state: () => ({
        polls, lastError, stale, polling,
        live: live.size,
        queue: queue.map((p) => ({ hex: p.hex, inMs: Math.round(p.want - clockMs()) })),
        active: active.map((p) => {
          tmp.copy(p.pos).project(nav.cam);
          return { hex: p.hex, flight: flightNo(p.pl), f: (clockMs() - p.start) / p.dur, contrail: p.contrail, pos: p.pos.toArray(), screen: [((tmp.x + 1) / 2) * innerWidth, ((1 - tmp.y) / 2) * innerHeight], onScreen: p.onScreen };
        }),
        open: pop.open?.hex ?? null,
      }),
      pick: (x, y) => pickPlane(x, y)?.hex ?? null,
      open: (hex) => { const p = active.find((x) => x.hex === hex); if (p) open(p); return Boolean(p); },
      peek,
      /** Freeze or resume the passes (screenshots). */
      pause(on = true) {
        if (on && pausedAt == null) pausedAt = performance.now();
        else if (!on && pausedAt != null) { pausedFor += performance.now() - pausedAt; pausedAt = null; }
        invalidate();
      },
      poll: () => { lastPoll = -Infinity; return poll(); },
    };
  }
  return api;
}
