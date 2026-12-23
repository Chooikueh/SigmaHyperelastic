// Static equilibrium for the Sigma solver.
//
// Dynamic relaxation reaches equilibrium by integrating a damped motion, and
// its step count grows with the ratio of the stiffest to the softest response
// of the part (thin walls, nearly incompressible rubber). This module finds
// the same equilibrium directly: it minimises the potential
//
//     strain energy - sum_cavities p V - dead loads . x
//
// with a limited-memory BFGS iteration whose initial inverse Hessian is a
// sparse Cholesky factor of the tangent stiffness (sparse-cholesky.js). The
// tangent is differenced element by element from the same element gradients
// that the explicit solver assembles, so both paths share one constitutive
// routine and one element formulation. Both methods include the analytic
// derivative of the follower pressure. With method:'newton', each correction
// uses a fresh centered difference of the full physical element gradient
// and a double-precision factor. A failed pivot requires a load cutback.
//
// A stale tangent mislabels the stiff (volumetric) directions by the strain
// that has accumulated since it was formed; the error is amplified by the ratio of
// bulk to shear modulus, and at a ratio of 100 a strain of one per cent is
// already too much. The load path is therefore followed with the bulk modulus
// capped at `bulkStart` times the shear modulus, where increments of several
// per cent strain are harmless, and at full load the cap is raised in stages
// to the true value (a homotopy in the bulk modulus). Each stage starts from a
// fresh tangent and moves the solution only slightly. The state returned is
// an equilibrium of the true material: the cap only shapes the path to it.
// The capped material is softer in bulk, and at large strain it can lose
// stability where the true material does not. When a load level fails twice
// under the cap, the cap is raised at the last accepted state and the path
// goes on from there; later solves of the same model start from that cap.
//
// Scope: fixed or prescribed nodes, pressure on closed cavities (follower
// load), dead nodal loads and gravity, with or without a pressure schedule
// (each plateau is solved in turn and reported like an accepted plateau of
// the explicit path). Gas circuits, time-dependent pressure sources and the
// tetrahedral F-bar option stay with dynamic relaxation;
// `unsupportedReason()` says which one applies.
// Self-contact has no place in the potential: the static path runs without it
// and then asks the contact detector about the state it found. If surfaces
// touch there, the state is not accepted (`contactDetected`). The solver is
// put back to the state and loads the attempt started from, and dynamic
// relaxation repeats that load step with contact active (`contactRestart`).
//
// `scheduleSteps(opts)` is a generator, so a browser can advance the solve in
// short slices and redraw in between; `solve(opts)` runs it to the end.

import {SparseCholesky, UnsafePivotError} from './sparse-cholesky.js';

class UnresolvedTangentError extends RangeError {}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]*b[i]; return s; };

// Reject invalid continuation settings before mutating the model. In particular,
// multiplying a zero cap by any growth or multiplying a cap by one never ends.
function checkOptions(opts, tolerance) {
  if (opts.method != null && opts.method !== 'lbfgs' && opts.method !== 'newton')
    throw new RangeError("method must be 'lbfgs' or 'newton'.");
  for (const [name, value] of Object.entries({tolerance, pathTolerance: opts.pathTolerance ?? 1e-3,
    bulkStart: opts.bulkStart ?? 10, bulkGrowth: opts.bulkGrowth ?? Math.sqrt(10)})) {
    const lower = name === 'bulkGrowth' ? 1 : 0;
    if (!Number.isFinite(value) || value <= lower)
      throw new RangeError(name + ' must be finite and greater than ' + lower + '.');
  }
  for (const name of ['loadSteps','maxIterations','memory','refactorEvery','refactorAfter']) {
    const value = opts[name], lower = name === 'loadSteps' ? 1 : 0;
    if (value == null || (value === Infinity && name.startsWith('refactor'))) continue;
    if (!Number.isSafeInteger(value) || value < lower)
      throw new RangeError(name + ' must be an integer of at least ' + lower + '.');
  }
}

// On face (a,b,c) every vertex receives potential gradient
// p/6 (x_b - x_a) × (x_c - x_a). The three block columns of its
// derivative are the cross-product matrices of c-b, a-c and b-a.
// A closed oriented surface cancels the skew part of this Jacobian.
// Symmetrize face by face so the result can be scattered into either
// triangle of the sparse matrix, using only coordinate differences.
function addPressureBlock(K, nd, x, a, b, c, scale) {
  const u = scale*((x[a]-x[c]) + (x[b]-x[c]));
  const v = scale*((x[a+1]-x[c+1]) + (x[b+1]-x[c+1]));
  const w = scale*((x[a+2]-x[c+2]) + (x[b+2]-x[c+2]));
  const ab = a*nd+b, ba = b*nd+a;
  K[ab+1] -= w;      K[ba+nd] -= w;
  K[ab+2] += v;      K[ba+2*nd] += v;
  K[ab+nd] += w;     K[ba+1] += w;
  K[ab+nd+2] -= u;   K[ba+2*nd+1] -= u;
  K[ab+2*nd] -= v;   K[ba+2] -= v;
  K[ab+2*nd+1] += u; K[ba+nd+2] += u;
}

// If all three vertices stay in one prescribed coordinate plane, their
// area vector and every admissible variation of it are purely normal.
// The entire free/free contribution vanishes. Avoid adding long-range
// graph edges for such caps, while retaining all their reaction forces.
function constrainedPlane(x, fixed, a, b, c) {
  if (!fixed) return false;
  for (let i = 0; i < 3; i++) {
    const u = 3*a+i, v = 3*b+i, w = 3*c+i;
    if (fixed[u] && fixed[v] && fixed[w] && x[u] === x[v] && x[u] === x[w]) return true;
  }
  return false;
}

export class StaticSolver {
  constructor(solver) {
    const s = this.s = solver, mesh = solver.mesh;
    this.hex = s.elementType === 'hex';
    this.nen = this.hex ? 8 : 4;
    this.conn = this.hex ? mesh.hexes : mesh.tets;
    this.n = 3*s.N;
    this.chol = null;
    this.records = [];
  }

  /** Null when the case can be solved statically, otherwise the reason. */
  unsupportedReason() {
    const s = this.s;
    if (s.gasCircuits.size) return 'gas circuits are solved by dynamic relaxation';
    if (s.shellLoads.some(l => l.source)) return 'time-dependent pressure sources are solved by dynamic relaxation';
    if (!this.hex && s.useFBar) return 'the F-bar option has no strain energy to minimise';
    if (s._collapseDetected) return 'the current state was rejected';
    // A schedule may begin at zero and use the surface only on later plateaus.
    const scheduled = s._pressureSchedule.some(p => p !== 0);
    for (let i = 0; i < s.shellLoads.length; i++) {
      const load = s.shellLoads[i];
      if ((load.targetPressure || load.currentPressure || (scheduled && s._origTargetPressures[i])) &&
          !this._closed(load)) return 'a pressure load acts on an open surface';
    }
    return null;
  }

  // A pressure load has the potential -p V only on a closed surface: every
  // directed edge must be matched by its reverse.
  _closed(load) {
    if (load._closedSurface !== undefined) return load._closedSurface;
    const surf = this.s.mesh.surface, N = this.s.N, edges = new Map();
    for (const tri of load.triIndices) {
      for (let e = 0; e < 3; e++) {
        const a = surf[3*tri+e], b = surf[3*tri+(e+1)%3];
        const key = a < b ? a*N+b : b*N+a, sign = a < b ? 1 : -1;
        edges.set(key, (edges.get(key) ?? 0) + sign);
      }
    }
    let closed = load.triIndices.length > 0;
    for (const v of edges.values()) if (v !== 0) { closed = false; break; }
    return (load._closedSurface = closed);
  }

  _volume(load) {
    const surf = this.s.mesh.surface, x = this.s.x;
    // Use a vertex as the origin. World-space triple products can otherwise
    // cancel most of the cavity volume for small parts far from the origin.
    const o = 3*surf[3*load.triIndices[0]], ox = x[o], oy = x[o+1], oz = x[o+2];
    let v = 0;
    for (const tri of load.triIndices) {
      const a = 3*surf[3*tri], b = 3*surf[3*tri+1], c = 3*surf[3*tri+2];
      const bx=x[b]-ox, by=x[b+1]-oy, bz=x[b+2]-oz, cx=x[c]-ox, cy=x[c+1]-oy, cz=x[c+2]-oz;
      v -= (x[a]-ox)*(by*cz - bz*cy) + (x[a+1]-oy)*(bz*cx - bx*cz) + (x[a+2]-oz)*(bx*cy - by*cx);
    }
    return v / 6;                                    // triangles look into the cavity
  }

  _applyLoad(fraction) {
    const s = this.s;
    const loads = this._initialNodal ?? s._nodalRampStart;
    for (let i = 0; i < s.shellLoads.length; i++) {
      const load = s.shellLoads[i], start = this._initialPressure?.[i] ?? load.rampStartPressure;
      load.currentPressure = start*(1-fraction) + load.targetPressure*fraction;
    }
    for (let j = 0; j < this.n; j++) s._currentNodalLoads[j] = loads[j]*(1-fraction) + s.nodalLoads[j]*fraction;
  }

  // Potential and gradient at s.x. Returns false for an invalid state and
  // leaves the solver's rejection flags clear, since a rejected trial point of
  // a line search is not a rejected result.
  _evaluate() {
    const s = this.s;
    this.evaluations++;
    let valid;
    s._staticEvaluating = true;
    try { valid = s._assembleForces(0, true); }
    finally { s._staticEvaluating = false; }
    if (!valid) {
      s._collapseDetected = false; s._collapseReason = null; s._collapseStep = -1; s.invalidElementCount = 0;
      return false;
    }
    let energy = s.strainEnergy;
    const x = s.x, g = this.g, fixed = this.fixed;
    for (const load of s.shellLoads) if (load.currentPressure) energy -= load.currentPressure * this._volume(load);
    const gx = s.gravity[0], gy = s.gravity[1], gz = s.gravity[2], heavy = gx !== 0 || gy !== 0 || gz !== 0;
    // Work relative to the reference state avoids a large arbitrary energy
    // offset in the sufficient-decrease test when the coordinates are shifted.
    const X = s.X0;
    if (heavy) for (let i = 0; i < s.N; i++) energy -= s.realMass[i]*(gx*(x[3*i]-X[3*i]) + gy*(x[3*i+1]-X[3*i+1]) + gz*(x[3*i+2]-X[3*i+2]));
    if (this.deadLoads) for (let j = 0; j < this.n; j++) energy -= s._currentNodalLoads[j]*(x[j]-X[j]);
    for (let j = 0; j < this.n; j++) g[j] = fixed[j] ? 0 : -s.f[j];
    this.energy = energy;
    return Number.isFinite(energy);
  }

  // Attach each loaded triangle once to a solid containing its vertices.
  // A user-defined closing cap may span several solids. Give such faces
  // their own pressure-only elements so the sparse graph includes their
  // couplings. Padding slots have zero rows and columns.
  _mapPressureFaces() {
    const {s, conn, nen} = this, surf = s.mesh.surface;
    if (this._pressureLoads === s.shellLoads && (!this._hasVirtual || this._pressureFixed === this.fixed)) return;
    this._hasVirtual = false;
    const incidents = new Map(), faces = new Map(), extra = [];
    for (const load of s.shellLoads) for (const t of load.triIndices)
      incidents.set(surf[3*t], []);
    if (incidents.size) for (let i = 0; i < conn.length; i++) incidents.get(conn[i])?.push(i);
    for (const load of s.shellLoads) for (const t of load.triIndices) {
      const na = surf[3*t], nb = surf[3*t+1], nc = surf[3*t+2];
      let e = -1, a, b, c;
      for (const i of incidents.get(na)) {
        a = i % nen;
        b = c = -1;
        for (let j = 0; j < nen; j++) {
          if (conn[i-a+j] === nb) b = j;
          if (conn[i-a+j] === nc) c = j;
        }
        if (b >= 0 && c >= 0) { e = (i-a)/nen; break; }
      }
      if (e < 0) {
        this._hasVirtual = true;
        if (constrainedPlane(s.x, this.fixed, na, nb, nc)) continue;
        e = (conn.length + extra.length)/nen;
        extra.push(na, nb, nc);
        for (let j = 3; j < nen; j++) extra.push(nc);
        a = 0; b = 1; c = 2;
      }
      if (!faces.has(e)) faces.set(e, []);
      faces.get(e).push({load, a:3*a, b:3*b, c:3*c});
    }
    this._factorElements = conn;
    if (extra.length) {
      this._factorElements = new Uint32Array(conn.length + extra.length);
      this._factorElements.set(conn);
      this._factorElements.set(extra, conn.length);
    }
    this._pressureFaces = faces;
    this._pressureLoads = s.shellLoads;
    this._pressureFixed = this.fixed;
  }

  _elementTangent(e, Ke, fixed = null) {
    if (this._pressureLoads !== this.s.shellLoads) this._mapPressureFaces();
    const {nen, _xe:xe, _factorElements:conn} = this, nd = 3*nen, x = this.s.x;
    for (let a = 0; a < nen; a++) {
      const n = 3*conn[e*nen+a];
      xe[3*a] = x[n]; xe[3*a+1] = x[n+1]; xe[3*a+2] = x[n+2];
    }
    Ke.fill(0);
    if (e*nen < this.conn.length) {
      if (this.newton) this._newtonTangent(e, Ke, fixed);
      else this._preconditioner(e, Ke, fixed);
    }
    const faces = this._pressureFaces.get(e);
    if (faces) for (const {load, a, b, c} of faces) {
      const scale = load.currentPressure / 12;
      if (!scale) continue;
      addPressureBlock(Ke, nd, xe, a, b, c, scale);
      addPressureBlock(Ke, nd, xe, b, c, a, scale);
      addPressureBlock(Ke, nd, xe, c, a, b, scale);
    }
  }

  // Full numerical derivative, including the current mean pressure and
  // volumetric curvature. Only differentiate free coordinates. Reduce the
  // perturbation if either sample would leave the constitutive domain.
  _newtonTangent(e, Ke, fixed) {
    const {s, nen, conn, _xe:xe, _g0:minus, _g1:plus} = this, nd = 3*nen;
    const grad = this.hex ? s._hexElementGradient : s._tetElementGradient;
    const volume = this.hex ? s.hexV[e] : 6*s.V0[e];
    const h0 = Math.cbrt(Number.EPSILON) * Math.cbrt(volume);
    for (let j = 0; j < nd; j++) {
      if (fixed && fixed[3*conn[e*nen + ((j/3)|0)] + j%3]) continue;
      const base = xe[j];
      let h = h0, width = 0;
      for (let attempt = 0; attempt < 10; attempt++, h *= .5) {
        const hi = base+h, lo = base-h;
        if (!(hi > base && lo < base)) break;
        xe[j] = hi;
        const ok = grad.call(s, e, xe, plus);
        xe[j] = lo;
        if (ok && grad.call(s, e, xe, minus)) { width = hi-lo; break; }
      }
      xe[j] = base;
      if (!width) throw new UnresolvedTangentError('Cannot resolve a centered Newton tangent at element ' + e + '.');
      for (let i = 0; i < nd; i++) Ke[i*nd+j] = (plus[i]-minus[i])/width;
    }
    for (let i = 0; i < nd; i++) for (let j = 0; j < i; j++)
      Ke[i*nd+j] = Ke[j*nd+i] = .5*(Ke[i*nd+j]+Ke[j*nd+i]);
  }

  // L-BFGS preconditioner. The strain energy of an element is an isochoric
  // part plus V U(theta), theta being the element volume ratio, so its Hessian
  // is   H_iso + p Hess(V theta) + (U''/V) c c^T,   p = U'(theta), c = grad(V theta).
  // The first two terms are differenced from the element gradient with the
  // pressure p held fixed; the last is added in closed form. The middle term
  // carries the part of the initial-stress stiffness that belongs to the mean
  // stress, which thin pressurised walls need. At a trial state that violates
  // incompressibility p is far larger than any physical stress and that term
  // would swamp the tangent with indefinite noise, so p is limited to the
  // shear modulus in magnitude for this purpose.
  _preconditioner(e, Ke, fixed) {
    const s = this.s, nen = this.nen, nd = 3*nen, xe = this._xe, g0 = this._g0, g1 = this._g1, conn = this.conn;
    const grad = this.hex ? s._hexElementGradient : s._tetElementGradient;
    if (this.hex) {
      // One geometry and constitutive evaluation at each Gauss point
      // supplies both the zero- and unit-pressure gradients.
      if (!s._hexElementGradient(e, xe, g0, 0, g1)) return;
    } else if (!s._tetElementGradient(e, xe, g1, 1) || !s._tetElementGradient(e, xe, g0, 0)) return;
    const theta = s._elementTheta, c = this._c;
    for (let i = 0; i < nd; i++) c[i] = g1[i] - g0[i];
    const mats = s._staticTrial?.materials ?? s.materials;
    const mat = this.hex ? mats[s.hexMaterial[e]] : mats[s.tetMaterial[e]];
    const K = mat.bulk, limit = mat.effectiveShearModulus(), logTheta = Math.log(theta);
    const pressure = Math.max(-limit, Math.min(limit, K*logTheta/theta));
    if (pressure !== 0) for (let i = 0; i < nd; i++) g0[i] += pressure*c[i];
    const eps = this.eps, inv = 1/eps;
    for (let j = 0; j < nd; j++) {
      // The reduced Cholesky system reads free/free entries only. Skip
      // perturbations of eliminated DOFs, retaining their actual values
      // in the base state and in every free perturbation.
      if (fixed && fixed[3*conn[e*nen + ((j/3)|0)] + j%3]) continue;
      const keep = xe[j];
      xe[j] = keep + eps;
      const ok = grad.call(s, e, xe, g1, pressure);
      xe[j] = keep;
      if (ok) for (let i = 0; i < nd; i++) Ke[i*nd+j] = (g1[i] - g0[i])*inv;
    }
    const V = this.hex ? s.hexV[e] : s.V0[e];
    const curvature = K * Math.max(1 - logTheta, 0.1) / (theta*theta*V);
    for (let i = 0; i < nd; i++) {
      for (let j = 0; j < i; j++) Ke[i*nd+j] = Ke[j*nd+i] = 0.5*(Ke[i*nd+j] + Ke[j*nd+i]) + curvature*c[i]*c[j];
      Ke[i*nd+i] += curvature*c[i]*c[i];
    }
  }

  *_factorSteps() {
    const t0 = performance.now();
    try {
      yield* this.chol.factorSteps((e, Ke) => this._elementTangent(e, Ke, this.fixed), this.fixed, this.sliceMs, !this.newton);
    } finally { this.factorSeconds += (performance.now() - t0)/1000; }
    this.factorisations++;
    this.pivotRepairs += this.chol.pivotRepairs;
    this.memory.length = 0;
  }

  // d = -H g, two-loop recursion with the Cholesky solve as initial inverse Hessian.
  _direction(d) {
    const mem = this.memory, alpha = this._alpha;
    d.set(this.g);
    for (let i = mem.length - 1; i >= 0; i--) {
      const a = alpha[i] = mem[i].rho * dot(mem[i].s, d), y = mem[i].y;
      for (let j = 0; j < this.n; j++) d[j] -= a*y[j];
    }
    this.chol.solve(d, d);
    for (let i = 0; i < mem.length; i++) {
      const c = alpha[i] - mem[i].rho * dot(mem[i].y, d), sv = mem[i].s;
      for (let j = 0; j < this.n; j++) d[j] += c*sv[j];
    }
    const fixed = this.fixed;
    for (let j = 0; j < this.n; j++) d[j] = fixed[j] ? 0 : -d[j];
  }

  // One load level: iterate from s.x to equilibrium. Returns the iteration count or -1.
  // Yields {phase, ...} while it works.
  *_equilibrate(tolerance, maxIterations) {
    const s = this.s, n = this.n, x = s.x, g = this.g, d = this._d, x0 = this._x0, gOld = this._gOld;
    if (!this._evaluate()) return -1;
    s._updateForceDiagnostics();
    s.uMax = s._maxDisplacement();
    // A zero-load plateau or an exact warm start needs no tangent. Keep
    // _needFactor set until the first correction actually needs the matrix.
    if (s.relativeResidual < tolerance) return 0;
    if (maxIterations === 0) return -1;
    let sinceFactor = this._sinceFactor;
    for (let it = 0; it <= maxIterations; it++) {
      if (s.relativeResidual < tolerance) return it;
      if (it === maxIterations) break;
      if (this.newton || this._needFactor || sinceFactor >= this.refactorEvery) {
        try {
          for (const done of this._factorSteps()) yield {phase: 'tangent', fraction: done};
        } catch (err) {
          // Retry a smaller load step. No modified factor supplies a
          // Newton correction, even during a failed or retried level.
          if (!this.newton || !(err instanceof UnsafePivotError || err instanceof UnresolvedTangentError)) throw err;
          this.rejectedTangents++;
          this.lastTangentRejection = err.message;
          return -1;
        }
        this._needFactor = false;
        sinceFactor = this._sinceFactor = 0;
      }
      if (sinceFactor > 0) this.tangentReuses++;
      this._direction(d);
      let slope = dot(g, d);
      if (!(slope < 0)) {
        this.memory.length = 0;
        this._direction(d);
        slope = dot(g, d);
        if (!(slope < 0)) return -1;
      }
      const e0 = this.energy;
      x0.set(x); gOld.set(g);
      let step = 1, accepted = false;
      for (let trial = 0; trial < 14; trial++) {
        for (let j = 0; j < n; j++) x[j] = x0[j] + step*d[j];
        if (this._evaluate() && this.energy <= e0 + 1e-4*step*slope + 1e-12*Math.abs(e0)) { accepted = true; break; }
        step *= 0.5;
      }
      if (!accepted) {
        x.set(x0);
        if (!this._evaluate()) return -1;
        if (sinceFactor === 0 && this.memory.length === 0) return -1;   // a fresh tangent did not help
        for (const done of this._factorSteps()) yield {phase: 'tangent', fraction: done};
        sinceFactor = this._sinceFactor = 0;
        continue;
      }
      s._updateForceDiagnostics();
      s.uMax = s._maxDisplacement();
      if (this.trace) this.trace({iteration: it, relativeResidual: s.relativeResidual, step, energy: this.energy, decrease: e0 - this.energy, slope, pairs: this.memory.length});
      if (this.memorySize) {
        // Reuse discarded pairs across tangent refreshes. Write only to
        // the spare slot until curvature passes, so a rejected update
        // cannot overwrite an active pair. The pool grows lazily.
        const slot = this._nextPair;
        const pair = this._pairs[slot] ??= {s:new Float64Array(n), y:new Float64Array(n), rho:0};
        const sv = pair.s, yv = pair.y;
        let sy = 0, yy = 0, ss = 0;
        for (let j = 0; j < n; j++) { const a = step*d[j], b = g[j] - gOld[j]; sv[j] = a; yv[j] = b; sy += a*b; yy += b*b; ss += a*a; }
        if (sy > 1e-10*Math.sqrt(yy*ss)) {
          pair.rho = 1/sy;
          this.memory.push(pair);
          if (this.memory.length > this.memorySize) this.memory.shift();
          this._nextPair = (slot + 1) % (this.memorySize + 1);
        }
      }
      sinceFactor++;
      this._sinceFactor = sinceFactor;
      this.iterations++;
      yield {phase: 'iterate', iteration: it + 1, relativeResidual: s.relativeResidual};
    }
    return -1;
  }

  /**
   * Solve at the current load targets, starting from the current state.
   * opts: method ('lbfgs' by default or 'newton' for a full numerical Newton tangent).
   *       Newton disables BFGS memory, tangent reuse and bulk continuation.
   *       Both methods use Armijo backtracking and adaptive load steps.
   *       tolerance (relative force residual, default: the solver's forceTolerance / 10),
   *       loadSteps (first increment is 1/loadSteps; default 4), maxIterations (per level, default 60),
   *       memory (BFGS pairs, default 20), refactorEvery (iterations within a level, default 30),
   *       Leaving refactorEvery unset also enables one fresh-factor retry
   *       after a stalled bulk ramp. An explicit cadence is always honoured.
   *       refactorAfter (renew the tangent after a level that took more iterations, default 15),
   *       bulkContinuation (default true), bulkStart (first cap on K/G0, default 10), bulkGrowth (default sqrt 10),
   *       raiseCapOnFailure (default true: after two failed attempts at a level the cap is raised),
   *       pathTolerance (residual on the way, default 1e-3), onProgress(record),
   *       sliceMs (for `steps`: yield during a factorisation about this often).
   */
  solve(opts = {}) {
    const run = this.scheduleSteps(opts);
    let r;
    while (!(r = run.next()).done);
    return r.value;
  }

  /**
   * All plateaus of the solver's pressure schedule, or the single target when
   * there is none. After each plateau the solver is left exactly as the
   * explicit path leaves it at an accepted plateau, and a record
   * {phase: 'plateau', index, pressurePa, result} is yielded; the interface
   * takes its sample there. Returns the result of the last plateau solved.
   */
  *scheduleSteps(opts = {}) {
    const s = this.s;
    if (!s._pressureSchedule.length) return yield* this.steps(opts);
    const plateaus = [];
    const snapshot = () => structuredClone(plateaus);
    for (;;) {
      const result = yield* this.steps(opts);
      if (!result.converged) { result.plateaus = snapshot(); return result; }
      const index = s._scheduleIdx, last = index === s._pressureSchedule.length - 1;
      s._scheduleAdvanced = true;
      s._acceptedPlateauStep = s.totalSteps;
      s.converged = last;
      const plateau = {index, pressurePa: s._pressureSchedule[index], iterations: result.iterations, seconds: result.seconds};
      if (result.bulkRefactorRetry) plateau.bulkRefactorRetry = structuredClone(result.bulkRefactorRetry);
      plateaus.push(plateau);
      result.plateaus = snapshot();
      yield {phase: 'plateau', index, pressurePa: s._pressureSchedule[index], result:structuredClone(result)};
      if (last) { s.converged = true; return result; }
      s._applyScheduleEntry(++s._scheduleIdx);
    }
  }

  /**
   * The solve as a generator: yields progress records, returns the result of `solve`.
   * If the bulk-modulus ramp at full load fails, the capped load path has no
   * full-stiffness state to hand on and one attempt returns at zero load. The
   * path is then repeated from the starting state with a tenfold higher first
   * cap, at most three times; a first cap at or above K/G0 applies no cap at all.
   * An attempt that converges is returned unchanged, so results that needed no
   * restart are identical to those of v0.22.1.
   */
  *steps(opts = {}) {
    const tAll = performance.now();
    let result = yield* this._attempt(opts);
    if (opts.method === 'newton' || !(opts.bulkContinuation ?? true) || opts.restartOnBulkFailure === false) return result;
    const restarts = [];
    let first = Math.max(opts.bulkStart ?? 10, 1e-300);
    while (result.bulkRampFailed && !result.contactDetected && restarts.length < 3) {
      restarts.push({bulkStart: first, iterations: result.iterations, seconds: result.seconds});
      first *= 10;
      yield {phase: 'restart', bulkStart: first, attempt: restarts.length + 1};
      result = yield* this._attempt({...opts, bulkStart: first});
    }
    if (restarts.length) { result.bulkRestarts = restarts; result.seconds = (performance.now() - tAll)/1000; }
    return result;
  }

  /** One pass of the load path and bulk-modulus ramp. */
  *_attempt(opts = {}) {
    const s = this.s, n = this.n, t0 = performance.now();
    const reason = this.unsupportedReason();
    if (reason) throw new Error('Static solve unavailable: ' + reason + '.');
    const tolerance = opts.tolerance ?? s.forceTolerance/10;
    checkOptions(opts, tolerance);
    const maxIterations = opts.maxIterations ?? 60;
    this.newton = opts.method === 'newton';
    this.memorySize = this.newton ? 0 : opts.memory ?? 20;
    this.refactorEvery = opts.refactorEvery ?? 30;
    this.refactorAfter = opts.refactorAfter ?? 15;
    this.sliceMs = opts.sliceMs ?? Infinity;
    this.trace = opts.trace ?? null;
    this.eps = 2e-5 * (s.mesh.voxelSize || s.characteristicLength || 1e-3);
    const nd = 3*this.nen;
    this._xe = new Float64Array(nd); this._g0 = new Float64Array(nd); this._g1 = new Float64Array(nd); this._c = new Float64Array(nd);
    this.g = new Float64Array(n); this._d = new Float64Array(n); this._x0 = new Float64Array(n); this._gOld = new Float64Array(n);
    this._alpha = new Float64Array(this.memorySize + 1);
    this.memory = [];
    this._pairs = []; this._nextPair = 0;
    this._needFactor = true; this._sinceFactor = 0;
    this.fixed = new Uint8Array(n);
    for (let i = 0; i < s.N; i++) {
      const held = s._fixedMask ? s._fixedMask[i] : s.fixedNodes.has(i);
      for (let dd = 0; dd < 3; dd++) {
        const j = 3*i+dd;
        if (held || s._dofMask[j]) this.fixed[j] = 1;
        if (s._dofMask[j]) s.x[j] = s.X0[j] + s._dofValues[j];
      }
    }
    this._mapPressureFaces();
    const single = !this.newton;
    if (!this.chol || this.chol.elements !== this._factorElements || this.chol.single !== single)
      this.chol = new SparseCholesky(s.N, this._factorElements, this.nen, {lattice: s.mesh.nodeLattice ?? null, single});
    // A restart or later pressure plateau starts at the currently applied
    // loads. The dynamic ramp starts may still describe the very first ramp.
    this._initialNodal = s._currentNodalLoads.slice();
    this._initialPressure = s.shellLoads.map(load => load.currentPressure);
    this.deadLoads = s.nodalLoads.some(Boolean) || this._initialNodal.some(Boolean);
    this.iterations = this.evaluations = this.factorisations = this.pivotRepairs = this.capRaises = 0;
    this.tangentReuses = 0;
    let bulkRefactorRetry = null, bulkRampFailed = false;
    this.rejectedTangents = 0;
    this.lastTangentRejection = null;
    this.factorSeconds = 0;
    this.records = [];
    s.staticSolve = null;
    s.converged = false; s._equilibriumCount = 0;
    s._scheduleAdvanced = false; s._acceptedPlateauStep = null;
    const vStart = s.v.slice(), initialKE = s.kineticEnergy, initialMotion = s.relativeMotion;
    s.v.fill(0);
    s.kineticEnergy = s.relativeKinetic = s.relativeMotion = 0;
    const start = Float64Array.from(s.x);
    let done = 0, increment = 1/Math.max(1, opts.loadSteps ?? 4), failures = 0;
    let xDone = start, xBefore = null, fractionBefore = 0, ok = true;
    // A successful homotopy level may still be unbalanced at the true bulk
    // modulus. Only hand a full-stiffness state to dynamic relaxation.
    let xDoneCapped = false;
    // bulk-modulus homotopy: cap K at ratio * G0 for every material
    // A solve can pause between levels. Its material definitions may be
    // shared by other studies and read by setup/export code while paused.
    // Keep only a local bulk override. The constitutive method consumes
    // each stress buffer synchronously, before the next yield.
    const mats = s.materials.map(m => Object.create(m, {bulk:{value:m.bulk, writable:true}}));
    const trueBulk = mats.map(m => m.bulk), shear = mats.map(m => m.effectiveShearModulus());
    const capBulk = ratio => {
      let capped = false;
      for (let i = 0; i < mats.length; i++) {
        const k = Math.min(trueBulk[i], ratio*shear[i]);
        if (k < trueBulk[i]) capped = true;
        if (k !== mats[i].bulk) s._roundoffByNode = null;
        mats[i].bulk = k;
      }
      return capped;
    };
    // A cap that failed on an earlier solve of this model is not tried again (see the load path below).
    let ratio = Math.max(opts.bulkStart ?? 10, this._bulkCapLearned ?? 0);
    // Keep even a growth request one ulp above unity bounded. Limit a
    // nominal bulk ramp to 64 stages and report any adjusted multiplier.
    const requestedGrowth = opts.bulkGrowth ?? Math.sqrt(10);
    let growth = requestedGrowth;
    if (!this.newton && (opts.bulkContinuation ?? true)) {
      for (let i = 0; i < mats.length; i++) {
        const logSpan = Math.log(trueBulk[i]) - Math.log(shear[i]) - Math.log(ratio);
        growth = Math.max(growth, Math.exp(logSpan/64));
      }
    }
    const loose = Math.max(tolerance, opts.pathTolerance ?? 1e-3);
    const nextRatio = (current, multiplier) => {
      const next = current * multiplier;
      if (next <= current) throw new RangeError('bulkGrowth is too small to increase this bulk modulus cap.');
      return next;
    };
    let capped = false, finished = false;
    s._staticTrial = {materials:mats};
    try {
      capped = !this.newton && (opts.bulkContinuation ?? true) ? capBulk(ratio) : false;
      while (done < 1) {
        const target = done + increment >= 1 - 1e-12 ? 1 : done + increment;
        if (target <= done) { ok = false; break; }
        const levelTolerance = target >= 1 && !capped ? tolerance : loose;
        this._applyLoad(target);
        // secant predictor from the last two accepted levels
        let predicted = false;
        if (xBefore && done > fractionBefore) {
          const r = (target - done)/(done - fractionBefore);
          for (let j = 0; j < n; j++) s.x[j] = xDone[j] + (this.fixed[j] ? 0 : r*(xDone[j] - xBefore[j]));
          predicted = true;
        } else s.x.set(xDone);
        let its = yield* this._equilibrate(levelTolerance, maxIterations);
        if (its < 0 && predicted) { s.x.set(xDone); this._needFactor = true; its = yield* this._equilibrate(levelTolerance, maxIterations); }
        if (its < 0) {
          s.x.set(xDone);
          this._needFactor = true;
          increment /= 2;
          failures++;
          if (capped && failures >= 2 && (opts.raiseCapOnFailure ?? true)) {
            // The capped material is softer in bulk than the true one, and at large strain it can lose
            // stability where the true one does not. After two failed attempts at a level, raise the cap
            // at the last accepted state and go on from there; the cap that failed is remembered.
            this.capRaises++;
            let settled = false;
            while (capped && !settled) {
              ratio = nextRatio(ratio, growth);
              capped = capBulk(ratio);
              this._bulkCapLearned = capped ? ratio : 1e30;
              this._applyLoad(done);
              s.x.set(xDone);
              this._needFactor = true;
              settled = (yield* this._equilibrate(loose, maxIterations)) >= 0;
            }
            if (settled) { xDone = Float64Array.from(s.x); xDoneCapped = capped; xBefore = null; failures = 0; }
            else { s.x.set(xDone); this._needFactor = true; }
            continue;
          }
          if (failures > 8) { ok = false; break; }
          continue;
        }
        failures = 0;
        xBefore = xDone; fractionBefore = done;
        xDone = Float64Array.from(s.x); xDoneCapped = capped; done = target;
        const record = {loadFraction: done, bulkRatioCap: capped ? ratio : null, iterations: its, relativeResidual: s.relativeResidual, seconds: (performance.now() - t0)/1000};
        this.records.push(record);
        opts.onProgress?.({...record});
        yield {phase: 'level', ...record};
        if (its <= 12) increment *= 1.5;
        if (its > this.refactorAfter) this._needFactor = true;      // the tangent has aged: renew it for the next level
      }
      // raise the cap to the true bulk modulus at full load
      while (ok && capped) {
        const before = ratio, reuses = this.tangentReuses, startIterations = this.iterations;
        ratio = nextRatio(ratio, growth);
        capped = capBulk(ratio);
        this._needFactor = true;
        let its = yield* this._equilibrate(capped ? loose : tolerance, maxIterations);
        if (its < 0 && growth > 1.2) {
          // a smaller stage from the last good state
          s.x.set(xDone);
          ratio = nextRatio(before, Math.sqrt(growth));
          capped = capBulk(ratio);
          this._needFactor = true;
          its = yield* this._equilibrate(capped ? loose : tolerance, maxIterations);
        }
        // A stale preconditioner can keep missing the evolving volumetric
        // directions, even after cutting back the bulk increment. If the
        // ordinary attempts failed with tangent reuse, restart the nominal
        // stage once from the last accepted field. Rebuild at every correction
        // for the remainder of this ramp. The same load, Armijo test, per-stage
        // iteration limit and force tolerances apply. Never override an explicit
        // cadence or grant this retry to a failed fresh-factor solve.
        if (its < 0 && opts.refactorEvery == null && this.tangentReuses > reuses && !bulkRefactorRetry) {
          s.x.set(xDone);
          ratio = nextRatio(before, growth);
          capped = capBulk(ratio);
          this.refactorEvery = 1;
          this._needFactor = true;
          bulkRefactorRetry = {
            fromBulkRatioCap: before, bulkRatioCap: capped ? ratio : null,
            priorIterations: this.iterations - startIterations, reusedTangents: this.tangentReuses - reuses,
            refactorEvery: 1, stageAccepted: false,
          };
          its = yield* this._equilibrate(capped ? loose : tolerance, maxIterations);
          bulkRefactorRetry.stageAccepted = its >= 0;
        }
        if (its < 0) { ok = false; break; }
        xDone = Float64Array.from(s.x); xDoneCapped = capped;
        const record = {loadFraction: 1, bulkRatioCap: capped ? ratio : null, iterations: its, relativeResidual: s.relativeResidual, seconds: (performance.now() - t0)/1000};
        if (bulkRefactorRetry) record.refactorEvery = 1;
        this.records.push(record);
        opts.onProgress?.({...record});
        yield {phase: 'level', ...record};
      }
      finished = true;
    } finally {
      this._pairs = [];
      this.memory.length = 0;
      s._staticTrial = null;
      // The unloaded noise estimate depends on K. Never cache a capped
      // material's estimate into a subsequent full-material acceptance test.
      s._roundoffByNode = null;
      if (!finished) {
        // Generator cancellation and callback errors must not leave a trial
        // deformation or reactions computed with the temporary material.
        s.x.set(start); s.v.set(vStart);
        s.kineticEnergy = initialKE; s.relativeMotion = initialMotion;
        s._currentNodalLoads.set(this._initialNodal);
        for (let i = 0; i < this._initialPressure.length; i++)
          s.shellLoads[i].currentPressure = this._initialPressure[i];
        this._refresh();
      }
    }
    if (!ok) {
      // If restoring the true stiffness failed, the latest full-stiffness
      // state was the start of this plateau. Restart there with the actual
      // initial loads, preserving earlier equilibria and the current target.
      if (xDoneCapped) { xDone = start; done = 0; bulkRampFailed = true; }
      s.x.set(xDone); this._applyLoad(done);
      for (const load of s.shellLoads) { load.rampStartPressure = load.currentPressure; load.rampedSteps = 0; }
      s._nodalRampStart.set(s._currentNodalLoads); s._nodalRampedSteps = 0;
      s.rampedSteps = 0;
    }
    // Leave the solver in the state the explicit path would report at rest.
    s.v.fill(0);
    s.kineticEnergy = 0; s.relativeKinetic = 0; s.relativeMotion = 0;
    if (ok) {
      for (const load of s.shellLoads) load.rampedSteps = s.rampSteps;
      s._nodalRampedSteps = s.rampSteps;
      s.rampedSteps = s.rampSteps + s.keHistory.length + 1;
    }
    const assembled = this._refresh();
    s.relativeKinetic = 0;
    s.keHistory.fill(0); s.uHistory.fill(s.uMax);
    const contactDetected = !!(s.useContact && s.contact && s.contact.lastContactCount > 0);
    let contactRestart = false;
    if (contactDetected && ok) {
      // The candidate was found without contact forces, so its surfaces may
      // already have crossed. The proximity penalty is unsigned and would then
      // push them further through. Give dynamic relaxation the state and the
      // loads this attempt started from, so that it ramps into contact.
      s.x.set(start);
      this._applyLoad(0);
      for (const load of s.shellLoads) { load.rampStartPressure = load.currentPressure; load.rampedSteps = 0; }
      s._nodalRampStart.set(s._currentNodalLoads); s._nodalRampedSteps = 0;
      s.rampedSteps = 0;
      done = 0; contactRestart = true;
      this._refresh();
      s.relativeKinetic = 0;
      s.uHistory.fill(s.uMax);
    }
    s.converged = ok && assembled && !contactDetected && s.relativeResidual < Math.min(tolerance,s.forceTolerance) && s.invalidElementCount === 0;
    s._equilibriumCount = s.converged ? s.convergenceHoldSteps : 0;
    const result = {
      method: this.newton ? 'static (numerical Newton, sparse Cholesky tangent)' : 'static (L-BFGS, sparse Cholesky tangent)',
      step: s.totalSteps, converged: s.converged, completed: ok, contactDetected, loadFractionReached: done,
      loadLevels: this.records.length, iterations: this.iterations, forceEvaluations: this.evaluations,
      factorisations: this.factorisations, pivotRepairs: this.pivotRepairs, bulkCapRaises: this.capRaises, factorSeconds: this.factorSeconds,
      rejectedTangents: this.rejectedTangents, lastTangentRejection: this.lastTangentRejection,
      factorEntries: this.chol.factorEntries, factorMemoryBytes: this.chol.memoryBytes(),
      relativeResidual: s.relativeResidual, tolerance, seconds: (performance.now() - t0)/1000, levels: this.records,
    };
    if (bulkRefactorRetry) result.bulkRefactorRetry = bulkRefactorRetry;
    if (bulkRampFailed) result.bulkRampFailed = true;
    if (contactRestart) result.contactRestart = true;
    if (growth > requestedGrowth) result.adjustedBulkGrowth = growth;
    s.staticSolve = result;
    return result;
  }

  _refresh() {
    this.s._staticEvaluating = true;
    try { return this.s.refreshReportedState(); }
    finally { this.s._staticEvaluating = false; }
  }
}
