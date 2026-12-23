// Display and inspect the same finite samples that drawResponseChart paints.
// This module reads the rendered plot, never the mechanics or the recording.
import {observeResponsePlot} from './ui-response-chart.js';

const byId=id=>document.getElementById(id);
const make=(tag,cls)=>{
  const el=document.createElement(tag);
  el.className=cls;
  return el;
};
function icon(path) {
  const ns='http://www.w3.org/2000/svg';
  const svg=document.createElementNS(ns,'svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  svg.setAttribute('class','result-symbol');
  const shape=document.createElementNS(ns,'path');
  shape.setAttribute('d',path);
  svg.append(shape);
  return svg;
}
const symbols={
  expand:'M4 10V4h6M14 4h6v6M20 14v6h-6M10 20H4v-6',
  close:'M6 6l12 12M6 18L18 6',
  pressure:'M3 18a10 10 0 1 1 18 0H3ZM12 14l4-6M10.5 14a1.5 1.5 0 1 0 3 0a1.5 1.5 0 1 0-3 0Z',
  stroke:'M3 4v16M21 4v16M6 12h12M10 8l-4 4 4 4M14 8l4 4-4 4',
  rotation:'M20 19H4L14 4M12 19a8 8 0 0 0-3.5-6.6',
  force:'M20 4v16M3 12h13M11 7l5 5-5 5',
  probe:'M4 12a8 8 0 1 0 16 0a8 8 0 1 0-16 0ZM12 2v5M12 17v5M2 12h5M17 12h5M11 12a1 1 0 1 0 2 0a1 1 0 1 0-2 0Z',
  response:'M3 3v17h18M6 15l5-6 4 3 6-8',
  file:'M12 3v12M7 10l5 5 5-5M4 15v5h16v-5',
  success:'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0ZM8 12l3 3 5-6',
  state:'M3 12a9 9 0 1 0 18 0a9 9 0 1 0-18 0ZM12 11v5M12 7v.6',
};
function number(value) {
  if(value===0)return '0';
  if(Math.abs(value)<.001 || Math.abs(value)>=1e5)return value.toExponential(3);
  return String(Number(value.toPrecision(6)));
}

// Preserve the original chart, IDs, exports and mode buttons when expanding.
// The editor already watches its canvas size, including drawer size changes.
function installExpansion(group,button) {
  const space=document.createComment('Response chart');
  const dialog=make('dialog','response-dialog');
  dialog.id='response-dialog';
  dialog.setAttribute('aria-labelledby','response-heading');
  document.body.append(dialog);
  const label=expanded=>{
    button.title=expanded?'Close expanded chart':'Expand response chart';
    button.setAttribute('aria-label',button.title);
    button.setAttribute('aria-expanded',String(expanded));
    button.replaceChildren(icon(expanded?symbols.close:symbols.expand));
  };
  label(false);
  button.setAttribute('aria-haspopup','dialog');
  button.setAttribute('aria-controls',dialog.id);
  const close=()=>{
    if(dialog.open)dialog.close();
    if(!space.isConnected)return;
    space.replaceWith(group);
    label(false);
    button.focus({preventScroll:true});
  };
  button.onclick=()=>{
    if(dialog.open){close();return;}
    group.before(space);dialog.append(group);label(true);
    dialog.showModal();button.focus({preventScroll:true});
  };
  dialog.addEventListener('cancel',e=>{e.preventDefault();close();});
  dialog.addEventListener('click',e=>{
    if(e.target!==dialog)return;
    const r=dialog.getBoundingClientRect();
    if(e.clientX<r.left||e.clientY<r.top||e.clientX>r.right||e.clientY>r.bottom)close();
  });
  dialog.addEventListener('keydown',e=>{
    e.stopPropagation();
    if(e.key==='Escape'){e.preventDefault();close();}
  });
}

function installCursor(canvas) {
  const stage=make('div','response-stage');
  canvas.before(stage);
  const cursor=make('div','plot-cursor');
  cursor.setAttribute('aria-hidden','true');
  cursor.hidden=true;
  stage.append(canvas,cursor);
  const caption=byId('chart-caption');
  const readout=make('div','plot-readout');
  readout.id='plot-readout';
  readout.hidden=true;
  caption.after(readout);
  const mark=make('span','plot-flag'), values=make('span','plot-values');
  readout.append(mark,values);
  const legend=make('div','plot-key');
  for(const [name,title] of [['accepted','Accepted'],['preliminary','Preliminary']]) {
    const item=make('span',name);item.textContent=title;legend.append(item);
  }
  const guide=make('span','plot-guide');
  guide.textContent='Select a point or use ← → to inspect recorded values.';
  legend.append(guide);stage.after(legend);
  let plot=null, index=-1;
  function hide() {
    index=-1;
    cursor.hidden=readout.hidden=true;
    caption.hidden=false;
  }
  function show(next) {
    const point=plot?.points[next];
    if(!point){hide();return;}
    index=next;
    const x=plot.xPixel(point.x), y=plot.yPixel(point.y);
    cursor.style.left=x+'px';
    cursor.style.top=y+'px';
    cursor.style.setProperty('--cross-x',x-plot.left+'px');
    cursor.style.setProperty('--cross-y',plot.top+plot.plotHeight-y+'px');
    cursor.dataset.accepted=mark.dataset.accepted=String(point.accepted);
    mark.textContent=point.accepted?'Accepted':'Preliminary';
    values.textContent=number(point.x)+' kPa · '+number(point.y)+' '+plot.yUnit;
    const label='Point '+(index+1)+' of '+plot.points.length+', '+mark.textContent+', '+
      number(point.x)+' kPa, '+plot.yName+' '+number(point.y)+' '+plot.yUnit;
    readout.title=label;
    canvas.setAttribute('aria-valuenow',String(index+1));
    canvas.setAttribute('aria-valuetext',label);
    cursor.hidden=readout.hidden=false;
    caption.hidden=true;
  }
  function pick(e) {
    if(!plot)return;
    const rect=canvas.getBoundingClientRect();
    const x=e.clientX-rect.left, y=e.clientY-rect.top;
    if(x<plot.left-9||x>plot.left+plot.plotWidth+9||y<plot.top-9||y>plot.top+plot.plotHeight+9){hide();return;}
    let best=Infinity, next=0;
    for(let i=0;i<plot.points.length;i++) {
      const p=plot.points[i];
      const d=(x-plot.xPixel(p.x))**2+(y-plot.yPixel(p.y))**2;
      if(d<=best){next=i;best=d;}
    }
    if(next!==index)show(next);
  }
  canvas.addEventListener('pointermove',pick);
  canvas.addEventListener('pointerdown',pick);
  canvas.addEventListener('pointerleave',e=>{if(e.pointerType!=='touch')hide();});
  canvas.addEventListener('pointercancel',hide);
  canvas.addEventListener('focus',()=>{if(plot&&index<0)show(plot.points.length-1);});
  canvas.addEventListener('blur',hide);
  canvas.addEventListener('keydown',e=>{
    if(!plot)return;
    const end=plot.points.length-1, current=index<0?end:index;
    const next={Home:0,End:end,ArrowLeft:current-1,ArrowDown:current-1,ArrowRight:current+1,ArrowUp:current+1};
    if(e.key==='Escape'){hide();return;}
    if(!Object.hasOwn(next,e.key))return;
    e.preventDefault();e.stopPropagation();
    show(Math.min(end,Math.max(0,next[e.key])));
  });
  observeResponsePlot(canvas,data=>{
    const same=data&&data.yName===plot?.yName;
    plot=data;
    canvas.tabIndex=data?0:-1;
    legend.hidden=!data;
    if(!data) {
      hide();canvas.setAttribute('role','img');
      for(const name of ['aria-valuemin','aria-valuemax','aria-valuenow','aria-valuetext'])canvas.removeAttribute(name);
      return;
    }
    canvas.setAttribute('role','slider');
    canvas.setAttribute('aria-label',data.yName+' against pressure. Use the arrow keys to inspect recorded points.');
    canvas.setAttribute('aria-valuemin','1');
    canvas.setAttribute('aria-valuemax',String(data.points.length));
    canvas.title='Inspect points with the pointer or arrow keys';
    if(same&&index>=0)show(Math.min(index,data.points.length-1));
    else {
      hide();
      canvas.setAttribute('aria-valuenow',String(data.points.length));
      canvas.removeAttribute('aria-valuetext');
    }
  });
}

export function installResultsUI({S}={}) {
  const panel=byId('results-panel');
  if(!panel||panel.querySelector('.response-group'))return;
  const heading=byId('response-heading'), analysis=panel.querySelector('.analysis-panel');
  const group=make('section','response-group');
  const head=make('div','plot-heading');
  const expand=make('button','plot-expand');
  expand.id='btn-expand-plot';expand.type='button';
  heading.before(group);
  head.append(icon(symbols.response),heading,expand);
  group.append(head,analysis);
  installExpansion(group,expand);
  installCursor(byId('roc-canvas'));
  panel.querySelector('.result-state').prepend(icon(symbols.state),icon(symbols.success));
  for(const [selector,name] of [['.pressure-metric','pressure'],['#stroke-metric','stroke'],['#rotation-metric','rotation'],['#force-metric','force']]) {
    panel.querySelector(selector+' > span').prepend(icon(symbols[name]));
  }
  const probes=byId('measurement-probes');
  if(probes) {
    group.after(probes);
    probes.querySelector('h3').prepend(icon(symbols.probe));
  }
  byId('btn-research-export')?.prepend(icon(symbols.file));
  byId('btn-roc-export')?.prepend(icon(symbols.file));
  // On a different mesh restore the top readouts after scrolling to exports.
  let mesh=null, lastScreen=null;
  const advisory=byId('result-advisory');
  return ()=>{
    if(S&&mesh!==S.tetMesh){mesh=S.tetMesh;panel.scrollTop=0;}
    const solver=S?.solver;
    const screen=solver?.converged||solver?._collapseDetected||Number.isInteger(solver?.acceptedPlateauIndex)
      ? solver.materialStability : null;
    if(!advisory||screen===lastScreen)return;
    lastScreen=screen;
    // The error status already gives the rejection reason. Keep the count
    // aligned with the independent warnings in the solver's material report.
    const warnings=screen?.warnings||[];
    advisory.hidden=!warnings.length;
    if(!warnings.length)advisory.open=false;
    advisory.querySelector('summary').textContent=warnings.length+' material warning'+(warnings.length===1?'':'s');
    advisory.querySelector('ul').replaceChildren(...warnings.map(text=>{
      const item=document.createElement('li');
      item.textContent=text;
      return item;
    }));
  };
}
