import { contactDiagnosticsSnapshot, currentFailure, currentStaticResult } from './result-metadata.js';
// Full nodal fields and material-node measurements sampled on the mechanical clock.
import { APP_VERSION } from '../app-info.js';
import { detectShells } from '../mesh/cavity.js';
import { cavityVolume } from './measurements.js';
import { csvCell } from './results.js';
import { mat3Det, mat3Mul, mat3MulVec, mat3Transpose, matFromCols, symmetricEigen,
  vCross, vDot, vLen } from '../solver/mathutils.js';

const MiB = 1024 * 1024;
const finite = x => Number.isFinite(x) ? x : null;
const normalize = x => { const n = vLen(x); return x.map(v => v/n); };
const textBytes = obj => new TextEncoder().encode(JSON.stringify(obj)).byteLength;
const invalidFit = reason => ({valid:false, reason, angleDeg:null,
  matrix:null, rotationVectorDeg:null, fromRmsM:null, toRmsM:null});

// Equal-weight orthogonal Procrustes fit, mapping material-reference positions
// to the current positions of the same nodes. Planar patches have rank two.
function fitOrientation(reference, current, ids) {
  if (!ids || ids.length < 3) throw Error('Each node set needs at least three non-collinear nodes.');
  if (new Set(ids).size !== ids.length) throw Error('Duplicate node IDs would change the fit weights.');
  const r = [0,0,0], c = [0,0,0];
  for (const i of ids) {
    if (!Number.isInteger(i) || i < 0 || 3*i+2 >= reference.length) throw Error('Node ID outside the reference mesh.');
    for (let k=0; k<3; k++) {
      const a = reference[3*i+k], b = current[3*i+k];
      if (!Number.isFinite(a) || !Number.isFinite(b)) throw Error('Node coordinates are unavailable.');
      r[k] += a; c[k] += b;
    }
  }
  for (let k=0;k<3;k++) { r[k] /= ids.length; c[k] /= ids.length; }
  const h = Array(9).fill(0);
  for (const i of ids) for (let j=0;j<3;j++) for (let k=0;k<3;k++) {
    h[j*3+k] += (current[3*i+j]-c[j])*(reference[3*i+k]-r[k]);
  }
  const eig = symmetricEigen(mat3Mul(mat3Transpose(h),h));
  const order = [0,1,2].sort((a,b) => eig.values[b]-eig.values[a]);
  if (!(eig.values[order[1]] > eig.values[order[0]]*1e-14)) {
    throw Error('Node set is collinear, collapsed, or too ill-conditioned for a unique rotation.');
  }
  // A reflected full-rank data set with equal smallest singular values has
  // multiple equally good proper fits. Reporting an arbitrary angle hides this.
  if (mat3Det(h)<0 && eig.values[order[2]]>0 &&
      Math.abs(eig.values[order[1]]-eig.values[order[2]])<=1e-12*eig.values[order[0]]) {
    throw Error('This reflected node set has no unique best proper rotation.');
  }
  const a = eig.vectors[order[0]], b = eig.vectors[order[1]];
  const u = normalize(mat3MulVec(h,a)), hb = mat3MulVec(h,b);
  const proj = vDot(u,hb);
  const v = normalize(hb.map((x,i)=>x-proj*u[i]));
  const matrix = mat3Mul(matFromCols(u,v,vCross(u,v)),mat3Transpose(matFromCols(a,b,vCross(a,b))));
  let err2=0;
  for (const i of ids) {
    const predicted = mat3MulVec(matrix,r.map((v,k)=>reference[3*i+k]-v));
    for (let k=0;k<3;k++) err2 += (predicted[k]+c[k]-current[3*i+k])**2;
  }
  return {matrix, rms:Math.sqrt(err2/ids.length)};
}

function rotationVector(matrix) {
  const skew = [matrix[7]-matrix[5], matrix[2]-matrix[6], matrix[3]-matrix[1]];
  const sin2 = vLen(skew), cos2 = matrix[0]+matrix[4]+matrix[8]-1;
  const angle = Math.atan2(sin2,cos2)*180/Math.PI;
  if (cos2 >= 0 && sin2 === 0) return [0,0,0];
  if (sin2 > 1e-7 || cos2 >= 0) return skew.map(v=>v*angle/sin2);
  // At a half turn the skew part vanishes. Use the most reliable column
  // of (R + I), and select its sign from skew when the sign is resolvable.
  const d = [matrix[0],matrix[4],matrix[8]], k = d.indexOf(Math.max(...d));
  const axis = normalize([0,1,2].map(i=>i===k ? 1+d[k] : (matrix[i*3+k]+matrix[k*3+i])/2));
  const sign = sin2 > 1e-12 && vDot(axis,skew)<0 ? -1 : 1;
  return axis.map(x=>sign*angle*x);
}

export function relativeNodeSetRotation(reference, current, fromNodes, toNodes) {
  if (!reference || !current || reference.length !== current.length || reference.length%3) {
    return invalidFit('Reference and deformed coordinates must have matching XYZ triples.');
  }
  try {
    const a=fitOrientation(reference,current,fromNodes), b=fitOrientation(reference,current,toNodes);
    // Rest-coordinate convention: a superposed common rigid motion cancels.
    const matrix = mat3Mul(mat3Transpose(a.matrix),b.matrix);
    const rotationVectorDeg = rotationVector(matrix);
    return {valid:true,reason:null,angleDeg:vLen(rotationVectorDeg),rotationVectorDeg,
      matrix,fromRmsM:a.rms,toRmsM:b.rms};
  } catch (e) {
    return invalidFit(e.message);
  }
}

function validateSets(nodeSets,nodeCount) {
  return Object.fromEntries(Object.entries(nodeSets).map(([name,nodes])=>{
    const ids = Array.from(nodes);
    if (!name.length || new Set(ids).size!==ids.length ||
        ids.some(i=>!Number.isInteger(i)||i<0||i>=nodeCount)) {
      throw Error('Named sets require unique zero-based node IDs within the mesh.');
    }
    return [name,ids];
  }));
}

function rotationSelection(pairs,sets) {
  if (!Array.isArray(pairs)) throw Error('rotationPairs must be an array.');
  return pairs.map(pair=>{
    if (!pair || typeof pair.from !== 'string' || typeof pair.to !== 'string' || !Object.hasOwn(sets,pair.from) || !Object.hasOwn(sets,pair.to) || pair.from===pair.to) {
      throw Error('Each rotation pair must name two distinct existing node sets.');
    }
    return {from:pair.from,to:pair.to};
  });
}

const format = 'sigma-field-frames';
const conventions = {
  nodeIndex:'Zero-based material node IDs. Surface triples and T4 quadruples share the same indexing. For H8, mesh.hexahedra gives the physical cells in 000 001 010 011 100 101 110 111 order. The six tetrahedra per H8 are display cells only.',
  time:'Mechanical solver time in seconds. Sources also report their separate clocks. Each accepted plateau triggers a frame, subject to the byte budget. A static solution does not advance time or step, so use the frame order and acceptedPlateauIndex to distinguish successive equilibria.',
  units:{positions_m:'m',velocities_m_s:'m/s',pressurePa:'Pa gauge',absolutePressurePa:'Pa absolute',cavityVolumeM3:'m³',strainEnergyJ:'J',kineticEnergyJ:'J'},
  rotations:'Equal-weight rigid fit per node set (reference to deformed). Relative matrix = transpose(R_from) × R_to, row-major. Rotation vector in original model axes, degrees, principal angle [0,180]. RMS errors in metres. Components are axis–angle components, not Euler angles.',
  kinematics:'Positions and stored integration velocities refer to the recorded solver state. Kinetic energy uses solver inertia including mass scale. Strain energy is cached at the indicated force-assembly geometry.',
  stability:'Material checks refer to the most recent force assembly. They do not certify the loaded structure. Initial frames without a check carry null.',
  budget:'Cap counts detached numerical field buffers plus serialized metadata bytes. JSON export sizes and JS engine overhead differ.'
};

export class FieldFrameRecorder {
  constructor(mesh,{intervalS,maxBytes=32*MiB,nodeSets={},rotationPairs=[]}={}) {
    if (!(Number.isFinite(intervalS) && intervalS>0)) throw Error('Frame interval must be positive and finite (seconds).');
    if (!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>256*MiB) throw Error('Frame budget must be between 1 byte and 256 MiB.');
    if (!mesh?.nodes?.length || mesh.nodes.length%3 || !mesh.tets || !mesh.surface) throw Error('A T4 mesh is required to record frames.');
    this.mesh=mesh; this.intervalS=intervalS; this.maxBytes=maxBytes;
    this.nodeSets=validateSets(nodeSets,mesh.nodes.length/3);
    this.rotationPairs=rotationSelection(rotationPairs,this.nodeSets);
    this.shells=detectShells(mesh).filter(s=>s.kind==='cavity');
    this.meshMeta={cavities:this.shells.map(s=>({shellId:s.id,surfaceTriangleIds:Array.from(s.triIndices)}))};
    this.bytes=mesh.nodes.length*8 + (mesh.tets.length+mesh.surface.length)*4 +
      textBytes({nodeSets:this.nodeSets,rotationPairs:this.rotationPairs,mesh:this.meshMeta});
    if (this.bytes>maxBytes) throw Error('Frame budget is smaller than the reference mesh and node sets.');
    this.reference=Float64Array.from(mesh.nodes);
    this.tetrahedra=Uint32Array.from(mesh.tets);
    this.surface=Uint32Array.from(mesh.surface);
    this.frames=[];this.reason=null;this.nextTime=null;this.startTime=null;
    this.solver=null;this.lastStep=null;this.lastTime=null;this.solverSetup=null;
  }
  status() {
    return {active:this.reason===null,frameCount:this.frames.length,bytes:this.bytes,maxBytes:this.maxBytes,
      reason:this.reason,intervalS:this.intervalS};
  }
  stop(reason='Stopped by user.') { this.reason ??= reason; }

  capture(solver,{force=false}={}) {
    if (this.reason) return false;
    if (!solver || solver.mesh!==this.mesh || (this.solver && this.solver!==solver)) {
      this.stop('Mesh or solver changed.'); return false;
    }
    const staticResult=currentStaticResult(solver);
    // During a continuation solve some intermediate states use a temporarily
    // reduced bulk modulus. Record reported levels only, never a trial iterate.
    if (solver.staticActive && !staticResult && !solver._collapseDetected) return false;
    const time=solver.time, step=solver.totalSteps;
    if (!Number.isFinite(time) || !Number.isSafeInteger(step) || step<0 ||
        (this.lastTime!==null && (time<this.lastTime || step<this.lastStep))) {
      this.stop('Solver time or step was reset.'); return false;
    }
    this.solver=solver;
    const previousTime=this.lastTime, previousStep=this.lastStep;
    this.lastTime=time; this.lastStep=step;
    const failureReason=currentFailure(solver);
    if (failureReason) this.stop(failureReason);
    if (this.frames.at(-1)?.step===step && !this.reason &&
        (!staticResult || this.lastStaticResult===staticResult)) return false;
    const plateau=Number.isInteger(solver.acceptedPlateauIndex);
    if (!force && !plateau && !staticResult && !this.reason && this.nextTime!==null && time+8*Number.EPSILON*Math.abs(time)<this.nextTime) return false;
    if (solver.x?.length!==this.reference.length || solver.v?.length!==this.reference.length ||
        !solver.x.every(Number.isFinite)||!solver.v.every(Number.isFinite)) {
      this.stop('Non-finite or incomplete nodal state.'); return false;
    }
    if (!this.solverSetup) {
      const hex=solver.elementType==='hex';
      const materialIds=hex ? solver.hexMaterial : solver.tetMaterial;
      this.solverSetup={elementType:hex?'hex':'tet',massScale:finite(solver.massScale),dampingPerS:finite(solver.dampingCoef),
        contact:contactDiagnosticsSnapshot(solver),
        gasCircuits:solver.getGasCircuitDefinitions?.()??[],
        pressureLoads:(solver.shellLoads||[]).map(l=>({shellId:l.shellId,
          targetPressurePa:l.gasCircuitId!=null?null:finite(l.targetPressure),gasCircuitId:l.gasCircuitId??null,
          source:l.source?.meta?structuredClone(l.source.meta):null})),
        materials:(solver.materials||[]).map(m=>({densityKgM3:m.density,bulkPa:m.bulk,
          ...(m.energyModel==='yeoh-isochoric'
            ? {energyModel:m.energyModel,volumeLaw:m.volumeLaw,coefficientsPa:[...m.coefficients]}
            : {terms:structuredClone(m.terms)}),provenance:structuredClone(m.provenance??null)})),
        materialIds:materialIds ? Array.from(materialIds) : null,
        fixedNodeIds:Array.from(solver.fixedNodes||[])};
      const setupBytes=textBytes(this.solverSetup)+(hex?4*this.mesh.hexes.length:0);
      if(this.bytes+setupBytes>this.maxBytes) { this.solverSetup=null; this.stop('Frame budget reached.');return false; }
      if (hex) this.hexahedra=Uint32Array.from(this.mesh.hexes);
      this.bytes+=setupBytes;
    }
    const failed=Boolean(failureReason);
    const assembled=(step>0 || !!staticResult) && !failed;
    const assemblyTime=assembled ? finite(solver.lastForceAssemblyTimeS ??
      (solver.converged ? time : previousStep===step-1 ? previousTime : null)) : null;
    const rotations=this.rotationPairs.map(({from,to})=>({from,to,...relativeNodeSetRotation(
      this.reference,solver.x,this.nodeSets[from],this.nodeSets[to])}));
    const frame={step,timeS:time,sourceTimeS:finite(solver.simTime),forceAssemblyTimeS:assemblyTime,
      forceAssemblyLoadTimeS:assembled?finite(solver.lastForceAssemblyLoadTimeS):null,
      status:failed?'failed':(solver.converged || plateau)?'equilibrium':step===0&&!staticResult?'initial':'preliminary',
      method:staticResult ? 'static' : (step>0 ? 'dynamic' : 'initial'),
      scheduleIndex:solver._scheduleIdx>=0 ? solver._scheduleIdx : null,
      acceptedPlateauIndex:failed?null:solver.acceptedPlateauIndex ?? null,
      ...(failed?{failureReason}:{}),
      stability:structuredClone(solver.materialStability ?? null),
      formulation:solver.formulationSnapshot?.() ?? null,
      strainEnergyJ:assembled?finite(solver.strainEnergy):null,
      kineticEnergyJ:assembled?finite(solver.kineticEnergy):null,
      massScale:finite(solver.massScale), dampingPerS:finite(solver.dampingCoef),
      gasCircuits:solver.getGasCircuitStates?.() ?? [],
      contactDiagnostics:contactDiagnosticsSnapshot(solver),
      shellPressures:(solver.shellLoads||[]).map(l=>({shellId:l.shellId,gasCircuitId:l.gasCircuitId??null,
        appliedPressurePa:finite(l.currentPressure),targetPressurePa:l.gasCircuitId!=null?null:finite(l.targetPressure),
        rampedSteps:l.rampedSteps ?? null})),
      cavities:this.shells.map(s=>({shellId:s.id,cavityVolumeM3:cavityVolume(this.mesh,s.triIndices,solver.x)})),rotations};
    const size=2*this.reference.byteLength+textBytes(frame);
    if (this.bytes+size>this.maxBytes) { this.stop('Frame budget reached.'); return false; }
    this.frames.push({...frame,positions_m:Float64Array.from(solver.x),velocities_m_s:Float64Array.from(solver.v)});
    this.lastStaticResult=staticResult;
    this.bytes+=size;
    this.startTime ??=time;
    this.nextTime=this.startTime+(Math.floor((time-this.startTime)/this.intervalS+1e-12)+1)*this.intervalS;
    return true;
  }

  addNodeSet(name,ids) {
    if(typeof name!=='string'||!name.trim()||ids.length<3||Object.hasOwn(this.nodeSets,name)) {
      throw Error('Choose a new set name and at least three node IDs.');
    }
    const checked=validateSets({[name]:ids},this.reference.length/3);
    const trial=relativeNodeSetRotation(this.reference,this.reference,checked[name],checked[name]);
    if(!trial.valid) throw Error(trial.reason);
    const size=textBytes(checked);
    if(this.bytes+size>this.maxBytes) throw Error('Insufficient frame budget for another node set.');
    this.nodeSets={...this.nodeSets,...checked};
    this.bytes+=size;
  }

  header() {
    return {format,schemaVersion:1,applicationVersion:APP_VERSION,conventions,
      intervalS:this.intervalS,status:this.status(),solverSetup:structuredClone(this.solverSetup),
      nodeSets:structuredClone(this.nodeSets),rotationPairs:structuredClone(this.rotationPairs),
      mesh:{reference_m:Array.from(this.reference),tetrahedra:Array.from(this.tetrahedra),
        ...(this.hexahedra?{hexahedra:Array.from(this.hexahedra)}:{}),
        surfaceTriangles:Array.from(this.surface),...structuredClone(this.meshMeta)}};
  }
  toJSON() {return {...this.header(),frames:this.frames.map(plainFrame)};}
  toBlob() {
    // Serialize per frame. Never materialize a second all-nodes time history on the heap.
    const header=JSON.stringify(this.header());
    const parts=[header.slice(0,-1),',"frames":['];
    for (const [i,frame] of this.frames.entries()) {
      if(i) parts.push(',');
      parts.push(new Blob([JSON.stringify(plainFrame(frame))]));
    }
    parts.push(']}');
    return new Blob(parts,{type:'application/json'});
  }
}

function plainFrame(frame) {
  const {positions_m,velocities_m_s,...metadata}=frame;
  return {...structuredClone(metadata),positions_m:Array.from(positions_m),velocities_m_s:Array.from(velocities_m_s)};
}

// Supply a pair and any two sets of material IDs to remeasure a past recording.
export function frameRotationCSV(recording, pairs=recording.rotationPairs, sets=recording.nodeSets) {
  const reference=recording.reference ?? recording.mesh.reference_m;
  const selected=rotationSelection(pairs,sets);
  const rows=[['step','time_s','from','to','valid','reason','angle_deg','rotation_vector_x_deg',
    'rotation_vector_y_deg','rotation_vector_z_deg','from_rms_m','to_rms_m','frame_index','status','accepted_plateau_index','method'].join(',')];
  for (const [frameIndex,frame] of recording.frames.entries()) for(const {from,to} of selected) {
    const r=relativeNodeSetRotation(reference,frame.positions_m,sets[from],sets[to]);
    rows.push([frame.step,frame.timeS,from,to,r.valid,r.reason,r.angleDeg,
      ...(r.rotationVectorDeg||[null,null,null]),r.fromRmsM,r.toRmsM,
      frameIndex,frame.status,frame.acceptedPlateauIndex,frame.method].map(csvCell).join(','));
  }
  return rows.join('\r\n');
}
