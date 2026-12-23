import {currentStaticResult} from '../results/result-metadata.js';
// Read-only presentation of the solver's actual acceptance checks.
// The solver alone decides whether a plateau or the whole run is accepted.
const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = value => Math.max(0, Math.min(1, value));
const number = value => finite(value) ? value.toExponential(2) : 'Not checked';

function failureReason(solver) {
  const reason=solver._collapseReason?.trim() || 'A numerical failure was detected';
  return /[.!?]$/.test(reason)?reason:reason+'.';
}

function comparison(value,limit) {
  // Rounded diagnostics must never show e.g. "1.00e-3 < 1.00e-3".
  if (!finite(value)||!finite(limit)) return 'Not checked';
  const close=number(value)===number(limit)&&value!==limit;
  const a=close?String(value):number(value), b=close?String(limit):number(limit);
  return `${a} ${value < limit ? '<' : '≥'} ${b} · ${value < limit ? 'pass' : 'waiting'}`;
}

export function loadReadiness(solver) {
  if (!solver) return {progress:0, ramping:false, sourcesPending:0, historyRemaining:0, label:'Not started'};
  const rampSteps = Math.max(1, solver.rampSteps || 1);
  let progress = clamp((solver.rampedSteps || 0) / rampSteps);
  let sourcesPending = 0, sourceCount = 0;
  for (const load of solver.shellLoads || []) {
    if (load.source) {
      sourceCount++;
      // A failed source readiness probe cannot certify a settled load and
      // must not stop the animation loop or destroy the diagnostic display.
      try {
        if (load.source.isSettled?.(solver.simTime) !== true) sourcesPending++;
      } catch { sourcesPending++; }
    } else progress = Math.min(progress, clamp((load.rampedSteps || 0) / rampSteps));
  }
  // A newly changed nodal load also ramps, independently of pressure loads.
  const hasNodalLoad = [solver.nodalLoads, solver._nodalRampStart].some(loads => loads?.some(value => value !== 0));
  if (hasNodalLoad) progress = Math.min(progress, clamp((solver._nodalRampedSteps || 0) / rampSteps));
  const historyRemaining = Math.max(0, Math.floor(rampSteps + (solver.keHistory?.length || 0) - (solver.rampedSteps || 0)) + 1);
  const hasGas=(solver.shellLoads||[]).some(load=>load.gasCircuitId!=null);
  const label = sourcesPending ? (hasGas?'Gas dose or load still changing':'Time-varying source not settled')
    : progress < 1 ? `${Math.floor(progress * 100)}% of load ramp`
      : historyRemaining ? `Ramp complete · ${historyRemaining} settling steps before checks`
        : hasGas ? 'Dose complete · checking mechanical balance' : sourceCount ? 'Ramp and pressure sources settled' : 'Load ramp complete';
  return {progress, ramping:progress < 1 || sourcesPending > 0, sourcesPending, historyRemaining, label};
}

// A static record belongs to a specific step. Explicit integration may
// continue from a rejected static attempt, or a user can reset the study.
export function resultMethod(solver, running = false) {
  if (!solver) return 'No run';
  const stat=currentStaticResult(solver);
  if (stat?.converged || solver.staticActive) {
    const newton=stat?stat.method?.includes('Newton'):solver._static?.newton;
    return newton===undefined?'Static equilibrium':newton?'Static · Newton':'Static · L-BFGS';
  }
  if (stat && !solver.totalSteps) return 'Static attempt ended';
  return solver.totalSteps||running?'Dynamic relaxation':'Initial geometry';
}

export function convergenceDiagnostics(solver) {
  const load = loadReadiness(solver);
  const fields = [['force','Force balance','relativeResidual','forceTolerance'],
    ['kinetic','Kinetic energy','relativeKinetic','kineticTolerance'],
    ['motion','Motion per step','relativeMotion','motionTolerance']];
  const checks = Object.fromEntries(fields.map(([key, label, valueKey, limitKey]) => {
    const value = solver?.[valueKey], limit = solver?.[limitKey];
    const checked = !!solver?.totalSteps && finite(value) && finite(limit);
    return [key, {label, passed:checked && value < limit,
      text:checked?comparison(value,limit):'Not checked'}];
  }));
  const hold = Math.max(0, solver?._equilibriumCount || 0), required = solver?.convergenceHoldSteps;
  const invalid = solver?.invalidElementCount;
  const stat=currentStaticResult(solver);
  if (!solver?._collapseDetected && (stat?.converged||solver?.staticActive)) {
    const passed=!!stat?.converged;
    const tol=Math.min(stat?.tolerance??Infinity,solver.forceTolerance??Infinity);
    const na={text:'Dynamic relaxation only',passed:false};
    return {static:true,checks:{force:{text:passed?comparison(stat.relativeResidual,tol):'Trial iteration',passed},motion:na,kinetic:na},
      load:{...load,label:passed?'Static load accepted':'Static continuation'},hold:'Dynamic relaxation only',
      invalid:passed&&finite(invalid)?String(invalid):'Not checked',explanation:passed
        ? 'Force balance passed at full stiffness.'+(finite(stat.iterations)?' The static solver took '+stat.iterations+' iterations at this point.':'')
        : 'Trial shape. The final check uses full bulk stiffness and the prescribed load.'};
  }
  const waiting = Object.values(checks).filter(check => !check.passed).map(check => check.label.toLowerCase());
  const explanation = solver?._collapseDetected ? `${failureReason(solver)} Choose More actions (⋯) › Reset deformation before retrying.`
      : stat && !stat.converged ? 'Static force balance was not accepted. Dynamic relaxation must complete its own checks.'
      : !solver?.totalSteps ? 'Start the solver to evaluate the checks.'
      : solver.converged ? 'Force, energy and motion passed together for the full hold. Force balance was checked again at the returned shape.'
        : Number.isInteger(solver.acceptedPlateauIndex) ? 'This pressure point passed all equilibrium checks. The next step starts the next ramp.'
        : load.ramping ? 'The load must finish changing before equilibrium can be accepted.'
          : load.historyRemaining ? 'Load ramp complete. Collecting the settling history.'
            : waiting.length ? `Waiting for ${waiting.join(', ')}. Values must stay below their limits together.`
              : invalid !== 0 ? 'The mesh must contain no invalid elements before equilibrium can be accepted.'
                : 'The checks currently pass. They must remain below their limits for the full hold period, then pass a final force check.';
  const started=!!solver?.totalSteps;
  return {checks, load:started?load:{...load,label:'Not started'}, explanation,
    hold:started&&finite(required) ? `${Math.min(hold,required)} / ${required} consecutive steps` : 'Not started',
    invalid:(started||invalid>0)&&finite(invalid) ? `${invalid} · required 0` : 'Not checked'};
}

export function resultStatus(solver, running = false) {
  if (!solver) return {title:'Awaiting simulation', detail:'Build the mesh, set the load and supports, then run.', state:'idle'};
  if (solver._collapseDetected) return {title:'Stopped without equilibrium', detail:`${failureReason(solver)} Review the checks. Then choose More actions (⋯) › Reset deformation before retrying.`, state:'error'};
  const stat=currentStaticResult(solver);
  if (stat?.converged) return {title:solver.converged?'Equilibrium accepted':'Pressure point accepted',
    detail:solver.converged?'Static balance passed. Check mesh sensitivity and the material fit before interpreting the response.':'Static balance passed at this point. The pressure sweep is incomplete.',state:'converged'};
  if (solver.staticActive) return {title:running?'Static solve in progress':'Static solve paused',detail:solver._static?.newton?'Trial shape. Newton is iterating at full bulk stiffness.':'Trial shape. Bulk stiffness may be reduced until the final check.',state:'idle'};
  if (stat) return {title:'Static attempt incomplete',detail:(stat.contactDetected?'Contact detected. ':'')+(running?'Continuing with dynamic relaxation.':'Resume for dynamic relaxation.'),state:'preliminary'};
  if (solver.converged) return {title:'Equilibrium accepted', detail:'Relaxation checks passed. Check mesh sensitivity and the material fit before interpreting the response.', state:'converged'};
  if (Number.isInteger(solver.acceptedPlateauIndex)) return {title:'Pressure point accepted',detail:'The sweep has more pressure points. The next step starts the next ramp.',state:'converged'};
  if (!solver.totalSteps && !running) return {title:'Awaiting simulation', detail:'Run the model to record pressure and deformation.', state:'idle'};
  if (!running) return {title:'Paused before equilibrium', detail:'This shape is preliminary. Resume to continue the equilibrium checks.', state:'idle'};
  const load = loadReadiness(solver);
  const detail = load.sourcesPending ? 'At least one pressure or gas source has not settled. Check the source schedule in Pressure.'
    : load.progress < 1 ? 'Applying the load gradually. Let the solver continue until the equilibrium checks pass.'
      : 'Ramp complete. Waiting for force, energy and motion to settle.';
  return {title:'Preliminary result', detail, state:'idle'};
}

export function sweepDescription(solver) {
  const schedule = solver?._pressureSchedule || [];
  if (!schedule.length) return {text:(solver?.shellLoads||[]).some(load=>load.gasCircuitId!=null) ? 'Gas amount control' : 'Single target', plateau:''};
  const index = Math.max(0, Math.min(schedule.length - 1, solver._scheduleIdx || 0));
  const dominant = (solver._origTargetPressures || []).reduce((largest,p) =>
    finite(p) && Math.abs(p)>Math.abs(largest) ? p : largest, 0);
  const pressure = dominant<0 ? -schedule[index] : schedule[index];
  const text = `Point ${index + 1} / ${schedule.length}${finite(pressure) ? ` · ${(pressure/1000).toFixed(2)} kPa` : ''}`;
  return {text, plateau:`Current sweep target: ${text}`};
}

export function outputLoadInputState(enabled, text, browserValid = true) {
  if (!enabled) return {valid:true,value:0,message:''};
  const value = Number(text);
  const valid = browserValid && String(text).trim() !== '' && Number.isFinite(value);
  return {valid,value:valid ? value : null,
    message:valid ? '' : 'Enter a finite output load in N. The previous load is retained.'};
}

// H8 reports its lowest and highest Gauss-point Jacobians in slots 0 and 1.
// The next four slots carry the element volume ratio. Stress is repeated.
// Return no field metrics for a fresh or reset solver with empty arrays.
export function elementDiagnostics(s) {
  if (!s || (s.lastForceAssemblyTimeS == null && !(s.invalidElementCount>0))) return null;
  const stride=s.elementType==='hex'?6:1;
  let min=Infinity, max=-Infinity, vmMax=0, sum=0, inverted=0;
  for (let i=0;i<s.J.length;i+=stride) {
    const lo=s.J[i], hi=s.J[i+(stride===6?1:0)], vm=s.vonMises[i];
    if (lo<min) min=lo;
    if (hi>max) max=hi;
    if (!(lo>0) || !Number.isFinite(lo)) inverted++;
    sum+=vm;
    vmMax=Math.max(vmMax,vm);
  }
  return {min,max,vmMax,vmMean:sum/Math.max(1,s.J.length/stride),inverted};
}
