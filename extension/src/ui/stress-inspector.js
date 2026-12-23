// Optional review of a final accepted configuration. No changes to the plot,
// visible WebGL geometry, raw element fields or pressure history.
import {recoverPatchStress,patchStressUnavailable} from '../results/patch-recovery.js';
import {centroid,section,stressModel,stressCSV} from '../results/stress-section.js';
import {fieldPalette} from './workbench.js';
import {currentFailure} from '../results/result-metadata.js';
import {APP_VERSION} from '../app-info.js';

const axes='XYZ', el=id=>document.getElementById(id);
const fmt=x=>Number.isFinite(x)?String(+x.toPrecision(4)):'—';
const kPa=value=>fmt(value/1000)+' kPa';
const title={raw:'Raw von Mises',recovered:'Recovered von Mises',change:'RMS tensor change'};
const scale=fieldPalette.filter((_,i)=>i%64===0).map(c=>c.css).join(',');
function makeDialog(){
  const d=document.createElement('dialog');
  d.id='stress-dialog';
  d.setAttribute('aria-labelledby','stress-heading');
  d.innerHTML=`
    <header><div><h2 id="stress-heading">Element stress</h2><p id="stress-study"></p></div>
    <button class="btn btn-ghost" type="button" id="stress-close">Close</button></header>
    <div id="stress-wait" role="status">Computing stresses within each material…</div>
    <div id="stress-body" hidden>
      <div class="si-tools">
        <div class="si-switch" role="group" aria-label="Displayed stress field">
          <button data-plot="raw" aria-pressed="true">Raw</button>
          <button data-plot="recovered" aria-pressed="false">Recovered</button>
          <button data-plot="change" aria-pressed="false">Change</button>
        </div>
        <label><input id="stress-bent" type="checkbox" checked /> Deformed shape</label>
      </div>
      <div class="si-layout">
        <section aria-label="Mesh section">
          <div class="si-canvas">
            <div class="si-tag" id="stress-plane"></div>
            <canvas id="stress-map" aria-label="Stress section. Select an element by tapping or using the element number."></canvas>
            <div id="stress-key"><b id="stress-field"></b><div><span>0</span><i></i><span id="stress-max"></span></div></div>
          </div>
          <div class="si-cut">
            <label>Slice <select id="stress-axis" aria-label="Reference slice normal"><option value="0">X</option><option value="1">Y</option><option value="2" selected>Z</option></select></label>
            <input type="range" min="1" max="999" value="500" id="stress-location" aria-label="Reference slice position" />
            <output id="stress-offset" for="stress-location"></output>
          </div>
        </section>
        <aside>
          <h3>Selected element</h3>
          <div class="si-picker"><label for="stress-index" id="stress-type"></label><input type="number" id="stress-index" min="0" step="1" aria-label="Element index, starting at zero" /></div>
          <p id="stress-material"></p>
          <div id="stress-values" aria-live="polite">
            <div>Raw <b id="si-raw"></b></div><div>Recovered <b id="si-recovered"></b></div>
            <div>RMS change <b id="si-change"></b></div>
          </div>
          <button class="btn btn-ghost wide" id="stress-find">Locate largest change</button>
          <div id="stress-average"></div>
        </aside>
      </div>
      <p id="stress-help"></p>
      <footer><span id="stress-scope"></span><button id="stress-download" class="btn btn-primary">Export element CSV</button></footer>
    </div>`;
  document.body.append(d);
  d.querySelector('#stress-key i').style.background='linear-gradient(90deg,'+scale+')';
  d.addEventListener('keydown',event=>event.stopPropagation());
  return d;
}

// Restrict checks that scan entire buffers to inspection and export.
export function installStressInspector({S,downloadBytes,runConfigurationSignature,currentFieldSummary}){
  const dialog=makeDialog(), launch=el('stress-launch'), open=el('btn-inspect-stress'), reason=el('stress-reason');
  const canvas=el('stress-map'),axis=el('stress-axis'),slider=el('stress-location'),index=el('stress-index'),bent=el('stress-bent');
  const buttons=dialog.querySelectorAll('[data-plot]');
  let m,source,selected,position,view='raw',hit=[],token=0;
  function unavailable(){
    if(!S.solver?.converged||S.isRunning||S.isMeshing||S.isImporting||S.pendingResultEdit||
       S._lastRunSolver!==S.solver||S.pressureInputError||S.stackGroup||
       (S.meshedResolution!=null && +el('mesh-res').value!==S.meshedResolution)||
       S._lastRunSignature!==runConfigurationSignature()||document.querySelector('.gas-form[data-dirty]'))
      return 'Solve the current setup to the final load to inspect stress.';
    return patchStressUnavailable(S.solver);
  }
  function update(){
    const show=!!S.solver?.converged&&!S.isRunning&&!S.stackGroup;
    if(launch.hidden===show)launch.hidden=!show;
    const issue=show?unavailable():'';
    open.disabled=!show||!!issue;
    if(reason.textContent!==(issue||''))reason.textContent=issue||'';
    reason.hidden=!issue;
    if(dialog.open && (source!==S.solver||!show||issue))dialog.close();
  }
  function draw(){
    if(!m||!dialog.open||!canvas.clientWidth)return;
    const normal=+axis.value;
    const {axes:plane,polygons}=section(m,normal,position,bent.checked);
    const width=canvas.clientWidth,height=canvas.clientHeight,ratio=Math.min(devicePixelRatio||1,2);
    canvas.width=Math.round(width*ratio);canvas.height=Math.round(height*ratio);
    const ctx=canvas.getContext('2d');
    ctx.scale(ratio,ratio);
    el('stress-plane').textContent=axes[plane[0]]+' →   '+axes[plane[1]]+' ↑   ·   '+(bent.checked?'Deformed projection':'Reference shape');
    el('stress-offset').textContent=fmt(position*1e3)+' mm';
    slider.setAttribute('aria-valuetext',el('stress-offset').textContent);
    el('stress-field').textContent=title[view];
    const max=view==='change'?m.info.maxIndicatorPa:m.stressMax;
    el('stress-max').textContent=kPa(max);
    hit=[];
    const colour=getComputedStyle(dialog).color;
    if(!polygons.length){
      ctx.fillStyle=colour;ctx.font='13px system-ui';ctx.textAlign='center';
      ctx.fillText('No material in this slice',width/2,height/2);
      return;
    }
    let l=Infinity,b=Infinity,r=-Infinity,t=-Infinity;
    for(const row of polygons)for(const {x,y} of row.pts){
      l=Math.min(l,x);b=Math.min(b,y);r=Math.max(r,x);t=Math.max(t,y);
    }
    const z=Math.min((width-44)/Math.max(1.e-18,r-l),(height-110)/Math.max(1.e-18,t-b));
    let marker=null;
    for(const {pts,e} of polygons) {
      const path=new Path2D();
      let u=0,v=0;
      pts.forEach(({x,y},i)=>{
        const a=width/2+z*(x-(l+r)/2),c=height/2-8-z*(y-(b+t)/2);
        u+=a;v+=c;
        if(i===0)path.moveTo(a,c);else path.lineTo(a,c);
      });
      path.closePath();
      ctx.fillStyle=fieldPalette[max>0?Math.round(256*m[view][e]/max):0].css;
      ctx.fill(path);ctx.lineWidth=.45;ctx.strokeStyle=ctx.fillStyle;ctx.stroke(path);
      hit.push({path,e});
      if(e===selected)marker={path,u:u/pts.length,v:v/pts.length};
    }
    if(marker){
      const {u,v,path}=marker;
      ctx.lineWidth=2;ctx.strokeStyle='#fff';ctx.stroke(path);
      ctx.beginPath();ctx.arc(u,v,5.5,0,2*Math.PI);ctx.strokeStyle='#0d1932';ctx.lineWidth=3;ctx.stroke();
      ctx.strokeStyle='#fff';ctx.lineWidth=1.6;ctx.stroke();
    }
  }
  function select(e,jump=false){
    selected=e;
    const valid=Number.isInteger(e);
    index.value=valid?e:'';
    const layer=valid?S.layers[m.material[e]]:null;
    el('stress-material').textContent=valid?(layer?.name || 'Material '+(m.material[e]+1)):'Choose a slice containing material.';
    for(const k of ['raw','recovered','change'])el('si-'+k).textContent=valid?kPa(m[k][e]):'—';
    if(jump&&valid){
      const a=+axis.value;
      position=centroid(m,e,a);
      slider.value=Math.round(1000*(position-m.lo[a])/(m.hi[a]-m.lo[a]));
    }
    draw();
  }
  function slice(){
    if(!m)return;
    const a=+axis.value;
    position=m.lo[a]+(+slider.value/1000)*(m.hi[a]-m.lo[a]);
    const {polygons}=section(m,a,position);
    let winner=null;
    for(const p of polygons)if(winner===null||m.change[p.e]>m.change[winner])winner=p.e;
    select(winner);
  }
  const hint=()=>{
    const raw=m.width===8?'Raw H8 values average eight integration points.':'Raw T4 values use constant element stress.';
    el('stress-help').textContent=(view==='change'?
      'Change measures the RMS difference between the raw and recovered Cauchy tensors. Large values flag regions to check on a finer mesh. This is not an error bound.':
      raw+' Recovery averages stresses within connected patches of the same material. Both maps share a scale. Use the raw field for reported values.')+
      ' The slice follows the reference mesh. Element indices start at zero.';
  };
  for(const button of buttons)button.onclick=()=>{
    view=button.dataset.plot;
    for(const btn of buttons)btn.setAttribute('aria-pressed',String(btn===button));
    hint();draw();
  };
  canvas.onclick=event=>{
    const ctx=canvas.getContext('2d');
    for(let k=hit.length-1;k>=0;k--){
      if(ctx.isPointInPath(hit[k].path,event.offsetX*canvas.width/canvas.clientWidth,event.offsetY*canvas.height/canvas.clientHeight)){
        select(hit[k].e);return;
      }
    }
  };
  el('stress-find').onclick=()=>select(m.info.peakIndicatorElement,true);
  axis.onchange=()=>{slider.value=500;slice();};
  slider.oninput=slice;
  bent.onchange=draw;
  index.onchange=()=>{
    const n=index.valueAsNumber;
    if(Number.isSafeInteger(n)&&n>=0&&n<m.count)select(n,true);
    else index.value=selected??'';
  };
  el('stress-close').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{token++;source=m=null;hit=[];});
  new ResizeObserver(draw).observe(canvas);
  function fail(msg){
    el('stress-wait').hidden=false;
    el('stress-wait').textContent=msg;
    el('stress-body').hidden=true;
  }
  open.onclick=()=>{
    update();
    if(open.disabled||dialog.open)return;
    const id=++token;
    source=S.solver;
    const hex=source.elementType==='hex',loads=source.shellLoads||[];
    const p=loads.length===1?kPa(loads[0].currentPressure):loads.length+' pressure loads';
    el('stress-study').textContent=(hex?'H8':'T4')+(S.meshedResolution?' · grid '+S.meshedResolution:'')+' · '+p+' · Final equilibrium';
    fail('Computing stresses within each material…');
    dialog.showModal();
    requestAnimationFrame(()=>setTimeout(()=>{
      if(id!==token||!dialog.open)return;
      try{
        const issue=unavailable()||currentFailure(source,currentFieldSummary());
        if(issue||source!==S.solver)throw Error(issue||'The active result changed.');
        m=stressModel(source,recoverPatchStress(source));
        el('stress-wait').hidden=true;el('stress-body').hidden=false;
        axis.value='2';bent.checked=true;slider.value=500;
        view='raw';
        for(const button of buttons)button.setAttribute('aria-pressed',String(button.dataset.plot===view));
        index.max=m.count-1;
        el('stress-type').textContent=(hex?'H8':'T4')+' index';
        el('stress-average').textContent='Whole mesh · raw mean '+kPa(m.rawMean)+' · peak '+kPa(m.rawMax);
        el('stress-scope').textContent=m.count.toLocaleString('en-US')+' elements · '+m.info.interfaceFaces.toLocaleString('en-US')+' material interfaces (faces)'+
          (m.info.isolatedElements?' · '+m.info.isolatedElements+' isolated elements':'')+' · No changes to equilibrium';
        hint();slice();
      }catch(e){fail(e.message);}
    },0));
  };
  el('stress-download').onclick=()=>{
    if(!m||!dialog.open||source!==S.solver||unavailable())return;
    const data=stressCSV(m,source.shellLoads||[],S.meshedResolution);
    downloadBytes(new TextEncoder().encode(data),'sigma-v'+APP_VERSION+'-element-stress.csv','text/csv;charset=utf-8');
  };
  return update;
}
