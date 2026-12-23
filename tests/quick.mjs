// Quick numerical checks: module imports, closed-form uniaxial stress through
// the assembled solver, and a hollow cube whose mesh and cavity volumes are exact.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {load, root} from './load.mjs';

// 1. Every module outside the interface imports without a browser.
let count = 0;
for (const folder of ['solver', 'mesh', 'materials', 'results', 'cases'])
  for (const file of fs.readdirSync(path.join(root, 'extension/src', folder))) { await load(`src/${folder}/${file}`); count++; }
console.log(`PASS ${count} modules import`);

const {Solver} = await load('src/solver/solver.js');
const {PRESETS, createMaterial} = await load('src/materials/material.js');
const {voxelizeMultiLayerToTetMesh} = await load('src/mesh/mesher.js');
const {detectShells} = await load('src/mesh/cavity.js');

// Closed axis-aligned box as an STL-style triangle list (outward normals, meters).
function box(lo, hi, inward = false) {
  const c = [0, 1, 2, 3, 4, 5, 6, 7].map(i => [i & 1 ? hi : lo, i & 2 ? hi : lo, i & 4 ? hi : lo]);
  const quads = [[0, 2, 3, 1], [4, 5, 7, 6], [0, 1, 5, 4], [2, 6, 7, 3], [0, 4, 6, 2], [1, 3, 7, 5]];
  return quads.flatMap(([a, b, d, e]) => (inward ? [a, d, b, a, e, d] : [a, b, d, a, d, e]).flatMap(i => c[i]));
}

// 2. Hollow cube, 20 mm outside and 10 mm inside, on a grid that fits both.
const hollow = voxelizeMultiLayerToTetMesh([{name: 'cube', positions: new Float32Array([...box(-.01, .01), ...box(-.005, .005, true)])}], {resolution: 20, maxTets: 150000});
const cavity = detectShells(hollow).find(s => s.kind === 'cavity');
assert(cavity, 'cavity not found');
assert(Math.abs(Math.abs(cavity.signedVolume) * 1e6 - 1) < 0.02, `cavity ${cavity.signedVolume * 1e6} mL, expected 1 mL`);
console.log(`PASS hollow cube: ${hollow.hexCount} cells, cavity ${(Math.abs(cavity.signedVolume) * 1e6).toFixed(3)} mL`);

// 3. Uniaxial tension of a cube against the closed form with free lateral faces.
const solid = voxelizeMultiLayerToTetMesh([{name: 'solid', positions: new Float32Array(box(-.005, .005))}], {resolution: 4, maxTets: 150000});
const X = solid.nodes, at = (n, a) => X[3 * n + a];
const lo = [0, 1, 2].map(a => Math.min(...Array.from({length: solid.nodeCount}, (_, n) => at(n, a))));
const hi = [0, 1, 2].map(a => Math.max(...Array.from({length: solid.nodeCount}, (_, n) => at(n, a))));
for (const key of ['ecoflex_00_30_yeoh_y2', 'dragon_skin_30_roels2026']) {
  for (const element of ['hex', 'tet']) {
    const stretch = 1.2, L = hi[2] - lo[2], fixed = [], top = [];
    for (let n = 0; n < solid.nodeCount; n++) {
      for (let a = 0; a < 3; a++) if (Math.abs(at(n, a) - lo[a]) < 1e-9) fixed.push({node: n, axis: a, value: 0});
      if (Math.abs(at(n, 2) - hi[2]) < 1e-9) { fixed.push({node: n, axis: 2, value: (stretch - 1) * L}); top.push(n); }
    }
    const solver = new Solver(solid, [createMaterial({...PRESETS[key]})], {element, gravity: [0, 0, 0], tetMaterial: solid.tetLayer, massScale: 1});
    solver.setDofConstraints(fixed);
    assert(solver.solveStatic({method: 'lbfgs', tolerance: 1e-6}).converged);
    const stress = top.reduce((sum, n) => sum + solver.reactions[3 * n + 2], 0) / ((hi[0] - lo[0]) * (hi[1] - lo[1]));
    const p = PRESETS[key], l = stretch, m = l ** -.5;
    let exact;                                    // incompressible nominal stress, Pa
    if (p.coefficients) {
      const q = l * l + 2 / l - 3;
      exact = 2 * (l - l ** -2) * p.coefficients.reduce((sum, c, i) => sum + (i + 1) * c * q ** i, 0);
    } else exact = createMaterial({...p}).terms.reduce((sum, t) => sum + t.mu * (l ** (t.alpha - 1) - m ** t.alpha / l), 0);
    const error = stress / exact - 1;
    assert(Math.abs(error) < 0.01, `${key} ${element}: ${stress} against ${exact}`);
    console.log(`PASS ${key} ${element}: ${(stress / 1000).toFixed(2)} kPa at stretch 1.2, ${(100 * error).toFixed(2)}% from the incompressible law`);
  }
}
