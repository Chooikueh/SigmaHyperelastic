// Two bellows that differ only in cavity size (inner radii 94% and 104% of nominal),
// Dragon Skin 30, 8 kPa, base fixed, solved from rest. Expected values are the
// cap-center travel in mm recorded in the browser editor.
// Usage: node tests/designs.mjs [grid]      grid 40, 44 (default) or 48
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {load, root} from './load.mjs';

const grid = Number(process.argv[2] ?? 44);
const expected = {40: {R94: 5.559140, R104: null}, 44: {R94: 7.963661, R104: 11.913496}, 48: {R94: 7.575521, R104: 12.013455}}[grid];
assert(expected, 'Use grid 40, 44 or 48.');

const {STLLoader} = await load('vendor/three/STLLoader.js');
const {detectShells} = await load('src/mesh/cavity.js');
const {voxelizeMultiLayerToTetMesh} = await load('src/mesh/mesher.js');
const {Solver} = await load('src/solver/solver.js');
const {PRESETS, OgdenMaterial} = await load('src/materials/material.js');
const {createActuatorMeasurement} = await load('src/results/measurements.js');
const key = 'dragon_skin_30_roels2026';

for (const [name, travel] of Object.entries(expected)) {
  const geometry = new STLLoader().parse(Uint8Array.from(fs.readFileSync(path.join(root, 'tests/models', name + '.stl'))).buffer);
  geometry.scale(.001, .001, .001);
  geometry.computeBoundingBox();
  const {min, max} = geometry.boundingBox;
  geometry.translate(...['x', 'y', 'z'].map(k => -(min[k] + max[k]) / 2));
  const mesh = voxelizeMultiLayerToTetMesh([{name, positions: geometry.attributes.position.array}], {resolution: grid, maxTets: 150000});
  const cavity = detectShells(mesh).find(s => s.kind === 'cavity');
  if (travel === null) {
    assert(!cavity, name + ' should have no loadable cavity on this grid');
    console.log(`PASS ${name} grid ${grid}: no loadable cavity, as expected`);
    continue;
  }
  const ends = createActuatorMeasurement(mesh, '+z');
  const solver = new Solver(mesh, [new OgdenMaterial({...PRESETS[key], presetKey: key})],
    {element: 'hex', gravity: [0, 0, 0], tetMaterial: mesh.tetLayer, massScale: 100});
  solver.setFixedNodes(ends.base.nodes);
  solver.setShellPressure(cavity.id, cavity.triIndices, 8000);
  const result = solver.solveStatic({method: 'lbfgs'});
  assert(result.converged, name + ' did not converge');
  const X = mesh.nodes;
  const probe = ends.tip.nodes.reduce((a, b) => Math.hypot(X[3*a], X[3*a+1]) < Math.hypot(X[3*b], X[3*b+1]) ? a : b);
  const value = 1000 * (solver.x[3*probe+2] - X[3*probe+2]);
  assert(Math.abs(value - travel) < 1e-4, `${name}: ${value} mm, expected ${travel} mm`);
  console.log(`PASS ${name} grid ${grid}: ${value.toFixed(3)} mm in ${result.seconds.toFixed(0)} s`);
}
