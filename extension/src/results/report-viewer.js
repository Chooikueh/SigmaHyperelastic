// This function is embedded in the downloaded result. Keep it independent
// of the editor and of external libraries so the report opens offline.
function startReport(){
  const el=id=>document.getElementById(id);
  const data=JSON.parse(el('study-data').textContent),frames=data.frames;
  const canvas=el('scene'),gl=canvas.getContext('webgl2',{alpha:true,antialias:true,preserveDrawingBuffer:true});
  const rows=[...document.querySelectorAll('tbody tr')];
  const decode=(s,Type)=>new Type(Uint8Array.from(atob(s),c=>c.charCodeAt(0)).buffer);
  const fmt=x=>Number.isFinite(x)?Number(x.toPrecision(5)).toString():'—';
  const bending=data.bending===true;
  const metrics=bending?['pressure','angle','lateral','stroke','peak']:['pressure','stroke','peak'];
  let current=frames.length-1,angle=bending?0:.78,tilt=bending?0:.43,zoom=1,drag=null,clock=0,field,redraw=()=>{};
  function select(i){
    current=Math.min(frames.length-1,Math.max(0,i));
    const f=frames[current];
    const m=f.stability, form=f.formulation, details=[];
    if(m?.status)details.push('Material screen '+m.status);
    if(m?.warnings?.length)details.push(m.warnings.length+(m.warnings.length===1?' warning':' warnings'));
    if(form?.effective)details.push(form.requested && form.requested!==form.effective
      ? form.requested+' → '+form.effective : form.effective);
    if(form?.switchedToP1)details.push('Protection switched to P1'+(form.switchStep!=null?' at step '+form.switchStep:''));
    el('point-check').hidden=!details.length;
    el('point-check').textContent='Point '+f.ordinal+' · '+details.join(' · ');
    field=decode(f.field,Float32Array);
    // Copy the same formatted values and exact tooltips shown in the table.
    metrics.forEach((name,k)=>{
      const cell=rows[current].cells[k+1];
      el(name).textContent=cell.textContent;
      el(name).title=cell.title;
    });
    el('index').textContent=f.ordinal+' / '+frames.at(-1).ordinal;
    el('step').value=current;
    el('step').setAttribute('aria-valuetext','Point '+f.ordinal+' of '+frames.at(-1).ordinal+', '+el('pressure').title);
    rows.forEach((row,j)=>{row.classList.toggle('active',j===current);row.querySelector('button').setAttribute('aria-pressed',String(j===current));});
    document.querySelectorAll('.dot').forEach(dot=>dot.classList.toggle('selected',+dot.dataset.point===current));
    const frame=el('measurements'), selected=rows[current];
    const rowBox=selected.getBoundingClientRect(), region=frame.getBoundingClientRect();
    if(rowBox.bottom>region.bottom)frame.scrollTop+=rowBox.bottom-region.bottom;
    else if(rowBox.top<region.top+32)frame.scrollTop+=rowBox.top-region.top-32;
    redraw();
  }
  function stop(){clearInterval(clock);clock=0;el('play').textContent='Play';}
  function step(i){stop();select(i);}
  el('step').oninput=e=>step(+e.target.value);
  el('play').onclick=()=>{
    if(clock){stop();return;}
    if(current===frames.length-1)select(0);
    el('play').textContent='Pause';
    clock=setInterval(()=>{select(current+1);if(current===frames.length-1)stop();},930);
  };
  document.addEventListener('visibilitychange',()=>{if(document.hidden)stop();});
  rows.forEach((row,i)=>row.onclick=()=>step(i));
  document.querySelectorAll('.dot').forEach(dot=>dot.onclick=()=>step(+dot.dataset.point));
  const tableMode=el('table-mode');
  if(tableMode)tableMode.onchange=()=>{
    const travel=tableMode.value==='travel';
    for(const row of document.querySelectorAll('table tr')){
      [...row.cells].forEach((cell,k)=>{if(k>=2)cell.hidden=k<4?travel:!travel;});
    }
  };
  const review=el('review-link');
  if(review)review.onclick=()=>{
    const details=el('review');
    details.open=true;
    details.querySelector('summary').focus();
    details.scrollIntoView({block:'nearest'});
  };
  select(current);
  function unavailable(message){
    el('no-gl').textContent=message+' Measurements and the pressure chart remain available.';
    el('no-gl').hidden=false;
    el('scene').hidden=true;
    for(const c of document.querySelectorAll('.bar,.zoom,.tag,.legend,#scale'))c.hidden=true;
  }
  if(!gl){unavailable('WebGL 2 is unavailable.');return;}
  canvas.addEventListener('webglcontextlost',()=>unavailable('3D view lost. Reopen the report to retry.'));
  const prog=gl.createProgram();
  function shader(type,src){
    const obj=gl.createShader(type);gl.shaderSource(obj,src);gl.compileShader(obj);
    if(!gl.getShaderParameter(obj,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(obj));
    gl.attachShader(prog,obj);
  }
  shader(gl.VERTEX_SHADER,`#version 300 es
    layout(location=0) in vec4 point;
    uniform vec2 rot; uniform vec3 fit; uniform float scale;
    out float mag; out float depth;
    void main(){
      float a=rot.x,b=rot.y;
      float x=cos(a)*point.x-sin(a)*point.z;
      float z=sin(a)*point.x+cos(a)*point.z;
      vec3 q=vec3(x,cos(b)*point.y-sin(b)*z,-sin(b)*point.y-cos(b)*z);
      gl_Position=vec4(fit*q,1.); mag=point.w/max(scale,1.e-20);depth=point.z;
    }`);
  shader(gl.FRAGMENT_SHADER,`#version 300 es
    precision highp float;
    uniform bool wire;uniform bool cut;uniform bool ghost;
    in float mag;in float depth;out vec4 rgba;
    vec3 palette(float u) {
      vec3 a=vec3(28.,65.,126.),b=vec3(13.,137.,187.),c=vec3(35.,190.,166.),d=vec3(243.,206.,85.),e=vec3(206.,58.,40.);
      float k=clamp(u,0.,1.)*4.;
      return (k<=1.?mix(a,b,k):k<=2.?mix(b,c,k-1.):k<=3.?mix(c,d,k-2.):mix(d,e,k-3.))/255.;
    }
    void main(){
      if(cut && depth>0.)discard;
      if(ghost)rgba=wire?vec4(.25,.34,.47,.33):vec4(.89,.92,.96,1.);
      else rgba=wire?vec4(.035,.085,.19,.43):vec4(palette(mag),1.);
    }`);
  gl.linkProgram(prog);
  if(!gl.getProgramParameter(prog,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(prog));
  gl.useProgram(prog);
  const loc=k=>gl.getUniformLocation(prog,k);
  const buffers=[data.triangles,data.edges].map(blob=>{
    const arr=decode(blob,Uint32Array),buf=gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,buf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER,arr,gl.STATIC_DRAW);
    return {buf,n:arr.length};
  });
  const live=gl.createBuffer(),reference=el('reference')?gl.createBuffer():null;
  if(reference){
    gl.bindBuffer(gl.ARRAY_BUFFER,reference);
    gl.bufferData(gl.ARRAY_BUFFER,decode(data.reference,Float32Array),gl.STATIC_DRAW);
  }
  gl.enableVertexAttribArray(0);
  gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
  function drawSurface(buffer,ghost,edges){
    gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
    gl.vertexAttribPointer(0,4,gl.FLOAT,false,0,0);
    gl.uniform1i(loc('ghost'),+ghost);
    gl.uniform1i(loc('wire'),0);gl.enable(gl.POLYGON_OFFSET_FILL);gl.polygonOffset(1,1);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,buffers[0].buf);gl.drawElements(gl.TRIANGLES,buffers[0].n,gl.UNSIGNED_INT,0);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    if(edges){
      gl.enable(gl.BLEND);gl.uniform1i(loc('wire'),1);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER,buffers[1].buf);gl.drawElements(gl.LINES,buffers[1].n,gl.UNSIGNED_INT,0);
      gl.disable(gl.BLEND);
    }
  }
  let bound;
  redraw=()=>{
    const r=Math.min(2,devicePixelRatio||1),w=Math.round(canvas.clientWidth*r),h=Math.round(canvas.clientHeight*r);
    if(!w||!h)return;
    if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h;}
    gl.viewport(0,0,w,h);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
    if(field!==bound){gl.bindBuffer(gl.ARRAY_BUFFER,live);gl.bufferData(gl.ARRAY_BUFFER,field,gl.DYNAMIC_DRAW);bound=field;}
    const [a,b,c]=data.span,d=Math.max(Math.hypot(a,b,c),.00001);
    // Fit all accepted shapes and the reference at a common scale.
    const xExtent=Math.abs(Math.cos(angle))*a+Math.abs(Math.sin(angle))*c;
    const zExtent=Math.abs(Math.sin(angle))*a+Math.abs(Math.cos(angle))*c;
    const yExtent=Math.abs(Math.cos(tilt))*b+Math.abs(Math.sin(tilt))*zExtent;
    const freeHeight=h-2*Math.min(.23*h,84*r);
    const size=bending?zoom*2*Math.min(.9*w/Math.max(xExtent,.00001),freeHeight/Math.max(yExtent,.00001))
      :zoom*Math.min(w,h)*1.86/d;
    gl.uniform3f(loc('fit'),size/w,size/h,1.8/d);
    gl.uniform2f(loc('rot'),angle,tilt);gl.uniform1f(loc('scale'),data.scale);
    gl.uniform1i(loc('cut'),+el('clip').checked);
    if(reference && el('reference').checked){
      // The same section plane and camera apply to both geometries. Always
      // keep the computed colour field in front of the reference silhouette.
      drawSurface(reference,true,true);
      gl.clear(gl.DEPTH_BUFFER_BIT);
    }
    drawSurface(live,false,el('wire').checked);
    const pxPerMM=size/(2*r);
    const ideal=88/pxPerMM,power=10**Math.floor(Math.log10(ideal));
    const len=power*[5,2,1].find(v=>v<=ideal/power);
    el('scale').style.width=len*pxPerMM+'px';el('scale').textContent=fmt(len)+' mm';
  };
  const views={iso:[.78,.43],front:[0,0],side:[Math.PI/2,0],top:[0,Math.PI/2]};
  const markView=active=>{
    for(const name of Object.keys(views))el(name).setAttribute('aria-pressed',String(name===active));
  };
  markView(bending?'front':'iso');
  for(const name of Object.keys(views))el(name).onclick=()=>{[angle,tilt]=views[name];zoom=1;markView(name);redraw();};
  el('clip').onchange=()=>{if(el('clip').checked){angle=0;tilt=0;markView('front');}redraw();};
  el('wire').onchange=redraw;
  if(reference)el('reference').onchange=redraw;
  const scaleBy=x=>{zoom=Math.max(.35,Math.min(5,zoom*x));redraw();};
  el('plus').onclick=()=>scaleBy(1.2);el('minus').onclick=()=>scaleBy(1/1.2);
  canvas.onpointerdown=e=>{drag=[e.clientX,e.clientY,angle,tilt];canvas.setPointerCapture(e.pointerId);};
  canvas.onpointermove=e=>{if(drag){markView(null);angle=drag[2]-(e.clientX-drag[0])*.01;tilt=drag[3]+(e.clientY-drag[1])*.01;redraw();}};
  canvas.onlostpointercapture=()=>{drag=null;};
  canvas.addEventListener('wheel',e=>{e.preventDefault();scaleBy(Math.exp(-e.deltaY*.001));},{passive:false});
  canvas.onkeydown=e=>{
    if(!['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home'].includes(e.key))return;
    e.preventDefault();
    if(e.key==='Home')el(bending?'front':'iso').click();
    else{markView(null);angle+=(e.key==='ArrowLeft'?.15:e.key==='ArrowRight'?-.15:0);tilt+=(e.key==='ArrowUp'?.15:e.key==='ArrowDown'?-.15:0);redraw();}
  };
  new ResizeObserver(redraw).observe(canvas);redraw();
}

const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const short=n=>Number.isFinite(n)?Number(n.toPrecision(5)):'—';
const exact=(n,unit)=>Number.isFinite(n)?n+' '+unit:'—';
const fixed=n=>!Number.isFinite(n)?'—':n!==0&&(Math.abs(n)<.001||Math.abs(n)>=1e5)?n.toExponential(3):n.toFixed(3);

// Prefer compact labels, retaining enough precision to distinguish nearby
// load points. Only increase precision where distinct values would coincide.
function labels(frames,key,format) {
  const values=frames.map(f=>f[key]);
  const text=values.map(v=>String(format(v)));
  for(let precision=6;precision<=17;precision++){
    const seen=new Map(),collision=new Set();
    for(const [i,label] of text.entries()){
      if(!Number.isFinite(values[i]))continue;
      if(seen.has(label)&&seen.get(label)!==values[i])collision.add(label);
      seen.set(label,values[i]);
    }
    if(!collision.size)break;
    text.forEach((label,i)=>{
      if(collision.has(label))text[i]=String(Number(values[i].toPrecision(precision)));
    });
  }
  return text;
}
function graph(frames,bending) {
  const metric=bending?'angle':'stroke',unit=bending?'°':'mm';
  const ordinate=bending?'Tip rotation (°)':'Stroke (mm)';
  const description=bending?'Tip rotation in degrees':'Axial stroke in millimeters';
  const vals=frames.filter(f=>Number.isFinite(f[metric]));
  if(!vals.length)return '';
  const bounds=a=>[Math.min(0,...a),Math.max(0,...a)];
  let [xmin,xmax]=bounds(vals.map(f=>f.pressure)),[ymin,ymax]=bounds(vals.map(f=>f[metric]));
  if(xmax===xmin)xmax+=1;
  if(ymax===ymin)ymax+=1;
  const x=p=>50+246*(p-xmin)/(xmax-xmin),y=s=>132-108*(s-ymin)/(ymax-ymin);
  let drawing='';
  for(let i=0;i<5;i++){
    const v=ymin+(ymax-ymin)*i/4;
    drawing+='<path d="M50 '+y(v)+'h246"/><text x="40" y="'+(y(v)+4)+'" text-anchor="end">'+Number(v.toPrecision(3))+'</text>';
  }
  for(let i=0;i<3;i++){
    const v=xmin+(xmax-xmin)*i/2;
    drawing+='<text x="'+x(v)+'" y="151" text-anchor="middle">'+Number(v.toPrecision(4))+'</text>';
  }
  const markers=frames.map((f,i)=>{
    if(!Number.isFinite(f[metric]))return '';
    const last=frames[i-1],cx=x(f.pressure),cy=y(f[metric]);
    if(last&&Number.isFinite(last[metric])&&last.ordinal+1===f.ordinal)
      drawing+='<path class="curve" d="M'+x(last.pressure)+' '+y(last[metric])+' L'+cx+' '+cy+'"/>';
    return '<circle class="dot" data-point="'+i+'" cx="'+cx+'" cy="'+cy+'" r="5"><title>'+exact(f.pressure,'kPa')+' · '+exact(f[metric],unit)+'</title></circle>';
  }).join('');
  return '<svg class="plot" viewBox="0 0 320 180" role="img" aria-label="'+description+' against dominant pressure in kilopascals"><text x="0" y="11">'+ordinate+'</text>'+drawing+markers+'<text x="172" y="174" text-anchor="middle">Pressure (kPa)</text></svg>';
}

export function resultHTML(data) {
  const {frames,scale,name,element}=data;
  const final=frames.at(-1),n=frames.length;
  const omitted=final.ordinal-n;
  const p=labels(frames,'pressure',short),s=labels(frames,'stroke',fixed),u=labels(frames,'peak',fixed);
  const bending=data.bending===true,hasReference=bending&&!!data.reference;
  const angles=bending&&labels(frames,'angle',fixed),lateral=bending&&labels(frames,'lateral',fixed);
  const title=esc(name),locked=n<2?'disabled':'';
  const finalState=data.equilibrium;
  const hasResidual=Number.isFinite(finalState?.residual)&&Number.isFinite(finalState?.tolerance);
  const notes=[...(data.notes||[])];
  for(const f of frames)for(const warning of f.stability?.warnings||[])notes.push('Point '+f.ordinal+' · '+warning);
  const checks=notes.length;
  const reading=(key,values,unit)=>`<span id="${key}" title="${exact(final[key],unit)}">${values[n-1]}</span>`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>${title} · Sigma results</title>
<style>
*{box-sizing:border-box}body{margin:0;color:#192640;background:#f1f4fa;font:14px/1.45 Inter,-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif;font-variant-numeric:tabular-nums}
header{display:flex;align-items:center;height:62px;color:white;background:#121d31;padding:0 max(22px,calc((100% - 1360px)/2));gap:14px}
header b{font-size:16px;letter-spacing:.18em}header b span{display:inline-block;padding:2px 6px 2px 9px;font:700 21px Georgia;border-radius:7px;color:white;background:#435ff5;margin-right:9px}
header small{color:#bfd0e8}header em{margin-left:auto;color:#b6c8e1;font-style:normal;font-size:12px}
main{max-width:1408px;margin:auto;padding:24px}h1{font-size:clamp(23px,2.3vw,35px);letter-spacing:-.04em;line-height:1.15;margin:0 0 6px;overflow-wrap:anywhere}h2{font-size:15px;letter-spacing:-.02em;margin:0}
.sub{font-size:13px;color:#52617a;overflow-wrap:anywhere}section,aside,article{border-radius:15px;border:1px solid #d9e1ef;background:white;overflow:hidden}
.head,.bar,.keys,footer,.ribbon,.transport,.legend div{display:flex;align-items:center;gap:8px}.head,.ribbon,footer,.legend div{justify-content:space-between}
.head{margin:4px 0 22px}.badge{font-size:12px;background:#dcf3ea;color:#126851;padding:8px 12px;border-radius:7px;font-weight:650;white-space:nowrap}
.layout{display:grid;grid-template-columns:minmax(0,1fr) clamp(332px,29%,415px);gap:18px}
section{display:flex;flex-direction:column;min-width:0}.bar{flex-wrap:wrap;padding:12px 17px;border-bottom:1px solid #dbe3ee;justify-content:space-between}
button,label{font-family:inherit;font-size:12px;font-weight:600;line-height:1.4;cursor:pointer}
button{font-size:12px;font-weight:600;color:#374764;background:#fff;border:1px solid #d5deed;border-radius:7px;padding:8px 12px}button:not(:disabled):hover,button:focus-visible{color:#304dda;border-color:#758afd;background:#f1f4ff}
button:disabled{opacity:.48;cursor:default}.keys{gap:5px}label{color:#475573;font-size:12px;display:flex;align-items:center;gap:4px}input{accent-color:#3658df}
.stage{position:relative;flex:1;min-height:clamp(355px,50vh,650px);background:radial-gradient(#dce4f1 0.8px,transparent 1px) 0 0/18px 18px,linear-gradient(120deg,#fbfcff,#f0f5fd);overflow:hidden}
#scene{position:absolute;inset:0;width:100%;height:100%;cursor:grab;touch-action:none}#scene:active{cursor:grabbing}#no-gl,noscript{position:absolute;inset:40% 12% auto;background:white;padding:12px}
.tag,.legend,#scale,.zoom{position:absolute;pointer-events:none}.tag{top:17px;left:19px;color:#647590;font-size:12px}.legend{bottom:17px;left:17px;background:#ffffffeb;border-radius:9px;border:1px solid #dae3f0;padding:10px 13px;font-size:12px;min-width:171px}.legend i{display:block;border-radius:5px;height:6px;background:linear-gradient(to right,#1c417e,#0d89bb,#23bea6,#f3ce55,#ce3a28);margin:7px 0 4px}.legend div{font-size:11px}
#scale{white-space:nowrap;bottom:20px;right:22px;border-bottom:2px solid #445778;text-align:center;padding-bottom:4px;font:11px monospace}.zoom{right:16px;top:16px;display:grid;pointer-events:auto;gap:6px}.zoom button{font-size:18px;padding:4px 11px}
.transport{border-top:1px solid #dbe3ee;padding:15px 18px;gap:15px}.transport button{background:#3c58ed;color:white;min-width:70px;border-color:#3c58ed}.transport input{flex:1;min-width:0;cursor:pointer}.transport output{font:600 12px monospace;white-space:nowrap}
aside{padding:22px;min-width:0}.label{display:block;color:#526380;font-size:12px;font-weight:550}.ribbon{align-items:stretch;margin:16px 0 10px;flex-wrap:wrap}.ribbon div{flex:1;min-width:0;overflow-wrap:anywhere}strong{font-size:clamp(21px,1.8vw,29px);letter-spacing:-.045em;line-height:1.5}strong small{font-size:12px;font-weight:500;letter-spacing:0;color:#455577}#stroke{color:#3858e4}
.offsets{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;padding:10px 0;border-top:1px solid #e1e7ef;font-size:12px;overflow-wrap:anywhere}.offsets b{display:block;margin-top:3px;color:#263550}.offsets #stroke{color:inherit}#angle{color:#3858e4}
.plot{width:100%;margin:6px 0 15px}.plot text{fill:#536580;font-size:11px}.plot path{stroke:#dce4ef;fill:none}.plot path.curve{stroke:#0d9077;stroke-width:2.3}.dot{stroke:white;fill:#0c8b73;stroke-width:2.3;cursor:pointer}.dot.selected{fill:#3658df;stroke:#b7c8ff;stroke-width:4}
.scroll{max-height:232px;overflow:auto}table{width:100%;border-collapse:collapse;font-size:12px;text-align:right}th,td{padding:7px 6px;border-bottom:1px solid #e5ebf3}th{font-size:11px;color:#5c6c84;position:sticky;top:0;background:white}tr.active{color:#2847ca;background:#edf2ff;font-weight:650}td:first-child,th:first-child{text-align:left}td button{padding:3px 8px;color:inherit}tbody tr{cursor:pointer}tbody tr:hover{background:#f3f6fc}
article{padding:17px 21px;margin-top:16px;color:#53617a;font-size:12px;overflow-wrap:anywhere}article summary{cursor:pointer;font-weight:650;color:#334460;font-size:13px}article p:last-child{margin-bottom:0}article .note{color:#845017}footer{color:#64718c;font-size:12px;padding:15px 4px}
@media(max-width:870px){main{padding:15px}.layout{grid-template-columns:1fr;gap:14px}.stage{min-height:370px}.head{flex-wrap:wrap;margin:2px 0 15px}.plot{max-height:215px}header{height:54px}header em{display:none}aside{padding:18px}.tag{font-size:11px}.bar{padding:10px 12px}.keys{flex-wrap:wrap}button{padding:7px 10px}}
@media(max-width:495px){.stage{min-height:335px}.legend{min-width:132px;font-size:10px;padding:7px 9px;bottom:10px;left:10px}.tag{top:10px;left:10px}.zoom{top:10px;right:10px}header{padding:0 14px}header small{font-size:11px}.transport{gap:8px;padding:12px}.transport button{min-width:58px}.badge{padding:5px 9px}footer{flex-wrap:wrap}.sub{font-size:12px}main{padding:11px}th,td{padding:6px 4px}.ribbon{gap:4px}}
[hidden]{display:none!important}
:focus-visible{outline:3px solid #3549c3;outline-offset:2px}
#scene:focus-visible{outline-offset:-4px}
.keys button[aria-pressed=true]{background:#e9efff;color:#253da9;border-color:#576acf}
.checks{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
#review-link{color:#844309;background:#fff4dc;border-color:#be8747}
#review summary{font-size:14px;min-height:24px}
#review .note{padding:8px 12px;margin:4px 0;background:#fff6e5;color:#78400e;border-left:3px solid #b3690e}
.table-choice{justify-content:space-between;margin:0 0 8px;gap:8px;flex-wrap:wrap}
#table-mode{font:inherit;border:1px solid #7585a2;border-radius:6px;background:white;color:#233351;padding:7px 8px;max-width:100%}
#measurements{scroll-padding-top:32px}
#measurements td button{min-height:28px;min-width:28px}
.tag{color:#465b77}.bar button,.zoom button,.scroll button{border-color:#7687a1}
#no-gl{color:#394763;border:1px solid #9eaec2;line-height:1.6;border-radius:8px}
@media(max-width:495px){.head{align-items:flex-start}.checks{gap:6px}.badge,#review-link{font-size:11px;padding:8px}.keys{flex-wrap:wrap}.bar{padding:12px}.keys button{min-height:32px}}
@media print{#review-link{display:none}body{background:white}.layout{display:block}section,aside,article{break-inside:avoid}.keys,.zoom,.transport{display:none}.stage{min-height:390px}.plot{height:195px}.scroll{max-height:none}table{font-size:11px}}
</style></head><body>
<header><b><span>Σ</span>SIGMA</b><small>Simulation report</small><em>Offline viewer · v${esc(data.version)}</em></header>
<main>
<div class="head"><div><h1>${title}</h1><div class="sub">${esc(data.materials)} &nbsp;·&nbsp; ${data.elements.toLocaleString('en-US')} ${esc(element)} elements &nbsp;·&nbsp; ${data.nodes.toLocaleString('en-US')} nodes</div></div><div class="checks"><div class="badge">✓ &nbsp; ${omitted?n+' of '+final.ordinal:n} accepted ${n===1&&!omitted?'state':'states'}</div>${checks?'<button type="button" id="review-link" aria-controls="review">Review '+checks+(checks===1?' warning':' warnings')+'</button>':''}</div></div>
<div class="layout">
<section aria-label="Interactive displacement model">
<div class="bar"><div class="keys"><button id="iso">Fit 3D</button><button id="front">${bending?'Profile':'Front'}</button><button id="side">${bending?'End':'Side'}</button><button id="top">Top</button></div>
<div class="keys">${hasReference?'<label title="Show the undeformed surface in gray behind the solution"><input id="reference" type="checkbox" checked>Reference</label>':''}<label><input id="wire" type="checkbox" ${bending?'':'checked'}>Cell edges</label><label><input id="clip" type="checkbox">Z section</label></div></div>
<div class="stage"><canvas id="scene" tabindex="0" aria-label="Deformed surface. Drag or use arrows to rotate. Press Home to reset."></canvas>
<div class="tag">Displacement · 1× &nbsp; / &nbsp; Orthographic</div><div class="zoom"><button id="plus" aria-label="Zoom in">+</button><button id="minus" aria-label="Zoom out">−</button></div>
<div class="legend">Displacement (mm)<i${scale?'':' style="background:#1c417e"'}></i><div><span>0</span><span>${short(scale)}</span></div></div>
<span id="scale"></span><span id="no-gl" hidden>WebGL 2 is unavailable. The measurements below remain accessible.</span><noscript>Enable JavaScript to inspect the 3D field. The table contains all exported measurements.</noscript></div>
<div class="transport"><button id="play" ${locked}>Play</button><input id="step" type="range" min="0" max="${n-1}" value="${n-1}" step="1" aria-label="Accepted state" ${locked}><output id="index">${final.ordinal} / ${final.ordinal}</output></div>
</section>
<aside><h2>${bending?'Bending response':'Pressure response'}</h2>
<div class="ribbon" aria-live="polite"><div><span class="label">Pressure</span><strong>${reading('pressure',p,'kPa')} <small>kPa</small></strong></div>
${bending?`<div><span class="label">Tip rotation</span><strong>${reading('angle',angles,'°')}°</strong></div></div>
<div class="sub offsets"><div>Lateral tip<b>${reading('lateral',lateral,'mm')} mm</b></div><div>Axial stroke<b>${reading('stroke',s,'mm')} mm</b></div><div>Peak disp.<b>${reading('peak',u,'mm')} mm</b></div></div>`
:`<div><span class="label">Axial stroke</span><strong>${reading('stroke',s,'mm')} <small>mm</small></strong></div></div>
<div class="sub">Peak displacement &nbsp;<b>${reading('peak',u,'mm')} mm</b></div>`}
${graph(frames,bending)}
${bending?'<label class="table-choice">Table columns<select id="table-mode"><option value="bend">Rotation and lateral travel</option><option value="travel">Stroke and peak displacement</option></select></label>':''}
<div id="measurements" class="scroll"><table aria-label="Accepted measurements"><thead><tr><th>Point</th><th>kPa</th>${bending?'<th>Tip, °</th><th>Lateral, mm</th><th hidden>Stroke, mm</th><th hidden>Peak, mm</th>':'<th>Stroke, mm</th><th>Peak, mm</th>'}</tr></thead><tbody>
${frames.map((f,i)=>`<tr><td><button aria-label="Select point ${f.ordinal}">${f.ordinal}</button></td><td title="${exact(f.pressure,'kPa')}">${p[i]}</td>${bending?`<td title="${exact(f.angle,'°')}">${angles[i]}</td><td title="${exact(f.lateral,'mm')}">${lateral[i]}</td>`:''}<td${bending?' hidden':''} title="${exact(f.stroke,'mm')}">${s[i]}</td><td${bending?' hidden':''} title="${exact(f.peak,'mm')}">${u[i]}</td></tr>`).join('')}
</tbody></table></div>
<div class="sub" id="point-check" aria-live="polite" hidden></div></aside></div>
<article><details id="review" ${checks||omitted?'open':''}><summary>Study details${checks?' and checks':''}</summary>
${finalState?'<p><b>Final equilibrium</b> · '+esc(finalState.method)+(hasResidual?' · Relative force residual '+esc(finalState.residual.toExponential(4))+' · Tolerance '+esc(finalState.tolerance.toExponential(4)):'')+'</p>':''}
<p>${data.axis?'Measurement axis '+esc(data.axis)+' · ':''}${data.fixture?'Fixture '+esc(data.fixture)+' · ':''}${data.voxelMM?'Voxel size '+short(data.voxelMM)+' mm':'Conforming mesh'}. Pressure is the signed load with the largest magnitude. Peak displacement is measured over all nodes relative to their material reference.</p>
${bending?`<p>Tip rotation is the unsigned angle between the end face normal and the measurement axis. Lateral tip travel measures the change in tip position relative to the base, perpendicular to this axis.${hasReference?' The gray reference shows the undeformed surface behind the computed shape.':''} The profile looks along Z onto the XY plane.</p>`:''}
<p>Each frame shows a computed equilibrium at actual scale. The connecting lines guide the eye. Playback speed has no physical time meaning. The Z section clips the surface at the center of the displayed range.</p>
${omitted?'<p class="note">'+omitted+(omitted===1?' earlier point was':' earlier points were')+' outside the retained replay history.</p>':''}
${notes.map(t=>'<p class="note">'+esc(t)+'</p>').join('')}</details></article>
<footer><span>Drag to rotate · Scroll to zoom · Select a row to inspect</span><span>Numerical results · No physical validation implied</span></footer></main>
<script type="application/json" id="study-data">${JSON.stringify(data).replaceAll('<','\\u003c')}</script>
<script>(${startReport.toString()})();</script></body></html>`;
}
