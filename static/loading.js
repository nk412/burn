// The ring that fills while the page loads for the first time. It starts the large downloads side by
// side, before the rest of the code is here to ask for them. The samples are among them and are kept,
// so once the ring has gone the page needs no connection.

const ring = document.getElementById('loading');
const arc = ring.querySelector('.arc');

export const CARD = 'card.webp';

// Roughly how many bytes each part is, and so how much of the ring it fills.
const CODE = 'main.js';
const needed = { [CODE]: 6e5, 'textures/ink.png': 2.9e6, 'textures/surface.png': 2.2e6, [CARD]: 1.3e5 };
const extras = { // the page can start without these
  'samples/raised-hands.jpg': 3.9e5, 'samples/incense.jpg': 4.7e5, 'samples/two-women.jpg': 1.4e5, 'samples/blank.png': 3.3e4,
  'fonts/space-mono.woff2': 1.7e4, 'sounds/crackles.wav': 8.4e4, 'sounds/flames.wav': 5.9e4,
};
const sizes = { ...needed, ...extras };
const total = Object.values(sizes).reduce((a, b) => a + b);
const shares = {}; // how much of each part is here, 0 to 1
const FULL = 0.94; // the last of the ring fills once the first picture is drawn
const STALLED = 20000; // ms without a byte before giving up on an extra
const EXTRAS_WAIT = 8000; // ms the page waits for the extras once all else is ready

function arrived(part, share) {
  if (!(part in sizes)) return;
  shares[part] = Math.min(1, share);
  let bytes = 0;
  for (const name in shares) bytes += shares[name] * sizes[name];
  const done = bytes / total;
  arc.style.strokeDashoffset = 1 - done * FULL;
  ring.setAttribute('aria-valuenow', Math.round(done * FULL * 100));
}

/** patience: ms to go without a byte before giving up. */
async function download(url, patience = Infinity) {
  const quit = new AbortController();
  let timer;
  const wait = () => {
    clearTimeout(timer);
    if (patience < Infinity) timer = setTimeout(() => quit.abort(), patience);
  };
  wait();
  try {
    return await receive(url, quit.signal, wait);
  } finally {
    clearTimeout(timer);
  }
}

async function receive(url, signal, heard) {
  const answer = await fetch(url, { signal });
  if (!answer.ok) throw new Error(`${url}: ${answer.status}`);
  const length = Number(answer.headers.get('Content-Length')) || sizes[url];
  const reader = answer.body.getReader(), chunks = [];
  let got = 0;
  for (let next; !(next = await reader.read()).done;) {
    heard();
    chunks.push(next.value);
    arrived(url, (got += next.value.length) / length);
  }
  arrived(url, 1);
  return new Blob(chunks, { type: answer.headers.get('Content-Type') ?? '' });
}

const downloads = new Map();
for (const url in needed) {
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

/** A file that stays at hand once it is here. Asked for again if it didn't come before. */
export function kept(url) {
  let blob = downloads.get(url);
  if (!blob) {
    blob = download(url, STALLED);
    blob.catch(() => downloads.delete(url));
    downloads.set(url, blob);
  }
  return blob;
}
// They come after the rest, or on a slow connection they would hold it up.
const extrasDone = Promise.allSettled([...downloads.values()]).then(() => Promise.allSettled(Object.keys(extras).map(kept)));

/** Wait for the extras, but not for ever. */
export const extrasHere = () => Promise.race([extrasDone, new Promise((done) => setTimeout(done, EXTRAS_WAIT))]);

/** Fill the ring and take it away. */
export function endLoading() {
  arc.style.strokeDashoffset = 0;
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
