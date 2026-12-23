// Postprocess one accepted configuration. Nothing here writes solver state.
// Each patch belongs to one material and one face-connected fan at a node.
import {copyMaterialForRecovery} from '../materials/material.js';
import {sampleFailure} from './results.js';
import {validHexGeometry, tetJacobian} from '../mesh/geometry-validity.js';

const H8 = [[0,1,2,3],[4,5,6,7],[0,1,4,5],[2,3,6,7],[0,2,4,6],[1,3,5,7]];
const T4 = [[0,1,2],[0,1,3],[0,2,3],[1,2,3]];
const N = new Float64Array(64);
for (let p=0;p<8;p++) for (let a=0;a<8;a++) {
  let n=1;
  for(let mask=1;mask<=4;mask*=2)n*=0.5*(1+(((a^p)&mask)?-1:1)/Math.sqrt(3));
  N[8*p+a]=n;
}

export function patchStressUnavailable(s) {
  const q=s?.staticSolve;
  if(s?.converged!==true || s.staticActive || s._staticTrial || s._staticEvaluating || s._advancingStatic ||
    (q && (q.step!==s.totalSteps || !q.completed || !q.converged || q.loadFractionReached!==1)) ||
    (s._pressureSchedule?.length && s._scheduleIdx!==s._pressureSchedule.length-1))
    return 'Finish the solve and reach equilibrium at the final load.';
  const tol=Math.min(s.forceTolerance,q?.tolerance ?? Infinity);
  if(!Number.isFinite(tol) || !(s.relativeResidual>=0 && s.relativeResidual<tol) ||
     s.invalidElementCount!==0 || s._collapseDetected || s._stressInvalid || sampleFailure({stability:s.materialStability}))
    return 'Recovery requires valid elements and a passing force balance.';
  if(s.elementType!=='tet' && s.elementType!=='hex')return 'Recovery requires T4 or H8 elements.';
  if(s.elementType==='tet' && s.useFBar)return 'Recovery is unavailable for F-bar tetrahedra.';
  if(s.useContact && s.contact?.enabled!==false &&
    (s.contact?.diagnostics?.()?.evaluated!==true || s.contact.lastContactCount!==0))
    return 'Recovery requires no active contact pairs.';
  return null;
}

// Disjoint sets on local element corners, never on global node IDs alone.
// A common edge or point cannot connect separate sides of a slit.
function patches(conn,width,mat) {
  const faces=width===8?H8:T4, nf=faces.length, size=mat.length*nf;
  const parents=new Int32Array(conn.length).fill(-1);
  const owners=new Int32Array(2**Math.ceil(Math.log2(1.5*size)));
  const mask=owners.length-1, linked=new Uint8Array(mat.length);
  let sharedFaces=0, interfaceFaces=0;
  function root(i) {
    while(parents[i]>=0) {
      const p=parents[i];
      if(parents[p]>=0)parents[i]=parents[p];
      i=p;
    }
    return i;
  }
  function unite(i,j) {
    let l=root(i),r=root(j);
    if(l===r)return;
    if(parents[l]>parents[r]){const tmp=l;l=r;r=tmp;}
    parents[l]+=parents[r];parents[r]=l;
  }
  const other=new Int32Array(4);
  for(let id=0;id<size;id++) {
    const e=Math.floor(id/nf),offset=e*width,face=faces[id%nf];
    // The hash is order independent. Resolve all collisions by comparing
    // the full face. A negative owner marks an already matched face.
    let hash=0;
    for(let i=0;i<face.length;i++){
      const x=Math.imul(conn[offset+face[i]]+1,0x9e3779b1);
      hash+=Math.imul(x^(x>>>16),0x85ebca6b);
    }
    let slot=hash&mask;
    for(;;slot=(slot+1)&mask){
      const owner=owners[slot];
      if(!owner){owners[slot]=id+1;break;}
      const old=Math.abs(owner)-1, t=Math.floor(old/nf), local=faces[old%nf];
      let i=0;
      for(;i<face.length;i++){
        const node=conn[offset+face[i]];
        let j=0;
        while(j<local.length && conn[t*width+local[j]]!==node)j++;
        if(j===local.length)break;
        other[i]=t*width+local[j];
      }
      if(i<face.length)continue;
      if(owner<0 || e===t)throw Error('Recovery found a non-manifold face.');
      owners[slot]=-owner;
      if(mat[t]!==mat[e]){interfaceFaces++;break;}
      for(let a=0;a<face.length;a++)unite(offset+face[a],other[a]);
      linked[t]=linked[e]=1;
      sharedFaces++;
      break;
    }
  }
  let count=0;
  for(let i=0;i<parents.length;i++)if(parents[i]<0)parents[i]=--count;
  for(let i=0;i<parents.length;i++)if(parents[i]>=0)parents[i]=parents[root(i)];
  for(let i=0;i<parents.length;i++)parents[i]=~parents[i];
  return {patch:parents,count:-count,sharedFaces,interfaceFaces,
    isolatedElements:linked.reduce((n,v)=>n+1-v,0)};
}

function check(ok) {
  if(!ok)throw Error('Invalid or stale stress field. Rebuild the mesh and solve again.');
}

// Store the three normal and three shear components of the deviator and
// the signed pressure independently. Hydrostatic stress belongs in the
// tensor discrepancy but cancels out of equivalent stress.
const D=7;
function readFields(s,hex,conn,mat,vol) {
  const materials=s.materials.map(copyMaterialForRecovery);
  const width=hex?8:4, ng=hex?8:1, stride=hex?6:1;
  const x=new Float64Array(3*width), F=new Float64Array(9);
  const field=new Float64Array(D*ng*mat.length);
  check(s.x.length===3*s.N && s.X0.length===3*s.N && s.vonMises.length===s.T && s.J.length===s.T);
  for(const v of [s.x,s.X0,s.f,s.v,s.reactions,s._currentNodalLoads])check(v.every(Number.isFinite));
  check(s.shellLoads.every(load=>Number.isFinite(load.currentPressure)));
  for(let e=0;e<mat.length;e++) {
    const m=materials[mat[e]], first=e*stride;
    check(m && Number.isFinite(vol[e]) && vol[e]>0);
    for(let a=0;a<width;a++) {
      const id=conn[e*width+a];
      check(Number.isInteger(id) && id>=0 && id<s.N);
      for(let j=0;j<3;j++)x[3*a+j]=s.x[3*id+j];
    }
    if(hex)check(validHexGeometry(x,s._hexReference[e]));
    for(let i=3;i<x.length;i++)x[i]-=x[i%3];
    if(!hex)check(tetJacobian(x[3],x[4],x[5],x[6],x[7],x[8],x[9],x[10],x[11],s._inverseReferenceDet[e])>1e-10);
    let vm=0,v=0,min=Infinity,max=-Infinity;
    for(let p=0;p<ng;p++) {
      const gp=e*ng+p, G=hex?s.hexG:s.X_inv;
      F.fill(0);
      for(let a=1;a<width;a++){
        const g=hex?gp*24+3*a:9*e+3*(a-1);
        for(let i=0;i<3;i++)for(let j=0;j<3;j++)F[3*i+j]+=x[3*a+i]*G[g+j];
      }
      const r=m.stressFromF(F);
      check(!r.invalid);
      vm+=r.vonMises;
      const b=D*gp, t=r.sigma;
      field[b]=t[0]-r.localPressure;
      field[b+1]=t[4]-r.localPressure;
      field[b+2]=t[8]-r.localPressure;
      field[b+3]=t[1];field[b+4]=t[2];field[b+5]=t[5];
      if(hex) {
        // Use the exact same Gauss determinant and mean-J pressure as Q1/P0.
        const J=F[0]*(F[4]*F[8]-F[5]*F[7])+F[1]*(F[5]*F[6]-F[3]*F[8])+F[2]*(F[3]*F[7]-F[4]*F[6]);
        check(J>1e-10 && s.hexW[gp]>0);
        min=Math.min(min,J);max=Math.max(max,J);v+=s.hexW[gp]*J;
      } else {
        check(r.J===s.J[e]);
        field[b+6]=r.localPressure;
      }
    }
    if(hex) {
      const theta=v/vol[e], pressure=m.bulk*Math.log(theta)/theta;
      check(theta===s.hexTheta[e] && Number.isFinite(pressure) && min===s.J[first] && max===s.J[first+1]);
      for(let p=0;p<ng;p++)field[D*(e*ng+p)+6]=pressure;
    }
    for(let i=0;i<stride;i++) {
      check(s.tetMaterial[first+i]===mat[e] && vm/ng===s.vonMises[first+i]);
      if(hex && i>=2)check(s.J[first+i]===s.hexTheta[e]);
    }
  }
  return field;
}

function vonMises(t) {
  return Math.hypot(t[0]-t[1],t[1]-t[2],t[2]-t[0],Math.sqrt(6)*t[3],
    Math.sqrt(6)*t[4],Math.sqrt(6)*t[5])/Math.SQRT2;
}
function norm2(t,i,r,j) {
  const p=t[i+6]-r[j+6];
  const x=t[i]-r[j]+p,y=t[i+1]-r[j+1]+p,z=t[i+2]-r[j+2]+p;
  const xy=t[i+3]-r[j+3],xz=t[i+4]-r[j+4],yz=t[i+5]-r[j+5];
  return x*x+y*y+z*z+2*(xy*xy+xz*xz+yz*yz);
}

// Mass-lumped L2 projection in reference volume. Shape-function weights
// preserve constant stresses on a patch, including boundary patches.
export function recoverPatchStress(s) {
  const reason=patchStressUnavailable(s);
  if(reason)throw Error(reason);
  const hex=s.elementType==='hex',width=hex?8:4,ng=hex?8:1;
  const conn=hex?s.mesh.hexes:s.mesh.tets, mat=hex?s.hexMaterial:s.tetMaterial;
  const vol=hex?s.hexV:s.V0, n=hex?s.H:s.T;
  check(n>0 && mat.length===n && conn.length===n*width && vol.length===n);
  const raw=readFields(s,hex,conn,mat,vol);
  const {patch,count,sharedFaces,interfaceFaces,isolatedElements}=patches(conn,width,mat);
  const nodal=new Float64Array(count*D), mass=new Float64Array(count);
  for(let e=0;e<n;e++)for(let p=0;p<ng;p++){
    const gp=e*ng+p,b=gp*D;
    for(let a=0;a<width;a++){
      const j=patch[width*e+a];
      const w=hex?s.hexW[gp]*N[p*8+a]:vol[e]/4;
      mass[j]+=w;
      for(let d=0;d<D;d++)nodal[D*j+d]+=w*raw[b+d];
    }
  }
  for(let i=0;i<count;i++) {
    check(mass[i]>0 && Number.isFinite(mass[i]));
    for(let d=0;d<D;d++)nodal[D*i+d]/=mass[i];
  }

  const recoveredVonMisesPa=new Float64Array(n), indicatorPa=new Float64Array(n);
  const local=new Float64Array(D);
  let sum=0,peak=0,err=0,high=0,worst=0;
  for(let e=0;e<n;e++){
    let vm=0,q=0;
    for(let p=0;p<ng;p++) {
      const gp=ng*e+p,b=D*gp;
      local.fill(0);
      for(let a=0;a<width;a++) {
        const j=D*patch[width*e+a],w=hex?N[8*p+a]:0.25;
        for(let d=0;d<D;d++)local[d]+=w*nodal[j+d];
        if(!hex)q+=norm2(nodal,j,raw,b)/20;
      }
      vm+=vonMises(local)/ng;
      // The tetrahedral mass entries are V*(1+delta_ab)/20. Integrate
      // the squared jump exactly rather than sampling only its centroid.
      q+=norm2(local,0,raw,b)*(hex?s.hexW[gp]/vol[e]:16/20);
    }
    const eta=Math.sqrt(q);
    check(Number.isFinite(vm) && Number.isFinite(eta));
    recoveredVonMisesPa[e]=vm;indicatorPa[e]=eta;
    sum+=vm;err+=eta;peak=Math.max(peak,vm);
    if(eta>high){high=eta;worst=e;}
  }
  check(Number.isFinite(sum+err));
  return {elementType:s.elementType,elementCount:n,recoveredVonMisesPa,indicatorPa,
    method:'Reference-volume nodal projection on face-connected, same-material patches',
    note:'Local change is the RMS difference between raw and recovered Cauchy tensors. It is not an error bound. Keep raw stresses for reporting.',
    summary:{meanRecoveredPa:sum/n,maxRecoveredPa:peak,meanIndicatorPa:err/n,maxIndicatorPa:high,
      peakIndicatorElement:worst,isolatedElements,sharedFaces,interfaceFaces,patchCount:count}};
}
