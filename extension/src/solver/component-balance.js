// Build topology once from volume elements. A shared vertex transfers force,
// even when there is no shared face. Surface triangles are not constraints.
export function componentMap(count, cells, width) {
  const parent=Int32Array.from({length: count},(_,i)=>i);
  function root(i) {
    while(parent[i]!==i) { parent[i]=parent[parent[i]]; i=parent[i]; }
    return i;
  }
  for(let k=0;k<cells.length;k+=width) {
    const a=root(cells[k]);
    for(let j=1;j<width;j++) parent[root(cells[k+j])]=a;
  }
  const ids=new Map();
  for(let i=0;i<count;i++) parent[i]=root(i);
  for(let i=0;i<count;i++) {
    const id=parent[i];
    if(!ids.has(id)) ids.set(id,ids.size);
    parent[i]=ids.get(id);
  }
  if(ids.size===1) return null;
  return {index:parent, count:ids.size, sums:new Float64Array(ids.size*6)};
}

// A small free part must meet its own force criterion, even next to a much
// more heavily loaded one. Prescribed displacements may supply the only
// force scale. Forces on immobile supports cannot mask a free imbalance.
export function componentResidual(s) {
  const {index,count,sums}=s._components;
  sums.fill(0);
  for(let i=0;i<s.N;i++) {
    const k=6*index[i], held=s._fixedMask ? s._fixedMask[i] : s.fixedNodes.has(i);
    let free=false;
    for(let a=0;a<3;a++) {
      const j=3*i+a, fi=s._internalForce[j], fe=s._externalForce[j];
      if(held || s._dofMask[j]) {
        if(s._dofValues[j]) sums[k+3]+=fi*fi;
      } else {
        free=true;
        sums[k]+=s.f[j]*s.f[j];
        if (s.f[j]!==0 && (fe!==0 || fi!==0)) sums[k+5]=1;
        sums[k+1]+=fi*fi;
        sums[k+2]+=fe*fe;
      }
    }
    if(free && s._roundoffByNode) sums[k+4]+=s._roundoffByNode[i]**2;
  }
  let worst=0, id=null;
  for(let i=0;i<count;i++) {
    const k=6*i, scale=Math.max(sums[k+1],sums[k+2]||sums[k+3]);
    const noise=sums[k+2]===0 && sums[k+3]===0 ? sums[k+4] : 0;
    // Never lose a loaded component to overflow or underflow in a squared norm.
    if (!Number.isFinite(scale) || (sums[k]===0 && sums[k+5] && scale===0)) {
      return {relative:Infinity,id:i};
    }
    const r=sums[k]<=noise?0:Math.sqrt(sums[k])/Math.sqrt(scale);
    if(!Number.isFinite(r)) return {relative:Infinity,id:i};
    if(r>worst) {worst=r; id=i;}
  }
  return {relative:worst,id};
}
