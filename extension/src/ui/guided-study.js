import {tests,testForPreview} from '../cases/test-models.js';
// Optional walkthrough. Only the launch action loads an example. The observer
// never runs the solver, resets a result or changes a numerical input.
import {isAcceptedSample} from '../results/results.js';

export function installGuidedStudy({S,showStep}) {
  const id=key=>document.getElementById(key);
  const launch=id('launch-tour'),banner=id('workflow-banner');
  if(!launch||!banner)return;
  const guide=document.createElement('section');
  guide.id='study-guide';
  guide.tabIndex=-1;
  guide.hidden=true;
  guide.setAttribute('aria-label','Guided actuator study');
  guide.innerHTML=`
    <div class="tour-copy" aria-live="polite" aria-atomic="true">
      <span id="tour-count"></span>
      <div><strong id="tour-title"></strong><span id="tour-detail"></span></div>
    </div>
    <div class="tour-tools">
      <button type="button" id="tour-replay" hidden>Replay</button>
      <button type="button" id="tour-next"></button>
      <button type="button" id="tour-exit" aria-label="Exit guided study and keep your work" title="Exit guide and keep your work">
        <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M6 18L18 6"/></svg>
        <span>Exit guide</span>
      </button>
    </div>
    <div id="tour-progress" aria-hidden="true"></div>`;
  banner.append(guide);
  const next=id('tour-next'),replay=id('tour-replay'),exit=id('tour-exit');
  const slider=id('char-slider'),run=id('btn-run'),alerts=id('setup-alerts');
  const narrow=matchMedia('(max-width:1100px)');
  let bending=false, layers=[];
  let layer=null,timer=null,reviewed=false,setup=false,inspected=false;
  let lastMesh=null,lastSolution=null,target=null,action=null;
  const put=(key,message)=>{if(id(key).textContent!==message)id(key).textContent=message;};
  const mark=node=>{
    if(target===node)return;
    target?.classList.remove('tour-target');
    target=node;
    target?.classList.add('tour-target');
  };
  function end() {
    if(!layer)return;
    clearInterval(timer);
    layer=null;layers=[];
    lastMesh=lastSolution=action=null;
    mark(null);
    document.body.classList.remove('guided-study');
    banner.classList.remove('tour-on');
    const restore=guide.contains(document.activeElement);
    guide.hidden=true;
    if(restore)(S.layers.length?id('viewport-canvas'):launch).focus({preventScroll:true});
  }
  function showPanel(side) {
    const body=document.body.classList;
    if(body.contains('focus-mode'))id('btn-focus').click();
    if(narrow.matches&&!body.contains(side+'-open'))id('btn-toggle-'+side).click();
  }
  function view() {
    if(document.body.matches('.setup-open,.results-open'))id('panel-backdrop').click();
    if(document.body.classList.contains('focus-mode'))id('btn-focus').click();
  }
  function monitor(name) {
    view();
    const tab=document.querySelector('[data-monitor="'+name+'"]');
    if(tab?.getAttribute('aria-pressed')==='false')tab.click();
    tab?.scrollIntoView({block:'nearest'});
  }
  function focus(el) {
    el.scrollIntoView({block:'center',inline:'nearest'});
    el.focus({preventScroll:true});
  }
  function inspectMesh() {
    reviewed=true;
    if(!id('opt-edges').checked)id('view-edges').click();
    showPanel('setup');
    if(S.meshWarnings?.length) {
      alerts.open=true;
      focus(id('setup-alert-summary'));
    } else id('tree-mesh').click();
  }
  function openStudy() {
    setup=true;
    alerts.open=false;
    showPanel('setup');
    showStep('solve');
    focus(slider);
  }
  function setPoints() {
    if(slider.disabled||S.isRunning||S.solver?.converged)return;
    openStudy();
    slider.value=bending?'1':'4';
    slider.dispatchEvent(new Event('input',{bubbles:true}));
    slider.dispatchEvent(new Event('change',{bubbles:true}));
  }
  function inspectResult() {
    inspected=true;
    monitor('table');
    const field=id('field-colour');
    field.value='u';
    field.dispatchEvent(new Event('change',{bubbles:true}));
    focus(field);
  }
  function openFigure(){
    id('btn-figure').click();
    const modal=id('figure-studio');
    if(modal?.open)modal.addEventListener('close',()=>{
      if(layer&&!document.querySelector('dialog[open]'))next.focus({preventScroll:true});
    },{once:true});
  }
  function startSweep(){
    if(run.disabled||S.isRunning)return;
    view();
    run.click();
    if(S.isRunning)monitor('checks');
  }
  function step(i,title,detail,label,handler,highlight,canReplay=false) {
    if(guide.dataset.step!==String(i)) {
      guide.dataset.step=String(i);
      id('tour-progress').style.width=(20*i)+'%';
    }
    put('tour-count',i+' / 5');
    id('tour-count').setAttribute('aria-label','Step '+i+' of 5');
    put('tour-title',title);
    put('tour-detail',detail);
    put('tour-next',label);
    action=handler;
    if(next.disabled!==!handler)next.disabled=!handler;
    if(replay.hidden!==!canReplay)replay.hidden=!canReplay;
    mark(highlight);
  }
  function refresh() {
    if(!layer)return;
    // Bind to the specific loaded geometry, not the demo selector. A new
    // assembly or extra imported part ends the guide without touching it.
    if(S.layers.length!==layers.length||layers.some((value,i)=>value!==S.layers[i]))return end();
    if(document.querySelector('dialog[open]'))return;
    const sol=S.solver;
    if(S.isMeshing||S.isImporting)return step(1,'Preparing the mesh','Sigma is locating enclosed pressure surfaces.','Preparing',null);
    if(!S.tetMesh||!sol)return end();
    if(lastMesh!==S.tetMesh) {
      lastMesh=S.tetMesh;
      reviewed=setup=inspected=false;
    }
    if(sol!==lastSolution) {
      lastSolution=sol;
      inspected=false;
    }
    // Restore the native corrective actions immediately when validation fails.
    if(sol._collapseDetected||['warning','error'].includes(banner.dataset.state))return end();
    // Retain the inspected step for an exact settings restoration. While the
    // setup differs, the previous equilibrium cannot describe this sweep.
    if(S.pendingResultEdit && !S.isRunning) {
      return step(2,'Setup changed','Restore the previous settings or run the updated study.',
        'Review setup',openStudy,document.querySelector('.pipe-step[data-step=solve]'));
    }
    if(S.isRunning||(sol.converged&&!S.pendingResultEdit)) {
      const accepted=S.rocSamples.filter(isAcceptedSample);
      const n=new Set(accepted.map(r=>r.p)).size;
      const count=n+' of '+slider.value+(slider.value==='1'?' pressure point accepted':' pressure points accepted');
      if(S.isRunning) {
        inspected=false;
        return step(3,bending?'Solving the bending actuator':'Solving the bellows',count+'. Keep this tab active during the solve.','Convergence',()=>monitor('checks'),document.querySelector('[data-monitor=checks]'));
      }
      if(!inspected) {
        const last=accepted.at(-1);
        const value=bending?last?.tipAngle:last?.stroke;
        const stroke=Number.isFinite(value)&&Number.isFinite(last?.p)
          ?(bending?(value*180/Math.PI).toFixed(2)+'° tip rotation':(value*1000).toFixed(3)+' mm stroke')+' at '+Number((last.p/1000).toPrecision(5))+' kPa'
          :'Equilibrium accepted';
        return step(4,stroke,count+'. View displacement and samples.','Inspect',inspectResult,id('field-colour'));
      }
      const figure=id('btn-figure'),history=id('btn-replay');
      const available=el=>!!el&&!el.disabled&&!el.hidden;
      return step(5,'Inspect and share',bending?'The editor reports tip rotation. Saved runs track the backing.':'Color shows displacement magnitude. Stroke follows the output axis.',
        available(figure)?'Figure':'Finish',available(figure)?openFigure:end,
        id('field-colour'),available(history));
    }
    inspected=false;
    if(sol.staticActive||sol.totalSteps>0||sol.staticSolve) {
      if(run.disabled)return step(3,'Solve paused','Check Messages before resuming.','Messages',()=>monitor('messages'));
      return step(3,'Solve paused','Resume to finish the pressure sweep.','Resume',startSweep,run);
    }
    const active=S.shells.filter(s=>s.active);
    if(active.length!==1||active[0].kind!=='cavity'||active[0].sourceKind!=='constant'||
       active[0].pressureKPa!==S.demoDefaults.pressureKPa||!S.pinnedNodes.size||id('fixture-mode').value!=='free')return end();
    if(bending){
      if(!reviewed)return step(1,'Inspect the mesh','Check both layers and the 2 mm flush insert.','View mesh',inspectMesh,id('view-edges'));
      if(!setup)return step(2,'Review the first peak','Apply 7.651 kPa with the inlet fixed and gravity off.','Open study',openStudy,document.querySelector('.pipe-step[data-step=solve]'));
      if(slider.value!=='1')return step(2,'Choose one pressure','Use the first recorded peak.','Set 1 point',setPoints,slider);
      if(run.disabled)return step(2,'Review the setup','Resolve the input checks before starting.','Review',openStudy);
      return step(3,'Run the bending test','The static solution can take several minutes.','Run test',startSweep,run);
    }
    if(!reviewed)return step(1,'Inspect the mesh','Check the thin walls of the 40 × 20 mm test bellows.','View mesh',inspectMesh,id('view-edges'));
    if(!setup)return step(2,'Plan the pressure sweep','Four pressure points up to 4 kPa. The editor uses zero gravity.','Open study',openStudy,document.querySelector('.pipe-step[data-step=solve]'));
    if(slider.value!=='4')return step(2,'Choose four sweep points','Apply 1, 2, 3 and 4 kPa in sequence.','Set 4 points',setPoints,slider);
    if(run.disabled)return step(2,'Review the setup','Resolve the input checks before starting.','Review',openStudy);
    step(3,'Run the pressure sweep','Allow several minutes for the four pressure points at 1–4 kPa.','Run sweep',startSweep,run);
  }
  launch.addEventListener('click',async()=>{
    if(layer||S.layers.length||S.isImporting||S.isMeshing||S.isRunning)return;
    bending=id('sample-model').value==='bending';
    const testId=testForPreview(id('sample-model').value);
    const button=id(tests[testId].button);
    const loaded=new Promise(resolve=>button.addEventListener('example-loaded',resolve,{once:true}));
    button.click();
    await loaded;
    if(S.layers.length!==(bending?2:1)||S.demoDefaults?.profile!==testId)return;
    layers=[...S.layers];
    layer=S.layers[0];
    document.body.classList.add('guided-study');
    banner.classList.add('tour-on');
    guide.hidden=false;
    timer=setInterval(refresh,240);
    refresh();
    if(layer)guide.focus({preventScroll:true});
  });
  next.addEventListener('click',()=>{
    // Re-evaluate the bound action if the solver changed between paints.
    const previous=next.textContent;
    refresh();
    if(layer&&next.textContent===previous)action?.();
    refresh();
  });
  replay.addEventListener('click',()=>{
    if(layer&&!S.pendingResultEdit&&S.solver?.converged)id('btn-replay')?.click();
  });
  exit.addEventListener('click',end);
  guide.addEventListener('keydown',e=>{
    if(e.key==='Escape'){e.stopPropagation();end();}
  });
  slider.addEventListener('input',()=>{if(layer)queueMicrotask(refresh);});
}
