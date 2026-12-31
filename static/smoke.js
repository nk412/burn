// Smoke. Each wisp starts at one spot of glowing char and is a single thin sheet from
// there on: a row of points leaves the edge every few hundredths of a second, and the
// moving air carries, folds and stretches what has already left. Seen flat the sheet is
// almost invisible; where it folds edge-on to the camera it shows as a bright thread.
import * as THREE from 'three';
import { LEAN } from './fire.js';

const WISPS = 8;
const ACROSS = 14;       // points along the burnt edge
const ROWS = 100;        // points along the way up
const EVERY = 0.022;     // s between rows
const WIDTH = 1.1;       // cm of edge that feeds one wisp
const ROW = ACROSS * 3, WISP = ROWS * ACROSS;
const LIFE = ROWS * EVERY;
const apart = (a, i, b, j) => Math.hypot(a[i] - b[j], a[i + 1] - b[j + 1], a[i + 2] - b[j + 2]);
const FADE = 0.3;        // s a wisp lasts once its source has gone, so none hangs in mid-air

const VERTEX = /* glsl */`
attribute vec3 before, facing, along;
attribute vec4 look; // light, density
uniform float uPart;
uniform vec2 uSize;
varying vec3 vNormal, vToEye;
varying vec4 vLook;
varying float vNear;
void main() {
  vec4 p = modelViewMatrix * vec4(mix(before, position, uPart), 1.0);
  gl_Position = projectionMatrix * p;
  // Seen edge-on the sheet has no width, and its thread would break into dots. Push the
  // columns apart on the screen so it always covers a couple of pixels.
  vec3 a = mat3(modelViewMatrix) * along, b = mat3(modelViewMatrix) * cross(along, facing);
  vec2 flow = a.xy * -p.z + p.xy * a.z, over = b.xy * -p.z + p.xy * b.z;
  vec2 aside = vec2(-flow.y, flow.x) / max(length(flow), 1e-6);
  float column = float(gl_VertexID % ${ACROSS}) / ${(ACROSS - 1).toFixed(1)} * 2.0 - 1.0;
  gl_Position.xy += aside * (dot(aside, over) < 0.0 ? -1.0 : 1.0) * column * 2.6 / uSize * gl_Position.w;
  vNormal = mat3(modelViewMatrix) * facing;
  vToEye = -p.xyz;
  vLook = look;
  vNear = 1.0 / max(-p.z, 0.4);
}
`;
const FRAGMENT = /* glsl */`
uniform sampler2D uScene;
uniform vec2 uSize;
uniform float uHide; // 0 to 1, how far the paper hides what is behind it
uniform float uDark; // 0 with the lights on, 1 with them off
uniform float uRoom; // light from the room; vLook carries the fire's
varying vec3 vNormal, vToEye;
varying vec4 vLook;
varying float vNear;
void main() {
  if (vLook.a < 0.001) discard;
  float shown = texture2D(uScene, gl_FragCoord.xy / uSize).a > vNear * 1.004 ? 1.0 - uHide : 1.0;
  float flatOn = abs(dot(normalize(vNormal + 1e-6), normalize(vToEye)));
  // By day smoke is a soft veil. In the dark, folds seen edge-on catch the firelight as threads.
  float cover = shown * (1.0 - exp(-vLook.a * mix(0.34, 0.46, uDark) / (flatOn + mix(0.55, 0.20, uDark))));
  gl_FragColor = vec4((mix(vec3(dot(vLook.rgb, vec3(0.2))), vLook.rgb, uDark) + uRoom * vec3(1.0)) * cover, cover * 0.8);
}
`;

// Moving air, as a handful of drifting waves. Each blows at right angles to its own
// direction, so together they stir the smoke without squeezing it.
const waves = Array.from({ length: 7 }, (_, n) => {
  const size = 0.42 * 1.3 ** n; // radians per cm
  const y = ((n * 0.618 + 0.3) % 1) * 1.1 - 0.55, a = n * 2.39996;
  const k = new THREE.Vector3(Math.cos(a) * Math.sqrt(1 - y * y), y, Math.sin(a) * Math.sqrt(1 - y * y));
  const blow = new THREE.Vector3(Math.sin(n * 4.1), Math.cos(n * 2.7) * 0.4, Math.cos(n * 5.3)).cross(k).normalize().multiplyScalar(size ** -0.65);
  return { x: k.x * size, y: k.y * size, z: k.z * size, blow, turn: (n % 2 ? 1 : -1) * (0.5 + 0.35 * n), start: n * 1.7 };
});

const WAVES = waves.length;
const flat = (of) => Float64Array.from(waves, of);
const waveX = flat((w) => w.x), waveY = flat((w) => w.y), waveZ = flat((w) => w.z), waveStart = flat((w) => w.start);
const blowX = flat((w) => w.blow.x), blowY = flat((w) => w.blow.y), blowZ = flat((w) => w.blow.z);
const turned = new Float64Array(WAVES); // how far each has turned by now

/** field: the burning sheet. attached(x, y): is that spot still part of the print? */
export function createSmoke(field, attached) {
  const total = WISPS * WISP;
  const position = new Float32Array(total * 3), before = new Float32Array(total * 3), facing = new Float32Array(total * 3), along = new Float32Array(total * 3);
  const look = new Float32Array(total * 4);
  const fresh = new Float32Array(WISPS * ROWS); // how much smoke each row left with
  const index = [];
  for (let n = 0; n < WISPS; n++) {
    for (let r = 0; r < ROWS - 1; r++) for (let c = 0; c < ACROSS - 1; c++) {
      const a = n * WISP + r * ACROSS + c;
      index.push(a, a + 1, a + ACROSS, a + 1, a + ACROSS + 1, a + ACROSS);
    }
  }
  const geometry = new THREE.BufferGeometry();
  const attributes = Object.entries({ position: [position, 3], before: [before, 3], facing: [facing, 3], along: [along, 3], look: [look, 4] }).map(([name, [data, size]]) => {
    const attribute = new THREE.BufferAttribute(data, size).setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, attribute);
    return attribute;
  });
  const [positions, befores, facings, alongs, looks] = attributes, moving = [positions, facings, alongs];
  const shownLow = new Uint8Array(WISPS), shownHigh = new Uint8Array(WISPS); // the rows of each wisp that carry smoke
  let beforeSent = true;
  /** Copy some rows of one wisp to the graphics chip. */
  function send(attribute, wisp, low, high) {
    if (high <= low) return;
    attribute.addUpdateRange((wisp * WISP + low * ACROSS) * attribute.itemSize, (high - low) * ACROSS * attribute.itemSize);
    attribute.needsUpdate = true;
  }
  /** Where the points were before the last step, which only slow motion needs. */
  function sendBefore() {
    if (beforeSent) return;
    beforeSent = true;
    for (let n = 0; n < WISPS; n++) if (wisps[n].alive) send(befores, n, shownLow[n], shownHigh[n]);
  }
  geometry.setIndex(index);
  const material = new THREE.ShaderMaterial({
    vertexShader: VERTEX, fragmentShader: FRAGMENT,
    uniforms: { uScene: { value: null }, uSize: { value: new THREE.Vector2() }, uPart: { value: 1 }, uRoom: { value: 0.44 }, uHide: { value: 0 }, uDark: { value: 0 } },
    side: THREE.DoubleSide, transparent: true, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  new THREE.Scene().add(mesh); // the camera draws it on a layer of its own, and softens it

  const wisps = Array.from({ length: WISPS }, () => ({ alive: false, feeding: false, strength: 0 }));
  const v = new THREE.Vector3();
  let time = Math.random() * 100;
  let living = 0;

  /** Is this cell glowing char with no flame on it? */
  function smoulders(k) {
    return field.chars(k) && field.flameAt(k) < 0.62 && attached(...placeOf(k));
  }
  const placeOf = (k) => [(k % field.w - 0.5) * field.cell - field.halfX, (Math.floor(k / field.w) - 0.5) * field.cell - field.halfY];

  /** The edge moves as it burns. Follow it to glowing char close by. */
  function follow(wisp) {
    if (smoulders(wisp.k)) return true;
    for (let t = 0; t < 16; t++) {
      const i = wisp.k % field.w + Math.round((Math.random() - 0.5) * 18), j = Math.floor(wisp.k / field.w) + Math.round((Math.random() - 0.5) * 18);
      if (i < 1 || j < 1 || i > field.nx || j > field.ny) continue;
      if (!smoulders(j * field.w + i)) continue;
      wisp.k = j * field.w + i;
      return true;
    }
    return false;
  }

  function light() {
    if (!field.hot) return;
    for (const wisp of wisps) {
      if (wisp.alive) continue;
      for (const { k, x: sx, y: sy } of field.spots) {
        if (!smoulders(k)) continue;
        const [x, y] = placeOf(k);
        if (wisps.some((o) => o.feeding && (o.x - x) ** 2 + (o.y - y) ** 2 < 1.0)) continue;
        // The wisp is as wide as a stretch of the edge, so find which way the edge runs.
        const size = Math.hypot(sx, sy) || 1;
        Object.assign(wisp, { alive: true, feeding: true, begun: false, k, x, y, alongX: -sy / size, alongY: sx / size,
          age: 0, stop: 3 + Math.random() * 6, owed: 0, strength: 0, most: 0.45 + 0.75 * Math.random() });
        return true;
      }
      return false;
    }
    return false;
  }

  return {
    mesh,
    get living() { return living; },
    show(part, view) {
      material.uniforms.uPart.value = part;
      if (part < 1) sendBefore();
      mesh.quaternion.copy(view);
    },
    carry(turned) {
      if (living) for (let p = 0; p < total; p++) v.fromArray(position, p * 3).applyQuaternion(turned).toArray(position, p * 3);
    },

    /** worldAt: from the sheet to the room. centre: the middle of the fire. draw: how hard the
     *  fire pulls air in, 0 to 1. fires: [{ at, power }] that light the smoke. */
    update(dt, { worldAt, centre, draw, fires }) {
      time += dt;
      if (Math.random() < dt * 12) light();
      living = 0;
      const drop = time * 13;
      for (let w = 0; w < WAVES; w++) turned[w] = waves[w].turn * time;
      for (let n = 0; n < WISPS; n++) {
        const wisp = wisps[n], start = n * WISP * 3, rows = n * ROWS;
        if (!wisp.alive) continue;
        living++;
        wisp.age += dt;
        if (wisp.feeding) {
          const on = follow(wisp) && wisp.age < wisp.stop;
          const [x, y] = placeOf(wisp.k), ease = 1 - Math.exp(-dt * 5);
          wisp.x += (x - wisp.x) * ease;
          wisp.y += (y - wisp.y) * ease;
          wisp.strength += ((on ? wisp.most : 0) - wisp.strength) * Math.min(1, dt * (on ? 3 : 9));
          if (!on && wisp.strength < 0.03) { wisp.feeding = false; wisp.left = FADE; }
        } else if ((wisp.left -= dt) <= 0) {
          wisp.alive = false;
          look.fill(0, n * WISP * 4, (n + 1) * WISP * 4);
          send(looks, n, 0, ROWS);
          continue;
        }

        const first = !wisp.begun;
        const root = [];
        if (wisp.feeding) {
          for (let c = 0; c < ACROSS; c++) {
            const s = (c / (ACROSS - 1) - 0.5) * WIDTH;
            worldAt(wisp.x + wisp.alongX * s, wisp.y + wisp.alongY * s, v);
            root.push(v.x, v.y, v.z);
          }
          // If the edge tears here, end the wisp rather than stretch it across the gap.
          let torn = !first && apart(root, 0, position, start) > 0.4;
          for (let c = 1; c < ACROSS; c++) torn ||= apart(root, c * 3 - 3, root, c * 3) > 3 * WIDTH / (ACROSS - 1);
          if (torn) {
            wisp.feeding = false;
            wisp.left = FADE;
            if (first) { wisp.alive = false; living--; continue; }
          }
        }
        wisp.begun = true;
        if (first) for (let r = 0; r < ROWS; r++) { position.set(root, start + r * ROW); fresh[rows + r] = 0; }
        for (wisp.owed += dt; wisp.owed >= EVERY; wisp.owed -= EVERY) {
          position.copyWithin(start + ROW, start, start + (ROWS - 1) * ROW);
          fresh.copyWithin(rows + 1, rows, rows + ROWS - 1);
          fresh[rows] = wisp.feeding ? wisp.strength : 0;
        }
        // Only rows that carry smoke show. Each is shaped by the next, and that by the one after.
        let low = ROWS, high = 0;
        for (let r = 0; r < ROWS; r++) if (fresh[rows + r] > 0) { if (low === ROWS) low = r; high = r + 1; }
        low = wisp.feeding ? 0 : Math.max(0, low - 2);
        high = high || wisp.feeding ? Math.min(ROWS, high + 3) : 0;
        if (low >= high) low = high = 0;
        before.set(position.subarray(start + low * ROW, start + high * ROW), start + low * ROW);
        look.fill(0, (n * WISP + high * ACROSS) * 4, (n + 1) * WISP * 4);
        look.fill(0, n * WISP * 4, (n * WISP + low * ACROSS) * 4);
        shownLow[n] = low;
        shownHigh[n] = high;

        for (let r = low; r < high; r++) {
          const age = r * EVERY + wisp.owed;
          const lively = 2 + 15 * Math.min(1, age / 1.0); // smooth at first, then it starts to curl
          const rise = 6 + 12 * Math.min(1, age / 0.45);
          // Smoke spreads as it climbs, so the sheet opens out from its middle.
          const mid = start + (r * ACROSS + (ACROSS >> 1)) * 3, open = 0.9 * Math.min(1, age / 0.3);
          const mx = position[mid], my = position[mid + 1], mz = position[mid + 2];
          for (let c = 0; c < ACROSS; c++) {
            const a = start + (r * ACROSS + c) * 3;
            const x = position[a], y = position[a + 1], z = position[a + 2];
            let vx = 0, vy = 0, vz = 0;
            for (let w = 0; w < WAVES; w++) {
              const push = Math.cos(waveX[w] * x + waveY[w] * (y - drop) + waveZ[w] * z + turned[w] + waveStart[w]);
              vx += blowX[w] * push; vy += blowY[w] * push; vz += blowZ[w] * push;
            }
            // A fire draws air in along its sides and sends it up through the middle.
            const dx = x - centre.x, dz = z - centre.z, far = Math.hypot(dx, dz);
            const pull = -6 * draw * Math.min(1, far / 2) / (1 + far * 0.12) / Math.max(far, 0.01);
            const updraught = 16 * draw * Math.exp(-far * far / 14);
            position[a] = x + (vx * lively * 0.55 + dx * pull + (x - mx) * open + LEAN * (rise + updraught) + 3 * Math.min(1, age)) * dt; // leaning with the wind
            position[a + 1] = y + (rise + updraught + vy * lively * 0.55 + (y - my) * open) * dt;
            position[a + 2] = z + (vz * lively * 0.55 + dz * pull + (z - mz) * open) * dt;
          }
        }
        if (wisp.feeding) position.set(root, start); // it never leaves its source

        for (let r = low; r < high; r++) {
          const age = (r * EVERY + wisp.owed) / LIFE;
          const up = Math.min(r + 1, ROWS - 1), down = Math.max(r - 1, 0);
          for (let c = 0; c < ACROSS; c++) {
            const p = n * WISP + r * ACROSS + c, a = p * 3;
            const l = c ? a - 3 : a, m = c < ACROSS - 1 ? a + 3 : a;
            const u = start + (up * ACROSS + c) * 3, d = start + (down * ACROSS + c) * 3;
            const ax = position[m] - position[l], ay = position[m + 1] - position[l + 1], az = position[m + 2] - position[l + 2];
            const bx = position[u] - position[d], by = position[u + 1] - position[d + 1], bz = position[u + 2] - position[d + 2];
            const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
            along[a] = bx; along[a + 1] = by; along[a + 2] = bz;
            facing[a] = nx; facing[a + 1] = ny; facing[a + 2] = nz;
            // The same smoke over a larger area is thinner.
            const area = Math.hypot(nx, ny, nz), steps = (up - down) * (m > l && c && c < ACROSS - 1 ? 2 : 1);
            const thin = Math.min(1.6, WIDTH / (ACROSS - 1) * 0.65 * steps / Math.max(area, 1e-4));
            const side = Math.sin(Math.PI * c / (ACROSS - 1));
            const end = Math.max(0, 1 - age) * (wisp.feeding ? 1 : wisp.left / FADE), young = Math.min(1, 0.25 + r / 4);
            look[p * 4 + 3] = fresh[rows + r] * Math.min(1, thin) ** 0.45 * side * end * Math.sqrt(end) * young;
          }
          // Light changes slowly along a wisp, so work it out once per row.
          const mid = start + (r * ACROSS + (ACROSS >> 1)) * 3;
          let warm = 0;
          for (const { at, power } of fires) warm += power / ((position[mid] - at.x) ** 2 + (position[mid + 1] - at.y - 1.5) ** 2 + (position[mid + 2] - at.z) ** 2 + 5);
          warm = 0.55 * warm / (1 + 0.6 * warm);
          for (let c = 0; c < ACROSS; c++) {
            const q = (n * WISP + r * ACROSS + c) * 4;
            look[q] = warm; look[q + 1] = warm * 0.52; look[q + 2] = warm * 0.24;
          }
        }
        for (const attribute of moving) send(attribute, n, low, high);
        send(looks, n, 0, ROWS);
        beforeSent = false;
      }
      mesh.visible = living > 0;
    },

    /** Brightness of the room. */
    set room(level) { material.uniforms.uRoom.value = level; },

    dispose() { geometry.dispose(); material.dispose(); },
  };
}
