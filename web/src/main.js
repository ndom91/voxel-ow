// Viewer bootstrap: load the build, mesh the scene, wire the features and
// the UI, then draw on demand (a frame only when something visible changed).
import "./styles.css";
import { PCFSoftShadowMap, Scene, WebGLRenderer } from "three";
import { createClock, initialTime } from "./core/clock.js";
import { loadBuild } from "./core/data.js";
import { on } from "./core/events.js";
import { frameCount, invalidate, life, onFrame, renderRequested, rendered, runFrameHooks, signal } from "./core/frame.js";
import { N, heightAt, heightRange, initGrid } from "./core/grid.js";
import { createClicks } from "./clicks.js";
import { createLabels, labelFontReady } from "./labels.js";
import { setupAdvent } from "./features/advent.js";
import { setupAir } from "./features/air/index.js";
import { setupBuses } from "./features/buses/index.js";
import { setupTraffic } from "./features/traffic/index.js";
import { setupProps } from "./features/props/index.js";
import { setupLamps } from "./features/lamps.js";
import { setupFollow } from "./features/follow.js";
import { setupHints } from "./features/hints.js";
import { setupLandmarks } from "./features/landmarks/index.js";
import { setupMatchday } from "./features/matchday.js";
import { setupSmoke } from "./features/smoke.js";
import { setupSnow } from "./features/snow.js";
import { setupTrees } from "./features/trees.js";
import { makePrecip } from "./features/precip.js";
import { setupWeather } from "./features/weather.js";
import { setupLighting } from "./render/lighting.js";
import { voxelMaterial } from "./render/material.js";
import { buildTerrain, startMeshWorkers } from "./render/mesher.js";
import { i18nApply } from "./ui/i18n.js";
import { setupUI } from "./ui/index.js";
import { createSettings } from "./ui/settings.js";
import { createView } from "./view.js";
import { revealSplash } from "./splash.js";

// Load progress for the splash: p 0..1, stage "data" | "mesh" | "scene".
const progress = (p, stage) => dispatchEvent(new CustomEvent("ow:progress", { detail: { p, stage } }));

// Optional features may fail on their own; the scene still renders.
function optional(name, setup) {
  try { return setup(); } catch (e) { console.error(`${name}:`, e); return null; }
}

async function main() {
  const loading = document.getElementById("loading");
  loading.dataset.started = ""; // tells the boot watchdog (index.html) the module runs
  i18nApply();
  const t0 = performance.now();
  startMeshWorkers(); // they boot while the data loads
  const { meta, view, L } = await loadBuild();
  initGrid(meta, L);
  performance.mark("ow:data");
  progress(0.15, "data");

  // No preserveDrawingBuffer: "Save image" renders a frame and grabs it in
  // the same task (capture below).
  const renderer = new WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  renderer.setSize(innerWidth, innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false; // passes on demand, see lighting.js
  document.body.prepend(renderer.domElement);
  const scene = new Scene();

  // Meshing runs in workers (render/mesher.js) while the rest is set up
  // here; it needs the start view to know which detail level to do first.
  const tLoad = performance.now();
  const mat = voxelMaterial();
  const nav = createView(renderer, L, meta, view);
  const terrainReady = buildTerrain({
    meta, L, scene, mat, view: { ppu: nav.pxPerUnit(), footprint: nav.footprint(), cam: nav.cam },
    onProgress: (f) => progress(0.15 + 0.7 * f, "mesh"),
  });

  await labelFontReady();
  const labels = createLabels(meta, scene);
  const lighting = setupLighting(scene, renderer, mat, ...heightRange(L, meta.models || []));
  const lamps = setupLamps(scene, meta, L);
  const precip = makePrecip();
  scene.add(precip.obj);
  const terrain = await terrainReady;
  lighting.shadowCasters = terrain.shadowSwap;
  const tMesh = performance.now();
  performance.mark("ow:mesh");
  const clock = createClock(initialTime(view));
  const settings = createSettings();
  const weather = setupWeather(clock, settings);

  on("view", invalidate);
  on("clock", invalidate);
  on("settings", (s) => { lighting.dayNight = s.daynight; invalidate(); });
  document.fonts.addEventListener("loadingdone", invalidate, { signal });

  // ---- the loop. Each rAF the cheap logic always runs (damping, flights,
  // clock, labels, feature hooks); the scene is drawn only when needed.
  let lastLight = -Infinity, precipShown = false, frameErrors = 0;
  function renderNow() {
    if (lighting.takeShadowDirty()) renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, nav.cam);
    if (!frameCount()) performance.mark("ow:first-frame");
    rendered();
  }
  function frame(t) {
    nav.step(t);
    let draw = renderRequested();
    const w = weather.active;
    lighting.cloud = w ? w.cloud : 0;
    lighting.fog = w?.fog || 0;
    // Lighting follows the clock continuously (fast at 25x/50x); checked at
    // 10 Hz while the camera rests, drawn only if it moved by a visible step.
    if (draw || t - lastLight > 100) {
      lastLight = t;
      if (lighting.update(clock.ms())) draw = true;
    }
    const ppu = nav.pxPerUnit();
    if (terrain.update(ppu)) { lighting.markShadowDirty(); draw = true; } // LOD level or new chunks
    lighting.fit(nav.cam);
    labels.update(nav.cam, ppu);
    lamps?.update(lighting.lamps, ppu);
    precip.update(t / 1000, w, nav.controls.target, innerWidth / ppu, lighting.night, renderer.getPixelRatio());
    if (precip.obj.visible || precipShown) draw = true; // animated, plus one frame to clear it
    precipShown = precip.obj.visible;
    runFrameHooks(t);
    // Follow mode moves the camera after the vehicles moved this frame; the
    // shadow fit and the labels catch up before the draw.
    if (nav.stepFollow(t)) { lighting.fit(nav.cam); labels.update(nav.cam, nav.pxPerUnit()); }
    if (draw || renderRequested()) renderNow();
    else terrain.idle(renderer); // uploads geometry of other LOD levels
  }
  // Start drawing before the optional features, so a failure in one of them
  // can never leave a blank page.
  renderer.setAnimationLoop((t) => {
    try { frame(t); } catch (e) {
      if (frameErrors++ < 3) console.error("frame:", e);
      renderNow();
    }
  });

  // Map clicks go to an ordered list of pickers (set below, after the features).
  const clicks = createClicks(renderer.domElement);
  const ctx = { meta, view, L, scene, renderer, mat, geo: meta.geo, labels, lighting, lamps, clock, settings, weather, nav, clicks, terrain };
  ctx.capture = () => { renderNow(); return renderer.domElement; }; // canvas readable until this task ends
  // One frame at `scale` × the pixel ratio (postcards), handed to draw(canvas)
  // in the same task; then the normal ratio is restored and redrawn before
  // the task ends, so the screen never shows the big or a cleared frame.
  // The buffer's long edge stays under 4096 px (GPU memory on phones).
  ctx.captureHi = (scale, draw) => {
    const pr = renderer.getPixelRatio();
    const cap = Math.min(4096, renderer.capabilities.maxTextureSize) / Math.max(innerWidth, innerHeight);
    const hi = Math.max(pr, Math.min(pr * scale, cap));
    const frameAt = (r) => {
      if (r !== renderer.getPixelRatio()) renderer.setPixelRatio(r);
      precip.update(performance.now() / 1000, weather.active, nav.controls.target, innerWidth / nav.pxPerUnit(), lighting.night, r);
      renderNow();
    };
    try {
      frameAt(hi);
      return draw(renderer.domElement);
    } finally {
      if (hi !== pr) frameAt(pr);
    }
  };
  ctx.matchday = optional("matchday", () => setupMatchday(ctx));
  ctx.snow = optional("snow", () => setupSnow(ctx)); // reads the ground layer, before it goes below
  ctx.trees = optional("trees", () => setupTrees(ctx)); // bare deciduous trees in winter; reads eave/wall/cc, before they go below
  ctx.smoke = optional("smoke", () => setupSmoke(ctx)); // chimney smoke when it's cold
  ctx.air = optional("air", () => setupAir(ctx)); // planes overhead (live, via the Worker's /api/air)
  ctx.buses = optional("buses", () => setupBuses(ctx));
  ctx.traffic = optional("traffic", () => setupTraffic(ctx)); // cars and pedestrians (meta.ways)
  ctx.props = optional("props", () => setupProps(ctx)); // parked cars, benches, post boxes (close zoom)
  if (ctx.props) optional("parked-cars", () => ctx.traffic?.setObstacles(ctx.props.parked)); // walkers step round them
  ctx.advent = optional("advent", () => setupAdvent(ctx)); // Advent lights and the village tree; reads the flags layer and the house tiles
  ctx.landmarks = optional("landmarks", () => setupLandmarks(ctx)); // before the UI: search uses it
  ctx.follow = optional("follow", () => setupFollow(ctx)); // follow a bus or car; before the UI (its chip is a HUD box)
  ctx.hints = optional("hints", () => setupHints(ctx)); // idle shimmer on stops and landmarks
  // Who gets a click on the map, first hit wins: planes, vehicles (buses,
  // cars), then bus stops, then landmarks. The hints count the popovers
  // they open (two, and the shimmer stops for good).
  const pickers = [
    ctx.air?.picker,
    ctx.follow?.picker,
    ctx.buses?.stopPicker,
    ctx.landmarks?.picker,
  ];
  clicks.use(ctx.hints?.watch(pickers) ?? pickers);

  // Stats: quads of the full-detail scene, MB of all LOD levels, load and
  // mesh time to the first frame's geometry; final once every level is in.
  const total = (performance.now() - t0) / 1000, mesh = (tMesh - tLoad) / 1000;
  ctx.stats = { name: meta.name, n: N, res: meta.res, buildings: meta.buildings, quads: 0, mb: 0, total, mesh };
  let statsLine = "";
  const setStats = () => {
    const mb = terrain.bytes / 1e6;
    Object.assign(ctx.stats, { quads: terrain.quads, mb: Math.round(mb) });
    statsLine = `${meta.name}: ${N}×${N} @ ${meta.res} m · ${meta.buildings} buildings · ${terrain.quads.toLocaleString()} quads (${mb.toFixed(0)} MB, ${terrain.levels} LODs) · built in ${total.toFixed(1)} s (mesh ${mesh.toFixed(1)} s, all LODs ${(terrain.timing.done / 1000).toFixed(1)} s)`;
  };
  setStats();
  terrain.done.then(() => { setStats(); console.info(statsLine); });

  optional("ui", () => setupUI(ctx));
  settings.announce();

  // Free what's only needed for meshing and the minimap base: keep
  // terr/top/cb/ct (heights for picking, buses, labels) as standalone copies
  // so the decoded buffer with all the other layers can go. In place: the
  // grid, landmarks and buses hold this same object.
  for (const k of Object.keys(L)) {
    if (k === "terr" || k === "top" || k === "cb" || k === "ct") L[k] = L[k].slice();
    else delete L[k];
  }

  // Automation handle (screenshots, tests): ?debug only.
  if (new URLSearchParams(location.search).has("debug")) {
    window.owViewer = {
      meta, N, L, clock, renderer, scene, cam: nav.cam, controls: nav.controls, lighting, weather,
      matchday: ctx.matchday, snow: ctx.snow, smoke: ctx.smoke, buses: ctx.buses, air: ctx.air, landmarks: ctx.landmarks, terrain, statsData: ctx.stats,
      get stats() { return statsLine; },
      homeView: nav.homeView, getView: nav.getView, setView: nav.setView, flyTo: nav.flyTo, footprint: nav.footprint, zoomFor: nav.zoomFor, heightAt,
      get settings() { return settings.values; },
      get viewVersion() { return nav.version; },
      get frames() { return frameCount(); },
      applySettings: (s) => settings.set(s, false),
      /** Weather override on any clock: "rain" | "snow" | "fog" | "clear", or "auto" / null for live weather; amount 0..1 (rain, snow, fog);
       *  cover 0..1: a snow cover override (else the kind's own: 1 for snow, live snow depth for auto). */
      setWeather: (kind, amount, cover) => weather.set(kind ?? "auto", amount, cover),
      /** Snow cover override 0..1 without falling snow; null: the weather's own. */
      setSnowCover: (c) => weather.setCover(c),
      invalidate, capture: ctx.capture, captureHi: ctx.captureHi, onFrame,
      get postcard() { return ctx.postcard; },
      /** Follow a vehicle without the prompt: ("bus", tripId) | ("car", uid); -> started? follow.api: prompt, stop, state. */
      follow: Object.assign((kind, id) => ctx.follow?.start(kind, id) ?? false, { get api() { return ctx.follow; } }),
      traffic: ctx.traffic, hints: ctx.hints, trees: ctx.trees, season: ctx.advent,
      dispose() { life.abort(); renderer.setAnimationLoop(null); renderer.dispose(); },
    };
  }

  performance.mark("ow:scene");
  progress(0.95, "scene");
  invalidate();
  revealSplash(nav, view); // parts the splash clouds (index.html) after the next drawn frame
}

main(); // a rejection reaches the boot watchdog (index.html), which shows it
