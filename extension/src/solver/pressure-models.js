// pressure-models.js — Time-dependent pressure source models for cavity loads.
//
// A pressure source is a small object with the contract:
//
//   pressure(t) → Pa     // pressure at simulation time t (seconds)
//   isSettled(t) → boolean // true only once future loading is a steady plateau
//   describe()  → string // one-line human-readable summary
//   meta        → { kind: string, ... }  // serialisable parameters
//
// The solver calls pressure(t) every step. Sources are open-loop (depend
// only on t).
//
// Currently shipped:
//
//   • ConstantRamped(P_target, rampSeconds)
//       Linear ramp from 0 → P_target over rampSeconds, then hold. The
//       default behaviour for compressed-air actuation.
//
//   • ChooiValdivia(params)
//       Sigmoidal pressure source. Closed-form logistic with parameters
//       Pmax, k, t0. Used by the Chooi-Valdivia Model selection in the
//       cavity panel.
//
//   • Fermentation(params)
//       Full Chooi–Valdivia biological model. Logistic yeast growth →
//       cumulative CO₂ → ideal gas law → P(t). Pressure emerges from
//       metabolism. Used by the Fermentation (yeast) selection in the
//       cavity panel.

function finiteParameter(name, value, { min = -Infinity, positive = false } = {}) {
  if (!Number.isFinite(value) || value < min || (positive && value <= 0)) {
    throw new Error(`${name} must be finite${positive ? ' and positive' : min === 0 ? ' and non-negative' : ''}.`);
  }
  return value;
}

// ── ConstantRamped ──────────────────────────────────────────────
// Shared UI/headless load conversion. Compressed-air targets use the
// solver's step ramp; time-dependent biological sources keep their clocks.
export function pressureLoadForShell(shell) {
  if (!shell.active) return null;
  const sp = shell.sourceParams || {};
  if (shell.sourceKind === 'chooi-valdivia') return new ChooiValdivia({
    // The workbench displays these defaults and accepts older field names.
    Pmax: finiteParameter('Maximum pressure (kPa)',sp.cvPmaxKPa ?? sp.yeastPmaxKPa ?? 8) * 1000,
    k: sp.cvK ?? sp.yeastK ?? 60, t0: sp.cvT0 ?? sp.yeastT0 ?? 0.05,
  });
  if (shell.sourceKind === 'fermentation') return new Fermentation({
    yeastConc: sp.fermYeastConc ?? 5, sugarConc: sp.fermSugarConc ?? 40,
    waterVolume: sp.fermWaterVol ?? 10, temperature: sp.fermTemp ?? 30,
    chamberVolmL: sp.fermChamberVol ?? 12.6, leakCoeff: sp.fermLeakCoeff ?? 0.02,
    timeScale: sp.fermTimeScale ?? 50,
  });
  if (shell.sourceKind != null && shell.sourceKind !== 'constant') {
    throw new Error('Unsupported prescribed pressure source: '+shell.sourceKind+'.');
  }
  return finiteParameter('Pressure', finiteParameter('Pressure (kPa)',shell.pressureKPa ?? 0) * 1000);
}

// Simple linear ramp from 0 to targetPa over rampSeconds, then hold.
export class ConstantRamped {
  constructor(targetPa, rampSeconds = 0.05) {
    this.targetPa = finiteParameter('Target pressure', targetPa);
    this.rampSeconds = finiteParameter('Ramp duration', rampSeconds, {positive:true});
    this.meta = {
      kind: 'constant-ramped',
      targetPa,
      rampSeconds,
    };
  }
  pressure(t) {
    if (t <= 0) return 0;
    if (t >= this.rampSeconds) return this.targetPa;
    return this.targetPa * (t / this.rampSeconds);
  }
  isSettled(t) { return t >= this.rampSeconds; }
  describe() {
    return `Constant ${(this.targetPa/1000).toFixed(1)} kPa, ramped over ${(this.rampSeconds*1000).toFixed(0)} ms`;
  }
}

// ── ChooiValdivia ───────────────────────────────────────────────
//
// Sigmoidal pressure source. Closed form:
//
//     P(t) = P_max / (1 + exp(-k · (t - t₀)))
//
// where:
//
//   P_max [Pa]    — saturation pressure
//   k     [1/s]   — growth-rate constant (slope at the inflection point
//                   is k · P_max / 4)
//   t₀    [s]     — inflection time, when P = P_max / 2
//
// All parameters are interpreted in simulation seconds. The user is
// expected to choose values appropriate to the experiment they wish to
// reproduce.
//
export class ChooiValdivia {
  constructor(params = {}) {
    this.Pmax = params.Pmax ?? 8000;
    this.k    = params.k    ?? 60;
    this.t0   = params.t0   ?? 0.05;
    finiteParameter('Maximum pressure', this.Pmax);
    finiteParameter('Growth rate', this.k, {min:0});
    finiteParameter('Inflection time', this.t0);
    this.meta = {
      kind: 'chooi-valdivia',
      Pmax: this.Pmax, k: this.k, t0: this.t0,
    };
  }
  pressure(t) {
    if (t <= 0) return 0;
    return this.Pmax / (1.0 + Math.exp(-this.k * (t - this.t0)));
  }
  isSettled(t) {
    if (this.Pmax === 0) return true;
    if (t <= 0) return false;
    if (this.k === 0) return true; // constant Pmax / 2 for positive time
    return Math.abs(this.Pmax - this.pressure(t)) <= .005 * Math.abs(this.Pmax);
  }
  describe() {
    return `Chooi-Valdivia Model: P_max=${(this.Pmax/1000).toFixed(1)} kPa, k=${this.k.toFixed(3)}/s, t₀=${this.t0.toFixed(3)} s`;
  }
}

// ── Fermentation ──────────────────────────────────────────────
//
// Full Chooi–Valdivia fermentation–actuation model.
// Couples logistic yeast growth → cumulative CO₂ → ideal gas law → P(t).
//
// User-facing inputs:
//   yeastConc    [g/L]  — dry yeast concentration
//   sugarConc    [g/L]  — glucose concentration
//   waterVolume  [mL]   — fermentation medium volume
//   temperature  [°C]   — ambient temperature (modulates growth rate)
//   chamberVolmL [mL]   — actuator chamber volume for ideal gas calc
//   leakCoeff    [1/h]  — fractional pressure loss per hour
//
// Internal biological parameters (literature-seeded defaults):
//   r            [1/h]  — growth rate (auto-computed from temperature)
//   K            [cells/mL] — carrying capacity (auto-computed from sugar)
//   alpha        [mg CO₂/cell] — CO₂ released per cell formed. The rate is
//                         alpha · dN/dt, so production stops when growth stops
//                         and no sugar balance limits the total.
//   cellsPerGDry [cells/g] — cells per gram dry yeast
//
// Time mapping:
//   timeScale    [h/s]  — maps simulation seconds to real hours.
//                         Default 50 means 1 sim-second = 50 h of fermentation.
//                         At the solver's typical 0.05 s ramp ≈ 2.5 h real time,
//                         which covers about half of the 12 h CO₂ rise with the
//                         default inoculation. Increase to compress more real time
//                         into fewer solver steps; decrease to zoom into early lag.
//
export class Fermentation {
  constructor(params = {}) {
    // User-facing biological inputs
    this.yeastConc    = params.yeastConc    ?? 5;      // g/L
    this.sugarConc    = params.sugarConc    ?? 40;     // g/L
    this.waterVolume  = params.waterVolume  ?? 10;     // mL
    this.temperature  = params.temperature  ?? 30;     // °C
    this.chamberVolmL = params.chamberVolmL ?? 12.6;   // mL
    this.leakCoeff    = params.leakCoeff    ?? 0.02;   // 1/h

    // Biological constants
    this.alpha        = params.alpha        ?? 2.5e-8; // mg CO₂ / cell / h
    this.cellsPerGDry = params.cellsPerGDry ?? 2e10;   // cells per g dry yeast

    // Time mapping: simulation seconds → real hours
    this.timeScale    = params.timeScale    ?? 50;     // h per sim-second

    for (const name of ['yeastConc','sugarConc','leakCoeff','alpha']) {
      finiteParameter(name, this[name], {min:0});
    }
    for (const name of ['waterVolume','chamberVolmL','cellsPerGDry','timeScale']) {
      finiteParameter(name, this[name], {positive:true});
    }
    finiteParameter('Temperature', this.temperature);
    if (this.temperature <= -273.15) throw new Error('Temperature must exceed absolute zero.');

    // Derived: temperature-dependent growth rate (Gaussian around 32°C optimum)
    this.r = this._growthRate(this.temperature);
    // Derived: sugar-dependent carrying capacity — converted to TOTAL cells
    // in the fermentation volume so that K and N0 share the same unit.
    this.K = this._carryingCap(this.sugarConc) * this.waterVolume;
    // Initial cell count (total cells in the volume)
    this.N0 = (this.yeastConc * this.cellsPerGDry * this.waterVolume) / 1000;

    // Pre-compute the pressure trajectory at high resolution for fast lookup
    this._cache = null;
    this._buildCache();

    this.meta = {
      kind: 'fermentation',
      yeastConc: this.yeastConc,
      sugarConc: this.sugarConc,
      waterVolume: this.waterVolume,
      temperature: this.temperature,
      chamberVolmL: this.chamberVolmL,
      leakCoeff: this.leakCoeff,
      alpha: this.alpha,
      cellsPerGDry: this.cellsPerGDry,
      timeScale: this.timeScale,
    };
  }

  _growthRate(T) {
    if (T < 5 || T > 45) return 0.01;
    const r_opt = 0.4;  // at 32°C
    return r_opt * Math.exp(-Math.pow(T - 32, 2) / 160);
  }

  _carryingCap(sugar) {
    // Returns carrying capacity in cells per mL. The constructor multiplies
    // by waterVolume to convert to total cells so K and N0 share a unit.
    const K_max = 2.5e8;  // cells/mL
    const K_half = 20;    // g/L
    return K_max * sugar / (K_half + sugar);
  }

  _buildCache() {
    // Integrate the ODE numerically over real hours, store P(t_real).
    // We cache enough to cover ~12 h at 0.001 h resolution = 12000 points.
    const MW_CO2 = 44.01;
    const R_GAS  = 0.08206;  // L·atm/(mol·K)
    const ATM_TO_PA = 101325;
    const T_K    = this.temperature + 273.15;
    const V_L    = this.chamberVolmL / 1000;

    const totalHours = 12;
    const nSteps = 12000;
    const dt = totalHours / nSteps;

    const r = this.r, K = this.K, N0 = this.N0, alpha = this.alpha;
    this._moles = new Float64Array(nSteps + 1);
    if (K === 0 || N0 === 0 || alpha === 0) {
      this._cache = new Float64Array(nSteps + 1);
      this._dt = dt;
      this._nSteps = nSteps;
      this._peakPa = 0;
      return;
    }
    const leak = this.leakCoeff;

    // Guard: if N0 >= K the population is already at or past capacity.
    // CO₂ production (proportional to N*(1-N/K)) would be zero or negative.
    // Clamp N0 to 0.99*K so the model stays in a productive regime.
    const N0_safe = Math.min(N0, K * 0.99);

    const cache = new Float64Array(nSteps + 1);
    let cumCO2_mg = 0;
    let cumLoss = 0;

    for (let i = 0; i <= nSteps; i++) {
      const t_h = i * dt;

      // Logistic growth (total cells)
      const expT = Math.exp(-r * t_h);
      const N = K / (1 + ((K - N0_safe) / Math.max(N0_safe, 1)) * expT);

      // Instantaneous CO₂ rate (mg/h). Positive only while N < K.
      const dCdt = Math.max(0, alpha * r * N * (1 - N / K));

      if (i > 0) cumCO2_mg += dCdt * dt;

      // Ideal gas: P = nRT/V
      const mol = (cumCO2_mg / 1000) / MW_CO2;
      this._moles[i] = mol;
      const P_Pa = (mol * R_GAS * T_K / V_L) * ATM_TO_PA;

      // Loss model: proportional to current effective pressure.
      // Uses previous-step effective pressure to avoid circular dependency.
      const P_prev_eff = i > 0 ? cache[i - 1] : 0;
      cumLoss += P_prev_eff * leak * dt;
      cache[i] = Math.max(0, P_Pa - cumLoss);
    }
    this._cache = cache;
    this._dt = dt;
    this._nSteps = nSteps;

    // Safe peak computation (manual loop avoids call-stack limit
    // on Math.max with large typed arrays).
    let peak = 0;
    for (let i = 0; i <= nSteps; i++) {
      if (cache[i] > peak) peak = cache[i];
    }
    this._peakPa = peak;
  }

  // Gross production from the growth calculation, before the fixed-volume
  // pressure conversion or empirical pressure leak.
  producedMoles(simTime) { return this._atTime(this._moles,simTime); }

  pressure(simTime) { return this._atTime(this._cache,simTime); }

  _atTime(values, simTime) {
    // Map simulation seconds to real hours
    const t_h = simTime * this.timeScale;
    if (t_h <= 0) return 0;
    // Lookup in cache
    const idx = t_h / this._dt;
    if (idx >= this._nSteps) return values[this._nSteps];
    const lo = Math.floor(idx);
    const frac = idx - lo;
    return values[lo] * (1 - frac) + values[lo + 1] * frac;
  }

  // The cached model holds its last value after the 12-hour horizon.
  // Do not infer settling from an earlier crossing of that terminal value.
  isSettled(simTime) {
    return this._peakPa === 0 || simTime * this.timeScale >= this._dt * this._nSteps;
  }

  /** Peak pressure in Pa across the full trajectory. */
  peakPa() { return this._peakPa; }

  /** Time in real hours at which peak is reached. */
  peakTimeH() {
    let maxP = 0, maxI = 0;
    for (let i = 0; i <= this._nSteps; i++) {
      if (this._cache[i] > maxP) { maxP = this._cache[i]; maxI = i; }
    }
    return maxI * this._dt;
  }

  describe() {
    const pk = this._peakPa / 1000;
    return `Fermentation: yeast ${this.yeastConc} g/L, sugar ${this.sugarConc} g/L, ${this.temperature}°C → peak ${pk.toFixed(2)} kPa`;
  }
}

// Convenience: construct a source from a serialised meta object (for
// preset save/restore later).
export function pressureSourceFromMeta(meta) {
  switch (meta.kind) {
    case 'constant-ramped':
      return new ConstantRamped(meta.targetPa, meta.rampSeconds);
    case 'chooi-valdivia':
      return new ChooiValdivia(meta);
    case 'fermentation':
      return new Fermentation(meta);
    default:
      throw new Error(`Unknown pressure-source kind: ${meta.kind}`);
  }
}
