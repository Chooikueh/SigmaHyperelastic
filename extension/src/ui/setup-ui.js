// The existing controls own all state transitions, validation and input units.
const iconPaths = {
  cell:'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5M12 12v10',
  mesh:'M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5M12 12v10M7.5 4.5l9 5v10M16.5 4.5l-9 5v10M3 12l9 5 9-5',
  cavity:'M2 16v4h20v-4M5 4v9m-3-3 3 3 3-3M12 4v9m-3-3 3 3 3-3M19 4v9m-3-3 3 3 3-3',
  bc:'M3 16h18M6 16l6-11 6 11M5 19l-2 2m7-2-2 2m7-2-2 2m7-2-2 2M14 4a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  solve:'M3 3v17h18M6 14l4-5 4 3 6-8M16 4h4v4',
  stack:'m12 2 10 5-10 5L2 7zM2 12l10 5 10-5M2 17l10 5 10-5',
  edit:'m4 15 12-12a1.4 1.4 0 0 1 2 0l3 3a1.4 1.4 0 0 1 0 2L9 20l-6 1zM14 5l5 5',
  download:'M12 3v12m-5-5 5 5 5-5M3 15v5h18v-5',
  close:'m6 6 12 12M6 18 18 6',
  add:'M5 12h14M12 5v14', subtract:'M5 12h14',
  back:'M20 12H4m7-7-7 7 7 7'
};
function icon(name){
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg'), path=document.createElementNS(ns,'path');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('class','setup-icon');
  path.setAttribute('d',iconPaths[name]);
  svg.append(path);return svg;
}

// Buttons move the same range control by exactly one native step. This keeps
// mouse, keyboard and touch adjustments on the same path as slider edits.
function addStepper(input,label){
  const row=document.createElement('div');
  row.className='range-controls';
  function action(increase){
    const button=document.createElement('button');
    button.type='button';
    button.setAttribute('aria-label',(increase?'Increase ':'Decrease ')+label);
    button.setAttribute('aria-controls',input.id);
    button.append(icon(increase?'add':'subtract'));
    button.addEventListener('click',()=>{
      if(input.disabled)return;
      const before=input.value;
      if(increase)input.stepUp();else input.stepDown();
      if(input.value===before)return;
      for(const event of ['input','change'])input.dispatchEvent(new Event(event,{bubbles:true}));
    });
    return button;
  }
  input.before(row);
  const down=action(false),up=action(true);
  row.append(down,input,up);
  const sync=()=>{
    down.disabled=input.disabled||input.valueAsNumber<=Number(input.min);
    up.disabled=input.disabled||input.valueAsNumber>=Number(input.max);
    input.style.setProperty('--range-fraction',100*(input.valueAsNumber-input.min)/(input.max-input.min)+'%');
  };
  input.addEventListener('input',sync);
  const observer=new MutationObserver(sync);
  observer.observe(input,{attributes:true,attributeFilter:['disabled','min','max']});
  // Some preset changes write the associated label and value directly.
  observer.observe(input.closest('.field').querySelector('.val'),{childList:true});
  sync();
}

export function installSetupUI({S}){
  const panel=document.getElementById('setup-panel');
  const find=selector=>panel.querySelector(selector);
  const cell=find('[data-pane=cell]');
  const tree=find('#model-tree');
  const parts=find('#layers-list');
  cell.id ||= 'pane-cell';
  for(const button of tree.querySelectorAll('button')){
    const step=button.dataset.step||'mesh';
    button.querySelector('i').replaceChildren(icon(step));
    if(!button.title)button.title=button.querySelector('span').textContent;
    const target=find('[data-pane='+(step==='mesh'?'cell':step)+']');
    target.id ||= 'pane-'+step;
    button.setAttribute('aria-controls',target.id);
  }
  function syncStage(){
    for(const b of tree.querySelectorAll('.pipe-step')){
      if(b.classList.contains('active'))b.setAttribute('aria-current','step');
      else b.removeAttribute('aria-current');
    }
  }
  new MutationObserver(syncStage).observe(tree,{subtree:true,attributes:true,attributeFilter:['class']});
  syncStage();
  find('#setup-back').prepend(icon('back'));
  find('#btn-demo-download').replaceChildren(icon('download'));
  for(const button of find('#setup-review').querySelectorAll('[data-review-step]')){
    button.title=button.getAttribute('aria-label');
    button.replaceChildren(icon('edit'));
  }
  // The mesh and material edit links should land on the setting they name.
  function reveal(el){
    el.scrollIntoView({block:'nearest'});
    if(!el.disabled)el.focus({preventScroll:true});
  }
  find('#review-mesh').closest('.review-row').querySelector('button').addEventListener('click',()=>{
    reveal(S.conformingCase?find('#mesh-stats'):find('#mesh-res'));
  });
  find('#review-materials').closest('.review-row').querySelector('button').addEventListener('click',()=>{
    const el=find('.layer-mat');if(el)reveal(el);
  });
  find('#mesh-stats').tabIndex=-1;
  for(const [id,label] of Object.entries({'mesh-res':'mesh resolution','char-slider':'pressure sweep points','pin-depth':'fixed depth','n-cells':'number of cells'}))addStepper(find('#'+id),label);

  // Keep the assembly and current material immediately below the tree. The
  // file and demo controls stay reachable without opening another dialog.
  const heading=cell.querySelector('h2'), intro=cell.querySelector('.hint');
  heading.textContent='Parts & materials';
  intro.textContent='Import closed STL parts or open a case with its own tetrahedral mesh.';
  const dimension=find('#model-dimensions');
  heading.after(dimension,parts);
  const unitField=find('#unit-select').closest('.field');
  const imports=find('.import-actions'),demo=find('.demo-section');
  const files=document.createElement('div');files.className='setup-files';
  intro.after(files);
  files.append(unitField,imports,demo);
  unitField.querySelector('.hint-sm').textContent='STL has no unit tag. Match the export units before import. Existing parts keep their scale.';
  find('#btn-import-model').textContent='Add STL';
  find('#btn-case-import').textContent='Open case';
  find('#btn-case-import').title='Open a conforming mesh case (.json)';
  find('#btn-save-case').textContent='Save setup';
  demo.querySelector('summary').textContent='Examples';
  const saveCase=find('#btn-save-case');
  files.before(saveCase);
  function orderFiles(){
    if(parts.querySelector('.layer-card'))cell.append(files);
    else saveCase.after(files);
  }
  const imported=()=>!saveCase.hidden;
  function syncParts(){
    const loaded=!!parts.querySelector('.layer-card');
    if(loaded!==cell.classList.contains('with-parts'))orderFiles();
    cell.classList.toggle('with-parts',loaded);
    cell.classList.toggle('case-geometry',imported());
    for(const card of parts.querySelectorAll('.layer-card')){
      const name=card.querySelector('.layer-card-name');
      name.title=name.textContent;
      const remove=card.querySelector('.layer-card-remove');
      if(remove){
        remove.replaceChildren(icon('close'));
        remove.setAttribute('aria-label','Remove '+name.textContent);
      }
    }
  }
  new MutationObserver(syncParts).observe(parts,{childList:true});
  new MutationObserver(()=>cell.classList.toggle('case-geometry',imported())).observe(saveCase,{attributes:true,attributeFilter:['hidden']});
  syncParts();
  find('[data-pane=cavity]>.hint').textContent='Positive gauge pressure inflates a cavity or compresses the outer skin. Loads follow the deformed surface.';
  find('[data-pane=bc]>.hint').textContent='Fixed nodes lock X, Y and Z. Select the mounting face in the reference geometry.';
  find('#mesh-res').closest('.field').querySelector('.hint-sm').textContent='Voxels along the longest axis (voxel size = longest dimension ÷ resolution). Aim for at least two voxels through the thinnest wall, then compare a finer mesh.';
  const shells=find('#shells-list');
  const wireShells=()=>{
    // Put the loaded cavity ahead of the outer skin on initial render. Keep
    // DOM and keyboard order identical, and never reorder during an edit.
    const activeCards=[...shells.querySelectorAll('.shell-card.selected')];
    if(activeCards.length && activeCards.some((card,i)=>card!==shells.children[i])){
      shells.prepend(...activeCards);
    }
    find('[data-pane=cavity]>.hint-sm').textContent=S.gasCircuits?.length
      ?'Connected cavities share the pressure calculated for their circuit.'
      :'Check each active surface and its target in kPa.';
    for(const card of find('#shells-list').querySelectorAll('.shell-card')){
      const type=card.querySelector('.shell-kind');
      const active=card.querySelector('.shell-active');
      if(!type||!active)continue;
      active.setAttribute('aria-label','Pressurize '+type.textContent);
      const select=card.querySelector('.shell-source');
      if(select?.options.length===1){
        // Single-source rows offer no choice. Retain the source control in the
        // DOM so original import, serialization and validation keep working.
        select.closest('label').hidden=true;
        card.querySelector('.shell-constant-params label').firstChild.textContent='Gauge pressure ';
      }
      const pressure=card.querySelector('.shell-pressure');
      pressure?.setAttribute('aria-label',type.textContent+' target gauge pressure in kPa');
    }
  };
  new MutationObserver(wireShells).observe(find('#shells-list'),{childList:true});wireShells();
}
