// The burning paper: how the fire spreads across it, and how it and its torn-off pieces bend.
// This takes most of the processor's time, so it runs beside the page on a core of its own.
// The page asks for a step, draws while that is worked out, and shows it the next time round.
import { BurnField } from './burn.js';
import { Sheet, sheetHeight } from './sheet.js';

const EACH = 7;       // numbers sent per particle: x, y, z, cover, char, solid, heat
const LOOK_EVERY = 6; // steps between searches for pieces that have come loose
const STILL = [0, 0, 0];

export class Simulation {
  constructor({ halfX, halfY, sheetSeed, fieldSeed }) {
    this.field = new BurnField(halfX, halfY, fieldSeed);
    this.sheets = new Map([[0, new Sheet(halfX, halfY, sheetHeight, sheetSeed)]]); // 0 is the print itself
    this.steps = 0;
  }

  /** Changes the page has made since the last step. */
  follow([what, ...a]) {
    const { field, sheets } = this;
    if (what === 'erase') field.erase(...a);
    else if (what === 'fan') field.fan(...a);
    else if (what === 'split') { const [from, id, members, middle] = a; sheets.set(id, sheets.get(from).split(members, ...middle)); }
    else if (what === 'focus') sheets.get(a[0]).focus(a[1]);
    else if (what === 'drop') sheets.delete(a[0]);
  }

  /** ask: { dt, heat, up, gravity, orders, pieces }. room: arrays to put the result in, if at hand. */
  step({ dt, heat, up, gravity, orders, pieces }, room = {}) {
    const began = performance.now(), { field, sheets } = this, main = sheets.get(0);
    for (const order of orders) this.follow(order);
    if (heat) field.heat(...heat);
    field.step(dt, ...up);
    if (field.hot || main.motion > 0.0015) main.step(dt, field, gravity);
    for (const { id, bow, x, y, tight } of pieces) {
      const sheet = sheets.get(id);
      sheet.tight = tight;
      sheet.flex(bow, x, y);
      sheet.step(dt, field, STILL); // falling freely, it feels no weight of its own, only air
    }
    let found = null;
    if (++this.steps % LOOK_EVERY === 0) {
      main.breakBridges(field, 34);
      found = new Map([...sheets].map(([id, sheet]) => [id, sheet.pieces()]));
    }
    const result = this.report(room);
    result.found = found;
    result.took = performance.now() - began;
    return result;
  }

  report(room) {
    const { field, sheets } = this, { pixels, stain, browned, plume } = field;
    const ranges = [];
    let size = plume.length;
    for (const [id, { from, to }] of sheets) { ranges.push([id, from, to]); size += (to - from) * EACH; }
    const bytes = room.bytes ?? new Uint8Array(pixels.length + stain.length + browned.length);
    const numbers = room.numbers?.length >= size ? room.numbers : new Float32Array(Math.ceil(size * 1.3));
    bytes.set(pixels);
    bytes.set(stain, pixels.length);
    bytes.set(browned, pixels.length + stain.length);
    numbers.set(plume);
    let o = plume.length;
    for (const { pos, char, solid, heat, from, to } of sheets.values()) {
      numbers.set(pos.subarray(from * 4, to * 4), o);
      o += (to - from) * 4;
      for (const list of [char, solid, heat]) { numbers.set(list.subarray(from, to), o); o += to - from; }
    }
    const { lit, hot, flaming, glowing, crumbling, blocks, embers } = field;
    return { bytes, numbers, ranges, lit, hot, flaming, glowing, crumbling, blocks, embers, spots: field.smoking(), sounds: field.sounds.splice(0) };
  }
}

/** Copy a result into what the page keeps. views: its sheets by number, 0 for the print. */
export function learn(result, field, views) {
  const { bytes, numbers, ranges, lit, hot, flaming, glowing, crumbling, blocks, embers, spots, sounds } = result;
  Object.assign(field, { lit, hot, flaming, glowing, crumbling, blocks, embers, spots, sounds });
  field.pixels.set(bytes.subarray(0, field.pixels.length));
  const at = field.pixels.length + field.stain.length;
  field.stain.set(bytes.subarray(field.pixels.length, at));
  field.browned.set(bytes.subarray(at));
  field.plume.set(numbers.subarray(0, field.plume.length));
  let o = field.plume.length;
  for (const [id, from, to] of ranges) {
    const { pos, char, solid, heat } = views.get(id);
    pos.set(numbers.subarray(o, o += (to - from) * 4), from * 4);
    for (const list of [char, solid, heat]) list.set(numbers.subarray(o, o += to - from), from);
  }
}

/** Runs simulations one at a time, on another core where the browser allows it. */
export function createRunner() {
  let worker = null, print = 0, setup = null;
  let prepared = 0;    // the print the other core has ready
  let here = null;     // the simulation, if it runs on this core
  let busy = false, result = null, room;
  const start = () => {
    worker = new Worker(new URL('./simulation-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (data.print !== print) return; // left over from an earlier print
      if (data.ready) { prepared = print; return; }
      busy = false;
      result = data.result;
      result.beside = result.took;
    };
    worker.onerror = (e) => { console.error('The simulation stopped:', e.message); worker = null; prepared = 0; };
  };
  if (globalThis.Worker) start();

  return {
    /** Get ready to burn a fresh print. */
    prepare(halfX, halfY) {
      const seed = () => 1 + Math.floor(Math.random() * 1e4);
      print++;
      setup = { halfX, halfY, sheetSeed: seed(), fieldSeed: seed() };
      here = result = null;
      busy = false;
      room = undefined;
      worker?.postMessage({ print, setup });
    },
    /** Is the last step finished? */
    get ready() { return !busy; },
    /** The result of the last step, once. */
    take() {
      const latest = result;
      result = null;
      if (latest) room = { bytes: latest.bytes, numbers: latest.numbers };
      return latest;
    },
    /** Ask for the next step. Copy what take() returned first, as its arrays are used again. */
    ask(step) {
      if (!here && prepared === print) {
        busy = true;
        worker.postMessage({ print, step, room }, room ? [room.bytes.buffer, room.numbers.buffer] : []);
        room = undefined;
      } else {
        here ??= new Simulation(setup);
        result = here.step(step, room);
      }
    },
    /** For checks: the simulation, if it runs on this core. */
    get here() { return here; },
  };
}
