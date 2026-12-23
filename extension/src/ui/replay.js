// Equilibrium playback is a separate read-only viewer. The live coordinates,
// pressure schedule, measurement anchors, chart and exports are never rewound.
import {currentResultStatus} from '../results/result-metadata.js';
import {OrbitControls} from '../../vendor/three/OrbitControls.js';
import {fieldPalette,surfaceEdges} from './workbench.js';
import {measureActuator} from '../results/measurements.js';

export const REPLAY_BYTES=24*1024*1024;
const valid=x=>x?.length>0&&x.length%3===0&&x.every(Number.isFinite);
const magnitude=(x,X,i)=>1000*Math.hypot(x[i]-X[i],x[i+1]-X[i+1],x[i+2]-X[i+2]);

// The byte limit covers retained nodal buffers. Metadata is separately
// bounded by the maximum frame count. Retain the start plus newest states.
export class ReplayHistory {
  constructor(maxBytes=REPLAY_BYTES) {
    this.maxBytes=maxBytes;
    this.reset();
  }
  reset() {
    this.frames=[];this.solver=null;this.definition=null;
    this.capacity=0;this.accepted=0;
  }
  begin(solver,definition) {
    this.reset();
    if(!valid(solver?.X0)||solver.x?.length!==solver.X0.length)return false;
    this.capacity=Math.min(256,Math.floor(this.maxBytes/(8*solver.x.length)));
    if(!(this.capacity>=2))return false;
    this.solver=solver;this.definition=definition;
    const start=this.snapshot(null);
    if(!start){this.reset();return false;}
    this.frames.push(start);
    return true;
  }
  snapshot(key) {
    const s=this.solver;
    if(s.x?.length!==s.X0.length||!valid(s.x))return null;
    // The initial positions can be preloaded, so never substitute X0 for x.
    const x=Float64Array.from(s.x);
    let peak=0,pressure=null;
    for(let i=0;i<x.length;i+=3)peak=Math.max(peak,magnitude(x,s.X0,i));
    if(!Number.isFinite(peak))return null;
    if(key!==null) {
      pressure=0;
      for(const load of s.shellLoads||[]) {
        if(!Number.isFinite(load.currentPressure))return null;
        if(Math.abs(load.currentPressure)>Math.abs(pressure))pressure=load.currentPressure;
      }
    }
    const observation=this.definition?measureActuator(this.definition,x):null;
    const stroke=observation?.stroke*1000;
    const angle=Number.isFinite(observation?.tipAngle)?observation.tipAngle*180/Math.PI:null;
    const lateral=Number.isFinite(observation?.lateral)?observation.lateral*1000:null;
    return {key,x,peak,pressure,angle,lateral,stroke:Number.isFinite(stroke)?stroke:null,ordinal:0};
  }
  capture(solver,measurementRevision=0) {
    if(!solver||solver!==this.solver||currentResultStatus(solver)!=='equilibrium')return false;
    // Static equilibria all have step zero, including a repeated pressure.
    const key=solver.totalSteps+'@'+(solver.acceptedPlateauIndex??solver._scheduleIdx??-1);
    if(this.frames.at(-1)?.key===key)return false;
    const next=this.snapshot(key);
    if(!next)return false;
    next.stability=structuredClone(solver.materialStability ?? null);
    next.formulation=solver.formulationSnapshot?.() ?? null;
    next.measurementRevision=measurementRevision;
    next.scheduleIndex=solver.acceptedPlateauIndex ?? (solver._scheduleIdx>=0 ? solver._scheduleIdx : null);
    next.ordinal=++this.accepted;
    if(this.frames.length>=this.capacity)this.frames.splice(1,1);
    this.frames.push(next);
    return true;
  }
  // A separate copy keeps export code from mutating playback state.
  framesForExport() {
    return this.frames.slice(1).map(({x,pressure,stroke,ordinal,angle,lateral,stability,formulation,measurementRevision,scheduleIndex})=>({
      xyz:x.slice(),pressurePa:pressure,stroke,ordinal,angle,lateral,measurementRevision,scheduleIndex,
      stability:structuredClone(stability),formulation:structuredClone(formulation)
    }));
  }
  get omitted(){return Math.max(0,this.accepted+1-this.frames.length);}
}

const by=id=>document.getElementById(id);
const digits=x=>Number.isFinite(x)?(x!==0&&(Math.abs(x)<.001||Math.abs(x)>99999)?x.toExponential(3):x.toFixed(3)):'—';
const pressureText=frame=>frame.pressure==null?'—':String(+((frame.pressure/1000).toPrecision(6)))+' kPa';
const shapes={
  play:'M6 4v16l13-8z',pause:'M7 5v14M17 5v14',prev:'M6 5v14M19 5v14L9 12z',
  next:'M18 5v14M5 5v14l10-7z',fit:'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
  back:'M9 5l-6 6 6 6M3 11h11q7 0 7 7'
};
const icon=name=>'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="'+shapes[name]+'"/></svg>';
const tool=(id,label)=>'<button type="button" id="replay-'+id+'" title="'+label+'" aria-label="'+label+'">'+icon(id)+'</button>';

// The camera encloses every stored configuration. Scrubbing never reframes,
// interpolates or magnifies motion. The same colour range spans all frames.
function makeView(THREE,renderer,history,max,orientation) {
  const stage=by('replay-stage'), mesh=history.solver.mesh;
  const scene=new THREE.Scene(),camera=new THREE.PerspectiveCamera(35,1,.00001,10);
  const controls=new OrbitControls(camera,renderer.domElement);
  const bounds=new THREE.Box3(),v=new THREE.Vector3();
  for(const f of history.frames)for(let i=0;i<f.x.length;i+=3)bounds.expandByPoint(v.fromArray(f.x,i));
  const sphere=bounds.getBoundingSphere(new THREE.Sphere());
  const surface=new THREE.BufferGeometry(),wire=new THREE.BufferGeometry();
  const points=new THREE.BufferAttribute(new Float32Array(history.solver.X0.length),3);
  const rgb=new THREE.BufferAttribute(new Float32Array(points.array.length),3);
  surface.setAttribute('position',points);wire.setAttribute('position',points);
  surface.setAttribute('color',rgb);
  // Use detached indices too. Disposing the viewer never touches the editor buffers.
  surface.setIndex(new THREE.BufferAttribute(Uint32Array.from(mesh.surface),1));
  wire.setIndex(new THREE.BufferAttribute(surfaceEdges(mesh,history.solver.elementType),1));
  const solid=new THREE.Mesh(surface,new THREE.MeshBasicMaterial({
    vertexColors:true,side:THREE.DoubleSide,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1
  }));
  const lines=new THREE.LineSegments(wire,new THREE.LineBasicMaterial({color:0x0e2735,opacity:.45,transparent:true}));
  scene.add(solid,lines);
  const draw=()=>renderer.render(scene,camera);
  let fittedDistance=0;
  function fit(reset=true) {
    const w=stage.clientWidth,h=stage.clientHeight;
    if(!w||!h)return;
    renderer.setSize(w,h,false);camera.aspect=w/h;
    const distance=Math.max(sphere.radius,1e-6)*1.08/Math.sin(Math.atan(Math.min(1,w/h)*Math.tan(camera.fov*Math.PI/360)));
    if(reset||!fittedDistance) {
      controls.target.copy(sphere.center);
      camera.position.copy(sphere.center).addScaledVector(orientation,distance);
    } else camera.position.sub(controls.target).multiplyScalar(distance/fittedDistance).add(controls.target);
    fittedDistance=distance;
    camera.near=distance/10000;camera.far=distance*100;
    camera.updateProjectionMatrix();
    controls.update();draw();
  }
  function show(frame) {
    points.array.set(frame.x);points.needsUpdate=true;
    const ref=history.solver.X0;
    for(let j=0;j<ref.length;j+=3) {
      const k=max?Math.min(256,Math.round(256*magnitude(frame.x,ref,j)/max)):0;
      rgb.array.set(fieldPalette[k].linear,j);
    }
    rgb.needsUpdate=true;
    surface.boundingSphere=wire.boundingSphere=sphere;
    lines.visible=by('replay-mesh').checked;
    draw();
  }
  controls.addEventListener('change',draw);
  const observer=new ResizeObserver(()=>fit(false));
  observer.observe(stage);fit();
  return {show,fit,dispose(){
    observer.disconnect();controls.dispose();
    surface.dispose();wire.dispose();solid.material.dispose();lines.material.dispose();
    renderer.renderLists.dispose();
  }};
}

export function installReplay({S,THREE}) {
  const history=new ReplayHistory();
  const button=document.createElement('button');
  button.id='btn-replay';button.type='button';button.hidden=button.disabled=true;
  button.setAttribute('aria-haspopup','dialog');button.setAttribute('aria-controls','replay-dialog');
  button.innerHTML=icon('play')+'Replay deformation <span></span>';
  by('results-panel').querySelector('.result-metrics').after(button);
  const dialog=document.createElement('dialog');
  dialog.id='replay-dialog';dialog.setAttribute('aria-labelledby','replay-title');
  dialog.innerHTML=`
    <header><h2 id="replay-title">Deformation replay</h2>
      <button type="button" id="replay-close">${icon('back')}Live view</button>
    </header>
    <div class="rp-metrics">
      <div><span id="replay-load-label">Pressure</span><b id="replay-pressure"></b></div>
      <div><span id="replay-metric">Axial stroke</span><b id="replay-stroke"></b></div>
      <div><span id="replay-travel">Peak displacement</span><b id="replay-peak"></b></div>
    </div>
    <div class="rp-scene">
      <div id="replay-stage"></div>
      <div class="rp-tools"><label><input id="replay-mesh" type="checkbox" checked>Mesh</label>${tool('fit','Reset view')}</div>
      <output id="replay-state"></output>
      <small class="rp-hint">Drag to orbit · Scroll to zoom</small>
    </div>
    <div class="rp-scale"><span>Displacement · mm</span><span>0</span><div id="replay-gradient"></div><span id="replay-max"></span></div>
    <div class="rp-transport">
      ${tool('prev','Previous state')}${tool('play','Play')}${tool('next','Next state')}
      <input type="range" id="replay-slider" aria-label="Recorded state" min="0" step="1">
      <span id="replay-count"></span>
    </div>
    <footer id="replay-note"></footer>`;
  document.body.append(dialog);
  const slider=by('replay-slider'),play=by('replay-play');
  let index=0,timer=null,renderer=null,view=null;
  function stop() {
    if(timer===null)return;
    clearInterval(timer);timer=null;
    play.innerHTML=icon('play');play.title='Play';play.setAttribute('aria-label','Play');
  }
  function select(i) {
    index=Math.max(0,Math.min(history.frames.length-1,i));
    const frame=history.frames[index];
    slider.value=String(index);
    by('replay-prev').disabled=index===0;
    by('replay-next').disabled=index===history.frames.length-1;
    by('replay-count').textContent=(index+1)+' / '+history.frames.length;
    const status=index?'Equilibrium '+frame.ordinal+' of '+history.accepted:'Start state';
    by('replay-state').textContent=status;
    const warnings=frame.stability?.warnings ?? [];
    const note=by('replay-note');
    note.textContent='Displacement at 1× · Each step is a stored state.'+
      (history.omitted?' '+history.omitted+' earlier equilibria omitted for memory.':'')+
      (frame.formulation?.switchedToP1?' F-bar switched to P1.':'');
    if (warnings.length) {
      const summary=document.createElement('summary'),details=document.createElement('details');
      summary.textContent=warnings.length+' material '+(warnings.length===1?'warning':'warnings')+' at this point';
      details.append(summary);
      for(const warning of warnings){
        const line=document.createElement('div');line.textContent=warning;details.append(line);
      }
      note.append(details);
    }
    by('replay-state').classList.toggle('accepted',index!==0);
    by('replay-pressure').textContent=pressureText(frame);
    by('replay-pressure').title=frame.pressure===null?'Starting coordinates before the solve':
      frame.pressure+' Pa'+(history.solver.shellLoads.length>1?' · Applied load with largest absolute pressure':'');
    const bend=S.demoDefaults?.profile==='bending-test'||S.plotActuatorMode==='bending';
    by('replay-metric').textContent=bend?'Tip rotation':'Axial stroke';
    by('replay-travel').textContent=bend?'Lateral tip travel':'Peak displacement';
    by('replay-stroke').textContent=bend?(frame.angle==null?'—':frame.angle.toFixed(2)+'°'):
      (frame.stroke==null?'—':digits(frame.stroke)+' mm');
    by('replay-peak').textContent=bend?(frame.lateral==null?'—':digits(frame.lateral)+' mm'):digits(frame.peak)+' mm';
    slider.setAttribute('aria-valuetext',status+(index?', '+pressureText(frame):''));
    view.show(frame);
    if(index===history.frames.length-1)stop();
  }
  function toggle() {
    if(timer!==null){stop();return;}
    if(index===history.frames.length-1)select(0);
    play.innerHTML=icon('pause');play.title='Pause';play.setAttribute('aria-label','Pause');
    timer=setInterval(()=>select(index+1),1000);
  }
  function close() {
    stop();
    if(view) {
      view.dispose();view=null;
      // Keep one reusable context, release the large colour and depth buffers.
      renderer.setSize(1,1,false);
    }
    if(dialog.open)dialog.close();
  }
  function open() {
    if(S.pendingResultEdit||button.disabled||dialog.open||S.isRunning||history.solver!==S.solver||history.frames.length<2)return;
    const max=Math.max(...history.frames.map(f=>f.peak));
    slider.max=String(history.frames.length-1);
    by('replay-max').textContent=digits(max);
    by('replay-gradient').style.background=max?'linear-gradient(90deg,'+[0,64,128,192,256].map(i=>fieldPalette[i].css).join(',')+')':fieldPalette[0].css;
    by('replay-load-label').textContent=S.solver.shellLoads.length>1?'Dominant pressure':'Pressure';
    dialog.showModal();
    try {
      if(!renderer) {
        renderer=new THREE.WebGLRenderer({alpha:true,antialias:true});
        renderer.setPixelRatio(Math.min(2,devicePixelRatio||1));
        renderer.domElement.setAttribute('aria-label','Rotatable displacement field at the selected state');
        by('replay-stage').append(renderer.domElement);
      }
      const direction=S.camera.position.clone().sub(S.controls.target).normalize();
      if(direction.lengthSq()<.5)direction.set(1,.72,1).normalize();
      view=makeView(THREE,renderer,history,max,direction);
      select(history.frames.length-1);play.focus();
    } catch {
      close();
      button.querySelector('span').textContent='Unavailable';
      button.title='Replay could not open a separate 3D view. The live solution is unchanged.';
    }
  }
  button.onclick=open;
  play.onclick=toggle;
  slider.oninput=()=>{stop();select(+slider.value);};
  by('replay-prev').onclick=()=>{stop();select(index-1);};
  by('replay-next').onclick=()=>{stop();select(index+1);};
  by('replay-close').onclick=close;
  by('replay-fit').onclick=()=>view?.fit();
  by('replay-mesh').onchange=()=>view?.show(history.frames[index]);
  dialog.oncancel=e=>{e.preventDefault();close();};
  dialog.onclose=()=>{if(!dialog.open)close();};
  dialog.addEventListener('keydown',e=>{
    e.stopPropagation();
    if(e.ctrlKey||e.metaKey||e.altKey)return;
    if(e.key==='Escape'){e.preventDefault();close();return;}
    if(e.key.toLowerCase()==='f'){e.preventDefault();view?.fit();return;}
    const jump={ArrowRight:index+1,ArrowLeft:index-1,Home:0,End:history.frames.length-1};
    if(Object.hasOwn(jump,e.key)){e.preventDefault();stop();select(jump[e.key]);}
    if(e.key===' '&&e.target===slider){e.preventDefault();if(!e.repeat)toggle();}
  });
  for(const name of ['dragenter','dragover','drop'])dialog.addEventListener(name,e=>{e.preventDefault();e.stopPropagation();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  function update() {
    if(history.solver&&(history.solver!==S.solver||S.tetMesh!==S.solver.mesh))reset();
    const unavailable=S.pendingResultEdit||history.frames.length<2||S.isRunning||S.isMeshing||S.isImporting;
    if(unavailable&&dialog.open)close();
    if(button.hidden!==!!unavailable)button.hidden=button.disabled=!!unavailable;
  }
  function reset() {
    close();history.reset();
    button.disabled=button.hidden=true;
  }
  return {update,reset,open,
    framesForExport(){
      return history.solver===S.solver?history.framesForExport():[];
    },
    begin() {
      reset();
      try {history.begin(S.solver,S.actuatorMeasure?.mesh===S.tetMesh?S.actuatorMeasure.definition:null);}
      catch {reset();}
    },
    capture() {
      try {
        if(history.capture(S.solver,S.measurementRevision ?? 0)) {
          const n=history.frames.length-1;
          button.querySelector('span').textContent=n+(n===1?' point':' points');
          button.title='Inspect the start state and accepted equilibria of this run at actual scale.';
        }
      } catch {reset();}
    }
  };
}
