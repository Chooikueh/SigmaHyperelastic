import { FieldFrameRecorder, frameRotationCSV } from '../results/field-frames.js';
import { currentStaticResult } from '../results/result-metadata.js';
import { APP_VERSION } from '../app-info.js';

function download(blob, filename) {
  const url=URL.createObjectURL(blob), link=document.createElement('a');
  link.href=url; link.download=filename;
  document.body.append(link); link.click(); link.remove();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
}

export function installFieldRecording({state,getNodeSets}) {
  const panel=document.getElementById('field-recording-panel');
  if (!panel) throw Error('Field recording panel is missing.');
  panel.innerHTML=`<details class="demo-section">
    <summary>Record whole-mesh history</summary>
    <div class="field"><label for="field-frame-dt">Interval (ms, solver clock)</label>
      <input type="number" id="field-frame-dt" required aria-describedby="field-frame-budget field-frame-feedback" min="0" step="any" value="1"></div>
    <p class="hint-sm" id="field-frame-budget"></p>
    <button type="button" class="btn btn-ghost wide" id="field-frame-toggle">Start recording</button>
    <p class="hint-sm" id="field-frame-status"></p>
    <div class="field" id="field-replace" hidden>
      <p class="hint-sm">Replace the recorded frames? Download the current history first if you need it.</p>
      <button type="button" class="btn btn-ghost" id="field-keep">Keep history</button>
      <button type="button" class="btn btn-ghost" id="field-replace-confirm">Replace frames</button>
    </div>
    <button type="button" class="btn btn-ghost wide" id="field-frame-export">Download field history (.json)</button>
    <details class="demo-section"><summary>Measure rotation between node sets</summary>
      <div class="field"><label for="field-frame-from">From set</label><select id="field-frame-from"></select></div>
      <div class="field"><label for="field-frame-to">To set</label><select id="field-frame-to"></select></div>
      <p class="hint-sm">Each set needs three non-collinear nodes. The CSV gives the relative rotation vector and fit errors for every saved frame.</p>
      <button type="button" class="btn btn-ghost wide" id="field-frame-csv">Download rotation history (.csv)</button>
      <details class="demo-section"><summary>Add a measurement set</summary>
        <div class="field"><label for="field-set-name">Set name</label><input type="text" id="field-set-name"></div>
        <div class="field"><label for="field-set-ids">Node IDs (comma-separated, starting at 0)</label><input type="text" id="field-set-ids"></div>
        <button type="button" class="btn btn-ghost wide" id="field-set-add">Add set to recording</button>
      </details>
    </details><p role="status" class="hint-sm" id="field-frame-feedback"></p>
  </details>`;
  const el=id=>panel.querySelector('#'+id);
  const toggle=el('field-frame-toggle'), json=el('field-frame-export'), csv=el('field-frame-csv'),
    interval=el('field-frame-dt'), status=el('field-frame-status'), feedback=el('field-frame-feedback'),
    from=el('field-frame-from'), to=el('field-frame-to'), add=el('field-set-add');
  const replace=el('field-replace');
  const intervalError=()=>{
    const invalid=!Number.isFinite(interval.valueAsNumber) || !(interval.valueAsNumber/1000>0);
    interval.setAttribute('aria-invalid',String(invalid));
    return invalid?'Enter an interval greater than 0 ms.':'';
  };
  interval.oninput=()=>{feedback.textContent=intervalError();};
  function dismissReplacement(){
    replace.hidden=true;
    toggle.setAttribute('aria-expanded','false');
  }
  toggle.setAttribute('aria-controls','field-replace');
  dismissReplacement();
  el('field-keep').onclick=()=>{dismissReplacement();toggle.focus();};
  let recorder=null, inputCase=Symbol('Initial');
  function config() {return state.conformingCase?.recording ?? {};}
  const trial=()=>state.solver?.staticActive && !currentStaticResult(state.solver);
  const available=()=>Boolean(state.tetMesh && state.solver && state.tetMesh===state.solver.mesh && !state.solver._collapseDetected && !trial());
  function fillSelectors(preferredPair=null) {
    const names=Object.keys(recorder?.nodeSets || {});
    for(const [select,defaultIndex] of [[from,0],[to,1]]) {
      const selected=select.value;
      select.replaceChildren(...names.map(name=>{
        const option=document.createElement('option'); option.value=name; option.textContent=name; return option;
      }));
      if (names.length) select.value=names.includes(selected)? selected:names[Math.min(defaultIndex,names.length-1)];
    }
    if(preferredPair && names.includes(preferredPair.from) && names.includes(preferredPair.to)) {
      from.value=preferredPair.from; to.value=preferredPair.to;
    }
  }
  function update() {
    const info=recorder?.status();
    if (!info?.active && inputCase!==state.conformingCase) {
      inputCase=state.conformingCase;
      interval.value=String(1e3*(config().intervalS ?? .001));
      interval.removeAttribute('aria-invalid');feedback.textContent='';
    }
    const cap=info?.active ? info.maxBytes : config().maxBytes??32*1048576;
    el('field-frame-budget').textContent='Record all node positions and velocities up to '+(cap/1048576).toLocaleString(undefined,{maximumSignificantDigits:4})+' MiB. Static solves record each accepted load point.';
    toggle.textContent=info?.active?'Stop recording':info?.frameCount?'Start new recording':'Start recording';
    toggle.title=info && !info.active ? 'A new recording replaces the previous history after the first frame is captured.' : '';
    toggle.disabled=!info?.active && !available();
    if(toggle.disabled) dismissReplacement();
    json.disabled=!info?.frameCount;
    from.disabled=to.disabled=!from.options.length;
    csv.disabled=!info?.frameCount || !from.value || !to.value || from.value===to.value;
    add.disabled=!info?.frameCount;
    interval.disabled=Boolean(info?.active);
    status.textContent=info ?
      `${info.frameCount} ${info.frameCount===1?'frame':'frames'} · ${(info.bytes/1048576).toFixed(1)} MiB. ${info.active?'Recording.':info.reason}` :
      (trial()?'Wait for the static load point to finish.':available()?'Ready to record.':'Build a mesh to start recording.');
  }
  function guarded(action) {
    return ()=>{
      try { feedback.textContent=''; action(); } catch(e) { feedback.textContent=e.message; }
      update();
    };
  }
  function changeRecording(confirmed){
    if(recorder?.status().active) {
      recorder.capture(state.solver,{force:true}); recorder.stop();
      feedback.textContent='Recording stopped. The history is ready to download.';
    } else {
      const message=intervalError();
      if(message) { dismissReplacement();interval.focus(); throw Error(message); }
      if (!available()) throw Error('No live solver is available.');
      if(recorder?.status().frameCount&&!confirmed){
        if(!replace.hidden){dismissReplacement();return;}
        replace.hidden=false;toggle.setAttribute('aria-expanded','true');el('field-keep').focus();return;
      }
      const sets=getNodeSets?.()||{}, keys=Object.keys(sets);
      const pairs=config().rotationPairs ?? (keys.length>=2?[{from:keys[0],to:keys[1]}]:[]);
      const rec=new FieldFrameRecorder(state.tetMesh,{intervalS:interval.valueAsNumber/1000,maxBytes:config().maxBytes,
        nodeSets:sets, rotationPairs:pairs});
      if (!rec.capture(state.solver,{force:true})) throw Error(rec.status().reason||'Could not record initial frame.');
      recorder=rec; fillSelectors(pairs[0]);
      dismissReplacement(); toggle.focus();
    }
  }
  toggle.addEventListener('click',guarded(()=>changeRecording(false)));
  el('field-replace-confirm').onclick=guarded(()=>{if(!replace.hidden)changeRecording(true);});
  from.addEventListener('change',update); to.addEventListener('change',update);
  json.addEventListener('click',guarded(()=>{
    download(recorder.toBlob(),`sigma-v${APP_VERSION}-field-frames.json`);
  }));
  csv.addEventListener('click',guarded(()=>{
    const text=frameRotationCSV(recorder,[{from:from.value,to:to.value}]);
    download(new Blob([text],{type:'text/csv'}),`sigma-v${APP_VERSION}-rotation.csv`);
  }));
  add.addEventListener('click',guarded(()=>{
    const name=el('field-set-name').value.trim(), raw=el('field-set-ids').value.trim();
    if(!name || !/^\d+(?:[\s,]+\d+)*$/.test(raw)) throw Error('Enter a set name and zero-based integer node IDs.');
    const ids=raw.split(/[\s,]+/).map(Number);
    recorder.addNodeSet(name,ids);
    fillSelectors();
    to.value=name;
    if(from.value===name && from.options.length>1) from.selectedIndex=0;
    feedback.textContent=`Added ${ids.length} nodes as ${name}. This set can measure every recorded frame.`;
  }));
  update();
  return {
    afterStep() {
      if (recorder?.status().active) {
        const count=recorder.frames.length;
        recorder.capture(state.solver);
        if(recorder.frames.length!==count || !recorder.status().active) update();
      }
    },
    reset() {
      dismissReplacement();
      if (recorder?.status().active && state.solver?._collapseDetected && state.solver===recorder.solver) {
        recorder.capture(state.solver,{force:true});
      }
      recorder?.stop('Setup changed. Recorded frames are available to download.');
      update();
    },
    update
  };
}
