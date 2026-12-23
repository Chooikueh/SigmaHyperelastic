// Read-only sizing aid for the editor's occupied Cartesian grids. Both H8
// and T4 spend six subdivision slots per occupied voxel. The estimate assumes
// constant occupied volume. Alignment, sealing and resampling can change it.
const integer = n => Number.isSafeInteger(n) && n > 0;
const count = n => n.toLocaleString('en-US');

export function meshGuidance(S, edits={}, {maxResolution=100, maxTets=150000}={}) {
  const mesh=S.tetMesh, current=S.meshedResolution;
  const selected=edits.resolution ?? current;
  const metrics=mesh?.featureMetrics;
  if (S.conformingCase || S.isImporting || S.isMeshing ||
      !integer(current) || !integer(selected) || !integer(maxResolution) ||
      selected>maxResolution || current>maxResolution || !integer(maxTets) ||
      !metrics || !Number.isSafeInteger(metrics.minRunOverall) ||
      !integer(mesh.hexCount) || !integer(mesh.tetCount) || mesh.hexCount*6!==mesh.tetCount ||
      !Number.isFinite(mesh.voxelSize) || mesh.voxelSize<=0) return null;

  // Never suggest that increasing a number resolves missing geometry or
  // repairs a pressure surface. Keep the original diagnostics prominent.
  if (metrics.minRunOverall<=0 || mesh.sealedVoxels>0 || mesh.leakDetected ||
      S.meshWarnings?.some(w=>w.severity==='critical') ||
      S.shells?.some(s=>s.kind==='unclassified')) return null;

  const perLayer=metrics.minRunPerLayer??[];
  if (!Array.isArray(perLayer) || !perLayer.every(integer)) return null;
  const thin=metrics.minRunOverall===1 || perLayer.includes(1);
  const estimate=r=>Math.ceil(mesh.tetCount*(r/current)**3);
  const planningLimit=.8*maxTets;
  const voxels=n=>count(Math.ceil(n/6));
  const summary=r=>'Grid '+r+' rough estimate · '+voxels(estimate(r))+' of '+voxels(maxTets)+' voxels.';
  const check=thin?' Check thin features after rebuilding.':' Recheck the walls and cavities.';
  const budgetWarning=r=>'Grid '+r+' may exceed the '+voxels(maxTets)+'-voxel limit (about '+voxels(estimate(r))+' voxels).';
  if (selected!==current) {
    const estimatedTets=estimate(selected);
    const detail=estimatedTets>maxTets ? budgetWarning(selected)+' Try a lower resolution.' :
      summary(selected)+(estimatedTets>planningLimit ? ' Actual count may exceed the limit.' : check);
    return {detail,estimatedTets,nextResolution:null,thin};
  }
  if (current===maxResolution) {
    return {detail:'Grid '+current+' is the slider maximum. Compare a saved coarser run at the same pressure.',
      estimatedTets:null,nextResolution:null,thin};
  }

  // Prefer halving the nominal pitch for one-voxel features. Otherwise
  // aim for 1.5 times as many voxels along the longest axis. Leave 20%
  // headroom on recommendations only. The actual mesher enforces its own
  // unchanged cap and can still reject the suggested resolution.
  const target=Math.min(maxResolution,Math.ceil(current*(thin?2:1.5)));
  const candidate=Math.min(target,Math.floor(current*Math.cbrt(planningLimit/mesh.tetCount)));
  const exceeds=estimate(target)>maxTets;
  const warning=exceeds ? budgetWarning(target)+' ' : '';
  if (candidate<=current) {
    return {detail:warning+'Little room for refinement. Compare a saved coarser run at the same pressure.',
      estimatedTets:null,nextResolution:null,thin};
  }
  const action=thin?'Inspect thin features. ':'';
  const detail=warning+action+'Compare grid '+current+' and grid '+candidate+' at the same pressure. '+
    summary(candidate);
  return {detail,nextResolution:candidate,estimatedTets:estimate(candidate),thin};
}
