// Present the actual fit and fixture, including the sign convention used
// by the editor. This module never changes or runs a solver.
import {ACTIVE_PRESETS, YEOH_PRESETS} from '../materials/material-catalog.js';
import {isYeoh} from '../materials/material.js';

export function materialFit(key,material) {
  if (isYeoh(material)) {
    const fit = Object.hasOwn(YEOH_PRESETS,key) && YEOH_PRESETS[key].sourceParameters;
    const scope = fit?.series === 'Y1' ? 'Published coefficients · Sigma bulk penalty'
      : fit?.series === 'Y2' ? 'Roels approximation · λ '+fit.stretchRange.join('–')
      : fit?.series === 'Y3' ? 'Uniaxial tension · white Ecoflex 00-30' : '';
    return {model:'Yeoh', scope};
  }
  const terms = material.terms;
  const ogden = terms.length === 1 && terms[0].alpha === 2
    ? 'Neo-Hookean' : 'Ogden · '+terms.length+(terms.length === 1 ? ' term' : ' terms');
  // Only infer loading paths for catalogue fits with known evidence.
  const source = Object.hasOwn(ACTIVE_PRESETS,key) && ACTIVE_PRESETS[key].sourceParameters;
  if (!source) return {model:ogden, scope:''};
  if (source.loading==='uniaxial tension and compression') return {model:ogden,scope:'Tension + compression'};
  const range=source.tensileStretchRange;
  if (range) return {model:ogden,scope:'Tension · λ '+range.join('–')};
  if (source.model==='Mooney–Rivlin') return {model:'Mooney–Rivlin',scope:'Membrane inflation'};
  return {model:ogden,scope:'Combined loading'};
}

export function axisLabel(axis) {
  return axis.toUpperCase().replace('-','−');
}

export function fixtureSummary(axis,direction,mode,force) {
  const face=axisLabel(axis);
  const along=axisLabel(direction==='auto'?axis:direction);
  const caption=mode==='blocked'?'Blocked along '+along:
    mode==='loaded'?Number.isFinite(force)?force+' N along '+along:'Check load in N':'Free';
  return face+' output · '+caption;
}

export function tipWarning(tip,pins) {
  if (!tip?.nodes?.length) return '';
  const fixed=tip.nodes.filter(n=>pins.has(n)).length;
  if (fixed===tip.nodes.length) return 'Every output node is fixed. Check the measurement axis.';
  if (tip.triangles?.length===0) return 'No output triangles. Equal node weights apply and tip rotation is unavailable.';
  if (fixed) return fixed+' of '+tip.nodes.length+' output nodes are fixed. Check the support depth and axis.';
  return '';
}

// Static is a preference. The static solver verifies closure on Run and
// checks contact on its candidate, so do not predict acceptance here.
export function methodAdvice({hex,imported,gas,variable,fbar,direct,newton,contact}) {
  const reason=imported?'Imported T4 case':gas?'Gas circuit':variable?'Time-dependent pressure':!hex&&fbar?'T4 with F-bar':'';
  const useStatic=direct&&!reason;
  const title=useStatic?(newton?'Static · Newton':'Static · L-BFGS'):'Dynamic relaxation';
  const detail=useStatic
    ? contact?'Contact at the static solution triggers dynamic relaxation.':'For closed pressure surfaces and fixed loads. If static fails, relaxation can continue.'
    : (reason?reason+'. ':'')+'Damped steps seek equilibrium. Relaxation time cannot predict actuation speed.';
  return {useStatic,title,detail};
}
