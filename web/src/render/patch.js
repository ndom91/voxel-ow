// Patching three's built-in shaders (three is pinned at 0.170.0). Every
// patch goes through replaceOnce, which throws unless its anchor occurs
// exactly once, so a changed chunk fails loudly instead of silently dropping
// an effect. tests/shaders.test.mjs runs every patch against the installed
// three.

/** src with `anchor` replaced by `replacement`; throws unless the anchor
 *  occurs exactly once. label names the patch in the error. */
export function replaceOnce(src, anchor, replacement, label) {
  const n = src.split(anchor).length - 1;
  if (n !== 1) throw new Error(`shader patch "${label}": ${JSON.stringify(anchor)} found ${n} times, expected once (three.js changed?)`);
  return src.replace(anchor, () => replacement);
}

// Street labels (labels.js): texel edges stay sharp but antialiased when
// magnified, mipmapped when minified (an onBeforeCompile for a map material).
export function pixelMap(shader) {
  shader.fragmentShader = replaceOnce(shader.fragmentShader, "#include <map_fragment>", `
    vec2 texSize = vec2(textureSize(map, 0)), texel = vMapUv * texSize;
    vec2 box = clamp(fwidth(texel), 1e-4, 1.0), t = texel - 0.5 * box;
    vec2 uvPix = (floor(t) + 0.5 + smoothstep(1.0 - box, vec2(1.0), fract(t))) / texSize;
    diffuseColor *= textureGrad(map, uvPix, dFdx(vMapUv), dFdy(vMapUv));`, "label pixel map");
}
