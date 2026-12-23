// Read-only study checks. Only the solver can accept a solution, and the
// existing editor retains all decisions about which operations are allowed.
import {meshGuidance} from '../mesh/mesh-guidance.js';
import {tipWarning} from './setup-advice.js';
import {outputLoadInputState, resultStatus} from './ui-result-status.js';

const count=(n,word)=>n.toLocaleString('en-US')+' '+word+(n===1?'':'s');
const fmt=n=>Number(n.toPrecision(6)).toString();
const labels={issue:'Check input',review:'Review',ok:'Set',info:'Info',waiting:'Pending',live:'In progress'};

function pressureCheck(shells,edits){
  if(edits.gasDirty)return ['issue','Gas edits pending','Apply or discard the edits to use the intended circuit.','gas'];
  if(edits.invalidPressure)return ['issue','Check pressure input','The previous load is retained. Correct the field before running.','pressure'];
  const active=shells.filter(s=>s.active&&s.kind!=='unclassified');
  if(!active.length)return ['info','No pressure selected','Use this for a baseline or an externally loaded study.','pressure'];
  const constant=active.filter(s=>!s.sourceKind||s.sourceKind==='constant');
  if(constant.some(s=>!Number.isFinite(s.pressureKPa)))
    return ['issue','Missing pressure target','Enter a finite pressure for each active surface.','pressure'];
  const gas=active.filter(s=>s.sourceKind==='gas-amount');
  const dynamic=active.length-constant.length-gas.length;
  const values=[...new Set(constant.map(s=>s.pressureKPa))];
  const description=[];
  if(values.length){
    const targets=values.slice(0,3).map(fmt).join(', ')+(values.length>3?' …':'');
    description.push((values.length===1?'Target ':'Targets ')+targets+' kPa');
  }
  if(gas.length)description.push(count(gas.length,'gas surface'));
  if(dynamic)description.push(count(dynamic,'time-varying source'));
  const outer=active.some(s=>s.kind==='outer' && ((s.sourceKind&&s.sourceKind!=='constant')||s.pressureKPa!==0));
  if(outer)description.push('Positive pressure compresses the outer skin.');
  const zero=constant.length===active.length&&values.every(v=>v===0);
  return [outer?'review':zero?'info':'ok',zero?'Zero pressure target':count(active.length,'active surface'),
    description.join(' · '),gas.length===active.length?'gas':'pressure'];
}

function supportCheck(S,edits){
  const fixed=S.pinnedNodes?.size||0;
  if(edits.invalidOutput)return ['issue','Invalid output force','Enter a finite load in N. The previous value is retained.','force'];
  if(!fixed)return ['review','No fixed nodes','Choose a fixed face for an anchored study. Leave unanchored only if intended.','supports'];
  if(fixed===S.tetMesh.nodeCount)return ['review','All nodes fixed','The assembly cannot deform. Check the fixed region.','supports'];
  const measure=S.actuatorMeasure;
  const tip=measure?.mesh===S.tetMesh&&measure.definition?.tip;
  const issue=tipWarning(tip,S.pinnedNodes);
  if(issue)return ['review','Check output face',issue,'axis'];
  const output=edits.fixture==='blocked'?'Directional restraint':
    edits.fixture==='loaded'&&Number.isFinite(edits.force)?'Output load '+fmt(edits.force)+' N':'Free output';
  return ['ok',count(fixed,'fixed node'),output,'supports'];
}

function solveCheck(S,unapplied){
  const s=S.solver;
  if(!s)return ['waiting','No solver state','Review the setup before starting.','solve'];
  if(s._collapseDetected)return ['issue','Stopped without equilibrium','Open Messages for the reason, then choose More actions (⋯) › Reset deformation.','solve'];
  if(s.invalidElementCount>0)return ['review',count(s.invalidElementCount,'invalid element'),'Inspect the last force evaluation and deformation.','solve'];
  if(unapplied)return ['waiting','Pending edits','The current solver state excludes unapplied changes.','solve'];
  if(!s.converged && s.totalSteps>=S.conformingCase?.run?.maxSteps)
    return ['review','Case step limit reached','The full study has not reached equilibrium.','solve'];
  const result=resultStatus(s,S.isRunning);
  const status=s.converged?'ok':S.isRunning?'live':s.totalSteps||s.staticActive?'info':'waiting';
  return [status,result.title,result.detail,'solve'];
}

export function studyChecks(S,edits={},guidance=meshGuidance(S,edits)){
  const rows=[];
  function add(key,category,level,title,detail,target){
    rows.push({key,category,level,title,detail,target});
  }
  const layers=S.layers||[], mesh=S.tetMesh, sol=S.solver;
  const warnings=S.meshWarnings||[];
  const announcements=warnings.filter(w=>w.severity!=='info');
  const severe=announcements.some(w=>w.severity==='critical');
  const shells=S.shells||[], badShells=shells.filter(s=>s.kind==='unclassified').length;
  const assigned=layers.filter(l=>l.materialKey!=null&&l.materialKey!=='').length;
  const stale=!!mesh && S.meshedResolution!=null && Number.isFinite(edits.resolution) && S.meshedResolution!==edits.resolution;
  if(!layers.length)return {rows,attention:0,issues:0};
  add('parts','Geometry',assigned===layers.length?'ok':'review',count(layers.length,'part'),
    'Material assigned to '+assigned+' of '+layers.length+'. Check dimensions and material choices.','materials');
  if(S.isMeshing||S.isImporting){
    add('mesh','Mesh','live',S.isMeshing?'Building mesh':'Opening geometry','Checks will refresh when loading finishes.','mesh');
  }else if(!mesh){
    add('mesh','Mesh',severe?'issue':'waiting',severe?'Review mesh diagnostics':'Mesh required',
      'Build a mesh to check pressure surfaces, supports and element counts.',severe?'warnings':'mesh');
  }else{
    const h8=(sol?.elementType||edits.element)==='hex';
    const elements=h8?(sol?.H??mesh.hexCount):mesh.tetCount;
    const pitch=Number.isFinite(mesh.voxelSize)&&mesh.voxelSize>0?fmt(mesh.voxelSize*1000)+' mm voxels':'';
    const counts=(Number.isFinite(elements)?elements.toLocaleString('en-US')+' '+(h8?'H8':'T4')+' · ':'')+
      count(mesh.nodeCount??mesh.nodes.length/3,'node');
    const meshDetail=stale?'The displayed mesh still uses resolution '+S.meshedResolution+'.':
      S.conformingCase?'Imported conforming mesh':pitch||'Review the grid resolution.';
    add('mesh','Mesh',stale?'issue':'ok',stale?'Rebuild at the selected resolution':counts,
      guidance?meshDetail+' · '+guidance.detail:meshDetail, 'mesh');
    const cavities=shells.filter(s=>s.kind==='cavity').length;
    const thin=mesh.featureMetrics?.minRunOverall===1;
    const quality=badShells||severe?'issue':announcements.length||thin?'review':'info';
    const note=badShells?count(badShells,'unclassified surface')+'. Pressure is disabled there.':
      severe?'Read the critical mesh diagnostics before interpreting results.':
      thin?'One-voxel feature. Check walls and repeat on a finer grid.':
      announcements.length?'Review '+count(announcements.length,'mesh warning')+' at the top of the setup panel.':
      cavities?'Confirm the chamber count and inspect the wall thickness.':'Check for unintended openings if a cavity was expected.';
    add('surfaces','Surfaces',quality,cavities===1?'1 cavity detected':cavities+' cavities detected',note,
      announcements.length?'warnings':badShells?'pressure':'mesh');
    add('pressure','Pressure',...pressureCheck(shells,edits));
    add('supports','Supports',...supportCheck(S,edits));
    add('solver','Solve',...solveCheck(S,S.pendingResultEdit||stale||edits.gasDirty||edits.invalidOutput||edits.invalidPressure));
  }
  const issues=rows.filter(r=>r.level==='issue').length;
  return {rows,issues,attention:issues+rows.filter(r=>r.level==='review').length};
}

function readEdits(doc,S){
  const get=id=>doc.getElementById(id);
  const fixture=get('fixture-mode').value,input=get('fixture-load');
  const output=outputLoadInputState(fixture==='loaded',input.value,input.validity.valid);
  return {
    fixture,force:output.value,invalidOutput:!output.valid,
    gasDirty:!!doc.querySelector('.gas-form[data-dirty]'),
    invalidPressure:!!S.pressureInputError||Array.from(doc.querySelectorAll('.shell-pressure')).some(
      field=>!field.disabled&&!field.closest('.shell-constant-params.hidden')&&(!field.validity.valid||!field.value.trim())),
    resolution:get('mesh-res').valueAsNumber,element:get('element-select').value
  };
}

function reveal(S,showStep,target){
  const byId=id=>document.getElementById(id);
  if(document.body.classList.contains('focus-mode'))byId('btn-focus').click();
  if(matchMedia('(max-width:1100px)').matches&&!document.body.classList.contains('setup-open'))
    byId('btn-toggle-setup').click();
  const anchors={
    materials:['cell','.layer-mat:not(:disabled), #layers-list .layer-card button:not(:disabled)'],
    mesh:['cell',S.conformingCase?'#mesh-stats':'#mesh-res'],
    warnings:['cell','#setup-alert-summary'],
    pressure:['cavity','.shell-pressure:invalid, .selected .shell-pressure, .shell-active:not(:disabled)'],
    gas:['cavity','#gas-circuits summary'],
    supports:['bc','#pin-axis'],axis:['bc','#actuation-axis'],force:['bc','#fixture-load'],
    solve:['solve','#char-slider']
  };
  const [step,selector]=anchors[target];
  showStep(step);
  if(target==='warnings')byId('setup-alerts').open=true;
  const q=s=>document.querySelector(s);
  const pane=q('[data-pane="'+step+'"]');
  const badPressure=target==='pressure'&&Array.from(document.querySelectorAll('.shell-pressure')).find(
    el=>!el.disabled&&!el.closest('.shell-constant-params.hidden')&&(!el.validity.valid||!el.value.trim()));
  const gasEdit=target==='gas'&&q('.gas-form[data-dirty] input[type=number]:invalid, .gas-form[data-dirty] input[type=number]');
  const selected=target==='pressure'&&q('.selected .shell-constant-params:not(.hidden) .shell-pressure');
  const candidate=badPressure||gasEdit||selected||q(selector);
  const anchor=candidate&&!candidate.disabled&&!candidate.closest('.hidden,[hidden]')?candidate:pane;
  for(let el=anchor.parentElement;el;el=el.parentElement)if(el.tagName==='DETAILS')el.open=true;
  if(anchor.tabIndex<0)anchor.tabIndex=-1;
  anchor.focus({preventScroll:true});
  anchor.scrollIntoView({block:'nearest'});
}

export function installPreflight({S,showStep,maxTets}){
  const slider=document.getElementById('mesh-res');
  const hint=slider.closest('.mesh-resolution-field').querySelector('.hint-sm');
  const originalHint=hint.textContent;
  const el=(tag,cls,text)=>{
    const node=document.createElement(tag);
    if(cls)node.className=cls;
    if(text)node.textContent=text;
    return node;
  };
  const head=document.querySelector('#setup-panel .outline-title');
  const dialog=el('dialog');
  dialog.id='study-preflight';
  dialog.setAttribute('aria-labelledby','preflight-title');
  dialog.innerHTML=`
    <header><div><h2 id="preflight-title">Study checks</h2><p></p></div>
      <button type="button" id="preflight-close" aria-label="Close study checks" autofocus>×</button>
    </header>
    <div class="pf-list"></div>
    <footer>Choose a row to review its settings. These checks cover the model setup and solver state. They cannot establish physical accuracy.</footer>`;
  document.body.append(dialog);
  const list=dialog.querySelector('.pf-list');
  const intro=dialog.querySelector('header p');
  const buttons=[];
  function makeTrigger(parent,id){
    const trigger=el('button','pf-trigger');
    trigger.id=id;
    trigger.type='button';
    trigger.setAttribute('aria-controls',dialog.id);
    trigger.setAttribute('aria-haspopup','dialog');
    trigger.innerHTML=`<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="3" width="14" height="14" rx="3"/><path d="m6 10 3 3 5-6"/></svg>Checks<span></span>`;
    parent.append(trigger);
    trigger.onclick=()=>{
      if(!S.layers.length||dialog.open)return;
      refresh(true);
      if(trigger.getClientRects().length)trigger.focus({preventScroll:true});
      dialog.showModal();
      list.scrollTop=0;
    };
    buttons.push(trigger);
  }
  makeTrigger(head,'btn-preflight');
  makeTrigger(document.querySelector('[data-pane=solve] .step-heading'),'btn-preflight-compact');
  dialog.querySelector('#preflight-close').onclick=()=>dialog.close();
  dialog.addEventListener('keydown',e=>{
    e.stopPropagation();
    if(e.key==='Escape'){e.preventDefault();dialog.close();}
  });
  dialog.addEventListener('click',e=>{
    if(e.target!==dialog)return;
    const b=dialog.getBoundingClientRect();
    if(e.clientX<b.left||e.clientX>b.right||e.clientY<b.top||e.clientY>b.bottom)dialog.close();
  });
  const entries=new Map();
  const put=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
  let last=-Infinity,previous='';
  function refresh(force=false){
    const now=performance.now();
    if(!force&&now-last<300)return;
    last=now;
    if(!S.layers.length){
      for(const b of buttons)if(!b.hidden)b.hidden=true;
      if(dialog.open)dialog.close();
      previous='';
      put(hint,originalHint);
      return;
    }
    const edits=readEdits(document,S);
    const guidance=meshGuidance(S,edits,{maxResolution:Number(slider.max),maxTets});
    put(hint,guidance?.detail||originalHint);
    const report=studyChecks(S,edits,guidance);
    const key=JSON.stringify(report);
    if(previous===key)return;
    previous=key;
    const {attention,issues,rows}=report;
    const text=attention?count(attention,'area')+' to review':'Select an area to inspect its settings';
    for(const b of buttons){
      b.hidden=false;
      b.dataset.level=issues?'issue':attention?'review':'info';
      put(b.querySelector('span'),attention?String(attention):'');
      b.title='Study checks · '+text;
      b.setAttribute('aria-label',b.title);
    }
    put(intro,attention?text:'Current model and solver state');
    for(const row of rows){
      let btn=entries.get(row.key);
      if(!btn){
        btn=el('button');
        btn.type='button';
        btn.dataset.check=row.key;
        btn.innerHTML='<span class="pf-name"></span><strong></strong><span class="pf-label"></span><small></small><i aria-hidden="true"></i>';
        btn.onclick=()=>{
          dialog.close();
          reveal(S,showStep,btn.dataset.target);
        };
        entries.set(row.key,btn);
      }
      if(!btn.isConnected)list.append(btn);
      btn.dataset.level=row.level;
      btn.dataset.target=row.target;
      put(btn.querySelector('.pf-name'),row.category);
      put(btn.querySelector('.pf-label'),labels[row.level]);
      put(btn.querySelector('strong'),row.title);
      put(btn.querySelector('small'),row.detail);
    }
    for(const [key,btn] of entries)if(!rows.some(row=>row.key===key))btn.remove();
  }
  refresh(true);
  return refresh;
}
