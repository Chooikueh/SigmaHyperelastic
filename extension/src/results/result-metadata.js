// Descriptive result provenance only; this module does not configure the solver.
import { pressureSummary, isAcceptedSample, sampleFailure } from './results.js';
import { APP_VERSION } from '../app-info.js';

export const RESULT_APP_VERSION = APP_VERSION;

// An equilibrium minimisation does not advance the explicit integration clock.
// A fresh static record distinguishes its step-zero fields from a new mesh.
export function currentStaticResult(solver) {
  const result=solver?.staticSolve;
  return result && result.step===solver.totalSteps ? result : null;
}

function staticSummary(solver) {
  const s=currentStaticResult(solver);
  if (!s) return null;
  // The full iteration log can be very large. Keep the accepted outcome and
  // operation counts here, as run metadata is repeated in each CSV row.
  const retries=(s.plateaus || []).filter(level=>level.bulkRefactorRetry).map(level=>({
    ...level.bulkRefactorRetry, index:level.index, pressurePa:level.pressurePa, acceptedPlateau:true
  }));
  // A schedule's last successful plateau already appears in the list.
  // A failed attempt has its own record even when it follows a successful step.
  if(s.bulkRefactorRetry && (!s.plateaus?.length || !s.converged)) {
    const scheduled=Array.isArray(s.plateaus);
    const i=solver._scheduleIdx;
    const attempted=scheduled && !s.converged && Number.isInteger(i) && i>=0
      && Number.isFinite(solver._pressureSchedule?.[i]);
    retries.push({...s.bulkRefactorRetry,index:null,pressurePa:null,
      acceptedPlateau:scheduled ? false : null,
      ...(attempted ? {attemptedIndex:i,attemptedPressurePa:solver._pressureSchedule[i]} : {})});
  }
  return {method:s.method,converged:s.converged,completed:s.completed,
    ...(retries.length ? {bulkRefactorRetries:structuredClone(retries)} : {}),
    ...(s.bulkRestarts?.length ? {bulkRestarts:structuredClone(s.bulkRestarts)} : {}),
    loadFractionReached:s.loadFractionReached,iterations:s.iterations,
    factorisations:s.factorisations,forceEvaluations:s.forceEvaluations,
    relativeResidual:s.relativeResidual,tolerance:s.tolerance};
}

export function loadSourceSnapshot(load) {
  if (load.gasCircuitId != null) return {kind:'gas-amount', gasCircuitId:load.gasCircuitId};
  return load.source?.meta ? structuredClone(load.source.meta) : {kind:'constant'};
}

export function pressureSurfaceSnapshot(state) {
  return (state.solver?.shellLoads || []).map(load => {
    const shell = state.shells?.find(s => s.id === load.shellId);
    return {shellId:load.shellId, kind:shell?.kind ?? 'unknown',
      pressurePa:load.currentPressure, targetPressurePa:load.gasCircuitId == null ? load.targetPressure : null,
      source:loadSourceSnapshot(load),
      rampedSteps:load.rampedSteps ?? null};
  });
}

export function contactDiagnosticsSnapshot(solver) {
  const contact = solver?.contact;
  if (!solver?.useContact || !contact?.enabled) return null;
  const measured = contact.diagnostics?.();
  const valid = measured?.evaluated === true && (solver.totalSteps > 0 || !!currentStaticResult(solver)) && !solver._collapseDetected;
  return {model:'inter-shell proximity penalty', evaluation:'last force assembly',
    forceAssemblyTimeS:valid ? solver.lastForceAssemblyTimeS ?? null : null,
    pairCount:valid ? measured.pairCount : null,
    deepestPair:valid ? measured.deepestPair : null,
    maximumBufferOverlapM:valid ? contact.lastMaxPenetration : null,
    bufferRadiusM:contact.radius,stiffnessNPerM:contact.stiffness,dampingNsPerM:contact.damping,
    penalty:contact.penaltyInfo ? structuredClone(contact.penaltyInfo) : {mode:'manual',stiffnessNPerM:contact.stiffness}};
}

export function fieldDiagnosticsSnapshot(solver) {
  const computed = (solver?.totalSteps ?? 0) > 0 || !!currentStaticResult(solver);
  const hex = solver?.elementType === 'hex', stride=hex ? 6 : 1;
  const J = computed ? solver.J : null, VM = computed ? solver.vonMises : null;
  let minJ = Infinity, maxJ = -Infinity, invalid = 0, finiteJ = 0;
  let vmSum = 0, vmMax = -Infinity, finiteVM = 0;
  // The hex solver uses six display slots per physical cell. The first two
  // carry the minimum and maximum det(F), the rest carry the volume ratio.
  for (let i=0;i<(J?.length ?? 0);i+=stride) {
    const lo=J[i],hi=hex ? J[i+1] : lo;
    // The mean is exported separately and must be admissible as well.
    const avg=hex ? J[i+2] : lo, tol=64*Number.EPSILON*Math.max(Math.abs(hi),Math.abs(lo));
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo<=1e-10 || hi<lo ||
        !Number.isFinite(avg) || avg<=1e-10 || avg<lo-tol || avg>hi+tol) invalid++;
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      minJ=Math.min(minJ,lo);maxJ=Math.max(maxJ,hi);finiteJ++;
    }
  }
  for (let i=0;i<(VM?.length ?? 0);i+=stride) {
    const value=VM[i];
    if (Number.isFinite(value)) {vmSum+=value;vmMax=Math.max(vmMax,value);finiteVM++;}
  }
  return {frame:computed ? 'last-force-assembly' : 'not-computed',
    detFFrame:!computed ? 'not-computed' : solver._collapseDetected ? 'failed'
      : solver.lastForceAssemblyTimeS !== undefined && solver.lastForceAssemblyTimeS !== solver.time
        ? 'integrated-geometry' : 'last-force-assembly',
    minDetF:finiteJ ? minJ : null,maxDetF:finiteJ ? maxJ : null,
    meanVonMisesPa:finiteVM ? vmSum/finiteVM : null,maxVonMisesPa:finiteVM ? vmMax : null,
    invalidDetFCount:J ? invalid : null,nonfiniteStressCount:VM ? VM.length/stride-finiteVM : null,
    finiteElementStressCount:finiteVM,elementCount:J ? J.length/stride : null,
    ...(hex ? {elementType:'hex',stressScope:'Per-cell arithmetic mean over eight Gauss points. The maximum is over cell means.',
      determinantScope:'Extrema over the eight Gauss points per H8 cell.'} : {}),
    note:computed ? 'A successful step updates det(F) on its integrated geometry. Cached stresses from force assembly may precede the exported coordinates. Failure can leave incomplete diagnostics.'
      : 'No completed solver step; cached diagnostics are omitted, including after a first-step failure.'};
}

export function currentFailure(solver,fieldDiagnostics) {
  if (!solver) return null;
  if (solver._collapseDetected) return solver._collapseReason || 'Solver stopped on failure.';
  const eq=solver.converged===true || Number.isInteger(solver.acceptedPlateauIndex);
  // Read fields once at an accepted state. An initial reference mesh has
  // allocated buffers but has not computed stresses or determinants yet.
  if (eq) {
    for (const vector of [solver.x,solver.v,solver.reactions,solver._currentNodalLoads]) {
      if (vector && !vector.every(Number.isFinite)) return 'Nonfinite nodal field at equilibrium.';
    }
    if (solver.shellLoads?.some(load=>!Number.isFinite(load.currentPressure))) return 'Nonfinite pressure at equilibrium.';
  }
  if (eq && fieldDiagnostics==null) fieldDiagnostics=fieldDiagnosticsSnapshot(solver);
  if (!sampleFailure({eq,invalidElements:solver.invalidElementCount,stability:solver.materialStability,
    fieldDiagnostics,residual:solver.relativeResidual,relativeMotion:solver.relativeMotion,
    relativeKinetic:solver.relativeKinetic,strainEnergy:solver.strainEnergy,kineticEnergy:solver.kineticEnergy})) return null;
  if (solver.invalidElementCount) return 'Invalid elements in current assembly.';
  return solver.materialStability?.failure || (solver.materialStability?.status==='unstable' ?
    'Unstable material in current assembly.' : 'Invalid field or nonfinite equilibrium diagnostics.');
}

export function currentResultStatus(solver,fieldDiagnostics) {
  return currentFailure(solver,fieldDiagnostics) ? 'failed'
    : (solver?.converged || Number.isInteger(solver?.acceptedPlateauIndex)) ? 'equilibrium' : 'transient';
}

export function buildResultMetadata(state, settings = {}, timestamp = Date.now()) {
  const solver = state.solver, mesh = state.tetMesh, last = state.rocSamples?.at(-1);
  const imported = state.conformingCase;
  const hex = solver?.elementType === 'hex';
  const elementCount = mesh ? (hex ? mesh.hexes.length/8 : mesh.tets.length/4) : null;
  const voxelSize = imported ? null : mesh?.voxelSize;
  const circuits = solver?.getGasCircuitStates?.() || [];
  const gasByShell = new Map((solver?.shellLoads || []).filter(load => load.gasCircuitId != null)
    .map(load => [load.shellId, load.gasCircuitId]));
  const layers = state.layers || [], measurement = state.actuatorMeasure?.definition;
  const toArray = v => v?.toArray ? v.toArray() : v ? [v.x,v.y,v.z] : null;
  const materialParameters = (solver?.materials || []).map(m => ({
    density:m.density,bulk:m.bulk,inputConvention:m.inputConvention,
    ...(m.energyModel==='yeoh-isochoric'
      ? {energyModel:m.energyModel,volumeLaw:m.volumeLaw,convention:m.inputConvention,coefficientsPa:[...m.coefficients]}
      : {convention:'ogden-original',terms:m.terms.map(term => ({...term}))}),
    provenance:m.provenance ? structuredClone(m.provenance) : null,
  }));
  // Keep established top-level fields readable by older comparison consumers.
  return {
    application:'Sigma', applicationVersion:RESULT_APP_VERSION, desktop:'current',
    resultSchema:3, ts:timestamp, plotMode:state.plotActuatorMode,
    measurementRevision:state.measurementRevision ?? null,
    measurementMeshId:state.measurementMeshId ?? null,
    geometry:imported?.name || layers.map(l => l.name).join(' + '),
    materials:layers.map((l,i) => materialParameters[i]?.provenance?.name
      || (l.materialKey || 'unknown').replaceAll('_',' ')).join(' + '),
    ...pressureSummary(state.rocSamples || []),
    fbar:solver?.useFBar, fbarBlend:solver?.fbarBlend, res:imported ? null : state.meshedResolution ?? null,
    axis:last?.axis, fixture:settings.fixtureMode ?? last?.fixture,
    fixtureAxis:last?.fixtureAxis, status:currentResultStatus(solver),
    forceTolerance:solver?.forceTolerance, kineticTolerance:solver?.kineticTolerance,
    motionTolerance:solver?.motionTolerance, convergenceHoldSteps:solver?.convergenceHoldSteps,
    massScale:solver?.massScale, dampingCoef:solver?.dampingCoef, rampSteps:solver?.rampSteps,
    contactEnabled:solver?.useContact, voxelSize,
    nodeCount:mesh ? mesh.nodes.length/3 : null, elementCount,
    materialParameters,
    units:{storedLength:'m',storedPressure:'Pa',force:'N',energy:'J',angle:'rad',
      curvature:'1/m',volume:'m^3',density:'kg/m^3',materialModulus:'Pa',
      solverTime:'s (numerical integration clock)',sourceTime:'s (pressure-source clock)',
      csv:'Explicit units appear in each column heading',stlExport:'mm'},
    scope:'Comparison measurements and setup metadata at save/export time. Not a reloadable project; retain original geometry files. Earlier setup edits are not a complete configuration history.',
    sampling:{policy:'Stored trajectory: adaptive sampling, not every solver step. Long histories are thinned, retaining accepted samples and the latest 200 samples.',
      count:state.rocSamples?.length || 0, acceptedCount:(state.rocSamples || []).filter(isAcceptedSample).length,
      pressureColumn:'Signed pressure of the currently largest-absolute active load; use pressure_surfaces_json for each load.',
      timeMeaning:'Numerical relaxation time with mass scaling/damping; not a validated physical actuation timescale.'},
    layers:layers.map((l,materialIndex) => ({id:l.id,name:l.name,materialIndex,
      materialKey:l.materialKey,triangleCount:l.triCount,
      bounds_m:{min:toArray(l.geometry?.boundingBox?.min),max:toArray(l.geometry?.boundingBox?.max)}})),
    mesh:{method:imported ? 'imported-conforming-T4' : hex ? 'voxel-H8' : 'voxel-T4',
      elementType:hex ? 'hex' : 'tet',formulation:hex ? 'Q1/P0' : 'T4',
      resolution:imported ? null : state.meshedResolution ?? null,voxelSize_m:voxelSize,
      nodeCount:mesh ? mesh.nodes.length/3 : null,elementCount,
      filledLeakVoxels:imported ? null : mesh?.sealedVoxels ?? 0,
      warnings:structuredClone(state.meshWarnings || []),
      overlapRule:imported ? 'Material index supplied for each tetrahedron' : 'Last-added layer supplies the material in overlapping regions'},
    caseInput:imported ? {schema:'sigma-case/1',name:imported.name,sourceUnits:imported.units ?? null,
      run:structuredClone(imported.run ?? null),
      initialConfiguration:imported.initialPositions ? 'supplied coordinates' : 'reference coordinates',
      sourceMetadata:structuredClone(imported.metadata ?? {}),
      namedNodeSets:Object.fromEntries(Object.entries(imported.nodeSets || {}).map(([name,ids]) => [name,ids.length]))} : null,
    gasCircuitDefinitions:solver?.getGasCircuitDefinitions?.() || [],
    gasCircuitStates:structuredClone(circuits),
    supports:{source:imported ? 'case fixedNodes and active solver constraints' : 'workbench controls',
      pinFace:imported ? null : settings.pinFace,pinDepthPercent:imported ? null : settings.pinDepthPercent,
      fixedNodeCount:solver?.fixedNodes?.size ?? 0,
      fixtureMode:settings.fixtureMode,fixtureAxis:settings.fixtureAxis,
      appliedLoad_N:settings.fixtureLoadN,actuationAxis:settings.actuationAxis,
      constrainedDofCount:solver?._dofMask?.reduce((sum,value) => sum + value,0) ?? 0},
    measurements:{curvatureTrackers:state.rocTrackers ? {...state.rocTrackers} : null,
      probes:state.measurementProbes ? structuredClone(state.measurementProbes) : null,
      axialStroke:'Area-weighted output-face motion relative to the base, projected along the signed actuation axis, relative to the undeformed geometry',
      tipRotation:'Unsigned angle of output-face normal from the selected actuation axis',
      outputForce:'Force on the axial restraint; interpret as blocked force only with a blocked fixture',
      cavityVolume:'Sum of currently loaded cavity volumes',
      baseNodeCount:measurement?.base.nodes.length,outputNodeCount:measurement?.tip.nodes.length},
    pressureSetup:(state.shells || []).map(shell => ({shellId:shell.id,kind:shell.kind,
      gasCircuitId:gasByShell.get(shell.id) ?? null,
      active:shell.active,constantTargetPressurePa:gasByShell.has(shell.id) || (shell.sourceKind && shell.sourceKind !== 'constant') ? null : (shell.pressureKPa ?? 0)*1000,
      sourceKind:gasByShell.has(shell.id) ? 'gas-amount' : shell.sourceKind || 'constant',
      // A constant target has no source model. Its stored form defaults would read as a fermentation setup.
      sourceParameters:gasByShell.has(shell.id) || (shell.sourceKind && shell.sourceKind !== 'constant') ? structuredClone(shell.sourceParams || {}) : {},
      sourceParameterUnits:{cvPmaxKPa:'kPa',cvK:'1/s',cvT0:'s',fermYeastConc:'g/L',
        fermSugarConc:'g/L',fermWaterVol:'mL',fermTemp:'degC',fermChamberVol:'mL',
        fermLeakCoeff:'1/h',fermTimeScale:'h per source-clock second'}})),
    activeLoads:pressureSurfaceSnapshot(state),
    sweep:{requestedPlateaus:settings.characterisationSteps,pressureSchedulePa:[...(solver?._pressureSchedule || [])],
      pressureScheduleMeaning:'Largest absolute constant target in Pa. Each surface retains its own sign.',
      scheduleIndex:solver?._scheduleIdx ?? null,acceptedPlateauIndex:currentFailure(solver)?null:solver?.acceptedPlateauIndex ?? null,
      completed:solver?._pressureSchedule?.length ? Boolean(solver.converged && !currentFailure(solver)) : null},
    numerics:{staticSolve:staticSummary(solver),
      formulation:solver?.formulationSnapshot?.() ?? null,
      geometryCheck:solver?.elementType==='hex'?'whole-cell determinant bound':'signed determinant and conditioning',
      mechanicalComponents:solver?._components?.count ?? (solver?1:0),
      worstComponent:solver?.worstComponent ? {...solver.worstComponent} : null,
      materialStability:solver?.materialStability ? structuredClone(solver.materialStability) : null,
      gravity:solver?.gravity ? Array.from(solver.gravity) : null,
      contactStiffness:solver?.contact?.stiffness ?? null,fbarPasses:solver?.fbarPasses,
      fbarAutoDisabled:solver?._fbarAutoDisabled === true,fbarAutoDisableStep:solver?._fbarAutoDisableStep ?? null,
      solverTime_s:solver?.time,sourceClock_s:solver?.simTime,totalSteps:solver?.totalSteps,
      forceAssemblyTime_s:solver?.lastForceAssemblyTimeS ?? null,forceAssemblyLoadTime_s:solver?.lastForceAssemblyLoadTimeS ?? null,
      contactDiagnostics:contactDiagnosticsSnapshot(solver)},
  };
}
