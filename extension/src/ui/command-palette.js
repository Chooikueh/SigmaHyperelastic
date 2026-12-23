// Search is a second route to the same controls. Recheck availability on
// execution because a solve or mesh can finish while this dialog is open.
const byId = id => document.getElementById(id);
const one = selector => document.querySelector(selector);
const normalise = text => text.toLowerCase().replace(/[^a-z0-9]+/g,' ').trim();
const paths = {
  search:'M17 17l5 5 M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0',
  Suggested:'M3 5h18M3 12h18M3 19h18',
  Study:'M4 4h16v16H4z M4 9h16 M9 9v11',
  View:'M3 7l9-5 9 5v10l-9 5-9-5z M12 12l9-5 M12 12L3 7 M12 12v10',
  Files:'M3 6V4h6l3 3h9v13H3V6z M3 10h18',
  Examples:'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  Fields:'M3 18l5-6 4 2 8-10 M3 4v16h18',
  Results:'M4 4v16h17 M9 16V9 M14 16V4 M19 16v-5',
  Workspace:'M3 4h18v16H3z M8 4v16 M16 4v16',
  enter:'M20 5v10H4 M9 10l-5 5 5 5'
};
function icon(key) {
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('viewBox','0 0 24 24');
  const path=document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',paths[key]);
  svg.append(path);
  return svg;
}

function availableCommands(S,showStep,fit) {
  const items=[];
  const busy=S.isImporting || S.isMeshing;
  const loaded=S.layers.length>0, meshed=!!S.tetMesh && !busy;
  const fields=meshed && S.deformedMesh?.visible!==false;
  const narrow=matchMedia('(max-width:1100px)').matches;
  const focused=document.body.classList.contains('focus-mode');
  function panel(name) {
    if(focused) byId('btn-focus').click();
    if(narrow && !document.body.classList.contains(name+'-open')) byId('btn-toggle-'+name).click();
  }
  function uncover() {
    if(narrow && one('body.results-open,body.setup-open')) byId('panel-backdrop').click();
  }
  function add(group,label,aliases,target,perform,key) {
    if(!target || target.disabled || target.hidden || target.closest('[inert]:not(.graphics-column)')) return;
    items.push({group,label,aliases,key:key||target.id||label,perform:perform||(()=>target.click())});
  }
  if(meshed) {
    if(S.isRunning) add('Study','Pause simulation','stop solver',byId('btn-pause'));
    else add('Study',byId('btn-run').textContent==='Resume'?'Resume simulation':'Run simulation','run start continue solve solver',byId('btn-run'));
  }
  if(loaded && !busy) {
    for(const [name,label,aliases] of [
      ['cell','Geometry and materials','geometry material silicone parts model tree'],
      ['cavity','Pressure and gas','load kpa chamber cavity circuit'],
      ['bc','Supports and fixtures','constraints fixed pins boundary conditions output force'],
      ['solve','Study settings','solve run sweep pressure points numerical controls element type'],
      ['stack','Cell stacking','pattern repeat unit']
    ]) add('Study',label,aliases,one('.pipe-step[data-step="'+name+'"]'),()=>{
      panel('setup'); showStep(name);
      one('[data-pane="'+name+'"] h2')?.focus({preventScroll:true});
    });
    add('Study','Review study checks','preflight warnings pressure constraints mesh quality',byId('btn-preflight'));
    add('Study','Mesh settings','resolution voxels cells elements',byId('tree-mesh'),()=>{panel('setup');byId('tree-mesh').click();});
    if(!meshed || (S.meshedResolution!=null && Number(byId('mesh-res').value)!==S.meshedResolution))
      add('Study',meshed?'Rebuild mesh':'Build mesh','voxelize voxelise mesh geometry',byId('btn-mesh'));
    if(meshed && !S.isRunning && (S.solver?.totalSteps || S.solver?.staticActive || S.solver?.converged || S.solver?._collapseDetected))
      add('Study','Reset deformation','restart restore reference',byId('btn-reset'));
  }
  if(!busy && !S.isRunning) {
    if(!loaded) add('Files','Open blank workspace','new study setup model geometry materials',byId('new-study-setup'));
    if(!meshed) add('Files','Import STL parts','load geometry mesh assembly',byId('btn-import-model'));
    add('Files','Open JSON case','import conforming t4 load file',byId('btn-case-import'));
    if(S.conformingCase) add('Files','Save case setup','json export replay',byId('btn-save-case'));
  }
  if(!loaded && !busy) {
    add('Examples','Guided study','walkthrough tutorial learn beginner first steps start guide actuator tests',byId('launch-tour'));
    add('Examples','Linear actuator test','demo bellows ecoflex extension 40 20 linear',byId('quick-bellows'));
    add('Examples','Bending actuator test','bend ecoflex mold star 30 flush insert 80 20 chambers',byId('quick-bending'));
  }
  if(meshed) {
    add('Results','Show results','inspect metrics measurements probes chart',byId('results-panel'),()=>{
      panel('results');byId('results-panel').scrollTop=0;
      one('#results-panel .panel-title-row h2')?.focus({preventScroll:true});
    });
  }
  // Result dialogs can refresh after the setup has changed. Keep pending
  // results out of both suggestions and full search during that interval.
  if(meshed && !S.pendingResultEdit) {
    add('Results','Replay sweep','history playback timeline accepted states animation',byId('btn-replay'));
    add('Results','Export figure PNG','publication image screenshot',byId('btn-figure'));
    add('Results','Export interactive HTML','standalone report share offline viewer',byId('btn-report'));
    add('Results','Save run','store simulation comparison',byId('btn-save-run'));
    add('Results','Export research ZIP','download fields nodes elements data',byId('btn-research-export'));
    add('Results','Export response CSV','download pressure curve plot graph',byId('btn-roc-export'));
    if(!S.solver?.staticActive && (S.solver?.totalSteps || S.solver?.converged))
      add('Results','Export deformed STL','download shape geometry mesh',byId('btn-export'));
  }
  if(loaded || S.savedRuns?.length) add('Results','Compare runs','saved analysis history',byId('btn-analyse'));
  if(fields) {
    const select=byId('field-colour');
    for(const [value,label,aliases] of [
      ['vm','von Mises stress','vonmises vm kpa'],['u','Displacement magnitude','u umax total mm'],
      ['x','X displacement','ux mm'],['y','Y displacement','uy mm'],['z','Z displacement','uz mm']
    ]) add('Fields',label,aliases+' colour color map',select,()=>{
      uncover(); select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));
    },'field-'+value);
    add('View',S.sectionActive?'Close section':'Open section','cutaway clipping clip plane slice',byId('section-toggle'),()=>{
      uncover();byId('section-toggle').click();
    });
    for(const [id,label,aliases] of [
      ['view-reference','reference shape','undeformed original'],['view-edges','mesh edges','wireframe'],
      ['view-pressure','pressure surfaces','cavities loads']
    ]) {
      const button=byId(id);
      add('View',(button?.getAttribute('aria-pressed')==='true'?'Hide ':'Show ')+label,aliases,button,()=>{uncover();button.click();});
    }
  }
  if(loaded && !busy) {
    add('View','Fit model','frame all zoom camera',byId('btn-fit'),()=>{uncover();fit();});
    for(const [direction,label] of [['iso','Isometric'],['front','Front'],['top','Top'],['side','Side']]) {
      const control=one('.vp-btn[data-view="'+direction+'"]');
      add('View',label+' view','camera orientation '+direction,control,()=>{uncover();control.click();});
    }
    if(!narrow) add('Workspace',focused?'Restore panels':'Focus viewport','fullscreen focus hide panels',byId('btn-focus'));
    for(const [tab,label,aliases] of [['messages','Messages','log'],['checks','Convergence','diagnostics residuals'],['table','Samples','measurements history table']]) {
      const control=one('[data-monitor="'+tab+'"]');
      add('Workspace',label,'monitor '+aliases,control,()=>{uncover();if(focused)byId('btn-focus').click();if(control.getAttribute('aria-pressed')!=='true')control.click();});
    }
  }
  add('Workspace','Switch to '+(document.body.classList.contains('theme-light')?'dark':'light')+' theme','appearance mode theme',byId('btn-theme'));
  add('Workspace','Help and definitions','guide documentation manual terms keyboard shortcuts',byId('btn-help'));
  return items;
}

// Rank only commands the underlying controls can currently perform. Search
// always uses the full list. The browse option works with Enter and touch.
function suggestions(items,S) {
  const study=S.isRunning
    ? ['btn-pause','Convergence','results-panel','Messages','btn-fit']
    : S.solver?.converged && !S.pendingResultEdit
      ? ['results-panel','btn-save-run','btn-replay','btn-figure','btn-analyse']
      : ['btn-run','btn-preflight','Pressure and gas','Supports and fixtures','Study settings'];
  const keys=!S.layers.length
    ? ['launch-tour','btn-import-model','btn-case-import','new-study-setup','quick-bellows','quick-bending']
    : S.tetMesh ? study : ['btn-mesh','Geometry and materials','tree-mesh','btn-import-model','btn-fit'];
  const byKey=key=>items.find(item=>item.key===key);
  const choices=keys.map(byKey).filter(Boolean);
  choices.push({group:'Suggested',label:'Browse all '+items.length+' commands',browse:true},byKey('btn-help'));
  return choices.filter(Boolean);
}

export function installCommands({S,showStep,fit}) {
  const trigger=byId('command-trigger');
  if(!trigger || byId('sigma-commands')) return;
  const dialog=document.createElement('dialog');
  dialog.id='sigma-commands';
  dialog.setAttribute('aria-label','Command palette');
  dialog.innerHTML=`
    <div class="cmd-search">
      <input type="text" autocomplete="off" autocapitalize="off" spellcheck="false" role="combobox"
        placeholder="Search commands…" aria-label="Search commands" aria-autocomplete="list"
        aria-controls="cmd-list" aria-expanded="true" autofocus>
      <button type="button" aria-label="Close commands">Esc</button>
    </div>
    <div id="cmd-list" role="listbox" aria-label="Available commands"></div>
    <div class="cmd-empty" hidden>No matching commands. Try another term.</div>
    <div class="cmd-help"><span role="status"></span><span><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
      <span><kbd>↵</kbd> Select</span></div>`;
  dialog.querySelector('.cmd-search').prepend(icon('search'));
  document.body.append(dialog);
  const input=dialog.querySelector('input'), exit=dialog.querySelector('button'), list=byId('cmd-list');
  trigger.setAttribute('aria-keyshortcuts','Control+k Meta+k');
  trigger.setAttribute('aria-haspopup','dialog');
  trigger.setAttribute('aria-controls',dialog.id);
  const mac=/Mac|iPhone|iPad/.test(navigator.platform);
  trigger.title='Search commands ('+(mac?'⌘K':'Ctrl+K')+')';
  const badge=trigger.querySelector('kbd');
  if(mac && badge)badge.textContent='⌘ K';
  const available=()=>availableCommands(S,showStep,fit);
  let matches=[], selected=-1, browseAll=false;
  function choose(i,scroll=true) {
    if(!matches.length)return;
    const options=list.querySelectorAll('[role=option]');
    options[selected]?.setAttribute('aria-selected','false');
    selected=(i+matches.length)%matches.length;
    options[selected].setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',options[selected].id);
    if(scroll)options[selected].scrollIntoView({block:'nearest'});
  }
  function render() {
    const query=normalise(input.value);
    const words=query.split(' ');
    const items=available();
    const suggest=!query && !browseAll && items.length>7;
    matches=suggest?suggestions(items,S):items.filter(item=>{
      const text=normalise(item.label+' '+item.group+' '+item.aliases);
      return words.every(word=>text.includes(word));
    });
    // Promote direct label matches while keeping each group together.
    if(query) {
      const score=item=>normalise(item.label).startsWith(query)?0:normalise(item.label).includes(query)?1:2;
      matches.sort((a,b)=>score(a)-score(b));
      const rank=[...new Set(matches.map(item=>item.group))];
      matches.sort((a,b)=>rank.indexOf(a.group)-rank.indexOf(b.group));
    }
    list.replaceChildren();
    selected=-1;
    input.removeAttribute('aria-activedescendant');
    let previous,group;
    matches.forEach(({group:category,label},index)=>{
      const name=suggest?'Suggested':category;
      if(previous!==name) {
        previous=name;
        group=document.createElement('div');
        group.setAttribute('role','group');
        group.setAttribute('aria-label',name);
        const heading=document.createElement('div');
        heading.className='cmd-group';heading.textContent=name;
        group.append(heading);list.append(group);
      }
      const row=document.createElement('div');
      row.id='cmd-option-'+index;
      row.dataset.index=index;
      row.setAttribute('role','option');
      row.setAttribute('aria-selected','false');
      row.append(icon(category),label,icon('enter'));
      group.append(row);
    });
    const empty=dialog.querySelector('.cmd-empty');
    empty.hidden=!!matches.length;
    if(!matches.length) {
      const hint=!S.layers.length?'Open an example or file to see study commands.':
        !S.tetMesh?'Build a mesh to see study and field commands.':
        'Try “fit”, “pressure” or “help”. Some actions depend on the run status.';
      empty.textContent='No matching commands. '+hint;
    }
    dialog.querySelector('[role=status]').textContent=suggest?'Search all '+items.length+' commands':
      matches.length+(matches.length===1?' command':' commands');
    list.scrollTop=0;
    choose(0,false);
  }
  function execute(i) {
    if(!matches[i])return;
    if(matches[i].browse){
      browseAll=true;render();input.focus();return;
    }
    const action=available().find(item=>item.key===matches[i].key && item.label===matches[i].label);
    if(!action){render();return;}
    dialog.close();
    action.perform();
  }
  function blocked() {
    return !!one('dialog[open],#analyse-modal:not(.hidden),#material-modal-backdrop:not(.hidden)');
  }
  function open() {
    if(blocked())return;
    browseAll=false;input.value='';render();dialog.showModal();input.focus();
  }
  trigger.addEventListener('click',open);
  exit.addEventListener('click',()=>dialog.close());
  dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});
  input.addEventListener('input',()=>{browseAll=false;render();});
  list.addEventListener('pointermove',event=>{
    const row=event.target.closest('[role=option]');
    if(row && event.pointerType==='mouse' && (event.movementX || event.movementY))choose(+row.dataset.index,false);
  });
  list.addEventListener('click',event=>{
    const row=event.target.closest('[role=option]');
    if(row)execute(+row.dataset.index);
  });
  // Intercept at the window before the editor's document-level probe and
  // drawer shortcuts. Escape dismisses the palette alone during probe picking.
  window.addEventListener('keydown',event=>{
    const hotkey=(event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='k';
    if(!dialog.open && !hotkey)return;
    if(!dialog.open && blocked())return;
    event.stopImmediatePropagation();
    if(event.isComposing)return;
    if(hotkey) {
      event.preventDefault();
      if(!event.repeat)dialog.open?dialog.close():open();
    } else if(event.key==='Escape') {
      event.preventDefault();dialog.close();
    } else if(event.key==='Tab') {
      event.preventDefault();(document.activeElement===input?exit:input).focus();
    } else if(event.key==='ArrowDown'||event.key==='ArrowUp') {
      event.preventDefault();input.focus();choose(selected+(event.key==='ArrowDown'?1:-1));
    } else if(event.key==='Enter'&&document.activeElement===input) {
      event.preventDefault();if(!event.repeat)execute(selected);
    }
  },true);
}
