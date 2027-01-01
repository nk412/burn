// How fire spreads across the sheet. A grid of 0.4 mm cells holds, for each cell:
//   T heat (paper starts giving off flammable gas near 0.45)
//   F fuel left in the paper (1 = untouched, 0 = fully charred)
//   C solid left (1 = whole, 0 = a hole)
//   S scorch, how far heat has weakened the paper ahead of the fire
//   Y stain, from yellow to brown, which reaches further
//   D distance from sound paper, in cm. Char lasts a few millimetres, then breaks away.
// Heat conducts between neighbouring cells, which spreads the fire slowly in every
// direction. Flames also lie against the paper above them and cook a centimetre or
// two of it at once, so fire climbs several times faster than it goes sideways.
import { makeNoise } from './noise.js';

export const CELL = 0.04;     // cm
export const GONE = 0.08;     // C below this counts as a hole
export const HEAT_RANGE = 2;  // T is stored in the texture divided by this

const CONDUCT = 0.028;        // cm^2/s
const PLUME = 1.5;            // 1/s, how fast a flame heats the paper it lies against
const REACH = 0.8;            // cm, how far up the paper that heating fades
const SOOT = 0.42;            // 1/s, how fast a flame blackens paper it touches
const SHIFT = 2;
export const BLOCK = 1 << SHIFT;     // the rising gas is worked out on a grid this many cells coarser
const PYROLYSIS = 4.2;        // 1/s
const FLAME_HEAT = 1.75;
const CRUMBLE = 6;            // 1/s, how fast char goes once it is too far from sound paper
const CRACK_LAG = 0.12;       // cm between a crack's tip and the sound paper
export const DIST_RANGE = 1.6; // cm, the largest D the texture can hold
const GLOW_HEAT = 1.1;
const COOLING = 0.62;         // 1/s
const PACE = 0.45;            // overall speed; a 6 inch print lit at the bottom lasts about 22 s
const HURRY = 3;              // times faster the last of the paper burns, as only a slow sideways creep is left
const HURRY_FROM = 0.5;       // share of the paper left when it starts to speed up
const LOOK_EVERY = 15;        // steps between checks of how much paper is left
const MAX_STEP = 0.0076;      // s, keeps conduction stable (it would break down near 0.014)

// What can be heard, listed as it happens for sound.js: [kind, x, y, size] each, with (x, y) on the sheet.
export const TICK = 1;        // a crumb of char breaks away. size: how much of its cell went at once
export const CRACK = 2;       // char splits open. size: how long the split is, in cm
export const CREEP = 3;       // a crack runs on a little
export const SNAP = 4;        // stretched char gives way
export const RIP = 5;         // the char that joined two sound parts tears through. size: how many links broke
export const CRINKLE = 6;     // drying paper buckles. size: how far it moved, in cm
export const PIECE = 7;       // a piece comes loose. size: how many particles of the sheet it is
export const CRUMB = 8;       // a bit too small to fall as a piece goes to specks. size: its particles
export const SPARK = 9;       // an ember is thrown off with a pop
export const ASH = 10;        // a speck falls off a piece that has burnt to ash
const TICKS = 0.01;           // crumbs heard, for each cell of char that breaks away
const CREEPS = 0.05;          // chance that a crack is heard each time it runs on
const MOST_HEARD = 24;        // of the faintest sounds in a step, as more than that is one noise

/** The grid of cells laid over a sheet. */
class Grid {
  constructor(halfX, halfY) {
    this.cell = CELL;
    this.halfX = halfX;
    this.halfY = halfY;
    this.nx = Math.max(8, Math.round(2 * halfX / CELL));
    this.ny = Math.max(8, Math.round(2 * halfY / CELL));
    this.w = this.nx + 2; // one empty cell all round
    this.pw = Math.ceil(this.nx / BLOCK) + 2;
    this.ph = Math.ceil(this.ny / BLOCK);
    this.plume = new Float32Array(this.pw * this.ph); // flame against the paper, 0 to 1
    this.stain = new Uint8Array(this.pw * this.ph);   // soot, as a texture
    this.pixels = new Uint8Array(this.nx * this.ny * 4);
    this.browned = new Uint8Array(this.nx * this.ny); // the stain, as a texture
  }

  index(x, y) {
    const i = Math.min(this.nx, Math.max(1, Math.floor((x + this.halfX) / CELL) + 1));
    const j = Math.min(this.ny, Math.max(1, Math.floor((y + this.halfY) / CELL) + 1));
    return j * this.w + i;
  }

  /** How much flame lies against a cell, 0 to 1. */
  flameAt(k) {
    return this.plume[(((k / this.w | 0) - 1) / BLOCK | 0) * this.pw + 1 + ((k % this.w - 1) / BLOCK | 0)];
  }
}

/** The burn as the page sees it: the latest results, a step behind the simulation. Changes made
 *  here are listed in `orders`, for the simulation to make too. */
export class BurnView extends Grid {
  constructor(halfX, halfY) {
    super(halfX, halfY);
    for (let p = 0; p < this.pixels.length; p += 4) this.pixels[p + 1] = this.pixels[p + 2] = 255;
    this.lit = this.hot = false;
    this.flaming = this.glowing = 0;
    this.blocks = [];
    this.embers = [];
    this.spots = [];  // glowing char that smoke could rise from
    this.sounds = []; // what the last step would have sounded like
    this.crumbling = 0;
    this.orders = [];
  }

  erase(x, y, rx, ry) {
    const a = this.index(x - rx, y - ry), b = this.index(x + rx, y + ry), { w, nx, pixels } = this;
    for (let j = Math.floor(a / w); j <= Math.floor(b / w); j++) {
      for (let i = a % w; i <= b % w; i++) pixels[((j - 1) * nx + i - 1) * 4 + 2] = 0;
    }
    this.orders.push(['erase', x, y, rx, ry]);
  }

  fan(x, y, rx, ry, factor) { this.orders.push(['fan', x, y, rx, ry, factor]); }

  /** Is this cell glowing char? */
  chars(k) {
    const { w, nx, pixels } = this, p = ((Math.floor(k / w) - 1) * nx + k % w - 1) * 4;
    return pixels[p + 2] >= 0.3 * 255 && pixels[p + 1] <= 0.4 * 255 && pixels[p] >= 0.16 * 255 / HEAT_RANGE;
  }
}

export class BurnField extends Grid {
  constructor(halfX, halfY, seed = 1) {
    super(halfX, halfY);
    const { nx, ny, w } = this;
    const n = w * (ny + 2);
    this.T = new Float32Array(n);
    this.nextT = new Float32Array(n);
    this.F = new Float32Array(n);
    this.C = new Float32Array(n);
    this.S = new Float32Array(n);
    this.Y = new Float32Array(n);
    this.speed = new Float32Array(n);  // uneven paper burns unevenly
    this.D = new Float32Array(n);
    this.nextD = new Float32Array(n);
    this.limit = new Float32Array(n);  // how wide the char can get here before it breaks away
    this.tips = [];                    // growing cracks
    this.gas = new Float32Array(this.pw * this.ph);   // given off by each block
    this.rising = new Float32Array(this.pw * this.ph);
    this.licking = new Float32Array(this.pw * this.ph); // sooty tips, well above the fire
    this.soot = new Float32Array(this.pw * this.ph);
    this.unmeasured = 0;    // seconds since D was last updated
    this.measures = false;
    this.clock = 0;
    this.rate = this.wantedRate = 1; // how much faster than PACE it burns
    this.looked = 0;        // steps taken, to know when to add up the paper left

    const { value } = makeNoise(seed);
    for (let j = 1; j <= ny; j++) {
      for (let i = 1; i <= nx; i++) {
        const k = j * w + i, x = i * CELL, y = j * CELL;
        this.F[k] = this.C[k] = 1;
        const broad = value(x * 0.55, y * 0.55), mid = value(x * 1.9 + 40, y * 1.9), fine = value(x * 6 + 90, y * 6);
        this.speed[k] = 0.35 + 1.3 * (0.45 * broad + 0.35 * mid + 0.2 * fine);
        this.limit[k] = 0.70 + 0.95 * value(x * 1.1, y * 1.1 + 70) ** 1.4 + 0.09 * value(x * 5, y * 5 + 20);
      }
    }
    // Region worth updating, in cells.
    this.x0 = nx; this.x1 = 1; this.y0 = ny; this.y1 = 1;
    this.lit = false;       // has any paper caught fire
    this.flaming = 0;       // cm^2/s of paper turning to gas
    this.glowing = 0;       // cm^2 of glowing char
    this.bx0 = nx; this.bx1 = 1; this.by0 = ny; this.by1 = 1; // everywhere that has been hot
    this.columns = nx >= ny ? 4 : 2; // eight blocks, one firelight each
    this.blocks = Array.from({ length: 8 }, () => ({ power: 0, x: 0, y: 0 }));
    this.embers = [];       // a few glowing cells, picked at random
    this.sounds = [];       // what was heard since they were last taken
    this.crumbled = 0;      // cells of char that broke away in this step
    this.crumbling = 0;     // cm^2/s of char breaking away
    this.writePixels(1, nx, 1, ny);
  }

  grow(i0, i1, j0, j1) {
    this.x0 = Math.max(1, Math.min(this.x0, i0));
    this.x1 = Math.min(this.nx, Math.max(this.x1, i1));
    this.y0 = Math.max(1, Math.min(this.y0, j0));
    this.y1 = Math.min(this.ny, Math.max(this.y1, j1));
  }

  /** Hold a flame near (x, y). */
  heat(x, y, radius, amount) {
    const ci = (x + this.halfX) / CELL + 0.5, cj = (y + this.halfY) / CELL + 0.5;
    const r = Math.ceil(2.2 * radius / CELL);
    const i0 = Math.max(1, Math.floor(ci - r)), i1 = Math.min(this.nx, Math.ceil(ci + r));
    const j0 = Math.max(1, Math.floor(cj - r)), j1 = Math.min(this.ny, Math.ceil(cj + r));
    if (i0 > i1 || j0 > j1) return;
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const k = j * this.w + i;
        if (this.C[k] <= 0) continue;
        const d2 = ((i - ci) ** 2 + (j - cj) ** 2) * CELL * CELL / (radius * radius);
        this.T[k] += amount * Math.exp(-1.6 * d2) * Math.max(0, 1.25 - this.T[k]);
      }
    }
    this.grow(i0, i1, j0, j1);
  }

  /** Note a sound at (x, y) on the sheet. */
  heard(kind, x, y, size) {
    if (this.sounds.length < MOST_HEARD * 4 || (kind !== TICK && kind !== CRINKLE)) this.sounds.push(kind, x, y, size);
  }

  /** The same, for a place in cells. */
  heardAt(kind, i, j, size) { this.heard(kind, (i - 0.5) * CELL - this.halfX, (j - 0.5) * CELL - this.halfY, size); }

  /** Tear the char along a line. */
  cut(xa, ya, xb, yb) {
    const steps = Math.ceil(Math.hypot(xb - xa, yb - ya) / (CELL * 0.6));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const k = this.index(xa + (xb - xa) * t, ya + (yb - ya) * t);
      this.C[k] = this.C[k + 1] = 0;
    }
  }

  /** Remove a small rectangle of paper. */
  erase(x, y, rx, ry) {
    const a = this.index(x - rx, y - ry), b = this.index(x + rx, y + ry), { w } = this;
    const i0 = a % w, i1 = b % w, j0 = Math.floor(a / w), j1 = Math.floor(b / w);
    for (let j = j0; j <= j1; j++) this.C.fill(0, j * w + i0, j * w + i1 + 1);
    this.writePixels(i0, i1, j0, j1);
  }

  /** Wind feeds the fire: paper around (x, y) burns faster from now on. */
  fan(x, y, rx, ry, factor) {
    const a = this.index(x - rx, y - ry), b = this.index(x + rx, y + ry), { w } = this;
    for (let j = Math.floor(a / w); j <= Math.floor(b / w); j++) {
      for (let i = a % w; i <= b % w; i++) this.speed[j * w + i] *= factor;
    }
  }

  /** Smallest amount of solid along a line, to tell whether a link still holds. */
  weakest(xa, ya, xb, yb) {
    let least = 1;
    for (let s = 0; s <= 10; s++) { // fine enough not to step over a crack
      const c = this.C[this.index(xa + (xb - xa) * s / 10, ya + (yb - ya) * s / 10)];
      if (c < least) least = c;
    }
    return least;
  }

  /** Advance by dt seconds. (ux, uy) is world-up projected onto the sheet. */
  step(dt, ux, uy) {
    if (this.x0 > this.x1) return;
    this.clock += dt;
    this.climb(dt, ux, uy);
    dt *= PACE * this.hurry(dt);
    const steps = this.steps = Math.max(1, Math.ceil(dt / MAX_STEP));
    for (let s = 0; s < steps; s++) this.substep(dt / steps, s === steps - 1);
  }

  /** How many times faster to burn, rising smoothly as the paper runs out. */
  hurry(dt) {
    if (this.looked++ % LOOK_EVERY === 0) {
      const { F, C } = this;
      let left = 0;
      for (let k = 0; k < F.length; k++) if (C[k] > 0) left += F[k];
      const s = Math.max(0, 1 - left / (this.nx * this.ny) / HURRY_FROM);
      this.wantedRate = 1 + (HURRY - 1) * s * s * (3 - 2 * s);
    }
    this.rate += (this.wantedRate - this.rate) * (1 - Math.exp(-dt * 1.8));
    return this.rate;
  }

  /** Carry hot gas up the sheet from everything that is burning. */
  climb(dt, ux, uy) {
    const { gas, rising, plume, licking, soot, stain, C, pw, ph, w, nx, ny, clock } = this;
    const steep = Math.hypot(ux, uy), up = uy < 0 ? -1 : 1;
    const lean = Math.max(-1, Math.min(1, ux / Math.max(0.2, Math.abs(uy))));
    const size = BLOCK * CELL, onPaper = Math.exp(-size / REACH), overHole = Math.exp(-size / 0.35), high = Math.exp(-size / 2.6);
    const follow = 1 - Math.exp(-dt * 9);
    for (let n = 0; n < ph; n++) {
      const j = up > 0 ? n : ph - 1 - n, row = j * pw, y = j * size;
      const from = n ? row - up * pw : -1;
      // Flames lean from side to side as they rise.
      const shift = lean + 0.20 * Math.sin(y * 1.3 - clock * 5.1) + 0.15 * Math.sin(y * 2.9 - clock * 8.3 + 2);
      const cellRow = Math.min(ny, j * BLOCK + 2) * w;
      const lap = 2.1 * Math.sin(y * 0.9 - clock * 2.3) + clock * 1.1;
      for (let i = 1; i < pw - 1; i++) {
        let g = gas[row + i], tip = g;
        if (from >= 0) {
          const a = from + i, side = shift > 0 ? rising[a - 1] : rising[a + 1], s = Math.min(1, Math.abs(shift));
          const straight = 0.05 * rising[a - 1] + 0.90 * rising[a] + 0.05 * rising[a + 1];
          const beside = shift > 0 ? licking[a - 1] : licking[a + 1];
          tip += (licking[a] + (beside - licking[a]) * Math.min(1, s * 1.3)) * high;
          g += (straight + (side - straight) * s) * (C[cellRow + Math.min(nx, i * BLOCK - 2)] > 0 ? onPaper : overHole);
        }
        rising[row + i] = g;
        licking[row + i] = tip;
        if (tip > 0) {
          // Each tongue touches down in its own places.
          const touch = 0.5 + 0.5 * Math.sin(i * 0.83 + lap);
          soot[row + i] += (1 - soot[row + i]) * dt * SOOT * steep * touch * touch * 2 * tip / (tip + 1.2);
          stain[row + i] = 255 * soot[row + i];
        }
        const flame = steep * g / (g + 0.5);
        plume[row + i] += (flame - plume[row + i]) * follow;
      }
    }
  }

  substep(dt, last) {
    const { T, nextT, F, C, S, Y, D, speed, limit, plume, pw, w, nx, ny, columns } = this;
    const x0 = Math.max(1, this.x0 - 2), x1 = Math.min(nx, this.x1 + 2);
    const y0 = Math.max(1, this.y0 - 2), y1 = Math.min(ny, this.y1 + 2);
    const conduct = CONDUCT / (CELL * CELL) * dt;
    const cool = COOLING * dt;
    let nx0 = nx, nx1 = 1, ny0 = ny, ny1 = 1;
    let gas = 0, glow = 0;
    if (last) {
      for (const b of this.blocks) b.power = b.x = b.y = 0;
      this.embers.length = 0;
      this.gas.fill(0);
    }

    for (let j = y0; j <= y1; j++) {
      const blockRow = (j - 1 >> SHIFT) * pw + 1;
      for (let i = x0, k = j * w + x0; i <= x1; i++, k++) {
        const c = C[k];
        if (c <= 0) { nextT[k] = 0; continue; }
        let t = T[k];
        const l = T[k - 1], r = T[k + 1], d = T[k - w], u = T[k + w];
        const block = blockRow + (i - 1 >> SHIFT), flame = plume[block];
        if (t < 0.002 && flame < 0.01 && l + r + d + u < 0.008) { nextT[k] = t; continue; }

        let flow = 0;
        if (C[k - 1] > 0) flow += l - t;
        if (C[k + 1] > 0) flow += r - t;
        if (C[k - w] > 0) flow += d - t;
        if (C[k + w] > 0) flow += u - t;
        let change = conduct * flow - cool * t;
        if (t < 0.9) change += PLUME * dt * flame * speed[k] * (0.9 - t);

        const f = F[k];
        if (f > 0 && t > 0.42) {
          const burnt = Math.min(f, PYROLYSIS * speed[k] * dt * Math.min(1, (t - 0.42) * 3.2) * (0.12 + f));
          F[k] = f - burnt;
          change += FLAME_HEAT * burnt;
          gas += burnt;
          if (last && burnt > 0) {
            const b = this.blocks[Math.floor((i - 1) / nx * columns) + columns * Math.floor((j - 1) / ny * (8 / columns))];
            b.power += burnt; b.x += burnt * i; b.y += burnt * j;
            this.gas[block] += burnt / dt / (BLOCK * BLOCK);
          }
        }
        if (f < 0.45 && t > 0.2) {
          glow++;
          const over = D[k] - limit[k];
          if (over > 0) {
            const eaten = Math.min(c, CRUMBLE * dt * Math.min(1, over * 12));
            C[k] = c - eaten < 0.02 ? 0 : c - eaten;
            change += GLOW_HEAT * eaten;
            this.crumbled += eaten;
            if (Math.random() < eaten * TICKS) this.heardAt(TICK, i, j, eaten);
            if (last && this.embers.length < 9 && Math.random() < 0.0036) this.embers.push(k);
          }
        }
        if (t > 0.24 && S[k] < 1) S[k] += (1 - S[k]) * dt * 16 * Math.min(1, (t - 0.24) * (t - 0.24) * 14);
        // Paper yellows long before it catches. How brown it gets depends on how hot it was, so the
        // stain fades outward from the fire.
        if (t > 0.03) {
          const x = Math.min(1, (t - 0.03) / 0.5), brown = x * (1.6 - 0.6 * x);
          if (brown > Y[k]) Y[k] += (brown - Y[k]) * Math.min(1, dt * 14);
        }

        t += change;
        nextT[k] = t;
        if (t > 0.004) {
          if (i < nx0) nx0 = i;
          if (i > nx1) nx1 = i;
          if (j < ny0) ny0 = j;
          if (j > ny1) ny1 = j;
        }
      }
    }
    // Cells outside the loop are cold in both buffers, so swapping is safe once
    // the margin is copied across.
    this.T = nextT;
    this.nextT = T;
    for (let j = y0; j <= y1; j++) T.fill(0, j * w + x0, j * w + x1 + 1);
    this.x0 = nx0; this.x1 = nx1; this.y0 = ny0; this.y1 = ny1;

    if (gas > 0) this.lit = true;
    if (last) {
      this.flaming = gas * CELL * CELL / dt;
      this.glowing = glow * CELL * CELL;
      this.crumbling = this.crumbled * CELL * CELL / (dt * Math.max(1, this.steps));
      this.crumbled = 0;
      for (const b of this.blocks) {
        if (b.power <= 0) continue;
        b.x = (b.x / b.power - 0.5) * CELL - this.halfX;
        b.y = (b.y / b.power - 0.5) * CELL - this.halfY;
        b.power *= CELL * CELL / dt;
      }
      this.bx0 = Math.max(1, Math.min(this.bx0, this.x0 - 2)); this.bx1 = Math.min(nx, Math.max(this.bx1, this.x1 + 2));
      this.by0 = Math.max(1, Math.min(this.by0, this.y0 - 2)); this.by1 = Math.min(ny, Math.max(this.by1, this.y1 + 2));
      this.unmeasured += dt * Math.max(1, this.steps);
      this.measures = !this.measures; // it changes slowly, so every other step will do
      if (this.measures) { this.measure(this.unmeasured); this.unmeasured = 0; }
      this.growCracks();
      this.writePixels(this.bx0, this.bx1, this.by0, this.by1);
    }
  }

  /** Update D with two sweeps across everything burnt so far. */
  measure(dt) {
    const { F, D, nextD: d, w, nx, ny, bx0: x0, bx1: x1, by0: y0, by1: y1 } = this;
    const side = CELL * 0.96, corner = CELL * 1.36, far = 9;
    // Nothing beyond the box is burnt, except where the sheet ends.
    for (let i = x0 - 1; i <= x1 + 1; i++) { d[(y0 - 1) * w + i] = y0 > 1 ? 0 : far; d[(y1 + 1) * w + i] = y1 < ny ? 0 : far; }
    for (let j = y0 - 1; j <= y1 + 1; j++) { d[j * w + x0 - 1] = x0 > 1 ? 0 : far; d[j * w + x1 + 1] = x1 < nx ? 0 : far; }
    for (let j = y0; j <= y1; j++) {
      for (let i = x0, k = j * w + x0; i <= x1; i++, k++) {
        if (F[k] > 0.5) { d[k] = 0; continue; }
        const beside = Math.min(d[k - 1], d[k - w]) + side, slant = Math.min(d[k - w - 1], d[k - w + 1]) + corner;
        d[k] = Math.min(far, beside, slant);
      }
    }
    const most = dt * 1.1; // so the last char goes gradually when its paper is gone
    for (let j = y1; j >= y0; j--) {
      for (let i = x1, k = j * w + x1; i >= x0; i--, k--) {
        if (d[k] === 0) { D[k] = 0; continue; }
        const beside = Math.min(d[k + 1], d[k + w]) + side, slant = Math.min(d[k + w + 1], d[k + w - 1]) + corner;
        d[k] = Math.min(d[k], beside, slant);
        D[k] = Math.min(d[k], D[k] + most);
      }
    }
  }

  /** Direction in which D rises, at a position in cells. */
  slope(i, j, reach) {
    const { D, w, nx, ny } = this;
    const at = (a, b) => D[Math.min(ny, Math.max(1, Math.floor(b))) * w + Math.min(nx, Math.max(1, Math.floor(a)))];
    return [at(i + reach, j) - at(i - reach, j), at(i, j + reach) - at(i, j - reach)];
  }

  /**
   * Shrinking char splits from the hole toward the sound paper, at right angles to
   * the edge. Each crack then follows the fire outward until it runs out.
   */
  growCracks() {
    const { D, C, F, w, nx, ny, tips } = this;
    // One cell wide, with corners filled so nothing holds across a diagonal.
    const open = (i, j, fromI = i, fromJ = j) => {
      const a = Math.min(nx, Math.max(1, Math.floor(i))), b = Math.min(ny, Math.max(1, Math.floor(j)));
      C[b * w + a] = 0;
      if (a !== Math.floor(fromI) && b !== Math.floor(fromJ)) C[Math.min(ny, Math.max(1, Math.floor(fromJ))) * w + a] = 0;
    };
    for (let n = tips.length - 1; n >= 0; n--) {
      const tip = tips[n];
      for (let s = 0; s < 3; s++) {
        const k = Math.floor(tip.j) * w + Math.floor(tip.i);
        if (D[k] < CRACK_LAG) break;
        const [x, y] = this.slope(tip.i, tip.j, 4), size = Math.hypot(x, y);
        if (size > 0.02) {
          tip.x += (-x / size - tip.x) * 0.1 + (Math.random() - 0.5) * 0.13;
          tip.y += (-y / size - tip.y) * 0.1 + (Math.random() - 0.5) * 0.13;
        }
        const long = Math.hypot(tip.x, tip.y) || 1;
        const { i, j } = tip;
        tip.i += tip.x / long * 0.8;
        tip.j += tip.y / long * 0.8;
        tip.left -= 0.8 * CELL;
        if (tip.left < 0 || size <= 0.02 || tip.i < 1 || tip.j < 1 || tip.i > nx || tip.j > ny) { tips.splice(n, 1); break; }
        open(tip.i, tip.j, i, j);
        if (Math.random() < CREEPS) this.heardAt(CREEP, tip.i, tip.j, 0.8 * CELL);
      }
    }
    if (this.x0 > this.x1) return;
    for (let n = 0; n < 110; n++) {
      const i = this.x0 + Math.random() * (this.x1 - this.x0), j = this.y0 + Math.random() * (this.y1 - this.y0);
      const k = Math.floor(j) * w + Math.floor(i);
      if (C[k] <= 0 || F[k] > 0.4 || D[k] < CRACK_LAG || D[k] > CRACK_LAG + 0.1) continue;
      const room = (0.34 + 0.62 * Math.random()) / CELL;
      if (tips.some((t) => (t.i - i) ** 2 + (t.j - j) ** 2 < room * room)) continue;
      // Trace back to the hole. Without one there is nothing to split from.
      const path = [];
      let a = i, b = j, found = false;
      for (let s = 0; s < 45 && !found; s++) {
        const [x, y] = this.slope(a, b, 3), size = Math.hypot(x, y);
        if (size < 0.02) break;
        a += x / size * 0.8 + (Math.random() - 0.5) * 0.15;
        b += y / size * 0.8 + (Math.random() - 0.5) * 0.15;
        if (a < 1 || b < 1 || a > nx || b > ny) { found = true; break; }
        found = C[Math.floor(b) * w + Math.floor(a)] <= 0;
        path.push([a, b]);
      }
      if (!found) continue;
      open(i, j);
      path.forEach(([x, y], s) => open(x, y, ...(path[s - 1] ?? [i, j])));
      const [x, y] = this.slope(i, j, 4), size = Math.hypot(x, y) || 1;
      tips.push({ i, j, x: -x / size, y: -y / size, left: 0.5 + 2 * Math.random() });
      this.heardAt(CRACK, i, j, (path.length + 1) * 0.8 * CELL);
    }
  }

  /** A few places, picked at random, where glowing char is far enough from sound paper to smoke,
   *  each with the way D rises there. */
  smoking() {
    const found = [], { C, F, T, D, w, bx0, bx1, by0, by1 } = this;
    if (!this.hot) return found;
    for (let t = 0; t < 30; t++) {
      const i = Math.floor(bx0 + Math.random() * (bx1 - bx0)), j = Math.floor(by0 + Math.random() * (by1 - by0)), k = j * w + i;
      if (C[k] < 0.3 || F[k] > 0.4 || T[k] < 0.16 || D[k] < 0.12) continue;
      const [x, y] = this.slope(i, j, 5);
      found.push({ k, x, y });
    }
    return found;
  }

  get hot() { return this.x0 <= this.x1; }

  writePixels(x0, x1, y0, y1) {
    const { T, F, C, S, Y, D, w, nx, pixels, browned } = this;
    for (let j = y0; j <= y1; j++) {
      for (let i = x0; i <= x1; i++) {
        const k = j * w + i, p = ((j - 1) * nx + i - 1) * 4;
        pixels[p] = Math.min(255, T[k] * 255 / HEAT_RANGE);
        pixels[p + 1] = F[k] * 255;
        pixels[p + 2] = C[k] * 255;
        browned[p / 4] = 255 * Math.max(Y[k], 1 - F[k]);
        // Scorch in the lower half of the range, then distance once it is char.
        pixels[p + 3] = 127.5 * (Math.max(S[k], 1 - F[k]) + Math.min(1, D[k] / DIST_RANGE));
      }
    }
  }
}
