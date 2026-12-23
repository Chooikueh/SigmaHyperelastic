// cavity.js — Detect pressure cavities in the oriented boundary of a tet mesh.
//
// extractSurfaceFaces() orients every triangle away from the elastomer.
// A closed external skin therefore encloses positive signed volume; a
// closed internal cavity encloses negative signed volume. This works for
// multiple disconnected bodies and solid islands inside a cavity without
// assuming that every shell except the largest bounding box is a cavity.
// Open, inconsistently oriented, or nonmanifold components are unclassified
// and must not receive automatic cavity pressure. This does not establish
// that a source STL is free of self-intersections or adequately resolved.
//
// detectShells(mesh) -> [{ id, kind, triIndices, area, bbox, signedVolume,
//                         closed, topologyIssue }]

export function detectShells(mesh) {
  const surf = mesh.surface;
  const nodes = mesh.nodes;
  if (!Number.isSafeInteger(surf?.length) || surf.length % 3 ||
      !Number.isSafeInteger(nodes?.length) || nodes.length % 3) {
    throw new Error('Shell detection requires complete xyz positions and surface triangles.');
  }
  const triCount = surf.length / 3;
  const nodeCount = nodes.length / 3;
  for (const i of surf) {
    if (!Number.isInteger(i) || i < 0 || i >= nodeCount) {
      throw new Error('Surface triangle index is outside the node array.');
    }
  }

  // ── 1. Connected components by shared edges ─────────────────────
  // For each tri, list its 3 edges as canonical (lo, hi) pairs.
  // Two tris are neighbours if they share an edge.
  const edgeToTris = new Map(); // 'lo,hi' -> [triA, triB?]
  const edgeWinding = new Map();
  // A corner is the offset of a vertex in the flat surface index array.
  // Follow its outgoing edge across to the same vertex on the opposite
  // triangle. On a closed manifold these links form a single cycle per node.
  const nextAround = new Int32Array(surf.length).fill(-1);
  for (let t = 0; t < triCount; t++) {
    const a = surf[t*3], b = surf[t*3+1], c = surf[t*3+2];
    addEdge(a, b, t, 0); addEdge(b, c, t, 1); addEdge(c, a, t, 2);
  }
  function addEdge(p, q, t, i) {
    const lo = Math.min(p, q), hi = Math.max(p, q);
    const key = lo + ',' + hi;
    let arr = edgeToTris.get(key);
    if (!arr) { arr = []; edgeToTris.set(key, arr); }
    if (arr.length === 1) {
      const other = arr[0] * 3;
      const j = surf[other] === q ? 0 : surf[other+1] === q ? 1 : 2;
      if (surf[other + (j+1)%3] === p) {
        nextAround[t*3 + i] = other + (j+1)%3;
        nextAround[other + j] = t*3 + (i+1)%3;
      }
    }
    arr.push(t);
    edgeWinding.set(key, (edgeWinding.get(key) || 0) + (p < q ? 1 : -1));
  }

  // BFS over tris
  const compOf = new Int32Array(triCount).fill(-1);
  const components = [];
  for (let start = 0; start < triCount; start++) {
    if (compOf[start] !== -1) continue;
    const compId = components.length;
    const tris = [];
    const queue = [start];
    compOf[start] = compId;
    while (queue.length) {
      const t = queue.pop();
      tris.push(t);
      const a = surf[t*3], b = surf[t*3+1], c = surf[t*3+2];
      for (const [p, q] of [[a,b],[b,c],[c,a]]) {
        const lo = Math.min(p, q), hi = Math.max(p, q);
        const neighbours = edgeToTris.get(lo + ',' + hi) || [];
        for (const nt of neighbours) {
          if (compOf[nt] === -1) {
            compOf[nt] = compId;
            queue.push(nt);
          }
        }
      }
    }
    components.push({ id: compId, triIndices: tris });
  }

  // Two otherwise closed skins may touch at a single mesh node. Every
  // edge still occurs twice, but the node has multiple disconnected fans.
  // Reject both skins as pressure boundaries even if their volumes are valid.
  const firstFan = new Int32Array(nodeCount).fill(-1);
  const pinched = new Uint8Array(components.length);
  for (let start = 0; start < surf.length; start++) {
    if (nextAround[start] === -2) continue;
    const vertex = surf[start], component = compOf[Math.floor(start/3)];
    if (firstFan[vertex] >= 0) {
      pinched[component] = pinched[firstFan[vertex]] = 1;
    } else firstFan[vertex] = component;
    let current = start;
    while (current >= 0) {
      const next = nextAround[current];
      nextAround[current] = -2;
      current = next;
    }
  }

  // ── 2. Per-component metrics: area, bbox, volume ─────────────────
  for (const c of components) {
    let area = 0, volume6 = 0, correction = 0;
    let topologyIssue = null;
    const first = surf[c.triIndices[0]*3];
    // A local origin prevents catastrophic cancellation after translation.
    const ox = nodes[first*3], oy = nodes[first*3+1], oz = nodes[first*3+2];
    let minX=Infinity, minY=Infinity, minZ=Infinity, maxX=-Infinity, maxY=-Infinity, maxZ=-Infinity;
    for (const t of c.triIndices) {
      const ia = surf[t*3], ib = surf[t*3+1], ic = surf[t*3+2];
      const ax = nodes[ia*3], ay = nodes[ia*3+1], az = nodes[ia*3+2];
      const bx = nodes[ib*3], by = nodes[ib*3+1], bz = nodes[ib*3+2];
      const cx = nodes[ic*3], cy = nodes[ic*3+1], cz = nodes[ic*3+2];
      const e1x = bx-ax, e1y = by-ay, e1z = bz-az;
      const e2x = cx-ax, e2y = cy-ay, e2z = cz-az;
      const nx = e1y*e2z - e1z*e2y;
      const ny = e1z*e2x - e1x*e2z;
      const nz = e1x*e2y - e1y*e2x;
      const twiceArea = Math.hypot(nx, ny, nz);
      area += 0.5 * twiceArea;
      if (!(twiceArea > 0) || !Number.isFinite(twiceArea)) topologyIssue = 'Degenerate or non-finite surface triangle.';
      // (a-o) dot ((b-a) cross (c-a)) is six times oriented volume.
      // Compensated summation also protects thin or concave components.
      const term = (ax-ox)*nx + (ay-oy)*ny + (az-oz)*nz;
      const corrected = term - correction;
      const next = volume6 + corrected;
      correction = (next - volume6) - corrected;
      volume6 = next;
      for (const [p, q] of [[ia,ib],[ib,ic],[ic,ia]]) {
        const key = Math.min(p,q) + ',' + Math.max(p,q);
        if (edgeToTris.get(key).length !== 2) topologyIssue = 'Surface component is open or nonmanifold.';
        else if (edgeWinding.get(key) !== 0) topologyIssue = 'Surface triangles have inconsistent orientation.';
      }
      for (const x of [ax, bx, cx]) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
      for (const y of [ay, by, cy]) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
      for (const z of [az, bz, cz]) { if (z < minZ) minZ = z; if (z > maxZ) maxZ = z; }
    }
    c.area = area;
    c.bbox = { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
    c.bboxVol = (maxX-minX) * (maxY-minY) * (maxZ-minZ);
    c.signedVolume = volume6 / 6;
    const volumeTolerance = 128 * Number.EPSILON * area * Math.max(maxX-minX,maxY-minY,maxZ-minZ);
    if (!Number.isFinite(c.signedVolume) || !(Math.abs(c.signedVolume) > volumeTolerance)) {
      topologyIssue ||= 'Surface component has no numerically resolvable enclosed volume.';
    }
    if (pinched[c.id]) topologyIssue ||= 'Nonmanifold vertex joins disconnected surface fans.';
    c.closed = topologyIssue === null;
    c.topologyIssue = topologyIssue;
    c.kind = !c.closed ? 'unclassified' : c.signedVolume < 0 ? 'cavity' : 'outer';
  }

  // Preserve the largest-first display order, but never use size as a
  // pressure-boundary classification rule. IDs retain traversal identity.
  components.sort((a, b) => b.bboxVol - a.bboxVol);
  return components;
}
