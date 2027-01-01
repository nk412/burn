"""Cut the sounds in static/sounds out of a recording of a fire.

A recording of a fire is two things at once: a low rumble from the flames, and a crackle now
and then, which is a bright click or a short run of them. This takes them apart, so that the
app can play a crackle when something cracks and turn the rumble up and down with the flames.

  crackles.wav  each crackle on its own, quietest first, with a marker (a cue point) at the
                start of each. Any audio editor shows them.
  flames.wav    the rumble alone, with its end joined to its start so that it can go round.

Needs numpy, scipy and ffmpeg. The app itself does not: the sounds are committed, so only run
this to make them from another recording.

  python3 tools/make_sounds.py recording.mp3
"""
import struct
import subprocess
import sys
from pathlib import Path

import numpy as np
from scipy import signal

RATE = 44100          # of the recording as it is read, and of the crackles
FLAMES_RATE = 4000    # the rumble has nothing above a few hundred Hz, so it needs few samples
ABOVE = 900           # Hz. A crackle is nearly all above this, and the rumble nearly all below
RUMBLE = 350          # Hz. What the flames keep
KEEP = 600            # Hz. What a crackle keeps, so that none brings a bit of rumble with it
LEAST = 2.6           # a crackle has to be this many times louder than the hiss it stands in
APART = 0.006         # s. Knocks closer together than this are one crackle
LONGEST = 0.14        # s of any one crackle
JOIN = 0.7            # s over which the end of the rumble is blended into its start
OUT = Path(__file__).resolve().parent.parent / "static" / "sounds"


def read(path):
    """The recording as floats from -1 to 1, one column for each ear, without the silence at its ends."""
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "2", "-ar", str(RATE), "-"],
                         check=True, capture_output=True).stdout
    sound = np.frombuffer(raw, dtype="<f4").reshape(-1, 2).astype(np.float64)
    heard = np.where(np.abs(sound).max(axis=1) > 1e-5)[0]
    return sound[heard[0]:heard[-1] + 1]


def smooth(x, hertz):
    return signal.sosfiltfilt(signal.butter(2, hertz, "lowpass", fs=RATE, output="sos"), x)


def crackles(sound):
    """Each crackle as a short mono sound, quietest first."""
    bright = signal.sosfilt(signal.butter(4, ABOVE, "highpass", fs=RATE, output="sos"), sound, axis=0)
    level = np.abs(bright).max(axis=1)
    slow = smooth(level, 250)  # follows a crackle as it dies away
    hiss = np.median(slow)
    # Stretches that stand out of the hiss, joined up where they are close together.
    out = np.flatnonzero(slow > hiss * LEAST)
    starts = [out[0]]
    ends = []
    for a, b in zip(out[:-1], out[1:]):
        if b - a > APART * RATE:
            ends.append(a)
            starts.append(b)
    ends.append(out[-1])

    clean = signal.sosfilt(signal.butter(4, KEEP, "highpass", fs=RATE, output="sos"), sound, axis=0)
    found = []
    for start, end in zip(starts, ends):
        peak = level[start:end + 1].max()
        if peak < hiss * LEAST * 2.5:
            continue  # a swell in the hiss, not a knock
        # From just before its first knock to where it has died away.
        first = start + np.argmax(level[start:end + 1] > peak * 0.1)
        a = max(0, first - int(0.0012 * RATE))
        b = min(len(level), end + int(0.002 * RATE), a + int(LONGEST * RATE))
        ear = np.argmax(np.abs(bright[a:b]).max(axis=0))  # the ear it was nearer to
        grain = clean[a:b, ear].copy()
        rise = min(len(grain) // 4, int(0.0005 * RATE))
        fall = int(np.clip(len(grain) * 0.3, 0.001 * RATE, 0.02 * RATE))
        grain[:rise] *= 0.5 - 0.5 * np.cos(np.pi * np.arange(rise) / rise)
        grain[-fall:] *= 0.5 + 0.5 * np.cos(np.pi * np.arange(fall) / fall)
        found.append(grain)
    found.sort(key=lambda g: np.abs(g).max())
    return found


def flames(sound):
    """The rumble, as one loop."""
    low = signal.sosfiltfilt(signal.butter(8, RUMBLE, "lowpass", fs=RATE, output="sos"), sound.mean(axis=1))
    low = signal.resample_poly(low, FLAMES_RATE, RATE)
    # Hold back the few moments that are much louder than the rest, or each would be heard to
    # come round again.
    size = signal.sosfiltfilt(signal.butter(2, 4, "lowpass", fs=FLAMES_RATE, output="sos"), np.abs(low))
    usual = np.median(size)
    low *= np.minimum(1, (usual * 1.6 / np.maximum(size, 1e-9)) ** 0.7)
    join = int(JOIN * FLAMES_RATE)
    t = np.linspace(0, np.pi / 2, join)
    loop = low[:-join].copy()
    loop[:join] = loop[:join] * np.sin(t) + low[-join:] * np.cos(t)  # the two are unrelated, so this keeps the loudness even
    return loop


def wav(path, sound, rate, marks=()):
    """Write a mono 16-bit file, with a cue point at each of `marks`."""
    data = np.round(np.clip(sound, -1, 1) * 32767).astype("<i2").tobytes()
    chunks = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16) + b"data" + struct.pack("<I", len(data)) + data
    if len(marks):
        cues = b"".join(struct.pack("<II4sIII", i + 1, at, b"data", 0, 0, at) for i, at in enumerate(marks))
        chunks += b"cue " + struct.pack("<II", 4 + len(cues), len(marks)) + cues
    path.write_bytes(b"RIFF" + struct.pack("<I", 4 + len(chunks)) + b"WAVE" + chunks)


def main():
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    sound = read(sys.argv[1])
    OUT.mkdir(exist_ok=True)

    grains = crackles(sound)
    loudest = max(np.abs(g).max() for g in grains)
    marks = np.cumsum([0] + [len(g) for g in grains[:-1]])
    wav(OUT / "crackles.wav", np.concatenate(grains) * 0.9 / loudest, RATE, marks)
    seconds = sum(len(g) for g in grains) / RATE
    print(f"crackles.wav: {len(grains)} crackles, {seconds:.2f} s, from {min(len(g) for g in grains) / RATE * 1000:.1f} to {max(len(g) for g in grains) / RATE * 1000:.0f} ms each")

    loop = flames(sound)
    wav(OUT / "flames.wav", loop * 0.125 / np.sqrt(np.mean(loop ** 2)), FLAMES_RATE)
    print(f"flames.wav: {len(loop) / FLAMES_RATE:.2f} s of rumble")


if __name__ == "__main__":
    main()
