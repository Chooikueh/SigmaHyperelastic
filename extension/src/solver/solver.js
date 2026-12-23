// solver.js — Explicit-dynamics FEM solver for hyperelastic tet meshes.
//
// Key behaviours:
//
//   • Mass scaling for inflated stable timestep, but real density used
//     for gravity so static equilibrium is mass-scale-invariant.
//   • Pressure ramping: target pressure is applied gradually over the
//     first `rampSteps` steps to avoid shock loading.
//   • Per-shell pressure loads: each cavity / outer surface can carry
//     its own pressure independently.
//   • Convergence detection: force balance, kinetic energy, and motion checks.
//   • Inline 3×3 ops in the hot inner loop — about 2× faster than the
//     allocating helpers in mathutils.

import { mat3Det, mat3Inv } from './mathutils.js';
import { SelfContact } from './contact.js';
import { detectShells } from '../mesh/cavity.js';
import { GasCircuit } from './gas-circuit.js';
import {validateMeshGeometry, validHexGeometry, tetJacobian, validatePressureSelection} from '../mesh/geometry-validity.js';
import {createMaterialScreen} from '../materials/material-stability.js';
import {componentMap,componentResidual} from './component-balance.js';
import { StaticSolver } from './static-solver.js';

// ── Trilinear hexahedron tables ───────────────────────────
// Corner a of a cube sits at offset HEX_CORNER[a], the order the mesher uses.
// HEX_DN[24p + 3a + k] = dN_a/dxi_k and HEX_N[8p + a] = N_a at Gauss point p
// of the 2x2x2 rule on [-1,1]^3 (all weights one).
const HEX_CORNER = [[0,0,0],[0,0,1],[0,1,0],[0,1,1],[1,0,0],[1,0,1],[1,1,0],[1,1,1]];
const HEX_DN = new Float64Array(192), HEX_N = new Float64Array(64);
{
  const g = 0.5773502691896258;
  for (let p = 0; p < 8; p++) {
    const xi = HEX_CORNER[p].map(o => (2*o - 1) * g);
    for (let a = 0; a < 8; a++) {
      const s = HEX_CORNER[a].map(o => 2*o - 1);
      const f0 = 1 + s[0]*xi[0], f1 = 1 + s[1]*xi[1], f2 = 1 + s[2]*xi[2];
      HEX_DN[24*p + 3*a] = s[0]*f1*f2/8; HEX_DN[24*p + 3*a + 1] = f0*s[1]*f2/8; HEX_DN[24*p + 3*a + 2] = f0*f1*s[2]/8;
      HEX_N[8*p + a] = f0*f1*f2/8;
    }
  }
}

function validateIndices(indices, limit, label) {
  for (const i of indices) {
    if (!Number.isInteger(i) || i < 0 || i >= limit) throw new Error('Invalid ' + label + ' index.');
  }
}

function validateHexMaterials(indices) {
  // The six tetrahedra only describe one display cell in H8 mode.
  for (let t = 0; t < indices.length; t += 6) {
    for (let j = 1; j < 6; j++) if (indices[t+j] !== indices[t]) {
      throw new Error('All six display tetrahedra of a hexahedron must share one material.');
    }
  }
}

export class Solver {
  constructor(mesh, material, opts = {}) {
    this.mesh = mesh;
    // Element formulation. 'tet' is the linear tetrahedron formulation. 'hex' treats each cube as one trilinear hexahedron
    // with a mean dilatation (Q1/P0): the deviatoric energy is integrated at
    // 2x2x2 Gauss points and the volumetric energy uses the element's volume
    // ratio. It has no preferred diagonal and does not lock volumetrically.
    this.elementType = opts.element ?? 'tet';
    if (!['tet', 'hex'].includes(this.elementType)) throw new Error('Element must be tet or hex.');
    const hexMode = this.elementType === 'hex';
    if (!mesh?.nodes?.length || mesh.nodes.length % 3 || !mesh?.tets?.length || mesh.tets.length % 4
        || (mesh.surface && mesh.surface.length % 3)) {
      throw new Error('Expected complete node coordinates, tetrahedra and surface triangles.');
    }
    if (hexMode && !(mesh.hexes && mesh.hexes.length % 8 === 0 && mesh.hexes.length * 6 === mesh.tets.length * 2)) {
      throw new Error('Hexahedral elements need the cube list of a voxel mesh.');
    }

    // A single material or one per layer, in assembly order.
    this.materials = Array.isArray(material) ? material : [material];
    if (!this.materials.length || this.materials.length > 256) throw new Error('Expected 1 to 256 materials.');
    for (const m of this.materials) {
      if (!Number.isFinite(m?.density) || m.density <= 0 || !Number.isFinite(m.bulk) || m.bulk <= 0
          || typeof m.stressFromF !== 'function') throw new Error('Invalid solver material.');
    }

    const N = mesh.nodes.length / 3;
    const T = mesh.tets.length / 4;
    this.N = N;
    this.T = T;

    validateIndices(mesh.tets, N, 'tet node');
    if (hexMode) validateIndices(mesh.hexes, N, 'hex node');
    if (mesh.surface) validateIndices(mesh.surface, N, 'surface node');
    this._hexReference = validateMeshGeometry(mesh, hexMode);
    this._components = componentMap(N, hexMode ? mesh.hexes : mesh.tets, hexMode ? 8 : 4);
    this.X0       = new Float64Array(mesh.nodes);
    if (!this.X0.every(Number.isFinite)) throw new Error('Non-finite reference coordinates.');
    // A preloaded case has distinct strain-reference and reset coordinates.
    // Detach the reset snapshot from both caller-owned arrays and live fields.
    if (opts.initialPositions != null && (opts.initialPositions.length !== 3*N ||
        !Array.from(opts.initialPositions).every(Number.isFinite))) throw Error('Invalid starting coordinates.');
    this._initialPositions = opts.initialPositions ? new Float64Array(opts.initialPositions) : null;
    if (this._initialPositions && (this._initialPositions.length !== this.X0.length ||
        !this._initialPositions.every(Number.isFinite))) throw Error('Invalid starting coordinates.');
    this.x        = new Float64Array(this._initialPositions ?? this.X0);
    this.v        = new Float64Array(N * 3);
    this.f        = new Float64Array(N * 3);
    this.mass     = new Float64Array(N);
    this.realMass = new Float64Array(N);

    this.X_inv = new Float64Array(T * 9);
    this.V0    = new Float64Array(T);
    this._inverseReferenceDet = new Float64Array(T);
    this.dN    = new Float64Array(T * 12);

    // Per-tet material index. Defaults to 0 (primary material).
    this.tetMaterial = new Uint8Array(T);
    if (opts.tetMaterial != null) {
      if (opts.tetMaterial.length !== T) throw new Error('Expected one material index per tetrahedron.');
      validateIndices(opts.tetMaterial, this.materials.length, 'material');
      if (hexMode) validateHexMaterials(opts.tetMaterial);
      this.tetMaterial.set(opts.tetMaterial);
    }

    const massScale = opts.massScale ?? 1.0;
    if (!(massScale > 0) || !Number.isFinite(massScale)) throw new Error('Mass scale must be finite and positive.');
    this.massScale = massScale;
    const gravity = opts.gravity === undefined ? [0,0,0] : opts.gravity;
    if (gravity?.length !== 3 || !Array.from(gravity).every(Number.isFinite)) {
      throw new Error('Gravity must have three finite components.');
    }
    this.gravity = new Float32Array(gravity);

    if (this.gravity.length !== 3 || !this.gravity.every(Number.isFinite)) {
      throw new Error('Gravity must have three finite components.');
    }
    for (let t = 0; t < (hexMode ? 0 : T); t++) {
      const a = mesh.tets[t*4 + 0];
      const b = mesh.tets[t*4 + 1];
      const c = mesh.tets[t*4 + 2];
      const d = mesh.tets[t*4 + 3];
      const X_ref = [
        this.X0[b*3]   - this.X0[a*3],   this.X0[c*3]   - this.X0[a*3],   this.X0[d*3]   - this.X0[a*3],
        this.X0[b*3+1] - this.X0[a*3+1], this.X0[c*3+1] - this.X0[a*3+1], this.X0[d*3+1] - this.X0[a*3+1],
        this.X0[b*3+2] - this.X0[a*3+2], this.X0[c*3+2] - this.X0[a*3+2], this.X0[d*3+2] - this.X0[a*3+2],
      ];
      const signedDet = mat3Det(X_ref);
      const v0 = Math.abs(signedDet) / 6;
      this.V0[t] = v0;

      const Xinv = mat3Inv(X_ref);
      if (!Xinv || !Number.isFinite(v0) || v0 < 1e-18) {
        throw new Error('Degenerate tetrahedron or invalid reference volume at index ' + t + '.');
      }
      this._inverseReferenceDet[t] = 1 / signedDet;
      for (let k = 0; k < 9; k++) this.X_inv[t*9 + k] = Xinv[k];

      const b1x = Xinv[0], b1y = Xinv[1], b1z = Xinv[2];
      const b2x = Xinv[3], b2y = Xinv[4], b2z = Xinv[5];
      const b3x = Xinv[6], b3y = Xinv[7], b3z = Xinv[8];
      this.dN[t*12 + 0] = -(b1x+b2x+b3x);
      this.dN[t*12 + 1] = -(b1y+b2y+b3y);
      this.dN[t*12 + 2] = -(b1z+b2z+b3z);
      this.dN[t*12 + 3] = b1x; this.dN[t*12 + 4] = b1y; this.dN[t*12 + 5] = b1z;
      this.dN[t*12 + 6] = b2x; this.dN[t*12 + 7] = b2y; this.dN[t*12 + 8] = b2z;
      this.dN[t*12 + 9] = b3x; this.dN[t*12 +10] = b3y; this.dN[t*12 +11] = b3z;

    }
    if (hexMode) this._initHex();
    this._rebuildMass();

    // Orphan-node detection: a node with zero mass will never move
    // during the run. That's almost always a meshing pathology — surface vertices
    // dangling off the interior — and the user should be told so they
    // can re-mesh at a higher resolution or fix the input STL.
    let orphans = 0;
    for (let n = 0; n < N; n++) if (this.mass[n] <= 0) orphans++;
    if (orphans > 0) {
      console.warn(`Solver: ${orphans} orphan node(s) with zero mass — these will not respond to forces. Increase mesh resolution or check input STL for degenerate triangles.`);
    }
    this.orphanNodeCount = orphans;

    // Keep finite computed stresses in binary64 through reporting and export.
    this.vonMises = new Float64Array(T);
    this.J        = new Float64Array(T);

    // Reuse the nodal stress buffer and count incident elements only once.
    this._nodalVMOut    = new Float32Array(N);
    // Tet count per node fits in Uint16 (theoretical max for voxel tets
    // is ~24, but real meshes stay well under 256). Use Uint16 for the
    // extra headroom — it's still 2× smaller than the Uint32 it used to be.
    this._nodalTetCount = new Uint16Array(N);
    const connections = hexMode ? mesh.hexes : mesh.tets;
    for (const n of connections) this._nodalTetCount[n]++;
    // Reuse the deformation gradient scratch matrix across all elements.
    // IMPORTANT: Float64Array, not Float32. The original `const F = [...]`
    // produced plain JS numbers which are Float64. mat3Det and the
    // downstream stress math depend on that precision — Float32 silently
    // drops marginal tets out of their stability envelope near det(F) → 1.
    this._scratchF = new Float64Array(9);

    // ── F-bar (Bonet & Burton 1998 nodal-pressure averaging) ──
    // Volumetric locking suppression for nearly-incompressible materials.
    // When enabled, the volumetric stress term uses a smoothed J averaged
    // over neighbouring elements instead of the per-element J. The
    // deviatoric stress (which carries bending) is untouched.
    //
    // Stabilisation: pure nodal-pressure F-bar admits a slow-growing
    // pressure-checkerboard instability that diverges around n~5000 for
    // typical PneuNet meshes. We suppress it by blending the smoothed
    // J_bar with the per-element J:
    //
    //     J_bar_eff = fbarBlend · J_bar + (1 - fbarBlend) · J
    //
    // fbarBlend = 1.0 → pure F-bar (unstable on long runs)
    // fbarBlend = 0.0 → standard P1 (full locking)
    // fbarBlend = 0.7  → experimental blend; stability and accuracy require validation
    // F-bar (Bonet & Burton 1998) nodal-pressure averaging for volumetric
    // locking suppression in nearly-incompressible elastomers.
    //
    // Off by default. This is experimental volumetric-stress smoothing,
    // not a verified mixed or variational F-bar element formulation. It may
    // change apparent bending compliance; that is not evidence of accuracy.
    // Constitutive strain energy remains a diagnostic, not a consistent
    // discrete energy potential for the smoothed force assembly.
    this._requestedFBar    = false;
    this.fbarBlend         = 0.7;      // blend factor: 1.0 = pure F-bar (unstable), 0 = standard
    this.fbarPasses        = 2;        // smoothing passes; experimental
    this._clearFBarFallback();
    // Allocate the F-bar buffers together on first use.
    this.J_bar  = null;
    this.J_node = null;
    this.V_node = null;

    this.fixedNodes = new Set();
    this._fixedMask = null;   // dense mirror of fixedNodes, built by setFixedNodes()
    this.gasCircuits = new Map();
    this.lastForceAssemblyTimeS = null;
    this.lastForceAssemblyLoadTimeS = null;
    this.shellLoads = []; // [{ shellId, triIndices, targetPressure, currentPressure }]

    // Self-contact is opt-in. Attach the shell geometry with attachContact()
    // and toggle the penalty-spring calculation at runtime with useContact.
    this.contact      = null;
    this.useContact   = false;

    this.time = 0;
    this.totalSteps = 0;
    this.dampingCoef = 50.0;
    this.fmax = 0;
    this.kineticEnergy = 0;

    this.rampSteps = 1000;
    this.rampedSteps = 0;
    this.simTime = 0;       // total simulation time (seconds), advances by dt each step
    this._instabWinStart  = -1;   // dynamic-instability detector window (see step())
    this._instabHitsStart = 0;

    this.keHistory = new Array(20).fill(0);
    this.keHistoryIdx = 0;
    // Rolling history of max displacement-from-rest, used for a robust
    // RELATIVE convergence test (displacement has stopped changing). This
    // is far more reliable than an absolute kinetic-energy threshold,
    // which doesn't transfer across mesh sizes / mass scales / pressures.
    this.uMax = this._initialPositions ? this._maxDisplacement() : 0;
    this.uHistory = new Array(20).fill(0);
    this.uHistoryIdx = 0;
    this.converged = false;

    // ── Stepwise characterisation schedule ─────────────────────
    // When this array is non-empty, the solver runs in "stepwise" mode:
    // ramp to schedule[0], converge, record sample, ramp to schedule[1],
    // converge, record, ..., and only set `converged=true` on the FINAL
    // entry. The editor reads `_scheduleAdvanced` flag to know when a
    // plateau has just converged so it can record an equilibrium sample.
    //
    // Empty schedule = single pressure control (ramp to targetPressure
    // then hold).
    this.forceTolerance = opts.forceTolerance ?? 1e-3;
    this.kineticTolerance = opts.kineticTolerance ?? 1e-5;
    this.motionTolerance = opts.motionTolerance ?? 1e-6;
    this.convergenceHoldSteps = opts.convergenceHoldSteps ?? 30;
    for (const tolerance of [this.forceTolerance, this.kineticTolerance, this.motionTolerance]) {
      if (!Number.isFinite(tolerance) || tolerance <= 0) throw new Error('Equilibrium tolerances must be finite and positive.');
    }
    if (!Number.isSafeInteger(this.convergenceHoldSteps) || this.convergenceHoldSteps < 1) {
      throw new Error('Equilibrium hold count must be a positive integer.');
    }
    this.materialStability = null;
    this.worstComponent = null;
    this._equilibriumCount = 0;
    this.relativeResidual = Infinity;
    this.relativeKinetic = Infinity;
    this.relativeMotion = Infinity;
    this.absoluteResidualN = Infinity;
    this.unloadedRoundoffN = 0;
    this.strainEnergy = 0;
    this._internalForce = new Float64Array(N * 3);
    this._externalForce = new Float64Array(N * 3);
    this.nodalLoads = new Float64Array(N * 3);
    this._currentNodalLoads = new Float64Array(N * 3);
    this._nodalRampStart = new Float64Array(N * 3);
    this._nodalRampedSteps = 0;
    this.reactions = new Float64Array(N * 3);
    this._dofMask = new Uint8Array(N * 3);
    this._dofValues = new Float64Array(N * 3);
    this.characteristicLength = Math.max(mesh.voxelSize || 0,
      Math.cbrt(this.V0.reduce((sum, v) => sum + v, 0)), 1e-12);
    this._pressureSchedule    = [];   // Array<number> Pa, monotonic
    this._scheduleIdx         = -1;
    this._scheduleAdvanced    = false; // editor reads + clears each tick
  }

  // Include fixed and prescribed coordinates. A preloaded case has a
  // reference distinct from its initial shape, including at step zero.
  _maxDisplacement() {
    const {x, X0} = this;
    let square = 0;
    for (let j = 0; j < x.length; j += 3) {
      const dx = x[j]-X0[j], dy = x[j+1]-X0[j+1], dz = x[j+2]-X0[j+2];
      square = Math.max(square, dx*dx + dy*dy + dz*dz);
    }
    return Math.sqrt(square);
  }

  // Reference data of the hexahedra: shape-function gradients and weights at
  // the eight Gauss points, element volumes and lumped masses.
  _initHex() {
    const mesh = this.mesh, hexes = mesh.hexes, X = this.X0;
    const H = this.H = hexes.length / 8;
    this.hexG = new Float64Array(H * 192);
    this.hexW = new Float64Array(H * 8);
    this.hexV = new Float64Array(H);
    this.hexL = new Float64Array(H);
    this.hexTheta = new Float64Array(H).fill(1);
    this.hexMaterial = new Uint8Array(H);
    for (let q = 0; q < H; q++) this.hexMaterial[q] = this.tetMaterial[6*q];
    this._hx = new Float64Array(24); this._hF = new Float64Array(72);
    this._hC = new Float64Array(72); this._hJ = new Float64Array(8);
    let Lmin = Infinity;
    for (let q = 0; q < H; q++) {
      let V = 0, Lq = Infinity;
      for (let p = 0; p < 8; p++) {
        let j00=0,j01=0,j02=0,j10=0,j11=0,j12=0,j20=0,j21=0,j22=0;
        for (let a = 0; a < 8; a++) {
          const n = 3 * hexes[8*q + a], d = 24*p + 3*a;
          const r = 3*hexes[8*q], x = X[n]-X[r], y = X[n+1]-X[r+1], z = X[n+2]-X[r+2];
          j00 += x*HEX_DN[d]; j01 += x*HEX_DN[d+1]; j02 += x*HEX_DN[d+2];
          j10 += y*HEX_DN[d]; j11 += y*HEX_DN[d+1]; j12 += y*HEX_DN[d+2];
          j20 += z*HEX_DN[d]; j21 += z*HEX_DN[d+1]; j22 += z*HEX_DN[d+2];
        }
        const c00 = j11*j22 - j12*j21, c01 = j12*j20 - j10*j22, c02 = j10*j21 - j11*j20;
        const det = j00*c00 + j01*c01 + j02*c02;
        if (!(det > 0) || !Number.isFinite(det)) {
          throw new Error('A hexahedron has a non-positive reference Jacobian; remesh the part.');
        }
        // inverse of dX/dxi: inv[k][J] = dxi_k/dX_J
        const i00 = c00/det, i01 = (j02*j21 - j01*j22)/det, i02 = (j01*j12 - j02*j11)/det;
        const i10 = c01/det, i11 = (j00*j22 - j02*j20)/det, i12 = (j02*j10 - j00*j12)/det;
        const i20 = c02/det, i21 = (j01*j20 - j00*j21)/det, i22 = (j00*j11 - j01*j10)/det;
        const g = 24 * (8*q + p);
        for (let a = 0; a < 8; a++) {
          const d = 24*p + 3*a, d0 = HEX_DN[d], d1 = HEX_DN[d+1], d2 = HEX_DN[d+2];
          const gx = d0*i00 + d1*i10 + d2*i20, gy = d0*i01 + d1*i11 + d2*i21, gz = d0*i02 + d1*i12 + d2*i22;
          this.hexG[g + 3*a] = gx; this.hexG[g + 3*a + 1] = gy; this.hexG[g + 3*a + 2] = gz;
          const norm = Math.hypot(gx, gy, gz);
          if (norm > 0) Lq = Math.min(Lq, 1 / norm);
        }
        this.hexW[8*q + p] = det;
        V += det;
      }
      this.hexV[q] = V; this.hexL[q] = Lq;
      for (let t = 6*q; t < 6*q + 6; t++) this.V0[t] = V / 6;
      Lmin = Math.min(Lmin, Lq);
    }
    this._hexLmin = Number.isFinite(Lmin) ? Lmin : 1e-3;
  }

  // Both initial assignment and later material edits must update inertia
  // and physical weight with the same quadrature and density.
  _rebuildMass() {
    const {mass, realMass, massScale, materials, mesh} = this;
    mass.fill(0);
    realMass.fill(0);
    if (this.elementType === 'hex') {
      for (let q = 0; q < this.H; q++) {
        const rho = materials[this.hexMaterial[q]].density;
        for (let p = 0; p < 8; p++) {
          const w = this.hexW[8*q + p];
          for (let a = 0; a < 8; a++) {
            const n = mesh.hexes[8*q + a], share = w * HEX_N[8*p + a];
            mass[n] += rho * massScale * share;
            realMass[n] += rho * share;
          }
        }
      }
    } else {
      for (let t = 0; t < this.T; t++) {
        const rho = materials[this.tetMaterial[t]].density;
        const sim = rho * massScale * this.V0[t] / 4;
        const real = rho * this.V0[t] / 4;
        for (let a = 0; a < 4; a++) {
          const n = mesh.tets[4*t + a];
          mass[n] += sim;
          realMass[n] += real;
        }
      }
    }
    if (!mass.every(Number.isFinite) || !realMass.every(Number.isFinite)) {
      throw new Error('Non-finite nodal mass. Check material density, length units and mass scaling.');
    }
  }

  // Store the Gauss-point extrema and mean volume ratio in the six
  // display slots. After explicit integration this pass needs no stresses.
  _sampleHexGeometry(q, geometryOnly) {
    const {x, hexG:G, hexW:W, hexV:V, J:Jout, _hx:xe, _hF:Fs, _hC:C, _hJ:Js} = this;
    const hexes = this.mesh.hexes, q8 = 8*q;
    for (let a = 0; a < 8; a++) {
      const n = 3 * hexes[q8 + a];
      xe[3*a] = x[n]; xe[3*a+1] = x[n+1]; xe[3*a+2] = x[n+2];
    }
    let v = 0, bad = false, jLo = Infinity, jHi = -Infinity;
    for (let p = 0; p < 8; p++) {
      const g = 24 * (q8 + p);
      let F00=0,F01=0,F02=0,F10=0,F11=0,F12=0,F20=0,F21=0,F22=0;
      for (let a = 0; a < 8; a++) {
        const gx = G[g + 3*a], gy = G[g + 3*a + 1], gz = G[g + 3*a + 2];
        const xa = xe[3*a]-xe[0], ya = xe[3*a+1]-xe[1], za = xe[3*a+2]-xe[2];
        F00 += xa*gx; F01 += xa*gy; F02 += xa*gz;
        F10 += ya*gx; F11 += ya*gy; F12 += ya*gz;
        F20 += za*gx; F21 += za*gy; F22 += za*gz;
      }
      const c00 = F11*F22 - F12*F21, c01 = F12*F20 - F10*F22, c02 = F10*F21 - F11*F20;
      const J = F00*c00 + F01*c01 + F02*c02;
      if (!(J > 1e-10) || !Number.isFinite(J)) bad = true;
      if (!geometryOnly) {
        const o = 9*p;
        Fs[o] = F00; Fs[o+1] = F01; Fs[o+2] = F02; Fs[o+3] = F10; Fs[o+4] = F11; Fs[o+5] = F12; Fs[o+6] = F20; Fs[o+7] = F21; Fs[o+8] = F22;
        C[o] = c00; C[o+1] = c01; C[o+2] = c02;
        C[o+3] = F02*F21 - F01*F22; C[o+4] = F00*F22 - F02*F20; C[o+5] = F01*F20 - F00*F21;
        C[o+6] = F01*F12 - F02*F11; C[o+7] = F02*F10 - F00*F12; C[o+8] = F00*F11 - F01*F10;
        Js[p] = J;
      }
      v += W[q8 + p] * J;
      if (J < jLo) jLo = J;
      if (J > jHi) jHi = J;
    }
    const th = v / V[q];
    const t0 = 6*q;
    Jout[t0] = jLo; Jout[t0+1] = jHi;
    Jout[t0+2] = Jout[t0+3] = Jout[t0+4] = Jout[t0+5] = th;
    this.hexTheta[q] = th;
    return !bad && th > 1e-10 && Number.isFinite(th) && validHexGeometry(xe, this._hexReference[q]);
  }

  // Internal forces of the Q1/P0 hexahedra at this.x. The strain energy is
  //   sum_gp w W_iso(F_gp) + V U(theta),  theta = (sum_gp w det F_gp) / V,
  // and the nodal forces are its exact gradient. The material routine returns
  // P for the local volume ratio; its volumetric part is replaced by the
  // element pressure p = dU/dtheta acting through cof F.
  _assembleHexForces(screen) {
    const H = this.H, hexes = this.mesh.hexes, G = this.hexG, W = this.hexW, V = this.hexV;
    const f = this.f, mats = this._staticTrial?.materials ?? this.materials, hm = this.hexMaterial;
    const Fs = this._hF, C = this._hC, Js = this._hJ, F = this._scratchF;
    const VM = this.vonMises, theta = this.hexTheta;
    let energy = 0, invalid = 0;
    for (let q = 0; q < H; q++) {
      const q8 = 8*q;
      if (!this._sampleHexGeometry(q,false)) { invalid++; continue; }
      const th = theta[q];
      const mat = mats[hm[q]], K = mat.bulk, lt = Math.log(th);
      const pbar = K * lt / th;
      let vmSum = 0, bad = false;
      for (let p = 0; p < 8; p++) {
        const o = 9*p;
        F[0] = Fs[o]; F[1] = Fs[o+1]; F[2] = Fs[o+2]; F[3] = Fs[o+3]; F[4] = Fs[o+4]; F[5] = Fs[o+5]; F[6] = Fs[o+6]; F[7] = Fs[o+7]; F[8] = Fs[o+8];
        const r = mat.stressFromF(F);
        if (r.invalid) { bad = true; break; }
        screen.sample(hm[q], r, q, p);
        const J = Js[p], lj = Math.log(J), w = W[q8 + p];
        const dp = pbar - (r.localPressure ?? K * lj / J);
        const P = r.P;
        const P00 = P[0] + dp*C[o],   P01 = P[1] + dp*C[o+1], P02 = P[2] + dp*C[o+2];
        const P10 = P[3] + dp*C[o+3], P11 = P[4] + dp*C[o+4], P12 = P[5] + dp*C[o+5];
        const P20 = P[6] + dp*C[o+6], P21 = P[7] + dp*C[o+7], P22 = P[8] + dp*C[o+8];
        energy += w * (r.strainEnergy - (r.localVolumetricEnergy ?? 0.5 * K * lj * lj));
        vmSum += r.vonMises;
        const g = 24 * (q8 + p);
        for (let a = 0; a < 8; a++) {
          const gx = G[g + 3*a], gy = G[g + 3*a + 1], gz = G[g + 3*a + 2];
          const n = 3 * hexes[q8 + a];
          f[n]   -= w * (P00*gx + P01*gy + P02*gz);
          f[n+1] -= w * (P10*gx + P11*gy + P12*gz);
          f[n+2] -= w * (P20*gx + P21*gy + P22*gz);
        }
      }
      if (bad) { this._stressInvalid = true; invalid++; continue; }
      energy += V[q] * 0.5 * K * lt * lt;
      const t0 = 6*q, vm = vmSum / 8;
      VM[t0] = vm; VM[t0+1] = vm; VM[t0+2] = vm; VM[t0+3] = vm; VM[t0+4] = vm; VM[t0+5] = vm;
      if (!Number.isFinite(VM[t0])) { this._stressInvalid = true; invalid++; }
    }
    this.strainEnergy = energy;
    this.invalidElementCount = invalid;
  }

  // Gradient of one hexahedron's strain energy with respect to its 24 nodal
  // coordinates `xe` (the same expressions as _assembleHexForces, for one
  // element and without side effects on the reported fields). Returns false
  // for an inverted or otherwise invalid state. Used by the static solver to
  // difference an element tangent.
  _hexElementGradient(q, xe, out, pressure = null, unitOut = null) {
    if (!validHexGeometry(xe, this._hexReference[q])) return false;
    const G = this.hexG, W = this.hexW, Fs = this._hF, C = this._hC, Js = this._hJ, F = this._scratchF, q8 = 8*q;
    let v = 0;
    for (let p = 0; p < 8; p++) {
      const g = 24 * (q8 + p);
      let F00=0,F01=0,F02=0,F10=0,F11=0,F12=0,F20=0,F21=0,F22=0;
      for (let a = 0; a < 8; a++) {
        const gx = G[g + 3*a], gy = G[g + 3*a + 1], gz = G[g + 3*a + 2];
        const xa = xe[3*a]-xe[0], ya = xe[3*a+1]-xe[1], za = xe[3*a+2]-xe[2];
        F00 += xa*gx; F01 += xa*gy; F02 += xa*gz;
        F10 += ya*gx; F11 += ya*gy; F12 += ya*gz;
        F20 += za*gx; F21 += za*gy; F22 += za*gz;
      }
      const c00 = F11*F22 - F12*F21, c01 = F12*F20 - F10*F22, c02 = F10*F21 - F11*F20;
      const J = F00*c00 + F01*c01 + F02*c02;
      if (!(J > 1e-10) || !Number.isFinite(J)) return false;
      const o = 9*p;
      Fs[o] = F00; Fs[o+1] = F01; Fs[o+2] = F02; Fs[o+3] = F10; Fs[o+4] = F11; Fs[o+5] = F12; Fs[o+6] = F20; Fs[o+7] = F21; Fs[o+8] = F22;
      C[o] = c00; C[o+1] = c01; C[o+2] = c02;
      C[o+3] = F02*F21 - F01*F22; C[o+4] = F00*F22 - F02*F20; C[o+5] = F01*F20 - F00*F21;
      C[o+6] = F01*F12 - F02*F11; C[o+7] = F02*F10 - F00*F12; C[o+8] = F00*F11 - F01*F10;
      Js[p] = J; v += W[q8 + p] * J;
    }
    const th = v / this.hexV[q];
    if (!(th > 1e-10)) return false;
    // `pressure` replaces the element pressure dU/dtheta: with 0 the result is
    // the gradient of the isochoric energy alone, and the difference between 1
    // and 0 is the gradient of the element volume V theta.
    const mat = (this._staticTrial?.materials ?? this.materials)[this.hexMaterial[q]], K = mat.bulk, pbar = pressure === null ? K * Math.log(th) / th : pressure;
    this._elementTheta = th;
    out.fill(0);
    if (unitOut) unitOut.fill(0);
    for (let p = 0; p < 8; p++) {
      const o = 9*p;
      F[0] = Fs[o]; F[1] = Fs[o+1]; F[2] = Fs[o+2]; F[3] = Fs[o+3]; F[4] = Fs[o+4]; F[5] = Fs[o+5]; F[6] = Fs[o+6]; F[7] = Fs[o+7]; F[8] = Fs[o+8];
      const r = mat.stressFromF(F);
      if (r.invalid) return false;
      const J = Js[p], w = W[q8 + p], local = r.localPressure ?? K * Math.log(J) / J;
      const g = 24 * (q8 + p);
      accumulateHexGradient(out, r.P, pbar-local, C, o, w, G, g);
      if (unitOut) accumulateHexGradient(unitOut, r.P, 1-local, C, o, w, G, g);
    }
    return true;
  }

  // The same for one linear tetrahedron (12 coordinates), without F-bar.
  _tetElementGradient(t, xe, out, pressure = null) {
    const Xi = this.X_inv, F = this._scratchF, o = 9*t;
    const a0 = xe[3]-xe[0], b0 = xe[6]-xe[0], c0 = xe[9]-xe[0];
    const a1 = xe[4]-xe[1], b1 = xe[7]-xe[1], c1 = xe[10]-xe[1];
    const a2 = xe[5]-xe[2], b2 = xe[8]-xe[2], c2 = xe[11]-xe[2];
    if (!(tetJacobian(a0,a1,a2,b0,b1,b2,c0,c1,c2,this._inverseReferenceDet[t]) > 1e-10)) return false;
    F[0] = a0*Xi[o] + b0*Xi[o+3] + c0*Xi[o+6]; F[1] = a0*Xi[o+1] + b0*Xi[o+4] + c0*Xi[o+7]; F[2] = a0*Xi[o+2] + b0*Xi[o+5] + c0*Xi[o+8];
    F[3] = a1*Xi[o] + b1*Xi[o+3] + c1*Xi[o+6]; F[4] = a1*Xi[o+1] + b1*Xi[o+4] + c1*Xi[o+7]; F[5] = a1*Xi[o+2] + b1*Xi[o+5] + c1*Xi[o+8];
    F[6] = a2*Xi[o] + b2*Xi[o+3] + c2*Xi[o+6]; F[7] = a2*Xi[o+1] + b2*Xi[o+4] + c2*Xi[o+7]; F[8] = a2*Xi[o+2] + b2*Xi[o+5] + c2*Xi[o+8];
    const mat = (this._staticTrial?.materials ?? this.materials)[this.tetMaterial[t]];
    const r = mat.stressFromF(F);
    if (r.invalid) return false;
    const P = r.P, v0 = this.V0[t], dN = this.dN, d = 12*t;
    this._elementTheta = r.J;
    if (pressure !== null) {
      // replace the volumetric stress K ln J / J by the given pressure, acting through cof F
      const dp = pressure - (r.localPressure ?? mat.bulk * Math.log(r.J) / r.J);
      const f0=F[0],f1=F[1],f2=F[2],f3=F[3],f4=F[4],f5=F[5],f6=F[6],f7=F[7],f8=F[8];
      P[0] += dp*(f4*f8 - f5*f7); P[1] += dp*(f5*f6 - f3*f8); P[2] += dp*(f3*f7 - f4*f6);
      P[3] += dp*(f2*f7 - f1*f8); P[4] += dp*(f0*f8 - f2*f6); P[5] += dp*(f1*f6 - f0*f7);
      P[6] += dp*(f1*f5 - f2*f4); P[7] += dp*(f2*f3 - f0*f5); P[8] += dp*(f0*f4 - f1*f3);
    }
    for (let a = 0; a < 4; a++) {
      const g0 = dN[d + 3*a], g1 = dN[d + 3*a + 1], g2 = dN[d + 3*a + 2];
      out[3*a]   = v0 * (P[0]*g0 + P[1]*g1 + P[2]*g2);
      out[3*a+1] = v0 * (P[3]*g0 + P[4]*g1 + P[5]*g2);
      out[3*a+2] = v0 * (P[6]*g0 + P[7]*g1 + P[8]*g2);
    }
    return true;
  }

  /**
   * Static equilibrium by energy minimisation (see static-solver.js) at the
   * current load targets, in place of dynamic relaxation. Returns the solve
   * record; `converged` is set from the force balance at the returned state.
   * Throws when the case uses a feature the static path does not cover.
   */
  solveStatic(opts = {}) {
    this._stopStaticForEdit();
    const stat = this._static ?? (this._static = new StaticSolver(this));
    this._advancingStatic = true;
    try { return stat.solve(opts); }
    finally { this._advancingStatic = false; this._cancelRequested = false; }
  }

  /** Null when solveStatic covers this case, otherwise the reason it does not. */
  staticUnsupportedReason() {
    return (this._static ?? (this._static = new StaticSolver(this))).unsupportedReason();
  }

  /**
   * Begin a static solve that the interface advances in short slices with
   * advanceStatic(); reset() and any edit that invalidates the equilibrium
   * cancel it.
   */
  beginStatic(opts = {}) {
    this._stopStaticForEdit();
    const stat = this._static ?? (this._static = new StaticSolver(this));
    const reason = stat.unsupportedReason();
    if (reason) throw new Error('Static solve unavailable: ' + reason + '.');
    this._staticRun = stat.scheduleSteps({sliceMs: 60, ...opts});
  }

  get staticActive() { return !!this._staticRun; }

  /**
   * Advance a static solve for about `budgetMs`. Returns {done:false, record}
   * with the latest progress record (the call returns early at a load level
   * or an accepted plateau so that the caller can redraw or take a sample),
   * or {done:true, result} when the solve has ended.
   */
  advanceStatic(budgetMs = 60) {
    if (this._advancingStatic) throw new Error('A static solve is already advancing.');
    if (!this._staticRun) return {done: true, result: this.staticSolve ?? null};
    const t0 = performance.now();
    let record = null;
    for (;;) {
      let r;
      try {
        this._advancingStatic = true;
        r = this._staticRun.next();
      } catch (error) {
        this._staticRun = null; // .next() already unwound the generator
        throw error;
      } finally { this._advancingStatic = false; }
      if (this._cancelRequested) {
        this.cancelStatic();
        return {done:true, result:null};
      }
      if (r.done) { this._staticRun = null; return {done: true, result: r.value}; }
      record = r.value;
      if (record.phase === 'level' || record.phase === 'plateau' || record.phase === 'restart' || performance.now() - t0 >= budgetMs) return {done: false, record};
    }
  }

  cancelStatic() {
    // A progress callback can ask to stop, but cannot call return() on
    // the running generator. Honour that request at its next yield.
    if (this._advancingStatic) {
      if (!this._staticRun) throw new Error('Use a sliced static solve for callback cancellation.');
      this._cancelRequested = true;
      return;
    }
    this._cancelRequested = false;
    if (!this._staticRun) return;
    const run = this._staticRun;
    this._staticRun = null;
    run.return();                       // runs the solve's clean-up: true bulk moduli, contact switch
  }

  _stopStaticForEdit() {
    if (this._advancingStatic) throw new Error('Cancel the static solve before editing it in a progress callback.');
    this.cancelStatic();
  }

  // Invalidate a settled result after a load, constraint, or solver-mode edit.
  // Preserve the deformation, running source clocks, and independent load ramps.
  invalidateEquilibrium() {
    this._stopStaticForEdit();
    this.staticSolve = null;
    this._acceptedPlateauStep = null;
    this._scheduleAdvanced = false;
    this.converged = false;
    this._equilibriumCount = 0;
    this._instabWinStart = -1;
  }

  _fail(reason) {
    this._collapseDetected = true;
    this._collapseReason = reason;
    this._collapseStep = this.totalSteps;
    // A rejected static line-search trial is handled by the static solver.
    // Do not re-enter its generator or declare a terminal dynamic failure.
    if (!this._staticEvaluating) this.invalidateEquilibrium();
  }

  setFixedNodes(nodes) {
    const next = new Set(nodes);
    validateIndices(next, this.N, 'fixed node');
    if (this._fixedMask && next.size === this.fixedNodes.size
        && Array.from(next).every(n => this.fixedNodes.has(n))) return;
    this.invalidateEquilibrium();
    this.fixedNodes = next;
    // Dense mask mirror for the hot loop: a typed-array index is far cheaper
    // than Set.has() executed once per node per step. Semantically identical.
    this._fixedMask = new Uint8Array(this.N);
    for (const n of this.fixedNodes) this._fixedMask[n] = 1;
  }

  // Values are prescribed displacements relative to X0, in metres.
  // These constraints supplement fully fixed nodes and can block only the
  // actuator axis while allowing transverse contraction at the output face.
  setDofConstraints(constraints = []) {
    const mask = new Uint8Array(this.N * 3);
    const values = new Float64Array(this.N * 3);
    for (const {node, axis, value = 0} of constraints) {
      if (!Number.isInteger(node) || node < 0 || node >= this.N
          || !Number.isInteger(axis) || axis < 0 || axis > 2 || !Number.isFinite(value)) {
        throw new Error('Invalid displacement constraint.');
      }
      const j = 3 * node + axis;
      if (mask[j] && values[j] !== value) throw new Error('Conflicting displacement constraints.');
      mask[j] = 1;
      values[j] = value;
    }
    if (mask.every((v,j) => v === this._dofMask[j] && values[j] === this._dofValues[j])) return;
    this.invalidateEquilibrium();
    this._dofMask.set(mask);
    this._dofValues.set(values);
    for (let j = 0; j < mask.length; j++) if (mask[j]) {
      this.x[j] = this.X0[j] + values[j];
      this.v[j] = 0;
    }
    this.uMax = this._maxDisplacement();
  }

  setNodalLoads(loads = []) {
    const next = new Float64Array(this.N * 3);
    for (const {node, force} of loads) {
      if (!Number.isInteger(node) || node < 0 || node >= this.N
          || !force || force.length !== 3 || !Array.from(force).every(Number.isFinite)) {
        throw new Error('Invalid nodal load.');
      }
      for (let d = 0; d < 3; d++) next[node * 3 + d] += force[d];
    }
    if (!next.every(Number.isFinite)) throw new Error('Nodal load sum must be finite.');
    if (next.every((v,j) => v === this.nodalLoads[j])) return;
    this.invalidateEquilibrium();
    this._nodalRampStart.set(this._currentNodalLoads);
    this.nodalLoads.set(next);
    this._nodalRampedSteps = 0;
    this.rampedSteps = 0;
  }

  getReactionForce(nodes = this.fixedNodes) {
    const result = [0, 0, 0];
    for (const n of nodes) for (let d = 0; d < 3; d++) result[d] += this.reactions[n * 3 + d];
    return result;
  }

  // Reassign a region. Validate before writing Uint8 values, otherwise
  // material 256 silently wraps to zero. H8 assignments are whole cells.
  setTetMaterialMask(tetIndices, materialIdx) {
    validateIndices([materialIdx], this.materials.length, 'material');
    const next = new Uint8Array(this.T);
    for (const t of tetIndices) {
      if (!Number.isInteger(t) || t < 0 || t >= this.T) throw new Error('Invalid tetrahedron index.');
      next[t] = materialIdx;
    }
    if (this.elementType === 'hex') validateHexMaterials(next);
    if (next.every((v,t) => v === this.tetMaterial[t])) return;
    this.invalidateEquilibrium();
    if (this.contact?.penaltyInfo.mode === 'auto') {
      this.contact.configurePenalty({mode:'auto', materials:this.materials, tetMaterials:next, factor:this.contact.penaltyInfo.factor});
    }
    this.tetMaterial.set(next);
    if (this.elementType === 'hex') for (let q = 0; q < this.H; q++) this.hexMaterial[q] = next[6*q];
    this._rebuildMass();
    this._roundoffByNode = null;
    delete this._caseStableDt;
  }

  // One isothermal inventory supplies one complete closed cavity or a
  // connected group. Replacing a group is transactional and references the
  // undeformed gas volume. Histories are indexed by the solver load clock.
  setGasCircuit(id, members, options = {}) {
    this._gasShells ??= detectShells(this.mesh);
    const circuit = new GasCircuit(id,this.mesh,members,this._gasShells,options);
    const taken = new Set(circuit.members.flatMap(m=>Array.from(m.triIndices)));
    const memberIds = new Set(circuit.meta.shellIds);
    for (const load of this.shellLoads) {
      if (load.gasCircuitId === id) continue;
      if (memberIds.has(load.shellId) || load.triIndices.some(t=>taken.has(t))) {
        throw new Error('Remove the existing pressure or gas assignment before assigning this cavity.');
      }
    }
    this._stopStaticForEdit();
    const state=circuit.evaluate(this.x,this.simTime);
    this.setPressureSchedule([]);
    this.shellLoads=this.shellLoads.filter(l=>l.gasCircuitId!==id);
    this.gasCircuits.set(id,circuit);
    for (const member of circuit.members) {
      this.shellLoads.push({shellId:member.shellId,triIndices:member.triIndices,gasCircuitId:id,
        source:circuit,targetPressure:null,currentPressure:state.pressurePa,rampedSteps:0});
    }
    this.rampedSteps=0;
    this.invalidateEquilibrium();
    return circuit;
  }

  removeGasCircuit(id) {
    if (!this.gasCircuits.delete(id)) return;
    this.setPressureSchedule([]);
    this.shellLoads=this.shellLoads.filter(l=>l.gasCircuitId!==id);
    this.rampedSteps=0;
    this.invalidateEquilibrium();
  }

  getGasCircuitDefinitions() {
    return Array.from(this.gasCircuits.values(),c=>{
      const {kind,id,shellIds,initialInventoryBasis,...options}=structuredClone(c.meta);
      if(initialInventoryBasis==='ambient-at-reference-volume') delete options.initialMoles;
      return {id,shellIds,options};
    });
  }

  getGasCircuitStates() {
    return Array.from(this.gasCircuits.values(),c=>{
      try { return c.evaluate(this.x,this.simTime); }
      catch (error) { return {id:c.id,shellIds:[...c.meta.shellIds],timeS:this.simTime,
        phase:'current-geometry',valid:false,pressurePa:null,absolutePressurePa:null,error:error.message,settled:false}; }
    });
  }

  gasTimeStepLimit() {
    let omega2=0;
    for (const c of this.gasCircuits.values()) {
      try {
        const state=c.evaluate(this.x,this.simTime,true);
        omega2+=c.frequencySquared(state,this.mass,this._fixedMask,this._dofMask,true);
      } catch (error) {
        // A GUI or batch caller may query dt before step() sees the new
        // geometry. Mark the same terminal failure that force assembly would.
        this._fail('Gas circuit '+c.id+': '+error.message);
        return Infinity;
      }
    }
    return omega2 > 0 ? 0.2/Math.sqrt(omega2) : Infinity;
  }

  /**
   * Set pressure on a shell. Replaces existing load with the same shellId.
   * Two ways to call:
   *   setShellPressure(id, tris, pressureNumber)
   *     → constant target pressure ramped over `rampSteps`.
   *   setShellPressure(id, tris, pressureSource)
   *     → arbitrary time-dependent source. Source must expose
   *       pressure(t) where t is simulation time in seconds.
   *       The source's own dynamics replace the linear ramp.
   *
   * Positive pressure pushes elastomer in -normal direction:
   *   - on outer surface => compresses inward
   *   - on cavity surface => inflates the cavity
   */
  setShellPressure(shellId, triIndices, pressureOrSource) {
    const existing = this.shellLoads.find(l => l.shellId === shellId);
    if (existing?.gasCircuitId !== undefined) throw new Error('Remove the gas circuit before editing a member cavity pressure.');
    if (pressureOrSource == null) {
      if (existing) {
        this.invalidateEquilibrium();
        this.setPressureSchedule([]);
        this.shellLoads = this.shellLoads.filter(l => l !== existing);
        this.rampedSteps = 0;
      }
      return;
    }
    const isSource = typeof pressureOrSource === 'object'
                     && typeof pressureOrSource.pressure === 'function';
    if (!isSource && !Number.isFinite(pressureOrSource)) {
      throw new Error('Pressure must be a finite number or a pressure source.');
    }
    if (!triIndices || !Number.isSafeInteger(triIndices.length) || triIndices.length < 0
        || !Array.from(triIndices).every(t =>
      Number.isInteger(t) && t >= 0 && t < (this.mesh.surface?.length ?? 0) / 3)) {
      throw new Error('Invalid pressure surface triangle index.');
    }
    validatePressureSelection(this.mesh.surface,triIndices);
    if (this.gasCircuits.size > 0) {
      const requested=new Set(triIndices);
      for (const c of this.gasCircuits.values()) if (c.members.some(m=>m.triIndices.some(t=>requested.has(t)))) {
        throw new Error('A pressure surface overlaps a gas circuit.');
      }
    }
    const sameTris = existing && existing.triIndices.length === triIndices.length
      && existing.triIndices.every((t,i) => t === triIndices[i]);
    // During a schedule a manual target can equal today's plateau but
    // differ from the requested final load. Keep that edit meaningful.
    const unchangedTarget = !this._pressureSchedule.length ||
      this._origTargetPressures[this.shellLoads.indexOf(existing)] === pressureOrSource;
    if (sameTris && ((!isSource && !existing.source && existing.targetPressure === pressureOrSource && unchangedTarget)
      || (isSource && existing.source === pressureOrSource))) return;
    // A manual load edit invalidates the pressure ratios captured when a
    // schedule was installed. The editor can install a new schedule after
    // committing all edited targets.
    this.invalidateEquilibrium();
    this.setPressureSchedule([]);
    const previous = existing?.currentPressure ?? 0;
    this.shellLoads = this.shellLoads.filter(l => l !== existing);
    if (triIndices.length === 0) return;
    this.shellLoads.push({
      shellId,
      triIndices: new Uint32Array(triIndices),
      source: isSource ? pressureOrSource : null,
      targetPressure: isSource ? null : pressureOrSource,
      currentPressure: previous,
      rampStartPressure: previous,
      rampedSteps: 0,
    });
    this.rampedSteps = 0;
    // A constant-pressure edit must not restart any biological source clock.
    const hasOtherActiveSource = this.shellLoads.some(
      L => L.shellId !== shellId && L.source != null
    );
    if (isSource && !hasOtherActiveSource) this.simTime = 0;
  }

  setRampSteps(n) {
    if (!Number.isFinite(n) || n < 1) throw new Error('Ramp steps must be finite and positive.');
    const next = Math.round(n), old = this.rampSteps;
    if (!Number.isSafeInteger(next)) throw new Error('Ramp steps exceed the supported integer range.');
    if (next === old) return;
    // Preserve the attained fraction of each independent ramp. Once a
    // ramp is complete, keep the elapsed hold time too.
    const retime = elapsed => elapsed >= old ? next + (elapsed - old) : next * (elapsed / old);
    for (const load of this.shellLoads) if (!load.source) load.rampedSteps = retime(load.rampedSteps);
    this._nodalRampedSteps = retime(this._nodalRampedSteps);
    this.rampedSteps = retime(this.rampedSteps);
    this.rampSteps = next;
  }

  /**
   * Install a stepwise pressure schedule for characterisation runs.
   * `pressuresPa` is an array of pressures in Pascals, monotonically
   * increasing. The solver will ramp to each in turn, converge to
   * equilibrium, mark a sample point, and advance to the next. Final
   * convergence (the `converged` flag) fires only after the LAST
   * pressure has settled.
   *
   * Each shell currently loaded with a non-source pressure gets its
   * targetPressure rescaled so that the schedule values represent the
   * largest absolute constant pressure. Each shell retains its sign
   * and its original proportion of that maximum.
   *
   * Call with an empty array to clear the schedule and return to
   * single-target behavior.
   */
  setPressureSchedule(pressuresPa) {
    if (pressuresPa == null || (Array.isArray(pressuresPa) && pressuresPa.length === 0)) {
      if (!this._pressureSchedule.length) return;
      this.invalidateEquilibrium();
      // A plateau is a temporary target. Clearing it must restore the
      // original signed magnitudes, including from a zero-pressure start.
      for (let i = 0; i < this.shellLoads.length; i++) {
        const load = this.shellLoads[i];
        if (load.source || load.targetPressure === this._origTargetPressures[i]) continue;
        load.rampStartPressure = load.currentPressure;
        load.rampedSteps = this.rampedSteps = 0;
        load.targetPressure = this._origTargetPressures[i];
      }
      this._pressureSchedule = [];
      this._origTargetPressures = null;
      this._scheduleIdx = -1;
      this._scheduleAdvanced = false;
      this._acceptedPlateauStep = null;
      return;
    }
    if (!Array.isArray(pressuresPa) || !Array.from(pressuresPa).every((p,i) =>
      Number.isFinite(p) && p >= 0 && (i === 0 || p >= pressuresPa[i-1]))) {
      throw new Error('Pressure schedule must contain finite, non-negative, increasing pressures.');
    }
    // Find the current max target across non-source shells; this becomes
    // the reference that schedule values map onto.
    const originals = this._pressureSchedule.length
      ? this._origTargetPressures : this.shellLoads.map(L => L.targetPressure);
    let maxOrig = 0;
    for (let i=0; i<this.shellLoads.length; i++) {
      if (!this.shellLoads[i].source) maxOrig = Math.max(maxOrig, Math.abs(originals[i]));
    }
    if (!(maxOrig > 0)) throw new Error('A pressure schedule requires a non-zero constant shell target.');
    // Scale each shell's original pressure proportionally to its maximum.
    this.invalidateEquilibrium();
    this._origTargetPressures = originals;
    this._pressureScheduleMax = maxOrig;
    this._pressureSchedule = pressuresPa.slice();
    this._scheduleIdx = 0;
    this._scheduleAdvanced = false;
    // Set initial target to the first plateau
    this._applyScheduleEntry(0);
  }

  _applyScheduleEntry(idx) {
    if (idx >= this._pressureSchedule.length) return;
    this._acceptedPlateauStep = null;
    this._instabWinStart = -1;
    const targetMax = this._pressureSchedule[idx];
    // Normalise first. A subnormal initial target must never produce an infinite multiplier.
    for (let i = 0; i < this.shellLoads.length; i++) {
      const L = this.shellLoads[i];
      if (L.source) continue;
      L.rampStartPressure = L.currentPressure;
      L.rampedSteps = 0;
      L.targetPressure = (this._origTargetPressures[i] / this._pressureScheduleMax) * targetMax;
    }
    // Reset ramp progress so the new plateau ramps in cleanly from
    // wherever we are now. We DON'T reset velocities — the elastomer
    // should ramp smoothly from its current settled shape, not snap
    // back. (The "ramp" in stepwise mode is really a soft transition
    // between converged equilibrium states, not a 0 → P_target ramp.)
    this.rampedSteps = 0;
    this._equilibriumCount = 0;
    this.converged = false;
  }

  // Only the last plateau ends the solve. At each intermediate acceptance,
  // keep index, loads, ramp counts and diagnostic fields together until the
  // next integration step. Editing the setup clears the hold count.
  get acceptedPlateauIndex() {
    return this._scheduleIdx >= 0 && this._acceptedPlateauStep === this.totalSteps
      && this._equilibriumCount >= this.convergenceHoldSteps && !this._collapseDetected
      ? this._scheduleIdx : null;
  }

  estimateDt() {
    // Worst-case (fastest) wave speed across all materials
    let cwMax = 0;
    for (const m of this.materials) {
      const mu = m.waveShearBound ? m.waveShearBound() : m.effectiveShearModulus();
      const K = m.bulk;
      const rho = m.density * this.massScale;
      const cw = Math.sqrt((K + 4*mu/3) / rho);
      if (cw > cwMax) cwMax = cw;
    }
    let Lmin = this.elementType === 'hex' ? this._hexLmin : Infinity;
    const T = this.elementType === 'hex' ? 0 : this.V0.length;
    for (let t = 0; t < T; t++) {
      if (this.V0[t] > 0) {
        // |grad N_i| = 1 / altitude_i. Volume alone misses sliver tets.
        for (let a = 0; a < 4; a++) {
          const j = t * 12 + a * 3;
          const norm = Math.hypot(this.dN[j], this.dN[j+1], this.dN[j+2]);
          if (norm > 0) Lmin = Math.min(Lmin, 1 / norm);
        }
      }
    }
    if (!isFinite(Lmin) || Lmin === 0) Lmin = 1e-3;
    return Math.min(0.2 * Lmin / cwMax, this.contactTimeStepLimit(), this.gasTimeStepLimit());
  }

  // Evaluate the geometry used by this explicit force assembly, regardless
  // of whether the previous state was inspected. Keep a single-pair cap
  // while separated, as before.
  contactTimeStepLimit() {
    if (!this.useContact || !this.contact?.enabled) return Infinity;
    const multiplicity = Math.max(1, this.contact.maxMultiplicityAt(this.x));
    let minMass = Infinity;
    for (const mass of this.mass) if (mass > 0) minMass = Math.min(minMass, mass);
    return 0.2 * Math.sqrt(minMass / (multiplicity * this.contact.stiffness));
  }

  // Construct the self-contact module given the list of shells from
  // findSurfaceShells(). Called once after meshing, before solving.
  // Passing null detaches contact entirely (e.g. when shells haven't
  // been detected yet).
  attachContact(shells, opts = {}) {
    // Contact needs surfaces of at least two separate bodies. On one connected
    // body every pair of shells is separated by solid material.
    const nodeBody = this._components?.index ?? null;
    if (!shells || shells.length < 2 || !nodeBody) {
      if (this.contact) this.invalidateEquilibrium();
      this.contact = null;
      this.useContact = false;
      return;
    }
    const contact = new SelfContact(this.mesh, shells, {...opts, nodeBody});
    this.invalidateEquilibrium();
    this.contact = contact;
    // Enable by default once attached; the user can toggle useContact.
    // This is proximity contact between distinct shells, not general
    // non-penetration or same-shell fold contact.
    this.useContact = opts.enabled ?? true;
  }

  // Evaluate all mechanical fields at this.x without advancing load clocks
  // or the integrator. Reused for the final equilibrium-state check.
  _assembleForces(dt = 0, reportOnly = false) {
    // Reevaluation is essential at converged positions: the gas stiffness
    // depends on actual volume even after the prescribed inventory stops.
    let gasFrequency2=0;
    for (const circuit of this.gasCircuits.values()) {
      try {
        const state=circuit.evaluate(this.x,this.simTime,dt > 0);
        if (dt > 0) gasFrequency2+=circuit.frequencySquared(state,this.mass,this._fixedMask,this._dofMask);
        for (const load of this.shellLoads) if (load.gasCircuitId===circuit.id) load.currentPressure=state.pressurePa;
      } catch (error) {
        this._fail('Gas circuit '+circuit.id+': '+error.message);
        return false;
      }
    }
    if (gasFrequency2 > 0 && dt*Math.sqrt(gasFrequency2) > 0.2*(1+1e-12)) {
      this._fail('Timestep exceeds the coupled gas stiffness bound. Reduce the timestep.');
      return false;
    }
    const N = this.N, T = this.T, f = this.f;
    f.fill(0);
    this.strainEnergy = 0;
    this.invalidElementCount = 0;
    this._stressInvalid = false;
    this.reactions.fill(0);
    // ── F-bar pre-pass (Bonet & Burton 1998 nodal-pressure averaging) ─
    // Compute each tet's J = det(F), scatter volume-weighted to nodes,
    // gather a smoothed J_bar per tet from nodal averages. Used by the
    // main loop to suppress volumetric locking. Skipped if useFBar=false.
    if (this.useFBar && this.elementType !== 'hex') {
      this._fbarPrepass(reportOnly);
    }

    // ── Internal forces (inline 3×3 ops) ───────────────────────
    const x = this.x;
    const tets = this.mesh.tets;
    const X_inv = this.X_inv;
    const V0 = this.V0;
    const dN = this.dN;
    const J = this.J;
    const VM = this.vonMises;
    const materials = this._staticTrial?.materials ?? this.materials;
    const tetMat = this.tetMaterial;

    const screen=createMaterialScreen(materials);
    this.materialStability=null;
    if (this.elementType === 'hex') this._assembleHexForces(screen);
    for (let t = 0; t < (this.elementType === 'hex' ? 0 : T); t++) {
      const v0 = V0[t];
      if (v0 < 1e-20) continue;

      const a = tets[t*4    ];
      const b = tets[t*4 + 1];
      const c = tets[t*4 + 2];
      const d = tets[t*4 + 3];

      const xa0 = x[a*3], xa1 = x[a*3+1], xa2 = x[a*3+2];
      const xc00 = x[b*3]   - xa0, xc10 = x[c*3]   - xa0, xc20 = x[d*3]   - xa0;
      const xc01 = x[b*3+1] - xa1, xc11 = x[c*3+1] - xa1, xc21 = x[d*3+1] - xa1;
      const xc02 = x[b*3+2] - xa2, xc12 = x[c*3+2] - xa2, xc22 = x[d*3+2] - xa2;

      const jt=tetJacobian(xc00,xc01,xc02,xc10,xc11,xc12,xc20,xc21,xc22,this._inverseReferenceDet[t]);
      if (!(jt>1e-10)) { J[t]=jt; VM[t]=0; this.invalidElementCount++; continue; }
      const Xi00 = X_inv[t*9 + 0], Xi01 = X_inv[t*9 + 1], Xi02 = X_inv[t*9 + 2];
      const Xi10 = X_inv[t*9 + 3], Xi11 = X_inv[t*9 + 4], Xi12 = X_inv[t*9 + 5];
      const Xi20 = X_inv[t*9 + 6], Xi21 = X_inv[t*9 + 7], Xi22 = X_inv[t*9 + 8];

      // F = x_cur · X_inv
      const F00 = xc00*Xi00 + xc10*Xi10 + xc20*Xi20;
      const F01 = xc00*Xi01 + xc10*Xi11 + xc20*Xi21;
      const F02 = xc00*Xi02 + xc10*Xi12 + xc20*Xi22;
      const F10 = xc01*Xi00 + xc11*Xi10 + xc21*Xi20;
      const F11 = xc01*Xi01 + xc11*Xi11 + xc21*Xi21;
      const F12 = xc01*Xi02 + xc11*Xi12 + xc21*Xi22;
      const F20 = xc02*Xi00 + xc12*Xi10 + xc22*Xi20;
      const F21 = xc02*Xi01 + xc12*Xi11 + xc22*Xi21;
      const F22 = xc02*Xi02 + xc12*Xi12 + xc22*Xi22;
      const F = this._scratchF;
      F[0] = F00; F[1] = F01; F[2] = F02;
      F[3] = F10; F[4] = F11; F[5] = F12;
      F[6] = F20; F[7] = F21; F[8] = F22;

      // F-bar: pass smoothed J_bar to material so the volumetric stress
      // term uses an averaged Jacobian. Standard mode uses real J.
      const result = this.useFBar
        ? materials[tetMat[t]].stressFromF(F, this.J_bar[t])
        : materials[tetMat[t]].stressFromF(F);
      J[t]  = result.J;
      VM[t] = result.vonMises;
      if (result.invalid || !Number.isFinite(VM[t])) { this._stressInvalid = true; this.invalidElementCount++; continue; }
      screen.sample(tetMat[t], result, t);
      this.strainEnergy += v0 * result.strainEnergy;

      const P = result.P;
      const P00 = P[0], P01 = P[1], P02 = P[2];
      const P10 = P[3], P11 = P[4], P12 = P[5];
      const P20 = P[6], P21 = P[7], P22 = P[8];

      // f_int_i = V0 * P * dN_i ; subtract from residual
      const g00 = dN[t*12 +  0], g01 = dN[t*12 +  1], g02 = dN[t*12 +  2];
      f[a*3    ] -= v0 * (P00*g00 + P01*g01 + P02*g02);
      f[a*3 + 1] -= v0 * (P10*g00 + P11*g01 + P12*g02);
      f[a*3 + 2] -= v0 * (P20*g00 + P21*g01 + P22*g02);
      const g10 = dN[t*12 +  3], g11 = dN[t*12 +  4], g12 = dN[t*12 +  5];
      f[b*3    ] -= v0 * (P00*g10 + P01*g11 + P02*g12);
      f[b*3 + 1] -= v0 * (P10*g10 + P11*g11 + P12*g12);
      f[b*3 + 2] -= v0 * (P20*g10 + P21*g11 + P22*g12);
      const g20 = dN[t*12 +  6], g21 = dN[t*12 +  7], g22 = dN[t*12 +  8];
      f[c*3    ] -= v0 * (P00*g20 + P01*g21 + P02*g22);
      f[c*3 + 1] -= v0 * (P10*g20 + P11*g21 + P12*g22);
      f[c*3 + 2] -= v0 * (P20*g20 + P21*g21 + P22*g22);
      const g30 = dN[t*12 +  9], g31 = dN[t*12 + 10], g32 = dN[t*12 + 11];
      f[d*3    ] -= v0 * (P00*g30 + P01*g31 + P02*g32);
      f[d*3 + 1] -= v0 * (P10*g30 + P11*g31 + P12*g32);
      f[d*3 + 2] -= v0 * (P20*g30 + P21*g31 + P22*g32);
    }

    this._internalForce.set(f);
    if (this.invalidElementCount > 0) {
      this._fail(this._stressInvalid
        ? 'Stress evaluation outside numerical range or invalid deformation gradient. Equilibrium rejected.'
        : 'Invalid or inverted element; equilibrium result rejected');
      return false;
    }

    this.materialStability=screen.report();
    if (this.materialStability.failure) { this._fail(this.materialStability.failure); return false; }
    if (!Number.isFinite(this.strainEnergy)) {
      this._fail('Non-finite strain energy; equilibrium result rejected');
      return false;
    }

    // ── Gravity (real mass) ─────────────────────────────────────
    const gx = this.gravity[0], gy = this.gravity[1], gz = this.gravity[2];
    if (gx !== 0 || gy !== 0 || gz !== 0) {
      const rm = this.realMass;
      for (let i = 0; i < N; i++) {
        const m = rm[i];
        f[i*3]   += m * gx;
        f[i*3+1] += m * gy;
        f[i*3+2] += m * gz;
      }
    }

    // ── Pressure tractions per shell ────────────────────────────
    const surf = this.mesh.surface;
    for (const load of this.shellLoads) {
      const p = load.currentPressure;
      if (p === 0) continue;
      const tris = load.triIndices;
      for (let q = 0; q < tris.length; q++) {
        const tri = tris[q];
        const ia = surf[tri*3 + 0];
        const ib = surf[tri*3 + 1];
        const ic = surf[tri*3 + 2];
        const ax = x[ia*3], ay = x[ia*3+1], az = x[ia*3+2];
        const bx = x[ib*3], by = x[ib*3+1], bz = x[ib*3+2];
        const cx = x[ic*3], cy = x[ic*3+1], cz = x[ic*3+2];
        const e1x = bx-ax, e1y = by-ay, e1z = bz-az;
        const e2x = cx-ax, e2y = cy-ay, e2z = cz-az;
        const nx = e1y*e2z - e1z*e2y;
        const ny = e1z*e2x - e1x*e2z;
        const nz = e1x*e2y - e1y*e2x;
        const fxTri = -p * 0.5 * nx;
        const fyTri = -p * 0.5 * ny;
        const fzTri = -p * 0.5 * nz;
        const third = 1.0/3.0;
        f[ia*3]   += fxTri*third; f[ia*3+1] += fyTri*third; f[ia*3+2] += fzTri*third;
        f[ib*3]   += fxTri*third; f[ib*3+1] += fyTri*third; f[ib*3+2] += fzTri*third;
        f[ic*3]   += fxTri*third; f[ic*3+1] += fyTri*third; f[ic*3+2] += fzTri*third;
      }
    }

    for (let j = 0; j < f.length; j++) {
      f[j] += this._currentNodalLoads[j];
      this._externalForce[j] = f[j] - this._internalForce[j];
    }

    // ── Self-contact (penalty-spring repulsion between shells) ──
    // Detects surface-node-vs-surface-tri penetration via uniform
    // spatial hash, applies repulsive force + Newton-3rd reaction.
    // Off if useContact is false or contact module unattached.
    // Resuming or toggling the UI cannot introduce a contact force into
    // the energy minimiser. The final force check runs outside this trial.
    if (!this._staticTrial && this.useContact && this.contact) {
      this.contact.applyForces(this.x, this.v, this.f);
    }

    // Reject non-finite assembled forces even when all affected DOFs are fixed.
    if (!f.every(Number.isFinite)) {
      this._fail('Non-finite assembled force; equilibrium result rejected');
      return false;
    }

    this.lastForceAssemblyTimeS=this.time;
    this.lastForceAssemblyLoadTimeS=this.simTime;
    return true;
  }

  // Estimate the force noise from one machine epsilon in each diagonal
  // entry of F. The volumetric strain error at rest is then 3 epsilon.
  // Integrate that stress scale against the T4 shape gradients, summing
  // contributions per node before forming the norm over free nodes.
  // A bulk penalty can be arbitrarily large. Its formal noise estimate
  // must not mask resolved deviatoric forces in an unloaded shear test.
  // Cap the estimate at a small multiple of epsilon times the shear scale.
  _unloadedNoiseEstimate() {
    if (!this._roundoffByNode && this.elementType === 'hex') {
      const nodal = this._roundoffByNode = new Float64Array(this.N);
      const moduli = (this._staticTrial?.materials ?? this.materials).map(m => Math.min(m.bulk + 4*m.effectiveShearModulus()/3, 256*m.effectiveShearModulus()));
      for (let q=0; q<this.H; q++) for (let p=0; p<8; p++) {
        const scale = 3*Number.EPSILON*moduli[this.hexMaterial[q]]*this.hexW[8*q+p];
        for (let a=0; a<8; a++) {
          const j = 24*(8*q+p) + 3*a;
          nodal[this.mesh.hexes[8*q+a]] += scale*Math.hypot(this.hexG[j],this.hexG[j+1],this.hexG[j+2]);
        }
      }
    }
    if (!this._roundoffByNode) {
      const nodal = this._roundoffByNode = new Float64Array(this.N);
      const moduli = (this._staticTrial?.materials ?? this.materials).map(m => Math.min(m.bulk + 4*m.effectiveShearModulus()/3, 256*m.effectiveShearModulus()));
      for (let t=0; t<this.T; t++) {
        const scale = 3*Number.EPSILON*moduli[this.tetMaterial[t]]*this.V0[t];
        for (let a=0; a<4; a++) {
          const j = 3*(4*t+a);
          nodal[this.mesh.tets[4*t+a]] += scale*Math.hypot(this.dN[j],this.dN[j+1],this.dN[j+2]);
        }
      }
    }
    let sum = 0;
    for (let i=0; i<this.N; i++) {
      if (this._fixedMask ? this._fixedMask[i] : this.fixedNodes.has(i)) continue;
      if (this._dofMask[3*i] && this._dofMask[3*i+1] && this._dofMask[3*i+2]) continue;
      sum += this._roundoffByNode[i] ** 2;
    }
    return Math.sqrt(sum);
  }

  _updateForceDiagnostics() {
    const f = this.f, x = this.x;
    let residualSq = 0, internalSq = 0, externalSq = 0, workScale = 0, drivenSq = 0, fmax = 0;
    for (let i = 0; i < this.N; i++) {
      const fixed = this._fixedMask ? this._fixedMask[i] : this.fixedNodes.has(i);
      for (let d = 0; d < 3; d++) {
        const j = 3*i+d;
        if (fixed || this._dofMask[j]) {
          this.reactions[j] = -f[j];
          if (this._dofValues[j] !== 0) drivenSq += this._internalForce[j] ** 2;
        } else {
          fmax = Math.max(fmax, Math.abs(f[j]));
          residualSq += f[j] * f[j];
          internalSq += this._internalForce[j] ** 2;
          externalSq += this._externalForce[j] ** 2;
          workScale += Math.abs(this._externalForce[j] * (x[j] - this.X0[j]));
        }
      }
    }
    // Pure displacement control has no applied load on free DOFs. In
    // that case the old free-force ratio was identically one until exact
    // arithmetic zero. Use only driven-axis internal forces for the scale,
    // never externally applied loads on fixed supports.
    const forceScale = Math.max(Math.sqrt(internalSq), Math.sqrt(externalSq || drivenSq));
    this.fmax = fmax;
    this.absoluteResidualN = Math.sqrt(residualSq);
    // Squaring a very small nonzero force can underflow. Never interpret
    // that as exact equilibrium. A zero scale then fails the ratio test.
    if (fmax > 0 && residualSq === 0) {
      for (let i=0; i<this.N; i++) {
        if (this._fixedMask ? this._fixedMask[i] : this.fixedNodes.has(i)) continue;
        for (let j=3*i; j<3*i+3; j++) if (!this._dofMask[j]) {
          this.absoluteResidualN=Math.hypot(this.absoluteResidualN, f[j]);
        }
      }
    }
    // With zero applied loading, residual and internal force are identical.
    // Their ratio tends to one even for pure floating-point noise. Retain
    // the raw norm and never grant this allowance to a nonzero load.
    const contactActive = !this._staticTrial && this.useContact && this.contact?.lastContactCount;
    const unloaded = externalSq === 0 && !this.shellLoads.some(l=>l.currentPressure!==0)
      && !this.gravity.some(Boolean) && !this._currentNodalLoads.some(Boolean)
      && !this._dofValues.some(Boolean) && !contactActive;
    this.unloadedRoundoffN = unloaded ? this._unloadedNoiseEstimate() : 0;
    this.relativeResidual = this.absoluteResidualN <= this.unloadedRoundoffN ? 0 :
      (forceScale > 0 ? this.absoluteResidualN / forceScale : Infinity);
    if (this._components) {
      if (!this._roundoffByNode) this._unloadedNoiseEstimate();
      this.worstComponent=componentResidual(this);
      this.relativeResidual=Math.max(this.relativeResidual, this.worstComponent.relative);
    }
    if (!Number.isFinite(forceScale) || !Number.isFinite(this.absoluteResidualN)) this.relativeResidual=Infinity;
    // Preserve the kinetic-energy normalization used at rest independently
    // of the force residual, including its numerical zero-work floor.
    this._energyScale = Math.max(Math.abs(this.strainEnergy), workScale,
      Math.max(forceScale, 1e-14) * this.characteristicLength * 1e-8, 1e-30);
  }

  // Export the force balance at the returned geometry and current load clock
  // without advancing time, changing the load program or granting acceptance.
  refreshReportedState() {
    if (this._collapseDetected) return false;
    if (!this._assembleForces(0,true)) return false;
    this._updateForceDiagnostics();
    this.uMax = this._maxDisplacement();
    this.relativeKinetic = this.kineticEnergy / this._energyScale;
    // A caller may have adjusted the coordinate buffer or material directly.
    // Never retain an equilibrium label contradicted by the refreshed fields.
    if (!this._staticEvaluating && (this.converged || this.acceptedPlateauIndex !== null)) {
      const tolerance = Math.min(this.forceTolerance, this.staticSolve?.tolerance ?? Infinity);
      const contactDetected = this.staticSolve && this.useContact && this.contact?.lastContactCount > 0;
      if (!(this.relativeResidual < tolerance && this.relativeKinetic < this.kineticTolerance
          && this.relativeMotion < this.motionTolerance) || contactDetected) {
        this.invalidateEquilibrium();
      }
    }
    return true;
  }

  // The explicit force assembly precedes the position increment. Recheck
  // det(dx)/det(dX) directly after it, including the very last fixed step.
  // This avoids a second constitutive evaluation on every ordinary step.
  _validateIntegratedGeometry() {
    const {x, J, _inverseReferenceDet:inv} = this, tets = this.mesh.tets;
    let invalid = 0;
    if (this.elementType === 'hex') {
      for (let q=0; q<this.H; q++) if (!this._sampleHexGeometry(q,true)) invalid++;
    }
    for (let t=0; t<(this.elementType === 'hex' ? 0 : this.T); t++) {
      const k=4*t, a=3*tets[k], b=3*tets[k+1], c=3*tets[k+2], d=3*tets[k+3];
      const ux=x[b]-x[a], uy=x[b+1]-x[a+1], uz=x[b+2]-x[a+2];
      const vx=x[c]-x[a], vy=x[c+1]-x[a+1], vz=x[c+2]-x[a+2];
      const wx=x[d]-x[a], wy=x[d+1]-x[a+1], wz=x[d+2]-x[a+2];
      const j = J[t] = tetJacobian(ux,uy,uz,vx,vy,vz,wx,wy,wz,inv[t]);
      if (!Number.isFinite(j) || j<=1e-10) invalid++;
    }
    if (invalid) {
      this.invalidElementCount = invalid;
      this._fail('Invalid or inverted element after integration; equilibrium result rejected');
      return false;
    }
    for (const c of this.gasCircuits.values()) {
      try { c.volume(x,null); }
      catch (error) { this._fail('Gas circuit '+c.id+': '+error.message); return false; }
    }
    return true;
  }

  step(dt) {
    if (!(dt > 0) || !Number.isFinite(dt)) throw new Error('Timestep must be positive.');
    if (this._collapseDetected) return;
    if (this.staticActive || this._advancingStatic) throw new Error('Finish or cancel the active static solve before explicit integration.');
    // Reject a stale fixed timestep before advancing any pressure source,
    // plateau or clock. Callers can safely retry the same state at a lower dt.
    if (dt > this.contactTimeStepLimit()) {
      throw new RangeError('Timestep exceeds the current contact stiffness bound. Recompute the timestep before retrying.');
    }
    this.staticSolve = null;
    const N = this.N;
    const T = this.T;
    const f = this.f;
    f.fill(0);
    this.strainEnergy = 0;
    this.invalidElementCount = 0;
    this._stressInvalid = false;
    this.reactions.fill(0);

    if (this._pressureSchedule.length) {
      this._scheduleAdvanced = false;
      if (this.acceptedPlateauIndex !== null && this._scheduleIdx + 1 < this._pressureSchedule.length) {
        this._applyScheduleEntry(++this._scheduleIdx);
      }
    }
    // Advance simulation clock + ramp counter
    this.rampedSteps++;
    this.simTime += dt;
    const rampF = Math.min(1.0, this.rampedSteps / this.rampSteps);
    for (const load of this.shellLoads) {
      if (load.gasCircuitId !== undefined) continue;
      if (load.source) {
        // Time-dependent source (e.g. yeast model). The source supplies its
        // own dynamics; we don't apply the linear ramp on top.
        try { load.currentPressure = load.source.pressure(this.simTime); }
        catch (err) { this._fail('Pressure source failed: ' + (err?.message ?? err)); return; }
      } else {
        const loadRamp = Math.min(1, ++load.rampedSteps / this.rampSteps);
        load.currentPressure = load.rampStartPressure * (1-loadRamp) + load.targetPressure * loadRamp;
      }
      if (!Number.isFinite(load.currentPressure)) {
        this._fail('Non-finite pressure source; equilibrium result rejected');
        return;
      }
    }
    const nodalRamp = Math.min(1, ++this._nodalRampedSteps / this.rampSteps);
    for (let j = 0; j < this.nodalLoads.length; j++) {
      this._currentNodalLoads[j] = this._nodalRampStart[j] * (1-nodalRamp) + this.nodalLoads[j] * nodalRamp;
    }

    if (!this._assembleForces(dt)) return;
    const x = this.x, J = this.J;

    // ── Integrate velocity & position ───────────────────────────
    // Damping uses the exponential form e^(-c*dt) rather than the
    // first-order 1 - c*dt because the latter becomes negative
    // (over-damping → velocity flip) when c*dt > 1, which can happen
    // with aggressive damping sliders. Exponential is unconditionally
    // positive and matches the linear form for small c*dt.
    const c = this.dampingCoef;
    const damp = Math.exp(-c * dt);
    // Per-step displacement cap. The velocity clamp below limits any node to
    // translating at most this fraction of a voxel per step. This is the
    // primary safeguard against the explicit-dynamics failure mode where a
    // node overshoots through its own element in a single step, flipping
    // det F < 0 and detonating the solve — the regime soft materials reach
    // first because they deform most for a given pressure. 0.1 is generous
    // enough not to slow a well-behaved solve (where it never binds, since
    // converged velocities → 0) yet tight enough to stop overshoot inversion.
    const _hStep = (this.mesh && this.mesh.voxelSize) ? this.mesh.voxelSize : 1e-3;
    this._vmaxStep = 0.1 * _hStep / dt;
    const v = this.v;
    const mass = this.mass;
    // Prefer the dense mask (built by setFixedNodes); fall back to the Set if
    // fixedNodes was assigned directly without going through the setter.
    const fixedMask = this._fixedMask;
    const fixedSet  = this.fixedNodes;
    let KE = 0;
    let uMaxSq = 0;
    let maxStep = 0;
    this._updateForceDiagnostics();
    for (let i = 0; i < N; i++) {
      const m = mass[i];
      const held = fixedMask ? fixedMask[i] : fixedSet.has(i);
      if (held || m <= 0) {
        if (held) v[i*3] = v[i*3+1] = v[i*3+2] = 0;
        const ux=x[i*3]-this.X0[i*3], uy=x[i*3+1]-this.X0[i*3+1], uz=x[i*3+2]-this.X0[i*3+2];
        uMaxSq = Math.max(uMaxSq, ux*ux + uy*uy + uz*uz);
        continue;
      }
      const im = 1.0 / m;
      // Prescribed coordinates carry reactions, not acceleration. Integrating
      // them before zeroing would count support reactions as clamp events.
      for (let d = 0; d < 3; d++) {
        const j = 3*i+d;
        v[j] = this._dofMask[j] ? 0 : v[j] * damp + f[j] * im * dt;
      }

      // Velocity clamp. Two distinct roles, tracked separately:
      //  • Non-finite guard: a NaN/Inf velocity is a genuine failure (an
      //    inverted tet or divide-by-zero upstream). Reset to 0 and count it
      //    in _nonFiniteHits — this is the real "something went wrong" signal.
      //  • Displacement cap: vmax limits a node to ~0.1 voxel/step (set above
      //    as _vmaxStep). This is a NORMAL, expected throttle during violent
      //    transients — it is what stops overshoot-driven element inversion
      //    for soft materials at high pressure. It binds during fast motion
      //    and goes quiet as the solve settles, so it is NOT an error.
      const vmax = this._vmaxStep || 1e3;
      let clampedAxis = -1, nonFinite = false;
      let vi;
      vi = v[i*3];   if (!isFinite(vi)) { v[i*3]   = 0; clampedAxis = 0; nonFinite = true; } else if (vi >  vmax) { v[i*3]   =  vmax; clampedAxis = 0; } else if (vi < -vmax) { v[i*3]   = -vmax; clampedAxis = 0; }
      vi = v[i*3+1]; if (!isFinite(vi)) { v[i*3+1] = 0; clampedAxis = 1; nonFinite = true; } else if (vi >  vmax) { v[i*3+1] =  vmax; clampedAxis = 1; } else if (vi < -vmax) { v[i*3+1] = -vmax; clampedAxis = 1; }
      vi = v[i*3+2]; if (!isFinite(vi)) { v[i*3+2] = 0; clampedAxis = 2; nonFinite = true; } else if (vi >  vmax) { v[i*3+2] =  vmax; clampedAxis = 2; } else if (vi < -vmax) { v[i*3+2] = -vmax; clampedAxis = 2; }
      if (nonFinite) {
        this._nonFiniteHits = (this._nonFiniteHits || 0) + 1;
        this._fail('Non-finite velocity; equilibrium result rejected');
      }
      else if (clampedAxis >= 0) this._dispClampHits = (this._dispClampHits || 0) + 1;

      for (let d = 0; d < 3; d++) {
        const j = i*3+d;
        if (this._dofMask[j]) {
          v[j] = 0;
          x[j] = this.X0[j] + this._dofValues[j];
        }
        maxStep = Math.max(maxStep, Math.abs(v[j] * dt));
      }
      x[i*3]   += v[i*3]   * dt;
      x[i*3+1] += v[i*3+1] * dt;
      x[i*3+2] += v[i*3+2] * dt;

      // Track max displacement-from-rest for the (robust, relative)
      // quasi-static convergence test below. Piggybacks on this loop so
      // it costs nothing extra. X0 is the rest configuration.
      const ux = x[i*3]   - this.X0[i*3];
      const uy = x[i*3+1] - this.X0[i*3+1];
      const uz = x[i*3+2] - this.X0[i*3+2];
      const usq = ux*ux + uy*uy + uz*uz;
      if (usq > uMaxSq) uMaxSq = usq;

      const vx = v[i*3], vy = v[i*3+1], vz = v[i*3+2];
      KE += 0.5 * m * (vx*vx + vy*vy + vz*vz);
    }
    this.kineticEnergy = KE;
    this.relativeMotion = maxStep / this.characteristicLength;
    this.relativeKinetic = KE / this._energyScale;
    this.uMax = Math.sqrt(uMaxSq);   // current max displacement-from-rest (m)
    this.time += dt;
    this.totalSteps++;
    if (this._collapseDetected || !this._validateIntegratedGeometry()) return;

    // ── Early-collapse detection ─────────────────────────────
    // If the geometry was meshed at too low a resolution, walls may be
    // Early-ramp safety net: detect topology failure (sub-voxel features
    // collapsing through themselves) within the first 500 steps using a
    // sensitive J-range check. Fires on 5% of tets going wild.
    if (this.totalSteps < 500 && !this._collapseDetected) {
      let bad = 0;
      const Tcount = this.T;
      for (let t = 0; t < Tcount; t++) {
        const j = J[t];
        if (!isFinite(j) || j <= 0 || j > 3.0 || j < 0.3) bad++;
      }
      if (bad > Tcount * 0.05) {
        this._collapseDetected = true;
        this._collapseStep = this.totalSteps;
        this._collapseBadCount = bad;
        this._collapseReason = 'early-ramp topology failure';
      }
    }

    // Mid-run runaway safety net: catches the late-run numerical blowup
    // that the early-ramp check misses. Happens when the elastomer
    // deforms enough that individual tets get geometrically pinched
    // (J → 0) or stretched beyond the integrator's stability envelope.
    // Once a few tets show truly nonphysical J (negative or > 10×),
    // the explicit dynamics integrator is one step from launching nodes
    // to infinity. Halt cleanly while we still have a usable state.
    //
    // Threshold is tighter than the early-ramp check because by this
    // point any J value outside [0.05, 10] is definitionally bad — it
    // can't be a transient overshoot, it's already broken.
    if (this.totalSteps >= 500 && !this._collapseDetected) {
      let extreme = 0;
      const Tcount = this.T;
      for (let t = 0; t < Tcount; t++) {
        const j = J[t];
        if (!isFinite(j) || j <= 0.05 || j > 10) extreme++;
        if (extreme > 5) break;   // early exit, we have enough
      }
      if (extreme > 5) {
        this._collapseDetected = true;
        this._collapseStep = this.totalSteps;
        this._collapseBadCount = extreme;
        this._collapseReason = 'mid-run numerical blowup (geometry exceeded explicit-dynamics stability envelope)';
        // ROLL BACK the position by one step's velocity contribution.
        // This is approximate but prevents the user from looking at a
        // garbage final state where some nodes are at coordinates of
        // 10^9 m. We can't roll back perfectly without keeping a
        // history of positions, but this much is better than nothing.
        const x = this.x, v = this.v;
        for (let i = 0; i < 3 * this.N; i++) {
          x[i] -= v[i] * dt;
          v[i] = 0;
        }
        this._validateIntegratedGeometry();
        this.uMax = this._maxDisplacement();
      }
    }

    // Convergence: ramp finished + KE plateaued + every time-varying
    // source has reached its steady-state value.
    this.keHistory[this.keHistoryIdx] = KE;
    this.keHistoryIdx = (this.keHistoryIdx + 1) % this.keHistory.length;
    // Also record max-displacement history for the relative plateau test.
    this.uHistory[this.uHistoryIdx] = this.uMax;
    this.uHistoryIdx = (this.uHistoryIdx + 1) % this.uHistory.length;

    // A single far-future sample cannot prove that an arbitrary source has
    // settled: a delayed pulse may be zero both now and far in the future.
    // Sources must explicitly describe their steady-state condition. Built-in
    // sources implement this contract; unknown sources remain transient.
    let allSourcesSettled = true;
    for (const load of this.shellLoads) {
      if (!load.source) continue;
      try {
        if (typeof load.source.isSettled !== 'function' || load.source.isSettled(this.simTime) !== true) {
          allSourcesSettled = false;
          break;
        }
      } catch (err) { this._fail('Pressure source state failed: ' + (err?.message ?? err)); return; }
    }

    const rampDone = (rampF >= 1.0) && (this.rampedSteps > this.rampSteps + this.keHistory.length);

    // ── Non-settling detector ─────────────────────────────────
    // Sustained displacement limiting plus changing displacement indicates
    // that this numerical run has not settled. It does not diagnose physical
    // snap-through: mesh quality, timestep, loads, and model assumptions can
    // also cause these symptoms. Stop and reject an equilibrium claim.
    if (rampDone && !this._collapseDetected) {
      if (this._instabWinStart < 0) {
        this._instabWinStart  = this.totalSteps;
        this._instabHitsStart = this._dispClampHits || 0;
      }
      const winLen = this.totalSteps - this._instabWinStart;
      if (winLen >= 800) {
        const hitsInWin = (this._dispClampHits || 0) - this._instabHitsStart;
        // Second, independent guard: the displacement must also still be
        // genuinely moving. A solve that merely had a rough start but is now
        // converging shows a tight uMax band over the history window; we never
        // flag that, no matter the clamp count. Only a solve that is BOTH
        // clamping every step AND still swinging in displacement is unstable.
        let uLoW = Infinity, uHiW = 0;
        for (const u of this.uHistory) { if (u < uLoW) uLoW = u; if (u > uHiW) uHiW = u; }
        const stillMoving = (uHiW > 0) && ((uHiW - uLoW) > uHiW * 0.02);
        if (hitsInWin > winLen && stillMoving) {
          // > 1 clamp event per step sustained over 800 steps AND not settling.
          this._collapseDetected = true;
          this._collapseStep     = this.totalSteps;
          this._collapseBadCount = 0;
          this._collapseReason   = 'Sustained displacement limiting and non-settling motion; equilibrium result rejected';
          // No rollback: the state is large but finite, and the ANALYSE
          // trajectory already holds the pre-snap plateau the user wants.
        } else {
          // Settling normally — slide the window forward and keep watching.
          this._instabWinStart  = this.totalSteps;
          this._instabHitsStart = this._dispClampHits || 0;
        }
      }
    }

    if (rampDone && allSourcesSettled) {
      const equilibriumNow = this.relativeResidual < this.forceTolerance
        && this.relativeKinetic < this.kineticTolerance
        && this.relativeMotion < this.motionTolerance
        && this.invalidElementCount === 0 && !this._collapseDetected;
      this._equilibriumCount = equilibriumNow ? this._equilibriumCount + 1 : 0;
      let plateauConverged = this._equilibriumCount >= this.convergenceHoldSteps;
      if (plateauConverged) {
        // Integration changed x since the force evaluation above. A small
        // increment is not proof of force balance for a stiff model. Accept
        // only after recomputing stress, reaction, energy, and residual at
        // the exact positions that will be returned/exported. This second
        // assembly is only needed for a candidate converged plateau.
        if (!this._assembleForces()) return;
        this._updateForceDiagnostics();
        this.relativeKinetic = KE / this._energyScale;
        // A switch to P1 in this reassembly clears the F-bar hold count.
        plateauConverged = this._equilibriumCount >= this.convergenceHoldSteps
          && this.relativeResidual < this.forceTolerance
          && this.relativeKinetic < this.kineticTolerance
          && this.invalidElementCount === 0 && !this._collapseDetected;
        if (!plateauConverged) this._equilibriumCount = 0;
      }

      if (plateauConverged && this._pressureSchedule.length > 0) {
        // Notify once, even if a fixed-length run continues after acceptance.
        this._scheduleAdvanced = !this.converged;
        if (this._scheduleAdvanced) this._acceptedPlateauStep = this.totalSteps;
        this.converged = this._scheduleIdx === this._pressureSchedule.length - 1;
      } else {
        this.converged = plateauConverged;
      }
    } else {
      this._equilibriumCount = 0;
      this.converged = false;
    }
  }

  // Reads describe the force assembly. An explicit write changes the setup
  // or retries F-bar after a switch. Reset reuses that setup on a new run.
  get requestedFBar() { return this._requestedFBar; }
  get useFBar() { return this._requestedFBar && !this._fbarAutoDisabled; }
  set useFBar(enabled) {
    const requested = this.elementType === 'tet' && Boolean(enabled);
    if (requested === this._requestedFBar && !this._fbarAutoDisabled) return;
    this.invalidateEquilibrium();
    this._requestedFBar = requested;
    this._clearFBarFallback();
  }

  _clearFBarFallback() {
    this._fbarAutoDisabled = false;
    this._fbarAutoDisableStep = null;
    this._fbarCheckerboardCount = 0;
  }

  formulationSnapshot() {
    const hex = this.elementType === 'hex';
    return {
      requested: hex ? 'Q1/P0' : this.requestedFBar ? 'fbar' : 'p1',
      effective: hex ? 'Q1/P0' : this.useFBar ? 'fbar' : 'p1',
      blend: hex ? null : this.fbarBlend,
      passes: hex ? null : this.fbarPasses,
      switchedToP1: this._fbarAutoDisabled,
      switchStep: this._fbarAutoDisableStep,
      flaggedElements: this._fbarCheckerboardCount,
    };
  }

  // ── F-bar nodal-pressure averaging pre-pass ───────────────────
  // For each tet, compute J = det(F) for the current configuration,
  // then smooth via the nodal-averaging operator A:
  //   A: J_tet → J_node (volume-weighted scatter+normalise)
  //         → J_tet (mean of 4 nodal values)
  // Single application of A is the classical Bonet & Burton (1998)
  // F-bar; this admits a slow-growing checkerboard pressure mode.
  // Repeating A `fbarPasses` times damps high-frequency modes
  // (F-barES-FEM-T4 stabilisation, Onishi, Iida & Amaya 2017).
  // Final J_bar is then blended with original J for additional safety:
  //   J_bar = α · A^K(J) + (1-α) · J
  // Allocate F-bar buffers on first use. Called by _fbarPrepass(). All
  // three buffers (J_bar, J_node, V_node) plus the per-node tet-volume
  // sum live here so they don't take memory in non-F-bar sessions.
  _ensureFBarBuffers() {
    if (this.J_bar) return;
    const T = this.T, N = this.N;
    this.J_bar  = new Float64Array(T);
    this.J_node = new Float64Array(N);
    this.V_node = new Float64Array(N);
    // Pre-compute per-node sum of attached tet rest-volumes (constant).
    const tets = this.mesh.tets;
    for (let t = 0; t < T; t++) {
      const v = this.V0[t];
      if (v < 1e-20) continue;
      const a = tets[t*4    ];
      const b = tets[t*4 + 1];
      const c = tets[t*4 + 2];
      const d = tets[t*4 + 3];
      this.V_node[a] += v;
      this.V_node[b] += v;
      this.V_node[c] += v;
      this.V_node[d] += v;
    }
  }

  _fbarPrepass(reportOnly = false) {
    this._ensureFBarBuffers();
    const T = this.T;
    const N = this.N;
    const x = this.x;
    const tets = this.mesh.tets;
    const X_inv = this.X_inv;
    const V0 = this.V0;
    const J_tet  = this.J;        // re-use buffer for raw per-tet J
    const J_node = this.J_node;
    const V_node = this.V_node;
    const J_bar  = this.J_bar;
    const passes = Math.max(1, this.fbarPasses | 0);

    // PASS 1A — compute J = det(F) for every tet (raw, unsmoothed)
    for (let t = 0; t < T; t++) {
      const v0 = V0[t];
      if (v0 < 1e-20) { J_tet[t] = 1.0; continue; }

      const a = tets[t*4], b = tets[t*4+1], c = tets[t*4+2], d = tets[t*4+3];
      const xa0 = x[a*3], xa1 = x[a*3+1], xa2 = x[a*3+2];
      const xc00 = x[b*3]   - xa0, xc10 = x[c*3]   - xa0, xc20 = x[d*3]   - xa0;
      const xc01 = x[b*3+1] - xa1, xc11 = x[c*3+1] - xa1, xc21 = x[d*3+1] - xa1;
      const xc02 = x[b*3+2] - xa2, xc12 = x[c*3+2] - xa2, xc22 = x[d*3+2] - xa2;

      const Xi00 = X_inv[t*9 + 0], Xi01 = X_inv[t*9 + 1], Xi02 = X_inv[t*9 + 2];
      const Xi10 = X_inv[t*9 + 3], Xi11 = X_inv[t*9 + 4], Xi12 = X_inv[t*9 + 5];
      const Xi20 = X_inv[t*9 + 6], Xi21 = X_inv[t*9 + 7], Xi22 = X_inv[t*9 + 8];

      const F00 = xc00*Xi00 + xc10*Xi10 + xc20*Xi20;
      const F01 = xc00*Xi01 + xc10*Xi11 + xc20*Xi21;
      const F02 = xc00*Xi02 + xc10*Xi12 + xc20*Xi22;
      const F10 = xc01*Xi00 + xc11*Xi10 + xc21*Xi20;
      const F11 = xc01*Xi01 + xc11*Xi11 + xc21*Xi21;
      const F12 = xc01*Xi02 + xc11*Xi12 + xc21*Xi22;
      const F20 = xc02*Xi00 + xc12*Xi10 + xc22*Xi20;
      const F21 = xc02*Xi01 + xc12*Xi11 + xc22*Xi21;
      const F22 = xc02*Xi02 + xc12*Xi12 + xc22*Xi22;

      const detF = F00*(F11*F22 - F12*F21)
                 - F01*(F10*F22 - F12*F20)
                 + F02*(F10*F21 - F11*F20);
      J_tet[t] = (isFinite(detF) && detF > 1e-10) ? detF : 1.0;
    }

    // We need J_bar to start as J_tet, then apply A `passes` times.
    // Copy J_tet into J_bar as the "current smoothed" buffer.
    for (let t = 0; t < T; t++) J_bar[t] = J_tet[t];

    // Apply averaging operator A `passes` times.
    // A: J_bar(elem) → J_node (volume-weighted scatter) → J_bar(elem) (mean of 4 nodes)
    for (let pass = 0; pass < passes; pass++) {
      // Scatter to nodes
      J_node.fill(0);
      for (let t = 0; t < T; t++) {
        const v0 = V0[t];
        if (v0 < 1e-20) continue;
        const Jc = J_bar[t];
        const a = tets[t*4], b = tets[t*4+1], c = tets[t*4+2], d = tets[t*4+3];
        const w = v0 * Jc;
        J_node[a] += w;
        J_node[b] += w;
        J_node[c] += w;
        J_node[d] += w;
      }
      // Divide by precomputed nodal-volume sum
      for (let n = 0; n < N; n++) {
        const vn = V_node[n];
        J_node[n] = (vn > 1e-20) ? (J_node[n] / vn) : 1.0;
      }
      // Gather: each tet's smoothed J = mean of its 4 node values
      for (let t = 0; t < T; t++) {
        const a = tets[t*4], b = tets[t*4+1], c = tets[t*4+2], d = tets[t*4+3];
        J_bar[t] = 0.25 * (J_node[a] + J_node[b] + J_node[c] + J_node[d]);
      }
    }

    // ── Checkerboard residual (measured on the RAW smoothed field) ──
    // A spurious pressure-checkerboard is a SPATIAL oscillation: J alternates
    // high/low between neighbouring tets, so each tet sits far from its own
    // neighbourhood average. Legitimate large deformation is smooth: a tet's
    // J tracks its neighbours even when |J-1| is large. The residual
    // r = |J_tet - J_bar_raw| therefore isolates the instability mode and,
    // unlike an absolute |J-1| test, does NOT fire on physical volumetric
    // strain in a soft (K/mu ~ 100) elastomer at high pressure — which is
    // exactly the regime where F-bar's locking relief matters most.
    let cbCount = 0;
    for (let t = 0; t < T; t++) {
      const r = Math.abs(J_tet[t] - J_bar[t]);
      if (!isFinite(J_tet[t]) || r > 0.15) cbCount++;
    }
    this._fbarCheckerboardCount = cbCount;

    // Final blend: J_bar = α · smoothed + (1-α) · raw
    // The blend re-injects a small amount of per-element bulk stiffness,
    // which provides additional resistance to pressure modes that survive
    // the multi-pass smoothing.
    const blend = this.fbarBlend;
    if (blend < 1.0) {
      const oneMinusBlend = 1.0 - blend;
      for (let t = 0; t < T; t++) {
        J_bar[t] = blend * J_bar[t] + oneMinusBlend * J_tet[t];
      }
    }

    // Switch on the spatial checkerboard residual. Uniform large changes
    // in volume alone must not trip this guard. The effective formulation
    // changes before the force loop, leaving the request intact for reset.
    const badCount = this._fbarCheckerboardCount;
    // Threshold: 3% of tets, floored at 20 to avoid hair-trigger on
    // very small meshes (where a single bad tet at 1% of T = 100 tets
    // would otherwise trip the safety net).
    const badThreshold = Math.max(20, T * 0.03);
    if (!reportOnly && badCount > badThreshold) {
      this._fbarAutoDisabled = true;
      this.invalidateEquilibrium();
      this._fbarAutoDisableStep = this.totalSteps;
      // Remove inherited momentum and restart the convergence histories.
      this.v.fill(0);
      this.keHistory.fill(0);
      this.uHistory.fill(0);
    }
  }

  reset() {
    this._stopStaticForEdit();
    // Keep the symbolic factorisation, but replay the original continuation
    // path. A failed earlier run can otherwise disable the first bulk cap.
    if (this._static) this._static._bulkCapLearned = 0;
    this.staticSolve = null;
    this.materialStability = this.worstComponent = null;
    this.x.set(this._initialPositions ?? this.X0);
    for (let j = 0; j < this.x.length; j++) if (this._dofMask[j]) this.x[j] = this.X0[j] + this._dofValues[j];
    this.v.fill(0);
    this.f.fill(0);
    this.vonMises.fill(0);
    this.J.fill(0);
    this.hexTheta?.fill(1);
    this.strainEnergy = this.fmax = this.invalidElementCount = 0;
    this.absoluteResidualN = Infinity;
    this.unloadedRoundoffN = 0;
    this._collapseReason = null;
    this.contact?.resetDiagnostics();
    this.reactions.fill(0);
    this._equilibriumCount = 0;
    this.relativeResidual = this.relativeKinetic = this.relativeMotion = Infinity;
    this.time = 0;
    this.simTime = 0;
    this.totalSteps = 0;
    this.rampedSteps = 0;
    this.kineticEnergy = 0;
    this.uMax = this._maxDisplacement();
    this.converged = false;
    this.keHistory.fill(0);
    this.uHistory.fill(0);
    this.keHistoryIdx = this.uHistoryIdx = 0;
    this._collapseDetected = false;
    this._collapseStep = -1;
    this._collapseBadCount = 0;
    this._clearFBarFallback();
    this._nonFiniteHits = 0;
    this._dispClampHits = 0;
    this._instabWinStart = -1;
    this._instabHitsStart = 0;
    this._currentNodalLoads.fill(0);
    this._nodalRampStart.fill(0);
    this._nodalRampedSteps = 0;
    for (const load of this.shellLoads) { load.currentPressure = 0; load.rampStartPressure = 0; load.rampedSteps = 0; }
    this._scheduleAdvanced = false;
    this._acceptedPlateauStep = null;
    this.lastForceAssemblyTimeS=null;
    this.lastForceAssemblyLoadTimeS=null;
    for (const c of this.gasCircuits.values()) {
      try {
        const state=c.evaluate(this.x,0);
        for (const l of this.shellLoads) if (l.gasCircuitId===c.id) l.currentPressure=state.pressurePa;
      } catch (error) { this._fail('Gas circuit '+c.id+': '+error.message); }
    }
    if (this._pressureSchedule.length) {
      this._scheduleIdx = 0;
      this._applyScheduleEntry(0);
    }
  }

  getDisplacements() {
    const out = new Float32Array(this.x.length);
    for (let i = 0; i < this.x.length; i++) out[i] = this.x[i] - this.X0[i];
    return out;
  }

  getNodalVonMises() {
    const N = this.N;
    const T = this.T;
    // Reuse pre-allocated persistent buffer. Tet counts are
    // geometry-constant and computed once at construction.
    const out = this._nodalVMOut;
    const cnt = this._nodalTetCount;
    out.fill(0);
    // The artificial display diagonal must not give an adjacent H8
    // cell more weight merely because its shared vertex belongs to six
    // display tets rather than two.
    const hex = this.elementType === 'hex';
    const conn = hex ? this.mesh.hexes : this.mesh.tets;
    const size = hex ? 8 : 4, stride = hex ? 6 : 1;
    for (let t = 0, k = 0; t < T; t += stride) {
      const vm = this.vonMises[t];
      for (let a=0;a<size;a++) out[conn[k++]] += vm;
    }
    for (let i = 0; i < N; i++) {
      if (cnt[i]) out[i] /= cnt[i];
    }
    return out;
  }

  appliedPressureFraction() {
    return Math.min(1.0, this.rampedSteps / this.rampSteps);
  }
}

// Keep the summation order of the individual pressure gradients.
function accumulateHexGradient(out, P, dp, C, o, w, G, g) {
    const P00 = P[0] + dp*C[o],   P01 = P[1] + dp*C[o+1], P02 = P[2] + dp*C[o+2];
    const P10 = P[3] + dp*C[o+3], P11 = P[4] + dp*C[o+4], P12 = P[5] + dp*C[o+5];
    const P20 = P[6] + dp*C[o+6], P21 = P[7] + dp*C[o+7], P22 = P[8] + dp*C[o+8];
    for (let a = 0; a < 8; a++) {
      const gx = G[g + 3*a], gy = G[g + 3*a + 1], gz = G[g + 3*a + 2];
      out[3*a]   += w * (P00*gx + P01*gy + P02*gz);
      out[3*a+1] += w * (P10*gx + P11*gy + P12*gz);
      out[3*a+2] += w * (P20*gx + P21*gy + P22*gz);
    }
}
