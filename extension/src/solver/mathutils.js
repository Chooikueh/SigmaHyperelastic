// mathutils.js — 3D linear algebra for the FEM core.
// 3x3 matrices stored as flat 9-arrays in row-major order:
//   [m00 m01 m02 m10 m11 m12 m20 m21 m22]
// Vectors as 3-arrays.

export function vec3(x = 0, y = 0, z = 0) { return [x, y, z]; }

export function vSub(a, b) { return [a[0]-b[0], a[1]-b[1], a[2]-b[2]]; }
export function vAdd(a, b) { return [a[0]+b[0], a[1]+b[1], a[2]+b[2]]; }
export function vScale(a, s) { return [a[0]*s, a[1]*s, a[2]*s]; }
export function vDot(a, b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]; }
export function vCross(a, b) {
  return [
    a[1]*b[2] - a[2]*b[1],
    a[2]*b[0] - a[0]*b[2],
    a[0]*b[1] - a[1]*b[0],
  ];
}
export function vLen(a) { return Math.hypot(a[0], a[1], a[2]); }
export function vNorm(a) {
  const l = vLen(a);
  return l > 1e-30 ? [a[0]/l, a[1]/l, a[2]/l] : [0,0,0];
}

// 3x3 matrix from three column vectors
export function matFromCols(c0, c1, c2) {
  return [
    c0[0], c1[0], c2[0],
    c0[1], c1[1], c2[1],
    c0[2], c1[2], c2[2],
  ];
}

export function mat3Identity() { return [1,0,0, 0,1,0, 0,0,1]; }

export function mat3Det(m) {
  return (
      m[0]*(m[4]*m[8] - m[5]*m[7])
    - m[1]*(m[3]*m[8] - m[5]*m[6])
    + m[2]*(m[3]*m[7] - m[4]*m[6])
  );
}

export function mat3Inv(m) {
  const a = m[4]*m[8] - m[5]*m[7];
  const b = m[5]*m[6] - m[3]*m[8];
  const c = m[3]*m[7] - m[4]*m[6];
  const det = m[0]*a + m[1]*b + m[2]*c;
  if (Math.abs(det) < 1e-30) return null;
  const id = 1.0 / det;
  return [
     a*id,                    (m[2]*m[7] - m[1]*m[8])*id, (m[1]*m[5] - m[2]*m[4])*id,
     b*id,                    (m[0]*m[8] - m[2]*m[6])*id, (m[2]*m[3] - m[0]*m[5])*id,
     c*id,                    (m[1]*m[6] - m[0]*m[7])*id, (m[0]*m[4] - m[1]*m[3])*id,
  ];
}

export function mat3Mul(a, b) {
  const r = new Array(9);
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      r[i*3+j] = a[i*3]*b[j] + a[i*3+1]*b[3+j] + a[i*3+2]*b[6+j];
    }
  }
  return r;
}

export function mat3Transpose(m) {
  return [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];
}

export function mat3MulVec(m, v) {
  return [
    m[0]*v[0] + m[1]*v[1] + m[2]*v[2],
    m[3]*v[0] + m[4]*v[1] + m[5]*v[2],
    m[6]*v[0] + m[7]*v[1] + m[8]*v[2],
  ];
}

// Outer product u ⊗ v -> 3x3
export function outerProduct(u, v) {
  return [
    u[0]*v[0], u[0]*v[1], u[0]*v[2],
    u[1]*v[0], u[1]*v[1], u[1]*v[2],
    u[2]*v[0], u[2]*v[1], u[2]*v[2],
  ];
}

export function mat3AddInPlace(a, b) {
  for (let i = 0; i < 9; i++) a[i] += b[i];
  return a;
}

export function mat3Scale(m, s) {
  const r = new Array(9);
  for (let i = 0; i < 9; i++) r[i] = m[i]*s;
  return r;
}

// ─── Symmetric 3x3 eigendecomposition via Jacobi rotations ─────────
// Returns { values: [λ1,λ2,λ3], vectors: [v1, v2, v3] }
// where vᵢ is a 3-array unit eigenvector.
// Uses cyclic Jacobi - robust for all symmetric inputs incl. degenerate.
export function symmetricEigen(m) {
  // Normalize before Jacobi iteration: an absolute stopping tolerance made
  // the eigenvectors depend on whether the same geometry used metres or
  // millimetres, and skipped rotations entirely for small covariance values.
  const scale = Math.max(Math.abs(m[0]), Math.abs(m[1]), Math.abs(m[2]),
    Math.abs(m[4]), Math.abs(m[5]), Math.abs(m[8]));
  if (!Number.isFinite(scale)) throw new Error('Eigendecomposition requires a finite symmetric matrix.');
  if (scale === 0) return {values:[0,0,0], vectors:[[1,0,0],[0,1,0],[0,0,1]]};
  // Working symmetric matrix (we'll mutate)
  const a = [
    m[0]/scale, m[1]/scale, m[2]/scale,
    m[1]/scale, m[4]/scale, m[5]/scale,
    m[2]/scale, m[5]/scale, m[8]/scale,
  ];
  // Eigenvectors (start as identity, rotate as we go)
  const v = mat3Identity();

  for (let iter = 0; iter < 50; iter++) {
    // Find largest off-diagonal magnitude
    let p = 0, q = 1;
    let maxOff = Math.abs(a[1]);
    if (Math.abs(a[2]) > maxOff) { p = 0; q = 2; maxOff = Math.abs(a[2]); }
    if (Math.abs(a[5]) > maxOff) { p = 1; q = 2; maxOff = Math.abs(a[5]); }
    if (maxOff <= 4*Number.EPSILON) break;

    const apq = a[p*3 + q];
    const app = a[p*3 + p];
    const aqq = a[q*3 + q];

    // Compute Jacobi rotation
    let theta, t;
    if (Math.abs(apq) < 1e-30) break;
    theta = (aqq - app) / (2 * apq);
    if (Math.abs(theta) < 1e30) {
      t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta*theta + 1));
    } else {
      t = 1 / (2 * theta);
    }
    const c = 1 / Math.sqrt(t*t + 1);
    const s = t * c;

    // Apply rotation: a' = R^T a R
    const newApp = app - t * apq;
    const newAqq = aqq + t * apq;
    a[p*3 + p] = newApp;
    a[q*3 + q] = newAqq;
    a[p*3 + q] = 0;
    a[q*3 + p] = 0;

    // Update other elements (rows/cols p and q)
    for (let r = 0; r < 3; r++) {
      if (r !== p && r !== q) {
        const arp = a[r*3 + p];
        const arq = a[r*3 + q];
        a[r*3 + p] = c * arp - s * arq;
        a[p*3 + r] = a[r*3 + p];
        a[r*3 + q] = s * arp + c * arq;
        a[q*3 + r] = a[r*3 + q];
      }
    }

    // Update eigenvector matrix V := V R
    for (let r = 0; r < 3; r++) {
      const vrp = v[r*3 + p];
      const vrq = v[r*3 + q];
      v[r*3 + p] = c * vrp - s * vrq;
      v[r*3 + q] = s * vrp + c * vrq;
    }
  }

  const values = [a[0]*scale, a[4]*scale, a[8]*scale];
  const vectors = [
    [v[0], v[3], v[6]],
    [v[1], v[4], v[7]],
    [v[2], v[5], v[8]],
  ];

  return { values, vectors };
}
