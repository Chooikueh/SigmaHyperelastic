// A portable, read-only result. All coordinates come from accepted states.
// No host APIs, remote assets, interpolation or change to the active camera.
import {currentResultStatus} from './result-metadata.js';
import {isAcceptedSample} from './results.js';
import {surfaceEdges} from '../ui/workbench.js';
import {APP_VERSION} from '../app-info.js';
import {resultHTML} from './report-viewer.js';

function encode(array) {
  const bytes=new Uint8Array(array.buffer,array.byteOffset,array.byteLength);
  let raw='';
  for(let i=0;i<bytes.length;i+=16384)raw+=String.fromCharCode(...bytes.subarray(i,i+16384));
  return btoa(raw);
}
const id=name=>document.getElementById(name);
export function reportData(mesh,reference,element,frames,info) {
  if(!frames?.length || !mesh?.surface?.length || reference?.length!==mesh.nodes.length ||
     !reference.every(Number.isFinite))throw Error('Missing report geometry or equilibria.');
  const indices=[...new Set(mesh.surface)],lookup=new Map(indices.map((n,i)=>[n,i]));
  if(indices.some(i=>!Number.isInteger(i)||i<0||i>=reference.length/3))throw Error('Invalid surface index.');
  const remap=list=>encode(Uint32Array.from(list,i=>lookup.get(i)));
  const min=[Infinity,Infinity,Infinity],max=min.map(v=>-v);
  for(const frame of frames) {
    // Some recordings contain only equilibria, without an eq property. Check
    // any explicit flag and diagnostics before describing a frame as accepted.
    if(!isAcceptedSample({eq:true,...frame}))throw Error('Only accepted frames can be included in a report.');
    const {xyz,pressurePa,ordinal}=frame;
    if(!Number.isSafeInteger(ordinal)||ordinal<1||!Number.isFinite(pressurePa)||xyz?.length!==reference.length||!xyz.every(Number.isFinite))
      throw Error('The accepted field contains a missing value.');
    for(const n of indices)for(let k=0;k<3;k++){
      const p=xyz[3*n+k];
      min[k]=Math.min(min[k],p);max[k]=Math.max(max[k],p);
    }
  }
  if(info.bending)for(const n of indices)for(let k=0;k<3;k++){
    min[k]=Math.min(min[k],reference[3*n+k]); max[k]=Math.max(max[k],reference[3*n+k]);
  }
  const centre=max.map((v,k)=>(v+min[k])/2);
  // Centre before reducing coordinates to GPU precision. Colour and peak
  // values are evaluated from the original Float64 buffers.
  const packed=frames.map(({ordinal,xyz,pressurePa,stroke,angle,lateral,stability,formulation,measurementRevision,scheduleIndex})=>{
    const values=new Float32Array(4*indices.length);
    let peak=0;
    const u=i=>1000*Math.hypot(xyz[i]-reference[i],xyz[i+1]-reference[i+1],xyz[i+2]-reference[i+2]);
    for(let i=0;i<reference.length;i+=3)peak=Math.max(peak,u(i));
    indices.forEach((node,i)=>{
      for(let k=0;k<3;k++)values[4*i+k]=1000*(xyz[3*node+k]-centre[k]);
      values[4*i+3]=u(node*3);
    });
    if(!Number.isFinite(peak)||!values.every(Number.isFinite))throw Error('Field outside the supported display range.');
    return {ordinal,pressure:pressurePa/1000,
      ...structuredClone({stability,formulation,measurementRevision,scheduleIndex}),
      ...(info.bending?{angle:Number.isFinite(angle)?angle:null,lateral:Number.isFinite(lateral)?lateral:null}:{}),
      stroke:Number.isFinite(stroke)?stroke:null,peak,field:encode(values)};
  });
  let ghost;
  if(info.bending){
    const buffer=new Float32Array(4*indices.length);
    indices.forEach((n,i)=>{
      for(let k=0;k<3;k++)buffer[4*i+k]=1000*(reference[3*n+k]-centre[k]);
    });
    if(!buffer.every(Number.isFinite))throw Error('Reference outside the supported display range.');
    ghost=encode(buffer);
  }
  return {version:APP_VERSION,element:element==='hex'?'H8':'T4',...info,reference:ghost,
    triangles:remap(mesh.surface),edges:remap(surfaceEdges(mesh,element)),
    span:max.map((v,i)=>(v-min[i])*1000),frames:packed,scale:Math.max(...packed.map(f=>f.peak))};
}

export function installReport({S,announce,downloadBytes,currentRunMetadata,runConfigurationSignature}) {
  const button=id('btn-report'),more=id('more-actions');
  const tools=[...document.querySelectorAll('.outcome-tools button')].map(btn=>{
    const target=id(btn.dataset.action);
    btn.onclick=()=>target?.click();
    return {btn,target};
  });
  const valid=()=>!!(!S.pendingResultEdit && S.solver?.converged && currentResultStatus(S.solver)==='equilibrium' &&
    !S.isRunning && !S.isMeshing && !S.isImporting && !id('btn-replay')?.disabled &&
    S._lastRunSolver===S.solver && !S.pressureInputError && !document.querySelector('.gas-form[data-dirty]') &&
    (S.meshedResolution==null||Number(id('mesh-res').value)===S.meshedResolution) &&
    S._lastRunSignature===runConfigurationSignature());
  button.onclick=()=>{
    more.open=false;
    try{
      if(!valid())throw Error('Solve the current setup to equilibrium first.');
      const frames=S.replay.framesForExport();
      if(!frames.length || frames.at(-1).xyz.some((v,i)=>v!==S.solver.x[i]))throw Error('The current state has changed since the recorded solution.');
      const meta=currentRunMetadata();
      const name=id('run-name').value.trim()||meta.geometry.replace(/\.stl\b/gi,'').replace(/[-_]/g,' ');
      const settled=meta.numerics?.staticSolve;
      const staticFinal=settled?.converged && settled?.completed && settled.loadFractionReached===1;
      const data=reportData(S.tetMesh,S.solver.X0,S.solver.elementType,frames,{
        bending:(S.demoDefaults?.profile==='bending-test'||S.plotActuatorMode==='bending')&&frames.some(f=>Number.isFinite(f.angle)),
        name:name.slice(0,120),materials:meta.materials,axis:meta.supports?.actuationAxis||meta.axis||'',
        elements:meta.elementCount,nodes:meta.nodeCount,fixture:meta.fixture,voxelMM:meta.voxelSize*1000,
        equilibrium:{
          method:staticFinal?settled.method:'Dynamic relaxation',
          residual:S.solver.relativeResidual,
          tolerance:staticFinal?Math.min(settled.tolerance,S.solver.forceTolerance):S.solver.forceTolerance
        },
        notes:[...(staticFinal && settled.bulkRefactorRetries?.length ?
            ['A stalled bulk stiffness ramp required rebuilding the preconditioner at every correction. Final equilibrium uses the specified material stiffness.'] : []),
            ...(frames.at(-1).stability ? [] : meta.numerics?.materialStability?.warnings||[]),...(S.meshWarnings||[]).filter(w=>w.severity!=='info'||w.includeInReport===true).map(w=>{
          const el=document.createElement('template');el.innerHTML=w.html;return el.content.textContent;
        })],
      });
      downloadBytes(new TextEncoder().encode(resultHTML(data)),'Sigma-'+(name.replace(/[^a-z0-9]+/gi,'-').slice(0,55)||'study')+'-results.html','text/html;charset=utf-8');
      announce('Interactive report downloaded. It contains the model surface and accepted measurements.');
    }catch(e){announce('Report unavailable. '+e.message);}
  };
  let last=-Infinity,oldSolver,oldReady;
  return (force=false)=>{
    const now=performance.now(),ready=S.solver?.converged;
    if(!force&&oldSolver===S.solver&&oldReady===ready&&now-last<160)return;
    oldSolver=S.solver;oldReady=ready;last=now;
    button.disabled=!valid();
    for(const {btn,target} of tools)btn.disabled=!target||target.disabled||target.hidden;
  };
}
