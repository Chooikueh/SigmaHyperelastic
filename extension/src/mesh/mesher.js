// mesher.js — Surface STL → conforming tetrahedral mesh via voxelization.
//
// Strategy:
//  1. Compute AABB of input triangles.
//  2. Define a regular voxel grid at user-chosen resolution.
//  3. For each voxel, test if its centre is interior (ray-cast vs. surface).
//  4. For each interior voxel, emit 6 tetrahedra (Coxeter-Freudenthal),
//     all sharing the main diagonal (0,0,0)-(1,1,1). This decomposition
//     is face-conforming with neighbours, so we get a watertight tet mesh.
//  5. Deduplicate corners by integer grid index.
//
/**
 * Multi-layer voxelisation. Each layer is a closed surface mesh; the union
 * of all layers becomes the elastomer body. Each tet is tagged with the
 * index of the LAST layer (in the input order) that contained its voxel —
 * so later layers override earlier ones on overlap.
 *
 * @param {Array<{positions: Float32Array, indices?: Uint32Array, name?: string}>} layers
 * By default every layer must own at least one voxel in the final mesh.
 * Only callers intentionally testing full overlap or empty layers should
 * specify allowMissingLayers, a list of zero-based layer indices.
 * @param {object} opts  { resolution: integer, maxTets?: integer, allowMissingLayers?: number[] }
 * @returns {TetMesh & { tetLayer: Uint8Array, layerCount: number }}
 */
export function voxelizeMultiLayerToTetMesh(layers, opts = {}) {
  // Resolution = voxels along the longest bbox axis. Raised ceiling to 140
  // (from 80) so thin-walled parts on large bounding boxes can still get
  // ≥2 voxels across the wall. The editor's tet-count guard catches the
  // memory/perf consequences separately.
  if (!Array.isArray(layers) || layers.length === 0 || layers.length > 256) {
    throw new Error('Expected between 1 and 256 material layers.');
  }
  const allowed = opts.allowMissingLayers ?? [];
  if (!Array.isArray(allowed) || !Array.from(allowed).every(i =>
    Number.isInteger(i) && i >= 0 && i < layers.length)) {
    throw new Error('allowMissingLayers must be an array of valid zero-based layer indices.');
  }
  const maxTets = opts.maxTets;
  if (maxTets !== undefined && (!Number.isSafeInteger(maxTets) || maxTets < 1)) {
    throw new Error('maxTets must be a positive integer.');
  }
  if (opts.alignMinAreaFraction !== undefined &&
      !(Number.isFinite(opts.alignMinAreaFraction) && opts.alignMinAreaFraction >= 0 && opts.alignMinAreaFraction <= 1)) {
    throw new Error('alignMinAreaFraction must be a finite fraction from 0 to 1.');
  }
  const requestedResolution = opts.resolution ?? 18;
  if (!Number.isInteger(requestedResolution) || requestedResolution <= 0) {
    throw new Error('Mesh resolution must be a positive integer.');
  }
  const resolution = Math.max(4, Math.min(140, requestedResolution));
  // the six-tetrahedron pattern is mirrored along each axis on odd
  // cubes ('mirrored', default). All six tetrahedra of a cube share one body
  // diagonal; with one global diagonal ('uniform') the
  // mesh has a preferred direction and locks volumetrically. Neighbouring
  // cubes still share face diagonals, so both patterns are conforming.
  const tetPattern = opts.tetPattern ?? 'mirrored';
  if (!['uniform', 'mirrored'].includes(tetPattern)) throw new Error('tetPattern must be uniform or mirrored.');
  const mirrored = tetPattern === 'mirrored';

  // Materialise each layer's triangles into a flat float array
  const layerTris = [];
  for (const L of layers) {
    const positions = L?.positions;
    const indices   = L?.indices;
    if (!positions || positions.length % 3 !== 0 || positions.length < 9) {
      throw new Error('Layer positions must contain complete xyz vertices.');
    }
    for (const value of positions) {
      if (!Number.isFinite(value)) throw new Error('Layer coordinates must be finite numbers.');
    }
    if (indices != null && !Array.isArray(indices) && !ArrayBuffer.isView(indices)) {
      throw new Error('Layer indices must be a triangle index array.');
    }
    if (indices) for (const index of indices) {
      if (!Number.isInteger(index) || index < 0 || index >= positions.length / 3) {
        throw new Error('Layer triangle index is outside the position array.');
      }
    }
    const triCount  = indices ? indices.length / 3 : positions.length / 9;
    if (!Number.isInteger(triCount) || triCount < 1) throw new Error('Expected complete triangles in each layer.');
    // Keep reference geometry in double precision. Rounding translated
    // millimetre-scale parts to float32 can erase a wall or an entire part.
    const tris = new Float64Array(triCount * 9);
    if (indices) {
      for (let t = 0; t < triCount; t++) {
        for (let v = 0; v < 3; v++) {
          const idx = indices[t*3 + v] * 3;
          tris[t*9 + v*3 + 0] = positions[idx + 0];
          tris[t*9 + v*3 + 1] = positions[idx + 1];
          tris[t*9 + v*3 + 2] = positions[idx + 2];
        }
      }
    } else {
      tris.set(positions);
    }
    layerTris.push(tris);
  }

  // 1. Union AABB
  let minX =  Infinity, minY =  Infinity, minZ =  Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const tris of layerTris) {
    for (let i = 0; i < tris.length; i += 3) {
      const x = tris[i], y = tris[i+1], z = tris[i+2];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    }
  }

  const span = Math.max(maxX-minX, maxY-minY, maxZ-minZ);
  if (!(span > 0) || !Number.isFinite(span) || !(maxX > minX && maxY > minY && maxZ > minZ)) {
    throw new Error('Layer assembly must have finite, nonzero extent in all three dimensions.');
  }
  const eps = span * 1e-4;
  minX -= eps; minY -= eps; minZ -= eps;
  maxX += eps; maxY += eps; maxZ += eps;

  const longest = Math.max(maxX-minX, maxY-minY, maxZ-minZ);
  const h = longest / resolution;
  if (!Number.isFinite(h) || !(h > 0)) {
    throw new Error('Mesh spacing is not representable. Check the geometry scale and move it closer to the origin.');
  }
  let Nx = Math.ceil((maxX - minX) / h);
  let Ny = Math.ceil((maxY - minY) / h);
  let Nz = Math.ceil((maxZ - minZ) / h);

  // ── optional alignment of grid planes with flat faces ─────
  // Center sampling gives a plate that lies parallel to the grid a thickness
  // of a whole number of pitches, so a cap of 2.3 pitches is solved as 2 and
  // one of 2.7 as 3, and its bending stiffness goes with the cube of that.
  // With alignPlanes every large flat face of the input surfaces that is
  // normal to a grid axis receives a grid plane. The span between two
  // neighbouring faces is divided into the whole number of cells that brings
  // the pitch closest to the nominal one, so a plate between two such faces
  // keeps its drawn thickness. Cells become boxes whose height lies between
  // 0.6 and 1.5 nominal pitches. Two faces closer than 0.6 pitches cannot both
  // be honoured: the smaller one is ignored. The number of cells along an
  // aligned axis can differ from the uniform grid by a few. An axis whose
  // faces all lie on planes of the uniform grid is left as it is. Off by
  // default: the grid is then uniform and identical to earlier versions.
  let planeX = Float64Array.from({length: Nx + 1}, (_, k) => minX + k * h);
  let planeY = Float64Array.from({length: Ny + 1}, (_, k) => minY + k * h);
  let planeZ = Float64Array.from({length: Nz + 1}, (_, k) => minZ + k * h);
  const alignedPlanes = [[], [], []];
  const aligned = [false, false, false];
  if (opts.alignPlanes) {
    const lows = [minX, minY, minZ], highs = [maxX, maxY, maxZ], counts = [Nx, Ny, Nz];
    const extent = [maxX - minX, maxY - minY, maxZ - minZ];
    const faces = [new Map(), new Map(), new Map()];
    const quantum = 1e-3 * h;       // coordinates within a thousandth of a pitch belong to one face
    for (const tris of layerTris) {
      const p = tris;
      for (let t = 0; t + 8 < p.length; t += 9) {
        const ux = p[t+3]-p[t], uy = p[t+4]-p[t+1], uz = p[t+5]-p[t+2];
        const vx = p[t+6]-p[t], vy = p[t+7]-p[t+1], vz = p[t+8]-p[t+2];
        const n = [uy*vz - uz*vy, uz*vx - ux*vz, ux*vy - uy*vx], twiceArea = Math.hypot(n[0], n[1], n[2]);
        if (!(twiceArea > 0)) continue;
        for (let d = 0; d < 3; d++) {
          if (Math.abs(n[d]) < 0.9999 * twiceArea) continue;
          const coordinate = (p[t+d] + p[t+3+d] + p[t+6+d]) / 3, key = Math.round(coordinate / quantum);
          const face = faces[d].get(key) ?? faces[d].set(key, {area: 0, moment: 0}).get(key);
          face.area += 0.5 * twiceArea; face.moment += 0.5 * twiceArea * coordinate;
        }
      }
    }
    const minFraction = opts.alignMinAreaFraction ?? 0.05;
    const near = Math.max(0.02 * h, 2 * eps);      // a face this close to a plane counts as lying on it
    const result = [planeX, planeY, planeZ];
    for (let d = 0; d < 3; d++) {
      const lo = lows[d], hi = highs[d], N = counts[d];
      const minArea = minFraction * extent[(d+1)%3] * extent[(d+2)%3];
      const anchors = [...faces[d].values()].filter(face => face.area >= minArea)
        .map(face => ({at: face.moment / face.area, area: face.area})).sort((a, b) => a.at - b.at);
      if (!anchors.length) continue;
      const nearestPlane = c => lo + Math.max(0, Math.min(N, Math.round((c - lo) / h))) * h;
      if (anchors.every(a => Math.abs(nearestPlane(a.at) - a.at) < near)) continue;    // nothing to move on this axis
      // faces closer than 0.6 pitches to each other: keep the larger one
      for (;;) {
        let drop = -1;
        for (let q = 0; q + 1 < anchors.length && drop < 0; q++) {
          if (anchors[q+1].at - anchors[q].at < 0.6 * h) drop = anchors[q].area < anchors[q+1].area ? q : q + 1;
        }
        if (drop < 0) break;
        anchors.splice(drop, 1);
      }
      // a face less than 0.6 pitches inside the box, but not at its end, leaves a sliver that cannot be meshed
      while (anchors.length && anchors[0].at - lo >= near && anchors[0].at - lo < 0.6 * h) anchors.shift();
      while (anchors.length && hi - anchors[anchors.length-1].at >= near && hi - anchors[anchors.length-1].at < 0.6 * h) anchors.pop();
      if (!anchors.length) continue;
      const stops = anchors.map(a => a.at);
      if (stops[0] - lo >= near) stops.unshift(lo);                    // solid below the first face
      if (hi - stops[stops.length-1] >= near) stops.push(hi);          // solid above the last face
      const planes = [stops[0]];
      for (let q = 0; q + 1 < stops.length; q++) {
        const a = stops[q], b = stops[q+1], cells = Math.max(1, Math.round((b - a) / h));
        for (let k = 1; k <= cells; k++) planes.push(k === cells ? b : a + (b - a) * k / cells);
      }
      result[d] = Float64Array.from(planes);
      aligned[d] = true;
      for (const face of anchors) {
        const index = planes.indexOf(face.at), moved = face.at - nearestPlane(face.at);
        if (Math.abs(moved) >= near) alignedPlanes[d].push({index, coordinate: face.at, movedBy: moved, faceArea: face.area});
      }
    }
    [planeX, planeY, planeZ] = result;
    Nx = planeX.length - 1; Ny = planeY.length - 1; Nz = planeZ.length - 1;
  }
  const gridPlanes = [planeX, planeY, planeZ];
  // Cell centers: the earlier expression is kept on an axis that was not aligned, so that
  // meshes without alignment are identical to those of earlier versions bit for bit.
  const centerX = Float64Array.from({length: Nx}, (_, i) => aligned[0] ? 0.5 * (planeX[i] + planeX[i+1]) : minX + (i + 0.5) * h);
  const centerY = Float64Array.from({length: Ny}, (_, j) => aligned[1] ? 0.5 * (planeY[j] + planeY[j+1]) : minY + (j + 0.5) * h);
  const centerZ = Float64Array.from({length: Nz}, (_, k) => aligned[2] ? 0.5 * (planeZ[k] + planeZ[k+1]) : minZ + (k + 0.5) * h);

  // ── Acceleration: XY-bucketed +Z ray casting ──────────────────
  // The fast inside-test casts a single vertical (+Z) ray from each query
  // point and counts triangle crossings above it (odd = inside). To avoid
  // testing every triangle, we bucket triangles into a coarse XY grid by
  // their projected bounding box. A vertical ray at (px,py) only needs
  // triangles whose XY-bbox contains (px,py) — a handful instead of all
  // 20k. O(1) amortised per query; makes base meshing and supersampling
  // both fast.
  function buildZRayIndex(tris) {
    const triCount = tris.length / 9;
    const G = Math.max(8, Math.min(128, Math.round(Math.sqrt(triCount))));
    let bminX = Infinity, bminY = Infinity, bmaxX = -Infinity, bmaxY = -Infinity;
    for (let t = 0; t < triCount; t++) {
      for (let v = 0; v < 3; v++) {
        const x = tris[t*9 + v*3], y = tris[t*9 + v*3 + 1];
        if (x < bminX) bminX = x; if (x > bmaxX) bmaxX = x;
        if (y < bminY) bminY = y; if (y > bmaxY) bmaxY = y;
      }
    }
    const gw = (bmaxX - bminX) || 1, gh = (bmaxY - bminY) || 1;
    const cellW = gw / G, cellH = gh / G;
    const buckets = Array.from({ length: G * G }, () => []);
    for (let t = 0; t < triCount; t++) {
      let tminX = Infinity, tminY = Infinity, tmaxX = -Infinity, tmaxY = -Infinity;
      for (let v = 0; v < 3; v++) {
        const x = tris[t*9 + v*3], y = tris[t*9 + v*3 + 1];
        if (x < tminX) tminX = x; if (x > tmaxX) tmaxX = x;
        if (y < tminY) tminY = y; if (y > tmaxY) tmaxY = y;
      }
      let gi0 = Math.max(0, Math.min(G-1, Math.floor((tminX - bminX) / cellW)));
      let gi1 = Math.max(0, Math.min(G-1, Math.floor((tmaxX - bminX) / cellW)));
      let gj0 = Math.max(0, Math.min(G-1, Math.floor((tminY - bminY) / cellH)));
      let gj1 = Math.max(0, Math.min(G-1, Math.floor((tmaxY - bminY) / cellH)));
      for (let gj = gj0; gj <= gj1; gj++)
        for (let gi = gi0; gi <= gi1; gi++)
          buckets[gi + G*gj].push(t);
    }
    return { tris, buckets, G, bminX, bminY, cellW, cellH };
  }

  const zIndex = layerTris.map(buildZRayIndex);

  const supersample = opts.supersample === true;
  // XY sample offsets (fractions of voxel size). For thin VERTICAL walls
  // (parallel to Z) a wall thinner than h in XY can sit between column
  // centres and be missed; supersampling adds corner-ward columns and ORs
  // the result to reduce that risk. Z occupancy still samples voxel centres:
  // a horizontal wall thinner than h can also disappear between centres.
  // Default OFF keeps the common case fast.
  const q = 0.3; // offset toward corners
  const xyOffsets = supersample
    ? [[0, 0], [-q, -q], [q, q], [q, -q], [-q, q]]
    : [[0, 0]];

  // ── Column-span voxelisation ──────────────────────────────────
  // For each XY column we gather the surface's Z-crossings ONCE per layer
  // (instead of re-testing every triangle at every Z level), sort them,
  // and fill all Nz voxels in the column by crossing parity: a voxel
  // centre is inside a layer iff an odd number of that layer's crossings
  // lie above it. This turns the old O(Nx·Ny·Nz·tris/col) inside-test into
  // O(Nx·Ny·tris/col + Nx·Ny·Nz) — typically a 10–50× speedup on tall
  // geometries like bellows. Walls must still be resolved by the grid.
  const voxLayer = new Int16Array(Nx * Ny * Nz).fill(-1);

  // Per-layer crossing scratch (reused each column to avoid allocation).
  const crossings = layerTris.map(() => []);
  // NOTE: no constant XY perturbation. A fixed offset (e.g. +εx, +εy on
  // every column) systematically biases the boundary toward one side and
  // breaks the left/right symmetry of an axisymmetric part — which then
  // seeds a consistent buckling direction in the solver. Columns are
  // placed symmetrically about the bbox centre, so sampling exactly at the
  // voxel centre keeps the voxelisation symmetric. Retry only when a
  // tangential hit gives an impossible odd number of crossings.

  // Gather a layer's Z-crossings at (px,py) into the target array.
  function castRay(px, py, idx, out) {
    out.length = 0;
    const { tris, buckets, G, bminX, bminY, cellW, cellH } = idx;
    const gi = Math.floor((px - bminX) / cellW);
    const gj = Math.floor((py - bminY) / cellH);
    if (gi < 0 || gi >= G || gj < 0 || gj >= G) return;
    const bucket = buckets[gi + G * gj];
    for (let bi = 0; bi < bucket.length; bi++) {
      const t = bucket[bi];
      const ax = tris[t*9],   ay = tris[t*9+1], az = tris[t*9+2];
      const bx = tris[t*9+3], by = tris[t*9+4], bz = tris[t*9+5];
      const cx = tris[t*9+6], cy = tris[t*9+7], cz = tris[t*9+8];
      const d = (by - cy)*(ax - cx) + (cx - bx)*(ay - cy);
      if (d === 0) continue;
      const invd = 1.0 / d;
      const la = ((by - cy)*(px - cx) + (cx - bx)*(py - cy)) * invd;
      const lb = ((cy - ay)*(px - cx) + (ax - cx)*(py - cy)) * invd;
      const lc = 1 - la - lb;
      if (la < 0 || lb < 0 || lc < 0) continue;
      // Interpolate relative to one vertex to avoid translation-dependent
      // rounding that can split coincident crossings of a planar face.
      out.push(az + lb*(bz-az) + lc*(cz-az));
    }
    // A ray on a shared triangle edge hits the same physical surface twice.
    // Count coincident crossings once; tolerance is tiny relative to a voxel.
    out.sort((a,b) => a-b);
    let write = 0;
    for (let i=0; i<out.length; i++) {
      if (write === 0 || Math.abs(out[i]-out[write-1]) > h*1e-8) out[write++] = out[i];
    }
    out.length = write;
  }

  // A closed surface has even parity from -infinity to +infinity. A ray
  // grazing an apex may produce one unique height instead of a pair. That
  // must not invert occupancy all the way down the column. Sample both
  // sides with a sub-voxel tilt in XY and prefer the solution without the
  // zero-width crossing. Smooth interior and exterior rays stay untouched.
  const alternate = [];
  function gatherCrossings(px, py, idx, out) {
    castRay(px, py, idx, out);
    if (!(out.length & 1)) return;
    const delta = Math.max(h * 1e-6, 4 * Number.EPSILON * Math.max(Math.abs(px), Math.abs(py)));
    if (delta > h * 0.01) {
      throw new Error('Meshing may produce a degenerate element. Move the geometry closer to the origin.');
    }
    castRay(px+delta, py+0.619*delta, idx, out);
    castRay(px-delta, py-0.619*delta, idx, alternate);
    if (!(alternate.length & 1) && ((out.length & 1) || alternate.length < out.length)) {
      out.length = alternate.length;
      for (let i=0; i<alternate.length; i++) out[i] = alternate[i];
    }
    if (out.length & 1) {
      throw new Error('Unpaired surface crossings in layer ' + (zIndex.indexOf(idx)+1) +
        '. Check for open or overlapping triangles and repair the input surface.');
    }
  }

  const nLayers = layerTris.length;
  const invNxNy = Nx * Ny;

  // Fill one voxel column from the current `crossings` arrays. When
  // orInto is true, unions supersample offsets while preserving the
  // documented last-layer-wins rule across ALL samples, not just one pass.
  function fillColumnFromCrossings(colBase, orInto) {
    for (let k = 0; k < Nz; k++) {
      const cz = centerZ[k];
      let found = -1;
      for (let L = nLayers - 1; L >= 0; L--) {
        const cr = crossings[L];
        let above = 0;
        for (let c = 0; c < cr.length; c++) if (cr[c] > cz) above++;
        if (above & 1) { found = L; break; }
      }
      const vi = colBase + invNxNy * k;
      if (orInto) {
        if (found > voxLayer[vi]) voxLayer[vi] = found;
      } else {
        voxLayer[vi] = found;
      }
    }
  }

  for (let j = 0; j < Ny; j++) {
    const cyBase = centerY[j];
    for (let i = 0; i < Nx; i++) {
      const cxBase = centerX[i];
      const colBase = i + Nx * j;

      if (!supersample) {
        for (let L = 0; L < nLayers; L++) gatherCrossings(cxBase, cyBase, zIndex[L], crossings[L]);
        fillColumnFromCrossings(colBase, false);
      } else {
        for (let s = 0; s < xyOffsets.length; s++) {
          const px = cxBase + xyOffsets[s][0] * h;
          const py = cyBase + xyOffsets[s][1] * h;
          for (let L = 0; L < nLayers; L++) gatherCrossings(px, py, zIndex[L], crossings[L]);
          fillColumnFromCrossings(colBase, true);
        }
      }
    }
  }

  // ── Optional heuristic wall sealing ─────────────────────────────
  // Flood-fill exterior air and count enclosed air. If little enclosed air
  // remains, fill narrow exterior-air voxels pinched between solid voxels.
  // This may repair a voxelisation gap, but cannot establish that the source
  // geometry was intended to contain a cavity. It can also close intentional
  // gaps and changes the reference geometry. Report every added voxel;
  // increasing resolution and inspecting the mesh remain necessary.
  // Set sealWalls to false to disable wall sealing.
  const sealWalls = opts.sealWalls !== false;
  let leakDetected = false;
  let sealedCount = 0;
  if (sealWalls) {
    const idxOf = (i, j, k) => i + Nx*(j + Ny*k);
    const total = Nx * Ny * Nz;

    // Flood-fill exterior air from all 6 domain faces.
    const exterior = new Uint8Array(total); // 1 = reachable exterior air
    const stack = [];
    const pushIfAir = (i,j,k) => {
      if (i<0||i>=Nx||j<0||j>=Ny||k<0||k>=Nz) return;
      const id = idxOf(i,j,k);
      if (voxLayer[id] < 0 && !exterior[id]) { exterior[id] = 1; stack.push(id); }
    };
    for (let j=0;j<Ny;j++) for (let i=0;i<Nx;i++){ pushIfAir(i,j,0); pushIfAir(i,j,Nz-1); }
    for (let k=0;k<Nz;k++) for (let i=0;i<Nx;i++){ pushIfAir(i,0,k); pushIfAir(i,Ny-1,k); }
    for (let k=0;k<Nz;k++) for (let j=0;j<Ny;j++){ pushIfAir(0,j,k); pushIfAir(Nx-1,j,k); }
    while (stack.length) {
      const id = stack.pop();
      const i = id % Nx, j = ((id / Nx) | 0) % Ny, k = (id / (Nx*Ny)) | 0;
      pushIfAir(i-1,j,k); pushIfAir(i+1,j,k);
      pushIfAir(i,j-1,k); pushIfAir(i,j+1,k);
      pushIfAir(i,j,k-1); pushIfAir(i,j,k+1);
    }

    // Count enclosed air (air not reachable from exterior).
    let enclosedAir = 0;
    for (let id = 0; id < total; id++) {
      if (voxLayer[id] < 0 && !exterior[id]) enclosedAir++;
    }

    // A leak is suspected when there is essentially no enclosed air
    // (the cavity has drained into the exterior). The threshold scales
    // with grid size to avoid false positives on tiny meshes.
    const minExpectedCavity = Math.max(8, Math.round(total * 0.001));
    if (enclosedAir < minExpectedCavity) {
      leakDetected = true;
      // Seal the leak channel: fill exterior-air voxels that are pinched
      // between solids (a wall with a hole). We only fill exterior voxels
      // that have solid neighbours on opposite faces along some axis AND
      // are not part of a wide-open region (≤ 3 air neighbours).
      const snapshot = voxLayer.slice();
      for (let k = 1; k < Nz-1; k++) {
        for (let j = 1; j < Ny-1; j++) {
          for (let i = 1; i < Nx-1; i++) {
            const id = idxOf(i,j,k);
            if (snapshot[id] >= 0 || !exterior[id]) continue;
            // count exterior-air face neighbours
            let airN = 0, pinchLayer = -1;
            const nb = [
              [i-1,j,k],[i+1,j,k],[i,j-1,k],[i,j+1,k],[i,j,k-1],[i,j,k+1]
            ];
            for (const [ni,nj,nk] of nb) {
              const nid = idxOf(ni,nj,nk);
              if (snapshot[nid] < 0) airN++;
            }
            // pinched along an axis?
            if (snapshot[idxOf(i-1,j,k)]>=0 && snapshot[idxOf(i+1,j,k)]>=0) pinchLayer = snapshot[idxOf(i-1,j,k)];
            else if (snapshot[idxOf(i,j-1,k)]>=0 && snapshot[idxOf(i,j+1,k)]>=0) pinchLayer = snapshot[idxOf(i,j-1,k)];
            else if (snapshot[idxOf(i,j,k-1)]>=0 && snapshot[idxOf(i,j,k+1)]>=0) pinchLayer = snapshot[idxOf(i,j,k+1)];
            // Fill only narrow pinch points (the leak channel), not open space.
            if (pinchLayer >= 0 && airN <= 3) {
              voxLayer[id] = pinchLayer;
              sealedCount++;
            }
          }
        }
      }
    }
  }

  // Count solid voxels first so we can preallocate exact-size tet arrays
  // (6 tets × 4 verts per solid voxel) instead of growing JS arrays.
  let solidVox = 0;
  const present = new Uint8Array(nLayers);
  for (let v = 0; v < voxLayer.length; v++) if (voxLayer[v] >= 0) {
    present[voxLayer[v]] = 1;
    solidVox++;
  }
  if (solidVox === 0) throw new Error('No solid voxels were resolved; check geometry, units, and mesh resolution.');
  // Check final layer assignment, including overlap precedence and sealing.
  // A thick assembly can still have lost an entire thin reinforcement.
  const missing = [];
  for (let i = 0; i < nLayers; i++) if (!present[i] && !allowed.includes(i)) {
    missing.push(`${i+1}${layers[i].name ? ' ('+layers[i].name+')' : ''}`);
  }
  if (missing.length) {
    throw new Error(`Material layer${missing.length===1?'':'s'} ${missing.join(', ')} received zero tetrahedra at resolution ${resolution}. Check units, layer order and overlap, or refine the mesh to resolve thin features.`);
  }
  const tetN = solidVox * 6;
  // A 140³ solid contains 16,464,000 tetrahedra. Check the exact final
  // count before allocating even the node lattice, let alone element arrays.
  // Callers can retain a successful first pass when a supersample exceeds budget.
  if (maxTets !== undefined && tetN > maxTets) {
    const error = new RangeError(`Mesh too large: ${tetN} tetrahedra exceed the limit of ${maxTets}. Lower the mesh resolution.`);
    error.code = 'MESH_TOO_LARGE';
    error.tetCount = tetN;
    error.maxTets = maxTets;
    throw error;
  }

  // Generate nodes & tets, deduplicating corner nodes by global index.
  //
  // Corner keys live in a bounded grid (Nx+1)·(Ny+1)·(Nz+1), so we use a
  // flat Int32Array lookup (-1 = unassigned) instead of a JS Map. Direct
  // indexing into a typed array is markedly faster than Map.get/set on the
  // hundreds of thousands of corner lookups a dense mesh generates.
  const cornerCount = (Nx + 1) * (Ny + 1) * (Nz + 1);
  const cornerLut = new Int32Array(cornerCount).fill(-1);
  const nodesX = [], nodesY = [], nodesZ = [];
  const latI = [], latJ = [], latK = [];
  let nodeN = 0;
  function getNode(ci, cj, ck) {
    const key = ci + (Nx + 1) * (cj + (Ny + 1) * ck);
    let idx = cornerLut[key];
    if (idx === -1) {
      idx = nodeN++;
      nodesX.push(planeX[ci]);
      nodesY.push(planeY[cj]);
      nodesZ.push(planeZ[ck]);
      latI.push(ci); latJ.push(cj); latK.push(ck);
      cornerLut[key] = idx;
    }
    return idx;
  }

  const TET_LOCAL = [
    [0, 1, 5, 7],
    [0, 1, 3, 7],
    [0, 2, 3, 7],
    [0, 2, 6, 7],
    [0, 4, 6, 7],
    [0, 4, 5, 7],
  ];
  const CORNER = [
    [0,0,0], [0,0,1], [0,1,0], [0,1,1],
    [1,0,0], [1,0,1], [1,1,0], [1,1,1],
  ];

  const tets = new Uint32Array(tetN * 4);
  const tetLayerArr = new Uint8Array(tetN);
  let tw = 0, tlw = 0;
  // One trilinear hexahedron per retained cube. Corner c of a cube
  // sits at offset CORNER[c]; cube q owns tetrahedra 6q .. 6q+5.
  const hexes = new Uint32Array(solidVox * 8);
  const hexLayerArr = new Uint8Array(solidVox);
  const hexCell = new Int32Array(solidVox * 3);
  let hw = 0, hq = 0;

  // Exposed cube faces: bit 1 is −z, 2 is −y, 4 is −x; shift
  // three bits left for the corresponding positive face.
  const exposed = new Uint8Array(solidVox);
  let boundaryFaces = 0;
  const corners = new Int32Array(8);
  for (let k = 0; k < Nz; k++) {
    for (let j = 0; j < Ny; j++) {
      for (let i = 0; i < Nx; i++) {
        const iv = i + Nx*(j + Ny*k);
        const layerIdx = voxLayer[iv];
        if (layerIdx < 0) continue;
        let mask = 0;
        if (k === 0    || voxLayer[iv - invNxNy] < 0) { mask |= 1;  boundaryFaces++; }
        if (j === 0    || voxLayer[iv - Nx]      < 0) { mask |= 2;  boundaryFaces++; }
        if (i === 0    || voxLayer[iv - 1]       < 0) { mask |= 4;  boundaryFaces++; }
        if (k === Nz-1 || voxLayer[iv + invNxNy] < 0) { mask |= 8;  boundaryFaces++; }
        if (j === Ny-1 || voxLayer[iv + Nx]      < 0) { mask |= 16; boundaryFaces++; }
        if (i === Nx-1 || voxLayer[iv + 1]       < 0) { mask |= 32; boundaryFaces++; }
        exposed[hq] = mask;

        for (let c = 0; c < 8; c++) {
          const o = CORNER[c];
          hexes[hw++] = getNode(i + o[0], j + o[1], k + o[2]);
        }
        hexCell[3*hq] = i; hexCell[3*hq+1] = j; hexCell[3*hq+2] = k;
        hexLayerArr[hq++] = layerIdx;
        // Mirrored pattern: reflect the corner numbering along each axis on
        // odd cubes. Node and element counts do not change.
        const mirror = mirrored ? ((i & 1) << 2) | ((j & 1) << 1) | (k & 1) : 0;
        for (let c = 0; c < 8; c++) corners[c] = hexes[hw - 8 + (c ^ mirror)];
        for (let ti = 0; ti < 6; ti++) {
          const t = TET_LOCAL[ti];
          tets[tw++] = corners[t[0]];
          tets[tw++] = corners[t[1]];
          tets[tw++] = corners[t[2]];
          tets[tw++] = corners[t[3]];
          tetLayerArr[tlw++] = layerIdx;
        }
      }
    }
  }

  // Interleave the three node coordinate arrays into a flat xyz buffer.
  const positions3 = new Float64Array(nodeN * 3);
  for (let n = 0; n < nodeN; n++) {
    positions3[n*3]   = nodesX[n];
    positions3[n*3+1] = nodesY[n];
    positions3[n*3+2] = nodesZ[n];
  }
  const nodeCount = nodeN;
  // Pick the smallest int dtype that fits the node count. Most demos
  // have N < 65k; a Uint16 array halves the index footprint with zero
  // accuracy loss (typed-array indexing reads identically at any dtype).
  const IndexArr = (nodeCount < 65535) ? Uint16Array : Uint32Array;
  const tetIdx = IndexArr === Uint32Array ? tets : new IndexArr(tets);
  // Reorientation may swap tet vertex order but doesn't change tet identity
  fixTetOrientation(positions3, tetIdx);

  const { surface, surfaceTet } = extractSurfaceFaces(
    tetIdx, hexes, hexCell, TET_LOCAL, mirrored, exposed, boundaryFaces, IndexArr);

  // ── Feature-thickness diagnostic ─────────────────────────────
  // Scan every grid-line in X, Y, Z and find the shortest run of "in"
  // voxels (any layer). Single-voxel runs flag a potentially under-resolved
  // feature; they do not establish physical collapse or mesh convergence.
  // Also report per-layer minimum thicknesses so user can tell which
  // model has the problem.
  const featureMetrics = computeFeatureThickness(voxLayer, Nx, Ny, Nz, layers.length);

  return {
    nodes:    positions3,
    tets:     tetIdx,
    surface:  surface,
    surfaceTet: surfaceTet,
    tetLayer: tetLayerArr,
    layerCount: layers.length,
    nodeCount: positions3.length / 3,
    tetCount:  tetIdx.length / 4,
    voxelSize: h,
    resolution: { Nx, Ny, Nz },
    bbox: { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
    featureMetrics,
    leakDetected,
    sealedVoxels: sealedCount,
    tetPattern,
    hexes: IndexArr === Uint32Array ? hexes : new IndexArr(hexes),
    hexLayer: hexLayerArr,
    hexCell,
    hexCount: solidVox,
    nodeLattice: Int32Array.from({length: nodeCount * 3}, (_, q) => (q % 3 === 0 ? latI : q % 3 === 1 ? latJ : latK)[(q / 3) | 0]),
    origin: [planeX[0], planeY[0], planeZ[0]],
    gridPlanes: {x: planeX, y: planeY, z: planeZ},
    alignedPlanes: {x: alignedPlanes[0], y: alignedPlanes[1], z: alignedPlanes[2]},
  };
}

// ── Feature-thickness analysis ──────────────────────────────────────
// Scans every grid-line of the voxel grid in each axis direction and
// finds the shortest run of "in" voxels. Returns:
//   minRunOverall   — min run length across all directions, all layers
//   minRunPerLayer  — array of length nLayers, min run for that specific layer
//   minRunInDir     — { x, y, z } overall mins per axis (any layer)
// A run of N means a feature is N voxels thick in that direction.
// N=0 means no solid run was found; N=1 flags a single-voxel feature.
// N≥2 alone does not demonstrate that a wall or its mechanics are resolved.
function computeFeatureThickness(voxLayer, Nx, Ny, Nz, nLayers) {
  let minOverall = Infinity;
  const minPerLayer = new Array(nLayers).fill(Infinity);
  const minInDir = { x: Infinity, y: Infinity, z: Infinity };

  // Helper: scan an array `seq` of layer indices (length n) and update
  // both the overall minimum and the per-layer minimum runs.
  function scanRuns(seq, dirKey) {
    let n = seq.length;
    let i = 0;
    while (i < n) {
      const L = seq[i];
      if (L < 0) { i++; continue; }                 // outside-air voxel
      let j = i;
      // The body stays solid across a material interface. Report its
      // thickness separately from each constituent material's thickness.
      while (j < n && seq[j] >= 0) j++;
      const run = j - i;
      if (run < minOverall) minOverall = run;
      if (run < minInDir[dirKey]) minInDir[dirKey] = run;
      for (let start = i; start < j;) {
        const layer = seq[start];
        let end = start + 1;
        while (end < j && seq[end] === layer) end++;
        minPerLayer[layer] = Math.min(minPerLayer[layer], end-start);
        start = end;
      }
      i = j;
    }
  }

  // Lines along X: fix (j, k), iterate i
  const lineX = new Int16Array(Nx);
  for (let k = 0; k < Nz; k++) {
    for (let j = 0; j < Ny; j++) {
      for (let i = 0; i < Nx; i++) lineX[i] = voxLayer[i + Nx*(j + Ny*k)];
      scanRuns(lineX, 'x');
    }
  }
  // Lines along Y
  const lineY = new Int16Array(Ny);
  for (let k = 0; k < Nz; k++) {
    for (let i = 0; i < Nx; i++) {
      for (let j = 0; j < Ny; j++) lineY[j] = voxLayer[i + Nx*(j + Ny*k)];
      scanRuns(lineY, 'y');
    }
  }
  // Lines along Z
  const lineZ = new Int16Array(Nz);
  for (let j = 0; j < Ny; j++) {
    for (let i = 0; i < Nx; i++) {
      for (let k = 0; k < Nz; k++) lineZ[k] = voxLayer[i + Nx*(j + Ny*k)];
      scanRuns(lineZ, 'z');
    }
  }

  // Replace any layer that never appeared (no voxels claimed) with -1
  // to distinguish from "thinnest feature is 0"
  for (let L = 0; L < nLayers; L++) {
    if (!isFinite(minPerLayer[L])) minPerLayer[L] = -1;
  }

  return {
    minRunOverall: isFinite(minOverall) ? minOverall : 0,
    minRunPerLayer: minPerLayer,
    minRunInDir: {
      x: isFinite(minInDir.x) ? minInDir.x : 0,
      y: isFinite(minInDir.y) ? minInDir.y : 0,
      z: isFinite(minInDir.z) ? minInDir.z : 0,
    },
  };
}

// Real volume for a tet given 4 node positions (each [x,y,z])
function signedVolumeOfTet(p0, p1, p2, p3) {
  const a = [p1[0]-p0[0], p1[1]-p0[1], p1[2]-p0[2]];
  const b = [p2[0]-p0[0], p2[1]-p0[1], p2[2]-p0[2]];
  const c = [p3[0]-p0[0], p3[1]-p0[1], p3[2]-p0[2]];
  // (a × b) · c / 6
  const cx = a[1]*b[2] - a[2]*b[1];
  const cy = a[2]*b[0] - a[0]*b[2];
  const cz = a[0]*b[1] - a[1]*b[0];
  return (cx*c[0] + cy*c[1] + cz*c[2]) / 6;
}

function fixTetOrientation(positions, tets) {
  for (let t = 0; t < tets.length; t += 4) {
    const i0 = tets[t]*3, i1 = tets[t+1]*3, i2 = tets[t+2]*3, i3 = tets[t+3]*3;
    const p0 = [positions[i0], positions[i0+1], positions[i0+2]];
    const p1 = [positions[i1], positions[i1+1], positions[i1+2]];
    const p2 = [positions[i2], positions[i2+1], positions[i2+2]];
    const p3 = [positions[i3], positions[i3+1], positions[i3+2]];
    const volume = signedVolumeOfTet(p0, p1, p2, p3);
    if (!Number.isFinite(volume) || volume === 0) {
      throw new Error('Meshing produced a degenerate element; move the geometry closer to the origin and check its scale.');
    }
    if (volume < 0) {
      // Swap last two to flip orientation
      const tmp = tets[t+2];
      tets[t+2] = tets[t+3];
      tets[t+3] = tmp;
    }
  }
}

/**
 * Extract the same oriented (triangle, owning tet) pairs as a scan of
 * every tetrahedron in face order, without hashing the interior. Each
 * exposed cube face has exactly two triangles. Internal cube faces match
 * by construction in both patterns, including across material interfaces.
 *
 * Every local tet spans the body diagonal (corner 0 to corner 7). Only
 * the two triangles opposite its endpoints can be on the cube boundary.
 * Example [0,1,5,7]: 1 & 5 = 1 marks the common high z bit, while
 * ~(1 | 5) & 7 = 2 marks the common low y bit. A mirrored axis swaps
 * that axis's low and high face without changing which node IDs we emit.
 */
function extractSurfaceFaces(tets, hexes, hexCell, pattern, mirrored, exposed, faceCount, IndexArr) {
  const surface = new IndexArr(faceCount * 6);
  const surfaceTet = new Uint32Array(faceCount * 2);
  let w = 0, wt = 0;
  for (let q = 0; q < exposed.length; q++) {
    const mask = exposed[q];
    if (!mask) continue;
    const mirror = mirrored ? ((hexCell[3*q] & 1) << 2) |
      ((hexCell[3*q+1] & 1) << 1) | (hexCell[3*q+2] & 1) : 0;
    const end = hexes[8*q + (7 ^ mirror)];
    for (let l = 0; l < 6; l++) {
      const tet = 6*q + l, t = 4*tet;
      const b = pattern[l][1], c = pattern[l][2];
      const hi = b & c, lo = 7 & ~(b | c);
      if (mask & ((mirror & hi) ? hi : hi << 3)) {
        // Opposite vertex 0, oriented outwards after fixTetOrientation.
        surface[w++] = tets[t+1]; surface[w++] = tets[t+2]; surface[w++] = tets[t+3];
        surfaceTet[wt++] = tet;
      }
      if (mask & ((mirror & lo) ? lo << 3 : lo)) {
        // The orientation fix may have swapped the final two vertices.
        const flipped = tets[t+2] === end;
        surface[w++] = tets[t];
        surface[w++] = tets[t + (flipped ? 1 : 2)];
        surface[w++] = tets[t + (flipped ? 3 : 1)];
        surfaceTet[wt++] = tet;
      }
    }
  }
  if (wt !== surfaceTet.length) throw new Error('Unexpected voxel boundary triangle count.');
  return { surface, surfaceTet };
}
