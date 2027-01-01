// Makes the sound of burning paper, on the audio thread. sound.js sends a note for every step of
// the fire, and this turns it into what a microphone by the camera would pick up:
//
//   the flames   a low flutter and a soft rush of air. Flames make sound when the amount of burning
//                gas changes, so this follows the measured flames: it swells as they leap, and
//                their own flicker is its rhythm.
//   the hiss     of gas leaving the paper where it is burning, louder the faster the fire spreads.
//   the sizzle   a fine, dry crackle from char crumbling at the glowing edge.
//   the crackles one for each crack, snap, tear, buckle and spark in the simulation, where it
//                happened. Each is a short knock on a small resonator: a big event is louder,
//                lower and longer than a small one, as with anything that breaks.
//   the room     a little of all this comes back from the walls.
//
// Nothing is played from a recording, and no two crackles are the same.
//
// This file has to stand alone, as some browsers load nothing else onto the audio thread.

/** A note is HEAD numbers, then EACH numbers for every sound in the step:
 *  0 seconds the step took      1 flames, in cm^3 of the brightest flame, or -1 if unknown
 *  2 paper burning, cm^2/s      3 glowing char, cm^2            4 char crumbling, cm^2/s
 *  5 where the fire is, from -1 (left) to 1 (right)             6 how wide it is, the same way
 *  7 how near it is: 1 with the whole print in view, more when closer
 *  8 is a flame held to the paper (1 or 0)                      9 where that flame is
 *  then for each sound: its kind, its size, where it is and how near. */
export const HEAD = 10, EACH = 4;

// The kinds of sound, as burn.js numbers them.
const TICK = 1, CRACK = 2, CREEP = 3, SNAP = 4, RIP = 5, CRINKLE = 6, PIECE = 7, CRUMB = 8, SPARK = 9, ASH = 10;
const PUFF = 20, TEAR = 21; // made up here: a held flame catching, and the rasp of paper tearing

const VOICES = 56;   // crackles that can sound at once
const WAITING = 384; // crackles that can be waiting for their moment
const QUIET = 0.12;  // s without a note before the fire is taken to have stopped, where notes come quickly
const FLAME = 0.0058; // loudness of the flames, for 1 cm^3 of them
const HISS = 0.0045;  // of the hiss, for 1 cm^2/s
const SIZZLE = 0.009; // of each crumb in the sizzle
const CROWD = 45;     // crumbs a second at which they start to count as one sound, and each gets quieter
const ROOM = 0.19;    // how much of everything the room gives back
const LOUD = 1.5;     // of it all, as it leaves
const LINES = [337, 419, 509, 613, 743, 887, 1049, 1201]; // samples at 48 kHz, for the room's echoes
const SMEARS = [113, 173, 241];
const ECHO = 0.3;     // s for the room to fall silent

const clamp = (x, least, most) => (x < least ? least : x > most ? most : x);

/** Set a filter that gives the low, the band and the high part of a signal at once (Zavalishin's
 *  SVF). It stays stable right up to half the sample rate, which a crackle's resonator needs.
 *  c: where to put its five numbers. */
function tune(c, rate, hertz, q) {
  const g = Math.tan(Math.PI * Math.min(hertz, rate * 0.45) / rate), k = 1 / q;
  c[0] = 1 / (1 + g * (g + k)); c[1] = g * c[0]; c[2] = g * c[1]; c[3] = k; c[4] = g;
  return c;
}

export class Synth {
  constructor(rate, seed = 0x2f6e2b1) {
    this.rate = rate;
    this.seed = seed | 0 || 1;
    this.silence = 1e9;   // s since the last note
    this.pace = 1 / 60;   // s between notes, lately
    this.asleep = true;

    // The fire as last told, and as it sounds now. Each `now` follows its goal smoothly.
    this.amount = 0; this.mean = 0;           // the flames, quick and slow
    this.burning = 0;                         // paper burning, slow
    this.goal = { flame: 0, hiss: 0, sizzle: 0, pan: 0, wide: 0.2, near: 1, jet: 0, jetPan: 0, low: 180 };
    this.now = { ...this.goal };
    this.jetWas = 0;
    this.crowd = 0;     // crumbs a second, lately

    // Filters for the steady sounds, with the state of each for both ears.
    this.roar = new Float64Array(4);  // the flames: left, right, the part too low to hear, and the low part of what differs between the ears
    this.air = new Float64Array(4); this.fry = new Float64Array(4); this.gas = new Float64Array(2);
    this.top = new Float64Array(2);   // the very highest notes, which air and a microphone lose
    this.gust = new Float64Array(5);  // slow random swells, for the flutter no measurement is quick enough to catch
    this.tuned = Array.from({ length: 7 }, () => new Float64Array(5));

    // Crackles.
    const v = () => new Float32Array(VOICES), d = () => new Float64Array(VOICES);
    this.voice = {
      left: new Int32Array(VOICES), wait: new Int32Array(VOICES),
      knock: v(), noise: v(), fade: v(), dry: v(), ring: v(), body: v(), gainL: v(), gainR: v(),
      a1: v(), a2: v(), a3: v(), s1: d(), s2: d(),
      b1: v(), b2: v(), b3: v(), t1: d(), t2: d(),
    };
    this.queue = { at: new Float64Array(WAITING), kind: new Uint8Array(WAITING), size: new Float32Array(WAITING), pan: new Float32Array(WAITING), near: new Float32Array(WAITING), count: 0 };

    // The room: eight echoes of different lengths that feed each other, after a little smearing.
    const scale = rate / 48000;
    this.lines = LINES.map((length) => new Float32Array(Math.ceil(length * scale)));
    this.lineAt = new Int32Array(8);
    this.damp = new Float64Array(8);
    this.mixed = new Float64Array(8);
    this.smear = SMEARS.map((length) => new Float32Array(Math.ceil(length * scale)));
    this.smearAt = new Int32Array(3);
    this.send = new Float32Array(128);
    this.ringing = 0;
    this.keep = Float64Array.from(this.lines, (line) => 10 ** (-3 * line.length / rate / ECHO)); // a longer echo comes round less often, so it loses more each time
  }

  /** A number from 0 up to 1. */
  random() {
    let s = this.seed;
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
    this.seed = s;
    return (s >>> 0) / 4294967296;
  }

  /** A number between a and b, as likely to be in one octave as in another. */
  between(a, b) { return a * (b / a) ** this.random(); }

  /** A random factor, mostly near 1, now and then up to a few times that. spread: how far it strays. */
  uneven(spread) {
    const u = Math.max(1e-9, this.random()), w = this.random();
    return Math.min(3.5, Math.exp(spread * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * w)));
  }

  /** One step of the fire: see the top of the file. */
  note(n) {
    const dt = clamp(n[0], 1 / 240, 0.05);
    const flames = n[1] >= 0 ? n[1] : 1.6 * n[2]; // unmeasured, there is about this much for the paper burning
    if (this.silence > 1.5) { this.amount = this.mean = flames; this.burning = n[2]; } // a fresh start, not a leap
    else this.pace += (this.silence - this.pace) * 0.2;
    this.silence = 0;
    this.asleep = false;

    // How loud the flames are goes with how much flame there is. How they sound from one moment
    // to the next goes with how that is changing: a flame that leaps roars, one that sinks back hushes.
    const before = this.amount;
    this.amount += (flames - this.amount) * (1 - Math.exp(-dt / 0.02));
    this.mean += (flames - this.mean) * (1 - Math.exp(-dt / 0.45));
    const steady = this.mean + 1.5;
    const off = (this.amount - this.mean) / steady, leap = Math.max(0, this.amount - before) / dt / steady;
    const swell = clamp(1 + 1.25 * off + 0.11 * leap, 0.3, 4.5);
    const goal = this.goal;
    goal.flame = FLAME * this.mean ** 0.6 * swell;
    // Flame noise is strongest in the bass and falls away evenly above a corner. A big fire is
    // deeper, and leaping flames rush as well as rumble.
    goal.low = clamp(135 * (steady / 20) ** -0.16, 85, 220) * clamp(0.75 + 0.3 * swell, 0.8, 1.8);

    const grows = Math.max(0, n[2] - this.burning) / dt / (this.burning + 2);
    this.burning += (n[2] - this.burning) * (1 - Math.exp(-dt / 0.3));
    goal.hiss = HISS * n[2] ** 0.6 * (1 + clamp(0.5 * grows, 0, 1.5));
    goal.sizzle = 46 * n[4] + 5 * n[3]; // crumbs a second
    goal.pan = clamp(n[5], -1, 1);
    goal.wide = clamp(n[6], 0, 1);
    goal.near = n[7];
    goal.jet = n[8];
    goal.jetPan = clamp(n[9], -1, 1);
    if (n[8] && !this.jetWas) this.wait(0, PUFF, 1, n[9], n[7]);
    this.jetWas = n[8];

    // Its sounds happened some time in the step, not all at once at its end.
    const spread = clamp(n[0], 0.004, 0.04) * this.rate;
    for (let o = HEAD; o + EACH <= n.length; o += EACH) this.heard(n[o], n[o + 1], n[o + 2], n[o + 3], this.random() * spread);
  }

  /** One thing that happened in the fire, `at` samples from now. Most are more than one sound. */
  heard(kind, size, pan, near, at) {
    const ms = this.rate / 1000;
    if (kind === PIECE || kind === RIP) {
      // A piece tears off along a line, which goes bit by bit, quickest at first.
      const links = kind === RIP ? size : Math.sqrt(size) * 1.6;
      const count = Math.min(26, Math.round(3 + links * 0.9)), long = (35 + 9 * links) * ms;
      this.wait(at, CRACK, clamp(links * 0.12, 0.6, 3), pan, near);
      for (let i = 1; i < count; i++) {
        const when = long * ((i + this.random() * 0.8) / count) ** 1.5;
        this.wait(at + when, CREEP, 0.05 * (1 + links * 0.12) * (0.5 + this.random()), pan + 0.1 * (this.random() - 0.5), near);
      }
      this.wait(at, TEAR, Math.min(14, links), pan, near);
    } else if (kind === CRUMB) {
      const count = Math.min(10, 2 + Math.round(Math.sqrt(size)));
      for (let i = 0; i < count; i++) this.wait(at + (4 + 60 * this.random() ** 1.5) * ms, TICK, 0.07, pan + 0.05 * (this.random() - 0.5), near);
    } else {
      this.wait(at, kind, size, pan, near);
      if (kind === CRACK) this.after(at, 0.6, CREEP, 3, 160, size * 0.09, pan, near);
      else if (kind === SNAP) this.after(at, 0.45, CREEP, 3, 120, size * 0.06, pan, near);
      else if (kind === CRINKLE) this.after(at, 0.4, CRINKLE, 6, 70, size * 0.6, pan, near);
      else if (kind === SPARK) this.after(at, 0.3, TICK, 2, 40, 0.06, pan, near);
    }
  }

  /** Things rarely break once. After a crack come a few lesser ones, soon and then less soon:
   *  each with this chance of another, from `least` to `most` ms later. */
  after(at, chance, kind, least, most, size, pan, near) {
    for (let more = 0; more < 6 && this.random() < chance; more++) {
      this.wait(at + this.between(least, most) * this.rate / 1000, kind, size * (0.4 + 0.6 * this.random()), pan + 0.06 * (this.random() - 0.5), near);
    }
  }

  wait(at, kind, size, pan, near) {
    const q = this.queue;
    if (q.count >= WAITING) return;
    const i = q.count++;
    q.at[i] = at; q.kind[i] = kind; q.size[i] = size; q.pan[i] = pan; q.near[i] = near;
  }

  /** Start one crackle, `wait` samples into the block being made. */
  strike(kind, size, pan, near, wait) {
    const v = this.voice, rate = this.rate;
    let i = 0, least = Infinity;
    for (let j = 0; j < VOICES; j++) { // a free one, or else the one nearest its end
      if (v.left[j] <= 0) { i = j; break; }
      if (v.left[j] < least) { least = v.left[j]; i = j; }
    }
    // loud: how hard the knock is. pitch and q: the resonator it rings. rasp: seconds of noise in
    // the knock, and dry: how much of the knock is heard as it is. deep: a lower resonator for the
    // body of a pop, and thud: how loud that is.
    let loud, pitch, q, rasp, dry = 0.5, deep = 0, deepQ = 3, thud = 0, grit = 0.5;
    switch (kind) {
      case TICK: loud = 0.012 * Math.sqrt(size / 0.03) * this.uneven(0.9); pitch = this.between(4200, 11500); q = this.between(1.2, 7); rasp = this.between(0.00012, 0.0005); break;
      case ASH: loud = 0.007 * this.uneven(0.6); pitch = this.between(6000, 13000); q = this.between(1, 4); rasp = this.between(0.0001, 0.0003); break;
      case CREEP: loud = 0.02 * Math.sqrt(size / 0.032) * this.uneven(0.8); pitch = this.between(3200, 9000); q = this.between(1.5, 8); rasp = this.between(0.00015, 0.0006); break;
      case CRACK: loud = 0.045 * size ** 0.7 * this.uneven(0.7); pitch = this.between(2400, 7000); q = this.between(1.8, 9); rasp = this.between(0.0003, 0.0011); dry = 0.8;
        deep = this.between(700, 1700); thud = 0.25; break;
      case SNAP: loud = 0.03 * (0.6 + 2 * Math.min(2, size - 1.35)) * this.uneven(0.8); pitch = this.between(2000, 6000); q = this.between(2, 8); rasp = this.between(0.0003, 0.0012); dry = 0.75;
        deep = this.between(550, 1400); thud = 0.3; break;
      case CRINKLE: loud = 0.032 * clamp(Math.sqrt(size / 0.004), 0.3, 2) * this.uneven(0.7); pitch = this.between(1100, 4000); q = this.between(1.5, 5); rasp = this.between(0.0006, 0.0022);
        dry = 0.35; grit = 0.9; break;
      case SPARK: loud = 0.055 * this.uneven(0.7); pitch = this.between(2500, 6000); q = this.between(1.2, 3); rasp = this.between(0.0004, 0.0013);
        deep = this.between(380, 1100); deepQ = this.between(3, 7); thud = 1; break;
      case TEAR: loud = 0.02 * (1 + size * 0.05) * this.uneven(0.3); pitch = this.between(2200, 4200); q = 0.8; rasp = (0.012 + 0.003 * size) * (0.7 + 0.6 * this.random());
        dry = 0.15; grit = 1; break;
      default: // PUFF: gas catching, a soft breath with no edge to it
        loud = 0.0045 * this.uneven(0.25); pitch = this.between(500, 800); q = 0.7; rasp = this.between(0.035, 0.06); dry = 0; grit = 1;
        deep = this.between(150, 230); deepQ = 1.2; thud = 2.2; break;
    }
    // What is loud broke more, and what broke more is larger: lower, and longer to die away.
    const big = clamp(loud / 0.03, 0.25, 6);
    if (kind !== PUFF && kind !== TEAR) { pitch *= big ** -0.15; rasp *= big ** 0.3; deep *= big ** -0.2; }
    if (kind === CRACK || kind === SNAP) thud *= clamp(big - 0.8, 0, 1.5); // only a hard crack has any body to it
    // When the paper falls apart all at once, what is heard of its crumbs is one crunch and not a
    // thousand ticks. Anything larger is still heard for itself.
    loud *= near;
    if (kind === TICK || kind === CREEP || kind === ASH) {
      loud /= Math.sqrt(1 + this.crowd / CROWD);
      this.crowd += 1 / 0.15;
    }
    const c = tune(this.tuned[5], rate, pitch, q), b = tune(this.tuned[6], rate, deep || 500, deepQ);
    v.a1[i] = c[0]; v.a2[i] = c[1]; v.a3[i] = c[2];
    v.b1[i] = b[0]; v.b2[i] = b[1]; v.b3[i] = b[2];
    v.s1[i] = v.s2[i] = v.t1[i] = v.t2[i] = 0;
    v.knock[i] = (kind === PUFF || kind === TEAR ? 0 : 1) * (this.random() < 0.5 ? -1 : 1);
    v.noise[i] = grit * Math.sqrt(4 * Math.PI * pitch / (q * rate)); // noise builds up in a resonator, most in a low and narrow one
    v.fade[i] = Math.exp(-1 / (rasp * rate));
    v.dry[i] = dry;
    v.ring[i] = 1 / (2 * c[4]);              // so that the ring is as loud whatever its pitch
    v.body[i] = thud ? thud / (2 * b[4]) : 0;
    const angle = (clamp(pan, -1, 1) + 1) * Math.PI / 4;
    v.gainL[i] = loud * Math.cos(angle) * Math.SQRT2;
    v.gainR[i] = loud * Math.sin(angle) * Math.SQRT2;
    // Long enough for the slowest part to fade to nothing.
    const ringing = Math.max(q / (Math.PI * pitch), thud ? deepQ / (Math.PI * deep) : 0, rasp);
    v.left[i] = Math.ceil(ringing * 9 * rate) + 8;
    v.wait[i] = wait;
  }

  /** Fill both ears with the next stretch of sound. */
  render(left, right) {
    const n = left.length, rate = this.rate;
    if (this.asleep) { left.fill(0); right.fill(0); return; }
    const goal = this.goal, now = this.now;
    this.silence += n / rate;
    // A slow computer sends its notes far apart, so wait a few times as long as they have been taking.
    if (this.silence > Math.max(QUIET, Math.min(1, 3 * this.pace))) { goal.flame = goal.hiss = goal.sizzle = goal.jet = 0; this.jetWas = 0; }
    if (this.send.length !== n) this.send = new Float32Array(n);
    const send = this.send;

    // ---- The steady sounds ----
    const follow = 1 - Math.exp(-n / rate / 0.015), slowly = 1 - Math.exp(-n / rate / 0.12);
    const flame0 = now.flame, hiss0 = now.hiss, jet0 = now.jet;
    now.flame += (goal.flame - now.flame) * follow;
    now.hiss += (goal.hiss - now.hiss) * slowly;
    now.sizzle += (goal.sizzle - now.sizzle) * slowly;
    now.low += (goal.low - now.low) * slowly;
    now.jet += (goal.jet - now.jet) * (1 - Math.exp(-n / rate / (goal.jet ? 0.012 : 0.03)));
    now.pan += (goal.pan - now.pan) * slowly; now.wide += (goal.wide - now.wide) * slowly;
    now.near += (goal.near - now.near) * slowly; now.jetPan += (goal.jetPan - now.jetPan) * slowly;

    // Gusts: slow noise in two bands, a new value for each block, joined by straight lines.
    const gust = this.gust, block = 2 * Math.PI * n / rate, puff = this.random() * 2 - 1;
    gust[0] += (puff - gust[0]) * (1 - Math.exp(-15 * block));
    gust[1] += (puff - gust[1]) * (1 - Math.exp(-4.5 * block));
    gust[2] += (puff - gust[2]) * (1 - Math.exp(-1.2 * block));
    const flutter0 = gust[3], breath0 = gust[4], wild = 1.5 + 2.1 * clamp(this.mean / 25, 0, 1); // small flames are steadier
    gust[3] = clamp(1 + wild * (gust[0] - gust[1]), 0.25, 2.2);     // 4 to 15 times a second, as flames flicker
    gust[4] = clamp(1 + 3 * (gust[1] - gust[2]), 0.4, 1.8);         // 1 to 4 times a second

    const near = now.near, tuned = this.tuned;
    const pole = (hertz) => 1 - Math.exp(-2 * Math.PI * hertz / rate);
    const low = pole(now.low), lift = pole(42), apart = pole(260), soft = pole(13500);
    const [ha1, ha2, ha3] = tune(tuned[2], rate, 3600, 0.45);
    const [fa1, fa2, fa3, , fg] = tune(tuned[3], rate, 7400, 0.9);
    const [ja1, ja2, ja3, jk] = tune(tuned[4], rate, 6600, 1.4);
    // The fire sits where it is in the picture, and spreads as wide as it is there.
    const lean = now.pan * 0.5, wide = 0.35 + 0.6 * clamp(now.wide * 3, 0, 1);
    const earL = (1 - lean) * near ** 0.7, earR = (1 + lean) * near ** 0.7;
    const jetL = 1 - now.jetPan * 0.6, jetR = 1 + now.jetPan * 0.6;
    const { roar, air, fry, gas, top } = this;
    const crumbs = now.sizzle / rate * 4294967296, crumb = SIZZLE * near / (2 * fg);
    let s = this.seed;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5; const wl = s * 4.656612873e-10;
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5; const wr = s * 4.656612873e-10;
      const flutter = flutter0 + (gust[3] - flutter0) * t, breath = breath0 + (gust[4] - breath0) * t;
      const flame = (flame0 + (now.flame - flame0) * t) * flutter;
      const hiss = (hiss0 + (now.hiss - hiss0) * t) * breath;

      // The flames: noise that falls away evenly above its corner, less what is too low to hear.
      roar[0] += (wl - roar[0]) * low; roar[1] += (wr - roar[1]) * low;
      const both = (roar[0] + roar[1]) * 0.7;
      roar[2] += (both - roar[2]) * lift;
      // Low sounds reach both ears the same. Higher ones differ, more so from a fire that is wide.
      let one = (roar[0] - roar[1]) * 0.7;
      roar[3] += (one - roar[3]) * apart;
      one = (one - roar[3]) * wide;
      // The hiss: a broad band in the middle of what the ear hears best.
      let v3 = wl - air[1], v1 = ha1 * air[0] + ha2 * v3, v2 = air[1] + ha2 * air[0] + ha3 * v3;
      air[0] = 2 * v1 - air[0]; air[1] = 2 * v2 - air[1];
      let outL = flame * 9 * (both - roar[2] + one) + hiss * v1;
      v3 = wr - air[3]; v1 = ha1 * air[2] + ha2 * v3; v2 = air[3] + ha2 * air[2] + ha3 * v3;
      air[2] = 2 * v1 - air[2]; air[3] = 2 * v2 - air[3];
      let outR = flame * 9 * (both - roar[2] - one) + hiss * v1;

      // Sizzle: crumbs at random moments, each a tick through a small bright resonator.
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
      let hitL = 0, hitR = 0;
      if ((s >>> 0) < crumbs) {
        const hit = crumb * -Math.log(((s >>> 9) & 1023) / 1024 + 1e-3) * (s & 1 ? 1 : -1);
        if (s & 2) hitL = hit; else hitR = hit;
      }
      v3 = hitL - fry[1]; v1 = fa1 * fry[0] + fa2 * v3; v2 = fry[1] + fa2 * fry[0] + fa3 * v3;
      fry[0] = 2 * v1 - fry[0]; fry[1] = 2 * v2 - fry[1];
      outL += v1 + 0.3 * hitL;
      v3 = hitR - fry[3]; v1 = fa1 * fry[2] + fa2 * v3; v2 = fry[3] + fa2 * fry[2] + fa3 * v3;
      fry[2] = 2 * v1 - fry[2]; fry[3] = 2 * v2 - fry[3];
      outR += v1 + 0.3 * hitR;

      left[i] = outL * earL;
      right[i] = outR * earR;
      send[i] = (outL + outR) * 0.2;

      // A held flame: gas hissing from a small jet.
      const jet = jet0 + (now.jet - jet0) * t;
      if (jet > 1e-4) {
        v3 = wl - wr - gas[1]; v1 = ja1 * gas[0] + ja2 * v3; v2 = gas[1] + ja2 * gas[0] + ja3 * v3;
        gas[0] = 2 * v1 - gas[0]; gas[1] = 2 * v2 - gas[1];
        const out = (v1 + 0.25 * (wl - wr - jk * v1 - v2)) * jet * 0.006 * near * (0.85 + 0.15 * breath);
        left[i] += out * jetL; right[i] += out * jetR; send[i] += out * 0.4;
      }
    }

    // ---- Crackles whose moment has come ----
    const q = this.queue;
    this.crowd *= Math.exp(-n / rate / 0.15);
    for (let i = 0; i < q.count;) {
      if (q.at[i] < n) {
        this.seed = s;
        this.strike(q.kind[i], q.size[i], q.pan[i], q.near[i], Math.max(0, Math.floor(q.at[i])));
        s = this.seed;
        const last = --q.count;
        q.at[i] = q.at[last]; q.kind[i] = q.kind[last]; q.size[i] = q.size[last]; q.pan[i] = q.pan[last]; q.near[i] = q.near[last];
      } else q.at[i++] -= n;
    }
    const v = this.voice;
    for (let j = 0; j < VOICES; j++) {
      if (v.left[j] <= 0) continue;
      const from = v.wait[j];
      v.wait[j] = Math.max(0, from - n);
      if (from >= n) continue;
      const a1 = v.a1[j], a2 = v.a2[j], a3 = v.a3[j], b1 = v.b1[j], b2 = v.b2[j], b3 = v.b3[j];
      const fade = v.fade[j], dry = v.dry[j], ring = v.ring[j], body = v.body[j], gainL = v.gainL[j], gainR = v.gainR[j];
      let s1 = v.s1[j], s2 = v.s2[j], t1 = v.t1[j], t2 = v.t2[j], noise = v.noise[j], knock = v.knock[j], togo = v.left[j];
      for (let i = from; i < n && togo > 0; i++, togo--) {
        s ^= s << 13; s ^= s >>> 17; s ^= s << 5;
        const x = knock + noise * s * 4.656612873e-10; // a knock, back and forth, with noise fading after it
        knock = knock > 0.5 || knock < -0.5 ? -0.6 * knock : 0;
        noise *= fade;
        let v3 = x - s2, v1 = a1 * s1 + a2 * v3, v2 = s2 + a2 * s1 + a3 * v3;
        s1 = 2 * v1 - s1; s2 = 2 * v2 - s2;
        let out = v1 * ring + x * dry;
        if (body) {
          v3 = x - t2; v1 = b1 * t1 + b2 * v3; v2 = t2 + b2 * t1 + b3 * v3;
          t1 = 2 * v1 - t1; t2 = 2 * v2 - t2;
          out += v1 * body;
        }
        left[i] += out * gainL; right[i] += out * gainR;
        send[i] += out * (gainL + gainR) * 0.3;
      }
      v.s1[j] = s1; v.s2[j] = s2; v.t1[j] = t1; v.t2[j] = t2; v.noise[j] = noise; v.knock[j] = knock; v.left[j] = togo;
    }
    this.seed = s;

    // ---- The room ----
    const { lines, lineAt, damp, keep, smear, smearAt, mixed } = this;
    const soften = 1 - Math.exp(-2 * Math.PI * 5200 / rate);
    let energy = 0;
    for (let i = 0; i < n; i++) {
      let x = send[i];
      for (let a = 0; a < 3; a++) { // smear each knock into a soft burst
        const line = smear[a], at = smearAt[a], back = line[at], into = x + 0.55 * back;
        line[at] = into;
        smearAt[a] = at + 1 === line.length ? 0 : at + 1;
        x = back - 0.55 * into;
      }
      // What each echo gives back, shared out between all of them (a Hadamard mix).
      const e0 = lines[0][lineAt[0]], e1 = lines[1][lineAt[1]], e2 = lines[2][lineAt[2]], e3 = lines[3][lineAt[3]];
      const e4 = lines[4][lineAt[4]], e5 = lines[5][lineAt[5]], e6 = lines[6][lineAt[6]], e7 = lines[7][lineAt[7]];
      const p0 = e0 + e1, p1 = e0 - e1, p2 = e2 + e3, p3 = e2 - e3, p4 = e4 + e5, p5 = e4 - e5, p6 = e6 + e7, p7 = e6 - e7;
      const r0 = p0 + p2, r1 = p1 + p3, r2 = p0 - p2, r3 = p1 - p3, r4 = p4 + p6, r5 = p5 + p7, r6 = p4 - p6, r7 = p5 - p7;
      mixed[0] = r0 + r4; mixed[1] = r1 + r5; mixed[2] = r2 + r6; mixed[3] = r3 + r7;
      mixed[4] = r0 - r4; mixed[5] = r1 - r5; mixed[6] = r2 - r6; mixed[7] = r3 - r7;
      for (let a = 0; a < 8; a++) {
        damp[a] += (mixed[a] * 0.35355339 * keep[a] - damp[a]) * soften; // walls soak up the high notes first
        lines[a][lineAt[a]] = x + damp[a];
        lineAt[a] = lineAt[a] + 1 === lines[a].length ? 0 : lineAt[a] + 1;
      }
      const wetL = (e0 - e2 + e4 - e6) * ROOM, wetR = (e1 - e3 + e5 - e7) * ROOM;
      energy += wetL * wetL + wetR * wetR;
      // Never louder than the speakers can go: the loudest pops are rounded off.
      top[0] += ((left[i] + wetL) * LOUD - top[0]) * soft; top[1] += ((right[i] + wetR) * LOUD - top[1]) * soft;
      let l = top[0], r = top[1];
      if (l > 0.7 || l < -0.7) l = Math.sign(l) * (0.7 + 0.28 * Math.tanh((Math.abs(l) - 0.7) / 0.28));
      if (r > 0.7 || r < -0.7) r = Math.sign(r) * (0.7 + 0.28 * Math.tanh((Math.abs(r) - 0.7) / 0.28));
      left[i] = l; right[i] = r;
    }
    this.ringing = energy / n;

    // Once the fire has stopped and its last echo has gone, do nothing until the next note.
    if (this.silence > 1 && now.flame < 1e-6 && now.hiss < 1e-6 && now.jet < 1e-5 && this.ringing < 1e-12 && q.count === 0) {
      let busy = false;
      for (let j = 0; j < VOICES; j++) busy ||= v.left[j] > 0;
      if (!busy) {
        this.asleep = true;
        for (const state of [roar, air, fry, gas, top, damp]) state.fill(0);
        for (const line of [...lines, ...smear]) line.fill(0);
      }
    }
  }
}

if (globalThis.AudioWorkletProcessor) {
  registerProcessor('fire', class extends AudioWorkletProcessor {
    constructor() {
      super();
      this.synth = new Synth(sampleRate, (Math.random() * 0x7fffffff) | 1);
      this.port.onmessage = ({ data }) => this.synth.note(data);
    }

    process(inputs, [out]) {
      this.synth.render(out[0], out[1] ?? out[0]);
      return true;
    }
  });
}
