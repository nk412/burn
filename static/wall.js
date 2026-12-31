// The wall behind the print: plaster under paint put on with a roller, lit softly from the upper left,
// with the print's own shadow on it and a warm glow while something burns.
import * as THREE from 'three';
import { OUTLINE } from './layers.js';
import { BEAM, LAMP, TOWARD } from './beam.js';

export const BACK = -11; // cm behind the middle of the print, so it can turn without touching
const REACH = 18;        // cm either side of the middle that can catch a shadow
const SIZE = 144;
const SOFT = 0.85;       // cm, how blurred the shadow is
const GRID = 2;          // cm between the white lines
const LINE = 0.05;       // cm, how wide they are
const THICK = 0.09;      // cm, every other one
const ROLLED = 34;       // cm of wall to a tile of surface.png: a roller leaves marks of a few millimetres

/** The colours to choose from: the paint where the light falls, and in the shade. style.css has a
 *  page and buttons to match each. */
export const PAINTS = {
  teal: [[0.235, 0.610, 0.600], [0.066, 0.300, 0.298]],
  brick: [[0.560, 0.170, 0.110], [0.270, 0.055, 0.035]],
  mustard: [[0.800, 0.500, 0.100], [0.420, 0.225, 0.030]],
  black: [[0.060, 0.062, 0.068], [0.016, 0.017, 0.020]],
};

const VERTEX = /* glsl */`
varying vec3 vWorld;
varying float vDepth;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vec4 p = viewMatrix * world;
  vWorld = world.xyz;
  vDepth = -p.z;
  gl_Position = projectionMatrix * p;
}
`;
const FRAGMENT = /* glsl */`
varying vec3 vWorld;
varying float vDepth;
uniform sampler2D uShadow, uSurface;
uniform mat4 uFromLight;
uniform float uStudio, uNight;
uniform vec3 uBright, uDeep; // the paint, in the light and in the shade
uniform float uSpot; // strength of the beam
${BEAM}uniform sampler2D uGlow; // firelight, from light.js
uniform vec2 uGlowHalf;
uniform float uBlur; // cm, how far the lens spreads a point of the wall
const vec3 LAMP = vec3(${LAMP.toArray().map((n) => n.toFixed(2)).join(', ')});
/** The slope of the surface at one size of its bumps. Bumps finer than the lens or the pixels show go. */
vec2 relief(vec2 p, float tile, float seen) {
  float lod = log2(max(1.0, seen * 1024.0 / tile));
  return textureLod(uSurface, p / tile, lod).rg - 0.5;
}
/** How much of a spot is covered by white lines, as seen through the lens. */
float lines(float x) {
  float pixel = fwidth(x), soft = 0.25 * uBlur * uBlur + 0.3 * pixel * pixel;
  float nearest = floor(x / ${GRID.toFixed(2)} + 0.5), sum = 0.0;
  for (float n = nearest - 1.0; n <= nearest + 1.0; n++) {
    float d = x - n * ${GRID.toFixed(2)}, width = mod(n, 2.0) < 0.5 ? ${THICK.toFixed(3)} : ${LINE.toFixed(3)};
    float wide = soft + 0.083 * width * width;
    sum += width * 0.399 / sqrt(wide) * exp(-0.5 * d * d / wide);
  }
  return min(1.0, sum);
}
void main() {
  vec2 p = vWorld.xy, dx = dFdx(p), dy = dFdy(p);
  float seen = length(vec2(max(length(dx), length(dy)), 1.6 * uBlur));
  vec2 slope = 0.46 * relief(p, ${ROLLED.toFixed(1)}, seen)                             // the stipple a roller leaves
    + 0.19 * relief(mat2(0.80, 0.60, -0.60, 0.80) * p + 3.0, 151.0, seen)    // paint that ran a little
    + 0.26 * relief(mat2(0.28, 0.96, -0.96, 0.28) * p, 690.0, seen);         // plaster, never quite flat
  vec2 off = (p - vec2(-7.0, 8.0)) / vec2(14.0, 11.5);
  // Brushed paint is never quite even.
  float uneven = 0.012 * (sin(p.x * 0.41 + 1.3 * sin(p.y * 0.23)) + sin(p.y * 0.37 + p.x * 0.19 + 2.0));
  vec3 paint = mix(uDeep, uBright, clamp(exp(-0.5 * dot(off, off)) + uneven, 0.0, 1.0));
  // White lines, for daytime only.
  float across = lines(p.x), up = lines(p.y);
  paint = mix(paint, vec3(0.25 + 1.1 * dot(paint, vec3(0.333))), 0.37 * (across + up - across * up) * (1.0 - uNight));
  vec4 s = uFromLight * vec4(vWorld, 1.0);
  float shade = texture2D(uShadow, s.xy * 0.5 + 0.5).a;
  // The lamp's light grazes the bumps, and shows them.
  vec3 to = LAMP - vWorld;
  vec3 lamplit = paint * max(0.0, 1.0 + 2.6 * dot(slope, to.xy / to.z)) * (1.0 - 0.62 * shade);
  // With the lamp off, faint light comes evenly from the far side, and shadows are weak.
  vec3 faint = mix(uDeep, uBright, 0.34 + 0.16 * clamp((p.x + p.y * 0.4) / 16.0, -1.0, 1.0) + uneven) * (1.0 - 1.1 * slope.x + 0.4 * slope.y);
  vec3 c = mix(lamplit, faint * (1.0 - 0.30 * shade), uNight) * uStudio;
  if (uSpot > 0.0) c += mix(uBright, vec3(dot(uBright, vec3(0.333))), 0.4) * BEAM_COLOUR * uSpot * TO_BEAM.z * (1.0 + dot(slope, TO_BEAM.xy)) * beamAt(vWorld) * (1.0 - 0.92 * shade);
  // Orange light on teal paint would come out a sickly green, so any paint takes it as if greyer.
  vec3 warmed = mix(paint, vec3(dot(paint, vec3(0.333))), mix(0.55, 0.93, uNight));
  vec2 past = max(abs(p) - uGlowHalf, 0.0);
  float glow = texture2D(uGlow, p / (2.0 * uGlowHalf) + 0.5).r / (1.0 + dot(past, past) / 300.0);
  // The fire stands in front of the middle, so its light grazes the bumps outward from there.
  glow *= max(0.0, 1.0 - 1.6 * dot(slope, p) / (9.0 + length(p)));
  c += warmed * mix(vec3(1.0, 0.39, 0.10), vec3(1.0, 0.31, 0.06), uNight) * mix(1.6 * glow * glow / (glow + 0.12), 1.65 * glow, uNight); // by day only the part near the flames shows
  gl_FragColor = vec4(c, 1.0 / vDepth);
}
`;
const QUAD = /* glsl */`
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;
const BLUR = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage;
uniform vec2 uStep;
void main() {
  float sum = 0.0, total = 0.0;
  for (int i = -26; i <= 26; i++) { // close together, or a thin strip would leave a row of stripes
    float s = float(i) * 0.10, w = exp(-0.5 * s * s);
    sum += min(1.0, texture2D(uImage, vUv + uStep * s).a * 60.0) * w; // paper is 1. The small prints have 1 / depth there, about 1 / 45
    total += w;
  }
  gl_FragColor = vec4(sum / total);
}
`;
const BLUR_AGAIN = BLUR.replace('min(1.0, texture2D(uImage, vUv + uStep * s).a * 60.0)', 'texture2D(uImage, vUv + uStep * s).a');

/** glow: a map of firelight on the wall, covering glowHalf either side of the middle.
 *  surface: the texture of paper, which much enlarged is also that of rolled paint. */
export function createWall(renderer, scene, glow, glowHalf, surface) {
  const target = () => new THREE.WebGLRenderTarget(SIZE, SIZE, { type: THREE.HalfFloatType });
  const seen = target(), half = target(), shadow = target();
  seen.samples = 4; // or the shadow of a thin strip would come and go
  const sun = new THREE.OrthographicCamera(-REACH, REACH, REACH, -REACH, 1, 90);
  sun.position.copy(TOWARD).normalize().multiplyScalar(-45);
  sun.lookAt(0, 0, 0);
  sun.updateMatrixWorld();
  sun.layers.set(OUTLINE); // a shadow needs no more than the outline of the paper
  const material = new THREE.ShaderMaterial({
    vertexShader: VERTEX, fragmentShader: FRAGMENT,
    uniforms: {
      uShadow: { value: shadow.texture }, uSurface: { value: surface },
      uStudio: { value: 1 }, uNight: { value: 0 }, uSpot: { value: 0 }, uGlow: { value: glow }, uGlowHalf: { value: glowHalf }, uBlur: { value: 0 },
      uBright: { value: new THREE.Vector3() }, uDeep: { value: new THREE.Vector3() },
      uFromLight: { value: new THREE.Matrix4().multiplyMatrices(sun.projectionMatrix, sun.matrixWorldInverse) },
    },
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), material);
  mesh.position.z = BACK;
  mesh.frustumCulled = false;
  scene.add(mesh);

  const flat = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const step = SOFT / (2 * REACH);
  const blur = (fragmentShader, from, x, y) => new THREE.ShaderMaterial({
    vertexShader: QUAD, fragmentShader, depthTest: false, depthWrite: false, blending: THREE.NoBlending,
    uniforms: { uImage: { value: from.texture }, uStep: { value: new THREE.Vector2(x, y) } },
  });
  const across = blur(BLUR, seen, step, 0), down = blur(BLUR_AGAIN, half, 0, step);
  const draw = (m, to) => {
    quad.material = m;
    renderer.setRenderTarget(to);
    renderer.render(quad, flat);
  };

  return {
    /** How far the lens spreads each point of the wall, in cm. 0 where the picture gets its blur another way. */
    set blur(value) { material.uniforms.uBlur.value = value; },
    set spot(value) { material.uniforms.uSpot.value = value; },
    /** Paint it. name: one of PAINTS. */
    set paint(name) {
      material.uniforms.uBright.value.fromArray(PAINTS[name][0]);
      material.uniforms.uDeep.value.fromArray(PAINTS[name][1]);
    },
    /** Bring the light, and the shadow if `moved`, up to date. */
    update(studio, night, moved = true) {
      if (moved) {
        mesh.visible = false;
        renderer.setRenderTarget(seen);
        renderer.render(scene, sun);
        mesh.visible = true;
        draw(across, half);
        draw(down, shadow);
      }
      material.uniforms.uStudio.value = studio;
      material.uniforms.uNight.value = night;
    },
  };
}
