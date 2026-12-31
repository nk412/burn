"""Generate the tileable paper textures in static/textures.

Needs numpy and Pillow. The app itself does not: the generated PNGs are
committed, so only run this to change the look of the paper.

  python3 tools/make_textures.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

N = 1024
TILE_MM = 50.0  # must match GRAIN_TILE_CM in static/print.js
SLOPE_RANGE = 0.5  # slopes are stored as [-0.5, 0.5]; must match print.js
OUT = Path(__file__).resolve().parent.parent / "static" / "textures"

rng = np.random.default_rng(412)
freq = np.fft.fftfreq(N, d=TILE_MM / N)  # cycles per mm
FX, FY = np.meshgrid(freq, freq)
F = np.hypot(FX, FY)


def band(wavelength_mm, width):
    """Tileable noise around one feature size, normalised to unit variance."""
    centre = 1.0 / wavelength_mm
    gain = np.exp(-0.5 * (np.log(np.maximum(F, 1e-6) / centre) / width) ** 2)
    gain[0, 0] = 0
    spectrum = np.fft.fft2(rng.standard_normal((N, N))) * gain
    h = np.fft.ifft2(spectrum).real
    return h / h.std()


def slopes(h):
    s = np.fft.fft2(h)
    return (np.fft.ifft2(s * 2j * np.pi * FX).real,
            np.fft.ifft2(s * 2j * np.pi * FY).real)


def to_byte(a):
    return np.clip(np.round(a * 255), 0, 255).astype(np.uint8)


# Height in mm: the pebble of a matte emulsion, finer tooth, and faint mottle.
height = 0.0033 * band(0.36, 0.34) + 0.0011 * band(0.15, 0.30) + 0.0022 * band(4.0, 0.5)
sx, sy = slopes(height)
print("rms slope", np.sqrt((sx**2 + sy**2).mean()))

# Blue holds the squared slope. Its mip levels minus the squared mean slope give
# the variance the mips averaged away, which the shader turns into roughness.
surface = np.stack([sx / (2 * SLOPE_RANGE) + 0.5,
                    sy / (2 * SLOPE_RANGE) + 0.5,
                    (sx**2 + sy**2) / SLOPE_RANGE**2], axis=-1)

# Dye density noise, one channel each for cyan, magenta and yellow.
ink = np.stack([0.5 + 0.16 * (0.75 * band(0.13, 0.35) + 0.35 * band(0.5, 0.5))
                for _ in range(3)], axis=-1)

OUT.mkdir(parents=True, exist_ok=True)
Image.fromarray(to_byte(surface)).save(OUT / "surface.png", optimize=True)
Image.fromarray(to_byte(ink)).save(OUT / "ink.png", optimize=True)
