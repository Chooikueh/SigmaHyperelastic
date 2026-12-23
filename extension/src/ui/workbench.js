// Workbench navigation and inspection only. Never alter a load, initial condition
// or integration clock when changing the field, camera or display cut.
import {isAcceptedSample,sampleFailure} from '../results/results.js';
import {currentStaticResult} from '../results/result-metadata.js';
const id=name=>document.getElementById(name);
const put=(name,value)=>{const el=id(name);if(el.textContent!==value)el.textContent=value;};
const nfmt=value=>value.toLocaleString('en-US');
const number=(value,factor=1)=>Number.isFinite(value)?(value*factor).toFixed(3):'—';
const profile = {
  vm:['Nodal von Mises','kPa'], u:['Displacement','mm'],
  x:['X displacement','mm'],y:['Y displacement','mm'],z:['Z displacement','mm']
};
// The legend and WebGL buffer share the same 8-bit palette. RGB colours are
// converted to linear for THREE, with a neutral zero for signed components.
function palette(stops) {
  return Array.from({length:257},(_,i)=>{
    const u=i*(stops.length-1)/256,k=Math.min(stops.length-2,Math.floor(u));
    const rgb=stops[k].map((v,j)=>Math.round(v+(stops[k+1][j]-v)*(u-k)));
    return {css:'rgb('+rgb.join(',')+')',linear:rgb.map(v=>v<=10?v/3294.6:((v/255+.055)/1.055)**2.4)};
  });
}
const unsigned=palette([[28,65,126],[13,137,187],[35,190,166],[243,206,85],[206,58,40]]);
export const fieldPalette=unsigned;
const signed=palette([[25,77,158],[116,177,220],[232,240,241],[244,168,93],[182,50,36]]);
export function plotValues(s,field,buffer) {
  if(!Object.hasOwn(profile,field))throw new Error('Invalid field');
  const vm=field==='vm'?s.getNodalVonMises():null;
  const axis=['x','y','z'].indexOf(field);
  const v=buffer?.length===s.N?buffer:new Float64Array(s.N);
  let mx=0;
  for(let i=0,j=0;i<s.N;i++,j+=3) {
    const value=vm?vm[i]/1000:1000*(axis>=0?s.x[j+axis]-s.X0[j+axis]:
      Math.hypot(s.x[j]-s.X0[j],s.x[j+1]-s.X0[j+1],s.x[j+2]-s.X0[j+2]));
    v[i]=value;
    if(Number.isFinite(value))mx=Math.max(mx,Math.abs(value));
  }
  return {v,min:axis>=0?-mx:0,max:mx,symmetric:axis>=0};
}
let scratch;
export function paintField(S) {
  if (!S.solver || !S.deformedGeom)return;
  const field=id('field-colour').value;
  const {v,min,max,symmetric}=plotValues(S.solver,field,scratch);
  scratch=v;
  const table=symmetric?signed:unsigned;
  const attr=S.deformedGeom.attributes.color;
  for(let i=0;i<v.length;i++){
    const k=max>0?Math.round(256*(v[i]-min)/(max-min)):symmetric?128:0;
    const color=Number.isFinite(k)?table[k].linear:[.45,.45,.45];
    attr.setXYZ(i,...color);
  }
  attr.needsUpdate=true;
  if(field==='vm') S.vmMax=max*1000;
  const [label,unit]=profile[field];
  document.querySelector('.legend-title').textContent=label+' ['+unit+']';
  const cv=id('legend-bar'),ctx=cv.getContext('2d');
  for(let i=0;i<cv.width;i++){
    const k=max>0?Math.round(256*i/(cv.width-1)):symmetric?128:0;
    ctx.fillStyle=table[k].css;ctx.fillRect(i,0,1,cv.height);
  }
  put('legend-min',String(+min.toPrecision(4)));put('legend-max',String(+max.toPrecision(4)));
}
// Navigation changes the visible inspector only. The explicit Run, Pause
// and Resume actions remain the sole entry points to the solver.
function studyNavigation(showStep) {
  const setup=id('btn-toggle-setup'),solve=id('btn-stage-solve'),results=id('btn-toggle-results');
  const left=id('setup-panel'),right=id('results-panel'),tree=id('model-tree');
  const graphics=document.querySelector('.graphics-column'),body=document.body;
  const narrow=matchMedia('(max-width:1100px)');
  const study=tree.querySelector('[data-step=solve]');
  const activePane=()=>left.querySelector('.step-panel:not(.hidden)');
  const heading=()=>activePane().querySelector('h2');
  const step=()=>activePane().dataset.pane;
  const resultHeading=right.querySelector('.panel-title-row h2');
  const setupStage=()=>step()==='solve'?solve:step()==='stack'?results:setup;
  const reveal=node=>node.focus({preventScroll:true});
  for(const title of [resultHeading,...left.querySelectorAll('.step-panel h2')])title.tabIndex=-1;
  function select(stage) {
    for(const target of [setup,solve,results]) {
      if(target===stage)target.setAttribute('aria-current','step');
      else target.removeAttribute('aria-current');
    }
  }
  function showResults() {
    right.scrollTop=0;
    reveal(resultHeading);
  }
  // Reuse the existing drawer toggles. Programmatic calls from preflight,
  // the launcher and the guide have their own destination within the panel.
  const stages=document.querySelector('.study-stages');
  stages.addEventListener('click',event=>{
    const target=event.target.closest('button');
    if(!target)return;
    if(body.classList.contains('focus-mode'))id('btn-focus').click();
    if(target===setup&&setupStage()!==setup&&event.isTrusted){
      tree.querySelector('[data-step=cell]').click();
      if(body.classList.contains('setup-open')){
        // Switching between stages in one drawer must not toggle it closed.
        event.preventDefault();
        event.stopPropagation();
        reveal(heading());
      }
    }
  },true);
  setup.addEventListener('click',()=>{
    if(!narrow.matches||body.classList.contains('setup-open')){
      activePane().scrollTop=0;
      reveal(heading());
    }
  });
  solve.addEventListener('click',()=>{
    if(study.disabled)return;
    if(narrow.matches&&!body.classList.contains('setup-open'))setup.click();
    showStep('solve');
    reveal(heading());
  });
  results.addEventListener('click',()=>{
    if(!narrow.matches||body.classList.contains('results-open'))showResults();
  });
  for(const button of document.querySelectorAll('.close-panel')){
    button.addEventListener('click',()=>id('panel-backdrop').click());
  }
  // Run, Pause and Resume reuse the same button. Move focus only when
  // navigation actually reveals a different pane or opens a drawer.
  const drawer=()=>body.matches('.setup-open')?left:body.matches('.results-open')?right:null;
  for(const button of [id('setup-next'),id('setup-back'),id('workflow-next')]){
    let from,open;
    button.addEventListener('click',()=>{from=activePane();open=drawer();},true);
    button.addEventListener('click',()=>{
      const destination=drawer();
      if((destination===right&&open!==right)||document.activeElement===right)showResults();
      else if(from!==activePane()||(destination===left&&open!==left))reveal(heading());
    });
  }
  left.addEventListener('focusin',()=>select(setupStage()));
  right.addEventListener('focusin',()=>select(results));
  // Updating a control's availability is not navigation. In particular,
  // finishing a solve enables Stack even while Results has keyboard focus.
  let previousPane;
  function syncTree(){
    solve.disabled=study.disabled;
    solve.title=study.disabled?'Build a mesh to review the study':'Review study settings before running';
    const pane=activePane();
    if(pane!==previousPane&&drawer()!==right&&!right.contains(document.activeElement))select(setupStage());
    previousPane=pane;
  }
  // A user can revisit a still-visible step from the opposite inspector.
  tree.addEventListener('click',event=>{
    if(event.target.closest('button:enabled'))select(setupStage());
  });
  new MutationObserver(syncTree).observe(tree,{subtree:true,attributes:true,attributeFilter:['class','disabled']});
  syncTree();
  let wasSetup=false;
  function syncPanels(){
    const isSetup=body.classList.contains('setup-open');
    const isResults=body.classList.contains('results-open');
    if(wasSetup&&!isSetup&&document.activeElement===setup&&step()==='solve')reveal(solve);
    wasSetup=isSetup;
    graphics.inert=narrow.matches&&(isSetup||isResults)&&!body.classList.contains('launch-view');
    if(!narrow.matches){
      setup.removeAttribute('aria-expanded');
      results.removeAttribute('aria-expanded');
    }else{
      setup.setAttribute('aria-expanded',String(isSetup));
      results.setAttribute('aria-expanded',String(isResults));
    }
  }
  narrow.addEventListener('change',syncPanels);
  new MutationObserver(syncPanels).observe(body,{attributes:true,attributeFilter:['class']});
  syncPanels();
  let previous;
  return (S)=>{
    const phase=!S.tetMesh?setup:S.pendingResultEdit?setupStage():S.isRunning?solve:
      S.solver?.converged?results:S.solver?.staticActive||S.solver?.totalSteps?solve:setup;
    if(previous!==phase&&!graphics.inert&&!right.contains(document.activeElement))select(phase);
    previous=phase;
  };
}

export function installWorkbench({S,THREE,showStep}) {
  const updateNavigation=studyNavigation(showStep);
  const proxy=(name,target)=>id(name).addEventListener('click',()=>{id(target).click();id('more-actions').open=false;});
  proxy('tool-stl','btn-import-model');proxy('tool-open','btn-case-import');
  proxy('start-case','btn-case-import');proxy('tool-save','btn-save-case');proxy('menu-research','btn-research-export');
  const tree=id('model-tree');
  const toggleTree=on=>{tree.hidden=!on;id('tree-toggle').setAttribute('aria-expanded',String(on));};
  id('tree-toggle').onclick=()=>toggleTree(tree.hidden);
  id('tree-mesh').onclick=()=>{
    showStep('cell');
    const target=S.conformingCase?id('mesh-stats'):id('mesh-res');
    target.scrollIntoView({block:'center'});if(!target.disabled)target.focus({preventScroll:true});
  };
  let panel='messages',opened=false,lastTable=null,lastLength=0;
  const body=document.querySelector('.monitor-body');
  const areas={messages:id('logbox'),checks:id('monitor-checks'),table:id('monitor-table')};
  function show(name,on) {
    opened=on;panel=name;body.hidden=!on;
    for(const [k,section] of Object.entries(areas))section.hidden=k!==name;
    for(const btn of document.querySelectorAll('[data-monitor]'))btn.setAttribute('aria-pressed',String(on&&btn.dataset.monitor===name));
    id('toggle-monitor').setAttribute('aria-expanded',String(on));
    put('toggle-monitor',on?'⌄':'⌃');
    if(on&&name==='messages')areas.messages.scrollTop=areas.messages.scrollHeight;
    tick(true);
    // In short landscapes the monitor shares a scroll area with the model.
    const column=body.closest('.graphics-column');
    column.scrollTop=on?column.scrollHeight:0;
  }
  document.querySelectorAll('[data-monitor]').forEach(btn=>btn.onclick=()=>show(btn.dataset.monitor,!opened||panel!==btn.dataset.monitor));
  id('toggle-monitor').onclick=()=>show(panel,!opened);
  const field=id('field-colour'),section=id('section-toggle'),axis=id('section-axis'),offset=id('section-position'),flip=id('section-flip');
  const plane=new THREE.Plane();let direction=-1,mesh=null;
  function applyCut() {
    const on=!!S.sectionActive&&!!S.tetMesh;
    S.sectionActive=on;
    section.setAttribute('aria-pressed',String(on));id('section-controls').hidden=!on;
    if(on){
      const i=axis.selectedIndex;
      const box=S.deformedGeom;
      box.computeBoundingBox();
      const [a,b]=[box.boundingBox.min.getComponent(i),box.boundingBox.max.getComponent(i)];
      const x=a+(b-a)*Number(offset.value)/100;
      plane.normal.set(0,0,0).setComponent(i,direction);plane.constant=-direction*x;
      put('section-offset',axis.value+' = '+(x*1000).toFixed(2)+' mm');
    }
    // Apply to rendering only, including enabled reference and pressure overlays.
    S.renderer.clippingPlanes=on?[plane]:[];
    if(S.scaleBar) S.scaleBar.visible=S.showScale&&!on;
    if(S.axesHelper) S.axesHelper.visible=S.showAxes&&!on;
    if(S.gridHelper) S.gridHelper.visible=!on;
    S.measurementUI?.update(true);
  }
  section.onclick=()=>{S.sectionActive=!S.sectionActive;applyCut();};
  axis.onchange=offset.oninput=applyCut;
  flip.onclick=()=>{direction*=-1;flip.setAttribute('aria-pressed',String(direction===1));applyCut();};
  field.onchange=()=>paintField(S);
  const tabs=document.querySelectorAll('.vp-btn[data-view]');
  const viewdir=new THREE.Vector3();
  function updateCamera() {
    viewdir.copy(S.camera.position).sub(S.controls.target).normalize();
    const options={iso:[1,.72,1],front:[0,0,1],side:[1,0,0],top:[0,1,0]};
    for(const b of tabs) b.setAttribute('aria-pressed',String(viewdir.dot(new THREE.Vector3(...options[b.dataset.view]).normalize())>.99998));
  }
  S.controls.addEventListener('change',updateCamera);updateCamera();
  let last=0;
  function tick(force=false){
    if(mesh!==S.tetMesh){
      mesh=S.tetMesh;S.sectionActive=false;offset.value='50';direction=-1;flip.setAttribute('aria-pressed','false');
      applyCut();if(mesh)paintField(S);
      lastTable=null;lastLength=-1;
    }
    const now=performance.now();if(!force&&now-last<160)return;last=now;
    const s=S.solver,active=S.shells.filter(shell=>shell.active&&shell.kind!=='unclassified');
    const hex=s?.elementType==='hex',cells=mesh?nfmt(hex?s.H:mesh.tetCount)+(hex?' H8':' T4'):'';
    const pending=!!mesh&&!S.conformingCase&&Number(id('mesh-res').value)!==S.meshedResolution;
    const staticState=currentStaticResult(s);
    const isStatic=!!(s?.staticActive||staticState?.converged);
    const method=isStatic?(staticState?.method?.includes('Newton')||s?.staticActive&&s?._static?.newton?'Newton':'Static'):s?.totalSteps?'Dynamic':!S.conformingCase&&id('static-toggle').checked?'Auto':'Dynamic';
    updateNavigation(S);
    document.body.classList.toggle('has-model',!!S.layers.length);
    id('tool-stl').disabled=id('btn-import-model').disabled;
    id('tool-open').disabled=id('btn-case-import').disabled;
    id('tool-save').hidden=!S.conformingCase;id('tool-save').disabled=id('btn-save-case').disabled;
    id('menu-research').disabled=id('btn-research-export').disabled;
    id('tree-mesh').disabled=!S.layers.length;
    id('plot-tools').hidden=!mesh||S.deformedMesh?.visible===false;
    document.querySelector('.legend').hidden=id('plot-tools').hidden;
    const caseName=S.conformingCase?.name||S.layers[0]?.name?.replace(/\.stl$/i,'')||'New study';
    put('tree-id',caseName);id('tree-id').title=caseName;
    put('branch-parts',S.layers.length?S.layers.length+(S.layers.length===1?' part':' parts'):'Empty');
    put('branch-mesh',pending?'Rebuild':cells||'Not built');
    put('branch-loads',mesh?active.length+' active':'');
    put('branch-pins',mesh?nfmt(S.pinnedNodes.size)+' fixed':'');
    put('branch-study',mesh?method:'');
    put('message-count',String(areas.messages.childElementCount));
    put('mesh-summary',mesh?cells+'  ·  '+nfmt(mesh.nodeCount)+' nodes':'');
    const limited=S.conformingCase&&s?.totalSteps>=S.conformingCase.run.maxSteps;
    put('monitor-mode',s?(s._collapseDetected?'Stopped':limited&&!s.converged?'Step limit':
      S.pendingResultEdit?(s.converged?'Previous result':'Setup changed'):s.converged?'Accepted':isStatic?(S.isRunning?'Static solve':'Paused'):s.totalSteps?'Step '+nfmt(s.totalSteps):staticState?'Relaxation pending':'Meshed'):'');
    if(!opened)return;
    if(panel==='checks'){
      put('mc-method',s?method:'—');
      const residual=staticState?.relativeResidual??s?.relativeResidual;
      put('mc-residual',s&&(s.totalSteps||isStatic||staticState)&&Number.isFinite(residual)?residual.toExponential(3):'—');
      put('mc-j',s?id('ro-jmin').textContent:'—');
      put('mc-invalid',s?String(s.invalidElementCount??'—'):'—');
      put('mc-detail',id('result-diagnostics-detail').textContent);
    }
    if(panel==='table'&&(lastTable!==S.rocSamples.at(-1)||lastLength!==S.rocSamples.length)){
      const rows=document.createDocumentFragment();lastTable=S.rocSamples.at(-1);lastLength=S.rocSamples.length;
      for(const s of S.rocSamples.slice(-100).reverse()){
        const tr=document.createElement('tr');
        const label=isAcceptedSample(s)?'Accepted':sampleFailure(s)?'Failed':
          s.status==='equilibrium'?'Trial':s.status||'Trial';
        for(const val of [s.step,number(s.p,.001),number(s.stroke,1000),number(s.k),label]){
          const td=document.createElement('td');td.textContent=val;tr.append(td);
        }
        rows.append(tr);
      }
      if(!lastLength){
        const tr=document.createElement('tr'),td=document.createElement('td');td.colSpan=5;td.textContent='Run the model to record samples.';tr.append(td);rows.append(tr);
      }
      areas.table.title='Latest 100 recorded samples, newest first. Export CSV for all samples.';
      areas.table.querySelector('tbody').replaceChildren(rows);
    }
  }
  return tick;
}

// A grid hex face is triangulated for the GPU. Only the four physical edges
// belong in the H8 outline. Imported T4 cases keep their triangle edges.
export function surfaceEdges(mesh,element) {
  const {nodeLattice:lattice,surface,nodes}=mesh;
  const N=nodes.length/3;
  const unique=new Set();
  const hex=element==='hex'&&lattice?.length===nodes.length;
  function edge(a,b){
    if(hex) {
      const i=a*3,j=b*3;
      const d=Math.abs(lattice[i]-lattice[j])+Math.abs(lattice[i+1]-lattice[j+1])+Math.abs(lattice[i+2]-lattice[j+2]);
      if(d!==1)return;
    }
    unique.add(Math.min(a,b)*N+Math.max(a,b));
  }
  for(let i=0;i<surface.length;i+=3) {
    const a=surface[i],b=surface[i+1],c=surface[i+2];
    edge(a,b);edge(b,c);edge(c,a);
  }
  const pairs=N<65535?new Uint16Array(unique.size*2):new Uint32Array(unique.size*2);
  let i=0;
  for(const k of unique){pairs[i++]=Math.floor(k/N);pairs[i++]=k%N;}
  return pairs;
}
