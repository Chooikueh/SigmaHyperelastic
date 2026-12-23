// Workbench editing uses µmol and mL. Stored configurations and solver calls use SI.
const element = (tag, text) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
};

export function renderGasEditor(panel, state, commit) {
  panel.replaceChildren();
  const cavities = state.shells.filter(shell => shell.kind === 'cavity');
  if (!cavities.length) return;
  const specs = state.gasCircuits;
  const owner = new Map();
  for (const spec of specs) for (const id of spec.shellIds) owner.set(id,spec.id);

  function editor(spec) {
    const isNew = !spec;
    const other = new Set(cavities.filter(s => owner.has(s.id) && owner.get(s.id) !== spec?.id).map(s => s.id));
    const form = element('form');
    form.className = 'gas-form';
    const fieldset = element('fieldset');
    fieldset.append(element('legend','Connected cavities'));
    const boxes = new Map();
    for (const shell of cavities) {
      const label = element('label');
      const check = element('input');
      check.type = 'checkbox';
      check.checked = spec ? spec.shellIds.includes(shell.id) : shell===cavities.find(c=>!other.has(c.id));
      check.disabled = other.has(shell.id);
      boxes.set(shell.id,check);
      label.append(check,document.createTextNode(' '+(shell.caseName || 'Cavity #'+shell.id)));
      fieldset.append(label);
    }
    form.append(fieldset);
    function numeric(title,value,min,required=true,parent=form) {
      const label = element('label',title), input = element('input');
      input.type='number';input.step='any';input.required=required;
      if (min !== null) input.min=String(min);
      if (value !== null && value !== undefined) input.value=String(value);
      label.append(input);parent.append(label);return input;
    }
    const cfg = spec?.options || {};
    // Show common converted values such as 30 mL without a trail of binary
    // rounding noise. Retain the exact SI quantity when the field is untouched.
    const display=value=>Number(value.toPrecision(15));
    const head = numeric('Headspace (mL)',display((cfg.headspaceM3??0)*1e6),0);
    const liquid = numeric('Liquid occupying cavity (mL)',display((cfg.liquidVolumeM3??0)*1e6),0);
    const t = numeric('Gas temperature (K)',cfg.temperatureK??303.15,0.000001);
    const amb = numeric('Ambient pressure (kPa absolute)',display((cfg.ambientPressurePa??101325)/1e3),0.000001);
    const initial = numeric('Initial gas (µmol, blank = ambient at reference volume)',cfg.initialMoles == null ? null : display(cfg.initialMoles*1e6),0,false);
    const source=element('select'), sourceLabel=element('label','Gas source');
    for(const [value,title] of [['dose','Prescribed amount'],['fermentation','Fermentation CO₂ model'],...(cfg.moleHistory?[['history','Imported mole history']]:[])]) {
      const option=element('option',title);option.value=value;source.append(option);
    }
    source.value=cfg.moleHistory?'history':cfg.fermentation?'fermentation':'dose';
    sourceLabel.append(source);form.append(sourceLabel);
    const doseFields=element('div'), fermentationFields=element('div');
    const dose=numeric('Total gas added (µmol)',display((cfg.addedMoles??0)*1e6),null,true,doseFields);
    // An existing inventory without a ramp is an instantaneous dose. Merely
    // editing headspace must not silently change its loading history.
    const duration=numeric('Dose ramp (simulation seconds)',cfg.rampSeconds??(isNew?0.01:0),0,true,doseFields);
    const f=cfg.fermentation||{};
    const yeast=numeric('Yeast concentration (g/L)',f.yeastConc??5,0,true,fermentationFields);
    const sugar=numeric('Sugar concentration (g/L)',f.sugarConc??40,0,true,fermentationFields);
    const volume=numeric('Culture volume (mL)',f.waterVolume??10,0.000001,true,fermentationFields);
    const temp=numeric('Culture temperature (°C)',f.temperature??(cfg.temperatureK??303.15)-273.15,-273.14,true,fermentationFields);
    const rate=numeric('Fermentation hours per simulation second',f.timeScale??50,0.000001,true,fermentationFields);
    const note=element('p','The model supplies gross CO₂ over 12 modeled hours and then holds its final amount. Culture volume controls yield. Enter the liquid that occupies the closed cavity separately. The growth constants are uncalibrated defaults. Gas follows cell growth only, so the amount falls as the yeast concentration approaches the carrying capacity set by sugar (about 8.3 g/L yeast at 40 g/L sugar) and stays near zero above it.');note.className='hint-sm';fermentationFields.append(note);
    const history=element('p','The time and amount pairs come from the case JSON.');history.className='hint-sm';
    form.append(doseFields,fermentationFields,history);
    function showSource() {
      doseFields.hidden=source.value!=='dose';fermentationFields.hidden=source.value!=='fermentation';
      for(const input of [dose,duration])input.disabled=doseFields.hidden;
      for(const input of [yeast,sugar,volume,temp,rate])input.disabled=fermentationFields.hidden;
      history.hidden=source.value!=='history';
    }
    source.addEventListener('change',showSource);showSource();
    if (state.conformingCase?.initialPositions) {
      const p=element('p','This case starts from a deformed shape. The initial gas inventory sets its starting pressure.');p.className='hint-sm';form.append(p);
    }
    const feedback = element('p');feedback.className='hint-sm';feedback.setAttribute('role','status');
    const apply = element('button',isNew?'Create gas circuit':'Apply gas settings');apply.type='submit';apply.className='btn btn-primary';
    const discard = element('button','Discard edits');discard.type='button';discard.className='btn btn-ghost';discard.hidden=true;
    discard.addEventListener('click',()=>form.replaceWith(editor(spec)));
    form.append(apply,discard,feedback);
    const values=()=>JSON.stringify([...form.querySelectorAll('input,select')].map(input=>
      input.type==='checkbox'?input.checked:input.value));
    const original=values();
    function edited() {
      const dirty=values()!==original;
      form.toggleAttribute('data-dirty',dirty);
      discard.hidden=!dirty;
      feedback.textContent=dirty?'Apply these edits or discard them to keep the previous settings.':'';
    }
    form.addEventListener('input',edited);
    form.addEventListener('change',edited);
    function otherEdits() {
      if (![...panel.querySelectorAll('.gas-form[data-dirty]')].some(f=>f!==form)) return false;
      feedback.textContent='Another circuit has unapplied edits. Discard one set of edits before continuing.';
      return true;
    }
    form.addEventListener('submit',event=>{
      event.preventDefault();
      if (otherEdits()) return;
      // Checkboxes follow the display order, which need not be the order of
      // the connected regions in the original case and recorded gas volumes.
      const previous = spec?.shellIds ?? [];
      const shellIds = previous.filter(id=>boxes.get(id)?.checked);
      for (const [key,input] of boxes) if (input.checked && !previous.includes(key)) shellIds.push(key);
      if (!shellIds.length){feedback.textContent='Select at least one cavity.';return;}
      let id=spec?.id;
      if (isNew) {let n=1;while(specs.some(s=>s.id==='Gas '+n))n++;id='Gas '+n;}
      const readSI=(input,previous)=>previous!=null && input.valueAsNumber===display(previous*1e6) ? previous : input.valueAsNumber/1e6;
      const options={...cfg,temperatureK:t.valueAsNumber,
        ambientPressurePa:amb.valueAsNumber===display((cfg.ambientPressurePa??101325)/1e3) ? (cfg.ambientPressurePa??101325) : amb.valueAsNumber*1e3,
        headspaceM3:readSI(head,cfg.headspaceM3),liquidVolumeM3:readSI(liquid,cfg.liquidVolumeM3)};
      if (!initial.value.trim())delete options.initialMoles;else options.initialMoles=readSI(initial,cfg.initialMoles);
      delete options.moleHistory;delete options.fermentation;delete options.addedMoles;delete options.rampSeconds;
      if(source.value==='dose'){
        options.addedMoles=readSI(dose,cfg.addedMoles);options.rampSeconds=duration.valueAsNumber;
      }else if(source.value==='fermentation'){
        options.fermentation={...f,yeastConc:yeast.valueAsNumber,sugarConc:sugar.valueAsNumber,waterVolume:volume.valueAsNumber,temperature:temp.valueAsNumber,timeScale:rate.valueAsNumber};
      }else options.moleHistory=cfg.moleHistory;
      const change={id,shellIds,options};
      try {commit(isNew ? [...specs,change] : specs.map(s=>s.id===id?change:s));}
      catch(error){feedback.textContent=error.message;}
    });
    if (spec) {
      const remove = element('button','Disconnect circuit');remove.type='button';remove.className='btn btn-ghost';
      remove.addEventListener('click',()=>{if (otherEdits()) return;try{commit(specs.filter(s=>s.id!==spec.id));}catch(error){feedback.textContent=error.message;}});
      form.insertBefore(remove,feedback);
    }
    return form;
  }
  for(const spec of specs){
    const detail=element('details');detail.className='advanced';
    const summary=element('summary',spec.id+' · '+spec.shellIds.length+' '+(spec.shellIds.length===1?'cavity':'connected cavities'));
    const readout=element('p');readout.className='hint-sm';readout.dataset.gasReadout=spec.id;
    detail.append(summary,editor(spec));panel.append(detail,readout);
  }
  if (cavities.some(shell=>!owner.has(shell.id))) {
    const details=element('details');details.className='advanced';
    details.append(element('summary','Connect cavities to a gas inventory'),editor(null));panel.append(details);
  }
  refreshGasReadouts(panel,state.solver);
}
export function refreshGasReadouts(panel,solver){
  const outputs=panel.querySelectorAll('[data-gas-readout]');
  if(!outputs.length || !solver)return;
  let states;
  try{states=solver.getGasCircuitStates();}catch{states=[];}
  for(const node of outputs){
    const gas=states.find(s=>s.id===node.dataset.gasReadout);
    node.textContent=gas?.valid === false ? 'Gas state unavailable: '+gas.error : gas ? `${(gas.pressurePa/1000).toFixed(3)} kPa gauge · ${(gas.totalMoles*1e6).toFixed(3)} µmol · ${(gas.gasVolumeM3*1e6).toFixed(3)} mL gas` : 'Gas state unavailable';
  }
}
