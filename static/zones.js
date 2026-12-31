// Sorts the sheet by how much work it takes to draw, and lists its triangles in that order.
//   untouched: nothing burnt within reach, so its look needs no burn at all
//   warm: still whole, but toasted from nearby
//   burnt: may have holes or char, so its inner layers can show too
//   gone: a hole, or paper that has come loose and is drawn on its own
// The look never depends on this: every margin is wider than the shader looks, with room for
// how far the fire gets before the next sorting.
import { BLOCK } from './burn.js';

const EVERY = 3;            // steps between sortings
const NEARBY = 8, BESIDE = 2; // blocks: how far toasting and ragged holes can reach
const UNTOUCHED = 0, WARM = 1, BURNT = 2, GONE = 3;

/** Spread every mark in a grid this many cells each way. */
function widen(from, to, spare, w, h, by) {
  for (let y = 0; y < h; y++) {
    let left = 0;
    for (let x = 0; x < Math.min(by, w); x++) left += from[y * w + x];
    for (let x = 0; x < w; x++) {
      if (x + by < w) left += from[y * w + x + by];
      spare[y * w + x] = left ? 1 : 0;
      if (x - by >= 0) left -= from[y * w + x - by];
    }
  }
  for (let x = 0; x < w; x++) {
    let above = 0;
    for (let y = 0; y < Math.min(by, h); y++) above += spare[y * w + x];
    for (let y = 0; y < h; y++) {
      if (y + by < h) above += spare[(y + by) * w + x];
      to[y * w + x] = above ? 1 : 0;
      if (y - by >= 0) above -= spare[(y - by) * w + x];
    }
  }
}

/** meshes: the same sheet cut into finer or coarser squares, finest first. Each has nx, ny (squares
 *  across and up), all (the triangles of every layer), layers (where each layer of squares starts:
 *  front, back, inner, inner) and edge (where the cut edge starts, two triangles to a square). */
export function createZones(meshes) {
  const index = new Uint32Array(meshes[0].all.length);
  const ends = [0, 0, 0]; // where the triangles of each kind end
  let field = null, w = 0, h = 0, hot, scorched, hole, holeBefore, near, beside, paper, solid, spare, age = 0;
  let mesh, nx, ny, count, kind, before, loose, away, rim;
  let labels = null, gx = 0, gy = 0;

  function use(which) {
    mesh = which;
    ({ nx, ny } = mesh);
    count = nx * ny;
    kind = new Uint8Array(count);
    before = new Uint8Array(count).fill(255);
    loose = new Uint8Array(count);
    away = new Uint8Array(count);
    rim = []; // the square of the mesh next to each piece of the cut edge
    for (let i = 0; i < nx; i++) rim.push(i);
    for (let j = 0; j < ny; j++) rim.push(j * nx + nx - 1);
    for (let i = 0; i < nx; i++) rim.push((ny - 1) * nx + nx - 1 - i);
    for (let j = 0; j < ny; j++) rim.push((ny - 1 - j) * nx);
    if (labels) findLoose();
  }
  use(meshes[0]);

  /** Which squares have paper in them that has come loose, and which have nothing else. */
  function findLoose() {
    for (let j = 0; j < ny; j++) {
      const y0 = Math.max(0, Math.floor(j / ny * (gy - 1)) - 1), y1 = Math.min(gy - 1, Math.ceil((j + 1) / ny * (gy - 1)) + 1);
      for (let i = 0; i < nx; i++) {
        const x0 = Math.max(0, Math.floor(i / nx * (gx - 1)) - 1), x1 = Math.min(gx - 1, Math.ceil((i + 1) / nx * (gx - 1)) + 1);
        let any = 0, every = 1;
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { if (labels[y * gx + x]) any = 1; else every = 0; }
        loose[j * nx + i] = any;
        away[j * nx + i] = every;
      }
    }
  }

  /** Look at the burn, a block of cells at a time. Paper never recovers, so marks stay. */
  function look() {
    const { pixels, browned } = field;
    holeBefore.set(hole);
    for (let y = 0; y < h; y++) {
      const j0 = y * BLOCK, j1 = Math.min(field.ny, j0 + BLOCK);
      for (let x = 0; x < w; x++) {
        const b = y * w + x;
        if (hole[b]) continue;
        const i0 = x * BLOCK, i1 = Math.min(field.nx, i0 + BLOCK);
        let warm = hot[b], burnt = scorched[b], left = 0;
        for (let j = j0; j < j1; j++) {
          for (let p = (j * field.nx + i0) * 4, end = (j * field.nx + i1) * 4; p < end; p += 4) {
            const t = pixels[p], fuel = pixels[p + 1], c = pixels[p + 2], s = Math.max(pixels[p + 3], browned[p >> 2] >> 1);
            if (t > 2 || fuel < 255 || c < 255 || s > 0) warm = 1;
            if (t > 25 || fuel < 255 || c < 255 || s > 90) burnt = 1;
            left |= c;
          }
        }
        hot[b] = warm;
        scorched[b] = burnt;
        if (!left) hole[b] = 1;
      }
    }
  }

  function sort() {
    if (!field) kind.fill(UNTOUCHED);
    else {
      widen(hot, near, spare, w, h, NEARBY);
      widen(scorched, beside, spare, w, h, BESIDE);
      // A hole counts once it was there last time too, as slow motion shows moments before the latest.
      for (let b = 0; b < hole.length; b++) paper[b] = holeBefore[b] ? 0 : 1;
      widen(paper, solid, spare, w, h, BESIDE);
      for (let j = 0; j < ny; j++) {
        const y = Math.min(h - 1, Math.floor((j + 0.5) / ny * field.ny / BLOCK)) * w;
        for (let i = 0; i < nx; i++) {
          const b = y + Math.min(w - 1, Math.floor((i + 0.5) / nx * field.nx / BLOCK)), q = j * nx + i;
          kind[q] = !solid[b] || away[q] ? GONE : beside[b] || loose[q] ? BURNT : near[b] ? WARM : UNTOUCHED;
        }
      }
    }
    let same = true;
    for (let q = 0; q < count; q++) if (kind[q] !== before[q]) { same = false; break; }
    if (same) return false;
    before.set(kind);
    const { all, layers, edge } = mesh;
    let o = 0;
    for (let k = UNTOUCHED; k <= BURNT; k++) {
      for (let l = 0; l < (k === BURNT && mesh === meshes[0] ? 4 : 2); l++) { // the inside is too thin to see from afar
        for (let q = 0; q < count; q++) {
          if (kind[q] !== k) continue;
          const from = layers[l] + q * 6;
          for (let s = 0; s < 6; s++) index[o++] = all[from + s];
        }
        if (l !== 1) continue;
        for (let e = 0; e < rim.length; e++) {
          if (kind[rim[e]] !== k) continue;
          for (let s = 0; s < 6; s++) index[o++] = all[edge + e * 6 + s];
        }
      }
      ends[k] = o;
    }
    return true;
  }

  return {
    index, ends,
    /** Start again with a whole sheet. */
    reset() {
      field = labels = null;
      loose.fill(0);
      away.fill(0);
      return sort();
    },
    /** Change to another of the meshes. True if the triangles have changed. */
    choose(which) {
      if (which === mesh) return false;
      use(which);
      return sort();
    },
    watch(burn) {
      field = burn;
      w = Math.ceil(field.nx / BLOCK);
      h = Math.ceil(field.ny / BLOCK);
      [hot, scorched, hole, holeBefore, near, beside, paper, solid, spare] = Array.from({ length: 9 }, () => new Uint8Array(w * h));
      age = 0;
    },
    /** of: which piece each particle belongs to, 0 for the print itself. */
    relabel(of, across, up) {
      labels = of;
      gx = across;
      gy = up;
      findLoose();
      age = 0;
    },
    /** Call after every step. True if the triangles have changed. */
    update() {
      if (age++ % EVERY) return false;
      look();
      return sort();
    },
  };
}
