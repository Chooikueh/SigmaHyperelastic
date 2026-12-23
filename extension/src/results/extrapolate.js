// extrapolate.js — Unit-cell extrapolation for periodic soft actuators.
//
// Idea: a PneuNet-style actuator is a chain of N identical
// chambers. Simulating all N is wasteful when each one deforms identically.
// Instead, simulate one cell, then extract the rigid-body
// transformation T that the cell's "out" face has undergone relative to
// its "in" face. Stacking N cells means applying T^k to copy k.
//
// MATH: We solve a Procrustes problem. Given corresponding points on the
// input face (in reference) and points on the output face (in reference),
// after deformation we have new positions. The transformation T (rotation
// R + translation t) is the rigid motion that best maps:
//
//     deformed_input_face  →  deformed_output_face
//
// In an undeformed cell, T is just a translation by the cell length L
// along the stacking axis (the cell shifts you forward by L with no
// rotation). After deformation, T = R · (something) + t where R is the
// per-cell rotation that adjacent cells experience relative to each other.
//
// PROCRUSTES: classical SVD-based rigid alignment.
//   Given P_in (3×N), P_out (3×N) point sets:
//     1. Subtract centroids → P̃_in, P̃_out
//     2. Compute covariance H = P̃_in @ P̃_out^T  (3×3)
//     3. SVD: H = U Σ V^T
//     4. R = V · diag(1, 1, det(V·U^T)) · U^T   (handle reflection)
//     5. t = c_out − R · c_in
//
// CORRESPONDENCE: in our voxel mesh, each ±X face is a regular grid of
// nodes. Nodes at (X_min, y, z) on the input face correspond one-to-one
// with nodes at (X_max, y, z) on the output face — same (y, z), different x.
// We find pairs by snapping (y, z) to a tolerance proportional to voxel size.

import { symmetricEigen, mat3Mul, mat3Transpose, mat3Det, mat3MulVec, matFromCols,
  vNorm, vLen, vDot, vCross } from '../solver/mathutils.js';

/**
 * Find the input/output face node pairs for unit-cell extrapolation.
 *
 * @param {object} mesh        The tet mesh from the voxeliser.
 * @param {string} axis        Stacking axis: '+x' / '-x' / '+y' / '-y' / '+z' / '-z'.
 *                             '+x' means the input face is at X_min and output at X_max.
 * @param {number} faceTol     Tolerance for picking nodes on a face (m). Defaults to 0.4 × voxel size.
 *
 * Returns { inputNodes: [...], outputNodes: [...], pairs: [[inIdx, outIdx], ...], stackingDim, cellLength }
 *  where stackingDim is 0 (x), 1 (y), or 2 (z), and cellLength is the
 *  reference distance between the two faces along the stacking axis.
 */
export function findFacePairs(mesh, axis = '+x', faceTol = null) {
  const dimMap = { x: 0, y: 1, z: 2 };
  if (!/^[+-][xyz]$/.test(axis)) throw new Error('axis must be one of +x,-x,+y,-y,+z,-z');
  const sign = axis[0] === '+' ? +1 : -1;
  const dim  = dimMap[axis[1]];

  const tol = faceTol ?? (mesh.voxelSize * 0.4);

  // Bbox along stacking dim
  let minD = Infinity, maxD = -Infinity;
  for (let i = 0; i < mesh.nodeCount; i++) {
    const v = mesh.nodes[i*3 + dim];
    if (v < minD) minD = v;
    if (v > maxD) maxD = v;
  }

  // Input face = the face the user points the stacking direction AWAY from.
  // For axis = '+x', stacking goes in +x direction, so cell N+1 is to the +x
  // of cell N. The face that connects cell N to cell N+1 is cell N's +x face;
  // the face that connects cell N to cell N-1 is cell N's -x face.
  // So the "input" face (where cell N receives from cell N-1) is at minD,
  // and the "output" face (where cell N hands off to cell N+1) is at maxD.
  // For axis = '-x', it's reversed.
  const inputFaceLevel  = sign > 0 ? minD : maxD;
  const outputFaceLevel = sign > 0 ? maxD : minD;
  const cellLength = Math.abs(maxD - minD);

  // Collect nodes on each face
  const inputNodes  = [];
  const outputNodes = [];
  for (let i = 0; i < mesh.nodeCount; i++) {
    const v = mesh.nodes[i*3 + dim];
    if (Math.abs(v - inputFaceLevel)  < tol) inputNodes.push(i);
    if (Math.abs(v - outputFaceLevel) < tol) outputNodes.push(i);
  }

  // Pair nodes by matching (other two coords). Voxel mesh has identical
  // YZ structure on both faces so this is bijective.
  const otherDims = [0, 1, 2].filter(d => d !== dim);
  // Snap relative to one mesh node. Half-integer rounding in world
  // coordinates can merge neighbors on odd grids or translated cells.
  const originA = mesh.nodes[otherDims[0]], originB = mesh.nodes[otherDims[1]];
  const key = (i) => {
    const a = mesh.nodes[i*3 + otherDims[0]];
    const b = mesh.nodes[i*3 + otherDims[1]];
    // Snap to voxel grid
    const ka = Math.round((a-originA) / mesh.voxelSize);
    const kb = Math.round((b-originB) / mesh.voxelSize);
    return ka + ',' + kb;
  };
  const inputByKey = new Map();
  for (const i of inputNodes) inputByKey.set(key(i), i);
  const pairs = [];
  for (const o of outputNodes) {
    const k = key(o);
    const i = inputByKey.get(k);
    if (i !== undefined) pairs.push([i, o]);
  }

  return {
    inputNodes,
    outputNodes,
    pairs,
    stackingDim: dim,
    stackingSign: sign,
    cellLength,
    inputFaceLevel,
    outputFaceLevel,
  };
}

/**
 * Compute the per-cell rigid transformation T from the deformed unit cell.
 *
 * @param {ArrayLike<number>} positions   Deformed nodal positions (length 3N).
 * @param {object} pairs             Output of findFacePairs: { pairs, stackingDim, cellLength, ... }.
 *
 * Returns { R: 3×3 rotation, t: 3-vec translation, rotationAngle, rotationAxis, strain }
 *   where T applied to a point p gives R · p + t (i.e., this is the transform that
 *   maps the cell's input face to its output face in the deformed configuration).
 *   `strain` is the stretch of a constant-curvature centreline joining the
 *   two face centroids, minus one. `axialSpacingChange` is the change in
 *   centroid spacing along the original axis divided by the cell length;
 *   bending alone makes it negative. A rigid motion of the cell changes neither
 *   the rotation nor `strain`.
 */
export function extractCellTransform(positions, pairs) {
  const ps = pairs.pairs;
  if (![0,1,2].includes(pairs.stackingDim) || !Number.isFinite(pairs.cellLength)
      || pairs.cellLength <= 0) throw new Error('Expected a stacking dimension and positive cell length.');
  if (ps.length < 3) {
    throw new Error(`Need ≥3 face pairs for Procrustes; got ${ps.length}`);
  }

  // Gather deformed positions of input and output faces
  const N = ps.length;
  const Pin  = new Float64Array(N * 3);
  const Pout = new Float64Array(N * 3);
  const usedIn = new Set(), usedOut = new Set();
  for (let k = 0; k < N; k++) {
    const i = ps[k][0];
    const o = ps[k][1];
    if (![i,o].every(n=>Number.isInteger(n) && n>=0 && 3*n+2<positions.length)) {
      throw new Error('Face pairs contain an invalid node index.');
    }
    if (usedIn.has(i) || usedOut.has(o)) throw new Error('Face pairs must be one-to-one.');
    usedIn.add(i);
    usedOut.add(o);
    Pin [k*3]   = positions[i*3];   Pin [k*3+1] = positions[i*3+1]; Pin [k*3+2] = positions[i*3+2];
    Pout[k*3]   = positions[o*3];   Pout[k*3+1] = positions[o*3+1]; Pout[k*3+2] = positions[o*3+2];
  }

  // Centroids
  let cinX=0, cinY=0, cinZ=0, coutX=0, coutY=0, coutZ=0;
  for (let k = 0; k < N; k++) {
    cinX  += Pin [k*3];  cinY  += Pin [k*3+1]; cinZ  += Pin [k*3+2];
    coutX += Pout[k*3];  coutY += Pout[k*3+1]; coutZ += Pout[k*3+2];
  }
  cinX /= N;  cinY /= N;  cinZ /= N;
  coutX /= N; coutY /= N; coutZ /= N;

  // Centered point sets, then build cross-covariance H = P̃in^T · P̃out
  // (We want R that takes input → output: minimise ||R · P̃in - P̃out||,
  //  giving H = P̃in · P̃out^T in the standard formulation.)
  let h00=0,h01=0,h02=0, h10=0,h11=0,h12=0, h20=0,h21=0,h22=0;
  for (let k = 0; k < N; k++) {
    const ix = Pin [k*3]   - cinX,  iy = Pin [k*3+1] - cinY,  iz = Pin [k*3+2] - cinZ;
    const ox = Pout[k*3]   - coutX, oy = Pout[k*3+1] - coutY, oz = Pout[k*3+2] - coutZ;
    h00 += ix*ox; h01 += ix*oy; h02 += ix*oz;
    h10 += iy*ox; h11 += iy*oy; h12 += iy*oz;
    h20 += iz*ox; h21 += iz*oy; h22 += iz*oz;
  }
  const H = [h00,h01,h02, h10,h11,h12, h20,h21,h22];

  // Use one eigensystem. Repeated singular values (e.g. a square face)
  // make independently chosen left and right bases arbitrary. Derive both
  // input directions from the paired output directions using H instead.
  const scale = Math.max(...H.map(Math.abs));
  if (!(scale>0 && Number.isFinite(scale))) throw new Error('Collapsed or nonfinite face fit.');
  const h = H.map(v=>v/scale);
  const eig = symmetricEigen(mat3Mul(mat3Transpose(h),h));
  const [a,b,c] = [0,1,2].sort((i,j)=>eig.values[j]-eig.values[i]);
  if (!(eig.values[b]>1e-14*eig.values[a])) {
    throw new Error('Face pairs are collinear or too ill-conditioned for a unique rotation.');
  }
  if (mat3Det(h)<0 && eig.values[c]>0 &&
      Math.abs(eig.values[b]-eig.values[c])<=1e-12*eig.values[a]) {
    throw new Error('Reflected face pairs have no unique best proper rotation.');
  }
  const va = eig.vectors[a], vb = eig.vectors[b];
  const ua = vNorm(mat3MulVec(h,va)), hvb = mat3MulVec(h,vb);
  const projection = vDot(ua,hvb);
  const ub = vNorm(hvb.map((x,i)=>x-projection*ua[i]));
  // Complete both bases by cross product. This enforces det(R) = +1
  // even for planar patches where the third singular value is zero.
  const U = matFromCols(ua,ub,vCross(ua,ub));
  const V = matFromCols(va,vb,vCross(va,vb));
  const R = mat3Mul(V,mat3Transpose(U));

  // Translation: t = c_out − R · c_in
  const Rci_x = R[0]*cinX + R[1]*cinY + R[2]*cinZ;
  const Rci_y = R[3]*cinX + R[4]*cinY + R[5]*cinZ;
  const Rci_z = R[6]*cinX + R[7]*cinY + R[8]*cinZ;
  const t = [coutX - Rci_x, coutY - Rci_y, coutZ - Rci_z];

  // Diagnostics: angle/axis of R, longitudinal strain
  const skew = [R[7]-R[5], R[2]-R[6], R[3]-R[1]];
  const sin2 = vLen(skew), cos2 = R[0]+R[4]+R[8]-1;
  const angle = Math.atan2(sin2,cos2);
  let rotationAxis = sin2>0 ? vNorm(skew) : [1,0,0];
  if (cos2<0 && sin2<1e-7) {
    // Near a half-turn the skew vanishes. Recover the axis from R + I.
    const diag = [R[0],R[4],R[8]], k = diag.indexOf(Math.max(...diag));
    rotationAxis = vNorm(diag.map((x,i)=>i===k ? 1+x : (R[i*3+k]+R[k*3+i])/2));
    if (sin2>1e-12 && vDot(rotationAxis,skew)<0) rotationAxis = rotationAxis.map(x=>-x);
  }

  // Centreline stretch. The chord between the two face centroids shortens
  // when the cell bends, so its projection on the original axis is not a
  // strain: an inextensible 30° bend would read −4.5 %. Join the centroids
  // by the helix of the fitted screw motion instead. The part of the chord
  // across the rotation axis spans an arc of the fitted angle. The part
  // along the axis is unchanged. Pure stretch and pure twist keep the chord.
  const chord = [coutX-cinX, coutY-cinY, coutZ-cinZ];
  const along = vDot(chord,rotationAxis);
  const across = Math.sqrt(Math.max(0, vDot(chord,chord) - along*along));
  const half = angle/2;
  const arcFactor = half > 1e-4 ? half/Math.sin(half) : 1 + half*half/6;
  const centreline = Math.hypot(along, across*arcFactor);
  const strain = (centreline - pairs.cellLength) / pairs.cellLength;
  const axialSpacingChange = (Math.abs(chord[pairs.stackingDim]) - pairs.cellLength) / pairs.cellLength;

  return {
    R, t,
    rotationAngle: angle,                // rad
    rotationAxis,
    strain,                              // centreline stretch − 1 (constant curvature assumed)
    axialSpacingChange,                  // change in centroid spacing along the original axis ÷ cell length
    centroidIn:  [cinX, cinY, cinZ],
    centroidOut: [coutX, coutY, coutZ],
  };
}

/**
 * Compose two rigid transforms: T2 ∘ T1 means first apply T1, then T2.
 * In matrix-vector form: (T2 ∘ T1)(x) = R2·(R1·x + t1) + t2 = R2·R1·x + (R2·t1 + t2).
 */
export function composeTransforms(T1, T2) {
  const R = mat3Mul(T2.R, T1.R);
  const Rt1x = T2.R[0]*T1.t[0] + T2.R[1]*T1.t[1] + T2.R[2]*T1.t[2];
  const Rt1y = T2.R[3]*T1.t[0] + T2.R[4]*T1.t[1] + T2.R[5]*T1.t[2];
  const Rt1z = T2.R[6]*T1.t[0] + T2.R[7]*T1.t[1] + T2.R[8]*T1.t[2];
  const t = [Rt1x + T2.t[0], Rt1y + T2.t[1], Rt1z + T2.t[2]];
  return { R, t };
}

/**
 * Build the chain of cumulative transforms for a stack of N cells.
 *   chain[0] = identity (cell 0 is in place)
 *   chain[k] = T applied k times = T ∘ T ∘ ... ∘ T (k times)
 */
export function buildStackChain(T, N) {
  const I = { R: [1,0,0, 0,1,0, 0,0,1], t: [0,0,0] };
  const out = [I];
  let acc = I;
  for (let k = 1; k < N; k++) {
    acc = composeTransforms(acc, T);  // acc := T ∘ acc  (in spatial-frame composition)
    out.push(acc);
  }
  return out;
}

/**
 * Apply a rigid transform to a 3-vector, returning a new array.
 */
export function applyTransform(T, p) {
  return [
    T.R[0]*p[0] + T.R[1]*p[1] + T.R[2]*p[2] + T.t[0],
    T.R[3]*p[0] + T.R[4]*p[1] + T.R[5]*p[2] + T.t[1],
    T.R[6]*p[0] + T.R[7]*p[1] + T.R[8]*p[2] + T.t[2],
  ];
}

/**
 * Convert a rigid transform { R, t } to a column-major Float32Array(16)
 * suitable for THREE.Matrix4.fromArray(). THREE uses column-major.
 */
export function transformToMatrix4(T) {
  const R = T.R, t = T.t;
  // Row-major 3x3 R; column-major 4x4:
  // col0 = (R00, R10, R20, 0)
  // col1 = (R01, R11, R21, 0)
  // col2 = (R02, R12, R22, 0)
  // col3 = (t0,  t1,  t2,  1)
  return new Float32Array([
    R[0], R[3], R[6], 0,
    R[1], R[4], R[7], 0,
    R[2], R[5], R[8], 0,
    t[0], t[1], t[2], 1,
  ]);
}
