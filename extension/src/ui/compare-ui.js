// Presentation only. Measurements come from the stored samples in SI units.
// A pressure cursor selects recorded values. No values are interpolated.
import {analyseValue, analyseBounds, csvCell, isAcceptedSample, sampleFailure, isStressMode} from '../results/results.js';

const modes = {
  kappa:['Curvature', '1/m'], radius:['Radius', 'mm'], rotation:['Tip rotation', '°'],
  stroke:['Axial stroke', 'mm'], force:['Output force', 'N'],
  vmMean:['Mean von Mises', 'kPa', 'Mean stress'], vmPeak:['Peak von Mises', 'kPa', 'Peak stress']
};
const fmt=(v,n=5)=>Number.isFinite(v)?String(+v.toPrecision(n)):'—';
const make=(type,cls,text)=>{
  const el=document.createElement(type);
  if(cls)el.className=cls;
  if(text!==undefined)el.textContent=text;
  return el;
};
const get=id=>document.getElementById(id);
const symbol=path=>`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const chevron=symbol('M14 5l-7 7 7 7');
const chartIcon=symbol('M3 3v18h18M6 15l5-8 5 4 5-7M6 8l5 5 5 3 5-4');
const trash=symbol('M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7');
const valid=(s,mode)=>Number.isFinite(s.p)&&Number.isFinite(analyseValue(s,mode));
const axis=v=>typeof v==='string'&&/^[+-][xyz]$/.test(v);

// Keep distinct pressures even when dividing by 1000 or display rounding makes
// two neighbouring kPa values coincide. Native samples are in Pa.
export function pressureLabel(pressures,i) {
  const p=pressures[i];
  if(!Number.isFinite(p))return '—';
  for(const digits of [7,10,13,17]){
    const label=fmt(p/1000,digits);
    if((p===0||Number(label)!==0)&&[pressures[i-1],pressures[i+1]].every(x=>fmt(x/1000,digits)!==label))return label+' kPa';
  }
  return String(p)+' Pa';
}

// Resolve repeats before filtering. A failed or missing final observation
// must never resurrect the earlier accepted value at this pressure.
export function pressureLookup(samples,acceptedOnly=false) {
  const lookup=new Map();
  for(const s of samples)if(Number.isFinite(s.p))lookup.set(s.p,s);
  if(acceptedOnly)for(const [p,s] of lookup)if(!isAcceptedSample(s))lookup.delete(p);
  return lookup;
}
function observation(line,pressure,mode) {
  const sample=line.lookup.get(pressure);
  const value=sample&&valid(sample,mode)?analyseValue(sample,mode):null;
  const state=!sample?'No sample':sampleFailure(sample)?'Failed'
    :value===null?'Unavailable':isAcceptedSample(sample)?'Accepted':'Preliminary';
  return {name:line.name,color:line.color,sample,state,value,delta:null};
}
// Stress magnitudes depend on the element formulation and all input
// layers. Mesh refinement is the intended independent variable here.
// Names, element counts and bounding boxes cannot identify the same model.
export function stressMeshLabel(meta) {
  const m=meta?.mesh;
  const type=m?.elementType==='hex'?'H8':m?.elementType==='tet'?'T4':null;
  if(!type)return 'Unknown mesh';
  if(Number.isSafeInteger(m.resolution)&&m.resolution>0)return type+' · grid '+m.resolution;
  return Number.isSafeInteger(m.elementCount)&&m.elementCount>0?type+' · '+m.elementCount+' elements':type;
}
function stressMismatch(a,b,left,right) {
  const x=left.meta,y=right.meta;
  if(![x,y,a,b].every(item=>typeof item?.stressSetupId==='string'&&/^ss1-[0-9a-f]{16}$/.test(item.stressSetupId)))
    return 'Missing setup identity. Only runs with recorded setups can be paired';
  if(a.stressSetupId!==x.stressSetupId||b.stressSetupId!==y.stressSetupId)
    return 'Setup changed since the reading. Rerun the study';
  if(x.stressSetupId!==y.stressSetupId)return 'Different model, support, material or formulation';
  for(const [point,meta] of [[a,x],[b,y]]){
    const m=meta.mesh, f=point.formulation, d=point.fieldDiagnostics;
    if(m?.elementCount!==d.elementCount || !['hex','tet'].includes(m.elementType) ||
       (d.elementType!=null && d.elementType!==m.elementType))return 'Unknown or inconsistent mesh';
    if(!(m.elementType==='hex'?f?.effective==='Q1/P0':f?.effective==='p1'||f?.effective==='fbar'))
      return 'Unknown or inconsistent formulation';
    const loads=point.pressureSurfaces;
    if(!Array.isArray(loads) || loads.some(l=>!Number.isFinite(l?.pressurePa) ||
       !Number.isSafeInteger(l.shellId) || l.shellId<0 || !['cavity','outer'].includes(l.kind)) ||
       new Set(loads.map(l=>l.shellId)).size!==loads.length ||
       loads.reduce((p,l)=>Math.abs(l.pressurePa)>Math.abs(p)?l.pressurePa:p,0)!==point.p)
      return 'Incomplete pressure record';
  }
  if(x.mesh.elementType!==y.mesh.elementType || a.formulation.effective!==b.formulation.effective ||
     (a.formulation.effective==='fbar' && (a.formulation.blend!==b.formulation.blend ||
       a.formulation.passes!==b.formulation.passes)))return 'Different element formulations';
  const xs=a.pressureSurfaces,ys=b.pressureSurfaces;
  // Source ordering can change after editing pressure loads. Identity is
  // given by the verified shell and pressure, never by array position.
  if(xs.length!==ys.length||xs.some(l=>!ys.some(r=>l.shellId===r.shellId&&l.kind===r.kind&&
      l.pressurePa===r.pressurePa)))return 'Different pressure surfaces or loads';
  return null;
}
function incompatibility(a,b,left,right,mode) {
  if(!axis(a.axis)||a.axis!==b.axis)return 'Different or unknown axes';
  if(!['free','blocked','loaded'].includes(a.fixture)||a.fixture!==b.fixture)return 'Different or unknown fixtures';
  if(a.fixtureAxis!==b.fixtureAxis||((mode==='force'||a.fixture!=='free')&&!axis(a.fixtureAxis)))
    return 'Check fixture directions';
  if(a.fixture==='loaded'&&(!Number.isFinite(left.load)||left.load!==right.load))
    return 'Different or unknown applied loads';
  if(isStressMode(mode))return stressMismatch(a,b,left,right);
  // The plotted pressure is the dominant signed load. A second chamber
  // can hide a materially different loading pattern at the same cursor.
  const xs=a.pressureSurfaces,ys=b.pressureSurfaces;
  if(xs?.length>1||ys?.length>1) {
    if(!Array.isArray(xs)||!Array.isArray(ys)||xs.length!==ys.length||
       xs.some((x,i)=>!Number.isFinite(x?.pressurePa)||x.pressurePa!==ys[i]?.pressurePa||
         x.shellId!==ys[i]?.shellId||x.kind!==ys[i]?.kind))return 'Different chamber loads';
  }else if(xs?.[0]?.kind&&ys?.[0]?.kind&&xs[0].kind!==ys[0].kind)return 'Different pressure surfaces';
  if(mode==='kappa'||mode==='radius'){
    const x=a.measurementSnapshot,y=b.measurementSnapshot;
    if(x?.selection?.curvature==='custom'||y?.selection?.curvature==='custom'){
      if(!x?.meshId||x.meshId!==y?.meshId||x.selection?.curvature!==y.selection?.curvature||
         ['A','B','C'].some(k=>!Number.isInteger(x.selection?.nodeIds?.[k])||
            x.selection.nodeIds[k]!==y.selection?.nodeIds?.[k]))return 'Different curvature probes';
    }
  }
  return null;
}
function pair(base,row,left,right,mode) {
  if(base.state!=='Accepted'||row.state!=='Accepted')return 'Both points must be accepted';
  const problem=incompatibility(base.sample,row.sample,left,right,mode);
  if(problem)return problem;
  const delta=row.value-base.value;
  if(!Number.isFinite(delta))return 'Difference exceeds numeric range';
  row.delta=delta;
  if(isStressMode(mode)){
    const percent=base.value>0 ? delta/base.value*100 : null;
    row.percent=Number.isFinite(percent)?percent:null;
  }
  return null;
}

// Explain omissions at the point of use, including on touchscreens. Keep
// the table numeric so an unavailable delta cannot be mistaken for zero.
export function comparisonHint(rows) {
  if (rows.length<2) return 'Show another run to compare accepted points at the same pressure.';
  const reasons=new Set(rows.map(row=>row.reason).filter(Boolean));
  if (reasons.size) return 'Δ unavailable · '+[...reasons].join(' · ')+'.';
  return 'Δ = run − baseline at this pressure. Only compatible, accepted points are paired.';
}

export function compareRows(lines,pressure,mode,baseline=0) {
  const rows=lines.map(line=>observation(line,pressure,mode));
  if(!rows[baseline])return rows;
  rows.forEach((row,i)=>{
    row.baseline=i===baseline;
    if(!row.baseline)row.reason=pair(rows[baseline],row,lines[baseline],lines[i],mode);
  });
  return rows;
}

// Pair each visible run separately against the chosen baseline. No pressure
// interpolation, extrapolation or cross-run mutation occurs.
export function matchedRuns(lines,mode,baseline=0) {
  const left=lines[baseline];
  if(!left)return [];
  const groups=[];
  lines.forEach((right,i)=>{
    if(i===baseline)return;
    const pairs=[],reasons=new Set();
    for(const p of right.lookup.keys()){
      if(!left.lookup.has(p))continue;
      const a=observation(left,p,mode),b=observation(right,p,mode);
      const why=pair(a,b,left,right,mode);
      if(why){reasons.add(why);continue;}
      pairs.push({p,base:a.value,value:b.value,delta:b.delta,
        ...(isStressMode(mode)?{percent:b.percent}:{})});
    }
    pairs.sort((a,b)=>a.p-b.p);
    let peak=null,meanAbsolute=null;
    pairs.forEach((point,j)=>{
      if(!peak||Math.abs(point.delta)>Math.abs(peak.delta))peak=point;
      meanAbsolute=j===0?Math.abs(point.delta):meanAbsolute+(Math.abs(point.delta)-meanAbsolute)/(j+1);
    });
    groups.push({baseline,left,index:i,right,pairs,peak,meanAbsolute,
      reason:[...reasons].join(' · ')||(!pairs.length?'No shared pressure':'')});
  });
  return groups;
}

// Run names are authored text, never spreadsheet formulas. Numeric fields,
// including negative pressures, must remain numeric.
const csvName=name=>/^[\s\u0000-\u001f]*[=+@-]/u.test(name)?"'"+name:name;
export function matchedCSV(groups,mode) {
  const unit=mode==='rotation'?'deg':modes[mode][1]==='1/m'?'per_m':modes[mode][1];
  const stress=isStressMode(mode);
  const rows=[['baseline_index','baseline','run_index','run','quantity','pressure_Pa',
    'baseline_'+unit,'response_'+unit,'delta_'+unit,
    ...(stress?['delta_percent_of_baseline','baseline_mesh','run_mesh','stress_scope']:[])]];
  for(const g of groups)for(const p of g.pairs)rows.push([
    g.baseline+1,csvName(g.left.name),g.index+1,csvName(g.right.name),mode,p.p,p.base,p.value,p.delta,
    ...(stress?[p.percent,stressMeshLabel(g.left.meta),stressMeshLabel(g.right.meta),
      'Raw element von Mises at last force assembly. H8 uses cell means. T4 uses one value per element.']:[])]);
  return rows.map(row=>row.map(csvCell).join(',')).join('\r\n');
}
function ticks(lo,hi,target) {
  const raw=(hi-lo)/target, unit=10**Math.floor(Math.log10(raw));
  const step=([1,2,2.5,5,10].find(x=>x*unit>=raw)||10)*unit;
  const out=[];
  if(step>0)for(let i=Math.ceil(lo/step);i<=Math.floor(hi/step)&&out.length<=target+1;i++)out.push(i*step);
  return out;
}

function draw(cv, lines, mode, bounds, selected) {
  const w=cv.clientWidth, h=cv.clientHeight, dpr=window.devicePixelRatio||1;
  if(w<100||h<110)return;
  const ctx=cv.getContext('2d');
  if(cv.width!==Math.round(w*dpr))cv.width=Math.round(w*dpr);
  if(cv.height!==Math.round(h*dpr))cv.height=Math.round(h*dpr);
  ctx.setTransform(dpr,0,0,dpr,0,0);
  ctx.clearRect(0,0,w,h);
  ctx.lineWidth=1;ctx.setLineDash([]);
  const theme=getComputedStyle(cv);
  const {pMin,pMax,yMin,yMax}=bounds;
  const xt=ticks(pMin,pMax,Math.max(3,Math.floor(w/84)));
  const yt=ticks(yMin,yMax,Math.max(3,Math.floor(h/45)));
  ctx.font='11px system-ui,sans-serif';ctx.textBaseline='middle';
  const L=Math.ceil(Math.max(28,...yt.map(y=>ctx.measureText(fmt(y,4)).width)))+9;
  const R=w-22,T=27,B=h-41;
  const X=p=>L+(R-L)*(p-pMin)/(pMax-pMin), Y=v=>B-(B-T)*(v-yMin)/(yMax-yMin);
  const line=(x1,y1,x2,y2)=>{ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke();};
  ctx.strokeStyle=theme.getPropertyValue('--border');
  ctx.fillStyle=theme.getPropertyValue('--text-dim');
  ctx.textAlign='right';
  for(const v of yt) {
    const py=Y(v);
    line(L,py,R,py);ctx.fillText(fmt(v,4),L-8,py);
  }
  ctx.textAlign='center';
  for(const p of xt) {
    const px=X(p);
    line(px,T,px,B);ctx.fillText(fmt(p,4),Math.min(w-20,px),B+13,40);
  }
  ctx.strokeStyle=theme.getPropertyValue('--text-faint')||'#65768b';
  line(L,Y(0),R,Y(0));line(X(0),T,X(0),B);
  ctx.font='600 11px system-ui,sans-serif';
  ctx.fillText('Pressure (kPa)',(L+R)/2,h-7);
  ctx.textAlign='left';
  const [metric,unit]=modes[mode];
  ctx.fillText(metric+' ('+unit+')',L,10);
  const sx=X(selected/1000);
  ctx.strokeStyle=theme.getPropertyValue('--accent');
  ctx.setLineDash([3,4]);line(sx,T,sx,B);ctx.setLineDash([]);
  for(const series of lines) {
    ctx.strokeStyle=ctx.fillStyle=series.color;
    ctx.lineWidth=series.live?1.6:2;
    if(series.live)ctx.setLineDash([6,4]);
    let previous=null;
    ctx.beginPath();
    for(const sample of series.samples) {
      if(!valid(sample,mode)){previous=null;continue;}
      const x=X(sample.p/1000),y=Y(analyseValue(sample,mode));
      if(previous && (previous.measurementRevision??0)===(sample.measurementRevision??0))ctx.lineTo(x,y);
      else ctx.moveTo(x,y);
      previous=sample;
    }
    ctx.stroke();ctx.setLineDash([]);
    for(const [i,sample] of series.samples.entries()) {
      if(!valid(sample,mode))continue;
      const x=X(sample.p/1000),y=Y(analyseValue(sample,mode));
      if(isAcceptedSample(sample))ctx.fillRect(x-3.2,y-3.2,6.4,6.4);
      else if(series.samples.length<=80 || i===series.samples.length-1 || sample===series.lookup.get(selected)){
        ctx.beginPath();ctx.arc(x,y,2.5,0,2*Math.PI);ctx.stroke();
      }
      if(sample===series.lookup.get(selected)){
        ctx.lineWidth=1.5;ctx.beginPath();ctx.arc(x,y,6.5,0,2*Math.PI);ctx.stroke();
      }
    }
  }
  return x=>1000*(pMin+(pMax-pMin)*(x-L)/(R-L));
}

export function installCompareUI({S,currentRunMetadata}) {
  const modal=get('analyse-modal'), cv=get('analyse-canvas'), list=get('analyse-runlist');
  const sidebar=modal.querySelector('.analyse-sidebar'), picker=modal.querySelector('.analyse-axis-picker');
  picker.setAttribute('role','radiogroup');picker.setAttribute('aria-label','Response quantity');
  for(const radio of picker.querySelectorAll('input')) {
    radio.parentElement.replaceChildren(radio,document.createTextNode(modes[radio.value][2] || modes[radio.value][0]));
  }
  get('analyse-title').innerHTML=chartIcon+'Compare runs';
  get('analyse-close').innerHTML=symbol('M6 6l12 12M6 18L18 6');
  const pane=make('div','cmp-pane');
  cv.before(pane);
  pane.innerHTML=`<div class="cmp-toolbar">
     <div class="cmp-key"><span>Accepted</span><span>Preliminary</span></div>
     <label><input id="cmp-accepted" type="checkbox">Accepted only</label>
   </div>
   <p id="cmp-stress-note" hidden></p>
   <div class="cmp-chart"><div id="cmp-empty" hidden></div></div>
   <div class="cmp-baseline-bar">
     <label for="cmp-baseline">Baseline</label>
     <select id="cmp-baseline"></select>
     <button id="cmp-matched" type="button" aria-pressed="false" aria-controls="cmp-summary">Shared points</button>
     <button id="cmp-pair-export" type="button" hidden>Pairs CSV</button>
   </div>
   <div class="cmp-probe">
     <div class="cmp-inspect"><label for="cmp-pressure">Inspect pressure</label>
       <output id="cmp-pressure-value" for="cmp-pressure"></output></div>
     <button id="cmp-prev" aria-label="Previous recorded pressure">${chevron}</button>
     <input type="range" min="0" max="0" value="0" id="cmp-pressure" step="1">
     <button id="cmp-next" aria-label="Next recorded pressure">${chevron}</button>
   </div>
   <div class="cmp-data">
     <table aria-label="Latest readings at the selected pressure">
       <thead><tr><th>Run</th><th id="cmp-quantity"></th><th>Δ vs base</th><th>State</th></tr></thead>
       <tbody></tbody>
     </table>
   </div>
   <div id="cmp-summary" class="cmp-summary" hidden>
     <table aria-label="Differences at matched accepted pressures">
       <thead><tr><th>Run</th><th>Pairs</th><th id="cmp-mean-header"></th><th id="cmp-peak-header"></th></tr></thead>
       <tbody></tbody>
     </table>
   </div>
   <p class="cmp-hint" aria-live="polite" aria-atomic="true"></p>`;
  pane.querySelector('.cmp-chart').append(cv);
  cv.setAttribute('role','img');
  const current=make('label','cmp-current');
  current.innerHTML='<input type="checkbox" checked id="cmp-live"><span></span>Current response';
  list.before(current);
  const summary=sidebar.querySelector('h3');
  sidebar.querySelector(':scope > p.hint-sm').textContent='Rename a run by editing its name. CSV includes all saved runs, including hidden ones.';
  get('btn-analyse-export').innerHTML=symbol('M12 3v12M7 10l5 5 5-5M4 16v5h16v-5')+'All runs CSV';
  get('btn-analyse-save').innerHTML=symbol('M12 5v14M5 12h14')+'Save current run';
  get('btn-analyse-clear').textContent='Clear saved runs';
  get('btn-analyse-clear').title='Clear saved runs';
  const empty=get('cmp-empty'), slider=get('cmp-pressure'), prev=get('cmp-prev'), next=get('cmp-next');
  const accepted=get('cmp-accepted'),live=get('cmp-live');
  const table=pane.querySelector('tbody');
  let lines=[],pressures=[],index=-1,mode='kappa',bounds,pressureAt=null,selection=null;
  const baselineSelect=get('cmp-baseline'), toggle=get('cmp-matched'), download=get('cmp-pair-export');
  const probe=pane.querySelector('.cmp-probe'), single=pane.querySelector('.cmp-data');
  const paired=pane.querySelector('.cmp-summary'),hint=pane.querySelector('.cmp-hint');
  let baseline=0,preferred=null,showPairs=false,groups=[];
  const stressNote=get('cmp-stress-note');
  function runLabel(cell,line){
    if(!isStressMode(mode))return;
    const mesh=stressMeshLabel(line.meta);
    cell.append(make('small','cmp-mesh',mesh));
    cell.title+=' · '+mesh;
  }
  function setBaselineOptions(){
    // Use object identity instead of names, array positions, or imported IDs.
    // A temporarily hidden baseline automatically returns when shown or restored.
    baseline=Math.max(0,lines.findIndex(line=>line.owner===preferred));
    const labels=lines.map((line,i)=>String(i+1)+' · '+
      (isStressMode(mode)?stressMeshLabel(line.meta)+' · ':'')+line.name);
    if(labels.length!==baselineSelect.options.length||labels.some((s,i)=>baselineSelect.options[i].textContent!==s)){
      baselineSelect.replaceChildren(...labels.map((s,i)=>{
        const opt=make('option','',s);opt.value=String(i);return opt;
      }));
    }
    baselineSelect.value=String(baseline);
    baselineSelect.title=labels[baseline]||'';
    baselineSelect.disabled=toggle.disabled=lines.length<2;
    if(lines.length<2)showPairs=false;
  }
  function responseView() {
    toggle.setAttribute('aria-pressed',String(showPairs));
    hint.classList.remove('has-omission');
    probe.hidden=single.hidden=showPairs;
    paired.hidden=download.hidden=!showPairs;
    hint.textContent=showPairs?
      'Each run uses its own shared accepted pressures. Select a peak to inspect its signed difference.':
      'Latest record at each pressure. Δ is the run minus the baseline for compatible, accepted points.';
    if(!showPairs)return;
    groups=matchedRuns(lines,mode,baseline);
    const unit=modes[mode][1];
    get('cmp-mean-header').textContent='Mean |Δ| ('+unit+')';
    get('cmp-peak-header').textContent='Peak Δ ('+unit+')';
    const rows=document.createDocumentFragment();
    let count=0;
    for(const g of groups) {
      const tr=make('tr'),name=make('td'),dot=make('span','cmp-swatch');
      dot.style.backgroundColor=g.right.color;
      name.append(dot,document.createTextNode(g.right.name));name.title=g.right.name;runLabel(name,g.right);
      const total=make('td','',String(g.pairs.length));
      if(g.reason)total.title=g.reason;
      tr.append(name,total);
      if(!g.peak){
        const why=make('td','cmp-why',g.reason);why.colSpan=2;tr.append(why);
      }else{
        count+=g.pairs.length;
        const mean=make('td','',fmt(g.meanAbsolute));
        mean.title=g.meanAbsolute+' '+unit;
        const cell=make('td'),btn=make('button','cmp-peak',(g.peak.delta>0?'+':'')+fmt(g.peak.delta));
        const cursor=pressures.indexOf(g.peak.p);
        const at=pressureLabel(pressures,cursor);
        btn.title='Inspect '+g.peak.delta+' '+unit+' at '+g.peak.p+' Pa';
        btn.setAttribute('aria-label',btn.title+' for '+g.right.name);
        btn.append(make('small','','at '+at));
        btn.onclick=()=>{
          showPairs=false;responseView();select(cursor);
          (slider.disabled?toggle:slider).focus();
        };
        cell.append(btn);tr.append(mean,cell);
      }
      rows.append(tr);
    }
    paired.querySelector('tbody').replaceChildren(rows);
    download.disabled=!count;
    download.title=count?'Export '+count+' matched pressure '+(count===1?'pair':'pairs'):'No matched points to export';
  }
  baselineSelect.onchange=()=>{
    preferred=lines[Number(baselineSelect.value)]?.owner??null;
    selection=pressures[index];refresh();
  };
  toggle.onclick=()=>{
    showPairs=!showPairs;responseView();
    if(!showPairs)display(index);
  };
  download.onclick=()=>{
    if(!showPairs||!pressures.length||!groups.some(g=>g.pairs.length))return;
    const url=URL.createObjectURL(new Blob([matchedCSV(groups,mode)],{type:'text/csv;charset=utf-8'}));
    const link=make('a');link.href=url;link.download='sigma-matched-'+mode+'.csv';
    document.body.append(link);link.click();link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  };
  function display(i) {
    index=Math.max(0,Math.min(pressures.length-1,i));
    const pressure=pressures[index];
    slider.value=index;
    prev.disabled=index===0;next.disabled=index>=pressures.length-1;
    const label=pressureLabel(pressures,index);
    get('cmp-pressure-value').title=String(pressure)+' Pa';
    get('cmp-pressure-value').textContent=label;
    slider.setAttribute('aria-valuetext',label);
    const rows=compareRows(lines,pressure,mode,baseline);
    if (!showPairs) {
      const text=comparisonHint(rows);
      if(hint.textContent!==text) hint.textContent=text;
      hint.classList.toggle('has-omission',rows.some(r=>r.reason));
    }
    const fragment=document.createDocumentFragment();
    for(const [rowIndex,r] of rows.entries()){
      const tr=make('tr');
      if(r.baseline&&lines.length>1)tr.className='cmp-base-row';
      const title=make('td');
      const key=make('span','cmp-swatch');
      key.style.backgroundColor=r.color;
      title.append(key,document.createTextNode(r.name));title.title=r.name;runLabel(title,lines[rowIndex]);
      const value=make('td','',fmt(r.value,6));
      if(r.value!==null)value.title=String(r.value)+' '+modes[mode][1];
      const delta=make('td','',(r.delta>0?'+':'')+fmt(r.delta));
      if(r.delta!==null)delta.title=String(r.delta)+' '+modes[mode][1];
      if(isStressMode(mode)&&r.delta!==null){
        const text=r.percent==null?'— %':(r.percent>0?'+':'')+fmt(r.percent,4)+'%';
        delta.append(make('small','cmp-percent',text));
        delta.title+=r.percent==null?' · Percentage unavailable for this baseline':' · '+r.percent+'% of baseline';
      }
      if(r.reason){delta.title=r.reason;delta.setAttribute('aria-label',r.reason);}
      if(r.baseline)delta.title='Baseline';
      const state=make('td','',r.state);
      state.dataset.state=r.state;
      tr.append(title,value,delta,state);fragment.append(tr);
    }
    table.replaceChildren(fragment);
    pressureAt=draw(cv,lines,mode,bounds,pressure);
  }
  function refresh() {
    if(modal.classList.contains('hidden'))return;
    mode=S.analyseYMode;
    stressNote.hidden=!isStressMode(mode);
    if(isStressMode(mode))stressNote.textContent='Raw von Mises at the last force assembly. Dynamic positions can be one step ahead. '+
      (mode==='vmMean'?'Each element has equal weight.':'The peak is mesh-sensitive. Check it on a finer grid.')+
      ' H8 uses eight-point cell means. T4 uses one value per element.';
    const dark=!document.body.classList.contains('theme-light');
    const liveColor=dark?'#e4ecff':'#263a5e';
    current.hidden=!S.rocSamples.length;
    current.querySelector('span').style.borderColor=liveColor;
    const cards=list.querySelectorAll('.analyse-run-card');
    lines=[];
    let shown=0;
    function add(name,color,samples,owner,load,live=false) {
      const meta=isStressMode(mode)?(live?(S.pendingResultEdit?null:currentRunMetadata?.()):owner.meta):null;
      const lookup=pressureLookup(samples,accepted.checked);
      if(accepted.checked)samples=samples.filter(s=>lookup.get(s.p)===s);
      lines.push({name,color,samples,live,lookup,owner,load,meta});
    }
    S.savedRuns.forEach((run,i)=>{
      const card=cards[i],name=run.name||'Run '+(i+1);
      if(card)card.querySelector('.del').title='Delete '+name;
      if(card&&!card.dataset.prepared){
        card.dataset.prepared='true';
        card.querySelector('.del').innerHTML=trash;
        const note=card.querySelector('.note');
        if(note.textContent){
          const details=make('details','cmp-details');
          note.before(details);details.append(make('summary','','Run details'),note);
        }
      }
      if(!run.visible)return;
      shown++;
      add(name,card?.querySelector('.swatch').style.backgroundColor||'#526eef',run.samples,run,run.meta?.supports?.appliedLoad_N);
    });
    summary.textContent='Saved runs  ·  '+shown+' of '+S.savedRuns.length+' shown';
    if(live.checked&&S.rocSamples.length)add('Current response',liveColor,S.rocSamples,S,S.appliedFixtureLoadN,true);
    setBaselineOptions();
    bounds=analyseBounds(lines,mode);
    const unique=new Set();
    for(const line of lines)for(const s of line.samples)if(valid(s,mode))unique.add(s.p);
    pressures=[...unique].sort((a,b)=>a-b);
    empty.hidden=!!pressures.length;
    cv.hidden=!pressures.length;
    for(const node of pane.querySelectorAll('.cmp-data,.cmp-probe,.cmp-hint,.cmp-baseline-bar,.cmp-summary'))node.hidden=!pressures.length;
    if(!pressures.length) {
      // Discard old pair data immediately if the last visible source goes away.
      download.disabled=true;
      paired.querySelector('tbody').replaceChildren();
      groups=[];
      const [title,detail]=!S.rocSamples.length&&!S.savedRuns.length
        ?['No responses yet','Run a model, then save a response to compare it here.']
        :!lines.length?['All responses hidden','Select a run to show its measurements.']
        :accepted.checked&&!lines.some(l=>l.samples.length)?['No accepted points','Turn off Accepted only to review preliminary readings.']
        :isStressMode(mode)?['No complete stress readings','Choose a run with a valid stress field or select another quantity.']
        :['No finite readings','Try another quantity or select another run.'];
      empty.replaceChildren(make('strong','',title),make('span','',detail));
      pressureAt=null;table.replaceChildren();return;
    }
    const [name,unit]=modes[mode];
    pane.classList.toggle('cmp-stress',isStressMode(mode));
    get('cmp-quantity').textContent=name+' ('+unit+')';
    cv.setAttribute('aria-label',name+' versus pressure. Use the pressure slider to read recorded samples below.');
    slider.max=pressures.length-1;slider.disabled=pressures.length===1;
    responseView();
    const saved=pressures.indexOf(selection);
    display(saved<0?pressures.length-1:saved);
  }
  function select(i){
    if(!pressures.length)return;
    display(i);selection=pressures[index];
  }
  slider.oninput=()=>select(Number(slider.value));
  prev.onclick=()=>select(index-1);next.onclick=()=>select(index+1);
  cv.onclick=e=>{
    if(!pressureAt)return;
    const p=pressureAt(e.clientX-cv.getBoundingClientRect().left);
    let best=0;
    for(let i=1;i<pressures.length;i++)if(Math.abs(p-pressures[i])<Math.abs(p-pressures[best]))best=i;
    if(showPairs){showPairs=false;responseView();}
    select(best);
  };
  accepted.onchange=live.onchange=refresh;
  S.refreshComparison=refresh;
  new ResizeObserver(refresh).observe(pane.querySelector('.cmp-chart'));
  let timer=0,last;
  new MutationObserver(()=>{
    clearInterval(timer);
    selection=null;showPairs=false;
    if(modal.classList.contains('hidden'))return;
    refresh(); last=S.rocSamples.at(-1);
    timer=setInterval(()=>{
      const sample=S.rocSamples.at(-1);
      if(sample!==last){last=sample;refresh();}
    },300);
  }).observe(modal,{attributes:true,attributeFilter:['class']});
}
