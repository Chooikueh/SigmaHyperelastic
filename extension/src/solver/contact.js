// ─────────────────────────────────────────────────────────────────────
// contact.js — Self-contact via uniform spatial hash + penalty springs
//
// This module applies a proximity penalty between surface shells of different
// bodies (see shellBody below).
// A node within distance r of another shell's closest triangle gets force k(r−d)
// along their separating direction. Its equal and opposite force is shared
// across the triangle's vertices. The unsigned proximity band does not
// determine which side a vertex lies on or enforce self-contact within
// a single shell. The solver uses the active stiffness in its timestep estimate.
//
// Hot-path discipline: this runs every solver step, so:
//   - Reuse scratch storage for closest-point calculations. The routine
//     returns its result into a fixed 13-element scratch Float64Array.
//   - Spatial hash uses Int32Array buckets (preallocated) rather than
//     Map<int, number[]> to avoid GC pressure.
//   - Inline arithmetic everywhere possible.
//
// References:
//   Heidelberger et al. 2004, "Consistent penalty-based collision
//     handling for deformable bodies"
//   Ericson, "Real-Time Collision Detection" §5.1.5
// ─────────────────────────────────────────────────────────────────────

// One uniform node/face penalty for the existing contact operator. A boundary
// triangle of area A loads its material through its owning tet's height h.
// With equal nodal tributary areas, the uniaxial reference spring is E0*A/(3*h).
// Use the largest face estimate and a modest numerical multiplier. Thin/high-
// aspect ratio elements or a stiff layer can raise the global k significantly.
// This is a mesh-dependent starting estimate, not a calibrated interface law.
function surfacePenalty(mesh, materials, tetMaterials, factor) {
  if (!Number.isFinite(factor) || factor <= 0) throw Error('Contact penalty factor must be positive and finite.');
  const {surface, surfaceTet, tets, nodes} = mesh;
  if (!surfaceTet || !tets || !surface.length || surfaceTet.length !== surface.length/3) {
    throw Error('Automatic contact requires boundary triangle ownership by tetrahedra.');
  }
  if (!materials?.length || (materials.length > 1 && !tetMaterials) ||
      (tetMaterials && tetMaterials.length !== tets.length/4)) {
    throw Error('Automatic contact requires a material assignment for each tetrahedron.');
  }
  const moduli = materials.map(material => {
    const G = material.effectiveShearModulus(), K = material.bulk;
    if (!(G>0 && K>0 && Number.isFinite(G) && Number.isFinite(K))) throw Error('Invalid elastic modulus for contact.');
    return 9*G/(3+G/K);
  });
  let maximum = 0, minimum = Infinity, limitingFace = -1;
  for(let face=0; face<surfaceTet.length; face++) {
    const a=surface[3*face], b=surface[3*face+1], c=surface[3*face+2];
    const owner=surfaceTet[face], material=tetMaterials == null ? 0 : tetMaterials[owner];
    if (!Number.isInteger(owner) || owner<0 || 4*owner+3>=tets.length ||
        !Number.isInteger(material) || !Number.isFinite(moduli[material])) {
      throw Error('Invalid surface ownership or material index for contact.');
    }
    const dx=nodes[3*b]-nodes[3*a], dy=nodes[3*b+1]-nodes[3*a+1], dz=nodes[3*b+2]-nodes[3*a+2];
    const ex=nodes[3*c]-nodes[3*a], ey=nodes[3*c+1]-nodes[3*a+1], ez=nodes[3*c+2]-nodes[3*a+2];
    const nx=dy*ez-dz*ey, ny=dz*ex-dx*ez, nz=dx*ey-dy*ex;
    let opposite=-1, matches=0;
    for(let j=0; j<4; j++){
      const n=tets[4*owner+j];
      if(n===a || n===b || n===c) matches++;
      else opposite=n;
    }
    if(matches!==3 || opposite<0) throw Error('Boundary triangle and owning tetrahedron disagree.');
    const sixVolume=Math.abs(nx*(nodes[3*opposite]-nodes[3*a])+
      ny*(nodes[3*opposite+1]-nodes[3*a+1])+nz*(nodes[3*opposite+2]-nodes[3*a+2]));
    const estimate=moduli[material]*(nx*nx+ny*ny+nz*nz)/(6*sixVolume);
    if (!(estimate>0 && Number.isFinite(estimate))) throw Error('Degenerate face or tetrahedron in contact scaling.');
    minimum=Math.min(minimum,estimate);
    if (estimate>maximum) {maximum=estimate;limitingFace=face;}
  }
  if (!(maximum*factor > 0 && Number.isFinite(maximum*factor))) throw Error('Contact penalty stiffness is out of range.');
  return {mode:'auto', factor, stiffnessNPerM:maximum*factor, referenceMinNPerM:minimum,
    referenceMaxNPerM:maximum, limitingFace, method:'max(E0*A/(3*h)) over reference boundary faces'};
}

export class SelfContact {
  constructor(mesh, shells, opts = {}) {
    this.mesh   = mesh;
    this.shells = shells;
    this.N      = mesh.nodes.length / 3;
    this.surf   = mesh.surface;          // Uint32Array, flat tri index array
    this.numTris = this.surf.length / 3;

    const h = mesh.voxelSize || 1e-3;
    this.radius    = opts.radius    ?? 0.6 * h;
    this.cellSize  = this.radius * 2;
    this.stiffness = opts.stiffness ?? 5e5;
    this.damping   = opts.damping   ?? 5.0;
    this._checkParameters();
    this._manualDamping = this.damping;
    this._manualStiffness = this.stiffness;
    this.penaltyInfo = {mode:'manual', stiffnessNPerM:this.stiffness};
    this.enabled   = opts.enabled   ?? true;

    this.triShell  = new Int32Array(this.numTris).fill(-1);
    for (let s = 0; s < shells.length; s++) {
      for (const tIdx of shells[s].triIndices) {
        if (!Number.isInteger(tIdx) || tIdx < 0 || tIdx >= this.numTris || this.triShell[tIdx] !== -1) {
          throw Error('Contact shells require valid, uniquely assigned surface triangle indices.');
        }
        this.triShell[tIdx] = s;
      }
    }

    // Only surfaces of different bodies can meet. The outer skin and the
    // cavities of one body are separated by its own wall, and a proximity band
    // between them would act through the solid once that wall is thinner than
    // the band. opts.nodeBody maps each node to its connected solid; without
    // it every shell counts as its own body, as before.
    this.shellBody = new Int32Array(shells.length);
    for (let s = 0; s < shells.length; s++) {
      const first = shells[s].triIndices[0];
      this.shellBody[s] = opts.nodeBody && first !== undefined ? opts.nodeBody[this.surf[3*first]] : -1 - s;
    }

    this.nodeShell = new Int32Array(this.N).fill(-1);
    for (let s = 0; s < shells.length; s++) {
      for (const tIdx of shells[s].triIndices) {
        const ia = this.surf[tIdx*3 + 0];
        const ib = this.surf[tIdx*3 + 1];
        const ic = this.surf[tIdx*3 + 2];
        this.nodeShell[ia] = s;
        this.nodeShell[ib] = s;
        this.nodeShell[ic] = s;
      }
    }

    const surfNodeSet = new Set();
    for (let i = 0; i < this.surf.length; i++) surfNodeSet.add(this.surf[i]);
    this.surfaceNodes = Uint32Array.from(surfNodeSet);

    // Pre-compute a per-shell node list for the rebuild bbox check.
    // We keep node references rather than indices so the bbox check
    // runs against current x[] each step.
    this.shellNodes = [];   // shellNodes[s] = Uint32Array of node indices in shell s
    for (let s = 0; s < shells.length; s++) {
      const nodeSet = new Set();
      for (const tIdx of shells[s].triIndices) {
        nodeSet.add(this.surf[tIdx*3 + 0]);
        nodeSet.add(this.surf[tIdx*3 + 1]);
        nodeSet.add(this.surf[tIdx*3 + 2]);
      }
      this.shellNodes.push(Uint32Array.from(nodeSet));
    }
    // Per-shell bbox scratch (xmin,ymin,zmin,xmax,ymax,zmax × numShells)
    this._shellBBox = new Float64Array(shells.length * 6);

    // Spatial hash — flat counting-sort grid (replaces the earlier
    // Map<cellKey, tri[]>). Per step we bin each surface tri into the
    // uniform-grid cells its AABB overlaps, exactly as before, but store
    // the result in contiguous typed arrays: cellStart[c]..cellStart[c+1]
    // indexes into cellTris. This removes per-cell Map lookups and Array
    // pointer-chasing from the narrow phase. The grid may be coarsened
    // to fit the allocation budget. Ties still use the triangle index.
    this._cellStart = null;   // Int32Array(nCells+1), prefix-sum offsets
    this._cellTris  = null;   // Int32Array(totalRegistrations), tri ids
    this._cellCount = null;   // Int32Array(nCells), scratch (count then cursor)
    this._gridMinX = 0; this._gridMinY = 0; this._gridMinZ = 0;
    this._gridNX = 0; this._gridNY = 0; this._gridNZ = 0;
    // Per-tri grid-cell range [ix0,ix1,iy0,iy1,iz0,iz1] and spatial AABB
    // [minx,miny,minz,maxx,maxy,maxz], computed once per rebuild and reused
    // by the count/fill passes and the narrow-phase AABB lower-bound cull.
    // Match position precision so rounding cannot exclude a near contact.
    this._triRange = new Int32Array(this.numTris * 6);
    this._triAABB  = new Float64Array(this.numTris * 6);
    this._scratchClosest = new Float64Array(13);
    // For a vertex on either shell, choose one closest point per other
    // shell. Adjacent triangles sharing a feature cannot multiply a spring.
    this._nearestTri = new Int32Array(shells.length).fill(-1);
    this._nearestD2 = new Float64Array(shells.length);
    this._nearShells = new Int32Array(shells.length);
    this._vertexPairs = new Set();

    // Per-tri visit stamp. A tri inserted into multiple grid cells
    // would otherwise be tested multiple times when a query node's
    // cell-search overlaps several of those cells, producing
    // over-counted contact forces. We stamp each tri with the current
    // query node's id and skip if already stamped this query.
    this._triStamp     = new Int32Array(this.numTris);
    this._stampCounter = 0;

    // Fixed shell topology. Reuse the query across timestep selection and
    // force assembly only while every surface coordinate and radius match.
    this._queryPositions = new Float64Array(3 * this.surfaceNodes.length);
    this._queryRadius = undefined;
    this._pairs = new Uint32Array(64);  // node, triangle for each accepted pair
    this._pairCount = 0;
    this._multiplicity = 0;
    this._nodeContactCount = new Uint32Array(this.N);
    this.lastMaxContactsPerNode = 0;
    this.lastContactCount   = 0;
    this.lastMaxPenetration = 0;
  }

  _checkParameters() {
    if (!(Number.isFinite(this.radius) && this.radius > 0 && Number.isFinite(this.radius ** 2) && this.radius ** 2 > 0)) {
      throw Error('Contact radius must be positive, finite and representable.');
    }
    if (!(this.stiffness > 0 && Number.isFinite(this.stiffness))) {
      throw Error('Contact stiffness must be positive and finite.');
    }
    if (!(this.damping >= 0 && Number.isFinite(this.damping))) {
      throw Error('Contact damping must be nonnegative and finite.');
    }
  }

  get enabled() { return this._enabled; }
  set enabled(value) {
    const flag=Boolean(value);
    if (this._enabled !== flag) this.resetDiagnostics();
    this._enabled=flag;
  }

  configurePenalty({mode, stiffness, materials, tetMaterials=this.mesh.tetLayer, factor=10}={}) {
    const previousInfo=this.penaltyInfo, previousK=this.stiffness, previousDamping=this.damping;
    if (mode==='manual') {
      const k=stiffness ?? this._manualStiffness;
      if (!(k>0 && Number.isFinite(k))) throw Error('Manual contact stiffness must be positive and finite.');
      this.stiffness=this._manualStiffness=k;
      this.damping=this._manualDamping;
      this.penaltyInfo={mode,stiffnessNPerM:k};
    } else if (mode==='auto') {
      const resolved=surfacePenalty(this.mesh,materials,tetMaterials,factor);
      if (this.penaltyInfo.mode==='manual') {
        this._manualDamping=this.damping;
        this._manualStiffness=this.stiffness;
      }
      this.stiffness=resolved.stiffnessNPerM;
      this.damping=0; // Purely elastic penalty. No measured contact damping is implied.
      this.penaltyInfo=resolved;
    } else {
      throw Error('Contact penalty mode must be auto or manual.');
    }
    if (previousInfo.mode!==this.penaltyInfo.mode || previousK!==this.stiffness || previousDamping!==this.damping) {
      this.resetDiagnostics();
    }
    return {...this.penaltyInfo};
  }

  diagnostics() {
    const evaluated=this.enabled && this._contactEvaluated===true;
    return {method:'unsigned inter-shell proximity buffer',evaluated,penaltyMode:this.penaltyInfo.mode,
      stiffnessNPerM:this.stiffness,dampingNsPerM:this.damping,radiusM:this.radius,
      pairCount:evaluated ? this.lastContactCount : null,maxBufferOverlapM:evaluated ? this.lastMaxPenetration : null,
      deepestPair:evaluated && this._deepestNode>=0 && this.lastContactCount>0 ?
        {nodeId:this._deepestNode,triangleId:this._deepestTriangle} : null};
  }

  // Compute per-shell axis-aligned bboxes at current x. Returns true
  // if any pair of shells overlaps within the contact radius — used
  // as a cheap broad-phase short-circuit. Also marks per-shell
  // activity in `this._shellActive` (Uint8Array, 1 = participates
  // in contact this step).
  _broadPhase(x) {
    const numShells = this.shells.length;
    const bb = this._shellBBox;
    for (let s = 0; s < numShells; s++) {
      const nodes = this.shellNodes[s];
      let xmin = Infinity, ymin = Infinity, zmin = Infinity;
      let xmax = -Infinity, ymax = -Infinity, zmax = -Infinity;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        const px = x[n*3], py = x[n*3+1], pz = x[n*3+2];
        if (!(Number.isFinite(px) && Number.isFinite(py) && Number.isFinite(pz))) {
          throw Error('Contact requires finite surface coordinates.');
        }
        if (px < xmin) xmin = px;
        if (px > xmax) xmax = px;
        if (py < ymin) ymin = py;
        if (py > ymax) ymax = py;
        if (pz < zmin) zmin = pz;
        if (pz > zmax) zmax = pz;
      }
      bb[s*6+0] = xmin; bb[s*6+1] = ymin; bb[s*6+2] = zmin;
      bb[s*6+3] = xmax; bb[s*6+4] = ymax; bb[s*6+5] = zmax;
    }

    if (!this._shellActive || this._shellActive.length !== numShells) {
      this._shellActive = new Uint8Array(numShells);
    }
    this._shellActive.fill(0);
    const r = this.radius;
    let anyActive = false;
    for (let i = 0; i < numShells; i++) {
      for (let j = i+1; j < numShells; j++) {
        if (this.shellBody[i] === this.shellBody[j]) continue;   // faces of one body
        // Bbox-overlap test with `r`-expansion (so we catch near-misses
        // that the per-node radius query would also catch).
        const overlap =
          bb[i*6+0] - r <= bb[j*6+3] && bb[i*6+3] + r >= bb[j*6+0] &&
          bb[i*6+1] - r <= bb[j*6+4] && bb[i*6+4] + r >= bb[j*6+1] &&
          bb[i*6+2] - r <= bb[j*6+5] && bb[i*6+5] + r >= bb[j*6+2];
        if (overlap) {
          this._shellActive[i] = 1;
          this._shellActive[j] = 1;
          anyActive = true;
        }
      }
    }
    return anyActive;
  }

  _rebuild(x) {
    const surf = this.surf;
    const triShell = this.triShell;
    const active = this._shellActive;
    const numTris = this.numTris;
    const triRange = this._triRange;
    const triAABB  = this._triAABB;

    // Work relative to the active geometry. Absolute cell indices overflowed
    // Int32 when a small model was far from the coordinate origin. Also
    // bound the grid for thin elements with a tiny proximity band. Coarser
    // buckets only affect the broad phase; distances still use the true r.
    let ox = Infinity, oy = Infinity, oz = Infinity;
    let xmax = -Infinity, ymax = -Infinity, zmax = -Infinity;
    for (let s=0; s<this.shells.length; s++) {
      if (!active[s]) continue;
      const bb = this._shellBBox, off = s * 6;
      ox = Math.min(ox, bb[off]); oy = Math.min(oy, bb[off+1]); oz = Math.min(oz, bb[off+2]);
      xmax = Math.max(xmax, bb[off+3]); ymax = Math.max(ymax, bb[off+4]); zmax = Math.max(zmax, bb[off+5]);
    }
    this._gridMinX = ox; this._gridMinY = oy; this._gridMinZ = oz;
    const dx = xmax - ox, dy = ymax - oy, dz = zmax - oz;
    const span = Math.max(dx,dy,dz);
    if (!Number.isFinite(span)) throw Error('Contact grid extent is out of range.');
    let cs = Math.max(2 * this.radius, span / 2048);
    const gridBudget = Math.min(4_000_000, Math.max(16384, 16*numTris));
    const indexBudget = Math.max(1_000_000, 16*numTris);

    // ── Pass A: per-triangle AABBs.
    for (let t = 0; t < numTris; t++) {
      const s = triShell[t];
      if (s < 0 || !active[s]) { triRange[t*6] = 1; triRange[t*6+1] = 0; continue; } // lo>hi ⇒ empty
      const ia = surf[t*3], ib = surf[t*3+1], ic = surf[t*3+2];
      const ax = x[ia*3], ay = x[ia*3+1], az = x[ia*3+2];
      const bx = x[ib*3], by = x[ib*3+1], bz = x[ib*3+2];
      const cx = x[ic*3], cy = x[ic*3+1], cz = x[ic*3+2];
      let miX = ax, maX = ax; if (bx < miX) miX = bx; else if (bx > maX) maX = bx; if (cx < miX) miX = cx; else if (cx > maX) maX = cx;
      let miY = ay, maY = ay; if (by < miY) miY = by; else if (by > maY) maY = by; if (cy < miY) miY = cy; else if (cy > maY) maY = cy;
      let miZ = az, maZ = az; if (bz < miZ) miZ = bz; else if (bz > maZ) maZ = bz; if (cz < miZ) miZ = cz; else if (cz > maZ) maZ = cz;
      triAABB[t*6] = miX; triAABB[t*6+1] = miY; triAABB[t*6+2] = miZ;
      triAABB[t*6+3] = maX; triAABB[t*6+4] = maY; triAABB[t*6+5] = maZ;
    }

    // The triangle registration count can dwarf the grid size, e.g. for
    // a long diagonal triangle. Check both budgets before either allocation.
    let nx, ny, nz, nCells;
    for (;;) {
      nx = Math.floor(dx/cs) + 1; ny = Math.floor(dy/cs) + 1; nz = Math.floor(dz/cs) + 1;
      nCells = nx*ny*nz;
      if (nCells > gridBudget) { cs *= 2; continue; }
      let count = 0;
      for (let t=0; t<numTris; t++) {
        if (!active[triShell[t]]) continue;
        const a = t*6;
        const ix0 = Math.floor((triAABB[a] - ox)/cs), ix1 = Math.floor((triAABB[a+3] - ox)/cs);
        const iy0 = Math.floor((triAABB[a+1] - oy)/cs), iy1 = Math.floor((triAABB[a+4] - oy)/cs);
        const iz0 = Math.floor((triAABB[a+2] - oz)/cs), iz1 = Math.floor((triAABB[a+5] - oz)/cs);
        count += (ix1-ix0+1) * (iy1-iy0+1) * (iz1-iz0+1);
        if (count > indexBudget) break;
        triRange[a] = ix0; triRange[a+1] = ix1; triRange[a+2] = iy0;
        triRange[a+3] = iy1; triRange[a+4] = iz0; triRange[a+5] = iz1;
      }
      if (count <= indexBudget) break;
      cs *= 2;
    }
    this.cellSize = cs;
    this._gridNX = nx; this._gridNY = ny; this._gridNZ = nz;

    if (!this._cellStart || this._cellStart.length < nCells + 1) {
      this._cellStart = new Int32Array(nCells + 1);
      this._cellCount = new Int32Array(nCells);
    } else {
      this._cellCount.fill(0, 0, nCells);
    }
    const cellCount = this._cellCount;

    // ── Pass B: count registrations per cell.
    let total = 0;
    for (let t = 0; t < numTris; t++) {
      const ix0 = triRange[t*6], ix1 = triRange[t*6+1];
      if (ix0 > ix1) continue;
      const iy0 = triRange[t*6+2], iy1 = triRange[t*6+3];
      const iz0 = triRange[t*6+4], iz1 = triRange[t*6+5];
      for (let iz = iz0; iz <= iz1; iz++)
        for (let iy = iy0; iy <= iy1; iy++)
          for (let ix = ix0; ix <= ix1; ix++) {
            cellCount[ix + nx*(iy + ny*iz)]++;
            total++;
          }
    }

    // Prefix sum → cellStart.
    const cellStart = this._cellStart;
    let acc = 0;
    for (let c = 0; c < nCells; c++) { cellStart[c] = acc; acc += cellCount[c]; }
    cellStart[nCells] = acc;

    if (!this._cellTris || this._cellTris.length < total) {
      this._cellTris = new Int32Array(Math.max(total, 16));
    }
    const cellTris = this._cellTris;

    // Reuse cellCount as a write cursor initialised to each cell's start.
    for (let c = 0; c < nCells; c++) cellCount[c] = cellStart[c];

    // ── Pass C: scatter tri ids in ascending t order ⇒ each cell's list is
    // sorted ascending, matching the previous Map<cell, push(t)> ordering,
    // so the narrow phase visits candidates in identical order.
    for (let t = 0; t < numTris; t++) {
      const ix0 = triRange[t*6], ix1 = triRange[t*6+1];
      if (ix0 > ix1) continue;
      const iy0 = triRange[t*6+2], iy1 = triRange[t*6+3];
      const iz0 = triRange[t*6+4], iz1 = triRange[t*6+5];
      for (let iz = iz0; iz <= iz1; iz++)
        for (let iy = iy0; iy <= iy1; iy++)
          for (let ix = ix0; ix <= ix1; ix++) {
            cellTris[cellCount[ix + nx*(iy + ny*iz)]++] = t;
          }
    }
  }

  // Closest-point-on-triangle (Ericson §5.1.5). Writes result into
  // this._scratchClosest. Returns nothing.
  _closestPointOnTriangle(
    px, py, pz, ax, ay, az, bx, by, bz, cx, cy, cz
  ) {
    const r = this._scratchClosest;
    const abx = bx-ax, aby = by-ay, abz = bz-az;
    const acx = cx-ax, acy = cy-ay, acz = cz-az;
    const apx = px-ax, apy = py-ay, apz = pz-az;

    const d1 = abx*apx + aby*apy + abz*apz;
    const d2 = acx*apx + acy*apy + acz*apz;

    let qx, qy, qz, wa, wb, wc;
    if (d1 <= 0 && d2 <= 0) {
      qx = ax; qy = ay; qz = az; wa = 1; wb = 0; wc = 0;
    } else {
      const bpx = px-bx, bpy = py-by, bpz = pz-bz;
      const d3 = abx*bpx + aby*bpy + abz*bpz;
      const d4 = acx*bpx + acy*bpy + acz*bpz;
      if (d3 >= 0 && d4 <= d3) {
        qx = bx; qy = by; qz = bz; wa = 0; wb = 1; wc = 0;
      } else {
        const vc = d1*d4 - d3*d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) {
          const v = d1 / (d1 - d3);
          qx = ax + v*abx; qy = ay + v*aby; qz = az + v*abz;
          wa = 1-v; wb = v; wc = 0;
        } else {
          const cpx = px-cx, cpy = py-cy, cpz = pz-cz;
          const d5 = abx*cpx + aby*cpy + abz*cpz;
          const d6 = acx*cpx + acy*cpy + acz*cpz;
          if (d6 >= 0 && d5 <= d6) {
            qx = cx; qy = cy; qz = cz; wa = 0; wb = 0; wc = 1;
          } else {
            const vb = d5*d2 - d1*d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) {
              const w = d2 / (d2 - d6);
              qx = ax + w*acx; qy = ay + w*acy; qz = az + w*acz;
              wa = 1-w; wb = 0; wc = w;
            } else {
              const va = d3*d6 - d5*d4;
              if (va <= 0 && (d4 - d3) >= 0 && (d5 - d6) >= 0) {
                const w = (d4 - d3) / ((d4 - d3) + (d5 - d6));
                qx = bx + w*(cx-bx); qy = by + w*(cy-by); qz = bz + w*(cz-bz);
                wa = 0; wb = 1-w; wc = w;
              } else {
                const denom = 1.0 / (va + vb + vc);
                const v = vb * denom, w = vc * denom;
                qx = ax + v*abx + w*acx; qy = ay + v*aby + w*acy; qz = az + v*abz + w*acz;
                wa = 1-v-w; wb = v; wc = w;
              }
            }
          }
        }
      }
    }

    const dx = px - qx, dy = py - qy, dz = pz - qz;
    let nx = aby*acz - abz*acy;
    let ny = abz*acx - abx*acz;
    let nz = abx*acy - aby*acx;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen > 0) { nx /= nLen; ny /= nLen; nz /= nLen; }
    r[0] = qx; r[1] = qy; r[2] = qz;
    r[3] = wa; r[4] = wb; r[5] = wc;
    r[6] = dx*dx + dy*dy + dz*dz;
    r[7] = nx; r[8] = ny; r[9] = nz;
  }

  resetDiagnostics() {
    this._contactEvaluated=false;
    this.lastMaxContactsPerNode = 0;
    this.lastContactCount = 0;
    this.lastMaxPenetration = 0;
    this._deepestNode = -1;
    this._deepestTriangle = -1;
  }

  // No force evaluation or changes to the last reported diagnostics.
  // Positions can be edited in place, so object identity is insufficient.
  maxMultiplicityAt(x) {
    if (!this.enabled) return 0;
    this._checkParameters();
    if (x.length !== this.N*3) throw Error('Contact requires three coordinates per node.');
    const previous = this._queryPositions;
    const nodes = this.surfaceNodes;
    let changed = this.radius !== this._queryRadius;
    for (let n = 0; n < nodes.length; n++) {
      const i = 3*nodes[n], j = 3*n;
      if (x[i] === previous[j] && x[i+1] === previous[j+1] && x[i+2] === previous[j+2]) continue;
      changed = true;
      previous[j] = x[i]; previous[j+1] = x[i+1]; previous[j+2] = x[i+2];
    }
    if (changed) {
      this._queryRadius = undefined;  // a failed search must never be reused
      this._pairCount = 0;
      this._multiplicity = 0;
      this._nodeContactCount.fill(0);
      this._detectPairs(x);
      this._queryRadius = this.radius;
    }
    return this._multiplicity;
  }

  _detectPairs(x) {
    // Broad-phase: skip everything if no two shells overlap this step.
    // For typical PneuNet geometries early in the pressure ramp, this
    // makes contact handling nearly free.
    const anyActive = this._broadPhase(x);
    if (!anyActive) return;

    this._rebuild(x);
    if (this._gridNX === 0) return;
    const surf = this.surf;
    const triShell = this.triShell;
    const nodeShell = this.nodeShell;
    const active = this._shellActive;
    const r = this.radius;
    const r2 = r * r;
    const cs = this.cellSize;
    const scratch = this._scratchClosest;
    // Flat-grid handles for the narrow-phase cell lookups.
    const ox = this._gridMinX, oy = this._gridMinY, oz = this._gridMinZ;
    const gnx = this._gridNX, gny = this._gridNY, gnz = this._gridNZ;
    const cellStart = this._cellStart, cellTris = this._cellTris;
    const triAABB = this._triAABB;
    const nearest = this._nearestTri, nearestD2 = this._nearestD2;
    const nearShells = this._nearShells, vertexPairs = this._vertexPairs;
    vertexPairs.clear();

    const surfaceNodes = this.surfaceNodes;
    const numSurfNodes = surfaceNodes.length;

    for (let qi = 0; qi < numSurfNodes; qi++) {
      const i = surfaceNodes[qi];
      const myShell = nodeShell[i];
      let nearCount = 0;
      // Skip surface nodes from shells that aren't in contact.
      if (myShell < 0 || !active[myShell]) continue;
      const px = x[i*3], py = x[i*3+1], pz = x[i*3+2];

      // Stamp counter advances per query node; tris visited this query
      // get this stamp written to _triStamp[t] so subsequent visits
      // in a different overlapping cell are skipped. Guard against
      // Int32 overflow by resetting the stamp array when we get near
      // the limit (happens at >2 billion queries ≈ many hours of
      // continuous solving — defensive).
      this._stampCounter++;
      if (this._stampCounter > 2_000_000_000) {
        this._triStamp.fill(0);
        this._stampCounter = 1;
      }
      const stamp = this._stampCounter;
      const triStamp = this._triStamp;

      const ix0 = Math.max(0, Math.floor((px-ox-r)/cs)), ix1 = Math.min(gnx-1, Math.floor((px-ox+r)/cs));
      const iy0 = Math.max(0, Math.floor((py-oy-r)/cs)), iy1 = Math.min(gny-1, Math.floor((py-oy+r)/cs));
      const iz0 = Math.max(0, Math.floor((pz-oz-r)/cs)), iz1 = Math.min(gnz-1, Math.floor((pz-oz+r)/cs));

      for (let ix = ix0; ix <= ix1; ix++) {
        for (let iy = iy0; iy <= iy1; iy++) {
          for (let iz = iz0; iz <= iz1; iz++) {
            const c = ix + gnx * (iy + gny * iz);
            const aEnd = cellStart[c + 1];
            for (let ai = cellStart[c]; ai < aEnd; ai++) {
              const t = cellTris[ai];
              if (triStamp[t] === stamp) continue;  // already visited this query node
              triStamp[t] = stamp;
              const ts = triShell[t];
              // Search in both directions. Vertices of a small face may be
              // in range when every vertex of the larger face is outside.
              if (ts < 0 || myShell < 0 || ts === myShell || this.shellBody[ts] === this.shellBody[myShell]) continue;
              const ia = surf[t*3], ib = surf[t*3+1], ic = surf[t*3+2];
              if (ia === i || ib === i || ic === i) continue;

              // AABB lower-bound cull: the distance from the query point to
              // the triangle is at least its distance to the triangle's
              // AABB. If that already exceeds r, the closest-point test
              // cannot register a contact, so skip it. This only removes
              // calls that would have failed the d² > r² test below, so
              // the set of contacts and forces is unchanged.
              const aMiX = triAABB[t*6], aMiY = triAABB[t*6+1], aMiZ = triAABB[t*6+2];
              const aMaX = triAABB[t*6+3], aMaY = triAABB[t*6+4], aMaZ = triAABB[t*6+5];
              let gx = 0; if (px < aMiX) gx = aMiX - px; else if (px > aMaX) gx = px - aMaX;
              let gy = 0; if (py < aMiY) gy = aMiY - py; else if (py > aMaY) gy = py - aMaY;
              let gz = 0; if (pz < aMiZ) gz = aMiZ - pz; else if (pz > aMaZ) gz = pz - aMaZ;
              if (gx*gx + gy*gy + gz*gz > r2) continue;

              this._closestPointOnTriangle(
                px, py, pz,
                x[ia*3], x[ia*3+1], x[ia*3+2],
                x[ib*3], x[ib*3+1], x[ib*3+2],
                x[ic*3], x[ic*3+1], x[ic*3+2]);

              const d2_ = scratch[6];
              // Tangency gives zero buffer overlap. A zero-force candidate
              // should not invalidate a static equilibrium as contact-active.
              if (d2_ >= r2) continue;
              if (nearest[ts]<0) nearShells[nearCount++] = ts;
              else if (d2_ > nearestD2[ts] || (d2_ === nearestD2[ts] && t >= nearest[ts])) continue;
              nearest[ts] = t;
              nearestD2[ts] = d2_;
            }
          }
        }
      }
      for (let s=0;s<nearCount;s++) {
        const ts = nearShells[s], t = nearest[ts];
        nearest[ts] = -1;
        const ia = surf[t*3], ib = surf[t*3+1], ic = surf[t*3+2];
        this._closestPointOnTriangle(px, py, pz,
          x[ia*3], x[ia*3+1], x[ia*3+2],
          x[ib*3], x[ib*3+1], x[ib*3+2],
          x[ic*3], x[ic*3+1], x[ic*3+2]);
        const wa = scratch[3], wb = scratch[4], wc = scratch[5];

        // Reciprocal vertex-to-vertex queries describe exactly the same
        // spring and reaction. Apply once, equivalent to two half weights.
        // A one-sided projection into a face retains its full stiffness.
        const other = wa===1 ? ia : wb===1 ? ib : wc===1 ? ic : -1;
        if (other >= 0) {
          const key = Math.min(i,other)*this.N + Math.max(i,other);
          if (vertexPairs.has(key)) continue;
          vertexPairs.add(key);
        }

        const offset = this._pairCount++ * 2;
        if (offset === this._pairs.length) {
          const larger = new Uint32Array(offset * 2);
          larger.set(this._pairs);
          this._pairs = larger;
        }
        this._pairs[offset] = i;
        this._pairs[offset+1] = t;
        this._multiplicity = Math.max(this._multiplicity,
          ++this._nodeContactCount[i], ++this._nodeContactCount[ia],
          ++this._nodeContactCount[ib], ++this._nodeContactCount[ic]);
      }
    }
  }

  applyForces(x, v, f) {
    this.resetDiagnostics();
    if (!this.enabled) return;
    if (x.length !== this.N*3 || v.length !== x.length || f.length !== x.length) {
      throw Error('Contact position, velocity and force arrays must have three entries per node.');
    }
    const multiplicity = this.maxMultiplicityAt(x);
    const surf = this.surf, scratch = this._scratchClosest;
    const r = this.radius, k = this.stiffness, damp = this.damping;
    let maxPen = 0;
    // Keep only the matching indices in the cache. Recompute projections
    // for those pairs and apply the current stiffness and velocity damping.
    for (let n = 0; n < this._pairCount; n++) {
      const i = this._pairs[2*n], t = this._pairs[2*n+1];
      const px = x[i*3], py = x[i*3+1], pz = x[i*3+2];
      const ia = surf[t*3], ib = surf[t*3+1], ic = surf[t*3+2];
      this._closestPointOnTriangle(px, py, pz,
        x[ia*3], x[ia*3+1], x[ia*3+2],
        x[ib*3], x[ib*3+1], x[ib*3+2],
        x[ic*3], x[ic*3+1], x[ic*3+2]);
      const qx = scratch[0], qy = scratch[1], qz = scratch[2];
      const wa = scratch[3], wb = scratch[4], wc = scratch[5];
      const nx = scratch[7], ny = scratch[8], nz = scratch[9];
      const d = Math.sqrt(scratch[6]);
      const pen = r - d;
      if (pen > maxPen) {
        maxPen = pen;
        this._deepestNode = i;
        this._deepestTriangle = t;
      }

      let dirx, diry, dirz;
      if (d > 0) {
        // Direction from closest tri point toward the query
        // node is the natural separation direction. Always
        // correct regardless of which side we're on, because
        // it points away from the contact surface.
        dirx = (px - qx) / d;
        diry = (py - qy) / d;
        dirz = (pz - qz) / d;
      } else {
        // Degenerate: query point coincides with closest tri
        // point. Fall back to the triangle's outward normal.
        dirx = nx; diry = ny; dirz = nz;
      }

      const vrelx = v[i*3]   - (wa*v[ia*3]   + wb*v[ib*3]   + wc*v[ic*3]);
      const vrely = v[i*3+1] - (wa*v[ia*3+1] + wb*v[ib*3+1] + wc*v[ic*3+1]);
      const vrelz = v[i*3+2] - (wa*v[ia*3+2] + wb*v[ib*3+2] + wc*v[ic*3+2]);
      const vrelN = vrelx*dirx + vrely*diry + vrelz*dirz;

      const Fmag = k * pen + damp * (vrelN < 0 ? -vrelN : 0);

      const fx = Fmag * dirx, fy = Fmag * diry, fz = Fmag * dirz;

      f[i*3]   += fx;  f[i*3+1] += fy;  f[i*3+2] += fz;
      f[ia*3]   -= fx*wa;  f[ia*3+1] -= fy*wa;  f[ia*3+2] -= fz*wa;
      f[ib*3]   -= fx*wb;  f[ib*3+1] -= fy*wb;  f[ib*3+2] -= fz*wb;
      f[ic*3]   -= fx*wc;  f[ic*3+1] -= fy*wc;  f[ic*3+2] -= fz*wc;
    }

    this.lastMaxContactsPerNode = multiplicity;
    this.lastContactCount = this._pairCount;
    this.lastMaxPenetration = maxPen;
    this._contactEvaluated = true;
  }
}
