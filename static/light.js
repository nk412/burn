// Firelight on the paper, measured from the flames themselves. The gas is reduced to
// three coarse copies holding light given off and paper in the way. From each spot on
// the sheet, 32 widening cones then look out through them: near the paper they read
// the finest copy, further out the coarser ones. Alone, 32 cones would each leave a faint
// image of the flame on the paper, so every spot in a 4 by 4 block turns its cones a
// different way, and blending the block gives the result of 512. The result is a small
// map of the sheet: how much light arrives (w) and mostly from where (xyz).
//
// The wall gets its own map: the light of the flames, less what the print hides.
import * as THREE from 'three';
import { BACK } from './wall.js';

const TILES = 8;
const CONES = 32;
const MAP_STEP = 0.12; // cm between spots on the map
export const WALL_HALF = new THREE.Vector2(48, 36); // cm of wall the fire can light, from the middle

const QUAD = /* glsl */`
out vec2 vUv;
void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }
`;

const HEAD = /* glsl */`
precision highp float;
precision highp int;
const int TILES = ${TILES};
in vec2 vUv;
layout(location = 0) out vec4 oOut;
`;

// Halve a volume. The first pass also turns gas into light.
const REDUCE = /* glsl */`
uniform sampler2D uGas, uSurface;
uniform ivec3 uSize; // of the result
uniform bool uFirst;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  ivec2 tile = px / uSize.xy;
  int z = tile.y * TILES + tile.x;
  if (z >= uSize.z) { oOut = vec4(0.0); return; }
  ivec2 cell = (px - tile * uSize.xy) * 2;
  ivec2 fine = uSize.xy * 2;
  float light = 0.0, paper = 0.0;
  for (int k = 0; k < 2; k++) {
    int zz = z * 2 + k;
    ivec2 at = ivec2(zz % TILES, zz / TILES) * fine + cell;
    for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
      vec4 s = texelFetch(uGas, at + ivec2(i, j), 0);
      if (uFirst) {
        // Matches how the flames are drawn: richest and brightest near the paper.
        light += smoothstep(0.30, 0.95, s.x) * (0.45 + 1.9 * smoothstep(0.10, 0.80, s.y));
        paper += min(1.0, texelFetch(uSurface, at + ivec2(i, j), 0).w);
      } else {
        light += s.x;
        paper += s.y;
      }
    }
  }
  // A sheet one cell thick still blocks a coarser cell almost completely.
  oOut = vec4(light / 8.0, min(1.0, paper / 8.0 * 1.7), 0.0, 1.0);
}
`;

const GATHER = /* glsl */`
uniform sampler2D uPos, uLabels, uFine, uMiddle, uCoarse;
uniform vec2 uGrid;
uniform float uId, uCell;
uniform mat4 uBody;
uniform vec3 uMin;
uniform ivec3 uN;
uniform vec3 uCones[${CONES}];
uniform mat3 uTurns[16];

vec3 particle(vec2 at) {
  vec2 cell = min(floor(at), uGrid - 2.0), t = at - cell;
  ivec2 c = ivec2(cell);
  return mix(mix(texelFetch(uPos, c, 0).xyz, texelFetch(uPos, c + ivec2(1, 0), 0).xyz, t.x),
    mix(texelFetch(uPos, c + ivec2(0, 1), 0).xyz, texelFetch(uPos, c + ivec2(1, 1), 0).xyz, t.x), t.y);
}
vec2 volume(sampler2D t, vec3 g, vec3 n) { // g from 0 to 1 across the box
  vec3 q = g * n;
  vec2 xy = clamp(q.xy, vec2(0.5), n.xy - 0.5);
  float z = clamp(q.z - 0.5, 0.0, n.z - 1.0), z0 = floor(z), z1 = min(z0 + 1.0, n.z - 1.0);
  vec2 size = vec2(textureSize(t, 0));
  vec2 a = (vec2(mod(z0, float(TILES)), floor(z0 / float(TILES))) * n.xy + xy) / size;
  vec2 b = (vec2(mod(z1, float(TILES)), floor(z1 / float(TILES))) * n.xy + xy) / size;
  return mix(texture(t, a).xy, texture(t, b).xy, z - z0);
}
void main() {
  vec2 at = vUv * (uGrid - 1.0);
  if (abs(texelFetch(uLabels, ivec2(at + 0.5), 0).r * 255.0 - uId) > 0.5) discard;
  vec3 p = (uBody * vec4(particle(at), 1.0)).xyz;
  vec3 n = vec3(uN);
  vec3 from = vec3(0.0);
  float total = 0.0;
  ivec2 place = ivec2(gl_FragCoord.xy) & 3;
  int turn = place.y * 4 + place.x;
  float start = 0.30 * pow(1.62, (float((turn * 7) & 15) + 0.5) / 16.0 - 0.5);
  for (int c = 0; c < ${CONES}; c++) {
    vec3 dir = uTurns[turn] * uCones[c];
    float clear = 1.0, sum = 0.0, far = start;
    for (int s = 0; s < 8; s++) {
      float next = far * 1.62, len = next - far;
      vec3 g = (p + dir * (far + len * 0.5) - uMin) / (uCell * n);
      vec3 inside = min(g, 1.0 - g);
      if (min(inside.x, min(inside.y, inside.z)) > 0.0) {
        float level = log2(max(1.0, (far + len * 0.5) * 0.72 / (uCell * 2.0)));
        vec2 v = level < 1.0
          ? mix(volume(uFine, g, n / 2.0), volume(uMiddle, g, n / 4.0), level)
          : mix(volume(uMiddle, g, n / 4.0), volume(uCoarse, g, n / 8.0), min(level - 1.0, 1.0));
        sum += clear * v.x * len;
        // The sheet itself is all around the starting point, so ignore paper that close.
        clear *= 1.0 - 0.8 * v.y * smoothstep(0.4, 1.3, far);
      }
      far = next;
    }
    from += dir * sum;
    total += sum;
  }
  oOut = vec4(from, total) * (4.0 * 3.14159 / float(${CONES}));
}
`;

// Blend each 4 by 4 block, reading only the same piece of paper.
const BLEND = /* glsl */`
uniform sampler2D uMap, uLabels;
uniform vec2 uGrid;
uniform float uId;
uniform int uShift;
bool ours(ivec2 px, vec2 size) {
  vec2 at = (vec2(px) + 0.5) / size * (uGrid - 1.0);
  return abs(texelFetch(uLabels, ivec2(at + 0.5), 0).r * 255.0 - uId) < 0.5;
}
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy), size = textureSize(uMap, 0);
  if (!ours(here, vec2(size))) discard;
  vec4 sum = vec4(0.0);
  float count = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    ivec2 px = here + ivec2(i, j) - uShift;
    if (any(lessThan(px, ivec2(0))) || any(greaterThanEqual(px, size)) || !ours(px, vec2(size))) continue;
    sum += texelFetch(uMap, px, 0);
    count += 1.0;
  }
  oOut = sum / count;
}
`;

const WALL = /* glsl */`
uniform sampler2D uLight, uBurn, uLabels;
uniform mat4 uToRoom, uToSheet; // from the wall to the space of the gas, and from there to the print
uniform vec3 uMin;
uniform float uCell;
uniform ivec3 uSize; // cells of uLight
uniform vec2 uHalf, uGrid, uWall;
void main() {
  vec3 p = (uToRoom * vec4((vUv * 2.0 - 1.0) * uWall, ${BACK.toFixed(1)}, 1.0)).xyz;
  vec3 out3 = mat3(uToRoom) * vec3(0.0, 0.0, 1.0);
  vec3 eye = (uToSheet * vec4(p, 1.0)).xyz;
  ivec2 place = ivec2(gl_FragCoord.xy) & 3;
  float turn = float((place.y * 4 + place.x) * 7 & 15);
  vec3 jitter = fract((turn + 0.5) * vec3(0.0625, 0.7548777, 0.5698403));
  float cube = uCell * 16.0, sum = 0.0;
  for (int z = 0; z < uSize.z; z++) for (int y = 0; y < uSize.y; y++) for (int x = 0; x < uSize.x; x++) {
    float light = texelFetch(uLight, ivec2(z % TILES, z / TILES) * uSize.xy + ivec2(x, y), 0).x;
    if (light < 0.0005) continue;
    vec3 at = uMin + (vec3(x, y, z) + jitter) * cube;
    vec3 way = at - p;
    float far = dot(way, way);
    float seen = 1.0;
    // Where the line from the wall to the flame crosses the print, is there paper?
    vec3 end = (uToSheet * vec4(at, 1.0)).xyz;
    if (eye.z * end.z < 0.0) {
      vec2 s = mix(eye.xy, end.xy, eye.z / (eye.z - end.z)) / (2.0 * uHalf) + 0.5;
      if (all(greaterThan(s, vec2(0.0))) && all(lessThan(s, vec2(1.0)))
        && texelFetch(uLabels, ivec2(s * (uGrid - 1.0) + 0.5), 0).r < 0.002) seen = 1.0 - 0.60 * smoothstep(0.2, 0.6, textureLod(uBurn, s, 0.0).b); // some light gets round and through the paper
    } else seen = 0.70; // between the print and the wall, where flames are thinner
    sum += light * seen * max(0.0, dot(way, out3)) / (far * sqrt(far) + 60.0);
  }
  oOut = vec4(sum * cube * cube * cube, 0.0, 0.0, 1.0);
}
`;
const SMOOTH = /* glsl */`
uniform sampler2D uMap;
uniform int uShift;
void main() {
  ivec2 here = ivec2(gl_FragCoord.xy), most = textureSize(uMap, 0) - 1;
  float sum = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) sum += texelFetch(uMap, clamp(here + ivec2(i, j) - uShift, ivec2(0), most), 0).x;
  oOut = vec4(sum / 16.0, 0.0, 0.0, 1.0);
}
`;

export function createFirelight(renderer, N) {
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
  quad.frustumCulled = false;
  const target = (w, h) => new THREE.WebGLRenderTarget(w, h, {
    type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
  });
  const levels = [2, 4, 8, 16].map((by) => {
    const size = N.clone().divideScalar(by);
    return { size, target: target(size.x * TILES, size.y * Math.ceil(size.z / TILES)) };
  });
  const pass = (fragmentShader, uniforms) => new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, vertexShader: QUAD, fragmentShader: HEAD + fragmentShader, uniforms, depthTest: false, depthWrite: false,
  });
  const reduce = pass(REDUCE, { uGas: { value: null }, uSurface: { value: null }, uSize: { value: new THREE.Vector3() }, uFirst: { value: true } });
  const cones = Array.from({ length: CONES }, (_, i) => { // spread evenly over a sphere
    const y = 1 - (i + 0.5) / CONES * 2, r = Math.sqrt(1 - y * y), a = i * 2.3999632;
    return new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r);
  });
  const turns = Array.from({ length: 16 }, (_, i) => { // spread evenly over all rotations
    const a = (i + 0.5) / 16, b = 2 * Math.PI * ((i * 0.7548776662) % 1), c = 2 * Math.PI * ((i * 0.5698402910) % 1);
    const q = new THREE.Quaternion(Math.sqrt(1 - a) * Math.sin(b), Math.sqrt(1 - a) * Math.cos(b), Math.sqrt(a) * Math.sin(c), Math.sqrt(a) * Math.cos(c));
    return new THREE.Matrix3().setFromMatrix4(new THREE.Matrix4().makeRotationFromQuaternion(q));
  });
  const gather = pass(GATHER, {
    uTurns: { value: turns },
    uPos: { value: null }, uLabels: { value: null }, uGrid: { value: null }, uId: { value: 0 }, uBody: { value: null },
    uFine: { value: levels[0].target.texture }, uMiddle: { value: levels[1].target.texture }, uCoarse: { value: levels[2].target.texture },
    uMin: { value: new THREE.Vector3() }, uCell: { value: 1 }, uN: { value: N }, uCones: { value: cones },
  });
  const map = target(1, 1), rough = target(1, 1);
  const blend = pass(BLEND, { uMap: { value: null }, uLabels: { value: null }, uGrid: { value: null }, uId: { value: 0 }, uShift: { value: 2 } });
  const wall = target(128, 96), wallRough = target(128, 96);
  const reach = pass(WALL, {
    uLight: { value: levels[3].target.texture }, uSize: { value: levels[3].size }, uBurn: { value: null }, uLabels: { value: null },
    uToRoom: { value: new THREE.Matrix4() }, uToSheet: { value: new THREE.Matrix4() }, uMin: { value: new THREE.Vector3() }, uCell: { value: 1 },
    uHalf: { value: null }, uGrid: { value: null }, uWall: { value: WALL_HALF },
  });
  const smooth = pass(SMOOTH, { uMap: { value: null }, uShift: { value: 2 } });
  const draw = (material, to) => {
    quad.material = material;
    renderer.setRenderTarget(to);
    renderer.render(quad, camera);
  };
  /** Draw only to the part of the map a piece of paper covers, from (x0, y0) to (x1, y1) with the sheet 1 wide and high. */
  const only = (to, extent) => {
    to.scissorTest = Boolean(extent);
    if (!extent) return;
    const { width: w, height: h } = to, x = Math.max(0, Math.floor(extent.x0 * w) - 1), y = Math.max(0, Math.floor(extent.y0 * h) - 1);
    to.scissor.set(x, y, Math.min(w, Math.ceil(extent.x1 * w) + 1) - x, Math.min(h, Math.ceil(extent.y1 * h) + 1) - y);
  };
  // How much flame there is and where, for the sound of it. The coarsest copy of the gas is small
  // enough to bring back from the graphics chip: asked for now, it arrives a frame or two later
  // without holding anything up.
  const flame = { amount: 0, x: 0, y: 0, z: 0, wide: 0, known: false };
  let asked = 0, measures = true, fire = 0;
  function measure(box) {
    if (!measures || asked > 3) return; // the chip is behind, so skip this one
    const { size, target: from } = levels[3];
    const pixels = new Uint16Array(from.width * from.height * 4);
    const cube = box.uCell * 16, min = box.uMin.clone(), mine = fire;
    asked++;
    renderer.readRenderTargetPixelsAsync(from, 0, 0, from.width, from.height, pixels).then(() => {
      if (mine !== fire) return; // that fire is out
      let sum = 0, x = 0, y = 0, z = 0, xx = 0;
      for (let k = 0; k < size.z; k++) {
        for (let j = 0; j < size.y; j++) {
          for (let i = 0; i < size.x; i++) {
            const light = THREE.DataUtils.fromHalfFloat(pixels[((Math.floor(k / TILES) * size.y + j) * from.width + (k % TILES) * size.x + i) * 4]);
            if (!(light > 0)) continue;
            sum += light; x += light * i; y += light * j; z += light * k; xx += light * i * i;
          }
        }
      }
      const at = (along, least) => least + (sum > 0 ? along / sum + 0.5 : 0) * cube;
      flame.amount = sum * cube ** 3; // the light of 1 cm^3 of the brightest flame is 1
      flame.x = at(x, min.x); flame.y = at(y, min.y); flame.z = at(z, min.z);
      flame.wide = sum > 0 ? Math.sqrt(Math.max(0, xx / sum - (x / sum) ** 2)) * cube : 0;
      flame.known = true;
    }, () => { measures = false; flame.known = false; }).finally(() => asked--);
  }

  const wipe = (all = [map, rough, wall]) => {
    const alpha = renderer.getClearAlpha();
    renderer.setClearAlpha(0);
    for (const t of all) {
      renderer.setRenderTarget(t);
      renderer.clear();
    }
    renderer.setClearAlpha(alpha);
  };

  return {
    map: map.texture,
    wall: wall.texture,
    wipe,
    /** The flames as last measured: { amount, x, y, z, wide, known }, in cm, in the space of the gas. */
    flame,
    /** A new fire, with no flames yet. */
    forget() { fire++; flame.amount = flame.wide = 0; flame.known = false; },
    setSheet(half) { for (const t of [map, rough]) t.setSize(Math.ceil(2 * half.x / MAP_STEP), Math.ceil(2 * half.y / MAP_STEP)); },

    /** bodies: [{ uniforms, matrix }] of every piece of paper, in the same space as the gas. */
    update(gas, surface, box, bodies) {
      let from = gas;
      levels.forEach(({ size, target: to }, i) => {
        const u = reduce.uniforms;
        u.uGas.value = from;
        u.uSurface.value = surface;
        u.uSize.value = size;
        u.uFirst.value = i === 0;
        draw(reduce, to);
        from = to.texture;
      });
      measure(box);
      wipe([map, rough]);
      const autoClear = renderer.autoClear;
      renderer.autoClear = false;
      const u = gather.uniforms;
      u.uMin.value.copy(box.uMin);
      u.uCell.value = box.uCell;
      for (const { uniforms, matrix, extent } of bodies) {
        for (const name of ['uPos', 'uLabels', 'uGrid', 'uId']) u[name].value = uniforms[name].value;
        u.uBody.value = matrix;
        only(map, extent);
        draw(gather, map);
      }
      only(map);
      // Twice, shifted opposite ways, so the light ends up where it started.
      for (const [from, to, shift] of [[map, rough, 2], [rough, map, 1]]) {
        const b = blend.uniforms;
        b.uMap.value = from.texture;
        b.uShift.value = shift;
        for (const { uniforms, extent } of bodies) {
          for (const name of ['uLabels', 'uGrid', 'uId']) b[name].value = uniforms[name].value;
          only(to, extent);
          draw(blend, to);
        }
        only(to);
      }
      renderer.autoClear = autoClear;
    },

    /** Light the wall. toRoom: from the scene to the space of the gas; print: { uniforms, matrix }. */
    updateWall(box, toRoom, print) {
      const u = reach.uniforms;
      u.uToRoom.value.copy(toRoom);
      u.uToSheet.value.copy(print.matrix).invert();
      u.uMin.value.copy(box.uMin);
      u.uCell.value = box.uCell;
      for (const name of ['uBurn', 'uLabels', 'uHalf', 'uGrid']) u[name].value = print.uniforms[name].value;
      draw(reach, wall);
      for (const [from, to, shift] of [[wall, wallRough, 2], [wallRough, wall, 1]]) {
        smooth.uniforms.uMap.value = from.texture;
        smooth.uniforms.uShift.value = shift;
        draw(smooth, to);
      }
    },
  };
}
