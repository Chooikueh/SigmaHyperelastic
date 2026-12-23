// Portable, zero-based conforming T4 input shared by the workbench and Node runner.
import { detectShells } from '../mesh/cavity.js';
import { CASE_PRESETS } from '../materials/material-catalog.js';
import { createMaterial, isYeoh, YEOH_LAW, OgdenMaterial, OGDEN_LAW, MATERIAL_SOURCE_FIELDS } from '../materials/material.js';
import { Solver } from '../solver/solver.js';
import { GasCircuit } from '../solver/gas-circuit.js';

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' must be an object.');
  return value;
}
function list(value, label) {
  if (!Array.isArray(value)) throw new Error(label + ' must be an array.');
  return value;
}
function onlyFields(value,allowed,label) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error('Unknown '+label+' field '+key+'.');
}
function name(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(label + ' must be a nonempty string.');
  return value;
}
function finite(value, label) {
  if (!Number.isFinite(value)) throw new Error(label + ' must be a finite number.');
  return value;
}
function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(label + ' is outside its valid integer range.');
  return value;
}
function idSet(value, count, label) {
  const indices = list(value,label).map(n => integer(n,0,count-1,label));
  if (new Set(indices).size !== indices.length) throw new Error('Duplicate index in ' + label + '.');
  return indices;
}
function coordinates(raw, scale, label) {
  list(raw,label);
  if (raw.length % 3 || raw.length < 12) throw new Error(label + ' must be a flat xyz array for at least four nodes.');
  return Float64Array.from(raw, x => finite(x, label) * scale);
}
function volume6(nodes, a, b, c, d) {
  const ax=nodes[3*b]-nodes[3*a], ay=nodes[3*b+1]-nodes[3*a+1], az=nodes[3*b+2]-nodes[3*a+2];
  const bx=nodes[3*c]-nodes[3*a], by=nodes[3*c+1]-nodes[3*a+1], bz=nodes[3*c+2]-nodes[3*a+2];
  const cx=nodes[3*d]-nodes[3*a], cy=nodes[3*d+1]-nodes[3*a+1], cz=nodes[3*d+2]-nodes[3*a+2];
  return ax*(by*cz-bz*cy)+ay*(bz*cx-bx*cz)+az*(bx*cy-by*cx);
}
function faceKey(a,b,c) {
  const lo=Math.min(a,b,c), hi=Math.max(a,b,c);
  return lo+','+(a+b+c-lo-hi)+','+hi;
}

function meshFromCase(spec, scale, materialCount) {
  const nodes=coordinates(spec.nodes,scale,'nodes'), nodeCount=nodes.length/3;
  const raw=list(spec.tets,'tets');
  if (!raw.length || raw.length%4) throw new Error('tets must contain flat groups of four zero-based node indices.');
  const tetCount=raw.length/4;
  const Index=nodeCount <= 65536 ? Uint16Array : Uint32Array;
  const tets=Index.from(raw,n => integer(n,0,nodeCount-1,'tet node'));
  const assignment=spec.tetMaterials;
  if (assignment !== undefined && (!Array.isArray(assignment) || assignment.length !== tetCount)) throw new Error('tetMaterials must have one material index per tetrahedron.');
  if (materialCount>1 && assignment===undefined) throw new Error('Multiple materials require tetMaterials.');
  const tetLayer=assignment === undefined ? new Uint8Array(tetCount) : Uint8Array.from(assignment,m=>integer(m,0,materialCount-1,'tet material'));
  const initialPositions=spec.initialPositions === undefined ? null : coordinates(spec.initialPositions,scale,'initialPositions');
  if (initialPositions && initialPositions.length!==nodes.length) throw new Error('initialPositions must match nodes.');
  const used=new Uint8Array(nodeCount);
  const faces=new Map();
  const outerFaces=[[1,2,3],[0,3,2],[0,1,3],[0,2,1]];
  let sumVolume=0, flippedTets=0, minAltitude=Infinity;
  for (let i=0;i<tetCount;i++) {
    const o=i*4;
    let [a,b,c,d]=tets.subarray(o,o+4);
    const signed=volume6(nodes,a,b,c,d);
    if (!Number.isFinite(signed) || Math.abs(signed)/6 < 1e-18) throw new Error('Degenerate tetrahedron or below solver volume tolerance at index '+i+'.');
    if (signed<0) { tets[o+1]=c; tets[o+2]=b; [b,c]=[c,b]; flippedTets++; }
    if (initialPositions) {
      const det=volume6(initialPositions,a,b,c,d);
      const jacobian=det/Math.abs(signed);
      if (!Number.isFinite(jacobian) || jacobian<=1e-10) throw new Error('Invalid initial deformation at tetrahedron '+i+'.');
    }
    used[a]=used[b]=used[c]=used[d]=1;
    sumVolume += Math.abs(signed)/6;
    for (const indices of outerFaces) {
      const u=tets[o+indices[0]],v=tets[o+indices[1]],w=tets[o+indices[2]],key=faceKey(u,v,w);
      const face=faces.get(key);
      if (face) {
        if (face.internal) throw new Error('A triangular face belongs to more than two tetrahedra.');
        if ((face.u===u && face.v===v)||(face.v===u && face.w===v)||(face.w===u && face.u===v)) {
          throw new Error('Tetrahedra on the same side of a shared face (duplicate or overlapping elements).');
        }
        face.internal=true;
      } else faces.set(key,{u,v,w,tet:i});
      const ux=nodes[v*3]-nodes[u*3],uy=nodes[v*3+1]-nodes[u*3+1],uz=nodes[v*3+2]-nodes[u*3+2];
      const vx=nodes[w*3]-nodes[u*3],vy=nodes[w*3+1]-nodes[u*3+1],vz=nodes[w*3+2]-nodes[u*3+2];
      minAltitude=Math.min(minAltitude,Math.abs(signed)/Math.hypot(uy*vz-uz*vy,uz*vx-ux*vz,ux*vy-uy*vx));
    }
  }
  if (used.includes(0)) throw new Error('Orphan node in conforming mesh.');
  const surf=[], owner=[];
  for (const face of faces.values()) {
    if (face.internal) continue;
    surf.push(face.u,face.v,face.w);
    owner.push(face.tet);
  }
  const min=[Infinity,Infinity,Infinity],max=[-Infinity,-Infinity,-Infinity];
  for (let j=0;j<nodes.length;j++) {
    const k=j%3;
    min[k]=Math.min(min[k],nodes[j]);max[k]=Math.max(max[k],nodes[j]);
  }
  if (!Number.isFinite(sumVolume) || !Number.isFinite(minAltitude) || minAltitude<=0) throw new Error('Invalid mesh length or volume.');
  return {mesh:{nodes,tets,surface:Index.from(surf),surfaceTet:Uint32Array.from(owner),nodeCount,tetCount,tetLayer,
    layerCount:materialCount,bbox:{min,max},voxelSize:minAltitude,meshKind:'conforming-t4',minAltitude,flippedTets},initialPositions};
}

// Keep the numeric input schema closed, just like the run and pressure
// fields. Free-form source documentation belongs in the named evidence fields.
const customMaterialFields = ['density','bulk','convention','terms',
  ...Object.keys(OGDEN_LAW), ...MATERIAL_SOURCE_FIELDS];
function resolveMaterials(raw) {
  list(raw,'materials');
  if (raw.length<1 || raw.length>256) throw new Error('Specify 1–256 materials.');
  return raw.map((value,i) => {
    const row=object(value,'material '+i);
    if (Object.hasOwn(row,'presetKey')) {
      const conflicts=Object.keys(row).filter(key=>key!=='presetKey');
      if (conflicts.length) throw new Error('Unsupported fields with material '+i+' presetKey: '+conflicts.join(', ')+'.');
      if (typeof row.presetKey!=='string' || !Object.hasOwn(CASE_PRESETS,row.presetKey)) throw new Error('Unknown material preset. Provide a current preset key or the original explicit coefficients.');
      const preset = structuredClone(CASE_PRESETS[row.presetKey]);
      return {...(isYeoh(preset) ? YEOH_LAW : OGDEN_LAW),...preset,presetKey:row.presetKey};
    }
    onlyFields(row,customMaterialFields,'material '+i);
    for (const [j,term] of list(row.terms,'terms').entries()) {
      onlyFields(object(term,'Ogden term'),['mu','alpha'],'material '+i+' term '+j);
    }
    name(row.name,'material name');
    if (!row.convention) throw new Error('Custom materials require an Ogden convention.');
    const params={...OGDEN_LAW,...structuredClone(row)};
    params.calibrationStatus='User-supplied case material. Coefficients and sources supplied by the case author.';
    new OgdenMaterial(params);
    return params;
  });
}
function resolveRun(value) {
  const run={maxSteps:1000,dtScale:1,massScale:1,damping:0,rampSteps:1,stopAtEquilibrium:true,formulation:'p1',...object(value,'run')};
  const known=['maxSteps','dtScale','massScale','damping','rampSteps','stopAtEquilibrium','formulation'];
  for (const key of Object.keys(run)) if (!known.includes(key)) throw new Error('Unknown run option '+key+'.');
  integer(run.maxSteps,1,Number.MAX_SAFE_INTEGER,'maxSteps');
  integer(run.rampSteps,1,Number.MAX_SAFE_INTEGER,'rampSteps');
  if (!(finite(run.dtScale,'dtScale')>0 && run.dtScale<=1)) throw new Error('dtScale must be in (0,1].');
  if (finite(run.massScale,'massScale')<=0 || finite(run.damping,'damping')<0) throw new Error('Invalid massScale or damping.');
  if (typeof run.stopAtEquilibrium!=='boolean') throw new Error('stopAtEquilibrium must be a boolean.');
  if (!['p1','fbar'].includes(run.formulation)) throw new Error('run.formulation must be p1 or fbar.');
  return run;
}

function parseContact(raw,shells) {
  if (raw==null) return null;
  const contact=object(raw,'contact');
  onlyFields(contact,['mode','stiffnessNPerM'],'contact');
  if (shells.length<2) throw new Error('Inter-shell contact requires distinct boundary shells.');
  if (contact.mode==='manual') {
    if (!(finite(contact.stiffnessNPerM,'stiffnessNPerM')>0)) throw new Error('Manual contact stiffness must be positive.');
    return {mode:'manual',stiffnessNPerM:contact.stiffnessNPerM};
  }
  if (contact.mode!=='auto' || contact.stiffnessNPerM!==undefined) throw new Error('Use auto contact without a stiffness, or manual with stiffnessNPerM.');
  return {mode:'auto'};
}

export function parseSigmaCase(value) {
  const spec=object(value,'case');
  if (spec.schema!=='sigma-case/1') {
    // Name the other JSON files Sigma writes, so the reader knows what to open instead.
    const found=spec.format==='sigma-research-snapshot' ? ' This file is a research snapshot. It records a result and cannot be reopened as a case.'
      : spec.format==='sigma-field-frames' ? ' This file is a recorded field history, not a case.'
      : spec.schemaVersion!==undefined && Array.isArray(spec.layers) ? ' This file describes a built-in test. Open that test from the home screen.'
      : typeof spec.schema==='string' ? ' This file declares '+spec.schema.slice(0,40)+'.' : ' The file has no schema field.';
    throw new Error('Expected schema sigma-case/1.'+found);
  }
  onlyFields(spec,['schema','name','units','nodes','tets','materials','tetMaterials','nodeSets','fixedNodes',
    'cavities','pressureLoads','gasCircuits','initialPositions','run','recording','metadata','contact'],'case');
  const title=name(spec.name,'case name');
  if (spec.units!=='m' && spec.units!=='mm') throw new Error('Set geometry units to m or mm.');
  const materials=resolveMaterials(spec.materials);
  const {mesh,initialPositions}=meshFromCase(spec,spec.units==='mm'?0.001:1,materials.length);
  const shells=detectShells(mesh);
  if (!shells.length || shells.some(s=>!s.closed)) throw new Error('The boundary must consist of oriented closed two-manifold shells.');
  const nodeSets=Object.create(null);
  for (const [key,ids] of Object.entries(object(spec.nodeSets??{},'nodeSets'))) nodeSets[name(key,'node set name')]=idSet(ids,mesh.nodeCount,'node set '+key);
  const fixedNodes=idSet(spec.fixedNodes??[],mesh.nodeCount,'fixedNodes');
  if (initialPositions && fixedNodes.some(n=>[0,1,2].some(k=>Math.abs(initialPositions[3*n+k]-mesh.nodes[3*n+k])>1e-12))) {
    throw new Error('A fixed node is displaced in initialPositions.');
  }
  const shellForFace=new Map();
  for (const shell of shells) for (const i of shell.triIndices) {
    const s=mesh.surface;
    shellForFace.set(faceKey(s[3*i],s[3*i+1],s[3*i+2]),shell);
  }
  const cavities=Object.create(null), namedShellIds=new Set();
  for (const [key,face] of Object.entries(object(spec.cavities??{},'cavities'))) {
    const ids=idSet(face,mesh.nodeCount,'cavity anchor');
    if (ids.length!==3) throw new Error('Cavity '+key+' requires one triangular face.');
    const shell=shellForFace.get(faceKey(...ids));
    if (shell?.kind!=='cavity') throw new Error('Anchor for '+key+' does not select a closed internal cavity.');
    if (namedShellIds.has(shell.id)) throw new Error('Multiple cavity names identify the same shell.');
    namedShellIds.add(shell.id);
    cavities[name(key,'cavity name')]=shell;
  }
  const assigned=new Set();
  function useCavity(key) {
    if (typeof key!=='string' || !Object.hasOwn(cavities,key)) throw new Error('Unknown cavity '+key+'.');
    if (assigned.has(key)) throw new Error('Multiple loads assigned to cavity '+key+'.');
    assigned.add(key);
  }
  const pressureLoads=list(spec.pressureLoads??[],'pressureLoads').map(raw => {
    const p=object(raw,'pressure load');
    onlyFields(p,['cavity','pressurePa'],'pressure load');
    useCavity(p.cavity);
    return {cavity:p.cavity,pressurePa:finite(p.pressurePa,'pressurePa')};
  });
  const gasIds=new Set();
  const gasCircuits=list(spec.gasCircuits??[],'gasCircuits').map(raw=>{
    const g=object(raw,'gas circuit');
    name(g.id,'gas circuit id');
    if (gasIds.has(g.id)) throw new Error('Duplicate gas circuit id.');
    gasIds.add(g.id);
    if (!list(g.cavities,'circuit cavities').length) throw new Error('A gas circuit must have at least one cavity.');
    g.cavities.forEach(useCavity);
    const {id,cavities:keys,...options}=g;
    try {
      // Use the same inventory, reference volume and preloaded geometry
      // checks as the solver before accepting the case or replacing a model.
      const circuit=new GasCircuit(id,mesh,keys.map(key=>cavities[key]),shells,options);
      circuit.evaluate(initialPositions ?? mesh.nodes,0);
    } catch (error) { throw new Error('Gas circuit '+id+': '+error.message); }
    return structuredClone(g);
  });
  const recording=spec.recording==null?null:structuredClone(object(spec.recording,'recording'));
  if (recording) {
    onlyFields(recording,['intervalS','maxBytes','rotationPairs'],'recording');
    if (!(finite(recording.intervalS,'recording intervalS')>0)) throw new Error('Recording intervalS must be positive.');
    if (recording.maxBytes!==undefined) integer(recording.maxBytes,1,256*1024*1024,'recording maxBytes');
    for (const pair of list(recording.rotationPairs??[],'recording rotationPairs')) {
      onlyFields(object(pair,'rotation pair'),['from','to'],'rotation pair');
      if (typeof pair.from!=='string' || typeof pair.to!=='string' ||
          !Object.hasOwn(nodeSets,pair.from) || !Object.hasOwn(nodeSets,pair.to)) throw new Error('Unknown node set in rotationPairs.');
      if (pair.from===pair.to) throw new Error('A rotation pair requires distinct node sets.');
    }
  }
  return {name:title,units:spec.units,metadata:structuredClone(object(spec.metadata??{},'metadata')),mesh,shells,materials,cavities,pressureLoads,gasCircuits,fixedNodes,nodeSets,initialPositions,recording,contact:parseContact(spec.contact,shells),run:resolveRun(spec.run??{})};
}

export function applyCaseContact(solver,parsed) {
  if (!parsed.contact) {
    solver.attachContact(null);
    return;
  }
  solver.attachContact(parsed.shells,{enabled:true});
  if (!solver.contact) throw new Error('Contact needs at least two separate bodies. Remove the contact entry from this single-body case.');
  solver.contact.configurePenalty({mode:parsed.contact.mode,stiffness:parsed.contact.stiffnessNPerM,
    materials:solver.materials,tetMaterials:solver.tetMaterial});
}

export function createCaseSolver(parsed) {
  const {mesh,run}=parsed;
  const solver=new Solver(mesh,parsed.materials.map(createMaterial),{
    tetMaterial:mesh.tetLayer,massScale:run.massScale,initialPositions:parsed.initialPositions});
  solver.setFixedNodes(parsed.fixedNodes);
  solver.setRampSteps(run.rampSteps);
  solver.dampingCoef=run.damping;
  solver.useFBar=run.formulation==='fbar';
  applyCaseContact(solver,parsed);
  for (const p of parsed.pressureLoads) {
    const shell=parsed.cavities[p.cavity];
    solver.setShellPressure(shell.id,shell.triIndices,p.pressurePa);
  }
  for (const {id,cavities,...options} of parsed.gasCircuits) {
    solver.setGasCircuit(id,cavities.map(key=>parsed.cavities[key]),options);
  }
  return solver;
}
