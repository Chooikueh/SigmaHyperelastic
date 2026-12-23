// Interface-only settings are independent of case files, saved runs and meshes.
const id=key=>document.getElementById(key);
const paths={
  play:'M6 4v16l13-8z',
  photo:'M3 4h18v16H3zM3 16l5-5 5 5 3-3 5 5M16 9a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0',
  report:'M5 3h10l4 4v14H5zM14 3v5h5M8 17v-4M12 17v-7M16 17v-2',
  search:'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Zm-2 5 5.5 5.5',
  upload:'M12 16V3M6.5 8.5 12 3l5.5 5.5M4 14v5q0 2 2 2h12q2 0 2-2v-5',
  folder:'M3 18V6q0-2 2-2h5l2 3h7q2 0 2 2v1M3 20l3-9h16l-3 9z',
  cube:'M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5M12 12v10',
  hex:'M12 2 3 7v10l9 5 9-5V7ZM3 7l18 10M21 7 3 17M12 2v20',
  plus:'M4 12h16M12 4v16',arrow:'M4 12h16M14 6l6 6-6 6',right:'M9 5l7 7-7 7',
  fit:'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M9 9h6v6H9z',
  section:'M3 8l9-5 9 5v9l-9 5-9-5zM3 8l9 5 9-5M12 13v9M3 12l9 5 9-5',
  book:'M12 6C9 4 6 4 2 4v15c4 0 7 0 10 2 3-2 6-2 10-2V4c-4 0-7 0-10 2v15',
  shield:'M12 2q5 3 9 3c0 10-3 14-9 17C6 19 3 15 3 5q4 0 9-3ZM8 12l3 3 5-6',
  rotate:'M19 8a9 5 0 1 0 2 4M16 8h4V4M12 2v3M12 19v3',reset:'M3 3v6h6M3.8 9A8.5 8.5 0 1 1 4 16',
  more:'M4 12h.2M12 12h.2M20 12h.2',pause:'M8 5v14M16 5v14',
  compare:'M2 17l6-6 4 4 9-9M2 8l3-3 4 3m6 9 3 2 4-5',
  ruler:'M3 16 16 3l5 5-13 13ZM7 12l2 2M10 9l3 3M13 6l2 2',
  arc:'M3 18Q4 3 20 4M3 16a2 2 0 1 0 0 4 2 2 0 1 0 0-4M20 2a2 2 0 1 0 0 4 2 2 0 1 0 0-4',
  pressure:'M3 20h18M5 4v11m-3-3 3 3 3-3M12 4v11m-3-3 3 3 3-3M19 4v11m-3-3 3 3 3-3',
  mesh:'M3 3h18v18H3ZM9 3v18M15 3v18M3 9h18M3 15h18',
  layers:'M12 2 2 7l10 5 10-5zM2 12l10 5 10-5M2 17l10 5 10-5',
  chart:'M3 3v18h18M6 7l4 5 4-3 6 8',table:'M3 4h18v16H3ZM3 9h18M9 9v11M3 14h18',
  console:'M4 5l7 7-7 7M12 19h9'
};
function icons(){
  for(const el of document.querySelectorAll('span[data-icon]')){
    const key=el.dataset.icon,ns='http://www.w3.org/2000/svg';
    if(!Object.hasOwn(paths,key))continue;
    const svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
    svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');path.setAttribute('d',paths[key]);
    svg.append(path);el.replaceChildren(svg);
  }
}
function divider(side,resize){
  const left=side==='setup',key='--'+side+'-size',factor=left?1:-1;
  const host=document.querySelector('.workspace'),panel=id(side+'-panel');
  const bar=document.createElement('div');host.append(bar);
  bar.className='resize-bar '+side+'-size';bar.tabIndex=0;
  bar.setAttribute('role','separator');bar.setAttribute('aria-orientation','vertical');
  bar.setAttribute('aria-label','Resize '+side+' panel');bar.setAttribute('aria-controls',panel.id);
  bar.title='Drag to resize · double-click to reset';
  const adjacent=id((left?'results':'setup')+'-panel');
  const bound=()=>Math.min(470,window.innerWidth-adjacent.offsetWidth-458);
  function set(n){
    if(!n)host.style.removeProperty(key);
    else host.style.setProperty(key,Math.min(bound(),Math.max(285,n))+'px');
    resize();
  }
  const update=()=>{
    bar.setAttribute('aria-valuemin','285');bar.setAttribute('aria-valuemax',String(Math.max(285,bound())));
    bar.setAttribute('aria-valuenow',String(panel.offsetWidth));
    bar.style.setProperty('--panel-width',panel.offsetWidth+'px');
  };
  new ResizeObserver(update).observe(panel);
  window.addEventListener('resize',()=>{
    if(host.style.getPropertyValue(key)&&(!panel.offsetWidth||panel.offsetWidth>bound()))set(null);
    update();
  });
  let start;
  bar.onpointerdown=e=>{
    if(e.button!==0)return;
    bar.setPointerCapture(e.pointerId);start=[e.clientX,panel.offsetWidth];
    document.body.classList.add('resizing');
  };
  bar.onpointermove=e=>{if(start)set(start[1]+factor*(e.clientX-start[0]));};
  bar.onlostpointercapture=()=>{start=null;document.body.classList.remove('resizing');};
  bar.ondblclick=()=>set(null);
  bar.onkeydown=e=>{
    if(!['ArrowRight','ArrowLeft','Home','Enter'].includes(e.key))return;
    e.preventDefault();
    set(e.key==='Home'||e.key==='Enter'?null:panel.offsetWidth+factor*(e.key==='ArrowRight'?16:-16));
  };
}
export function installInterface({S,resize}){
  icons();divider('setup',resize);divider('results',resize);
  if(navigator.platform.includes('Mac'))id('command-trigger').querySelector('kbd').textContent='⌘ K';
  for(const btn of document.querySelectorAll('.vp-btn,#section-toggle')){
    const name=btn.textContent.trim();
    if(name&&!btn.hasAttribute('aria-label'))btn.setAttribute('aria-label',name);
  }
  const shortNames={cell:'Parts',cavity:'Pressure',bc:'Supports',solve:'Study',stack:'Stack'};
  for(const button of document.querySelectorAll('#model-tree button')){
    const short=document.createElement('b');
    short.className='short-label';short.setAttribute('aria-hidden','true');
    short.textContent=shortNames[button.dataset.step]||'Mesh';
    button.append(short);
  }
  const badges=id('saved-total');
  let count=null;
  return ()=>{
    if(count!==S.savedRuns.length){
      count=S.savedRuns.length;badges.textContent=count;badges.hidden=!count;
    }
  };
}
