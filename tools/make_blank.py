"""Draw the blank print that stands for a photo of your own.

Needs Pillow. The app itself does not: the finished image is committed, so
only run this to change it.

  python3 tools/make_blank.py
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
WIDTH, HEIGHT, INK = 1200, 1500, "#24201c"

page = Image.new("RGB", (WIDTH, HEIGHT), "#fbfaf6")
pen = ImageDraw.Draw(page)
font = ImageFont.truetype(str(HERE / "fonts" / "space-mono-bold.ttf"), 140)
x, y = WIDTH / 2, 560
pen.rectangle((x - 210, y - 24, x + 210, y + 24), INK)
pen.rectangle((x - 24, y - 210, x + 24, y + 210), INK)
for i, line in enumerate(("Stays on", "your device")):
    pen.text((x, 1080 + i * 170), line, INK, font, anchor="mm")
page.save(HERE.parent / "static" / "samples" / "blank.png", optimize=True)
