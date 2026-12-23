// Geometric actuator measurements. SI units; no constitutive assumptions.
function centroid(x, nodes, weights) {
  const c = [0, 0, 0];
  nodes.forEach((n, k) => { for (let d = 0; d < 3; d++) c[d] += x[3*n+d] * weights[k]; });
  return c;
}
function faceData(mesh, nodes) {
  const set = new Set(nodes), triangles = [], weights = new Map(nodes.map(n => [n, 0]));
  const x = mesh.nodes;
  for (let t = 0; t < mesh.surface.length; t += 3) {
    const a = mesh.surface[t], b = mesh.surface[t+1], c = mesh.surface[t+2];
    if (!set.has(a) || !set.has(b) || !set.has(c)) continue;
    triangles.push([a, b, c]);
    const u = [0,1,2].map(d => x[3*b+d]-x[3*a+d]);
    const v = [0,1,2].map(d => x[3*c+d]-x[3*a+d]);
    const area = Math.hypot(u[1]*v[2]-u[2]*v[1],u[2]*v[0]-u[0]*v[2],u[0]*v[1]-u[1]*v[0])/2;
    for (const n of [a,b,c]) weights.set(n, weights.get(n)+area/3);
  }
  const sum = [...weights.values()].reduce((s,w) => s+w, 0);
  return {nodes, triangles, weights: nodes.map(n => sum > 0 ? weights.get(n)/sum : 1/nodes.length)};
}

export function createActuatorMeasurement(mesh, axis = '+x') {
  if (!/^[+-][xyz]$/.test(axis)) throw new Error('Actuation axis must be ±x, ±y or ±z.');
  const dim = 'xyz'.indexOf(axis[1]), sign = axis[0] === '-' ? -1 : 1;
  const direction = [0,0,0]; direction[dim] = sign;
  let lo = Infinity, hi = -Infinity;
  for (let n = 0; n < mesh.nodes.length/3; n++) {
    const v = mesh.nodes[3*n+dim]*sign;
    lo = Math.min(lo,v); hi = Math.max(hi,v);
  }
  const tol = Math.max((mesh.voxelSize || (hi-lo)/100)*0.15, 1e-12);
  const baseNodes = [], tipNodes = [];
  for (let n = 0; n < mesh.nodes.length/3; n++) {
    const v = mesh.nodes[3*n+dim]*sign;
    if (Math.abs(v-lo) < tol) baseNodes.push(n);
    if (Math.abs(v-hi) < tol) tipNodes.push(n);
  }
  if (!baseNodes.length || !tipNodes.length || !(hi > lo)) throw new Error('Cannot identify distinct actuator end faces.');
  const base = faceData(mesh,baseNodes), tip = faceData(mesh,tipNodes);
  const b0 = centroid(mesh.nodes,base.nodes,base.weights), t0 = centroid(mesh.nodes,tip.nodes,tip.weights);
  const levels = new Map();
  for (let n=0;n<mesh.nodes.length/3;n++) {
    const v = mesh.nodes[3*n+dim]*sign;
    const key = Math.round((v-lo)/tol);
    if (!levels.has(key)) levels.set(key,[]);
    levels.get(key).push(n);
  }
  const slices = [...levels.entries()].sort((a,b)=>a[0]-b[0]).map(([,nodes])=>({nodes,weights:nodes.map(()=>1/nodes.length)}));
  return {axis,dim,sign,direction,base,tip,b0,t0,length:hi-lo,slices};
}

export function measureActuator(measurement, x) {
  const m = measurement, base = centroid(x,m.base.nodes,m.base.weights), tip = centroid(x,m.tip.nodes,m.tip.weights);
  const delta = tip.map((v,d)=>v-base[d]-(m.t0[d]-m.b0[d]));
  const stroke = delta[m.dim]*m.sign;
  // Evaluating tiny drift as sqrt(total² − axial²) loses all digits when
  // the displacement is almost axial. Resolve the two components directly.
  const a1=(m.dim+1)%3, a2=(m.dim+2)%3;
  const lateral = Math.hypot(delta[a1],delta[a2]);
  const normal = [0,0,0];
  for (const [a,b,c] of m.tip.triangles) {
    const u=[0,1,2].map(d=>x[3*b+d]-x[3*a+d]), v=[0,1,2].map(d=>x[3*c+d]-x[3*a+d]);
    normal[0]+=u[1]*v[2]-u[2]*v[1]; normal[1]+=u[2]*v[0]-u[0]*v[2]; normal[2]+=u[0]*v[1]-u[1]*v[0];
  }
  const norm=Math.hypot(...normal);
  const tipAngle = norm>0 ? Math.atan2(Math.hypot(normal[a1],normal[a2]),normal[m.dim]*m.sign) : null;
  const centreline = m.slices.map(s=>centroid(x,s.nodes,s.weights));
  return {stroke,lateral,base,tip,tipAngle,centreline};
}

export function cavityVolume(mesh, triIndices, x = mesh.nodes) {
  // Shift the origin for numerical conditioning. Requires a closed shell.
  const first=mesh.surface[triIndices[0]*3], o=[x[first*3],x[first*3+1],x[first*3+2]];
  let volume=0;
  for(const t of triIndices) {
    const ids=[mesh.surface[3*t],mesh.surface[3*t+1],mesh.surface[3*t+2]];
    const [a,b,c]=ids.map(n=>[0,1,2].map(d=>x[3*n+d]-o[d]));
    volume += a[0]*(b[1]*c[2]-b[2]*c[1])+a[1]*(b[2]*c[0]-b[0]*c[2])+a[2]*(b[0]*c[1]-b[1]*c[0]);
  }
  return Math.abs(volume/6);
}
