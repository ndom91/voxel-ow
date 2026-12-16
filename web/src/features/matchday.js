// Home games at the Sportplatz an der Römerhalle (meta.pitch, meta.fixtures):
// a split-flap board behind the far goal with the next match, and
// floodlights that come on around kickoff (or as the setting forces).
import { AdditiveBlending, BoxGeometry, Group, Mesh, MeshBasicMaterial, MeshLambertMaterial, Object3D, PlaneGeometry, SpotLight, Sprite, SpriteMaterial, Vector3 } from "three";
import { TZ } from "../core/clock.js";
import { emit, on } from "../core/events.js";
import { every, invalidate, onFrame } from "../core/frame.js";
import { N, U, inGrid, toWorld } from "../core/grid.js";
import { RAD, smooth } from "../core/util.js";
import { glowTexture } from "../render/sprites.js";
import { FlapBoard } from "./flapboard.js";

// Floodlights come on 45 min before kickoff and stay on until ~2h15 after.
const LIGHTS_BEFORE = 45 * 60e3, LIGHTS_AFTER = 135 * 60e3;

/** { live, nextHome, nextAway } at Date now; matches get .at (Date) and .isHome. */
export function matchState(fixtures, now) {
  const team = fixtures?.team;
  const ms = (fixtures?.matches || []).map((m) => ({ ...m, at: new Date(m.kickoff), isHome: m.home === team }));
  ms.sort((a, b) => a.at - b.at);
  const live = ms.find((m) => m.isHome && now >= m.at - LIGHTS_BEFORE && now <= +m.at + LIGHTS_AFTER);
  const upcoming = ms.filter((m) => +m.at + LIGHTS_AFTER > now);
  const nextHome = live || upcoming.find((m) => m.isHome);
  const nextAway = upcoming.find((m) => !m.isHome && (!nextHome || m.at < nextHome.at));
  return { live, nextHome, nextAway };
}

function fmtKickoff(d) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("de-DE", { weekday: "short", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: TZ }).formatToParts(d).map((x) => [x.type, x.value]));
  return { day: p.weekday.replace(".", "").toUpperCase(), date: `${p.day}.${p.month}.`, time: `${p.hour}:${p.minute}` };
}

// The board stays German, like the real ones.
function boardLines({ live, nextHome, nextAway }, team, now) {
  const short = (name) => (name === team ? "SG OBER-WÖLLSTADT" : name.toUpperCase());
  if (!nextHome && !nextAway) return ["SAISONPAUSE", "", "SG OBER-WÖLLSTADT", "", ""];
  if (!nextHome) {
    const k = fmtKickoff(nextAway.at);
    return ["NÄCHSTES SPIEL", `${k.day} ${k.date} ${k.time}`, "AUSWÄRTS BEI", short(nextAway.home), ""];
  }
  const k = fmtKickoff(nextHome.at);
  const title = live ? (now >= nextHome.at ? "LIVE  HEIMSPIEL" : "HEUTE  HEIMSPIEL") : "NÄCHSTES HEIMSPIEL";
  const comp = nextHome.competition === "Kreisliga A" ? "KL A" : "FS";
  const foot = nextAway ? `AUSWÄRTS ${fmtKickoff(nextAway.at).date} ${fmtKickoff(nextAway.at).time}` : nextHome.competition;
  return [title, `${k.day} ${k.date} ${k.time}  ${comp}`, short(nextHome.home), `- ${short(nextHome.away)}`, foot];
}

// Stadium screen behind the far goal: the end line whose outward normal
// points away from the default camera (south-east, az 35°), facing back
// over the pitch so it reads from the default view.
function boardRig(pitch, board, L) {
  const ca = Math.cos(pitch.angle), sa = Math.sin(pitch.angle);
  const camDir = [Math.sin(35 * RAD), -Math.cos(35 * RAD)]; // grid coords, y = north
  const [nx, ny] = ca * camDir[0] + sa * camDir[1] < 0 ? [ca, sa] : [-ca, -sa];
  const off = pitch.L / 2 + 6 * U;
  const bx = pitch.x + nx * off, by = pitch.y + ny * off;
  const bi = Math.round(bx), bj = Math.round(by);
  const gz = inGrid(bi, bj) ? L.terr[bj * N + bi] : pitch.z;
  const W = 30 * U, H = (W * board.canvas.height) / board.canvas.width, post = 4 * U, th = 0.8 * U, sink = 2 * U;
  const rig = new Group();
  toWorld(bx, by, gz, rig.position);
  rig.rotation.y = Math.atan2(-nx, ny); // local +Z faces the pitch centre
  const frameMat = new MeshLambertMaterial({ color: 0x24272d });
  const frame = new Mesh(new BoxGeometry(W + 2 * th, H + 2 * th, th), frameMat);
  frame.position.y = post + H / 2;
  // Unlit, so the sun never darkens it.
  const face = new Mesh(new PlaneGeometry(W, H), new MeshBasicMaterial({ map: board.texture, toneMapped: false }));
  face.position.set(0, post + H / 2, th / 2 + 0.02 * U);
  for (const px of [-0.38 * W, 0, 0.38 * W]) {
    // Sunk into the ground a little so slopes don't leave them floating.
    const p = new Mesh(new BoxGeometry(1.2 * U, post + sink, 1.2 * U), frameMat);
    p.position.set(px, (post - sink) / 2, -th);
    rig.add(p);
  }
  rig.add(frame, face);
  rig.traverse((o) => { o.castShadow = o.receiveShadow = true; });
  return rig;
}

// Milliseconds and brightness, following the four bursts in neon-bulb.mp3.
// The first sputter almost dies out, then each dip gets shallower.
const IGNITION = [
  [0, 0.05], [45, 0.45], [115, 0.4], [155, 0.06], [390, 0.06],
  [420, 0.95], [455, 0.9], [490, 0.22], [540, 0.22],
  [575, 0.9], [610, 0.85], [645, 0.58], [705, 1],
];

function ignitionLevel(ms) {
  for (let i = 1; i < IGNITION.length; i++) {
    const [end, to] = IGNITION[i];
    if (ms >= end) continue;
    const [start, from] = IGNITION[i - 1];
    return from + (to - from) * smooth(start, end, ms);
  }
  return 1;
}

// Floodlights: glowing heads, halos and spotlights aimed at the centre spot.
// Spotlights with physical falloff (decay 2), a finite reach and a cone just
// wide enough for the pitch plus a margin, so the village around the ground
// stays dark. The masts are short and stand at the corners, so a source at
// the lamp head would blow out the grass next to each mast and leave the
// middle dim; instead each light sits twice as far out on the line from the
// centre spot through its head (same aim, gentler falloff across the
// pitch). Shading only: the visible heads stay on the masts.
function floodlights(pitch, masts, lights) {
  const halo = glowTexture([[0, "rgba(255,250,225,1)"], [0.25, "rgba(255,240,190,0.55)"], [1, "rgba(255,230,170,0)"]]);
  const headMat = new MeshBasicMaterial({ color: 0xfff6d8, fog: false });
  const glowMat = new SpriteMaterial({ map: halo, blending: AdditiveBlending, depthWrite: false, transparent: true, fog: false });
  const spots = [];
  const aim = new Object3D();
  toWorld(pitch.x, pitch.y, pitch.z, aim.position);
  lights.add(aim);
  const MARGIN = 3 * U, BACK = 2;
  // Irradiance each light adds at the centre spot: the four together give
  // about the pitch average of the old falloff-free lights.
  const AT_CENTRE = 0.55;
  const ca = Math.cos(pitch.angle), sa = Math.sin(pitch.angle);
  const corners = [[1, 1], [1, -1], [-1, 1], [-1, -1]].map(([u, w]) => {
    const l = pitch.L + 2 * MARGIN, b = pitch.W + 2 * MARGIN;
    return toWorld(pitch.x + (u * l * ca - w * b * sa) / 2, pitch.y + (u * l * sa + w * b * ca) / 2, pitch.z);
  });
  const toAim = new Vector3(), toCorner = new Vector3();
  for (const [i, j, z] of masts) {
    const pos = toWorld(i + 0.5, j + 0.5, z + 1);
    const head = new Mesh(new BoxGeometry(2.2 * U, 1.3 * U, 1.3 * U), headMat);
    head.position.copy(pos);
    head.lookAt(aim.position);
    const glow = new Sprite(glowMat);
    glow.position.copy(pos);
    glow.scale.set(14 * U, 14 * U, 1);
    const src = aim.position.clone().lerp(pos, BACK);
    toAim.subVectors(aim.position, src);
    const d = toAim.length();
    let cone = 0, far = 0;
    for (const c of corners) {
      toCorner.subVectors(c, src);
      cone = Math.max(cone, toAim.angleTo(toCorner));
      far = Math.max(far, toCorner.length());
    }
    const reach = far; // ends at the far corner (plus margin)
    const atten = Math.max(0, 1 - (d / reach) ** 4) ** 2 / (d * d); // three.js distance falloff
    const cosIn = (src.y - aim.position.y) / d; // incidence on the flat pitch
    const spot = new SpotLight(0xfff2d0, AT_CENTRE / (atten * cosIn), reach, cone, 0.3, 2);
    spot.castShadow = false;
    spot.position.copy(src);
    spot.target = aim;
    spots.push({ spot, intensity: spot.intensity });
    lights.add(head, glow, spot);
  }
  return (level) => {
    headMat.color.setHex(0xfff6d8).multiplyScalar(level);
    glowMat.opacity = level;
    for (const { spot, intensity } of spots) spot.intensity = intensity * level;
  };
}

export function setupMatchday({ scene, renderer, meta, view, L, clock, settings, nav }) {
  const { pitch, fixtures } = meta;
  const group = new Group();
  scene.add(group);
  const board = new FlapBoard(renderer.capabilities.getMaxAnisotropy(), Boolean(view?.instant));
  const lights = new Group();
  lights.visible = false;
  group.add(lights);
  let setBrightness;
  if (pitch) {
    group.add(boardRig(pitch, board, L));
    setBrightness = floodlights(pitch, meta.floodlights, lights);
  }

  let mode = settings.values.floodlights, ignitionStart = null;
  let live = false, waitingForPitch = false;
  function ignite() {
    waitingForPitch = false;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) setBrightness(1);
    else ignitionStart = performance.now();
    emit("floodlightsOn");
  }
  function refresh(initial = false) {
    const now = clock.now();
    const state = matchState(fixtures, now);
    live = Boolean(state.live);
    const on = mode === "auto" ? live : mode === "on";
    if (board.set(boardLines(state, fixtures?.team, now))) invalidate();
    if (on === lights.visible) return;
    lights.visible = on;
    invalidate();
    ignitionStart = null;
    waitingForPitch = false;
    if (!on || !setBrightness || initial || view?.instant) {
      setBrightness?.(1);
      return;
    }
    // Compile the spotlight shaders at zero brightness during the flight,
    // so the first draw can't swallow the opening bursts on arrival.
    setBrightness(0);
    if (mode === "auto" && nav?.flying) waitingForPitch = true;
    else ignite();
  }
  refresh(true);
  on("clock", () => refresh());
  on("settings", (s) => {
    if (mode === s.floodlights) return;
    mode = s.floodlights;
    refresh();
  });
  // Floodlights and board follow the clock; at 50x a second is under a minute.
  every(1000, refresh);
  onFrame((t) => {
    if (waitingForPitch && !nav.flying) ignite();
    if (board.tick(t)) invalidate();
    if (ignitionStart === null) return;
    const level = ignitionLevel(t - ignitionStart);
    setBrightness(level);
    if (level === 1) ignitionStart = null;
    invalidate();
  });
  return {
    refresh,
    /** Includes manual overrides, independent of the startup flicker. */
    get lightsOn() { return lights.visible && !waitingForPitch; },
    /** A home game is on (45 min before kickoff to 2h15 after), by the fixtures. */
    get live() { return live; },
  };
}
