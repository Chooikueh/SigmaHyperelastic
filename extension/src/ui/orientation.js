// Camera orientation only. The solver uses world coordinates throughout.
const axes = [
  ['X', 'side', 'Right', 1, 0, 0], ['−X', 'left', 'Left', -1, 0, 0],
  ['Y', 'top', 'Top', 0, 1, 0], ['−Y', 'bottom', 'Bottom', 0, -1, 0],
  ['Z', 'front', 'Front', 0, 0, 1], ['−Z', 'back', 'Back', 0, 0, -1]
];
const radius = 33, pitch = 24.25;
const svgNS = 'http://www.w3.org/2000/svg';

// Opposite axes share a screen position when viewed end-on. Other axes
// overlap at 45°. Keep the projections exact and move only the click targets.
function spaceLabels(points) {
  // With a pole nearly on the camera ray, align that label with the hub.
  // Put the far label in the gap between the other two axes, so even in
  // a standard plan or elevation the opposite view is one click away.
  const pole=points.findIndex(p=>p.z>.985);
  if(pole!==-1) {
    const near=points[pole],far=points[pole^1];
    const other=points[(pole+2)%6];
    near.x=near.y=0;
    far.x=.53*(other.y-other.x);
    far.y=.53*(-other.x-other.y);
  }
  for (let pass=0; pass<24; pass++) {
    let separated=true;
    for (let i=1; i<points.length; i++) {
      const a=points[i];
      for (let j=0; j<i; j++) {
        const b=points[j];
        let dx=a.x-b.x, dy=a.y-b.y, d=Math.hypot(dx,dy);
        if (d>=pitch-.01) continue;
        separated=false;
        if (Math.abs(a.y*b.x-a.x*b.y)<.01 && a.x*b.x+a.y*b.y>0) {
          // Collinear projections cannot spread far enough along one spoke.
          dx=-a.y;dy=a.x;
        } else if (d<.01) {
          // A diagonal split in axial views, tangential split in edge views.
          if (Math.hypot(a.x,a.y)<1) {dx=-1;dy=1;}
          else {dx=-a.y;dy=a.x;}
          d=0;
        }
        const offset=(pitch-d)/(2*Math.hypot(dx,dy));
        a.x+=dx*offset; a.y+=dy*offset;
        b.x-=dx*offset; b.y-=dy*offset;
      }
    }
    if(separated) break;
    for (const p of points) {
      const factor=Math.max(1,Math.hypot(p.x,p.y)/radius);
      p.x/=factor; p.y/=factor;
    }
  }
}

export function installOrientation({S,THREE,setView}) {
  const viewport=document.querySelector('.viewport');
  const host=document.createElement('div');
  host.className='orientation';
  host.setAttribute('role','toolbar');
  host.setAttribute('aria-label','Camera views. Use arrow keys to choose an axis and Enter to align.');
  const svg=document.createElementNS(svgNS,'svg');
  svg.setAttribute('viewBox','-45 -45 90 90');
  svg.setAttribute('aria-hidden','true');
  host.append(svg);
  const previous=new THREE.Quaternion();
  const inverse=new THREE.Quaternion();
  const local=new THREE.Vector3();
  const points=axes.map(([label,view,name,x,y,z],index)=>{
    const sign=index%2?'minus':'plus';
    const axis=label.slice(-1).toLowerCase();
    const line=document.createElementNS(svgNS,'path');
    line.setAttribute('class','orientation-'+axis+' '+sign);
    svg.append(line);
    const button=document.createElement('button');
    button.type='button';
    button.className=line.getAttribute('class');
    button.textContent=label;
    button.dataset.axisView=view;
    button.title=name+' view ('+(index%2?'':'+')+label+')';
    button.setAttribute('aria-label',button.title);
    button.tabIndex=index===0?0:-1;
    button.addEventListener('focus',()=>activate(index));
    button.addEventListener('click',()=>{
      if (!S.layers.length) return;
      const controls=S.controls;
      // Finish the previous orbit's inertia before snapping to the new view.
      if(controls.enableDamping) {
        controls.enableDamping=false;
        try {controls.update();} finally {controls.enableDamping=true;}
      }
      setView(view);
      update();
    });
    host.append(button);
    return {button,line,axis:new THREE.Vector3(x,y,z)};
  });
  const hub=document.createElementNS(svgNS,'circle');
  hub.setAttribute('r','2.7');
  svg.append(hub);
  function activate(index) {
    points.forEach(({button},i)=>{button.tabIndex=i===index?0:-1;});
  }
  host.addEventListener('keydown',event=>{
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const i=points.findIndex(p=>p.button===event.target), count=points.length;
    const next={ArrowRight:i+1,ArrowDown:i+1,ArrowLeft:i-1,ArrowUp:i-1,Home:0,End:count-1}[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    event.stopPropagation();
    points[(next+count)%count].button.focus({preventScroll:true});
  });
  viewport.append(host);
  let fits=false, dirty=true;
  const observer=new ResizeObserver(([entry])=>{
    fits=entry.contentRect.width>=416 && entry.contentRect.height>=345;
    update();
  });
  observer.observe(viewport);
  // Mirror toolbar, keyboard and orbit changes before the next GPU frame.
  // The regular refresh still covers loading a new model without rotation.
  S.controls.addEventListener('change',update);
  function update() {
    const visible=fits && S.layers.length>0;
    if (host.hidden!==!visible) host.hidden=!visible;
    if (!visible || (!dirty && previous.equals(S.camera.quaternion))) return;
    dirty=false;
    previous.copy(S.camera.quaternion);
    inverse.copy(previous).invert();
    for (const p of points) {
      local.copy(p.axis).applyQuaternion(inverse);
      p.x=p.anchorX=radius*local.x;
      p.y=p.anchorY=-radius*local.y;
      p.z=local.z;
    }
    spaceLabels(points);
    for (const p of points) {
      const x=p.x.toFixed(2), y=p.y.toFixed(2);
      // A short extension joins a displaced target to its projected endpoint.
      p.line.setAttribute('d',`M0 0 L${p.anchorX.toFixed(2)} ${p.anchorY.toFixed(2)} L${x} ${y}`);
      p.button.style.transform=`translate(${x}px,${y}px)`;
      p.button.setAttribute('aria-pressed',String(p.z>.99998));
    }
  }
  update();
  return update;
}
