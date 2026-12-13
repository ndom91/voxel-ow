// Rain or snow: a few thousand points in a box around the camera target,
// animated entirely in the vertex shader.
import { BufferAttribute, BufferGeometry, Color, Points, ShaderMaterial, Vector3 } from "three";

export function makePrecip() {
  const n = 4000;
  const pos = new Float32Array(n * 3);
  for (let k = 0; k < pos.length; k++) pos[k] = Math.random();
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(pos, 3));
  const uniforms = {
    uTime: { value: 0 }, uSnow: { value: 0 }, uSize: { value: 12 }, uOpacity: { value: 0.5 },
    uCenter: { value: new Vector3() }, uBox: { value: new Vector3(1, 1, 1) }, uColor: { value: new Color(0xc8d4e2) },
  };
  const m = new ShaderMaterial({
    uniforms, transparent: true, depthWrite: false,
    vertexShader: `uniform float uTime, uSnow, uSize; uniform vec3 uCenter, uBox; varying float vA;
void main() {
  vec3 p = position;
  float fall = mix(0.6, 0.06, uSnow) * (0.75 + 0.5 * fract(p.x * 91.7));
  p.y = fract(p.y - uTime * fall);
  p.x = fract(p.x + uSnow * 0.012 * sin(uTime * 1.7 + p.z * 40.0));
  vA = smoothstep(0.0, 0.1, p.y) * smoothstep(1.0, 0.85, p.y);
  gl_Position = projectionMatrix * viewMatrix * vec4(uCenter + (p - 0.5) * uBox, 1.0);
  gl_PointSize = uSize * mix(1.0, 0.6 + 0.8 * fract(p.z * 37.3), uSnow);
}`,
    fragmentShader: `uniform float uSnow, uOpacity; uniform vec3 uColor; varying float vA;
void main() {
  vec2 c = gl_PointCoord - 0.5;
  float a = uSnow > 0.5 ? smoothstep(0.5, 0.15, length(c)) : smoothstep(0.08, 0.0, abs(c.x)) * smoothstep(0.5, 0.15, abs(c.y));
  if (a < 0.01) discard;
  gl_FragColor = vec4(uColor, a * uOpacity * vA);
}`,
  });
  const obj = new Points(g, m);
  obj.frustumCulled = false;
  obj.renderOrder = 20;
  obj.visible = false;
  return {
    obj,
    // w: weather data or null; width: visible world width; dpr: renderer
    // pixel ratio (gl_PointSize is in device pixels).
    update(t, w, center, width, night, dpr = 1) {
      obj.visible = Boolean(w?.precip);
      if (!obj.visible) return;
      const snow = w.precip === "snow";
      uniforms.uTime.value = t;
      uniforms.uSnow.value = snow ? 1 : 0;
      uniforms.uSize.value = (snow ? 5 : 14) * dpr;
      uniforms.uOpacity.value = (snow ? 0.9 : 0.45) * (1 - 0.3 * night);
      uniforms.uCenter.value.copy(center);
      uniforms.uBox.value.set(width * 1.6, width * 0.9, width * 1.6);
      g.setDrawRange(0, Math.round(n * w.amount));
    },
  };
}
