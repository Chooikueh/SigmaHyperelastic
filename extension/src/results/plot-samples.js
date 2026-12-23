import {sameSampleState} from './results.js';
// Only consolidate consecutive records for the same point, measurement
// revision and acceptance state. Raw solver history and exports stay intact.
export function dedupeByPressure(samples) {
  const out=[];
  for (const row of samples) {
    const last=out.at(-1);
    if(last && last.p===row.p && sameSampleState(last,row)) out[out.length-1]=row;
    else out.push(row);
  }
  return out;
}
