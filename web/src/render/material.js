// The one material for all voxel geometry (grid, props, models, buses).
// Shader patches go through replaceOnce (patch.js): a changed three chunk
// throws instead of silently dropping an effect.
import { DataTexture, MeshLambertMaterial, RedFormat, ShaderChunk, ShaderLib, Vector2, Vector3, Vector4 } from "three";
import { SNOW } from "./mesh-core.js";
import { replaceOnce } from "./patch.js";

// Distance fog for every material with fog on (lighting.js keeps scene.fog
// set, a linear Fog, so toggling the weather never recompiles a program).
// Its near/far are reinterpreted: an exp2 fog that starts at view depth
// fogNear (the ground at the bottom of the screen: the camera is
// orthographic, so the depth from the camera itself means nothing) with
// density fogFar per voxel; fogFar 0 = no fog. Lights that should glow
// through it (halos, lamp heads, additive glows) and the HUD-like sprites
// set fog: false.
ShaderChunk.fog_fragment = replaceOnce(ShaderChunk.fog_fragment, "float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );",
  "float fogX = max( vFogDepth - fogNear, 0.0 ) * fogFar;\n\t\tfloat fogFactor = 1.0 - exp( - fogX * fogX );", "exp2 fog");

// Snow cover (features/snow.js sets these): uSnow 0..1 (0 = no snow code
// runs), uSnowDark 0 day .. 1 night (bluish, moonlit snow), uSnowDusk 0..1
// (lavender around sunset, as on the winter board), uKerb a mask of
// the kerb cells (255) where the cleared roads meet the snow, uGridN the
// grid size, uPitch the home pitch (centre i, j, cos, sin of its angle),
// uPitchHalf (half length, half width in cells) and uPitchClear (0..1 cleared).
const NO_KERB = new DataTexture(new Uint8Array(1), 1, 1, RedFormat);
NO_KERB.needsUpdate = true;
const snowUniforms = () => ({
  uSnow: { value: 0 }, uSnowDark: { value: 0 }, uSnowDusk: { value: 0 }, uKerb: { value: NO_KERB }, uGridN: { value: 1 },
  uPitch: { value: new Vector4(0, 0, 1, 0) }, uPitchHalf: { value: new Vector2(0, 0) }, uPitchClear: { value: 0 },
});
const C = Object.fromEntries(Object.entries(SNOW).map(([k, v]) => [k, `${v}.0`]));

// local: for house tiles (mesh-core.js TileBuilder), whose positions are
// turned: the per-voxel shading and edge lines use their "lpos" attribute
// (tile-local corners) instead. uniforms: share another voxel material's.
let checked = false;
export function voxelMaterial({ local = false, uniforms = null } = {}) {
  // Patch a copy of the source once up front, so a broken anchor throws here
  // (during the load, into the splash) rather than at the first render.
  if (!checked) { voxelShader({ ...ShaderLib.lambert }); checked = true; }
  const m = new MeshLambertMaterial({ vertexColors: true });
  if (local) m.defines = { VOX_LOCAL: "" };
  m.customProgramCacheKey = () => (local ? "voxel-local" : "voxel");
  // Set by lighting.js from the clock. uNight: 0 day .. 1 night, how far lit
  // windows and lamp heads glow. uLit: share of windows lit at this hour;
  // uRoll: per-hour shift of which window classes count as lit. uSide: the
  // time-of-day grade of side faces relative to top faces (the lights carry
  // the top grade), 1 by day.
  uniforms ??= { uNight: { value: 0 }, uLit: { value: 0.4 }, uRoll: { value: 0 }, uSide: { value: new Vector3(1, 1, 1) }, ...snowUniforms() };
  m.userData.uniforms = uniforms;
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, uniforms);
    voxelShader(s);
  };
  return m;
}

/** The voxel shader: three's lambert shader ({ vertexShader, fragmentShader },
 *  as onBeforeCompile gets it) patched in place. Normals come from the face
 *  index in colour.a. Per-voxel brightness jitter and soft edge lines, so
 *  greedy merged faces still read as individual blocks. */
export function voxelShader(s) {
  const patch = (src, kind, pairs) => pairs.reduce((out, [anchor, code]) => replaceOnce(out, anchor, code, `voxel ${kind} ${anchor}`), src);
  s.vertexShader = patch(s.vertexShader, "vertex", [
    ["#include <common>", "#include <common>\nattribute float wnrm;\n#ifdef VOX_LOCAL\nattribute vec3 lpos;\n#endif\nvarying vec3 vWorld;\nvarying vec3 vNrm;\nvarying float vGlow;\nvarying float vTop;\nvarying float vSnow;"],
    ["#include <beginnormal_vertex>", `int fa = int(color.a * 255.0 + 0.5);
int fi = fa & 7;
vGlow = float(fa >> 3);
// Face 6: a side face (real index in the glow bits) lit like a top face.
bool upLit = fi == 6;
if (upLit) { fi = fa >> 3; vGlow = 0.0; }
vTop = upLit || fi == 4 ? 1.0 : 0.0;
// Top faces: -(snow class) in wnrm (mesh-core.js snowClasser).
vSnow = wnrm < -0.5 ? -wnrm : 0.0;
vNrm = fi == 0 ? vec3(1.0, 0.0, 0.0) : fi == 1 ? vec3(-1.0, 0.0, 0.0) : fi == 2 ? vec3(0.0, 0.0, -1.0)
  : fi == 3 ? vec3(0.0, 0.0, 1.0) : fi == 4 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, -1.0, 0.0);
vec3 objectNormal = upLit ? vec3(0.0, 1.0, 0.0) : vNrm;
// Walls rotated against the grid (mesher.js "wnrm", 1 + angle in 1/4096
// turns from +i towards +j): lit by the wall's own normal, so a stepped
// facade shades as one plane.
if (wnrm > 0.5) { float wa = (wnrm - 1.0) * (6.2831853 / 4096.0); objectNormal = vec3(cos(wa), 0.0, -sin(wa)); }`],
    ["#include <begin_vertex>", "#include <begin_vertex>\n#ifdef VOX_LOCAL\nvWorld = lpos;\n#else\nvWorld = position;\n#endif"]]);
  s.fragmentShader = patch(s.fragmentShader, "fragment", [
    ["#include <common>", `#include <common>
varying vec3 vWorld;
varying vec3 vNrm;
varying float vGlow;
varying float vTop;
varying float vSnow;
uniform float uNight;
uniform float uSnow;
uniform float uSnowDark;
uniform float uSnowDusk;
uniform sampler2D uKerb;
uniform float uGridN;
uniform vec4 uPitch;
uniform vec2 uPitchHalf;
uniform float uPitchClear;
uniform float uLit;
uniform float uRoll;
uniform vec3 uSide;
float h31(vec3 p){ p = fract(p*0.1031); p += dot(p, p.yzx+33.33); return fract((p.x+p.y)*p.z); }
float h21(vec2 p){ vec3 q = fract(vec3(p.xyx)*0.1031); q += dot(q, q.yzx+33.33); return fract((q.x+q.y)*q.z); }
float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
  return mix(mix(h21(i), h21(i+vec2(1,0)), f.x), mix(h21(i+vec2(0,1)), h21(i+vec2(1,1)), f.x), f.y); }`],
    ["#include <color_fragment>", `diffuseColor.rgb *= vColor.rgb;
// Snow on top faces: a voxel whitens where its threshold (blotchy noise
// plus a per-voxel hash) is below the cover, so snow grows in patches.
// snowM: how much of the fragment is snow (the night lift below).
float snowM = 0.0;
float duskM = 0.0; // how much the dusk lavender applies (snow, and slush on roads)
vec3 snowCol = mix(vec3(0.933, 0.945, 0.957), vec3(0.788, 0.827, 0.902), uSnowDark);
if (uSnow > 0.0) {
#ifndef VOX_LOCAL
  // Sampled before any per-face branch (mipmaps need the derivatives).
  vec2 gp = vec2(vWorld.x, -vWorld.z) + 0.5 * uGridN;
  float kerb = texture2D(uKerb, gp / uGridN).r;
#else
  vec2 gp = vec2(0.0);
  float kerb = 0.0;
#endif
  float sc = floor(vSnow + 0.5);
  if (sc > 0.5) {
    vec3 c = floor(vWorld - vNrm * 0.5);
    float hv = h31(c + vec3(37.0, 11.0, 71.0));
    // Two octaves of value noise (blotches ~10 m and ~3 m), contrast
    // stretched so a cover of x whitens about x of the voxels, plus a bit
    // of per-voxel hash for ragged edges.
    float vn = 0.65 * vnoise(c.xz * 0.05) + 0.35 * vnoise(c.xz * 0.17 + 19.0);
    float n = clamp((vn - 0.5) * 2.2 + 0.5, 0.0, 1.0) * 0.82 + 0.18 * hv;
    float cov = uSnow;
    if (sc == ${C.pitch}) {
      vec2 d = gp - uPitch.xy;
      vec2 lw = vec2(d.x * uPitch.z + d.y * uPitch.w, -d.x * uPitch.w + d.y * uPitch.z);
      if (all(lessThan(abs(lw), uPitchHalf))) cov *= 1.0 - uPitchClear;
    }
    vec3 base = diffuseColor.rgb;
    if (sc == ${C.cap} || sc == ${C.pitch}) snowM = step(n, cov);
    else if (sc == ${C.ridge}) snowM = step(0.45 + 0.55 * n, cov);
    else if (sc == ${C.ground}) { snowM = step(n, cov); snowCol = mix(snowCol, base, 0.15); }
    else if (sc == ${C.crown}) snowM = 0.8 * step(hv, cov * 0.55);
    else if (sc == ${C.spruceTip}) snowM = step(hv * 0.9, cov);
    else if (sc == ${C.spruce}) snowM = 0.9 * step(hv, cov * 0.6);
    else if (sc == ${C.road}) {
      // Cleared: grey-brown slush with a few white specks; snow piled at the
      // kerbs.
      diffuseColor.rgb = mix(base, vec3(0.50, 0.48, 0.45), 0.55 * smoothstep(0.0, 0.6, cov));
      snowM = max(kerb * step(n, cov), 0.7 * step(hv, cov * 0.04));
      duskM = 0.6 * smoothstep(0.0, 0.6, cov);
    }
    duskM = max(duskM, snowM);
    diffuseColor.rgb = mix(diffuseColor.rgb, snowCol, snowM);
  }
}
float voxTex;
{
  vec3 cell = floor(vWorld - vNrm * 0.5);
  vec3 f = fract(vWorld);
  vec3 an = abs(vNrm);
  vec2 uv = an.y > 0.5 ? f.xz : (an.x > 0.5 ? f.zy : f.xy);
  vec2 e = min(uv, 1.0 - uv);
  float edge = smoothstep(0.0, 0.07, min(e.x, e.y));
  voxTex = (0.94 + 0.10 * h31(cell)) * mix(0.88, 1.0, edge);
  diffuseColor.rgb *= voxTex;
}`],
    ["#include <aomap_fragment>", `#include <aomap_fragment>
if (vTop < 0.5) { reflectedLight.directDiffuse *= uSide; reflectedLight.indirectDiffuse *= uSide; }`],
    // Lit windows and lamp heads skip the grade: they fade to a fixed
    // colour instead of being lit. Class 1 (also bus glass, signs and
    // tail lights) is never rolled and glows on top of its own colour.
    // Snow is brighter than anything else in the palette, and reads
    // moonlit at night: a small lift over the light, more after dark.
    ["#include <opaque_fragment>", `outgoingLight += snowCol * voxTex * snowM * (0.04 + 0.16 * uSnowDark);
// Around sunset the lit snow turns lavender at the same brightness: after
// the light, so the warm dusk grade can't turn it peach.
if (uSnowDusk > 0.0) outgoingLight = mix(outgoingLight, dot(outgoingLight, vec3(0.299, 0.587, 0.114)) * vec3(0.95, 0.99, 1.19), uSnowDusk * duskM);
if (uNight > 0.001) {
  float g = floor(vGlow + 0.5);
  if (g > 30.5) outgoingLight = mix(outgoingLight, min(vColor.rgb * 1.25, 1.0) * voxTex, uNight);
  else if (g > 1.5 && mod(g - 2.0 + uRoll, 29.0) + 1.0 < uLit * 30.0) outgoingLight = mix(outgoingLight, vec3(0.92, 0.62, 0.19) * voxTex * 1.06, uNight);
  else if (g > 0.5 && g < 1.5 && uLit > 0.0) outgoingLight += vec3(1.0, 0.7, 0.36) * 0.85 * uNight;
}
#include <opaque_fragment>`]]);
}
