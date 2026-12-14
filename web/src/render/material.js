// The one material for all voxel geometry (grid, props, models, buses).
import { MeshLambertMaterial, ShaderChunk, Vector3 } from "three";

// Distance fog for every material with fog on (lighting.js keeps scene.fog
// set, a linear Fog, so toggling the weather never recompiles a program).
// Its near/far are reinterpreted: an exp2 fog that starts at view depth
// fogNear (the ground at the bottom of the screen: the camera is
// orthographic, so the depth from the camera itself means nothing) with
// density fogFar per voxel; fogFar 0 = no fog. Lights that should glow
// through it (halos, lamp heads, additive glows) and the HUD-like sprites
// set fog: false.
const LINEAR_FOG = "float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );";
if (!ShaderChunk.fog_fragment.includes(LINEAR_FOG)) console.warn("fog: three's fog_fragment changed, fog is linear");
ShaderChunk.fog_fragment = ShaderChunk.fog_fragment.replace(LINEAR_FOG,
  "float fogX = max( vFogDepth - fogNear, 0.0 ) * fogFar;\n\t\tfloat fogFactor = 1.0 - exp( - fogX * fogX );");

// local: for house tiles (mesh-core.js TileBuilder), whose positions are
// turned: the per-voxel shading and edge lines use their "lpos" attribute
// (tile-local corners) instead. uniforms: share another voxel material's.
export function voxelMaterial({ local = false, uniforms = null } = {}) {
  const m = new MeshLambertMaterial({ vertexColors: true });
  if (local) m.defines = { VOX_LOCAL: "" };
  m.customProgramCacheKey = () => (local ? "voxel-local" : "voxel");
  // Set by lighting.js from the clock. uNight: 0 day .. 1 night, how far lit
  // windows and lamp heads glow. uLit: share of windows lit at this hour;
  // uRoll: per-hour shift of which window classes count as lit. uSide: the
  // time-of-day grade of side faces relative to top faces (the lights carry
  // the top grade), 1 by day.
  uniforms ??= { uNight: { value: 0 }, uLit: { value: 0.4 }, uRoll: { value: 0 }, uSide: { value: new Vector3(1, 1, 1) } };
  m.userData.uniforms = uniforms;
  // Normals come from the face index in colour.a. Per-voxel brightness
  // jitter and soft edge lines in the shader, so greedy merged faces still
  // read as individual blocks.
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, uniforms);
    s.vertexShader = s.vertexShader
      .replace("#include <common>", "#include <common>\nattribute float wnrm;\n#ifdef VOX_LOCAL\nattribute vec3 lpos;\n#endif\nvarying vec3 vWorld;\nvarying vec3 vNrm;\nvarying float vGlow;\nvarying float vTop;")
      .replace("#include <beginnormal_vertex>", `int fa = int(color.a * 255.0 + 0.5);
int fi = fa & 7;
vGlow = float(fa >> 3);
// Face 6: a side face (real index in the glow bits) lit like a top face.
bool upLit = fi == 6;
if (upLit) { fi = fa >> 3; vGlow = 0.0; }
vTop = upLit || fi == 4 ? 1.0 : 0.0;
vNrm = fi == 0 ? vec3(1.0, 0.0, 0.0) : fi == 1 ? vec3(-1.0, 0.0, 0.0) : fi == 2 ? vec3(0.0, 0.0, -1.0)
  : fi == 3 ? vec3(0.0, 0.0, 1.0) : fi == 4 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, -1.0, 0.0);
vec3 objectNormal = upLit ? vec3(0.0, 1.0, 0.0) : vNrm;
// Walls rotated against the grid (mesher.js "wnrm", 1 + angle in 1/4096
// turns from +i towards +j): lit by the wall's own normal, so a stepped
// facade shades as one plane.
if (wnrm > 0.5) { float wa = (wnrm - 1.0) * (6.2831853 / 4096.0); objectNormal = vec3(cos(wa), 0.0, -sin(wa)); }`)
      .replace("#include <begin_vertex>", "#include <begin_vertex>\n#ifdef VOX_LOCAL\nvWorld = lpos;\n#else\nvWorld = position;\n#endif");
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", `#include <common>
varying vec3 vWorld;
varying vec3 vNrm;
varying float vGlow;
varying float vTop;
uniform float uNight;
uniform float uLit;
uniform float uRoll;
uniform vec3 uSide;
float h31(vec3 p){ p = fract(p*0.1031); p += dot(p, p.yzx+33.33); return fract((p.x+p.y)*p.z); }`)
      .replace("#include <color_fragment>", `diffuseColor.rgb *= vColor.rgb;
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
}`)
      .replace("#include <aomap_fragment>", `#include <aomap_fragment>
if (vTop < 0.5) { reflectedLight.directDiffuse *= uSide; reflectedLight.indirectDiffuse *= uSide; }`)
      // Lit windows and lamp heads skip the grade: they fade to a fixed
      // colour instead of being lit. Class 1 (also bus glass, signs and
      // tail lights) is never rolled and glows on top of its own colour.
      .replace("#include <opaque_fragment>", `if (uNight > 0.001) {
  float g = floor(vGlow + 0.5);
  if (g > 30.5) outgoingLight = mix(outgoingLight, min(vColor.rgb * 1.25, 1.0) * voxTex, uNight);
  else if (g > 1.5 && mod(g - 2.0 + uRoll, 29.0) + 1.0 < uLit * 30.0) outgoingLight = mix(outgoingLight, vec3(0.92, 0.62, 0.19) * voxTex * 1.06, uNight);
  else if (g > 0.5 && g < 1.5 && uLit > 0.0) outgoingLight += vec3(1.0, 0.7, 0.36) * 0.85 * uNight;
}
#include <opaque_fragment>`);
  };
  return m;
}
