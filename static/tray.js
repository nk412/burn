// The small prints dealt out in front of the wall between burns. Pick one and it comes forward
// to where the real print takes its place.
import * as THREE from 'three';
import { BORDER, sheetHalfSize } from './print.js';
import { OUTLINE } from './layers.js';
import { sheetHeight } from './sheet.js';
import { BEAM } from './beam.js';

const LONG = 1024;       // pixels along the longer side of a small print
const LARGEST = 0.42;    // of a full print
const GAP = 2.2;         // cm between prints, before they are made small
const TILTS = [-0.045, 0.035, -0.02, 0.055, -0.035, 0.025];
const LEANT = { yaw: -0.16, pitch: -0.09 };

/** An image on photo paper, white margin and all. source: anything a canvas can draw. */
export function smallPrint(source) {
  const half = sheetHalfSize(source.width / source.height);
  const scale = LONG / (2 * Math.max(half.x, half.y)), margin = BORDER * scale;
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(2 * half.x * scale);
  canvas.height = Math.round(2 * half.y * scale);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, margin, margin, canvas.width - 2 * margin, canvas.height - 2 * margin);
  return { canvas, half };
}

const easeOut = (t) => 1 - (1 - t) ** 3;
const easeIn = (t) => t * t;
const easeBoth = (t) => t * t * (3 - 2 * t);

/** element: holds a button over each print, for pointers, keys and screen readers alike. */
export function createTray(scene, element, { still, onPick }) {
  const spot = { value: 0 };
  let prints = [];
  let size = { w: 0, h: 0, pixels: 1 };
  let open = false;

  function material(canvas) {
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = 8;
    // Blacks, sheen and beam are as on the real print, so nothing changes when that takes over.
    const paper = new THREE.MeshStandardMaterial({ map, color: new THREE.Color(0.875, 0.876, 0.866), side: THREE.DoubleSide });
    const chosen = { value: 0 }; // 0..1: in the row all get the full beam, or the outer ones would be too dark
    paper.userData.chosen = chosen;
    paper.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, { uSpot: spot, uChosen: chosen });
      shader.fragmentShader = `uniform float uSpot, uChosen;\n${BEAM}${shader.fragmentShader}`
        .replace('#include <map_fragment>', `
          vec3 photo = gl_FrontFacing ? texture2D(map, vMapUv).rgb : vec3(1.0); // the back is bare paper
          diffuseColor.rgb = mix(vec3(0.0125, 0.0120, 0.0125), diffuse, photo);`)
        .replace('#include <roughnessmap_fragment>', 'float roughnessFactor = mix(0.47, 0.55, dot(photo, vec3(0.2126, 0.7152, 0.0722)));')
        .replace('#include <aomap_fragment>', 'reflectedLight.directDiffuse += diffuseColor.rgb * BEAM_COLOUR * uSpot * mix(1.0, beamAt(cameraPosition - vViewPosition), uChosen) * max(0.0, dot(normal, TO_BEAM));')
        .replace('#include <opaque_fragment>', '#include <opaque_fragment>\ngl_FragColor.a = 1.0 / vViewPosition.z;'); // the camera needs depth
    };
    return paper;
  }

  function sheet(half) {
    const g = new THREE.PlaneGeometry(2 * half.x, 2 * half.y, 14, 18), p = g.attributes.position;
    for (let i = 0; i < p.count; i++) p.setZ(i, sheetHeight(p.getX(i), p.getY(i)));
    g.computeVertexNormals();
    return g;
  }

  function add(item, i) {
    const mesh = new THREE.Mesh(sheet(item.half), material(item.canvas));
    mesh.layers.enable(OUTLINE); // it casts a shadow on the wall
    mesh.visible = false;
    scene.add(mesh);
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-label', item.label);
    element.append(button);
    const print = { item, mesh, button, tilt: TILTS[i % TILTS.length], place: null, home: null, path: null, lift: 0, near: false };
    button.addEventListener('click', () => { if (open && !prints.some((p) => p.chosen)) onPick(item); });
    for (const [type, near] of [['pointerenter', true], ['pointerleave', false], ['focus', true], ['blur', false]]) {
      button.addEventListener(type, () => { print.near = near; });
    }
    return print;
  }

  function remove({ mesh, button }) {
    scene.remove(mesh);
    mesh.geometry.dispose();
    mesh.material.map.dispose();
    mesh.material.dispose();
    button.remove();
  }

  function clear() {
    prints.forEach(remove);
    prints = [];
  }

  /** Rows of prints as large as fit, a little above the middle to leave room for the controls. */
  function arrange() {
    const { w, h } = size, n = prints.length;
    const across = w > h ? n : Math.ceil(n / 2);
    const rows = [];
    for (let i = 0; i < n; i += across) rows.push(prints.slice(i, i + across));
    const wide = (row) => row.reduce((sum, p) => sum + 2 * p.item.half.x, GAP * (row.length - 1));
    const tall = (row) => Math.max(...row.map((p) => 2 * p.item.half.y));
    const highest = rows.reduce((sum, row) => sum + tall(row), GAP * (rows.length - 1));
    const scale = Math.min(LARGEST, w * 0.88 / Math.max(...rows.map(wide)), h * 0.72 / highest);
    let y = h * 0.05 + highest * scale / 2;
    for (const row of rows) {
      let x = -wide(row) * scale / 2;
      y -= tall(row) * scale / 2;
      for (const p of row) {
        x += p.item.half.x * scale;
        p.home = { x, y, z: 0, scale, ...LEANT, roll: p.tilt };
        x += (p.item.half.x + GAP) * scale;
      }
      y -= (tall(row) / 2 + GAP) * scale;
    }
  }

  const go = (print, to, seconds, curve, delay = 0) => new Promise((done) => {
    print.path = { from: { ...print.place }, to, seconds: still.matches ? 0 : seconds, curve, wait: still.matches ? 0 : delay, t: 0, done };
  });

  function pose(print) {
    const { mesh, place, lift } = print;
    mesh.position.set(place.x, place.y, place.z + lift * 1.4);
    mesh.rotation.set(place.pitch * (1 - 0.6 * lift), place.yaw * (1 - 0.6 * lift), place.roll * (1 - lift));
    mesh.scale.setScalar(place.scale * (1 + 0.07 * lift));
    mesh.updateMatrixWorld();
  }

  function cover(print) {
    const { x, y, scale } = print.home, { half } = print.item, k = size.pixels;
    Object.assign(print.button.style, {
      left: `${(x - half.x * scale + size.w / 2) * k}px`, top: `${(size.h / 2 - y - half.y * scale) * k}px`,
      width: `${2 * half.x * scale * k}px`, height: `${2 * half.y * scale * k}px`,
    });
  }

  return {
    get open() { return open; },
    /** Strength of the beam on the prints. */
    set spot(value) { spot.value = value; },
    /** Clear the wall, ready for prints. */
    begin() { clear(); open = true; element.hidden = false; },
    focus() { prints[0]?.button.focus(); },

    /** items: [{ key, label, canvas, half }]. */
    deal(items) {
      clear();
      prints = items.map(add);
      if (size.h) arrange();
      prints.forEach((p, i) => {
        p.place = { ...p.home, y: -size.h * 0.8, x: p.home.x * 0.4, z: 14, yaw: 0.5, pitch: 0.7, roll: p.tilt * 12 };
        p.mesh.visible = true;
        cover(p);
        go(p, p.home, 0.6, easeOut, i * 0.09);
      });
    },

    /** Bring one forward to where a full print stands, tilted like it, and let the rest drop. */
    pick(key, { yaw, pitch }) {
      let arrived = Promise.resolve();
      for (const p of prints) {
        p.near = false;
        p.button.disabled = true;
        if (p.item.key === key) {
          p.chosen = true;
          arrived = go(p, { x: 0, y: 0, z: 0, scale: 1, yaw, pitch, roll: 0 }, 0.6, easeBoth);
        } else go(p, { ...p.place, y: -size.h * 0.9, z: p.place.z - 5, pitch: 0.8, roll: p.tilt * 14 }, 0.5, easeIn, Math.random() * 0.1);
      }
      return arrived;
    },

    /** Put another image on a print, such as a photo of one's own on the blank one. */
    swap(key, item) {
      const i = prints.findIndex((p) => p.item.key === key), old = prints[i];
      if (!old) return;
      const { mesh } = old;
      mesh.geometry.dispose();
      mesh.material.map.dispose();
      mesh.material.dispose();
      mesh.geometry = sheet(item.half);
      mesh.material = material(item.canvas);
      old.item = item;
    },

    /** Take away the chosen print. The rest finish falling. */
    close() {
      open = false;
      element.hidden = true;
      prints.filter((p) => p.chosen).forEach(remove);
      prints = prints.filter((p) => !p.chosen);
    },

    /** view: { w, h } in cm of what shows at the prints, and how many screen pixels a cm is. True while anything moves. */
    step(dt, view) {
      if (!open && !prints.length) return false;
      const changed = Math.abs(view.w - size.w) > 0.01 || Math.abs(view.h - size.h) > 0.01 || view.pixels !== size.pixels;
      size = view;
      if (changed && open && prints.length && !prints.some((p) => p.chosen)) {
        arrange();
        for (const p of prints) {
          if (p.path) p.path.to = p.home;
          else p.place = { ...p.home };
          cover(p);
        }
      }
      let moving = changed;
      for (const p of prints) {
        const lift = p.near ? 1 : 0;
        if (Math.abs(lift - p.lift) > 0.002) { p.lift += (lift - p.lift) * (1 - Math.exp(-dt * 16)); moving = true; } else p.lift = lift;
        if (p.path) {
          moving = true;
          const { path } = p;
          if (path.wait > 0) path.wait -= dt;
          else {
            path.t = path.seconds ? Math.min(1, path.t + dt / path.seconds) : 1;
            const k = path.curve(path.t);
            for (const name of Object.keys(path.to)) p.place[name] = path.from[name] + (path.to[name] - path.from[name]) * k;
            if (p.chosen) {
              p.mesh.material.userData.chosen.value = k;
              p.place.z += 7 * Math.sin(Math.PI * k); // in front of the ones falling
            }
            if (path.t === 1) { p.path = null; path.done(); }
          }
        }
        pose(p);
      }
      if (!open && prints.every((p) => !p.path)) clear();
      return moving;
    },
  };
}
