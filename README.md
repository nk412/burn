<p align="center"><b><i>Burn After Viewing</i></b></p>

<p align="center">
  <img src="docs/hero.webp" width="100%" alt="A portrait print burning against a dark background">
</p>

An attempt at a photorealistic, real-time, interactive simulation of burning paper. Try it [here](https://burn.nk412.com).

Built over a day by driving Opus 5.6. Over a dozen stock videos of burning paper were studied to pull out the little details.

**Put together, it burns hotter than the sum of its parts.**
<p align="center">
  <img src="docs/daylight.jpg" width="100%" alt="A print of two women burning with the lights on, in front of a mustard wall">
</p>

<p align="center">
  <img src="docs/flame.jpg" width="100%" alt="A tall flame crossing a portrait print in the dark, with sparks and smoke drifting off it">
</p>

## The little details

- **Fire** climbs up easily. The flames are a 3D gas simulation.
- **Scorching** runs ahead of the fire, from yellow to brown, and the plastic coat of the photo paper melts and blisters.
- **Charring** turns the paper black, cracks it and eats it into holes.
- **Bending**: paper buckles as it dries, goes limp as it scorches, and curls up as it chars.
- **Tearing**: burnt paper gives way, and loose pieces spin and drift down, still burning.
- **Smouldering**: a thin glow crawls along the burnt edge and fades out unevenly.
- **Embers and ash** lift off in the draught. Falling pieces turn pale and crumble.
- **Smoke** rises in thin, folding wisps from the glowing edge, and thin dark soot from the tips of the flames.
- **Firelight** comes from the flames themselves. It flickers on the paper and the wall, and the print casts a shadow.
- **The camera** has depth of field, glare, heat haze and film grain.
- **Sound** is that of a real fire, taken apart. Each crackle is played when something cracks, tears or sparks, from where it is in the picture, and the rumble of the flames rises and falls with the simulated gas.

## Play with it

| | Mouse | Touch | Keyboard |
| --- | --- | --- | --- |
| Burn | click and hold | touch and hold | hold `b` |
| Turn | drag | drag | arrow keys |
| Zoom | scroll | pinch | `+` `-` |
| Move across | right-drag or Shift-drag | two-finger drag | |
| Focus | click | tap | |
| Reset | double-click | double-tap | `0` |

**Any uploaded photo never leaves the device.**

## Run it

    python3 app.py

Python 3 and a browser with WebGL 2 are needed. There is nothing to install or build. The whole app is the `static/` folder, so it can be served by any web host. For Cloudflare, run `npx wrangler deploy`.

Browsers only let a page make this kind of sound over HTTPS or on `localhost`, so a phone that opens it from your computer's address on the Wi-Fi gets the picture without the sound.

## Credits

- [three.js](https://threejs.org) r188, MIT, in `static/vendor`
- Tone mapping in `static/camera.js`, based on [Khronos PBR Neutral](https://github.com/KhronosGroup/ToneMapping)
- Hanken Grotesk, SIL Open Font License, in `static/fonts`
- `static/sounds`: cut by `tools/make_sounds.py` from the recording *Fire crackling* by DRAGON-STUDIO
- Space Mono, on the blank print and the backs of samples, SIL Open Font License, in `tools/fonts` and `static/fonts`
- `static/samples/raised-hands.jpg`: photo by [Nahid Hatami](https://unsplash.com/@i_am_nah) on [Unsplash](https://unsplash.com/photos/person-raising-both-hands--S4OsO0c6Ts)
- `static/samples/incense.jpg`: photo by [Azim Khan Ronnie](https://unsplash.com/@azimronnie) on [Unsplash](https://unsplash.com/photos/person-gathering-pink-incense-bundles-Gzk7wlz4314)
- `static/samples/two-women.jpg`: illustration by [Fabian Künzel-Zeller](https://unsplash.com/@kuenzelzeller/illustrations) on [Unsplash](https://unsplash.com/illustrations/two-women-in-high-neck-tops-Kd0oUzb2Bfg)
- `docs/hero.webp`: the print burning in it is an illustration by [Fabian Künzel-Zeller](https://unsplash.com/@kuenzelzeller/illustrations) on [Unsplash](https://unsplash.com/illustrations/woman-with-dark-hair-in-turtleneck-GNncptslbOA)

## Licence

The code is under the [MIT License](LICENSE). The sample images and the illustration in the hero picture are under the [Unsplash License](https://unsplash.com/license). three.js and the fonts keep their own licences, which sit next to their files.
