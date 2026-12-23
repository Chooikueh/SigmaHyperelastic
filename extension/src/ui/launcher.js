import {tests,testForPreview} from '../cases/test-models.js';
// Archived fields use the same displacement scale within each test.
// The cards render the undeformed meshes. No synthetic animation frames.
import {fieldPalette} from './workbench.js';
const id=key=>document.getElementById(key);

function preview(THREE) {
  const frame=id('live-sample'), slider=id('sample-load');
  let renderer;
  const scene=new THREE.Scene(), camera=new THREE.OrthographicCamera(-1,1,1,-1,1,500);
  const group=new THREE.Group();
  camera.position.z=180;
  scene.add(group,new THREE.HemisphereLight(0xffffff,0xb1c0e0,1.55));
  const light=new THREE.DirectionalLight(0xffffff,2.1);
  light.position.set(2,3,4);
  scene.add(light);
  const cache={}, selector=id('sample-model');
  const datasets={};
  let pitch=0,yaw=0,drag=null,dirty=false;
  const palettes={bellows:[0x63d8cc,0x195a6c],bending:[0x9bbbe8,0x264184]};
  function model(data,name,field){
    const geom=new THREE.BufferGeometry();
    const positions=new THREE.Float32BufferAttribute(data.xyz,3);
    geom.setAttribute('position',positions);
    geom.setIndex(data.triangles);
    geom.computeVertexNormals();
    const centre=new THREE.Box3().setFromBufferAttribute(positions).getCenter(new THREE.Vector3());
    const object=new THREE.Group();
    const [base,wire]=palettes[name];
    const mat=field?new THREE.MeshBasicMaterial({vertexColors:true,side:THREE.DoubleSide}):
      new THREE.MeshStandardMaterial({color:base,roughness:.88,metalness:.05,side:THREE.DoubleSide,flatShading:true});
    mat.polygonOffset=true;mat.polygonOffsetUnits=1;mat.polygonOffsetFactor=1;
    // Draw the inset separately on the bending card. Field colours on the
    // interactive preview always represent displacement, for both materials.
    let surface=mat;
    if(!field&&data.triangleMaterial){
      const parts=[[],[]];
      data.triangleMaterial.forEach((layer,i)=>parts[layer].push(...data.triangles.slice(i*3,i*3+3)));
      geom.setIndex(parts[0].concat(parts[1]));
      geom.addGroup(0,parts[0].length,0);
      geom.addGroup(parts[0].length,parts[1].length,1);
      const blue=mat.clone();blue.color.setHex(0x1762cd);
      surface=[mat,blue];
    }
    const face=new THREE.Mesh(geom,surface);
    const lines=new THREE.BufferGeometry();
    lines.setAttribute('position',positions);lines.setIndex(data.edges);
    const edge=new THREE.LineSegments(lines,new THREE.LineBasicMaterial({color:field?0x102555:wire,
      opacity:field ? .135 : .18,transparent:true}));
    face.position.copy(centre).negate();edge.position.copy(face.position);object.add(face,edge);
    // Share a single projected frame across the sweep. Recentring on
    // each result would hide the true extension relative to the base.
    const bounds = field ? data.frames.map(f=>f.xyz) : [data.xyz];
    return {object,geom,positions,face,bounds};
  }
  function render({object,face,bounds},canvas,margin=1.08) {
    const width=canvas.clientWidth,height=canvas.clientHeight;
    if(!width||!height)return;
    canvas.style.objectFit='fill';
    renderer??=new THREE.WebGLRenderer({antialias:true,alpha:true});
    group.clear();group.add(object);
    object.updateMatrixWorld(true);
    const box=new THREE.Box3(),p=new THREE.Vector3();
    for(const xyz of bounds){
      for(let i=0;i<xyz.length;i+=3)box.expandByPoint(p.fromArray(xyz,i).applyMatrix4(face.matrixWorld));
    }
    const c=box.getCenter(new THREE.Vector3()),dim=box.getSize(new THREE.Vector3());
    const ry=Math.max(dim.y,dim.x*height/width)*margin*.5,rx=ry*width/height;
    Object.assign(camera,{left:c.x-rx,right:c.x+rx,bottom:c.y-ry,top:c.y+ry});
    camera.updateProjectionMatrix();
    // The shared WebGL renderer only draws on a change. The thumbnail
    // canvases do not open independent GPU contexts or animation loops.
    const ratio=Math.min(2.5,Math.max(1.6,devicePixelRatio));
    canvas.width=Math.round(width*ratio);canvas.height=Math.round(height*ratio);
    renderer.setSize(canvas.width,canvas.height,false);
    renderer.render(scene,camera);
    canvas.getContext('2d').drawImage(renderer.domElement,0,0);
  }
  function orient() {
    if(!cache.live||dirty)return;
    dirty=true;
    requestAnimationFrame(()=>{
      dirty=false;
      if(cache.kind==='bending')cache.live.object.rotation.set(pitch+.16,yaw-.21,0,'ZXY');
      else cache.live.object.rotation.set(.22+pitch,-.24+yaw,0,'ZXY');
      render(cache.live,frame,1.08);
    });
  }
  function loadFrame(){
    const {frames,max}=cache;
    const state=frames[+slider.value-1];
    const {geom,positions}=cache.live;
    positions.array.set(state.xyz);positions.needsUpdate=true;
    geom.boundingSphere=null;
    const colors=new Float32Array(state.u.length*3);
    state.u.forEach((u,i)=>colors.set(fieldPalette[Math.min(256,Math.round(u*256/max))].linear,3*i));
    geom.setAttribute('color',new THREE.BufferAttribute(colors,3));
    id('sample-kpa').textContent=state.pressure+' kPa';
    const bend=cache.kind==='bending';
    id('sample-stroke').textContent=bend?state.angle.toFixed(2)+'°':state.stroke.toFixed(3)+' mm';
    const run=bend?'Run '+state.run+' · '+state.mountDeg+'° mount':'Cast '+Number(state.specimen.slice(-2))+' · Run '+state.run;
    id('test-lift').textContent=bend?state.measured.toFixed(2)+'°':state.measured.toFixed(3)+' mm';
    id('sample-labels').firstElementChild.textContent=run;
    id('sample-labels').lastElementChild.textContent=slider.value+' / '+frames.length;
    slider.setAttribute('aria-valuetext',run+', '+state.pressure+' kPa, predicted '+id('sample-stroke').textContent+', measured '+id('test-lift').textContent);
    slider.style.setProperty('--completion',((+slider.value-1)/(frames.length-1))*100+'%');
    orient();
  }
  slider.addEventListener('input',()=>{if(cache.live)loadFrame();});
  const reset=()=>{pitch=yaw=0;orient();};
  id('sample-reset').onclick=frame.ondblclick=reset;
  frame.onpointerdown=e=>{
    if(e.button!==0||!cache.live)return;
    drag={x:e.clientX,y:e.clientY,yaw,pitch};
    frame.setPointerCapture(e.pointerId);
  };
  frame.onpointermove=e=>{
    if(!drag)return;
    yaw=drag.yaw+.009*(e.clientX-drag.x);pitch=drag.pitch+.009*(e.clientY-drag.y);orient();
  };
  frame.onlostpointercapture=()=>{drag=null};
  frame.onkeydown=e=>{
    const code=e.key;
    if(!['Home','ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(code))return;
    e.preventDefault();
    if(code==='Home')reset();
    else if(code==='ArrowLeft'||code==='ArrowRight')yaw+=code==='ArrowLeft'?-.21:.21;
    else pitch+=code==='ArrowUp'?-.21:.21;
    orient();
  };
  // WebGL readbacks are synchronous on some devices. Paint at most one
  // example tile per frame, prioritise the interactive field, and skip
  // queued tiles after a study opens. Resizing back schedules them again.
  const pendingTiles=new Set();
  let tileFrame=0;
  function paintTile(){
    tileFrame=0;
    if(!document.body.classList.contains('launch-view')){pendingTiles.clear();return;}
    if(!dirty){
      const tile=pendingTiles.values().next().value;
      if(tile){
        pendingTiles.delete(tile);
        if(cache[tile.id])render(cache[tile.id],tile,1.15);
      }
    }
    if(pendingTiles.size)tileFrame=requestAnimationFrame(paintTile);
  }
  const observer=new ResizeObserver(items=>{
    for(const {target} of items){
      if(target===frame){orient();continue;}
      if(cache[target.id]&&target.clientWidth>0){
        pendingTiles.add(target);
        if(!tileFrame)tileFrame=requestAnimationFrame(paintTile);
      }
    }
  });
  observer.observe(frame);
  function showDemo(){
    const kind=selector.value, data=datasets[kind], bend=kind==='bending';
    slider.disabled=!data;
    if(!data){
      frame.style.visibility="hidden";
      id('sample-kpa').textContent=id('sample-stroke').textContent='—';
      id('test-measure').hidden=id('test-protocol').hidden=true;
      id('sample-labels').replaceChildren();
      return;
    }
    pitch=yaw=0;
    frame.style.visibility="visible";
    cache.kind=kind;
    cache.frames=data.frames;
    cache.max=Math.max(...data.frames.map(f=>f.max));
    cache.live=cache['live-'+kind]??=model(data,kind,true);
    frame.setAttribute('aria-label',(bend?'Bending':'Linear')+' actuator test at actual scale. Drag or use arrow keys to rotate. Home resets the view.');
    document.querySelector('.preview-units').textContent=bend?'Predicted added bend':'Predicted lift';
    id('test-measure').querySelector('span').textContent=bend?'Measured added bend':'Measured lift';
    id('test-measure').hidden=id('test-protocol').hidden=false;
    id('test-protocol').textContent=(bend?'Fig. 8 · Grid 120':'Fig. 7 · Grid 80')+' · gravity on';
    id('sample-max').textContent=cache.max.toFixed(3);
    id('sample-labels').replaceChildren(document.createElement('span'),document.createElement('span'));
    slider.setAttribute('aria-label','Test run in order of peak gauge pressure');
    slider.max=String(data.frames.length);
    slider.value=bend?'1':slider.max;
    loadFrame();
  }
  selector.onchange=showDemo;
  for(const {key:name} of Object.values(tests)) {
    fetch('demos/preview/'+name+'.json').then(r=>{
      if(!r.ok)throw Error('Preview unavailable');
      return r.json();
    }).then(data=>{
      const tile=id('sample-'+name);
      const obj=model(data,name,false);
      obj.object.rotation.set(...({bellows:[.22,-.32,0],bending:[-.48,.36,.12]})[name],'ZXY');
      cache[tile.id]=obj;
      observer.observe(tile);
      if(data.frames.length){
        datasets[name]=data;
        if(name===selector.value)showDemo();
      }
    }).catch(()=>{if(name===selector.value)id('bellows-view').parentElement.classList.add('no-sample');});
  }
}

export function installLauncher({S,THREE,showStep,resize,fit}){
  const body=document.body;
  let blank=false,previous=false,wasLaunch=null;
  const manage=()=>{
    const loaded=!!S.layers.length;
    if(loaded)blank=false;
    const launch=!blank&&!loaded;
    if(launch===wasLaunch&&loaded===previous)return;
    wasLaunch=launch;
    body.classList.toggle('launch-view',launch);
    body.classList.toggle('has-model',loaded);
    for(const el of document.querySelectorAll('.viewport-overlay,#viewport-canvas,.viewport-help'))el.inert=!loaded;
    if(loaded!==previous){
      previous=loaded;
      resize();
      if(loaded)requestAnimationFrame(()=>{if(S.layers.length){resize();fit();}});
      else id('empty-state').scrollTop=0;
    }
  };
  S.syncLauncher=manage;manage();
  id('new-study-setup').onclick=()=>{
    blank=true;manage();showStep('cell');
    if(matchMedia('(max-width:1100px)').matches&&!body.classList.contains('setup-open'))id('btn-toggle-setup').click();
    id('btn-import-model').focus();
  };
  document.querySelector('.brand').onclick=()=>{
    if(S.isMeshing||S.isImporting)return;
    if(S.layers.length)id('btn-clear').click();
    if(S.layers.length)return;
    blank=false;
    if(body.classList.contains('focus-mode'))id('btn-focus').click();
    body.classList.remove('setup-open','results-open');
    for(const k of ['setup','results'])id('btn-toggle-'+k).setAttribute('aria-expanded','false');
    manage();id('empty-state').scrollTop=0;
  };
  id('launch-help').onclick=()=>id('btn-help').click();
  const chooseGuide=()=>{
    const bend=id('sample-model').value==='bending';
    id('demo-select').value=testForPreview(id('sample-model').value);
    id('guide-promise').textContent=bend?
      'Explore five chambers with a flush Mold Star 30 insert. The guide uses grid 80 at the first peak of 7.651 kPa with gravity off.':
      'Explore the 40 × 20 mm Ecoflex 00-30 bellows at 1–4 kPa. The guide uses grid 50 with gravity off.';
    id('launch-tour').title=bend?'Guide to the bending actuator test':'Guide to the linear actuator test';
    id('launch-tour').setAttribute('aria-label','Start guided study for the '+(bend?'bending':'linear')+' actuator test');
  };
  id('sample-model').addEventListener('change',chooseGuide);
  chooseGuide();
  try{preview(THREE);}catch{ id('bellows-view').parentElement.classList.add('no-sample'); }
}
