// The paper as a deforming sheet. Particles on a 2 mm grid are held together by
// links (position based dynamics). Clean paper keeps its resting shape. Scorched
// paper goes limp, then char shrinks and curls, and the links tear where the
// strain is too high or the paper has burnt away.
import { makeNoise } from './noise.js';
import { CRINKLE, RIP, SNAP, TICK } from './burn.js';

const CURL_RADIUS = 56; // cm, prints curl gently toward the emulsion side

/** Height of a print's mid-surface: a gentle curl, a slight twist, faint waves. */
export function sheetHeight(x, y) {
  return (x * x) / (2 * CURL_RADIUS)
    + (y * y) / (2 * CURL_RADIUS * 3.2)
    + x * y * 0.0011
    + 0.011 * Math.sin(x * 0.83 + 0.6 * Math.sin(y * 0.5) + 1.3)
    + 0.008 * Math.sin(y * 1.07 - x * 0.37 + 0.4)
    - 0.28;
}

const SPACING = 0.17;  // cm
const ITERATIONS = 7;
const SHRINK = 0.07;
const DRAG = 2e-6;      // share of speed left after a second; char is all sail and no weight
const REACH = 0.7;     // how far limpness spreads into sound paper
const TEAR = 1.35;     // stretch that snaps char
const CURL = 5.2;      // 1/cm, how tightly char rolls up
const AHEAD = 1.9;     // cm, how far ahead of the burn the paper dries out and buckles
const BUCKLE = 0.62;   // cm, how high the buckles rise
const APART = 0.15;    // cm between two layers that touch, enough that neither slips between the other's particles
const BESIDE = 3;      // particles this near each other on the sheet never count as touching
const LIFT = 0.45;     // cm, how far the drying side pulls the sheet toward the image side
const CRINKLES = 0.1;  // buckles heard, for each cm a particle of drying paper moves

/** What the page itself needs to know of a sheet: where its particles are and how burnt. */
export class SheetView {
  constructor(halfX, halfY, height) {
    this.halfX = halfX;
    this.halfY = halfY;
    const gx = this.gx = Math.max(4, Math.round(2 * halfX / SPACING) + 1);
    const gy = this.gy = Math.max(4, Math.round(2 * halfY / SPACING) + 1);
    const n = this.n = gx * gy;
    this.dx = 2 * halfX / (gx - 1);
    this.dy = 2 * halfY / (gy - 1);

    this.pos = new Float32Array(n * 4);   // uploaded as a texture; w = how much nearby paper covers this spot
    this.u = new Float32Array(n);         // sheet coordinates
    this.v = new Float32Array(n);
    this.char = new Float32Array(n);
    this.heat = new Float32Array(n);
    this.solid = new Float32Array(n).fill(1);
    this.member = new Uint8Array(n).fill(1); // still part of the main sheet
    this.list = Int32Array.from({ length: n }, (_, k) => k); // every member
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        const k = j * gx + i;
        const x = this.u[k] = -halfX + i * this.dx;
        const y = this.v[k] = -halfY + j * this.dy;
        this.pos.set([x, y, height(x, y), 0], k * 4);
      }
    }
  }

  /** Keep only these particles. */
  focus(members) {
    const { n, member, solid } = this;
    member.fill(0);
    for (const k of members) member[k] = 1;
    this.list = Int32Array.from(members).sort();
    for (let k = 0; k < n; k++) if (!member[k]) solid[k] = 0;
  }

  /** The same sheet with only these particles, centred on (cx, cy, cz). */
  split(members, cx, cy, cz) {
    const piece = Object.assign(Object.create(SheetView.prototype), this);
    for (const name of ['pos', 'char', 'heat', 'solid', 'member']) piece[name] = this[name].slice();
    for (let p = 0; p < this.n * 4; p += 4) { piece.pos[p] -= cx; piece.pos[p + 1] -= cy; piece.pos[p + 2] -= cz; }
    piece.focus(members);
    return piece;
  }

  /** Position of a sheet coordinate, written into out[0..2]. */
  at(x, y, out, from = this.pos) {
    const { gx, gy } = this;
    const fx = Math.min(gx - 1.001, Math.max(0, (x + this.halfX) / this.dx));
    const fy = Math.min(gy - 1.001, Math.max(0, (y + this.halfY) / this.dy));
    const i = Math.floor(fx), j = Math.floor(fy), s = fx - i, t = fy - j;
    const a = (j * gx + i) * 4, b = a + 4, c = a + gx * 4, d = c + 4;
    for (let q = 0; q < 3; q++) {
      out[q] = (from[a + q] * (1 - s) + from[b + q] * s) * (1 - t) + (from[c + q] * (1 - s) + from[d + q] * s) * t;
    }
    return out;
  }
}

/** The sheet with everything needed to move it. */
export class Sheet extends SheetView {
  constructor(halfX, halfY, height, seed = 1) {
    super(halfX, halfY, height);
    const { n, gx, gy } = this;
    this.old = new Float32Array(n * 3);
    this.rest = new Float32Array(n * 3);
    this.normal = new Float32Array(n * 3);
    this.soft = new Float32Array(n);      // 0 = holds its shape, 1 = free
    this.curl = new Float32Array(n);
    this.awayX = new Float32Array(n);     // direction from sound paper to the hole
    this.awayY = new Float32Array(n);
    this.temper = new Float32Array(n);    // which way, and how hard, each spot curls
    this.warmth = new Float32Array(n);    // 1 where it burns, fading with distance
    this.dry = new Float32Array(n);       // follows warmth slowly, and never recovers
    this.ripple = new Float32Array(n);    // where the paper will rise and dip as it dries

    const { value } = makeNoise(seed + 5);
    this.noise = value;
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        const k = j * gx + i;
        const x = -halfX + i * this.dx, y = -halfY + j * this.dy, z = height(x, y);
        this.old.set([x, y, z], k * 3);
        this.rest.set([x, y, z], k * 3);
        // Nearly always toward the image side, where the emulsion shrinks.
        const wx = x + 1.1 * value(x * 0.35 + 70, y * 0.35), wy = y + 1.1 * value(x * 0.35, y * 0.35 + 70);
        this.ripple[k] = 1.5 * (value(wx * 0.62 + 20, wy * 0.62 + 40) - 0.5) + 0.28 * (value(wx * 1.35 + 60, wy * 1.35) - 0.5);
        this.temper[k] = 0.66 + 0.62 * value(x * 0.9 + 9, y * 0.9) + 0.30 * value(x * 2.4, y * 2.4 + 30);
      }
    }

    const links = [];
    const add = (a, b, structural) => links.push(a, b, structural);
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        const k = j * gx + i;
        if (i + 1 < gx) add(k, k + 1, 1);
        if (j + 1 < gy) add(k, k + gx, 1);
        if (i + 1 < gx && j + 1 < gy) { add(k, k + gx + 1, 0); add(k + 1, k + gx, 0); }
      }
    }
    const m = this.links = links.length / 3;
    this.a = new Uint16Array(m);
    this.b = new Uint16Array(m);
    this.structural = new Uint8Array(m);
    this.length = new Float32Array(m);
    this.whole = new Uint8Array(m).fill(1);
    this.right = new Int32Array(n).fill(-1); // link to the next particle in x and y
    this.up = new Int32Array(n).fill(-1);
    this.rise = new Int32Array(n).fill(-1);  // and along the two diagonals
    this.fall = new Int32Array(n).fill(-1);
    for (let l = 0; l < m; l++) {
      const a = this.a[l] = links[l * 3], b = this.b[l] = links[l * 3 + 1];
      this.structural[l] = links[l * 3 + 2];
      this.length[l] = Math.hypot(
        this.rest[a * 3] - this.rest[b * 3], this.rest[a * 3 + 1] - this.rest[b * 3 + 1],
        this.rest[a * 3 + 2] - this.rest[b * 3 + 2]);
      if (this.structural[l]) (b === a + 1 ? this.right : this.up)[a] = l;
      else (b === a + gx + 1 ? this.rise : this.fall)[a] = l;
    }
    this.time = 0;
    this.motion = 0;
    this.focus(this.list);
  }

  /** Limit the work to these particles, the links between them, and a small margin. */
  focus(members) {
    super.focus(members);
    const { n, gx, gy, member } = this;
    // Everything within four particles: spread across first, then up.
    const across = new Uint8Array(n), wide = new Uint8Array(n);
    for (let j = 0; j < gy; j++) {
      for (let i = 0, run = 0; i < gx + 4; i++) {
        run = i < gx && member[j * gx + i] ? 9 : run - 1;
        if (run > 0 && i >= 4) across[j * gx + i - 4] = 1;
      }
    }
    for (let i = 0; i < gx; i++) {
      for (let j = 0, run = 0; j < gy + 4; j++) {
        run = j < gy && across[j * gx + i] ? 9 : run - 1;
        if (run > 0 && j >= 4) wide[(j - 4) * gx + i] = 1;
      }
    }
    const gathered = new Int32Array(Math.max(n, this.links));
    let m = 0;
    for (let k = 0; k < n; k++) if (wide[k]) gathered[m++] = k;
    this.nearby = gathered.slice(0, m);
    // Everything a step touches lies between these two, so a small piece need not go over the whole sheet.
    this.from = m ? gathered[0] : 0;
    this.to = m ? gathered[m - 1] + 1 : 0;
    const { a, b, whole, links } = this;
    m = 0;
    for (let l = 0; l < links; l++) if (whole[l] && member[a[l]] && member[b[l]]) gathered[m++] = l;
    this.active = gathered.slice(0, m);
  }

  /** Break these particles off as a sheet of their own, centred on (cx, cy, cz). */
  split(members, cx, cy, cz) {
    const piece = Object.assign(Object.create(Sheet.prototype), this);
    for (const name of ['pos', 'old', 'normal', 'char', 'heat', 'solid', 'soft', 'curl', 'awayX', 'awayY', 'member', 'whole']) {
      piece[name] = this[name].slice();
    }
    piece.rest = new Float32Array(this.n * 3);
    for (let k = 0; k < this.n; k++) {
      for (let c = 0; c < 3; c++) {
        piece.pos[k * 4 + c] -= c === 0 ? cx : c === 1 ? cy : cz;
        piece.rest[k * 3 + c] = piece.old[k * 3 + c] = piece.pos[k * 4 + c];
      }
    }
    piece.shape = piece.rest.slice(); // rest is this shape plus a slow flex
    piece.placed = piece.seen = piece.stack = undefined;
    piece.focus(members);
    piece.followGhosts();
    return piece;
  }

  /** Bow the resting shape along one direction, as wind does to a loose sheet. */
  flex(amount, dirX, dirY) {
    const { rest, shape, normal } = this;
    for (const k of this.list) {
      const d = shape[k * 3] * dirX + shape[k * 3 + 1] * dirY;
      const lift = Math.max(-1.2, Math.min(1.2, amount * d * d));
      for (let c = 0; c < 3; c++) rest[k * 3 + c] = shape[k * 3 + c] + normal[k * 3 + c] * lift;
    }
  }

  /** The cell of the burn each particle lies on. It never changes. */
  cellsOf(field) {
    if (this.cells?.field === field) return this.cells.at;
    const at = Int32Array.from({ length: this.n }, (_, k) => field.index(this.u[k], this.v[k]));
    this.cells = { field, at };
    return at;
  }

  /** Smallest amount of solid along link l, as field.weakest finds it. The cells it crosses never
   *  change either, so they are noted the first time. */
  weakestAlong(field, l) {
    const { u, v, a, b } = this, each = 11;
    if (this.crossed?.field !== field) this.crossed = { field, at: new Int32Array(this.links * each).fill(-1) };
    const { at } = this.crossed, { C } = field, from = l * each;
    if (at[from] < 0) {
      const i = a[l], j = b[l];
      for (let s = 0; s < each; s++) at[from + s] = field.index(u[i] + (u[j] - u[i]) * s / 10, v[i] + (v[j] - v[i]) * s / 10);
    }
    let least = 1;
    for (let s = from; s < from + each; s++) if (C[at[s]] < least) least = C[at[s]];
    return least;
  }

  /** Read the burn state at each particle and decide how it behaves. */
  sample(field) {
    const cells = this.cellsOf(field), { F, T, C, S, D } = field;
    const { n, gx, soft, char, solid, heat, curl, awayX, awayY, temper, member, nearby } = this;
    for (let q = 0; q < nearby.length; q++) {
      const k = nearby[q], c = cells[k];
      char[k] = 1 - F[c];
      heat[k] = T[c];
      solid[k] = member[k] ? C[c] : 0;
      const s = Math.max(0, Math.min(1, (S[c] - 0.45) / 0.5)); // photo paper stays stiff until well scorched
      const limp = s * s * (3 - 2 * s);
      soft[k] = Math.max(limp, Math.min(soft[k], 1));
    }
    // Let the paper near the fire bend too, fading out over a centimetre or so.
    for (let pass = 0; pass < 2; pass++) {
      for (let q = 0; q < nearby.length; q++) {
        const k = nearby[q], i = k % gx;
        let most = 0;
        if (i > 0 && soft[k - 1] > most) most = soft[k - 1];
        if (i < gx - 1 && soft[k + 1] > most) most = soft[k + 1];
        if (k >= gx && soft[k - gx] > most) most = soft[k - gx];
        if (k < n - gx && soft[k + gx] > most) most = soft[k + gx];
        if (most * REACH > soft[k]) soft[k] = most * REACH;
      }
    }
    // Char rolls up across the burning edge, not along it: flat where it meets
    // sound paper, tightest near the hole.
    for (const k of this.list) {
      if (char[k] < 0.3) { curl[k] = 0; continue; }
      const c = cells[k];
      const [x, y] = field.slope(c % field.w, Math.floor(c / field.w), 5);
      const size = Math.hypot(x, y);
      if (size > 0.04) {
        awayX[k] += (x / size - awayX[k]) * 0.1;
        awayY[k] += (y / size - awayY[k]) * 0.1;
      }
      const s = Math.max(0, Math.min(1, (D[c] - 0.01) / 0.15));
      curl[k] += (CURL * (this.tight ?? 1) * temper[k] * s * s * (3 - 2 * s) - curl[k]) * 0.16;
    }
  }

  /** Heat dries the paper ahead of the burn, and drying paper shrinks unevenly and buckles.
   *  This reshapes what the clean sheet holds to, so everything else follows. */
  buckle(dt, field) {
    const { n, gx, gy, warmth, dry, ripple, char, soft, rest, old, solid } = this;
    const side = Math.exp(-this.dx / AHEAD), corner = Math.exp(-Math.hypot(this.dx, this.dy) / AHEAD);
    for (let k = 0; k < n; k++) warmth[k] = solid[k] < 0.1 ? 1 : Math.max(char[k], soft[k] > 0.6 ? soft[k] : 0);
    for (let j = 0; j < gy; j++) {
      for (let i = 0; i < gx; i++) {
        const k = j * gx + i;
        let most = warmth[k];
        if (i > 0) most = Math.max(most, warmth[k - 1] * side);
        if (j > 0) {
          most = Math.max(most, warmth[k - gx] * side);
          if (i > 0) most = Math.max(most, warmth[k - gx - 1] * corner);
          if (i < gx - 1) most = Math.max(most, warmth[k - gx + 1] * corner);
        }
        warmth[k] = most;
      }
    }
    const follow = 1 - Math.exp(-dt * 0.9);
    for (let j = gy - 1; j >= 0; j--) {
      for (let i = gx - 1; i >= 0; i--) {
        const k = j * gx + i;
        let most = warmth[k];
        if (i < gx - 1) most = Math.max(most, warmth[k + 1] * side);
        if (j < gy - 1) {
          most = Math.max(most, warmth[k + gx] * side);
          if (i > 0) most = Math.max(most, warmth[k + gx - 1] * corner);
          if (i < gx - 1) most = Math.max(most, warmth[k + gx + 1] * corner);
        }
        warmth[k] = most;
        const before = dry[k], now = before + Math.max(0, most - before) * follow;
        if (now - before < 1e-5) continue;
        dry[k] = now;
        const move = (now - before) * BUCKLE * ripple[k] + (now * now - before * before) * LIFT;
        rest[k * 3 + 2] += move;
        old[k * 3 + 2] += move; // so the change of shape is not mistaken for speed
        if (solid[k] > 0.1 && Math.random() < Math.abs(move) * CRINKLES) field.heard(CRINKLE, this.u[k], this.v[k], Math.abs(move));
      }
    }
  }

  tear(field) {
    const { a, b, whole, structural, length, pos, u, v, char, soft } = this;
    const { active } = this;
    this.half = 1 - (this.half ?? 0); // half of the links each step, as this takes a while
    for (let s = this.half; s < active.length; s += 2) {
      const l = active[s];
      if (!whole[l]) continue;
      const i = a[l], j = b[l];
      if (soft[i] < 0.5 && soft[j] < 0.5) continue;
      if (this.weakestAlong(field, l) < 0.1) { whole[l] = 0; continue; }
      if (!structural[l] || char[i] + char[j] < 1.5) continue;
      const stretch = Math.hypot(
        pos[i * 4] - pos[j * 4], pos[i * 4 + 1] - pos[j * 4 + 1], pos[i * 4 + 2] - pos[j * 4 + 2]) / length[l];
      if (stretch < TEAR) continue;
      whole[l] = 0;
      const mx = (u[i] + u[j]) / 2, my = (v[i] + v[j]) / 2;
      const hx = (v[j] - v[i]) * 0.55, hy = (u[i] - u[j]) * 0.55;
      field.cut(mx - hx, my - hy, mx + hx, my + hy);
      // On the print that is a snap. A loose piece is all char, and gives way as quietly as a crumb.
      if (this.shape) field.heard(TICK, mx, my, 0.045);
      else field.heard(SNAP, mx, my, stretch);
    }
  }

  /** One step. gravity is in the sheet's own frame. */
  step(dt, field, gravity) {
    this.time += dt;
    this.sample(field);
    if (!this.shape) { // torn-off pieces have a shape of their own
      this.undried = (this.undried ?? 0) + dt; // slow, so every other step will do
      this.dries = !this.dries;
      if (this.dries) { this.buckle(this.undried, field); this.undried = 0; }
    }
    this.tear(field);
    const { list, pos, old, rest, soft, char, heat, solid, noise } = this;
    this.findNormals();

    const h2 = dt * dt, keep = Math.pow(DRAG, dt);
    const t = this.time;
    this.motion = 0;
    for (const k of list) {
      if (soft[k] < 0.02) continue;
      const p = k * 4, q = k * 3;
      // Rising gas leans on loose char. It drifts, with no rhythm, and neighbours move together.
      const push = char[k] > 0.05
        ? 40 * char[k] * Math.min(1, heat[k] + 0.15) * (noise(this.u[k] * 0.4 + 50, this.v[k] * 0.4 - t * 0.8) - 0.5)
        : 0;
      for (let c = 0; c < 3; c++) {
        const x = pos[p + c], speed = (x - old[q + c]) * keep;
        old[q + c] = x;
        const force = gravity[c] * (0.35 + 0.65 * (1 - char[k])) + this.normal[q + c] * push;
        pos[p + c] = x + Math.max(-0.12, Math.min(0.12, speed)) + force * h2;
        this.motion = Math.max(this.motion, Math.abs(speed));
      }
    }

    this.gather();
    this.findTouching();
    // Worked out in a copy of double precision, as changing back and forth at every step takes longer.
    const work = this.work ??= new Float64Array(pos.length);
    const { from, to } = this;
    for (let p = from * 4; p < to * 4; p++) work[p] = pos[p];
    for (let it = 0; it < ITERATIONS; it++) {
      this.solveLinks();
      this.solveCurl();
      this.solveHold();
      this.solveTouching();
    }
    for (let p = from * 4; p < to * 4; p++) pos[p] = work[p];
    this.followGhosts();
    this.shade();
  }

  /**
   * How much of the view from the front of each spot is blocked by paper curled over
   * it: the form factor of every solid particle within a few millimetres. A third of
   * the sheet is done each step, since this changes slowly.
   */
  shade() {
    const { gx, gy, pos, normal, solid, soft, list, dx, dy } = this;
    const R = 5, area = dx * dy;
    this.turn = ((this.turn ?? 0) + 1) % 3;
    for (let n = this.turn; n < list.length; n += 3) {
      const k = list[n], p = k * 4;
      if (soft[k] < 0.05) { if (pos[p + 3] > 0) pos[p + 3] *= 0.8; continue; }
      const i = k % gx, j = (k - i) / gx;
      const nx = normal[k * 3], ny = normal[k * 3 + 1], nz = normal[k * 3 + 2];
      const px = pos[p], py = pos[p + 1], pz = pos[p + 2];
      const a0 = Math.max(0, i - R), a1 = Math.min(gx - 1, i + R), b1 = Math.min(gy - 1, j + R);
      let cover = 0;
      for (let b = Math.max(0, j - R); b <= b1; b++) {
        for (let m = b * gx + a0, end = b * gx + a1; m <= end; m++) {
          if (solid[m] < 0.1 || m === k) continue;
          const x = pos[m * 4] - px, y = pos[m * 4 + 1] - py, z = pos[m * 4 + 2] - pz;
          const up = x * nx + y * ny + z * nz;
          if (up < 0.02) continue;
          const d2 = x * x + y * y + z * z;
          const facing = Math.abs(x * normal[m * 3] + y * normal[m * 3 + 1] + z * normal[m * 3 + 2]);
          cover += area * up * facing / (d2 * (3.14 * d2 + area));
        }
      }
      pos[p + 3] += (Math.min(1, cover) - pos[p + 3]) * 0.35;
    }
  }

  /** What pulls on what stays the same through all the passes of a step, so list it once. Most
   *  of the sheet is stiff and out of reach of anything loose: put that in place and leave it. */
  gather() {
    const { n, gx, gy, a, b, whole, length, char, soft, list, active, normal, rest, pos, member, curl, awayX, awayY, right, up, rise, fall, dx, dy } = this;
    this.pullEnds ??= new Int32Array(this.links * 2);
    this.pullLength ??= new Float64Array(this.links);
    this.bendAt ??= new Int32Array(n * 12);
    this.bendTo ??= new Float64Array(n * 12);
    this.holdAt ??= new Int32Array(n);
    this.holdBy ??= new Float64Array(n);
    const { pullEnds, pullLength, bendAt, bendTo, holdAt, holdBy } = this;
    const pulled = this.pulled ??= new Uint8Array(n);
    pulled.fill(0, this.from, this.to);

    let pulls = 0;
    for (let s = 0; s < active.length; s++) {
      const l = active[s];
      if (!whole[l]) continue;
      const i = a[l], j = b[l];
      if (soft[i] < 0.02 && soft[j] < 0.02) continue;
      pulled[i] = pulled[j] = 1;
      pullEnds[pulls * 2] = i * 4;
      pullEnds[pulls * 2 + 1] = j * 4;
      pullLength[pulls++] = length[l] * (1 - SHRINK * 0.5 * (char[i] + char[j]));
    }
    this.pulls = pulls;

    // Three particles in a row are bent toward the wanted curvature.
    let bends = 0;
    const bend = (i, k, j, linkA, linkB, curve, spacing) => {
      if (!whole[linkA] || !whole[linkB] || !member[i] || !member[j]) return;
      const lift = -0.5 * curve * spacing * spacing, o = bends * 3;
      for (let x = 0; x < 3; x++) {
        const flat = rest[k * 3 + x] - 0.5 * (rest[i * 3 + x] + rest[j * 3 + x]);
        bendTo[o + x] = flat + normal[k * 3 + x] * lift;
      }
      bendAt[o] = i * 4; bendAt[o + 1] = k * 4; bendAt[o + 2] = j * 4;
      pulled[i] = pulled[k] = pulled[j] = 1;
      bends++;
    };
    const slant = Math.hypot(dx, dy), ax = dx / slant, ay = dy / slant;
    for (let s = 0; s < list.length; s++) {
      const k = list[s];
      if (soft[k] < 0.05) continue;
      const i = k % gx, j = (k - i) / gx;
      const x = awayX[k], y = awayY[k], c = curl[k];
      const wide = i > 0 && i < gx - 1, tall = j > 0 && j < gy - 1;
      if (wide) bend(k - 1, k, k + 1, right[k - 1], right[k], c * x * x, dx);
      if (tall) bend(k - gx, k, k + gx, up[k - gx], up[k], c * y * y, dy);
      if (c === 0 || !wide || !tall) continue;
      // Both diagonals too, so a strip rolls into a cylinder at any angle.
      bend(k - gx - 1, k, k + gx + 1, rise[k - gx - 1], rise[k], c * (x * ax + y * ay) ** 2, slant);
      bend(k - gx + 1, k, k + gx - 1, fall[k - gx], fall[k - 1], c * (x * ax - y * ay) ** 2, slant);
    }
    this.bends = bends;

    let holds = 0;
    for (let s = 0; s < list.length; s++) {
      const k = list[s], hold = 1 - soft[k];
      if (hold <= 0) continue;
      if (hold === 1 && !pulled[k]) {
        pos[k * 4] = rest[k * 3]; pos[k * 4 + 1] = rest[k * 3 + 1]; pos[k * 4 + 2] = rest[k * 3 + 2];
        continue;
      }
      holdAt[holds] = k;
      holdBy[holds++] = hold * hold * hold;
    }
    this.holds = holds;
  }

  solveHold() {
    const { work: pos, rest, holdAt, holdBy, holds } = this;
    for (let s = 0; s < holds; s++) {
      const p = holdAt[s] * 4, q = holdAt[s] * 3, f = holdBy[s];
      pos[p] += (rest[q] - pos[p]) * f;
      pos[p + 1] += (rest[q + 1] - pos[p + 1]) * f;
      pos[p + 2] += (rest[q + 2] - pos[p + 2]) * f;
    }
  }

  solveLinks() {
    const { work: pos, pullEnds, pullLength, pulls } = this;
    for (let s = 0; s < pulls; s++) {
      const p = pullEnds[s * 2], q = pullEnds[s * 2 + 1];
      const x = pos[q] - pos[p], y = pos[q + 1] - pos[p + 1], z = pos[q + 2] - pos[p + 2];
      const d = Math.sqrt(x * x + y * y + z * z) + 1e-9;
      const f = 0.45 * (d - pullLength[s]) / d;
      pos[p] += x * f; pos[p + 1] += y * f; pos[p + 2] += z * f;
      pos[q] -= x * f; pos[q + 1] -= y * f; pos[q + 2] -= z * f;
    }
  }

  solveCurl() {
    const { work: pos, bendAt, bendTo, bends } = this;
    const stiff = 0.8;
    for (let o = 0; o < bends * 3; o += 3) {
      const a = bendAt[o], b = bendAt[o + 1], c = bendAt[o + 2];
      const x = (bendTo[o] - pos[b] + 0.5 * (pos[a] + pos[c])) * stiff;
      const y = (bendTo[o + 1] - pos[b + 1] + 0.5 * (pos[a + 1] + pos[c + 1])) * stiff;
      const z = (bendTo[o + 2] - pos[b + 2] + 0.5 * (pos[a + 2] + pos[c + 2])) * stiff;
      pos[b] += x * 0.6667; pos[b + 1] += y * 0.6667; pos[b + 2] += z * 0.6667;
      pos[a] -= x * 0.3333; pos[a + 1] -= y * 0.3333; pos[a + 2] -= z * 0.3333;
      pos[c] -= x * 0.3333; pos[c + 1] -= y * 0.3333; pos[c + 2] -= z * 0.3333;
    }
  }

  /** List loose paper that has curled up against the sheet, or against itself. */
  findTouching() {
    const { n, gx, pos, soft, solid, nearby } = this;
    const reach = APART * 1.4, across = 1 / reach; // a little more than touching, as things move within a step
    const first = this.first ??= new Int32Array(4096), next = this.next ??= new Int32Array(n);
    const touching = this.touching ??= [];
    first.fill(-1);
    touching.length = 0;
    const box = (x, y, z) => (Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) & 4095;
    for (let q = 0; q < nearby.length; q++) {
      const k = nearby[q];
      if (solid[k] < 0.1) continue;
      const at = box(Math.floor(pos[k * 4] * across), Math.floor(pos[k * 4 + 1] * across), Math.floor(pos[k * 4 + 2] * across));
      next[k] = first[at];
      first[at] = k;
    }
    const near2 = reach * reach;
    for (const k of this.list) {
      if (soft[k] < 0.3 || solid[k] < 0.1) continue;
      const px = pos[k * 4], py = pos[k * 4 + 1], pz = pos[k * 4 + 2], i = k % gx, j = (k - i) / gx;
      const bx = Math.floor(px * across), by = Math.floor(py * across), bz = Math.floor(pz * across);
      for (let c = 0; c < 27; c++) {
        const ax = bx + c % 3 - 1, ay = by + Math.floor(c / 3) % 3 - 1, az = bz + Math.floor(c / 9) - 1;
        for (let m = first[box(ax, ay, az)]; m >= 0; m = next[m]) {
          if (m >= k && soft[m] >= 0.3) continue; // each pair once
          const x = pos[m * 4], y = pos[m * 4 + 1], z = pos[m * 4 + 2];
          if ((x - px) ** 2 + (y - py) ** 2 + (z - pz) ** 2 > near2) continue;
          if (Math.floor(x * across) !== ax || Math.floor(y * across) !== ay || Math.floor(z * across) !== az) continue; // another box on the same list
          const a = m % gx, b = (m - a) / gx;
          if (Math.abs(a - i) < BESIDE && Math.abs(b - j) < BESIDE) continue;
          touching.push(k, m);
        }
      }
    }
  }

  solveTouching() {
    const { work: pos, touching, soft } = this;
    for (let s = 0; s < touching.length; s += 2) {
      const k = touching[s], m = touching[s + 1], p = k * 4, q = m * 4;
      const x = pos[p] - pos[q], y = pos[p + 1] - pos[q + 1], z = pos[p + 2] - pos[q + 2];
      const d2 = x * x + y * y + z * z;
      if (d2 >= APART * APART) continue;
      const d = Math.sqrt(d2) + 1e-6, mine = soft[k], other = soft[m] < 0.05 ? 0 : soft[m]; // sound paper stands firm
      const f = (APART - d) / d / (mine + other), a = f * mine, b = f * other;
      pos[p] += x * a; pos[p + 1] += y * a; pos[p + 2] += z * a;
      pos[q] -= x * b; pos[q + 1] -= y * b; pos[q + 2] -= z * b;
    }
  }

  findNormals() {
    const { gx, gy, pos, normal } = this;
    for (const k of this.list) {
      {
        const i = k % gx, j = (k - i) / gx;
        const l = (i > 0 ? k - 1 : k) * 4, r = (i < gx - 1 ? k + 1 : k) * 4;
        const d = (j > 0 ? k - gx : k) * 4, u = (j < gy - 1 ? k + gx : k) * 4;
        const ax = pos[r] - pos[l], ay = pos[r + 1] - pos[l + 1], az = pos[r + 2] - pos[l + 2];
        const bx = pos[u] - pos[d], by = pos[u + 1] - pos[d + 1], bz = pos[u + 2] - pos[d + 2];
        const x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
        const s = 1 / (Math.sqrt(x * x + y * y + z * z) + 1e-9);
        normal[k * 3] = x * s; normal[k * 3 + 1] = y * s; normal[k * 3 + 2] = z * s;
      }
    }
  }

  /** Burnt-away particles trail their solid neighbours, so the visible rim is not
   *  stretched toward a point that no longer exists. */
  followGhosts() {
    const { gx, n, soft, pos, solid, old, member, nearby } = this;
    const near = [-1, 1, -gx, gx];
    const placed = this.placed ??= new Uint8Array(n);
    placed.fill(0); // neighbours just outside are looked at too
    const todo = this.todo ??= new Int32Array(n);
    let left = 0;
    for (let q = 0; q < nearby.length; q++) {
      const k = nearby[q];
      if (solid[k] > 0.1) placed[k] = 1;
      else if (!member[k] || soft[k] >= 0.05) todo[left++] = k;
    }
    for (let ring = 2; ring <= 4; ring++) {
      for (let q = 0; q < left; q++) {
        const k = todo[q];
        if (placed[k]) continue;
        const i = k % gx;
        let x = 0, y = 0, z = 0, m = 0;
        for (let s = 0; s < 4; s++) {
          if ((s === 0 && i === 0) || (s === 1 && i === gx - 1)) continue;
          const a = k + near[s], b = a + near[s];
          if (a < 0 || a >= n || !placed[a] || placed[a] >= ring) continue;
          const wraps = s < 2 && Math.floor(a / gx) !== Math.floor(b / gx);
          const far = b >= 0 && b < n && !wraps && placed[b] && placed[b] < ring ? b : -1;
          if (far < 0) continue;
          x += 2 * pos[a * 4] - pos[far * 4];
          y += 2 * pos[a * 4 + 1] - pos[far * 4 + 1];
          z += 2 * pos[a * 4 + 2] - pos[far * 4 + 2];
          m++;
        }
        if (!m) continue;
        placed[k] = ring;
        const p = k * 4;
        pos[p] = x / m; pos[p + 1] = y / m; pos[p + 2] = z / m;
        for (let c = 0; c < 3; c++) old[k * 3 + c] = pos[p + c];
      }
    }
  }

  /** Groups of particles still linked together. */
  pieces() {
    const { n, gx, right, up, whole, solid, soft } = this;
    const seen = this.seen ??= new Uint8Array(n);
    const stack = this.stack ??= new Int32Array(n);
    seen.fill(0);
    let top = 0;
    const visit = (k, link) => {
      if (link < 0 || !whole[link] || seen[k] || solid[k] < 0.1) return;
      seen[k] = 1;
      stack[top++] = k;
    };
    const found = [];
    for (const start of this.list) {
      if (seen[start] || solid[start] < 0.1) continue;
      const members = [];
      let clean = 0;
      stack[top++] = start;
      seen[start] = 1;
      while (top) {
        const k = stack[--top];
        members.push(k);
        clean += 1 - soft[k];
        visit(k + 1, right[k]);
        if (k % gx) visit(k - 1, right[k - 1]);
        visit(k + gx, up[k]);
        if (k >= gx) visit(k - gx, up[k - gx]);
      }
      found.push({ members, clean });
    }
    return found;
  }

  /**
   * Char can't carry the weight of paper. Where only char joins two sound areas,
   * break it between them. Areas smaller than `least` particles are left alone.
   */
  breakBridges(field, least) {
    const { n, gx, right, up, whole, solid, char, a, b, u, v } = this;
    const area = new Uint8Array(n);
    const areas = [];
    const spread = (queue, may) => {
      for (let q = 0; q < queue.length; q++) {
        const k = queue[q];
        const step = (m, link) => {
          if (link < 0 || !whole[link] || area[m] || solid[m] < 0.1 || !may(m)) return;
          area[m] = area[k];
          queue.push(m);
        };
        step(k + 1, right[k]);
        if (k % gx) step(k - 1, right[k - 1]);
        step(k + gx, up[k]);
        if (k >= gx) step(k - gx, up[k - gx]);
      }
      return queue;
    };
    const sound = (k) => char[k] < 0.55;
    for (const k of this.list) {
      if (area[k] || solid[k] < 0.1 || !sound(k) || areas.length > 250) continue;
      area[k] = areas.length + 1;
      areas.push(spread([k], sound));
    }
    const big = areas.filter((m) => m.length >= least);
    if (big.length < 2) { this.strain = 0; return; }
    this.strain = (this.strain ?? 0) + 1;
    if (this.strain < 5) return; // it holds for about half a second
    this.strain = 0;
    for (const m of areas) if (m.length < least) for (const k of m) area[k] = 0;
    spread(big.flat(), () => true); // share the char out between them
    let broke = 0, x = 0, y = 0;
    for (const l of this.active) {
      const i = a[l], j = b[l];
      if (!whole[l] || !area[i] || !area[j] || area[i] === area[j]) continue;
      whole[l] = 0;
      if (!this.structural[l]) continue;
      const mx = (u[i] + u[j]) / 2, my = (v[i] + v[j]) / 2;
      const hx = (v[j] - v[i]) * 0.55, hy = (u[i] - u[j]) * 0.55;
      field.cut(mx - hx, my - hy, mx + hx, my + hy);
      broke++; x += mx; y += my;
    }
    if (broke) field.heard(RIP, x / broke, y / broke, broke);
  }
}
