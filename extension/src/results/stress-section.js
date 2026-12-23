// Read-only cuts of the reference mesh. H8 reference boxes and T4 elements
// have straight edges. We keep a separate polygon per physical element.
import {csvCell} from './results.js';
import {APP_VERSION} from '../app-info.js';

const hexEdges=[[0,1],[0,2],[0,4],[1,3],[1,5],[2,3],[2,6],[3,7],[4,5],[4,6],[5,7],[6,7]];
const tetEdges=[[0,1],[0,2],[0,3],[1,2],[1,3],[2,3]];
export function stressModel(s,study) {
  const hex=s.elementType==='hex', width=hex?8:4, count=study.elementCount;
  const conn=hex?s.mesh.hexes:s.mesh.tets, material=hex?s.hexMaterial:s.tetMaterial;
  const raw=new Float64Array(count);
  const lo=[Infinity,Infinity,Infinity],hi=[-Infinity,-Infinity,-Infinity];
  for(let i=0;i<s.X0.length;i++) {
    lo[i%3]=Math.min(lo[i%3],s.X0[i]);
    hi[i%3]=Math.max(hi[i%3],s.X0[i]);
  }
  if(!count||count*width!==conn.length||material.length!==count||study.elementType!==s.elementType||
      study.indicatorPa.length!==count||study.recoveredVonMisesPa.length!==count||
      lo.some((v,i)=>!Number.isFinite(v)||!Number.isFinite(hi[i])||v>=hi[i]))
    throw Error('The mesh and stress fields do not match.');
  let max=0,sum=0;
  for(let i=0;i<count;i++){
    raw[i]=s.vonMises[i*(hex?6:1)];
    if(![raw[i],study.recoveredVonMisesPa[i],study.indicatorPa[i]].every(x=>Number.isFinite(x)&&x>=0))
      throw Error('A stress reading is unavailable.');
    max=Math.max(max,raw[i]);sum+=raw[i];
  }
  return {conn,material,width,count,lo,hi,X:s.X0,x:s.x,raw,recovered:study.recoveredVonMisesPa,change:study.indicatorPa,
    rawMax:max,rawMean:sum/count,stressMax:Math.max(max,study.summary.maxRecoveredPa),info:study.summary};
}

export function centroid(m,e,axis) {
  let v=0;
  for(let j=0;j<m.width;j++) v+=m.X[3*m.conn[e*m.width+j]+axis];
  return v/m.width;
}

export function section(m,axis,position,deformed=false) {
  if(![0,1,2].includes(axis)||!Number.isFinite(position))throw Error('Invalid cutting plane.');
  const axes=[0,1,2].filter(k=>k!==axis);
  const {conn,width,X}=m, edges=width===8?hexEdges:tetEdges, coords=deformed?m.x:X;
  const polygons=[];
  // Half-open cut avoids double-counting coplanar neighbours.
  for(let e=0,k=0;e<m.count;e++,k+=width){
    let below=false,above=false;
    for(let i=k;i<k+width;i++) {
      if(X[3*conn[i]+axis]<=position)below=true;else above=true;
    }
    if(!below||!above)continue;
    const pts=[];
    let u=0,v=0;
    for(const [a,b] of edges) {
      const i=3*conn[k+a],j=3*conn[k+b],l=X[i+axis],h=X[j+axis];
      if((l<=position)===(h<=position))continue;
      const t=(position-l)/(h-l);
      const xy=(buffer,d)=>buffer[i+d]*(1-t)+buffer[j+d]*t;
      const p=xy(X,axes[0]),q=xy(X,axes[1]);
      if(pts.some(r=>r.p===p&&r.q===q))continue;
      pts.push({p,q,x:xy(coords,axes[0]),y:xy(coords,axes[1])});
      u+=p;v+=q;
    }
    if(pts.length<3)continue;
    // Order corners in reference space, even when a bent sheet overlaps itself in projection.
    u/=pts.length;v/=pts.length;
    pts.sort((a,b)=>Math.atan2(a.q-v,a.p-u)-Math.atan2(b.q-v,b.p-u));
    polygons.push({e,pts});
  }
  return {axes,polygons};
}

export function stressCSV(m,loads,resolution) {
  const rows=['version,element,element_index_0,material_index_0,resolution,pressure_surfaces_Pa_json,reference_x_mm,reference_y_mm,reference_z_mm,raw_von_Mises_kPa,recovered_von_Mises_kPa,rms_Cauchy_change_kPa'];
  const pressure=csvCell(JSON.stringify(loads.map(l=>({shellId:l.shellId,pressurePa:l.currentPressure}))));
  const res=Number.isSafeInteger(resolution)?resolution:'';
  for(let e=0;e<m.count;e++)rows.push([APP_VERSION,m.width===8?'H8':'T4',e,m.material[e],res,pressure,
    ...[0,1,2].map(a=>1000*centroid(m,e,a)),m.raw[e]/1000,m.recovered[e]/1000,m.change[e]/1000].join(','));
  return rows.join('\r\n')+'\r\n';
}
