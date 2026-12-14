// The viewer's patches of three's shader chunks, run against the installed
// three (0.170.0). Each patch is a replaceOnce (render/patch.js), which
// throws unless its anchor occurs exactly once, so building the patched
// sources here is the check. Compiling the GLSL needs WebGL and isn't done.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ShaderChunk, ShaderLib } from "three";
import { voxelMaterial, voxelShader } from "../web/src/render/material.js";
import { pixelMap, replaceOnce } from "../web/src/render/patch.js";

// What onBeforeCompile gets: the built-in shader, #includes unresolved.
const lib = (id) => ({ vertexShader: ShaderLib[id].vertexShader, fragmentShader: ShaderLib[id].fragmentShader, uniforms: {} });

// #include <x> -> ShaderChunk[x], recursively, as three's WebGLProgram does;
// throws on a chunk that doesn't exist.
function resolve(src, depth = 0) {
  assert.ok(depth < 10, "include loop");
  return src.replace(/^[ \t]*#include +<([\w\d./]+)>/gm, (_, name) => {
    assert.equal(typeof ShaderChunk[name], "string", `#include <${name}>: no such chunk`);
    return resolve(ShaderChunk[name], depth + 1);
  });
}

test("replaceOnce", () => {
  assert.equal(replaceOnce("a X b", "X", "$&Y", "t"), "a $&Y b"); // no $ patterns
  assert.throws(() => replaceOnce("a b", "X", "Y", "missing"), /shader patch "missing": "X" found 0 times/);
  assert.throws(() => replaceOnce("X X", "X", "Y", "twice"), /shader patch "twice": "X" found 2 times/);
});

test("fog: exp2 fog patched into fog_fragment", () => {
  assert.match(ShaderChunk.fog_fragment, /fogX = max\( vFogDepth - fogNear, 0\.0 \) \* fogFar/);
  assert.doesNotMatch(ShaderChunk.fog_fragment, /smoothstep\( fogNear, fogFar, vFogDepth \)/);
});

for (const local of [false, true]) {
  test(`voxel material (${local ? "house tiles, VOX_LOCAL" : "world"})`, () => {
    const m = voxelMaterial({ local });
    assert.equal("VOX_LOCAL" in (m.defines || {}), local);
    const s = lib("lambert");
    m.onBeforeCompile(s);
    for (const u of ["uNight", "uLit", "uRoll", "uSide", "uSnow", "uKerb"]) assert.ok(s.uniforms[u], `uniform ${u}`);
    const vs = resolve(s.vertexShader), fs = resolve(s.fragmentShader);
    for (const marker of ["attribute float wnrm;", "vSnow = wnrm < -0.5", "objectNormal = upLit", "vWorld = lpos;"]) assert.ok(vs.includes(marker), `vertex: ${marker}`);
    for (const marker of ["float h31(vec3 p)", "snowM = step(n, cov)", "voxTex = (0.94", "*= uSide", "uSnowDusk * duskM", "uLit * 30.0", "fogX"]) {
      assert.ok(fs.includes(marker), `fragment: ${marker}`);
    }
    // The patched code lands before the chunk it hooks onto, where it needs to.
    assert.ok(vs.indexOf("objectNormal = upLit") < vs.indexOf("transformedNormal"), "objectNormal set before it's transformed");
    assert.ok(fs.indexOf("voxTex = (0.94") < fs.indexOf("reflectedLight.directDiffuse *= uSide"), "colour before lighting");
  });
}

test("voxel shader: a second patch of the same source fails loudly", () => {
  const s = lib("lambert");
  voxelShader(s);
  // <common> is kept (the patch appends to it); <beginnormal_vertex> is gone.
  assert.throws(() => voxelShader(s), /shader patch "voxel vertex #include <beginnormal_vertex>": .* found 0 times/);
});

test("traffic material anchor (traffic/index.js trafficMaterial patches the voxel shader)", () => {
  // trafficMaterial still uses a plain String.replace on this one.
  const s = lib("lambert");
  voxelShader(s);
  assert.equal(s.vertexShader.split("#include <color_vertex>").length - 1, 1);
});

test("street label pixel map", () => {
  const s = lib("basic");
  pixelMap(s);
  const fs = resolve(s.fragmentShader);
  assert.ok(fs.includes("textureGrad(map, uvPix"));
  assert.ok(!fs.includes("#include"));
});
