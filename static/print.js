// The physical print: sheet geometry, matte and burnt paper material, studio lights.
// World units are centimetres.
import * as THREE from 'three';
import { RectAreaLightUniformsLib } from './vendor/RectAreaLightUniformsLib.js';
import { BurnView, HEAT_RANGE, DIST_RANGE, CELL, BLOCK } from './burn.js';
import { SheetView, sheetHeight } from './sheet.js';
import { createRunner } from './simulation.js';
import { createZones } from './zones.js';
import { PHONE } from './phone.js';
import { BEAM, LAMP } from './beam.js';
import { OUTLINE } from './layers.js';
import { withDownload } from './loading.js';
import { setCredit } from './credit.js';

const LONG_SIDE = 15.2;      // a 6 inch print
export const BORDER = 0.45;         // white margin around the image
const THICKNESS = 0.026;     // resin-coated photo paper
const GRAIN_TILE_CM = 5;     // must match TILE_MM in tools/make_textures.py
const SLOPE_RANGE = 0.5;     // must match tools/make_textures.py
const PULL_RANGE = 6;        // the most stretch the texture can hold

/** Outer half-size of the sheet for an image with this aspect ratio (w / h). */
export function sheetHalfSize(aspect) {
  const inner = LONG_SIDE - 2 * BORDER;
  const w = aspect >= 1 ? inner : inner * aspect;
  const h = aspect >= 1 ? inner / aspect : inner;
  return new THREE.Vector2(w / 2 + BORDER, h / 2 + BORDER);
}

const NX = 190, NY = 150;

/** Front and back faces, and the cut edge. The walls of holes are the shader's work.
 *  Positions are sheet coordinates (-1..1) and depth; the shader bends them. */
function sheetGeometry() {
  const position = [], normal = [], face = [], layers = [];
  const push = (x, y, depth, n, faceId) => {
    position.push(x, y, depth);
    normal.push(...n);
    face.push(faceId);
  };
  const layer = (depth, faceId, up) => {
    layers.push({ base: position.length / 3, up });
    for (let j = 0; j <= NY; j++) {
      for (let i = 0; i <= NX; i++) push(i / NX * 2 - 1, j / NY * 2 - 1, depth, [0, 0, up], faceId);
    }
  };
  layer(0.5, 0, 1);
  layer(-0.5, 1, -1);

  // The cut edge, walked anticlockwise.
  const walls = [
    [[-1, -1], [1, -1], NX, [0, -1, 0]], [[1, -1], [1, 1], NY, [1, 0, 0]],
    [[1, 1], [-1, 1], NX, [0, 1, 0]], [[-1, 1], [-1, -1], NY, [-1, 0, 0]],
  ];
  const rims = [];
  for (const [from, to, steps, n] of walls) {
    rims.push({ base: position.length / 3, steps });
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const x = from[0] + (to[0] - from[0]) * t, y = from[1] + (to[1] - from[1]) * t;
      push(x, y, 0.5, n, 2);
      push(x, y, -0.5, n, 2);
    }
  }

  /** The triangles, from every point or only every second one each way. */
  const cut = (step) => {
    const index = [], starts = [];
    const squares = ({ base, up }) => {
      starts.push(index.length);
      for (let j = 0; j < NY; j += step) {
        for (let i = 0; i < NX; i += step) {
          const a = base + j * (NX + 1) + i, b = a + step, c = a + step * (NX + 1), d = c + step;
          if (up > 0) index.push(a, b, d, a, d, c);
          else index.push(a, d, b, a, c, d);
        }
      }
    };
    squares(layers[0]);
    squares(layers[1]);
    const edge = index.length;
    for (const { base, steps } of rims) {
      for (let i = 0; i < steps; i += step) {
        const a = base + i * 2, b = a + step * 2;
        index.push(a, a + 1, b + 1, a, b + 1, b);
      }
    }
    return { nx: NX / step, ny: NY / step, all: Uint32Array.from(index), layers: starts, edge };
  };

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  g.setAttribute('face', new THREE.Float32BufferAttribute(face, 1));
  g.userData.meshes = [cut(1), cut(2)];
  g.userData.zones = createZones(g.userData.meshes);
  g.setIndex(new THREE.BufferAttribute(g.userData.zones.index, 1).setUsage(THREE.DynamicDrawUsage));
  return g;
}

function dataTexture(data, w, h, format, type, filter = THREE.NearestFilter) {
  const t = new THREE.DataTexture(data, w, h, format, type);
  t.minFilter = t.magFilter = filter;
  t.unpackAlignment = 1;
  t.needsUpdate = true;
  return t;
}

/** How far the paper is stretched at each particle, as a texture: 1 is its own size.
 *  list: the particles to measure, or all of them. */
function measurePull(pos, { gx, gy, dx, dy }, out, list = null) {
  const between = (a, b) => Math.sqrt((pos[a] - pos[b]) ** 2 + (pos[a + 1] - pos[b + 1]) ** 2 + (pos[a + 2] - pos[b + 2]) ** 2);
  for (let q = 0, count = list ? list.length : gx * gy; q < count; q++) {
    const k = list ? list[q] : q, i = k % gx, j = (k - i) / gx;
    const left = i > 0 ? 1 : 0, right = i < gx - 1 ? 1 : 0, down = j > 0 ? 1 : 0, up = j < gy - 1 ? 1 : 0;
    const x = between((k + right) * 4, (k - left) * 4) / ((left + right) * dx);
    const y = between((k + up * gx) * 4, (k - down * gx) * 4) / ((down + up) * dy);
    out[k] = Math.min(255, Math.sqrt((x * x + y * y) / 2) * 255 / PULL_RANGE);
  }
}

/** Shows a simulated array as a texture, at any moment between its last two steps. */
class Tween {
  constructor(texture, live) {
    this.texture = texture;
    this.live = live;
  }
  /** Call before a step. */
  remember() {
    this.before ??= this.live.slice();
    this.shown ??= this.live.slice();
    this.before.set(this.live);
    this.fresh = true;
  }
  /** Call before a step whose start will not be shown, so an old copy never is either. */
  forget() { this.fresh = false; }
  /** t = 0 is the state before the last step, 1 the state after it. */
  show(t) {
    const { texture, live, before, shown } = this;
    if (t >= 1 || !this.fresh) {
      if (texture.image.data === live) return;
      texture.image.data = live;
    } else {
      for (let i = 0; i < live.length; i++) shown[i] = before[i] + (live[i] - before[i]) * t;
      texture.image.data = shown;
    }
    texture.needsUpdate = true;
  }
}

const CREASED = 1 / 3; // of all prints

/** Give a print its own wear, as no two have been handled alike. */
function wear(half, crease, dents) {
  const between = (a, b) => a + (b - a) * Math.random(), side = () => (Math.random() < 0.5 ? -1 : 1);
  dents.set(Math.random(), Math.random());
  if (Math.random() > CREASED) { crease.set(0, 0, 0, 0); return; }
  const x = side(), y = side(), angle = between(0.45, 1.1); // 0.79 folds the corner evenly
  const nx = -x * Math.cos(angle), ny = -y * Math.sin(angle);
  crease.set(nx, ny, nx * x * half.x + ny * y * half.y + between(0.9, 2.1), between(0.5, 1));
}

function paperTexture(url, anisotropy) {
  return withDownload(url, (address) => new THREE.TextureLoader().loadAsync(address)).then((t) => {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = THREE.NoColorSpace;
    t.anisotropy = anisotropy;
    return t;
  });
}

const VERTEX_HEAD = /* glsl */`
invariant gl_Position; // the outline and the paper itself must agree on depth
attribute float face;
uniform highp sampler2D uPos;
uniform vec2 uHalf;
uniform vec2 uGrid;
varying vec2 vSheet;
varying float vFace;
varying vec3 vAcross, vAlong;
varying float vCover;

vec4 particle(ivec2 c) {
  ivec2 k = clamp(c, ivec2(0), ivec2(uGrid) - 1);
  vec4 p = texelFetch(uPos, k, 0);
  ivec2 over = c - k;
  if (over != ivec2(0)) p.xyz += p.xyz - texelFetch(uPos, k - over, 0).xyz; // continue past the rim
  return p;
}
vec4 spline(float t) {
  float t2 = t * t, t3 = t2 * t;
  return 0.5 * vec4(-t + 2.0 * t2 - t3, 2.0 - 5.0 * t2 + 3.0 * t3, t + 4.0 * t2 - 3.0 * t3, -t2 + t3);
}
vec4 splineSlope(float t) {
  float t2 = t * t;
  return 0.5 * vec4(-1.0 + 4.0 * t - 3.0 * t2, -10.0 * t + 9.0 * t2, 1.0 + 8.0 * t - 9.0 * t2, -2.0 * t + 3.0 * t2);
}
`;

const VERTEX_NORMAL = /* glsl */`
vSheet = position.xy * uHalf;
vFace = face;
vec2 cellPos = (position.xy * 0.5 + 0.5) * (uGrid - 1.0);
vec2 cell0 = min(floor(cellPos), uGrid - 2.0);
vec2 inCell = cellPos - cell0;
vec4 wx = spline(inCell.x), wy = spline(inCell.y), sx = splineSlope(inCell.x), sy = splineSlope(inCell.y);
vCover = 0.0;
vec3 bent = vec3(0.0), across3 = vec3(0.0), along3 = vec3(0.0);
for (int j = 0; j < 4; j++) {
  for (int i = 0; i < 4; i++) {
    vec4 held = particle(ivec2(cell0) + ivec2(i - 1, j - 1));
    vec3 q = held.xyz;
    vCover += held.w * wx[i] * wy[j];
    bent += q * wx[i] * wy[j];
    across3 += q * sx[i] * wy[j];
    along3 += q * wx[i] * sy[j];
  }
}
vec2 perCm = (uGrid - 1.0) / (2.0 * uHalf);
across3 *= perCm.x;
along3 *= perCm.y;
vec3 facing = normalize(cross(across3, along3) + vec3(0.0, 0.0, 1e-6));
vec3 objectNormal = normal.x * normalize(across3) + normal.y * normalize(along3) + normal.z * facing;
vAcross = normalMatrix * across3;
vAlong = normalMatrix * along3;
`;

const VERTEX_POSITION = /* glsl */`
vec3 transformed = bent + facing * position.z * ${THICKNESS};
`;

const OUTLINE_VERTEX = /* glsl */`
${VERTEX_HEAD}
varying vec3 vViewPosition;
void main() {
  ${VERTEX_NORMAL}
  ${VERTEX_POSITION}
  vec4 mvPosition = vec4(transformed, 1.0);
  mvPosition = modelViewMatrix * mvPosition;
  vViewPosition = -mvPosition.xyz;
  gl_Position = projectionMatrix * mvPosition;
}
`;

const FRAGMENT_HEAD = /* glsl */`
uniform sampler2D uPhoto;
uniform sampler2D uCredit; // white where the back is printed
uniform vec4 uCreditBox;
uniform vec4 uCrease; // the way from the corner to the fold, how far along it is from the middle, and its depth
uniform vec2 uDents;  // from 0 to 1, to place them by
uniform sampler2D uSurface;
uniform sampler2D uInk;
uniform sampler2D uBurn;
uniform sampler2D uSoot, uBrowned;
uniform sampler2D uLabels;
uniform sampler2D uPull;
uniform vec2 uImageHalf;
uniform vec2 uHalf;
uniform vec2 uGrid;
uniform float uId;
uniform float uTime;
uniform float uCool; // how far a falling piece's embers have died down
uniform float uAsh, uCrumble; // for torn-off pieces: how far each has gone, 0 to 1
uniform sampler2D uLight; // firelight arriving at each spot, from light.js
uniform float uDark;     // 0 with the lights on, 1 with them off
uniform float uSpot;     // strength of the beam that picks out the print in the dark
${BEAM}uniform mat3 uRoom;       // turns its directions to match the view
const float FIRELIGHT = 1.6;
const float SMOOTH = 0.9; // of the browning is an even stain that fades with the heat, the rest is blotchy and close to the char
const float SPREAD = 1.69; // how far the browning reaches
const float SOOT_CELL = ${(BLOCK * CELL).toFixed(3)}; // cm
varying vec2 vSheet;
varying float vFace;
varying vec3 vAcross, vAlong;
varying float vCover;

/** The slope left by handling: on some prints a corner once bent back, and a few small dents. */
vec2 handled(vec2 s) {
  vec2 n = uCrease.xy;
  float d = dot(s, n) - uCrease.z + 0.05 * sin(dot(s, vec2(n.y, -n.x)) * 2.3);
  vec2 slope = uCrease.w * n * (0.16 * exp(-d * d / 0.006) * d / 0.055 + 0.05 * smoothstep(0.12, -0.05, d));
  for (int i = 0; i < 4; i++) {
    float a = float(i) * 2.4 + uDents.x * 6.28;
    vec2 at = (fract(uDents + float(i) * vec2(0.618, 0.755)) * 1.6 - 0.8) * uHalf;
    vec2 q = mat2(cos(a), -sin(a), sin(a), cos(a)) * (s - at);
    q.y += q.x * q.x * 1.6; // a fingernail's curve
    float dent = exp(-q.x * q.x / 0.045 - q.y * q.y / 0.0024);
    slope += 0.13 * dent * vec2(sin(a), cos(a)) * q.y / 0.035;
  }
  return slope;
}

float speckle(vec2 p) {
  vec3 q = fract(vec3(p.xyx) * 0.1031);
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}
float cloud(vec2 p) {
  vec2 i = floor(p), f = p - i;
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(speckle(i), speckle(i + vec2(1.0, 0.0)), f.x), mix(speckle(i + vec2(0.0, 1.0)), speckle(i + 1.0), f.x), f.y);
}
/** Uneven patches, from 0 to 1. */
float patches(vec2 p) {
  float sum = 0.0, size = 0.5;
  for (int i = 0; i < 4; i++) { sum += size * cloud(p); p = mat2(1.6, 1.2, -1.2, 1.6) * p + 7.3; size *= 0.5; }
  return sum / 0.9375;
}

// Smooth (B-spline) read of the burn grid, so its cells never show up close.
vec4 smoothAt(sampler2D cells, vec2 s) {
  vec2 size = vec2(textureSize(cells, 0));
  vec2 p = (s / (2.0 * uHalf) + 0.5) * size - 0.5;
  vec2 f = fract(p), b = floor(p) + 0.5;
  vec2 f2 = f * f, f3 = f2 * f;
  vec2 w0 = (1.0 - f) * (1.0 - f) * (1.0 - f) / 6.0, w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  vec2 w3 = f3 / 6.0, w2 = 1.0 - w0 - w1 - w3;
  vec2 a = w0 + w1, c = w2 + w3;
  vec2 lo = (b - 1.0 + w1 / a) / size, hi = (b + 1.0 + w3 / c) / size;
  return (textureLod(cells, lo, 0.0) * a.x + textureLod(cells, vec2(hi.x, lo.y), 0.0) * c.x) * a.y
    + (textureLod(cells, vec2(lo.x, hi.y), 0.0) * a.x + textureLod(cells, hi, 0.0) * c.x) * c.y;
}
vec4 burnAt(vec2 s) { return smoothAt(uBurn, s); }
/** How far the paper is stretched. Its particles sit on the sheet's rim, where the cells of the burn lie inside it. */
float pullAt(vec2 s) { return smoothAt(uPull, s * (uGrid - 1.0) / uGrid).r * ${PULL_RANGE.toFixed(1)}; }
/** How much more paper there is at a spot than it takes to hold: above 0 is paper, below is a hole.
 *  jog: where its noise moves it, held: what it takes, pull: how much being stretched adds to that. */
float marginAt(vec2 s, vec2 jog, float held, float pull) {
  return burnAt(s + jog).b - held - (pull > 0.0 ? pull * smoothstep(1.45, 2.45, pullAt(s)) : 0.0);
}
`;

// Which spots are paper and which are holes.
const FRAGMENT_HOLES = /* glsl */`
vec2 grainUv = vSheet / ${GRAIN_TILE_CM.toFixed(1)};
bool isFront = vFace < 0.5;
bool isEdge = vFace > 1.5;

// Noise for the burn, from ragged millimetres down to fine flakes.
vec3 ragged = (texture2D(uInk, grainUv * 0.11 + 0.37).rgb - 0.5) * 2.4;
vec3 flaky = (texture2D(uInk, grainUv * 0.43 + 0.71).rgb - 0.5) * 2.4;
#ifdef UNTOUCHED
const vec4 burn = vec4(0.0, 1.0, 1.0, 0.0);
const float pulled = 1.0, steady = 1.0;
const vec2 jog = vec2(0.0);
#else
vec4 burn = burnAt(vSheet + ragged.rg * 0.010);
// Stretched char would draw the noise out into a comb, so there the edge has none.
float pulled = burn.g < 0.75 ? pullAt(vSheet) : 1.0;
float steady = 1.0 - smoothstep(1.0, 1.45, pulled);
// Tears are rougher than the soft line where browning starts.
vec2 jog = (ragged.rg * 0.032 + flaky.rg * 0.012) * steady;
burn.b = burnAt(vSheet + jog).b;
#endif
float heat = burn.r * ${HEAT_RANGE.toFixed(1)};
float charred = 1.0 - burn.g;
float solid = burn.b;
float toasted = min(1.0, burn.a * 2.0), scorch = toasted;
#ifndef UNTOUCHED
scorch = mix(toasted, smoothAt(uBrowned, vSheet + ragged.rg * 0.010).r, SMOOTH);
#endif
float dist = max(0.0, burn.a * 2.0 - 1.0) * ${DIST_RANGE.toFixed(1)}; // cm from sound paper
float worn = smoothstep(0.25, 0.8, charred);

// A shader that may leave spots out has to work on every layer of paper, even those out of sight.
// Paper that is still whole goes without, so only what shows gets shaded.
#ifndef WHOLE
float label = texelFetch(uLabels, ivec2(clamp((vSheet / (2.0 * uHalf) + 0.5) * (uGrid - 1.0) + 0.5, vec2(0.0), uGrid - 1.0)), 0).r;
if (abs(label * 255.0 - uId) > 0.5) discard;
#endif
float held = 0.30 + worn * (0.14 + mix(0.09, 0.10 * clamp(ragged.b + 0.5, 0.0, 1.0) + 0.08 * clamp(flaky.b + 0.5, 0.0, 1.0), steady));
held += 1.1 * smoothstep(0.0, 0.16, uCrumble * 1.2 - clamp(0.5 + 0.34 * ragged.g + 0.30 * flaky.r, 0.04, 1.0));
float pull = pulled > 1.1 ? worn * 0.9 : 0.0;
float eaten = held + pull * smoothstep(1.45, 2.45, pulled);
float margin = solid - eaten, soft = clamp(fwidth(margin), 1e-4, 0.8);
// Paper has a thickness, so past the edge of a hole you see its cut wall.
float reach = margin;         // the most paper met on the way through
float wall = 0.0, down = 0.0; // how much of the pixel is wall, and how far down it, 0 to 1
vec2 cut = vSheet;            // where on the sheet that is
// A hairline crack shows the dark inside of the char. Only wider gaps open onto the wall.
bool crack = false;
#ifndef WHOLE
if (margin < 0.5 * soft) {
  float shut = 0.0;
  for (int i = 0; i < 4; i++) {
    float a = float(i) * 0.7854 + 0.3;
    vec2 r = 0.12 * vec2(cos(a), sin(a));
    shut += min(step(0.5, burnAt(vSheet + r).b), step(0.5, burnAt(vSheet - r).b));
  }
  if (shut < 0.5 || uCrumble > 0.0 || pulled > 1.36) { // char pulled apart is torn, not cracked
#ifndef FLAT
    vec3 out3 = normalize(cross(vAcross, vAlong)) * (isFront ? 1.0 : -1.0), ray = -normalize(vViewPosition);
    float steep = -dot(ray, out3);
    if (vFace < 1.5 && steep > 0.12) { // looking into the paper, not out of its far side
      // Tightly curled, the paper bends away from a glancing look before it gets far. Pulled to threads, it has no thickness left.
      vec3 aside = (ray + out3 * steep) * ${THICKNESS} / max(steep, 0.33) * (1.0 - smoothstep(2.2, 3.0, pulled));
      vec2 through = vec2(dot(aside, vAcross) / dot(vAcross, vAcross), dot(aside, vAlong) / dot(vAlong, vAlong));
      float before = margin;
      for (int i = 1; i <= 4; i++) {
        float t = float(i) * 0.25, next = marginAt(vSheet + through * t, jog, held, pull);
        if (reach <= 0.0) down = next > 0.0 ? t - 0.25 * next / max(next - before, 1e-4) : t;
        reach = max(reach, next);
        before = next;
      }
      wall = clamp(0.5 - margin / soft, 0.0, 1.0);
      cut = vSheet + through * down;
    }
#endif
  } else {
    crack = margin < 0.0;
    reach = soft;
  }
}
// How much of the pixel is paper. Cutting whole pixels out would leave every hole with a stepped edge.
float covers = margin >= 0.5 * soft ? 1.0 : clamp(reach / clamp(fwidth(reach), 1e-4, 0.8) + 0.5, 0.0, 1.0);
if (crack) covers = 1.0;
if (covers <= 0.0) discard;
#endif
`;

// Colour: the image as dye on paper. Matte paper has no true black or white.
// Then the burn: holes, browning, char and ash.
const FRAGMENT_COLOUR = /* glsl */`
#ifndef WHOLE
if (wall > 0.0) { // it is as burnt as the paper it cuts through
  vec4 there = burnAt(cut);
  heat = mix(heat, there.r * ${HEAT_RANGE.toFixed(1)}, wall);
  charred = mix(charred, 1.0 - there.g, wall);
  dist = mix(dist, max(0.0, there.a * 2.0 - 1.0) * ${DIST_RANGE.toFixed(1)}, wall);
  worn = smoothstep(0.25, 0.8, charred);
}
#endif
vec3 photo = texture2D(uPhoto, vSheet / (2.0 * uImageHalf) + 0.5).rgb;
vec3 inkNoise = texture2D(uInk, grainUv * 1.37 + 0.21).rgb - 0.5;
vec2 inside = uImageHalf - abs(vSheet);
vec2 insideWidth = max(fwidth(vSheet), vec2(1e-5));

float toHole = 1.0; // cm to the edge of a hole, for char
if (charred > 0.3 || solid < 0.985) {
  const float H = 0.03;
  float here = burnAt(vSheet).b;
  vec2 fall = vec2(burnAt(vSheet + vec2(H, 0.0)).b, burnAt(vSheet + vec2(0.0, H)).b) - here;
  toHole = (solid - eaten) / max(length(fall) / H, 0.15);
#ifndef WHOLE
  if (wall > 0.0) { // where char was torn and not burnt away, the wall is no nearer to a burnt edge than its face
    here = burnAt(cut + jog).b;
    fall = vec2(burnAt(cut + jog + vec2(H, 0.0)).b, burnAt(cut + jog + vec2(0.0, H)).b) - here;
    toHole = mix(toHole, max(0.0, here - held) / max(length(fall) / H, 0.15), wall);
  }
#endif
}
if (crack) toHole = 0.3;

vec2 insideMask = clamp(inside / insideWidth + 0.5, 0.0, 1.0);
float printed = isFront ? insideMask.x * insideMask.y : 0.0;

const vec3 PAPER = vec3(0.875, 0.876, 0.866);
const vec3 DEEPEST = vec3(0.0125, 0.0120, 0.0125);
vec3 dye = DEEPEST + photo * (PAPER - DEEPEST);
vec3 density = -log(dye / PAPER);
dye = PAPER * exp(-density * (1.0 + 0.55 * inkNoise));

vec3 stock = PAPER;
if (vFace > 0.5) stock = vec3(0.790, 0.792, 0.786);
if (isEdge) stock = vec3(0.74, 0.725, 0.69);
stock *= 1.0 + 0.035 * inkNoise.r;

vec3 surface = mix(stock, dye, printed);
if (vFace > 0.5 && vFace < 1.5) {
  float credit = texture2D(uCredit, (vec2(-vSheet.x, vSheet.y) - uCreditBox.xy) * uCreditBox.zw).r;
  surface = mix(surface, vec3(0.080, 0.080, 0.077), credit * (0.92 + 0.5 * inkNoise.g));
}
// Paper near the burn is toasted too, further out than the fire has reached: straw, tan, then brown.
// The heat goes a little further in some places than others, but the stain itself is smooth.
vec3 blotch = (texture2D(uInk, grainUv * 0.037 + 0.17).rgb - 0.5) * 2.4;
float brown = 0.0;
#ifndef UNTOUCHED
vec2 wander = vec2(cloud(vSheet * 1.3 + 5.0) + 0.5 * cloud(vSheet * 3.9 + 1.0), cloud(vSheet * 1.3 + 19.0) + 0.5 * cloud(vSheet * 3.9 + 31.0)) - 0.75;
brown = smoothAt(uBrowned, vSheet + wander * 0.07 + ragged.rg * 0.004).r;
brown = clamp(brown * (1.0 + 0.5 * (wander.x + wander.y) * (1.0 - brown)), 0.0, 1.0) * (isFront ? 1.0 : 0.88);
#endif
vec3 unstained = surface;
// The first heat bleaches the dye a little, leaving a faint pale line ahead of the brown.
surface = mix(surface, stock * 0.80, 0.05 * smoothstep(0.02, 0.2, brown) * smoothstep(0.55, 0.2, brown));
// Each bit of heat takes most from the blue and least from the red.
float heated = brown;
brown = pow(brown, 1.0 / SPREAD);
float dose = 2.0 * brown + 2.0 * brown * brown;
dose *= 1.0 + 0.05 * inkNoise.g + 0.04 * flaky.g;
surface *= exp(-vec3(0.34, 0.74, 1.42) * dose);
surface = mix(surface, vec3(0.040, 0.026, 0.018) * (0.7 + 0.6 * smoothstep(0.0, 0.3, surface.g)), smoothstep(1.3, 3.4, dose));
// Over that a little of a rougher one: yellow, brown, then nearly black, uneven like tea stains.
{
  vec3 stained = surface;
  surface = unstained;
  float near = 0.0;
#ifndef UNTOUCHED
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 2.4 + 0.5, r = SPREAD * (0.16 + 0.115 * float(i));
    near += (1.0 - burnAt(vSheet + r * vec2(cos(a), sin(a)) + ragged.gb * 0.10).g) * (1.0 - 0.07 * float(i));
  }
#endif
  near = clamp(near / (isFront ? 3.3 : 2.2) + 0.12 * flaky.g * near + 0.25 * ragged.b * near, 0.0, 1.0);
  // Heat finds some fibres before others, so browning runs ahead in blotches and lags in between.
  float uneven = 0.75 * blotch.r + 0.55 * ragged.g + 0.25 * flaky.g, spread = pow(toasted, 1.0 / SPREAD);
  float tan1 = clamp(spread + uneven * 1.5 * spread * (1.0 - spread) * 2.0, 0.0, 1.2) * (isFront ? 1.0 : 0.88);
  surface = mix(surface, stock * 0.72, 0.05 * smoothstep(0.02, 0.2, tan1) * smoothstep(0.55, 0.2, tan1));
  vec3 toast = vec3(0.088, 0.061, 0.042) * (0.55 + 0.9 * dot(surface, vec3(0.3, 0.6, 0.1)));
  surface = mix(surface * exp(-vec3(0.3, 0.8, 1.7) * tan1), toast, smoothstep(0.05, 0.6, tan1));
  surface = mix(surface, surface * vec3(0.34, 0.24, 0.18), smoothstep(0.45, 0.95, tan1 + 0.05 * flaky.r));
  surface *= mix(vec3(1.0), vec3(0.76, 0.57, 0.35), smoothstep(0.0, 0.18, near));
  surface *= mix(vec3(1.0), vec3(0.50, 0.36, 0.26), smoothstep(0.12, 0.42, near));
  surface = mix(surface, vec3(0.075, 0.046, 0.029) * (0.7 + 0.6 * dot(surface, vec3(0.33))), smoothstep(0.42, 0.85, near));
  // Dark freckles where a fibre has caught ahead of the rest.
  surface *= 1.0 - 0.75 * smoothstep(0.12, 0.5, tan1) * smoothstep(0.52, 0.95, flaky.b + 0.5 * ragged.r);
  surface = mix(surface, stained, SMOOTH);
}
// The picture lies on a skin of plastic. Right by the flame, where the paper is about to catch, that
// melts, and steam blows blisters in it. Further out the paper only browns.
float boiled = isFront ? smoothstep(0.59, 0.85, heated) : 0.0, melted = boiled * (1.0 - worn); // char keeps the dry crust of it
vec2 domes = vec2(0.0);
#ifndef UNTOUCHED
if (boiled > 0.02) {
  float blown = boiled * (1.0 - 0.25 * worn) * (0.80 + 1.157 * smoothstep(0.30, 0.70, cloud(vSheet * 2.6 + 11.0))); // more in some patches than others
  vec2 bent = vSheet + 0.05 * (vec2(cloud(vSheet * 11.0), cloud(vSheet * 11.0 + 40.0)) - 0.5); // none is quite round
  for (int s = 0; s < 2; s++) {
    float size = s == 0 ? 0.23 : 0.095;
    vec2 q = bent / size + float(s) * 17.0, cell = floor(q);
    for (int k = 0; k < 9; k++) {
      vec2 id = cell + vec2(k % 3, k / 3) - 1.0;
      vec2 d = q - id - 0.5 - 0.7 * (vec2(speckle(id + 11.0), speckle(id + 31.0)) - 0.5);
      d.x *= 0.8 + 0.5 * speckle(id + 71.0);
      float r = mix(0.14, 0.66, speckle(id) * speckle(id + 5.0)) * smoothstep(0.0, 0.5, blown - 0.75 * speckle(id + 57.0));
      float l = dot(d, d) / max(r * r, 1e-4);
      if (l < 1.0) domes = -d / r * 0.75 * smoothstep(1.0, 0.75, l);
    }
  }
}
#endif
// Soot smeared on by flames licking up the sheet, streaked upward and caught on the tooth.
{
  vec2 at = (vSheet + blotch.gb * vec2(0.16, 0.40) + uHalf) / SOOT_CELL + vec2(1.0, 0.0); // one empty column at the side
  float fallen = 0.0;
  for (int i = -2; i <= 2; i++) fallen += texture2D(uSoot, (at + vec2(float(i) * 0.9, 0.0)) / vec2(textureSize(uSoot, 0))).r * (3.0 - abs(float(i))) / 9.0;
  float streak = cloud(vec2(vSheet.x * 2.1 + blotch.g * 0.6, vSheet.y * 0.45)) - 0.5; // broad and soft, as smoke leaves it
  float soot = fallen * clamp(0.80 + 0.8 * streak + 0.35 * blotch.r + 0.12 * ragged.b + 0.2 * inkNoise.r, 0.0, 1.6) * (isFront ? 1.0 : 0.8);
  surface = mix(surface, vec3(0.030, 0.026, 0.023), min(0.86, soot * 1.15));
}
// Char: matte brown by the sound paper, black toward the hole, with paper's own grain.
vec3 coal = mix(vec3(0.034, 0.027, 0.023), vec3(0.021, 0.018, 0.017), smoothstep(0.08, 0.42, dist));
coal *= max(0.4, 1.0 + 1.5 * inkNoise.g + 0.26 * flaky.g + 0.14 * ragged.b);
float ash = worn * smoothstep(0.38, 0.75, dist + 0.10 * ragged.r); // thin, pale tips
coal = mix(coal, vec3(0.115, 0.104, 0.096) * max(0.4, 1.0 + 0.3 * flaky.b), ash * 0.6);
// Where the glow has passed along the rim it leaves a thin line of pale ash.
float spent = worn * smoothstep(0.085, 0.015, toHole + 0.030 * ragged.r + 0.018 * flaky.g) * smoothstep(0.75, 0.30, heat);
coal = mix(coal, vec3(0.15, 0.138, 0.128) * max(0.5, 1.0 + 0.5 * flaky.b + 0.5 * inkNoise.g), spent * 0.6);
if (crack) coal = vec3(0.012, 0.010, 0.009);
// A torn-off piece smoulders to ash, from its edges inward and in patches.
float gone = uAsh * 1.3 - 0.12 - clamp(0.42 + 0.30 * ragged.r + 0.16 * flaky.g + 0.22 * blotch.g + 0.5 * min(toHole, 0.4), 0.0, 1.0);
float cooled = uAsh > 0.0 ? smoothstep(0.0, 0.12, gone) * worn : 0.0;
float creeping = uAsh > 0.0 ? smoothstep(-0.05, 0.0, gone) * smoothstep(0.20, 0.0, gone) * worn : 0.0; // sharp ahead, dying away behind
coal = mix(coal, vec3(0.52, 0.50, 0.48) * max(0.5, 1.0 + 0.35 * flaky.b + 0.5 * inkNoise.g + 0.25 * ragged.b), cooled * 0.92);
// Behind the glowing edge the char goes dull, with patches of grey ash.
float dusty = worn * smoothstep(0.48, 0.70, patches(vSheet * 2.3 + 3.1)) * smoothstep(0.10, 0.35, toHole) * smoothstep(0.9, 0.35, heat);
coal = mix(coal, vec3(0.17, 0.160, 0.150) * max(0.5, 1.0 + 0.6 * flaky.b + 0.5 * inkNoise.g), dusty * 0.7);
// Wherever paper ends in a hole, fire ate it away: tan, brown, then black, with a ragged line.
float reached = max(0.0, toHole + 0.10 * ragged.g + 0.045 * flaky.r + 0.05 * blotch.r);
surface *= mix(vec3(1.0), vec3(0.62, 0.40, 0.20), smoothstep(0.492, 0.124, reached));
surface = mix(surface, vec3(0.075, 0.045, 0.028), smoothstep(0.24, 0.09, reached));
surface = mix(surface, vec3(0.018, 0.014, 0.012), smoothstep(0.12, 0.03, reached));
// Broken char is paler than its skin: loose fibres, deepest in shade halfway down.
vec3 fibres = vec3(0.105, 0.095, 0.087) * max(0.35, 1.0 + 1.1 * inkNoise.g + 0.45 * flaky.b + 0.35 * ragged.r) * (0.55 + 1.8 * (down - 0.5) * (down - 0.5));
coal = mix(coal, fibres, wall * (1.0 - cooled));
diffuseColor.rgb = mix(surface, coal, smoothstep(0.10, 0.75, charred));
// Paper curled over this spot keeps light off it.
float covered = clamp(vCover, 0.0, 1.0) * ((vFace > 0.5 && vFace < 1.5) ? 0.0 : 1.0);
vec3 open = pow(vec3(1.0 - 0.94 * covered), vec3(1.25, 1.45, 1.55));
float coverage = printed * (1.0 - dot(photo, vec3(0.2126, 0.7152, 0.0722)));
`;

// Surface: paper tooth as a slope map. Detail lost to mip levels becomes roughness,
// so the sheen stays the same as you zoom. Heat adds blisters, then crackle.
const FRAGMENT_SURFACE = /* glsl */`
#include <normal_fragment_maps>
{
  vec3 tooth = texture2D(uSurface, grainUv).rgb;
  vec2 slope = (tooth.rg * 2.0 - 1.0) * ${SLOPE_RANGE.toFixed(2)};
  float lost = max(tooth.b * ${(SLOPE_RANGE ** 2).toFixed(4)} - dot(slope, slope), 0.0);
  float strength = isEdge ? 1.6 : (isFront ? 1.0 : 1.25) * (1.0 + 0.9 * worn);
  if (!isEdge) {
    float face = isFront ? 1.0 : -1.0;
    slope += face * handled(vSheet) / strength;
  }
  slope += domes * (1.0 - 0.45 * worn) / strength;
  float blister = smoothstep(0.35, 0.95, scorch) * (1.0 - worn);
  vec2 bubble = (texture2D(uSurface, grainUv * 0.21 + 0.13).rg * 2.0 - 1.0) * ${SLOPE_RANGE.toFixed(2)};
  vec2 crackle = (texture2D(uSurface, grainUv * 0.47 + 0.57).rg * 2.0 - 1.0) * ${SLOPE_RANGE.toFixed(2)};
  slope += bubble * (0.5 * blister + 0.9 * worn) + crackle * (0.2 * blister + 0.5 * worn);
  vec3 across = normalize(vAcross - normal * dot(vAcross, normal) + vec3(1e-5));
  vec3 along = cross(normal, across);
  normal = normalize(normal - strength * (slope.x * across + slope.y * along));
  float alpha = roughnessFactor * roughnessFactor;
  roughnessFactor = sqrt(sqrt(alpha * alpha + strength * strength * lost));
#ifndef WHOLE
  // The lip is rounded: it turns over from the face, down the wall, and under.
  if (!crack && !isEdge && worn > 0.0 && margin < 0.45) {
    const float H = 0.02;
    float here = marginAt(cut, jog, held, pull);
    vec2 rise = vec2(marginAt(cut + vec2(H, 0.0), jog, held, pull), marginAt(cut + vec2(0.0, H), jog, held, pull)) - here;
    float slant = length(rise) / H;
    if (slant > 0.5) {
      vec3 away = -normalize(rise.x * across + rise.y * along);
      float lip = 0.7 * worn * smoothstep(0.035, 0.0, margin / slant);
      normal = normalize(mix(normal + away * lip, normal * (0.7 - 1.4 * down) + away, wall));
      roughnessFactor = mix(roughnessFactor, 0.95, wall);
    }
  }
#endif
}
`;

const FRAGMENT_ROUGHNESS = /* glsl */`
float roughnessFactor = isFront ? mix(0.55, 0.47, coverage) : (isEdge ? 0.95 : 0.68);
// The plastic coating melts to a sheen before it chars.
roughnessFactor = mix(roughnessFactor, 0.27, min(1.0, melted * 1.19));
roughnessFactor = mix(roughnessFactor, 0.78 + 0.15 * ash, worn);
`;

// Firelight: on the surface, through the paper from behind, and glowing char.
const FRAGMENT_FIRE = /* glsl */`
{
  vec3 toEye = normalize(vViewPosition);
  vec4 arriving = texture2D(uLight, vSheet / (2.0 * uHalf) + 0.5);
  vec3 from = uRoom * arriving.xyz;
  float reach = max(arriving.w, 0.0);
  float focus = clamp(length(from) / max(reach, 1e-4), 0.0, 1.0); // 1 when it all comes from one place
  vec3 l = from / max(length(from), 1e-5);
  float facing = dot(normal, l);
  float even = (1.0 - focus) / (1.0 + focus), tight = 1.0 + 2.0 * focus;
  float front = 0.25 * (even + (1.0 - even) * (tight + 1.0) * pow(0.5 + 0.5 * facing, tight));
  float behind = 0.25 * (even + (1.0 - even) * (tight + 1.0) * pow(0.5 - 0.5 * facing, tight));
  // Paper right under a flame would burn out to white, so its light is held back.
  float bright = reach * FIRELIGHT;
  bright *= mix(0.45, 1.0, uDark); // daylight drowns most of it
  vec3 warm = mix(vec3(1.0, 0.50, 0.19), vec3(1.0, 0.45, 0.14), uDark) * bright / (1.0 + 0.22 * bright);
  vec3 lit = warm * front * diffuseColor.rgb;
  lit += warm * vec3(1.0, 0.72, 0.42) * behind * 0.16 * sqrt(diffuseColor.rgb) * (1.0 - worn);
  // Char thins toward the hole and lets a deep red through.
  lit += warm * vec3(1.0, 0.30, 0.17) * behind * worn * (0.006 + 0.075 * smoothstep(0.12, 0.7, dist));
  float gloss = max(0.38, roughnessFactor * roughnessFactor); // flames are wide, so no hard glints
  vec3 h = normalize(l + toEye);
  float nh = max(0.0, dot(normal, h));
  float a2 = gloss * gloss;
  float den = nh * nh * (a2 - 1.0) + 1.0;
  float fresnel = 0.04 + 0.96 * pow(1.0 - max(0.0, dot(toEye, h)), 5.0);
  lit += warm * focus * fresnel * a2 / (den * den) * 0.16 * max(0.0, facing) * (1.0 - 0.9 * worn);
  // Melted plastic is wet and mirrors the flames themselves, each blister at the spot that faces them.
  if (melted > 0.02) {
    float toFire = 0.5 + 0.5 * dot(reflect(-toEye, normal), l);
    float mirror = 0.04 + 0.96 * pow(1.0 - max(0.0, dot(toEye, normal)), 5.0);
    lit += warm * vec3(1.0, 0.80, 0.55) * melted * mirror * (5.6 * smoothstep(0.90, 0.99, toFire) + 0.7 * toFire * toFire);
  }
  lit *= open;
  // Light that gets under a curl has bounced off paper, and comes out redder.
  lit += warm * 0.5 * vec3(1.0, 0.55, 0.40) * (1.0 - open.g) * 0.10 * diffuseColor.rgb;
  // Embers: hot char smoulders in a band along the burning edge, hottest at the rim and fading
  // through deep red into black. Air moves over it, so patches slowly brighten and die down.
  if (charred > 0.45 && uCool < 0.99 && ((toHole < 0.6 && heat > 0.04) || creeping > 0.0)) {
    // How much is missing round here: next to nothing at a crack, half at an open edge, most of it on a thin shred.
    float missing = 0.0;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.7854 + 0.2, r = i % 2 == 0 ? 0.13 : 0.22;
      missing += 0.125 * (1.0 - smoothstep(0.25, 0.65, burnAt(vSheet + r * vec2(cos(a), sin(a))).b));
    }
    float openEdge = smoothstep(0.12, 0.30, missing) * mix(1.0, 0.35, smoothstep(0.55, 0.80, missing));
    float air = patches(vSheet * 1.3 + vec2(uTime * 0.06, uTime * -0.08));
    float fine = patches(vSheet * 6.5 + vec2(uTime * -0.10, uTime * 0.05));
    float fanned = smoothstep(0.36, 0.74, air + 0.55 * (fine - 0.5));
    float width = mix(0.035, 0.125, fanned) * (0.6 + 0.8 * fine); // cm
    float rim = max(0.0, toHole + 0.012 * flaky.r);
    float hot = smoothstep(0.10, 0.55, heat + 0.10 * ragged.g) * smoothstep(0.45, 0.95, charred) * smoothstep(0.04, 0.16, dist);
    float ember = hot * openEdge * (exp(-rim / width) * (0.10 + 0.90 * fanned) + 0.42 * exp(-rim / 0.24) * smoothstep(0.1, 0.8, fanned)) * (1.0 - cooled);
    ember = max(ember, creeping * (0.25 + 0.6 * fanned));
    // Flecks of ash sit on the glow, and the char's grain breaks it up.
    ember *= clamp(0.82 + 0.45 * flaky.g + 0.9 * inkNoise.g + 0.25 * ragged.r, 0.25, 1.15) * (1.0 - uCool);
    lit += mix(vec3(1.0, 0.075, 0.008), vec3(1.0, 0.34, 0.055), smoothstep(0.35, 1.05, ember)) * pow(ember, 2.0) * 9.0;
  }
  totalEmissiveRadiance += max(lit, vec3(0.0));
}
`;

const FRAGMENT_SHADE = /* glsl */`
if (uSpot > 0.0) { // the camera looks straight along z, so view and room share their axes
  reflectedLight.directDiffuse += diffuseColor.rgb * BEAM_COLOUR * uSpot * beamAt(cameraPosition - vViewPosition) * max(0.0, dot(normal, TO_BEAM));
}
reflectedLight.directDiffuse *= open;
reflectedLight.directSpecular *= open;
reflectedLight.indirectDiffuse *= open;
reflectedLight.indirectSpecular *= open;
`;

// The fire renderer needs depth, so alpha carries 1 / distance.
const FRAGMENT_END = /* glsl */`
#include <opaque_fragment>
gl_FragColor.rgb = clamp(gl_FragColor.rgb, 0.0, 24.0);
gl_FragColor.a = 1.0 / vViewPosition.z;
`;

// Light from the studio's softboxes, by the same formulas as three.js (linearly transformed cosines),
// which follow the outline of each box twice for every pixel: for matte light and for sheen. Matte
// light depends on the angle to the paper only at the very end, and the rest hardly changes from
// one corner of the mesh to the next. So that part is worked out there and blended in between.
const SOFTBOX_EDGE = /* glsl */`
vec3 softboxEdge(vec3 a, vec3 b) {
  float x = dot(a, b), y = abs(x);
  float v = (0.8543985 + (0.4965155 + 0.0145206 * y) * y) / (3.4175940 + (4.1616724 + y) * y);
  return cross(a, b) * (x > 0.0 ? v : 0.5 * inversesqrt(max(1.0 - x * x, 1e-7)) - v);
}
`;
const SOFTBOX_VERTEX_HEAD = /* glsl */`
#if NUM_RECT_AREA_LIGHTS > 0
struct RectAreaLight { vec3 color; vec3 position; vec3 halfWidth; vec3 halfHeight; };
uniform RectAreaLight rectAreaLights[NUM_RECT_AREA_LIGHTS];
varying vec3 vSoftbox[NUM_RECT_AREA_LIGHTS];
${SOFTBOX_EDGE}
#endif
`;
const SOFTBOX_VERTEX = /* glsl */`
#include <project_vertex>
#if NUM_RECT_AREA_LIGHTS > 0
for (int i = 0; i < NUM_RECT_AREA_LIGHTS; i++) {
  vec3 to = rectAreaLights[i].position - mvPosition.xyz, w = rectAreaLights[i].halfWidth, h = rectAreaLights[i].halfHeight;
  vec3 a = normalize(to + w - h), b = normalize(to - w - h), c = normalize(to - w + h), d = normalize(to + w + h);
  bool infront = dot(cross(w, h), to) >= 0.0;
  vSoftbox[i] = infront ? softboxEdge(a, b) + softboxEdge(b, c) + softboxEdge(c, d) + softboxEdge(d, a) : vec3(0.0);
}
#endif
`;
const SOFTBOX_FRAGMENT_HEAD = THREE.ShaderChunk.lights_physical_pars_fragment.replace(/#define RE_Direct_RectArea\s.*/, '') + /* glsl */`
#if NUM_RECT_AREA_LIGHTS > 0
varying vec3 vSoftbox[NUM_RECT_AREA_LIGHTS];
${SOFTBOX_EDGE}
#endif
`;
const SOFTBOX_FRAGMENT = /* glsl */`
#include <lights_fragment_begin>
#if NUM_RECT_AREA_LIGHTS > 0
{
  vec3 N = geometryNormal, V = geometryViewDir;
  vec2 at = LTC_Uv(N, V, material.roughness);
  vec4 t1 = textureLod(ltc_1, at, 0.0), t2 = textureLod(ltc_2, at, 0.0);
  vec3 sheen = material.specularColorBlended * t2.x + (material.specularF90 - material.specularColorBlended) * t2.y;
  vec3 T1 = normalize(V - N * dot(V, N)), T2 = -cross(N, T1);
  vec3 X = t1.x * T1 + t1.z * N, Z = t1.y * T1 + t1.w * N;
  for (int i = 0; i < NUM_RECT_AREA_LIGHTS; i++) {
    vec3 f = vSoftbox[i];
    float l = length(f);
    reflectedLight.directDiffuse += rectAreaLights[i].color * material.diffuseContribution * max((l * l - dot(f, N)) / (l + 1.0), 0.0);
    if (l == 0.0) continue;
    vec3 to = rectAreaLights[i].position - geometryPosition, w = rectAreaLights[i].halfWidth, h = rectAreaLights[i].halfHeight;
    to = vec3(dot(X, to), dot(T2, to), dot(Z, to)); w = vec3(dot(X, w), dot(T2, w), dot(Z, w)); h = vec3(dot(X, h), dot(T2, h), dot(Z, h));
    vec3 a = normalize(to + w - h), b = normalize(to - w - h), c = normalize(to - w + h), d = normalize(to + w + h);
    f = softboxEdge(a, b) + softboxEdge(b, c) + softboxEdge(c, d) + softboxEdge(d, a);
    l = length(f);
    reflectedLight.directSpecular += rectAreaLights[i].color * sheen * max((l * l + f.z) / (l + 1.0), 0.0);
  }
}
#endif
`;

// The wall only needs to know where there is paper, so its shadow is drawn from a plain outline, holes and all.
// Alpha is how much of the pixel the paper covers.
const OUTLINE_FRAGMENT = /* glsl */`
${FRAGMENT_HEAD}
varying vec3 vViewPosition;
void main() {
  ${FRAGMENT_HOLES}
  gl_FragColor = vec4(covers);
}
`;

export async function createPrint(renderer) {
  const anisotropy = renderer.capabilities.getMaxAnisotropy();
  const [surface, ink] = await Promise.all([
    paperTexture('textures/surface.png', anisotropy),
    paperTexture('textures/ink.png', anisotropy),
  ]);

  const one = (bytes) => dataTexture(new Uint8Array(bytes), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  const unburnt = one([0, 255, 255, 0]);
  const clean = one([0, 0, 0, 0]);
  const shared = {
    uPhoto: { value: null },
    uCredit: { value: clean },
    uCreditBox: { value: new THREE.Vector4() },
    uCrease: { value: new THREE.Vector4() },
    uDents: { value: new THREE.Vector2() },
    uSurface: { value: surface },
    uInk: { value: ink },
    uImageHalf: { value: new THREE.Vector2(1, 1) },
    uHalf: { value: new THREE.Vector2(1, 1) },
    uGrid: { value: new THREE.Vector2(2, 2) },
    uBurn: { value: unburnt },
    uSoot: { value: clean },
    uBrowned: { value: clean },
    uLabels: { value: null },
    uTime: { value: 0 },
    uLight: { value: one([0, 0, 0, 0]) },
    uRoom: { value: new THREE.Matrix3() },
    uDark: { value: 0 }, uSpot: { value: 0 },
  };

  function paperMaterial(uniforms, kind = {}) {
    const material = new THREE.MeshPhysicalMaterial({ metalness: 0, ior: 1.5, side: THREE.DoubleSide });
    Object.assign(material.defines, kind);
    material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = VERTEX_HEAD + SOFTBOX_VERTEX_HEAD + shader.vertexShader
        .replace('#include <project_vertex>', SOFTBOX_VERTEX)
        .replace('#include <beginnormal_vertex>', VERTEX_NORMAL)
        .replace('#include <begin_vertex>', VERTEX_POSITION);
      shader.fragmentShader = FRAGMENT_HEAD + shader.fragmentShader
        .replace('#include <lights_physical_pars_fragment>', SOFTBOX_FRAGMENT_HEAD)
        .replace('#include <lights_fragment_begin>', SOFTBOX_FRAGMENT)
        .replace('#include <map_fragment>', FRAGMENT_HOLES + FRAGMENT_COLOUR)
        .replace('#include <roughnessmap_fragment>', FRAGMENT_ROUGHNESS)
        .replace('#include <normal_fragment_maps>', FRAGMENT_SURFACE)
        .replace('#include <emissivemap_fragment>', FRAGMENT_FIRE)
        .replace('#include <aomap_fragment>', FRAGMENT_SHADE)
        .replace('#include <opaque_fragment>', FRAGMENT_END);
    };
    return material;
  }

  /** A mesh of paper. It comes with one outline that casts its shadow, and one drawn first to
   *  find what shows: burnt paper is several layers deep, and shading them all takes long. */
  function paper(geometry, uniforms) {
    const material = paperMaterial(uniforms);
    material.depthFunc = THREE.EqualDepth;
    material.depthWrite = false;
    const mesh = new THREE.Mesh(geometry, material);
    const outline = () => new THREE.Mesh(geometry, new THREE.ShaderMaterial({
      vertexShader: OUTLINE_VERTEX, fragmentShader: OUTLINE_FRAGMENT, uniforms, side: THREE.DoubleSide,
    }));
    const shadow = outline(), first = outline();
    shadow.layers.set(OUTLINE);
    shadow.material.defines.FLAT = ''; // a shadow is too soft to show the paper's thickness
    first.material.colorWrite = false;
    first.material.alphaToCoverage = true; // at the edge of a hole, only some of a pixel's samples take the paper's depth
    first.renderOrder = -1;
    for (const m of [shadow, first]) {
      m.frustumCulled = m.matrixAutoUpdate = false;
      mesh.add(m);
    }
    mesh.frustumCulled = false;
    return mesh;
  }

  const uniforms = { ...shared, uPos: { value: null }, uPull: { value: null }, uId: { value: 0 }, uAsh: { value: 0 }, uCrumble: { value: 0 }, uCool: { value: 0 } };
  const geometry = sheetGeometry();
  const { zones, meshes } = geometry.userData;
  let cut = meshes[0];
  const mesh = paper(geometry, uniforms);
  mesh.geometry = mesh.children[1].geometry = part();
  // Paper the fire has not reached, or only toasted, is drawn without all the work that burnt paper takes.
  const [untouched, warm] = [{ WHOLE: '', UNTOUCHED: '' }, { WHOLE: '' }].map((kind) => {
    const m = new THREE.Mesh(part(), paperMaterial(uniforms, kind));
    m.frustumCulled = m.matrixAutoUpdate = false;
    mesh.add(m);
    return m;
  });
  /** The same points and triangles, to draw some of. */
  function part() {
    const g = new THREE.BufferGeometry();
    for (const name of ['position', 'normal', 'face']) g.setAttribute(name, geometry.attributes[name]);
    return g.setIndex(geometry.index);
  }
  function divide(changed) {
    if (!changed) return;
    const [fresh, whole, end] = zones.ends;
    untouched.geometry.setDrawRange(0, fresh);
    warm.geometry.setDrawRange(fresh, whole - fresh);
    mesh.geometry.setDrawRange(whole, end - whole);
    geometry.setDrawRange(0, end);
    geometry.index.clearUpdateRanges();
    geometry.index.addUpdateRange(0, end);
    geometry.index.needsUpdate = true;
  }
  const half = new THREE.Vector2(1, 1);
  const simulation = createRunner();

  return {
    mesh,
    half,
    uniforms,
    simulation,
    sheet: null, // the paper and its burn, as of the last step the simulation finished
    field: null,

    /** Put an image (canvas) on a fresh sheet cut to match. */
    /** credit: lines of text for the back, if any. */
    setImage(canvas, credit = null) {
      if (uniforms.uPhoto.value?.image !== canvas) {
        const photo = new THREE.CanvasTexture(canvas);
        photo.colorSpace = THREE.SRGBColorSpace;
        photo.anisotropy = anisotropy;
        uniforms.uPhoto.value?.dispose();
        uniforms.uPhoto.value = photo;
      }
      half.copy(sheetHalfSize(canvas.width / canvas.height));
      uniforms.uHalf.value.copy(half);
      uniforms.uImageHalf.value.set(half.x - BORDER, half.y - BORDER);
      wear(half, uniforms.uCrease.value, uniforms.uDents.value);
      if (uniforms.uCredit.value !== clean) uniforms.uCredit.value.dispose();
      uniforms.uCredit.value = credit ? setCredit(credit, half, uniforms.uCreditBox.value, anisotropy) : clean;

      const sheet = this.sheet = new SheetView(half.x, half.y, sheetHeight);
      simulation.prepare(half.x, half.y);
      uniforms.uGrid.value.set(sheet.gx, sheet.gy);
      uniforms.uPos.value?.dispose();
      uniforms.uPos.value = dataTexture(sheet.pos, sheet.gx, sheet.gy, THREE.RGBAFormat, THREE.FloatType);
      const pull = this.pull = new Uint8Array(sheet.n);
      uniforms.uPull.value?.dispose();
      uniforms.uPull.value = dataTexture(pull, sheet.gx, sheet.gy, THREE.RedFormat, THREE.UnsignedByteType, THREE.LinearFilter);
      uniforms.uLabels.value?.dispose();
      uniforms.uLabels.value = dataTexture(new Uint8Array(sheet.n), sheet.gx, sheet.gy, THREE.RedFormat, THREE.UnsignedByteType);
      if (uniforms.uBurn.value !== unburnt) { uniforms.uBurn.value.dispose(); uniforms.uSoot.value.dispose(); uniforms.uBrowned.value.dispose(); }
      uniforms.uBurn.value = unburnt;
      uniforms.uSoot.value = clean;
      uniforms.uBrowned.value = clean;
      this.field = null;
      this.tweens = [new Tween(uniforms.uPos.value, sheet.pos), new Tween(uniforms.uPull.value, pull)];
      divide(zones.reset());
    },

    /** Set up the burn state. Called when a flame first touches the sheet. */
    prepareBurn() {
      const field = this.field = new BurnView(half.x, half.y);
      uniforms.uBurn.value = dataTexture(field.pixels, field.nx, field.ny, THREE.RGBAFormat, THREE.UnsignedByteType, THREE.LinearFilter);
      this.tweens.push(new Tween(uniforms.uBurn.value, field.pixels));
      uniforms.uSoot.value = dataTexture(field.stain, field.pw, field.ph, THREE.RedFormat, THREE.UnsignedByteType, THREE.LinearFilter);
      uniforms.uBrowned.value = dataTexture(field.browned, field.nx, field.ny, THREE.RedFormat, THREE.UnsignedByteType, THREE.LinearFilter);
      this.tweens.push(new Tween(uniforms.uBrowned.value, field.browned));
      zones.watch(field);
    },

    upload() {
      measurePull(this.sheet.pos, this.sheet, this.pull);
      uniforms.uPull.value.needsUpdate = true;
      uniforms.uBurn.value.needsUpdate = true;
      uniforms.uSoot.value.needsUpdate = true;
      uniforms.uBrowned.value.needsUpdate = true;
      uniforms.uPos.value.needsUpdate = true;
      divide(zones.update());
    },

    /** Squares much smaller than a pixel take long and show nothing, so use larger ones when the
     *  print is small on the screen. pixels: how many a centimetre of the print covers. */
    fitTo(pixels) {
      const across = Math.max(half.x / NX, half.y / NY) * 2 * pixels;
      const [least, most] = PHONE ? [4.2, 4.8] : [2.7, 3.1]; // a phone's pixels are finer to the eye
      if (cut === meshes[0] ? across < least : across > most) {
        cut = meshes[cut === meshes[0] ? 1 : 0];
        divide(zones.choose(cut));
      }
    },

    /** Call when paper has come loose. */
    relabel() {
      const { gx, gy } = this.sheet, labels = uniforms.uLabels.value;
      labels.needsUpdate = true;
      zones.relabel(labels.image.data, gx, gy);
    },

    /** A torn-off piece: the same sheet, showing only its own particles. */
    makePiece(pos, id, members) {
      const { sheet } = this, { gx, gy, n } = sheet;
      const near = new Uint8Array(n);
      for (const k of members) {
        for (let j = -2; j <= 2; j++) {
          for (let i = -2; i <= 2; i++) {
            const x = k % gx + i, y = Math.floor(k / gx) + j;
            if (x >= 0 && x < gx && y >= 0 && y < gy) near[y * gx + x] = 1;
          }
        }
      }
      const at = geometry.attributes.position.array, index = [], { all } = cut;
      for (let t = 0; t < all.length; t += 3) {
        const a = all[t] * 3;
        const k = Math.round((at[a + 1] * 0.5 + 0.5) * (gy - 1)) * gx + Math.round((at[a] * 0.5 + 0.5) * (gx - 1));
        if (near[k]) index.push(all[t], all[t + 1], all[t + 2]);
      }
      const g = new THREE.BufferGeometry();
      for (const name of ['position', 'normal', 'face']) g.setAttribute(name, geometry.attributes[name]);
      g.setIndex(index);
      const pull = new Uint8Array(n), around = [];
      for (let k = 0; k < n; k++) if (near[k]) around.push(k);
      const own = { ...shared, uPos: { value: dataTexture(pos, gx, gy, THREE.RGBAFormat, THREE.FloatType) },
        uPull: { value: dataTexture(pull, gx, gy, THREE.RedFormat, THREE.UnsignedByteType, THREE.LinearFilter) }, uId: { value: id }, uAsh: { value: 0 }, uCrumble: { value: 0 }, uCool: { value: 0 } };
      const piece = paper(g, own);
      piece.userData.uniforms = own;
      piece.userData.tweens = [new Tween(own.uPos.value, pos), new Tween(own.uPull.value, pull)];
      /** Call when its particles have moved. */
      piece.userData.upload = () => {
        measurePull(pos, sheet, pull, around);
        own.uPos.value.needsUpdate = own.uPull.value.needsUpdate = true;
      };
      return piece;
    },

    disposePiece(piece) {
      piece.userData.uniforms.uPos.value.dispose();
      piece.userData.uniforms.uPull.value.dispose();
      piece.material.dispose();
      for (const outline of piece.children) outline.material.dispose();
      // Its geometry shares buffers with the print, so only the index is its own.
      for (const name of ['position', 'normal', 'face']) piece.geometry.deleteAttribute(name);
      piece.geometry.dispose();
    },
  };
}

/** A large softbox high on the left, a weak cool fill, a strip behind, and a dark room. */
export function lightStudio(scene, renderer) {
  RectAreaLightUniformsLib.init();

  const lights = [];
  const softbox = (colour, intensity, w, h, x, y, z) => {
    const light = new THREE.RectAreaLight(colour, intensity, w, h);
    light.position.set(x, y, z);
    light.lookAt(0, 0, 0);
    scene.add(light);
    lights.push([light, intensity]);
  };
  softbox(0xfffaf3, 14.5, 28, 40, ...LAMP);
  softbox(0xe6eeff, 1.1, 90, 90, 85, -10, 70);
  softbox(0xf2f6ff, 5, 20, 90, 60, 45, -60);

  // Room bounce for ambient light.
  const room = new THREE.Scene();
  const walls = new THREE.Mesh(
    new THREE.BoxGeometry(10, 10, 10),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.085, 0.085, 0.09), side: THREE.BackSide }),
  );
  room.add(walls);
  const panel = (r, g, b, w, h, x, y, z) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(r, g, b), side: THREE.DoubleSide }),
    );
    m.position.set(x, y, z);
    m.lookAt(0, 0, 0);
    room.add(m);
  };
  panel(0.7, 0.68, 0.64, 7, 7, 0, 4.9, 0);
  panel(0.30, 0.29, 0.27, 9, 3, 0, -4.8, 1);
  panel(0.35, 0.40, 0.48, 3, 6, 4.8, 0.5, 1);
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(room, 0.06).texture;
  pmrem.dispose();

  /** Dim the studio (1 = full) so firelight can take over. night: from 0 to 1, how much of
   *  what is left is soft cool light from the far side of the room instead of the lamp. */
  return (level, night) => {
    const share = [1 - 0.88 * night, 1 + 2.2 * night, 1 - 0.6 * night]; // lamp, fill, behind
    lights.forEach(([light, full], i) => { light.intensity = full * level * share[i]; });
    scene.environmentIntensity = level * (1 + 1.6 * night);
  };
}
