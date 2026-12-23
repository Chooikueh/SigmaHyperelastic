// Use the same keys and material class as the layer picker. The comparison
// stays provisional until Apply, including on a keyboard or touch screen.
import {createMaterial, isYeoh} from '../materials/material.js';
import {CURRENT_MATERIAL_KEYS, YEOH_PRESETS} from '../materials/material-catalog.js';

function numeric(n){
  return n>=1e6 || n<.01 ? n.toExponential(3) :
    n.toLocaleString('en-US',{maximumFractionDigits:2,minimumFractionDigits:2});
}

export function showMaterialComparison(layer, choices, resolve, apply) {
  const dialog=document.createElement('dialog');
  dialog.id='compare-materials';
  dialog.setAttribute('aria-labelledby','materials-heading');
  dialog.innerHTML=`
    <header><h2 id="materials-heading">Compare materials</h2>
      <button type="button" class="modal-close" aria-label="Close comparison">×</button>
    </header>
    <div class="comparison-scroll">
      <table aria-label="Material properties"><thead><tr>
       <th scope="col">Material</th><th scope="col">Shear G₀<br><span>kPa</span></th>
       <th scope="col">Young’s E₀<br><span>kPa</span></th>
       <th scope="col">Bulk K<br><span>MPa</span></th>
       <th scope="col">Density<br><span>kg/m³</span></th>
      </tr></thead></table>
    </div>
    <div id="grade-note" role="status"></div>
    <footer><div class="apply-to"></div><button type="button" class="btn btn-primary">Apply to part</button></footer>`;
  const table=dialog.querySelector('table');
  const note=dialog.querySelector('#grade-note');
  const commit=dialog.querySelector('footer button');
  const part=dialog.querySelector('.apply-to');
  part.textContent='Part · '+layer.name;
  part.title=part.textContent;
  let choice=layer.materialKey;
  const groups=new Map();
  for (const {key} of choices) {
    if(key==='__new__')continue;
    const active=Object.values(CURRENT_MATERIAL_KEYS).includes(key);
    const group=active?'Roels et al. (2026) · Table 2':Object.hasOwn(YEOH_PRESETS,key)?'Experimental · Yeoh':key.startsWith('case-material-')?'Imported with case':
      'Custom materials';
    if(!groups.has(group)){
      const body=table.createTBody();
      const th=document.createElement('th');
      th.scope='rowgroup';th.colSpan=5;th.textContent=group;
      body.insertRow().append(th);groups.set(group,body);
    }
    const m=resolve(key),fit=createMaterial(m);
    const row=groups.get(group).insertRow();
    const name=document.createElement('th');name.scope='row';row.append(name);
    const input=document.createElement('input');
    input.type='radio';input.name='grade';input.value=key;
    input.checked=key===choice;
    const label=document.createElement('label');
    label.append(input,m.name);name.append(label);
    if(input.checked){
      input.autofocus=true;
      const mark=document.createElement('span');mark.textContent='Current';mark.className='current-fit';
      label.append(mark);
    }
    for(const v of [fit.effectiveShearModulus()/1000,fit.initialYoungModulus()/1000,m.bulk/1e6,m.density]){
      const td=row.insertCell();
      td.textContent=td.cellIndex===4?String(v):numeric(v);
      td.title=String(v);
    }
    row.addEventListener('click',e=>{if(!e.target.closest('label'))input.click();});
    input.addEventListener('change',()=>{choice=key;update();});
  }
  function update(){
    commit.disabled=choice===layer.materialKey;
    const warn=choice===CURRENT_MATERIAL_KEYS.mold_star_30;
    const yeoh=isYeoh(resolve(choice));
    note.classList.toggle('warning',warn || yeoh);
    note.textContent=yeoh ? 'Experimental Yeoh. '+(YEOH_PRESETS[choice]?.notice || 'Check the imported coefficients and working strain.')
      +(choice==='mold_star_30_yeoh_y2' ? ' At 100% strain the ideal Y2 model gives 2.15 MPa nominal stress versus 0.70 MPa in the coupon test.' : '') : warn
      ? 'Check Mold Star 30 before use. At 100% strain the ideal model gives 2.50 MPa nominal stress versus 0.70 MPa in the coupon test.'
      : 'G₀ and E₀ describe initial stiffness. Check the fit at your working strain. Applying a different material resets the current solution.';
  }
  dialog.querySelector('.modal-close').onclick=()=>dialog.close();
  commit.onclick=()=>{dialog.close();apply(choice);};
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  document.body.append(dialog);
  update();dialog.showModal();
}
