// Read-only, mesh-node measurements in SI units. Node IDs are zero-based.
// Callers supply a meshId/revision and clear anchors after remeshing. Snapshots
// copy node coordinates so subsequent solver steps cannot change saved values.
const finite = value => typeof value === 'number' && Number.isFinite(value);
const subtract = (a,b) => a.map((value,i)=>value-b[i]);
const dot = (a,b) => a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const cross = (a,b) => [a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
const length = a => Math.hypot(...a);
const vector = p => {
  const a = p?.length === 3 ? Array.from(p) : p && [p.x,p.y,p.z];
  return a?.every(finite) ? a : null;
};
const fieldCount = (X0,x) => X0 && x && Number.isInteger(X0.length/3)
  && X0.length > 0 && x.length === X0.length ? X0.length/3 : 0;
const failedNode = (nodeId,meshId,reason) => ({valid:false,status:'invalid',nodeId,meshId,
  reference:null,current:null,displacement:null,magnitude:null,reason});

export function nodeDisplacement(X0,x,nodeId,{meshId=null}={}) {
  const count=fieldCount(X0,x);
  if (!count) return failedNode(nodeId,meshId,'Reference and current coordinates must be matching, non-empty XYZ arrays.');
  if (!Number.isInteger(nodeId) || nodeId < 0 || nodeId >= count) {
    return failedNode(nodeId,meshId,`Choose a zero-based node ID from 0 to ${count-1} on this mesh.`);
  }
  const offset=nodeId*3;
  const reference=[X0[offset],X0[offset+1],X0[offset+2]];
  const current=[x[offset],x[offset+1],x[offset+2]];
  if (![...reference,...current].every(finite)) return failedNode(nodeId,meshId,'This node has non-finite coordinates.');
  const displacement=subtract(current,reference), magnitude=length(displacement);
  if (!finite(magnitude)) return failedNode(nodeId,meshId,'This node has a non-finite displacement.');
  return {valid:true,status:'ok',nodeId,meshId,reference,current,displacement,magnitude,reason:null};
}

// The maximum is over every finite-element node, including interior nodes.
// A bad coordinate invalidates the claim of a maximum over the whole mesh.
export function maximumNodalDisplacement(X0,x,{meshId=null}={}) {
  const nodeCount=fieldCount(X0,x), scope='all_mesh_nodes';
  if (!nodeCount) return {...failedNode(null,meshId,'Reference and current coordinates must be matching, non-empty XYZ arrays.'),nodeCount:0,scope};
  let winner=0,maximum=-1;
  for(let nodeId=0;nodeId<nodeCount;nodeId++) {
    const i=3*nodeId;
    const dx=x[i]-X0[i],dy=x[i+1]-X0[i+1],dz=x[i+2]-X0[i+2];
    const magnitude=Math.hypot(dx,dy,dz);
    if (!finite(X0[i])||!finite(X0[i+1])||!finite(X0[i+2])
        ||!finite(x[i])||!finite(x[i+1])||!finite(x[i+2])||!finite(magnitude)) {
      return {...failedNode(null,meshId,`Node ${nodeId} has non-finite coordinates or displacement; a maximum over all nodes is unavailable.`),nodeCount,invalidNodeId:nodeId,scope};
    }
    // Keep the lowest ID for an exact tie, including the undeformed mesh.
    if(magnitude>maximum){maximum=magnitude;winner=nodeId;}
  }
  return {...nodeDisplacement(X0,x,winner,{meshId}),nodeCount,scope};
}

const invalidFit = (status,reason) => ({valid:false,status,kappa:null,R:null,center:null,
  normal:null,u:null,v:null,arcAngle:null,arcLength:null,reason});

/**
 * Unsigned circumcircle curvature through three ordered points. This is not a
 * local material-curvature field or a maximum-curvature calculation.
 * Relative tolerances avoid metre/millimetre-dependent degeneracy decisions.
 */
export function threePointCurvature(pointA,pointB,pointC,{
  relativeTolerance=64*Number.EPSILON,nearCollinearTolerance=1e-8,
}={}) {
  const a=vector(pointA),b=vector(pointB),c=vector(pointC);
  if (!a||!b||!c) return invalidFit('invalid','Three finite XYZ points are required.');
  if (!finite(relativeTolerance)||relativeTolerance<0||!finite(nearCollinearTolerance)||nearCollinearTolerance<relativeTolerance) {
    return invalidFit('invalid','Curvature tolerances must be finite and non-negative, with the warning tolerance at least the round-off tolerance.');
  }
  const AB=subtract(b,a),AC=subtract(c,a),BC=subtract(c,b);
  const sides=[length(AB),length(AC),length(BC)],scale=Math.max(...sides);
  if (!finite(scale)) return invalidFit('invalid','Point separation is outside the finite numeric range.');
  if (scale===0 || Math.min(...sides)<=scale*relativeTolerance) {
    return invalidFit('coincident','Three distinct positions are required; two or more points coincide within relative numeric tolerance.');
  }
  // Work around point A in a normalized frame to avoid products of tiny or
  // very large coordinates in the area and circumcentre calculations.
  const ab=AB.map(value=>value/scale),ac=AC.map(value=>value/scale);
  const n=cross(ab,ac),area2=length(n);
  const condition=area2; // Twice triangle area / longest-edge squared.
  if(area2<=relativeTolerance) {
    return {valid:true,status:'straight',kappa:0,R:Infinity,center:null,normal:null,u:null,v:null,
      arcAngle:null,arcLength:null,condition,relativeTolerance,
      reason:'Points are collinear within relative numeric tolerance. Curvature is zero and radius is infinite; no unique finite circle exists.'};
  }
  const lengths=sides.map(value=>value/scale);
  const kappa=(2*area2/(lengths[0]*lengths[1]*lengths[2]))/scale;
  const R=1/kappa;
  if(!finite(kappa)||!finite(R)||kappa<=0||R<=0) return invalidFit('invalid','The circle radius or curvature is outside the finite numeric range.');
  const u=ab.map(value=>value/lengths[0]),normal=n.map(value=>value/area2),v=cross(normal,u);
  const projectedX=dot(ac,u),projectedY=dot(ac,v);
  const cx=lengths[0]/2,cy=(dot(ac,ac)-2*cx*projectedX)/(2*projectedY);
  const offset=u.map((value,i)=>value*cx+v[i]*cy);
  const center=a.map((value,i)=>value+offset[i]*scale);
  if(!center.every(finite)) return invalidFit('invalid','The circle center is outside the finite numeric range.');
  const angularPosition=p=>Math.atan2(dot(subtract(p,offset),v),dot(subtract(p,offset),u));
  const angles=[[0,0,0],ab,ac].map(angularPosition);
  const positive=value=>(value%(2*Math.PI)+2*Math.PI)%(2*Math.PI);
  const arcAngle=Math.min(2*Math.PI,positive(angles[1]-angles[0])+positive(angles[2]-angles[1]));
  const arcLength=R*arcAngle;
  const near=condition<=nearCollinearTolerance;
  return {valid:true,status:near?'near-collinear':'curved',kappa,R,center,normal,u,v,
    arcAngle,arcLength:finite(arcLength)?arcLength:null,condition,relativeTolerance,
    reason:near?'The points are nearly collinear. The fitted circle is sensitive to small coordinate changes.':null};
}

export function measureNodeAnchors(X0,x,nodeIds,{meshId=null}={}) {
  const ids=Array.isArray(nodeIds)||ArrayBuffer.isView(nodeIds)?Array.from(nodeIds):[];
  const base={meshId,nodeIds:ids,anchors:[]};
  if(!ids.length) return {...base,valid:false,status:'incomplete',reason:'Select mesh nodes to create a measurement.'};
  if(new Set(ids).size!==ids.length) return {...base,valid:false,status:'duplicate-nodes',reason:'Choose distinct node IDs for the measurement.'};
  const anchors=ids.map(nodeId=>nodeDisplacement(X0,x,nodeId,{meshId}));
  const invalid=anchors.find(anchor=>!anchor.valid);
  return {...base,anchors,valid:!invalid,status:invalid?'invalid':'ok',reason:invalid?.reason||null};
}

export function measureDistance(X0,x,nodeIds,options={}) {
  const snapshot=measureNodeAnchors(X0,x,nodeIds,options);
  const blank={...snapshot,distance:null,referenceDistance:null,change:null,vector:null,referenceVector:null};
  if(!snapshot.valid) return blank;
  if(snapshot.anchors.length!==2) return {...blank,valid:false,status:'incomplete',reason:'Select exactly two distinct nodes for distance.'};
  const [a,b]=snapshot.anchors;
  const vector=subtract(b.current,a.current),referenceVector=subtract(b.reference,a.reference);
  const distance=length(vector),referenceDistance=length(referenceVector),change=distance-referenceDistance;
  if(![distance,referenceDistance,change].every(finite))return {...blank,valid:false,status:'invalid',reason:'The measured distance is outside the finite numeric range.'};
  // Distinct nodes may physically meet: a measured distance of zero is valid.
  return {...snapshot,distance,referenceDistance,change,vector,referenceVector};
}

export function measureCurvature(X0,x,nodeIds,options={}) {
  const snapshot=measureNodeAnchors(X0,x,nodeIds,options);
  const blank={...snapshot,kappa:null,R:null,fit:null,referenceFit:null};
  if(!snapshot.valid) return blank;
  if(snapshot.anchors.length!==3) return {...blank,valid:false,status:'incomplete',reason:'Select exactly three distinct nodes for curvature.'};
  const fit=threePointCurvature(...snapshot.anchors.map(anchor=>anchor.current),options);
  const referenceFit=threePointCurvature(...snapshot.anchors.map(anchor=>anchor.reference),options);
  return {...snapshot,valid:fit.valid,status:fit.status,reason:fit.reason,kappa:fit.kappa,R:fit.R,fit,referenceFit};
}
