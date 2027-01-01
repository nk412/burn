// Runs one burning print: feeds the burn state to the paper, turns torn-off
// pieces into falling bodies, throws embers and ash, and places the firelight.
import * as THREE from 'three';
import { createSmoke } from './smoke.js';
import { makeNoise } from './noise.js';
import { learn } from './simulation.js';
import { ASH, CRUMB, PIECE, SPARK } from './burn.js';
import { BACK } from './wall.js';

// Irregular wandering between -1 and 1. Nothing in a fire repeats on a beat.
const { value } = makeNoise(77);
const wander = (t, lane) => value(t, lane * 17.3) * 1.3 + value(t * 2.3 + 40, lane * 17.3) * 0.7 - 1;

export const DIMMED = 0.34;     // how much the room light gives way to a full fire
const MAX_FLAKES = 28;
const SPECKS = 700;
const WIND = 12;           // cm/s to the right, on embers and ash
const GRAVITY = 300;       // cm/s^2, under a third of the real pull, so there is time to watch a piece go

const POPS = 0.05;         // share of the embers thrown that go with a pop
const RUSTLES = 0.25;      // share of the specks of ash that are heard to fall off

const SHUTTER = 1 / 160; // seconds, long enough for fast embers to streak a little

// Each speck is one point sprite holding a streak, softened by the lens.
const SPECK_VERTEX = /* glsl */`
attribute vec4 look; // rgb light, a size in cm
attribute vec4 travel; // velocity in cm/s, w = 1 for an ember
varying vec3 vLight;
varying vec4 vStreak; // half-length vector, core radius, sprite radius, all in pixels
varying vec3 vKind;   // 1 / depth, solidity, shape
varying float vBokeh; // how much it looks like a disc of light
varying vec3 vOwn;    // a number of its own from 0 to 1, then where it is in the picture, from -1 to 1
uniform vec2 uSize;
uniform float uPixels, uBlur, uFocus;
uniform float uBack; // seconds before the latest step
void main() {
  vec4 p = modelViewMatrix * vec4(position - travel.xyz * uBack, 1.0);
  vec3 moving = mat3(modelViewMatrix) * travel.xyz;
  gl_Position = projectionMatrix * p;
  float near = 1.0 / max(-p.z, 0.4);
  float blur = min(abs(uFocus - near) * uBlur, 70.0);
  float core = look.a * 0.5 * uPixels * near;
  vBokeh = smoothstep(3.0, 7.0, blur) * step(length(moving.xy) * 0.003 * uPixels * near, blur * 2.0);
  float radius = max(core, 0.8) + blur;
  vec2 streak = moving.xy * ${SHUTTER.toFixed(5)} * 0.5 * uPixels * near;
  streak *= min(1.0, 110.0 / max(length(streak), 1.0));
  float reach = min(radius + length(streak) + 1.0, 250.0);
  gl_PointSize = look.a > 0.0 ? reach * 2.0 : 0.0;
  // The same light spread over a wider disc gets dimmer.
  float spread = core * core / (radius * radius);
  vLight = look.rgb * (travel.w > 0.5 ? min(6.0, spread * 9.0) : min(1.0, spread));
  vStreak = vec4(streak, radius, reach);
  vOwn = vec3(fract(float(gl_VertexID) * 0.7548777 + 0.13), gl_Position.xy / gl_Position.w);
  if (travel.w > 0.5) vLight *= 0.6 + 2.8 * pow(vOwn.x, 3.0); // most are faint and a few are bright
  vKind = vec3(near, travel.w > 0.5 ? 0.0 : min(1.0, spread), blur < 2.0 && travel.w < 0.5 ? fract(float(gl_VertexID) * 0.618) * 6.28 : -1.0);
}
`;
const SPECK_FRAGMENT = /* glsl */`
uniform sampler2D uScene;
uniform vec2 uSize;
varying vec3 vLight;
varying vec4 vStreak;
varying vec3 vKind;
varying float vBokeh;
varying vec3 vOwn;
void main() {
  if (texture2D(uScene, gl_FragCoord.xy / uSize).a > vKind.x * 1.004) discard; // behind the paper
  vec2 d = (gl_PointCoord - 0.5) * 2.0 * vStreak.w;
  d.y = -d.y;
  float half1 = length(vStreak.xy);
  vec2 way = half1 > 0.01 ? vStreak.xy / half1 : vec2(0.0, 1.0);
  float s = dot(d, way), side = abs(dot(d, vec2(-way.y, way.x)));
  float radius = vStreak.z;
  if (vKind.z >= 0.0) { // in focus: torn, not round
    float turn = atan(d.y, d.x) + vKind.z;
    radius *= 0.80 + 0.12 * sin(turn * 2.0) + 0.08 * sin(turn * 5.0 + vKind.z * 3.0);
  }
  // How long the moving disc covered this pixel while the shutter was open.
  float chord = sqrt(max(0.0, radius * radius - side * side));
  float travelled = max(half1, 0.5);
  float cover = max(0.0, min(s + chord, travelled) - max(s - chord, -travelled)) / (2.0 * travelled);
  cover = min(cover, 1.0) * (1.0 - smoothstep(radius * 0.35, radius, side));
  cover *= mix(0.25, 1.0, clamp(s / travelled * 0.5 + 0.5, 0.0, 1.0)); // brightest where it is now
  // Far out of focus, a lens draws an even disc with a fairly crisp edge.
  // Average that disc over the places it passed, or it would come out as an even pill.
  if (vBokeh > 0.0) {
    float sum = 0.0;
    for (int i = 0; i < 7; i++) {
      float at = (float(i) - 3.0) / 3.5;
      vec2 e = (d - way * at * half1) / radius;
      float turn = atan(e.y, e.x) + vOwn.x * 6.28;
      float out3 = length(e) * (1.0 + 0.035 * cos(turn * 7.0) + 0.03 * sin(turn * 3.0 + vOwn.x * 20.0));
      // Toward the corners the barrel of the lens cuts one side off the disc.
      float cut = length(e + vOwn.yz * 0.55);
      float disc = (1.0 - smoothstep(0.78, 1.0, out3)) * (1.0 - smoothstep(0.98, 1.16, cut));
      disc *= 0.62 + 0.30 * smoothstep(0.35, 0.9, out3) + 0.10 * sin(e.x * 5.0 + vOwn.x * 40.0) * sin(e.y * 4.0 + vOwn.x * 23.0);
      sum += disc * (0.45 + 0.55 * (at * 0.5 + 0.5)); // cooler and fainter where it came from
    }
    cover = mix(cover, sum / 7.0 * 1.6, vBokeh);
  }
  if (cover <= 0.0) discard;
  vec3 light = vLight;
  if (vKind.y == 0.0 && half1 > 1.0) light.gb *= mix(vec2(0.55, 0.4), vec2(1.0), clamp(s / half1 * 0.5 + 0.5, 0.0, 1.0));
  gl_FragColor = vec4(light * cover, vKind.y * cover);
}
`;

export function createBlaze(print, fire, scene) {
  const room = new THREE.Group(); // everything loose in the air, turned with the view in slow motion
  scene.add(room);
  const { sheet, field, simulation } = print;
  const body = new Uint8Array(sheet.n); // 0 = the print itself, otherwise a flake id
  const free = Array.from({ length: 250 }, (_, i) => 250 - i);
  let flakes = [];
  let released = false;  // nothing holds the print up any more
  let time = 0;
  let quiet = 0;
  let studio = 1;
  let light = 1;     // brightness of the room

  const p3 = [0, 0, 0];
  const v = new THREE.Vector3(), w = new THREE.Vector3();

  // What the last step would have sounded like, for sound.js. events: [kind, x, y, z, size] each,
  // with the place in the room, and the kinds and sizes as burn.js lists them.
  const heard = { flaming: 0, glowing: 0, crumbling: 0, power: 0, centre: null, lighter: null, flame: fire.flame, events: [] };
  const hear = (kind, at, size) => heard.events.push(kind, at.x, at.y, at.z, size);
  const spot = new THREE.Vector3();
  const inverse = new THREE.Matrix4();
  const centre = new THREE.Vector3();
  const bounds = new THREE.Box3();

  // ---------- Embers and ash ----------
  const speck = {
    position: new Float32Array(SPECKS * 3), look: new Float32Array(SPECKS * 4), travel: new Float32Array(SPECKS * 4),
    velocity: new Float32Array(SPECKS * 3), age: new Float32Array(SPECKS), life: new Float32Array(SPECKS),
    size: new Float32Array(SPECKS), ember: new Uint8Array(SPECKS), pale: new Uint8Array(SPECKS), next: 0,
  };
  const speckGeometry = new THREE.BufferGeometry();
  speckGeometry.setAttribute('position', new THREE.BufferAttribute(speck.position, 3).setUsage(THREE.DynamicDrawUsage));
  speckGeometry.setAttribute('look', new THREE.BufferAttribute(speck.look, 4).setUsage(THREE.DynamicDrawUsage));
  speckGeometry.setAttribute('travel', new THREE.BufferAttribute(speck.travel, 4).setUsage(THREE.DynamicDrawUsage));
  const speckMaterial = new THREE.ShaderMaterial({
    vertexShader: SPECK_VERTEX, fragmentShader: SPECK_FRAGMENT,
    uniforms: {
      uPixels: { value: 1 }, uBack: { value: 0 }, uBlur: { value: 0 }, uFocus: { value: 0 },
      uSize: { value: new THREE.Vector2() }, uScene: { value: null },
    },
    transparent: true, depthTest: false, depthWrite: false,
    blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
  });
  const specks = new THREE.Points(speckGeometry, speckMaterial);
  specks.frustumCulled = false;
  const smoke = createSmoke(field, (x, y) => !body[Math.min(sheet.n - 1, Math.max(0,
    Math.round((y + sheet.halfY) / sheet.dy) * sheet.gx + Math.round((x + sheet.halfX) / sheet.dx)))]);
  new THREE.Scene().add(specks); // drawn on its own, after the lens blur

  function throwSpeck(at, ember, spread, pale = false) {
    const i = speck.next;
    speck.next = (i + 1) % SPECKS;
    const r = () => (Math.random() - 0.5) * 2;
    speck.position.set([at.x + r() * spread, at.y + r() * spread, at.z + r() * spread], i * 3);
    speck.velocity.set([r() * 14, 12 + Math.random() * 26, r() * (ember ? 34 : 14)], i * 3);
    speck.age[i] = 0;
    speck.life[i] = ember ? 0.5 + Math.random() ** 2 * 2.2 : 3 + Math.random() * 3;
    speck.size[i] = ember ? 0.008 + Math.random() ** 2 * 0.016 : 0.025 + Math.random() ** 2 * 0.07;
    speck.ember[i] = ember ? 1 : 0;
    speck.pale[i] = pale ? 1 : 0;
  }

  /** Upward draught of the fire at a point. */
  function draught(x, y, z) {
    const side = (x - centre.x) ** 2 + (z - centre.z) ** 2;
    const strength = Math.min(1, field.flaming / 5);
    return y > centre.y - 3 ? 85 * strength * Math.exp(-side / 18) : 0;
  }

  let livingSpecks = 0;
  function moveSpecks(dt) {
    livingSpecks = 0;
    const { position: p, velocity: q, look } = speck;
    for (let i = 0; i < SPECKS; i++) {
      const a = i * 3, b = i * 4;
      if (speck.life[i] <= 0) { look[b + 3] = 0; p[a + 1] = -999; continue; }
      speck.age[i] += dt;
      const t = speck.age[i] / speck.life[i];
      if (t >= 1 || p[a + 1] < -40) { speck.life[i] = 0; continue; }
      livingSpecks++;
      const ember = speck.ember[i];
      const drift = speck.age[i] * 1.6 + i * 9.1;
      const air = draught(p[a], p[a + 1], p[a + 2]);
      const pull = Math.min(1, dt * (ember ? 3.5 : 5));
      q[a] += (WIND + 22 * wander(drift, i) - q[a]) * pull;
      q[a + 1] += (air * 1.1 - (ember ? 30 : 62) + 14 * wander(drift, i + 0.3) - q[a + 1]) * pull;
      q[a + 2] += (30 * wander(drift, i + 0.6) - q[a + 2]) * pull;
      for (let c = 0; c < 3; c++) p[a + c] += q[a + c] * dt;
      if (ember) {
        const glow = (1 - t) ** 1.5 * (7 + 3 * wander(drift * 3, i + 0.9));
        look[b] = glow; look[b + 1] = glow * (0.36 - 0.24 * t); look[b + 2] = glow * 0.05;
      } else {
        const lit = (0.03 * studio * light + 0.005 * Math.min(8, field.flaming)) * (speck.pale[i] ? 5 : 1);
        look[b] = lit; look[b + 1] = lit * (speck.pale[i] ? 0.95 : 0.82); look[b + 2] = lit * (speck.pale[i] ? 0.90 : 0.68);
      }
      speck.travel.set([q[a], q[a + 1], q[a + 2], ember], b);
      look[b + 3] = speck.size[i] * (ember ? 1 : 1 - t * 0.4);
    }
    specks.visible = livingSpecks > 0;
    speckGeometry.attributes.position.needsUpdate = true;
    speckGeometry.attributes.look.needsUpdate = true;
    speckGeometry.attributes.travel.needsUpdate = true;
  }

  // ---------- Torn-off pieces ----------
  // Each is a sheet of its own that keeps burning and curling while the wind takes it.

  /** World position of a sheet coordinate, on whichever piece it belongs to. */
  function worldAt(x, y, out) {
    const i = Math.round((x + sheet.halfX) / sheet.dx), j = Math.round((y + sheet.halfY) / sheet.dy);
    const flake = flakes.find((f) => f.id === body[Math.min(sheet.n - 1, Math.max(0, j * sheet.gx + i))]);
    (flake ? flake.sheet : sheet).at(x, y, p3);
    return out.fromArray(p3).applyMatrix4(flake ? flake.mesh.matrixWorld : print.mesh.matrixWorld);
  }

  function crumble(members, from, matrix) {
    let bits = 0;
    spot.set(0, 0, 0);
    for (const k of members) {
      if (from.solid[k] < 0.1) continue;
      v.fromArray(from.pos, k * 4).applyMatrix4(matrix);
      spot.add(v);
      bits++;
      if (Math.random() < 0.5) throwSpeck(v, Math.random() < 0.12, 0.08);
      field.erase(sheet.u[k], sheet.v[k], sheet.dx * 0.75, sheet.dy * 0.75);
    }
    if (bits) hear(CRUMB, spot.divideScalar(bits), bits);
  }

  /** Which way a piece is longest, in its own frame, and how long and wide it is, in cm. */
  function outline(own, members) {
    let xx = 0, xy = 0, yy = 0;
    for (const k of members) {
      const x = own.pos[k * 4], y = own.pos[k * 4 + 1];
      xx += x * x; xy += x * y; yy += y * y;
    }
    const n = members.length, mean = (xx + yy) / 2 / n, off = Math.hypot((xx - yy) / 2, xy) / n;
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    return { along: new THREE.Vector3(Math.cos(angle), Math.sin(angle), 0),
      length: Math.sqrt(12 * (mean + off)), width: Math.max(0.3, Math.sqrt(12 * Math.max(0, mean - off))) };
  }

  function detach(piece, parent) {
    const { members } = piece;
    const from = parent ? parent.sheet : sheet;
    const origin = parent ? parent.mesh : print.mesh;
    if (flakes.length >= MAX_FLAKES && members.length >= 11) { // make room: a scrap gives way to anything larger
      const least = flakes.reduce((a, b) => (b.size < a.size ? b : a));
      if (least.size < members.length && least !== parent) {
        crumble(least.sheet.list, least.sheet, least.mesh.matrixWorld);
        drop(least);
      }
    }
    const id = members.length >= 11 && flakes.length < MAX_FLAKES ? free.pop() : 0;
    if (!id) { // too small to matter
      crumble(members, from, origin.matrixWorld);
      return;
    }
    const middle = new THREE.Vector3();
    for (const k of members) middle.add(v.fromArray(from.pos, k * 4));
    middle.divideScalar(members.length);
    const own = from.split(members, middle.x, middle.y, middle.z);
    field.orders.push(['split', parent?.id ?? 0, id, members, middle.toArray()]);
    const clean = Math.min(1, piece.clean / members.length * 1.4);
    for (const k of members) {
      body[k] = id;
      field.fan(sheet.u[k], sheet.v[k], sheet.dx / 2, sheet.dy / 2, parent ? 1 : 2);
    }
    const mesh = print.makePiece(own.pos, id, members);
    mesh.position.copy(middle).applyMatrix4(origin.matrixWorld);
    mesh.quaternion.copy(origin.quaternion);
    mesh.updateMatrixWorld();
    room.add(mesh);
    hear(PIECE, mesh.position, members.length * (0.4 + 0.6 * clean)); // sound paper tears louder than char
    const bend = Math.random() * Math.PI, r = () => (Math.random() - 0.5) * 2;
    const twist = new THREE.Vector3(r() * 0.4, r() * 0.4, r() * 0.4); // it lets go, and is not thrown
    flakes.push({
      id, mesh, sheet: own, clean, size: members.length, age: parent ? 1.2 : 0, phase: Math.random() * 90,
      wind: new THREE.Vector3(5.5 + Math.random() * 5.5, 0, r() * 1.5), // always to the right, some catching more of it
      // How fast it falls once the air holds it back, in cm/s: flakes of char are lightest, strips
      // and unburnt photo paper a little heavier.
      fall: (18 + 5 * clean + 4 * Math.min(1, members.length / 500)) * (0.8 + Math.random() * 0.4), die: 0.9 + Math.random() * 1.6,
      velocity: parent ? parent.velocity.clone() : new THREE.Vector3(),
      spin: parent ? parent.spin.clone().add(twist) : twist,
      flexX: Math.cos(bend), flexY: Math.sin(bend), ...outline(own, members), way: Math.random() < 0.5 ? -1 : 1,
      ash: parent?.ash ?? 0, crumbling: parent?.crumbling ?? 0, smoulder: 1.6 + Math.random() * 1.8,
    });
  }

  /** found: for each sheet, the groups of particles still linked together. */
  function findPieces(found) {
    let changed = false;
    // The print keeps its largest clean part. Everything else comes loose.
    const main = found.get(0).sort((a, b) => b.clean - a.clean || b.members.length - a.members.length);
    const holds = main.length > 0 && main[0].clean > 14;
    if (!holds) released = true; // it all came loose, or burnt up where it hung
    const loose = holds ? main.slice(1) : main;
    if (loose.length) {
      for (const piece of loose) detach(piece, null);
      focus(0, sheet, holds ? main[0].members : []);
      changed = true;
    }

    for (const f of flakes.slice()) {
      if (!flakes.includes(f) || !found.has(f.id) || f.age === 0) continue; // crumbled to make room, or only just torn off
      const parts = found.get(f.id).sort((a, b) => b.members.length - a.members.length);
      const p = f.mesh.position;
      if (!parts.length || f.crumbling >= 1 || p.y < -40 || Math.abs(p.x) > 60) { drop(f); changed = true; continue; }
      if (parts.length > 1) {
        for (const piece of parts.slice(1)) detach(piece, f);
        focus(f.id, f.sheet, parts[0].members);
        changed = true;
      }
      f.size = parts[0].members.length;
    }
    if (changed) writeLabels();
  }

  function focus(id, view, members) {
    view.focus(members);
    field.orders.push(['focus', id, members]);
  }

  function drop(f) {
    field.orders.push(['drop', f.id]);
    for (const k of f.sheet.list) field.erase(sheet.u[k], sheet.v[k], sheet.dx * 0.75, sheet.dy * 0.75);
    room.remove(f.mesh);
    print.disposePiece(f.mesh);
    free.unshift(f.id);
    flakes = flakes.filter((x) => x !== f);
  }

  /** Each particle's body, spread into the burnt gaps between pieces. */
  const labels = print.uniforms.uLabels.value.image.data;
  function writeLabels() {
    const { gx, n, solid } = sheet;
    const known = new Uint8Array(n);
    for (let k = 0; k < n; k++) {
      labels[k] = body[k];
      known[k] = body[k] || (solid[k] > 0.1 ? 1 : 0) ? 1 : 0;
    }
    for (let ring = 1; ring <= 2; ring++) {
      for (let k = 0; k < n; k++) {
        if (known[k]) continue;
        for (const a of [k % gx ? k - 1 : -1, k % gx < gx - 1 ? k + 1 : -1, k - gx, k + gx]) {
          if (a < 0 || a >= n || !known[a] || known[a] > ring) continue;
          labels[k] = labels[a];
          known[k] = ring + 1;
          break;
        }
      }
    }
    print.relabel();
    // The part of the sheet each piece covers.
    for (const f of flakes) f.extent = { x0: 1, y0: 1, x1: 0, y1: 0 };
    const of = [];
    for (const f of flakes) of[f.id] = f.extent;
    const wide = 1 / (gx - 1), high = 1 / (sheet.gy - 1);
    for (let k = 0; k < n; k++) {
      const e = of[labels[k]];
      if (!e) continue;
      const i = k % gx, x = i * wide, y = (k - i) / gx * high;
      e.x0 = Math.min(e.x0, x - wide); e.x1 = Math.max(e.x1, x + wide);
      e.y0 = Math.min(e.y0, y - high); e.y1 = Math.max(e.y1, y + high);
    }
  }

  /** Once a piece is all char, a glow creeps across it and leaves pale ash, which curls up
   *  tighter and then falls to bits. */
  function turnToAsh(f, dt) {
    const { list, char, solid, pos } = f.sheet;
    let burnt = 0, left = 0;
    for (const k of list) if (solid[k] > 0.1) { left++; burnt += char[k]; }
    if (!left || (f.ash === 0 && burnt / left < 0.8)) return;
    f.ash = Math.min(1, f.ash + dt / f.smoulder);
    if (f.ash === 1) f.crumbling = Math.min(1, f.crumbling + dt / 1.4);
    const u = f.mesh.userData.uniforms;
    u.uAsh.value = f.ash;
    u.uCrumble.value = f.crumbling;
    if (f.crumbling > 0 && Math.random() < dt * Math.min(60, left * 0.7)) {
      const k = list[Math.floor(Math.random() * list.length)];
      if (solid[k] > 0.1) {
        throwSpeck(v.fromArray(pos, k * 4).applyMatrix4(f.mesh.matrixWorld), false, 0.06, true);
        if (Math.random() < RUSTLES) hear(ASH, v, 1);
      }
    }
  }

  function moveFlakes(dt) {
    const q = new THREE.Quaternion(), target = new THREE.Vector3(), turn = new THREE.Vector3(), face = new THREE.Vector3();
    const long = new THREE.Vector3(), across = new THREE.Vector3(), level = new THREE.Vector3(), rest = new THREE.Vector3();
    const ramp = THREE.MathUtils.smoothstep;
    for (const f of flakes) {
      f.age += dt;
      const p = f.mesh.position, t = f.age, w1 = (lane, rate) => wander(t * rate, f.phase + lane);
      const caught = 1 - Math.exp(-((t / 0.8) ** 2)); // it drops first, and then the wind gets hold of it
      const gust = 1 + 0.3 * w1(1, 0.7);
      const light = 1 - f.clean;
      // `target` is how the air moves here: the wind, and hot air rising over the fire.
      target.copy(f.wind).multiplyScalar(caught * gust * (0.8 + 0.5 * light));
      target.y = draught(p.x, p.y, p.z) * (0.03 + 0.06 * light) + 3 * caught * w1(2, 0.9);
      // Falling at a slant, it slides off sideways like a dropped sheet of paper.
      face.set(0, 0, 1).applyQuaternion(f.mesh.quaternion);
      const slide = -1.1 * Math.min(0, f.velocity.y) * face.y;
      target.x += caught * (0.2 * slide * face.x + 3 * w1(7, 0.8));
      target.z += caught * (slide * face.z * 0.6 + 4 * w1(8, 0.8));
      // Gravity pulls, and the air holds back harder the faster it goes.
      f.velocity.y -= GRAVITY * dt;
      f.velocity.sub(target);
      f.velocity.divideScalar(1 + GRAVITY * f.velocity.length() / f.fall ** 2 * dt).add(target);
      p.addScaledVector(f.velocity, dt);
      const back = BACK + 0.4 + 0.5 * f.length * Math.abs(v.copy(f.along).applyQuaternion(f.mesh.quaternion).z); // it can't go through the wall
      if (p.z < back) { p.z = back; f.velocity.z = Math.max(0, f.velocity.z); }

      // The air turns it, harder the faster it falls and the narrower it is. A strip spins about its
      // long side, like a pencil rolling. A wide piece swings to and fro, and now and then goes over.
      const speed = Math.max(0, -f.velocity.y);
      const rate = Math.min(18, speed / f.width), rolls = Math.max(ramp(f.length / f.width, 1.4, 2.4), 1 - ramp(f.width, 0.8, 1.6));
      long.copy(f.along).applyQuaternion(f.mesh.quaternion);
      if (Math.abs(long.z) > 0.35) f.way = Math.sign(long.z); // spinning this way carries it along with the wind
      across.crossVectors(face, long);
      const about = f.spin.dot(long);
      const wanted = 0.55 * rate * (rolls * f.way * (1 + 0.35 * w1(3, 0.7)) + (1 - rolls) * 2.4 * w1(4, 0.9));
      turn.copy(long).multiplyScalar((wanted - about) * 6 + (0.12 + 0.4 * (1 - rolls)) * rate * rate * 2 * face.y * across.y);
      // One that comes off upright tips over until it lies level.
      const tip = Math.min(7, 2.2 * speed / f.length + 1.5 * Math.min(1, speed / 12));
      level.set(long.x + 0.15 * f.way, 0, long.z + 0.1).normalize();
      if (level.dot(long) < 0) level.negate();
      level.cross(long).multiplyScalar(-tip * 1.6);
      level.y += 1.2 * caught * w1(5, 0.4);
      rest.copy(f.spin).addScaledVector(long, -about);
      turn.addScaledVector(level.sub(rest), 6);
      f.spin.addScaledVector(turn, Math.min(dt, 0.04));
      const angle = f.spin.length();
      if (angle > 1e-5) {
        q.setFromAxisAngle(v.copy(f.spin).divideScalar(angle), angle * dt);
        f.mesh.quaternion.premultiply(q).normalize();
      }
      f.mesh.updateMatrixWorld();
      // With no fire around it, the air soon cools its embers.
      f.mesh.userData.uniforms.uCool.value = 1 - Math.exp(-((t / f.die) ** 2));
      turnToAsh(f, dt);

      f.bow = 0.035 * caught * w1(6, 0.8);
      f.mesh.userData.upload();
    }
  }

  // ---------- Where the fire is ----------
  const fires = []; // up to eight places, each { at, power }
  /** Near enough to the print to be worth simulating flames for. */
  const inReach = (f) => f.size > 45 && Math.abs(f.mesh.position.x) < 20 && Math.abs(f.mesh.position.y) < 15 && f.mesh.position.z > -16;
  /** Finds the middle and extent of the fire. Returns how fast paper is burning, in cm^2/s. */
  function measureFire(dt, lighter) {
    centre.set(0, 0, 0);
    let total = 0;
    bounds.makeEmpty();
    fires.length = 0;
    for (const b of field.hot ? field.blocks : []) {
      if (b.power <= 0) continue;
      centre.addScaledVector(worldAt(b.x, b.y, v), b.power);
      fires.push({ at: v.clone(), power: b.power });
      total += b.power;
    }
    if (total > 0) centre.divideScalar(total);
    // World box around everything alight.
    for (let k = 0; k < sheet.n; k++) {
      if (sheet.heat[k] < 0.2 || !sheet.member[k]) continue;
      bounds.expandByPoint(v.fromArray(sheet.pos, k * 4).applyMatrix4(print.mesh.matrixWorld));
    }
    for (const f of flakes) {
      if (!inReach(f)) continue;
      for (const k of f.sheet.list) {
        if (f.sheet.heat[k] > 0.2) bounds.expandByPoint(v.fromArray(f.sheet.pos, k * 4).applyMatrix4(f.mesh.matrixWorld));
      }
    }
    if (lighter.w > 0) bounds.expandByPoint(v.set(lighter.x, lighter.y, lighter.z));
    if (bounds.isEmpty()) bounds.copy(lastBounds);
    lastBounds.copy(bounds);
    return total;
  }
  const lastBounds = new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1));

  // ---------- Slow motion ----------
  let lastStep = 0;
  const printPose = new THREE.Matrix4();
  /** Put everything back to its latest simulated state. */
  function settle() {
    room.quaternion.identity();
    room.updateMatrixWorld(true);
    for (const tween of print.tweens) tween.show(1);
    for (const f of flakes) {
      for (const tween of f.mesh.userData.tweens) tween.show(1);
      if (!f.latest) continue;
      f.mesh.position.copy(f.latest.position);
      f.mesh.quaternion.copy(f.latest.quaternion);
      f.mesh.updateMatrixWorld();
    }
  }
  function remember() {
    for (const tween of print.tweens) tween.remember();
    for (const f of flakes) {
      for (const tween of f.mesh.userData.tweens) tween.remember();
      f.earlier = { position: f.mesh.position.clone(), quaternion: f.mesh.quaternion.clone() };
    }
  }

  /** Whatever is in the air around the print turns with it, as if the camera had moved. */
  const carried = new THREE.Matrix4();
  function carry(turned) {
    carried.makeRotationFromQuaternion(turned);
    if (Math.abs(turned.w) > 1 - 1e-12) return;
    for (const f of flakes) {
      f.mesh.position.applyQuaternion(turned);
      f.mesh.quaternion.premultiply(turned);
      f.mesh.updateMatrixWorld();
      f.velocity.applyQuaternion(turned);
      f.spin.applyQuaternion(turned); // but the wind keeps blowing the same way across the picture
    }
    smoke.carry(turned);
    for (let i = 0; i < SPECKS; i++) {
      if (speck.life[i] <= 0) continue;
      for (const list of [speck.position, speck.velocity]) v.fromArray(list, i * 3).applyQuaternion(turned).toArray(list, i * 3);
    }
  }

  let kindle = null, worked = 0;

  return {
    get lit() { return field.lit; },
    /** Can the next step be taken? */
    get ready() { return simulation.ready; },
    /** How long the last step took on another core, in ms. */
    get worked() { return worked; },
    get studio() { return studio; },
    /** How much the fire lights the room, 0 to 1. */
    get glow() { return (1 - studio) / DIMMED; },
    set light(level) { light = level; smoke.room = (0.10 + 0.34 * studio) * level; },
    specks,
    smoke: smoke.mesh,
    get flaming() { return field.flaming; },
    /** What the last step would have sounded like. */
    heard,
    /** How many pieces are falling. */
    get pieces() { return flakes.length; },
    /** True to stop the paper burning while the flames and embers carry on. */
    /** True once nothing is left to watch. */
    get over() { return this.bare && quiet > 3; },
    /** True a moment after the last of the paper and smoke has gone. A few specks of ash may still
     *  be falling, and the room's light settling. */
    get bare() { return released && flakes.length === 0 && smoke.living === 0 && quiet > 0.4; },
    /** True while anything still moves, glows or smokes. */
    get active() { return quiet < 6; },
    /** Over, and the room's light has settled too: nothing will change again. */
    get done() { return this.over && !this.active; },
    setPixelScale(pixels) { speckMaterial.uniforms.uPixels.value = pixels; },

    /** Pose everything at a moment between the last two steps (0 to 1), with the room turned by `view`.
     *  held: how the print sits in the room. */
    show(t, view, held) {
      for (const tween of print.tweens) tween.show(t);
      for (const f of flakes) {
        for (const tween of f.mesh.userData.tweens) tween.show(t);
        if (!f.earlier || t >= 1) continue;
        f.mesh.position.lerpVectors(f.earlier.position, f.latest.position, t);
        f.mesh.quaternion.slerpQuaternions(f.earlier.quaternion, f.latest.quaternion, t);
      }
      room.quaternion.copy(view);
      specks.quaternion.copy(view);
      smoke.show(t, view);
      speckMaterial.uniforms.uBack.value = (1 - t) * lastStep;
      const paper = [{ uniforms: print.uniforms, matrix: printPose.makeRotationFromQuaternion(held) }];
      for (const f of flakes) {
        f.mesh.updateMatrix();
        paper.push({ uniforms: f.mesh.userData.uniforms, matrix: f.mesh.matrix, extent: f.extent });
      }
      fire.show(t, view, paper);
    },

    /** lighter: { at: Vector4, x, y, near } with (x, y) on the sheet, or null.
     *  slow: moments between this step and the last will be shown.
     *  turned: how far the print has turned since the last step, as a quaternion. */
    update(dt, lighter, slow, turned) {
      settle();
      carry(turned);
      if (slow) remember();
      else {
        for (const tween of print.tweens) tween.forget();
        for (const f of flakes) for (const tween of f.mesh.userData.tweens) tween.forget();
      }
      lastStep = dt;
      time += dt;
      const result = simulation.take();
      heard.events.length = 0;
      if (result) {
        learn(result, field, new Map([[0, sheet], ...flakes.map((f) => [f.id, f.sheet])]));
        const { sounds } = field;
        for (let i = 0; i < sounds.length; i += 4) hear(sounds[i], worldAt(sounds[i + 1], sounds[i + 2], w), sounds[i + 3]);
      }
      worked = result?.beside ?? 0;
      if (lighter) kindle = { x: lighter.x, y: lighter.y, near: lighter.near, left: 0.9 };
      else if (kindle && field.lit) kindle.left -= dt; // a caught edge keeps going after release
      const heat = kindle && (lighter || (field.lit && kindle.left > 0 && time < 9)) ? [kindle.x, kindle.y, 0.3, dt * 2.6 * kindle.near] : null;

      inverse.copy(print.mesh.matrixWorld).invert();
      v.set(0, 1, 0).transformDirection(inverse);
      const up = [v.x, v.y], gravity = [-v.x * 95, -v.y * 95, -v.z * 95];
      if (result?.found) findPieces(result.found);
      moveFlakes(dt);
      simulation.ask({ dt, heat, up, gravity, orders: field.orders.splice(0),
        pieces: flakes.map((f) => ({ id: f.id, bow: f.bow, x: f.flexX, y: f.flexY, tight: 1 + 0.7 * f.ash })) });

      const nothing = lighter ? lighter.at : new THREE.Vector4(0, 0, 0, 0);
      const power = measureFire(dt, nothing);
      const wantStudio = 1 - DIMMED * Math.min(1, power / 3.5);
      studio += (wantStudio - studio) * Math.min(1, dt * (wantStudio < studio ? 1.6 : 0.35));

      for (const k of field.embers) {
        if (Math.random() > 0.32) continue;
        const i = k % field.w, j = Math.floor(k / field.w);
        worldAt((i - 0.5) * field.cell - sheet.halfX, (j - 0.5) * field.cell - sheet.halfY, w);
        const ember = Math.random() < 0.6;
        throwSpeck(w, ember, 0.05);
        if (ember && Math.random() < POPS) hear(SPARK, w, 1);
      }
      moveSpecks(dt);
      smoke.update(dt, { worldAt, centre, draw: Math.min(1, power / 5), fires });

      const burning = [{ uniforms: print.uniforms, matrix: print.mesh.matrixWorld }];
      for (const f of flakes.slice().sort((a, b) => b.size - a.size)) {
        if (burning.length < 7 && inReach(f)) burning.push({ uniforms: f.mesh.userData.uniforms, matrix: f.mesh.matrixWorld, gain: 1.8, extent: f.extent });
      }
      if (quiet < 6 || lighter) fire.step(dt, burning, bounds, nothing, carried); // the last of the gas is long gone
      print.upload();
      for (const f of flakes) {
        if (!slow) f.earlier = null;
        f.latest = { position: f.mesh.position.clone(), quaternion: f.mesh.quaternion.clone() };
      }
      quiet = lighter || power > 0.01 || field.glowing > 0.05 || flakes.length || smoke.living ? 0 : quiet + dt;
      Object.assign(heard, { flaming: field.flaming, glowing: field.glowing, crumbling: field.crumbling ?? 0, power, centre, lighter: lighter ? lighter.at : null });
    },

    dispose() {
      for (const f of flakes.slice()) drop(f);
      scene.remove(room);
      speckGeometry.dispose();
      speckMaterial.dispose();
      smoke.dispose();
      fire.clear();
    },
  };
}
