// Plays the sound of the fire, on the audio thread. Every sound in it is a real one, cut from a
// recording of a fire by tools/make_sounds.py:
//
//   crackles  a hundred or so, each on its own. When something cracks, snaps, tears or sparks in
//             the simulation, one of them is played where it happened: a small one for a small
//             event and a big one for a big one, each time at a slightly different pitch, so
//             that no two are heard alike.
//   flames    their low rumble, going round and round. How loud it is follows the flames
//             measured in the simulation: it rises as they leap, and sinks as they die.
//
// sound.js sends the recordings once, and then a note for every step of the fire.
//
// This file has to stand alone, as some browsers load nothing else onto the audio thread.

/** A note is HEAD numbers, then EACH numbers for every sound in the step:
 *  0 seconds the step took      1 flames, in cm^3 of the brightest flame, or -1 if unknown
 *  2 paper burning, cm^2/s      3 where the fire is, from -1 (left) to 1 (right)
 *  4 how wide it is, the same way
 *  5 how near it is: 1 with the whole print in view, more when closer
 *  then for each sound: its kind, its size, where it is and how near. */
export const HEAD = 6, EACH = 4;

// The kinds of sound, as burn.js numbers them.
const TICK = 1, CRACK = 2, CREEP = 3, SNAP = 4, RIP = 5, CRINKLE = 6, PIECE = 7, CRUMB = 8, SPARK = 9;

// For each kind: the chance that it is heard at all, which crackles suit it (from 0, the smallest
// in the recording, to 1, the largest), how loud it usually is and how much that varies, and how
// far its pitch may be moved. A real fire is sparing with its crackles: most of what breaks in
// it is too small to hear, and played all the same it would patter like rain.
const HEARD = {
  [TICK]: { chance: 0.03, from: 0, to: 0.45, loud: 0.013, varies: 0.7, low: 1.05, high: 1.6 },
  [CREEP]: { chance: 0.1, from: 0, to: 0.55, loud: 0.016, varies: 0.7, low: 1.0, high: 1.5 },
  [SNAP]: { chance: 0.1, from: 0.15, to: 0.8, loud: 0.026, varies: 0.7, low: 0.9, high: 1.4 },
  [CRINKLE]: { chance: 0.25, from: 0.15, to: 0.7, loud: 0.028, varies: 0.6, low: 0.75, high: 1.1 },
  [CRACK]: { chance: 1, from: 0.35, to: 0.92, loud: 0.06, varies: 0.6, low: 0.9, high: 1.3 },
  [CRUMB]: { chance: 0.12, from: 0, to: 0.4, loud: 0.016, varies: 0.6, low: 1.0, high: 1.5 },
  [PIECE]: { chance: 1, from: 0.5, to: 0.97, loud: 0.085, varies: 0.5, low: 0.85, high: 1.15 },
  [SPARK]: { chance: 1, from: 0.75, to: 1, loud: 0.17, varies: 0.6, low: 0.8, high: 1.05 },
};

const VOICES = 32;   // crackles that can sound at once
const WAITING = 128; // crackles that can be waiting for their moment
const QUIET = 0.12;  // s without a note before the fire is taken to have stopped, where notes come quickly
const FLAME = 0.021; // loudness of the rumble, for 1 cm^3 of flame
const CROWD = 12;    // small crackles a second at which they start to count as one sound, and each gets quieter

const clamp = (x, least, most) => (x < least ? least : x > most ? most : x);

/** A recording as tools/make_sounds.py writes it: { rate, sound, marks }, with `marks` where each
 *  part of it starts. bytes: a WAV file with one channel of 16-bit samples. */
export function unpack(bytes) {
  const view = new DataView(bytes), found = { rate: 44100, sound: new Float32Array(0), marks: [] };
  for (let at = 12; at + 8 <= view.byteLength;) {
    const name = String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
    const size = view.getUint32(at + 4, true), body = at + 8;
    if (name === 'fmt ') found.rate = view.getUint32(body + 4, true);
    else if (name === 'data') {
      found.sound = new Float32Array(size >> 1);
      for (let i = 0; i < found.sound.length; i++) found.sound[i] = view.getInt16(body + i * 2, true) / 32768;
    } else if (name === 'cue ') {
      for (let i = 0, count = view.getUint32(body, true); i < count; i++) found.marks.push(view.getUint32(body + 4 + i * 24 + 20, true));
    }
    at = body + size + (size & 1);
  }
  return found;
}

/** The sound at a place between samples, on the smooth curve through the four around it. */
function between(sound, at) {
  const i = Math.floor(at), t = at - i;
  const a = sound[i - 1], b = sound[i], c = sound[i + 1], d = sound[i + 2];
  return b + 0.5 * t * (c - a + t * (2 * a - 5 * b + 4 * c - d + t * (3 * (b - c) + d - a)));
}

export class Player {
  constructor(rate, seed = 0x2f6e2b1) {
    this.rate = rate;
    this.seed = seed | 0 || 1;
    this.silence = 1e9;   // s since the last note
    this.pace = 1 / 60;   // s between notes, lately
    this.asleep = true;
    this.crackles = null; // { sound, step, start, length, peak } once the recordings are here
    this.flames = null;   // { sound, length, step }

    // The fire as last told, and as it sounds now. Each `now` follows its goal smoothly.
    this.amount = 0; this.mean = 0; // the flames, quick and slow
    this.goal = { flame: 0, rush: 0, pan: 0, wide: 0.2, near: 1 };
    this.now = { ...this.goal };
    this.round = new Float64Array(3); // where in the rumble each of its three readers is
    this.soft = new Float64Array(2);
    this.crowd = 0;                   // small crackles a second, lately
    this.last = -1;                   // the crackle played last, so as not to play it twice running

    this.voice = {
      at: new Float64Array(VOICES), end: new Float64Array(VOICES), step: new Float64Array(VOICES),
      gainL: new Float32Array(VOICES), gainR: new Float32Array(VOICES), wait: new Int32Array(VOICES), on: new Uint8Array(VOICES),
    };
    this.queue = { at: new Float64Array(WAITING), kind: new Uint8Array(WAITING), size: new Float32Array(WAITING), pan: new Float32Array(WAITING), near: new Float32Array(WAITING), count: 0 };
  }

  /** Take the recordings: two WAV files, as tools/make_sounds.py writes them. */
  load(crackles, flames) {
    const { rate, sound, marks } = unpack(crackles);
    const padded = new Float32Array(sound.length + 4); // so that the curve through the last samples has somewhere to go
    padded.set(sound, 1);
    const start = Float64Array.from(marks, (at) => at + 1);
    const length = Float64Array.from(marks, (at, i) => (marks[i + 1] ?? sound.length) - at);
    const peak = Float32Array.from(marks, (at, i) => {
      let most = 1e-4;
      for (let k = at; k < at + length[i]; k++) most = Math.max(most, Math.abs(sound[k]));
      return most;
    });
    this.crackles = { sound: padded, step: rate / this.rate, start, length, peak };

    const loop = unpack(flames), n = loop.sound.length;
    const round = new Float32Array(n + 3); // with its end before its start and its start after its end, for the curve
    round[0] = loop.sound[n - 1];
    round.set(loop.sound, 1);
    round[n + 1] = loop.sound[0]; round[n + 2] = loop.sound[1];
    this.flames = { sound: round, length: n, step: loop.rate / this.rate };
    this.round[0] = 0; this.round[1] = n * 0.41; this.round[2] = n * 0.73;
  }

  /** A number from 0 up to 1. */
  random() {
    let s = this.seed;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    this.seed = s;
    return (s >>> 0) / 4294967296;
  }

  /** A random factor, mostly near 1, now and then up to a few times that. spread: how far it strays. */
  uneven(spread) {
    const u = Math.max(1e-9, this.random()), w = this.random();
    return Math.min(3.5, Math.exp(spread * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * w)));
  }

  /** One step of the fire: see the top of the file. */
  note(n) {
    const dt = clamp(n[0], 1 / 240, 0.05);
    const flames = n[1] >= 0 ? n[1] : 1.6 * n[2]; // unmeasured, there is about this much for the paper burning
    if (this.silence > 1.5) this.amount = this.mean = flames; // a fresh start, not a leap
    else this.pace += (this.silence - this.pace) * 0.2;
    this.silence = 0;
    this.asleep = false;

    // How loud the rumble is goes with how much flame there is, and a little with whether the
    // flames are leaping or sinking back. Only a little: a sudden swell of it sounds like breath.
    this.amount += (flames - this.amount) * (1 - Math.exp(-dt / 0.12));
    this.mean += (flames - this.mean) * (1 - Math.exp(-dt / 0.6));
    const swell = clamp(1 + 0.5 * (this.amount - this.mean) / (this.mean + 1.5), 0.7, 1.6);
    const goal = this.goal;
    goal.flame = FLAME * this.mean ** 0.6 * swell;
    goal.rush = clamp(this.mean / 45, 0, 1) * swell; // a big fire is brighter as well as louder
    goal.pan = clamp(n[3], -1, 1);
    goal.wide = clamp(n[4], 0, 1);
    goal.near = n[5];

    // Its sounds happened some time in the step, not all at once at its end.
    const spread = clamp(n[0], 0.004, 0.04) * this.rate;
    for (let o = HEAD; o + EACH <= n.length; o += EACH) this.heard(n[o], n[o + 1], n[o + 2], n[o + 3], this.random() * spread);
  }

  /** One thing that happened in the fire, `at` samples from now. */
  heard(kind, size, pan, near, at) {
    if (kind === RIP) { kind = PIECE; size *= size * 0.4; } // links torn through, to the piece they would have held
    const how = HEARD[kind];
    if (!how || this.random() >= how.chance) return;
    // How much louder or quieter than usual for its kind, by how big it was.
    let big = 1;
    if (kind === CRACK) big = clamp(size, 0.3, 1.5) ** 0.7;                   // cm of crack
    else if (kind === SNAP) big = 0.7 + 1.5 * clamp(size - 1.35, 0, 1);       // how far it was stretched
    else if (kind === CRINKLE) big = clamp(Math.sqrt(size / 0.005), 0.5, 1.6); // cm the paper moved
    else if (kind === PIECE) big = clamp((size / 40) ** 0.25, 0.6, 1.5);      // particles
    this.wait(at, kind, big, pan, near);
    if (kind !== PIECE) return;
    // A piece tears off along a line, which goes bit by bit, quickest at first.
    const more = Math.min(4, Math.round(Math.sqrt(size) / 4 + this.random()));
    const long = (0.03 + 0.012 * Math.sqrt(size)) * this.rate;
    for (let i = 1; i <= more; i++) this.wait(at + long * ((i - this.random() * 0.6) / more) ** 1.5, CREEP, 1.5, pan + 0.1 * (this.random() - 0.5), near);
  }

  wait(at, kind, size, pan, near) {
    const q = this.queue;
    if (q.count >= WAITING) return;
    const i = q.count++;
    q.at[i] = at; q.kind[i] = kind; q.size[i] = size; q.pan[i] = pan; q.near[i] = near;
  }

  /** Start one crackle, `wait` samples into the block being made. big: how loud for its kind. */
  strike(kind, big, pan, near, wait) {
    const v = this.voice, bank = this.crackles, how = HEARD[kind];
    let i = 0, least = Infinity;
    for (let j = 0; j < VOICES; j++) { // a free one, or else the one nearest its end
      if (!v.on[j]) { i = j; break; }
      if (v.end[j] - v.at[j] < least) { least = v.end[j] - v.at[j]; i = j; }
    }
    let loud = how.loud * big * this.uneven(how.varies);
    // What is loud broke more, so it gets one of the larger crackles, played lower.
    const rank = clamp(how.from + (how.to - how.from) * (0.6 * this.random() + 0.4 * clamp(Math.log2(loud / how.loud) / 3 + 0.5, 0, 1)), 0, 0.9999);
    let grain = Math.floor(rank * bank.start.length);
    if (grain === this.last) grain = grain ? grain - 1 : 1;
    this.last = grain;
    const pitch = how.low * (how.high / how.low) ** this.random() * clamp(loud / how.loud, 0.5, 2) ** -0.12;
    // When the paper falls apart all at once, what is heard of its crumbs is one crunch and not a
    // thousand ticks. Anything larger is still heard for itself.
    loud *= near;
    if (kind === TICK || kind === CREEP || kind === CRUMB) {
      loud /= Math.sqrt(1 + this.crowd / CROWD);
      this.crowd += 1 / 0.15;
    }
    const gain = loud / bank.peak[grain], angle = (clamp(pan, -1, 1) + 1) * Math.PI / 4;
    v.at[i] = bank.start[grain];
    v.end[i] = bank.start[grain] + bank.length[grain] - 1;
    v.step[i] = bank.step * pitch;
    v.gainL[i] = gain * Math.cos(angle) * Math.SQRT2;
    v.gainR[i] = gain * Math.sin(angle) * Math.SQRT2;
    v.wait[i] = wait;
    v.on[i] = 1;
  }

  /** Fill both ears with the next stretch of sound. */
  render(left, right) {
    const n = left.length, rate = this.rate, { crackles, flames } = this;
    if (this.asleep || !crackles) { left.fill(0); right.fill(0); return; }
    const goal = this.goal, now = this.now;
    this.silence += n / rate;
    // A slow computer sends its notes far apart, so wait a few times as long as they have been taking.
    if (this.silence > Math.max(QUIET, Math.min(1, 3 * this.pace))) goal.flame = 0;

    // ---- The rumble of the flames ----
    // Three readers go round the recording at once, each at its own place and speed, so that it
    // never comes round the same way twice. Two are at its own pitch, one more for each ear. The
    // third reads it faster, which makes it higher: the rush of a big fire.
    const slowly = 1 - Math.exp(-n / rate / 0.12);
    const flame0 = now.flame, rush0 = now.rush;
    now.flame += (goal.flame - now.flame) * (1 - Math.exp(-n / rate / 0.05));
    now.rush += (goal.rush - now.rush) * slowly;
    now.pan += (goal.pan - now.pan) * slowly; now.wide += (goal.wide - now.wide) * slowly; now.near += (goal.near - now.near) * slowly;
    const near = now.near, lean = now.pan * 0.5, mix = 0.25 + 0.5 * (1 - clamp(now.wide * 3, 0, 1)); // a narrow fire sounds the same in both ears
    const earL = (1 - lean) * near ** 0.7, earR = (1 + lean) * near ** 0.7;
    const { sound: loop, length: lap, step } = flames, round = this.round, soft = this.soft;
    const smooth = 1 - Math.exp(-2 * Math.PI * 1500 / rate); // takes off the edge that reading between samples leaves
    for (let i = 0; i < n; i++) {
      const t = i / n, flame = flame0 + (now.flame - flame0) * t, rush = (rush0 + (now.rush - rush0) * t) * 0.45;
      const a = between(loop, round[0] + 1), b = between(loop, round[1] + 1), c = between(loop, round[2] + 1) * rush;
      if ((round[0] += step) >= lap) round[0] -= lap;
      if ((round[1] += step * 0.917) >= lap) round[1] -= lap;
      if ((round[2] += step * 2.3) >= lap) round[2] -= lap;
      soft[0] += (flame * (a + mix * b + c) - soft[0]) * smooth;
      soft[1] += (flame * (b + mix * a + c) - soft[1]) * smooth;
      left[i] = soft[0] * earL;
      right[i] = soft[1] * earR;
    }

    // ---- Crackles whose moment has come ----
    const q = this.queue;
    this.crowd *= Math.exp(-n / rate / 0.15);
    for (let i = 0; i < q.count;) {
      if (q.at[i] < n) {
        this.strike(q.kind[i], q.size[i], q.pan[i], q.near[i], Math.max(0, Math.floor(q.at[i])));
        const last = --q.count;
        q.at[i] = q.at[last]; q.kind[i] = q.kind[last]; q.size[i] = q.size[last]; q.pan[i] = q.pan[last]; q.near[i] = q.near[last];
      } else q.at[i++] -= n;
    }
    const v = this.voice, recorded = crackles.sound;
    let busy = false;
    for (let j = 0; j < VOICES; j++) {
      if (!v.on[j]) continue;
      busy = true;
      const from = v.wait[j];
      v.wait[j] = Math.max(0, from - n);
      if (from >= n) continue;
      const end = v.end[j], by = v.step[j], gainL = v.gainL[j], gainR = v.gainR[j];
      let at = v.at[j];
      for (let i = from; i < n && at < end; i++, at += by) {
        const out = between(recorded, at);
        left[i] += out * gainL; right[i] += out * gainR;
      }
      v.at[j] = at;
      if (at >= end) v.on[j] = 0;
    }

    // Never louder than the speakers can go: the loudest pops are rounded off.
    for (let i = 0; i < n; i++) {
      const l = left[i], r = right[i];
      if (l > 0.7 || l < -0.7) left[i] = Math.sign(l) * (0.7 + 0.28 * Math.tanh((Math.abs(l) - 0.7) / 0.28));
      if (r > 0.7 || r < -0.7) right[i] = Math.sign(r) * (0.7 + 0.28 * Math.tanh((Math.abs(r) - 0.7) / 0.28));
    }

    // Once the fire has stopped and its last crackle has gone, do nothing until the next note.
    if (this.silence > 1 && now.flame < 1e-6 && !busy && q.count === 0) {
      this.asleep = true;
      soft.fill(0);
    }
  }
}

if (globalThis.AudioWorkletProcessor) {
  registerProcessor('fire', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.player = new Player(sampleRate, (Math.random() * 0x7fffffff) | 1);
      this.port.onmessage = ({ data }) => (data instanceof Float32Array ? this.player.note(data) : this.player.load(data.crackles, data.flames));
    }

    process(inputs, [out]) {
      this.player.render(out[0], out[1] ?? out[0]);
      return true;
    }
  });
}
