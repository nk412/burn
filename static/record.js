// Records the picture as it is on the screen, with the sound of the fire if that is on, and saves
// it, as an MP4 where the browser can write one and as WebM where it can't. The picture is copied
// to a canvas of its own first, because its size can change while a fire runs and a video's
// can't. Copying every frame also keeps the video going while the fire is paused.
import { finishVideo } from './finish.js';

const RATE = 60;            // frames a second, at most
const LONGEST = 2560;       // pixels along the longer side
const BITS_PER_PIXEL = 0.16; // film grain and fire need far more than most video
const MP4 = ['video/mp4;codecs=avc1.640033', 'video/mp4;codecs=avc1.640028', 'video/mp4;codecs=avc1.4d0028', 'video/mp4;codecs=avc1.42e01f'];
const OTHER = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
const SOUND = { 'video/mp4': ['mp4a.40.2', 'opus'], 'video/webm': ['opus'] }; // ways to store sound, best first
const SOUND_BITS = 192000; // a second: crackles are all detail

/** The first way of recording that this browser has. sound: with a soundtrack. */
function recordingType(sound) {
  const can = (type) => MediaRecorder.isTypeSupported(type);
  for (const type of [...MP4, ...OTHER]) {
    if (!can(type)) continue;
    if (!sound || !type.includes('codecs')) return type;
    const with1 = SOUND[type.split(';')[0]].map((codec) => `${type},${codec}`).find(can);
    if (with1) return with1;
  }
  return null;
}

/** done(error) is called when a recording has been saved, or could not be.
 *  sound: gives the sound to record, from record() until recorded() is called: see sound.js. */
export function createRecorder(view, done, sound) {
  const film = document.createElement('canvas');
  const pen = film.getContext('2d', { alpha: false });
  let recorder = null;

  /** Fill the film with the picture, cutting off what doesn't fit if the window has changed shape. */
  function copy() {
    if (!recorder) return;
    const scale = Math.max(film.width / view.width, film.height / view.height);
    const w = view.width * scale, h = view.height * scale;
    pen.drawImage(view, (film.width - w) / 2, (film.height - h) / 2, w, h);
  }

  function start() {
    if (!globalThis.MediaRecorder || !film.captureStream) throw new Error("This browser can't record video. Try Chrome or Safari.");
    let track = sound.record();
    let type = recordingType(Boolean(track));
    if (!type && track) { // it can record, though not with sound
      track.stop();
      sound.recorded();
      track = null;
      type = recordingType(false);
    }
    if (!type) throw new Error("This browser can't record video. Try Chrome or Safari.");
    const w = view.clientWidth * devicePixelRatio, h = view.clientHeight * devicePixelRatio;
    const scale = Math.min(1, LONGEST / Math.max(w, h));
    film.width = Math.round(w * scale / 2) * 2; // H.264 needs even sizes
    film.height = Math.round(h * scale / 2) * 2;
    const stream = film.captureStream(RATE);
    if (track) stream.addTrack(track);
    let mine;
    try {
      mine = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: Math.round(film.width * film.height * RATE * BITS_PER_PIXEL), audioBitsPerSecond: SOUND_BITS });
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      if (track) sound.recorded();
      throw error;
    }
    const parts = [];
    let failed = null;
    mine.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
    mine.onerror = (e) => { failed = e.error ?? new Error(); };
    mine.onstop = async () => {
      for (const track of stream.getTracks()) track.stop();
      if (track) sound.recorded();
      let problem = null;
      try {
        if (!parts.length) throw failed ?? new Error();
        const video = new Blob(parts, { type: type.split(';')[0] });
        save(await finishVideo(video).catch((error) => {
          console.warn('The video was saved as recorded, so some players may not show its length.', error);
          return video;
        }));
      } catch (error) {
        problem = new Error(error.message || "The recording couldn't be saved.");
      }
      if (recorder === mine) recorder = null;
      done(problem);
    };
    recorder = mine;
    copy();
    mine.start(1000);
  }

  // Nothing is drawn while the tab is out of sight, so leave that time out.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && recorder?.state === 'recording') recorder.pause();
    else if (!document.hidden && recorder?.state === 'paused') recorder.resume();
  });

  return {
    get running() { return recorder !== null; },
    start,
    stop() {
      const mine = recorder;
      recorder = null;
      if (mine && mine.state !== 'inactive') mine.stop();
    },
    copy,
  };
}

/** Save the picture as it is right now. */
export async function takePhoto(view) {
  const photo = await new Promise((done) => view.toBlob(done, 'image/jpeg', 0.95));
  if (!photo) throw new Error("The photo couldn't be saved.");
  save(photo);
}

const ENDINGS = { 'image/jpeg': 'jpg', 'video/mp4': 'mp4', 'video/webm': 'webm' };

function save(file) {
  const now = new Date(), two = (n) => String(n).padStart(2, '0');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = `burn-${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}.${ENDINGS[file.type]}`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
