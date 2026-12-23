# Sigma

Sigma is a free Chrome extension for comparing soft actuator designs before a mold is built. Import a closed STL drawing, choose a silicone, pressurize the cavity and read how far the part moves. Everything runs locally in the browser. Nothing is uploaded and no account is needed.

![Icon](extension/icons/icon128.png)

## Install

1. Download this repository (the green **Code** button, then **Download ZIP**) and extract it.
2. Open `chrome://extensions` in Chrome 111 or later and turn on **Developer mode**.
3. Choose **Load unpacked** and select the `extension` folder.

There is no build step. The extension requests no permissions.

## First steps

The home screen has two guided studies: a bellows that extends and a five-chamber actuator that bends toward a stiffer insert. Each one loads its drawing, material, supports and pressure, and compares saved calculations with measurements of the cast part.

For your own part:

1. **Import** one or more closed STL files that share an origin. Seal the inlet so that the cavity is closed.
2. **Assign a material** to each part.
3. **Build the mesh** and confirm that the cavity is listed as closed.
4. **Fix a face** and set the gauge pressure in kPa.
5. **Run**, then read axial stroke, tip rotation or a probe at a point you choose.
6. **Repeat on two more grids** that cut the folds of your part at other heights. For the 40 mm bellows of the article these are grids 48, 50 and 52. Trust a ranking only if the same design wins on all three by more than about 2% of its travel.

## What it computes

| | |
|---|---|
| Mesh | Cartesian voxels as eight-node hexahedra (mean dilatation) or linear tetrahedra |
| Materials | Two-term Ogden and three-term Yeoh laws for common silicones, or your own coefficients |
| Load | Pressure that follows the deforming wall, gravity, end loads |
| Solver | Static energy minimization (L-BFGS with a sparse Cholesky preconditioner), with dynamic relaxation as a fallback |
| Output | Stroke, rotation, probes, stress and displacement fields, CSV and JSON export, deformed STL |

## Limits

- The editor accepts up to 25,000 hexahedra or 150,000 tetrahedra. Thin walls may span only one or two cells, so absolute travel can be well off even when the ranking of two designs is right.
- A wall or opening thinner than one cell can disappear from the mesh. Inspect the mesh and the cavity volume before solving.
- If a cavity is reported as unclassified, change the resolution by a few steps and rebuild. The linear example loads at resolutions 44 to 51.
- Pressure on hexahedral faces is applied through two triangles per face.
- Material presets are fits to published data for nominal grades. Your batch can differ. Measure the finished part.
- Contact between separate bodies is experimental. Contact of a body with itself is not modeled.
- The gas circuit and its fermentation source are exploratory. Their growth constants are uncalibrated defaults.

## Repository

```
extension/            load this folder in Chrome
  src/solver/         element assembly, static and dynamic solvers, pressure and gas sources
  src/mesh/           voxel mesher, cavity detection, geometry checks
  src/materials/      Ogden and Yeoh laws, presets, stability checks
  src/results/        measurements, exports, reports
  src/cases/          built-in studies, case files, browser storage
  src/ui/             panels, charts, help
  styles/  icons/  vendor/three/
  demos/              the two built-in studies with drawings, settings and data
docs/materials.md     sources and coefficients of the presets
tests/                numerical checks that run under Node.js
```

## Tests

Node.js 22 or later, no packages:

```sh
npm test                 # material laws, a cube under tension, module imports (seconds)
npm run test:designs     # solves two bellows designs from rest and compares with stored values (minutes)
```

## Citing

If Sigma helps your work, please cite the paper listed in [CITATION.cff](CITATION.cff).

## Authors

Aaron Chooi (Singapore University of Technology and Design, and Republic Polytechnic), Gumawang Hiramandala and Pablo Valdivia y Alvarado (Singapore University of Technology and Design). Three.js is used under the MIT License (see [THIRD_PARTY_NOTICES.txt](extension/THIRD_PARTY_NOTICES.txt)).

## License

Sigma is free software under the [MIT License](LICENSE).
