// A camera with a real aperture. While the print moves it draws one sharp frame.
// Once the print is still it averages many frames taken from points across the
// lens, which gives depth of field and very clean edges. Fire adds its own passes:
// flames and smoke over the print, heat haze, and glare around bright spots.
import * as THREE from 'three';
import { BACK } from './wall.js';
import { nearer, tanHalf } from './lens.js';
import { PHONE } from './phone.js';

const SAMPLES = 160;
const STILL_SAMPLES = 96; // for a paused fire, whose exposures cost more
const MAX_SAMPLES_PER_FRAME = 2;
const SAMPLES_BEFORE_SHOWING = 12; // fewer than this shows ghosted edges
// Radius of the aperture in cm. On a 100 mm macro lens these would be near f/11 and f/4. Closer in, a
// macro photographer stops down, or nothing would be sharp.
const STOPPED_DOWN = 0.42, WIDE_OPEN = 1.15;
const EXPOSURE = 0.86;
const GRAIN = 0.025;
const GRAIN_FRAME = 1000 / 24; // ms that one frame's grain lasts
const GLARE_LEVELS = 6;
// Samples in each blur: enough that a blurred point keeps the clear edge of a disc.
const LENS_TAPS = PHONE ? 72 : 168, FLAME_TAPS = PHONE ? 40 : 90;

const VERTEX = /* glsl */`
varying vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

// What sets glass apart from a perfect lens, for light through one point of it. through: that point,
// from the middle of the lens (0) to its rim (1). field: the place in the picture, from its middle.
// blur: how far the lens spreads that light, in pixels, as what is in focus shows none of this.
const GLASS = /* glsl */`
/** The rim bends light a little too far, so discs are brightest there, with a trace of green behind
 *  the focus and of magenta in front of it. Over the whole lens it adds up to 1. */
vec3 glassRim(vec2 through, float blur, bool behind) {
  vec3 extra = smoothstep(3.0, 9.0, blur) * (behind ? vec3(0.75, 1.15, 0.85) : vec3(1.1, 0.7, 1.0));
  return (1.0 + extra * smoothstep(0.62, 0.95, length(through))) / (1.0 + 0.38 * extra);
}
/** Toward the corners the barrel cuts one side off the disc. */
float glassCut(vec2 through, vec2 field, float blur) {
  return mix(1.0, max(0.02, 1.0 - smoothstep(0.94, 1.06, length(through + field * 0.62))), smoothstep(3.0, 9.0, blur));
}
`;

// Adds one exposure to the average. Alpha counts how much light the barrel let through so far.
const AVERAGE = /* glsl */`
varying vec2 vUv;
uniform sampler2D uNew, uOld, uDepth;
uniform bool uFirst;
uniform vec2 uThrough; // the point on the lens
uniform float uBlur, uFocus, uAspect;
${GLASS}
void main() {
  vec4 old = uFirst ? vec4(0.0) : texture2D(uOld, vUv);
  float near = texture2D(uDepth, vUv).a, blur = abs(uFocus - near) * uBlur;
  float cut = glassCut(uThrough, (vUv - 0.5) * vec2(uAspect, 1.0), blur), total = old.a + cut;
  gl_FragColor = vec4(mix(old.rgb, texture2D(uNew, vUv).rgb * glassRim(uThrough, blur, near < uFocus), cut / total), total);
}
`;

// Based on Khronos PBR Neutral: photo colours stay true and only highlights roll off.
const DEVELOP = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage;
uniform sampler2D uGlare;
uniform float uGlareAmount;
uniform float uExposure;
uniform float uOpen; // 0 stopped down, 1 wide open
uniform float uBurn; // 0 to 1, how much is on fire in the dark
uniform float uNight; // 0 with the lights on, 1 in the dark
uniform float uLightsOff; // the same, but a fire doesn't lower it
uniform vec2 uSize;
uniform vec2 uGrainSeed; // where in the noise this frame's grain comes from
vec3 neutral(vec3 c) {
  const float start = 0.8 - 0.04;
  // Takes off the haze that light leaves on a surface. That haze dims with the room, so
  // in the dark take off less, or shadows turn black and colours too strong.
  float room = clamp(max(mix(1.0, 0.06, uLightsOff), max(c.r, max(c.g, c.b))), 0.0, 1.0);
  float x = min(c.r, min(c.g, c.b)) / room;
  float offset = room * (x < 0.08 ? x - 6.25 * x * x : 0.04);
  c -= offset;
  // Each channel rolls off alone, so bright flame goes orange, yellow, then white.
  const float d = 1.0 - start;
  // Never divide by less than d: at exactly zero the pixel would turn black.
  return mix(c, 1.0 - d * d / max(c + d - start, d), step(start, c));
}
float hash(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
/** Smooth noise around zero, on a tilted grid so that no rows show. */
float clumps(vec2 p, float lane) {
  p = mat2(0.819, 0.574, -0.574, 0.819) * p + 40.0;
  vec2 i = floor(p), f = p - i;
  i += lane * 13.0 + uGrainSeed;
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + 1.0), f.x), f.y) - 0.5;
}
void main() {
  // Lens character: slight colour fringing and falloff toward the corners.
  vec2 off = (vUv - 0.5) * vec2(uSize.x / uSize.y, 1.0);
  float r2 = dot(off, off);
  vec2 fringe = (vUv - 0.5) * r2 * 0.0005;
  vec3 c = vec3(texture2D(uImage, vUv + fringe).r, texture2D(uImage, vUv).g, texture2D(uImage, vUv - fringe).b);
  // Light scattered in the lens, and bounced back through the film, which favours red.
  if (uGlareAmount > 0.0) c += texture2D(uGlare, vUv).rgb * vec3(1.06, 0.92, 0.80) * uGlareAmount;
  float corner = 1.0 + (0.34 + 0.34 * uOpen) * r2;
  c *= uExposure * mix(1.0, 1.0 / (corner * corner), 0.9);
  float lit = step(1e-5, max(c.r, max(c.g, c.b)));
  c = neutral(c);
  // Graded like film of a fire: everything that isn't warm goes quieter and darker, with
  // greenish shadows and golden highlights, so the flames are what glows. White-hot counts as warm.
  // Dim firelight is a deep amber. Strengthen the colour but keep the brightness, so greys stay.
  float most = max(c.r, max(c.g, c.b)), amber = uBurn * uLightsOff * smoothstep(0.05, 0.55, (c.r - c.b) / max(c.r, 1e-5)) * (1.0 - smoothstep(0.04, 0.30, most));
  c = max(mix(vec3(dot(c, vec3(0.22, 0.62, 0.16))), c, 1.0 + 0.30 * amber), 0.0) * vec3(1.0 + 0.10 * amber, 1.0 - 0.13 * amber, 1.0 - 0.60 * amber);
  float before = dot(c, vec3(0.22, 0.62, 0.16)), warm = max(smoothstep(0.12, 0.55, (c.r - 1.3 * c.b) / max(c.r, 0.004)), smoothstep(0.75, 0.95, c.r));
  vec3 film = mix(vec3(before), c, 1.0 - 0.20 * (1.0 - warm)) * mix(0.88, 1.0, warm);
  film *= mix(mix(vec3(0.84, 1.0, 0.95), vec3(1.0), warm), vec3(1.05, 1.0, 0.90), smoothstep(0.0, 0.45, before));
  c = mix(c, film, uBurn);
  // What is barely lit looks as it does to the eye: low in contrast, with faded, bluish colour.
  float dim = mix(uNight, uLightsOff, 0.35) * (1.0 - smoothstep(0.015, 0.16, max(c.r, max(c.g, c.b))));
  float grey = max(dot(c, vec3(0.22, 0.62, 0.16)), 1e-5);
  c = mix(c, grey * vec3(0.86, 1.0, 1.14), 0.30 * dim);
  c = c * pow((grey + 0.0012) / 0.013, -0.30 * dim) + vec3(0.0009, 0.0011, 0.0014) * dim * lit;
  c = mix(c * 12.92, 1.055 * pow(max(c, 0.0), vec3(1.0 / 2.4)) - 0.055, step(0.0031308, c));
  // Film grain: soft clumps of two sizes, strongest in the mid tones and with little colour.
  vec2 g = gl_FragCoord.xy / max(1.0, uSize.y / 1100.0);
  float tone = dot(c, vec3(0.3, 0.6, 0.1));
  vec3 grain = vec3(clumps(g / 1.35, 0.0) + 0.55 * clumps(g / 2.9, 5.0));
  grain += 0.30 * vec3(clumps(g / 1.6, 11.0), clumps(g / 1.6, 17.0), clumps(g / 1.6, 23.0));
  c += lit * grain * ${GRAIN} * (1.0 - 0.4 * uNight) * smoothstep(0.0, 0.14 - 0.05 * uNight, tone) * (1.0 - 0.7 * tone);
  // Dither away banding, but leave the background pure black.
  c += lit * (hash(gl_FragCoord.xy) + hash(gl_FragCoord.xy + 71.7) - 1.0) / 255.0;
  gl_FragColor = vec4(c, 1.0);
}
`;

/** GLSL for a list of `count` points spread evenly over a disc of radius 1. They are the same for
 *  every pixel, so they are worked out here and not in the shader. */
const disc = (name, count) => `const vec2 ${name}[${count}] = vec2[${count}](${Array.from({ length: count }, (_, i) => {
  const r = Math.sqrt((i + 0.5) / count), a = i * 2.3999632;
  return `vec2(${(Math.cos(a) * r).toFixed(8)}, ${(Math.sin(a) * r).toFixed(8)})`;
}).join(', ')});`;

// Flames and smoke fill only part of the picture, and blurring nothing still takes time. BUSY marks
// each small block of an image that has something in it, and REACHED each block near enough to one
// for a blur to bring it in. The rest can be skipped.
const BLOCK = 12;
const BUSY = /* glsl */`
uniform sampler2D uImage;
uniform vec4 uParts; // which channels to look at
uniform vec2 uBlocks;
void main() {
  vec2 size = vec2(textureSize(uImage, 0)), from = floor(floor(gl_FragCoord.xy) / uBlocks * size);
  float sum = 0.0;
  // Each read lies on the corner between four pixels, so it takes in all of them.
  for (int y = 0; y < ${BLOCK / 2 + 2}; y++) for (int x = 0; x < ${BLOCK / 2 + 2}; x++)
    sum += dot(textureLod(uImage, (from + 2.0 * vec2(x, y)) / size, 0.0), uParts);
  gl_FragColor = vec4(sum > 0.0 ? 1.0 : 0.0);
}
`;
const REACHED = /* glsl */`
uniform sampler2D uImage;
uniform ivec2 uReach; // in blocks
void main() {
  ivec2 size = textureSize(uImage, 0), here = ivec2(gl_FragCoord.xy);
  ivec2 lo = max(here - uReach, ivec2(0)), hi = min(here + uReach, size - 1);
  float busy = 0.0;
  for (int y = lo.y; y <= hi.y; y++) for (int x = lo.x; x <= hi.x; x++) busy = max(busy, texelFetch(uImage, ivec2(x, y), 0).r);
  gl_FragColor = vec4(busy);
}
`;

// Lay the gas over the scene. Hot air bends the view behind it.
const COMBINE = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage, uGas, uHaze, uBusy;
uniform vec2 uStep;
uniform float uBlur, uFocus;
uniform float uDark; // 0 with the lights on, 1 with them off
${GLASS}
${disc('NEAR', 8)}
${disc('WIDE', FLAME_TAPS)}
void main() {
  if (texture2D(uBusy, vUv).r == 0.0) { gl_FragColor = vec4(texture2D(uImage, vUv).rgb, 1.0); return; }
  float l = texture2D(uHaze, vUv - vec2(uStep.x, 0.0)).r, r = texture2D(uHaze, vUv + vec2(uStep.x, 0.0)).r;
  float d = texture2D(uHaze, vUv - vec2(0.0, uStep.y)).r, u = texture2D(uHaze, vUv + vec2(0.0, uStep.y)).r;
  vec2 bend = clamp(vec2(r - l, u - d), -1.5, 1.5) * uStep * 1.4;
  // Flames stand in front of or behind the focus plane, so they blur too. The gas
  // is drawn at half size with a jittered start, and this also smooths that out.
  // The distance is averaged over a small patch, or the blur would change from pixel to pixel.
  vec4 where = vec4(0.0);
  for (int i = 0; i < 8; i++) where += texture2D(uHaze, vUv + NEAR[i] * uStep * 1.3) / 8.0;
  float near = where.b > 1e-4 ? where.g / where.b : uFocus, blur = clamp(abs(uFocus - near) * uBlur, 3.2, 60.0);
  bool behind = near < uFocus;
  vec2 e = uStep / 6.0 * blur, field = (vUv - 0.5) * vec2(uStep.y / uStep.x, 1.0);
  vec4 gas = vec4(0.0);
  float total = 0.0;
  for (int i = 0; i < ${FLAME_TAPS}; i++) {
    vec2 through = behind ? -WIDE[i] : WIDE[i];
    vec4 light = texture2D(uGas, vUv + WIDE[i] * e);
    light.rgb *= glassRim(through, blur, behind);
    float cut = glassCut(through, field, blur);
    gas += light * cut;
    total += cut;
  }
  gas /= total;
  float sooty = where.a; // it is grey, and dims all colours alike
  // Soot in the flame swallows blue most and red least, so what is behind it turns amber.
  gl_FragColor = vec4(texture2D(uImage, vUv + bend).rgb * pow(vec3(gas.a), mix(vec3(1.0, 1.2, 1.52), vec3(1.0, 1.9, 3.2), uDark)) * sooty + gas.rgb, 1.0);
}
`;

// Depth of field. Alpha holds 1 / depth, so the blur radius in pixels is simply
// uBlur * |1 / focus - 1 / depth|.
const WIDEST = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage;
uniform vec2 uStep;
uniform float uBlur, uFocus, uFirst, uWall;
void main() {
  float most = 0.0;
  if (uFirst > 0.5) {
    for (int j = 0; j < 6; j++) for (int i = 0; i < 6; i++) {
      float near = texture2D(uImage, vUv + (vec2(i, j) - 2.5) / 6.0 * uStep).a;
      if (near > uWall) most = max(most, abs(uFocus - near) * uBlur);
    }
  } else {
    for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) most = max(most, texture2D(uImage, vUv + vec2(i, j) * uStep).r);
  }
  gl_FragColor = vec4(most, 0.0, 0.0, 1.0);
}
`;
// Smoothed edges mix the paper's distance with the void's. Snap them to the nearer
// one, or the blur mistakes a clean edge for something far out of focus.
// Curled char lies close to the paper behind it, so even 1% apart counts as two things.
const NEAREST = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage;
uniform vec2 uStep;
void main() {
  float here = textureLod(uImage, vUv, 0.0).a, most = here;
  if (here > 0.0) {
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) most = max(most, textureLod(uImage, vUv + vec2(i, j) * uStep, 0.0).a);
  }
  gl_FragColor = vec4(most > here * 1.01 ? most : here, 0.0, 0.0, 1.0);
}
`;
// Runs at half size. Alpha of the result is how much blur spills over each spot
// from things in front of it.
const DEFOCUS = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage, uWidest, uNear;
uniform vec2 uStep;
uniform float uBlur, uFocus, uWall;
const int TAPS = ${LENS_TAPS};
${GLASS}
${disc('DISC', LENS_TAPS)}
void main() {
  vec4 here = vec4(vec3(0.0), textureLod(uNear, vUv, 0.0).r);
  here.rgb = textureLod(uImage, vUv, here.a > uWall ? 1.0 : 0.0).rgb;
  float reach = min(texture2D(uWidest, vUv).r, 64.0);
  float own = abs(uFocus - here.a) * uBlur;
  if (reach < 0.6) { gl_FragColor = vec4(here.rgb, 0.0); return; }
  // Wide blurs take colour from smaller copies of the frame, which hides the gaps between taps. Copies
  // any smaller than that would melt the edges of the discs.
  // Every pixel uses the same pattern, or thin bright embers would turn spiky.
  float level = clamp(log2(reach * ${(1.7 / Math.sqrt(LENS_TAPS)).toFixed(3)}), 0.0, 4.0);
  vec3 sum = here.rgb;
  vec3 total = vec3(1.0);
  float spill = 0.0;
  vec2 field = (vUv - 0.5) * vec2(uStep.y / uStep.x, 1.0);
  for (int i = 0; i < TAPS; i++) {
    float r = length(DISC[i]) * reach;
    vec2 at = vUv + DISC[i] * reach * uStep;
    float near = textureLod(uNear, at, 0.0).r;
    // Smaller copies carry light from sharp embers onto the wall next to them. The wall is smooth and needs none.
    vec3 colour = near > 0.0 ? textureLod(uImage, at, near > uWall ? level : 0.0).rgb : vec3(0.0);
    float blur = abs(uFocus - near) * uBlur;
    if (near < here.a) blur = min(blur, own * 1.5); // what lies behind can't spill over
    float reaches = smoothstep(r - 0.75, r + 0.75, blur);
    bool behind = near < uFocus;
    vec2 through = DISC[i] * reach / max(blur, 0.75) * (behind ? -1.0 : 1.0); // the lens turns what lies behind the focus over
    vec3 weight = glassRim(through, blur, behind) * glassCut(through, field, blur);
    sum += mix(sum / total, colour, reaches) * weight;
    total += weight;
    if (near > here.a * 1.01) spill += reaches * smoothstep(4.0, 7.0, blur);
  }
  gl_FragColor = vec4(sum / total, spill / float(TAPS));
}
`;
// Slight blur is done here at full size, where it stays smooth. Heavier blur, and
// the spill from blurred things in front, comes from the half-size pass.
const BLEND = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage, uSoft, uWidest, uNear;
uniform vec2 uStep;
uniform float uBlur, uFocus, uWall;
const int TAPS = 16;
${disc('DISC', 16)}
void main() {
  vec4 here = vec4(textureLod(uImage, vUv, 0.0).rgb, textureLod(uNear, vUv, 0.0).r);
  float reach = min(texture2D(uWidest, vUv).r, 7.0);
  if (reach < 0.6) { gl_FragColor = here; return; }
  float own = abs(uFocus - here.a) * uBlur;
  float level = max(0.0, log2(reach * 0.44)); // fills the gaps between taps
  vec3 sum = here.rgb;
  float total = 1.0;
  for (int i = 0; i < TAPS; i++) {
    float r = length(DISC[i]) * reach;
    vec2 at = vUv + DISC[i] * reach * uStep;
    float near = textureLod(uNear, at, 0.0).r;
    vec4 s = vec4(textureLod(uImage, at, near > uWall ? level : 0.0).rgb, near);
    float blur = abs(uFocus - s.a) * uBlur;
    if (s.a < here.a) blur = min(blur, own * 1.5);
    sum += mix(sum / total, s.rgb, smoothstep(r - 0.75, r + 0.75, blur));
    total += 1.0;
  }
  vec2 e = 0.75 / vec2(textureSize(uSoft, 0));
  vec4 soft = 0.25 * (texture2D(uSoft, vUv + e) + texture2D(uSoft, vUv - e)
    + texture2D(uSoft, vUv + vec2(e.x, -e.y)) + texture2D(uSoft, vUv + vec2(-e.x, e.y)));
  float heavy = max(here.a > 0.0 ? smoothstep(4.0, 9.0, own) : 0.0, smoothstep(0.0, 0.14, soft.a));
  gl_FragColor = vec4(mix(sum / total, soft.rgb, heavy), here.a);
}
`;

const SHRINK = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage;
uniform vec2 uStep;
uniform float uCut;
void main() {
  vec3 c = texture2D(uImage, vUv).rgb * 4.0;
  c += texture2D(uImage, vUv + uStep).rgb + texture2D(uImage, vUv - uStep).rgb;
  c += texture2D(uImage, vUv + uStep * vec2(1.0, -1.0)).rgb + texture2D(uImage, vUv + uStep * vec2(-1.0, 1.0)).rgb;
  c /= 8.0;
  if (uCut > 0.0) {
    float peak = max(c.r, max(c.g, c.b));
    c *= max(0.0, peak - uCut) / max(peak, 1e-4);
    c = min(c, vec3(12.0));
  }
  gl_FragColor = vec4(c, 1.0);
}
`;

// Gaussian blur in one direction. uStep is its standard deviation.
const SOFTEN = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage, uBusy;
uniform vec2 uStep;
void main() {
  if (texture2D(uBusy, vUv).r == 0.0) { gl_FragColor = vec4(0.0); return; }
  vec4 sum = vec4(0.0);
  float total = 0.0;
  for (int i = -6; i <= 6; i++) {
    float s = float(i) * 0.42, w = exp(-0.5 * s * s);
    sum += texture2D(uImage, vUv + uStep * s) * w;
    total += w;
  }
  gl_FragColor = sum / total;
}
`;

const SPREAD = /* glsl */`
varying vec2 vUv;
uniform sampler2D uImage, uBase;
uniform vec2 uStep;
void main() {
  vec3 c = vec3(0.0);
  for (int j = -1; j <= 1; j++)
    for (int i = -1; i <= 1; i++)
      c += texture2D(uImage, vUv + vec2(i, j) * uStep).rgb * float((2 - abs(i)) * (2 - abs(j)));
  gl_FragColor = vec4(texture2D(uBase, vUv).rgb + c / 16.0 * 0.85, 1.0);
}
`;

export function createCamera(canvas, scene, fov) {
  const renderer = new THREE.WebGLRenderer({
    canvas, antialias: false, alpha: false, preserveDrawingBuffer: true, powerPreference: 'high-performance',
  });
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace; // DEVELOP encodes sRGB itself
  renderer.setClearColor(0x000000, 0); // alpha is 1 / depth, so 0 means the void
  renderer.autoClear = true;

  let wideOpen; // WIDE_OPEN, for this lens
  const lens = new THREE.PerspectiveCamera(fov, 1, 0.3, 400);
  const full = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: 4,
    generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  // Averaging smooths edges by itself, so its frames skip multisampling.
  const single = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType });
  const sumType = renderer.extensions.has('EXT_color_buffer_float') ? THREE.FloatType : THREE.HalfFloatType;
  const flat = {
    type: sumType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  };
  let sum = new THREE.WebGLRenderTarget(1, 1, flat);
  let spare = new THREE.WebGLRenderTarget(1, 1, flat);

  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const pass = (fragmentShader, uniforms) => new THREE.ShaderMaterial({
    vertexShader: VERTEX, fragmentShader, uniforms, depthTest: false, depthWrite: false,
  });
  const average = pass(AVERAGE, { uNew: { value: null }, uOld: { value: null }, uDepth: { value: null }, uFirst: { value: true },
    uThrough: { value: new THREE.Vector2() }, uBlur: { value: 0 }, uFocus: { value: 0 }, uAspect: { value: 1 } });
  const combine = pass(COMBINE, { uImage: { value: null }, uGas: { value: null }, uHaze: { value: null }, uBusy: { value: null },
    uStep: { value: new THREE.Vector2() }, uBlur: { value: 0 }, uFocus: { value: 0 }, uDark: { value: 0 } });
  const develop = pass(DEVELOP, { uImage: { value: null }, uGlare: { value: null }, uGlareAmount: { value: 0 }, uSize: { value: new THREE.Vector2() }, uGrainSeed: { value: new THREE.Vector2() }, uExposure: { value: EXPOSURE }, uNight: { value: 0 }, uOpen: { value: 0 }, uBurn: { value: 0 }, uLightsOff: { value: 0 } });
  const lensUniforms = () => ({ uImage: { value: null }, uWidest: { value: null }, uNear: { value: null }, uStep: { value: new THREE.Vector2() },
    uBlur: { value: 0 }, uFocus: { value: 0 }, uFirst: { value: 0 }, uWall: { value: 0 } });
  const nearest = pass(NEAREST, { uImage: { value: null }, uStep: { value: new THREE.Vector2() } });
  const widest = pass(WIDEST, lensUniforms());
  const defocus = pass(DEFOCUS, lensUniforms());
  const blend = pass(BLEND, { ...lensUniforms(), uSoft: { value: null } });
  const shrink = pass(SHRINK, { uImage: { value: null }, uStep: { value: new THREE.Vector2() }, uCut: { value: 0 } });
  const spread = pass(SPREAD, { uImage: { value: null }, uBase: { value: null }, uStep: { value: new THREE.Vector2() } });
  const soft = { type: THREE.HalfFloatType, depthBuffer: false };
  const blurred = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const halfSize = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const reachA = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, depthBuffer: false });
  const reachB = reachA.clone();
  const nearness = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, format: THREE.RedFormat, depthBuffer: false,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
  const soften = pass(SOFTEN, { uBusy: { value: null }, uImage: { value: null }, uStep: { value: new THREE.Vector2() } });
  const overlay = pass(SOFTEN, { uBusy: { value: null }, uImage: { value: null }, uStep: { value: new THREE.Vector2() } });
  Object.assign(overlay, { transparent: true, blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor });
  let veil = null, veilSpare = null; // smoke, at half size
  let mixed = null; // the fire passes' own buffers, made on first use
  const down = [], up = [];
  function sizeFireBuffers() {
    mixed ??= new THREE.WebGLRenderTarget(1, 1, soft);
    if (mixed.width === full.width && mixed.height === full.height) return;
    mixed.setSize(full.width, full.height);
    veil ??= new THREE.WebGLRenderTarget(1, 1, { ...soft, samples: 4 });
    veilSpare ??= new THREE.WebGLRenderTarget(1, 1, soft);
    for (const t of [veil, veilSpare]) t.setSize(Math.ceil(full.width / 2), Math.ceil(full.height / 2));
    for (let i = 0; i < GLARE_LEVELS; i++) {
      down[i] ??= new THREE.WebGLRenderTarget(1, 1, soft);
      up[i] ??= new THREE.WebGLRenderTarget(1, 1, soft);
      const w = Math.max(2, full.width >> (i + 1)), h = Math.max(2, full.height >> (i + 1));
      down[i].setSize(w, h);
      up[i].setSize(w, h);
    }
  }
  const drawQuad = (material, target) => {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quad, quadCamera);
  };

  const busy = pass(BUSY, { uImage: { value: null }, uParts: { value: new THREE.Vector4() }, uBlocks: { value: new THREE.Vector2() } });
  const reached = pass(REACHED, { uImage: { value: null }, uReach: { value: new THREE.Vector2() } });
  const createMap = () => [0, 1].map(() => new THREE.WebGLRenderTarget(1, 1, { type: THREE.UnsignedByteType, format: THREE.RedFormat,
    depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }));
  const gasMap = createMap(), smokeMap = createMap();
  /** Map which blocks of an image have anything in them, or lie within x, y of its pixels of one that has. */
  function mapBusy([marks, wide], image, parts, x, y) {
    const { width, height } = image.image, w = Math.ceil(width / BLOCK), h = Math.ceil(height / BLOCK);
    for (const t of [marks, wide]) t.setSize(w, h);
    busy.uniforms.uImage.value = image;
    busy.uniforms.uParts.value.set(...parts);
    busy.uniforms.uBlocks.value.set(w, h);
    drawQuad(busy, marks);
    reached.uniforms.uImage.value = marks.texture;
    reached.uniforms.uReach.value.set(Math.ceil((x + 2) * w / width), Math.ceil((y + 2) * h / height));
    drawQuad(reached, wide);
    return wide.texture;
  }

  let open = 0; // how far the aperture is open
  const lensRadius = (focus) => Math.min(STOPPED_DOWN + (wideOpen - STOPPED_DOWN) * open, (0.034 + 0.016 * open) * focus);
  /** Blur in pixels, for each unit that 1 / distance is off. */
  const blurScale = () => lensRadius(place.focus) * full.height / (2 * tanHalf(fov));
  const place = { x: 0, y: 0, z: 40, focus: 40 };
  let exposing = null; // passes when the chip has finished the last exposure of a paused fire
  let count = 0;
  let sharpness = 1; // fraction of full resolution
  let perFrame = 2; // lowered on slow GPUs so the page stays responsive

  /** Expose one frame through a point on the lens, keeping the focus plane fixed. */
  function expose(target, lensX, lensY, jitterX, jitterY) {
    lens.position.set(place.x + lensX, place.y + lensY, place.z);
    lens.updateProjectionMatrix();
    const p = lens.projectionMatrix.elements;
    p[8] += -p[0] * lensX / place.focus + jitterX * 2 / target.width;
    p[9] += -p[5] * lensY / place.focus + jitterY * 2 / target.height;
    lens.projectionMatrixInverse.copy(lens.projectionMatrix).invert();
    renderer.setRenderTarget(target);
    renderer.render(scene, lens);
  }

  /** Blur what is out of focus in the sharp frame. share: how much of the lens's full blur to give it. */
  function focusLens(share = 1) {
    const blur = blurScale() * share;
    for (const m of [widest, defocus, blend, combine]) {
      m.uniforms.uBlur.value = blur;
      m.uniforms.uFocus.value = 1 / place.focus;
    }
    nearest.uniforms.uImage.value = full.texture;
    nearest.uniforms.uStep.value.set(1 / full.width, 1 / full.height);
    drawQuad(nearest, nearness);
    for (const m of [defocus, blend]) m.uniforms.uNear.value = nearness.texture;
    const u = widest.uniforms;
    u.uImage.value = full.texture;
    u.uFirst.value = 1;
    // The wall is smooth, so blurring it would change nothing and cost a lot.
    for (const m of [widest, defocus, blend]) m.uniforms.uWall.value = 1.03 / (place.z - BACK);
    u.uStep.value.set(1 / reachA.width, 1 / reachA.height);
    drawQuad(widest, reachA);
    u.uImage.value = reachA.texture;
    u.uFirst.value = 0;
    drawQuad(widest, reachB);
    defocus.uniforms.uImage.value = full.texture;
    defocus.uniforms.uWidest.value = reachB.texture;
    defocus.uniforms.uStep.value.set(1 / full.width, 1 / full.height);
    drawQuad(defocus, halfSize);
    blend.uniforms.uImage.value = full.texture;
    blend.uniforms.uSoft.value = halfSize.texture;
    blend.uniforms.uWidest.value = reachB.texture;
    blend.uniforms.uStep.value.set(1 / full.width, 1 / full.height);
    drawQuad(blend, blurred);
    return blur;
  }

  /** Add a frame to the average. scene: the frame that holds its distances. (x, y): the point on the
   *  lens it was taken through, from -1 to 1. */
  function addExposure(frame, scene, x, y) {
    const u = average.uniforms;
    u.uNew.value = frame.texture;
    u.uDepth.value = scene.texture;
    u.uOld.value = sum.texture;
    u.uFirst.value = count === 0;
    u.uThrough.value.set(x, y);
    u.uBlur.value = blurScale();
    u.uFocus.value = 1 / place.focus;
    u.uAspect.value = full.width / full.height;
    drawQuad(average, spare);
    [sum, spare] = [spare, sum];
    count++;
  }

  /** Smoke is drawn as thin sheets. Blurring them by a millimetre or two gives them thickness. */
  function laySmoke(smoke, scene, gas) {
    const u = smoke.material.uniforms;
    u.uScene.value = scene.texture;
    u.uSize.value.set(veil.width, veil.height);
    u.uHide.value = gas.hides;
    u.uDark.value = combine.uniforms.uDark.value;
    renderer.setRenderTarget(veil);
    renderer.render(smoke.parent, lens);
    const spread = Math.min(26, Math.max(0.7, (0.19 - 0.09 * u.uDark.value) * veil.height / (2 * tanHalf(fov)) / place.focus));
    const reach = 0.42 * 6 * spread * (spread > 4 ? 1.3 : 1);
    soften.uniforms.uBusy.value = overlay.uniforms.uBusy.value = mapBusy(smokeMap, veil.texture, [1, 1, 1, 1], reach, reach);
    // A wide blur skips pixels, and fine lines in the smoke would come through as stripes. Take them off first.
    for (const size of spread > 4 ? [spread * 0.3, spread] : [spread]) {
      soften.uniforms.uImage.value = veil.texture;
      soften.uniforms.uStep.value.set(size / veil.width, 0);
      drawQuad(soften, veilSpare);
      if (size === spread) break;
      soften.uniforms.uImage.value = veilSpare.texture;
      soften.uniforms.uStep.value.set(0, size / veil.height);
      drawQuad(soften, veil);
    }
    renderer.autoClear = false;
    overlay.uniforms.uImage.value = veilSpare.texture;
    overlay.uniforms.uStep.value.set(0, spread / veil.height);
    drawQuad(overlay, mixed);
    renderer.autoClear = true;
  }

  /** Gas, smoke, embers and ash over `image`, into `mixed`. blur: how strongly to blur the gas
   *  here, and speckBlur the embers. */
  function layFire(image, scene, gas, { specks, smoke }, blur, speckBlur = blur) {
    const u = combine.uniforms;
    u.uImage.value = image.texture;
    [u.uGas.value, u.uHaze.value] = gas.textures;
    // One step is 6 pixels of the picture, whatever size the gas was drawn at.
    u.uStep.value.set(6 / full.width, 6 / full.height);
    u.uBlur.value = blur;
    // The widest blur in COMBINE is 60 pixels of the picture. Wherever there is any gas, there is haze.
    const { width, height } = gas.textures[1].image;
    u.uBusy.value = mapBusy(gasMap, gas.textures[1], [1, 0, 0, 0], 60 * width / full.width, 60 * height / full.height);
    drawQuad(combine, mixed);
    if (smoke.visible) laySmoke(smoke, scene, gas);
    // Embers and ash carry their own focus blur and motion streaks.
    const s = specks.material.uniforms;
    s.uScene.value = scene.texture;
    s.uSize.value.set(full.width, full.height);
    s.uBlur.value = speckBlur;
    s.uFocus.value = 1 / place.focus;
    renderer.autoClear = false;
    renderer.setRenderTarget(mixed);
    renderer.render(specks.parent, lens);
    renderer.autoClear = true;
  }

  /** The bright parts of an image, spread wide. */
  function glareFrom(image) {
    let u = shrink.uniforms;
    for (let i = 0; i < GLARE_LEVELS; i++) {
      const from = i ? down[i - 1] : image;
      u.uImage.value = from.texture;
      u.uStep.value.set(1 / from.width, 1 / from.height);
      u.uCut.value = i ? 0 : 1.0;
      drawQuad(shrink, down[i]);
    }
    u = spread.uniforms;
    let wide = down[GLARE_LEVELS - 1];
    for (let i = GLARE_LEVELS - 2; i >= 0; i--) {
      u.uImage.value = wide.texture;
      u.uBase.value = down[i].texture;
      u.uStep.value.set(1 / wide.width, 1 / wide.height);
      drawQuad(spread, up[i]);
      wide = up[i];
    }
    return wide;
  }

  let glare = null, glareTurn = 0;
  let grainFrame = 0;
  /** Each frame of film has its own grain. Take it from an unrelated place in the noise, as
   *  steps in one direction would look like the grain sliding. */
  function changeGrain() {
    const frame = Math.floor(performance.now() / GRAIN_FRAME);
    if (frame === grainFrame) return;
    grainFrame = frame;
    develop.uniforms.uGrainSeed.value.set(Math.floor(Math.random() * 3000), Math.floor(Math.random() * 3000));
  }

  /** still: the picture has settled, so its grain stays as it is. */
  function show(image, glare = null, still = false) {
    develop.uniforms.uSize.value.set(full.width, full.height);
    if (!still) changeGrain();
    develop.uniforms.uGlare.value = glare?.texture ?? null;
    develop.uniforms.uGlareAmount.value = glare ? 0.05 + 0.11 * combine.uniforms.uDark.value : 0;
    develop.uniforms.uImage.value = image.texture;
    drawQuad(develop, null);
  }

  /** angle: the new lens, if it changed. */
  function resize(angle = fov) {
    fov = lens.fov = angle;
    wideOpen = WIDE_OPEN / nearer(fov); // from nearer by, the same aperture would blur more
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2) * sharpness);
    renderer.setSize(canvas.clientWidth, canvas.clientHeight, false);
    const { width, height } = renderer.domElement;
    for (const target of [full, single, sum, spare, blurred, nearness]) target.setSize(width, height);
    halfSize.setSize(Math.ceil(width / 2), Math.ceil(height / 2));
    for (const target of [reachA, reachB]) target.setSize(Math.ceil(width / 20), Math.ceil(height / 20));
    lens.aspect = width / height;
    count = 0;
  }
  resize();

  return {
    renderer,
    get sharpness() { return sharpness; },
    /** How strongly to grade the colours like film of a fire at night, 0 to 1. */
    set burning(value) { develop.uniforms.uBurn.value = value; },
    /** Which flames to draw: 0 for those of a lit room, 1 for those of the dark. */
    set dark(value) { combine.uniforms.uDark.value = value; },
    /** The aperture: 0 stopped down, so nearly all is sharp, and 1 wide open. */
    set open(value) { open = develop.uniforms.uOpen.value = value; },
    /** 0 with the lights on, 1 with them off, whether or not anything burns. */
    set lightsOff(value) { develop.uniforms.uLightsOff.value = value; },
    /** 0 with the lights on, 1 in the dark. */
    set night(value) { develop.uniforms.uNight.value = value; },
    setSharpness(value) {
      if (value === sharpness) return;
      sharpness = value;
      resize();
    },
    maxTextureSize: renderer.capabilities.maxTextureSize,
    resize,
    place(x, y, z, focus) { Object.assign(place, { x, y, z, focus }); },
    /** How far the lens spreads a point at height z, in cm. */
    blurAt(z) { return lensRadius(place.focus) * Math.abs((place.z - z) / place.focus - 1); },
    /** Pixels covered by 1 cm at a distance of 1 cm. */
    get pixelScale() { return full.height / (2 * tanHalf(fov)); },

    /** One frame with flames and smoke. */
    renderFire(fire, loose) {
      count = 0;
      sizeFireBuffers();
      expose(full, 0, 0, 0, 0);
      const gas = fire.draw(full, lens, combine.uniforms.uDark.value);
      const blur = focusLens();
      layFire(blurred, full, gas, loose, blur);
      if (!PHONE || !glare || glareTurn++ % 2 === 0 || glare.width !== Math.max(2, full.width >> 1)) glare = glareFrom(mixed);
      show(mixed, glare);
    },

    /** Nothing is moving, so keep adding exposures through different points on the
     *  lens. Their average has a real lens's blur, and clean edges everywhere.
     *  Returns false if the graphics chip is still busy with the last one: any more queued up
     *  would hold back the next movement. */
    refineFire(fire, loose) {
      if (count >= STILL_SAMPLES) return true;
      const gl = renderer.getContext();
      if (exposing && gl.getSyncParameter(exposing, gl.SYNC_STATUS) === gl.UNSIGNALED) return false;
      gl.deleteSync(exposing);
      sizeFireBuffers();
      const n = count + 0.5;
      const out = Math.sqrt((n * 0.7548776662) % 1), radius = 0.93 * lensRadius(place.focus) * out;
      const angle = 2 * Math.PI * ((n * 0.5698402910) % 1);
      const x = radius * Math.cos(angle), y = radius * Math.sin(angle);
      const jx = ((n * 0.8191725134) % 1) - 0.5, jy = ((n * 0.6710436067) % 1) - 0.5;
      expose(full, x, y, jx, jy);
      // Each exposure moves a blurred ember to another spot in its disc. A little blur joins the spots up.
      focusLens(0.36);
      const tan = tanHalf(fov);
      const gas = fire.draw(full, lens, combine.uniforms.uDark.value, {
        x: -x / place.focus + jx * 2 / full.width * tan * lens.aspect,
        y: -y / place.focus + jy * 2 / full.height * tan,
        jitter: (n * 0.6180339887) % 1,
      });
      layFire(blurred, full, gas, loose, 0, blurScale() * 0.36);
      addExposure(mixed, full, out * Math.cos(angle), out * Math.sin(angle));
      if (count >= SAMPLES_BEFORE_SHOWING && (count % 4 === 0 || count === STILL_SAMPLES)) show(sum, glareFrom(sum), true);
      exposing = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.flush();
      return true;
    },

    renderMoving() {
      count = 0;
      expose(full, 0, 0, 0, 0);
      focusLens();
      show(blurred);
    },
    refine(frameSeconds) {
      if (count >= SAMPLES) return; // finished: draw nothing until something moves
      if (count > 0) {
        if (frameSeconds > 0.024) perFrame = Math.max(1, perFrame - 1);
        else if (frameSeconds < 0.018) perFrame = Math.min(MAX_SAMPLES_PER_FRAME, perFrame + 1);
      }
      for (let i = 0; i < perFrame; i++) {
        // R2 low-discrepancy points, mapped to a disc for the lens.
        const n = count + 0.5;
        const out = Math.sqrt((n * 0.7548776662) % 1), radius = lensRadius(place.focus) * out;
        const angle = 2 * Math.PI * ((n * 0.5698402910) % 1);
        expose(single, radius * Math.cos(angle), radius * Math.sin(angle),
          ((n * 0.8191725134) % 1) - 0.5, ((n * 0.6710436067) % 1) - 0.5);
        addExposure(single, single, out * Math.cos(angle), out * Math.sin(angle));
      }
      if (count >= SAMPLES_BEFORE_SHOWING) show(sum, null, true);
    },
  };
}
