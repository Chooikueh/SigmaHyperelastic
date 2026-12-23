// Material-node measurements for the current desktop. Editing an anchor changes
// its measurement definition, never the displacement field or recorded history.
import {nodeDisplacement, maximumNodalDisplacement, measureDistance, measureCurvature} from '../results/measurement-probes.js';

const IDS = ['A','B','C','U','D1','D2'];
const COLORS = {A:0xed6a26,B:0xdca10a,C:0x7954c7,U:0x007e77,Umax:0x007e77,D1:0x2576c5,D2:0x2576c5};
const coordinates = value => Array.isArray(value) ? value.map(v=>(v*1000).toFixed(3)).join(', ') : 'Unavailable';
const format = (value, factor=1, digits=3) => value===Infinity?'∞':Number.isFinite(value)?(value*factor).toFixed(digits):'—';
const trackerIds = trackers => trackers ? [trackers.base,trackers.mid,trackers.tip] : [];
let identityCount=0;
const meshIdentities=new WeakMap();

export function installMeasurementProbes({THREE,state:S,pause=()=>{},onChange=()=>{}}) {
  const doc=S.renderer?.domElement?.ownerDocument || document;
  const canvas=S.renderer?.domElement;
  if(!canvas)throw new Error('Measurement probes require an initialized renderer.');
  const viewport=doc.getElementById('viewport-canvas') || canvas.parentElement;
  let host=doc.getElementById('measurement-probes');
  if(!host){host=doc.createElement('section');host.id='measurement-probes';const metrics=doc.querySelector('.result-metrics');if(metrics)metrics.after(host);else doc.getElementById('results-panel')?.append(host);}
  host.classList.add('measurement-probes');
  host.innerHTML=`<div class="probe-heading"><h3>Measurement probes</h3><label><input type="checkbox" id="probe-visible" checked> Show</label></div>
    <p class="probe-instruction" id="probe-status" role="status">Build a mesh to see the measurement points.</p>
    <div class="probe-anchor-buttons" aria-label="Choose a curvature point to move"><button type="button" data-probe="A">A</button><button type="button" data-probe="B">B</button><button type="button" data-probe="C">C</button><button type="button" id="probe-auto" title="Restore the automatically chosen curvature nodes">Auto</button></div>
    <div class="probe-value"><span>3-point curvature κ</span><b id="probe-curvature-value">— 1/m</b></div><div class="probe-value"><span>Fitted radius R</span><b id="probe-radius-value">— mm</b></div>
    <p id="probe-curvature-note" class="probe-note"></p>
    <div class="probe-tools"><button type="button" data-probe="U">Place U probe</button><button type="button" id="probe-max">Follow Umax</button></div>
    <div class="probe-value"><span id="probe-u-label">Umax · all nodes</span><b id="probe-displacement-value">— mm</b></div><p id="probe-u-components" class="probe-note"></p>
    <div class="probe-tools"><button type="button" id="probe-distance">Measure distance</button><button type="button" id="probe-cancel" hidden>Cancel picking</button></div>
    <div id="probe-distance-readout" hidden><div class="probe-value"><span>Distance D1–D2</span><b id="probe-distance-value">— mm</b></div><p id="probe-distance-change" class="probe-note"></p><div class="probe-anchor-buttons"><button type="button" data-probe="D1">Move D1</button><button type="button" data-probe="D2">Move D2</button></div></div>
    <details class="probe-details"><summary>Coordinates &amp; method</summary><p>Node IDs are zero-based. Coordinates below use mm. Anchors follow the same material nodes as the mesh deforms.</p><div id="probe-coordinate-list"></div><p>Click a visible surface to snap to the nearest node of its hit triangle. Markers show through the model. Moving a point pauses the run and starts a new measurement revision; earlier plot points keep their original definition.</p><p>The global maximum scans every mesh node. A custom U probe reports its selected node only. The unsigned three-point curvature is not a local or maximum-curvature field and does not establish a constant bend radius across the actuator.</p><p id="probe-revision"></p></details>`;
  const editDetails=doc.createElement('details');editDetails.className='probe-edit-details';editDetails.innerHTML='<summary>Edit measurement points</summary>';
  const editTargets=[host.querySelector('.probe-anchor-buttons'),...host.querySelectorAll('.probe-tools'),host.querySelector('#probe-distance-readout .probe-anchor-buttons'),host.querySelector('#probe-u-components')];
  for(const element of editTargets)if(element)editDetails.append(element);
  host.insertBefore(editDetails,host.querySelector('.probe-details'));
  const globalMaximum=doc.createElement('div');globalMaximum.className='probe-value';globalMaximum.id='probe-global-max-row';globalMaximum.hidden=true;globalMaximum.innerHTML='<span>Umax · all nodes</span><b id="probe-global-max-value">— mm</b>';host.querySelector('#probe-u-label').parentElement.before(globalMaximum);
  const overlay=doc.createElement('div');overlay.className='measurement-probe-overlay';overlay.setAttribute('aria-label','Measurement point labels');viewport.append(overlay);
  const labels=new Map(), markers=new Map();
  let mesh=null,solver=null,meshId=null,revision=Number(S.measurementRevision)||0,autoIds=[],lastTrackerKey='',uId=null,distanceIds=[],customCurvature=false,customU=false;
  let group=null,line=null,arcLine=null,displacementLine=null,visible=true,mode=null,picks=[],drag=null,pointer=null,controlsWasEnabled=null,disposed=false;
  let cacheKey='',cached=null,lastDOMKey='',sphereGeometry=null;
  const raycaster=new THREE.Raycaster(),ndc=new THREE.Vector2(),vector=new THREE.Vector3();
  const el=id=>doc.getElementById(id);
  const put=(id,text)=>{const element=el(id);if(element&&element.textContent!==text)element.textContent=text;};
  const validNode=id=>mesh&&Number.isInteger(id)&&id>=0&&id<mesh.nodes.length/3;
  const pauseEditing=()=>{if(S.isRunning)pause();};
  const markRevision=()=>{revision++;S.measurementRevision=revision;cacheKey='';};
  const note=text=>put('probe-status',text);
  let blockedBySection=false;
  // A renderer clipping plane does not clip the raycaster. Suspend picking
  // and hide markers until the whole mesh is visible again.
  function sectionBlocksPicking(){
    const blocked=!!S.sectionActive;
    if(blocked){
      if(mode||drag)stopPicking(false);
      if(group)group.visible=false;
      overlay.hidden=true;
      note('Turn off Section to edit probes.');
    } else if(blockedBySection){
      note(mesh?'Choose a point to edit or drag its label.':'Build a mesh to see the measurement points.');
    }
    blockedBySection=blocked;
    return blocked;
  }
  function identity(value){if(!meshIdentities.has(value))meshIdentities.set(value,`mesh-${Date.now().toString(36)}-${++identityCount}`);return meshIdentities.get(value);}
  function removeScene(){if(group){group.parent?.remove(group);for(const object of group.children){object.geometry?.dispose();if(Array.isArray(object.material))object.material.forEach(m=>m.dispose());else object.material?.dispose();}}group=null;line=null;arcLine=null;displacementLine=null;sphereGeometry=null;markers.clear();labels.forEach(label=>label.remove());labels.clear();}
  function ensureScene(){if(group?.parent===S.scene)return;removeScene();if(!S.scene||!mesh)return;group=new THREE.Group();group.name='Sigma measurement probes';group.userData.measurementProbes=true;S.scene.add(group);sphereGeometry=new THREE.SphereGeometry(1,12,8);line=new THREE.LineSegments(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:0x775d43,transparent:true,opacity:.7,depthTest:false,depthWrite:false}));line.geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(18),3));line.renderOrder=1000;group.add(line);arcLine=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:COLORS.C,transparent:true,opacity:.85,depthTest:false,depthWrite:false}));arcLine.geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(65*3),3));arcLine.renderOrder=1000;group.add(arcLine);displacementLine=new THREE.Line(new THREE.BufferGeometry(),new THREE.LineBasicMaterial({color:COLORS.U,depthTest:false,depthWrite:false}));displacementLine.geometry.setAttribute('position',new THREE.BufferAttribute(new Float32Array(6),3));displacementLine.renderOrder=1000;group.add(displacementLine);}
  function syncMesh(){
    if(S.tetMesh!==mesh){stopPicking();removeScene();mesh=S.tetMesh;solver=S.solver;meshId=mesh?identity(mesh):null;S.measurementMeshId=meshId;autoIds=trackerIds(S.rocTrackers);lastTrackerKey=autoIds.join(',');uId=null;distanceIds=[];customCurvature=false;customU=false;markRevision();cached=null;lastDOMKey='';note(mesh?'Drag an A, B or C label, or select a point below and click the surface.':'Build a mesh to see the measurement points.');}
    const currentIds=trackerIds(S.rocTrackers),key=currentIds.join(',');
    if(key!==lastTrackerKey){autoIds=currentIds.slice();lastTrackerKey=key;customCurvature=false;markRevision();}
    solver=S.solver;
  }
  function refresh(force=false){
    syncMesh();const step=solver?.totalSteps??0;
    const key=[meshId,step,solver?.acceptedPlateauIndex,solver?._scheduleIdx,solver?.time,solver?.simTime,solver?._collapseDetected,revision,lastTrackerKey,customU?uId:'max',distanceIds.join(',')].join('|');
    if(!force&&cached&&cacheKey===key&&cached._solver===solver&&cached._static===solver?.staticSolve)return cached.value;
    if(!mesh){const value={schemaVersion:1,meshId:null,revision,solverStep:0,units:{length:'m',curvature:'1/m',angle:'rad'},selection:{curvature:'automatic',displacement:'maximum',nodeIds:{}},curvature:null,displacement:null,maximumDisplacement:null,distance:null};cached={_solver:solver,_static:solver?.staticSolve,value};cacheKey=key;S.measurementProbes=value;return value;}
    const X0=mesh.nodes,x=solver?.x||X0,options={meshId};
    const maximum=maximumNodalDisplacement(X0,x,options);
    if(!customU)uId=maximum.valid?maximum.nodeId:null;
    const ids=trackerIds(S.rocTrackers),curvature=ids.length===3?measureCurvature(X0,x,ids,options):null;
    const displacement=validNode(uId)?nodeDisplacement(X0,x,uId,options):null;
    const distance=distanceIds.length===2?measureDistance(X0,x,distanceIds,options):null;
    const value={schemaVersion:1,meshId,revision,solverStep:step,units:{length:'m',curvature:'1/m',angle:'rad'},selection:{curvature:customCurvature?'custom':'automatic',displacement:customU?'custom':'maximum',nodeIds:{A:ids[0]??null,B:ids[1]??null,C:ids[2]??null,U:uId,D1:distanceIds[0]??null,D2:distanceIds[1]??null}},curvature,displacement,maximumDisplacement:maximum,distance};
    cached={_solver:solver,_static:solver?.staticSolve,value};cacheKey=key;S.measurementProbes=value;return value;
  }
  function emit(type){const value=refresh();onChange({type,revision,meshId,snapshot:value});lastDOMKey='';update();}
  function snapshot(force=false){return refresh(force);}
  function commitCurvature(ids){const result=measureCurvature(mesh.nodes,solver?.x||mesh.nodes,ids,{meshId});if(!result.valid){note(result.reason||'Choose three distinct nodes.');return false;}S.rocTrackers={...(S.rocTrackers||{}),base:ids[0],mid:ids[1],tip:ids[2],selection:'custom'};lastTrackerKey=ids.join(',');customCurvature=true;markRevision();return true;}
  function setAnchor(label,id){syncMesh();if(sectionBlocksPicking())return false;if(!validNode(id)||!IDS.includes(label)){note('That node is not part of the current mesh.');return false;}pauseEditing();let changed=false;
    if(['A','B','C'].includes(label)){const ids=trackerIds(S.rocTrackers);if(ids.length!==3){note('Choose all three curvature points first.');return false;}ids[['A','B','C'].indexOf(label)]=id;changed=commitCurvature(ids);}
    else if(label==='U'){uId=id;customU=true;markRevision();changed=true;}
    else {const index=label==='D1'?0:1;const ids=distanceIds.slice();ids[index]=id;if(ids.length===2&&ids.every(validNode)){const measured=measureDistance(mesh.nodes,solver?.x||mesh.nodes,ids,{meshId});if(!measured.valid){note(measured.reason||'Choose two distinct distance nodes.');return false;}}distanceIds=ids;markRevision();changed=true;}
    if(changed){stopPicking(false);note(`${label} anchored to node ${id}. Resume when ready.`);emit('anchor');}return changed;
  }
  function restoreControls(){if(controlsWasEnabled!==null&&S.controls)S.controls.enabled=controlsWasEnabled;controlsWasEnabled=null;}
  function stopPicking(announce=true){const wasActive=!!mode||!!drag;mode=null;picks=[];drag=null;pointer=null;restoreControls();canvas.style.cursor='';el('probe-cancel').hidden=true;if(wasActive)editDetails.open=false;host.querySelectorAll('[data-probe]').forEach(button=>button.classList.remove('active'));doc.querySelectorAll('.vp-tool[data-tool]').forEach(button=>button.classList.remove('active'));if(announce&&wasActive)note('Picking cancelled. Existing anchors are unchanged.');}
  function begin(next){syncMesh();if(sectionBlocksPicking())return false;if(!mesh||!S.deformedMesh){note('Build a mesh before placing measurement points.');return false;}if(!S.deformedMesh.visible){note('Return to the single cell to place measurement probes.');return false;}pauseEditing();stopPicking(false);mode=next==='displacement'?'U':next;if(!['curvature','distance',...IDS].includes(mode))return false;setVisible(true);editDetails.open=true;picks=[];canvas.style.cursor='crosshair';el('probe-cancel').hidden=false;host.querySelectorAll('[data-probe]').forEach(button=>button.classList.toggle('active',button.dataset.probe===mode));doc.querySelectorAll('.vp-tool[data-tool]').forEach(button=>button.classList.toggle('active',button.dataset.tool===mode));note(mode==='curvature'?'Choose A: click the surface. Drag elsewhere to orbit.':mode==='distance'?'Choose D1: click the surface. Drag elsewhere to orbit.':`Choose ${mode}: click the surface, or press Escape to cancel.`);return true;}
  function resetToMaximum(){syncMesh();if(sectionBlocksPicking())return false;if(!mesh)return false;pauseEditing();stopPicking(false);customU=false;markRevision();note('U follows the global maximum over all mesh nodes.');emit('maximum');return true;}
  function resetAutomatic(){syncMesh();if(sectionBlocksPicking())return false;if(autoIds.length!==3||!autoIds.every(validNode)){note('Automatic curvature nodes are unavailable for this mesh.');return false;}pauseEditing();S.rocTrackers={...(S.rocTrackers||{}),base:autoIds[0],mid:autoIds[1],tip:autoIds[2],selection:'automatic'};lastTrackerKey=autoIds.join(',');customCurvature=false;stopPicking(false);markRevision();note('Automatic curvature nodes restored.');emit('automatic');return true;}
  function setVisible(value){visible=!!value;el('probe-visible').checked=visible;const show=visible&&!S.sectionActive&&S.deformedMesh?.visible!==false;overlay.hidden=!show;if(group)group.visible=show;}
  function surfaceNode(clientX,clientY){if(S.sectionActive||!mesh||!S.deformedMesh?.visible)return null;const rect=canvas.getBoundingClientRect();if(clientX<rect.left||clientX>rect.right||clientY<rect.top||clientY>rect.bottom)return null;ndc.set((clientX-rect.left)/rect.width*2-1,-(clientY-rect.top)/rect.height*2+1);S.camera.updateMatrixWorld();S.deformedMesh.updateMatrixWorld();raycaster.setFromCamera(ndc,S.camera);const hit=raycaster.intersectObject(S.deformedMesh,false)[0];if(!hit?.face)return null;const local=S.deformedMesh.worldToLocal(hit.point.clone()),x=solver?.x||mesh.nodes;let nearest=null,best=Infinity;for(const id of [hit.face.a,hit.face.b,hit.face.c]){if(!validNode(id))continue;const d=(x[id*3]-local.x)**2+(x[id*3+1]-local.y)**2+(x[id*3+2]-local.z)**2;if(d<best){best=d;nearest=id;}}return nearest;}
  function acceptPick(id){if(id===null){note('No surface hit. Click the actuator surface, or press Escape to cancel.');return;}if(IDS.includes(mode)){setAnchor(mode,id);return;}if(picks.includes(id)){note('Choose a different node for the next point.');return;}picks.push(id);const needed=mode==='curvature'?3:2;if(picks.length<needed){note(`Choose ${mode==='curvature'?['A','B','C'][picks.length]:['D1','D2'][picks.length]}: click the surface. Escape keeps the existing measurement.`);return;}const type=mode;if(type==='curvature'){if(!commitCurvature(picks)){picks.pop();return;}}else{const distance=measureDistance(mesh.nodes,solver?.x||mesh.nodes,picks,{meshId});if(!distance.valid){note(distance.reason||'Choose distinct distance nodes.');picks.pop();return;}distanceIds=picks.slice();markRevision();}stopPicking(false);note(`${type==='curvature'?'A, B and C':'D1 and D2'} anchored to the selected material nodes.`);emit(type);}
  function onCanvasDown(event){if(!mode||event.button!==0)return;pointer={id:event.pointerId,x:event.clientX,y:event.clientY,moved:false};}
  function onCanvasMove(event){if(pointer&&pointer.id===event.pointerId&&Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)>5)pointer.moved=true;}
  function onCanvasUp(event){if(!pointer||pointer.id!==event.pointerId)return;const was=pointer;pointer=null;if(!was.moved&&Math.hypot(event.clientX-was.x,event.clientY-was.y)<=5&&mode)acceptPick(surfaceNode(event.clientX,event.clientY));}
  function startDrag(label,event){if(event.button!==0)return;event.preventDefault();event.stopPropagation();syncMesh();if(sectionBlocksPicking())return;pauseEditing();stopPicking(false);editDetails.open=true;controlsWasEnabled=S.controls?.enabled??null;if(S.controls)S.controls.enabled=false;drag={label,id:event.pointerId,x:event.clientX,y:event.clientY,moved:false,nodeId:null};canvas.style.cursor='crosshair';el('probe-cancel').hidden=false;note(`Move ${label} over the surface, then release. Escape cancels.`);event.currentTarget.setPointerCapture?.(event.pointerId);}
  function moveDrag(event){
    if(!drag||event.pointerId!==drag.id||sectionBlocksPicking())return;
    event.preventDefault();event.stopPropagation();
    if(Math.hypot(event.clientX-drag.x,event.clientY-drag.y)>3)drag.moved=true;
    if(!drag.moved)return;
    drag.nodeId=surfaceNode(event.clientX,event.clientY);
    note(drag.nodeId===null ? 'Off the surface. Release to keep the previous anchor.'
      : `Release to anchor ${drag.label} at node ${drag.nodeId}.`);
  }
  function finishDrag(event){
    if(!drag||event.pointerId!==drag.id||sectionBlocksPicking())return;
    event.preventDefault();event.stopPropagation();
    const value=drag;
    stopPicking(false);
    if(!value.moved&&Math.hypot(event.clientX-value.x,event.clientY-value.y)<=3){
      begin(value.label);return;
    }
    // The last pointermove may have hit a triangle even when the drop was
    // outside the part. Always re-pick at the actual release location.
    const nodeId=surfaceNode(event.clientX,event.clientY);
    if(nodeId!==null && setAnchor(value.label,nodeId))return;
    if(nodeId===null)note('No surface selected. The previous anchor is unchanged.');
    // Discard the preview before the next input event can hit its old label.
    update();
  }
  function makeMarker(label){const marker=new THREE.Mesh(sphereGeometry,new THREE.MeshBasicMaterial({color:COLORS[label],depthTest:false,depthWrite:false}));marker.renderOrder=1001;marker.name=`Probe ${label}`;group.add(marker);markers.set(label,marker);const button=doc.createElement('button');button.type='button';button.className='measurement-point-label';button.dataset.probeLabel=label;button.textContent=label;button.style.setProperty('--probe-color',`#${COLORS[label].toString(16).padStart(6,'0')}`);{const editableLabel=label==='Umax'?'U':label;button.addEventListener('pointerdown',event=>startDrag(editableLabel,event));button.addEventListener('pointermove',moveDrag);button.addEventListener('pointerup',finishDrag);button.addEventListener('pointercancel',()=>{stopPicking();update();});button.addEventListener('keydown',event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();begin(editableLabel);}});}overlay.append(button);labels.set(label,button);return marker;}
  // Different nodes can share a screen position. Keep the 3D anchors
  // untouched and move only their buttons to the nearest free position.
  function layoutLabels(points,width,height) {
    const gap=5, inset=3, placed=[];
    const clamp=(value,min,max)=>Math.max(min,Math.min(value,max));
    for(const p of points) {
      p.w=p.button.offsetWidth;
      p.h=p.button.offsetHeight;
    }
    for(const {button,x,y,w,h} of points) {
      const wantedX=x-w/2, wantedY=y-h-7;
      const xs=[wantedX], ys=[wantedY];
      for(const item of placed) {
        xs.push(item.left-w-gap,item.left+item.w+gap);
        ys.push(item.top-h-gap,item.top+item.h+gap);
      }
      let score=Infinity, left=wantedX, top=wantedY;
      for(const candidateY of ys)for(const candidateX of xs) {
        const a=clamp(candidateX,inset,width-w-inset);
        const b=clamp(candidateY,inset,height-h-inset);
        const cost=(a-wantedX)**2+3*(b-wantedY)**2;
        if(cost>=score||placed.some(r=>a<r.left+r.w+gap&&a+w+gap>r.left&&
            b<r.top+r.h+gap&&b+h+gap>r.top))continue;
        score=cost;left=a;top=b;
      }
      placed.push({left,top,w,h});
      button.style.left=(left+w/2)+'px';
      button.style.top=(top+h+7)+'px';
      // Draw a short leader only for labels shifted from their marker.
      const dx=x-left-w/2, dy=y-top-h;
      button.classList.toggle('offset-probe',Math.abs(dx)>3||Math.abs(dy-7)>3);
      if(button.classList.contains('offset-probe')){
        button.style.setProperty('--lead-length',Math.hypot(dx,dy)+'px');
        button.style.setProperty('--lead-angle',Math.atan2(dy,dx)+'rad');
      }
    }
  }

  function draw(data){
    ensureScene();
    if(!group)return;
    group.visible=visible&&S.deformedMesh?.visible!==false;
    overlay.hidden=!group.visible;
    if(!group.visible)return;
    const x=solver?.x||mesh.nodes,anchors={...data.selection.nodeIds,Umax:data.maximumDisplacement?.valid?data.maximumDisplacement.nodeId:null};
    // Automatic U follows Umax. Only a valid drag preview should introduce
    // a second U label, or it pushes Umax aside on a cancelled drag.
    if(!customU)delete anchors.U;
    if(drag?.label==='U'&&validNode(drag.nodeId))anchors.U=drag.nodeId;
    const points=[],width=canvas.clientWidth,height=Math.max(1,canvas.clientHeight);
    for(const label of [...IDS,'Umax']){
      const id=anchors[label],active=validNode(id);
      let marker=markers.get(label);
      if(!marker&&active)marker=makeMarker(label);
      if(!marker)continue;
      marker.visible=active;
      const button=labels.get(label);
      if(!active){button.hidden=true;continue;}
      let position=[x[id*3],x[id*3+1],x[id*3+2]];
      if(drag?.label===label&&validNode(drag.nodeId))position=Array.from(x.slice(drag.nodeId*3,drag.nodeId*3+3));
      marker.position.fromArray(position);
      const dist=S.camera.position.distanceTo(marker.position);
      const radius=S.camera.isPerspectiveCamera?dist*Math.tan(THREE.MathUtils.degToRad(S.camera.fov/2))*2*4/height:(S.camera.top-S.camera.bottom)*4/height;
      marker.scale.setScalar(Math.max(1e-7,radius));
      vector.copy(marker.position).project(S.camera);
      button.hidden=vector.z < -1||vector.z>1||Math.abs(vector.x)>1.05||Math.abs(vector.y)>1.05;
      if(!button.hidden)points.push({button,x:(vector.x+1)*.5*width,y:(1-vector.y)*.5*height});
      button.title=`${label} · node ${id} · ${coordinates(position)} mm${label==='Umax'?' · drag to place a custom U probe; the global maximum stays automatic':' · drag to move'}`;
      button.setAttribute('aria-label',label==='Umax'?`Global maximum displacement, node ${id}. Drag to place a custom U probe`:`Move ${label}, material node ${id}`);
    }
    layoutLabels(points,width,height);
    const segments=[];const addSegment=(a,b)=>{if(validNode(a)&&validNode(b))for(const id of [a,b])segments.push(x[id*3],x[id*3+1],x[id*3+2]);};addSegment(anchors.A,anchors.B);addSegment(anchors.B,anchors.C);addSegment(anchors.D1,anchors.D2);const linePositions=line.geometry.attributes.position;linePositions.array.set(segments);linePositions.needsUpdate=true;line.geometry.setDrawRange(0,segments.length/3);line.geometry.computeBoundingSphere();line.visible=segments.length>0;
    const fit=data.curvature?.fit;arcLine.visible=!!(fit?.valid&&fit.status==='curved'&&fit.center&&fit.u&&fit.v&&Number.isFinite(fit.arcAngle));if(arcLine.visible){const a=data.curvature.anchors[0].current.map((value,index)=>value-fit.center[index]);const dot=v=>a.reduce((sum,value,index)=>sum+value*v[index],0);const start=Math.atan2(dot(fit.v),dot(fit.u)),positions=arcLine.geometry.attributes.position;for(let i=0;i<=64;i++){const angle=start+fit.arcAngle*i/64;for(let axis=0;axis<3;axis++)positions.array[i*3+axis]=fit.center[axis]+fit.R*(Math.cos(angle)*fit.u[axis]+Math.sin(angle)*fit.v[axis]);}positions.needsUpdate=true;arcLine.geometry.computeBoundingSphere();}
    const u=data.displacement;displacementLine.visible=!!u?.valid;if(u?.valid){const positions=displacementLine.geometry.attributes.position;positions.array.set([...u.reference,...u.current]);positions.needsUpdate=true;displacementLine.geometry.computeBoundingSphere();}
  }
  function updateDOM(data){if(data===lastDOMKey)return;lastDOMKey=data;const ready=!!mesh;host.querySelectorAll('button').forEach(button=>{if(button.id!=='probe-cancel')button.disabled=!ready||(!data.distance&&['D1','D2'].includes(button.dataset.probe));});for(const name of ['A','B','C']){const button=host.querySelector(`[data-probe="${name}"]`),id=data.selection.nodeIds[name];button.textContent=validNode(id)?`${name} · ${id}`:name;button.setAttribute('aria-label',`Move curvature point ${name}${validNode(id)?`, node ${id}`:''}`);}const curve=data.curvature;put('probe-curvature-value',`${format(curve?.valid?curve.kappa:null,1,3)} 1/m`);put('probe-radius-value',`${format(curve?.valid?curve.R:null,1000,2)} mm`);put('probe-curvature-note',!curve?'No curvature anchors available.':!curve.valid?curve.reason||'Curvature unavailable.':curve.status==='near-collinear'?'Nearly straight: the fitted radius is sensitive to small coordinate changes.':curve.R===Infinity?'Straight within numerical precision.':`${customCurvature?'Custom':'Automatic'} A/B/C · unsigned circle fit`);
    el('probe-global-max-row').hidden=!customU;put('probe-global-max-value',`${format(data.maximumDisplacement?.valid?data.maximumDisplacement.magnitude:null,1000,3)} mm`);put('probe-u-label',customU?`U · node ${uId}`:'Umax · all nodes');put('probe-displacement-value',`${format(data.displacement?.valid?data.displacement.magnitude:null,1000,3)} mm`);put('probe-u-components',data.displacement?.valid?`ΔX, ΔY, ΔZ = ${coordinates(data.displacement.displacement)} mm`:'Displacement unavailable.');el('probe-max').disabled=!ready||!customU;el('probe-distance-readout').hidden=!data.distance;put('probe-distance-value',`${format(data.distance?.valid?data.distance.distance:null,1000,3)} mm`);put('probe-distance-change',data.distance?.valid?`Reference ${format(data.distance.referenceDistance,1000,3)} mm · change ${format(data.distance.change,1000,3)} mm`:data.distance?.reason||'');put('probe-revision',ready?`Mesh ${meshId} · measurement revision ${revision} · solver step ${data.solverStep}`:'No active mesh.');
    const list=el('probe-coordinate-list');list.replaceChildren();const values=[...(curve?.anchors||[]).map((anchor,index)=>[IDS[index],anchor]),...(customU?[['U',data.displacement]]:[]),['Umax',data.maximumDisplacement],...(data.distance?.anchors||[]).map((anchor,index)=>[`D${index+1}`,anchor])];for(const [label,anchor]of values){if(!anchor?.valid)continue;const row=doc.createElement('div');row.className='probe-coordinate-row';const title=doc.createElement('b');title.textContent=`${label} · node ${anchor.nodeId}`;const ref=doc.createElement('span');ref.textContent=`Reference: ${coordinates(anchor.reference)}`;const current=doc.createElement('span');current.textContent=`Current: ${coordinates(anchor.current)}`;row.append(title,ref,current);list.append(row);}}
  function update(force=false){
    if(disposed)return;
    const data=refresh(force),blocked=sectionBlocksPicking();
    host.hidden=!!mesh&&S.deformedMesh?.visible===false;
    host.classList.toggle('probe-is-editing',blocked||!!mode||!!drag);
    updateDOM(data);
    if(mesh&&!blocked)draw(data);else overlay.hidden=true;
  }
  function reset(){stopPicking(false);removeScene();mesh=null;solver=null;meshId=null;cached=null;cacheKey='';lastDOMKey='';autoIds=[];distanceIds=[];uId=null;customU=false;customCurvature=false;markRevision();S.measurementProbes=null;S.measurementMeshId=null;overlay.hidden=true;note('Build a mesh to see the measurement points.');}
  const keyHandler=event=>{
    if(event.key!=='Escape'||event.isComposing||(!mode&&!drag))return;
    // The foremost dialog or menu owns Escape. Preserve the unfinished pick.
    if(doc.querySelector('dialog[open], #analyse-modal:not(.hidden), #material-modal-backdrop:not(.hidden), #more-actions[open]'))return;
    event.preventDefault();event.stopImmediatePropagation();stopPicking();update();
  };
  canvas.addEventListener('pointerdown',onCanvasDown,true);canvas.addEventListener('pointermove',onCanvasMove,true);canvas.addEventListener('pointerup',onCanvasUp,true);canvas.addEventListener('pointercancel',()=>{pointer=null;});doc.addEventListener('keydown',keyHandler,true);
  host.querySelectorAll('[data-probe]').forEach(button=>button.addEventListener('click',()=>begin(button.dataset.probe)));el('probe-auto').addEventListener('click',resetAutomatic);el('probe-max').addEventListener('click',resetToMaximum);el('probe-distance').addEventListener('click',()=>begin('distance'));el('probe-cancel').addEventListener('click',()=>stopPicking());el('probe-visible').addEventListener('change',event=>setVisible(event.target.checked));
  function dispose(){disposed=true;stopPicking(false);removeScene();overlay.remove();canvas.removeEventListener('pointerdown',onCanvasDown,true);canvas.removeEventListener('pointermove',onCanvasMove,true);canvas.removeEventListener('pointerup',onCanvasUp,true);doc.removeEventListener('keydown',keyHandler,true);}
  update();return {update,reset,begin,stopPicking,snapshot,setAnchor,resetToMaximum,resetAutomatic,setVisible,dispose,invalidate(){cacheKey='';lastDOMKey='';},get picking(){return mode;}};
}
