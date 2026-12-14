// The one material for all voxel geometry (grid, props, models, buses).
import { MeshLambertMaterial } from "three";

export function voxelMaterial() {
  const m = new MeshLambertMaterial({ vertexColors: true });
  // uNight: 0 day .. 1 night; uLit: fraction of windows lit at this hour.
  const uniforms = { uNight: { value: 0 }, uLit: { value: 0.4 } };
  m.userData.uniforms = uniforms;
  // Normals come from the face index in colour.a. Per-voxel brightness
  // jitter and soft edge lines in the shader, so greedy merged faces still
  // read as individual blocks.
  m.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, uniforms);
    s.vertexShader = s.vertexShader
      .replace("#include <common>", "#include <common>\nvarying vec3 vWorld;\nvarying vec3 vNrm;\nvarying float vGlow;")
      .replace("#include <beginnormal_vertex>", `int fa = int(color.a * 255.0 + 0.5);
int fi = fa & 7;
vGlow = float(fa >> 3);
// Face 6: a side face (real index in the glow bits) lit like a top face.
bool upLit = fi == 6;
if (upLit) { fi = fa >> 3; vGlow = 0.0; }
vNrm = fi == 0 ? vec3(1.0, 0.0, 0.0) : fi == 1 ? vec3(-1.0, 0.0, 0.0) : fi == 2 ? vec3(0.0, 0.0, -1.0)
  : fi == 3 ? vec3(0.0, 0.0, 1.0) : fi == 4 ? vec3(0.0, 1.0, 0.0) : vec3(0.0, -1.0, 0.0);
vec3 objectNormal = upLit ? vec3(0.0, 1.0, 0.0) : vNrm;`)
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvWorld = position;");
    s.fragmentShader = s.fragmentShader
      .replace("#include <common>", `#include <common>
varying vec3 vWorld;
varying vec3 vNrm;
varying float vGlow;
uniform float uNight;
uniform float uLit;
float h31(vec3 p){ p = fract(p*0.1031); p += dot(p, p.yzx+33.33); return fract((p.x+p.y)*p.z); }`)
      .replace("#include <color_fragment>", `diffuseColor.rgb *= vColor.rgb;
{
  vec3 cell = floor(vWorld - vNrm * 0.5);
  diffuseColor.rgb *= 0.94 + 0.10 * h31(cell);
  vec3 f = fract(vWorld);
  vec3 an = abs(vNrm);
  vec2 uv = an.y > 0.5 ? f.xz : (an.x > 0.5 ? f.zy : f.xy);
  vec2 e = min(uv, 1.0 - uv);
  float edge = smoothstep(0.0, 0.07, min(e.x, e.y));
  diffuseColor.rgb *= mix(0.88, 1.0, edge);
}`)
      .replace("#include <emissivemap_fragment>", `#include <emissivemap_fragment>
if (uNight > 0.001) {
  float g = floor(vGlow + 0.5);
  if (g > 30.5) totalEmissiveRadiance += vec3(1.0, 0.86, 0.55) * 1.4 * uNight;
  else if (g > 0.5 && g - 1.0 < uLit * 30.0) totalEmissiveRadiance += vec3(1.0, 0.7, 0.36) * 0.85 * uNight;
}`);
  };
  return m;
}
