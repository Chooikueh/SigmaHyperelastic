// Isochoric Ogden and Yeoh laws with a shared volumetric penalty.
import {ACTIVE_PRESETS, YEOH_PRESETS} from './material-catalog.js';
export const PRESETS = {...ACTIVE_PRESETS, ...YEOH_PRESETS};

// Existing sigma-case/1 inputs default to Ogden. Use a distinct selector
// for Yeoh to keep an exported analysis reproducible.
export const OGDEN_LAW = Object.freeze({energyModel:'ogden-isochoric',volumeLaw:'log-squared'});
export const YEOH_LAW = Object.freeze({energyModel:'yeoh-isochoric',volumeLaw:'log-squared'});
export const MATERIAL_SOURCE_FIELDS = Object.freeze(['name', 'source', 'calibrationStatus',
  'densitySource', 'testConditions', 'modelNotes', 'bulkAssumption',
  'sourceParameters', 'specimenPreparation', 'validity']);

export function isYeoh(params) {
  return params?.model === 'yeoh' || params?.energyModel === YEOH_LAW.energyModel;
}

function validateYeohCoefficients(c) {
  if ((!Array.isArray(c) && !ArrayBuffer.isView(c)) || c.length !== 3 ||
      !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || !Number.isFinite(c[2]) ||
      !(c[0] > 0 && Number.isFinite(2*c[0]))) {
    throw new Error('Supply [C10,C20,C30] in Pa, with C10 positive.');
  }
}

export function normalizeYeohParameters(params) {
  const {density, bulk, coefficients:c} = params;
  if (!(density > 0 && Number.isFinite(density) && bulk > 0 && Number.isFinite(bulk))) {
    throw new Error('Yeoh requires positive finite density and bulk modulus.');
  }
  const selectors = {model:'yeoh', ...YEOH_LAW, convention:'yeoh-reduced-invariant'};
  if (Object.keys(selectors).some(k => Object.hasOwn(params,k) && params[k] !== selectors[k])
      || params.terms != null) {
    throw new Error('Inconsistent Yeoh law, convention or input terms.');
  }
  validateYeohCoefficients(c);
  return {...params, ...selectors, coefficients:Array.from(c), shear:2*c[0]};
}

// Uniaxial engineering stress in Pa for the *incompressible* uniaxial
// coupon curve. Finite K in an actual solve permits lateral volume change.
export function yeohNominalStress(coefficients, lambda) {
  validateYeohCoefficients(coefficients);
  if (!(lambda > 0 && Number.isFinite(lambda))) throw new Error('Stretch must be finite and positive.');
  const [C10,C20,C30] = coefficients;
  // Factor the invariants near lambda = 1 to avoid cancellation.
  const X = (lambda-1)**2 * (lambda+2) / lambda;
  const slope = (lambda-1)*(1+(1+1/lambda)/lambda);
  return 2*slope*(C10 + X*(2*C20 + X*3*C30));
}

export function normalizeMaterialParameters(params) {
  return isYeoh(params) ? normalizeYeohParameters(params) : normalizeOgdenParameters(params);
}

export function createMaterial(params) {
  return isYeoh(params) ? new YeohMaterial(params) : new OgdenMaterial(params);
}

// Stress recovery must not overwrite the solver's reusable stress buffer.
// An Ogden instance already carries original-convention terms after conversion.
export function copyMaterialForRecovery(m) {
  const {density, bulk} = m;
  if (m instanceof YeohMaterial) return new YeohMaterial({density, bulk, coefficients:m.coefficients});
  if (m instanceof OgdenMaterial) return new OgdenMaterial({density, bulk, terms:m.terms});
  throw new Error('Recovery requires Ogden or Yeoh materials.');
}

export function normalizeOgdenParameters(params) {
  if (params.coefficients != null || (Object.hasOwn(params,'model') && params.model !== 'ogden')) {
    throw new Error('Inconsistent Ogden law or coefficients. Use model="yeoh" for [C10,C20,C30].');
  }
  const invalid = Object.keys(OGDEN_LAW).filter(key =>
    Object.hasOwn(params,key) && params[key] !== OGDEN_LAW[key]);
  if (invalid.length) {
    throw new Error('Unsupported material selector for '+invalid.map(k=>k+' (expected '+OGDEN_LAW[k]+')').join(', ')+'.');
  }
  const convention = params.convention ?? 'ogden-original';
  if (!['ogden-original', 'abaqus'].includes(convention)) {
    throw new Error(`Unknown Ogden convention: ${convention}`);
  }
  if (!(Number.isFinite(params.density) && params.density > 0)
      || !(Number.isFinite(params.bulk) && params.bulk > 0)) {
    throw new Error('Density and bulk modulus must be finite and positive.');
  }
  if (!Array.isArray(params.terms) || !params.terms.length) {
    throw new Error('At least one Ogden term is required.');
  }
  let shear = 0, bound = 0;
  const terms = Array.from({length: params.terms.length}, (_, i) => {
    if (!Object.hasOwn(params.terms, i) || !params.terms[i]) {
      throw new Error('Missing Ogden term.');
    }
    const {mu, alpha} = params.terms[i];
    if (!Number.isFinite(mu) || !Number.isFinite(alpha) || Math.abs(alpha) < 1e-8) {
      throw new Error('Ogden coefficients must be finite and |alpha| must be at least 1e-8.');
    }
    const m = convention === 'abaqus' ? 2 * mu / alpha : mu;
    const g = 0.5 * (m * alpha);
    if (!Number.isFinite(g) || (mu !== 0 && g === 0)) {
      throw new Error('Ogden coefficient conversion exceeds numerical range.');
    }
    shear += g;
    bound += Math.abs(g);
    return {mu: m, alpha};
  });
  if (!(shear > 0) || !Number.isFinite(bound) || shear <= Number.EPSILON * bound) {
    throw new Error('Initial shear modulus must be positive and numerically resolved.');
  }
  return {...params, convention: 'ogden-original', terms, shear};
}

// Invalid states must never leave NaNs in the force assembly or reuse the
// preceding element's stress. The solver rejects this result before assembly.
function invalidStress(out, J) {
  out.P.fill(0);
  out.sigma.fill(0);
  out.principalStretches.fill(1);
  out.J = J;
  out.vonMises = 0;
  out.invalid = true;
  out.strainEnergy = NaN;
  out.localPressure = out.localVolumetricEnergy = NaN;
  return out;
}

// Rounding residuals for a binary64 sum and product (TwoSum and Dekker
// splitting). Keep the low part of det(F) through log(J) near unity, where
// the bulk penalty can amplify a single discarded bit into a large pressure.
function sumTail(a, b, sum) {
  const v = sum - a;
  return (a - (sum - v)) + (b - v);
}
function productTail(a, b, product) {
  const x = 134217729 * a, y = 134217729 * b;
  const ah = x - (x - a), bh = y - (y - b);
  const al = a - ah, bl = b - bh;
  return ((ah * bh - product) + ah * bl + al * bh) + al * bl;
}
function cofactorTail(a, b, c, d, cofactor) {
  const u = a * b, v = c * d;
  return sumTail(u, -v, cofactor) + productTail(a, b, u) - productTail(c, d, v);
}
function determinantTail(F, c0, c1, c2, J) {
  const a = F[0]*c0, b = F[1]*c1, c = F[2]*c2;
  return sumTail(a,b,a+b) + sumTail(a+b,c,J)
    + productTail(F[0],c0,a) + productTail(F[1],c1,b) + productTail(F[2],c2,c)
    + F[0]*cofactorTail(F[4],F[8],F[5],F[7],c0)
    + F[1]*cofactorTail(F[5],F[6],F[3],F[8],c1)
    + F[2]*cofactorTail(F[3],F[7],F[4],F[6],c2);
}

// exp(t)-1-t. The linear terms sum to zero for isochoric log stretches.
// Removing them per root keeps the energy quadratic even for tiny alpha.
function powerRemainder(t, expm1) {
  return Math.abs(t) < 1e-3
    ? t*t*(0.5 + t*(1/6 + t*(1/24 + t*(1/120 + t/720))))
    : expm1 - t;
}

// Secant of (x / J^(2/3))^(alpha/2), x >= y > 0. At a repeated
// eigenvalue this is its own derivative, independent of the other pair.
function powerSlope(x, y, alpha, tx, ty, ux, uy) {
  const gap = x - y;
  if (gap === 0) return (alpha * 0.5) * Math.exp(tx) / x;
  if (gap < 1e-5*y) {
    const dt = 0.5*alpha*Math.log1p(gap/y);
    return dt < 0 ? Math.exp(ty) * Math.expm1(dt) / gap
      : -Math.exp(tx) * Math.expm1(-dt) / gap;
  }
  // expm1 saturates at -1 for both roots under strong compression.
  if (tx < -1 && ty < -1) return (Math.exp(tx) - Math.exp(ty)) / gap;
  return (ux - uy) / gap;
}

function blockSlope(axial, x,y,z, upper,lower) {
  if (axial >= 0.5*(x+y)) return lower;
  if (axial <= 0.5*(y+z)) return upper;
  return (upper*(x-y)+lower*(y-z))/(x-z);
}

/**
 * Ogden material instance — bind parameters once, evaluate stress on tets.
 *
 * params = { density, bulk, terms: [{mu, alpha}, ...] }
 */
export class OgdenMaterial {
  get energyModel() { return OGDEN_LAW.energyModel; }
  get volumeLaw() { return OGDEN_LAW.volumeLaw; }

  constructor(params) {
    const normalized = normalizeOgdenParameters(params);
    this.inputConvention = params.convention ?? 'ogden-original';
    // Retain the input coefficients and their recorded evidence separately
    // from normalized solver terms. Copy once so later catalogue/editor
    // changes cannot rewrite the provenance of an existing solver instance.
    this.provenance = {
      inputConvention: this.inputConvention,
      inputTerms: params.terms.map(({mu, alpha}) => ({mu, alpha})),
    };
    for (const field of ['presetKey', ...MATERIAL_SOURCE_FIELDS, ...Object.keys(OGDEN_LAW)]) {
      if (params[field] !== undefined) this.provenance[field] = structuredClone(params[field]);
    }
    this.density = normalized.density;
    this.bulk    = normalized.bulk;
    this.terms   = normalized.terms;
    this.initialShear = normalized.shear;
    // Persistent output buffer reused across stressFromF calls. The solver
    // hot loop calls this ~T times per step (millions of calls per second
    // on a heavy mesh); returning a fresh object + P array each time was a
    // major GC source. We reuse one result object and one P array. The
    // caller consumes P immediately (scatters into the residual) before the
    // next call, so reuse is safe in the single-threaded solver loop.
    this._out = {
      P: new Float64Array(9),
      J: 0,
      sigma: new Float64Array(9),
      principalStretches: new Float64Array(3),
      vonMises: 0,
      invalid: false,
      strainEnergy: 0,
      localPressure: 0,
      localVolumetricEnergy: 0,
    };
    // Flatten Ogden terms into parallel arrays so the hot loop avoids
    // object-property lookups and iterator allocation.
    this._mu    = new Float64Array(this.terms.map(t => t.mu));
    this._alpha = new Float64Array(this.terms.map(t => t.alpha));
    this._nTerms = this.terms.length;
    this._maxAlpha = this.terms.reduce((a,t) => t.mu ? Math.max(a, Math.abs(t.alpha)) : a, 0);
    // Neo-Hookean and Mooney–Rivlin laws admit a direct invariant form.
    this._quadratic = this.terms.every(t => Math.abs(t.alpha) === 2);
    this._plus2 = this.terms.reduce((s,t) => t.alpha === 2 ? s + t.mu : s, 0);
    this._minus2 = this.terms.reduce((s,t) => t.alpha === -2 ? s + t.mu : s, 0);
  }

  /**
   * Compute first Piola-Kirchhoff stress P from deformation gradient F.
   * The returned buffer is reused. Check invalid before reading P, J,
   * sigma, principalStretches (descending), vonMises or strainEnergy.
   * localPressure and localVolumetricEnergy let mixed elements remove
   * the same volumetric terms, including the low part of log(det F).
   *
   * F-bar (volumetric locking suppression): if `J_override` is provided
   * (non-null), the Cauchy stress decomposition uses J_override in place
   * of det(F) in the volumetric and iso/J denominator terms. This is the
   * program's optional stress-smoothing approximation; it has not been
   * verified as equivalent to a commercial F-bar element. It is not the
   * gradient of the local energy reported below. The conversion P = J σ F⁻ᵀ
   * still uses the real J = det(F) for kinematic consistency.
   */
  stressFromF(F, J_override = null) {
    const out = this._out;
    if ((!Array.isArray(F) && !ArrayBuffer.isView(F)) || F.length !== 9) {
      return invalidStress(out, NaN);
    }
    const f0=F[0],f1=F[1],f2=F[2],f3=F[3],f4=F[4],f5=F[5],f6=F[6],f7=F[7],f8=F[8];
    if (!Number.isFinite(f0) || !Number.isFinite(f1) || !Number.isFinite(f2)
        || !Number.isFinite(f3) || !Number.isFinite(f4) || !Number.isFinite(f5)
        || !Number.isFinite(f6) || !Number.isFinite(f7) || !Number.isFinite(f8)) {
      return invalidStress(out, NaN);
    }

    const c00=f4*f8-f5*f7, c01=f5*f6-f3*f8, c02=f3*f7-f4*f6;
    let J = f0*c00 + f1*c01 + f2*c02;
    // Bound cancellation by the sum of absolute triple products. Include
    // cancellation *inside* cofactors. Require a margin beyond the roundoff
    // bound for the relative accuracy of the inverse and negative powers.
    // A margin of 1e-8 bounds 8*epsilon*permanent/J below 2e-7.
    const permanent = Math.abs(f0)*(Math.abs(f4*f8)+Math.abs(f5*f7))
      + Math.abs(f1)*(Math.abs(f5*f6)+Math.abs(f3*f8))
      + Math.abs(f2)*(Math.abs(f3*f7)+Math.abs(f4*f6));
    if (!(J > 1e-10) || !Number.isFinite(J) || !(J > 1e-8*permanent)
        || (J_override !== null && (!Number.isFinite(J_override) || J_override <= 1e-10))) {
      return invalidStress(out, J);
    }
    const c10=f2*f7-f1*f8, c11=f0*f8-f2*f6, c12=f1*f6-f0*f7;
    const c20=f1*f5-f2*f4, c21=f2*f3-f0*f5, c22=f0*f4-f1*f3;

    // B = F F^T. Keep the deviator separate so shear survives near a
    // rotation, even if the stretches round to the same binary64 number.
    const b00=f0*f0+f1*f1+f2*f2, b01=f0*f3+f1*f4+f2*f5, b02=f0*f6+f1*f7+f2*f8;
    const b11=f3*f3+f4*f4+f5*f5, b12=f3*f6+f4*f7+f5*f8, b22=f6*f6+f7*f7+f8*f8;
    const q = (b00+b11+b22)/3;
    if (!Number.isFinite(q*q)) return invalidStress(out, J);
    const d00=((b00-b11)+(b00-b22))/3, d11=((b11-b22)+(b11-b00))/3, d22=-d00-d11;
    const off2=b01*b01+b02*b02+b12*b12;
    const norm2=d00*d00+d11*d11+d22*d22+2*off2;
    let logJ = Math.log(J);
    if (Math.abs(J-1) < 1e-7 || this.bulk > 1e6*this.initialShear
        || J < 1e-4*permanent || J < 1.01e-10) {
      const tail = determinantTail(F, c00,c01,c02,J);
      logJ += Math.log1p(tail/J);
      J += tail;
      if (!(J > 1e-10)) return invalidStress(out, J);
    }
    const Jc = J_override ?? J;
    const pVol = this.bulk * (J_override === null ? logJ : Math.log(Jc)) / Jc;

    // Sorted squared stretches x >= y >= z. Cardano is fast and accurate
    // for the separated spectrum. No squared-stretch floor is admissible.
    let x,y,z;
    if (off2 === 0) {
      x=b00; y=b11; z=b22;
      if (x < y) { const t=x; x=y; y=t; }
      if (y < z) { const t=y; y=z; z=t; }
      if (x < y) { const t=x; x=y; y=t; }
    } else {
      const p = Math.sqrt(norm2/6), ip=1/p;
      const h00=d00*ip, h11=d11*ip, h22=d22*ip;
      const h01=b01*ip, h02=b02*ip, h12=b12*ip;
      const r=0.5*(h00*(h11*h22-h12*h12)-h01*(h01*h22-h12*h02)+h02*(h01*h12-h11*h02));
      const phi = Math.acos(Math.max(-1, Math.min(1,r))) / 3;
      const c = Math.cos(phi), s = Math.sqrt(1-c*c);
      x = q+2*p*c;
      z = q-p*(c+Math.sqrt(3)*s);
      y = q-p*(c-Math.sqrt(3)*s);
      if (z < 0.05*x) {
        // Direct subtraction loses the small roots. Recover their sum
        // and product from ||cof F||² = xy+xz+yz and J² = xyz. Using
        // cof F avoids subtracting O(x²) terms in the second invariant.
        const i2 = c00*c00+c01*c01+c02*c02+c10*c10+c11*c11+c12*c12+c20*c20+c21*c21+c22*c22;
        const yz = J*J/x;
        const sum = (i2-yz)/x;
        const gap2 = sum*sum-4*yz;
        if (gap2 < -1e-7*sum*sum) return invalidStress(out, J);
        if (gap2 <= 0) {
          y = z = Math.sqrt(yz);
        } else {
          y = 0.5*(sum+Math.sqrt(gap2));
          z = yz/y;
        }
        if (x < y) { const t=x; x=y; y=t; }
      }
    }
    if (!(z > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return invalidStress(out, J);

    // Reconstruct the deviator in two matrix bases. For ordinary states,
    // use E=B-qI and E². With large stretch ratios use B and cof(B)
    // instead, avoiding cancellation of the extreme eigenvalue in B².
    // For f(B)=a B + b cof(B) + c I the adjacent slopes are a-bz, a-bx.
    // Since dev(cof B)=dev(E²)-q E, only a changes between bases.
    const wide = z < 0.05*x;
    let a,b,energy=0,upper=0,lower=0;
    const mu=this._mu, al=this._alpha, nT=this._nTerms;
    if (this._yeoh) {
      const js = Math.cbrt(J), s = 1/(js*js);
      let X;
      if (norm2 < 1e-4*q*q) {
        // det(I+D) = 1 - tr(D²)/2 + det(D), D=dev(B)/q.
        // This avoids subtracting 3 from an invariant near 3 at small strain.
        const detD = (d00*d11*d22 + 2*b01*b02*b12
          - d00*b12*b12 - d11*b02*b02 - d22*b01*b01)/(q*q*q);
        X = 3*Math.expm1(-Math.log1p(detD-0.5*norm2/(q*q))/3);
      } else X = 3*(q*s-1);
      const c=this._yeoh;
      energy = X*(c[0]+X*(c[1]+X*c[2]));
      const W1 = c[0]+X*(2*c[1]+X*3*c[2]);
      a = 2*W1*s; b = 0;
      // The material screen consumes these scalars before buffer reuse.
      out.reducedInvariant = X+3;
      out.W1 = W1;
      out.W11 = 2*c[1]+6*c[2]*X;
    } else if (norm2 === 0) {
      a=0; b=0;
    } else if (Math.sqrt(norm2)*Math.max(1,this._maxAlpha) < 1e-6*q) {
      // Taylor limit in X=dev(B)/q. Retain quadratic stress and cubic
      // energy, including shear too small to resolve by root subtraction.
      const t2=norm2/(q*q);
      const t3=(d00*d00*d00+d11*d11*d11+d22*d22*d22+6*b01*b02*b12
        -3*(d22*b01*b01+d11*b02*b02+d00*b12*b12))/(q*q*q);
      a=this.initialShear/q; b=0;
      for (let k=0;k<nT;k++) {
        const g=0.5*mu[k]*al[k];
        b += g*((al[k]-2)/4);
        energy += g*(t2/4+(al[k]-6)*t3/24);
      }
      b /= q*q;
    } else if (this._quadratic && norm2 > 1e-4*q*q) {
      // The invariants are well separated from 3 here. Closer to a
      // rotation use the cancellation-resistant energy below.
      const j13 = Math.cbrt(J), s = 1/(j13*j13);
      const linear = this._plus2*s;
      b = this._minus2*s*s;
      a = wide ? linear : linear-q*b;
      upper=linear-z*b; lower=linear-x*b;
      energy = 0.5*this._plus2*(3*q*s-3);
      if (this._minus2 !== 0) {
        const i2=c00*c00+c01*c01+c02*c02+c10*c10+c11*c11+c12*c12+c20*c20+c21*c21+c22*c22;
        energy -= 0.5*this._minus2*(i2*s*s-3);
      }
    } else {
      const lm=logJ/3;
      const lx=Math.log(x)*0.5-lm, ly=Math.log(y)*0.5-lm, lz=Math.log(z)*0.5-lm;
      for (let k=0;k<nT;k++) {
        const m=mu[k], e=al[k];
        if (m === 0) continue;
        const tx=e*lx, ty=e*ly, tz=e*lz;
        const ux=Math.expm1(tx), uy=Math.expm1(ty), uz=Math.expm1(tz);
        energy += m/e * (powerRemainder(tx,ux)+powerRemainder(ty,uy)+powerRemainder(tz,uz));
        upper += m * powerSlope(x,y,e,tx,ty,ux,uy);
        lower += m * powerSlope(y,z,e,ty,tz,uy,uz);
      }
      b = (upper-lower)/(x-z);
      a = upper+b*(wide ? z : z-q);
    }

    let h00,h01,h02,h11,h12,h22;
    if (wide) {
      // cof(B) = cof(F) cof(F)^T
      h00=c00*c00+c01*c01+c02*c02; h01=c00*c10+c01*c11+c02*c12;
      h02=c00*c20+c01*c21+c02*c22; h11=c10*c10+c11*c11+c12*c12;
      h12=c10*c20+c11*c21+c12*c22; h22=c20*c20+c21*c21+c22*c22;
    } else {
      h00=d00*d00+b01*b01+b02*b02; h01=-d22*b01+b02*b12;
      h02=-d11*b02+b01*b12; h11=d11*d11+b01*b01+b12*b12;
      h12=-d00*b12+b01*b02; h22=d22*d22+b02*b02+b12*b12;
    }
    const v00=(a*d00+b*((h00-h11)+(h00-h22))/3)/Jc;
    const v11=(a*d11+b*((h11-h22)+(h11-h00))/3)/Jc;
    const v22=-v00-v11;
    let v01=(a*b01+b*h01)/Jc, v02=(a*b02+b*h02)/Jc, v12=(a*b12+b*h12)/Jc;
    if (off2 > 0 && (upper !== 0 || lower !== 0)) {
      // For an isolated principal axis, use the transverse block's own
      // slope. The axial stress may dwarf the incremental shear.
      if (b01===0 && b02===0) v12=blockSlope(b00,x,y,z,upper,lower)*b12/Jc;
      if (b01===0 && b12===0) v02=blockSlope(b11,x,y,z,upper,lower)*b02/Jc;
      if (b02===0 && b12===0) v01=blockSlope(b22,x,y,z,upper,lower)*b01/Jc;
    }
    let vonMises=Math.sqrt(1.5*(v00*v00+v11*v11+v22*v22+2*(v01*v01+v02*v02+v12*v12)));
    if (!Number.isFinite(vonMises) || (vonMises < 1e-150 && norm2 !== 0)) {
      vonMises = Math.sqrt(1.5)*Math.hypot(
        v00,v11,v22,Math.SQRT2*v01,Math.SQRT2*v02,Math.SQRT2*v12);
    }
    const s00=pVol+v00, s11=pVol+v11, s22=pVol+v22;
    // P = sigma cof(F). Use the real local deformation even with F-bar.
    const P=out.P;
    P[0]=s00*c00+v01*c10+v02*c20; P[1]=s00*c01+v01*c11+v02*c21; P[2]=s00*c02+v01*c12+v02*c22;
    P[3]=v01*c00+s11*c10+v12*c20; P[4]=v01*c01+s11*c11+v12*c21; P[5]=v01*c02+s11*c12+v12*c22;
    P[6]=v02*c00+v12*c10+s22*c20; P[7]=v02*c01+v12*c11+s22*c21; P[8]=v02*c02+v12*c12+s22*c22;
    const sg=out.sigma, ps=out.principalStretches;
    sg[0]=s00; sg[1]=sg[3]=v01; sg[2]=sg[6]=v02;
    sg[4]=s11; sg[5]=sg[7]=v12; sg[8]=s22;
    ps[0]=Math.sqrt(x); ps[1]=Math.sqrt(y); ps[2]=Math.sqrt(z);
    out.J=J; out.vonMises=vonMises; out.invalid=false;
    // Physical local energy. With F-bar this is a diagnostic only.
    out.localPressure = this.bulk*logJ/J;
    out.localVolumetricEnergy = 0.5*this.bulk*logJ*logJ;
    out.strainEnergy = energy+out.localVolumetricEnergy;
    if (!Number.isFinite(out.strainEnergy) || !Number.isFinite(vonMises)
        || !Number.isFinite(out.localPressure) || !Number.isFinite(pVol)
        || !Number.isFinite(P[0]) || !Number.isFinite(P[1]) || !Number.isFinite(P[2])
        || !Number.isFinite(P[3]) || !Number.isFinite(P[4]) || !Number.isFinite(P[5])
        || !Number.isFinite(P[6]) || !Number.isFinite(P[7]) || !Number.isFinite(P[8])) {
      return invalidStress(out, J);
    }
    return out;
  }

  // Effective shear modulus at small strain (sum of mu_j * alpha_j / 2 for incompressible).
  // Useful for picking a stable timestep.
  effectiveShearModulus() {
    return this.initialShear;
  }

  waveShearBound() {
    return this.terms.reduce((g, t) => g + 0.5 * Math.abs(t.mu * t.alpha), 0);
  }

  initialYoungModulus() {
    const g = this.initialShear, k = this.bulk;
    return k >= g ? g * (3 / (1 + (g/k)/3)) : k * (9 / (1 + 3*(k/g)));
  }
}

// Wiso = C10 X + C20 X² + C30 X³, X = J^(-2/3) tr(F Fᵀ) − 3. Units are Pa.
// The static mixed element subtracts the local volumetric energy and stress
// in exactly the same assembly path as for the existing material law.
export class YeohMaterial {
  get energyModel() { return YEOH_LAW.energyModel; }
  get volumeLaw() { return YEOH_LAW.volumeLaw; }

  constructor(params) {
    const {density, bulk, coefficients:c, convention, shear} = normalizeYeohParameters(params);
    this.coefficients = this._yeoh = Object.freeze(c);
    this.initialShear = shear;
    this.inputConvention = convention;
    this.bulk = bulk;
    this.density = density;
    this.provenance = {...YEOH_LAW, coefficientsPa:c, inputConvention:convention};
    for(const k of ['presetKey',...MATERIAL_SOURCE_FIELDS]) {
      if(params[k]!==undefined)this.provenance[k]=structuredClone(params[k]);
    }
    this._out = {P:new Float64Array(9), sigma:new Float64Array(9),
      principalStretches:new Float64Array(3),J:0,vonMises:0,invalid:false,
      strainEnergy:0,localPressure:0,localVolumetricEnergy:0,
      reducedInvariant:3,W1:c[0],W11:2*c[1]};
  }
  effectiveShearModulus() { return this.initialShear; }
  initialYoungModulus() { return OgdenMaterial.prototype.initialYoungModulus.call(this); }
  // Share the local kinematics, determinant compensation, volume law,
  // stress assembly, principal stretch reporting and validity checks.
  stressFromF(F, J_override = null) {
    return OgdenMaterial.prototype.stressFromF.call(this,F,J_override);
  }
}
