// Read-only exports of stored measurements and the current mesh configuration.
// No force assembly or solver update is performed while producing these files.
import { fieldDiagnosticsSnapshot, buildResultMetadata, currentResultStatus, currentStaticResult, loadSourceSnapshot } from './result-metadata.js';
import { csvCell, stringifyResults } from './results.js';
import { APP_NAME, APP_VERSION } from '../app-info.js';

const copy = value => value == null ? null : Array.from(value);
const row = cells => cells.map(csvCell).join(',');

export { fieldDiagnosticsSnapshot } from './result-metadata.js';

export function buildResearchSnapshot(state, settings = {}, timestamp = Date.now()) {
  const solver = state.solver, mesh = state.tetMesh;
  if (!solver || !mesh) throw new Error('Build a mesh before exporting a field snapshot.');
  if (solver.mesh && solver.mesh !== mesh) throw new Error('The solver belongs to a different mesh. Rebuild the mesh before export.');
  if (solver.staticActive && !currentStaticResult(solver)) {
    throw new Error('A static load level is still in progress. Export at an accepted plateau or after the solve finishes.');
  }
  const reference = solver.X0 || mesh.nodes, coordinates = solver.x;
  if (!reference?.length || !coordinates || reference.length !== coordinates.length || reference.length % 3) {
    throw new Error('The reference and current node arrays are inconsistent. Rebuild the mesh.');
  }
  if (!reference.every(Number.isFinite) || !coordinates.every(Number.isFinite)) {
    throw new Error('The field contains non-finite node coordinates; a consistent geometry snapshot cannot be exported.');
  }
  const nodeCount = reference.length/3;
  if (mesh.tets.length % 4 || mesh.surface.length % 3) throw new Error('The mesh connectivity is inconsistent.');
  const elementCount=mesh.tets.length/4,triangleCount=mesh.surface.length/3;
  const requireSize=(label,array,size)=>{
    if (array != null && array.length !== size) throw new Error(`${label} does not match the mesh size.`);
  };
  for (const [label,array] of Object.entries({prescribedDofMask:solver._dofMask,prescribedDisplacement:solver._dofValues,
    targetNodalForce:solver.nodalLoads,currentNodalForce:solver._currentNodalLoads,reactions:solver.reactions})) requireSize(label,array,reference.length);
  for (const [label,array] of Object.entries({materialIds:solver.tetMaterial,layerIds:mesh.tetLayer,
    referenceVolume:solver.V0,detF:solver.J,vonMises:solver.vonMises})) requireSize(label,array,elementCount);
  const validIndex=(index,count)=>Number.isInteger(index)&&index>=0&&index<count;
  const hex=solver.elementType==='hex', cellCount=hex ? elementCount/6 : elementCount;
  if (hex) {
    if (!mesh.hexes || !Number.isInteger(cellCount) || mesh.hexes.length!==cellCount*8) {
      throw new Error('H8 connectivity does not match the number of display cells.');
    }
    for (const index of mesh.hexes) if (!validIndex(index,nodeCount)) {
      throw new Error('The mesh contains an out-of-range hexahedron node index.');
    }
    requireSize('H8 reference volumes',solver.hexV,cellCount);
    requireSize('H8 materials',solver.hexMaterial,cellCount);
    for (const index of solver.hexMaterial || []) if (!validIndex(index,solver.materials?.length ?? 0)) {
      throw new Error('A hexahedron material index is outside the material table.');
    }
  }
  for (const index of mesh.tets) if (!Number.isInteger(index) || index < 0 || index >= nodeCount) {
    throw new Error('The mesh contains an out-of-range element node index.');
  }
  for (const index of mesh.surface) if (!Number.isInteger(index) || index < 0 || index >= nodeCount) {
    throw new Error('The mesh contains an out-of-range surface node index.');
  }
  for (const index of solver.fixedNodes || []) if (!validIndex(index,nodeCount)) throw new Error('A fixed-node index is outside the mesh.');
  for (const index of solver.tetMaterial || []) if (!validIndex(index,solver.materials?.length ?? 0)) throw new Error('An element material index is outside the material table.');
  for (const index of mesh.tetLayer || []) if (!validIndex(index,state.layers?.length ?? 0)) throw new Error('An element layer index is outside the layer table.');
  for (const shell of [...(state.shells || []),...(solver.shellLoads || [])]) {
    for (const index of shell.triIndices || []) if (!validIndex(index,triangleCount)) throw new Error('A pressure-surface triangle index is outside the mesh.');
  }
  const diagnostics = fieldDiagnosticsSnapshot(solver);
  const status=currentResultStatus(solver,diagnostics);
  const metadata=buildResultMetadata(state,settings,timestamp);
  metadata.status=status;
  if (status==='failed') {
    metadata.sweep.completed=false;
    metadata.sweep.acceptedPlateauIndex=null;
  }
  // A load edit invalidates static acceptance but can retain the deformed
  // coordinates. Step zero alone does not prove a return to the input state.
  const initial=state.conformingCase?.initialPositions ?? solver._initialPositions;
  requireSize('Initial coordinates',initial,reference.length);
  const isInitial=solver.totalSteps===0 && !currentStaticResult(solver)
    && (solver.lastForceAssemblyTimeS==null || coordinates.every((v,i)=>v===(initial ?? reference)[i]));
  const resultState = status === 'failed' ? 'failed' : status === 'equilibrium' ? 'equilibrium'
    : isInitial ? (initial ? 'imported-unrun' : 'reference-unrun') : 'preliminary';
  const displacement = Array.from(coordinates,(value,i) => value-reference[i]);
  if (!displacement.every(Number.isFinite)) throw new Error('A nodal displacement is non-finite; a consistent field snapshot cannot be exported.');
  // Return one entry per actual solver cell. The T4 subdivision of each
  // voxel is used only for rendering in H8 mode.
  const cells=(values,offset=0)=>values==null ? null : hex
    ? Array.from({length:cellCount},(_,i)=>values[6*i+offset]) : copy(values);
  const assembled=diagnostics.frame!=='not-computed' && status!=='failed';
  const determinants=assembled ? cells(solver.J,hex?2:0) : null;
  const fixed = solver.fixedNodes || new Set();
  const definition = state.actuatorMeasure?.definition;
  const face = value => value ? {nodeIds:copy(value.nodes),weights:copy(value.weights),triangles:structuredClone(value.triangles)} : null;
  // A static solve accepts on force balance alone, at its own tolerance. The
  // kinetic, motion and hold-count tests belong to dynamic relaxation only.
  const staticResult=currentStaticResult(solver);
  const byStatic=status==='equilibrium' && staticResult?.converged===true;
  const criterion=status!=='equilibrium' ? null : byStatic ? 'static-force-balance' : 'dynamic-relaxation';
  const acceptedForceTolerance=status!=='equilibrium' ? null
    : byStatic ? Math.min(staticResult.tolerance,solver.forceTolerance) : solver.forceTolerance;
  return {
    format:'sigma-research-snapshot',schemaVersion:hex?2:1,application:APP_NAME,applicationVersion:APP_VERSION,
    createdAt:new Date(timestamp).toISOString(),resultState,step:solver.totalSteps,
    equilibrium:status === 'equilibrium',
    scope:'Auditable field and measurement snapshot, not a solver restart file. One current configuration; accepted trajectory rows can refer to earlier configurations.',
    units:{coordinates:'m',displacement:'m',force:'N',stress:'Pa',elementReferenceVolume:'m^3',
      determinantF:'dimensionless',solverTime:'numerical seconds',sourceClock:'source-model seconds'},
    indexing:{nodeIds:'zero-based array positions',elementIds:hex?'zero-based H8 cell positions':'zero-based tetrahedron positions',
      materialIds:'zero-based metadata.materialParameters indices',layerIds:'zero-based metadata.layers indices',
      coordinates:'flat xyz triples',
      ...(hex ? {hexahedra:'Eight node IDs per cell, corner order 000 001 010 011 100 101 110 111 (xyz).'} :
        {tetrahedra:'flat groups of four node IDs'}),surfaceTriangles:'flat groups of three node IDs'},
    metadata,
    convergence:{status,equilibrium:status === 'equilibrium',
      acceptedPlateauIndex:metadata.sweep.acceptedPlateauIndex,
      failureReason:status==='failed' ? solver._collapseReason || solver.materialStability?.failure || 'Invalid result diagnostics.' : null,
      criterion,acceptedForceTolerance,
      forceResidual:solver.relativeResidual,absoluteResidualN:solver.absoluteResidualN ?? null,
      unloadedRoundoffN:solver.unloadedRoundoffN ?? null,
      relativeKinetic:solver.relativeKinetic,relativeMotion:solver.relativeMotion,
      forceTolerance:solver.forceTolerance,kineticTolerance:solver.kineticTolerance,motionTolerance:solver.motionTolerance,
      holdCount:byStatic ? null : solver._equilibriumCount,requiredHoldCount:solver.convergenceHoldSteps,
      toleranceMeaning:'acceptedForceTolerance is the limit this state met. forceTolerance, kineticTolerance, motionTolerance and the hold counts are the dynamic relaxation settings; a static solve does not use them.',
      strainEnergy_J:solver.strainEnergy,kineticEnergy_J:solver.kineticEnergy,
      invalidElements:solver.invalidElementCount ?? null},
    nodes:{count:nodeCount,referenceCoordinates_m:copy(reference),coordinates_m:copy(coordinates),
      suppliedInitialCoordinates_m:copy(initial),
      displacement_m:displacement,fixed:Array.from({length:nodeCount},(_,i)=>fixed.has(i)),
      prescribedDofMask:copy(solver._dofMask),prescribedDisplacement_m:copy(solver._dofValues),
      targetNodalForce_N:copy(solver.nodalLoads),currentNodalForce_N:copy(solver._currentNodalLoads),
      reactionsLastAssembly_N:assembled ? copy(solver.reactions) : null},
    elements:{count:cellCount,
      ...(hex ? {hexahedra:copy(mesh.hexes),materialIds:copy(solver.hexMaterial),referenceVolume_m3:copy(solver.hexV),
        detFMin:assembled?cells(solver.J,0):null,detFMax:assembled?cells(solver.J,1):null,
        detFMeaning:'Volume-weighted mean det(F) per H8 cell. Min/max report Gauss-point extrema on that same geometry.'}
        : {tetrahedra:copy(mesh.tets),materialIds:copy(solver.tetMaterial),referenceVolume_m3:copy(solver.V0)}),
      layerIds:cells(mesh.tetLayer),
      detFLastAssembly:diagnostics.detFFrame === 'last-force-assembly' ? determinants : null,
      detFIntegrated:diagnostics.detFFrame === 'integrated-geometry' ? determinants : null,
      vonMisesLastAssembly_Pa:assembled ? cells(solver.vonMises) : null},
    surface:{triangles:copy(mesh.surface),shells:(state.shells || []).map(shell=>({
      shellId:shell.id,kind:shell.kind,active:shell.active,name:shell.caseName ?? null,surfaceTriangleIds:copy(shell.triIndices)}))},
    pressureLoads:(solver.shellLoads || []).map(load=>({shellId:load.shellId,
      surfaceTriangleIds:copy(load.triIndices),currentPressure_Pa:load.currentPressure,
      targetPressure_Pa:load.gasCircuitId == null ? load.targetPressure : null,source:loadSourceSnapshot(load)})),
    measurements:{nodeSets:Object.fromEntries(Object.entries(state.conformingCase?.nodeSets || {}).map(([name,ids]) => [name,Array.from(ids)])),
      revision:state.measurementRevision ?? null,meshId:state.measurementMeshId ?? null,
      probes:state.measurementProbes ? structuredClone(state.measurementProbes) : null,
      actuatorAxis:definition?.axis ?? null,baseFace:face(definition?.base),outputFace:face(definition?.tip),
      baseReference_m:copy(definition?.b0),outputReference_m:copy(definition?.t0),
      automaticCurvatureNodeIds:state.rocTrackers ? {...state.rocTrackers} : null},
    fieldDiagnostics:diagnostics,
    trajectory:structuredClone(state.rocSamples || []),
    encoding:{nonfiniteNumbers:'Infinity and -Infinity use tagged objects {"__sigmaNumber":"Infinity"} / {"__sigmaNumber":"-Infinity"}; NaN uses {"__sigmaNumber":"NaN"}. CSV uses Inf/-Inf and blanks for unavailable values.'},
  };
}

export function nodalDisplacementsCSV(snapshot) {
  const columns = ['node_id','reference_x_m','reference_y_m','reference_z_m','current_x_m','current_y_m','current_z_m',
    'ux_m','uy_m','uz_m','displacement_magnitude_m','fully_fixed','constrained_x','constrained_y','constrained_z',
    'prescribed_ux_m','prescribed_uy_m','prescribed_uz_m','target_force_x_N','target_force_y_N','target_force_z_N',
    'current_force_x_N','current_force_y_N','current_force_z_N','reaction_x_last_assembly_N','reaction_y_last_assembly_N','reaction_z_last_assembly_N',
    'application_version','step','result_state','equilibrium','measurement_revision'];
  const nodes = snapshot.nodes, lines = [row(columns)];
  const triple = (values,i) => values == null ? [null,null,null] : values.slice(i*3,i*3+3);
  for (let i=0;i<nodes.count;i++) {
    const u=triple(nodes.displacement_m,i);
    const mask=triple(nodes.prescribedDofMask,i).map(v=>v == null ? null : v === 1);
    const prescribed=triple(nodes.prescribedDisplacement_m,i).map((v,d)=>mask[d] ? v : null);
    lines.push(row([i,...triple(nodes.referenceCoordinates_m,i),...triple(nodes.coordinates_m,i),...u,
      u.every(Number.isFinite) ? Math.hypot(...u) : null,nodes.fixed[i],...mask,...prescribed,
      ...triple(nodes.targetNodalForce_N,i),...triple(nodes.currentNodalForce_N,i),...triple(nodes.reactionsLastAssembly_N,i),
      snapshot.applicationVersion,snapshot.step,snapshot.resultState,snapshot.equilibrium,snapshot.measurements.revision]));
  }
  return lines.join('\r\n');
}

export function elementDiagnosticsCSV(snapshot) {
  const elements=snapshot.elements,hex=!!elements.hexahedra,n=hex?8:4;
  const connectivity=elements.hexahedra ?? elements.tetrahedra;
  const lines=[row(['element_id',...Array.from({length:n},(_,i)=>'node_'+i),'material_id','layer_id',
    'reference_volume_m3','detF_last_assembly','von_mises_last_assembly_Pa','diagnostic_frame',
    'application_version','step','result_state','equilibrium','detF_integrated','detF_frame',
    ...(hex ? ['min_detF_gauss','max_detF_gauss'] : [])])];
  for (let i=0;i<elements.count;i++) lines.push(row([i,...connectivity.slice(i*n,i*n+n),
    elements.materialIds?.[i],elements.layerIds?.[i],elements.referenceVolume_m3?.[i],
    elements.detFLastAssembly?.[i],elements.vonMisesLastAssembly_Pa?.[i],snapshot.fieldDiagnostics.frame,
    snapshot.applicationVersion,snapshot.step,snapshot.resultState,snapshot.equilibrium,
    elements.detFIntegrated?.[i],snapshot.fieldDiagnostics.detFFrame,
    ...(hex ? [elements.detFMin?.[i],elements.detFMax?.[i]] : [])]));
  return lines.join('\r\n');
}

export const researchSnapshotJSON = snapshot => stringifyResults(snapshot);

export function researchReadme(snapshot) {
  return `${APP_NAME} ${snapshot.applicationVersion} — research export\n\n`+
    `Current field: ${snapshot.resultState}; step ${snapshot.step}; equilibrium=${snapshot.equilibrium}.\n`+
    `Created: ${snapshot.createdAt}\n\n`+
    `convergence.criterion names the test this state passed and convergence.acceptedForceTolerance gives its force limit. A static solve accepts on force balance at its own tolerance; the kinetic, motion and hold-count settings apply to dynamic relaxation only.\n\n`+
    `During a pressure sweep, equilibrium refers to the displayed plateau. Check metadata.sweep.completed for completion of the full schedule. Plateau indices start at zero. metadata.caseInput.run preserves the originally imported run options, which may differ from subsequent workbench adjustments. nodes.suppliedInitialCoordinates_m stores any supplied predeformation.\n\n`+
    `snapshot.json contains current reference/deformed node coordinates, displacements, element and surface connectivity, material associations, fixed/partially constrained nodes, nodal loads, pressure-surface selections, settings, measurement definitions and the stored trajectory. Imported T4 cases retain named node sets and per-element material indices. With gas control, metadata.gasCircuitDefinitions records the loading law, metadata.gasCircuitStates records the inventories, volumes and pressures, and a cavity has no prescribed pressure target. It is an audit snapshot, not a reloadable project or a solver restart.\n\n`+
    `nodes.csv reports one row per node; coordinates/displacements are in meters and forces in newtons. Node IDs start at zero. Fully fixed nodes are labeled separately from partial displacement constraints. Empty prescribed-displacement fields mean that degree of freedom has no separate displacement constraint.\n\n`+
    (snapshot.elements.hexahedra
      ? 'Each H8 row uses corner order 000 001 010 011 100 101 110 111 (xyz). The determinant is the volume ratio. Min/max are the eight Gauss-point extrema. Stress is the arithmetic mean of the eight Gauss-point von Mises values.\n\n'
      : '')+
    `elements.csv reports cell node IDs, material/layer indices, reference volume, det(F) and von Mises stress in pascals. During relaxation the integrated coordinates can be newer than the last force assembly. In that case detF_integrated provides the updated determinant and detF_last_assembly stays blank. Stress refers to the last assembly. Failure can leave incomplete diagnostics. Exports do not perform another force assembly. An unrun mesh has blank cached diagnostics. Failed states omit reaction and element fields because assembly may have stopped early. Static equilibria can share the same step and clock because the counter records explicit integration steps only.\n\n`+
    `trajectory.csv contains the stored trajectory, including preliminary and failed samples. equilibrium is the raw flag. accepted-points.csv includes all revisions with accepted_record=true. This requires explicit equilibrium, a compatible status and no reported failure, invalid field or material rejection. No final value is automatically accepted. Where available, material_stability_json contains the local screen, fit warnings and failure witnesses at that point. formulation_json gives the requested and effective formulations and any protective switch. The current field snapshot is not a field history of each accepted trajectory point.\n\n`+
    `Measurement revisions identify changes to selected nodes or measurement definitions; do not join unlike revisions as one unchanged measurement. The probe_u columns report the selected displacement probe in mm. disp_max_mm always uses the whole mesh. distance_change_mm gives current minus reference length between D1 and D2. Per-sample measurement_snapshot_json retains the applicable anchors and results. The snapshot also records the current automatic end-face nodes and area weights used for axial stroke. Missing measurements stay blank rather than becoming zero.\n\n`+
    `Pressure units appear in CSV headers. For multiple surfaces, pressure_Pa is the signed largest-absolute current load; pressure_surfaces_json gives each load separately. Solver/source clocks are numerical/model clocks and do not establish a physical actuation timescale.\n\n`+
    `JSON arrays use flat xyz triples and groups of ${snapshot.elements.hexahedra ? "eight node IDs per hexahedron" : "four node IDs per tetrahedron"}. Material IDs index metadata.materialParameters; layer IDs index metadata.layers. Infinity uses tagged objects described in snapshot.encoding. Long trajectories use adaptive sampling and may be thinned; accepted samples and recent samples are retained. Retain original STL files and experimental records separately.\n`;
}
