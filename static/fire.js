// Flames: a 3D gas simulation on the GPU, drawn by marching rays
// through it. Each 3D field is stored as a flat sheet of 64 tiles. The simulated
// box follows the fire and grows with it, so a small flame gets fine cells.
import * as THREE from 'three';
import { createFirelight } from './light.js';
import { nearer, tanHalf } from './lens.js';
import { PHONE } from './phone.js';

// A phone shows the flames so small that a coarser grid looks the same.
const N = PHONE ? new THREE.Vector3(64, 128, 48) : new THREE.Vector3(96, 176, 64);
const TILES = 8;
// Passes over the pressure, and how far each one goes toward its answer. Uneven steps like these
// (after Chebyshev) reach as far as twice as many even ones.
const PRESSURE_STEPS = PHONE ? [0.51, 6.83, 0.62, 2.03, 0.95] : [0.51, 7.55, 0.58, 2.64, 0.77, 1.24];
const MIN_CELL = PHONE ? 0.15 : 0.125; // cm
const HEADROOM = 22;    // cm of height to simulate beyond the fire itself, so tall flames end by themselves
const VOLUME_SCALE = 0.5;
const MARCH_STEPS = 180;
const CLOSE = 9, FAR = 36; // cm from the camera to the print, through a 20° lens: all the fine detail in the flames, and none of it
export const LEAN = 0.25; // how far flames and smoke lean with the wind, to the right, for each cm they rise

const QUAD_VERTEX = /* glsl */`
out vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const ATLAS = /* glsl */`
precision highp float;
precision highp int;
const ivec3 N = ivec3(${N.x}, ${N.y}, ${N.z});
const vec3 NF = vec3(N);
const int TILES = ${TILES};
/** Upright patterns, leaned with the wind. */
vec3 leaned(vec3 p) { return vec3(p.x - ${LEAN.toFixed(3)} * p.y, p.yz); }
const vec2 SIZE = vec2(N.xy * TILES);
ivec3 cellHere() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  ivec2 tile = p / N.xy;
  return ivec3(p - tile * N.xy, tile.y * TILES + tile.x);
}
ivec2 flatten3(ivec3 c) { return ivec2(c.z % TILES, c.z / TILES) * N.xy + c.xy; }
bool outside(ivec3 c) { return any(lessThan(c, ivec3(0))) || any(greaterThanEqual(c, N)); }
vec4 cellAt(sampler2D t, ivec3 c) { return texelFetch(t, flatten3(clamp(c, ivec3(0), N - 1)), 0); }
// g is in cells; cell centres are at .5
vec4 smoothAt(sampler2D t, vec3 g) {
  vec2 xy = clamp(g.xy, vec2(0.5), NF.xy - 0.5);
  float z = clamp(g.z - 0.5, 0.0, NF.z - 1.0);
  float z0 = floor(z), z1 = min(z0 + 1.0, NF.z - 1.0);
  vec2 a = (vec2(mod(z0, float(TILES)), floor(z0 / float(TILES))) * NF.xy + xy) / SIZE;
  vec2 b = (vec2(mod(z1, float(TILES)), floor(z1 / float(TILES))) * NF.xy + xy) / SIZE;
  return mix(texture(t, a), texture(t, b), z - z0);
}
float insideBox(vec3 g) {
  vec3 d = min(g, NF - g);
  return step(0.0, min(d.x, min(d.y, d.z)));
}
`;

// Drops gas, heat and the paper's own surface into the grid, one point at a time.
const SPLAT_VERTEX = /* glsl */`
precision highp float;
uniform sampler2D uPos;
uniform sampler2D uBurn;
uniform sampler2D uLabels;
uniform ivec2 uGrid;
uniform vec2 uHalf;
uniform float uId;
uniform vec3 uMin;
uniform float uCell;
uniform float uAmount;
uniform float uSeed, uTime;
uniform highp sampler3D uAir;
flat out vec4 vSource;
flat out vec4 vSurface;
const vec3 NF = vec3(${N.x}.0, ${N.y}.0, ${N.z}.0);
float hash(float n) { return fract(sin(n) * 43758.5453); }
vec3 at(ivec2 c) { return texelFetch(uPos, clamp(c, ivec2(0), uGrid - 1), 0).xyz; }
void main() {
  gl_PointSize = 1.0;
  gl_Position = vec4(9.0, 9.0, 9.0, 1.0);
  vSource = vSurface = vec4(0.0);
  vec2 s = position.xy * uHalf;
  vec2 uvS = position.xy * 0.5 + 0.5;
  vec2 f = uvS * vec2(uGrid - 1);
  if (abs(texelFetch(uLabels, ivec2(f + 0.5), 0).r * 255.0 - uId) > 0.5) return;
  vec4 burn = texture(uBurn, uvS);
  float t = burn.r * 2.0;
  if (burn.b < 0.12) return;
  float side = position.z;
  float gas = burn.g * clamp((t - 0.42) * 3.2, 0.0, 1.0) * (0.12 + burn.g);
  float glow = (1.0 - burn.g) * smoothstep(0.25, 0.9, t);
  float scorch = smoothstep(0.16, 0.4, t) * burn.g;
  if (side != 0.0 && gas + glow + scorch < 0.004) return;

  ivec2 c = ivec2(floor(f));
  vec2 w = f - vec2(c);
  vec3 a = at(c), b = at(c + ivec2(1, 0)), d = at(c + ivec2(0, 1)), e = at(c + ivec2(1, 1));
  vec3 p = mix(mix(a, b, w.x), mix(d, e, w.x), w.y);
  vec3 n = normalize(cross(b - a + 1e-5, d - a + vec3(0.0, 1e-5, 0.0)));
  p = (modelMatrix * vec4(p, 1.0)).xyz;
  n = normalize(mat3(modelMatrix) * n);

  float patchy = texture(uAir, vec3(p.xy / 0.62 + vec2(0.0, -uTime * 1.3), uTime * 2.8 + p.z / 0.62) / 32.0).x;
  float lick = smoothstep(0.36, 0.66, patchy);
  // Fire creeping down or sideways is a line thinner than a cell of the grid. Make up
  // for the gas that gets spread out, or its flame would drop out of sight.
  vec2 hop = 0.04 / uHalf;
  float thin = length(vec2(
    texture(uBurn, uvS + vec2(hop.x, 0.0)).g - texture(uBurn, uvS - vec2(hop.x, 0.0)).g,
    texture(uBurn, uvS + vec2(0.0, hop.y)).g - texture(uBurn, uvS - vec2(0.0, hop.y)).g)) / 0.16;
  thin = smoothstep(0.7, 3.0, thin) * smoothstep(0.12, 0.20, uCell);
  gas *= mix(0.50 + 1.5 * lick, 2.0 + 1.7 * lick, thin);
  // Pieces drifting away stretch the grid, and larger cells water the gas down further.
  gas *= clamp(uCell / 0.2, 1.0, 1.8);

  float id = float(gl_VertexID);
  vec3 g = (p + n * side * uCell * 1.3 - uMin) / uCell;
  if (side != 0.0) g += vec3(hash(id + uSeed), hash(id * 1.7 + uSeed), hash(id * 2.3 + uSeed)) - 0.5;
  g = floor(g);
  if (any(lessThan(g, vec3(0.0))) || any(greaterThanEqual(g, NF))) return;
  vec2 tile = vec2(mod(g.z, ${TILES}.0), floor(g.z / ${TILES}.0));
  vec2 px = tile * NF.xy + g.xy + 0.5;
  gl_Position = vec4(px / (NF.xy * ${TILES}.0) * 2.0 - 1.0, 0.0, 1.0);
  if (side == 0.0) vSurface = vec4(n, 1.0);
  else vSource = vec4(gas * 0.16 + glow * 0.02, gas, 0.0, 0.0) * uAmount;
}
`;
const SPLAT_FRAGMENT = /* glsl */`
precision highp float;
flat in vec4 vSource;
flat in vec4 vSurface;
layout(location = 0) out vec4 oSource;
layout(location = 1) out vec4 oSurface;
void main() { oSource = vSource; oSurface = vSurface; }
`;

// Moves the gas along its own velocity, burns fuel, and applies forces.
// Scalars: x heat, y fuel, z how recently it left the paper (1 to 0), w fuel burnt this step.
const ADVECT = /* glsl */`
uniform sampler2D uVel, uGas, uSource, uSurface;
uniform highp sampler3D uAir;
uniform vec3 uMin, uOldMin;
uniform float uCell, uOldCell, uDt, uTime, uWind;
uniform vec4 uLighter; // xyz position, w strength
uniform mat3 uCarry;    // how far the print turned since the last step
layout(location = 0) out vec4 oVel;
layout(location = 1) out vec4 oGas;
void main() {
  ivec3 c = cellHere();
  vec3 p = uMin + (vec3(c) + 0.5) * uCell;
  // The air around the print turns with it, so turning never blows the flames off.
  vec3 from = p * uCarry; // the inverse rotation
  vec3 v = smoothAt(uVel, (from - uOldMin) / uOldCell).xyz;
  v = smoothAt(uVel, (from - 0.5 * uDt * v - uOldMin) / uOldCell).xyz;
  vec3 g = (from - uDt * v - uOldMin) / uOldCell;
  float known = insideBox(g);
  vec4 gas = smoothAt(uGas, g) * known;
  vec3 vel = uCarry * smoothAt(uVel, g).xyz * known;

  // The splats land on single cells, so blur them before use.
  vec3 at = vec3(c) + 0.5;
  vec4 source = 0.25 * (smoothAt(uSource, at + vec3(0.8, 0.8, 0.5)) + smoothAt(uSource, at + vec3(-0.8, -0.8, 0.5))
    + smoothAt(uSource, at + vec3(0.8, -0.8, -0.5)) + smoothAt(uSource, at + vec3(-0.8, 0.8, -0.5)));
  gas.xy += source.xy;
  gas.y = min(gas.y, 1.6);
  gas.z = max(gas.z * exp(-uDt * 48.0), min(1.0, source.y * 10.0));

  if (uLighter.w > 0.0) {
    vec3 d = (p - uLighter.xyz) / vec3(0.24, 0.30, 0.24);
    float jet = exp(-dot(d, d)) * uLighter.w;
    gas.y += jet * uDt * 26.0;
    gas.x = max(gas.x, jet * 0.9);
    vel.y += jet * uDt * 900.0;
  }

  float burnt = gas.y * (1.0 - exp(-uDt * 15.0)) * smoothstep(0.05, 0.3, gas.x);
  gas.y = (gas.y - burnt) * exp(-uDt * 0.9);
  gas.x += burnt * 2.1;
  float hot = gas.x;
  gas.x = max(0.0, hot - uDt * (5.5 * hot + 4.6 * hot * hot * hot + 2.3));
  gas.w = burnt;
  gas.x = min(gas.x, 2.5);

  vel.xy += uDt * 1050.0 * min(gas.x, 1.4) * vec2(uWind, 1.0);
  float lively = smoothstep(0.03, 0.5, gas.x);
  ${PHONE ? 'if (lively > 0.0)' : ''} { // most of the box is cold air
    // Eddies ride up with the gas and change as they go.
    p = leaned(p);
    vec3 broad = texture(uAir, vec3(p.x / 2.6, (p.y - uTime * 38.0) / 4.6, p.z / 2.6 + uTime * 0.7) / 32.0).xyz - 0.5;
    vec3 small = texture(uAir, vec3(p.x / 0.9, (p.y - uTime * 52.0) / 1.7, p.z / 0.9 - uTime * 1.1) / 32.0 + 0.37).xyz - 0.5;
    vel += uDt * lively * (broad * vec3(620.0, 260.0, 620.0) + small * vec3(420.0, 240.0, 420.0));
  }
  vel *= exp(-uDt * 1.5);

  vec4 surface = texelFetch(uSurface, ivec2(gl_FragCoord.xy), 0);
  float s = length(surface.xyz);
  if (s > 0.01) {
    vec3 n = surface.xyz / s;
    vel -= n * dot(vel, n) * min(1.0, surface.w) * 0.92;
  }
  oVel = vec4(clamp(vel, vec3(-400.0), vec3(400.0)), 0.0);
  oGas = gas;
}
`;

// Pressure and divergence are single numbers, so each pixel holds four cells, one behind the other.
const DIVERGENCE = /* glsl */`
uniform sampler2D uVel, uGas;
layout(location = 0) out vec4 oOut;
void main() {
  ivec3 c = cellHere();
  c.z *= 4;
  const ivec2 e = ivec2(1, 0);
  float deep[6];
  for (int i = 0; i < 6; i++) deep[i] = cellAt(uVel, c + ivec3(0, 0, i - 1)).z;
  vec4 found;
  for (int i = 0; i < 4; i++) {
    ivec3 k = c + ivec3(0, 0, i);
    float d = cellAt(uVel, k + e.xyy).x - cellAt(uVel, k - e.xyy).x
      + cellAt(uVel, k + e.yxy).y - cellAt(uVel, k - e.yxy).y + deep[i + 2] - deep[i];
    // Burning gas expands.
    found[i] = 0.5 * d - 24.0 * cellAt(uGas, k).w;
  }
  oOut = found;
}
`;

const PRESSURE = /* glsl */`
uniform sampler2D uP, uDiv;
uniform float uStep;
layout(location = 0) out vec4 oOut;
vec4 p(ivec2 at) { return texelFetch(uP, at, 0); }
void main() {
  // Across and up, the next cells are the next pixels.
  ivec2 here = ivec2(gl_FragCoord.xy);
  ivec3 c = cellHere();
  vec4 own = p(here), sum = vec4(0.0, own.xyz) + vec4(own.yzw, 0.0);
  if (c.x < N.x - 1) sum += p(here + ivec2(1, 0));
  if (c.x > 0) sum += p(here - ivec2(1, 0));
  if (c.y < N.y - 1) sum += p(here + ivec2(0, 1));
  if (c.y > 0) sum += p(here - ivec2(0, 1));
  if (c.z < N.z / 4 - 1) sum.w += p(flatten3(ivec3(c.xy, c.z + 1))).x;
  if (c.z > 0) sum.x += p(flatten3(ivec3(c.xy, c.z - 1))).w;
  oOut = mix(own, (sum - texelFetch(uDiv, here, 0)) / 6.0, uStep);
}
`;

const PROJECT = /* glsl */`
uniform sampler2D uVel, uP, uSurface;
layout(location = 0) out vec4 oOut;
float p(ivec3 c) { return outside(c) ? 0.0 : texelFetch(uP, flatten3(ivec3(c.xy, c.z >> 2)), 0)[c.z & 3]; }
void main() {
  ivec3 c = cellHere();
  const ivec2 e = ivec2(1, 0);
  vec3 v = texelFetch(uVel, ivec2(gl_FragCoord.xy), 0).xyz;
  v -= 0.5 * vec3(p(c + e.xyy) - p(c - e.xyy), p(c + e.yxy) - p(c - e.yxy), p(c + e.yyx) - p(c - e.yyx));
  vec4 surface = texelFetch(uSurface, ivec2(gl_FragCoord.xy), 0);
  float s = length(surface.xyz);
  if (s > 0.01) {
    vec3 n = surface.xyz / s;
    v -= n * dot(v, n) * min(1.0, surface.w) * 0.92;
  }
  oOut = vec4(v, 0.0);
}
`;

// The gas at a moment between two steps, for slow motion. Each state is carried
// along the flow to that moment and then mixed, so flames glide instead of fading.
const BETWEEN = /* glsl */`
uniform sampler2D uVel, uBefore, uAfter;
uniform vec3 uMin, uOldMin;
uniform float uCell, uOldCell, uDt, uPart;
uniform mat3 uCarry;
layout(location = 0) out vec4 oGas;
void main() {
  vec3 p = uMin + (vec3(cellHere()) + 0.5) * uCell;
  vec3 v = smoothAt(uVel, (p - uMin) / uCell).xyz;
  vec3 back = ((p - v * uDt * uPart) * uCarry - uOldMin) / uOldCell;
  vec4 before = smoothAt(uBefore, back) * insideBox(back);
  vec4 after = smoothAt(uAfter, (p + v * uDt * (1.0 - uPart) - uMin) / uCell);
  oGas = mix(before, after, uPart);
}
`;

// The camera looks straight down -z, so distance along a ray scaled to z = -1 is depth.
const MARCH = /* glsl */`
in vec2 vUv;
uniform sampler2D uGas, uScene;
uniform vec2 uShift; // for exposures through the side of the lens
uniform float uJitter;
uniform highp sampler3D uAir;
uniform vec3 uMin, uCamera;
uniform mat3 uTurn; // from the view to the room the gas is in
uniform vec2 uTan;
uniform float uCell, uTime;
uniform float uDark; // 0 with the lights on, 1 with them off
uniform float uHide; // 0 to 1, how far the paper hides flames behind it
uniform float uClose; // 0 from where the whole print shows, up to 1 for a close-up
uniform vec3 uFace;  // straight out of the side of the print that faces the camera
layout(location = 0) out vec4 oLight;  // light added, and how much shows through
layout(location = 1) out vec4 oHaze;   // hot air along the ray, then where the light comes from, and how much shows through the soot
const float SKIN = 0.44;
const float THICK = 0.25;
const float BEHIND = 0.35;
const float DAY_DENSITY = 0.552;
const float FOLD = 0.03;
float thick = THICK; // half how wide the skin is, in heat. Narrower close up
/** How far gas has come loose from the paper. Gas that has just left it stays where it is, or
 *  flames would float beside the edge that feeds them. */
float looseness(vec4 gas) {
  float loose = 1.0 - 0.75 * smoothstep(0.05, 0.9, gas.y);
  // The power is slow, and up to here it makes no difference. Most gas left the paper long ago.
  if (gas.z > 4.6e-5) loose *= 1.0 - smoothstep(0.05, 0.75, pow(gas.z, 0.3));
  return loose;
}
float skinUpTo(float heat) { return THICK * smoothstep(SKIN - thick, SKIN + thick, heat); }
/** Gas at a place, with wisps finer than the grid carried up with the flame. They
 *  bend it more, and eat into it, as it ages: that is what draws tips out to points. */
vec4 gasAt(vec3 p, vec3 h, vec3 broad, vec4 rough) {
  float old = 1.0 - 0.75 * smoothstep(0.05, 0.9, rough.y), loose = looseness(rough);
  vec3 wisp = texture(uAir, vec3(p.x / 0.5, (p.y - uTime * 44.0) / 1.5, p.z / 0.5) / 32.0).xyz - 0.5;
  h += wisp * vec3(0.18, 0.4, 0.18) * loose / uCell;
  vec3 hair = texture(uAir, vec3(p.x / 0.2, (p.y - uTime * 50.0) / 0.9, p.z / 0.2) / 32.0 + 0.45).xyz - 0.5;
  h += hair * vec3(0.06, 0.102, 0.06) * old / uCell;
  vec4 gas = 0.25 * (smoothAt(uGas, h + vec3(0.5, 0.5, 0.35)) + smoothAt(uGas, h + vec3(-0.5, -0.5, 0.35))
    + smoothAt(uGas, h + vec3(0.5, -0.5, -0.35)) + smoothAt(uGas, h + vec3(-0.5, 0.5, -0.35)));
  // Long gaps part the flame into ribbons.
  float eaten = texture(uAir, vec3((p.x + 0.9 * broad.x) / 0.7, (p.y - uTime * 40.0) / 8.0, p.z / 0.7) / 32.0 + 0.6).y - 0.42;
  gas.x = max(0.0, gas.x - 1.4 * max(0.0, eaten) * max(old, 0.55) * smoothstep(0.0, 0.3, gas.x));
  // Threads run up through the flame, and open into gaps near the tips.
  if (gas.x > 0.1) {
    float grain = texture(uAir, vec3(p.x / 0.5, (p.y - uTime * 46.0) / 5.0, p.z / 0.5) / 32.0 + 0.8).x - 0.5;
    gas.x = max(0.0, gas.x + (grain * 0.5 - 0.02) * old * smoothstep(0.1, 0.5, gas.x));
  }
  return gas;
}
/** Two sheets of flame folded through the gas: each is where its value crosses zero. */
// They bend with the flame and stand edge-on to the camera, so they show as a few soft ribbons.
vec2 foldsAt(vec3 p, vec3 broad, vec3 sway) {
  vec3 q = p + sway * vec3(2.1, 0.0, 2.1) + broad * 1.7;
  return texture(uAir, vec3(dot(q, uTurn[0]) / 0.8, (q.y - uTime * 38.0) / 6.0, dot(q, uTurn[2]) / 8.0) / 32.0 + 0.71).xy - 0.5;
}
/** Fine bright threads, only drawn close up: thin lines where a pattern crosses zero. They run up
 *  with the gas, wander with it, and stand edge-on to the camera like the folds. */
float threadsAt(vec3 p, vec3 broad, vec3 sway) {
  vec3 q = p + sway * vec3(2.1, 0.0, 2.1) + broad * 1.7;
  float x = dot(q, uTurn[0]), z = dot(q, uTurn[2]);
  vec3 bend = texture(uAir, vec3(x / 0.7, (q.y - uTime * 42.0) / 1.1, z / 3.0) / 32.0 + 0.33).xyz - 0.5;
  x += bend.x * 0.55;
  vec2 n = texture(uAir, vec3(x / 0.34, (q.y - uTime * 40.0) / 2.6, z / 3.5) / 32.0 + 0.11).xy - 0.5;
  vec2 m = texture(uAir, vec3((x + bend.z * 0.3) / 0.13, (q.y - uTime * 44.0) / 1.5, z / 2.5) / 32.0 + 0.57).xy - 0.5;
  vec2 a = exp(-n * n / 0.0016), b = exp(-m * m / 0.0030);
  float wax = smoothstep(-0.12, 0.22, bend.y); // each comes and goes along its length
  return (a.x + 0.6 * a.y) * wax + 0.5 * b.x * smoothstep(-0.05, 0.2, bend.z);
}
/** tanh, but the built-in one is slow. */
vec2 bounded(vec2 x) { return 1.0 - 2.0 / (1.0 + exp2(2.8853901 * clamp(x, -12.0, 12.0))); }
vec2 foldUpTo(vec2 n) { return FOLD * bounded(n / FOLD); }
void main() {
  thick = mix(THICK, 0.13, uClose);
  vec3 dir = uTurn * vec3((vUv * 2.0 - 1.0) * uTan + uShift, -1.0);
  vec3 lo = (uMin - uCamera) / dir, hi = (uMin + NF * uCell - uCamera) / dir;
  vec3 a = min(lo, hi), b = max(lo, hi);
  float near = max(max(a.x, a.y), max(a.z, 0.2)), far = min(b.x, min(b.y, b.z));
  float nearness = texture(uScene, vUv).a; // 1 / depth, 0 for the void
  // Fire burns on both sides of an upright print, and both rise past its top. If the paper hid
  // the far side, that fire would start in mid-air there, in a straight line. So an upright
  // print hides nothing, and the flames are one whole picture laid over it. A print lying
  // flat does hide what is below it.
  float paper = nearness > 0.0 ? 1.0 / nearness : 1e4;
  oLight = vec4(0.0, 0.0, 0.0, 1.0);
  oHaze = vec4(0.0, 0.0, 0.0, 1.0);
  if (far <= near) return;

  // Long steps through empty air and short ones through gas, or the steps show as contour lines.
  float stride = max(1.3 * uCell, (far - near) / 60.0), fine = ${PHONE ? '0.65' : '0.45'} * uCell;
  float len = fine * length(dir);
  float jitter = 0.43 + 0.14 * fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))) + uJitter);
  vec3 light = vec3(0.0);
  float through = 1.0, haze = 0.0, soot = 0.0;
  float root = 0.0; // the clear blue foot of the flame
  vec2 where = vec2(0.0); // brightness-weighted 1 / depth, and its weight
  float last = 0.0;
  // Folds are only worked out where they show. joined: the last sample was in gas too.
  bool joined = false, foldKnown = false;
  vec2 lastFold = vec2(0.0), lastUp = vec2(0.0);
  vec3 lastP = vec3(0.0), lastBroad = vec3(0.0), lastSway = vec3(0.0);
  float depth = near + jitter * stride;
  for (int i = 0; i < ${MARCH_STEPS} && depth < far; i++) {
    if (uHide > 0.99 && depth > paper) break;
    vec3 p = uCamera + dir * depth;
    vec3 g = (p - uMin) / uCell, q = leaned(p);
    // Bend the flame in long curves, then look for gas there.
    vec3 broad = texture(uAir, vec3(q.x / 1.9, (q.y - uTime * 34.0) / 4.2, q.z / 1.9) / 32.0 + 0.2).xyz - 0.5;
    vec3 sway = texture(uAir, vec3(q.x / 6.0, (q.y - uTime * 36.0) / 2.6, q.z / 6.0) / 32.0 + 0.15).xyz - 0.5;
    vec3 bent = g + (broad * vec3(1.7, 1.6, 1.7) + sway * vec3(2.1, 0.0, 2.1)) * looseness(smoothAt(uGas, g)) / uCell;
    vec4 rough = smoothAt(uGas, bent);
    if (rough.x + rough.y + last < 0.004) { last = 0.0; joined = false; depth += stride; continue; }
    vec4 gas = gasAt(q, bent, broad, rough);
    gas *= smoothstep(0.004, 0.09, rough.x + rough.y); // no hard edge where the grid runs empty
    vec3 edge = min(g, NF - g) / (NF * vec3(0.08, 0.12, 0.08));
    // Only the top needs a long fade; flames start close to the bottom.
    if (g.y < NF.y * 0.5) edge.y = g.y * 0.5;
    float fade = smoothstep(0.0, 1.0, min(edge.x, min(edge.y, edge.z)));
    float seen = depth > paper ? 1.0 - uHide : 1.0;
    seen *= mix(BEHIND, 1.0, smoothstep(-1.5, 0.0, dot(p, uFace))); // of two layers, the far one is faint
    // Steeper than the grid can hold, for clear outlines.
    float heat = max(0.0, SKIN + (gas.x * fade - SKIN) * 1.15);

    // A flame is a thin glowing skin around gas that has not met the air yet. This
    // is how much of the skin the ray went through since the last sample. Seen
    // edge-on there is more of it, so outlines and folds are bright.
    float hot = smoothstep(SKIN, 1.5, heat);
    vec3 flame = vec3(0.0);
    if (gas.y > 0.05) { // gas with nothing left to burn gives no light
      float change = heat - last;
      float skin = abs(change) > 0.004 ? (skinUpTo(heat) - skinUpTo(last)) / change
        : smoothstep(SKIN - thick, SKIN, heat) * smoothstep(SKIN + thick, SKIN, heat);
      float young = smoothstep(0.10, 0.80, gas.y); // rich gas near the paper burns brightest
      flame = mix(vec3(1.0, 0.22, 0.028), vec3(1.0, 0.47, 0.115), young) * skin * (3.0 + 10.0 * young);
      // Soot fills the inside with a fainter glow.
      flame += mix(vec3(1.0, 0.22, 0.025), vec3(1.0, 0.42, 0.09), hot) * smoothstep(SKIN, SKIN * 2.0, heat) * (0.10 + 1.0 * hot) * (1.0 - 0.8 * uClose);
      flame += vec3(0.010, 0.022, 0.045) * smoothstep(0.35, 1.2, gas.y) * (1.0 - hot) * smoothstep(0.05, 0.3, gas.x);
      // How much of each sheet the ray went through since the last sample, as for the skin.
      if (joined) flame *= mix(0.2, 0.06, young);
      if (joined && heat > SKIN - THICK) {
        if (!foldKnown) { lastFold = foldsAt(lastP, lastBroad, lastSway); lastUp = foldUpTo(lastFold); }
        vec2 fold = foldsAt(q, broad, sway), up = foldUpTo(fold), d = fold - lastFold;
        vec2 cut = (up - lastUp) / d;
        bvec2 along = lessThanEqual(abs(d), vec2(0.002)); // where the sheet runs along the ray
        if (any(along)) {
          vec2 flat2 = bounded(0.5 * (fold + lastFold) / FOLD);
          cut = mix(cut, 1.0 - flat2 * flat2, along);
        }
        float within = smoothstep(SKIN - THICK, SKIN + 0.25, heat);
        flame += mix(vec3(1.0, 0.25, 0.035), vec3(1.0, 0.52, 0.15), young) * (cut.x + cut.y * 0.7) * within * (9.0 + 5.0 * young) * 3.6;
        lastFold = fold;
        lastUp = up;
        foldKnown = true;
      } else foldKnown = false;
      if (uClose > 0.0 && heat > SKIN - THICK) flame *= mix(1.0, 0.10 + 1.9 * threadsAt(q, broad, sway), uClose);
      // Hottest at the base. Gas burns out as it climbs, so tips and loose pieces fade away.
      flame *= 4.0 * pow(smoothstep(0.05, 0.7, gas.y), 1.3);
    } else foldKnown = false;
    joined = true;
    lastP = q;
    lastBroad = broad;
    lastSway = sway;
    last = heat;
    // Right at the paper the gas has not caught yet: there the flame is thin, clear and bluish.
    float unlit = smoothstep(0.25, 1.0, gas.z);
    flame *= (1.0 - 0.80 * unlit) * seen;
    root += through * unlit * smoothstep(0.1, 0.5, gas.x) * fade * len * seen;
    float block = 1.0 - exp(-(hot * 0.25 * seen + flame.r * 0.8) * fade * len);
    light += through * flame * fade * len;
    float bright = through * dot(flame, vec3(0.4)) * fade * len;
    where += bright * vec2(1.0 / depth, 1.0);
    through *= 1.0 - block;
    haze += gas.x * fade * len * seen;
    if (depth < paper) soot += smoothstep(0.03, 0.22, gas.x) * smoothstep(0.5, 0.12, gas.y) * (1.0 - hot) * fade * fade * smoothstep(0.0, 0.5, fade) * len * (0.35 + 1.3 * clamp(broad.x + 0.5, 0.0, 1.0));
    depth += fine;
  }
  float level = light.r / 0.95;
  float e = 0.86 * light.r * pow(max(level, 1e-4), 0.6) * (1.0 - 0.3 * uClose);
  // The colours of real flame on film. Thin flame is a red orange, the body of it amber with
  // hardly any blue, folds are yellow, and only the brightest parts reach cream.
  float held = e / (1.0 + 0.30 * max(0.0, e - 1.0)); // hold back the brightest, so folds still show
  vec3 dark = vec3(held, held * mix(0.11, 0.24, smoothstep(0.1, 1.1, held)) + 0.62 * smoothstep(0.9, 2.9, held),
    0.012 * held + 0.54 * pow(smoothstep(0.95, 3.0, held), 1.4));
  dark *= smoothstep(0.0, 0.6, e); // the edges fade out, with no pale or dark rim
  dark += root * vec3(0.004, 0.008, 0.014) * (1.0 + 0.8 * uClose);
  float darkThrough = mix(1.0, through, smoothstep(0.0, 0.8, e));
  // Against a bright wall the same flame only adds light, and hides next to nothing. Thin flame
  // hardly shows, and the thick parts are brighter than the wall, yellow to cream at the heart.
  float d = DAY_DENSITY * pow(max(level, 1e-4), 1.6);
  d /= 1.0 + 0.36 * d;
  vec3 veil = d * mix(vec3(1.0, 0.24, 0.012), vec3(1.0, 0.38, 0.06), smoothstep(0.3, 1.8, d));
  float bright = 2.22 * e / (1.0 + 0.12 * e);
  vec3 body = vec3(bright, bright * mix(0.21, 0.31, smoothstep(0.4, 3.2, bright)), bright * mix(0.010, 0.135, smoothstep(0.9, 4.0, bright)));
  vec3 day = mix(veil, body * smoothstep(0.02, 0.75, e), 0.4);
  day += root * vec3(0.004, 0.010, 0.018) * (1.0 + 0.6 * uClose);
  light = mix(day, dark, uDark);
  through = mix(mix(1.0, pow(through, 0.02), mix(0.6, 1.0, smoothstep(0.05, 0.7, e))), darkThrough, uDark);
  // Photo paper is coated with plastic, which burns badly: what leaves the tips is a thin dark soot.
  float dirty = 1.0 - exp(-0.11 * soot);
  light += through * dirty * mix(vec3(0.026, 0.023, 0.021), vec3(0.008, 0.005, 0.004), uDark);
  oLight = vec4(light, through);
  oHaze = vec4(haze, where, 1.0 - dirty);
}
`;

/** Smooth random vectors that tile, for air currents with no repeating rhythm.
 *  32 random points a side, filled in with cubic curves so nothing shows a crease. */
function currents() {
  const coarse = 32, fine = 3, size = coarse * fine;
  const weights = Array.from({ length: fine }, (_, i) => {
    const t = i / fine, t2 = t * t, t3 = t2 * t;
    return [(1 - t) ** 3 / 6, (4 - 6 * t2 + 3 * t3) / 6, (1 + 3 * t + 3 * t2 - 3 * t3) / 6, t3 / 6];
  });
  let from = Float32Array.from({ length: coarse ** 3 * 3 }, () => Math.random() - 0.5);
  const shape = [coarse, coarse, coarse];
  for (let axis = 0; axis < 3; axis++) { // widen one direction at a time
    const [nx, ny, nz] = shape;
    const step = axis === 0 ? 1 : axis === 1 ? nx : nx * ny;
    const out = [...shape];
    out[axis] = size;
    const to = new Float32Array(out[0] * out[1] * out[2] * 3);
    let o = 0;
    for (let z = 0; z < out[2]; z++) for (let y = 0; y < out[1]; y++) for (let x = 0; x < out[0]; x++) {
      const at = [x, y, z], w = weights[at[axis] % fine], c = Math.floor(at[axis] / fine);
      at[axis] = 0;
      const base = at[0] + nx * (at[1] + ny * at[2]);
      for (let v = 0; v < 3; v++) {
        let sum = 0;
        for (let q = 0; q < 4; q++) sum += w[q] * from[(base + step * ((c + q - 1 + coarse) % coarse)) * 3 + v];
        to[o++] = sum;
      }
    }
    from = to;
    shape[axis] = size;
  }
  const data = new Uint8Array(size ** 3 * 4);
  for (let i = 0; i < size ** 3; i++) {
    for (let v = 0; v < 3; v++) data[i * 4 + v] = Math.max(0, Math.min(255, 127.5 + from[i * 3 + v] * 255 * 1.9));
  }
  const t = new THREE.Data3DTexture(data, size, size, size);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.needsUpdate = true;
  return t;
}

export function createFire(renderer) {
  const air = currents();
  const width = N.x * TILES, height = N.y * TILES;
  const grid = (count) => new THREE.WebGLRenderTarget(width, height, { count, type: THREE.HalfFloatType, depthBuffer: false });
  const packed = () => new THREE.WebGLRenderTarget(width, N.y * Math.ceil(N.z / 4 / TILES), {
    type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
  });
  let now = grid(2), next = grid(2);      // velocity and gas
  let pressure = packed(), pressureNext = packed();
  const divergence = packed();
  const projected = grid(1);
  const splat = grid(2);
  const volume = new THREE.WebGLRenderTarget(1, 1, { count: 2, type: THREE.HalfFloatType, depthBuffer: false });

  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const pass = (fragmentShader, names) => new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: QUAD_VERTEX, fragmentShader: ATLAS + fragmentShader,
    uniforms: Object.fromEntries(Object.entries(names).map(([k, value]) => [k, { value }])),
    depthTest: false, depthWrite: false,
  });
  const box = { uMin: new THREE.Vector3(), uCell: 0.2 };
  const advect = pass(ADVECT, {
    uAir: air, uVel: null, uGas: null, uSource: null, uSurface: null, uMin: new THREE.Vector3(), uOldMin: new THREE.Vector3(),
    uCell: 1, uOldCell: 1, uDt: 0, uTime: 0, uWind: LEAN, uLighter: new THREE.Vector4(), uCarry: new THREE.Matrix3(),
  });
  const diverge = pass(DIVERGENCE, { uVel: null, uGas: null });
  const relax = pass(PRESSURE, { uP: null, uDiv: null, uStep: 1 });
  const project = pass(PROJECT, { uVel: null, uP: null, uSurface: null });
  const between = pass(BETWEEN, { uVel: null, uBefore: null, uAfter: null, uMin: new THREE.Vector3(), uOldMin: new THREE.Vector3(),
    uCell: 1, uOldCell: 1, uDt: 0, uPart: 1, uCarry: new THREE.Matrix3() });
  let tween = null;      // made on first use
  let shown = null;      // the gas to draw, when it is not the latest
  let shownTime = 0;
  const turned = new THREE.Matrix4();
  const firelight = createFirelight(renderer, N);
  let lit = -1; // the moment the light was last worked out for
  let turn = 0;
  const march = pass(MARCH, {
    uTurn: new THREE.Matrix3(),
    uAir: air, uGas: null, uScene: null, uMin: new THREE.Vector3(), uCamera: new THREE.Vector3(),
    uTan: new THREE.Vector2(), uCell: 1, uTime: 0, uShift: new THREE.Vector2(), uJitter: 0,
    uDark: 0, uHide: 0, uClose: 0, uFace: new THREE.Vector3(),
  });
  const face = new THREE.Vector3(); // straight out of the front of the print

  const run = (material, target) => {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quad, camera);
  };

  const splatScene = new THREE.Scene();
  const splatPoints = [];
  function pointsFor(index) {
    if (splatPoints[index]) return splatPoints[index];
    const material = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3, vertexShader: SPLAT_VERTEX, fragmentShader: SPLAT_FRAGMENT,
      uniforms: {
        uPos: { value: null }, uBurn: { value: null }, uLabels: { value: null },
        uGrid: { value: new THREE.Vector2() }, uHalf: { value: new THREE.Vector2() }, uId: { value: 0 },
        uMin: { value: new THREE.Vector3() }, uCell: { value: 1 }, uAmount: { value: 0 }, uSeed: { value: 0 }, uTime: { value: 0 }, uAir: { value: air },
      },
      blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor,
      depthTest: false, depthWrite: false, transparent: true,
    });
    const points = new THREE.Points(new THREE.BufferGeometry(), material);
    points.frustumCulled = false;
    points.matrixAutoUpdate = false;
    splatScene.add(points);
    return (splatPoints[index] = points);
  }

  let emitters = null, emitterArea = 1;
  let time = 0;
  let ready = false;

  function clear() {
    const old = renderer.getClearAlpha();
    renderer.setClearAlpha(0);
    for (const t of [now, next, pressure, pressureNext, projected]) {
      renderer.setRenderTarget(t);
      renderer.clear();
    }
    renderer.setClearAlpha(old);
    firelight.wipe();
    firelight.forget();
    lit = -1;
    ready = false;
  }

  /** Fit the simulated box around the fire, with more space downwind. Grows quickly and shrinks slowly. */
  function fitBox(bounds) {
    const size = bounds.getSize(new THREE.Vector3());
    const want = Math.max(MIN_CELL, (size.x + 5 + LEAN * 5) / N.x, (size.y + HEADROOM) / N.y, (size.z + 5) / N.z);
    box.uCell = ready ? box.uCell + (want - box.uCell) * (want > box.uCell ? 0.12 : 0.01) : want;
    const centre = bounds.getCenter(new THREE.Vector3());
    const min = new THREE.Vector3(
      centre.x + LEAN * 3.5 - N.x * box.uCell / 2, bounds.min.y - 1.6, centre.z - N.z * box.uCell / 2);
    if (ready) box.uMin.lerp(min, 0.12);
    else box.uMin.copy(min);
  }

  return {
    light: firelight.map,
    wallLight: firelight.wall,
    /** How much flame there is and where: see light.js. */
    flame: firelight.flame,
    get volume() { return volume; },
    clear,

    /** Spread emission points over a sheet of this size. */
    setSheet(half) {
      firelight.setSheet(half);
      const step = 0.085;
      const nx = Math.ceil(2 * half.x / step), ny = Math.ceil(2 * half.y / step);
      const p = new Float32Array(nx * ny * 9);
      let o = 0;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          for (const side of [-1, 0, 1]) {
            p[o++] = (i + 0.5) / nx * 2 - 1;
            p[o++] = (j + 0.5) / ny * 2 - 1;
            p[o++] = side;
          }
        }
      }
      emitters?.dispose();
      emitters = new THREE.BufferGeometry();
      emitters.setAttribute('position', new THREE.BufferAttribute(p, 3));
      emitterArea = (2 * half.x / nx) * (2 * half.y / ny);
      clear();
    },

    /**
     * Advance the gas. bodies: [{ uniforms, matrix, gain }] of burning paper; bounds: the
     * world box around everything alight; lighter: vec4 position and strength;
     * carry: matrix of how far the print turned since the last step.
     */
    step(dt, bodies, bounds, lighter, carry) {
      time = (time + dt) % 1000;
      const oldMin = box.uMin.clone(), oldCell = box.uCell;
      const half = N.clone().multiplyScalar(box.uCell / 2);
      box.uMin.add(half).applyMatrix4(carry).sub(half);
      advect.uniforms.uCarry.value.setFromMatrix4(carry);
      between.uniforms.uCarry.value.setFromMatrix4(carry);
      fitBox(bounds);
      if (!ready) { oldMin.copy(box.uMin); advect.uniforms.uOldCell.value = box.uCell; }

      const autoClear = renderer.autoClear;
      const alpha = renderer.getClearAlpha();
      renderer.setClearAlpha(0);
      bodies.forEach((body, i) => {
        const points = pointsFor(i), u = points.material.uniforms;
        points.visible = true;
        points.geometry = emitters;
        points.matrix.copy(body.matrix);
        points.matrixWorldNeedsUpdate = true;
        for (const name of ['uPos', 'uBurn', 'uLabels', 'uGrid', 'uHalf', 'uId']) u[name].value = body.uniforms[name].value;
        u.uMin.value.copy(box.uMin);
        u.uCell.value = box.uCell;
        u.uAmount.value = dt * 18 * (body.gain ?? 1) * emitterArea / box.uCell ** 3;
        u.uSeed.value = Math.random() * 100;
        u.uTime.value = time;
      });
      for (let i = bodies.length; i < splatPoints.length; i++) splatPoints[i].visible = false;
      renderer.setRenderTarget(splat);
      renderer.clear();
      renderer.autoClear = false;
      renderer.render(splatScene, camera);
      renderer.autoClear = autoClear;
      renderer.setClearAlpha(alpha);

      let u = advect.uniforms;
      u.uVel.value = ready ? projected.texture : now.textures[0];
      u.uGas.value = now.textures[1];
      [u.uSource.value, u.uSurface.value] = splat.textures;
      u.uMin.value.copy(box.uMin);
      u.uOldMin.value.copy(oldMin);
      u.uCell.value = box.uCell;
      u.uOldCell.value = ready ? oldCell : box.uCell;
      u.uDt.value = dt;
      u.uTime.value = time;
      u.uWind.value = LEAN * (1 + 0.25 * Math.sin(time * 1.1) + 0.2 * Math.sin(time * 2.7 + 1)); // it comes and goes
      u.uLighter.value.copy(lighter);
      run(advect, next);
      [now, next] = [next, now];

      u = diverge.uniforms;
      [u.uVel.value, u.uGas.value] = now.textures;
      run(diverge, divergence);
      relax.uniforms.uDiv.value = divergence.texture;
      for (const step of PRESSURE_STEPS) {
        relax.uniforms.uStep.value = step;
        relax.uniforms.uP.value = pressure.texture;
        run(relax, pressureNext);
        [pressure, pressureNext] = [pressureNext, pressure];
      }
      u = project.uniforms;
      u.uVel.value = now.textures[0];
      u.uP.value = pressure.texture;
      u.uSurface.value = splat.textures[1];
      run(project, projected);
      ready = true;
      shown = null;
      shownTime = time;
      u = between.uniforms;
      u.uOldMin.value.copy(oldMin);
      u.uOldCell.value = advect.uniforms.uOldCell.value;
      u.uDt.value = dt;
    },

    /** Choose the moment to draw: t = 0 is before the last step, 1 is after it.
     *  view: how the room is turned, as a quaternion. bodies: every piece of paper, in the room. */
    show(t, view, bodies) {
      turned.makeRotationFromQuaternion(view).transpose(); // its inverse
      face.setFromMatrixColumn(bodies[0].matrix, 2);
      shown = null;
      const u = between.uniforms;
      shownTime = time - (1 - t) * u.uDt.value;
      if (!ready) return;
      // On a phone the firelight and the glare take turns. Both are soft, and a frame old at most.
      if (PHONE && t >= 1 && lit >= 0 && ++turn % 2) return;
      const same = lit === shownTime;
      lit = shownTime;
      if (t >= 1) {
        if (!same) firelight.update(now.textures[1], splat.textures[1], box, bodies);
        firelight.updateWall(box, turned, bodies[0]);
        return;
      }
      tween ??= grid(1);
      u.uVel.value = projected.texture;
      u.uBefore.value = next.textures[1]; // still holds the state before the last step
      u.uAfter.value = now.textures[1];
      u.uMin.value.copy(box.uMin);
      u.uCell.value = box.uCell;
      u.uPart.value = t;
      run(between, tween);
      shown = tween.texture;
      if (!same) firelight.update(shown, splat.textures[1], box, bodies);
      firelight.updateWall(box, turned, bodies[0]);
    },

    /** Draw the gas in front of `scene`, whose alpha holds 1 / depth. still: one of many
     *  exposures of a paused picture, with how far its rays lean and where they start. */
    draw(scene, lens, night, still = null) {
      const scale = still ? 1 : VOLUME_SCALE;
      const w = Math.ceil(scene.width * scale), h = Math.ceil(scene.height * scale);
      if (volume.width !== w || volume.height !== h) volume.setSize(w, h);
      const u = march.uniforms;
      u.uGas.value = shown ?? now.textures[1];
      u.uScene.value = scene.texture;
      u.uMin.value.copy(box.uMin);
      u.uCell.value = box.uCell;
      u.uCamera.value.copy(lens.position).applyMatrix4(turned);
      u.uTurn.value.setFromMatrix4(turned);
      const tan = tanHalf(lens.fov);
      u.uTan.value.set(tan * lens.aspect, tan);
      u.uTime.value = shownTime;
      u.uShift.value.set(still?.x ?? 0, still?.y ?? 0);
      u.uJitter.value = still?.jitter ?? 0;
      u.uDark.value = night;
      u.uClose.value = 1 - THREE.MathUtils.smoothstep(lens.position.z * nearer(lens.fov), CLOSE, FAR);
      u.uHide.value = THREE.MathUtils.smoothstep(Math.abs(face.y), 0.74, 0.94);
      u.uFace.value.copy(face).multiplyScalar(Math.sign(face.dot(u.uCamera.value)) || 1);
      run(march, volume);
      return { textures: volume.textures, hides: u.uHide.value };
    },
  };
}
