// Idle hints: the stationary clickable things (bus stops, landmarks) shimmer
// now and then, so people find out they can click them: pixel sparkles
// twinkle on the stop sign and shelter, or on a landmark's roof. Moving
// vehicles never shimmer.
//
// When: once about 3 s after the splash, then after 20 s without input; at
// most once a minute and 3 times a session; never again once the user has
// opened two popovers by clicking things on the map. Not while following a
// vehicle, during a flight, with a popover open or the tab hidden, nor with
// Settings -> Hinweise off, nor zoomed out further than 2.5 px/m (the home
// view is about 1.2: stops are specks there). A pass takes the things in
// view (48 px in from the edges) nearest the screen centre (at most 6), in
// random order about half a second apart, sparkling only on the points no
// house, tree or the church hides.
// With reduced motion it's a 600 ms static highlight instead (labels in
// hover yellow, landmark hover shells).
import { CanvasTexture, Group, NearestFilter, SRGBColorSpace, Sprite, SpriteMaterial, Vector3 } from "three";
import { every, invalidate, onFrame, signal } from "../core/frame.js";
import { U } from "../core/grid.js";
import { createOccluder, createPicker } from "./landmarks/pick.js";

const FIRST_MS = 3000; // first pass this long after the splash is gone
const IDLE_MS = 20e3; // later passes after this long without input...
const GAP_MS = 60e3; // ...and at most one per this
const PER_SESSION = 3;
const LEARN_OPENS = 2; // map popovers opened by clicks before hints stop for good
const MAX_ITEMS = 6; // things per pass
const MIN_PX_PER_M = 2.5; // no passes zoomed out further than this
const EDGE_PX = 48; // a thing's anchor must be this far in from the screen edges
// Things start in random order, ITEM_MS + up to ITEM_JITTER_MS apart, so
// neighbouring stops never twinkle together; a thing's own sparkles are
// SPARK_MS + up to SPARK_JITTER_MS apart. Each sparkle frame lasts FRAME_MS.
const ITEM_MS = 450, ITEM_JITTER_MS = 300;
const SPARK_MS = 120, SPARK_JITTER_MS = 120, FRAME_MS = 80;
const STILL_MS = 600; // reduced motion: static highlight
const ART_PX = 2; // screen px per sparkle pixel, at any zoom
const SPLASH_GONE = { dive: 2400, fast: 1250, reduce: 300 }; // index.html removes the splash after this
const SESSION_KEY = "ow-hints-count", LEARNED_KEY = "ow-hints-learned";
const SPARKLE = [
  [".X.", "XXX", ".X."],
  ["...X...", "...X...", "..XXX..", "XXXXXXX", "..XXX..", "...X...", "...X..."],
];

function sparkleMaterial(rows) {
  const c = document.createElement("canvas");
  c.width = rows[0].length;
  c.height = rows.length;
  const g = c.getContext("2d");
  g.fillStyle = "#fffbe8";
  rows.forEach((r, y) => [...r].forEach((ch, x) => { if (ch === "X") g.fillRect(x, y, 1, 1); }));
  const map = new CanvasTexture(c);
  map.magFilter = map.minFilter = NearestFilter;
  map.generateMipmaps = false;
  map.colorSpace = SRGBColorSpace;
  return { mat: new SpriteMaterial({ map, transparent: true, depthTest: false, depthWrite: false, fog: false }), px: c.width * ART_PX };
}

// Web storage that may be unavailable (private mode).
function read(storage, key) {
  try { return storage.getItem(key); } catch { return null; }
}
function write(storage, key, value) {
  try { storage.setItem(key, value); } catch { /* ignore */ }
}

// A copy of list in random order (Fisher-Yates).
function shuffled(list) {
  const out = [...list];
  for (let k = out.length - 1; k > 0; k--) {
    const r = Math.floor(Math.random() * (k + 1));
    [out[k], out[r]] = [out[r], out[k]];
  }
  return out;
}

/** -> { watch(pickers), run(), state() } */
export function setupHints({ meta, L, scene, nav, settings, buses, landmarks, follow }) {
  const frames = SPARKLE.map(sparkleMaterial);
  const group = new Group();
  group.renderOrder = 20;
  scene.add(group);
  let pickers = [], opens = 0;
  let firstAt = null, lastInput = performance.now(), lastPass = -Infinity, busyUntil = 0;
  const sparks = []; // { p (world), start, frame (ms), sprite }

  const learned = () => read(localStorage, LEARNED_KEY) === "1";
  const count = () => Number(read(sessionStorage, SESSION_KEY)) || 0;
  const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const blocked = () => document.hidden || nav.flying || nav.following || (follow && follow.state().mode !== "idle")
    || pickers.some((p) => p.current?.()) || performance.now() < busyUntil;

  const input = () => { lastInput = performance.now(); };
  for (const type of ["pointerdown", "pointermove", "wheel", "keydown", "touchstart"]) addEventListener(type, input, { capture: true, passive: true, signal });
  addEventListener("ow:ready", (e) => { firstAt = performance.now() + (SPLASH_GONE[e.detail?.mode] ?? 2400) + FIRST_MS; }, { once: true, signal });

  // Screen position (CSS px) of world point p, or null off screen (or
  // within margin px of its edges).
  const v = new Vector3();
  function screen(p, margin = 0) {
    v.copy(p).project(nav.cam);
    if (Math.abs(v.z) > 1) return null;
    const x = ((v.x + 1) / 2) * innerWidth, y = ((1 - v.y) / 2) * innerHeight;
    if (x < margin || y < margin || x > innerWidth - margin || y > innerHeight - margin) return null;
    return [x, y];
  }

  // Made on the first pass, not at load.
  let occluder = null;
  const occluded = (p) => (occluder ??= createOccluder(createPicker(L, meta.models || []), nav.cam))(p);

  // The things in view, nearest the screen centre first.
  function gather() {
    const shown = (el) => el?.classList.contains("on") && el.offsetParent !== null;
    const all = [
      ...(buses?.hintTargets() || []),
      ...(landmarks?.hintTargets() || []),
    ];
    const out = [];
    for (const x of all) {
      const at = screen(x.anchor, EDGE_PX);
      const labels = x.labels.filter(shown);
      const sparkles = x.sparkles.filter((p) => screen(p) && !occluded(p));
      // Labels only light up with reduced motion; otherwise it's sparkles or nothing.
      if (!at || !(sparkles.length || (reduced() && labels.length))) continue;
      out.push({ ...x, labels, sparkles, d: Math.hypot(at[0] - innerWidth / 2, at[1] - innerHeight / 2) });
    }
    return out.sort((a, b) => a.d - b.d).slice(0, MAX_ITEMS);
  }

  /** One pass, slow times slower (?debug screenshots); -> how many things shimmered. */
  function run(slow = 1) {
    const items = gather();
    if (!items.length) return 0;
    const t0 = performance.now();
    if (reduced()) {
      for (const x of items) { for (const el of x.labels) el.classList.add("hint-hl"); x.flash?.(true); }
      setTimeout(() => { for (const x of items) { for (const el of x.labels) el.classList.remove("hint-hl"); x.flash?.(false); } }, STILL_MS * slow);
      busyUntil = t0 + STILL_MS * slow;
      return items.length;
    }
    const gap = (base, jitter) => (base + Math.random() * jitter) * slow;
    let at = t0, last = t0;
    for (const x of shuffled(items)) {
      let start = at;
      for (const p of x.sparkles) {
        sparks.push({ p, start, frame: FRAME_MS * slow, sprite: null });
        last = Math.max(last, start);
        start += gap(SPARK_MS, SPARK_JITTER_MS);
      }
      at += gap(ITEM_MS, ITEM_JITTER_MS);
    }
    busyUntil = last + 3 * FRAME_MS * slow;
    invalidate();
    return items.length;
  }

  // Due? Checked twice a second; zoomed out, or a pass that found nothing in
  // view, waits for the next quiet spell.
  every(500, () => {
    const now = performance.now();
    if (firstAt == null || now < firstAt || !settings.values.hints || learned() || count() >= PER_SESSION) return;
    const first = lastPass === -Infinity && now - firstAt < IDLE_MS;
    if (!first && (now - lastInput < IDLE_MS || now - lastPass < GAP_MS)) return;
    if (blocked()) return;
    if (nav.pxPerUnit() * U < MIN_PX_PER_M || !run()) { lastInput = now; return; }
    lastPass = now;
    write(sessionStorage, SESSION_KEY, String(count() + 1));
  });

  // Sparkles: 3x3, 7x7, 3x3 frames, then gone; centred on whole CSS pixels.
  onFrame(() => {
    if (!sparks.length) return;
    const ppu = nav.pxPerUnit();
    for (let k = sparks.length - 1; k >= 0; k--) {
      const s = sparks[k], f = Math.floor((performance.now() - s.start) / s.frame);
      if (f >= 3) { if (s.sprite) group.remove(s.sprite); sparks.splice(k, 1); continue; }
      if (f < 0) continue;
      if (!s.sprite) { s.sprite = new Sprite(frames[0].mat); s.sprite.renderOrder = 20; s.sprite.frustumCulled = false; group.add(s.sprite); }
      const fr = frames[f === 1 ? 1 : 0];
      s.sprite.material = fr.mat;
      v.copy(s.p).project(nav.cam);
      const x = Math.round(((v.x + 1) / 2) * innerWidth), y = Math.round(((1 - v.y) / 2) * innerHeight);
      s.sprite.position.set((x / innerWidth) * 2 - 1, 1 - (y / innerHeight) * 2, v.z).unproject(nav.cam);
      s.sprite.scale.set(fr.px / ppu, fr.px / ppu, 1);
    }
    invalidate(); // one more frame after the last one goes, to clear it
  });

  return {
    /** The map pickers (clicks.js): returned wrapped, so clicks that open a
     *  popover count towards learning; kept to see whether one is open. */
    watch(list) {
      pickers = list.filter(Boolean);
      return pickers.map((p) => ({
        ...p,
        open: (hit, at) => {
          p.open(hit, at);
          if (++opens >= LEARN_OPENS) write(localStorage, LEARNED_KEY, "1");
        },
      }));
    },
    /** A pass now, whatever the limits (?debug; slow: time factor); -> things shimmered. */
    run,
    state: () => ({ enabled: settings.values.hints, learned: learned(), count: count(), opens, firstAt, lastPass, idle: performance.now() - lastInput, blocked: blocked(), sparks: sparks.length }),
  };
}
