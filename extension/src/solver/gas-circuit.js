// Isothermal, well-mixed gas. Geometry and inventory are SI. Gauge pressure is
// the traction on the solid; compressibility always uses absolute pressure.
import { Fermentation } from './pressure-models.js';

export const IDEAL_GAS_R = 8.31446261815324;

function finite(value, label, min = -Infinity) {
  if (!Number.isFinite(value) || value < min) throw new Error(`Invalid ${label}.`);
  return value;
}
function positive(value, label) {
  if (!(finite(value, label) > 0)) throw new Error(`${label} must be positive.`);
  return value;
}

function fields(value, allowed, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid '+label+'.');
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error('Unknown '+label+' field '+key+'.');
    if (value[key] === null) throw new Error('Invalid '+label+' field '+key+'. Omit it to use its default.');
  }
}

function makeDose(o, temperatureK) {
  if (o.moleHistory !== undefined && o.fermentation !== undefined) throw new Error('Choose one gas amount source.');
  if ((o.moleHistory !== undefined || o.fermentation !== undefined) && ((o.addedMoles ?? 0) !== 0 || (o.rampSeconds ?? 0) !== 0)) {
    throw new Error('A mole history or fermentation source replaces the linear dose and ramp.');
  }
  if (o.fermentation !== undefined) {
    const params = o.fermentation;
    fields(params,['yeastConc','sugarConc','waterVolume','temperature','alpha','cellsPerGDry','timeScale','leakCoeff','chamberVolmL'],'fermentation amount source');
    if (params.leakCoeff || params.chamberVolmL !== undefined) throw new Error('A sealed gas circuit takes gross CO₂ production. Omit chamberVolmL and use zero leakCoeff.');
    const source = new Fermentation({...params, temperature:params.temperature ?? temperatureK-273.15, leakCoeff:0});
    const {chamberVolmL, leakCoeff, kind, ...production} = source.meta;
    const last = positive(12 / source.timeScale,'source duration');
    const max = finite(source.producedMoles(last),'source amount',0);
    return {at:t=>source.producedMoles(t), end:max === 0 ? 0 : last,
      min:0, max, meta:{fermentation:production}};
  }
  if (o.moleHistory !== undefined) {
    if (!Array.isArray(o.moleHistory) || !o.moleHistory.length) throw new Error('A mole history requires at least one time and amount.');
    const points = o.moleHistory.map(p=>{
      fields(p,['timeS','addedMoles'],'gas history sample');
      return {timeS:finite(p.timeS,'gas dose time',0), addedMoles:finite(p.addedMoles,'gas dose')};
    });
    if (points[0].timeS > 0) points.unshift({timeS:0,addedMoles:0});
    for (let i=1;i<points.length;i++) if (points[i].timeS <= points[i-1].timeS) throw new Error('Gas dose times must be strictly increasing.');
    return {at(time) {
      if (time <= points[0].timeS) return points[0].addedMoles;
      if (time >= points.at(-1).timeS) return points.at(-1).addedMoles;
      let lo = 0, hi = points.length-1;
      while (hi-lo > 1) {
        const m = Math.floor((lo+hi)/2);
        if (points[m].timeS <= time) lo=m; else hi=m;
      }
      const a=points[lo], b=points[hi], f=(time-a.timeS)/(b.timeS-a.timeS);
      // A rounded weighted sum can fall one ulp below both endpoints, causing
      // a spurious negative pressure when the last mole has been withdrawn.
      const amount=(1-f)*a.addedMoles+f*b.addedMoles;
      return Math.max(Math.min(a.addedMoles,b.addedMoles),Math.min(amount,Math.max(a.addedMoles,b.addedMoles)));
    }, end:points.at(-1).timeS, min:points.reduce((n,p)=>Math.min(n,p.addedMoles),0),
      max:points.reduce((n,p)=>Math.max(n,p.addedMoles),0), meta:{moleHistory:points}};
  }
  const amount=finite(o.addedMoles ?? 0,'added moles'), ramp=finite(o.rampSeconds ?? 0,'gas ramp duration',0);
  return {at:t=>amount * (ramp>0 ? Math.min(1,Math.max(0,t/ramp)) : 1),
    end:amount === 0 ? 0 : ramp, min:Math.min(0,amount), max:Math.max(0,amount), meta:{addedMoles:amount,rampSeconds:ramp}};
}

export class GasCircuit {
  constructor(id, mesh, members, detectedShells, options = {}) {
    if (typeof id !== 'string' || !id.trim()) throw new Error('A gas circuit requires a nonempty string ID.');
    if (!Array.isArray(members) || !members.length) throw new Error('A gas circuit requires at least one cavity.');
    fields(options,['temperatureK','ambientPressurePa','headspaceM3','liquidVolumeM3',
      'initialMoles','addedMoles','rampSeconds','moleHistory','fermentation'],'gas circuit');
    this.id = id;
    this.members = [];
    this.mesh = mesh;
    const selectedNodes = new Set();
    for (const m of members) {
      const shellId = m.shellId ?? m.id;
      if (this.members.some(other=>other.shellId===shellId)) throw new Error('Each gas cavity can occur only once.');
      const shell=detectedShells.find(s=>s.id===shellId);
      if (!shell || shell.kind!=='cavity' || !shell.closed) throw new Error(`Shell ${shellId} must be a closed, inward-facing cavity.`);
      const requested = new Set(m.triIndices);
      if (!m.triIndices || requested.size!==m.triIndices.length || requested.size!==shell.triIndices.length ||
          !shell.triIndices.every(t=>requested.has(t))) throw new Error(`Shell ${shellId} must use its complete oriented boundary.`);
      const triIndices = Uint32Array.from(shell.triIndices);
      this.members.push({shellId,triIndices});
      for (const t of triIndices) for (let j=0;j<3;j++) selectedNodes.add(mesh.surface[3*t+j]);
    }
    this.nodes = Uint32Array.from(selectedNodes);
    this.gradient = new Float64Array(3*this.nodes.length);
    const slot = new Map(Array.from(this.nodes,(n,i)=>[n,i]));
    for (const m of this.members) {
      m.slots = new Uint32Array(m.triIndices.length*3);
      for (let i=0;i<m.triIndices.length;i++) for (let j=0;j<3;j++)
        m.slots[3*i+j]=3*slot.get(mesh.surface[3*m.triIndices[i]+j]);
    }
    this.temperatureK=positive(options.temperatureK ?? 303.15,'gas temperature (K)');
    this.ambientPressurePa=positive(options.ambientPressurePa ?? 101325,'ambient pressure (Pa)');
    this.headspaceM3=finite(options.headspaceM3 ?? 0,'headspace volume',0);
    this.liquidVolumeM3=finite(options.liquidVolumeM3 ?? 0,'displaced liquid volume',0);
    this.RT=positive(IDEAL_GAS_R*this.temperatureK,'gas thermal energy');
    this.dose=makeDose(options,this.temperatureK);
    this.referenceVolumeM3=this.volume(mesh.nodes, null).gasVolumeM3;
    this.initialMoles=finite(options.initialMoles ?? this.ambientPressurePa*this.referenceVolumeM3/this.RT,'initial gas inventory',0);
    if (this.initialMoles + this.dose.min < 0) throw new Error('Gas withdrawal exceeds the initial inventory.');
    finite((this.initialMoles + this.dose.max)*this.RT/this.referenceVolumeM3,'peak reference gas pressure',0);
    this.referenceGaugePa=options.initialMoles===undefined ? 0 : this.initialMoles*this.RT/this.referenceVolumeM3-this.ambientPressurePa;
    this.meta={kind:'gas-amount',id,temperatureK:this.temperatureK,ambientPressurePa:this.ambientPressurePa,
      headspaceM3:this.headspaceM3,liquidVolumeM3:this.liquidVolumeM3,initialMoles:this.initialMoles,
      initialInventoryBasis:options.initialMoles===undefined?'ambient-at-reference-volume':'specified',
      shellIds:this.members.map(m=>m.shellId),...this.dose.meta};
  }

  isSettled(t) { return t >= this.dose.end; }

  // The supplied faces point out of the solid INTO the gas. Integrate their
  // negative oriented volume and its nodal gradient. A local origin protects
  // accuracy on thin cavities far from the world origin.
  volume(x, gradient) {
    if (gradient) gradient.fill(0);
    const areas=this.mesh.surface, volumes=[];
    for (const member of this.members) {
      const first=3*areas[3*member.triIndices[0]];
      const ox=x[first],oy=x[first+1],oz=x[first+2];
      let signedSixV=0, correction=0;
      for (let i=0;i<member.triIndices.length;i++) {
        const t=3*member.triIndices[i], a=3*areas[t], b=3*areas[t+1], c=3*areas[t+2];
        const abx=x[b]-x[a],aby=x[b+1]-x[a+1],abz=x[b+2]-x[a+2];
        const acx=x[c]-x[a],acy=x[c+1]-x[a+1],acz=x[c+2]-x[a+2];
        const nx=abz*acy-aby*acz, ny=abx*acz-abz*acx, nz=aby*acx-abx*acy;
        const term=(x[a]-ox)*nx+(x[a+1]-oy)*ny+(x[a+2]-oz)*nz-correction;
        const next=signedSixV+term; correction=(next-signedSixV)-term; signedSixV=next;
        if (gradient) {
          for (let j=0;j<3;j++) {
            const slot=member.slots[3*i+j];
            gradient[slot]+=nx/6; gradient[slot+1]+=ny/6; gradient[slot+2]+=nz/6;
          }
        }
      }
      volumes.push(positive(signedSixV/6,'oriented cavity volume'));
    }
    const gasVolumeM3=positive(volumes.reduce((v,q)=>v+q,0)+this.headspaceM3-this.liquidVolumeM3,'gas volume after liquid displacement');
    return {cavityVolumesM3:volumes, gasVolumeM3};
  }

  evaluate(x, timeS, withGradient = false) {
    finite(timeS,'gas evaluation time',0);
    const volumes=this.volume(x,withGradient ? this.gradient : null);
    const addedMoles=this.dose.at(timeS), totalMoles=this.initialMoles+addedMoles;
    const absolutePressurePa=finite(totalMoles*this.RT/volumes.gasVolumeM3,'absolute gas pressure',0);
    // Express gauge pressure in increments. At ambient initialization the
    // unloaded mesh then gets exactly zero traction, even in very small cells.
    const pressurePa=totalMoles===0 ? -this.ambientPressurePa : finite((this.referenceGaugePa*this.referenceVolumeM3 +
      addedMoles*this.RT + this.ambientPressurePa*(this.referenceVolumeM3-volumes.gasVolumeM3))/volumes.gasVolumeM3,'gauge pressure');
    return {id:this.id,shellIds:[...this.meta.shellIds],valid:true,phase:'current-geometry',timeS,
      referenceGasVolumeM3:this.referenceVolumeM3,initialMoles:this.initialMoles,addedMoles,totalMoles,
      ...volumes,pressurePa,absolutePressurePa,settled:this.isSettled(timeS)};
  }

  // For gas stiffness K_g = (p_abs / V_g) gradV gradV^T, the mass-normalized
  // operator has one eigenvalue. Summing it across circuits bounds overlapping
  // rank-one modes. Recompute at deformed geometry and exclude constrained DOFs.
  frequencySquared(state, mass, fixedNodes, dofMask, peakInventory = false) {
    let mobility=0;
    for(let i=0;i<this.nodes.length;i++){
      const n=this.nodes[i]; if(fixedNodes?.[n]) continue;
      for(let j=0;j<3;j++) if(!dofMask[3*n+j]) {
        const g=this.gradient[3*i+j];
        if (g !== 0) mobility+=g*g/positive(mass[n],'gas boundary nodal mass');
      }
    }
    const pressure=peakInventory ? (this.initialMoles+this.dose.max)*this.RT/state.gasVolumeM3 : state.absolutePressurePa;
    return finite(mobility*pressure/state.gasVolumeM3,'gas stiffness frequency',0);
  }
}
