// The small print on the back of a sample that says who made it.
import * as THREE from 'three';
import { kept } from './loading.js';

const SIZE = 0.41, LINE = 0.60; // cm: the letters, and from one line to the next
const MARGIN = 0.72;            // cm from the paper's edges
const RIM = 0.05;               // cm left blank all round, so nothing smears past the texture
const DETAIL = 200;             // pixels per cm

let font;
/** Fetch the lettering. Without it the browser's own does. */
export function loadLettering() {
  font ??= kept('fonts/space-mono.woff2').then((file) => file.arrayBuffer())
    .then((data) => new FontFace('Space Mono', data).load())
    .then((face) => document.fonts.add(face), () => { font = null; });
  return font;
}

/** Set lines of text in the lower left corner of the back.
 *  box: its left and bottom in cm from the middle as seen from behind, and 1 / its width and height. */
export function setCredit(lines, half, box, anisotropy) {
  const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d');
  const lettering = `${SIZE * DETAIL}px "Space Mono", monospace`;
  ctx.font = lettering;
  const wide = Math.max(...lines.map((line) => ctx.measureText(line).width)) / DETAIL + 2 * RIM;
  const high = lines.length * LINE + 2 * RIM;
  canvas.width = Math.ceil(wide * DETAIL);
  canvas.height = Math.ceil(high * DETAIL);
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = lettering; // resizing a canvas resets it
  ctx.fillStyle = '#fff';
  ctx.textBaseline = 'middle';
  lines.forEach((line, i) => ctx.fillText(line, RIM * DETAIL, (RIM + (i + 0.5) * LINE) * DETAIL));
  box.set(MARGIN - RIM - half.x, MARGIN - RIM - half.y, 1 / wide, 1 / high);
  const texture = new THREE.CanvasTexture(canvas);
  texture.anisotropy = anisotropy;
  return texture;
}
