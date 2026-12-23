// editor.js — Sigma editor: application state and wiring.
//
// Pipeline: Cell → Cavity → BC → Solve → Stack
//
// CELL:    Load multiple STLs as layers. Each layer gets its own constitutive
//          material. Voxel-mesh the union into one tet mesh tagged by layer.
// CAVITY:  Detect surface shells (outer + voids), pick which to pressurise.
// BC:      Pin a face for rigid-body anchoring; choose stacking axis.
// SOLVE:   Run with pressure ramping; stop on convergence.
// STACK:   Extract per-cell rigid transform via Procrustes; render N copies.

import {installFigureStudio} from './ui/figure-studio.js';
import {installGuidedStudy} from './ui/guided-study.js';
import {installPreflight} from './ui/preflight.js';
import {installReplay} from './ui/replay.js';
import {installReport} from './results/study-report.js';
import {installWorkbench,paintField,surfaceEdges} from './ui/workbench.js';
import {installLauncher} from './ui/launcher.js';
import {installOrientation} from './ui/orientation.js';
import {installInterface} from './ui/interface.js';
import {installCommands} from './ui/command-palette.js';
import {installResultsUI} from './ui/results-ui.js';
import {installStressInspector} from './ui/stress-inspector.js';
import {stressSetupId} from './results/stress-identity.js';
import {installCompareUI} from './ui/compare-ui.js';
import {installSetupUI} from './ui/setup-ui.js';
import {showMaterialComparison} from './ui/material-browser.js';
import {materialFit} from './ui/setup-advice.js';
import {dedupeByPressure} from './results/plot-samples.js';
let refreshWorkbench=()=>{},refreshInterface=()=>{};
import * as THREE from '../vendor/three/three.module.min.js';
import {prepareWorkbenchCase,markGasMembers,caseFromWorkbench} from './cases/case-workbench.js';
import {renderGasEditor,refreshGasReadouts} from './ui/gas-circuit-ui.js';
import {installFieldRecording} from './ui/field-recording-ui.js';
import { STLLoader }    from '../vendor/three/STLLoader.js';
import { STLExporter }  from '../vendor/three/STLExporter.js';
import { OrbitControls }from '../vendor/three/OrbitControls.js';

import { voxelizeMultiLayerToTetMesh } from './mesh/mesher.js';
import { OgdenMaterial, PRESETS, createMaterial, isYeoh } from './materials/material.js';
import { ACTIVE_PRESETS, YEOH_PRESETS, CURRENT_MATERIAL_KEYS, materialOptions, materialName } from './materials/material-catalog.js';
import { Solver } from './solver/solver.js';
import { createActuatorMeasurement, measureActuator, cavityVolume } from './results/measurements.js';
import { sameSampleState, isAcceptedSample, snapshotSamples, shouldRecordSample, samplesToCSV, acceptedSamplesToCSV, savedRunsToCSV, stringifyResults, pressureSummary } from './results/results.js';
import {workspaceStore, readRunList, readMaterialMap} from './cases/workspace-storage.js';
import { measureCurvature, maximumNodalDisplacement } from './results/measurement-probes.js';
import { installMeasurementProbes } from './ui/measurement-probes-ui.js';
import { buildResearchSnapshot, nodalDisplacementsCSV, elementDiagnosticsCSV, researchSnapshotJSON, researchReadme, fieldDiagnosticsSnapshot } from './results/research-export.js';
import { RESULT_APP_VERSION, currentFailure, currentStaticResult, buildResultMetadata, pressureSurfaceSnapshot, currentResultStatus, contactDiagnosticsSnapshot } from './results/result-metadata.js';
const versionTag = document.getElementById("solver-version");
if (versionTag) {versionTag.textContent = "v"+RESULT_APP_VERSION;versionTag.title = 'Sigma soft robotics workbench';}
import { detectShells } from './mesh/cavity.js';
import { tests, testFromHash, loadTest, testFiles } from './cases/test-models.js';
import { pressureLoadForShell, ChooiValdivia, Fermentation } from './solver/pressure-models.js';
import {
  findFacePairs, extractCellTransform, buildStackChain,
  applyTransform, transformToMatrix4,
} from './results/extrapolate.js';
import { symmetricEigen } from './solver/mathutils.js';
import { installWorkflow, announce } from './ui/ui-workflow.js';
import { drawResponseChart } from './ui/ui-response-chart.js';
import { installDialogs } from './ui/ui-dialogs.js';
import { elementDiagnostics, convergenceDiagnostics, sweepDescription, outputLoadInputState } from './ui/ui-result-status.js';
let updateWorkflow = () => {};
let measurementUI = null;
let fieldSummaryCache = null;
let fieldPanel = null;

// ── Tet caps (warning + hard) ────────────────────────────────────
// TET_WARN: solve still fast-ish, just a heads-up. TET_HARD: absolute
// browser-memory safety ceiling. Raised to accommodate thin-walled parts
// that need high resolution (≥2 voxels across the wall) on large bounding
// boxes — these legitimately generate large meshes.
const TET_WARN = 25000;
const TET_HARD = 150000;

// Layer palette — first colour for body, subsequent ones for limiter etc.
const LAYER_COLORS = [0xff8a3d, 0x6db4ff, 0x5cd6b3, 0xb074ff, 0xffd97a, 0xff5d8f];

// The editor and material comparison share one catalogue.
function getPresetList() {
  const caseChoice = S.conformingCase ? S.layers.filter(l=>l.caseMaterial && !l.caseMaterial.presetKey).map(l=>({key:'case-material-'+l.id,label:'Case: '+l.caseMaterial.name})) : [];
  return [...caseChoice,...materialOptions(S.customMaterials),
    {key: '__new__', label: '+ New custom Ogden material…'}];
}
function resolvePreset(key) {
  if (Object.hasOwn(PRESETS, key)) return PRESETS[key];
  const imported = S.conformingCase && S.layers.find(l=>l.caseMaterial && !l.caseMaterial.presetKey && ('case-material-'+l.id)===key);
  if (imported) return imported.caseMaterial;
  if (!Object.hasOwn(S.customMaterials, key)) return null;
  return {
    ...S.customMaterials[key],
    calibrationStatus: 'User-defined coefficients · source has not been checked by Sigma',
    source: 'User input in the Sigma material editor',
    densitySource: 'User input',
    bulkAssumption: 'User-specified bulk modulus',
  };
}
function requirePreset(key) {
  const params = resolvePreset(key);
  if (!params) throw new Error(`Unknown material: ${key}. Select a current material.`);
  return params;
}

// ── State ────────────────────────────────────────────────────────
const S = {
  scene: null, camera: null, renderer: null, controls: null,
  axesHelper: null, gridHelper: null,

  // Custom (user-defined) materials. Same shape as PRESETS entries.
  // Keyed by 'custom_<n>'; persisted to localStorage so they survive reloads.
  customMaterials: {},

  // Layers: [{ id, name, geometry, materialKey, triCount, color, previewMesh }]
  layers: [],
  nextLayerId: 0,

  conformingCase:null,gasCircuits:[],
  tetMesh: null,
  shells: [],

  deformedGeom: null,
  deformedMesh: null,
  edgeLines: null,
  ghostMesh: null,
  pinMarkers: null,
  cavityHilites: [],
  layerOverlays: [],
  stackGroup: null,

  solver: null,

  pinnedNodes: new Set(),
  facePairs: null,
  cellTransform: null,

  isRunning: false,
  rafHandle: null,
  stepsPerFrame: 30,
  totalSteps: 0,
  lastFrameTime: 0,
  fps: 0,
  lastStepTimeMs: 0,

  showEdges: true,
  showOriginal: false,
  showAxes: true,
  showScale: true,
  showPinned: true,
  showCavity: true,
  showLayers: true,
  scaleBar: null,

  // ── Curvature-vs-pressure (ROC) analysis ─────────────────────
  // rocTrackers: [base, mid, tip] node indices along the body's
  // longest axis at its centreline. Picked at mesh time; if no
  // sensible chord is found (e.g. weird topology), set to null and
  // the panel shows "—".
  // rocSamples:  Array of {p: Pa, k: 1/m, R: m} captured each frame
  //              the solver is running. Used to draw the chart and
  //              export CSV.
  rocTrackers: null,
  rocSamples:  [],
  rocLastSampleStep: -1,

  // Preserve the actuator family in saved-run metadata. Either the tip
  // angle or the three-point curvature can be inspected for a bending study.
  plotActuatorMode: 'bending',
  plotQuantity: 'bending',  // 'rotation' | 'bending' (curvature) | 'linear' (stroke)

  // ── Run Analyser: saved P-vs-κ trajectories ─────────────────
  // Each entry is { id, name, color, visible, samples: [{p, k, R}, ...],
  //                 meta: { material, geometry, pressure, ts } }
  // Up to ~12 colours assigned cyclically. Persisted in localStorage
  // so designs can be compared across sessions.
  savedRuns: [],
  analyseYMode: 'kappa',    // 'kappa' | 'radius'

  vmMin: 0, vmMax: 0,
};

// Debug / E2E hook: expose state for headless testing and devtools poking.
// Harmless in production and aids reproducibility for paper-figure A/B runs.
if (typeof window !== 'undefined') window.__sigma = S;

// ── Logging ──────────────────────────────────────────────────────
const logbox = document.getElementById('logbox');
function log(msg, kind = 'info') {
  const t = new Date();
  const ts = `${pad2(t.getHours())}:${pad2(t.getMinutes())}:${pad2(t.getSeconds())}`;
  const line = document.createElement('div');
  line.className = `log-line ${kind}`;
  line.innerHTML = `<span class="log-time">${ts}</span><b>${kind.toUpperCase()}</b> ${escapeHtml(msg)}`;
  logbox.appendChild(line);
  logbox.scrollTop = logbox.scrollHeight;
  if (logbox.children.length > 200) logbox.removeChild(logbox.firstChild);
}
function pad2(n) { return n.toString().padStart(2,'0'); }
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function setStatus(msg) { document.getElementById('sb-status').textContent = msg; }
function setMode(mode, kind = 'idle') {
  const r = document.querySelector('.sb-r');
  r.className = 'sb-r ' + (kind === 'running' ? 'running' : kind === 'error' ? 'error' : '');
  document.getElementById('sb-mode').textContent = mode;
}
function formatNum(n) {
  if (n >= 1e6) return (n/1e6).toFixed(2) + 'M';
  if (n >= 1e3) return (n/1e3).toFixed(2) + 'k';
  return Math.round(n).toString();
}

// Return the axis name with the smallest run in a {x, y, z} dict.
function minDirName(dirs) {
  let best = 'x', bestVal = dirs.x;
  if (dirs.y < bestVal) { bestVal = dirs.y; best = 'y'; }
  if (dirs.z < bestVal) { bestVal = dirs.z; best = 'z'; }
  return best.toUpperCase();
}

// ── Theme management ────────────────────────────────────────────
//
// Two themes: 'dark' (default, warm amber-on-black) and 'light' (cream
// background for paper output / projector use). Theme is a body class plus
// a few three.js material colours that have to update at runtime since
// they're not driven by CSS variables.

const LS_THEME = 'sigma:theme_v1';

function getThemeColors() {
  const isLight = document.body.classList.contains('theme-light');
  return isLight
    ? { gridMain: 0xb6b1a4, gridSub: 0xd0ccbe, ambient: 0xfff3e0, ambientI: 0.78, key: 0xfff0d8, keyI: 0.9, rim: 0x167a5b, rimI: 0.30 }
    : { gridMain: 0x2a2620, gridSub: 0x1d1a14, ambient: 0xffe6cc, ambientI: 0.55, key: 0xffd4a8, keyI: 1.05, rim: 0x5cd6b3, rimI: 0.45 };
}

function applyTheme(theme) {
  if (theme === 'light') document.body.classList.add('theme-light');
  else                   document.body.classList.remove('theme-light');
  try { localStorage.setItem(LS_THEME, theme); } catch (e) {}
  updateThemeButtonLabelSafe();
  // Update three.js scene if it exists yet
  if (S.scene) {
    const c = getThemeColors();
    // Walk lights and update their colour
    for (const child of S.scene.children) {
      if (child.isAmbientLight) {
        child.color.setHex(c.ambient); child.intensity = c.ambientI;
      } else if (child.isDirectionalLight) {
        // First DirectionalLight = key, second = rim, third = fill (we ignore fill)
        // Distinguish by position sign: key is +X+Y+Z, rim is -X+Y-Z, fill is -X-Y+Z
        if (child.position.x > 0) {
          child.color.setHex(c.key); child.intensity = c.keyI;
        } else if (child.position.y > 0) {
          child.color.setHex(c.rim); child.intensity = c.rimI;
        }
      }
    }
    // Update grid colours by rebuilding the grid in place
    if (S.gridHelper) {
      const oldSize = S.gridHelper.geometry.boundingBox?.max.x * 2 || 0.1;
      const oldY = S.gridHelper.position.y;
      S.scene.remove(S.gridHelper);
      disposeObject(S.gridHelper);
      S.gridHelper = new THREE.GridHelper(oldSize, 20, c.gridMain, c.gridSub);
      S.gridHelper.material.transparent = true;
      S.gridHelper.material.opacity = 0.32;
      S.gridHelper.position.y = oldY;
      S.gridHelper.visible = !S.sectionActive && !S.stackGroup;
      S.scene.add(S.gridHelper);
    }
    S.scaleBar?.traverse(child => {
      if (child.material?.color) child.material.color.setHex(theme === 'light' ? 0x3c5068 : 0xe5edf7);
    });
  }
}

function toggleTheme() {
  const next = document.body.classList.contains('theme-light') ? 'dark' : 'light';
  applyTheme(next);
  const menu = document.getElementById('more-actions');
  if (menu?.open) {
    menu.open = false;
    menu.querySelector('summary').focus();
  }
  drawROCChart();
  log(`Theme switched to ${next}.`, 'info');
}

// Update the THEME button's label to show what the next click will do
function updateThemeButtonLabel() {
  const btn = document.getElementById('btn-theme');
  if (!btn) return;
  const isLight = document.body.classList.contains('theme-light');
  // Button shows the icon + the destination of the next toggle
  btn.textContent = isLight ? 'Dark theme' : 'Light theme';
  btn.title = isLight ? 'Switch to dark theme' : 'Switch to light theme';
}
// Safe wrapper for module-load time when the button may not exist yet
function updateThemeButtonLabelSafe() {
  try { updateThemeButtonLabel(); } catch (e) {}
}

// Restore theme preference. We call applyTheme so that on load, both the
// body class AND any three.js scene colors are in sync. (At module-load
// time S.scene doesn't exist yet, so applyTheme just sets the class. The
// scene picks up the right colors when initScene runs since it uses
// getThemeColors.)
//
// Default is LIGHT mode on first visit (cream background, good for paper
// figures and projector use). A returning user's saved choice always wins.
try {
  const savedTheme = localStorage.getItem(LS_THEME);
  if (savedTheme === 'light' || savedTheme === 'dark') {
    applyTheme(savedTheme);
  } else {
    applyTheme('light');
  }
} catch (e) {
  try { applyTheme('light'); } catch (_) {}
}


// ── Scene setup ──────────────────────────────────────────────────
function initScene() {
  const container = document.getElementById('viewport-canvas');
  const w = container.clientWidth || 800;
  const h = container.clientHeight || 600;

  S.scene = new THREE.Scene();
  S.scene.background = null;

  S.camera = new THREE.PerspectiveCamera(38, w/h, 0.0001, 100);
  S.camera.position.set(0.05, 0.04, 0.05);

  S.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  S.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  S.renderer.setSize(w, h);
  S.renderer.setClearColor(0x000000, 0);
  container.appendChild(S.renderer.domElement);

  S.controls = new OrbitControls(S.camera, S.renderer.domElement);
  S.controls.enableDamping = true;
  S.controls.dampingFactor = 0.08;
  S.controls.target.set(0, 0, 0);

  const tc = getThemeColors();
  S.scene.add(new THREE.AmbientLight(tc.ambient, tc.ambientI));
  const key = new THREE.DirectionalLight(tc.key, tc.keyI);
  key.position.set(3, 4, 3); S.scene.add(key);
  const rim = new THREE.DirectionalLight(tc.rim, tc.rimI);
  rim.position.set(-2, 1, -3); S.scene.add(rim);
  const fill = new THREE.DirectionalLight(0x4a3a30, 0.4);
  fill.position.set(-1, -1, 1); S.scene.add(fill);

  S.gridHelper = new THREE.GridHelper(0.1, 20, tc.gridMain, tc.gridSub);
  S.gridHelper.material.transparent = true;
  S.gridHelper.material.opacity = 0.32;
  S.scene.add(S.gridHelper);

  S.axesHelper = makeAxes(0.01);
  S.scene.add(S.axesHelper);

  window.addEventListener('resize', onResize);
  // The dock and side panels change the render area without a window resize.
  new ResizeObserver(onResize).observe(document.getElementById('viewport-canvas'));
  animate();
}

function makeAxes(len) {
  const g = new THREE.Group();
  const colors = [0xff5d5d, 0x5cd6b3, 0x6db4ff];
  for (let i = 0; i < 3; i++) {
    const dir = [0,0,0]; dir[i] = len;
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute([0,0,0, dir[0], dir[1], dir[2]], 3));
    const mat = new THREE.LineBasicMaterial({ color: colors[i], transparent: true, opacity: 0.85 });
    g.add(new THREE.Line(geom, mat));
  }
  return g;
}

// Build a world-space scale bar sitting just outside the model's bounding
// box on the floor. The bar's total length and tick spacing are chosen
// from a "1-2-5" decade rule so the result is always a round mm/cm value
// the designer can compare to physical reality.
//
// The model's working unit is metres; ticks are labelled in mm or cm
// depending on what reads naturally for the chosen tick interval.
//
// Anatomy:
//   • A horizontal line along +X, length = totalLen metres.
//   • Vertical tick stubs at each interval (taller every 5 ticks).
//   • A canvas-textured sprite at the right end showing total length
//     (e.g. "100 mm" or "5 cm") and individual tick value (e.g. "10 mm").
//
// We return a THREE.Group so the caller can position/rotate/visibility-
// toggle the whole assembly as one.
function makeScaleBar(modelSize) {
  const g = new THREE.Group();
  g.name = 'scaleBar';
  const rulerColor = document.body.classList.contains('theme-light') ? 0x3c5068 : 0xe5edf7;

  // ── Pick a tick interval using 1-2-5 decade rule ───────────────
  // Aim for ~10 ticks across the longest model dimension. So the
  // tick interval is roughly modelSize / 10, snapped to {1,2,5}×10^k.
  const targetTick = modelSize / 10;
  const decade = Math.pow(10, Math.floor(Math.log10(targetTick)));
  const norm = targetTick / decade;  // in [1, 10)
  let tickInterval;
  if      (norm < 1.5) tickInterval = 1   * decade;
  else if (norm < 3.5) tickInterval = 2   * decade;
  else if (norm < 7.5) tickInterval = 5   * decade;
  else                 tickInterval = 10  * decade;

  // Number of ticks fits the model's extent
  const nTicks   = Math.max(5, Math.min(20, Math.ceil(modelSize / tickInterval)));
  const totalLen = nTicks * tickInterval;

  // Tick stub height: ~3% of total bar length, with every 5th tick
  // 2× taller (major tick).
  const stubH      = totalLen * 0.025;
  const majorStubH = stubH * 2.0;

  // ── Main horizontal line ─────────────────────────────────────────
  const lineMat = new THREE.LineBasicMaterial({
    color: rulerColor, transparent: true, opacity: 0.85,
  });
  {
    const verts = new Float32Array([0,0,0, totalLen,0,0]);
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(verts, 3));
    g.add(new THREE.Line(geom, lineMat));
  }

  // ── Tick stubs ───────────────────────────────────────────────────
  const stubVerts = [];
  for (let i = 0; i <= nTicks; i++) {
    const x = i * tickInterval;
    const h = (i % 5 === 0) ? majorStubH : stubH;
    stubVerts.push(x, 0, 0,  x, h, 0);
  }
  {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(stubVerts, 3));
    g.add(new THREE.LineSegments(geom, lineMat));
  }

  // ── Sprite labels at every major tick + total length ────────────
  // Use a small canvas per label rather than typeface JSON to avoid
  // any extra fetches. Labels show the tick value, with units chosen
  // to keep the number short and human-readable.
  const fmt = (lengthMetres) => {
    // Convert to mm first; switch to cm/m for larger values
    const mm = lengthMetres * 1000;
    if (mm < 10)        return `${mm.toFixed(mm % 1 ? 1 : 0)} mm`;
    if (mm < 1000)      return `${(mm).toFixed(0)} mm`;
    return `${(mm/1000).toFixed(2)} m`;
  };

  function makeLabelSprite(text, scale) {
    const canvas = document.createElement('canvas');
    canvas.width = 256; canvas.height = 64;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgba(0,0,0,0)';
    ctx.fillRect(0,0,256,64);
    ctx.font = 'bold 36px "Space Mono", monospace';
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, 128, 32);
    const tex = new THREE.CanvasTexture(canvas);
    tex.minFilter = THREE.LinearFilter;
    tex.needsUpdate = true;
    const mat = new THREE.SpriteMaterial({ map: tex, color: rulerColor, transparent: true, depthTest: true, depthWrite:false });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(scale * 4, scale, 1);
    return sprite;
  }

  // Per-major-tick labels (every 5th tick).
  // Label scale: pick something that reads at typical camera distances
  // (camera is placed at maxDim*2.4 in fitCameraToBounds). 8% of the
  // total bar length gives labels ~16 mm tall for a 200 mm bar.
  const labelScale = totalLen * 0.08;
  for (let i = 0; i <= nTicks; i += 5) {
    const x = i * tickInterval;
    const lbl = makeLabelSprite(fmt(x), labelScale);
    lbl.position.set(x, majorStubH + labelScale * 0.6, 0);
    g.add(lbl);
  }

  // ── Stash metadata so caller can read it ─────────────────────────
  g.userData.tickInterval   = tickInterval;
  g.userData.totalLen       = totalLen;
  g.userData.nTicks         = nTicks;

  return g;
}

// ──────────────────────────────────────────────────────────────────
// ROC analysis: pick 3 tracker nodes along the body's longest axis,
// compute curvature each frame from a 3-point circle fit.
// ──────────────────────────────────────────────────────────────────

// Choose 3 tracker nodes along the cantilever axis of the actuator.
//
// The "cantilever axis" is determined from the actual boundary
// conditions, not from a geometric guess. Given that the user has
// pinned some set of nodes (the boundary condition), the actuator
// extends from the pinned-node centroid toward the far end. The
// chord we use for curvature measurement runs along that direction.
//
// This is the right reference frame regardless of which face the user
// pinned: −X, −Y, −Z, or a custom selection. For the bundled demos
// (pin defaults to −Y face), the cantilever axis comes out as +Y, but
// the longest GEOMETRIC axis is X — so we use the longest axis as the
// chord direction and the pin location to identify the BASE end of
// that chord.
//
// Strategy:
//   1. Find the pinned-node centroid C_pin.
//   2. Find the outer shell's longest principal axis (the chord axis).
//   3. Along that axis, the BASE end is whichever end (min or max) is
//      closer to C_pin; the TIP end is the other.
//   4. Place trackers at 5% / 50% / 95% along the chord, on the face
//      farthest from C_pin in the transverse direction (so all three
//      sit on a flat reference surface that the bend curves through).
function selectROCTrackers(mesh, shells) {
  if (!shells || shells.length === 0) {
    S.rocTrackers = null;
    return;
  }
  const outer = shells.find(s => s.kind === 'outer') || shells[0];
  if (!outer || !outer.triIndices.length) {
    S.rocTrackers = null;
    return;
  }

  const surf = mesh.surface;
  const outerNodeSet = new Set();
  for (const tIdx of outer.triIndices) {
    outerNodeSet.add(surf[tIdx*3 + 0]);
    outerNodeSet.add(surf[tIdx*3 + 1]);
    outerNodeSet.add(surf[tIdx*3 + 2]);
  }
  const outerNodes = Array.from(outerNodeSet);
  const X0 = mesh.nodes;

  // Outer bbox + longest axis
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const n of outerNodes) {
    for (let a = 0; a < 3; a++) {
      const v = X0[n*3 + a];
      if (v < mn[a]) mn[a] = v;
      if (v > mx[a]) mx[a] = v;
    }
  }
  const ext = [mx[0]-mn[0], mx[1]-mn[1], mx[2]-mn[2]];
  let axis = 0;
  if (ext[1] > ext[axis]) axis = 1;
  if (ext[2] > ext[axis]) axis = 2;
  const ax1 = (axis + 1) % 3;
  const ax2 = (axis + 2) % 3;
  const otherMid = [
    0,
    0.5 * (mn[ax1] + mx[ax1]),
    0.5 * (mn[ax2] + mx[ax2]),
  ];
  otherMid[1] = 0.5 * (mn[ax1] + mx[ax1]);  // along ax1
  otherMid[2] = 0.5 * (mn[ax2] + mx[ax2]);  // along ax2

  // Pinned-node centroid (in reference configuration). If no pins are
  // set yet, fall back to assuming base = −axis end and reference face
  // = transverse-axis-with-smaller-extent (the strain-limiter
  // heuristic from the previous implementation).
  const pinned = S.pinnedNodes;
  let cpinAxis, cpinAx1, cpinAx2;
  if (pinned && pinned.size > 0) {
    let sx = 0, sy = 0, sz = 0, k = 0;
    for (const n of pinned) {
      sx += X0[n*3];
      sy += X0[n*3 + 1];
      sz += X0[n*3 + 2];
      k++;
    }
    const c = [sx/k, sy/k, sz/k];
    cpinAxis = c[axis];
    cpinAx1  = c[ax1];
    cpinAx2  = c[ax2];
  } else {
    // No pins yet → fall back to longest-axis −end as base, transverse
    // centre as reference. Worse than the pin-driven path but harmless.
    cpinAxis = mn[axis];
    cpinAx1  = otherMid[1];
    cpinAx2  = otherMid[2];
  }

  // Base end of chord = whichever end of `axis` is closer to pin centroid
  const baseAxisVal = (Math.abs(cpinAxis - mn[axis]) <= Math.abs(cpinAxis - mx[axis]))
                     ? mn[axis] : mx[axis];
  const tipAxisVal  = (baseAxisVal === mn[axis]) ? mx[axis] : mn[axis];

  // Reference face in the transverse plane: the face OPPOSITE to the
  // pin centroid. That is, in each transverse axis (ax1, ax2), if the
  // pin centroid is below the geometric midpoint, the reference face
  // is at the +end of that axis; otherwise at the −end.
  // We pick whichever transverse axis has the larger pin-to-midpoint
  // offset — that's the axis the bending plane lives in. The other
  // transverse axis stays at its centre (so trackers sit on the
  // centreline of the bending plane).
  const offAx1 = cpinAx1 - otherMid[1];
  const offAx2 = cpinAx2 - otherMid[2];
  let bendTransAxis, oppFaceVal, centreTransAxis, centreTransVal;
  if (Math.abs(offAx1) >= Math.abs(offAx2)) {
    bendTransAxis  = ax1;
    oppFaceVal     = (offAx1 < 0) ? mx[ax1] : mn[ax1];   // face opposite to pin
    centreTransAxis = ax2;
    centreTransVal  = otherMid[2];
  } else {
    bendTransAxis  = ax2;
    oppFaceVal     = (offAx2 < 0) ? mx[ax2] : mn[ax2];
    centreTransAxis = ax1;
    centreTransVal  = otherMid[1];
  }
  // If no pins were provided, default the bending plane to the smaller
  // transverse axis (matches the old strain-limiter heuristic), face
  // on the −end of that axis.
  if (!pinned || pinned.size === 0) {
    bendTransAxis  = (ext[ax1] <= ext[ax2]) ? ax1 : ax2;
    oppFaceVal     = mn[bendTransAxis];
    centreTransAxis = (bendTransAxis === ax1) ? ax2 : ax1;
    centreTransVal  = otherMid[(bendTransAxis === ax1) ? 2 : 1];
  }

  // Pick three trackers at 5/50/95% along the chord, biased to lie
  // on the opposite-pin face (small distance to oppFaceVal) and on
  // the bending-plane centreline (small distance to centreTransVal).
  const fractions = [0.05, 0.50, 0.95];
  const wFace = 8;
  const wCntr = 2;
  const picked = [];
  for (const f of fractions) {
    const target = baseAxisVal + f * (tipAxisVal - baseAxisVal);
    let bestIdx = -1, bestScore = Infinity;
    for (const n of outerNodes) {
      if (picked.includes(n)) continue;
      const va = X0[n*3 + axis];
      const vt = X0[n*3 + bendTransAxis]  - oppFaceVal;
      const vc = X0[n*3 + centreTransAxis] - centreTransVal;
      const score = (va - target) * (va - target)
                  + wFace * vt * vt
                  + wCntr * vc * vc;
      if (score < bestScore) { bestScore = score; bestIdx = n; }
    }
    picked.push(bestIdx);
  }

  if (picked.some(n => n < 0)) { S.rocTrackers = null; return; }
  S.rocTrackers = {
    base: picked[0], mid: picked[1], tip: picked[2],
    axis: axis,
    bendTransAxis: bendTransAxis,
    refLength: Math.abs(X0[picked[2]*3 + axis] - X0[picked[0]*3 + axis]),
  };
  const pinDesc = (pinned && pinned.size > 0)
    ? `${pinned.size} fixed nodes at ${'XYZ'[axis]} ≈ ${(cpinAxis*1000).toFixed(1)} mm`
    : 'no fixed nodes; using the geometric default';
  log(`Curvature probes A/B/C: nodes ${picked[0]}/${picked[1]}/${picked[2]} along ${'XYZ'[axis]} (bending plane ${'XYZ'[bendTransAxis]}). Base at ${'XYZ'[axis]} = ${(baseAxisVal*1000).toFixed(1)} mm (${pinDesc}). Reference length ${(S.rocTrackers.refLength*1000).toFixed(1)} mm.`, 'info');
}

// Compute curvature from current positions of the three tracker nodes.
// Uses the circumscribed-circle formula:
//   R = (a · b · c) / (4 · Area)
//   κ = 1/R
// where a, b, c are side lengths and Area is the triangle area.
// For colinear points (initial straight rest state), Area → 0 and κ → 0.
function computeCurvature() {
  if (!S.rocTrackers || !S.solver) return null;
  const {base, mid, tip} = S.rocTrackers;
  const fit = measureCurvature(S.solver.X0, S.solver.x, [base,mid,tip]);
  return fit.valid ? fit : null;
}

function computeMaxDisplacement() {
  if (!S.solver) return 0;
  const result = measurementUI?.snapshot()?.maximumDisplacement ?? maximumNodalDisplacement(S.solver.X0, S.solver.x);
  return result.valid ? result.magnitude : null;
}
function actuationAxis() {
  const choice = document.getElementById('actuation-axis').value;
  if (choice !== 'auto') return choice;
  const pin = document.getElementById('pin-axis').value;
  if (/^[+-][xyz]$/.test(pin)) return (pin[0] === '-' ? '+' : '-') + pin[1];
  return '+x';
}
function actuatorMeasurement() {
  if (!S.tetMesh) return null;
  const axis = actuationAxis();
  if (!S.actuatorMeasure || S.actuatorMeasure.mesh !== S.tetMesh || S.actuatorMeasure.axis !== axis) {
    S.actuatorMeasure = {mesh:S.tetMesh,axis,definition:createActuatorMeasurement(S.tetMesh,axis)};
  }
  return S.actuatorMeasure.definition;
}
function fixtureDirection() {
  const choice = document.getElementById('fixture-axis').value;
  const axis = choice === 'auto' ? actuationAxis() : choice;
  const dim = 'xyz'.indexOf(axis[1]), sign = axis[0] === '-' ? -1 : 1;
  const direction = [0,0,0]; direction[dim] = sign;
  return {axis,dim,sign,direction};
}
function currentOutputLoadInput() {
  const input = document.getElementById('fixture-load');
  return outputLoadInputState(document.getElementById('fixture-mode').value === 'loaded', input.value, input.validity.valid);
}
function checkOutputLoadInput(report = false) {
  const input = currentOutputLoadInput();
  if (input.valid) return true;
  S.isRunning = false;
  document.getElementById('btn-run').disabled = true;
  document.getElementById('btn-pause').disabled = true;
  document.getElementById('stat-status').textContent = 'CHECK INPUT';
  setStatus(input.message);
  if (report) { showStep('bc'); document.getElementById('fixture-load').reportValidity(); }
  return false;
}
let lastGasSample=null;
function currentGasStates() {
  const sol=S.solver;
  if (!S.gasCircuits.length || !sol) return [];
  if(lastGasSample?.solver!==sol || lastGasSample.step!==sol.totalSteps || lastGasSample.time!==sol.simTime || lastGasSample.failed!==sol._collapseDetected) {
    lastGasSample={solver:sol,step:sol.totalSteps,time:sol.simTime,failed:sol._collapseDetected,values:sol.getGasCircuitStates()};
  }
  return lastGasSample.values;
}
function actuatorReadouts() {
  const m = actuatorMeasurement();
  if (!m || !S.solver) return null;
  const result = measureActuator(m,S.solver.x);
  const reaction = S.solver.getReactionForce(m.tip.nodes);
  const fixture = fixtureDirection();
  result.outputForce = -reaction[fixture.dim]*fixture.sign; // actuator force on its axial restraint
  result.volume = S.solver.shellLoads.filter(l=>S.shells.find(s=>s.id===l.shellId)?.kind==='cavity').reduce((v,l)=>v+cavityVolume(S.tetMesh,l.triIndices,S.solver.x),0);
  return result;
}
function currentFieldSummary() {
  const solver = S.solver;
  if (!fieldSummaryCache || fieldSummaryCache.solver !== solver || fieldSummaryCache.step !== solver?.totalSteps
      || fieldSummaryCache.sourceTime !== solver?.simTime || fieldSummaryCache.staticResult !== solver?.staticSolve || fieldSummaryCache.failed !== solver?._collapseDetected) {
    fieldSummaryCache = {solver,staticResult:solver?.staticSolve,step:solver?.totalSteps,sourceTime:solver?.simTime,failed:solver?._collapseDetected,
      value:fieldDiagnosticsSnapshot(solver)};
  }
  return fieldSummaryCache.value;
}
function sampleActuator() {
  const a = actuatorReadouts(), solver = S.solver;
  const failureReason=currentFailure(solver,currentFieldSummary());
  const accepted = (solver.converged || Number.isInteger(solver.acceptedPlateauIndex)) && !failureReason;
  return {stroke:a?.stroke ?? null,lateral:a?.lateral ?? null,tipAngle:a?.tipAngle ?? null,
    outputForce:a?.outputForce ?? null,volume:a?.volume ?? null,
    residual:solver.relativeResidual,relativeKinetic:solver.relativeKinetic,
    relativeMotion:solver.relativeMotion,strainEnergy:solver.strainEnergy,kineticEnergy:solver.kineticEnergy,
    invalidElements:solver.invalidElementCount ?? null,
    eq:accepted, scheduleIndex:solver.acceptedPlateauIndex ?? (solver._scheduleIdx >= 0 ? solver._scheduleIdx : null),
    stability:structuredClone(solver.materialStability),formulation:solver.formulationSnapshot(),
    status:failureReason ? 'failed' : accepted ? 'equilibrium' : 'transient',
    failureReason,
    solverTime:solver.time,sourceTime:solver.simTime,pressureSurfaces:pressureSurfaceSnapshot(S),
    ...(S.gasCircuits.length ? {gasCircuits:currentGasStates()} : {}),
    ...(solver.useContact ? {contactDiagnostics:contactDiagnosticsSnapshot(solver)} : {}),
    measurementRevision:S.measurementRevision ?? 0,measurementSnapshot:measurementUI?.snapshot() ?? null,
    ...(accepted ? {stressSetupId:stressSetupId(S,currentRunSettings())} : {}),
    fieldDiagnostics:currentFieldSummary(),
    axis:actuationAxis(),fixture:document.getElementById('fixture-mode').value,fixtureAxis:fixtureDirection().axis};
}

// Update the ROC panel: append a sample if pressure has changed
// meaningfully, refresh readouts, redraw chart. Called from animate().
function updateROCAnalysis(forceSample = false) {
  if (!S.solver) return;
  // Aggregate current pressure across all loaded shells. Most
  // demos pressurise a single cavity, but if multiple are present
  // we report the max (the user is usually watching the dominant
  // pressure during a ramp).
  let pNow = 0;
  for (const L of S.solver.shellLoads) {
    if (Math.abs(L.currentPressure) > Math.abs(pNow)) pNow = L.currentPressure;
  }
  const c = computeCurvature();

  document.getElementById('ro-pressure').textContent  = (pNow / 1000).toFixed(2) + ' kPa';
  document.getElementById('ro-curvature').textContent = Number.isFinite(c?.kappa) ? c.kappa.toFixed(3) + ' 1/m' : '— 1/m';
  document.getElementById('ro-radius').textContent = c?.R === Infinity ? '∞'
    : Number.isFinite(c?.R) ? (c.R * 1000).toFixed(0) + ' mm' : '— mm';

  // A just-meshed reference shape is setup, not a recorded simulation run.
  // The static minimiser takes trial steps without advancing physical time.
  if (S.solver.staticActive && !S.solver.converged && !Number.isInteger(S.solver.acceptedPlateauIndex)) return;
  if (S.solver.totalSteps === 0 && !currentStaticResult(S.solver)?.converged) return;

  // Sample linear relaxation as well as bending, with a periodic diagnostics
  // heartbeat. A flat pressure and curvature do not imply a settled bellows.
  const last = S.rocSamples[S.rocSamples.length - 1];
  const sample = {p:pNow,k:c?.kappa ?? null,R:c?.R ?? null,u:computeMaxDisplacement(),
    ...sampleActuator(),step:S.solver.totalSteps};
  if ((forceSample && last && (last.step !== sample.step || last.status !== sample.status || last.measurementRevision !== sample.measurementRevision)) || shouldRecordSample(last, sample, S.rocLastSampleStep)) {
    S.rocSamples.push(sample);
    S.rocLastSampleStep = S.solver.totalSteps;
    // Compact long histories while retaining every accepted equilibrium
    // point and the most recent 200 raw samples.
    if (S.rocSamples.length > 2000) {
      const olderHalf = S.rocSamples.slice(0, -200);   // everything except the last 200
      const decimated = [];
      for (let i = 0; i < olderHalf.length; i++) {
        if (i % 2 === 0 || isAcceptedSample(olderHalf[i])) decimated.push(olderHalf[i]);
      }
      const tail = S.rocSamples.slice(-200);
      S.rocSamples = decimated.concat(tail);
    }
    drawROCChart();
  }
}

// Stepwise characterisation: called when the solver's schedule advances
// (i.e. the current pressure plateau converged to equilibrium). Records
// a "equilibrium-checked" sample marked eq:true and tags it with the
// schedule index, then logs progress so the user can see what's happening.
function stopFollowing() {
  S.followStudy=false;
  S.controls.removeEventListener('start',stopFollowing);
}
function recordEquilibriumSample() {
  if (!S.solver || currentResultStatus(S.solver,currentFieldSummary())!=='equilibrium') return;
  const solver = S.solver, scheduled = solver._pressureSchedule.length > 0;
  if (!solver.converged && !Number.isInteger(solver.acceptedPlateauIndex)) return;
  S.replay?.capture();
  if (S.followStudy && S.demoDefaults?.profile==='bending-test') {
    fitCurrentView();
    if (S.solver.converged) stopFollowing();
  }
  const c = computeCurvature();
  let pPlateau = 0;
  for (const load of solver.shellLoads) {
    if (Math.abs(load.currentPressure) > Math.abs(pPlateau)) pPlateau = load.currentPressure;
  }
  // The schedule stores absolute magnitudes. The plotted/exported pressure
  // is the signed dominant load applied to this accepted configuration.
  const idx = scheduled ? (solver.acceptedPlateauIndex ?? solver._scheduleIdx) : null;
  const previous = S.rocSamples[S.rocSamples.length - 1];
  const sample = {p:pPlateau,k:c?.kappa ?? null,R:c?.R ?? null,u:computeMaxDisplacement(),...sampleActuator(),
    step:solver.totalSteps,scheduleIndex:idx};
  if (previous && sameSampleState(previous,sample) && previous.step===sample.step && previous.p===sample.p) return;
  // Replace a transient sample at this exact step so it cannot hide the final marker.
  if (previous?.step === sample.step && previous.scheduleIndex === idx && previous.p === sample.p && previous.measurementRevision === sample.measurementRevision) S.rocSamples.pop();
  S.rocSamples.push(sample);
  S.rocLastSampleStep = solver.totalSteps;
  drawROCChart();
  const label = scheduled ? `Equilibrium ${idx + 1}/${solver._pressureSchedule.length}` : 'Equilibrium';
  const stroke = sample.stroke == null ? 'unavailable' : `${(sample.stroke*1000).toFixed(3)} mm`;
  const curvature = Number.isFinite(c?.kappa) ? `${c.kappa.toFixed(3)} 1/m` : 'unavailable';
  log(`${label} at ${(pPlateau/1000).toFixed(2)} kPa: stroke = ${stroke}, κ = ${curvature}`, 'info');
}

// Plot the selected measured response against the recorded pressure in kPa.
function drawROCChart() {
  const canvas = document.getElementById('roc-canvas');
  const samples = document.getElementById('roc-dedupe').checked ? dedupeByPressure(S.rocSamples) : S.rocSamples;
  const report = drawResponseChart(canvas, samples, {mode:S.plotQuantity, light:document.body.classList.contains('theme-light')});
  const caption = document.getElementById('chart-caption');
  if (caption) caption.textContent = report.count
    ? `${report.count} plotted ${report.count === 1 ? 'sample' : 'samples'} · latest point ${report.last.accepted ? 'accepted' : 'preliminary'}${report.excluded ? ` · ${report.excluded} missing measurements omitted` : ''}`
    : 'Live pressure–response trajectory';
}

function exportROCSamplesAsCSV() {
  if (S.rocSamples.length === 0) {
    log('No response samples to export.', 'warn');
    return;
  }
  updateROCAnalysis(true);
  const blob = new Blob([samplesToCSV(S.rocSamples, currentRunMetadata())], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sigma-v${RESULT_APP_VERSION}-response-${Date.now()}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  log(`Exported ${S.rocSamples.length} stored samples with setup metadata. The equilibrium column identifies accepted points.`, 'info');
}

function currentRunSettings() {
  const value = id => document.getElementById(id)?.value;
  const outputLoad = currentOutputLoadInput();
  return {
    pinFace:value('pin-axis'),pinDepthPercent:Number(value('pin-depth')),
    fixtureMode:value('fixture-mode'),fixtureAxis:fixtureDirection().axis,
    fixtureLoadN:outputLoad.valid ? outputLoad.value : (S.appliedFixtureLoadN ?? 0),actuationAxis:actuationAxis(),
    characterisationSteps:Number(value('char-slider')),
  };
}
function currentRunMetadata() {
  measurementUI?.snapshot();
  const settings=currentRunSettings();
  return {...buildResultMetadata(S,settings), stressSetupId:stressSetupId(S,settings)};
}

// The research bundle captures one state synchronously; exporting never steps the solver.
function exportResearchData() {
  if (S.pendingResultEdit) return;
  if (!S.tetMesh || !S.solver || S.isMeshing || S.isImporting) return;
  try {
    updateROCAnalysis(true);
    measurementUI?.snapshot();
    const snapshot = buildResearchSnapshot(S,currentRunSettings());
    const enc = new TextEncoder();
    const files = {
      'README.txt':researchReadme(snapshot),
      'snapshot.json':researchSnapshotJSON(snapshot),
      'nodes.csv':nodalDisplacementsCSV(snapshot),
      'elements.csv':elementDiagnosticsCSV(snapshot),
      'trajectory.csv':samplesToCSV(snapshot.trajectory,snapshot.metadata),
      'accepted-points.csv':acceptedSamplesToCSV(snapshot.trajectory,snapshot.metadata),
    };
    downloadBytes(buildZip(Object.entries(files).map(([name,text]) => ({name,bytes:enc.encode(text)}))),
      `sigma-v${RESULT_APP_VERSION}-research-${snapshot.resultState}-step-${snapshot.step}.zip`);
    const accepted = snapshot.trajectory.filter(isAcceptedSample).length;
    announce(`Research data exported: ${snapshot.nodes.count} nodes, ${accepted} accepted points; current field ${snapshot.resultState}.`);
    log(`Research data: ${snapshot.resultState}, step ${snapshot.step}; node coordinates, mesh, loads and measurement anchors retained.`, 'info');
  } catch (error) {
    announce(`Research export failed: ${error.message}`);
    log(`Research export failed: ${error.message}`, 'err');
  }
}
function syncResearchGate() {
  const busy = !!S.pendingResultEdit || !S.solver || !S.tetMesh || !!S.isMeshing || !!S.isImporting ||
    (!!S.solver.staticActive && !currentStaticResult(S.solver));
  const button = document.getElementById('btn-research-export');
  if (button && button.disabled!==busy) button.disabled=busy;
  const menu = document.getElementById('menu-research');
  if (menu && menu.disabled!==busy) menu.disabled=busy;
}
function installResearchExport() {
  const actions = document.querySelector('.result-actions');
  const button = document.createElement('button');
  button.id = 'btn-research-export';button.type = 'button';
  button.className = 'btn btn-ghost wide';button.textContent = 'Export research data';
  button.title = 'ZIP: recorded and accepted points, node displacements, mesh, loads and measurement locations';
  button.disabled = true;button.addEventListener('click',exportResearchData);
  actions.append(button);
}

// ──────────────────────────────────────────────────────────────────
// Run Analyser — modal P-vs-κ chart for comparing saved runs.
// ──────────────────────────────────────────────────────────────────
// Each saved run is a snapshot of S.rocSamples at the moment the user
// pressed SAVE RUN, plus metadata describing the configuration
// (material assignments, target pressure, geometry). The analyser
// renders all visible runs on one chart so users can A/B test design
// changes.

const ANALYSE_PALETTE = [
  '#ff8a3d', '#6db4ff', '#5cd6b3', '#ff5d5d', '#d9b14a', '#a87dff',
  '#ff7ab8', '#5cdbff', '#9bff5c', '#ffb056', '#7d8cff', '#ff5cdf',
];
const SAVED_RUNS_KEY = 'sigma_saved_runs_v1';

const savedRunStore = workspaceStore(SAVED_RUNS_KEY, readRunList);
function loadSavedRunsFromStorage() {
  try {
    const restored = savedRunStore.read();
    if (!restored) return;
    S.savedRuns = restored.value;
    if (restored.skipped) log(`Skipped ${restored.skipped} unreadable saved run(s). Original records retained.`, 'warn');
  } catch (e) {
    log('Saved runs could not be read. Existing records have been left intact.', 'warn');
    console.warn('Failed to load saved runs:', e);
  }
}
// Another editor tab may have saved runs since this one last read the store.
// Keep them. A run this tab holds keeps this tab's edits, and a run deleted
// here stays deleted.
const removedRunIds = new Set();
function mergeSavedRuns(raw) {
  const known = new Set(S.savedRuns.map(run => run.id));
  let added = 0;
  for (const run of readRunList(raw).value) {
    if (typeof run.id !== 'string' || known.has(run.id) || removedRunIds.has(run.id)) continue;
    S.savedRuns.push(run);
    known.add(run.id);
    added++;
  }
  if (added) log(`Kept ${added} run${added === 1 ? '' : 's'} saved in another tab.`, 'info');
  return stringifyResults(S.savedRuns);
}
function persistSavedRuns() {
  try {
    savedRunStore.write(stringifyResults(S.savedRuns), mergeSavedRuns);
  } catch (e) {
    console.warn('Failed to persist saved runs:', e);
    const message = 'Comparison changes are kept in this tab only. Export CSV before closing.';
    log('Browser storage is full or unavailable. ' + message, 'warn');
    // Editing a comparison can also hit quota. Its dialog covers the log
    // and the normal save status, and the Undo button needs its own region.
    if (!document.getElementById('comparison-storage-warning')) {
      const warning = document.createElement('p');
      warning.id = 'comparison-storage-warning';
      warning.className = 'hint-sm';
      warning.setAttribute('role', 'alert');
      warning.textContent = message;
      document.getElementById('analyse-feedback')?.before(warning);
    }
    return false;
  }
  document.getElementById('comparison-storage-warning')?.remove();
  return true;
}

function saveCurrentRun() {
  if (S.pendingResultEdit) return;
  if ((!S.solver?.totalSteps && !currentStaticResult(S.solver)?.converged) || !S.rocSamples || S.rocSamples.length < 1) {
    log('Run the model before saving a response.', 'warn');
    return;
  }
  updateROCAnalysis(true);
  const idx = S.savedRuns.length;
  const color = ANALYSE_PALETTE[idx % ANALYSE_PALETTE.length];

  // Compose a short metadata summary so the user can tell saved runs
  // apart at a glance. Materials and pressure are the things most
  // commonly varied during an A/B session.
  const materials = (S.layers || []).map(L => {
    return L.caseMaterial && L.materialKey === "case-material-"+L.id ? L.caseMaterial.name : materialName(L.materialKey, S.customMaterials);
  }).join(' + ');

  // Find the max pressure reached during this run
  const {pMinKPa,pMaxKPa} = pressureSummary(S.rocSamples);
  // Final curvature reached
  const last = S.rocSamples[S.rocSamples.length - 1];

  // Note F-bar mode + voxel res for the comparison context
  const fbarTag = S.solver?.elementType === 'hex' ? 'H8 mean dilatation' : S.solver?.useFBar ? `T4 F-bar blend ${(S.solver.fbarBlend ?? 0.85).toFixed(2)}` : 'T4';
  const res = S.meshedResolution ?? '?';

  const name = document.getElementById('run-name')?.value.trim() || `Run ${idx + 1}`;
  const outcome = Number.isFinite(last.stroke) ? `stroke=${(last.stroke*1000).toFixed(3)} mm`
    : Number.isFinite(last.k) ? `κ=${last.k.toFixed(3)} 1/m` : 'measurement unavailable';
  const geometry = S.layers.map(l => l.name).join(' + ');
  const acceptedCount = S.rocSamples.filter(isAcceptedSample).length;
  const pressureRange = pMinKPa === pMaxKPa ? `${pMaxKPa?.toFixed(2) ?? '—'} kPa`
    : `${pMinKPa?.toFixed(2) ?? '—'} to ${pMaxKPa?.toFixed(2) ?? '—'} kPa`;
  const status = currentResultStatus(S.solver);
  const note = `${geometry} • axis ${last.axis ?? '?'} • ${last.fixture ?? 'free'} • ${materials} • ${pressureRange} • ${outcome} • ${status === 'transient' ? 'preliminary' : status} • ${acceptedCount}/${S.rocSamples.length} accepted samples • ${fbarTag} • grid ${res}`;

  S.savedRuns.push({
    id: 'r' + Date.now() + '_' + idx,
    name, color, visible: true,
    samples: snapshotSamples(S.rocSamples),
    meta: currentRunMetadata(),
    note,
  });
  const persisted = persistSavedRuns();
  const feedback = document.getElementById('save-run-feedback');
  if (feedback) feedback.textContent = persisted ? `Saved “${name}”.` : 'Kept in this tab only. Export CSV before closing.';
  if (document.getElementById('analyse-modal').classList.contains('hidden')) announce(persisted ? `Saved “${name}” for comparison.` : 'Browser storage unavailable. Export CSV before closing.', persisted ? {label:'Compare runs',run:openAnalyseModal} : null);
  log(`${persisted ? 'Saved' : 'Kept in this tab'} "${name}": ${S.rocSamples.length} samples, ${note}`, 'info');
  renderAnalyseRunList();
  drawAnalyseChart();
}

function analyseFeedback(message, undo) {
  const region = document.getElementById('analyse-feedback');
  if (!region) return;
  region.replaceChildren(document.createTextNode(message));
  if (undo) {
    const button = document.createElement('button');
    button.className = 'btn-tiny'; button.textContent = 'Undo';
    button.addEventListener('click', () => {
      undo(); persistSavedRuns(); renderAnalyseRunList(); drawAnalyseChart();
      analyseFeedback('Restored.');
      document.querySelector('#analyse-runlist .run-visible')?.focus();
    });
    region.append(button);
  }
}
function renderAnalyseRunList() {
  const wrap = document.getElementById('analyse-runlist');
  if (!wrap) return;
  if (S.savedRuns.length === 0) {
    wrap.innerHTML = '<p class="hint-sm">No saved runs yet. Pause or finish a simulation, then save its response to compare it here.</p>';
    return;
  }
  wrap.replaceChildren();
  for (const run of S.savedRuns) {
    const card = document.createElement('div');
    card.className = 'analyse-run-card' + (run.visible ? '' : ' dimmed');
    card.innerHTML = '<input type="checkbox" class="run-visible"><span class="swatch"></span><div class="meta"><input class="run-name-input" type="text" maxlength="100"><span class="note"></span></div><button class="del">×</button>';
    card.querySelector('.swatch').style.backgroundColor = runDisplayColor(run.color);
    card.querySelector('.note').textContent = run.note || '';
    const visible = card.querySelector('.run-visible');
    visible.checked = run.visible;
    visible.setAttribute('aria-label', `Show ${run.name} on comparison chart`);
    visible.addEventListener('change', () => {
      run.visible = visible.checked; card.classList.toggle('dimmed',!run.visible);
      persistSavedRuns(); drawAnalyseChart();
    });
    const name = card.querySelector('.run-name-input');
    name.value = run.name; name.setAttribute('aria-label','Saved run name');
    name.addEventListener('change', () => {
      const next = name.value.trim();
      if (!next) { name.value = run.name; return; }
      run.name = next;
      visible.setAttribute('aria-label', `Show ${run.name} on comparison chart`);
      card.querySelector('.del').setAttribute('aria-label', `Delete ${run.name}`);
      persistSavedRuns(); drawAnalyseChart();
    });
    const remove = card.querySelector('.del');
    remove.setAttribute('aria-label', `Delete ${run.name}`); remove.title = `Delete ${run.name}`;
    remove.addEventListener('click', () => {
      const index = S.savedRuns.indexOf(run);
      S.savedRuns.splice(index,1);
      removedRunIds.add(run.id);
      persistSavedRuns(); renderAnalyseRunList(); drawAnalyseChart();
      analyseFeedback(`Removed “${run.name}”. `, () => {
        removedRunIds.delete(run.id);
        if (!S.savedRuns.includes(run)) S.savedRuns.splice(Math.min(index,S.savedRuns.length),0,run);
      });
      document.querySelector('#analyse-feedback button')?.focus();
    });
    wrap.appendChild(card);
  }
}

// Render the analyser chart with axes, gridlines, and all visible runs.
// Y axis is κ (1/m) or R (mm) depending on S.analyseYMode.
function runDisplayColor(color, light = document.body.classList.contains('theme-light')) {
  if (!light || !/^#[0-9a-f]{6}$/i.test(color)) return color;
  return '#' + color.slice(1).match(/../g).map(v => Math.round(parseInt(v,16)*0.62).toString(16).padStart(2,'0')).join('');
}
function drawAnalyseChart() {
  S.refreshComparison?.();
}

function openAnalyseModal() {
  const modal = document.getElementById('analyse-modal');
  if (!modal) return;
  const contextMode = S.layers.length ? S.plotQuantity : S.savedRuns.at(-1)?.meta?.plotMode || S.plotActuatorMode;
  if (S._analyseContextMode !== contextMode) {
    S.analyseYMode = contextMode === 'linear' ? 'stroke' : contextMode === 'rotation' ? 'rotation' : 'kappa';
    document.querySelectorAll('input[name="analyse-y"]').forEach(r => r.checked = r.value === S.analyseYMode);
    S._analyseContextMode = contextMode;
  }
  modal.classList.remove('hidden');
  modal.setAttribute('aria-hidden', 'false');
  renderAnalyseRunList();
  // The comparison observer updates the chart on open and resize.
}
function closeAnalyseModal() {
  const modal = document.getElementById('analyse-modal');
  if (!modal) return;
  modal.classList.add('hidden');
  modal.setAttribute('aria-hidden', 'true');
}

function exportAllSavedRunsAsCSV() {
  if (S.savedRuns.length === 0) {
    log('No saved runs to export.', 'warn');
    return;
  }
  const blob = new Blob([savedRunsToCSV(S.savedRuns)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sigma-saved-runs-${Date.now()}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
  log(`Exported ${S.savedRuns.length} saved run(s) to CSV.`, 'info');
}

// ──────────────────────────────────────────────────────────────────
// Shared writer for study exports and packaged actuator tests.
// Minimal ZIP writer using the STORED (no-compression) method.
// Input: array of { name: string, bytes: Uint8Array }.
// Output: Uint8Array containing the .zip bytes.
// Implements PKZIP format: per-file local header + raw bytes, then
// a central directory + end-of-central-directory record. CRC32 is
// computed on the fly. No date/time fields (zeroed). UTF-8 names.
//
// Why hand-rolled rather than JSZip: JSZip is ~95 KB and we only
// need uncompressed STORED-format writes. This is ~80 lines of code
// and zero dependencies, which matters for a Chrome extension where
// every KB of bundled JS adds to the review surface.
function buildZip(entries) {
  // CRC32 table
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  const enc = new TextEncoder();
  const localParts = [];        // {nameBytes, bytes, crc, offset}
  const centralParts = [];
  let offset = 0;

  for (const e of entries) {
    const nameBytes = enc.encode(e.name);
    const data = e.bytes;
    const crc = crc32(data);
    // Local file header (30 bytes + name)
    const local = new ArrayBuffer(30 + nameBytes.length);
    const dv = new DataView(local);
    dv.setUint32(0, 0x04034b50, true);   // signature
    dv.setUint16(4, 20, true);           // version needed
    dv.setUint16(6, 0, true);            // flags
    dv.setUint16(8, 0, true);            // method = STORED
    dv.setUint16(10, 0, true);           // mod time
    dv.setUint16(12, 0, true);           // mod date
    dv.setUint32(14, crc, true);         // CRC32
    dv.setUint32(18, data.length, true); // compressed size
    dv.setUint32(22, data.length, true); // uncompressed size
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true);           // extra length
    const localBytes = new Uint8Array(local);
    localBytes.set(nameBytes, 30);
    localParts.push({ localBytes, data });

    // Save info for central directory
    centralParts.push({ nameBytes, crc, size: data.length, offset });
    offset += localBytes.length + data.length;
  }

  // Central directory
  const centralBytes = [];
  for (const c of centralParts) {
    const cd = new ArrayBuffer(46 + c.nameBytes.length);
    const dv = new DataView(cd);
    dv.setUint32(0, 0x02014b50, true);   // central dir signature
    dv.setUint16(4, 20, true);           // version made by
    dv.setUint16(6, 20, true);           // version needed
    dv.setUint16(8, 0, true);            // flags
    dv.setUint16(10, 0, true);           // method
    dv.setUint16(12, 0, true);           // time
    dv.setUint16(14, 0, true);           // date
    dv.setUint32(16, c.crc, true);
    dv.setUint32(20, c.size, true);
    dv.setUint32(24, c.size, true);
    dv.setUint16(28, c.nameBytes.length, true);
    dv.setUint16(30, 0, true);           // extra
    dv.setUint16(32, 0, true);           // comment
    dv.setUint16(34, 0, true);           // disk
    dv.setUint16(36, 0, true);           // internal attrs
    dv.setUint32(38, 0, true);           // external attrs
    dv.setUint32(42, c.offset, true);
    const arr = new Uint8Array(cd);
    arr.set(c.nameBytes, 46);
    centralBytes.push(arr);
  }
  let cdSize = 0;
  for (const b of centralBytes) cdSize += b.length;
  const cdOffset = offset;

  // End of central directory record (22 bytes)
  const eocd = new ArrayBuffer(22);
  {
    const dv = new DataView(eocd);
    dv.setUint32(0, 0x06054b50, true);
    dv.setUint16(4, 0, true);            // disk number
    dv.setUint16(6, 0, true);            // disk with central dir
    dv.setUint16(8, centralParts.length, true);
    dv.setUint16(10, centralParts.length, true);
    dv.setUint32(12, cdSize, true);
    dv.setUint32(16, cdOffset, true);
    dv.setUint16(20, 0, true);           // comment length
  }

  // Concatenate everything
  const total = offset + cdSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const lp of localParts) {
    out.set(lp.localBytes, p); p += lp.localBytes.length;
    out.set(lp.data, p);       p += lp.data.length;
  }
  for (const cb of centralBytes) { out.set(cb, p); p += cb.length; }
  out.set(new Uint8Array(eocd), p);
  return out;
}

// Trigger a browser download for the given Uint8Array as filename.
function downloadBytes(bytes, filename, mime = 'application/zip') {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

async function downloadDemoSTLs(id) {
  try {
    const files=await testFiles(id);
    downloadBytes(buildZip(files),tests[id].download);
    log('Downloaded '+tests[id].download+' including the geometry, material parameters and measurements.', 'info');
  } catch (err) {
    log(err.message,'err');
    announce('Test download failed. '+err.message);
  }
}

function onResize() {
  const c = document.getElementById('viewport-canvas');
  const w = c.clientWidth, h = c.clientHeight;
  if (!w || !h || !S.camera || !S.renderer) return;
  // Keep the same fraction of the limiting field of view on rotation or
  // resize, preserving the user's zoom, pan and viewing direction.
  const aspect = w / h;
  const old = S.camera.aspect;
  if (S.controls && S.layers.length && old > 0 && old !== aspect) {
    const tan = Math.tan(S.camera.fov * Math.PI / 360);
    const aperture = a => Math.sin(Math.atan(Math.min(1, a) * tan));
    const ratio = aperture(old) / aperture(aspect);
    S.camera.position.sub(S.controls.target).multiplyScalar(ratio).add(S.controls.target);
    S.camera.near *= ratio;
    S.camera.far *= ratio;
  }
  S.camera.aspect = aspect;
  S.camera.updateProjectionMatrix();
  S.renderer.setSize(w, h);
  requestSceneDraw();
}

// Yield a rendering opportunity before synchronous preparation or meshing.
// A timeout by itself can fire before the browser presents the busy state.
function afterPaint() {
  return new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

// Keep static scenes off the GPU while the operator navigates setup.
// Camera changes and edits repaint immediately. A periodic refresh covers
// asynchronous layer and overlay changes that aren't driven by an input.
let renderedSection = false, sceneDirty = true, lastRender = 0;
let presentTransition = false;
function requestSceneDraw() { sceneDirty = true; }
for (const event of ['input','change','click','pointerup','keydown']) {
  document.addEventListener(event,requestSceneDraw,true);
}
document.addEventListener('pointermove', event => {
  if (event.buttons) requestSceneDraw();
},true);
function animate() {
  // Let the toolbar and workspace paint before the first solver
  // slice or WebGL draw. Pause remains usable during this first frame.
  if (presentTransition) {
    presentTransition = false;
    S.rafHandle = requestAnimationFrame(animate);
    return;
  }
  S.controls.update();
  if (S.isRunning && S.solver) {
    requestSceneDraw();
    const t0 = performance.now();
    let baseDt;
    const wasFBar = S.solver.useFBar;
    let completedSteps = 0;
    if (S.solver.staticActive) {
      // One slice of the static solve; the explicit loop below is skipped while it runs.
      try {
        const out = S.solver.advanceStatic(60);
        if (!out.done) {
          const r = out.record;
          if (r.phase === 'plateau') {
            if (r.result?.bulkRefactorRetry) log(`Pressure point ${r.index+1} reached equilibrium after rebuilding the preconditioner at each correction.`, 'info');
            if (r.result?.bulkRestarts?.length) log(`Pressure point ${r.index+1}: the bulk stiffness ramp failed at full load, so the static solve restarted from rest ${r.result.bulkRestarts.length} time${r.result.bulkRestarts.length === 1 ? '' : 's'} with a tenfold higher first cap on the bulk modulus.`, 'warn');
            S.solver._scheduleAdvanced = false;
            measurementUI?.invalidate(); fieldSummaryCache=null; fieldPanel?.afterStep();
            recordEquilibriumSample();
            // The generator yields the final accepted plateau before returning.
            // Consume its completion here, before the animation loop pauses.
            // Otherwise the editor treats a finished sweep as a live trial.
            if(S.solver.converged) S.solver.advanceStatic(0);
          }
          else if (r.phase === 'level') setStatus(`Static solve: ${(100*r.loadFraction).toFixed(0)}% of the load${r.bulkRatioCap ? `, bulk modulus capped at ${r.bulkRatioCap.toFixed(0)} G₀` : ''}, residual ${r.relativeResidual.toExponential(1)}.`);
          else if (r.phase === 'restart') log(`The bulk stiffness ramp failed at full load. The static solve is restarting from rest with a first bulk cap of ${r.bulkStart} G (attempt ${r.attempt} of 4).`, 'info');
          else if (r.phase === 'tangent') setStatus(`Static solve: factorizing the tangent stiffness (${(100*r.fraction).toFixed(0)}%).`);
        } else if (out.result) {
          const res = out.result;
          if (res.converged) {
            measurementUI?.invalidate(); fieldSummaryCache=null; fieldPanel?.afterStep();
          }
          if (res.bulkRefactorRetry) log(res.bulkRefactorRetry.stageAccepted
            ? 'The bulk stiffness ramp stalled. Rebuilding the preconditioner at each correction recovered the stalled stage.'
            : 'Rebuilding the preconditioner did not recover the stalled bulk stiffness stage.', res.bulkRefactorRetry.stageAccepted ? 'info' : 'warn');
          if (res.converged) log(`Static solve: equilibrium in ${res.seconds.toFixed(1)} s (${res.iterations} iterations, ${res.factorisations} tangent factorizations, relative residual ${res.relativeResidual.toExponential(1)}).`, 'info');
          else if (res.contactDetected) log('Static solve: surfaces touch at the solution it found without contact. Repeating this load step with dynamic relaxation and contact.', 'warn');
          else if (!Number.isInteger(S.solver.acceptedPlateauIndex)) log(`Static solve stopped at ${(100*res.loadFractionReached).toFixed(0)}% of the load. Continuing with dynamic relaxation from the last accepted state.`, 'warn');
        }
      } catch (error) {
        log(`Static solve stopped: ${error.message} Continuing with dynamic relaxation.`, 'warn');
      }
      completedSteps = 1;
    }
    else for (let i = 0; i < S.stepsPerFrame; i++) {
      if (S.conformingCase && S.solver.totalSteps >= S.conformingCase.run.maxSteps) break;
      try {
        // Contact activation can change the safe step without a change of mesh.
        // Use the geometry at the start of each increment, including after resume.
        baseDt ??= S.conformingCase ? (S.solver._caseStableDt ??= S.solver.estimateDt()) : S.solver.estimateDt();
        const contactDt = S.solver.useContact ? S.solver.contactTimeStepLimit() : Infinity;
        const gasDt = S.gasCircuits.length ? S.solver.gasTimeStepLimit() : Infinity;
        const dt = Math.min(baseDt,contactDt,gasDt)*(S.conformingCase?.run.dtScale??1);
        S.solver.step(dt);
        if (S.conformingCase && S.solver.totalSteps >= S.conformingCase.run.maxSteps
            && !S.solver.converged && !S.solver._collapseDetected && !Number.isInteger(S.solver.acceptedPlateauIndex)) {
          S.solver.refreshReportedState();
        }
      } catch(error) {
        S.solver._fail('Integration stopped: '+error.message);
        break;
      }
      if(!S.solver._collapseDetected)fieldPanel?.afterStep();
      completedSteps++;
      S.totalSteps = S.solver.totalSteps;
      // The accepted load and index stay live until the next solver step.
      if (S.solver._scheduleAdvanced) {
        S.solver._scheduleAdvanced = false;
        recordEquilibriumSample();
      }
      if (S.solver.converged && S.conformingCase?.run.stopAtEquilibrium !== false) break;
      if (S.solver._collapseDetected) break;
      // Yield between unchanged solver steps so Pause and controls stay responsive.
      if (performance.now() - t0 > 20) break;
    }
    // Detect auto-disable mid-frame and surface to user
    if (wasFBar && !S.solver.useFBar && S.solver._fbarAutoDisabled) {
      log(`F-bar was switched off at step ${S.solver._fbarAutoDisableStep} after pressure oscillated between neighboring elements. The run continues with standard T4 (P1) elements. Reset the deformation to retry F-bar.`, 'warn');
      // The checkbox retains the user's request for a future reset.
      const cb = document.getElementById('fbar-toggle');
      if (cb) cb.checked = S.solver.requestedFBar;
    }
    // Detect early-collapse and halt the solver
    if (S.solver._collapseDetected && !S._collapseHandled) {
      fieldPanel?.reset();
      S._collapseHandled = true;
      S.isRunning = false;
      document.getElementById('btn-run').disabled = false;
      document.getElementById('btn-pause').disabled = true;
      document.getElementById('stat-status').textContent = 'COLLAPSED';
      setMode('IDLE');
      const reason = S.solver._collapseReason || 'a numerical failure was detected';
      document.getElementById('stat-status').textContent = 'NOT CONVERGED';
      setStatus('Stopped without equilibrium. Open Messages, then choose More actions (⋯) › Reset deformation.');
      log(`Solver halted at step ${S.solver._collapseStep}: ${reason}. The displayed state is not an accepted equilibrium. Check mesh quality and wall resolution, material parameters, loads and numerical settings. This numerical failure alone does not establish physical snap-through, material failure, or an operating-pressure limit. Choose More actions (⋯) › Reset deformation before retrying.`, 'err');
    }
    S.lastStepTimeMs = (performance.now() - t0) / Math.max(completedSteps, 1);
    syncDeformedMeshFromSolver();
    updateRunStats();
    if (S.solver.converged && S.conformingCase?.run.stopAtEquilibrium !== false) {
      recordEquilibriumSample();
      S.isRunning = false;
      document.getElementById('btn-run').disabled = false;
      document.getElementById('btn-pause').disabled = true;
      document.getElementById('stat-status').textContent = 'CONVERGED';
      document.getElementById('btn-extract').disabled = false;
      setMode('CONVERGED');
      setStatus('Equilibrium accepted. Save the run or export its samples.');
      enableStep('stack');
      log('Equilibrium accepted. Save this run for comparison.', 'info');
      for (const warning of S.solver.materialStability?.warnings || []) log(warning,'warn');
    } else if (S.conformingCase && S.solver.totalSteps >= S.conformingCase.run.maxSteps && !S.solver._collapseDetected) {
      S.isRunning=false;
      document.getElementById('stat-status').textContent='STEP LIMIT';
      setMode('STEP LIMIT');
      updateWorkflow(true);
      if(S.solver.converged) recordEquilibriumSample();
      else updateROCAnalysis(true);
      setStatus('Case step limit reached. Inspect or export the final state.');
      log('Case step limit reached at '+S.solver.totalSteps+' steps.', 'info');
    }
    // A completed slice can end inside the normal 150 ms update interval.
    // Publish the final checks in the same turn as the stopped solver.
    if (!S.isRunning) updateWorkflow(true);
  }
  fieldPanel?.update();
  measurementUI?.update();
  syncResearchGate();
  refreshWorkbench();
  refreshInterface();
  // The first clipped frame can compile a shader. Paint the Section
  // controls first, and avoid redrawing behind a modal viewer.
  const section = !!S.sectionActive;
  if (S.layers.length && (sceneDirty || performance.now() - lastRender >= 250) &&
      section === renderedSection && !S.isMeshing && !S.isImporting &&
      !document.querySelector('dialog[open], #analyse-modal:not(.hidden), #material-modal-backdrop:not(.hidden)')) {
    S.renderer.render(S.scene, S.camera);
    lastRender = performance.now();
    sceneDirty = false;
  }
  renderedSection = section;
  const now = performance.now();
  const dt = now - S.lastFrameTime;
  if (dt > 0) S.fps = 0.9*S.fps + 0.1*(1000/dt);
  S.lastFrameTime = now;
  document.getElementById('ro-fps').textContent = S.fps.toFixed(0);
  document.getElementById('ro-steptime').textContent = S.lastStepTimeMs.toFixed(2) + ' ms';
  // ROC analysis: append samples + redraw chart if pressure/curvature
  // changed meaningfully since last sample (throttled inside).
  updateROCAnalysis();
  updateWorkflow();
  S.rafHandle = requestAnimationFrame(animate);
}

function installGasCircuits(solver,specs) {
  for (const {id,shellIds,options} of specs) {
    const members=shellIds.map(key=>S.shells.find(shell=>shell.id===key));
    if(members.some(shell=>shell?.kind!=='cavity'))throw new Error('Gas circuits require closed internal cavities.');
    solver.setGasCircuit(id,members,options);
  }
}

// Build and check a replacement before changing the live workspace. Gas edits
// restart the simulation clock and preserve a preloaded case's starting shape.
function commitGasCircuits(specs) {
  if (!S.solver || !S.tetMesh) throw new Error('Build the mesh first.');
  if (S.isRunning) throw new Error('Pause the run before changing the gas circuit.');
  const candidate = new Solver(S.tetMesh,
    S.layers.map(l=>createMaterial({...requirePreset(l.materialKey),presetKey:l.materialKey})),
    {massScale:S.solver.massScale,tetMaterial:S.tetMesh.tetLayer,element:S.solver.elementType,
      initialPositions:S.conformingCase?.initialPositions});
  candidate.setFixedNodes(S.pinnedNodes);
  installGasCircuits(candidate,specs);
  if(S.shells.length>=2) candidate.attachContact(S.shells,{enabled:true});
  candidate._layerKeys=S.layers.map(l=>l.materialKey);
  if((S.solver.totalSteps || S.solver.staticActive || S.rocSamples.length) && !confirm('Apply this gas circuit and restart from the initial configuration? The current response curve will be cleared.'))return;
  S.gasCircuits=specs;
  markGasMembers(S.shells,specs);
  S.solver=candidate;
  resetResponse();
  ensureSolver();
  applyShellPressuresToSolver();
  renderShellsList();
  buildCavityHilites();
  syncDeformedMeshFromSolver();
  updateRunStats();
  updateWorkflow(true);
  announce('Gas settings applied. The run starts from its initial configuration.');
}

function resetResponse() {
  fieldPanel?.reset();
  S.totalSteps=0;S.rocSamples=[];S.rocLastSampleStep=-1;S._collapseHandled=false;S.cellTransform=null;
  document.getElementById('btn-extract').disabled=true;
  document.getElementById('btn-stack').disabled=true;
  destroyStack();drawROCChart();
}

function resetCaseControls() {
  const imported=!!S.conformingCase;
  if(imported)for(const layer of S.layers)layer.geometry.dispose();
  fieldPanel?.reset();
  S.conformingCase=null;S.gasCircuits=[];
  document.getElementById('gas-circuits').replaceChildren();
  document.getElementById('shells-list').replaceChildren();
  const pin=document.getElementById('pin-axis');
  pin.querySelector('option[value="case"]').hidden=true;
  if(pin.value==='case')pin.value='-x';
  if(imported){
    const element=document.getElementById('element-select'), stat=document.getElementById('static-toggle');
    element.value=element.dataset.beforeCase || 'hex';
    stat.checked=stat.dataset.beforeCase==='true';
    element.disabled=stat.disabled=false;
    updateStaticMethod();
    for (const [id,min,max,step] of [['ms-slider',1,1000,1],['damp-slider',10,500,10],['ramp-slider',200,5000,100]]) {
      const el=document.getElementById(id);el.min=min;el.max=max;el.step=step;
    }
  }
}

function applyCaseRange(id,valId,number,suffix='') {
  const el=document.getElementById(id);
  el.min=Math.min(+el.min,number);el.max=Math.max(+el.max,number);
  el.step=id==='ramp-slider'?'1':'any';el.value=number;
  document.getElementById(valId).textContent=String(number)+suffix;
}

async function openCase(read,confirmReplacement=true) {
  if(S.isImporting || S.isMeshing)return;
  if(confirmReplacement && S.layers.length && !confirm('Replace this assembly with the conforming case? Export the current response first if you need it.'))return;
  S.isImporting=true;
  updateWorkflow(true);
  try {
    await afterPaint();
    const raw=await read();
    const {parsed,solver,layers,specs}=prepareWorkbenchCase(raw,TET_HARD,LAYER_COLORS);
    clearAll();
    const element=document.getElementById('element-select'), stat=document.getElementById('static-toggle');
    element.dataset.beforeCase=element.value;
    stat.dataset.beforeCase=String(stat.checked);
    element.value='tet';stat.checked=false;
    element.disabled=stat.disabled=true;
    updateStaticMethod();
    S.conformingCase=parsed;S.tetMesh=parsed.mesh;S.shells=parsed.shells;S.layers=layers;S.nextLayerId=layers.length;
    S.gasCircuits=specs;S.solver=solver;S.meshedResolution=null;S.meshWarnings=[];
    S.pinnedNodes=new Set(parsed.fixedNodes);S.solver._layerKeys=layers.map(l=>l.materialKey);
    const pin=document.getElementById('pin-axis');
    pin.querySelector('option[value="case"]').hidden=false;pin.value='case';
    document.getElementById('fixture-mode').value='free';
    document.getElementById('actuation-axis').value='+x';
    document.getElementById('contact-toggle').checked=Boolean(parsed.contact);
    document.getElementById('contact-penalty-mode').value=parsed.contact?.mode || 'manual';
    if (parsed.contact?.mode==='manual') {
      const control=document.getElementById('contact-k-slider');
      const exponent=Math.log10(parsed.contact.stiffnessNPerM);
      control.min=Math.min(4,exponent);control.max=Math.max(7,exponent);control.step='any';control.value=String(exponent);
      // Preserve the imported coefficient exactly while the thumb stays untouched.
      control.dataset.exactStiffness=String(parsed.contact.stiffnessNPerM);
    }
    document.getElementById('fbar-toggle').checked=solver.requestedFBar;
    document.getElementById('fbar-blend-slider').value=String(solver.fbarBlend);
    document.getElementById('fbar-blend-val').textContent=solver.fbarBlend.toFixed(2);
    document.getElementById('char-slider').value=1;document.getElementById('char-val').textContent='1';
    applyCaseRange('ms-slider','ms-val',parsed.run.massScale,'×');
    applyCaseRange('damp-slider','damp-val',parsed.run.damping);
    applyCaseRange('ramp-slider','ramp-val',parsed.run.rampSteps);
    S.showEdges=false;document.getElementById('opt-edges').checked=false;
    renderLayersList();buildDeformedMesh();buildCavityHilites();buildLayerOverlays();
    if(S.showOriginal)ensureGhostMesh();
    if(S.shells.length>=2 && !solver.contact)solver.attachContact(S.shells,{enabled:true});
    ensureSolver();
    selectROCTrackers(S.tetMesh,S.shells);onStackAxisChange();rebuildPinMarkers();
    syncDeformedMeshFromSolver();fitCurrentView();
    const m=parsed.mesh;
    setKV('mesh-stats',[['Nodes',formatNum(m.nodeCount)],['T4 elements',formatNum(m.tetCount)],
      ['Surface triangles',formatNum(m.surface.length/3)],['Minimum altitude',(m.minAltitude*1000).toPrecision(3)+' mm']]);
    document.getElementById('pin-count').textContent=formatNum(S.pinnedNodes.size);
    document.getElementById('wm-state').textContent='CONFORMING T4';
    renderShellsList();
    for(const step of ['cavity','bc','solve'])enableStep(step);
    markStepDone('cell');markStepDone('bc');showStep('cavity');
    document.getElementById('btn-export').disabled=false;document.getElementById('btn-reset').disabled=false;
    setMode('MESHED');setStatus('Loaded '+parsed.name);
    log('Loaded '+parsed.name+' with '+m.tetCount+' supplied T4 elements, '+S.pinnedNodes.size+' fixed nodes and '+specs.length+' gas circuits.','info');
    if(parsed.initialPositions)log('The initial coordinates are supplied by the case. Reset restores this configuration.','info');
    announce('Opened '+parsed.name+'. Review the loads or press Run.',null,'case-open');
    updateRunStats();
  }catch(error){
    log('Case import failed: '+error.message,'err');announce('Case import failed: '+error.message);
  }finally{S.isImporting=false;updateWorkflow(true);}
}

document.getElementById('btn-save-case').addEventListener('click',()=>{
  if (!S.conformingCase || S.isRunning || S.isImporting || S.isMeshing) return;
  try {
    if (document.getElementById('fixture-mode').value !== 'free') throw new Error('Only free output is supported in this case format.');
    if (Number(document.getElementById('char-slider').value)>1) throw new Error('A pressure sweep cannot be saved as a single case.');
    if (S.pressureInputError || [...document.querySelectorAll('.shell-pressure')].some(el=>!el.disabled && !el.closest('.shell-constant-params.hidden') && (!el.validity.valid || !el.value.trim()))) throw new Error('Correct the pressure inputs before saving.');
    if (document.querySelector('.gas-form[data-dirty]')) throw new Error('Apply pending gas circuit edits before saving.');
    const raw=caseFromWorkbench(S);
    const name=(raw.name||'model').replace(/[^a-z0-9._-]+/ig,'-').slice(0,90);
    downloadBytes(new TextEncoder().encode(JSON.stringify(raw)+'\n'),name+'-setup.json','application/json');
    announce('Case setup saved. For deformations and measurements, export research data.');
  } catch(error) { announce('Setup could not be saved. '+error.message); }
});
async function readCaseFile(file) {
  if (file.size > MAX_CASE_BYTES) throw new Error(`The file is ${(file.size/1048576).toFixed(0)} MB. The editor accepts case files up to ${MAX_CASE_BYTES/1048576} MB.`);
  return JSON.parse(await file.text());
}
document.getElementById('btn-case-import').addEventListener('click',()=>document.getElementById('case-file').click());
document.getElementById('case-file').addEventListener('change',async e=>{
  const file=e.target.files[0];if(file)await openCase(()=>readCaseFile(file));e.target.value='';
});

// ── STL loading (multi-file) ─────────────────────────────────────
const fileInput = document.getElementById('file-input');
fileInput.addEventListener('change', async (e) => {
  const files = Array.from(e.target.files);
  await importSTLFiles(files);
  fileInput.value = '';
});
// All entry points use the same versioned inputs. Load the complete pair
// before clearing the editor, including on a failed second-layer request.
async function dispatchDemo(id) {
  if(S.isMeshing||S.isImporting||S.isRunning||!Object.hasOwn(tests,id))return false;
  S.isImporting=true;
  try {
    const study=await loadTest(id);
    S.isImporting=false;
    applyTest(study);
    return true;
  } catch(error) {
    log('Test import failed. '+error.message,'err');
    announce('Test import failed. '+error.message);
    return false;
  } finally {
    S.isImporting=false;
    document.getElementById('unit-select').value='0.001';
    updateWorkflow(true);
  }
}
const testPicker=document.getElementById('demo-select');
document.getElementById('btn-load-demo').addEventListener('click',()=>dispatchDemo(testPicker.value));
document.getElementById('btn-demo-download').addEventListener('click',()=>downloadDemoSTLs(testPicker.value));
async function openLinkedTest() {
  const id=testFromHash(location.hash);
  if(!id||S.isImporting||S.isMeshing||S.isRunning)return;
  if(S.layers.length&&!confirm('Replace this assembly with the selected actuator test? Save your current run first if needed.'))return;
  if(await dispatchDemo(id))document.getElementById('btn-mesh').click();
}
window.addEventListener('load',openLinkedTest,{once:true});
window.addEventListener('hashchange',openLinkedTest);

async function importSTLFiles(files) {
  if (S.isMeshing || S.isImporting) { announce('Wait for the current import or mesh to finish.'); return; }
  const stls = files.filter(f => /\.stl$/i.test(f.name));
  if (S.conformingCase && stls.length) { announce('Clear the conforming case before adding STL parts.'); return; }
  if (!stls.length) { announce('Choose an STL file. You can import several assembly parts together.'); return; }
  if (files.length !== stls.length) announce('Only STL files were imported.');
  S.isImporting = true;
  updateWorkflow(true);
  const before = S.layers.length;
  try {
    await afterPaint();
    for (const f of stls) await loadSTLAsLayer(f);
    const added = S.layers.length - before;
    if (added) {
      showStep('cell'); fitCurrentView();
      announce(`Added ${added} ${added === 1 ? 'part' : 'parts'}. Check dimensions and materials before meshing.`);
    }
  } finally { S.isImporting = false; updateWorkflow(true); }
}
// File drops add parts in their existing coordinate system, like the file picker.
let fileDragDepth = 0;
document.addEventListener('dragenter', e => {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
  e.preventDefault(); fileDragDepth++; document.body.classList.add('file-drag');
});
document.addEventListener('dragover', e => {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', () => {
  if (--fileDragDepth <= 0) { fileDragDepth = 0; document.body.classList.remove('file-drag'); }
});
document.addEventListener('drop', e => {
  if (!e.dataTransfer?.files.length) return;
  e.preventDefault(); fileDragDepth = 0; document.body.classList.remove('file-drag');
  const files=Array.from(e.dataTransfer.files);
  if (files.length===1 && /\.json$/i.test(files[0].name)) void openCase(()=>readCaseFile(files[0]));
  else void importSTLFiles(files);
});

// Reject a file the loader cannot read before it reserves memory for the
// triangle count in the header. The loader treats a file as text when
// "solid" starts within its first five bytes and as binary otherwise.
const MAX_STL_BYTES = 256*1048576, MAX_CASE_BYTES = 128*1048576;
function checkSTLBytes(buffer) {
  if (buffer.byteLength < 84) throw new Error('The file is too short to be an STL.');
  const stated = new DataView(buffer).getUint32(80, true);
  if (84 + 50*stated === buffer.byteLength) return;
  if (/^[\s\S]{0,4}solid/.test(String.fromCharCode(...new Uint8Array(buffer, 0, 9)))) return;
  if (84 + 50*stated > buffer.byteLength) throw new Error(`The STL header declares ${stated.toLocaleString('en-US')} triangles, but the file holds ${Math.floor((buffer.byteLength-84)/50).toLocaleString('en-US')}. Export the part again.`);
}

async function loadSTLAsLayer(file) {
  try {
    if (file.size > MAX_STL_BYTES) throw new Error(`The file is ${(file.size/1048576).toFixed(0)} MB. The editor accepts STL files up to ${MAX_STL_BYTES/1048576} MB. Reduce the triangle count in your CAD export.`);
    const buffer = await file.arrayBuffer();
    checkSTLBytes(buffer);
    const loader = new STLLoader();
    let geom = loader.parse(buffer);
    if (geom.index) geom = geom.toNonIndexed();
    const coordinates = geom.attributes.position?.array;
    if (!coordinates || coordinates.length < 9 || coordinates.length % 9 || !coordinates.every(Number.isFinite)) throw new Error('The file does not contain a finite triangle surface.');
    addLayerFromGeometry(geom, file.name);
    log(`Part added: ${file.name} (${geom.attributes.position.count / 3} triangles)`, 'info');
  } catch (e) {
    log(`STL parse failed: ${e.message}`, 'err');
    announce(`Could not import ${file.name}: ${e.message}`);
  }
}

// Rotate every loaded layer so the model's dominant planar face becomes the
// horizontal base. This is the fix for STLs that were exported at an angle:
// none of the six axis-aligned PIN FACE options line up with the true base
// until the part is re-levelled.
//
// "Dominant planar face" is found from the area-weighted normal covariance
// M = Σ_tri area · (n ⊗ n) over all surface triangles. The eigenvector of M
// with the largest eigenvalue is the direction along which the most face area
// is normal-aligned — i.e. the normal of the largest flat face (for a slab,
// the through-thickness axis). We rotate that axis to vertical so the widest
// face lies flat, then drop a default −Z pin on it. The same rotation is
// applied to all layers about the shared origin, preserving registration.
function layFlatOnLargestFace() {
  if (!S.layers || S.layers.length === 0) { log('Load a model before laying it flat.', 'warn'); return; }

  // Accumulate the area-weighted normal covariance across all layers.
  const M = [0,0,0, 0,0,0, 0,0,0];
  let totalArea = 0;
  for (const L of S.layers) {
    const pos = L.geometry.attributes.position.array;
    const nTri = (pos.length / 9) | 0;
    for (let t = 0; t < nTri; t++) {
      const o = t * 9;
      const ax = pos[o],   ay = pos[o+1], az = pos[o+2];
      const bx = pos[o+3], by = pos[o+4], bz = pos[o+5];
      const cx = pos[o+6], cy = pos[o+7], cz = pos[o+8];
      const e1x = bx-ax, e1y = by-ay, e1z = bz-az;
      const e2x = cx-ax, e2y = cy-ay, e2z = cz-az;
      let nx = e1y*e2z - e1z*e2y;
      let ny = e1z*e2x - e1x*e2z;
      let nz = e1x*e2y - e1y*e2x;
      const twoA = Math.hypot(nx, ny, nz);
      if (twoA < 1e-20) continue;
      const area = 0.5 * twoA;
      nx /= twoA; ny /= twoA; nz /= twoA;       // unit normal
      M[0] += area*nx*nx; M[1] += area*nx*ny; M[2] += area*nx*nz;
      M[4] += area*ny*ny; M[5] += area*ny*nz; M[8] += area*nz*nz;
      totalArea += area;
    }
  }
  if (totalArea <= 0) { log('Model has no usable surface area to level.', 'err'); return; }
  M[3] = M[1]; M[6] = M[2]; M[7] = M[5];

  // Dominant face-normal axis = eigenvector of the largest eigenvalue.
  const { values, vectors } = symmetricEigen(M);
  let im = 0;
  if (values[1] > values[im]) im = 1;
  if (values[2] > values[im]) im = 2;
  let n = vectors[im];
  const nl = Math.hypot(n[0], n[1], n[2]) || 1;
  n = [n[0]/nl, n[1]/nl, n[2]/nl];

  // Rotate this axis to vertical. Mapping to whichever pole (±Z) is nearer
  // keeps the rotation ≤ 90° — both leave the wide face horizontal.
  let target = [0, 0, -1];
  let dot = n[0]*target[0] + n[1]*target[1] + n[2]*target[2];
  if (dot < 0) { target = [0, 0, 1]; dot = -dot; }

  let axx = n[1]*target[2] - n[2]*target[1];
  let axy = n[2]*target[0] - n[0]*target[2];
  let axz = n[0]*target[1] - n[1]*target[0];
  const axl = Math.hypot(axx, axy, axz);
  if (axl < 1e-9) {
    log('The largest face is already normal to Z. No rotation needed. Fixed face set to −Z.', 'info');
    const pinSelEarly = document.getElementById('pin-axis');
    if (pinSelEarly) pinSelEarly.value = '-z';
    return;
  }
  axx /= axl; axy /= axl; axz /= axl;
  const angle = Math.acos(Math.max(-1, Math.min(1, dot)));
  const mat = new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(axx, axy, axz), angle);

  // Apply to all layers (about the shared origin), then re-centre on the first
  // layer's bbox centre to match the import convention.
  for (const L of S.layers) {
    L.geometry.applyMatrix4(mat);
    L.geometry.computeVertexNormals();
    L.geometry.computeBoundingBox();
  }
  const bb0 = S.layers[0].geometry.boundingBox;
  const cx = (bb0.max.x + bb0.min.x) / 2;
  const cy = (bb0.max.y + bb0.min.y) / 2;
  const cz = (bb0.max.z + bb0.min.z) / 2;
  for (const L of S.layers) {
    L.geometry.translate(-cx, -cy, -cz);
    L.geometry.computeBoundingBox();
  }
  S.firstLayerOffset = [
    (S.firstLayerOffset ? S.firstLayerOffset[0] : 0) - cx,
    (S.firstLayerOffset ? S.firstLayerOffset[1] : 0) - cy,
    (S.firstLayerOffset ? S.firstLayerOffset[2] : 0) - cz,
  ];
  fitCameraToBounds(S.layers[0].geometry.boundingBox);

  // The wide face is now the −Z base; default the pin there.
  const pinSel = document.getElementById('pin-axis');
  if (pinSel) pinSel.value = '-z';

  // Any existing mesh is now stale (built in the old orientation).
  document.getElementById('btn-extract').disabled = true;

  const angDeg = (angle * 180 / Math.PI).toFixed(1);
  log(`Laid flat: rotated ${angDeg}° so the largest planar face is horizontal. The widest face is now the −Z base and Fixed face is set to −Z. Build the mesh again in the new orientation.`, 'info');
  setStatus('Largest face aligned to −Z and selected as the fixed face. Rebuild the mesh to apply.');
}

function addLayerFromGeometry(geom, name) {
  // Apply unit scale and centring on the FIRST layer; subsequent layers
  // ride along (we only centre once, so additional layers stay registered).
  const unit = parseFloat(document.getElementById('unit-select').value);
  if (unit !== 1) geom.scale(unit, unit, unit);
  geom.computeVertexNormals();
  geom.computeBoundingBox();

  const isFirstLayer = S.layers.length === 0;
  if (isFirstLayer) {
    // Centre the scene on the first layer
    const bb = geom.boundingBox;
    const cx = (bb.max.x + bb.min.x)/2;
    const cy = (bb.max.y + bb.min.y)/2;
    const cz = (bb.max.z + bb.min.z)/2;
    geom.translate(-cx, -cy, -cz);
    S.firstLayerOffset = [-cx, -cy, -cz];
    geom.computeBoundingBox();
    // Camera framing is DEFERRED until after the mesh is added to the scene
    // (below). Rebuilding the view helpers touches the GPU; if that ever
    // throws it must not prevent the imported geometry from being displayed.
  } else {
    // Apply the same offset so layers stay registered
    const o = S.firstLayerOffset || [0,0,0];
    geom.translate(o[0], o[1], o[2]);
    geom.computeBoundingBox();
  }

  // The first two assignments are also used by the two-part procedural demos.
  const defaultMaterials = [CURRENT_MATERIAL_KEYS.ecoflex_00_30, CURRENT_MATERIAL_KEYS.dragon_skin_30,
    CURRENT_MATERIAL_KEYS.dragon_skin_20, CURRENT_MATERIAL_KEYS.ecoflex_00_50];
  const matKey = defaultMaterials[S.layers.length] || CURRENT_MATERIAL_KEYS.ecoflex_00_30;
  const color  = LAYER_COLORS[S.layers.length % LAYER_COLORS.length];

  const previewMat = new THREE.MeshStandardMaterial({
    color, metalness: 0.05, roughness: 0.6,
    transparent: true, opacity: 0.55,
    side: THREE.DoubleSide,
  });
  const previewMesh = new THREE.Mesh(geom, previewMat);
  S.scene.add(previewMesh);

  // Geometry is safely in the scene; now frame the camera on the first layer.
  // Guarded so a helper-rebuild hiccup can never hide the model.
  if (isFirstLayer) {
    try { fitCameraToBounds(geom.boundingBox); }
    catch (e) { console.warn('[addLayerFromGeometry] camera framing failed; geometry is still shown:', e); }
  }

  const layer = {
    id: S.nextLayerId++,
    name,
    geometry: geom,
    materialKey: matKey,
    triCount: geom.attributes.position.count / 3,
    color,
    previewMesh,
  };
  S.layers.push(layer);

  renderLayersList();
  document.getElementById('btn-mesh').disabled = false;
  { const lf = document.getElementById('layflat-field'); if (lf) lf.style.display = 'block'; }
  setStatus(`${S.layers.length} part${S.layers.length === 1 ? '' : 's'} loaded.`);
  setMode('PARTS');
  document.getElementById('wm-state').textContent = `${S.layers.length} PART${S.layers.length === 1 ? '' : 'S'}`;

  // Invalidate any prior mesh — adding/removing layers requires re-meshing
  if (S.tetMesh) discardTetMesh();
}

function fitCameraToBounds(bb) {
  const size = bb.getSize(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z);
  const dist = maxDim * 2.4 + 0.005;
  S.camera.position.set(dist, dist*0.7, dist);
  S.controls.target.set(0,0,0);

  S.scene.remove(S.gridHelper);
  if (S.gridHelper) disposeObject(S.gridHelper);   // free the old helper's GPU buffers
  const gridSize = Math.max(maxDim * 4, 0.02);
  const tc = getThemeColors();
  S.gridHelper = new THREE.GridHelper(gridSize, 20, tc.gridMain, tc.gridSub);
  S.gridHelper.material.transparent = true;
  S.gridHelper.material.opacity = 0.32;
  S.gridHelper.position.y = bb.min.y;
  S.scene.add(S.gridHelper);

  S.scene.remove(S.axesHelper);
  if (S.axesHelper) disposeObject(S.axesHelper);   // free the old helper's GPU buffers
  S.axesHelper = makeAxes(maxDim * 0.55);
  S.axesHelper.position.set(bb.min.x, bb.min.y, bb.min.z);
  S.scene.add(S.axesHelper);
  S.axesHelper.visible = S.showAxes && !S.sectionActive;

  // Scale bar: placed along +X at the floor (y = bb.min.y), offset
  // slightly outside the model's −Z face so it doesn't intersect.
  if (S.scaleBar) {
    S.scene.remove(S.scaleBar);
    disposeObject(S.scaleBar);
    S.scaleBar = null;   // drop the reference so it can't be disposed twice
  }
  S.scaleBar = makeScaleBar(maxDim);
  // Position: at the model's −X start, on the floor plane just below
  // the model bottom, offset *well* back from the −Z face so labels
  // don't collide with the model itself.
  S.scaleBar.position.set(
    bb.min.x,
    bb.min.y - maxDim * 0.04,        // just below the floor, no z-fight with grid
    bb.min.z - maxDim * 0.45,        // pushed firmly back from the model
  );
  S.scene.add(S.scaleBar);
  S.scaleBar.visible = S.showScale && !S.sectionActive;

  // Apply the new camera + controls state immediately and deterministically.
  // With damping enabled, relying on the next animation frame to settle can
  // leave the view pointed away from the freshly-framed model.
  if (S.controls) S.controls.update();
  if (S.camera && S.camera.updateProjectionMatrix) S.camera.updateProjectionMatrix();
}

function removeLayer(id) {
  if (S.conformingCase) return;
  const idx = S.layers.findIndex(L => L.id === id);
  if (idx < 0) return;
  const L = S.layers[idx];
  if (L.previewMesh) {
    S.scene.remove(L.previewMesh);
    disposeObject(L.previewMesh);
  }
  S.layers.splice(idx, 1);
  renderLayersList();
  if (S.tetMesh) discardTetMesh();
  if (S.layers.length === 0) {
    document.getElementById('btn-mesh').disabled = true;
    { const lf = document.getElementById('layflat-field'); if (lf) lf.style.display = 'none'; }
    setStatus('All parts removed. Import an STL to continue.');
  }
}

function setLayerMaterial(id, materialKey) {
  const L = S.layers.find(l => l.id === id);
  if (!L) return;
  createMaterial(requirePreset(materialKey));
  L.materialKey = materialKey;
  if (S.solver && S.tetMesh) {
    // Materials changed → solver must be rebuilt (masses change)
    S.solver = null;
    ensureSolver();
  }
}

// Preserve small positive custom values, even if the normal display would round to zero.
function displayKPa(pa) {
  const k=pa/1000;
  return k<.01 || k>=1e5 ? k.toExponential(3) : k.toFixed(2);
}

function materialGroups(selected) {
  const groups = new Map();
  for(const option of getPresetList()){
    const {key}=option;
    const active = Object.values(CURRENT_MATERIAL_KEYS).includes(key);
    const group = active ? key===CURRENT_MATERIAL_KEYS.filaflex_60a ? 'Roels · TPU' : 'Roels · Silicone'
      : Object.hasOwn(YEOH_PRESETS,key) ? 'Experimental · Yeoh'
      : key.startsWith('case-material-') ? 'Imported with case' : 'Custom materials';
    if(!groups.has(group))groups.set(group,[]);
    groups.get(group).push({...option, label:active ? PRESETS[key].name : option.label});
  }
  return [...groups].map(([label,items]) =>
    '<optgroup label="'+escapeHtml(label)+'">'+items.map(o =>
      '<option value="'+escapeHtml(o.key)+'"'+(o.key===selected?' selected':'')+'>'+escapeHtml(o.label)+'</option>'
    ).join('')+'</optgroup>').join('');
}

function assignMaterial(id,key) {
  const layer=S.layers.find(l=>l.id===id);
  if(!layer || layer.materialKey===key)return;
  setLayerMaterial(id,key);
  renderLayersList();
  document.getElementById('layers-list').querySelector?.('.layer-mat[data-id="'+id+'"]')?.focus({preventScroll:true});
}

function renderLayersList() {
  const list = document.getElementById('layers-list');
  if (S.layers.length === 0) {
    list.innerHTML = '<p class="hint-sm">Import STL parts or open an actuator test.</p>';
    return;
  }
  const expanded = new Set([...list.querySelectorAll('.material-parameters[open]')].map(el=>el.dataset.id));
  list.innerHTML = '';
  S.layers.forEach((L, i) => {
    const card = document.createElement('div');
    card.className = 'layer-card';
    card.style.setProperty('--layer-color', '#' + L.color.toString(16).padStart(6, '0'));
    const key=L.materialKey, p=requirePreset(key), material=createMaterial(p);
    const yeoh=isYeoh(p), experimental=Object.hasOwn(YEOH_PRESETS,key);
    const fit = yeoh ? {model:'Yeoh',scope:'Isochoric · three coefficients'} : materialFit(key,p);
    const roels = Object.values(CURRENT_MATERIAL_KEYS).includes(key);
    const source = roels ? 'Roels 2026' : experimental ? 'Experimental' : key.startsWith('case-material-') ? 'Imported' : 'Custom';
    const mold = PRESETS[CURRENT_MATERIAL_KEYS.mold_star_30];
    const sameMoldFit = !yeoh && p.convention===mold.convention && p.terms.length===mold.terms.length &&
      p.terms.every(({mu,alpha},j)=>mu===mold.terms[j].mu && alpha===mold.terms[j].alpha);
    const convention = yeoh ? 'Wᵢₛₒ = C₁₀x + C₂₀x² + C₃₀x³ · x = Ī₁ − 3 · G₀ = 2C₁₀' : material.inputConvention==='abaqus' ? 'Abaqus · 2μ/α² · G₀ = Σμ' : 'Original Ogden · μ/α · G₀ = ½Σμα';
    const note = S.conformingCase ? 'Imported mesh' : i ? 'Overrides overlaps' : S.layers.length>1 ? 'First part' : 'STL';
    const sourceInfo = roels
      ? '<a href="https://doi.org/10.1002/aisy.202500699" target="_blank" rel="noopener noreferrer">Roels et al. (2026), Table 2 ↗</a>'
      : experimental ? '<a href="https://doi.org/' + escapeHtml(p.sourceParameters.doi) +
        '" target="_blank" rel="noopener noreferrer">'+escapeHtml(p.source)+' ↗</a>'
      : escapeHtml(p.source || 'Source not specified.');
    const densitySource=(roels || experimental) && /^Smooth-On/.test(p.densitySource)
      ? '<a href="'+escapeHtml(p.densitySource.split(' ').at(-1))+'" target="_blank" rel="noopener noreferrer">Smooth-On product data ↗</a>'
      : escapeHtml(p.densitySource || 'Source not specified.');
    const labelled=escapeHtml(S.conformingCase ? 'Case region '+(i+1) : L.name);
    card.innerHTML = `
      <div class="layer-card-head">
        <span class="layer-card-name">${S.conformingCase ? "" : (i+1)+". "}${labelled}</span>
        <span class="fit-origin" data-source="${source}">${source}</span>
        ${S.conformingCase ? '' : `<button type="button" class="layer-card-remove" data-id="${L.id}" title="Remove this part">×</button>`}
      </div>
      <div class="fit-picker">
        <select class="layer-mat" data-id="${L.id}" aria-label="Material for ${labelled}" aria-describedby="fit-${L.id}" title="${escapeHtml(p.name)}">${materialGroups(key)}</select>
        <button type="button" class="fit-compare" data-id="${L.id}" aria-label="Compare materials for ${labelled}" aria-haspopup="dialog">Compare</button>
      </div>
      <dl id="fit-${L.id}" class="fit-metrics">
        <div><dt>Shear G₀</dt><dd>${displayKPa(material.effectiveShearModulus())} kPa</dd></div>
        <div><dt>Young’s E₀</dt><dd>${displayKPa(material.initialYoungModulus())} kPa</dd></div>
        <div><dt>Density</dt><dd>${escapeHtml(p.density)} kg/m³</dd></div>
      </dl>
      ${yeoh ? '<div class="fit-notice">'+escapeHtml(experimental ? p.notice : 'Imported experimental Yeoh coefficients. Check the strain range.')+'</div>' : ''}
      ${sameMoldFit ? '<div class="fit-notice"><b>Check Mold Star 30 before use.</b> At 100% strain, nominal stress is 2.50 MPa in the ideal model and 0.70 MPa in the coupon test.</div>' : ''}
      ${key==='mold_star_30_yeoh_y2' ? '<div class="fit-notice"><b>Check Mold Star 30 before use.</b> At 100% strain, nominal stress is 2.15 MPa in the ideal Y2 model and 0.70 MPa in the coupon test.</div>' : ''}
      <div class="fit-disclosure">
       <details class="material-parameters" data-id="${L.id}"${expanded.has(String(L.id))?' open':''}><summary>Parameters &amp; source</summary>
        <div class="material-fit"><strong>${escapeHtml(fit.model)}</strong><span>${escapeHtml(fit.scope)}</span></div>
        <p class="fit-formula">${convention}</p>
        ${yeoh ? `<table class="material-coefficients yeoh-coefficients" aria-label="Yeoh coefficients for ${labelled}">
          <thead><tr><th scope="col">Coefficient</th><th scope="col">Value (Pa)</th></tr></thead>
          <tbody>${p.coefficients.map((c,j)=>`<tr><th scope="row">${['C₁₀','C₂₀','C₃₀'][j]}</th><td>${escapeHtml(c)}</td></tr>`).join('')}</tbody>
        </table>` : `<table class="material-coefficients" aria-label="Signed input terms for ${labelled}"><thead><tr><th scope="col">Term</th><th scope="col">μ (Pa)</th><th scope="col">α (unitless)</th></tr></thead><tbody>${p.terms.map((t,j)=>`<tr><th scope="row">${j+1}</th><td>${escapeHtml(t.mu)}</td><td>${escapeHtml(t.alpha)}</td></tr>`).join('')}</tbody></table>`}
        <dl class="material-values">
          <div><dt>Bulk modulus K</dt><dd>${escapeHtml(p.bulk)} Pa</dd></div>
          <div><dt>Density</dt><dd>${escapeHtml(p.density)} kg/m³</dd></div>
        </dl>
        <p><b>Fit</b> · ${sourceInfo}</p>
        <p><b>Density</b> · ${densitySource}</p>
        ${roels ? '<p>Uniaxial tension and compression, 20–25 °C. Sigma converts the two signed Abaqus terms and uses a numerical bulk penalty K = 100 G₀. Check the fit for your batch and loading range.</p>' :
          ['calibrationStatus','testConditions','specimenPreparation','bulkAssumption','modelNotes','validity'].filter(k=>p[k]).map(k=>'<p>'+escapeHtml(p[k])+'</p>').join('')}
        ${key===CURRENT_MATERIAL_KEYS.filaflex_60a ? '<p>Check the density of the print. This elastic fit omits print anisotropy and yielding.</p>':''}
        <p>The law excludes hysteresis, viscoelasticity and failure. The editor uses zero gravity.</p>
        <div class="layer-card-meta">${formatNum(L.triCount)} triangles · ${note}</div>
       </details>
       ${yeoh ? '' : `<button type="button" class="fit-copy" data-id="${L.id}" aria-label="Edit a copy of ${escapeHtml(p.name)} for ${labelled}" aria-haspopup="dialog">Edit a copy</button>`}
      </div>
    `;
    list.appendChild(card);
  });
  list.querySelectorAll('.layer-card-remove').forEach(btn=>btn.onclick=()=>removeLayer(+btn.dataset.id));
  list.querySelectorAll('.fit-copy').forEach(btn=>btn.onclick=()=>openCustomMaterialEditor(+btn.dataset.id,true));
  list.querySelectorAll('.fit-compare').forEach(btn=>btn.onclick=()=>{
    const layer=S.layers.find(l=>l.id===+btn.dataset.id);
    if(layer)showMaterialComparison({...layer,name:S.conformingCase?'Case region '+(layer.id+1):layer.name},getPresetList(),requirePreset,key=>assignMaterial(layer.id,key));
  });
  list.querySelectorAll('.layer-mat').forEach(sel=>sel.addEventListener('change',()=>{
    const id=+sel.dataset.id;
    if(sel.value==='__new__'){
      sel.value=S.layers.find(l=>l.id===id).materialKey;
      openCustomMaterialEditor(id);
    }else assignMaterial(id,sel.value);
  }));
}

// Discard the meshed result without removing layers (e.g. when layers change)
function discardTetMesh() {
  resetCaseControls();
  measurementUI?.reset();
  S.replay?.reset();
  S.rocSamples = [];
  S.rocLastSampleStep = -1;
  S.totalSteps = 0;
  S.meshWarnings = [];
  for (const button of document.querySelectorAll('.pipe-step')) {
    button.disabled = button.dataset.step !== 'cell';
    button.classList.remove('done');
  }
  if (!S.isMeshing) showStep('cell');
  S.isRunning = false;
  document.getElementById('btn-pause').disabled = true;
  // Dispose shared-position consumers (edges, cavity hilites) BEFORE
  // the deformed mesh, so the detach-then-dispose dance happens while
  // S.deformedGeom is still valid for the equality check.
  if (S.edgeLines) {
    S.scene.remove(S.edgeLines);
    if (S.deformedGeom &&
        S.edgeLines.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      S.edgeLines.geometry.deleteAttribute('position');
    }
    disposeObject(S.edgeLines);
    S.edgeLines = null;
  }
  for (const h of S.cavityHilites) {
    S.scene.remove(h);
    if (h && S.deformedGeom &&
        h.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      h.geometry.deleteAttribute('position');
    }
    disposeObject(h);
  }
  S.cavityHilites = [];
  // Detach layer overlays from the shared position attribute too
  for (const o of S.layerOverlays) {
    S.scene.remove(o);
    if (o && S.deformedGeom &&
        o.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      o.geometry.deleteAttribute('position');
    }
    disposeObject(o);
  }
  S.layerOverlays = [];
  for (const k of ['deformedMesh','ghostMesh','pinMarkers','stackGroup']) {
    if (S[k]) { S.scene.remove(S[k]); disposeObject(S[k]); S[k] = null; }
  }
  S.deformedGeom = null;
  S.tetMesh = null;
  S.shells = [];
  S.solver = null;
  drawROCChart();
  S.appliedFixtureLoadN = 0;
  S.pressureInputError = '';
  S.pinnedNodes = new Set();
  S.facePairs = null;
  S.cellTransform = null;
  setKV('mesh-stats', [
    ['Nodes', '—'],['Elements','—'],['Surface triangles','—'],['Voxel size','—'],
  ]);
  document.getElementById('tet-warning').classList.add('hidden');
  document.getElementById('btn-run').disabled = true;
  document.getElementById('btn-reset').disabled = true;
  document.getElementById('btn-export').disabled = true;
  document.getElementById('btn-extract').disabled = true;
  document.getElementById('btn-stack').disabled = true;
  // Re-show layer previews (they may have been hidden when meshed)
  for (const L of S.layers) if (L.previewMesh) L.previewMesh.visible = true;
}

// Full clear: remove everything, ready for a fresh start.
// Belt-and-braces: sweep the entire scene for any non-fixture node and remove it.
// This catches anything that might leak via tracked-reference paths.
function clearAll() {
  resetCaseControls();
  measurementUI?.reset();
  document.getElementById('unit-select').value = '0.001';
  document.getElementById('run-name').value='';
  const saveFeedback = document.getElementById('save-run-feedback');
  if (saveFeedback) saveFeedback.textContent = '';
  S.meshedResolution = null;
  S.meshWarnings = [];
  stopFollowing();
  S.demoDefaults = null;
  // 1. Cancel any in-flight simulation
  S.isRunning = false;

  // 1b. Detach shared position attributes from edge lines + cavity
  //     hilites BEFORE disposing the deformed mesh — otherwise Three.js
  //     would emit a dispose event on the still-in-use GPU buffer.
  //     Explicit null check on the BOTH sides because `undefined ===
  //     undefined` would otherwise mark a never-built edge mesh as
  //     "sharing" and try to call .deleteAttribute on null.
  if (S.edgeLines && S.deformedGeom &&
      S.edgeLines.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
    S.edgeLines.geometry.deleteAttribute('position');
  }
  for (const h of S.cavityHilites) {
    if (h && S.deformedGeom &&
        h.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      h.geometry.deleteAttribute('position');
    }
  }
  for (const o of S.layerOverlays) {
    if (o && S.deformedGeom &&
        o.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      o.geometry.deleteAttribute('position');
    }
  }

  // 2. Walk the scene and remove every child that isn't a permanent fixture
  //    (lights, gridHelper, axesHelper). Iterate over a snapshot since
  //    scene.remove mutates scene.children.
  const fixtures = new Set([
    S.gridHelper,
    S.axesHelper,
  ]);
  const survivors = [];
  for (const child of [...S.scene.children]) {
    if (child.isLight) { survivors.push(child); continue; }
    if (fixtures.has(child)) { survivors.push(child); continue; }
    S.scene.remove(child);
    disposeObject(child);
  }

  // 3. Drop all our tracked references
  S.layers = [];
  S.firstLayerOffset = null;
  S.cavityHilites = [];
  S.layerOverlays = [];
  S.deformedMesh = null;
  S.deformedGeom = null;
  S.edgeLines = null;
  S.ghostMesh = null;
  S.pinMarkers = null;
  S.stackGroup = null;
  S.tetMesh = null;
  S.shells = [];
  S.solver = null;
  S.pinnedNodes = new Set();
  S.facePairs = null;
  S.cellTransform = null;
  S.totalSteps = 0;
  S.vmMax = 0;
  S.rocSamples = [];
  S.rocLastSampleStep = -1;
  S.lastStepTimeMs = 0;
  // A new demo must not display results from the preceding geometry.
  for (const id of ['ro-pressure', 'ro-curvature', 'ro-radius', 'ro-stroke', 'ro-drift', 'ro-tip-angle', 'ro-output-force', 'ro-umax', 'ro-jmin', 'ro-jmax', 'ro-vmmean', 'ro-vmmax', 'ro-inv', 'ro-mem']) {
    const el = document.getElementById(id);
    if (el) el.textContent = '—';
  }
  drawROCChart();
  // The scene sweep above already removed + disposed the scale bar (it is not
  // a retained fixture). Drop the dangling reference too, so the next
  // fitCameraToBounds() rebuilds it cleanly instead of disposing it twice.
  S.scaleBar = null;

  // Reset the camera and orbit controls to a neutral state. clearAll used to
  // leave the camera wherever the last view (e.g. a stack or deformed mesh,
  // whose target sits off-origin) had put it; with damping enabled that stale
  // target could survive into the next import and leave the freshly-loaded
  // geometry framed out of view.
  if (S.controls) {
    S.controls.target.set(0, 0, 0);
    S.camera.position.set(0.1, 0.07, 0.1);
    S.controls.update();
  }

  // 4. Reset UI
  setKV('mesh-stats', [
    ['Nodes', '—'],['Elements','—'],['Surface triangles','—'],['Voxel size','—'],
  ]);
  document.getElementById('tet-warning').classList.add('hidden');
  document.getElementById('btn-mesh').disabled   = true;
  { const lf = document.getElementById('layflat-field'); if (lf) lf.style.display = 'none'; }
  document.getElementById('btn-run').disabled    = true;
  document.getElementById('btn-pause').disabled  = true;
  document.getElementById('btn-reset').disabled  = true;
  document.getElementById('btn-export').disabled = true;
  document.getElementById('btn-extract').disabled= true;
  document.getElementById('btn-stack').disabled  = true;
  // Re-disable downstream pipeline steps
  for (const step of ['cavity', 'bc', 'solve', 'stack']) {
    const b = document.querySelector(`.pipe-step[data-step="${step}"]`);
    if (b) { b.disabled = true; b.classList.remove('done'); }
  }
  showStep('cell');
  setMode('IDLE');
  setStatus('Workspace cleared. Import a model or open an actuator test.');
  document.getElementById('wm-state').textContent = 'NO PARTS';
  renderLayersList();

  log('Cleared everything.', 'info');
}

function disposeObject(o) {
  const disposeMat = (m) => {
    if (!m) return;
    m.map?.dispose?.();   // free any texture (e.g. the scale-bar label CanvasTextures)
    m.dispose();
  };
  const disposeOne = (c) => {
    if (c.geometry) c.geometry.dispose();
    if (Array.isArray(c.material)) c.material.forEach(disposeMat);
    else if (c.material) disposeMat(c.material);
  };
  // Object3D.traverse() already visits the root object itself, so walking the
  // tree covers `o` and every descendant exactly once. The previous version
  // also re-ran the dispose on `o` after the traverse (harmless but redundant).
  if (typeof o.traverse === 'function') o.traverse(disposeOne);
  else disposeOne(o);
}

// Test surfaces share the source coordinate system and are already in metres.
function applyTest(demo) {
  const id=demo.id;
  clearAll();
  S.demoDefaults = demo.defaults;
  const settings = {
    'demo-select': id, 'unit-select': 1, 'pin-axis': demo.pinAxis,
    'actuation-axis': demo.axis, 'stack-axis': demo.axis,
    'fixture-mode': 'free', 'fixture-axis': 'auto', 'fixture-load': 0,
    'pin-depth': demo.defaults.pinDepthPercent, 'mesh-res': demo.defaults.resolution,
    'damp-slider': demo.defaults.damping, 'ramp-slider': demo.defaults.rampSteps,
    'ms-slider': demo.defaults.massScale, 'char-slider': demo.defaults.points ?? 1,
  };
  for (const [id, value] of Object.entries(settings)) {
    const el = document.getElementById(id);
    el.value = value;
    el.dispatchEvent(new Event('input', {bubbles: true}));
  }
  document.getElementById('fbar-toggle').checked = false;
  document.getElementById('contact-toggle').checked = false;
  // Show deformation against
  // its reference, with mesh edges available as an explicit inspection aid.
  S.showOriginal = demo.defaults.showReference ?? true;
  S.showEdges = demo.defaults.showEdges ?? false;
  document.getElementById('opt-original').checked = S.showOriginal;
  document.getElementById('opt-edges').checked = S.showEdges;
  for (const layer of demo.layers) {
    addLayerFromGeometry(layer.geometry, layer.name);
    S.layers.at(-1).materialKey = layer.materialKey;
  }
  renderLayersList();
  document.querySelector(`.roc-mode-btn[data-mode="${demo.defaults.plot ?? demo.mode}"]`).click();
  {
    if(demo.defaults.method)document.getElementById('static-method').value=demo.defaults.method;
    document.getElementById('element-select').value=demo.defaults.element;
    document.getElementById('static-toggle').checked=true;
    updateStaticMethod();
    const field=document.getElementById('field-colour');
    field.value='u'; field.dispatchEvent(new Event('change',{bubbles:true}));
  }
  if (demo.defaults.view) setView(demo.defaults.view);
  showStep('cell');
  log(`Loaded ${demo.name}. ${demo.notes} Mesh resolution ${demo.defaults.resolution}, target pressure ${demo.defaults.pressureKPa} kPa. Build the mesh, then run the simulation.`, 'info');
}

function truncateName(n) { return n.length > 22 ? n.slice(0, 20) + '…' : n; }

// ── Mesh generation ─────────────────────────────────────────────
const meshResSlider = document.getElementById('mesh-res');
const meshResVal    = document.getElementById('mesh-res-val');
meshResSlider.addEventListener('input', () => {
  meshResVal.textContent = meshResSlider.value;
  if (S.tetMesh && Number(meshResSlider.value) !== S.meshedResolution) S.isRunning = false;
  updateWorkflow(true);
});

document.getElementById('btn-layflat').addEventListener('click', layFlatOnLargestFace);

document.getElementById('btn-mesh').addEventListener('click', () => {
  if (S.conformingCase || S.layers.length === 0 || S.isMeshing || S.isImporting) return;
  S.isMeshing = true;
  S.isRunning = false;
  document.getElementById('btn-pause').disabled = true;
  const res = parseInt(meshResSlider.value, 10);
  setStatus('Voxelizing parts and detecting cavities…');
  log(`Meshing ${S.layers.length} part(s) at grid ${res}…`, 'info');

  const meshBtn = document.getElementById('btn-mesh');
  const meshProg = document.getElementById('mesh-progress');
  const meshProgLabel = document.getElementById('mesh-progress-label');
  if (meshProg) meshProg.classList.remove('hidden');
  if (meshProgLabel) meshProgLabel.textContent = `Voxelizing at grid ${res}…`;
  if (meshBtn) { meshBtn.disabled = true; meshBtn.textContent = 'Meshing…'; }
  updateWorkflow(true);
  const hideMeshProgress = () => {
    S.isMeshing = false;
    if (meshProg) meshProg.classList.add('hidden');
    if (meshBtn) { meshBtn.disabled = false; meshBtn.textContent = 'Build mesh'; }
    updateWorkflow(true);
  };

  // Wait for the first busy frame to complete before scheduling mesh
  // assembly. A single rAF plus timeout can share the first paint turn.
  afterPaint().then(() => afterPaint()).then(() => {
    try {
      const t0 = performance.now();
      const layerInputs = S.layers.map(L => ({
        positions: L.geometry.attributes.position.array,
        indices:   L.geometry.index ? L.geometry.index.array : null,
        name:      L.name,
      }));
      // First pass: fast centre-only column-span voxelisation.
      let tetMesh = voxelizeMultiLayerToTetMesh(layerInputs, { resolution: res, maxTets: TET_HARD });

      // Thin-wall rescue — but ONLY when the wall actually failed.
      //
      // The column-span voxeliser already captures one-voxel walls exactly,
      // and the leak-seal pass closes drained cavities. So a mere "thinnest
      // feature is 1 voxel" reading (very common — it's usually the strain
      // limiter) does NOT need the expensive 5× supersample retry; retrying
      // there just doubles meshing time for no benefit and was the main
      // cause of the occasional Chrome "page unresponsive" hang.
      //
      // We retry with supersampling only when the mesher reports a genuine
      // leak it could not fully seal (cavity still open to the exterior).
      // That is the one case where supersampling's conservative inclusion
      // meaningfully helps. Everything else proceeds on the fast first pass.
      const leakUnsealed = tetMesh.leakDetected && (tetMesh.sealedVoxels | 0) === 0;
      if (leakUnsealed) {
        log('No enclosed cavity resolved. Checking with sub-voxel sampling…', 'info');
        let ssMesh;
        try { ssMesh = voxelizeMultiLayerToTetMesh(layerInputs, { resolution: res, supersample: true, maxTets:TET_HARD }); }
        catch (err) {
          if (err.code !== 'MESH_TOO_LARGE') throw err;
          log('Supersampling exceeded the mesh budget. Retaining the first pass.', 'warn');
        }
        if (ssMesh?.tetCount > 0 && ssMesh.tetCount <= TET_HARD) {
          tetMesh = ssMesh;
          log(`Supersampled mesh: ${ssMesh.tetCount} tetrahedra, thinnest feature now ${ssMesh.featureMetrics.minRunOverall} voxel(s).`, 'info');
        }
      }
      const ms = (performance.now() - t0).toFixed(0);

      if (tetMesh.tetCount === 0) {
        const emptyMesh = 'The mesh is empty. The STL parts may not be watertight. Close open edges, check that the normals point outward and rebuild.';
        log(emptyMesh, 'err'); setStatus(emptyMesh); announce(emptyMesh);
        hideMeshProgress();
        return;
      }

      const warnEl = document.getElementById('tet-warning');
      warnEl.classList.add('hidden');
      // Collect candidate warning messages with severity. We pick the
      // highest-severity one to display in the dedicated warning slot,
      // but log all of them. Severities: 'critical' > 'warning' > 'info'.
      const warnings = [];

      // ── Feature-thickness check ─────────────────────────────
      // The voxeliser cannot resolve walls thinner than one voxel. When
      // it tries, adjacent cavities merge or floors disappear, and the
      // structure collapses on itself under pressure. Catch this before
      // the user sees it as a mysterious solver failure.
      const fm = tetMesh.featureMetrics;
      if (fm) {
        const layerNames = S.layers.map(L => L.name);
        // Find the layer with the thinnest feature (excluding -1 / not-present)
        let thinLayer = -1, thinRun = Infinity;
        for (let L = 0; L < fm.minRunPerLayer.length; L++) {
          const r = fm.minRunPerLayer[L];
          if (r >= 0 && r < thinRun) { thinRun = r; thinLayer = L; }
        }
        if (fm.minRunOverall === 0) {
          const thinLayerName = thinLayer >= 0 ? layerNames[thinLayer] : 'unknown';
          warnings.push({
            severity: 'critical',
            html: `<b>Critical: feature too thin.</b> At resolution ${res} (voxel ${(tetMesh.voxelSize*1000).toFixed(1)} mm), part of "${escapeHtml(thinLayerName)}" is below one voxel and has been lost from the mesh. The geometry will not solve correctly — adjacent cavities may have merged, walls may be missing, and the structure will likely collapse under pressure. Increase Mesh resolution under Parts &amp; materials and rebuild, or thicken the feature in the drawing.`,
          });
          log(`Mesh feature-thickness check FAILED: minimum run is 0 voxels in "${thinLayerName}". Check mesh resolution and resolve missing features.`, 'err');
        } else if (fm.minRunOverall === 1) {
          const thinLayerName = thinLayer >= 0 ? layerNames[thinLayer] : 'unknown';
          warnings.push({
            severity: 'warning',
            html: `<b>Check wall resolution.</b> "${escapeHtml(thinLayerName)}" is only one voxel thick along a grid axis at its thinnest point. This can indicate a thin wall or a stepped curved boundary. Inspect the mesh and compare results at finer resolutions that fit the element limit; this check alone cannot establish accuracy.`,
          });
          log(`Mesh resolution check: "${thinLayerName}" is only one voxel thick at its thinnest point. Inspect the walls and check result sensitivity to mesh refinement.`, 'warn');
        } else {
          log(`Feature-thickness OK: thinnest feature is ${fm.minRunOverall} voxels (along ${minDirName(fm.minRunInDir)}).`, 'info');
        }
      }

      // ── Leak / wall-seal report ─────────────────────────────
      // The mesher runs a flood-fill leak check and seals one-voxel
      // pinhole channels when a cavity has drained to the exterior.
      // Report the outcome so the user knows the geometry was repaired
      // (and may want a higher resolution for an un-patched result).
      if (tetMesh.leakDetected) {
        if (tetMesh.sealedVoxels > 0) {
          warnings.push({
            severity: 'warning',
            html: `<b>Wall leak detected and patched.</b> A cavity wall had a sub-voxel gap that let the cavity drain to the exterior — ${formatNum(tetMesh.sealedVoxels)} pinch voxel(s) were filled to reseal it. The patch lets the mesh hold pressure, but it slightly alters local wall geometry. For a clean (un-patched) result, increase resolution so the wall resolves to ≥ 2 voxels.`,
          });
          log(`Leak detected: sealed ${tetMesh.sealedVoxels} pinch voxels to close the cavity. Consider higher resolution for an un-patched mesh.`, 'warn');
        } else {
          warnings.push({
            severity: 'warning',
            html: '<b>No enclosed cavity resolved.</b> If you expected a chamber, check for open ports, increase the mesh resolution or review wall thickness. Solid parts may have no cavity.',
          });
          log('No enclosed cavity resolved. Check the pressure surfaces.', 'warn');
        }
      }

      // Tet-count guard. Two tiers:
      //  • TET_HARD (absolute ceiling): refuse — the browser will likely
      //    run out of memory or hang. This is a true safety limit.
      //  • TET_WARN..TET_HARD: warn loudly but allow the solve. Thin-walled
      //    parts legitimately need high resolution to get ≥2 voxels across
      //    the wall, which can push tet counts up. We let the user proceed
      //    rather than blocking a physically necessary mesh.
      if (tetMesh.tetCount > TET_HARD) {
        warnEl.classList.remove('hidden');
        warnEl.innerHTML = `<b>Mesh too large.</b> ${formatNum(tetMesh.tetCount)} tets exceed the hard cap of ${formatNum(TET_HARD)} — the browser may run out of memory. Lower the resolution, simplify the cell, or split the model. (If you are resolving a thin wall, consider whether a smaller unit-cell would capture the same wall at lower total tet count.)`;
        S.meshWarnings = [{severity:'critical',html:warnEl.innerHTML}];
        document.getElementById('setup-alerts').open = true;
        log(`Aborting: ${tetMesh.tetCount} > hard cap ${TET_HARD}`, 'err');
        setStatus('Mesh exceeded cap.');
        hideMeshProgress();
        return;
      } else if (tetMesh.tetCount > TET_WARN) {
        warnings.push({
          severity: 'info',
          html: `<b>Grid size.</b> This resolution gives ${tetMesh.hexCount.toLocaleString('en-US')} H8 elements or ${tetMesh.tetCount.toLocaleString('en-US')} T4 elements. The model tree shows the count for the selected formulation.`,
        });
      }

      // Dispose the old mesh and solver together; material keys alone cannot
      // identify a mesh. Keep the old state until the new mesh is accepted.
      discardTetMesh();
      S.tetMesh = tetMesh;
      S.meshedResolution = res;
      S._collapseHandled = false;
      log(`Mesh built in ${ms} ms: ${tetMesh.nodeCount} nodes, ${tetMesh.hexCount} H8 elements or ${tetMesh.tetCount} T4 elements.`, 'info');
      {
        // report grid planes that were moved onto flat faces of the input surfaces
        const moved = ['x', 'y', 'z'].flatMap(axis => (tetMesh.alignedPlanes?.[axis] ?? []).map(e => `${axis} = ${(1000*e.coordinate).toFixed(3)} mm`));
        if (moved.length) log(`Grid planes moved onto ${moved.length} flat face${moved.length > 1 ? 's' : ''} of the model (${moved.join(', ')}), so that plates parallel to the grid keep their drawn thickness.`, 'info');
      }

      // Per-layer breakdown
      const counts = new Array(tetMesh.layerCount).fill(0);
      for (let i = 0; i < tetMesh.tetCount; i++) counts[tetMesh.tetLayer[i]]++;
      counts.forEach((c, i) => log(`  part ${i+1} (${S.layers[i].name}): ${formatNum(c)} tetrahedra`, 'info'));

      setKV('mesh-stats', [
        ['Nodes', formatNum(tetMesh.nodeCount)],
        ['Elements', formatNum(tetMesh.tetCount)],
        ['Surface triangles', formatNum(tetMesh.surface.length/3)],
        ['Voxel size', `${(tetMesh.voxelSize*1000).toFixed(2)} mm`],
      ]);

      // Detect shells
      S.shells = detectShells(tetMesh);
      log(`Detected ${S.shells.length} surface shell(s): ${S.shells.map(s=>s.kind).join(', ')}`, 'info');
      for (const shell of S.shells.filter(s => s.kind === 'unclassified')) {
        const issue = shell.topologyIssue || 'invalid surface topology';
        warnings.push({severity:'critical', html:`<b>Surface topology needs repair.</b> Shell ${shell.id}: ${escapeHtml(issue.replace(/\.$/,''))}. Pressure is disabled on this shell. Check the geometry and mesh resolution.`});
        log(`Shell ${shell.id} cannot carry pressure: ${issue.replace(/\.$/, '')}.`, 'err');
      }

      // Pick ROC analysis trackers along the body's longest axis.
      // Reset accumulated samples since the mesh has changed.
      selectROCTrackers(tetMesh, S.shells);
      S.rocSamples = [];
      S.rocLastSampleStep = -1;
      drawROCChart();

      // Cavity-count sanity check. If the user provided multi-layer
      // geometry (typically body + limiter or body + inner cavities)
      // but no cavities were detected, the most likely cause is that
      // the mesh resolution is too coarse to resolve the cavity walls
      // — they have leaked to the outside through 0-voxel gaps.
      const cavityCount = S.shells.filter(s => s.kind === 'cavity').length;
      if (cavityCount === 0 && S.layers.length > 1) {
        warnings.push({
          severity: 'critical',
          html: `<b>No cavities detected.</b> Your geometry has ${S.layers.length} parts but the mesher found no closed inner surfaces at this resolution. The most common cause is voxels too coarse to resolve thin cavity walls, so the cavities are open to the outside through gaps below one voxel. Pressure cannot be applied to a missing cavity, so the model will not move when you press Run. Increase Mesh resolution under Parts &amp; materials and check the seals between parts.`,
        });
        log(`No cavities detected although the geometry has ${S.layers.length} parts. The mesh is probably too coarse. Increase the mesh resolution and check the seals between parts.`, 'err');
      }

      // A closed cavity does not demonstrate adequate wall resolution.
      // Retain thickness warnings even when a pressure shell is detected.
      if (S.demoDefaults?.profile==='linear-test' && S.layers.length===1 && S.layers[0].name==='Bellows.stl') {
        warnings.push({severity:'info',includeInReport:true,
          html:'<b>Linear actuator test.</b> The editor reports axial stroke without gravity. The saved results use a finer mesh. Lift is the change in median projected cap height over the central 10 mm from the gravity-settled state.'});
      }
      if (S.demoDefaults?.profile==='bending-test' && S.layers.length===2 &&
          S.layers[0].name==='Ecoflex-00-30.stl' && S.layers[1].name==='Mold-Star-30-flush.stl') {
        warnings.push({severity:'info',includeInReport:true,
          html:'<b>Bending actuator test.</b> The editor reports tip rotation without gravity. The saved results measure the change in angle between the ends of the projected backing from the gravity-settled state. The 2 mm insert is flush with the body.'});
      }

      // Pick the most severe warning to display in the slot.
      if (warnings.length > 0) {
        const order = { 'critical': 0, 'warning': 1, 'info': 2 };
        warnings.sort((a, b) => order[a.severity] - order[b.severity]);
        warnEl.classList.remove('hidden');
        warnEl.innerHTML = warnings.map(w => `<p>${w.html}</p>`).join('');
      }

      S.meshWarnings = warnings;

      // Default: pressurise the largest cavity (if any) at 8 kPa using the
      // simple constant-ramped pressure source — gentle enough for soft
      // Ecoflex bodies to stay stable.
      for (const s of S.shells) {
        s.pressureKPa = (s.kind === 'cavity') ? (S.demoDefaults?.pressureKPa ?? 8) : 0;
        s.active      = (s.kind === 'cavity');
        s.sourceKind  = 'constant';   // 'constant' | 'chooi-valdivia' | 'fermentation'
        s.sourceParams = {
          // Chooi-Valdivia Model defaults (simulation-time parameters,
          // in simulated seconds). The defaults give saturation in
          // ≈ 50 ms simulation time — a few thousand explicit steps —
          // which lets the model reach steady state inside a typical
          // ideation run.
          cvPmaxKPa: 8,
          cvK:        60,     // 1/s simulation time
          cvT0:        0.05,  // s simulation time
          // Fermentation (Chooi–Valdivia biological model) defaults.
          // These map biological inputs to a pressure trajectory.
          fermYeastConc:    5,     // g/L dry yeast
          fermSugarConc:   40,    // g/L glucose
          fermWaterVol:    10,    // mL
          fermTemp:        30,    // °C
          fermChamberVol:  12.6,  // mL (will auto-read from cavity bbox)
          fermLeakCoeff:    0.02, // 1/h
          fermTimeScale:    50,   // h per sim-second
        };
      }

      // Hide raw layer previews now that we have the meshed view
      for (const L of S.layers) if (L.previewMesh) L.previewMesh.visible = false;

      buildDeformedMesh();
      buildCavityHilites();
      buildLayerOverlays();
      renderShellsList();
      if (S.showOriginal) ensureGhostMesh();
      if (S.demoDefaults?.view) setView(S.demoDefaults.view);

      onPinApply(true);
      onStackAxisChange();
      ensureSolver();

      enableStep('cavity');
      enableStep('bc');
      enableStep('solve');
      markStepDone('cell');
      setStatus(`Mesh built with ${formatNum(tetMesh.nodeCount)} nodes and ${S.shells.length} surface shells.`);
      setMode('MESHED');
      document.getElementById('btn-run').disabled = false;
      document.getElementById('btn-reset').disabled = false;
      document.getElementById('btn-export').disabled = false;
      hideMeshProgress();
    } catch (e) {
      const message=e.code==='MESH_TOO_LARGE'
        ? 'Mesh too large: about '+Math.ceil(e.tetCount/6).toLocaleString('en-US')+' voxels. The editor limit is '+(TET_HARD/6).toLocaleString('en-US')+' voxels ('+(TET_HARD/6).toLocaleString('en-US')+' H8 or '+TET_HARD.toLocaleString('en-US')+' T4 elements). Lower Mesh resolution and rebuild.'
        : 'Mesh failed. '+e.message;
      log(message,'err'); setStatus(message); announce(message);
      hideMeshProgress();
    }
  });
});

// ── Build deformed mesh (and edges, ghost) ──────────────────────
function buildDeformedMesh() {
  const tetMesh = S.tetMesh;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(tetMesh.nodes), 3));
  // Re-use the surface index array's dtype so we don't accidentally
  // promote a Uint16 mesh.surface back to Uint32. Three.js / WebGL
  // accepts both — Uint16 is preferred when N < 65k since GPU drivers
  // ship with native 16-bit index support and the upload bandwidth is
  // half. We pass a typed copy to avoid sharing the mesh's array.
  const indexCopy = new tetMesh.surface.constructor(tetMesh.surface);
  geom.setIndex(new THREE.BufferAttribute(indexCopy, 1));

  const colors = new Float32Array((tetMesh.nodes.length/3) * 3);
  for (let i = 0; i < colors.length; i += 3) {
    colors[i] = 0.71; colors[i+1] = 0.66; colors[i+2] = 0.55;
  }
  geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geom.computeVertexNormals();

  const mat = new THREE.MeshBasicMaterial({
    vertexColors: true, toneMapped: false, side: THREE.DoubleSide,
  });
  S.deformedMesh = new THREE.Mesh(geom, mat);
  S.scene.add(S.deformedMesh);
  S.deformedGeom = geom;

  buildEdgeLines();

  // Create the undeformed outline lazily when Reference is first enabled.
  S.ghostMesh = null;
}

function ensureGhostMesh() {
  if (S.ghostMesh || !S.deformedGeom) return;
  // Use the undeformed coordinates even if the first toggle is after a
  // solve. A triangular display surface must not add diagonals to H8 cells.
  const ghostGeom = new THREE.BufferGeometry();
  ghostGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(S.tetMesh.nodes), 3));
  ghostGeom.setIndex(new THREE.BufferAttribute(surfaceEdges(S.tetMesh,selectedElement()), 1));
  const ghostMat = new THREE.LineBasicMaterial({
    color: 0x269e91, transparent: true, opacity: 0.26, depthWrite: false,
  });
  S.ghostMesh = new THREE.LineSegments(ghostGeom, ghostMat);
  S.ghostMesh.visible = S.showOriginal;
  S.scene.add(S.ghostMesh);
}

function buildEdgeLines() {
  if (S.edgeLines) {
    S.scene.remove(S.edgeLines);
    if (S.deformedGeom &&
        S.edgeLines.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      S.edgeLines.geometry.deleteAttribute('position');
    }
    disposeObject(S.edgeLines);
  }
  const edgeIndex=surfaceEdges(S.tetMesh,selectedElement());
  if (S.ghostMesh) {
    S.ghostMesh.geometry.dispose();
    S.ghostMesh.geometry.setIndex(new THREE.BufferAttribute(edgeIndex.slice(), 1));
  }
  const eg = new THREE.BufferGeometry();
  // SHARE the deformed mesh's position attribute — no copy. Reads from
  // it live, so per-frame position writes from the solver are picked up
  // automatically.
  eg.setAttribute('position', S.deformedGeom.attributes.position);
  eg.setIndex(new THREE.BufferAttribute(edgeIndex, 1));
  const em = new THREE.LineBasicMaterial({ color: 0x0e2735, transparent: true, opacity: 0.42 });
  S.edgeLines = new THREE.LineSegments(eg, em);
  S.edgeLines.visible = S.showEdges;
  S.scene.add(S.edgeLines);
}

// ── Cavity highlights (one transparent overlay per cavity) ─────
// All cavity highlights share the live mesh position buffer. Each owns its index.
function buildCavityHilites() {
  for (const h of S.cavityHilites) {
    S.scene.remove(h);
    // Detach the SHARED position attribute before disposing — otherwise
    // Three.js's dispose event would flush the main mesh's GPU buffer
    // and cause a re-upload hitch next frame.
    if (h && S.deformedGeom &&
        h.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      h.geometry.deleteAttribute('position');
    }
    disposeObject(h);
  }
  S.cavityHilites = [];
  if (!S.deformedGeom) return;
  const surf = S.tetMesh.surface;
  const N = S.tetMesh.nodes.length / 3;
  const IndexArr = (N < 65535) ? Uint16Array : Uint32Array;
  for (const shell of S.shells) {
    const triCount = shell.triIndices.length;
    const indices = new IndexArr(triCount * 3);
    let p = 0;
    for (const t of shell.triIndices) {
      indices[p++] = surf[t*3];
      indices[p++] = surf[t*3 + 1];
      indices[p++] = surf[t*3 + 2];
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', S.deformedGeom.attributes.position);   // SHARED
    g.setIndex(new THREE.BufferAttribute(indices, 1));
    const colour = shell.kind === 'cavity' ? 0xff8a3d : 0x6db4ff;
    const m = new THREE.MeshBasicMaterial({
      color: colour, transparent: true, opacity: shell.kind === 'cavity' ? 0.35 : 0.10,
      side: THREE.DoubleSide, depthWrite: false,
    });
    const mesh = new THREE.Mesh(g, m);
    mesh.userData.shellId = shell.id;
    mesh.visible = S.showCavity && shell.active;
    S.scene.add(mesh);
    S.cavityHilites.push(mesh);
  }
}

// ── Cavity step UI ─────────────────────────────────────────────
function renderShellsList() {
  const list = document.getElementById('shells-list');
  list.innerHTML = '';
  renderGasEditor(document.getElementById('gas-circuits'),S,commitGasCircuits);
  if (S.shells.length === 0) {
    list.innerHTML = '<p class="hint-sm">No surface shells found.</p>';
    return;
  }
  for (const shell of S.shells) {
    if (shell.sourceKind==='gas-amount') continue; // pressure is computed for these members
    // Rendering must not overwrite a configured pressure source.
    const card = document.createElement('div');
    card.className = 'shell-card' + (shell.active ? ' selected' : '');
    const dim = [
      (shell.bbox.max[0] - shell.bbox.min[0])*1000,
      (shell.bbox.max[1] - shell.bbox.min[1])*1000,
      (shell.bbox.max[2] - shell.bbox.min[2])*1000,
    ];
    const isCV = shell.sourceKind === 'chooi-valdivia';
    const isFerm = shell.sourceKind === 'fermentation';
    const sp = shell.sourceParams;
    card.innerHTML = `
      <div class="shell-head">
        <span class="shell-kind ${shell.kind}">${shell.kind} #${shell.id}</span>
        <span class="shell-meta">${shell.triIndices.length} triangles</span>
      </div>
      <div class="shell-meta">X × Y × Z · ${dim.map(d => d.toFixed(1)).join(' × ')} mm</div>
      ${shell.kind === 'unclassified' ? `<p class="hint-sm">Pressure disabled: ${escapeHtml(shell.topologyIssue || 'this surface could not be classified as a closed cavity or outer skin.')} Inspect the geometry and mesh before using this surface.</p>` : ''}
      <label>
        <input type="checkbox" data-shell="${shell.id}" class="shell-active" ${shell.active ? 'checked' : ''} />
        Pressurize this surface
      </label>

      <label class="shell-source-row">
        Source
        <select data-shell="${shell.id}" class="shell-source">
          <option value="constant" ${!isCV && !isFerm ? 'selected' : ''}>Constant (compressed air)</option>
          ${isCV ? '<option value="chooi-valdivia" selected>Sigmoid pressure curve (loaded source)</option>' : ''}
          ${isFerm ? '<option value="fermentation" selected>Fermentation (loaded source)</option>' : ''}
        </select>
      </label>

      <div class="shell-source-params shell-constant-params ${isCV || isFerm ? 'hidden' : ''}">
        <label>
          Gauge pressure
          <input type="number" data-shell="${shell.id}" class="shell-pressure" value="${shell.pressureKPa}" step="any" ${S.conformingCase ? '' : 'min="0"'} />
          <span class="unit">kPa</span>
        </label>
      </div>

      <div class="shell-source-params shell-cv-params ${isCV ? '' : 'hidden'}">
        <p class="hint-sm cv-hint">
          <b>Sigmoid source.</b> Prescribed sigmoidal pressure:
          P(t) = P<sub>max</sub> / (1 + exp(−k·(t − t₀))).
          t and t₀ use numerical simulation seconds. This is an input pressure curve; it does not couple pressure to the changing cavity volume or predict physical actuation time.
        </p>
        <label>
          P<sub>max</sub>
          <input type="number" data-shell="${shell.id}" class="cv-pmax" value="${sp.cvPmaxKPa ?? sp.yeastPmaxKPa ?? 8}" step="0.5" min="0" />
          <span class="unit">kPa</span>
        </label>
        <label>
          k (growth rate)
          <input type="number" data-shell="${shell.id}" class="cv-k" value="${sp.cvK ?? sp.yeastK ?? 60}" step="0.01" min="0.001" />
          <span class="unit">1/s</span>
        </label>
        <label>
          t₀ (inflection)
          <input type="number" data-shell="${shell.id}" class="cv-t0" value="${sp.cvT0 ?? sp.yeastT0 ?? 0.05}" step="0.01" min="0" />
          <span class="unit">s</span>
        </label>
        <canvas class="cv-curve" data-shell="${shell.id}" width="220" height="80"></canvas>
      </div>

      <div class="shell-source-params shell-ferm-params ${isFerm ? '' : 'hidden'}">
        <p class="hint-sm ferm-hint">
          <b>Fermentation source.</b> Prescribed pressure from logistic yeast growth → cumulative CO₂ → ideal gas law. Uses the fixed chamber volume entered below, with no feedback from deformation. The default biological parameters require calibration to your experiment.
        </p>
        <label>
          Yeast concentration
          <input type="number" data-shell="${shell.id}" class="ferm-yeast" value="${sp.fermYeastConc ?? 5}" step="0.5" min="0.1" />
          <span class="unit">g/L</span>
        </label>
        <label>
          Glucose concentration
          <input type="number" data-shell="${shell.id}" class="ferm-sugar" value="${sp.fermSugarConc ?? 40}" step="5" min="1" />
          <span class="unit">g/L</span>
        </label>
        <label>
          Water volume
          <input type="number" data-shell="${shell.id}" class="ferm-water" value="${sp.fermWaterVol ?? 10}" step="1" min="1" />
          <span class="unit">mL</span>
        </label>
        <label>
          Temperature
          <input type="number" data-shell="${shell.id}" class="ferm-temp" value="${sp.fermTemp ?? 30}" step="1" min="10" max="45" />
          <span class="unit">°C</span>
        </label>
        <label>
          Fixed gas chamber volume
          <input type="number" data-shell="${shell.id}" class="ferm-chamber" value="${sp.fermChamberVol ?? 12.6}" step="0.5" min="0.5" />
          <span class="unit">mL</span>
        </label>
        <details class="advanced ferm-advanced">
          <summary>Advanced</summary>
          <label>
            Gas loss coefficient
            <input type="number" data-shell="${shell.id}" class="ferm-leak" value="${sp.fermLeakCoeff ?? 0.02}" step="0.005" min="0" />
            <span class="unit">1/h</span>
          </label>
          <label>
            Time scale
            <input type="number" data-shell="${shell.id}" class="ferm-timescale" value="${sp.fermTimeScale ?? 50}" step="5" min="0.1" />
            <span class="unit">h per simulation s</span>
          </label>
          <p class="hint-sm">Maps numerical simulation seconds to modeled fermentation hours. At 50 h per simulation second, 0.05 simulation seconds represent 2.5 h. The cached pressure curve covers 12 h, then holds its terminal value; that hold is a model limit, not evidence that fermentation has stopped.</p>
        </details>
        <div class="ferm-derived" data-shell="${shell.id}"></div>
        <canvas class="ferm-curve" data-shell="${shell.id}" width="220" height="80"></canvas>
      </div>
    `;
    if (shell.kind === 'unclassified') {
      card.querySelectorAll('input, select').forEach(el => { el.disabled = true; });
    }
    list.appendChild(card);
  }

  // Wire up event handlers
  list.querySelectorAll('.shell-active').forEach(cb => {
    cb.addEventListener('change', () => {
      const id = parseInt(cb.dataset.shell, 10);
      const shell = S.shells.find(s => s.id === id);
      shell.active = cb.checked;
      const card = cb.closest('.shell-card');
      card.classList.toggle('selected', cb.checked);
      const idx = S.shells.indexOf(shell);
      if (S.cavityHilites[idx]) S.cavityHilites[idx].visible = S.showCavity && shell.active;
      applyShellPressuresToSolver();
    });
  });
  list.querySelectorAll('.shell-pressure').forEach(inp => {
    inp.required = true;
    inp.step = 'any';
    inp.addEventListener('change', () => {
      if (!inp.checkValidity() || !Number.isFinite(inp.valueAsNumber)) {
        S.isRunning = false;
        inp.reportValidity();
        updateWorkflow(true);
        return;
      }
      const shell = S.shells.find(s => s.id === Number(inp.dataset.shell));
      shell.pressureKPa = inp.valueAsNumber;
      applyShellPressuresToSolver();
      updateWorkflow(true);
    });
  });
  list.querySelectorAll('.shell-source').forEach(sel => {
    sel.addEventListener('change', () => {
      const id = parseInt(sel.dataset.shell, 10);
      const shell = S.shells.find(s => s.id === id);
      shell.sourceKind = sel.value;
      const card = sel.closest('.shell-card');
      card.querySelector('.shell-constant-params').classList.toggle('hidden', shell.sourceKind !== 'constant');
      card.querySelector('.shell-cv-params'      ).classList.toggle('hidden', shell.sourceKind !== 'chooi-valdivia');
      card.querySelector('.shell-ferm-params'    ).classList.toggle('hidden', shell.sourceKind !== 'fermentation');
      applyShellPressuresToSolver();
      drawCVCurve(shell.id);
      drawFermCurve(shell.id);
    });
  });
  for (const cls of ['cv-pmax', 'cv-k', 'cv-t0']) {
    list.querySelectorAll('.' + cls).forEach(inp => {
      inp.addEventListener('input', () => {
        const id = parseInt(inp.dataset.shell, 10);
        const shell = S.shells.find(s => s.id === id);
        const v = parseFloat(inp.value);
        if (cls === 'cv-pmax') shell.sourceParams.cvPmaxKPa = v;
        if (cls === 'cv-k')    shell.sourceParams.cvK       = v;
        if (cls === 'cv-t0')   shell.sourceParams.cvT0      = v;
        applyShellPressuresToSolver();
        drawCVCurve(shell.id);
      });
    });
  }
  // Initial curve render for any Chooi-Valdivia source shells
  for (const s of S.shells) if (s.sourceKind === 'chooi-valdivia') drawCVCurve(s.id);

  // Fermentation input handlers
  const fermFields = [
    { cls: 'ferm-yeast',     key: 'fermYeastConc'  },
    { cls: 'ferm-sugar',     key: 'fermSugarConc'  },
    { cls: 'ferm-water',     key: 'fermWaterVol'   },
    { cls: 'ferm-temp',      key: 'fermTemp'       },
    { cls: 'ferm-chamber',   key: 'fermChamberVol' },
    { cls: 'ferm-leak',      key: 'fermLeakCoeff'  },
    { cls: 'ferm-timescale', key: 'fermTimeScale'  },
  ];
  for (const { cls, key } of fermFields) {
    list.querySelectorAll('.' + cls).forEach(inp => {
      inp.addEventListener('input', () => {
        const id = parseInt(inp.dataset.shell, 10);
        const shell = S.shells.find(s => s.id === id);
        shell.sourceParams[key] = parseFloat(inp.value);
        applyShellPressuresToSolver();
        drawFermCurve(shell.id);
      });
    });
  }
  // Initial curve render for any fermentation source shells
  for (const s of S.shells) if (s.sourceKind === 'fermentation') drawFermCurve(s.id);
}

function applyShellPressuresToSolver() {
  if (!S.solver) return false;
  try {
    // Validate all source parameters before changing any active load.
    const loads = S.shells.filter(s=>s.sourceKind!=='gas-amount').map(shell => ({shell, source: shell.kind === 'unclassified'
      ? null : pressureLoadForShell(shell)}));
    for (const {shell, source: candidate} of loads) {
      let source = candidate;
      const old = S.solver.shellLoads.find(l=>l.shellId===shell.id);
      // Preserve a source's clock when editing an unrelated shell.
      if (source && typeof source === 'object' && old?.source
          && JSON.stringify(source.meta) === JSON.stringify(old.source.meta)) source = old.source;
      S.solver.setShellPressure(shell.id, shell.triIndices, source);
    }
    if (!S.solver.converged) {
      document.getElementById('btn-extract').disabled = true;
      document.getElementById('btn-stack').disabled = true;
      if (!S.isRunning) document.getElementById('stat-status').textContent = 'CHANGED';
    }
    S.pressureInputError = '';
    return true;
  } catch (e) {
    S.pressureInputError = e.message || 'Check the pressure source parameters.';
    S.isRunning = false;
    document.getElementById('btn-run').disabled = false;
    document.getElementById('btn-pause').disabled = true;
    document.getElementById('stat-status').textContent = 'CHECK INPUT';
    setStatus(`${S.pressureInputError} The previous load is retained.`);
    log(`Pressure settings: ${e.message}`, 'err');
    return false;
  }
}

// Inline P(t) preview for the Chooi-Valdivia source.
function drawCVCurve(shellId) {
  const canvas = document.querySelector(`canvas.cv-curve[data-shell="${shellId}"]`);
  if (!canvas) return;
  const shell = S.shells.find(s => s.id === shellId);
  if (!shell) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  let src;
  try { src = pressureLoadForShell({...shell,active:true}); } catch { return; }
  const {Pmax,k,t0}=src;
  const tMax=Math.max(0.001,2*t0,k>0?t0+6/k:1);

  // Grid lines
  ctx.strokeStyle = '#2a2620';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, H - 0.5); ctx.lineTo(W, H - 0.5);
  ctx.moveTo(0.5, 0); ctx.lineTo(0.5, H);
  ctx.stroke();

  // Half-Pmax reference line
  ctx.strokeStyle = '#3d362d';
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(0, H * 0.5); ctx.lineTo(W, H * 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  // Curve
  ctx.strokeStyle = '#ff8a3d';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let px = 0; px < W; px++) {
    const t = (px / W) * tMax;
    const P = src.pressure(t);
    const py = H - (P / (Pmax || 1)) * (H - 4) - 2;
    if (px === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Labels
  ctx.fillStyle = '#888178';
  ctx.font = '8px "Space Mono", monospace';
  ctx.fillText('0', 2, H - 2);
  ctx.fillText(`${+tMax.toPrecision(3)}s`, W - 42, H - 2);
  ctx.fillText(`${(Pmax/1000).toFixed(1)} kPa`, 2, 9);

  // Mark t₀
  const xT0 = (t0 / tMax) * W;
  ctx.strokeStyle = '#5cd6b3';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(xT0, 0); ctx.lineTo(xT0, H);
  ctx.stroke();
  ctx.fillStyle = '#5cd6b3';
  ctx.fillText('t₀', xT0 + 2, 9);
}

// Inline P(t) preview for the Fermentation source.
function drawFermCurve(shellId) {
  const canvas = document.querySelector(`canvas.ferm-curve[data-shell="${shellId}"]`);
  if (!canvas) return;
  const shell = S.shells.find(s => s.id === shellId);
  if (!shell) return;
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const sp = shell.sourceParams;
  let src;
  try {
    src = new Fermentation({
      yeastConc:    sp.fermYeastConc   ?? 5,
      sugarConc:    sp.fermSugarConc   ?? 40,
      waterVolume:  sp.fermWaterVol    ?? 10,
      temperature:  sp.fermTemp        ?? 30,
      chamberVolmL: sp.fermChamberVol  ?? 12.6,
      leakCoeff:    sp.fermLeakCoeff   ?? 0.02,
      timeScale:    sp.fermTimeScale   ?? 50,
    });
  } catch (e) { return; }

  const peakPa = src.peakPa();
  const peakH  = src.peakTimeH();
  const Pmax = Math.max(peakPa, 100); // avoid zero range
  const tMaxH = Math.max(peakH * 1.5, 2); // show to 1.5× peak time or 2h min
  const timeScale = sp.fermTimeScale ?? 50;

  // Grid lines
  ctx.strokeStyle = '#2a2620';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, H - 0.5); ctx.lineTo(W, H - 0.5);
  ctx.moveTo(0.5, 0); ctx.lineTo(0.5, H);
  ctx.stroke();

  // Half-peak reference
  ctx.strokeStyle = '#3d362d';
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(0, H * 0.5); ctx.lineTo(W, H * 0.5);
  ctx.stroke();
  ctx.setLineDash([]);

  // Fermentation curve (plotted in real hours, sampled via sim-time mapping)
  ctx.strokeStyle = '#10b981';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let px = 0; px < W; px++) {
    const t_h = (px / W) * tMaxH;
    const simT = t_h / timeScale;
    const P = src.pressure(simT);
    const py = H - (P / Pmax) * (H - 4) - 2;
    if (px === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.stroke();

  // Labels
  ctx.fillStyle = '#888178';
  ctx.font = '8px "Space Mono", monospace';
  ctx.fillText('0', 2, H - 2);
  ctx.fillText(`${tMaxH.toFixed(1)} h`, W - 24, H - 2);
  ctx.fillText(`${(Pmax/1000).toFixed(2)} kPa`, 2, 9);

  // Mark peak time
  const xPk = (peakH / tMaxH) * W;
  ctx.strokeStyle = '#f59e0b';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(xPk, 0); ctx.lineTo(xPk, H);
  ctx.stroke();
  ctx.fillStyle = '#f59e0b';
  ctx.fillText('peak', xPk + 2, 9);

  // Derived parameters readout
  const derivedEl = document.querySelector(`.ferm-derived[data-shell="${shellId}"]`);
  if (derivedEl) {
    const r_h = src.r;
    const K = src.K;
    const N0 = src.N0;
    const waterVol = sp.fermWaterVol ?? 10;
    derivedEl.innerHTML = `
      <div class="ferm-derived-readout">
        <span>r = ${r_h.toFixed(4)} h⁻¹</span>
        <span>K = ${K.toExponential(1)} cells (${(K/waterVol).toExponential(1)}/mL)</span>
        <span>N₀ = ${N0.toExponential(1)} cells</span>
        <span>N₀/K = ${(N0/K).toFixed(2)}</span>
        <span>Peak ≈ ${(peakPa/1000).toFixed(2)} kPa @ ${peakH.toFixed(2)} h</span>
      </div>
    `;
  }
}

// ── Layer-region overlays (translucent colour per non-default layer) ─
// Same shared-position trick as cavity hilites: each overlay holds an
// index buffer that selects the surface tris belonging to its layer,
// and references the deformed mesh's POSITION attribute. Per-frame
// position copies are gone.
function buildLayerOverlays() {
  // Clear any previous overlays. Detach shared position attribute
  // before disposing so we don't trigger a GPU buffer flush on the
  // main mesh.
  for (const o of S.layerOverlays) {
    S.scene.remove(o);
    if (o && S.deformedGeom &&
        o.geometry?.attributes?.position === S.deformedGeom.attributes?.position) {
      o.geometry.deleteAttribute('position');
    }
    disposeObject(o);
  }
  S.layerOverlays = [];
  if (!S.tetMesh || S.tetMesh.layerCount <= 1 || !S.deformedGeom) return;

  const surfaceTet = S.tetMesh.surfaceTet;
  const surf = S.tetMesh.surface;
  const tetLayer = S.tetMesh.tetLayer;
  const N = S.tetMesh.nodes.length / 3;
  const IndexArr = (N < 65535) ? Uint16Array : Uint32Array;

  // For each non-default layer, gather surface tris where the source tet is in that layer
  for (let L = 1; L < S.tetMesh.layerCount; L++) {
    // First pass: count tris in this layer
    let triCount = 0;
    for (let i = 0; i < surfaceTet.length; i++) {
      if (tetLayer[surfaceTet[i]] === L) triCount++;
    }
    if (triCount === 0) continue;
    // Second pass: fill the index buffer
    const indices = new IndexArr(triCount * 3);
    let p = 0;
    for (let i = 0; i < surfaceTet.length; i++) {
      if (tetLayer[surfaceTet[i]] !== L) continue;
      indices[p++] = surf[i*3    ];
      indices[p++] = surf[i*3 + 1];
      indices[p++] = surf[i*3 + 2];
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', S.deformedGeom.attributes.position);   // SHARED
    g.setIndex(new THREE.BufferAttribute(indices, 1));
    const colour = (S.layers[L] && S.layers[L].color) || LAYER_COLORS[L % LAYER_COLORS.length];
    const m = new THREE.MeshBasicMaterial({
      color: colour, transparent: true, opacity: 0.30,
      side: THREE.DoubleSide, depthWrite: false,
    });
    const mesh = new THREE.Mesh(g, m);
    mesh.userData.layerIdx = L;
    mesh.visible = S.showLayers;
    S.scene.add(mesh);
    S.layerOverlays.push(mesh);
  }
}

// No-op: layer overlays share the deformed mesh's position buffer now.
function updateLayerOverlays() { /* shared-position; nothing to update */ }

// ── BC: pin face + stacking axis ────────────────────────────────
const pinDepth = document.getElementById('pin-depth');
const pinDepthVal = document.getElementById('pin-depth-val');
pinDepth.addEventListener('input', () => pinDepthVal.textContent = `${pinDepth.value}%`);
document.getElementById('pin-axis').addEventListener('change', () => onPinApply(false));
pinDepth.addEventListener('change',                     () => onPinApply(false));
document.getElementById('stack-axis').addEventListener('change', onStackAxisChange);

function bboxOfNodes(nodes) {
  let minX=Infinity, minY=Infinity, minZ=Infinity, maxX=-Infinity, maxY=-Infinity, maxZ=-Infinity;
  for (let i = 0; i < nodes.length; i += 3) {
    const x=nodes[i], y=nodes[i+1], z=nodes[i+2];
    if (x<minX)minX=x; if (x>maxX)maxX=x;
    if (y<minY)minY=y; if (y>maxY)maxY=y;
    if (z<minZ)minZ=z; if (z>maxZ)maxZ=z;
  }
  return { min:[minX,minY,minZ], max:[maxX,maxY,maxZ] };
}

function onPinApply(silent) {
  if (!S.tetMesh) return;
  const axis = document.getElementById('pin-axis').value;
  const fixed = new Set();
  if (axis==='case' && S.conformingCase) {
    for(const i of S.conformingCase.fixedNodes) fixed.add(i);
  } else if (axis !== 'none') {
    const sign = axis[0] === '+' ? +1 : -1;
    const dim  = { x:0, y:1, z:2 }[axis[1]];
    const depthPct = parseInt(pinDepth.value, 10) / 100;

    const bb = bboxOfNodes(S.tetMesh.nodes);
    const span = bb.max[dim] - bb.min[dim];
    const slab = Math.max(span * depthPct, S.tetMesh.voxelSize * 0.51);
    const threshold = sign > 0 ? bb.max[dim] - slab : bb.min[dim] + slab;

    for (let i = 0; i < S.tetMesh.nodeCount; i++) {
      const v = S.tetMesh.nodes[i*3 + dim];
      if (sign > 0 ? v >= threshold : v <= threshold) fixed.add(i);
    }
  }
  fieldPanel?.reset();
  S.pinnedNodes = fixed;
  ensureSolver();
  if (S.solver) S.solver.setFixedNodes(fixed);
  document.getElementById('pin-count').textContent = formatNum(fixed.size);
  if (!silent) log(`Fixed ${fixed.size} nodes${axis === 'none' ? ' (none)' : axis === 'case' ? ' from the imported case' : ' on the ' + axis.toUpperCase().replace('-', '−') + ' face'}.`, 'info');
  markStepDone('bc');
  rebuildPinMarkers();
  // Re-pick ROC trackers now that the pin centroid has changed.
  // The base end of the curvature chord should sit at the pin face,
  // so a pin-axis change means the chord may flip ends entirely.
  if (S.tetMesh && S.shells) {
    selectROCTrackers(S.tetMesh, S.shells);
    S.replay?.reset();
    S.rocSamples = [];
    S.rocLastSampleStep = -1;
    drawROCChart();
  }
}

// (Strain-limiter is now expressed via per-layer materials; see CELL panel.)

function rebuildPinMarkers() {
  if (S.pinMarkers) {
    S.scene.remove(S.pinMarkers);
    disposeObject(S.pinMarkers);
    S.pinMarkers = null;
  }
  if (S.pinnedNodes.size === 0) return;
  const positions = [];
  for (const i of S.pinnedNodes) {
    positions.push(S.tetMesh.nodes[i*3], S.tetMesh.nodes[i*3+1], S.tetMesh.nodes[i*3+2]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const m = new THREE.PointsMaterial({
    color: 0xff5d5d, size: 5, sizeAttenuation: false, transparent: true, opacity: 0.85,
  });
  S.pinMarkers = new THREE.Points(g, m);
  S.pinMarkers.visible = S.showPinned;
  S.scene.add(S.pinMarkers);
}
function updatePinMarkers() {
  if (!S.pinMarkers || !S.solver) return;
  const arr = S.pinMarkers.geometry.attributes.position.array;
  let i = 0;
  for (const idx of S.pinnedNodes) {
    arr[i++] = S.solver.x[idx*3];
    arr[i++] = S.solver.x[idx*3+1];
    arr[i++] = S.solver.x[idx*3+2];
  }
  S.pinMarkers.geometry.attributes.position.needsUpdate = true;
}

function onStackAxisChange() {
  if (!S.tetMesh) return;
  if (S.stackGroup) destroyStack();
  S.cellTransform = null;
  document.getElementById('btn-stack').disabled = true;
  const axis = document.getElementById('stack-axis').value;
  S.facePairs = findFacePairs(S.tetMesh, axis);
  document.getElementById('pair-count').textContent = formatNum(S.facePairs.pairs.length);
  document.getElementById('cell-length').textContent = `${(S.facePairs.cellLength*1000).toFixed(2)} mm`;
  if (S.facePairs.pairs.length < 3) {
    log(`Warning: only ${S.facePairs.pairs.length} face pairs found for stacking axis ${axis}`, 'err');
  }
}

// ── Material-node measurement tools ───────────────────────────────
// Probe anchors are node IDs, so they continue to follow the deformed mesh.
document.querySelectorAll('.vp-tool[data-tool]').forEach(btn => {
  btn.addEventListener('click', () => {
    if (btn.dataset.tool === 'theme') { toggleTheme(); return; }
    measurementUI?.begin(btn.dataset.tool);
  });
});

//
// Lets the user define their own Ogden N-term hyperelastic with a name,
// density, bulk modulus, and a list of (μ, α) terms. Persists to
// localStorage so they survive reloads. Each edit saves a separate fit.

const customMaterialModalState = {targetLayerId:null, terms:[]};

const LS_CUSTOM_MATERIALS = 'sigma:custom_materials_v1';

const customMaterialStore = workspaceStore(LS_CUSTOM_MATERIALS, readMaterialMap);
function loadCustomMaterialsFromStorage() {
  try {
    const restored = customMaterialStore.read();
    if (!restored) return;
    S.customMaterials = restored.value;
    if (restored.skipped) log(`Skipped ${restored.skipped} invalid material fit(s). Original records retained.`, 'warn');
  } catch (e) {
    log('Custom materials could not be read. Existing records have been left intact.', 'warn');
    console.warn('Failed to restore custom materials:', e.message);
  }
}

function saveCustomMaterialsToStorage() {
  try {
    customMaterialStore.write(JSON.stringify(S.customMaterials));
    return true;
  } catch (e) {
    console.warn('Failed to persist custom materials:', e.message);
    return false;
  }
}

function openCustomMaterialEditor(id, copy = false) {
  const layer = S.layers.find(l => l.id === id);
  if (!layer) return;
  // Copy input terms, never the converted solver terms. An applied copy
  // belongs to this part and does not overwrite the source or other parts.
  const src = copy ? requirePreset(layer.materialKey) : null;
  if (src && isYeoh(src)) return;
  Object.assign(customMaterialModalState, {
    targetLayerId: id,
    terms: src ? src.terms.map(({mu,alpha})=>({mu,alpha})) : [{mu:50000,alpha:2}],
  });
  document.getElementById('mat-convention').value = src?.convention ?? 'ogden-original';
  document.getElementById('mat-name').value = src ? src.name+' (copy)' : '';
  document.getElementById('mat-density').value = src?.density ?? 1080;
  document.getElementById('mat-bulk').value = src?.bulk ?? 2e7;
  document.getElementById('material-modal-title').textContent = src ? 'Edit a material copy' : 'New custom Ogden material';
  document.getElementById('mat-intro').textContent = (src
    ? 'The original stays unchanged. '
    : 'Replace the sample inputs with your fitted coefficients. ')+
    'Save to this browser and apply to '+(S.conformingCase?'case region '+(layer.id+1):layer.name)+' only.';
  renderTermsList();
  recomputeMaterialReadouts();
  document.getElementById('material-modal-backdrop').classList.remove('hidden');
  document.querySelector('#material-modal .modal-body').scrollTop=0;
}
function closeCustomMaterialEditor() {
  document.getElementById('material-modal-backdrop').classList.add('hidden');
}

function renderTermsList() {
  const list = document.getElementById('mat-terms-list');
  list.innerHTML = '';
  customMaterialModalState.terms.forEach((t, idx) => {
    const row = document.createElement('div');
    row.className = 'term-row-edit';
    row.innerHTML = `
      <span class="term-idx">#${idx + 1}</span>
      <div>
        ${idx === 0 ? '<label>μ [Pa]</label>' : ''}
        <input type="number" class="term-mu" data-idx="${idx}" value="${Number.isFinite(t.mu)?t.mu:''}" required step="any" aria-label="Term ${idx+1} mu in pascals" />
      </div>
      <div>
        ${idx === 0 ? '<label>α [unitless]</label>' : ''}
        <input type="number" class="term-alpha" data-idx="${idx}" value="${Number.isFinite(t.alpha)?t.alpha:''}" required step="any" aria-label="Term ${idx+1} alpha, unitless" />
      </div>
      <button class="term-remove" data-idx="${idx}" title="Remove term ${idx+1}" aria-label="Remove term ${idx+1}"${customMaterialModalState.terms.length === 1 ? ' disabled' : ''}>×</button>
    `;
    list.appendChild(row);
  });
  list.querySelectorAll('.term-mu').forEach(inp => {
    inp.addEventListener('input', () => {
      const i = +inp.dataset.idx;
      customMaterialModalState.terms[i].mu = inp.valueAsNumber;
      recomputeMaterialReadouts();
    });
  });
  list.querySelectorAll('.term-alpha').forEach(inp => {
    inp.addEventListener('input', () => {
      const i = +inp.dataset.idx;
      customMaterialModalState.terms[i].alpha = inp.valueAsNumber;
      recomputeMaterialReadouts();
    });
  });
  list.querySelectorAll('.term-remove').forEach(btn => {
    btn.addEventListener('click', () => {
      if (customMaterialModalState.terms.length <= 1) return;
      const i = +btn.dataset.idx;
      customMaterialModalState.terms.splice(i, 1);
      renderTermsList();
      list.querySelectorAll('.term-mu')[Math.min(i,customMaterialModalState.terms.length-1)].focus();
      recomputeMaterialReadouts();
    });
  });
}

function recomputeMaterialReadouts() {
  const save = document.getElementById('mat-save');
  try {
    if (document.querySelector('#mat-terms-list input:invalid')) throw new Error('Enter μ in Pa and a unitless α for every term.');
    const m = new OgdenMaterial({density:+document.getElementById('mat-density').value,
      bulk:+document.getElementById('mat-bulk').value,terms:customMaterialModalState.terms,
      convention:document.getElementById('mat-convention').value});
    document.getElementById('mat-mueff-readout').textContent = displayKPa(m.effectiveShearModulus());
    document.getElementById('mat-shore-readout').textContent = displayKPa(m.initialYoungModulus());
    document.getElementById('mat-error').textContent = '';
    save.disabled = !document.getElementById('mat-name').value.trim();
  } catch (e) {
    save.disabled = true;
    document.getElementById('mat-mueff-readout').textContent = '—';
    document.getElementById('mat-shore-readout').textContent = '—';
    document.getElementById('mat-error').textContent = e.message;
  }
}

function saveCustomMaterial() {
  const name = document.getElementById('mat-name').value.trim();
  const density = parseFloat(document.getElementById('mat-density').value);
  const bulk = parseFloat(document.getElementById('mat-bulk').value);
  const convention = document.getElementById('mat-convention').value;
  try { new OgdenMaterial({density,bulk,convention,terms:customMaterialModalState.terms}); }
  catch(e) { alert(e.message); return; }
  if (!name) {
    alert('Please give the material a name.');
    return;
  }
  if (!isFinite(density) || density <= 0) {
    alert('Density must be a positive number.');
    return;
  }
  if (!isFinite(bulk) || bulk <= 0) {
    alert('Bulk modulus must be a positive number.');
    return;
  }
  if (customMaterialModalState.terms.length === 0) {
    alert('Need at least one Ogden term.');
    return;
  }

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'material';
  let key = 'custom_' + slug, n=1;
  while (Object.hasOwn(S.customMaterials,key) || Object.hasOwn(PRESETS,key)) key='custom_'+slug+'_'+(++n);
  const labels=new Set(Object.values(S.customMaterials).map(m=>m.name));
  let label=name, suffix=1;
  while(labels.has(label))label=name+' ('+(++suffix)+')';
  S.customMaterials[key] = {
    name:label,
    density,
    bulk,
    convention,
    terms: customMaterialModalState.terms.map(t => ({ mu: t.mu, alpha: t.alpha })),
  };
  const persisted = saveCustomMaterialsToStorage();
  // Let the ordinary layer change rebuild a meshed run and clear its old
  // trajectory together. CSV must never label earlier samples with this fit.
  const id=customMaterialModalState.targetLayerId;
  closeCustomMaterialEditor();
  assignMaterial(id,key);
  if (persisted) log(`Custom material saved: "${label}".`, 'info');
  else {
    const message = `“${label}” is kept in this tab only because browser storage is unavailable. Record its coefficients before closing, or run it and export CSV to retain the material parameters.`;
    log(message, 'warn');
    announce(message);
  }
}

for (const id of ['mat-convention','mat-density','mat-bulk','mat-name']) {
  document.getElementById(id).addEventListener('input',recomputeMaterialReadouts);
}
// Wire up modal buttons (once)
document.getElementById('mat-add-term').addEventListener('click', () => {
  customMaterialModalState.terms.push({ mu: 10000, alpha: 2.0 });
  renderTermsList();
  document.querySelector('#mat-terms-list .term-row-edit:last-child .term-mu').focus();
  recomputeMaterialReadouts();
});
document.getElementById('mat-cancel').addEventListener('click', closeCustomMaterialEditor);
document.getElementById('material-modal-close').addEventListener('click', closeCustomMaterialEditor);
document.getElementById('mat-save').addEventListener('click', saveCustomMaterial);
// ESC closes
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.getElementById('material-modal-backdrop').classList.contains('hidden')) {
    closeCustomMaterialEditor();
  }
});

// Restore on load
loadCustomMaterialsFromStorage();

// ── Solver setup & run ─────────────────────────────────────────
function selectedElement() {
  const wanted = document.getElementById('element-select')?.value ?? 'hex';
  return wanted === 'hex' && S.tetMesh?.hexes?.length && !S.conformingCase ? 'hex' : 'tet';
}

function ensureSolver() {
  if (!S.tetMesh || S.layers.length === 0) return;
  const massScale = Number(document.getElementById('ms-slider').value);
  const rampSteps = parseInt(document.getElementById('ramp-slider').value, 10);

  // Build a materials array, one constitutive model per layer
  const materials = S.layers.map(L => createMaterial({...requirePreset(L.materialKey), presetKey:L.materialKey}));

  // Per-tet material index = layer of that tet
  const tetMaterial = new Uint8Array(S.tetMesh.tetCount);
  tetMaterial.set(S.tetMesh.tetLayer);

  // Decide if we need to recreate (masses are accumulated at construction)
  const sameMesh = S.solver && S.solver.mesh === S.tetMesh;
  const sameLayerCount = S.solver && S.solver.materials.length === materials.length;
  const sameMassScale  = S.solver && S.solver.massScale === massScale;
  // Hexahedra need the cube list of a voxel mesh; imported cases keep the element they were written for.
  const element = selectedElement();
  const sameElement = S.solver && S.solver.elementType === element;
  // Compare material keys via the preset references to detect changes
  const sameKeys = S.solver && S.solver._layerKeys
    && S.solver._layerKeys.length === S.layers.length
    && S.solver._layerKeys.every((k, i) => k === S.layers[i].materialKey);

  if (!S.solver || !sameMesh || !sameLayerCount || !sameMassScale || !sameKeys || !sameElement) {
    S.isRunning = false;
    document.getElementById('btn-run').disabled = false;
    document.getElementById('btn-pause').disabled = true;
    document.getElementById('btn-extract').disabled = true;
    document.getElementById('btn-stack').disabled = true;
    S.cellTransform = null;
    fieldPanel?.reset();
    S.solver = new Solver(S.tetMesh, materials, { massScale, gravity: [0,0,0], tetMaterial, element, initialPositions:S.conformingCase?.initialPositions });
    installGasCircuits(S.solver,S.gasCircuits);
    const countRow=document.querySelector('#mesh-stats .kv-row:nth-child(2)');
    if(countRow && !S.conformingCase) {
      const hex=element==='hex';
      countRow.querySelector('span').textContent=hex?'H8 elements':'T4 elements';
      countRow.querySelector('b').textContent=formatNum(hex?S.solver.H:S.tetMesh.tetCount);
    }
    S.totalSteps = 0;
    S._collapseHandled = false;
    S.rocSamples = [];
    S.rocLastSampleStep = -1;
    drawROCChart();
    syncDeformedMeshFromSolver();
    S.solver._layerKeys = S.layers.map(L => L.materialKey);
    if (S.pinnedNodes.size > 0) S.solver.setFixedNodes(S.pinnedNodes);
    applyShellPressuresToSolver();
    // Attach self-contact once shells are known. Only meaningful when
    // there are ≥2 surface shells (outer + cavities or multiple
    // disjoint bodies).
    if (S.shells && S.shells.length >= 2) {
      S.solver.attachContact(S.shells, { enabled: true });
    }
  }
  const measurement = actuatorMeasurement();
  const fixture = document.getElementById('fixture-mode').value;
  const loadInput = currentOutputLoadInput();
  const appliedLoad = loadInput.valid ? loadInput.value : (S.appliedFixtureLoadN ?? 0);
  const fixtureAxis = fixtureDirection();
  S.solver.setDofConstraints(fixture === 'blocked'
    ? measurement.tip.nodes.map(node=>({node,axis:fixtureAxis.dim,value:0})) : []);
  S.solver.setNodalLoads(fixture === 'loaded'
    ? measurement.tip.nodes.map((node,k)=>({node,force:fixtureAxis.direction.map(d=>d*appliedLoad*measurement.tip.weights[k])})) : []);
  if (loadInput.valid) S.appliedFixtureLoadN = appliedLoad;
  S.solver.dampingCoef = Number(document.getElementById('damp-slider').value);
  S.solver.setRampSteps(rampSteps);
  // Sync F-bar settings from UI
  const fbarToggle = document.getElementById('fbar-toggle');
  const fbarBlend  = document.getElementById('fbar-blend-slider');
  if (fbarToggle && element==='hex') fbarToggle.checked=false;
  if (fbarToggle && S.solver.requestedFBar !== fbarToggle.checked) S.solver.useFBar = fbarToggle.checked;
  if (fbarBlend)  S.solver.fbarBlend = parseFloat(fbarBlend.value);
  applyContactControls();
  // NOTE: stepwise pressure schedule is installed separately by
  // applyCharacterisationSchedule() AFTER applyShellPressuresToSolver
  // has committed the final shell target pressures. Doing it here
  // would race with applyShellPressuresToSolver overwriting the
  // first-plateau target.
  measurementUI?.invalidate();
}

// Install (or clear) the stepwise characterisation pressure schedule.
// Must be called AFTER applyShellPressuresToSolver since we read the
// committed shell targetPressures as the schedule reference. The
// schedule will scale shell pressures proportionally as it advances.
function applyCharacterisationSchedule() {
  if (!S.solver) return;
  const charSlider = document.getElementById('char-slider');
  const N = charSlider ? parseInt(charSlider.value, 10) : 1;
  if (S.gasCircuits.length || N <= 1) {
    S.solver.setPressureSchedule([]);   // single pressure ramp
    return;
  }

  // Constant targets use the solver's step ramp, also used for each
  // characterization plateau. Reinstall their full targets before
  // constructing the schedule, which scales them proportionally.
  //
  // Time-varying sources (Chooi-Valdivia, Fermentation) are deliberately
  // left alone: those model biological pressure dynamics that you don't
  // want to step through artificially. The user gets a warning if no
  // shells are schedulable.
  let maxP = 0;
  let convertedAny = false;
  for (const shell of S.shells) {
    if (!shell.active) continue;
    if (shell.kind === 'unclassified') continue;
    // shell.sourceKind === 'constant' OR undefined → constant pressure
    if (shell.sourceKind && shell.sourceKind !== 'constant') continue;
    const targetPa = (shell.pressureKPa || 0) * 1000;
    if (targetPa === 0) continue;
    maxP = Math.max(maxP,Math.abs(targetPa));
    // Re-install as DIRECT constant pressure (no source wrapper). This
    // overwrites whatever applyShellPressuresToSolver just set up.
    S.solver.setShellPressure(shell.id, shell.triIndices, targetPa);
    convertedAny = true;
  }
  if (!convertedAny || maxP === 0) {
    log('Pressure sweep not applied: no active constant pressure. Time-varying sources keep their own schedules. Set a constant pressure in the Pressure step to use a sweep.', 'warn');
    S.solver.setPressureSchedule([]);
    return;
  }

  const schedule = [];
  for (let i = 1; i <= N; i++) schedule.push((i / N) * maxP);
  S.solver.setPressureSchedule(schedule);
  log(`Pressure sweep: ${N} points. The largest pressure magnitude rises from ${(maxP/N/1000).toFixed(2)} to ${(maxP/1000).toFixed(2)} kPa. Each constant load keeps its sign.`, 'info');
}

document.getElementById('ms-slider').addEventListener('input', e => {
  document.getElementById('ms-val').textContent = `${e.target.value}×`;
});
document.getElementById('ms-slider').addEventListener('change', () => {
  if (!S.tetMesh) return;
  S.isRunning = false;
  S.solver = null;
  ensureSolver();
  document.getElementById('btn-run').disabled = false;
  document.getElementById('btn-pause').disabled = true;
  invalidateDisplayedEquilibrium();
  syncDeformedMeshFromSolver();
  log('Mass scale changed: reset to the reference state. Press Run to start again.', 'info');
});
function updateStaticMethod() {
  const select = document.getElementById('static-method');
  const direct = document.getElementById('static-toggle');
  select.disabled = direct.disabled || !direct.checked;
  document.getElementById('static-method-note').textContent = select.disabled
    ? 'Dynamic relaxation is selected.'
    : select.value === 'newton'
      ? 'Rebuilds the tangent at full bulk stiffness for each correction. Allow extra memory.'
      : 'Reuses tangent information between corrections. Trial steps can use reduced bulk stiffness.';
}
for (const id of ['static-method','static-toggle']) {
  document.getElementById(id).addEventListener('change', () => {
    updateStaticMethod();
    if (S.solver?.staticActive || S.isRunning) {
      S.isRunning=false;
      S.solver?.cancelStatic();
      document.getElementById('btn-run').disabled=false;
      document.getElementById('btn-pause').disabled=true;
      invalidateDisplayedEquilibrium();
      setStatus('Method changed. Press Run to restart the load sequence.');
    }
  });
}
updateStaticMethod();
document.getElementById('element-select').addEventListener('change', () => {
  if (!S.tetMesh) return;
  S.isRunning = false;
  S.solver?.cancelStatic();
  S.solver = null;
  ensureSolver();
  document.getElementById('btn-run').disabled = false;
  document.getElementById('btn-pause').disabled = true;
  invalidateDisplayedEquilibrium();
  syncDeformedMeshFromSolver();
  buildEdgeLines();
  log(`Element changed to ${selectedElement() === 'hex' ? 'hexahedra (Q1/P0)' : 'linear tetrahedra (P1)'}: reset to the reference state. Press Run to start again.`, 'info');
});
document.getElementById('damp-slider').addEventListener('input', e => {
  document.getElementById('damp-val').textContent = e.target.value;
  if (S.solver) S.solver.dampingCoef = Number(e.target.value);
});
document.getElementById('ramp-slider').addEventListener('input', e => {
  document.getElementById('ramp-val').textContent = e.target.value;
  if (S.solver) S.solver.setRampSteps(parseInt(e.target.value, 10));
});
document.getElementById('sub-slider').addEventListener('input', e => {
  document.getElementById('sub-val').textContent = e.target.value;
  S.stepsPerFrame = parseInt(e.target.value, 10);
});
document.getElementById('char-slider').addEventListener('input', e => {
  document.getElementById('char-val').textContent = e.target.value;
  // Don't reinstall schedule on every input; user clicks RUN to commit.
  // Just update the label so they can see the count.
});

// F-bar volumetric locking suppression toggle
document.getElementById('fbar-toggle').addEventListener('change', e => {
  const on = e.target.checked;
  if (S.solver) {
    S.solver.useFBar = on;
    invalidateDisplayedEquilibrium();
  }
  log(`F-bar volumetric averaging ${on ? 'enabled' : 'disabled'}.`, 'info');
});
document.getElementById('fbar-blend-slider').addEventListener('input', e => {
  const v = parseFloat(e.target.value);
  document.getElementById('fbar-blend-val').textContent = v.toFixed(2);
  if (S.solver) { S.solver.fbarBlend = v; invalidateDisplayedEquilibrium(); }
});

// A contact object belongs to one mesh/material assignment. Rebuilding the
// solver invalidates this cache, including after a material or density edit.
function applyContactControls() {
  const solver=S.solver, contact=solver?.contact;
  if(!solver)return;
  const enabled=Boolean(contact && document.getElementById('contact-toggle').checked);
  const mode=document.getElementById('contact-penalty-mode').value;
  const slider=document.getElementById('contact-k-slider');
  const stiffness=slider.dataset.exactStiffness!==undefined ? Number(slider.dataset.exactStiffness) : 10**Number(slider.value);
  document.getElementById('contact-k-val').textContent=stiffness.toExponential(1);
  if(!contact){solver.useContact=false;return;}
  const signature=mode==='auto'?'auto':'manual-'+stiffness;
  if(enabled && contact._uiPenaltySignature!==signature) {
    contact.configurePenalty(mode==='auto'
      ? {mode,materials:solver.materials,tetMaterials:solver.tetMaterial}
      : {mode,stiffness});
    contact._uiPenaltySignature=signature;
    delete solver._caseStableDt;
    delete solver._timeStepMultiplicity;
  }
  if(enabled!==solver.useContact){delete solver._caseStableDt;delete solver._timeStepMultiplicity;}
  solver.useContact=enabled;
  contact.enabled=enabled;
}

function changeContactSettings() {
  if(!S.solver)return;
  S.isRunning=false;
  fieldPanel?.reset();
  try{
    applyContactControls();
  }catch(error){
    document.getElementById('contact-toggle').checked=false;
    S.solver.useContact=false;
    if(S.solver.contact) S.solver.contact.enabled=false;
    announce('Contact configuration failed: '+error.message);
    log('Contact configuration failed: '+error.message,'err');
  }
  invalidateDisplayedEquilibrium();
  updateRunStats();
  updateWorkflow(true);
}
document.getElementById('contact-toggle').addEventListener('change',changeContactSettings);
document.getElementById('contact-penalty-mode').addEventListener('change',changeContactSettings);
document.getElementById('contact-k-slider').addEventListener('input',e=>{
  delete e.target.dataset.exactStiffness;
  changeContactSettings();
});

function invalidateDisplayedEquilibrium() {
  S.replay?.reset();
  if (!S.solver) return;
  S.solver.invalidateEquilibrium();
  S.cellTransform = null;
  document.getElementById('btn-extract').disabled = true;
  document.getElementById('btn-stack').disabled = true;
  document.getElementById('stat-status').textContent = S.isRunning ? 'RUNNING' : 'CHANGED';
  if (!S.isRunning) setMode('CHANGED');
}

for (const id of ['actuation-axis','fixture-axis','fixture-mode','fixture-load']) {
  document.getElementById(id).addEventListener('change', () => {
    if (!S.tetMesh) return;
    if (!checkOutputLoadInput()) return;
    ensureSolver();
    invalidateDisplayedEquilibrium();
    S.rocSamples = [];
    S.rocLastSampleStep = -1;
    drawROCChart();
    updateRunStats();
  });
}

document.getElementById('btn-run').addEventListener('click', () => {
  if (document.querySelector('.gas-form[data-dirty]')) {
    showStep('cavity');
    announce('Apply or discard gas circuit edits before running.');
    return;
  }
  if (!checkOutputLoadInput(true)) return;
  if (S.conformingCase && S.solver?.totalSteps >= S.conformingCase.run.maxSteps) return;
  const invalidPressure = [...document.querySelectorAll('.shell-pressure')].find(el => !el.disabled && !el.closest('.shell-constant-params.hidden') && !el.checkValidity());
  if (invalidPressure) { showStep('cavity'); invalidPressure.reportValidity(); return; }
  if (S.isMeshing || (S.meshedResolution != null && Number(meshResSlider.value) !== S.meshedResolution)) return;
  ensureSolver();
  if (!S.solver) { log('Cannot run: no mesh + material yet.', 'err'); return; }
  if (S.solver._collapseDetected) {
    log('Choose More actions (⋯) › Reset deformation before restarting a stopped solve.', 'warn');
    return;
  }
  const signature = runConfigurationSignature();
  const resume = S._lastRunSolver === S.solver && S._lastRunSignature === signature
    && (S.solver.totalSteps > 0 || S.solver.staticActive || !!S.solver.staticSolve);
  if (resume && S.solver.converged && S.conformingCase?.run.stopAtEquilibrium !== false) {
    log('This state has already converged. Change a load or reset the deformation to start another run.', 'info');
    return;
  }
  if (!resume) {
    // End any suspended continuation before snapshotting the new start.
    S.solver.cancelStatic();
    if (!applyShellPressuresToSolver()) return;
    if (S._lastRunSolver===S.solver && S._lastRunSignature!==signature) {
      S.solver.invalidateEquilibrium();
      S.rocSamples=[];
      S.rocLastSampleStep=-1;
      drawROCChart();
    }
  // After shell pressures are committed, install the stepwise schedule
  // (if POINTS > 1). Must happen here, not in ensureSolver(), because
  // applyShellPressuresToSolver overwrites targetPressures.
    applyCharacterisationSchedule();
    actuatorMeasurement();
    S.replay?.begin();
    S._lastRunSolver = S.solver;
    S._lastRunSignature = signature;
    // solve the equilibrium directly when the case allows it.
    if (document.getElementById('static-toggle')?.checked && !S.conformingCase) {
      const reason = S.solver.staticUnsupportedReason();
      if (reason) log(`Static solve not used: ${reason}. Running dynamic relaxation.`, 'info');
      else {
        try {
          const method=document.getElementById('static-method').value;
          S.solver.beginStatic({method});
          log(method==='newton' ? 'Newton solve started. Rebuilding the tangent at each correction.' : 'L-BFGS solve started with a sparse tangent factorization.', 'info');
        }
        catch (error) { log(`Static solve not started: ${error.message} Running dynamic relaxation.`, 'warn'); }
      }
    }
  }
  if (S.demoDefaults?.profile==='bending-test' && !resume) {
    S.followStudy=true;
    // Stop following as soon as the user takes camera control.
    S.controls.addEventListener('start',stopFollowing);
  }
  const transferFocus = document.activeElement === document.getElementById('btn-run');
  // The case-opening instruction expires when Run succeeds. Preserve any
  // newer notification, including an action to undo a cleared plot.
  document.querySelector('#toast-region[data-scope="case-open"]')?.setAttribute('hidden','');
  S.isRunning = true;
  presentTransition = true;
  updateWorkflow(true);
  syncResearchGate();
  document.getElementById('btn-run').disabled = true;
  document.getElementById('btn-pause').disabled = false;
  document.getElementById('stat-status').textContent = 'RUNNING';
  setMode('SOLVING', 'running');
  setStatus(resume ? 'Solver resumed.' : 'Solver running.');
  log(resume ? 'Solver resumed.' : 'Solver started.', 'info');
  if (transferFocus) document.getElementById('btn-pause').focus({preventScroll:true});
});

// Resume a paused run without reinstalling its pressure schedule. A changed
// load/fixture/source configuration starts a new schedule deliberately.
function runConfigurationSignature() {
  return JSON.stringify({
    shells:S.shells.map(s=>[s.id,s.active,s.sourceKind,s.pressureKPa,s.sourceParams]), gasCircuits:S.gasCircuits,
    settings:['pin-axis','pin-depth','actuation-axis','fixture-axis','fixture-mode','fixture-load',
      'char-slider','element-select','static-toggle','static-method','fbar-toggle','fbar-blend-slider','contact-toggle','contact-penalty-mode','contact-k-slider']
      .map(id=>{const el=document.getElementById(id);return [id,el.type==='checkbox'?el.checked:el.value];}),
  });
}
document.getElementById('btn-pause').addEventListener('click', () => {
  const transferFocus = document.activeElement === document.getElementById('btn-pause');
  S.isRunning = false;
  document.getElementById('btn-run').disabled = false;
  document.getElementById('btn-pause').disabled = true;
  document.getElementById('stat-status').textContent = 'PAUSED';
  setMode('PAUSED');
  setStatus(S.solver?.converged ? 'Equilibrium accepted. Save the run or export its samples.'
    : Number.isInteger(S.solver?.acceptedPlateauIndex) ? 'This pressure point is accepted. Resume to start the next ramp.'
    : 'Simulation paused. The current shape is preliminary. Resume to continue equilibrium checks.');
  updateWorkflow(true);
  if (transferFocus) document.getElementById('btn-run').focus({preventScroll:true});
});
document.getElementById('btn-reset').addEventListener('click', () => {
  if (!S.solver) return;
  S.isRunning = false;
  fieldPanel?.reset();
  S.replay?.reset();
  S._lastRunSolver=null; S._lastRunSignature=null;
  if (S.conformingCase || S.gasCircuits.length) {
    S.solver=null;ensureSolver();
  } else S.solver.reset();
  S.totalSteps = 0;
  S.vmMax = 0;
  S._collapseHandled = false;
  S.rocSamples = [];
  S.rocLastSampleStep = -1;
  S.cellTransform = null;
  document.getElementById('btn-stack').disabled = true;
  drawROCChart();
  syncDeformedMeshFromSolver();
  document.getElementById('btn-run').disabled = false;
  document.getElementById('btn-pause').disabled = true;
  document.getElementById('stat-status').textContent = 'IDLE';
  document.getElementById('btn-extract').disabled = true;
  setMode('IDLE');
  setStatus('Starting configuration restored. Run when ready.');
  log(S.conformingCase?.initialPositions ? 'Restored the case starting coordinates and gas inventory.' : 'Reset to reference configuration.', 'info');
  destroyStack();
  updateRunStats();
  updateWorkflow(true);
  refreshInterface();
});

// CLEAR button: nuke everything (layers, solver, state) and start over.
// Always runs — no early-return — to guarantee the stage ends up empty
// even if our tracked state is somehow out of sync with the scene.
document.getElementById('btn-clear').addEventListener('click', () => {
  clearAll();
});

document.getElementById('btn-export').addEventListener('click', () => {
  if (!S.solver || !S.tetMesh) return;
  const tmpGeom = new THREE.BufferGeometry();
  tmpGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(S.solver.x), 3));
  // Match STL import and all demo exports, whose numeric coordinates are mm.
  tmpGeom.scale(1000, 1000, 1000);
  const surf = S.tetMesh.surface;
  tmpGeom.setIndex(new THREE.BufferAttribute(new surf.constructor(surf), 1));
  tmpGeom.computeVertexNormals();
  const tmpMesh = new THREE.Mesh(tmpGeom, new THREE.MeshBasicMaterial());
  const exporter = new STLExporter();
  const resultState = currentResultStatus(S.solver);
  const stateLabel = resultState === 'transient' ? 'preliminary' : resultState;
  const solidName = `Sigma_v${RESULT_APP_VERSION}_${stateLabel}_mm_step${S.solver.totalSteps}`;
  const stlString = exporter.parse(tmpMesh).replace(/^solid exported/m, `solid ${solidName}`)
    .replace(/^endsolid exported/m, `endsolid ${solidName}`);
  const blob = new Blob([stlString], { type: 'model/stl' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `sigma-v${RESULT_APP_VERSION}-deformed-${stateLabel}-mm-step${S.solver.totalSteps}.stl`;
  a.click();
  URL.revokeObjectURL(url);
  tmpGeom.dispose();
  tmpMesh.material.dispose();
  log(`Exported ${stateLabel} mesh boundary as STL in millimeters. Shape only; materials, stress and setup are not included.`, 'info');
});

// ── Stack panel ─────────────────────────────────────────────────
const nCellsSlider = document.getElementById('n-cells');
const nCellsVal    = document.getElementById('n-cells-val');
nCellsSlider.addEventListener('input', () => nCellsVal.textContent = nCellsSlider.value);

function updateStackUI(accepted) {
  const id=name=>document.getElementById(name);
  const paired=S.facePairs?.pairs?.length>=3;
  const ready=accepted&&paired;
  const step=document.querySelector('.pipe-step[data-step=stack]');
  const reason=!accepted?'Accept an equilibrium to preview repeated cells.':
        !paired?'Choose an axis with at least three matched face nodes under Supports.':'';
  // A tree mutation also updates the selected stage. Do not move it
  // on a periodic refresh when the availability has not changed.
  if(step.disabled!==!accepted)step.disabled=!accepted;
  step.title=reason||'Repeat the accepted cell transform in a geometric preview.';
  if(!ready){
    if(S.stackGroup)destroyStack();
    S.cellTransform=null;
  }
  if(!S.cellTransform){
    for(const name of ['t-angle','t-axis','t-strain','t-total-angle','t-tip']){
      const output=id(name);
      if(output.textContent!=='—')output.textContent='—';
    }
  }
  const note=id('stack-note');
  if(!S.cellTransform&&!reason&&note.dataset.state==='extracted'){note.textContent='';note.dataset.state='ready';}
  if(reason||note.dataset.state==='blocked'){
    if(note.textContent!==reason)note.textContent=reason;
    note.dataset.state=reason?'blocked':'ready';
  }
  id('btn-extract').disabled=!ready;
  id('btn-stack').disabled=!ready||!S.cellTransform;
  id('btn-unstack').disabled=!S.stackGroup;
  id('return-cell').hidden=!S.stackGroup;
  document.body.classList.toggle('stack-preview',!!S.stackGroup);
}
document.getElementById('btn-extract').addEventListener('click', () => {
  if (!S.solver || !S.facePairs) {
    log('No face pairs — set stacking axis first', 'err');
    return;
  }
  try {
    const T = extractCellTransform(S.solver.x, S.facePairs);
    S.cellTransform = T;
    document.getElementById('stack-note').dataset.state='extracted';
    document.getElementById('stack-note').textContent='Transform ready. Choose the number of cells and render the stack.';
    document.getElementById('t-angle').textContent  = `${(T.rotationAngle * 180/Math.PI).toFixed(2)}°`;
    document.getElementById('t-axis').textContent   = T.rotationAxis.map(v => v.toFixed(2)).join(', ');
    document.getElementById('t-strain').textContent = `${(T.strain * 100).toFixed(2)} %`;
    document.getElementById('btn-stack').disabled = false;
    log(`Extracted cell transform: rotation ${(T.rotationAngle*180/Math.PI).toFixed(2)}° about [${T.rotationAxis.map(v=>v.toFixed(2)).join(', ')}], axial strain ${(T.strain*100).toFixed(2)}%.`, 'info');
  } catch (e) {
    document.getElementById('stack-note').textContent=e.message;
    log(`Extract failed: ${e.message}`, 'err');
  }
});

document.getElementById('btn-stack').addEventListener('click', () => {
  if (!S.cellTransform) return;
  const N = parseInt(nCellsSlider.value, 10);
  buildStack(N);
});

for(const name of ['btn-unstack','return-cell']){
  document.getElementById(name).addEventListener('click',()=>{
    destroyStack();
    updateWorkflow(true);
    document.getElementById(name==='btn-unstack'?'btn-stack':'btn-fit').focus({preventScroll:true});
  });
}

function buildStack(N) {
  destroyStack();
  if (!S.cellTransform || !S.tetMesh) return;

  stopFollowing();
  measurementUI?.stopPicking();
  if(S.sectionActive)document.getElementById('section-toggle').click();
  document.querySelector('.display-menu').open=false;
  // Recenter in double precision before converting to display coordinates.
  // Both the geometry and its rigid transform use the same local origin.
  const cIn = S.cellTransform.centroidIn;
  const localOffset = S.cellTransform.centroidOut.map((v,i)=>v-cIn[i]);
  const baseGeom = new THREE.BufferGeometry();
  baseGeom.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(S.solver.x,(v,i)=>v-cIn[i%3]), 3));
  baseGeom.setIndex(new THREE.BufferAttribute(new Uint32Array(S.tetMesh.surface), 1));
  baseGeom.computeVertexNormals();

  const chain = buildStackChain({...S.cellTransform,t:localOffset}, N);
  const group = new THREE.Group();

  for (let k = 0; k < N; k++) {
    const mat = new THREE.MeshStandardMaterial({
      color: 0xb4a78c, metalness: 0.05, roughness: 0.6, side: THREE.DoubleSide,
      transparent: true, opacity: 0.92,
    });
    // Tint subtly along the chain so cell sequence is visible
    const tint = k / Math.max(N-1, 1);
    mat.color.setRGB(0.71 + 0.10*tint, 0.66 - 0.04*tint, 0.55 - 0.10*tint);

    const mesh = new THREE.Mesh(baseGeom, mat);
    const m = new THREE.Matrix4().fromArray(transformToMatrix4(chain[k]));
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(m);
    group.add(mesh);
  }

  // Hide the working cell while showing the stack
  if (S.deformedMesh)  S.deformedMesh.visible  = false;
  if (S.edgeLines)     S.edgeLines.visible     = false;
  if (S.ghostMesh)     S.ghostMesh.visible     = false;
  if (S.pinMarkers)    S.pinMarkers.visible    = false;
  for (const o of S.layerOverlays)  o.visible = false;
  for (const h of S.cavityHilites)  h.visible = false;

  S.scene.add(group);
  S.stackGroup = group;
  // Helpers live at the original cell origin, not the recentered preview.
  for(const helper of [S.axesHelper,S.scaleBar,S.gridHelper])if(helper)helper.visible=false;

  // The last output face is one full cell beyond the last input face.
  const totalAngleDeg = (S.cellTransform.rotationAngle * 180/Math.PI) * N;
  const tip = applyTransform(chain[N-1], localOffset);
  tip[S.facePairs.stackingDim] -= N*S.facePairs.cellLength*S.facePairs.stackingSign;
  const tipDist = Math.hypot(...tip) * 1000;
  document.getElementById('t-total-angle').textContent = `${totalAngleDeg.toFixed(2)}°`;
  document.getElementById('t-total-angle').title = 'Sum of the fitted rotation angles across all cells in the geometric stack.';
  document.getElementById('t-tip').textContent = `${tipDist.toFixed(2)} mm`;
  document.getElementById('t-tip').title = 'Distance from the undeformed stack tip to the final output centroid with the first input centroid held fixed.';

  // Reuse the same aspect-aware fit for all views of the repeated geometry.
  document.getElementById('stack-note').textContent=`Showing ${N} cells. The stack is a geometric preview.`;
  const exit=document.getElementById('return-cell');
  exit.textContent=`${N}-cell preview · Back to solved cell`;
  exit.hidden=false;
  if(document.body.classList.contains('setup-open'))document.querySelector('#setup-panel .close-panel').click();
  setView('iso');
  requestSceneDraw();
  log(`Rendered ${N}-cell stack: total bend ${totalAngleDeg.toFixed(2)}°, tip displacement ${tipDist.toFixed(2)} mm`, 'info');
}

function destroyStack() {
  if (S.stackGroup) {
    S.scene.remove(S.stackGroup);
    disposeObject(S.stackGroup);
    S.stackGroup = null;
    if(S.gridHelper)S.gridHelper.visible=!S.sectionActive;
    if(S.axesHelper)S.axesHelper.visible=S.showAxes&&!S.sectionActive;
    if(S.scaleBar)S.scaleBar.visible=S.showScale&&!S.sectionActive;
    document.getElementById('stack-note').textContent='';
    for(const name of ['t-total-angle','t-tip'])document.getElementById(name).textContent='—';
    fitCurrentView();
    requestSceneDraw();
  }
  if (S.deformedMesh)  S.deformedMesh.visible  = true;
  if (S.edgeLines)     S.edgeLines.visible     = S.showEdges;
  if (S.ghostMesh)     S.ghostMesh.visible     = S.showOriginal;
  if (S.pinMarkers)    S.pinMarkers.visible    = S.showPinned;
  for (const o of S.layerOverlays) o.visible = S.showLayers;
  for (let i = 0; i < S.cavityHilites.length; i++) {
    S.cavityHilites[i].visible = S.showCavity && S.shells[i].active;
  }
}

// ── Per-frame visual sync ───────────────────────────────────────
function syncDeformedMeshFromSolver() {
  if (!S.solver || !S.deformedGeom) return;
  measurementUI?.invalidate();
  const posAttr = S.deformedGeom.attributes.position;
  posAttr.array.set(S.solver.x);
  posAttr.needsUpdate = true;

  paintField(S);
  S.deformedGeom.computeVertexNormals();
  // Ray picking must enclose the current deformed surface, including large bends.
  S.deformedGeom.computeBoundingSphere();

  if (S.pinMarkers) updatePinMarkers();
  updateLayerOverlays();
}

// (updateEdgePositions removed — edges now share the deformed mesh's
// position buffer via index-only geometry, so per-frame copies are
// unnecessary and the per-frame Set allocation is gone.)

// ── View buttons ────────────────────────────────────────────────
function assemblyBounds(includeDeformed = false) {
  const box = new THREE.Box3();
  for (const layer of S.layers) {
    layer.geometry.computeBoundingBox();
    box.union(layer.geometry.boundingBox);
  }
  if (includeDeformed && S.solver) {
    const p = new THREE.Vector3();
    for (let i = 0; i < S.solver.x.length; i += 3) {
      p.fromArray(S.solver.x, i);
      if ([p.x,p.y,p.z].every(Number.isFinite)) box.expandByPoint(p);
    }
  }
  return box;
}
function modelDimensions() {
  const size = assemblyBounds().getSize(new THREE.Vector3()).multiplyScalar(1000);
  return `Assembly: ${[size.x,size.y,size.z].map(v => v.toFixed(2)).join(' × ')} mm (X × Y × Z)`;
}
function fitCurrentView() {
  const box = S.stackGroup ? new THREE.Box3().setFromObject(S.stackGroup) : assemblyBounds(true);
  if (box.isEmpty()) return;
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const direction = S.camera.position.clone().sub(S.controls.target).normalize();
  if (direction.lengthSq() < 0.1) direction.set(1,0.7,1).normalize();
  const halfY = S.camera.fov * Math.PI / 360;
  const halfX = Math.atan(Math.tan(halfY) * S.camera.aspect);
  const distance = Math.max(sphere.radius, 0.0001) / Math.sin(Math.min(halfX,halfY)) * 1.18;
  S.controls.target.copy(sphere.center);
  S.camera.position.copy(sphere.center).addScaledVector(direction, distance);
  S.camera.near = Math.max(distance / 10000, 1e-7);
  S.camera.far = Math.max(distance * 100, 1);
  S.camera.updateProjectionMatrix();
  S.controls.update();
}
document.querySelectorAll('.vp-btn[data-view]').forEach(btn => {
  btn.addEventListener('click', () => setView(btn.dataset.view));
});
function setView(name) {
  stopFollowing();
  if (!S.layers.length) return;
  // Orient around the assembly centre, including preloads and static states.
  const direction = {linear:[0,-1,.31],iso:[1,.72,1],front:[0,0,1],top:[0,1,.00001],side:[1,0,0],
    back:[0,0,-1],bottom:[0,-1,.00001],left:[-1,0,0]}[name];
  if(!direction) return;
  S.camera.position.copy(S.controls.target).add(new THREE.Vector3(...direction));
  fitCurrentView();
}

// ── Display options ────────────────────────────────────────────
document.getElementById('opt-edges').addEventListener('change', e => {
  S.showEdges = e.target.checked;
  if (S.edgeLines) S.edgeLines.visible = S.showEdges;
});
document.getElementById('opt-original').addEventListener('change', e => {
  S.showOriginal = e.target.checked;
  if (S.showOriginal && !S.ghostMesh) ensureGhostMesh();
  if (S.ghostMesh) S.ghostMesh.visible = S.showOriginal;
});
document.getElementById('opt-axes').addEventListener('change', e => {
  S.showAxes = e.target.checked;
  if (S.axesHelper) S.axesHelper.visible = S.showAxes && !S.sectionActive;
});
document.getElementById('opt-scale').addEventListener('change', e => {
  S.showScale = e.target.checked;
  if (S.scaleBar) S.scaleBar.visible = S.showScale && !S.sectionActive;
});

// ── ROC analysis: clear/export buttons ────────────────────────
document.getElementById('btn-roc-reset').addEventListener('click', () => {
  const previous = S.rocSamples, lastStep = S.rocLastSampleStep;
  if (!previous.length) return;
  // Replacing this array on reset, remesh or a new study invalidates Undo.
  const next = [];
  S.rocSamples = next;
  S.rocLastSampleStep = S.solver?.totalSteps ?? -1;
  drawROCChart();
  announce('Plot cleared. Live measurements continue.', {label:'Undo', run:() => {
    if (S.rocSamples !== next) {
      announce('The study has changed. Earlier samples cannot be restored here.');
      return;
    }
    if (!next.length) S.rocLastSampleStep = lastStep;
    S.rocSamples = previous.concat(next);
    drawROCChart();
    updateWorkflow(true);
    document.getElementById('btn-roc-reset').focus({preventScroll:true});
  }});
  document.querySelector('#toast-region .ui-toast-action')?.focus({preventScroll:true});
  log('Plot samples cleared. Live measurements continue.', 'info');
});
document.getElementById('btn-roc-export').addEventListener('click', exportROCSamplesAsCSV);

// Keep one live value per metric. Changing plots moves the appropriate
// reading into the main card without sampling again or changing the model.
function placeTravelMetric(mode) {
  const linear = mode === 'linear';
  const axial = document.getElementById('stroke-metric');
  const lateral = document.getElementById('drift-metric');
  const detail = document.getElementById('travel-detail');
  axial.hidden = !linear;
  lateral.hidden = linear;
  detail.querySelector('span').textContent = linear ? 'Lateral tip travel' : 'Axial stroke';
  (linear ? axial : detail).append(document.getElementById('ro-stroke'));
  (linear ? detail : lateral).append(document.getElementById('ro-drift'));
}
const rocModeToggle = document.getElementById('roc-mode-toggle');
if (rocModeToggle) {
  rocModeToggle.querySelectorAll('.roc-mode-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const mode = btn.dataset.mode;
      if (!['rotation', 'bending', 'linear'].includes(mode)) return;
      S.plotQuantity = mode;
      S.plotActuatorMode = mode === 'linear' ? 'linear' : 'bending';
      placeTravelMetric(S.plotActuatorMode);
      rocModeToggle.querySelectorAll('.roc-mode-btn').forEach(b =>
        b.classList.toggle('active', b === btn));
      drawROCChart();
      const quantity = {rotation:'tip rotation (°)', bending:'three-point curvature (1/m)', linear:'signed axial stroke (mm)'};
      log(`Plotting ${quantity[mode]} against pressure.`, 'info');
    });
  });
}

// Toggle between deduped (clean) and raw (drift visible) chart views.
// Re-draw immediately so the user sees the change.
const rocDedupeCb = document.getElementById('roc-dedupe');
if (rocDedupeCb) {
  rocDedupeCb.addEventListener('change', () => {
    drawROCChart();
  });
}

// ── Run Analyser wiring ────────────────────────────────────
loadSavedRunsFromStorage();
// List a run saved in another tab as soon as that tab stores it.
window.addEventListener('storage', event => {
  if (event.key !== SAVED_RUNS_KEY || event.newValue == null) return;
  const before = S.savedRuns.length;
  try { mergeSavedRuns(event.newValue); } catch { return; }
  if (S.savedRuns.length !== before) { renderAnalyseRunList(); drawAnalyseChart(); }
});
// Always enable: the analyser shows persisted saved runs across
// sessions and is useful even before the first mesh is built.
document.getElementById('btn-analyse').disabled = false;
document.getElementById('btn-analyse').addEventListener('click', openAnalyseModal);
document.getElementById('analyse-close').addEventListener('click', closeAnalyseModal);
document.getElementById('analyse-backdrop').addEventListener('click', closeAnalyseModal);
document.querySelectorAll('input[name="analyse-y"]').forEach(r => {
  r.addEventListener('change', e => {
    S.analyseYMode = e.target.value;
    drawAnalyseChart();
  });
});
document.getElementById('btn-analyse-save').addEventListener('click', saveCurrentRun);
document.getElementById('btn-analyse-clear').addEventListener('click', () => {
  if (S.savedRuns.length === 0) return;
  if (!confirm(`Delete all ${S.savedRuns.length} saved run(s)?`)) return;
  const removed = S.savedRuns.slice();
  S.savedRuns = [];
  for (const run of removed) removedRunIds.add(run.id);
  persistSavedRuns();
  renderAnalyseRunList();
  drawAnalyseChart();
  analyseFeedback('Saved runs cleared. ', () => {
    for (const run of removed) removedRunIds.delete(run.id);
    const ids = new Set(S.savedRuns.map(r => r.id));
    S.savedRuns.unshift(...removed.filter(r => !ids.has(r.id)));
  });
  document.querySelector('#analyse-feedback button')?.focus();
  log('All saved runs cleared.', 'info');
});
document.getElementById('btn-analyse-export').addEventListener('click', exportAllSavedRunsAsCSV);
// ESC closes
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !document.getElementById('analyse-modal').classList.contains('hidden')) {
    closeAnalyseModal();
  }
});

document.getElementById('opt-pinned').addEventListener('change', e => {
  S.showPinned = e.target.checked;
  if (S.pinMarkers) S.pinMarkers.visible = S.showPinned;
});
document.getElementById('opt-cavity').addEventListener('change', e => {
  S.showCavity = e.target.checked;
  for (let i = 0; i < S.cavityHilites.length; i++) {
    S.cavityHilites[i].visible = S.showCavity && S.shells[i].active;
  }
});
document.getElementById('opt-layers').addEventListener('change', e => {
  S.showLayers = e.target.checked;
  for (const o of S.layerOverlays) o.visible = S.showLayers;
});

// ── Pipeline navigation ─────────────────────────────────────────
document.querySelectorAll('.pipe-step').forEach(b => {
  b.addEventListener('click', () => {
    if (b.disabled) return;
    showStep(b.dataset.step);
  });
});
function showStep(step) {
  document.querySelectorAll('.pipe-step').forEach(b =>
    b.classList.toggle('active', b.dataset.step === step));
  document.querySelectorAll('.step-panel').forEach(p =>
    p.classList.toggle('hidden', p.dataset.pane !== step));
  const pane = document.querySelector(`.step-panel[data-pane="${step}"]`);
  if (pane) pane.scrollTop = 0;
}
function enableStep(step) {
  const b = document.querySelector(`.pipe-step[data-step="${step}"]`);
  if (b) b.disabled = false;
}
function markStepDone(step) {
  const b = document.querySelector(`.pipe-step[data-step="${step}"]`);
  if (b) b.classList.add('done');
}

// ── Run statistics readouts ─────────────────────────────────────
function updateRunStats() {
  if (!S.solver) return;
  if (S.gasCircuits.length) refreshGasReadouts(document.getElementById('gas-circuits'),S.solver);
  document.getElementById('stat-time').textContent  = S.solver.time.toExponential(2);
  document.getElementById('stat-steps').textContent = formatNum(S.totalSteps);

  // Report actual load-ramp counters and source contracts; pressure ratios
  // cannot identify progress for unloading, multiple loads or varying sources.
  const diagnostics = convergenceDiagnostics(S.solver);
  document.getElementById('stat-ramp').textContent = diagnostics.load.label;

  document.getElementById('stat-ke').textContent    = S.solver.kineticEnergy.toExponential(2);
  document.getElementById('stat-fmax').textContent  = S.solver.fmax.toExponential(2);
  document.getElementById('stat-residual').textContent = diagnostics.checks.force.text;
  document.getElementById('stat-relative-ke').textContent = diagnostics.checks.kinetic.text;
  document.getElementById('stat-motion').textContent = diagnostics.checks.motion.text;
  document.getElementById('stat-hold').textContent = diagnostics.hold;
  document.getElementById('stat-sweep').textContent = sweepDescription(S.solver).text;
  const a = actuatorReadouts();
  if (a) {
    document.getElementById('ro-stroke').textContent = (a.stroke*1000).toFixed(3)+' mm';
    document.getElementById('ro-drift').textContent = (a.lateral*1000).toFixed(3)+' mm';
    document.getElementById('ro-tip-angle').textContent = a.tipAngle == null ? '—' : (a.tipAngle*180/Math.PI).toFixed(2)+'°';
    document.getElementById('ro-output-force').textContent = document.getElementById('fixture-mode').value === 'blocked' ? a.outputForce.toFixed(4)+' N' : 'Free / loaded';
  }

  const umax = computeMaxDisplacement();
  document.getElementById('ro-umax').textContent = Number.isFinite(umax) ? (umax * 1000).toFixed(2) + ' mm' : '— mm';

  const metrics = elementDiagnostics(S.solver);
  const value = (number, digits, suffix='') => Number.isFinite(number) ? number.toFixed(digits)+suffix : '—';
  document.getElementById('ro-jmin').textContent = value(metrics?.min,3);
  document.getElementById('ro-jmax').textContent = value(metrics?.max,3);
  document.getElementById('ro-vmmax').textContent = value(metrics?.vmMax/1000,2,' kPa');
  document.getElementById('ro-vmmean').textContent = value(metrics?.vmMean/1000,2,' kPa');
  document.getElementById('ro-inv').textContent = metrics?.inverted ?? '—';
  document.getElementById('ro-mem').textContent = formatMemoryFootprint();
}

// Sum the byteLength of every typed-array we own that's responsible
// for solver/mesh/contact state. Adds browser JS-heap stats when the
// Chrome `performance.memory` is exposed (it is in extensions, not
// always in plain page contexts).
function formatMemoryFootprint() {
  const sol = S.solver;
  if (!sol) return '—';
  function sz(a) { return a && a.byteLength ? a.byteLength : 0; }
  let solverBytes = 0;
  // Per-node arrays (3*N each for vec3, N for scalars)
  solverBytes += sz(sol.X0) + sz(sol.x) + sz(sol.v) + sz(sol.f);
  solverBytes += sz(sol.mass) + sz(sol.realMass);
  solverBytes += sz(sol.J_node) + sz(sol.V_node);
  // Per-tet arrays
  solverBytes += sz(sol.tet) + sz(sol.dN) + sz(sol.V0);
  solverBytes += sz(sol.J) + sz(sol.J_tet) + sz(sol.vonMises);
  solverBytes += sz(sol.tetMaterial);
  solverBytes += sz(sol.keHistory);

  let meshBytes = 0;
  if (S.tetMesh) {
    meshBytes += sz(S.tetMesh.nodes) + sz(S.tetMesh.tets);
    meshBytes += sz(S.tetMesh.surface) + sz(S.tetMesh.surfaceTet);
  }

  let contactBytes = 0;
  if (sol.contact) {
    contactBytes += sz(sol.contact.triShell);
    contactBytes += sz(sol.contact.nodeShell);
    contactBytes += sz(sol.contact.surfaceNodes);
    contactBytes += sz(sol.contact._triStamp);
    contactBytes += sz(sol.contact._shellBBox);
    contactBytes += sz(sol.contact._shellActive);
    contactBytes += sz(sol.contact._scratchClosest);
  }

  const totalMB = (solverBytes + meshBytes + contactBytes) / 1e6;
  // If Chrome's performance.memory is available, show heap usage too
  const heapMB = (performance.memory && performance.memory.usedJSHeapSize)
    ? performance.memory.usedJSHeapSize / 1e6
    : null;
  if (heapMB !== null) {
    return `${totalMB.toFixed(1)} MB sim · ${heapMB.toFixed(0)} MB heap`;
  }
  return `${totalMB.toFixed(1)} MB sim`;
}

// ── Helpers ────────────────────────────────────────────────────
function setKV(containerId, rows) {
  const c = document.getElementById(containerId);
  c.innerHTML = '';
  for (const [k, v] of rows) {
    const d = document.createElement('div');
    d.className = 'kv-row';
    d.innerHTML = `<span>${k}</span><b>${v}</b>`;
    c.appendChild(d);
  }
}

// ── Boot ───────────────────────────────────────────────────────
initScene();
S.controls.addEventListener('change', requestSceneDraw);
measurementUI = installMeasurementProbes({THREE,state:S,
  pause:() => { if (S.isRunning) document.getElementById('btn-pause').click(); },
  onChange:() => { updateROCAnalysis(true); drawROCChart(); updateRunStats(); },
});
S.measurementUI = measurementUI;
installResearchExport();
fieldPanel=installFieldRecording({state:S,getNodeSets:()=>{
  const m=actuatorMeasurement();
  const sets={...(S.conformingCase?.nodeSets || {})};
  if(m){sets['Base face']??=m.base.nodes;sets['Output face']??=m.tip.nodes;}
  return sets;
}});
installDialogs();
updateWorkflow = installWorkflow({state:S, updateStackUI, runConfigurationSignature, showStep, demo:dispatchDemo, fit:fitCurrentView, save:saveCurrentRun, resize:onResize, dimensions:modelDimensions, drawChart:drawROCChart});
refreshWorkbench=installWorkbench({S,THREE,showStep});
installSetupUI({S,showStep});
const updatePreflight=installPreflight({S,showStep,maxTets:TET_HARD});
installCompareUI({S,currentRunMetadata});
installCommands({S,showStep,fit:fitCurrentView});
const updateResults=installResultsUI({S});
const updateAxes=installOrientation({S,THREE,setView});
const updateChrome=installInterface({S,resize:onResize});
installLauncher({S,THREE,showStep,resize:onResize,fit:fitCurrentView});
S.replay=installReplay({S,THREE});
const figureStudio=installFigureStudio({S,THREE,announce,isReplay:()=>!!document.getElementById('replay-dialog')?.open});
installGuidedStudy({S,showStep});
const updateReport=installReport({S,announce,downloadBytes,currentRunMetadata,runConfigurationSignature});
const updateStress=installStressInspector({S,downloadBytes,runConfigurationSignature,currentFieldSummary});
S.syncResultUI=()=>{
  updateStress();
  refreshWorkbench(true);
  syncResearchGate();
  updateReport(true);
};
refreshInterface=()=>{
  updateAxes?.();updateResults?.();updateChrome();updatePreflight();
  S.replay.update();figureStudio.update();updateReport();updateStress();
};
refreshWorkbench(true);
refreshInterface();
updateWorkflow(true);
updateThemeButtonLabel();   // sync the THEME button label with current state
log('Sigma ready. Choose an actuator test or import an STL.', 'info');
setStatus('Ready. Open a case, import geometry or select a test.');
