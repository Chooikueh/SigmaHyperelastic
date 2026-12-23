// Constitutive checks at the actual integration points. See docs/materials.md and the
// report scope text for the limitations. This checks W(F) at the local J even when
// pressure is subsequently averaged. There is no clipping or parameter edit.
import { OgdenMaterial, YeohMaterial } from './material.js';

// On 1/r <= x_i = lambda_i/cbrt(J) <= r, d(x) >= u and
// max s(x_i) - min s(x_i) <= b. These sufficient bounds skip the spectral
// derivatives only when all the checks below are already settled. Failure
// to bound a mixed-sign fit just selects the pointwise calculation.
function shortcut(m, r) {
  let u = 0, v = 0, b = 0, scale = 0;
  for (let k = 0; k < m._mu.length; k++) {
    if (m._mu[k] === 0) continue;
    const a = m._alpha[k], p = m._mu[k] * r**a, q = m._mu[k] * (1/r)**a;
    u += Math.min(a*p, a*q);
    v += Math.max(a*p, a*q);
    b += Math.abs(p-q);
    scale += (1+Math.abs(a))*(Math.abs(p)+Math.abs(q));
  }
  // Leave a margin for cancellation including in the interval estimates.
  u -= 1e-12*scale;
  b += 1e-12*scale;
  v += 1e-12*scale;
  const planar = 2*u - b*(r*r-1)/(r*r+1);
  if (!(u > 0 && planar > 0)) return null;
  // For scaled axial coefficients A_i = lambda_i² C_iiii, we have
  // A_i >= K(1-log J) + 2(u-b)/3 and |A_i-A_j| <= gap. Requiring
  // min A > gap²/(4 planar) bounds the negative-sign margin below.
  // min A > v/2 implies the positive-sign margin is also strictly positive.
  const gap = (v-u)/3 + b;
  const need = Math.max(v/2, gap*gap/(4*planar)) + 2*(b-u)/3;
  // On sum |t_i|=1 with z=sum t_i>=0, a lower bound on rank-one
  // curvature is planar/4 - b*z/2 + (W+u/6-b/6+b*R/4)*z²,
  // W=K(1-log J). Complete the square to cover interior directions.
  const R=(r*r-1)/(r*r+1);
  const sphere=b*b/(4*planar)-u/6+b/6-b*R/4;
  const K = m.bulk;
  return {lo:1/r, hi:r,
    // Bound both principal axial curvature and Cauchy incremental work.
    maxJ:Math.exp(1-1e-12-Math.max(need, sphere, b*b/(6*u))/K),
    greenMaxJ:Math.exp((Math.min(u,3*K)/2-2*b/3)/K)};
}

function covered(box, lo, hi, J, greenAlreadyFlagged) {
  return box && lo >= box.lo && hi <= box.hi && J < box.maxJ
    && (greenAlreadyFlagged || J < box.greenMaxJ);
}

// Symmetric 3x3 positive definiteness by elimination in a deviatoric/trace
// basis. This avoids subtracting two large bulk terms in nearly incompressible
// materials. The first two coordinates are u_1, u_2 with u_3 = -u_1-u_2.
function positive(a, b, c, h, i, j) {
  if (!(a > 0)) return false;
  const y = b-h*h/a, z = j-h*i/a;
  return y > 0 && c-i*i/a > z*z/y;
}

function witness(mode, i, j, curvaturePa, result, element, gauss) {
  return {mode, axes:j == null ? [i] : [i,j], curvaturePa, element, gauss,
    J:result.J, principalStretches:Array.from(result.principalStretches)};
}

// Divided difference at nearly repeated roots. Compute each power difference
// analytically to avoid subtracting nearly equal principal stresses.
function shear(m, u, v, inv, su, sv, du) {
  if (u === v) return du/(2*u*u);
  const gap = u-v;
  if (Math.abs(gap) > 1e-5*(u+v) && Math.abs(su-sv) > 1e-5*(Math.abs(su)+Math.abs(sv))) {
    return (su-sv)/(gap*(u+v));
  }
  const ratio = Math.abs(gap) < 0.5*v ? Math.log1p(gap/v) : Math.log(u/v);
  let delta = 0;
  for (let k=0; k<m._mu.length; k++) {
    if (m._mu[k] === 0) continue;
    const a = m._alpha[k], y = a*ratio;
    // Anchor the difference at the larger power to avoid overflow.
    const diff = y > 0 ? -((u*inv)**a) * Math.expm1(-y) : (v*inv)**a * Math.expm1(y);
    delta += m._mu[k]*diff;
  }
  return delta/(gap*(u+v));
}

// Principal-plane acoustic positivity for the local log-volume energy.
// For i,j let a=C_iiii, c=C_jjjj, q=C_ijij and b=C_iijj+C_ijji, C=dP/dF.
// With a,c,q>0 all coplanar polarizations and normals are covered iff
// sqrt(ac)+q > |b|. The out-of-plane polarization uses principal shears.
// Write both signed margins multiplied by 2 lambda_i lambda_j in terms
// of A_i = lambda_i² a and A_j = lambda_j² c. Rationalize the root
// difference to cancel the common bulk term before floating point addition.
function planes(row, result, element, gauss, s, d, A, Q, scale, pos, neg, offset) {
  let complete=true;
  const l = result.principalStretches;
  let failure = null;
  for (let i=0; i<3; i++) {
    const j = (i+1)%3, u = l[i], v = l[j], q = Q[i];
    const ri = Math.sqrt(A[i]), rj = Math.sqrt(A[j]), sum = ri+rj;
    const diff = ((d[i]-d[j])/3 - (s[i]-s[j]))/sum;
    const minus = d[i]+d[j] - (u-v)/(u+v)*(s[i]-s[j]) - diff*diff;
    const plus = sum*sum + (u+v)*(u+v)*q - (d[i]+d[j]);
    const margin = Math.min(minus,plus);
    if (!Number.isFinite(minus) || !Number.isFinite(plus) || !(sum > 0)
        || !Number.isFinite(q) || !(q > 0)) {
      row.unresolved = true; complete=false;
      continue;
    }
    // Near a zero axial coefficient the square roots amplify roundoff.
    // Also flag uncertainty if K*(1−log J) nearly cancels at J≈e.
    const tolerance = 1e-12*scale;
    if (Math.min(A[i],A[j]) <= tolerance+32*Number.EPSILON*row.m.bulk) {
      row.unresolved = true; complete=false;
      continue;
    }
    if (Math.abs(margin) <= tolerance) { row.unresolved = true; complete=false; continue; }
    const denom=2*ri*rj;
    pos[i]=plus/denom;
    neg[i]=minus/denom;
    offset[i]=(diff*diff + (u+v)*(u+v)*q - (d[i]+d[j]))/denom;
    if (margin > 0) continue;

    // Set |polarization_k|=|normal_k|. Their squared components x and 1-x
    // minimize a x²+c (1-x)²-2(|b|-q)x(1-x). Use the excess over sqrt(ac)
    // rather than subtracting a*c and (|b|-q)² at the stability boundary.
    const excess = -margin/(2*u*v), root = ri*rj/(u*v), m = root+excess;
    const left = (ri/u)**2 + m, right = (rj/v)**2 + m, total = left+right;
    const curvature = -excess*((root+m)/total);
    if (!(curvature < 0) || !Number.isFinite(curvature) || !Number.isFinite(total)) {
      row.unresolved = true; complete=false;
      continue;
    }
    if (failure && curvature >= failure.curvaturePa) continue;
    const normal = [0,0,0];
    normal[i] = Math.sqrt(right/total);
    normal[j] = Math.sqrt(left/total);
    const polarization = normal.slice();
    if (minus < plus) polarization[j] *= -1;
    // Replay in the principal frame as diag(lambda) + t polarization ⊗ normal.
    failure = {...witness('oblique',i,j,curvature,result,element,gauss),
      basis:'principal', polarization, normal};
  }
  return failure || (complete ? interior(row,result,element,gauss,A,pos,neg,offset,scale) : null);
}

// Complete the principal-axis tests in the interior of each orthant.
// Set t_i = p_i*n_i/lambda_i. With q_ij>0, AM–GM bounds each shear
// pair from below, with equality for |p_i|=|n_i|. Thus it suffices to
// check four 3x3 quadratics in y_i = sqrt(A_i)*|t_i| >= 0, with unit
// diagonal and coefficients rho_ij. Store 1+rho and rho-1 separately
// so the common K term can cancel analytically even for very large K/G.
function interior(row,result,element,gauss,A,pos,neg,offset,scale) {
  const lambda=result.principalStretches;
  for (let mask=0;mask<4;mask++) {
    // mask=3 is all positive. Otherwise axis 'mask' has opposite sign.
    const same=(mask+1)%3;
    const a=mask===3||same===0?pos[0]:neg[0];
    const b=mask===3||same===1?pos[1]:neg[1];
    const c=mask===3||same===2?pos[2]:neg[2];
    // With at most one negative coupling, pair positivity suffices.
    const i=a<1 && c<1?0:a<1 && b<1?1:b<1 && c<1?2:-1;
    if (i<0) continue;
    const j=(i+1)%3,k=(i+2)%3;
    const u=i===0?a:i===1?b:c, v=i===0?c:i===1?a:b;
    const w=mask===3||same===j?offset[j]:neg[j]-2;
    // Minimize in y_i=(1-u)y_j+(1-v)y_k. Remaining binary form
    // has diagonals U,V and off-diagonal B. Its critical ray is
    // y_j:y_k = sqrt(V):sqrt(U), since U,V are both positive.
    const U=u*(2-u), V=v*(2-v), B=w+u+v-u*v;
    const margin=B+Math.sqrt(U*V);
    const tol=1e-12*(Math.abs(w)+u+v+scale/Math.min(A[i],A[j],A[k]));
    if (!(U>0 && V>0) || !Number.isFinite(margin) || Math.abs(margin)<=tol) {
      row.unresolved=true;
      continue;
    }
    if (margin>0) continue;
    const n=[0,0,0];
    n[j]=Math.sqrt(V); n[k]=Math.sqrt(U); n[i]=(1-u)*n[j]+(1-v)*n[k];
    let length=0;
    for(let h=0;h<3;h++) length += (n[h]*=lambda[h]/Math.sqrt(A[h]));
    const curvature=2*Math.sqrt(U*V)*margin/(length*length);
    if (!(curvature<0) || !Number.isFinite(curvature)) { row.unresolved=true; continue; }
    const normal=n.map(value=>Math.sqrt(value/length));
    const polarization=normal.map((value,h)=>h===mask?-value:value);
    return {...witness('three-dimensional',0,1,curvature,result,element,gauss),
      axes:[0,1,2],basis:'principal',polarization,normal};
  }
  return null;
}

function inspect(row, result, element, gauss, inv, s, d, tau, A, Q, pos, neg, offset) {
  const m = row.m, K = m.bulk, l = result.principalStretches, z = Math.log(result.J);
  let scale = 0;
  for (let i=0; i<3; i++) {
    const x = l[i]*inv;
    let value = 0, slope = 0;
    for (let k=0; k<m._mu.length; k++) {
      if (m._mu[k] === 0) continue;
      const a = m._alpha[k], v = m._mu[k]*x**a;
      value += v;
      slope += a*v;
      scale += Math.abs(v)+Math.abs(a*v);
    }
    s[i] = value;
    d[i] = slope;
  }
  const mean = (s[0]+s[1]+s[2])/3;
  for (let i=0; i<3; i++) tau[i] = s[i]-mean + K*z;

  let failure = null;
  for (let i=0; i<3; i++) {
    const j = (i+1)%3, a = l[i], b = l[j];
    const q = shear(m,a,b,inv,s[i],s[j],d[i]);
    Q[i] = q;
    if (!Number.isFinite(q)) row.unresolved = true;
    else if (q <= 0) {
      row.cauchy = true;
      failure = witness('principal shear',i,j,q,result,element,gauss);
    }
    if (!(b*b*q > tau[j])) row.green = true;
    const planar = d[i]+d[j] - (a-b)/(a+b)*(s[i]-s[j]);
    if (!Number.isFinite(planar)) row.unresolved = true;
    else if (planar <= 0) failure ??= witness('volume-preserving planar',i,j,planar,result,element,gauss);
  }
  for (let i=0; i<3; i++) {
    const j = (i+1)%3, k = (i+2)%3;
    A[i] = (4*d[i]+d[j]+d[k])/9 - (s[i]-mean) + K*(1-z);
    const axial = A[i]/(l[i]*l[i]);
    if (!Number.isFinite(axial)) row.unresolved = true;
    // In a narrow band around zero, roundoff in log J and the spectral
    // sum can change the sign. Reject the trial without asserting loss.
    else if (Math.abs(A[i]) <= 32*Number.EPSILON*(scale+K*(1+Math.abs(z)))) {
      row.unresolved=true;
      row.precision ??= {mode:'principal axial',element,gauss,axis:i,estimatePa:axial};
    }
    else if (axial < 0) failure ??= witness('principal axial',i,null,axial,result,element,gauss);
  }

  failure ??= planes(row,result,element,gauss,s,d,A,Q,scale,pos,neg,offset);

  // Other work measures are diagnostics only. Nonpositive S/E work alone
  // is possible in a prestressed material with positive rank-one stiffness.
  const a = s[2]-s[0], b = s[2]-s[1];
  if (!row.cauchy) row.cauchy = !positive(d[0]+d[2],d[1]+d[2],K*(1-z),d[2],a/2,b/2);
  if (!row.green) {
    const g0 = d[0]-2*tau[0], g1 = d[1]-2*tau[1], g2 = d[2]-2*tau[2];
    row.green = !positive(g0+g2,g1+g2,K*(1-2*z/3),g2,2*a/3,2*b/3);
  }
  return failure;
}

// Sufficient local test for the Yeoh law, applied at the actual Gauss points.
// For rank-one H, det(F+tH) is affine. Test the second variation in the
// larger space of independent F,J perturbations. Resolve H parallel and
// perpendicular to F. Dividing by 2*J^(-2/3), transverse stiffness is W1
// and the parallel block uses coordinates F:H/|F| and |F|*dJ/J. Failing
// this sufficient test alone is inconclusive, so report it as unresolved.
// A second sufficient bound covers softening W11 < 0 at small strains.
// For H=u⊗v, |v|=1, write D=J^(-2/3)|H|², q=F^(-T):H, y=J^(-2/3)F:H.
// Then W'' = 2 W1 (D - 4yq/3 + 5tq²/9) + 4 W11 (y - tq/3)² + kq².
// Project u onto F^(-T)v: y=αq+r with α=J^(-2/3)/|F^(-T)v|² in [0,t].
// For min and max reduced stretches m,M, each squared stretch x satisfies
// x+(mM)²/x ≤ M²+m². Average with weights v_i² in the principal basis:
// |Fbar v|²-α ≤ M²+m²-(mM)²/α-α ≤ (M-m)² ≤ t-3 (use det Fbar=1).
// Thus |r|≤√((t-3)D). Dropping positive W11 gives the lower bound
// A D - B √D |q| + C q². Require the full quadratic to be positive.
// W1<=0 gives a true principal shear witness. The axial check is exact too.
function inspectYeoh(row,r,element,gauss) {
  const t=r.reducedInvariant, a=r.W1, d=r.W11, J=r.J;
  const s=1/(Math.cbrt(J)**2), k=row.m.bulk*(1-Math.log(J));
  if(!Number.isFinite(a+d+t+s+k)) {row.unresolved=true;return null;}
  if(a<=0)return witness('principal shear',0,1,2*s*a,r,element,gauss);
  const b=t*d, p=a+2*b, h=-2*(a+b)/3, z=(5*a+2*b)/9 + k/(2*t);
  if(p>0 && z>0 && p*z-h*h>1e-12*(p*z+h*h)) return null;
  const X=Math.max(0,t-3), soft=Math.max(0,-d);
  const A=2*a-4*X*soft, B2=X*((8*a+16*t*soft)/3)**2;
  const C=k-(14*a*t+16*t*t*soft)/9;
  const scale=Math.abs(k)+(14*a*t+16*t*t*soft)/9;
  if (A>1e-12*a && C>1e-12*scale && 4*A*C-B2>1e-12*(4*A*C+B2)) return null;
  row.unresolved=true;
  for(let i=0;i<3;i++){
    const l=r.principalStretches[i], y=s*l*l;
    const slope=2*a*(-y/3 + 5*t/9), curve=4*d*(y-t/3)**2;
    const A=slope+curve+k;
    const scale=Math.abs(slope)+Math.abs(curve)+row.m.bulk*(1+Math.abs(Math.log(J)));
    if (Math.abs(A) <= 32*Number.EPSILON*scale) {
      row.precision ??= {mode:'principal axial',element,gauss,axis:i,estimatePa:A/(l*l)};
    } else if(A<0) return witness('principal axial',i,null,A/(l*l),r,element,gauss);
  }
  return null;
}
function summary(rows) {
  const materials = [], warnings = [];
  let failure = null, precision = null;
  for (const r of rows) {
    if (!r.count) continue;
    const p = r.m.provenance, id = p?.presetKey ?? null;
    const label = p?.name || id || 'Material '+r.index;
    const fit = p?.sourceParameters?.tensileStretchRange;
    const range = Array.isArray(fit) && fit.length === 2 && fit.every(Number.isFinite) ? [...fit] : null;
    const w = r.witness;
    if (w && !failure) {
      const location = 'element '+w.element+(w.gauss == null ? '' : ', Gauss point '+w.gauss);
      failure = label+' has nonpositive rank-one '+w.mode+' stiffness ('+w.curvaturePa.toPrecision(5)
        +' Pa) at '+location+', J='+w.J.toPrecision(5)+'. Check the loading and material fit.';
    }
    if (r.precision) precision ??= label+' axial stiffness is within numerical precision at element '+r.precision.element+'. The sign is unresolved. This state cannot be accepted.';
    if (r.unresolved) warnings.push(label+' could not be fully screened for local '+(r.yeoh?'Yeoh':'Ogden')+' stability.');
    if (range && (r.maxStretch > range[1]*(1+1e-9) || r.minPeak < range[0]*(1-1e-9))) {
      warnings.push(label+' has local peak stretches outside the uniaxial fit ('+range.join('–')+'). Check the loading mode and range.');
    }
    if (r.overFit) warnings.push(label+' exceeds the reduced first invariant of its uniaxial fit at '+r.overFit+' of '+r.count
      +' sampled points (maximum '+r.maxInvariant.toPrecision(3)+', fitted to '+r.fitInvariant.toPrecision(3)+'). Check extrapolation.');
    if (r.minIso < .25 || r.maxIso > 4) warnings.push(label+' exceeds the sampled reduced stretch range 0.25–4. Check extrapolation.');
    if (r.minJ <= 1/Math.E || r.maxJ >= Math.E) warnings.push(label+' has extreme volume change (|ln J| ≥ 1). Check the bulk law.');
    if (r.cauchy) warnings.push(label+' has nonpositive incremental work in the corotational Cauchy stress test.');
    if (r.green) warnings.push(label+' has a nonpositive second Piola–Green strain tangent. This measure depends on prestress.');
    const valid = r.minJ !== Infinity;
    materials.push({materialIndex:r.index, presetKey:id, points:r.count,
      J:valid ? [r.minJ,r.maxJ] : null, stretch:valid ? [r.minStretch,r.maxStretch] : null,
      peakStretch:valid ? [r.minPeak,r.maxStretch] : null,
      reducedStretch:valid ? [r.minIso,r.maxIso] : null, tensileStretchRange:range,
      ...(r.fitInvariant ? {fitReducedInvariant:r.fitInvariant,maxReducedInvariant:valid ? r.maxInvariant : null,pointsBeyondFit:r.overFit} : {}),
      ...(r.precision?{precision:r.precision}:{}),unresolved:r.unresolved, cauchyWorkFlag:r.yeoh?null:r.cauchy, greenTangentFlag:r.yeoh?null:r.green, witness:w});
  }
  if (!materials.length) warnings.push('No material points were screened.');
  return {status:failure ? 'unstable' : precision ? 'indeterminate' : warnings.length ? 'unverified' : 'screened',
    scope:rows.some(r=>r.yeoh && r.count)
      ? 'Local material response at the last force assembly. Yeoh uses a sufficient convexity test, with principal shear and axial checks on inconclusive states. The screen does not establish structural stability or validity for a specimen or loading mode.'
      : 'Local Ogden law at the last force assembly. Rank-one test in three dimensions at sampled points. Finite precision, unsampled states and structural stability remain limitations. Specimen and loading-mode validity are unverified.',
    failure:failure ?? precision, warnings, materials};
}

// One accumulator per assembly. No per-point allocation on a passing path.
// Consume each stress result before the material reuses its output buffer.
export function createMaterialScreen(materials) {
  const rows = materials.map((m,index) => {
    const ogden = m instanceof OgdenMaterial && m.stressFromF === OgdenMaterial.prototype.stressFromF;
    const yeoh = m instanceof YeohMaterial && m.stressFromF === YeohMaterial.prototype.stressFromF;
    // A Yeoh law depends on the reduced first invariant alone. A uniaxial fit
    // over stretches [a,b] therefore calibrates it up to max(a²+2/a, b²+2/b).
    const fit = yeoh && m.provenance?.sourceParameters?.stretchRange;
    const fitInvariant = Array.isArray(fit) && fit.length === 2 && fit.every(v => Number.isFinite(v) && v > 0)
      ? Math.max(fit[0]*fit[0]+2/fit[0], fit[1]*fit[1]+2/fit[1]) : 0;
    return {m,index,ogden,yeoh,fitInvariant,maxInvariant:0,overFit:0,near:ogden && shortcut(m,1.1),wide:ogden && shortcut(m,1.25),
      count:0, minJ:Infinity, maxJ:0, minStretch:Infinity, maxStretch:0, minPeak:Infinity,
      minIso:Infinity, maxIso:0, unresolved:!ogden&&!yeoh, green:false, cauchy:false, witness:null};
  });
  const pos=[0,0,0], neg=[0,0,0], offset=[0,0,0];
  const s = [0,0,0], d = [0,0,0], tau = [0,0,0], A = [0,0,0], Q = [0,0,0];
  return {
    sample(index,result,element,gauss=null) {
      const row = rows[index], l = result.principalStretches, J = result.J;
      row.count++;
      if (!l || result.invalid || !(J > 0) || !Number.isFinite(J)) { row.unresolved = true; return; }
      const lo = Math.min(l[0],l[1],l[2]), hi = Math.max(l[0],l[1],l[2]), inv = 1/Math.cbrt(J);
      const a = lo*inv, b = hi*inv;
      if (!(a > 0) || !Number.isFinite(b)) { row.unresolved = true; return; }
      row.minJ = Math.min(row.minJ,J);
      row.maxJ = Math.max(row.maxJ,J);
      row.minStretch = Math.min(row.minStretch,lo);
      row.maxStretch = Math.max(row.maxStretch,hi);
      row.minPeak = Math.min(row.minPeak,hi);
      row.minIso = Math.min(row.minIso,a);
      row.maxIso = Math.max(row.maxIso,b);
      if (row.fitInvariant) {
        const t = result.reducedInvariant;
        if (t > row.maxInvariant) row.maxInvariant = t;
        if (t > row.fitInvariant*(1+1e-9)) row.overFit++;
      }
      if(row.yeoh && !row.witness) row.witness=inspectYeoh(row,result,element,gauss);
      if (!row.ogden || row.witness || covered(row.near,a,b,J,row.green) || covered(row.wide,a,b,J,row.green)) return;
      row.witness = inspect(row,result,element,gauss,inv,s,d,tau,A,Q,pos,neg,offset);
    },
    report() { return summary(rows); }
  };
}
