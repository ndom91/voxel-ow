// Rain or snow: a few thousand points in a box around the camera target,
// turned with the camera and sized to the view, animated entirely in the vertex shader, plus a screen veil that greys the
// scene down (rain) or hazes it (snow) behind them.
// - Rain: crisp slanted streaks, about 1.5 device px wide, brightest at the
//   falling end. Snow: square pixel flakes that drift.
// - Point sizes are in device pixels, so they read the same at any zoom; the
//   count follows the amount and the screen area.
import { BufferAttribute, BufferGeometry, Color, Mesh, Points, ShaderMaterial, Vector2, Vector3 } from "three";

const MAX = 9000;

export function makePrecip() {
  const pos = new Float32Array(MAX * 3);
  for (let k = 0; k < pos.length; k++) pos[k] = Math.random();
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(pos, 3));
  const uniforms = {
    uTime: { value: 0 }, uSnow: { value: 0 }, uSize: { value: 12 }, uOpacity: { value: 0.5 }, uLine: { value: 0.1 },
    uCenter: { value: new Vector3() }, uBox: { value: new Vector3(1, 1, 1) }, uFwd: { value: new Vector2(0, 1) }, uColor: { value: new Color(0xc8d4e2) },
  };
  const m = new ShaderMaterial({
    uniforms, transparent: true, depthWrite: false,
    vertexShader: `uniform float uTime, uSnow, uSize; uniform vec3 uCenter, uBox; uniform vec2 uFwd; varying float vA;
void main() {
  vec3 p = position;
  float fall = mix(0.55, 0.05, uSnow) * (0.75 + 0.5 * fract(p.x * 91.7));
  p.y = fract(p.y - uTime * fall);
  // Rain blows a little sideways (matching the streak slant); snow sways.
  p.x = fract(p.x + mix(uTime * fall * 0.12, 0.012 * sin(uTime * 1.7 + p.z * 40.0), uSnow));
  vA = smoothstep(0.0, 0.1, p.y) * smoothstep(1.0, 0.85, p.y);
  // x across the view, z along it (uFwd: the camera's heading on the ground).
  vec3 q = (p - 0.5) * uBox;
  vec3 off = vec3(q.x * uFwd.y + q.z * uFwd.x, q.y, -q.x * uFwd.x + q.z * uFwd.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(uCenter + off, 1.0);
  gl_PointSize = uSize * mix(0.8 + 0.4 * fract(p.z * 53.1), 0.7 + 0.6 * fract(p.z * 37.3), uSnow);
}`,
    fragmentShader: `uniform float uSnow, uOpacity, uLine; uniform vec3 uColor; varying float vA;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float a;
  if (uSnow > 0.5) a = 1.0; // the whole point: a square pixel flake
  else {
    // A thin streak slanted with the wind, fading towards its top.
    if (abs(c.x + c.y * 0.22) > uLine) discard;
    a = smoothstep(-0.5, 0.45, c.y);
  }
  a *= uOpacity * vA;
  if (a < 0.01) discard;
  gl_FragColor = vec4(uColor, a);
}`,
  });
  const obj = new Points(g, m);
  obj.frustumCulled = false;
  obj.renderOrder = 20;
  obj.visible = false;

  // Screen veil: one clip-space triangle over the whole view, drawn after the
  // opaque scene but before labels, halos and boards (renderOrder 0.5).
  const vg = new BufferGeometry();
  vg.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3));
  const veilU = { uColor: { value: new Color() }, uAlpha: { value: 0 } };
  const veil = new Mesh(vg, new ShaderMaterial({
    uniforms: veilU, transparent: true, depthWrite: false, depthTest: false,
    vertexShader: "void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }",
    fragmentShader: "uniform vec3 uColor; uniform float uAlpha; void main() { gl_FragColor = vec4(uColor, uAlpha); }",
  }));
  veil.frustumCulled = false;
  veil.renderOrder = 0.5;
  veil.visible = false;
  obj.add(veil);

  const rainDay = new Color(0xe4ecf6), rainNight = new Color(0xa0b0c8), snowCol = new Color(0xffffff);
  const veilRain = new Color(0x3c4658), veilSnow = new Color(0xe8eef4);
  const dir = new Vector3();
  return {
    obj,
    // w: weather data or null; cam: the (orthographic) camera; ppu: screen
    // px per world unit; dpr: renderer pixel ratio (gl_PointSize is in
    // device pixels).
    update(t, w, cam, center, ppu, night, dpr = 1) {
      obj.visible = veil.visible = Boolean(w?.precip);
      if (!obj.visible) return;
      const snow = w.precip === "snow", amt = w.amount;
      uniforms.uTime.value = t;
      uniforms.uSnow.value = snow ? 1 : 0;
      // Same density per screen pixel on a phone as on a desktop; shorter
      // streaks on small screens.
      const area = Math.min(1.3, Math.max(0.2, (innerWidth * innerHeight) / (1280 * 800)));
      // Flakes: whole device pixels (crisp squares). Streaks ~1.5 px wide.
      const size = snow ? Math.max(2, Math.round(3.5 * dpr)) : 22 * dpr * Math.min(1, Math.max(0.7, Math.sqrt(area)));
      uniforms.uSize.value = size;
      uniforms.uLine.value = Math.max(0.75, 0.75 * dpr) / size;
      uniforms.uOpacity.value = snow ? 0.95 * (1 - 0.25 * night) : 0.75 - 0.12 * night;
      uniforms.uColor.value.copy(snow ? snowCol : rainDay).lerp(rainNight, night * (snow ? 0.4 : 1));
      uniforms.uCenter.value.copy(center);
      // Box: across, the view width plus margin; along, as far as the
      // screen's top and bottom edges reach on the ground, plus room for
      // drops high in the box (they show further up). Sized from the width
      // alone, a portrait phone's bottom quarter got no rain.
      cam.getWorldDirection(dir);
      const sinEl = Math.max(0.3, -dir.y), cosEl = Math.sqrt(1 - sinEl * sinEl);
      const fl = Math.hypot(dir.x, dir.z) || 1;
      uniforms.uFwd.value.set(dir.x / fl, dir.z / fl);
      const width = innerWidth / ppu, height = innerHeight / ppu, tall = width * 0.9;
      const along = 2.2 * (height / 2 + (tall / 2) * cosEl) / sinEl;
      uniforms.uBox.value.set(width * 1.3, tall, along);
      g.setDrawRange(0, Math.round(MAX * (snow ? 0.7 : 1) * amt * area));
      veilU.uColor.value.copy(snow ? veilSnow : veilRain);
      veilU.uAlpha.value = (snow ? 0.1 : 0.2) * (0.5 + 0.5 * amt) * (1 - 0.65 * night);
    },
  };
}
