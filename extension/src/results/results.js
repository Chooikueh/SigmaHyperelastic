// Result handling shared by the editor and the exports. Stored values use SI units.
export function snapshotSamples(samples) {
  // Retain diagnostics and future metadata as well as plotted values. A deep copy
  // prevents subsequent edits to live samples from altering a saved comparison.
  return structuredClone(samples);
}

// Keep the raw equilibrium flag in the diagnostic history. A rejected
// material, failed field or explicit trial state always overrides that flag.
// Earlier saved runs have no status or screen. A fit warning is advisory.
const finiteReadings=['p','pressurePa','residual','u','strainEnergy','kineticEnergy','relativeKinetic',
  'relativeMotion','stroke','k','lateral','volume','tipAngle','angle','outputForce','solverTime','sourceTime'];
function invalidReading(sample) {
  return finiteReadings.some(k=>sample[k]!=null && !Number.isFinite(sample[k])) ||
    (sample.R!=null && sample.R!==Infinity && !Number.isFinite(sample.R)) ||
    sample.pressureSurfaces?.some?.(s=>!Number.isFinite(s?.pressurePa) ||
      (s.targetPressurePa!=null && !Number.isFinite(s.targetPressurePa)))===true;
}

export function sampleFailure(sample) {
  const d=sample.fieldDiagnostics, m=sample.stability;
  return sample.status==='failed' || !!sample.failureReason || (sample.eq===true && invalidReading(sample)) ||
    (sample.invalidElements ?? 0)!==0 || d?.detFFrame==='failed' ||
    (d?.invalidDetFCount ?? 0)!==0 || (d?.nonfiniteStressCount ?? 0)!==0 ||
    (d?.minDetF!=null && (!Number.isFinite(d.minDetF) || d.minDetF<=1e-10)) ||
    m?.status==='unstable' || m?.status==='indeterminate' || !!m?.failure ||
    (Array.isArray(m?.materials) && m.materials.some(t=>t?.witness));
}

export function isAcceptedSample(sample) {
  return sample?.eq===true && (sample.status==null || sample.status==='equilibrium') &&
    (sample.p===undefined || Number.isFinite(sample.p)) && !sampleFailure(sample);
}

// Compare discrete events only. Comparing continuous material ranges on
// every integration step would defeat transient sampling and plot thinning.
export function sameSampleState(a,b) {
  return a.eq===b.eq && a.status===b.status && a.scheduleIndex===b.scheduleIndex &&
    (a.measurementRevision??0)===(b.measurementRevision??0) &&
    (!a.stressSetupId || !b.stressSetupId || a.stressSetupId===b.stressSetupId) &&
    sampleFailure(a)===sampleFailure(b) && a.failureReason===b.failureReason &&
    a.stability?.status===b.stability?.status && a.stability?.failure===b.stability?.failure &&
    JSON.stringify(a.stability?.warnings)===JSON.stringify(b.stability?.warnings) &&
    JSON.stringify(a.formulation)===JSON.stringify(b.formulation);
}

export function shouldRecordSample(previous, sample, lastStep) {
  if (!previous) return lastStep < 0 || sample.step > lastStep;
  // Failure or a setup edit must invalidate the visible final status immediately,
  // including when no integration step has occurred since the previous sample.
  if (!sameSampleState(previous,sample)) return true;
  const elapsed = sample.step - lastStep;
  if (elapsed < 10) return false;
  // Constant-pressure linear relaxation must remain visible. The heartbeat also
  // retains slowly changing diagnostics below the individual display thresholds.
  if (elapsed >= 100) return true;
  const tolerances = {p: 5, k: 0.01, stroke: 1e-6, lateral: 1e-6,
    outputForce: 1e-4, volume: 1e-9, tipAngle: 1e-4};
  return Object.entries(tolerances).some(([key, tolerance]) => {
    const a = previous[key], b = sample[key];
    if (Number.isFinite(a) !== Number.isFinite(b)) return true;
    return Number.isFinite(a) && Math.abs(b - a) >= tolerance;
  });
}

// JSON normally converts infinities to null. Preserve a measured straight radius
// across browser storage; an old null remains an unavailable observation.
export const stringifyResults = value => JSON.stringify(value, (_, v) =>
  v === Infinity ? {__sigmaNumber:'Infinity'} : v === -Infinity ? {__sigmaNumber:'-Infinity'} :
  Number.isNaN(v) ? {__sigmaNumber:'NaN'} : v);
export const parseResults = text => JSON.parse(text, (_, v) =>
  v && typeof v === 'object' && Object.keys(v).length === 1 && v.__sigmaNumber === 'Infinity' ? Infinity :
  v && typeof v === 'object' && Object.keys(v).length === 1 && v.__sigmaNumber === '-Infinity' ? -Infinity :
  v && typeof v === 'object' && Object.keys(v).length === 1 && v.__sigmaNumber === 'NaN' ? NaN : v);

export function pressureSummary(samples) {
  let min=Infinity,max=-Infinity;
  for (const {p} of samples) if (Number.isFinite(p)) {
    if (p<min) min=p;
    if (p>max) max=p;
  }
  return min!==Infinity ? {
    pMinKPa:min/1000, pMaxKPa:max/1000,
    pMaxAbsKPa:Math.max(Math.abs(min),Math.abs(max))/1000,
  } : {pMinKPa:null,pMaxKPa:null,pMaxAbsKPa:null};
}

const scaled = (value, factor = 1) => typeof value === 'number' && !Number.isNaN(value)
  ? value * factor : null;
const columns = [
  ['step', s => s.step], ['pressure_Pa', s => s.p],
  ['pressure_kPa', s => scaled(s.p, 1e-3)], ['kappa_per_m', s => s.k],
  ['radius_mm', s => scaled(s.R, 1e3)], ['disp_max_mm', s => scaled(s.u, 1e3)],
  ['axial_stroke_mm', s => scaled(s.stroke, 1e3)],
  ['lateral_drift_mm', s => scaled(s.lateral, 1e3)],
  ['tip_angle_deg', s => scaled(s.tipAngle, 180 / Math.PI)],
  ['output_force_N', s => s.outputForce], ['cavity_volume_mL', s => scaled(s.volume, 1e6)],
  ['relative_residual', s => s.residual], ['relative_kinetic', s => s.relativeKinetic],
  ['relative_motion', s => s.relativeMotion], ['strain_energy_J', s => s.strainEnergy],
  ['kinetic_energy_J', s => s.kineticEnergy], ['invalid_elements', s => s.invalidElements],
  ['equilibrium', s => typeof s.eq === 'boolean' ? s.eq : null],
  ['status', s => s.status], ['schedule_index', s => s.scheduleIndex],
  ['actuation_axis', s => s.axis], ['fixture', s => s.fixture], ['fixture_axis', s => s.fixtureAxis],
  ['failure_reason', s => s.failureReason],
  ['solver_time_s', s => s.solverTime], ['source_clock_s', s => s.sourceTime],
  ['pressure_surfaces_json', s => s.pressureSurfaces == null ? null : stringifyResults(s.pressureSurfaces)],
  // Preserve additional future sample metadata without changing existing columns.
  ['sample_metadata_json', s => stringifyResults(s)],
];

export function csvCell(value) {
  if (value == null || (typeof value === 'number' && Number.isNaN(value))) return '';
  const text = value === Infinity ? 'Inf' : value === -Infinity ? '-Inf' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}
const csvRow = cells => cells.map(csvCell).join(',');
const validProbe = (sample,name) => {
  const value=sample.measurementSnapshot?.[name];
  return value?.valid ? value : null;
};
const publicationColumns = [
  ['gas_circuits_json', s => s.gasCircuits?.length ? stringifyResults(s.gasCircuits) : null],
  ['measurement_revision', s => s.measurementRevision],
  ['measurement_snapshot_json', s => s.measurementSnapshot == null ? null : stringifyResults(s.measurementSnapshot)],
  ['min_detF_last_assembly', s => assemblyDeterminants(s)?.minDetF],
  ['max_detF_last_assembly', s => assemblyDeterminants(s)?.maxDetF],
  ['mean_von_mises_last_assembly_Pa', s => s.fieldDiagnostics?.meanVonMisesPa],
  ['max_von_mises_last_assembly_Pa', s => s.fieldDiagnostics?.maxVonMisesPa],
  ['invalid_detF_last_assembly', s => assemblyDeterminants(s)?.invalidDetFCount],
  ['contact_buffer_overlap_m', s => s.contactDiagnostics?.maximumBufferOverlapM],
  ['contact_pair_count', s => s.contactDiagnostics?.pairCount],
  ['field_diagnostics_json', s => s.fieldDiagnostics == null ? null : stringifyResults(s.fieldDiagnostics)],
  ['detF_frame',s => s.fieldDiagnostics?.detFFrame],
  ['min_detF_integrated',s => s.fieldDiagnostics?.detFFrame==='integrated-geometry' ? s.fieldDiagnostics.minDetF : null],
  ['max_detF_integrated',s => s.fieldDiagnostics?.detFFrame==='integrated-geometry' ? s.fieldDiagnostics.maxDetF : null],
  ['invalid_detF_integrated',s => s.fieldDiagnostics?.detFFrame==='integrated-geometry' ? s.fieldDiagnostics.invalidDetFCount : null],
  ['accepted_record',s => isAcceptedSample(s)],
  ['stability_status',s => s.stability?.status],
  ['material_stability_json',s => s.stability==null ? null : stringifyResults(s.stability)],
  ['formulation_json',s => s.formulation==null ? null : stringifyResults(s.formulation)],
  // Each row uses its own revision. A manually placed U is independent of
  // disp_max_mm, which always measures the entire mesh.
  ['probe_u_mode',s => s.measurementSnapshot?.selection?.displacement],
  ['probe_u_node',s => s.measurementSnapshot?.selection?.nodeIds?.U],
  ['probe_u_mm',s => scaled(validProbe(s,'displacement')?.magnitude,1e3)],
  ...['x','y','z'].map((axis,i)=>['probe_u'+axis+'_mm',s => scaled(validProbe(s,'displacement')?.displacement?.[i],1e3)]),
  ['max_displacement_node',s => validProbe(s,'maximumDisplacement')?.nodeId],
  ...['A','B','C'].map(k=>['curvature_'+k.toLowerCase()+'_node',s => s.measurementSnapshot?.selection?.nodeIds?.[k]]),
  ...['D1','D2'].map(k=>['distance_'+k.toLowerCase()+'_node',s => s.measurementSnapshot?.selection?.nodeIds?.[k]]),
  ['distance_mm',s => scaled(validProbe(s,'distance')?.distance,1e3)],
  ['distance_change_mm',s => scaled(validProbe(s,'distance')?.change,1e3)],
];

function assemblyDeterminants(sample) {
  const d=sample.fieldDiagnostics;
  // Older saved trajectories only cached force-assembly diagnostics.
  return d?.detFFrame===undefined || d.detFFrame==='last-force-assembly' ? d : null;
}

export function samplesToCSV(samples, metadata = null) {
  const encodedMetadata = metadata == null ? null : stringifyResults(metadata);
  return [csvRow([...columns.map(([name]) => name), 'run_metadata_json', ...publicationColumns.map(([name]) => name)]),
    ...samples.map(sample => csvRow([...columns.map(([, get]) => get(sample)),
      encodedMetadata, ...publicationColumns.map(([,get]) => get(sample))]))].join('\r\n');
}

export function acceptedSamplesToCSV(samples, metadata = null) {
  // Keep every explicitly accepted stored point, including different measurement
  // revisions at the same pressure. Never substitute an arbitrary final sample.
  const accepted = samples.filter(isAcceptedSample);
  const exportMetadata = metadata == null ? null : {...metadata,
    exportSelection:{kind:'explicitly-accepted-stored-samples',count:accepted.length,
      rule:'Explicit equilibrium with compatible status and no reported failure, invalid field or material rejection. All accepted revisions retained.'}};
  return samplesToCSV(accepted,exportMetadata);
}

// Only user-entered spreadsheet text needs a prefix. Signed readings and
// axis labels such as -z must round-trip without any extra characters.
const runText = value => typeof value==='string' && /^[\s\uFEFF]*[=+@-]/u.test(value) ? "'"+value : value;
export function savedRunsToCSV(runs) {
  return [csvRow(['run', 'name', ...columns.map(([name]) => name), 'note', 'run_metadata_json', ...publicationColumns.map(([name]) => name)]),
    ...runs.flatMap(run => (run.samples || []).map(sample => csvRow([
      runText(run.id), runText(run.name), ...columns.map(([, get]) => get(sample)), runText(run.note),
      run.meta == null ? null : stringifyResults(run.meta), ...publicationColumns.map(([,get]) => get(sample)),
    ])))].join('\r\n');
}

export const isStressMode = mode => mode === 'vmMean' || mode === 'vmPeak';

// These are raw solver diagnostics from the last force evaluation. A
// postprocessed value or a partially populated stress array cannot replace
// an absent reading. SI samples and the all-runs export remain in Pa.
function stressReading(sample,mode) {
  const d = sample.fieldDiagnostics;
  if (d?.frame !== 'last-force-assembly' || sampleFailure(sample) ||
      !Number.isSafeInteger(d.elementCount) || d.elementCount <= 0 ||
      d.finiteElementStressCount !== d.elementCount || d.nonfiniteStressCount !== 0 ||
      d.invalidDetFCount !== 0 || !(Number.isFinite(d.minDetF) && d.minDetF > 1e-10)) return null;
  const mean = d.meanVonMisesPa, peak = d.maxVonMisesPa;
  if (!Number.isFinite(mean) || !Number.isFinite(peak) || mean < 0 || peak < 0 ||
      mean > peak * (1 + d.elementCount * Number.EPSILON)) return null;
  return (mode === 'vmMean' ? mean : peak) / 1000;
}

export function analyseValue(sample, mode) {
  if (isStressMode(mode)) return stressReading(sample,mode);
  // End-face rotation is recorded in radians. Never infer it from the
  // three-point curvature or the trajectory of the tip centroid.
  if (mode === 'rotation') {
    const angle = sample.tipAngle;
    return Number.isFinite(angle) && angle >= 0 && angle <= Math.PI ? angle * (180 / Math.PI) : null;
  }
  const key = {radius: 'R', stroke: 'stroke', force: 'outputForce'}[mode] || 'k';
  const value = sample[key];
  // In particular, null radii and missing strokes are
  // missing observations, never evidence for a zero-valued measurement.
  return Number.isFinite(value) ? value * (mode === 'radius' || mode === 'stroke' ? 1000 : 1) : null;
}

export function analyseBounds(lines, mode) {
  let pMin = 0, pMax = 0, yMin = 0, yMax = 0, count = 0;
  for (const line of lines) for (const sample of line.samples) {
    const y = analyseValue(sample, mode);
    if (!Number.isFinite(sample.p) || y === null) continue;
    const p = sample.p / 1000;
    pMin = Math.min(pMin, p); pMax = Math.max(pMax, p);
    yMin = Math.min(yMin, y); yMax = Math.max(yMax, y); count++;
  }
  const minY = {radius: 50, stroke: 0.1, force: 0.01}[mode] || 0.5;
  pMin *= 1.05; pMax *= 1.05; yMin *= 1.1; yMax *= 1.1;
  if (pMin === pMax) pMax = 0.5;
  if (yMin === yMax) yMax = minY;
  return {pMin, pMax, yMin, yMax, count};
}
