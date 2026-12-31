// The ring that fills while the page loads for the first time. It starts the large downloads side by
// side, before the rest of the code is here to ask for them.

const ring = document.getElementById('loading');
const arc = ring.querySelector('.arc');

export const CARD = 'card.webp';

// Roughly how many bytes each part is, and so how much of the ring it fills.
const CODE = 'main.js';
const sizes = { [CODE]: 6e5, 'textures/ink.png': 2.9e6, 'textures/surface.png': 2.2e6, [CARD]: 1.3e5 };
const total = Object.values(sizes).reduce((a, b) => a + b);
const shares = {}; // how much of each part is here, 0 to 1
const FULL = 0.9;  // a gap is left until the first picture is drawn, so the ring still visibly turns

function arrived(part, share) {
  shares[part] = Math.min(1, share);
  let bytes = 0;
  for (const name in shares) bytes += shares[name] * sizes[name];
  const done = bytes / total;
  arc.style.strokeDashoffset = 1 - Math.max(0.06, done * FULL);
  ring.setAttribute('aria-valuenow', Math.round(done * FULL * 100));
}

async function download(url) {
  const answer = await fetch(url);
  if (!answer.ok) throw new Error(`${url}: ${answer.status}`);
  const length = Number(answer.headers.get('Content-Length')) || sizes[url];
  const reader = answer.body.getReader(), chunks = [];
  let got = 0;
  for (let next; !(next = await reader.read()).done;) {
    chunks.push(next.value);
    arrived(url, (got += next.value.length) / length);
  }
  arrived(url, 1);
  return new Blob(chunks, { type: answer.headers.get('Content-Type') ?? '' });
}

const downloads = new Map();
for (const url in sizes) {
  if (url === CODE) continue;
  const blob = download(url);
  blob.catch(() => {}); // whoever takes it deals with that
  downloads.set(url, blob);
}

/** Use one of the downloads above, once. use: is given an address to load it from. */
export async function withDownload(url, use) {
  const blob = await downloads.get(url).catch((cause) => {
    throw new Error('The picture didn\'t load. Check your connection, then reload.', { cause });
  });
  const address = URL.createObjectURL(blob);
  downloads.delete(url);
  try {
    return await use(address);
  } finally {
    URL.revokeObjectURL(address);
  }
}

/** Take the ring away. */
export function endLoading() {
  ring.classList.add('done');
  setTimeout(() => ring.remove(), 600);
}

/** Say that the page can't start. */
export function failed(error) {
  console.error(error);
  endLoading();
  document.getElementById('message').textContent = 'The page didn\'t finish loading. Check your connection, then reload.';
}

import('./main.js').then(() => arrived(CODE, 1), failed);
