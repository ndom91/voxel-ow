import assert from "node:assert/strict";
import { test } from "node:test";
import { Scene } from "three";
import { emit } from "../web/src/core/events.js";
import { life, runFrameHooks } from "../web/src/core/frame.js";
import { setupSnow } from "../web/src/features/snow.js";
import { voxelMaterial } from "../web/src/render/material.js";

test("pitch snow follows manual and automatic floodlights without changing village cover", async (t) => {
  // Only the board and halo textures need a canvas.
  const ctx = {
    fillRect() {}, beginPath() {}, roundRect() {}, fill() {}, fillText() {},
    createRadialGradient: () => ({ addColorStop() {} }),
  };
  globalThis.document = { createElement: () => ({ getContext: () => ctx }) };
  t.after(() => { life.abort(); delete globalThis.document; });
  const { setupMatchday } = await import("../web/src/features/matchday.js");
  const kickoff = "2027-03-14T15:00:00+01:00";
  let now = new Date("2027-03-14T12:00:00+01:00");
  const meta = {
    pal: {}, pitch: { x: 50, y: 50, z: 0, angle: 0, L: 90, W: 60 }, floodlights: [[0, 15, 15]],
    fixtures: { team: "Home", matches: [{ kickoff, home: "Home", away: "Away", competition: "Cup" }] },
  };
  const matchday = setupMatchday({
    meta, L: {}, scene: new Scene(), renderer: { capabilities: { getMaxAnisotropy: () => 1 } },
    view: { instant: true }, clock: { now: () => now }, settings: { values: { floodlights: "auto" } },
  });
  const mat = voxelMaterial();
  setupSnow({ meta, L: {}, mat, weather: { cover: 1 }, lighting: {}, matchday });
  const { uPitchClear, uSnow } = mat.userData.uniforms;
  let ms = 0;
  runFrameHooks(ms);
  function advance(frames) {
    for (let i = 0; i < frames; i++) runFrameHooks(ms += 100);
    assert.equal(uSnow.value, 1);
    return uPitchClear.value;
  }

  assert.equal(uPitchClear.value, 0);
  emit("settings", { floodlights: "on" });
  const halfway = advance(15);
  assert.ok(halfway > 0 && halfway < 1, "snow melts gradually outside a game");
  assert.equal(advance(16), 1);
  emit("settings", { floodlights: "off" });
  assert.equal(advance(31), 0);

  emit("settings", { floodlights: "auto" });
  now = new Date(kickoff);
  emit("clock", "jump");
  assert.equal(advance(31), 1);
  emit("settings", { floodlights: "off" });
  assert.equal(advance(31), 0);
});
