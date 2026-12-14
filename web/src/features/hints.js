// Idle hints: the stationary clickable things (bus stops, landmarks) shimmer
// now and then, so people find out they can click them. A light band sweeps
// across their labels and pixel sparkles twinkle on the stop sign and
// shelter, or on a landmark's roof. Moving vehicles never shimmer.
//
// When: once about 3 s after the splash, then after 20 s without input; at
// most once a minute and 3 times a session; never again once the user has
// opened two popovers by clicking things on the map. Not while following a
// vehicle, during a flight, with a popover open or the tab hidden, nor with
// Settings -> Hinweise off. A pass takes the things in view nearest the
// screen centre (at most 6), 120 ms apart. With reduced motion it's a 600 ms
// static highlight instead (labels in hover yellow, landmark hover shells).
import { CanvasTexture, Group, NearestFilter, SRGBColorSpace, Sprite, SpriteMaterial, Vector3 } from "three";
import { every, invalidate, onFrame, signal } from "../core/frame.js";

const FIRST_MS = 3000; // first pass this long after the splash is gone
const IDLE_MS = 20e3; // later passes after this long without input...
const GAP_MS = 60e3; // ...and at most one per this
const PER_SESSION = 3;
const LEARN_OPENS = 2; // map popovers opened by clicks before hints stop for good
const MAX_ITEMS = 6, ITEM_MS = 120; // things per pass, stagger
const SPARK_MS = 160, FRAME_MS = 80; // sparkles per thing are this far apart; each frame lasts this
const SWEEP_MS = 700, SWEEP_BAND = 7, SWEEP_STEP = 4; // label band: duration, width (3 + 2 + 2 px), step (px)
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

/** -> { watch(pickers), run(), state() } */
export function setupHints({ scene, nav, settings, buses, landmarks, follow }) {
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

  // Screen position (CSS px) of world point p, or null off screen.
  const v = new Vector3();
  function screen(p) {
    v.copy(p).project(nav.cam);
    if (Math.abs(v.x) > 1 || Math.abs(v.y) > 1 || Math.abs(v.z) > 1) return null;
    return [((v.x + 1) / 2) * innerWidth, ((1 - v.y) / 2) * innerHeight];
  }

  // The things in view, nearest the screen centre first.
  function gather() {
    const shown = (el) => el?.classList.contains("on") && el.offsetParent !== null;
    const all = [
      ...(buses?.hintTargets() || []),
      ...(landmarks?.hintTargets() || []),
    ];
    const out = [];
    for (const x of all) {
      const at = screen(x.anchor);
      const labels = x.labels.filter(shown);
      const sparkles = x.sparkles.filter((p) => screen(p));
      if (!at || (!labels.length && !sparkles.length)) continue;
      out.push({ ...x, labels, sparkles, d: Math.hypot(at[0] - innerWidth / 2, at[1] - innerHeight / 2) });
    }
    return out.sort((a, b) => a.d - b.d).slice(0, MAX_ITEMS);
  }

  function sweep(el, slow) {
    const w = el.firstChild.clientWidth, n = Math.ceil((w + SWEEP_BAND) / SWEEP_STEP);
    el.style.setProperty("--sweep-n", n);
    el.style.setProperty("--sweep-to", `${n * SWEEP_STEP - SWEEP_BAND}px`);
    el.style.setProperty("--sweep-ms", `${SWEEP_MS * slow}ms`);
    el.classList.remove("hint-sweep");
    void el.offsetWidth; // restart the animation
    el.classList.add("hint-sweep");
    setTimeout(() => el.classList.remove("hint-sweep"), SWEEP_MS * slow + 50);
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
    items.forEach((x, k) => {
      const at = t0 + k * ITEM_MS * slow;
      if (x.labels.length) setTimeout(() => x.labels.forEach((el) => sweep(el, slow)), k * ITEM_MS * slow);
      x.sparkles.forEach((p, q) => sparks.push({ p, start: at + q * SPARK_MS * slow, frame: FRAME_MS * slow, sprite: null }));
    });
    busyUntil = t0 + ((items.length - 1) * ITEM_MS + Math.max(SWEEP_MS, 2 * SPARK_MS + 3 * FRAME_MS)) * slow;
    invalidate();
    return items.length;
  }

  // Due? Checked twice a second; a pass that found nothing in view waits for
  // the next quiet spell.
  every(500, () => {
    const now = performance.now();
    if (firstAt == null || now < firstAt || !settings.values.hints || learned() || count() >= PER_SESSION) return;
    const first = lastPass === -Infinity && now - firstAt < IDLE_MS;
    if (!first && (now - lastInput < IDLE_MS || now - lastPass < GAP_MS)) return;
    if (blocked()) return;
    if (!run()) { lastInput = now; return; }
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
