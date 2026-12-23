import * as THREE from '../../vendor/three/three.module.min.js';
import {parseSigmaCase,createCaseSolver} from './case-format.js';
import {CASE_PRESETS} from '../materials/material-catalog.js';

// Keep the supplied mesh coordinates, topology, numbering and material assignment.
export function prepareWorkbenchCase(raw,maximumElements,palette) {
  // Bound work before the face map and typed mesh buffers are allocated.
  if (Array.isArray(raw?.tets) && raw.tets.length > 4*maximumElements) {
    throw new Error('This mesh exceeds the browser workbench limit of '+maximumElements+' elements. Run it with the headless solver.');
  }
  const parsed=parseSigmaCase(raw);
  const solver=createCaseSolver(parsed);
  const mesh=parsed.mesh;
  const surfaces=parsed.materials.map(()=>[]);
  const positions=mesh.nodes;
  for(let i=0;i<mesh.surface.length;i+=3) {
    const layer=mesh.tetLayer[mesh.surfaceTet[i/3]];
    const dest=surfaces[layer];
    for(let j=0;j<3;j++) {
      const n=3*mesh.surface[i+j];
      dest.push(positions[n],positions[n+1],positions[n+2]);
    }
  }
  const layers=parsed.materials.map((m,i)=>{
    const geom=new THREE.BufferGeometry();
    geom.setAttribute('position',new THREE.Float32BufferAttribute(surfaces[i],3));
    geom.computeBoundingBox();
    return {id:i,name:m.name,materialKey:m.presetKey||'case-material-'+i, caseMaterial:m,
      geometry:geom,triCount:surfaces[i].length/9,color:palette[i%palette.length], previewMesh:null};
  });
  const specs=parsed.gasCircuits.map(({id,cavities,...options})=>({id,
    shellIds:cavities.map(name=>parsed.cavities[name].id),options}));
  for(const shell of parsed.shells) {
    shell.active=false;shell.pressureKPa=0;shell.sourceKind='constant';shell.sourceParams={};
  }
  for(const [name,shell] of Object.entries(parsed.cavities))shell.caseName=name;
  for(const load of parsed.pressureLoads){
    const shell=parsed.cavities[load.cavity];shell.active=true;shell.pressureKPa=load.pressurePa/1000;
  }
  markGasMembers(parsed.shells,specs);
  return {parsed,solver,layers,specs};
}

// Save an editable setup, not a restart from the deformed result. Keep the
// strain reference and the optional preloaded state separate. Unsupported
// controls must never be silently dropped from a portable case.
export function caseFromWorkbench(state) {
  const {conformingCase:source,solver,shells}=state;
  if (!source || !solver || source.mesh !== solver.mesh || solver.elementType !== 'tet') {
    throw new Error('Open a conforming T4 case to save its setup.');
  }
  if (state.pressureInputError) throw new Error(state.pressureInputError);
  if (solver._dofMask.some(Boolean) || solver.nodalLoads.some(Boolean)) {
    throw new Error('Set the output fixture to free before saving. This case format only supports fully fixed nodes.');
  }
  if (solver._pressureSchedule.length) throw new Error('Reset the pressure sweep before saving a single-load case.');
  // The editable setup describes the requested method even if this run
  // had to fall back to P1. Preserve the setting for a fresh simulation.
  const requestedFBar=solver.requestedFBar ?? solver.useFBar;
  if (requestedFBar && solver.fbarBlend!==0.7) {
    throw new Error('Set the F-bar blend to 0.70 before saving. This case format only supports the default blend.');
  }
  const {mesh,units,initialPositions}=source;
  const scale=units==='mm' ? 0.001 : 1;
  const positions=values=>Array.from(values,x=>x/scale);
  const names=new Map(Object.entries(source.cavities).map(([key,shell])=>[shell.id,key]));
  const used=new Set(names.values());
  const cavities=Object.create(null);
  const pressureLoads=[];
  for (const shell of shells) {
    if (!shell.active && !names.has(shell.id)) continue;
    if (shell.kind!=='cavity') throw new Error('Remove the outer-surface pressure before saving a cavity-only case.');
    if (!names.has(shell.id)) {
      const base='cavity-'+shell.id;
      let key=base, i=2;
      while (used.has(key)) key=base+'-'+i++;
      names.set(shell.id,key);
      used.add(key);
    }
    const cavity=names.get(shell.id), offset=3*shell.triIndices[0];
    cavities[cavity]=Array.from(mesh.surface.subarray(offset,offset+3));
    if (!shell.active || shell.sourceKind==='gas-amount') continue;
    if (shell.sourceKind!=='constant') throw new Error('This case format supports constant cavity targets and gas circuits only.');
    const original=source.pressureLoads.find(p=>p.cavity===cavity);
    const pressurePa=original && original.pressurePa/1000===shell.pressureKPa
      ? original.pressurePa : shell.pressureKPa*1000;
    pressureLoads.push({cavity,pressurePa});
  }
  const gasCircuits=state.gasCircuits.map(({id,shellIds,options})=>({
    id,cavities:shellIds.map(n=>names.get(n)),...structuredClone(options)
  }));
  const materials=solver.materials.map(material=>{
    const {presetKey,inputConvention,inputTerms,...info}=material.provenance;
    if (Object.hasOwn(CASE_PRESETS,presetKey)) return {presetKey};
    // A browser-local custom key has no meaning to another user's solver.
    return {...structuredClone(info),density:material.density,bulk:material.bulk,
      energyModel:material.energyModel,volumeLaw:material.volumeLaw,
      convention:inputConvention,terms:structuredClone(inputTerms)};
  });
  const result={
    schema:'sigma-case/1',name:source.name,units,nodes:positions(mesh.nodes),tets:Array.from(mesh.tets),
    materials,tetMaterials:Array.from(solver.tetMaterial),fixedNodes:Array.from(solver.fixedNodes),
    nodeSets:structuredClone(source.nodeSets),cavities,pressureLoads,gasCircuits,
    metadata:structuredClone(source.metadata),
    run:{...source.run,massScale:solver.massScale,damping:solver.dampingCoef,
      rampSteps:solver.rampSteps,formulation:requestedFBar?'fbar':'p1'}
  };
  if (initialPositions) result.initialPositions=positions(initialPositions);
  if (source.recording) result.recording=structuredClone(source.recording);
  if (solver.useContact && solver.contact?.enabled) {
    result.contact=solver.contact.penaltyInfo.mode==='auto'
      ? {mode:'auto'} : {mode:'manual',stiffnessNPerM:solver.contact.stiffness};
  }
  // Run the same input checks as a subsequent import, including newly pinned
  // nodes in a preloaded configuration and mixed cavity assignments.
  parseSigmaCase(result);
  return result;
}

export function markGasMembers(shells,specs) {
  const owners=new Map();
  for(const spec of specs)for(const id of spec.shellIds)owners.set(id,spec.id);
  for(const shell of shells) {
    if (owners.has(shell.id)) {
      shell.sourceKind='gas-amount';shell.active=true;shell.pressureKPa=0;
      shell.sourceParams={gasCircuitId:owners.get(shell.id)};
    } else if (shell.sourceKind==='gas-amount') {
      shell.sourceKind='constant';shell.active=false;shell.sourceParams={};shell.pressureKPa=0;
    }
  }
}
