// Sparse Cholesky factorisation for a symmetric positive-definite matrix
// assembled from finite elements with three unknowns per node.
//
// Ordering: nested dissection of the node graph (two nodes are adjacent when
// they share an element). A region is split by a breadth-first level set:
// nodes of one level touch only their own and the two neighbouring levels, so
// a level separates what lies before it from what lies after it. The sweep
// starts from an end face of the region (the nodes on the lowest grid plane
// along x, y or z, whichever gives the deepest sweep), so that on the
// thin-walled parts Sigma meshes a level is a cross-section of the wall: a
// ring around a tube, a line across a band. Without grid indices the sweep
// starts from a far end of the region instead.
// Numeric phase: multifrontal, one dense front per dissection block; the
// Schur complement of a block is passed to its parent on a stack.
//
// The factor is used as a preconditioner and for Newton-type corrections in
// static-solver.js. A pivot that is not safely positive is replaced by the
// largest diagonal entry seen (the unknown is then left almost untouched);
// the count is reported in `pivotRepairs`. A strict Newton factorization
// requests rejection instead, so it never solves a modified system.

const DEFAULT_LEAF = 48;

export class UnsafePivotError extends Error {
  constructor(dof, value) {
    super('Unsafe Cholesky pivot at degree of freedom ' + dof + ': ' + value);
    this.dof = dof;
    this.value = value;
  }
}

export class SparseCholesky {
  /**
   * @param {number} nodeCount
   * @param {ArrayLike<number>} elements node indices, `nodesPerElement` per element
   * @param {number} nodesPerElement
   * @param {{leafSize?:number, lattice?:ArrayLike<number>, single?:boolean}} [opts] lattice: three integer grid
   *   indices per node; single: keep the factor in single precision (half the memory, ample for a preconditioner)
   */
  constructor(nodeCount, elements, nodesPerElement, opts = {}) {
    if (!Number.isSafeInteger(nodeCount) || nodeCount < 1) throw new Error('SparseCholesky needs a positive integer node count.');
    if (!Number.isSafeInteger(nodesPerElement) || nodesPerElement < 1 || elements.length % nodesPerElement)
      throw new Error('Element list does not match the number of nodes per element.');
    for (let i = 0; i < elements.length; i++)
      if (!Number.isInteger(elements[i]) || elements[i] < 0 || elements[i] >= nodeCount)
        throw new Error('Element list refers to a node that does not exist.');
    const leafSize = opts.leafSize ?? DEFAULT_LEAF;
    if (!Number.isSafeInteger(leafSize) || leafSize < 1) throw new Error('SparseCholesky needs a positive integer leafSize.');
    this.N = nodeCount;
    this.nen = nodesPerElement;
    this.elements = elements;
    this.E = elements.length / nodesPerElement;
    this.pivotRepairs = 0;
    this._factored = false;
    this.single = !!opts.single;
    if (opts.lattice && opts.lattice.length !== 3*nodeCount) throw new Error('SparseCholesky needs three grid indices per node.');
    this._analyse(leafSize, opts.lattice ?? null);
  }

  _analyse(leafSize, lat) {
    const N = this.N, nen = this.nen, el = this.elements, E = this.E;
    // node graph in compressed rows
    const nodeElemStart = new Int32Array(N + 1);
    for (let i = 0; i < el.length; i++) nodeElemStart[el[i]+1]++;
    for (let i = 0; i < N; i++) nodeElemStart[i+1] += nodeElemStart[i];
    const nodeElem = new Int32Array(el.length), fillAt = nodeElemStart.slice(0, N);
    for (let e = 0; e < E; e++) for (let a = 0; a < nen; a++) nodeElem[fillAt[el[e*nen+a]]++] = e;
    const adjStart = new Int32Array(N + 1), seen = new Int32Array(N).fill(-1);
    let adj = new Int32Array(Math.max(16, 8*N)), na = 0;
    for (let i = 0; i < N; i++) {
      seen[i] = i;
      for (let q = nodeElemStart[i]; q < nodeElemStart[i+1]; q++) {
        const e = nodeElem[q];
        for (let a = 0; a < nen; a++) {
          const j = el[e*nen+a];
          if (seen[j] === i) continue;
          seen[j] = i;
          if (na === adj.length) { const grown = new Int32Array(2*adj.length); grown.set(adj); adj = grown; }
          adj[na++] = j;
        }
      }
      adjStart[i+1] = na;
    }
    const order = new Int32Array(N), tmp = new Int32Array(N);
    for (let i = 0; i < N; i++) order[i] = i;
    const region = new Int32Array(N).fill(-1), level = new Int32Array(N), queue = new Int32Array(N), keep = new Int32Array(N);
    let regionId = 0;
    // breadth-first levels inside the current region from the first `count`
    // entries of the queue; returns [reached, number of levels]
    const bfs = (count, id) => {
      let head = 0, tail = count, levels = 1;
      for (let q = 0; q < count; q++) { level[queue[q]] = 0; region[queue[q]] = -2 - id; }
      while (head < tail) {
        const i = queue[head++], next = level[i] + 1;
        for (let q = adjStart[i]; q < adjStart[i+1]; q++) {
          const j = adj[q];
          if (region[j] !== id) continue;
          region[j] = -2 - id; level[j] = next; queue[tail++] = j;
          if (next + 1 > levels) levels = next + 1;
        }
      }
      for (let q = 0; q < tail; q++) region[queue[q]] = id;
      return [tail, levels];
    };
    const fronts = [];
    const dissect = (lo, hi) => {
      const n = hi - lo;
      if (n <= leafSize) { fronts.push({lo, hi, kids: []}); return fronts.length - 1; }
      const id = regionId++;
      for (let q = lo; q < hi; q++) region[order[q]] = id;
      // Candidate sweeps: from the lowest grid plane along each axis when grid
      // indices are known, otherwise from a far end of the region. The sweep
      // whose best level makes the cheapest balanced separator is kept.
      const scoreCut = (reached, levels) => {
        const hist = new Int32Array(levels);
        for (let q = 0; q < reached; q++) hist[level[queue[q]]]++;
        let below = hist[0], best = Infinity, at = -1;
        for (let c = 1; c < levels - 1; c++) {
          const above = n - below - hist[c];
          if (Math.min(below, above) >= 0.2*n) {
            const score = hist[c] * (1 + 2*Math.abs(below - above)/n);
            if (score < best) { best = score; at = c; }
          }
          below += hist[c];
        }
        return [best, at];
      };
      let cut = -1, bestScore = Infinity, connected = true;
      const tryStart = count => {
        const [reached, levels] = bfs(count, id);
        if (reached !== n) { connected = false; return; }
        const [score, at] = scoreCut(reached, levels);
        if (score < bestScore) { bestScore = score; cut = at; for (let q = lo; q < hi; q++) keep[order[q]] = level[order[q]]; }
      };
      if (lat) {
        for (let axis = 0; axis < 3 && connected; axis++) {
          let mn = Infinity, count = 0;
          for (let q = lo; q < hi; q++) { const c = lat[3*order[q]+axis]; if (c < mn) mn = c; }
          for (let q = lo; q < hi; q++) if (lat[3*order[q]+axis] === mn) queue[count++] = order[q];
          tryStart(count);
        }
      } else {
        queue[0] = order[lo];
        let [reached] = bfs(1, id);
        if (reached === n) { queue[0] = queue[reached - 1]; [reached] = bfs(1, id); queue[0] = queue[reached - 1]; tryStart(1); }
        else connected = false;
      }
      // Multi-seed sweeps can mask disconnected components on a shared
      // lattice plane. Check before allocating an unpartitioned dense front.
      if (lat && connected && cut < 0) {
        queue[0] = order[lo];
        connected = bfs(1, id)[0] === n;
      }
      if (!connected) {
        // Group whole components on the lighter side. Peeling off only the
        // first component gives linear recursion depth for fragmented meshes.
        let leftSize = 0, rightSize = 0;
        for (let q = lo; q < hi; q++) {
          if (region[order[q]] !== id) continue;
          queue[0] = order[q];
          const [reached] = bfs(1, id);
          const side = leftSize <= rightSize ? 0 : 2;
          for (let z = 0; z < reached; z++) {
            keep[queue[z]] = side;
            region[queue[z]] = -1;
          }
          if (side === 0) leftSize += reached; else rightSize += reached;
        }
        cut = 1;
      } else if (cut < 0) { fronts.push({lo, hi, kids: []}); return fronts.length - 1; }
      for (let q = lo; q < hi; q++) level[order[q]] = keep[order[q]];
      let w = lo;
      for (let q = lo; q < hi; q++) if (level[order[q]] < cut) tmp[w++] = order[q];
      const mid = w;
      for (let q = lo; q < hi; q++) if (level[order[q]] > cut) tmp[w++] = order[q];
      const sep = w;
      for (let q = lo; q < hi; q++) if (level[order[q]] === cut) tmp[w++] = order[q];
      for (let q = lo; q < hi; q++) order[q] = tmp[q];
      const left = dissect(lo, mid), right = dissect(mid, sep);
      fronts.push({lo: sep, hi, kids: [left, right]});
      return fronts.length - 1;
    };
    dissect(0, N);
    const nf = fronts.length;
    const owner = new Int32Array(N);
    for (let t = 0; t < nf; t++) for (let q = fronts[t].lo; q < fronts[t].hi; q++) owner[order[q]] = t;
    // An element belongs to the front that eliminates its first node; its other
    // nodes are then owned by that front or by its ancestors.
    const start = new Int32Array(nf + 1);
    const elemFront = new Int32Array(E);
    for (let e = 0; e < E; e++) {
      let t = nf;
      for (let a = 0; a < nen; a++) { const o = owner[el[e*nen+a]]; if (o < t) t = o; }
      elemFront[e] = t; start[t+1]++;
    }
    for (let t = 0; t < nf; t++) start[t+1] += start[t];
    const elemList = new Int32Array(E), cursor = start.slice(0, nf);
    for (let e = 0; e < E; e++) elemList[cursor[elemFront[e]]++] = e;
    const stamp = new Int32Array(N).fill(-1);
    let factorEntries = 0, maxFront = 0, stackPeak = 0, stackTop = 0;
    const stackAt = new Float64Array(nf);
    for (let t = 0; t < nf; t++) {
      const f = fronts[t], bnd = [];
      f.own = order.slice(f.lo, f.hi);
      for (const n of f.own) stamp[n] = t;
      const add = n => { if (stamp[n] !== t) { stamp[n] = t; bnd.push(n); } };
      for (let q = start[t]; q < start[t+1]; q++) { const e = elemList[q]; for (let a = 0; a < nen; a++) add(el[e*nen+a]); }
      for (const k of f.kids) for (const n of fronts[k].bnd) add(n);
      for (const n of bnd) if (owner[n] <= t) throw new Error('SparseCholesky: the dissection is not a separator tree.');
      f.bnd = Int32Array.from(bnd);
      f.elemLo = start[t]; f.elemHi = start[t+1];
      f.no = 3*f.own.length; f.m = 3*(f.own.length + bnd.length);
      f.dofs = new Int32Array(f.m);
      for (let i = 0; i < f.own.length; i++) for (let d = 0; d < 3; d++) f.dofs[3*i+d] = 3*f.own[i]+d;
      for (let i = 0; i < bnd.length; i++) for (let d = 0; d < 3; d++) f.dofs[f.no+3*i+d] = 3*bnd[i]+d;
      factorEntries += f.m*f.no - f.no*(f.no-1)/2;
      if (f.m > maxFront) maxFront = f.m;
      // update-matrix stack: the two children are consumed, then this front's update is pushed
      if (f.kids.length) stackTop = stackAt[f.kids[0]];
      stackAt[t] = stackTop;
      const nb = f.m - f.no;
      stackTop += nb*nb;
      if (stackTop > stackPeak) stackPeak = stackTop;
    }
    if (fronts[nf-1].bnd.length) throw new Error('SparseCholesky: the root front is not closed.');
    // where each child boundary node sits in its parent front
    const pos = new Int32Array(N);
    for (let t = 0; t < nf; t++) {
      const f = fronts[t];
      if (!f.kids.length) continue;
      for (let i = 0; i < f.own.length; i++) pos[f.own[i]] = i;
      for (let i = 0; i < f.bnd.length; i++) pos[f.bnd[i]] = f.own.length + i;
      for (const k of f.kids) fronts[k].parentPos = fronts[k].bnd.map(n => pos[n]);
    }
    this.fronts = fronts;
    this.elemList = elemList;
    this.factorEntries = factorEntries;
    this.maxFront = maxFront;
    this.stackEntries = stackPeak;
    this._pos = pos;
    this._allocated = false;
  }

  /** Bytes of typed-array storage the numeric phase needs. */
  memoryBytes() {
    let stored = 0;
    for (const f of this.fronts) stored += f.m*f.no;
    return (this.single ? 4 : 8)*stored + 8*(this.stackEntries + this.maxFront*this.maxFront + this.maxFront);
  }

  _allocate() {
    if (this._allocated) return;
    const Store = this.single ? Float32Array : Float64Array;
    for (const f of this.fronts) f.L = new Store(f.m*f.no);
    this._work = new Float64Array(this.maxFront*this.maxFront);
    this._stack = new Float64Array(this.stackEntries);
    this._vec = new Float64Array(this.maxFront);
    this._allocated = true;
  }

  /**
   * Numeric factorisation.
   * @param {(element:number, out:Float64Array)=>void} elementMatrix fills the dense
   *   symmetric element matrix, row-major, (3*nen) x (3*nen)
   * @param {ArrayLike<number>} [fixed] non-zero marks an unknown that is held; its row
   *   and column are replaced by the identity
   */
  factor(elementMatrix, fixed = null) {
    const steps = this.factorSteps(elementMatrix, fixed, Infinity);
    while (!steps.next().done);
    return this;
  }

  /**
   * The same factorisation as a generator that yields the fraction of fronts
   * done about every `yieldMs` milliseconds, so that a browser can stay
   * responsive. The factor must not be used before the generator has finished.
   * With allowRepair=false an unsafe pivot throws UnsafePivotError.
   */
  *factorSteps(elementMatrix, fixed = null, yieldMs = 30, allowRepair = true) {
    this._factored = false;
    this.pivotRepairs = 0;
    if (fixed && fixed.length !== 3*this.N) throw new Error('Fixed mask length does not match the matrix dimension.');
    this._allocate();
    const nen = this.nen, el = this.elements, ne = 3*nen, pos = this._pos, fronts = this.fronts;
    const Ke = new Float64Array(ne*ne), rows = new Int32Array(ne), live = new Uint8Array(ne);
    const stack = this._stack, offsets = new Float64Array(fronts.length);
    let top = 0, repairs = 0, scale = 0, lastYield = performance.now();
    for (let t = 0; t < fronts.length; t++) {
      if (performance.now() - lastYield >= yieldMs) { yield t / fronts.length; lastYield = performance.now(); }
      const f = fronts[t], m = f.m, no = f.no, nOwn = f.own.length;
      const F = this._work.subarray(0, m*m);
      F.fill(0);
      for (let i = 0; i < nOwn; i++) pos[f.own[i]] = i;
      for (let i = 0; i < f.bnd.length; i++) pos[f.bnd[i]] = nOwn + i;
      for (let q = f.elemLo; q < f.elemHi; q++) {
        const e = this.elemList[q];
        elementMatrix(e, Ke);
        for (let a = 0; a < nen; a++) {
          const node = el[e*nen+a], p = 3*pos[node];
          for (let d = 0; d < 3; d++) { rows[3*a+d] = p+d; live[3*a+d] = fixed && fixed[3*node+d] ? 0 : 1; }
        }
        for (let i = 0; i < ne; i++) {
          if (!live[i]) continue;
          const ri = rows[i], base = i*ne;
          for (let j = 0; j < ne; j++) {
            const rj = rows[j];
            if (rj > ri || !live[j]) continue;
            const value = Ke[base+j];
            if (!Number.isFinite(value)) throw new Error('Non-finite tangent stiffness at element ' + e + '.');
            F[ri + rj*m] += value;
          }
        }
      }
      for (let c = f.kids.length - 1; c >= 0; c--) {
        const kid = fronts[f.kids[c]], nb = kid.m - kid.no, map = kid.parentPos, off = offsets[f.kids[c]];
        for (let cj = 0; cj < nb; cj++) {
          const gj = 3*map[(cj/3)|0] + cj%3, col = off + cj*nb;
          for (let ci = cj; ci < nb; ci++) {
            const gi = 3*map[(ci/3)|0] + ci%3, v = stack[col+ci];
            if (gi >= gj) F[gi + gj*m] += v; else F[gj + gi*m] += v;
          }
        }
        top = off;
      }
      if (fixed) for (let k = 0; k < no; k++) if (fixed[f.dofs[k]]) F[k + k*m] = 1;
      // partial Cholesky of the first `no` columns, four pivots per sweep of the
      // trailing matrix (one pass over each trailing column for four updates)
      for (let k0 = 0; k0 < no; k0 += 4) {
        const kb = Math.min(4, no - k0);
        for (let k = k0; k < k0 + kb; k++) {
          const ck = k*m;
          for (let c = k0; c < k; c++) {
            const cc = c*m, l = F[cc+k];
            if (l !== 0) for (let i = k; i < m; i++) F[ck+i] -= F[cc+i]*l;
          }
          let d = F[ck+k];
          // A prescribed DOF has an exact identity row independent of the
          // physical units of the free block. Never rescale it or let its
          // artificial 1 enter the pivot threshold for physical stiffnesses.
          if (fixed && fixed[f.dofs[k]]) continue;
          if (!Number.isFinite(d)) throw new Error('Non-finite pivot during stiffness factorisation.');
          if (d > scale) scale = d;
          if (!(d > 1e-12*scale)) {
            if (!allowRepair) throw new UnsafePivotError(f.dofs[k], d);
            if (this.repairLog) this.repairLog.push(f.dofs[k], d);
            d = scale > 0 ? scale : 1; repairs++;
            for (let i = k+1; i < m; i++) F[ck+i] = 0;
          }
          const l = Math.sqrt(d), inv = 1/l;
          if (this.single && (Math.fround(l) === 0 || !Number.isFinite(Math.fround(l))))
            throw new Error('Stiffness factor is outside the single-precision range.');
          F[ck+k] = l;
          for (let i = k+1; i < m; i++) F[ck+i] *= inv;
        }
        const c0 = k0*m, c1 = c0+m, c2 = c1+m, c3 = c2+m;
        if (kb === 4) {
          for (let j = k0+4; j < m; j++) {
            const l0 = F[c0+j], l1 = F[c1+j], l2 = F[c2+j], l3 = F[c3+j], cj = j*m;
            for (let i = j; i < m; i++) F[cj+i] -= F[c0+i]*l0 + F[c1+i]*l1 + F[c2+i]*l2 + F[c3+i]*l3;
          }
        } else {
          for (let c = 0; c < kb; c++) {
            const cc = (k0+c)*m;
            for (let j = k0+kb; j < m; j++) {
              const l = F[cc+j], cj = j*m;
              if (l !== 0) for (let i = j; i < m; i++) F[cj+i] -= F[cc+i]*l;
            }
          }
        }
      }
      f.L.set(F.subarray(0, m*no));
      const nb = m - no;
      offsets[t] = top;
      for (let cj = 0; cj < nb; cj++) {
        const src = (no+cj)*m + no, dst = top + cj*nb;
        for (let ci = cj; ci < nb; ci++) stack[dst+ci] = F[src+ci];
      }
      top += nb*nb;
    }
    this.pivotRepairs = repairs;
    this._factored = true;
  }

  /** Solve (L L^T) x = b. `out` may be the same array as `rhs`. */
  solve(rhs, out) {
    if (!this._factored) throw new Error('A complete numeric factorisation is required before solving.');
    if (rhs.length !== 3*this.N || out.length !== 3*this.N)
      throw new Error('Vector length does not match the matrix dimension.');
    if (out !== rhs) out.set(rhs);
    const w = this._vec, fronts = this.fronts;
    for (let t = 0; t < fronts.length; t++) {
      const f = fronts[t], m = f.m, no = f.no, L = f.L, dofs = f.dofs;
      for (let i = 0; i < m; i++) w[i] = out[dofs[i]];
      for (let k = 0; k < no; k++) {
        const ck = k*m, wk = w[k] / L[ck+k];
        w[k] = wk;
        if (wk !== 0) for (let i = k+1; i < m; i++) w[i] -= L[ck+i]*wk;
      }
      for (let i = 0; i < m; i++) out[dofs[i]] = w[i];
    }
    for (let t = fronts.length - 1; t >= 0; t--) {
      const f = fronts[t], m = f.m, no = f.no, L = f.L, dofs = f.dofs;
      for (let i = 0; i < m; i++) w[i] = out[dofs[i]];
      for (let k = no - 1; k >= 0; k--) {
        const ck = k*m;
        let s = w[k];
        for (let i = k+1; i < m; i++) s -= L[ck+i]*w[i];
        w[k] = s / L[ck+k];
      }
      for (let i = 0; i < no; i++) out[dofs[i]] = w[i];
    }
    return out;
  }
}
