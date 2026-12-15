// Follow mode: click a moving bus or car, answer "Folgen?", and the camera
// rides along with it (view.js nav.follow) until a pan, Esc, the chip's
// close key, a flight (search, minimap, reset) or the vehicle's end.
// States: idle -> prompt -> following.
//
// - Prompt: a small cream popover over the vehicle (the landmark popover's
//   shell, also on mobile: no bottom sheet), with the line and the next
//   stop for a bus, and two keys: tick (Enter) and cross (Esc). It follows
//   the vehicle and closes itself after 8 s.
// - Following: the chip (a HUD box, top centre; above the bottom row on
//   mobile) names the vehicle, a bus's next stop and when it gets there, and
//   has "Mitdrehen" (the view turns with the vehicle) and a close key. A
//   followed car is pinned (never thinned out, traffic/index.js). The map
//   labels lay out at most 4 times a second meanwhile and just ride along
//   in between.
// - Marker: a green diamond spins and bobs over the prompted or followed
//   vehicle.
// - Highlight: the landmarks' orange shell (render/highlight.js) over the
//   hovered and the prompted vehicle, stronger over the followed one; posed
//   from the vehicle's own matrix each frame, hidden (no draw call) otherwise.
// - Clicks come through the ordered map pickers (clicks.js): vehicles come
//   before the bus stops and landmarks. Only trusted presses count.
import "./follow.css";
import { AdditiveBlending, Matrix4, Mesh, MeshLambertMaterial, OctahedronGeometry, Raycaster, Sprite, SpriteMaterial, Vector2, Vector3 } from "three";
import { on } from "../core/events.js";
import { invalidate, onFrame } from "../core/frame.js";
import { U, gridI, gridJ, wx, wz } from "../core/grid.js";
import { HL_HOVER, HL_OPEN, highlightMaterial, voxelShell } from "../render/highlight.js";
import { glowTexture } from "../render/sprites.js";
import { $, el, hudChanged, toast } from "../ui/dom.js";
import { t } from "../ui/i18n.js";
import { iconEl } from "../ui/icons.js";
import { onEscape } from "../ui/keys.js";
import { wire } from "../ui/sound.js";
import { badgeColor } from "./buses/lines.js";
import { busVoxels } from "./buses/model.js";
import { HIT_PX } from "../clicks.js";
import { createPicker } from "./landmarks/pick.js";
import { createPopover } from "./landmarks/popover.js";
import { VOXEL_M, carVoxels } from "./traffic/models.js";

const PROMPT_MS = 8000; // the prompt closes itself after this
const HOVER_MS = 100; // vehicle hover re-pick interval
// Following glides to this zoom (screen px per metre), in or out: a bus about
// 85 px long, a car about 40 px (less as the street foreshortens them), with
// the houses on either side of the street in view.
const FOLLOW_PX_PER_M = { bus: 7, car: 9 };
const LABEL_GAP_MS = 250; // map label layout while following: 4 Hz
const CHIP_MS = 250; // chip text refresh

// The marker: a faceted green diamond (a stretched octahedron, flat-shaded
// so each face catches the light as it spins). It glows, emissive plus a
// soft additive halo, day and night; the dark just makes it stand out more.
const MARK_W_M = 1.1, MARK_H_M = 2.0; // width and height, metres
const MARK_GAP_M = 1.0; // between the roof and the diamond's lower tip
const MARK_MIN_PX = 18; // never narrower than this on screen
const HALO_M = 3.2; // halo diameter
const SHELL_PAD_M = 0.25; // the highlight shell stands this far off the vehicle

/** -> { picker, start, prompt, stop, state, setRotate } or null without vehicles. */
export function setupFollow(ctx) {
  const { nav, renderer, buses, traffic, labels, meta, L, clock, scene, clicks } = ctx;
  if (!buses && !traffic) return null;
  const canvas = renderer.domElement;

  // A vehicle is { kind: "bus" | "car", id }; its pose { i, j, y, heading,
  // h, line?, dest?, next? } comes from buses / traffic, null once gone.
  const poseOf = (v) => (v && (v.kind === "bus" ? buses?.pose(v.id) : traffic?.carPose(v.id))) || null;
  const same = (a, b) => Boolean(a && b && a.kind === b.kind && a.id === b.id);
  let prompt = null, following = null, rotate = false, timer = 0;

  // Keep a prompted or followed car: pinned cars are never thinned out.
  function hold(v, on) {
    if (v.kind === "car") traffic?.pin(v.id, on);
  }

  // ---- the marker over the prompted (else followed) vehicle
  const marker = new Mesh(new OctahedronGeometry(0.5), new MeshLambertMaterial({ color: 0x3fc457, emissive: 0x2fa64a, emissiveIntensity: 1.2 }));
  const halo = new Sprite(new SpriteMaterial({
    map: glowTexture([[0, "rgba(140,255,150,0.9)"], [0.3, "rgba(80,220,100,0.35)"], [1, "rgba(60,200,80,0)"]]),
    transparent: true, opacity: 0.55, depthWrite: false, blending: AdditiveBlending, fog: false,
  }));
  marker.visible = halo.visible = false;
  scene.add(marker, halo);
  // World units per metre of marker: true size, or larger when zoomed far out.
  const markScale = () => Math.max(U, MARK_MIN_PX / MARK_W_M / nav.pxPerUnit());
  // Height of the marker's top over the vehicle's base, for the prompt's anchor.
  // Over the roof, or over a bus's plate.
  const markBase = (p) => p.h + (p.plate || 0) + MARK_GAP_M * U;
  const markTop = (p) => markBase(p) + MARK_H_M * markScale();
  function placeMarker(tm) {
    const v = prompt || following;
    const p = v && poseOf(v);
    if (!p) {
      if (marker.visible) { marker.visible = halo.visible = false; invalidate(); }
      return;
    }
    const s = markScale(), bob = Math.sin(tm / 400) * 0.12 * U;
    marker.visible = halo.visible = true;
    marker.scale.set(MARK_W_M * s, MARK_H_M * s, MARK_W_M * s);
    marker.position.set(wx(p.i), p.y + markBase(p) + MARK_H_M * s / 2 + bob, wz(p.j));
    marker.rotation.y = tm / 900;
    halo.scale.setScalar(HALO_M * s);
    halo.position.copy(marker.position);
    invalidate(); // it spins: keep drawing while it's shown
  }

  // ---- highlight shells: per vehicle kind, one for the prompted or followed
  // vehicle and one for the hovered one, sharing the kind's geometry.
  const shellGeom = {
    bus: voxelShell(busVoxels([0, 0, 0]), Math.max(1, Math.round(1 / (SHELL_PAD_M * U)))),
    car: voxelShell(carVoxels(), Math.max(1, Math.round(VOXEL_M / SHELL_PAD_M))),
  };
  const hlHover = highlightMaterial(HL_HOVER), hlOpen = highlightMaterial(HL_OPEN);
  const shells = {}, m4 = new Matrix4();
  for (const kind of ["bus", "car"]) for (const slot of [0, 1]) {
    const m = (shells[kind + slot] = new Mesh(shellGeom[kind], hlHover));
    m.matrixAutoUpdate = false;
    m.renderOrder = 3;
    m.visible = false;
    scene.add(m);
  }
  // The vehicle's current transform into m4 -> shown?
  const matrixOf = (v) => (v.kind === "bus" ? buses?.matrix(v.id, m4) : traffic?.carMatrix(v.id, m4)) || false;
  let hovered = null;
  // Shell m over vehicle v (when it is of this kind and shown) in material mat, else hidden.
  function poseShell(m, kind, v, mat) {
    const on = Boolean(v && v.kind === kind && matrixOf(v));
    if (on) {
      m.matrix.copy(m4);
      m.matrixWorldNeedsUpdate = true;
    }
    if (m.visible !== on || (on && m.material !== mat)) { m.visible = on; m.material = mat; invalidate(); }
  }
  function placeShells() {
    const sel = prompt || following;
    const selMat = same(sel, following) ? hlOpen : hlHover;
    const hover = same(hovered, sel) ? null : hovered; // the selected shell already covers it
    for (const kind of ["bus", "car"]) {
      poseShell(shells[kind + 0], kind, sel, selMat);
      poseShell(shells[kind + 1], kind, hover, hlHover);
    }
  }

  // ---- picking: the nearest bus or car along the click's ray, unless a
  // house, tree or the church is in front of it.
  const rc = new Raycaster(), ndc = new Vector2(), o = new Vector3(), d = new Vector3();
  const models = meta.models || [];
  let grid = null, gridModels = -1;
  function surface() {
    const n = models.filter((m) => m.vol).length;
    if (!grid || n !== gridModels) { grid = createPicker(L, models); gridModels = n; }
    return grid;
  }
  // pad: CSS px beyond a vehicle's outline that still count (clicks.js).
  function pick(x, y, pad = HIT_PX.mouse) {
    const r = canvas.getBoundingClientRect();
    ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    nav.cam.updateMatrixWorld();
    rc.setFromCamera(ndc, nav.cam);
    // A bus's plate draws on top of everything, so a click on it wins outright.
    const plate = buses?.visible ? buses.pickPlate(rc) : null;
    if (plate) return { kind: "bus", id: plate };
    const slop = pad / nav.pxPerUnit();
    let hit = null;
    const b = buses?.visible ? buses.pickBus(rc, slop) : null;
    if (b) hit = { kind: "bus", id: b.id, t: b.t };
    const c = traffic?.visible ? traffic.pickCar(rc, slop) : null;
    if (c && (!hit || c.t < hit.t)) hit = { kind: "car", id: c.id, t: c.t };
    if (!hit) return null;
    const { origin, direction } = rc.ray;
    o.set(gridI(origin.x), gridJ(origin.z), origin.y);
    d.set(direction.x, -direction.z, direction.y);
    const wall = surface().cast(o, d);
    // The ground under the vehicle is just behind it; a hit well in front is a wall.
    if (wall && wall.t < hit.t - slop - 4 * U) return null;
    return { kind: hit.kind, id: hit.id };
  }

  // ---- the prompt
  const arrow = () => iconEl("x/arrow", "fl-arrow");
  // "[FB-71] -> Friedberg", into parent.
  function nameInto(parent, p) {
    parent.append(el("span", { className: "sp-line num", textContent: p.line, style: `background:${badgeColor(p.line)}` }), arrow(), el("span", { className: "fl-dest", textContent: p.dest }));
  }
  // One row: "Follow?", then tick and cross (the bus's plate right above
  // already says which line and where to). The body stays empty.
  function key(cls, icon, label, sound, onClick) {
    const b = el("button", { type: "button", className: `key key-sm fl-key ${cls}`, title: label });
    b.setAttribute("aria-label", label);
    b.append(iconEl(icon));
    b.addEventListener("click", onClick);
    wire(b, sound);
    return b;
  }
  function render(head, body) {
    const title = el("h2", { id: "flTitle", className: "fl-title", textContent: t("follow.ask") });
    const keys = el("div", { className: "fl-keys" },
      key("fl-yes", "x/check", t("follow.yes"), "hi75-medium", accept),
      key("fl-no", "ui/close", t("follow.no"), "hi75-soft", () => closePrompt(true)));
    head.replaceChildren(title, keys);
    body.replaceChildren();
  }
  // Over the vehicle's roof; where it was last seen once it's gone.
  function anchorOf(v) {
    const p = poseOf(v) || v.last;
    if (p) v.last = p;
    return p ? { x: p.i, y: p.j, z: p.y + markTop(p) + 0.3 * U } : { x: 0, y: 0, z: 0 };
  }
  const pop = createPopover(nav.cam, () => {
    invalidate();
    if (prompt && !pop.open) closePrompt(); // another popover took over
  }, { render, anchor: anchorOf, className: "lm-pop fl-pop", id: "flPop", labelledBy: "flTitle", gap: 16 }); // a bubble right over the marker
  pop.el.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.closest("button")) return; // a focused key does its own
    e.preventDefault();
    accept();
  });

  function ask(v, at) {
    if (same(v, following) || !poseOf(v)) return;
    if (prompt && !same(prompt, v)) closePrompt();
    prompt = v;
    hold(v, true);
    pop.show(v, at ? { at } : {});
    clearTimeout(timer);
    timer = setTimeout(() => closePrompt(), PROMPT_MS);
  }
  function closePrompt(refocus = false) {
    clearTimeout(timer);
    const v = prompt;
    if (!v) return;
    prompt = null;
    if (!same(v, following)) hold(v, false);
    pop.hide(refocus);
  }
  function accept() {
    const v = prompt;
    if (!v) return;
    prompt = null; // keep its hold for start()
    clearTimeout(timer);
    pop.hide(false);
    if (!start(v.kind, v.id) && !same(v, following)) hold(v, false);
  }

  // ---- following
  const world = { x: 0, y: 0, z: 0, heading: 0 };
  function start(kind, id) {
    const v = { kind, id };
    if (same(v, following)) return true;
    if (!poseOf(v)) return false;
    if (prompt) closePrompt();
    const ok = nav.follow(() => {
      const p = poseOf(v);
      if (!p) return null;
      world.x = wx(p.i); world.y = p.y; world.z = wz(p.j); world.heading = p.heading;
      return world;
    }, (why) => ended(v, why), { zoom: nav.zoomFor(FOLLOW_PX_PER_M[kind] ?? 7) });
    if (!ok) return false;
    following = v;
    hold(v, true);
    nav.followRotate = rotate;
    labels?.throttle(LABEL_GAP_MS);
    chipFill();
    chip.hidden = false;
    hudChanged();
    return true;
  }
  function ended(v, why) {
    if (!same(v, following)) return;
    following = null;
    hold(v, false);
    labels?.throttle(0);
    chip.hidden = true;
    hudChanged();
    if (why === "gone") toast(t(v.kind === "bus" ? "follow.ended" : "follow.carGone"));
  }
  // A bus leaving the scene: its trip has ended (or it drove out of the crop).
  buses?.onEnded((id) => {
    if (prompt?.kind === "bus" && prompt.id === id) closePrompt();
    if (following?.kind === "bus" && following.id === id) nav.unfollow("gone");
  });
  // Traffic or buses switched off: nothing left to follow.
  on("settings", (s) => {
    if (s.buses !== false) return;
    closePrompt();
    if (following) nav.unfollow();
  });

  // ---- the chip
  const pin = iconEl("x/pin", "fl-pin");
  const chipTitle = el("div", { className: "fl-title" }), chipSub = el("div", { className: "fl-sub" });
  const rotKey = el("button", { type: "button", className: "key key-sm fl-rot" });
  rotKey.setAttribute("aria-pressed", "false");
  rotKey.addEventListener("click", () => setRotate(!rotate));
  wire(rotKey, "hi75-soft");
  const stopKey = el("button", { type: "button", className: "key key-sm sq44 fl-x" });
  stopKey.append(iconEl("ui/close"));
  stopKey.addEventListener("click", () => nav.unfollow());
  wire(stopKey, "hi75-soft");
  const chip = el("div", { id: "followChip", className: "slab follow-chip", hidden: true }, pin, el("div", { className: "fl-text" }, chipTitle, chipSub), rotKey, stopKey);
  chip.dataset.hud = "";
  chip.setAttribute("role", "status");
  ($("ui") || document.body).append(chip);
  let chipKey = "", subText = "";
  function chipFill() {
    const v = following;
    const p = poseOf(v) || v?.last;
    if (!v || !p) return;
    const key = `${v.kind}|${v.id}|${p.line}|${p.dest}`;
    if (key !== chipKey) {
      chipKey = key;
      const [pre, post = ""] = t(v.kind === "bus" ? "follow.chip" : "follow.chipCar").split("{name}");
      chipTitle.replaceChildren(pre);
      if (v.kind === "bus") nameInto(chipTitle, p);
      chipTitle.append(post);
    }
    let sub = "";
    if (p.next) {
      const stop = p.next.name, n = Math.ceil((p.next.arr - clock.ms()) / 60e3);
      if (p.next.at) sub = t("follow.atStop", { stop });
      else if (n <= 0) sub = t("follow.nextNow", { stop });
      else sub = t("follow.nextIn", { stop, n });
    }
    if (sub !== subText) { subText = sub; chipSub.textContent = sub; hudChanged(); }
  }
  function chipLang() {
    rotKey.textContent = t("follow.rotate");
    rotKey.title = t("follow.rotateTitle");
    stopKey.title = t("follow.stop");
    stopKey.setAttribute("aria-label", t("follow.stop"));
    chipKey = subText = "";
    chipFill();
  }
  chipLang();
  on("lang", chipLang);
  function setRotate(on) {
    rotate = Boolean(on);
    rotKey.setAttribute("aria-pressed", String(rotate));
    nav.followRotate = rotate;
  }

  // ---- keys and frames
  onEscape(() => { if (!prompt) return false; closePrompt(true); return true; }, 0);
  onEscape(() => { if (!following) return false; nav.unfollow(); return true; }, 3); // after popovers and panels
  // Hover: the pointer cursor over a bus, its plate or a car. Vehicles move
  // under a still mouse, so this re-picks every HOVER_MS, not only on moves.
  let ptr = null, lastHover = -Infinity;
  canvas.addEventListener("pointermove", (e) => { ptr = e.pointerType === "mouse" && !e.buttons ? [e.clientX, e.clientY] : null; });
  canvas.addEventListener("pointerleave", () => { ptr = null; clicks?.hover("vehicle", false); });
  let lastChip = -Infinity;
  onFrame((tm) => {
    placeMarker(tm);
    if (!ptr || clicks?.pressing) hovered = null;
    else if (tm - lastHover >= HOVER_MS) { lastHover = tm; hovered = pick(ptr[0], ptr[1]); }
    clicks?.hover("vehicle", Boolean(hovered));
    placeShells();
    if (prompt) {
      if (!poseOf(prompt)) closePrompt();
      else pop.place();
    }
    if (following && tm - lastChip >= CHIP_MS) { lastChip = tm; chipFill(); }
  });

  return {
    /** Map picker (clicks.js): buses and cars. */
    picker: {
      pick,
      open: (v, at) => ask(v, at),
      close: () => closePrompt(),
      current: () => prompt,
      contains: (node) => pop.contains(node),
    },
    /** Follow ("bus", tripId) | ("car", uid) now, without the prompt. -> started? */
    start,
    /** Show the prompt for a vehicle (tests). -> shown? */
    prompt: (kind, id) => { ask({ kind, id }); return Boolean(prompt); },
    stop: () => nav.unfollow(),
    setRotate,
    state: () => ({ mode: following ? "following" : prompt ? "prompt" : "idle", vehicle: following || prompt || null, rotate }),
  };
}
