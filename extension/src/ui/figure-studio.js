// Publication images use their own buffers, camera, scene and graphics context.
// Never resize the workbench, move the real camera or step the solver to export.
import {currentResultStatus} from '../results/result-metadata.js';
import {APP_VERSION} from '../app-info.js';

const round = n => String(+n.toPrecision(5));
const byId = key => document.getElementById(key);

export function loadLabel(loads) {
  if (!loads?.length) return 'No applied pressure';
  const pressures = loads.map(l => l.currentPressure / 1000);
  if (loads.some(l=>!Number.isFinite(l.currentPressure))) throw Error('A surface pressure is unavailable.');
  let min=Infinity, max=-Infinity;
  for (const p of pressures) { min=Math.min(min,p); max=Math.max(max,p); }
  return min===max ? round(max)+' kPa' : round(min)+' to '+round(max)+' kPa · '+loads.length+' surfaces';
}

export function figureUnavailable(S,history) {
  if (S.pendingResultEdit) return 'Restore the previous inputs or run the updated study first.';
  if (history) return 'Return to the live state to export a figure.';
  if (!S.tetMesh || !S.solver || !S.deformedGeom || S.isImporting || S.isMeshing) return 'Build the mesh before exporting a figure.';
  if (S.isRunning || S.solver.staticActive) return 'Wait for a settled load point or pause a dynamic run.';
  if (S.solver._collapseDetected || S.solver.invalidElementCount>0) return 'Resolve the invalid elements before exporting this field.';
  if (S.stackGroup || !S.deformedMesh?.visible) return 'Switch to the single cell to export its computed fields.';
  return '';
}

// View coordinates are metres. Clipping the triangles before measuring their
// extents keeps even an oblique, very thin section in the fitted image.
export function projectedBounds(pos,triangles,matrix,plane=null) {
  const m=matrix.elements;
  let x0=Infinity,y0=Infinity,z0=Infinity,x1=-Infinity,y1=-Infinity,z1=-Infinity;
  function include(x,y,z) {
    const u=m[0]*x+m[4]*y+m[8]*z+m[12];
    const v=m[1]*x+m[5]*y+m[9]*z+m[13];
    const w=m[2]*x+m[6]*y+m[10]*z+m[14];
    x0=Math.min(u,x0);x1=Math.max(u,x1);
    y0=Math.min(v,y0);y1=Math.max(v,y1);
    z0=Math.min(w,z0);z1=Math.max(w,z1);
  }
  const n=plane?.normal;
  const distance = i => n.x*pos[i]+n.y*pos[i+1]+n.z*pos[i+2]+plane.constant;
  for (let i=0;i<triangles.length;i++) {
    const a=3*triangles[i];
    const da=plane ? distance(a) : 1;
    if (da>=0) include(pos[a],pos[a+1],pos[a+2]);
    if (!plane) continue;
    const b=3*triangles[i%3===2?i-2:i+1];
    const db=distance(b);
    if ((da<0)===(db<0)) continue;
    const t=da/(da-db);
    include(pos[a]+t*(pos[b]-pos[a]),pos[a+1]+t*(pos[b+1]-pos[a+1]),pos[a+2]+t*(pos[b+2]-pos[a+2]));
  }
  if (!(x1>x0 && y1>y0 && [x0,y0,z0,x1,y1,z1].every(Number.isFinite))) {
    throw Error('No visible surface. Rotate the model or change the section plane.');
  }
  return {x0,x1,y0,y1,z0,z1,width:x1-x0,height:y1-y0};
}

export function layoutFigure(bounds,width,frame) {
  // Reserve a separate region for annotations. Fit bounds without changing
  // the aspect ratio of the specimen or using a fictitious deformation gain.
  const natural=bounds.height/bounds.width*.91+.32;
  const height=Math.round(width*(frame==='wide'?.625:frame==='square'?1:Math.max(.59,Math.min(1.25,natural))));
  const boxHeight=height-Math.round(width*.30);
  const metresPerPixel=Math.max(bounds.width/(width*.91),bounds.height/(boxHeight*.96));
  const targetMM=width*.19*metresPerPixel*1000;
  const base=10**Math.floor(Math.log10(targetMM));
  const lengthMM=[5,2,1].find(x=>x*base<=targetMM)*base;
  return {width,height,boxHeight,metresPerPixel,lengthMM,scalePixels:lengthMM/(1000*metresPerPixel)};
}

function capture(S,THREE) {
  const solver=S.solver;
  const field=byId('field-colour').value;
  const quantity=document.querySelector('.legend-title').textContent;
  const accepted=currentResultStatus(solver)==='equilibrium';
  const initial=!accepted&&!solver.totalSteps;
  const stress=field==='vm';
  const mesh=S.tetMesh;
  const hex=solver.elementType==='hex';
  const count=hex?mesh.hexes.length/8:mesh.tets.length/4;
  const pos=S.deformedGeom.attributes.position.array.slice();
  const color=S.deformedGeom.attributes.color.array.slice();
  if (!pos.every((x,i)=>Number.isFinite(x)&&x===Math.fround(solver.x[i])) || !color.every(Number.isFinite)) {
    throw Error('The viewport is changing. Wait for it to update and reopen the figure.');
  }
  const index=S.deformedGeom.index.array.slice();
  const cameraRotation=S.camera.quaternion.clone();
  const matrix=new THREE.Matrix4().makeRotationFromQuaternion(cameraRotation.clone().invert());
  const plane=S.renderer.clippingPlanes?.[0]?.clone()??null;
  if (S.sectionActive && !plane) throw Error('The section is changing. Reopen the figure when the clip has settled.');
  const bounds=projectedBounds(pos,index,matrix,plane);
  const status=accepted?'Equilibrium accepted':initial?'Initial state':'Preliminary · step '+solver.totalSteps;
  const label=loadLabel(solver.shellLoads);
  const cut=plane?' · Cut at '+byId('section-offset').textContent:'';
  const stressNote=stress?(initial?' · Stress not evaluated':' · Last force assembly'):'';
  const title=S.conformingCase?.name || S.layers[0]?.name?.replace(/\.stl$/i,'') || 'Actuator';
  const fieldLabel=stress&&initial?'Initial geometry':quantity;
  const min=byId('legend-min').textContent,max=byId('legend-max').textContent;
  const legend=byId('legend-bar');
  const palette=legend.getContext('2d').getImageData(0,0,legend.width,1).data;
  if (![min,max].every(v=>v.trim()&&Number.isFinite(Number(v)))) throw Error('The color limits are unavailable. Choose another field.');
  return {title,status,accepted,meta:label+' · '+count.toLocaleString('en-US')+(hex?' H8':' T4')+cut+stressNote,
    field,fieldLabel,legendAvailable:!(initial&&stress),min,max,palette,plane,bounds,pos,color,index,
    cameraRotation,edges:S.edgeLines?.geometry.index.array.slice(),mesh,solver};
}

function makePainter(THREE,data) {
  const scene=new THREE.Scene();
  const g=new THREE.BufferGeometry();
  g.setIndex(new THREE.BufferAttribute(data.index,1));
  g.setAttribute('position',new THREE.BufferAttribute(data.pos,3));
  g.setAttribute('color',new THREE.BufferAttribute(data.color,3));
  const solid=new THREE.Mesh(g,new THREE.MeshBasicMaterial({
    vertexColors:data.legendAvailable,color:data.legendAvailable?0xffffff:0x577eba,
    side:THREE.DoubleSide,toneMapped:false,polygonOffset:true,polygonOffsetFactor:1,polygonOffsetUnits:1
  }));
  scene.add(solid);
  const gLines=new THREE.BufferGeometry();
  gLines.setAttribute('position',g.attributes.position);
  if (data.edges) gLines.setIndex(new THREE.BufferAttribute(data.edges,1));
  const edges=new THREE.LineSegments(gLines,new THREE.LineBasicMaterial({color:0x11294a,opacity:.47,transparent:true,depthWrite:false}));
  scene.add(edges);
  const camera=new THREE.OrthographicCamera();
  camera.quaternion.copy(data.cameraRotation);
  const renderer=new THREE.WebGLRenderer({alpha:true,antialias:true});
  renderer.setClearColor(0,0);
  renderer.clippingPlanes=data.plane?[data.plane]:[];
  return {
    draw(ctx,layout,wire) {
      const {width,boxHeight,metresPerPixel:scale}=layout;
      const b=data.bounds;
      const depth=Math.max(b.width,b.height,b.z1-b.z0);
      camera.position.set((b.x0+b.x1)/2,(b.y0+b.y1)/2,b.z1+depth).applyQuaternion(camera.quaternion);
      Object.assign(camera,{left:-width*scale/2,right:width*scale/2,top:boxHeight*scale/2,bottom:-boxHeight*scale/2,
        near:depth*.1,far:depth*3});
      camera.updateProjectionMatrix();
      edges.visible=wire&&!!data.edges;
      const gl=renderer.getContext();
      if (gl.isContextLost()) throw Error('Graphics memory unavailable. Reopen the figure at a smaller size.');
      renderer.setSize(width,boxHeight,false);
      if (width!==gl.drawingBufferWidth || boxHeight!==gl.drawingBufferHeight) throw Error('Choose a smaller image for this graphics device.');
      renderer.render(scene,camera);
      if (gl.isContextLost()) throw Error('Rendering failed. Reopen the figure at a smaller size.');
      ctx.drawImage(renderer.domElement,0,Math.round(.128*width));
    },
    dispose() {
      g.dispose();gLines.dispose();solid.material.dispose();edges.material.dispose();
      renderer.dispose();renderer.forceContextLoss();
    }
  };
}

function annotate(ctx,d,layout,options,headerOnly=false) {
  const {width:w,height:h,lengthMM,scalePixels}=layout;
  const dark=options.bg==='navy';
  const ink=dark?'#f3f7ff':'#16243b', secondary=dark?'#c6d4ef':'#394a61';
  const x=.042*w,r=w-x;
  const text=(str,left,top,size,bold=false,align='left',color=ink,maxWidth=w)=>{
    ctx.font=(bold?'600 ':'400 ')+size*w+'px Arial, sans-serif';
    ctx.textAlign=align;ctx.textBaseline='middle';ctx.fillStyle=color;
    let shown=str;
    while(shown.length>1 && ctx.measureText(shown).width>maxWidth)shown=shown.slice(0,-2)+'…';
    ctx.fillText(shown,left,top);
  };
  text(options.title||d.title,x,.048*w,.028,true,'left',ink,w*.56);
  text(d.status,r,.048*w,.019,true,'right',d.accepted?(dark?'#75efc9':'#006750'):secondary,w*.35);
  text(d.meta,x,.087*w,.017,false,'left',secondary,r-x);
  ctx.fillStyle=dark?'#4b5b73':'#c4cfdb';
  ctx.fillRect(x,.116*w,r-x,Math.max(1,w*.001));
  if(headerOnly)return;
  const base=h-.123*w;
  text(d.fieldLabel,x,base,.020,true);
  if (options.legend && d.legendAvailable) {
    const pixels=Math.round(.45*w);
    for(let i=0;i<pixels;i++){
      const p=4*Math.round((d.palette.length/4-1)*i/(pixels-1));
      ctx.fillStyle='rgb('+d.palette[p]+','+d.palette[p+1]+','+d.palette[p+2]+')';
      ctx.fillRect(Math.round(x)+i,base+.024*w,1,.013*w);
    }
    text(d.min,x,base+.063*w,.017);
    text(d.max,x+pixels,base+.063*w,.017,false,'right');
    if (+d.min<0&&+d.max>0)text('0',x+pixels/2,base+.063*w,.017,false,'center');
  }
  if (options.scale) {
    const y=base+.029*w;
    ctx.strokeStyle=ink;ctx.lineWidth=.0025*w;
    ctx.beginPath();ctx.moveTo(r-scalePixels,y-.007*w);ctx.lineTo(r-scalePixels,y+.007*w);
    ctx.moveTo(r-scalePixels,y);ctx.lineTo(r,y);ctx.moveTo(r,y-.007*w);ctx.lineTo(r,y+.007*w);ctx.stroke();
    text(round(lengthMM)+' mm',r-scalePixels/2,base,.017,true,'center');
  }
  text('Orthographic · 1× deformation · Sigma '+APP_VERSION,r,base+.07*w,.015,false,'right',secondary);
}

export function installFigureStudio({S,THREE,announce=()=>{},isReplay=()=>false}) {
  const trigger=byId('btn-figure');
  const dialog=document.createElement('dialog');
  dialog.id='figure-studio';
  dialog.setAttribute('aria-labelledby','figure-heading');
  dialog.innerHTML=`
    <header><div><h2 id="figure-heading">Export figure</h2><p>Current field and viewing direction · orthographic projection</p></div>
      <button type="button" id="figure-close" aria-label="Close figure preview">×</button></header>
    <div class="figure-grid">
      <div class="figure-stage"><canvas id="figure-output" aria-label="Figure preview"></canvas></div>
      <div class="figure-controls">
        <div id="figure-state" role="note"></div>
        <label>Figure title<input id="figure-title" type="text" maxlength="84"></label>
        <label>Image width<select id="figure-width"><option value="1600">1,600 px</option><option value="2400" selected>2,400 px</option><option value="3200">3,200 px</option></select></label>
        <label>Framing<select id="figure-frame"><option value="auto">Fit to model</option><option value="wide">Landscape · 8 ∶ 5</option><option value="square">Square · 1 ∶ 1</option></select></label>
        <label>Background<select id="figure-bg"><option value="white">White</option><option value="transparent">Transparent · dark text</option><option value="navy">Midnight</option></select></label>
        <div class="figure-layers">
          <label><input id="figure-edges" type="checkbox">Cell edges</label>
          <label><input id="figure-legend" type="checkbox" checked>Color legend</label>
          <label><input id="figure-scale" type="checkbox" checked>Scale bar</label>
        </div>
        <p id="figure-note">The figure shows the surface without guides or probes. A section clips the surface without filling the cut.</p>
      </div>
    </div>
    <footer><span id="figure-size" role="status"></span><button type="button" id="figure-download" class="btn btn-primary">Download PNG</button></footer>`;
  document.body.append(dialog);
  const get=k=>byId('figure-'+k);
  const canvas=get('output'),save=get('download'),status=get('size');
  let data=null,painter=null,returnTo=null,busy=false;
  function update(){
    const reason=figureUnavailable(S,isReplay());
    if (trigger.disabled!==!!reason)trigger.disabled=!!reason;
    const title=reason||'Save a labeled, scale-correct PNG of the current field';
    if (trigger.title!==title)trigger.title=title;
    if (dialog.open && (reason || S.solver!==data?.solver || S.tetMesh!==data?.mesh))dialog.close();
  }
  const failed=message=>{
    status.textContent=message;status.classList.add('figure-error');save.disabled=true;
    canvas.hidden=true;
  };
  function render(headerOnly=false){
    if(!dialog.open || !data || !painter || busy)return;
    try {
      const l=layoutFigure(data.bounds,+get('width').value,get('frame').value);
      const options={bg:get('bg').value,title:get('title').value.trim(),legend:get('legend').checked,scale:get('scale').checked};
      // Editing a caption must not redraw a multi-megapixel 3D scene.
      headerOnly=headerOnly && !save.disabled && canvas.width===l.width && canvas.height===l.height;
      if(!headerOnly){canvas.width=l.width;canvas.height=l.height;}
      const ctx=canvas.getContext('2d');
      const fillHeight=headerOnly?Math.round(.122*l.width):l.height;
      if(options.bg!=='transparent'){
        ctx.fillStyle=options.bg==='white'?'#fff':'#111c30';
        ctx.fillRect(0,0,l.width,fillHeight);
      } else if(headerOnly)ctx.clearRect(0,0,l.width,fillHeight);
      if(!headerOnly)painter.draw(ctx,l,get('edges').checked);
      annotate(ctx,data,l,options,headerOnly);
      canvas.hidden=false;
      canvas.setAttribute('aria-label', [options.title||data.title,data.fieldLabel,data.status,data.meta].join(' · '));
      status.classList.remove('figure-error');
      status.textContent=l.width+' × '+l.height+' px · '+data.fieldLabel;
      save.disabled=false;
    }catch(error){failed(error.message);}
  }
  function open(){
    const reason=figureUnavailable(S,isReplay());
    if(reason){announce(reason);return;}
    if(dialog.open)return;
    returnTo=document.activeElement===byId('command-trigger')?document.activeElement:byId('more-actions')?.querySelector('summary');
    if(byId('more-actions'))byId('more-actions').open=false;
    try {
      data=capture(S,THREE);
      painter=makePainter(THREE,data);
      get('title').value=data.title;
      const state=get('state');
      const notes=data.solver.materialStability?.warnings||[];
      state.dataset.level=data.accepted&&!notes.length?'accepted':data.accepted?'review':'provisional';
      const headline=document.createElement('strong');
      headline.textContent=data.status;
      const detail=document.createElement('span');
      detail.textContent=data.meta;
      state.replaceChildren(headline,detail);
      if(data.accepted&&notes.length){
        const disclosure=document.createElement('details');
        const title=document.createElement('summary');
        title.textContent=notes.length+' material '+(notes.length===1?'warning':'warnings');
        disclosure.append(title);
        for(const note of notes){
          const p=document.createElement('p');p.textContent=note;disclosure.append(p);
        }
        state.append(disclosure);
      }
      // A constant field has no outline cues of its own.
      get('edges').checked=!!data.edges && (S.showEdges || !data.legendAvailable || data.min===data.max);
      get('edges').disabled=!data.edges;
      get('legend').disabled=!data.legendAvailable;
      get('legend').parentElement.hidden=!data.legendAvailable;
      dialog.showModal();
      get('close').focus({preventScroll:true});render();
    }catch(error){
      release();announce('Figure unavailable. '+error.message);
    }
  }
  function endEncoding(){
    busy=false;dialog.removeAttribute('aria-busy');
    for(const el of dialog.querySelectorAll('[data-encoding]')){
      el.disabled=false;delete el.dataset.encoding;
    }
  }
  function release(){
    endEncoding();
    painter?.dispose();painter=data=null;canvas.width=canvas.height=1;
    returnTo?.focus({preventScroll:true});
  }
  trigger.addEventListener('click',open);
  dialog.addEventListener('change',e=>{if(e.target!==get('title'))render();});
  get('title').addEventListener('input',()=>render(true));
  get('close').onclick=()=>dialog.close();
  dialog.addEventListener('keydown',event=>{
    event.stopPropagation();
    if(event.key==='Escape'){event.preventDefault();dialog.close();}
  });
  dialog.addEventListener('close',release);
  save.onclick=()=>{
    if(save.disabled||busy||!data)return;
    const ref=data;
    const base=(get('title').value.trim()||data.title).replace(/[^a-zA-Z0-9_-]+/g,'-').slice(0,70);
    const filename='Sigma-'+base+'-'+data.field+'-'+(data.accepted?'equilibrium':'step-'+data.solver.totalSteps)+'.png';
    busy=true;save.disabled=true;status.textContent='Preparing PNG…';
    dialog.setAttribute('aria-busy','true');
    for(const el of dialog.querySelectorAll('.figure-controls input,.figure-controls select')) {
      if(!el.disabled){el.dataset.encoding='true';el.disabled=true;}
    }
    canvas.toBlob(blob=>{
      if(ref!==data)return;
      endEncoding();
      if(!blob){failed('PNG encoding failed. Select a smaller width.');return;}
      const a=document.createElement('a');
      const url=URL.createObjectURL(blob);
      a.href=url;a.download=filename;a.click();
      setTimeout(()=>URL.revokeObjectURL(url),30000);
      dialog.close();announce('Figure exported as '+filename);
    },'image/png');
  };
  update();
  return {open,update};
}
