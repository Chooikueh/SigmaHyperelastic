// Local, non-cryptographic setup fingerprint for stress comparisons only.
// Hash the *source* triangles in layer order. A label, bounding box, or node
// count cannot identify a design. Pressure values are matched at each sample.
import {isYeoh} from '../materials/material.js';

const axis = value => /^[+-][xyz]$/.test(value);
const same = (a,b) => a?.length===b?.length && a.every((v,i)=>v===b[i]);
function requireValid(ok) {
  if (!ok) throw new Error('Incomplete stress setup');
}

function fingerprint() {
  let a=0x243f6a88, b=0x85a308d3;
  const storage=new DataView(new ArrayBuffer(8));
  function word(x) {
    a=Math.imul(a^x,0x9e3779b1);
    b=Math.imul(b^x,0x85ebca77);
    a^=a>>>15;
    b^=b>>>13;
  }
  function numbers(values) {
    requireValid(values && Number.isSafeInteger(values.length));
    word(values.length);
    for(let i=0;i<values.length;i++) {
      const x=values[i];
      requireValid(Number.isFinite(x));
      storage.setFloat64(0,x===0?0:x,true);
      word(storage.getUint32(0,true));
      word(storage.getUint32(4,true));
    }
  }
  function settings(value) {
    const json=JSON.stringify(value,(_,v)=>{
      requireValid(v!==undefined && (typeof v!=='number' || Number.isFinite(v)));
      return v;
    });
    word(json.length);
    for (let i=0;i<json.length;i++) word(json.charCodeAt(i));
  }
  const hex=v=>(v>>>0).toString(16).padStart(8,'0');
  return {numbers,settings,id:()=> 'ss1-'+hex(a)+hex(b)};
}

// The same user-defined support on a finer voxel lattice has different
// node numbers. Confirm the applied support and fixture actually follow
// those rules before excluding the discretisation from the fingerprint.
function verifyFixture(state,settings) {
  const {solver:s,tetMesh:mesh}=state;
  const {pinFace,pinDepthPercent,fixtureMode,fixtureAxis,fixtureLoadN}=settings;
  const fixed=s.fixedNodes;
  if (pinFace==='none') requireValid(fixed.size===0);
  else {
    const d='xyz'.indexOf(pinFace[1]),upper=pinFace[0]==='+';
    let lo=Infinity,hi=-Infinity;
    for(let k=d;k<mesh.nodes.length;k+=3) {
      lo=Math.min(lo,mesh.nodes[k]);hi=Math.max(hi,mesh.nodes[k]);
    }
    const slab=Math.max((hi-lo)*(pinDepthPercent/100),mesh.voxelSize*.51);
    for(let i=0;i<s.N;i++) {
      const x=mesh.nodes[3*i+d];
      requireValid(fixed.has(i)===(upper?x>=hi-slab:x<=lo+slab));
    }
  }
  const mask=s._dofMask, loads=s.nodalLoads;
  requireValid(!s._dofValues.some(Boolean));
  if (fixtureMode==='free') {
    requireValid(!mask.some(Boolean) && !loads.some(Boolean));
    return;
  }
  const measurement=state.actuatorMeasure;
  requireValid(measurement?.mesh===mesh && measurement.axis===settings.actuationAxis);
  const {nodes,weights}=measurement.definition.tip;
  const direction='xyz'.indexOf(fixtureAxis[1]),sign=fixtureAxis[0]==='+'?1:-1;
  const expected=new Float64Array(3*s.N);
  nodes.forEach((n,i)=>{expected[3*n+direction]=fixtureMode==='blocked'?1:sign*fixtureLoadN*weights[i];});
  requireValid(fixtureMode==='blocked'
    ? same(mask,expected) && !loads.some(Boolean)
    : same(loads,expected) && !mask.some(Boolean));
}

export function stressSetupId(state,settings) {
  try {
    const {solver:s,tetMesh:mesh,layers,shells,conformingCase:source}=state;
    const {pinFace,pinDepthPercent,fixtureMode,fixtureAxis,fixtureLoadN,actuationAxis}=settings;
    if (!mesh || s?.mesh!==mesh || state.pendingResultEdit || state.pressureInputError ||
        !layers?.length || layers.length!==s.materials.length || !['hex','tet'].includes(s.elementType) ||
        !axis(actuationAxis) || !axis(fixtureAxis) || !['free','blocked','loaded'].includes(fixtureMode) ||
        !(axis(pinFace)||pinFace==='none'||(source&&pinFace==='case')) ||
        !Number.isFinite(pinDepthPercent) || !Number.isFinite(fixtureLoadN)) return null;

    const h=fingerprint();
    h.settings([s.elementType, s.requestedFBar, s.useFBar,
      s.requestedFBar?[s.fbarBlend,s.fbarPasses]:null,Array.from(s.gravity),
      fixtureMode,fixtureAxis,fixtureLoadN,actuationAxis,pinFace,pinDepthPercent,
      s.useContact?[s.contact.enabled,s.contact.penaltyInfo.mode,s.contact.stiffness,
        s.contact.radius,s.contact.damping]:null]);
    h.settings(s.materials.map((m,i)=>{
      requireValid(!s._layerKeys || s._layerKeys[i]===layers[i].materialKey);
      if (isYeoh(m)) {
        requireValid(m.coefficients?.length===3 && m.coefficients.every(Number.isFinite));
        return [m.energyModel,m.volumeLaw,m.bulk,m.density,Array.from(m.coefficients)];
      }
      requireValid(m.terms.length>0);
      return [m.energyModel,m.volumeLaw,m.bulk,m.density,m.terms.map(({mu,alpha})=>[mu,alpha])];
    }));
    const surfaces=shells.map(x=>[x.id,x.kind]).sort((a,b)=>a[0]-b[0]);
    requireValid(surfaces.every(([,kind])=>kind==='outer'||kind==='cavity'));
    h.settings(surfaces);
    // Traversal IDs can swap between separate cavities on remeshing.
    // Limit ambiguous repeated surfaces to exact-mesh comparisons.
    const exact=!!source || s.shellLoads.some(l=>{
      const kind=shells.find(x=>x.id===l.shellId)?.kind;
      return shells.filter(x=>x.kind===kind).length!==1;
    });
    h.settings([source?'imported':'voxel',exact]);
    if (source) requireValid(source.mesh===mesh && s.elementType==='tet');
    else {
      requireValid(!s._initialPositions && !mesh.sealedVoxels && !mesh.leakDetected);
      requireValid(same(s.tetMaterial,mesh.tetLayer));
      if (s.elementType==='hex') requireValid(same(s.hexMaterial,mesh.hexLayer));
      verifyFixture(state,settings);
      h.settings([s.elementType==='tet'?mesh.tetPattern:null,layers.length]);
      for (const {geometry:g} of layers) {
        const positions=g.attributes.position.array,indices=g.index?.array;
        requireValid(positions.length>0 && positions.length%3===0 &&
          (g.index ? indices?.length>0 && indices.length%3===0 &&
            indices.every(i=>Number.isInteger(i)&&i>=0&&i<positions.length/3) : positions.length%9===0));
        h.numbers(positions);
        h.numbers(indices??[]);
      }
    }
    if (exact) {
      for (const field of [s.X0,mesh.tets,mesh.surface,s.tetMaterial,s._initialPositions??[],
          [...s.fixedNodes].sort((a,b)=>a-b),s._dofMask,s._dofValues,s.nodalLoads]) h.numbers(field);
    }
    h.settings(s.getGasCircuitDefinitions());
    const loads=[...s.shellLoads].sort((a,b)=>a.shellId-b.shellId);
    h.settings(loads.length);
    for(const load of loads) {
      const shell=shells.find(x=>x.id===load.shellId);
      requireValid(shell?.closed && same(shell.triIndices,load.triIndices));
      const origin=load.gasCircuitId!=null?['gas-amount',load.gasCircuitId]:
        load.source?load.source.meta:['constant'];
      requireValid(Array.isArray(origin)||typeof origin?.kind==='string');
      h.settings([shell.id,shell.kind,origin]);
      if (exact) h.numbers(load.triIndices);
    }
    return h.id();
  } catch {
    // Missing or unsupported setup data removes the delta only. Saving
    // a run and inspecting its original measurements remain available.
    return null;
  }
}
