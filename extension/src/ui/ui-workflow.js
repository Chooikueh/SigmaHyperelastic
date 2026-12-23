import {tests} from '../cases/test-models.js';
import { currentStaticResult } from '../results/result-metadata.js';
import {axisLabel,fixtureSummary,tipWarning,methodAdvice} from './setup-advice.js';
import { materialName } from '../materials/material-catalog.js';
// Presentation state only. Numerical acceptance belongs to Solver.converged.
import {loadReadiness, convergenceDiagnostics, resultMethod, resultStatus, sweepDescription, outputLoadInputState} from './ui-result-status.js';
export function announce(message, action, scope='') {
  let region=document.getElementById('toast-region');
  if(!region){region=document.createElement('div');region.id='toast-region';region.setAttribute('role','status');region.setAttribute('aria-live','polite');document.body.append(region);}
  region.dataset.scope=scope;
  region.replaceChildren();
  const text=document.createElement('span');text.className='ui-toast-message';text.textContent=message;region.append(text);
  if(action){const button=document.createElement('button');button.className='ui-toast-action';button.textContent=action.label;button.addEventListener('click',()=>{region.hidden=true;action.run();});region.append(button);}
  const close=document.createElement('button');close.className='ui-toast-close';close.textContent='×';close.setAttribute('aria-label','Dismiss notification');close.addEventListener('click',()=>{region.hidden=true;});region.append(close);region.hidden=false;
}

export function workflowState(s) {
  if (s.importing) return {kind:'busy', title:'Opening geometry', detail:'Preparing the selected geometry and its inputs.', action:'Please wait', disabled:true};
  if (s.meshing) return {kind:'busy', title:'Building your mesh', detail:'Creating elements and identifying pressure surfaces.', action:'Please wait', disabled:true};
  if (!s.models) return {kind:'idle', title:'Start with a model', detail:'Import an STL assembly or explore a built-in actuator test.', action:'Import STL', step:'cell'};
  if (!s.mesh) return {kind:'idle', title:'Build the simulation mesh', detail:'Check import dimensions and materials, then choose a mesh resolution.', action:'Build mesh', step:'cell'};
  if (s.staleMesh) return {kind:'warning', title:'Mesh resolution changed', detail:'Rebuild to apply the new resolution.', action:'Rebuild mesh', step:'cell'};
  if (s.gasDirty) return {kind:'warning',title:'Gas circuit edits pending',detail:'Apply or discard your changes before you run.',action:'Review pressure',step:'cavity'};
  if (s.invalid) return {kind:'warning', title:'Check pressure input', detail:`${s.inputError || 'Enter a finite, non-negative pressure in kPa.'} The previous load has been retained.`, action:'Review pressure', step:'cavity'};
  if (s.invalidOutput) return {kind:'warning', title:'Check output load', detail:'Enter a finite output load in N. The previous load is retained.', action:'Review output load', step:'bc'};
  if (s.failed) return {kind:'error', title:'Stopped without equilibrium', detail:'Open Messages for the reason. Then choose More actions (⋯) › Reset deformation before retrying.', action:'Review run', step:'solve'};
  if (s.limit && !s.accepted) return {kind:'warning', title:'Case step limit reached', detail:'Export the response or reset to the starting configuration.', action:'Review results', step:'solve'};
  if (s.accepted) return {kind:'success', title:'Equilibrium accepted', detail:'Save or export the completed response.', action:'Save current run', step:'solve'};
  if (s.running) return {kind:'busy', title:s.ramping?'Applying the load':'Checking equilibrium', detail:s.ramping?'Pressure and response update in Results.':'Convergence checks are available in Results.', action:'Pause', step:'solve'};
  if (s.steps) return {kind:'idle', title:'Simulation paused', detail:'Inspect the current shape or resume the run.', action:'Resume', step:'solve'};
  if (s.critical) return {kind:'warning', title:'Mesh needs attention', detail:`${s.critical} critical mesh ${s.critical===1?'problem':'problems'}. A surface may not carry pressure. Change the mesh resolution by a few steps or repair the geometry, then rebuild.`, action:'Review mesh', step:'cell'};
  if (!s.pins) return {kind:'warning', title:'Check the support condition', detail:'No nodes are fixed. Choose a fixed face before running an anchored actuator.', action:'Review supports', step:'bc'};
  return {kind:'ready', title:'Ready to run', detail:s.loaded?'Start the study or review its settings.':'No active load. Run a baseline or set a pressure.', action:'Run', step:'solve'};
}

// Re-evaluate on edits as well as solver events. A draft can change and
// be restored without the solver advancing or emitting a completion event.
export function resultFooter(S,saveEnabled,previousMode) {
  const sol=S.solver;
  if (!sol||S.isRunning||S.isMeshing||S.isImporting) return null;
  if (sol._collapseDetected) return ['STOPPED','Stopped without equilibrium. Open Messages, then choose More actions (⋯) › Reset deformation.'];
  const atLimit=S.conformingCase && sol.totalSteps>=S.conformingCase.run.maxSteps;
  if (atLimit&&!sol.converged) return ['STEP LIMIT','Case step limit reached. The full study is incomplete.'];
  if (S.pendingResultEdit) return ['CHANGED',sol.converged||Number.isInteger(sol.acceptedPlateauIndex)
    ? 'Setup changed. The displayed equilibrium belongs to the previous setup.'
    : 'Setup changed. Review the edits before running.'];
  if (sol.converged) return ['CONVERGED',saveEnabled
    ? 'Equilibrium accepted. Save the run or export its samples.'
    : 'Equilibrium accepted. Review the result in Results.'];
  if (previousMode==='CHANGED'&&(sol.totalSteps||sol.staticActive))
    return ['PAUSED','Simulation paused. Review the current shape before resuming.'];
  // After reset or replacement, never carry a completed result over to
  // the fresh solver. Preserve normal meshing and import notifications.
  if (!sol.totalSteps&&!sol.staticActive&&!currentStaticResult(sol)) {
    if (previousMode==='IDLE') return ['IDLE','Starting configuration restored. Run when ready.'];
    if (['CONVERGED','CHANGED','STOPPED','STEP LIMIT','PAUSED'].includes(previousMode))
      return ['MESHED','Awaiting simulation. Review the setup before running.'];
  }
  return null;
}

export function installWorkflow({state:S, updateStackUI, runConfigurationSignature, showStep, demo, fit, save, resize, dimensions, drawChart}) {
  const el=id=>document.getElementById(id);
  const put=(id,text)=>{const e=el(id);if(e&&e.textContent!==text)e.textContent=text;};
  let lastEvidence, lastWarnings;
  let last=0, current, drawerTrigger=null, dimensionKey='', dimensionText='No model loaded';
  const narrow=matchMedia('(max-width: 1100px)');
  // Import starts on the launcher and mesh progress can be inside a closed
  // drawer. Keep one live acknowledgement independent of either layout.
  const activity=document.createElement('div');
  activity.id='workspace-activity';
  activity.setAttribute('role','status');
  activity.hidden=true;
  document.body.append(activity);
  function closePanels(restore=false) {
    const wasOpen=document.body.matches('.setup-open,.results-open');
    document.body.classList.remove('setup-open','results-open');
    el('btn-toggle-setup')?.setAttribute('aria-expanded','false');
    el('btn-toggle-results')?.setAttribute('aria-expanded','false');
    if(restore&&wasOpen) drawerTrigger?.focus();
  }
  function openPanel(which) {
    if(!narrow.matches)return;
    closePanels(); document.body.classList.add(which+'-open');
    drawerTrigger=el('btn-toggle-'+which);
    drawerTrigger?.setAttribute('aria-expanded','true');
  }
  function step(which){
    if(document.body.classList.contains('focus-mode'))focusView(false);
    showStep(which);openPanel('setup');
  }
  function reviewResults(){
    if(document.body.classList.contains('focus-mode'))focusView(false);
    openPanel('results');
    const panel=el('results-panel');
    panel.scrollTop=0;
    if(!narrow.matches){
      panel.tabIndex=-1;
      panel.focus({preventScroll:true});
    }
  }
  function focusView(on){
    if(on&&narrow.matches)return;
    document.body.classList.toggle('focus-mode',on);
    el('btn-focus')?.setAttribute('aria-pressed',String(on));
    put('btn-focus',on?'Show panels':'Focus view');
    requestAnimationFrame(()=>{resize();drawChart();});
  }
  for(const which of ['setup','results']) el('btn-toggle-'+which)?.addEventListener('click',event=>{
    if(event.defaultPrevented)return;
    if(document.body.classList.contains(which+'-open'))closePanels(true);else openPanel(which);
  });
  el('panel-backdrop')?.addEventListener('click',()=>closePanels(true));
  narrow.addEventListener('change',()=>{closePanels();if(narrow.matches)focusView(false);});
  el('btn-fit')?.addEventListener('click',fit);
  el('btn-focus')?.addEventListener('click',()=>focusView(!document.body.classList.contains('focus-mode')));
  document.querySelectorAll('[data-review-step]').forEach(button=>button.addEventListener('click',()=>step(button.dataset.reviewStep)));
  for(const [buttonId,inputId] of [['view-reference','opt-original'],['view-edges','opt-edges'],['view-pressure','opt-cavity']]) {
    el(buttonId)?.addEventListener('click',()=>{
      const input=el(inputId);input.checked=!input.checked;input.dispatchEvent(new Event('change',{bubbles:true}));
    });
  }
  const stages=['cell','cavity','bc','solve'];
  el('setup-back')?.addEventListener('click',()=>{
    const index=stages.indexOf(document.querySelector('.pipe-step.active')?.dataset.step);
    step(stages[Math.max(0,index-1)]);
  });
  el('setup-next')?.addEventListener('click',()=>{
    const index=stages.indexOf(document.querySelector('.pipe-step.active')?.dataset.step);
    if(index===0&&(!S.tetMesh||current?.title==='Mesh resolution changed'))el(S.layers.length?'btn-mesh':'file-input').click();
    else if(index>=0&&index<3)step(stages[index+1]);
    else if(index===3&&el('setup-next').textContent==='Review results')reviewResults();
    else if(index===3)el(S.isRunning?'btn-pause':'btn-run').click();
    update(true);
  });
  el('btn-save-run')?.addEventListener('click',save);
  el('quick-import')?.addEventListener('click',()=>el('file-input').click());
  el('btn-import-model')?.addEventListener('click',()=>el('file-input').click());
  for(const [name,{button:id}] of Object.entries(tests)) {
    el(id)?.addEventListener('click',async()=>{
      if(S.isMeshing || S.isImporting) return;
      // Paint the busy state before the launcher is replaced or any layer,
      // camera or context work begins. The same flag guards duplicate
      // selection and import throughout this handoff.
      if(!S.layers.length && document.body.classList.contains('launch-view')){
        S.isMeshing=true;
        try {
          update(true);
          await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
        } finally { S.isMeshing=false; }
      }
      try {
        el('demo-select').value=name;
        const loaded=await demo(name);
        if(loaded && S.layers.length) el('btn-mesh').click();
        closePanels();
      } finally {
        update(true);
        el(id).dispatchEvent(new Event('example-loaded'));
      }
    });
  }
  el('workflow-next')?.addEventListener('click',()=>{
    if(!current||current.disabled)return;
    if(!S.layers.length){step('cell');el('file-input').click();}
    else if(!S.tetMesh||current.title==='Mesh resolution changed'){step('cell');el('btn-mesh').click();}
    else if(current.action==='Review results')reviewResults();
    else if(current.kind==='success'){save();reviewResults();}
    else if(S.isRunning)el('btn-pause').click();
    else if(current.kind==='warning'||current.kind==='error')step(current.step);
    else if(current.action==='Review setup')step('solve');
    else el('btn-run').click();
    update(true);
  });
  document.addEventListener('keydown',e=>{
    if(e.defaultPrevented||e.isComposing||
        document.querySelector('dialog[open], #analyse-modal:not(.hidden), #material-modal-backdrop:not(.hidden)'))return;
    if(e.key==='Escape') {
      const menu=el('more-actions');
      if(menu?.open){menu.open=false;menu.querySelector('summary').focus();}
      else if(document.body.matches('.setup-open,.results-open'))closePanels(true);
      else if(document.body.classList.contains('focus-mode')){focusView(false);el('btn-focus').focus();}
      return;
    }
    if(e.ctrlKey||e.metaKey||e.altKey||e.target.closest('input,textarea,select,[contenteditable="true"]'))return;
    if(e.key.toLowerCase()==='f' && S.layers.length){e.preventDefault();if(!e.repeat)fit();}
    if(e.key===' '&&e.target===el('viewport-canvas')){
      e.preventDefault();
      if(!e.repeat)el(S.isRunning?'btn-pause':'btn-run').click();
    }
  });
  // Confirm only actions that erase the current workspace or live response.
  for(const [id,question,hasData] of [
    ['btn-clear','Clear this assembly and its live results? Saved comparison runs will stay.',()=>S.layers.length],
    ['btn-load-demo','Replace this assembly with the selected test? Save the current run first if you need it.',()=>S.layers.length],
    ['btn-reset','Reset the deformation and clear the live trajectory? Saved comparison runs will stay.',()=>S.rocSamples.length||S.solver?.staticActive||S.solver?.totalSteps||S.solver?.converged],
  ]) el(id)?.addEventListener('click',e=>{
    if(hasData()&&!confirm(question)){e.preventDefault();e.stopImmediatePropagation();}
  },true);
  document.addEventListener('click',e=>{
    const menu=el('more-actions');
    if(menu?.open&&(!menu.contains(e.target)||e.target.closest('button'))){
      const restore=menu.contains(document.activeElement);
      menu.open=false;
      if(restore)menu.querySelector('summary').focus();
    }
    queueMicrotask(()=>update(true));
  });
  document.addEventListener('change',()=>queueMicrotask(()=>update(true)));
  document.addEventListener('input',()=>queueMicrotask(()=>update(true)));
  new ResizeObserver(()=>{resize();drawChart();}).observe(el('viewport-canvas'));
  new ResizeObserver(()=>drawChart()).observe(el('roc-canvas'));

  function update(force=false) {
    if(!force&&performance.now()-last<150)return;
    last=performance.now();
    const sol=S.solver;
    const key=S.layers.map(l=>l.geometry.uuid+':'+l.geometry.attributes.position.version).join(',');
    if(key!==dimensionKey||!S.layers.length){dimensionKey=key;dimensionText=S.layers.length?dimensions():'No model loaded';put('model-dimensions',dimensionText);}
    const active=S.shells.filter(s=>s.active&&s.kind!=='unclassified');
    const gasDirty=!!document.querySelector('.gas-form[data-dirty]');
    const invalid=!!S.pressureInputError||Array.from(document.querySelectorAll('.shell-pressure')).some(e=>!e.disabled&&!e.closest('.shell-constant-params.hidden')&&(!e.validity.valid||e.value.trim()===''));
    const loadInput=el('fixture-load');
    const invalidOutput=!outputLoadInputState(el('fixture-mode').value==='loaded',loadInput.value,loadInput.validity.valid).valid;
    const staleMesh=!!S.tetMesh&&S.meshedResolution!=null&&Number(el('mesh-res').value)!==S.meshedResolution;
    // A draft change must not relabel the result of the previous study.
    // Restore access if the user restores the original settings before Run.
    const changed=!!sol && S._lastRunSolver===sol && S._lastRunSignature!==runConfigurationSignature();
    const draft=Array.from(document.querySelectorAll('.shell-pressure')).some(input=>
      !input.disabled&&!input.closest('.shell-constant-params.hidden')&&
      input.valueAsNumber!==S.shells.find(s=>s.id===Number(input.dataset.shell))?.pressureKPa);
    S.pendingResultEdit=changed||invalid||draft||gasDirty||invalidOutput||staleMesh;
    const settled=sol?.converged&&!S.pendingResultEdit;
    const limit=!!S.conformingCase && sol?.totalSteps >= S.conformingCase.run.maxSteps;
    const busy=S.isImporting||S.isMeshing;
    updateStackUI?.(!!settled&&!busy&&!S.isRunning&&!sol?._collapseDetected);
    const canResume=!changed&&!draft&&!limit&&!sol?._collapseDetected&&(sol?.totalSteps||sol?.staticActive)&&!sol.converged;
    const ramping=loadReadiness(sol).ramping;
    const criticalCount=(S.meshWarnings||[]).filter(w=>w.severity==='critical').length;
    current=workflowState({models:S.layers.length,mesh:!!S.tetMesh,meshing:S.isMeshing,importing:S.isImporting,staleMesh,invalid,gasDirty,invalidOutput,inputError:S.pressureInputError,critical:criticalCount,
      limit,failed:sol?._collapseDetected,accepted:settled,running:S.isRunning,ramping,
      steps:sol?.totalSteps||sol?.staticActive||0,pins:S.pinnedNodes.size,
      loaded:active.some(s=>s.sourceKind!=='constant'||s.pressureKPa!==0)||(el('fixture-mode').value==='loaded'&&Number(el('fixture-load').value)!==0)});
    if(!busy&&!limit&&(changed||draft)&&!S.isRunning&&!invalid&&!invalidOutput&&!gasDirty&&!staleMesh&&sol&&!sol._collapseDetected){
      current={kind:'ready',title:'Setup changed',detail:'Run the updated study to replace the previous response.',action:'Review setup',step:'solve'};
    }
    if(!busy&&!changed && sol?.staticActive && !sol.converged && !['error','warning'].includes(current.kind)) {
      current.title=S.isRunning?'Solving static equilibrium':'Static solve paused';
      current.detail=S.isRunning?'Minimizing energy. Trial shapes are not accepted results.':'Resume to finish the current load increment.';
    }
    const warnings=S.meshWarnings||[];
    const warningCount=warnings.filter(w=>w.severity!=='info').length;
    const infoCount=warnings.length-warningCount;
    const plainCount=warningCount-criticalCount;
    const summary=[criticalCount&&`${criticalCount} critical mesh ${criticalCount===1?'problem':'problems'}`,
      plainCount&&`${plainCount} ${criticalCount?'':'mesh '}warning${plainCount===1?'':'s'}`,
      infoCount&&`${infoCount} ${warningCount?'':'mesh '}note${infoCount===1?'':'s'}`].filter(Boolean).join(' · ');
    // Open the list once for each new mesh that has a critical problem.
    if(warnings!==lastWarnings){lastWarnings=warnings;if(criticalCount&&el('setup-alerts'))el('setup-alerts').open=true;}
    if(!changed&&!draft&&current.kind==='ready'&&warningCount)current.detail=`Review ${warningCount} mesh warning${warningCount===1?'':'s'} at the top of the setup panel.`+
      (current.detail.startsWith('No active load')?' No active load is set.':'');
    put('workflow-title',current.title);put('workflow-detail',current.detail);
    put('workflow-badge',({idle:canResume?'Paused':'Setup',ready:'Ready',busy:S.isImporting?'Opening':S.isMeshing?'Meshing':'Running',warning:limit?'Stopped':'Review',error:'Stopped',success:'Accepted'})[current.kind]);
    put('workflow-next',current.action);
    el('workflow-banner').dataset.state=current.kind;
    el('workflow-banner').dataset.action=current.action;
    el('workflow-next').disabled=!!current.disabled;
    S.syncLauncher?.();
    if(busy){
      put('workspace-activity',current.title+'…');
      activity.hidden=!!el('workflow-title').getClientRects().length;
    } else activity.hidden=true;
    el('empty-state')?.classList.toggle('hidden',S.layers.length>0);
    const run=el('btn-run');
    run.disabled=!S.tetMesh||!!S.isMeshing||!!S.isImporting||S.isRunning||staleMesh||invalid||gasDirty||invalidOutput||!!sol?._collapseDetected||(!!settled && S.conformingCase?.run.stopAtEquilibrium !== false)||limit;
    put('btn-run',S.isRunning?'Running…':canResume?'Resume':'Run');
    run.title=limit?'Case step limit reached. Reset deformation to run again.':S.isRunning?'Solver running':canResume?'Resume the paused simulation':'Start the simulation';
    el('btn-pause').disabled=!S.isRunning;
    el('btn-fit').disabled=!S.layers.length;
    const trial=!!sol?.staticActive&&!currentStaticResult(sol);
    el('btn-save-run').disabled=S.pendingResultEdit||trial||(!sol?.totalSteps&&!currentStaticResult(sol)?.converged)||!S.rocSamples.length||S.isRunning;
    el('btn-roc-export').disabled=S.pendingResultEdit||trial||!S.rocSamples.length;
    el('btn-roc-reset').disabled=!S.rocSamples.length;
    if(current.kind==='success'&&el('btn-save-run').disabled){
      current.action='Review results';
      put('workflow-next',current.action);
      el('workflow-banner').dataset.action=current.action;
    }
    el('btn-analyse-save').disabled=el('btn-save-run').disabled;
    el('btn-analyse-export').disabled=!S.savedRuns.length;
    el('btn-analyse-clear').disabled=!S.savedRuns.length;
    el('btn-analyse').setAttribute('aria-label',`Compare saved runs (${S.savedRuns.length})`);
    el('btn-analyse').title=`Compare ${S.savedRuns.length} saved ${S.savedRuns.length===1?'run':'runs'}`;
    el('setup-alerts')?.classList.toggle('hidden',!warnings.length);
    put('setup-alert-summary',summary);
    if(el('setup-alerts'))el('setup-alerts').dataset.severity=warnings.some(w=>w.severity==='critical')?'critical':warningCount?'warning':'info';
    const currentStep=document.querySelector('.pipe-step.active')?.dataset.step;
    const stage=stages.indexOf(currentStep);
    if(el('setup-nav'))el('setup-nav').hidden=stage<0;
    if(el('setup-back'))el('setup-back').disabled=stage<=0;
    put('setup-next',stage===0&&staleMesh?'Rebuild mesh':stage===0&&!S.tetMesh?(S.layers.length?'Build mesh':'Import STL'):stage<3?`Next: ${['','Pressure','Supports','Run'][stage+1]}`:S.isRunning?'Pause':settled||limit?'Review results':canResume?'Resume':'Run');
    if(el('setup-next'))el('setup-next').disabled=!!S.isMeshing||!!S.isImporting||(stage>0&&!S.tetMesh)||(stage===3&&!S.isRunning&&!settled&&!limit&&run.disabled);
    const count=S.layers.length;
    put('review-geometry',S.conformingCase?S.conformingCase.name+' · '+dimensionText.replace('Assembly: ',''):count?`${count} ${count===1?'part':'parts'} · ${dimensionText.replace('Assembly: ','')}`:'No models');
    put('review-materials',count?S.layers.map((l,i)=>sol?.materials?.[i]?.provenance?.name || materialName(l.materialKey,S.customMaterials)).join(' + '):'Assign a material to each part');
    put('review-mesh',S.tetMesh?`${sol?.elementType==='hex'?sol.H.toLocaleString()+' H8':S.tetMesh.tetCount.toLocaleString()+' T4'} elements · ${S.conformingCase?'imported conforming T4':(S.tetMesh.voxelSize*1000).toFixed(2)+' mm voxels'}${staleMesh?' · rebuild required':''}`:'Mesh required');
    put('review-pressure',active.length?active.map(s=>`#${s.id}: ${s.sourceKind==='constant'?s.pressureKPa+' kPa':s.sourceKind==='gas-amount'?'gas circuit '+s.sourceParams.gasCircuitId:'time-varying'}`).join(' · '):'No pressure surfaces active');
    put('review-supports',`${el('pin-axis').selectedOptions[0].text} · ${S.pinnedNodes.size} fixed nodes`);
    const fixture=el('fixture-mode').value;
    const m=S.actuatorMeasure?.mesh===S.tetMesh?S.actuatorMeasure?.definition:null;
    const axis=m?.axis || '+x';
    const tipIssue=tipWarning(m?.tip,S.pinnedNodes);
    put('review-output',m?fixtureSummary(axis,el('fixture-axis').value,fixture,loadInput.valueAsNumber):'Build a mesh to identify the output');
    put('measurement-note',m?`Output on ${axisLabel(axis)} · ${m.tip.nodes.length} nodes. Positive stroke means extension.`:'Build a mesh to identify the output.');
    put('tip-warning',tipIssue);
    el('tip-warning').hidden=!tipIssue;
    put('fixture-note',fixture==='blocked'?'Locks one coordinate per output node. Blocked force is the force on the restraint.':
      fixture==='loaded'?'Distributes the total load across the output nodes using reference area weights.':
        'No added restraint or force at the output.');
    for(const [buttonId,inputId] of [['view-reference','opt-original'],['view-edges','opt-edges'],['view-pressure','opt-cavity']]){
      el(buttonId)?.setAttribute('aria-pressed',String(el(inputId).checked));
      if(el(buttonId))el(buttonId).disabled=!S.tetMesh;
    }
    const imported=Boolean(S.conformingCase);
    el('btn-save-case').hidden=!imported;
    el('btn-save-case').disabled=!imported||gasDirty||S.isRunning||S.isMeshing||S.isImporting;
    el('btn-mesh').disabled=imported||!!S.isMeshing||!!S.isImporting||!S.layers.length;
    el('btn-import-model').disabled=imported||!!S.isMeshing||!!S.isImporting;
    el('btn-case-import').disabled=!!S.isMeshing||!!S.isImporting;
    el('btn-load-demo').disabled=!!busy;
    el('btn-clear').disabled=!!busy;
    el('btn-reset').disabled=!!busy||!sol;
    el('mesh-res').disabled=imported||!!busy;
    el('unit-select').disabled=imported;
    el('pin-depth').disabled=['case','none'].includes(el('pin-axis').value);
    el('pin-depth').closest('.field').hidden=el('pin-depth').disabled;
    el('char-slider').disabled=Boolean(S.gasCircuits?.length);
    if(S.gasCircuits?.length){el('char-slider').value='1';put('char-val','gas inventory');}
    else put('char-val',el('char-slider').value);
    const points=el('char-slider').valueAsNumber;
    const hasTarget=active.some(s=>s.sourceKind==='constant'&&s.pressureKPa!==0);
    put('sweep-note',S.gasCircuits?.length?'Gas inventory controls the load. Pressure sweeps are unavailable.':
      !hasTarget?'A sweep needs an active nonzero constant pressure.':
      points===1?'One target. Increase for a pressure–response curve.':
      `Start at ${Number((100/points).toFixed(2))}% of each constant target. End at 100% after ${points} equilibrium checks.`);
    const hex=sol?sol.elementType==='hex':el('element-select').value==='hex';
    put('element-note',hex?'One hexahedron per voxel. Mean dilatation reduces locking in nearly incompressible solids. Check a finer mesh.':
      (imported?'This case supplies its own T4 mesh. ':'Six tetrahedra per voxel. ')+'Linear interpolation can overestimate stiffness near incompressibility. Check mesh sensitivity.');
    el('fbar-toggle').disabled=hex;
    put('fbar-note',hex?'H8 already averages dilatation. Select T4 to use F-bar.':
      sol?._fbarAutoDisabled?'F-bar was requested. Pressure oscillations triggered P1 at step '+sol._fbarAutoDisableStep+'. Reset to retry F-bar.':'');
    put('contact-note',sol?.contact?'':'Contact needs at least two separate bodies. Walls and folds of one body are not checked.');
    const method=methodAdvice({hex,imported,gas:!!S.gasCircuits?.length,
      variable:active.some(s=>s.sourceKind&&s.sourceKind!=='constant'),
      fbar:sol?._fbarAutoDisabled ? false : el('fbar-toggle').checked,direct:el('static-toggle').checked,
      newton:el('static-method').value==='newton',contact:sol?.useContact});
    put('method-title',method.title);
    put('method-note',method.detail);
    el('static-method-field').hidden=!method.useStatic;
    el('static-method').disabled=!method.useStatic;
    const result=resultStatus(sol,S.isRunning), diagnostics=convergenceDiagnostics(sol);
    put('result-method',resultMethod(sol,S.isRunning));
    // A fresh mesh or a rebuilt material cannot inherit the preceding fields.
    if (!sol || (!sol.totalSteps&&!sol.staticActive&&!currentStaticResult(sol)&&!sol._collapseDetected&&!S.conformingCase?.initialPositions)) {
      for (const id of ['ro-stroke','ro-drift','ro-tip-angle','ro-output-force','ro-umax','ro-jmin','ro-jmax','ro-vmmean','ro-vmmax','ro-inv']) put(id,'—');
    }
    for(const id of ['result-kinetic-check','result-motion-check','result-hold-check','stat-time','stat-steps','stat-ke','stat-relative-ke','stat-motion','stat-hold']){
      el(id).closest('.kv-row').hidden=!!diagnostics.static;
    }
    put('result-criteria',diagnostics.static?'The residual is dimensionless. Verify the response on a finer mesh and against measured data.':
      'The first three checks are dimensionless. All three must stay below their limits together.');
    put('stress-note',hex?'Each H8 stress averages eight Gauss points. Mean and peak use these element values at the last force evaluation.':
      'Mean and peak use one stress per T4 at the last force evaluation. Each element has equal weight.');
    if(limit && !sol.converged && !sol._collapseDetected){
      result.title='Case step limit reached';
      result.detail=Number.isInteger(sol.acceptedPlateauIndex)
        ? 'This pressure point passed equilibrium checks. The full sweep is incomplete.'
        : 'The last step is preliminary. Export the trajectory or change the case step limit before running again.';
    }
    if(S.pendingResultEdit&&(sol?.converged||Number.isInteger(sol?.acceptedPlateauIndex))) {
      result.title='Previous equilibrium';
      result.detail='This shape belongs to the preceding setup. Restore those settings or run the updated study.';
      result.state='preliminary';
    }
    if(staleMesh)result.detail+=' This result uses the previous mesh resolution. Rebuild to apply the change.';
    if(invalid)result.detail+=` ${S.pressureInputError || 'The pressure entry is invalid.'} The edit has not been applied; the previous load is retained.`;
    if(invalidOutput)result.detail+=' The output load entry is invalid. The edit has not been applied; the previous load is retained.';
    const footer=resultFooter(S,!el('btn-save-run').disabled,el('sb-mode').textContent);
    if(footer){
      const [mode,message]=footer;
      put('sb-mode',mode);
      put('sb-status',message);
      put('stat-status',mode);
      const bar=el('sb-mode').parentElement;
      bar.classList.remove('running');
      bar.classList.toggle('error',mode==='STOPPED');
    }
    put('result-status',result.title);put('result-status-detail',result.detail);
    el('result-status')?.closest('.result-state')?.setAttribute('data-state',result.state);
    put('result-diagnostics-detail',diagnostics.explanation);
    for(const key of ['force','kinetic','motion']){
      const id=`result-${key}-check`;put(id,diagnostics.checks[key].text);
      if(el(id))el(id).dataset.check=diagnostics.checks[key].passed?'pass':sol?.totalSteps?'wait':'idle';
    }
    put('result-hold-check',diagnostics.hold);put('result-load-check',diagnostics.load.label);put('result-invalid-check',diagnostics.invalid);
    const sweep=sweepDescription(sol);
    put('ro-plateau-pressure',sweep.plateau);
    if(el('ro-plateau-pressure')){el('ro-plateau-pressure').hidden=!sweep.plateau;el('ro-plateau-pressure').classList.toggle('hidden',!sweep.plateau);}
    put('response-heading',S.plotActuatorMode==='linear'?'Linear response':'Bending response');
    const target=active.reduce((p,s)=>Math.abs(Number(s.pressureKPa))>Math.abs(p)?Number(s.pressureKPa):p,0);
    const hasGas=Boolean(S.gasCircuits?.length);
    put('ro-target-label',hasGas?'Loading':S.pendingResultEdit?'Setup target':'Final target');
    put('ro-target-pressure',hasGas?'Gas amount':active.some(s=>s.sourceKind!=='constant')?'Time-varying':`${target.toFixed(2)} kPa`);
    const linear=S.plotActuatorMode==='linear';
    el('stroke-metric')?.classList.toggle('metric-primary',linear);
    el('rotation-metric')?.classList.toggle('metric-primary',!linear);
    el('force-metric')?.classList.toggle('hidden',fixture!=='blocked');
    const direction=axisLabel(axis);
    const reference=linear?`Stroke along ${direction} · positive for extension, negative for contraction.`:
      S.plotQuantity==='rotation'?`Unsigned angle from ${direction} to the output normal. Lateral travel is relative to the base.`:
      `Curvature uses three probe points. Tip rotation measures the output normal from ${direction}.`;
    const restraint=el('fixture-axis').value;
    put('metric-helper',m?reference+(fixture==='blocked'?' Force acts on the restraint along '+(restraint==='auto'?direction:axisLabel(restraint))+'.':''):'');
    document.querySelector('.pressure-disclosure')?.classList.toggle('hidden',active.length<2);
    el('fixture-direction-field')?.classList.toggle('hidden',fixture==='free');
    el('fixture-load-field')?.classList.toggle('hidden',fixture!=='loaded');
    el('fixture-load').disabled=fixture!=='loaded';
    el('fixture-axis').disabled=fixture==='free';
    el('fbar-blend-slider').disabled=hex||!el('fbar-toggle').checked;
    const contact=sol?.contact, activeContact=Boolean(sol?.useContact && contact);
    const automaticContact=el('contact-penalty-mode').value==='auto';
    el('contact-toggle').disabled=!contact;
    el('contact-penalty-mode').disabled=!contact;
    el('contact-k-slider').disabled=!activeContact || automaticContact;
    el('contact-manual-field').hidden=automaticContact;
    el('contact-auto-info').hidden=!automaticContact;
    el('contact-readouts').hidden=!activeContact;
    if(activeContact){
      put('ro-contact-stiffness',contact.stiffness.toExponential(2)+' N/m');
      const evaluated=contact.diagnostics().evaluated && (sol.totalSteps>0 || currentStaticResult(sol)) && !sol._collapseDetected;
      put('ro-contact-count',evaluated ? String(contact.lastContactCount) : 'Awaiting assembly');
      put('ro-contact-overlap',evaluated ? (contact.lastMaxPenetration*1000).toPrecision(4)+' mm' : '—');
    }
    // A draft, restoration or reset changes the interpretation of all
    // result actions. Refresh them together, outside the live-data throttle.
    const evidence=[!!sol,!!sol?.converged,!!S.pendingResultEdit,!!sol?._collapseDetected,!!limit].join('/');
    if(evidence!==lastEvidence){
      lastEvidence=evidence;
      S.syncResultUI?.();
    }
    document.querySelectorAll('.pipe-step').forEach(button=>button.setAttribute('aria-current',button.classList.contains('active')?'step':'false'));
    document.querySelectorAll('.roc-mode-btn').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.mode===S.plotQuantity)));
  }
  update(true);
  return update;
}
