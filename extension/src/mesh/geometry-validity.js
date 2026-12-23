// Geometry checks use differences of stored coordinates. Work in the unit
// parameter cube [0,1]^3, so a regular H8's determinant equals its volume.
const EPS = Number.EPSILON;
const MIN_J = 1e-10;

// Inputs are the three edge vectors, in columns. The sum of the magnitudes
// of the six products bounds cancellation. Allow for edge subtractions,
// products, additions and underflow before trusting the determinant sign.
// Losing the sign is a rejection, even if rounding happened to give J > 0.
export function tetJacobian(ux,uy,uz,vx,vy,vz,wx,wy,wz,inv) {
  const a = vy*wz, b = vz*wy, c = vz*wx, d = vx*wz, e = vx*wy, f = vy*wx;
  const det = ux*(a-b) + uy*(c-d) + uz*(e-f);
  const permanent = Math.abs(ux)*(Math.abs(a)+Math.abs(b))
                  + Math.abs(uy)*(Math.abs(c)+Math.abs(d))
                  + Math.abs(uz)*(Math.abs(e)+Math.abs(f));
  const error = 32*EPS*permanent + 1e-300*(1+Math.abs(ux)+Math.abs(uy)+Math.abs(uz));
  if (!(Math.abs(det) > error)) return 0;
  const j = det * inv;
  return Number.isFinite(j) ? j : 0;
}

// The 12 directed edges, grouped by axis. Each Jacobian column is a
// bilinear convex combination of its four edges. Cache scratch only within
// this module: these numeric kernels run synchronously without callbacks.
const edges = new Float64Array(36);
const starts = [0,3,6,9, 0,3,12,15, 0,6,12,18];
const axes = [12,6,3];
const radius = new Float64Array(3);
const length = new Float64Array(3);

// det(dx/d(u,v,w)) has degree at most two in each parameter. By
// multilinearity, its 27 Bernstein coefficients are averages of the
// 4^3 possible edge triple products. For instance u occurs in the v and
// w columns, so the two u-bits add to its Bernstein index. Mixed bits
// have weight 1/2 since B^2_1(u) = 2 u (1-u).
const bin = new Uint8Array(64), weight = new Float64Array(64);
for (let i = 0; i < 64; i++) {
  const a = i >> 4, b = (i >> 2) & 3, c = i & 3;
  const u = (b >> 1) + (c >> 1), v = (a >> 1) + (c & 1), w = (a & 1) + (b & 1);
  bin[i] = 9*u + 3*v + w;
  weight[i] = 1 / ((u===1 ? 2 : 1) * (v===1 ? 2 : 1) * (w===1 ? 2 : 1));
}

const MAX_DEPTH = 36;
const levels = Array.from({length: MAX_DEPTH+1}, () => new Float64Array(27));
function coefficients() {
  const e = edges, out = levels[0];
  out.fill(0);
  let i = 0;
  for (let a = 0; a < 12; a += 3) {
    for (let b = 12; b < 24; b += 3) {
      const x = e[a+1]*e[b+2] - e[a+2]*e[b+1];
      const y = e[a+2]*e[b] - e[a]*e[b+2];
      const z = e[a]*e[b+1] - e[a+1]*e[b];
      for (let c = 24; c < 36; c += 3) {
        out[bin[i]] += weight[i] * (x*e[c] + y*e[c+1] + z*e[c+2]);
        i++;
      }
    }
  }
  return out;
}

// A polynomial on a box lies inside the convex hull of its coefficients.
// An inconclusive hull is not evidence of inversion. Bisect by de Casteljau
// until positivity is certified, or reject if a corner or work bound fails.
function positive(depth, floor, budget) {
  const b = levels[depth];
  let uncertain = false;
  for (let i = 0; i < 27; i++) {
    if (!Number.isFinite(b[i])) return false;
    if (b[i] > floor) continue;
    if (i%3 !== 1 && Math.floor(i/3)%3 !== 1 && Math.floor(i/9) !== 1) return false;
    uncertain = true;
  }
  if (!uncertain) return true;
  if (depth === MAX_DEPTH || --budget.remaining < 0) return false;
  // Split the most curved direction. Slender folds can vary in just one
  // parameter, in which case a uniform octree would waste the work limit.
  const child = levels[depth+1];
  let stride = 1, curvature = 0;
  for (let s = 1; s <= 9; s *= 3) {
    for (let k = 0; k < 27; k += 3*s) for (let i = k; i < k+s; i++) {
      const second = (b[i]-b[i+s]) + (b[i+2*s]-b[i+s]);
      if (second > curvature) { stride = s; curvature = second; }
    }
  }
  for (let half = 0; half < 2; half++) {
    for (let k = 0; k < 27; k += 3*stride) for (let i = k; i < k+stride; i++) {
      const a = b[i], m = b[i+stride], c = b[i+2*stride];
      const l = (a+m)*0.5, r = (m+c)*0.5, mid = (l+r)*0.5;
      child[i] = half ? mid : a;
      child[i+stride] = half ? r : l;
      child[i+2*stride] = half ? c : mid;
    }
    if (!positive(depth+1, floor, budget)) return false;
  }
  return true;
}

// Return a certified upper bound on the map determinant, or zero on failure.
// The reference upper bound makes det(current) > MIN_J * det(reference)
// sufficient everywhere, including on curved faces. No per-sample ratio
// or volume average is used to certify orientation.
function certifyHex(x, referenceUpper) {
  const e = edges;
  for (let axis = 0; axis < 3; axis++) {
    const base = axis*12;
    let norm = 0, diff = 0;
    for (let k = 0; k < 3; k++) {
      const i = axis*4, s = axes[axis], j = base+k;
      const a = e[j]   = x[starts[i]+s+k]   - x[starts[i]+k];
      const b = e[j+3] = x[starts[i+1]+s+k] - x[starts[i+1]+k];
      const c = e[j+6] = x[starts[i+2]+s+k] - x[starts[i+2]+k];
      const d = e[j+9] = x[starts[i+3]+s+k] - x[starts[i+3]+k];
      norm += Math.abs(a);
      diff += Math.max(Math.abs(b-a),Math.abs(c-a),Math.abs(d-a));
    }
    length[axis] = norm;
    radius[axis] = diff;
  }
  const u = length[0], v = length[1], w = length[2];
  const U = u+radius[0], V = v+radius[1], W = w+radius[2];
  const scale = U*V*W;
  if (!(scale > 0) || !Number.isFinite(scale)) return 0;
  // Conservative absolute allowance for edge differences, the six products
  // per determinant, up to eight contributions per coefficient and at most
  // two convex averages per subdivision level. Guard subnormal products too.
  const error = 512*EPS*scale + 1e-300*(1+U+V+W);
  const floor = (referenceUpper === 0 ? 6e-18 : MIN_J*referenceUpper) + error;
  const corner = e[0]*(e[13]*e[26]-e[14]*e[25]) + e[1]*(e[14]*e[24]-e[12]*e[26])
               + e[2]*(e[12]*e[25]-e[13]*e[24]);
  if (!(corner > floor) || !Number.isFinite(corner)) return 0;

  // Fast path. Replace the three corner columns one at a time. Each
  // determinant change is bounded by the product of the L1 column norms,
  // with the changed column bounded by its distance from the corner.
  const variation = radius[0]*v*w + U*radius[1]*w + U*V*radius[2];
  if (corner-variation > floor) return corner+variation+error;
  const b = coefficients();
  if (!positive(0, floor, {remaining: 4096})) return 0;
  let upper = 0;
  for (let i = 0; i < b.length; i++) upper = Math.max(upper,b[i]);
  return upper+error;
}

export function validHexGeometry(x, referenceUpper) {
  return referenceUpper > 0 && certifyHex(x,referenceUpper) > 0;
}

// A bit per local corner. A display triangulation may be mirrored, reordered
// or reoriented. Check the partition in the *parent* cube: its six tets
// must have one sixth of the volume each, with interior faces paired on
// opposite sides and every boundary square split along one diagonal.
const faces = [0x0f,0xf0,0x33,0xcc,0x55,0xaa];
const partitions = new Set();
function opposite(a,b) {
  // Two distinct corners of one square lie on its diagonal iff two bits differ.
  return (a^b) === 3 || (a^b) === 5 || (a^b) === 6;
}
function cubeDet(a,b,c,d) {
  return tetJacobian(
    (b>>2)-(a>>2), ((b>>1)&1)-((a>>1)&1), (b&1)-(a&1),
    (c>>2)-(a>>2), ((c>>1)&1)-((a>>1)&1), (c&1)-(a&1),
    (d>>2)-(a>>2), ((d>>1)&1)-((a>>1)&1), (d&1)-(a&1), 1);
}
function validPartition(masks) {
  let key = 0;
  for (const mask of masks.sort()) key = 256*key + mask;
  if (partitions.has(key)) return true;
  const internal = new Map(), exterior = new Map();
  for (const mask of masks) {
    const ids = [];
    for (let a = 0; a < 8; a++) if (mask & (1 << a)) ids.push(a);
    if (ids.length !== 4 || Math.abs(cubeDet(...ids)) !== 1) return false;
    for (const d of ids) {
      const tri = mask ^ (1 << d);
      const face = faces.find(f => (f & tri) === tri);
      if (face !== undefined) {
        const missing = Math.log2(face ^ tri);
        if (!exterior.has(face)) exterior.set(face,missing);
        else if (opposite(exterior.get(face),missing)) {
          exterior.set(face,-1);
        } else return false;
      } else {
        const side = cubeDet(...ids.filter(i => i !== d),d);
        if (!internal.has(tri)) internal.set(tri,side);
        else if (internal.get(tri) === -side) internal.set(tri,0);
        else return false;
      }
    }
  }
  if (!faces.every(f => exterior.get(f) === -1) || [...internal.values()].some(v => v !== 0)) return false;
  partitions.add(key);
  return true;
}

function localIndex(cells, k, n, id) {
  for (let i = 0; i < n; i++) if (cells[k+i] === id) return i;
  return -1;
}

function validateDisplay(tets, hexes, k, masks) {
  masks.fill(0);
  for (let j = 0; j < 24; j++) {
    const a = localIndex(hexes,k,8,tets[3*k+j]);
    if (a < 0) return false;
    masks[j>>2] |= 1 << a;
  }
  return validPartition(masks);
}

// Some closed pressure potentials use virtual cap triangles, or separate
// half-pressure surfaces for alternate diagonals. Such triangles need not
// match a display tet. Within one pressure selection each physical triangle
// may occur only once, regardless of its order or index in the mesh.
export function validatePressureSelection(surface, triIndices) {
  const seen = new Set(), ids = new Uint32Array(3);
  for (let j = 0; j < triIndices.length; j++) {
    const k = 3*triIndices[j];
    ids[0] = surface[k]; ids[1] = surface[k+1]; ids[2] = surface[k+2];
    const key = ids.sort().join(',');
    if (seen.has(key)) throw new Error('Duplicate pressure surface triangle.');
    seen.add(key);
  }
}

function validateSurface({nodes, tets, surface, surfaceTet}) {
  if (surfaceTet != null && surfaceTet.length !== (surface?.length ?? 0)/3) {
    throw new Error('Expected one owner tetrahedron per surface triangle.');
  }
  if (!surface?.length) return;
  for (let k = 0; k < surface.length; k += 3) {
    const a = 3*surface[k], b = 3*surface[k+1], c = 3*surface[k+2];
    // At least one projected area must be resolved, relative to the
    // magnitudes of the two products making up that component.
    let resolved = false;
    for (let i = 0; i < 3; i++) {
      const j = (i+1)%3;
      const p = (nodes[b+i]-nodes[a+i]) * (nodes[c+j]-nodes[a+j]);
      const q = (nodes[c+i]-nodes[a+i]) * (nodes[b+j]-nodes[a+j]);
      if (!Number.isFinite(p-q)) throw new Error('Non-finite surface triangle area at index ' + k/3 + '.');
      if (Math.abs(p-q) > 16*EPS*(Math.abs(p)+Math.abs(q)) + 1e-300) resolved = true;
    }
    if (!resolved) throw new Error('Degenerate surface triangle at index ' + k/3 + '.');
    if (surfaceTet != null) {
      const t = surfaceTet[k/3];
      if (!Number.isInteger(t) || t < 0 || 4*t >= tets.length ||
          localIndex(tets,4*t,4,surface[k]) < 0 || localIndex(tets,4*t,4,surface[k+1]) < 0 ||
          localIndex(tets,4*t,4,surface[k+2]) < 0) {
        throw new Error('Invalid surface triangle owner at index ' + k/3 + '.');
      }
    }
  }
}

// Validate before typed-array conversion can coerce holes, strings or nulls.
// The solver separately checks connectivity lengths and global index ranges.
export function validateMeshGeometry(mesh, hexMode) {
  const {nodes, tets, hexes, voxelSize} = mesh;
  if (voxelSize !== undefined && (!(voxelSize > 0) || !Number.isFinite(voxelSize))) {
    throw new Error('Voxel size must be finite and positive.');
  }
  for (let i = 0; i < nodes.length; i++) {
    if (!Number.isFinite(nodes[i])) throw new Error('Non-finite reference coordinates.');
  }
  const cells = hexMode ? hexes : tets, n = hexMode ? 8 : 4;
  const upper = hexMode ? new Float64Array(cells.length/8) : null;
  const x = new Float64Array(3*n), masks = new Uint8Array(6);
  const seen = new Set(), ids = new Uint32Array(n);
  for (let k = 0; k < cells.length; k += n) {
    for (let a = 0; a < n; a++) {
      const i = 3*(ids[a] = cells[k+a]);
      x[3*a] = nodes[i]; x[3*a+1] = nodes[i+1]; x[3*a+2] = nodes[i+2];
    }
    const key = ids.sort().join(',');
    if (seen.has(key)) throw new Error('Duplicate element at index ' + k/n + '.');
    seen.add(key);
    if (hexMode) {
      for (let a = 0; a < 24; a += 3) for (let b = 0; b < a; b += 3) {
        if (x[a] === x[b] && x[a+1] === x[b+1] && x[a+2] === x[b+2]) {
          throw new Error('Degenerate hexahedron with repeated or coincident corners at index ' + k/n + '.');
        }
      }
      if (!validateDisplay(tets,hexes,k,masks)) {
        throw new Error('Invalid display tetrahedra for hexahedron at index ' + k/n + '.');
      }
      const bound = certifyHex(x,0);
      if (!(bound > 0) || !Number.isFinite(bound)) {
        throw new Error('A hexahedron has a non-positive reference Jacobian or unresolved geometry at index ' + k/n + '.');
      }
      upper[k/n] = bound;
    } else {
      const det = tetJacobian(x[3]-x[0],x[4]-x[1],x[5]-x[2],
        x[6]-x[0],x[7]-x[1],x[8]-x[2],x[9]-x[0],x[10]-x[1],x[11]-x[2],1);
      if (Math.abs(det)/6 < 1e-18) throw new Error('Degenerate tetrahedron or invalid reference volume at index ' + k/n + '.');
    }
  }
  validateSurface(mesh);
  return upper;
}
