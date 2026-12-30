# Room 2 walkthrough

A walkable 3D tour of a hotel bedroom that runs in the browser on phones, tablets and computers. Nothing to install.

## Controls

- **Look:** drag
- **Walk:** W A S D or arrow keys, the on-screen joystick, or tap the floor
- **Round buttons:** day / night, measure, menu
- **Menu:** floor plan, places, guided tour, compare with photos, full screen, bedside lamps, reverse look

## Run it on your computer

It is a plain website with no build step, but it needs a web server because it loads its files with `fetch`:

```
python3 -m http.server 8000
```

Then open http://localhost:8000

## Files

- `index.html`, `style.css`, `main.js`: the page and the viewer
- `assets/`: models, textures, pre-rendered light and reference photos
- `vendor/`: [three.js](https://threejs.org) (licence in `vendor/LICENSE-three.txt`) and the meshoptimizer decoder

The room was modelled from photographs. Dimensions are estimates and small details are simplified. Night lighting is simulated.
