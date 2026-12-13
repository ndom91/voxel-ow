// Viewer bootstrap: load the build, mesh the scene, wire the features and
// the UI, then draw on demand (a frame only when something visible changed).
import "./styles.css";
import { Mesh, PCFSoftShadowMap, Scene, WebGLRenderer } from "three";
import { createClock, initialTime } from "./core/clock.js";
import { loadBuild } from "./core/data.js";
import { on } from "./core/events.js";
import { frameCount, invalidate, life, onFrame, renderRequested, rendered, runFrameHooks, signal } from "./core/frame.js";
import { N, heightAt, heightRange, initGrid } from "./core/grid.js";
import { createLabels, labelFontReady } from "./labels.js";
import { setupBuses } from "./features/buses/index.js";
import { setupLamps } from "./features/lamps.js";
import { setupLandmarks } from "./features/landmarks/index.js";
import { setupMatchday } from "./features/matchday.js";
import { makePrecip } from "./features/precip.js";
import { setupWeather } from "./features/weather.js";
import { setupLighting } from "./render/lighting.js";
import { voxelMaterial } from "./render/material.js";
import { buildGeometry } from "./render/mesher.js";
import { i18nApply } from "./ui/i18n.js";
import { setupUI } from "./ui/index.js";
import { createSettings } from "./ui/settings.js";
import { createView } from "./view.js";

// Optional features may fail on their own; the scene still renders.
function optional(name, setup) {
  try { return setup(); } catch (e) { console.error(`${name}:`, e); return null; }
}

async function main() {
  const loading = document.getElementById("loading");
  loading.dataset.started = ""; // tells the boot watchdog (index.html) the module runs
  i18nApply();
  const t0 = performance.now();
  const { meta, view, L } = await loadBuild();
  initGrid(meta, L);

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

  const tLoad = performance.now();
  const mat = voxelMaterial();
  const { geoms, quads, bytes } = await buildGeometry(meta, L);
  for (const g of geoms) {
    const m = new Mesh(g, mat);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
  }
  const tMesh = performance.now();

  await labelFontReady();
  const labels = createLabels(meta, scene);
  const lighting = setupLighting(scene, renderer, mat, ...heightRange(L, meta.models || []));
  const lamps = setupLamps(scene, meta, L);
  const precip = makePrecip();
  scene.add(precip.obj);
  const nav = createView(renderer, L, meta, view);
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
    rendered();
  }
  function frame(t) {
    nav.step(t);
    let draw = renderRequested();
    const w = weather.active;
    lighting.cloud = w ? w.cloud : 0;
    // Lighting follows the clock continuously (fast at 25x/50x); checked at
    // 10 Hz while the camera rests, drawn only if it moved by a visible step.
    if (draw || t - lastLight > 100) {
      lastLight = t;
      if (lighting.update(clock.ms())) draw = true;
    }
    const ppu = nav.pxPerUnit();
    lighting.fit(nav.cam);
    labels.update(nav.cam, ppu);
    lamps?.update(lighting.night, ppu);
    precip.update(t / 1000, w, nav.controls.target, innerWidth / ppu, lighting.night, renderer.getPixelRatio());
    if (precip.obj.visible || precipShown) draw = true; // animated, plus one frame to clear it
    precipShown = precip.obj.visible;
    runFrameHooks(t);
    if (draw || renderRequested()) renderNow();
  }
  // Start drawing before the optional features, so a failure in one of them
  // can never leave a blank page.
  renderer.setAnimationLoop((t) => {
    try { frame(t); } catch (e) {
      if (frameErrors++ < 3) console.error("frame:", e);
      renderNow();
    }
  });

  const ctx = { meta, view, L, scene, renderer, mat, geo: meta.geo, labels, lighting, clock, settings, weather, nav };
  ctx.capture = () => { renderNow(); return renderer.domElement; }; // canvas readable until this task ends
  ctx.matchday = optional("matchday", () => setupMatchday(ctx));
  ctx.buses = optional("buses", () => setupBuses(ctx));
  ctx.landmarks = optional("landmarks", () => setupLandmarks(ctx)); // before the UI: search uses it

  const mb = bytes / 1e6, total = (performance.now() - t0) / 1000, mesh = (tMesh - tLoad) / 1000;
  ctx.stats = { name: meta.name, n: N, res: meta.res, buildings: meta.buildings, quads, mb: Math.round(mb), total, mesh };
  const statsLine = `${meta.name}: ${N}×${N} @ ${meta.res} m · ${meta.buildings} buildings · ${quads.toLocaleString()} quads (${mb.toFixed(0)} MB) · built in ${total.toFixed(1)} s (mesh ${mesh.toFixed(1)} s)`;
  console.info(statsLine);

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
      matchday: ctx.matchday, buses: ctx.buses, landmarks: ctx.landmarks, stats: statsLine, statsData: ctx.stats,
      homeView: nav.homeView, getView: nav.getView, setView: nav.setView, flyTo: nav.flyTo, footprint: nav.footprint, zoomFor: nav.zoomFor, heightAt,
      get settings() { return settings.values; },
      get viewVersion() { return nav.version; },
      get frames() { return frameCount(); },
      applySettings: (s) => settings.set(s, false),
      invalidate, capture: ctx.capture, onFrame,
      dispose() { life.abort(); renderer.setAnimationLoop(null); renderer.dispose(); },
    };
  }

  loading.remove();
  invalidate();
}

main(); // a rejection reaches the boot watchdog (index.html), which shows it
