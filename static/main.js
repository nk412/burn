import * as THREE from 'three';
import { createPrint, lightStudio } from './print.js';
import { sheetHeight } from './sheet.js';
import { createCamera } from './camera.js';
import { angleFor, nearer, tanHalf } from './lens.js';
import { createFire } from './fire.js';
import { createBlaze, DIMMED } from './blaze.js';
import { BACK, PAINTS, createWall } from './wall.js';
import { WALL_HALF } from './light.js';
import { loadImage } from './image.js';
import { createTray, smallPrint } from './tray.js';
import { loadLettering } from './credit.js';
import { createRecorder, takePhoto } from './record.js';
import { createStats } from './stats.js';
import { createSound } from './sound.js';
import { CARD, endLoading, extrasHere, failed, kept, withDownload } from './loading.js';
import { PHONE, PHONE_FRAME, PHONE_SHARP, PHONE_PATIENCE } from './phone.js';

const canvas = document.getElementById('view');
const message = document.getElementById('message');
const fileInput = document.getElementById('file');
const printsButton = document.getElementById('prints');
const lightsButton = document.getElementById('lights');
const wallButton = document.getElementById('wall');
const pauseButton = document.getElementById('pause');
const slowButton = document.getElementById('slow');
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// ---------- View state ----------
// `focus` is the point on the sheet at the centre of the view, in sheet
// coordinates. The print turns about that point, so a detail you zoomed into
// stays in view while you tilt it through the light.

const REST = { yaw: -0.395, pitch: -0.537 }; // leaning back, so it looks like a thing in a room
const CARD_LEAN = 35 * Math.PI / 180; // the most the opening card is turned from facing the screen, each way
const cardLean = () => (Math.random() * 2 - 1) * CARD_LEAN;
const CARD_REST = { yaw: cardLean(), pitch: cardLean() }; // different on every visit
const CARD_FOCUS = { x: -2.4, y: 4.9 };           // on its first word, in cm from the middle
const MAX_PITCH = 1.45;
const LIGHTS_ON = 1, LIGHTS_OFF = 0.05;
const FADE_TIME = 1; // s
const SPOT = 0.12;    // strength of the beam on the print in the dark: just enough to make it out
const DARK_AFTER = 5; // s from the card catching fire to the lights going down

const goal = { yaw: REST.yaw, pitch: REST.pitch, distance: 40, x: 0, y: 0 };
const now = { ...goal };
const spin = { yaw: 0, pitch: 0 };
let fov;               // degrees from the top of the view to the bottom
let minDistance, trayDistance; // cm from the camera to a print: at its nearest, and to the small prints
let fitDistance = 40;
let push = 0;          // extra camera distance so the sheet never hits the lens
let turn = null;       // the running reveal or swap turn
let turnOffset = 0;
let dirty = true;

let print;
let tray;
let camera;
let stats;
let fire;
let wall;
let dimStudio;
let light = LIGHTS_ON; // brightness of the room
let night = 0;         // 0 with the lights on, 1 with them off
let fade = null;       // { from, to, t } while the lights are changing
let blaze = null;      // the burning print, once a flame has touched it
let lighter = null;    // { clientX, clientY } while a flame is held to the print
let picture = null;    // the image on the print, kept so a fresh copy can be made
let card = null;       // the picture the page opens with
let cardAlight = 0;    // s it has burnt for, until the lights go down
let rate = 1;          // the speed to play at: 1, or a tenth when slowed
let speed = 1;         // of time in the fire: 1 is real time, 0 is paused
let pace = null;       // { from, to, t } while the speed is changing

const clamp = THREE.MathUtils.clamp;
const matrix = new THREE.Matrix4();
const euler = new THREE.Euler();
const v = new THREE.Vector3();

/** Choose the lens for the window, and with it the distances at which things look as large as intended. */
function fitLens() {
  fov = angleFor(canvas.clientWidth / canvas.clientHeight);
  minDistance = 2.6 / nearer(fov);
  trayDistance = 58 / nearer(fov);
}
fitLens();

function sheetToWorld(state, x, y, out) {
  euler.set(state.pitch, state.yaw + turnOffset, 0);
  matrix.makeRotationFromEuler(euler);
  return out.set(x, y, sheetHeight(x, y)).applyMatrix4(matrix);
}

/** Distance at which a whole print fits the window at its resting angle. */
function fitFor({ x: w, y: h }) {
  const tan = tanHalf(fov);
  const aspect = canvas.clientWidth / canvas.clientHeight;
  const barShare = aspect < 0.8 ? 0.76 : 0.74;
  return Math.max(h / (tan * barShare), w / (tan * aspect * 0.86)) + w * 0.25;
}
function measureFit() { fitDistance = fitFor(print.half); }

function clampFocus() {
  const reach = clamp(1.12 * (1 - goal.distance / fitDistance), 0, 1);
  goal.x = clamp(goal.x, -print.half.x * reach, print.half.x * reach);
  goal.y = clamp(goal.y, -print.half.y * reach, print.half.y * reach);
}

/** Sheet point under a screen position, or null when the sheet is edge-on. */
function pick(clientX, clientY) {
  const tan = tanHalf(fov);
  const dir = new THREE.Vector3(
    (clientX / canvas.clientWidth * 2 - 1) * tan * canvas.clientWidth / canvas.clientHeight,
    -(clientY / canvas.clientHeight * 2 - 1) * tan, -1);
  const at = sheetToWorld(goal, goal.x, goal.y, new THREE.Vector3());
  const normal = new THREE.Vector3(0, 0, 1).applyMatrix4(matrix);
  const facing = dir.dot(normal);
  if (Math.abs(facing) < 0.2) return null;
  // The camera sits `distance` in front of the focus point, looking down -z.
  const t = -goal.distance * normal.z / facing;
  const hit = at.add(new THREE.Vector3(0, 0, goal.distance)).addScaledVector(dir, t);
  hit.applyMatrix4(matrix.clone().invert());
  return { x: hit.x, y: hit.y };
}

function zoomBy(factor, clientX = canvas.clientWidth / 2, clientY = canvas.clientHeight / 2) {
  if (tray?.open) return;
  const under = pick(clientX, clientY);
  const before = goal.distance;
  goal.distance = clamp(before * factor, minDistance, fitDistance * 2.4);
  if (under && !turn) {
    const s = goal.distance / before;
    goal.x = under.x + (goal.x - under.x) * s;
    goal.y = under.y + (goal.y - under.y) * s;
  }
  clampFocus();
  dirty = true;
}

function panBy(dx, dy) {
  if (tray?.open) return;
  const a = pick(canvas.clientWidth / 2, canvas.clientHeight / 2);
  const b = pick(canvas.clientWidth / 2 - dx, canvas.clientHeight / 2 - dy);
  if (!a || !b) return;
  goal.x += b.x - a.x;
  goal.y += b.y - a.y;
  clampFocus();
  dirty = true;
}

function turnBy(yaw, pitch) {
  if (blaze?.done || tray?.open) return; // nothing to turn
  goal.yaw += yaw;
  goal.pitch = clamp(goal.pitch + pitch, -MAX_PITCH, MAX_PITCH);
  dirty = true;
}

function resetView() {
  spin.yaw = spin.pitch = 0;
  const full = Math.PI * 2;
  const onCard = card && picture === card;
  const rest = onCard ? CARD_REST : REST;
  now.yaw -= Math.round((now.yaw - rest.yaw) / full) * full; // shortest way back
  Object.assign(goal, rest, { distance: tray?.open ? trayDistance : fitDistance, x: 0, y: 0 });
  focusOn = onCard && !blaze && !tray?.open ? CARD_FOCUS : null;
  dirty = true;
}

// ---------- Frame loop ----------

const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);
const easeOut = (t) => 1 - (1 - t) ** 3.2;

function startTurn(from, to, seconds, curve, onEdge) {
  if (turn?.onEdge) turn.onEdge(); // never drop an image that is waiting
  turn = { from, to, seconds, curve, onEdge, start: performance.now() };
  turnOffset = from;
}

function advanceTurn(time) {
  const t = clamp((time - turn.start) / (turn.seconds * 1000), 0, 1);
  const previous = Math.cos(now.yaw + turnOffset);
  turnOffset = turn.from + (turn.to - turn.from) * turn.curve(t);
  // Change the image while the sheet is edge-on, when neither face shows.
  if (turn.onEdge && (previous * Math.cos(now.yaw + turnOffset) <= 0 || t === 1)) {
    turn.onEdge();
    turn.onEdge = null;
  }
  if (t === 1) {
    turn = null;
    turnOffset = 0;
  }
}

/** How far the camera must back off so no part of the sheet touches the lens. */
function clearance(cameraX, cameraY, cameraZ) {
  const near = Math.min(minDistance, now.distance);
  let need = 0;
  for (let j = 0; j <= 16; j++) {
    for (let i = 0; i <= 24; i++) {
      v.set((i / 12 - 1) * print.half.x, (j / 8 - 1) * print.half.y, 0);
      v.z = sheetHeight(v.x, v.y);
      v.applyMatrix4(matrix);
      const aside = Math.max(0, Math.hypot(v.x - cameraX, v.y - cameraY) - 0.8);
      need = Math.max(need, v.z + near - 0.9 * aside * aside - cameraZ);
    }
  }
  return need;
}

let last = performance.now();
let beside = 0; // ms the simulation took on another core for this frame
let waiting = false; // is the simulation still busy, with nothing new to draw?
function frame(time) {
  requestAnimationFrame(frame);
  if (PHONE && blaze?.active && speed > 0 && time - last < PHONE_FRAME - 4) return;
  stats.begin();
  waiting = false;
  const dt = Math.min((time - last) / 1000, 0.05);
  last = time;

  if (!dragging && (spin.yaw || spin.pitch)) {
    turnBy(spin.yaw * dt, spin.pitch * dt);
    const decay = Math.exp(-dt * 2.6);
    spin.yaw *= decay;
    spin.pitch *= decay;
    if (Math.hypot(spin.yaw, spin.pitch) < 0.01) spin.yaw = spin.pitch = 0;
  }
  if (turn) {
    advanceTurn(time);
    dirty = true;
  }

  if (cardAlight < DARK_AFTER && card && picture === card && blaze?.lit && speed > 0) {
    cardAlight += dt;
    if (cardAlight >= DARK_AFTER) setLights(false);
  }
  if (fade) {
    // Equal ratios look like equal steps to the eye.
    fade.t = Math.min(1, fade.t + dt / FADE_TIME);
    light = fade.from * (fade.to / fade.from) ** THREE.MathUtils.smoothstep(fade.t, 0, 1);
    night = (LIGHTS_ON - light) / (LIGHTS_ON - LIGHTS_OFF);
    if (!blaze) camera.night = night;
    camera.lightsOff = night;
    if (fade.t === 1) fade = null;
    if (!blaze) dimStudio(light, night);
    dirty = true;
  }

  if (blaze?.bare && !tray.open && !turn) openTray();
  if (afterglow) settleLight(dt);
  const wanted = tray.open ? 2 : 1; // you need to see what to pick
  if (beam !== wanted) {
    beam = Math.abs(wanted - beam) < 0.01 ? wanted : beam + (wanted - beam) * (1 - Math.exp(-4 * dt));
    dirty = true;
  }
  if (tray.step(dt, trayView())) dirty = true;
  if (!hinted && speed === 1 && blaze?.pieces) hintSlow();
  if (pace) changeSpeed(dt);
  if (speed > 0 && (blaze?.active || lighter)) dirty = true;
  if (dirty) {
    if (sharpened) soften();
    const k = 1 - Math.exp(-dt * 14);
    let moving = Boolean(turn) || (dragging && !blaze?.done) || spin.yaw !== 0 || spin.pitch !== 0;
    for (const key of ['yaw', 'pitch', 'x', 'y', 'distance']) {
      const gap = goal[key] - now[key];
      const tolerance = key === 'distance' ? now.distance * 2e-4 : 2e-4;
      if (Math.abs(gap) < tolerance) now[key] = goal[key];
      else { now[key] += gap * k; moving = true; }
    }

    const at = sheetToWorld(now, now.x, now.y, new THREE.Vector3());
    const need = clearance(at.x, at.y, at.z + now.distance);
    if (Math.abs(need - push) > 1e-3) { push += (need - push) * Math.min(1, k * 1.6); moving = true; }

    print.mesh.rotation.set(now.pitch, now.yaw + turnOffset, 0);
    camera.place(at.x, at.y, at.z + now.distance + push, sharpDistance(dt));
    if (blaze) {
      eye.set(at.x, at.y, at.z + now.distance + push);
      burn(dt, moving);
    } else {
      aimSpot();
      wall.update(light * (1 - DIMMED * afterglow), night);
      wall.blur = camera.blurAt(BACK);
      camera.renderMoving();
    }
    dirty = moving || focusing;
    still = 0;
  } else if (blaze?.active && !sharpened) { // paused, and just come to rest
    still += dt;
    if (still > SETTLE) sharpen();
  } else if (blaze?.active) {
    wall.blur = 0; // many exposures through the lens blur it for real
    waiting = !camera.refineFire(fire, blaze);
  } else {
    wall.blur = 0;
    camera.refine(dt);
  }
  recorder.copy();
  stats.end(beside, waiting);
  beside = 0;
}

// ---------- Fire ----------

const HOLD_MS = 260;
const eye = new THREE.Vector3();
const flame = new THREE.Vector4();
const ray = new THREE.Vector3();
const unturn = new THREE.Quaternion();

/** Where a held flame meets the paper, as seen from the camera. */
function aimFlame() {
  const tan = tanHalf(fov);
  ray.set((lighter.clientX / canvas.clientWidth * 2 - 1) * tan * canvas.clientWidth / canvas.clientHeight,
    -(lighter.clientY / canvas.clientHeight * 2 - 1) * tan, -1);
  const { sheet } = print;
  let best = Infinity, hit = -1, miss = 0, depth = 0;
  for (let k = 0; k < sheet.n; k++) {
    if (sheet.solid[k] < 0.1) continue;
    v.fromArray(sheet.pos, k * 4).applyMatrix4(print.mesh.matrixWorld).sub(eye);
    const d = -v.z;
    if (d < 0.5) continue;
    const off = Math.hypot(v.x - ray.x * d, v.y - ray.y * d);
    const score = Math.max(0, off - 0.16) * 100 + d; // nearest to the line, then nearest to the eye
    if (score < best) { best = score; hit = k; miss = off; depth = d; }
  }
  if (hit < 0) return null;
  const d = Math.max(0.6, depth - 0.3);
  flame.set(eye.x + ray.x * d, eye.y + ray.y * d - 0.25, eye.z - d, 1);
  return { at: flame, x: sheet.u[hit], y: sheet.v[hit], near: Math.exp(-((Math.max(0, miss - 0.15) / 0.35) ** 2)) };
}

/** How far away the nearest edge in view is, or rather the print a little inside it, for a camera
 *  at height camZ. Expects `matrix` to hold the pose. */
function nearEdge(camZ) {
  const { x: w, y: h } = print.half, reach = 0.75 * Math.min(1, now.distance / fitDistance);
  let top = -Infinity;
  for (const i of [-1, 1]) for (const j of [-1, 1]) {
    const x = clamp(now.x + i * reach * w, -0.75 * w, 0.75 * w), y = clamp(now.y + j * reach * h, -0.75 * h, 0.75 * h);
    top = Math.max(top, v.set(x, y, sheetHeight(x, y)).applyMatrix4(matrix).z);
  }
  return camZ - top;
}

/** Keep the spot last tapped sharp. Otherwise, on a burning print, the burning edge nearest the middle
 *  of the view, and on any other its near edge once it is tilted, so it is clear which edge that is. */
let sharp = 0;
let sharpSpeed = 0;
let focusing = false;
let focusOn = null;    // { x, y } on the sheet, if a tap chose where to focus
function sharpDistance(dt) {
  const cz = now.distance + push;
  const { sheet } = print;
  sheetToWorld(now, now.x, now.y, ray);
  const cx = ray.x, cy = ray.y, camZ = ray.z + cz;
  let want = cz;
  if (focusOn) {
    const k = Math.round((focusOn.y + sheet.halfY) / sheet.dy) * sheet.gx + Math.round((focusOn.x + sheet.halfX) / sheet.dx);
    if (sheet.solid[k] < 0.1) focusOn = null; // burnt away, so choose again
    else want = Math.max(1, camZ - v.fromArray(sheet.pos, k * 4).applyMatrix4(matrix).z);
  }
  if (!focusOn && blaze) {
    let sum = 0, weight = 0;
    for (let k = 0; k < sheet.n; k++) {
      if (sheet.solid[k] < 0.1) continue;
      v.fromArray(sheet.pos, k * 4).applyMatrix4(matrix);
      const w = 1 / (0.02 + (v.x - cx) ** 2 + (v.y - cy) ** 2) ** 3 * (0.15 + sheet.char[k]);
      sum += (camZ - v.z) * w;
      weight += w;
    }
    if (weight > 0) want = Math.max(1, sum / weight);
  }
  if (!blaze && !tray.open && (!focusOn || focusOn === CARD_FOCUS)) {
    const facing = Math.abs(matrix.elements[10]); // 1 face-on, 0 edge-on
    want += (nearEdge(camZ) - want) * (1 - THREE.MathUtils.smoothstep(facing, 0.5, 0.97));
  }
  if (!sharp) { sharp = want; sharpSpeed = 0; }
  // Like a hand on the focus ring: it starts gently, and settles without overshooting,
  // in about 0.4 s.
  const pull = 12.4, off = sharp - want, drive = (sharpSpeed + pull * off) * dt, decay = Math.exp(-pull * dt);
  sharp = want + (off + drive) * decay;
  sharpSpeed = (sharpSpeed - pull * drive) * decay;
  focusing = Math.abs(want - sharp) > 0.004 || Math.abs(sharpSpeed) > 0.02;
  if (!focusing) { sharp = want; sharpSpeed = 0; }
  return sharp;
}

/** Focus on the paper at a point on the screen. Tap off the paper to let the camera choose. */
function tapFocus(clientX, clientY) {
  if (tray.open) return;
  const hit = pick(clientX, clientY);
  const { halfX, halfY } = print.sheet;
  focusOn = hit && Math.abs(hit.x) <= halfX && Math.abs(hit.y) <= halfY ? { x: hit.x, y: hit.y } : null;
  dirty = true;
}

/** Trade resolution for smooth motion while the fire is running. */
let slow = 0;
let onTime = 0, sinceRaise = Infinity, patience = PHONE_PATIENCE; // s, for a phone finding its resolution
function keepSmooth(dt) {
  slow += (dt - slow) * 0.03;
  if (PHONE && camera.sharpness > PHONE_SHARP) camera.setSharpness(PHONE_SHARP);
  if (slow > (PHONE ? PHONE_FRAME * 1.15 / 1000 : 0.021) && camera.sharpness > 0.5) {
    camera.setSharpness(camera.sharpness * 0.86);
    slow = PHONE ? PHONE_FRAME / 1000 : 0.014;
    if (sinceRaise < 6) patience = Math.min(120, patience * 3); // that was too much, so wait longer before the next try
    onTime = 0;
  }
  if (!PHONE) return;
  sinceRaise += dt;
  onTime = slow < PHONE_FRAME * 1.04 / 1000 ? onTime + dt : 0;
  if (onTime > patience && camera.sharpness < PHONE_SHARP - 0.01) {
    camera.setSharpness(Math.min(PHONE_SHARP, camera.sharpness / 0.86));
    onTime = sinceRaise = 0;
  }
}

function strike(e) {
  if (!print.mesh.visible || blaze?.over) return;
  if (turn) { // hurry the print round, and light it then if the press is still held
    if (!turn.onEdge && turn.seconds > 0.35) startTurn(turnOffset, 0, 0.35, easeOut);
    holdTimer = setTimeout(() => strike(e), 50);
    return;
  }
  if (speed === 0) {
    if (blaze?.lit) return; // keep the paused moment
    setPaused(false);
  }
  if (!blaze) {
    if (focusOn === CARD_FOCUS) focusOn = null; // watch the fire instead
    print.prepareBurn();
    fire.setSheet(print.half);
    print.uniforms.uLight.value = fire.light;
    blaze = createBlaze(print, fire, scene);
    held.copy(print.mesh.quaternion);
    owed = 0;
  }
  spin.yaw = spin.pitch = 0;
  wake();
  lighter = { clientX: e.clientX, clientY: e.clientY };
  dirty = true;
}

// Up is always up on the screen. When you turn a burning print, the paper, its flames and
// everything in the air turn together, so nothing is blown about, and the flames then
// bend back upright by themselves. Below full speed the physics keeps its usual steps,
// less often, and the frames between are blended. `view` is the turn since the last step.
const STEP = 1 / 60, LONGEST = 1 / 30;
let span = STEP;                        // how long the last step was
let owed = 0;
let clock = 0;                          // simulated seconds, for the crawl of the embers
const held = new THREE.Quaternion();    // how the print sat at the last step
const carry = new THREE.Quaternion();   // how far it turned from the step before
const facing = new THREE.Quaternion();  // how it is shown
const view = new THREE.Quaternion();    // turns the room to match
let studioBefore = 1;
const shadowPose = new THREE.Quaternion(); // how the print sat when its shadow was last drawn
let shadowAge = 0;
const matrix4 = new THREE.Matrix4();

function advance(step, slow) {
  span = step;
  studioBefore = blaze.studio;
  carry.copy(facing).multiply(unturn.copy(held).invert());
  held.copy(facing);
  print.mesh.quaternion.copy(held);
  print.mesh.updateMatrixWorld();
  blaze.update(step, lighter ? aimFlame() : null, slow, carry);
  if (!slow) sound.hear(blaze.heard, step, eye, tanHalf(fov), canvas.clientWidth / canvas.clientHeight, fitDistance); // slowed down, a fire has no sound of its own
  clock += step;
  beside += blaze.worked;
  if (blaze.over) document.body.classList.remove('watching');
}

let sinceDrawn = 0, waited = false;
function burn(dt, moving) {
  waiting = speed === 1 && blaze.active && !blaze.ready && !moving && !focusing && !fade && !recorder.running;
  sinceDrawn += dt;
  if (waiting) {
    owed += dt;
    waited = true;
    return;
  }
  if (!blaze.active) camera.setSharpness(1);
  else if (!sharpened && !waited) keepSmooth(sinceDrawn); // fewer pixels would not make the simulation faster
  sinceDrawn = 0;
  waited = false;
  blaze.setPixelScale(camera.pixelScale);
  print.fitTo(camera.pixelScale / now.distance);
  const slow = speed < 1;
  facing.copy(print.mesh.quaternion);

  owed += dt * speed;
  let part = 1;
  if (blaze.done) owed = 0;
  else if (slow) {
    owed = Math.min(owed, span + STEP * 1.99);
    while (owed >= span && blaze.ready) {
      owed -= span;
      // Close to full speed, a slow screen needs longer steps to keep up.
      advance(THREE.MathUtils.clamp(dt * Math.min(1, speed * 2), STEP, LONGEST), true);
    }
    part = Math.min(1, owed / span);
  } else if (owed > 0.0145 && blaze.ready) { // about 60 steps a second whatever the display does
    const step = Math.min(owed, LONGEST);
    owed = 0;
    advance(step, false);
  }

  print.mesh.quaternion.copy(facing);
  print.mesh.updateMatrixWorld();
  view.copy(facing).multiply(unturn.copy(held).invert());
  blaze.light = light;
  if (!blaze.done) blaze.show(part, view, held);
  print.uniforms.uTime.value = clock - (1 - part) * span;
  print.uniforms.uRoom.value.setFromMatrix4(matrix4.makeRotationFromQuaternion(view));
  const studio = light * (studioBefore + (blaze.studio - studioBefore) * part);
  dimStudio(studio, night);
  aimSpot(blaze.glow);
  // Fire makes for a shallower picture, most of all in the dark.
  camera.burning = blaze.glow * night;
  camera.dark = night;
  camera.lightsOff = night;
  print.uniforms.uDark.value = night;
  camera.open = blaze.glow * (0.45 + 0.55 * night);
  camera.night = night * (1 - 0.8 * blaze.glow); // the fire lights the room, and colours come back
  // Fire changes the shadow slowly, so while it plays an update every third frame will do.
  const turned = shadowPose.angleTo(facing) > 1e-3;
  const moved = slow || turned || !blaze.active || ++shadowAge % 3 === 0;
  if (moved) shadowPose.copy(facing);
  wall.update(studio, night, moved);
  wall.blur = camera.blurAt(BACK);
  if (blaze.active) camera.renderFire(fire, blaze);
  else camera.renderMoving();
}

/** In the dark a faint beam picks out the print. Next to a fire the eye would hardly notice it. */
let beam = 1; // times its usual strength
function aimSpot(fireGlow = afterglow) {
  const strength = SPOT * night * beam * (1 - 0.7 * fireGlow);
  wall.spot = print.uniforms.uSpot.value = tray.spot = strength;
}

let afterglow = 0; // how much of a fire that is over still shows in the room's light
function settleLight(dt) {
  afterglow = blaze || afterglow < 0.004 ? 0 : afterglow * Math.exp(-0.9 * dt);
  if (blaze) return; // a new fire
  dimStudio(light * (1 - DIMMED * afterglow), night);
  camera.night = night * (1 - 0.8 * afterglow);
  camera.burning = afterglow * night;
  camera.open = afterglow * (0.45 + 0.55 * night);
  dirty = true;
}

const EASE_TIME = 0.2; // s to go from one speed to another
/** Ease the fire to a speed. */
function setSpeed(value) {
  if (value !== (pace ? pace.to : speed)) pace = { from: speed, to: value, t: 0 };
  dirty = true;
}
function setPaused(paused) {
  const word = paused ? 'Play' : 'Pause'; // what it does next
  pauseButton.toggleAttribute('data-paused', paused);
  pauseButton.setAttribute('aria-label', word);
  pauseButton.querySelector('span').textContent = word;
  setSpeed(paused ? 0 : rate);
}
const isPaused = () => pauseButton.hasAttribute('data-paused');
function changeSpeed(dt) {
  const before = speed;
  pace.t = Math.min(1, pace.t + dt / EASE_TIME);
  speed = pace.t === 1 ? pace.to : pace.from + (pace.to - pace.from) * THREE.MathUtils.smoothstep(pace.t, 0, 1);
  if (pace.t === 1) pace = null;
  // Below full speed the picture is a blend up to one step behind. Either way, carry on from
  // the moment now on screen.
  if (before === 1 && speed < 1) owed = span * 0.999;
  if (before < 1 && speed === 1) owed -= span;
}

// A paused picture at rest can take its time, so it is drawn at a higher resolution. Turning it or
// zooming in goes back to the one that keeps motion smooth. On a phone's small screen full resolution
// looks almost the same as PHONE_SHARP, and takes nearly twice the work.
const SETTLE = 0.15; // s without motion before it sharpens, so a pause in a gesture doesn't set it off
let still = 0;       // s since anything moved
let sharpened = false;
let movingSharpness = 1;
function sharpen() {
  sharpened = true;
  movingSharpness = camera.sharpness;
  camera.setSharpness(PHONE ? PHONE_SHARP : 1);
  burn(0, false); // a new size clears the canvas
}
function soften() {
  sharpened = false;
  camera.setSharpness(movingSharpness);
}

const lightsAreOn = () => lightsButton.getAttribute('aria-pressed') === 'true';
function setLights(on) {
  if (on === lightsAreOn()) return;
  fade = { from: light, to: on ? LIGHTS_ON : LIGHTS_OFF, t: 0 };
  lightsButton.setAttribute('aria-pressed', String(on));
}
lightsButton.addEventListener('click', () => {
  if (blaze?.lit) cardAlight = Infinity; // you chose, so leave them alone
  setLights(!lightsAreOn());
});
pauseButton.addEventListener('click', () => setPaused(!isPaused()));
slowButton.addEventListener('click', () => {
  rate = rate === 1 ? 0.1 : 1;
  slowButton.setAttribute('aria-pressed', String(rate < 1));
  if (!isPaused()) setSpeed(rate);
});

/** Paint the wall, and dress the page to match. The button shows the colour that comes next. */
function paintWall(name) {
  const names = Object.keys(PAINTS);
  if (!names.includes(name)) name = names[0];
  const next = names[(names.indexOf(name) + 1) % names.length];
  wall.paint = name;
  document.documentElement.dataset.wall = name;
  wallButton.dataset.next = next;
  wallButton.style.setProperty('--next', `rgb(${PAINTS[next][0].map((c) => Math.round(255 * c ** (1 / 2.2))).join(' ')})`);
  wallButton.setAttribute('aria-label', `Wall colour: ${name}`);
  dirty = true;
}
wallButton.addEventListener('click', () => {
  paintWall(wallButton.dataset.next);
  try { localStorage.setItem('wall', document.documentElement.dataset.wall); } catch { /* it lasts until the page is closed */ }
});

const sound = createSound(document.getElementById('sound'));

// ---------- Recordings and photos ----------

const recordButton = document.getElementById('record');
const recorder = createRecorder(canvas, (error) => {
  recordButton.setAttribute('aria-pressed', 'false');
  recordButton.disabled = false;
  if (error) say(error.message);
}, sound);
recordButton.addEventListener('click', () => {
  if (recorder.running) {
    recordButton.disabled = true; // until it is saved
    recorder.stop();
    return;
  }
  try {
    recorder.start();
    recordButton.setAttribute('aria-pressed', 'true');
  } catch (error) {
    say(error.message);
  }
});

document.getElementById('photo').addEventListener('click', () => takePhoto(canvas).catch((error) => say(error.message)));

function putOut() {
  camera.setSharpness(1);
  sharpened = false;
  clearTimeout(quietTimer);
  document.body.classList.remove('watching');
  lighter = null;
  blaze?.dispose();
  blaze = null;
  dimStudio(light, night);
  camera.night = night;
  camera.open = 0;
  camera.burning = 0;
  focusOn = null;
}

// The first piece to break off is when slow motion is most worth a try.
let hinted = false;
function hintSlow() {
  hinted = true;
  wake(3000);
  slowButton.classList.add('hint');
  slowButton.addEventListener('animationend', () => slowButton.classList.remove('hint'), { once: true });
}

// While it burns, the controls get out of the picture until the pointer moves.
let quietTimer;
function wake(ms = 1800) {
  document.body.classList.remove('watching');
  clearTimeout(quietTimer);
  quietTimer = setTimeout(() => {
    if (blaze?.active && blaze.lit) document.body.classList.add('watching');
    else if (blaze && !blaze.over) wake();
  }, ms);
}
for (const type of ['pointermove', 'pointerdown', 'keydown', 'focusin']) addEventListener(type, () => { if (blaze) wake(); });

// ---------- Input ----------

let holdTimer;
let travelled = 0;
let pressedAt = 0;

const pointers = new Map();
let dragging = false;
let panning = false;
let lastMove = 0;

function turnRate() {
  const closeness = clamp(now.distance / fitDistance, 0.12, 1);
  return 0.0075 * Math.pow(closeness, 0.55);
}

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  dragging = true;
  panning = e.button === 1 || e.button === 2 || e.shiftKey;
  spin.yaw = spin.pitch = 0;
  lastMove = e.timeStamp;
  travelled = 0;
  pressedAt = e.timeStamp;
  clearTimeout(holdTimer);
  if (pointers.size === 1 && !panning) holdTimer = setTimeout(() => strike(e), HOLD_MS);
  canvas.classList.add('turning');
});

canvas.addEventListener('pointermove', (e) => {
  const p = pointers.get(e.pointerId);
  if (!p) return;
  const dx = e.clientX - p.x, dy = e.clientY - p.y;

  travelled += Math.hypot(dx, dy);
  if (travelled > 5 && !lighter) clearTimeout(holdTimer);

  if (lighter && pointers.size === 1) {
    lighter.clientX = e.clientX;
    lighter.clientY = e.clientY;
  } else if (pointers.size === 2) {
    clearTimeout(holdTimer);
    lighter = null;
    const other = [...pointers].find(([id]) => id !== e.pointerId)[1];
    const before = Math.hypot(p.x - other.x, p.y - other.y);
    const after = Math.hypot(e.clientX - other.x, e.clientY - other.y);
    panBy(dx / 2, dy / 2);
    if (before > 10 && after > 10) {
      zoomBy(before / after, (e.clientX + other.x) / 2, (e.clientY + other.y) / 2);
    }
  } else if (panning) {
    panBy(dx, dy);
  } else if (pointers.size === 1) {
    const rate = turnRate();
    turnBy(dx * rate, dy * rate);
    const seconds = Math.max((e.timeStamp - lastMove) / 1000, 0.004);
    spin.yaw = spin.yaw * 0.6 + clamp(dx * rate / seconds, -14, 14) * 0.4;
    spin.pitch = spin.pitch * 0.6 + clamp(dy * rate / seconds, -8, 8) * 0.4;
    lastMove = e.timeStamp;
  }
  p.x = e.clientX;
  p.y = e.clientY;
});

function release(e) {
  if (!pointers.delete(e.pointerId)) return;
  if (pointers.size) {
    panning = true; // lifting one finger of a pinch must not start a turn
    return;
  }
  clearTimeout(holdTimer);
  if (e.type === 'pointerup' && !lighter && !panning && travelled <= 5 && e.timeStamp - pressedAt < HOLD_MS && !turn) tapFocus(e.clientX, e.clientY);
  if (lighter) { lighter = null; spin.yaw = spin.pitch = 0; }
  if (panning || e.timeStamp - lastMove > 60 || calm.matches) spin.yaw = spin.pitch = 0;
  dragging = panning = false;
  dirty = true;
  canvas.classList.remove('turning');
}
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const pixels = e.deltaY * (e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? canvas.clientHeight : 1);
  zoomBy(Math.exp(clamp(pixels, -240, 240) * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX, e.clientY);
}, { passive: false });

canvas.addEventListener('dblclick', resetView);

canvas.addEventListener('keyup', (e) => { if (e.key === 'b') { lighter = null; clearTimeout(holdTimer); } });
canvas.addEventListener('blur', () => { if (!dragging) { lighter = null; clearTimeout(holdTimer); } });

canvas.addEventListener('keydown', (e) => {
  if (e.key === 'b' && !e.repeat) strike({ clientX: canvas.clientWidth / 2, clientY: canvas.clientHeight / 2 });
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const step = 0.16;
  const actions = {
    ArrowLeft: () => turnBy(-step, 0),
    ArrowRight: () => turnBy(step, 0),
    ArrowUp: () => turnBy(0, -step),
    ArrowDown: () => turnBy(0, step),
    '+': () => zoomBy(0.8),
    '=': () => zoomBy(0.8),
    '-': () => zoomBy(1.25),
    0: resetView,
  };
  if (!actions[e.key]) return;
  e.preventDefault();
  actions[e.key]();
});

// ---------- Choosing an image ----------

let messageTimer;
function say(text) {
  message.textContent = text;
  clearTimeout(messageTimer);
  if (text) messageTimer = setTimeout(() => { message.textContent = ''; }, 8000);
}

let request = 0;
/** Turn the print round to show another image. load: gives the canvas to print. */
async function show(load) {
  const mine = ++request;
  let loaded;
  try {
    loaded = await load();
  } catch (error) {
    if (mine === request) say(error.message);
    return null;
  }
  if (mine !== request) return null; // a newer choice replaced this one
  say('');
  const first = !print.mesh.visible;
  const apply = () => {
    putOut();
    putOn(loaded);
    if (first) Object.assign(now, goal);
  };
  if (first || calm.matches) {
    apply();
    if (!calm.matches) startTurn(-Math.PI * 1.15, 0, 2.2, easeOut);
  } else {
    resetView();
    startTurn(0, Math.PI * 2, 1.7, ease, apply);
  }
  return loaded;
}

function putOn(image, credit) {
  picture = image;
  print.setImage(picture, credit);
  measureFit();
  resetView();
  print.mesh.visible = true;
  printsButton.hidden = false;
}

// The first print is a card that says how this works.
const showCard = () => show(async () => (card = await withDownload(CARD, (address) => loadImage(address, camera.maxTextureSize))));

// ---------- The prints to choose from ----------

const BLANK = 'samples/blank.png';
const PATIENCE = 1500; // ms to wait for samples that are late, before dealing the others
// Each with its name and, for the back of the print, whose work it is.
const SAMPLES = [
  ['samples/raised-hands.jpg', 'Raised hands', ['Photo by Nahid Hatami', 'Unsplash']],
  ['samples/incense.jpg', 'Incense drying', ['Photo by Azim Khan Ronnie', 'Unsplash']],
  ['samples/two-women.jpg', 'Two women', ['Illustration by Fabian Künzel-Zeller', 'Unsplash']],
  [BLANK, 'Your own photo. It stays on your device.'],
];
let own = null;        // the last photo of the visitor's own
let lastKey = null;    // what was on the print before
const making = new Map(); // promises of the small prints
const samples = new Map(); // those that are ready
let dealt = 0;         // the request that dealt the prints now on the wall

async function sampleItem([url, label, credit]) {
  if (credit) loadLettering();
  const file = await kept(url);
  const small = await createImageBitmap(file, { resizeHeight: 1000, resizeQuality: 'high' });
  samples.set(url, { key: url, label, credit, ...smallPrint(small), load: () => loadImage(file, camera.maxTextureSize) });
  small.close();
}

/** Make the small prints. Ends when each is ready or has failed, and those are tried again next time. */
function loadSamples() {
  return Promise.allSettled(SAMPLES.map((sample) => {
    const [url] = sample;
    if (!making.has(url)) {
      making.set(url, sampleItem(sample).catch((error) => {
        making.delete(url);
        throw error;
      }));
    }
    return making.get(url);
  }));
}

/** What shows at the small prints, in cm, and how many pixels a cm is. */
function trayView() {
  const h = 2 * trayDistance * tanHalf(fov);
  return { w: h * canvas.clientWidth / canvas.clientHeight, h, pixels: canvas.clientHeight / h };
}

async function openTray() {
  if (tray.open) return;
  const byKeys = document.activeElement === printsButton && printsButton.matches(':focus-visible');
  const mine = ++request;
  tray.begin();
  const glow = blaze?.glow ?? 0;
  putOut();
  if (glow > 0) { afterglow = glow; settleLight(0); }
  print.mesh.visible = false;
  printsButton.hidden = true;
  resetView();
  if (picture === card) setLights(true); // the dark was for the card's fire
  await deal(mine);
  if (byKeys && mine === request) tray.focus();
}

/** Deal out the prints, starting with the one that just burnt. */
async function deal(mine) {
  dealt = mine;
  const all = loadSamples();
  await Promise.race([all, new Promise((done) => setTimeout(done, PATIENCE))]);
  if (mine !== request) return;
  const ready = SAMPLES.flatMap(([url]) => samples.get(url) ?? []);
  if (ready.length < SAMPLES.length) {
    if (!ready.length) say('Waiting for the samples. Check your connection.');
    all.then(() => { if (mine === request && samples.size > ready.length) deal(mine); });
  }
  const blank = ready.filter((item) => item.key === BLANK);
  const items = [...(own ? [own] : []), ...ready.filter((item) => item.key !== BLANK)];
  items.sort((a, b) => (b.key === lastKey) - (a.key === lastKey));
  tray.step(0, trayView());
  tray.deal([...items, ...blank]);
  dirty = true;
}

/** loaded: the full image, if it is at hand. */
async function choose(item, loaded = null) {
  if (item.key === BLANK) { fileInput.click(); return; }
  const mine = ++request;
  say('');
  const loading = loaded ? Promise.resolve(loaded) : item.load();
  loading.catch(() => {}); // dealt with below
  goal.distance = fitFor(item.half);
  const arrived = tray.pick(item.key, REST);
  try {
    [loaded] = await Promise.all([loading, arrived]);
  } catch (error) {
    if (mine === request) { say(error.message); goal.distance = trayDistance; deal(mine); }
    return;
  }
  if (mine !== request) return;
  lastKey = item.key;
  tray.close();
  putOn(loaded, item.credit);
  Object.assign(now, { yaw: goal.yaw, pitch: goal.pitch });
}

async function showFile(file) {
  if (!file) return;
  const load = () => loadImage(file, camera.maxTextureSize);
  const remember = (loaded) => (own = { key: 'own', label: 'Your photo', ...smallPrint(loaded), load });
  if (!tray.open) {
    const loaded = await show(load);
    if (loaded) { remember(loaded); lastKey = 'own'; }
    return;
  }
  const mine = ++request;
  try {
    const loaded = await load();
    if (mine !== request) return;
    const item = remember(loaded);
    tray.swap('own', { ...item, key: 'earlier' }); // the new one goes on the blank print
    tray.swap(BLANK, item);
    choose(item, loaded);
  } catch (error) {
    if (mine === request) say(error.message);
  }
}

printsButton.addEventListener('click', () => {
  if (turn?.onEdge) return;
  if (calm.matches) openTray();
  else startTurn(turnOffset, turnOffset + Math.PI * 0.6, 0.45, (t) => t * t, openTray);
});
fileInput.addEventListener('change', () => {
  showFile(fileInput.files[0]);
  fileInput.value = ''; // so the same file can be chosen again
});

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
const setDropping = (on) => document.body.classList.toggle('dropping', on);
addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; setDropping(true); } });
addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; setDropping(false); } });
addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  setDropping(false);
  showFile(e.dataTransfer.files[0]);
});
addEventListener('online', () => { if (tray?.open && dealt === request && samples.size < SAMPLES.length) deal(request); });
addEventListener('paste', (e) => showFile(e.clipboardData?.files[0]));

// ---------- Start ----------

const scene = new THREE.Scene();

async function start() {
  try {
    camera = createCamera(canvas, scene, fov);
  } catch {
    say('This page needs WebGL 2 to draw the print. Turn on hardware acceleration or try another browser.');
    clearTimeout(messageTimer);
    endLoading();
    return;
  }
  stats = createStats(camera.renderer, document.getElementById('stats'));
  dimStudio = lightStudio(scene, camera.renderer);
  print = await createPrint(camera.renderer);
  print.mesh.visible = false;
  fire = createFire(camera.renderer);
  wall = createWall(camera.renderer, scene, fire.wallLight, WALL_HALF, print.uniforms.uSurface.value);
  paintWall(document.documentElement.dataset.wall);
  dimStudio(light, night);
  scene.add(print.mesh);

  addEventListener('resize', () => {
    const zoom = goal.distance / fitDistance;
    fitLens();
    camera.resize(fov);
    measureFit();
    goal.distance = tray.open ? trayDistance : Math.max(minDistance, zoom * fitDistance);
    dirty = true;
  });
  canvas.addEventListener('webglcontextrestored', () => { dirty = true; });

  tray = createTray(scene, document.getElementById('tray'), { still: calm, onPick: (item) => choose(item) });
  await extrasHere();
  await showCard();
  setTimeout(loadSamples, 2500); // once the card has settled
  requestAnimationFrame((time) => {
    frame(time); // the first picture takes long, as the graphics card gets ready for it
    requestAnimationFrame(() => {
      if (turn) turn.start = performance.now(); // so the reveal is seen from its start
      endLoading();
    });
  });
}
start().catch(failed);
