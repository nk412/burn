// The sound of the fire. Every step of the simulation says what just happened (how much flame
// there is, where char cracked, what tore off), and sound-player.js plays that on the audio thread
// with the crackles and the rumble of a real fire. So what is heard is what is seen.
//
// A browser lets a page make sound only once it has been touched, so the first press starts it.
import { HEAD, EACH } from './sound-player.js';
import { kept } from './loading.js';

const PLAYER = new URL('./sound-player.js', import.meta.url);
const RECORDINGS = ['sounds/crackles.wav', 'sounds/flames.wav']; // made by tools/make_sounds.py
const REST_AFTER = 4000; // ms of silence before the sound card is let go
const WIDTH = 0.85;      // how far to one side the edge of the picture is heard
const MOST = 96;         // sounds in a step, at most

/** How loud a thing is from `far` times as far off as the whole print is seen from. In life half as
 *  far is twice as loud. Here it is less than that, or a close-up would drown out everything else. */
const hearing = (far) => Math.min(2.4, Math.max(0.45, far ** -0.6));

/** button: turns the sound on and off. It stays hidden where the browser can't make the sound. */
export function createSound(button) {
  const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  const able = Boolean(Context && globalThis.AudioWorkletNode); // only a page served securely may run code on the audio thread
  let context = null, player = null, level = null, tape = null;
  let on = true;
  let last = 0;         // when a step was last heard
  let taping = false;   // a recording needs the sound to keep running through any silence
  try { on = localStorage.getItem('sound') !== 'off'; } catch { /* it starts on */ }

  /** Call from a press or a key: make the sound ready, and let it play. */
  function wake() {
    if (!on || !able) return;
    if (!context) {
      context = new Context({ latencyHint: 'interactive' });
      level = context.createGain();
      level.connect(context.destination);
      const recordings = Promise.all(RECORDINGS.map((url) => kept(url).then((file) => file.arrayBuffer())));
      Promise.all([recordings, context.audioWorklet.addModule(PLAYER)]).then(([[crackles, flames]]) => {
        const node = new AudioWorkletNode(context, 'fire', { numberOfInputs: 0, outputChannelCount: [2] });
        node.port.postMessage({ crackles, flames }, [crackles, flames]);
        node.connect(level);
        player = node;
      }).catch((error) => console.warn('No sound:', error));
      last = performance.now(); // the first press is what lets it play at all, so play now
      setInterval(rest, 1000);
    }
    if (context.state !== 'running' && performance.now() - last < REST_AFTER) context.resume().catch(() => {});
  }

  /** Let go of the sound card once the fire has been silent for a while. */
  function rest() {
    if (context.state === 'running' && !taping && performance.now() - last > REST_AFTER) context.suspend().catch(() => {});
  }

  function setOn(value) {
    on = value;
    button.setAttribute('aria-pressed', String(on));
    try { localStorage.setItem('sound', on ? 'on' : 'off'); } catch { /* it lasts until the page is closed */ }
    if (level) level.gain.setTargetAtTime(on ? 1 : 0, context.currentTime, 0.03);
    if (on) wake();
  }

  button.hidden = !able;
  button.setAttribute('aria-pressed', String(on));
  button.addEventListener('click', () => setOn(!on));
  for (const type of ['pointerdown', 'pointerup', 'keydown', 'touchend']) addEventListener(type, wake, { capture: true, passive: true });

  return {
    /**
     * One step of the fire at full speed. heard: what blaze.js noted of it. seconds: how long the step was.
     * eye: where the camera is. tan: half the height of the view, for each cm from it. aspect: of the
     * view. fit: how far away the camera stands to see the whole print.
     */
    hear(heard, seconds, eye, tan, aspect, fit) {
      if (!on || !context) return;
      last = performance.now();
      if (context.state !== 'running') context.resume().catch(() => {});
      if (!player) return;
      const { events, flame, centre } = heard;
      const count = Math.min(MOST, events.length / 5);
      const note = new Float32Array(HEAD + count * EACH);
      // Paper can't burn without a flame, so a measurement that says it does has failed.
      const measured = flame.known && (flame.amount > 0 || heard.flaming < 0.5);
      const from = measured && flame.amount > 0 ? flame : centre;
      const side = (x, z) => Math.max(-1.3, Math.min(1.3, (x - eye.x) / (Math.max(1, eye.z - z) * tan * aspect))) * WIDTH;
      const away = (x, y, z) => Math.hypot(x - eye.x, y - eye.y, z - eye.z);
      note[0] = seconds;
      note[1] = measured ? flame.amount : -1;
      note[2] = heard.flaming;
      note[3] = side(from.x, from.z);
      note[4] = from === flame ? flame.wide / (Math.max(1, eye.z - from.z) * tan * aspect) : 0.2;
      note[5] = hearing(away(from.x, from.y, from.z) / fit);
      for (let i = 0, o = HEAD; i < count; i++, o += EACH) {
        const e = i * 5, x = events[e + 1], y = events[e + 2], z = events[e + 3];
        note[o] = events[e];
        note[o + 1] = events[e + 4];
        note[o + 2] = side(x, z);
        note[o + 3] = hearing(away(x, y, z) / fit);
      }
      player.port.postMessage(note, [note.buffer]);
    },

    /** The sound as a track for a recording, or null if there is none to record. Call from a press. */
    record() {
      wake();
      if (!on || !context) return null;
      if (!tape) {
        tape = context.createMediaStreamDestination();
        level.connect(tape);
      }
      const track = tape.stream.getAudioTracks()[0]?.clone() ?? null; // a copy, as the recording stops its tracks when it ends
      if (track) {
        taping = true;
        context.resume().catch(() => {});
      }
      return track;
    },
    /** The recording is over. */
    recorded() { taping = false; },
  };
}
