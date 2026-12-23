// Presentation only: values retain sample order and are never interpolated or
// smoothed. Use the same acceptance predicate as the exported history.
import {isAcceptedSample} from '../results/results.js';

const isNumber = value => typeof value === 'number' && Number.isFinite(value);

/** Distinguishable labels at the current tick spacing, including tiny responses. */
export function formatTick(value, step = 1) {
  if (!isNumber(value)) return '—';
  const spacing = isNumber(step) && step > 0 ? step : 1;
  if (Math.abs(value) < spacing * 1e-9) return '0';
  const magnitude = Math.abs(value);
  if (magnitude >= 1e5 || magnitude < 1e-3) {
    const decimals = Math.max(0, Math.min(14,
      Math.floor(Math.log10(magnitude)) - Math.floor(Math.log10(spacing)) + 1));
    return value.toExponential(decimals).replace(/(\.\d*?[1-9])0+e/, '$1e')
      .replace(/\.0+e/, 'e').replace('e+', 'e');
  }
  const decimals = Math.max(0, Math.min(14, 1 - Math.floor(Math.log10(spacing))));
  return value.toFixed(decimals).replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

/** Zero-referenced engineering axes with human-readable steps and outer margin. */
export function scaleRange(values, targetTicks = 5, margin = 0.06) {
  const finite = values.filter(isNumber);
  let min = 0, max = 0;
  for (const value of finite) { min = Math.min(min, value); max = Math.max(max, value); }
  if (min === max) max = 1; // A measured zero is a valid point, with a finite scale.
  const span = max - min;
  if (min < 0) min -= span * margin;
  if (max > 0) max += span * margin;
  const intervalCount = Math.max(2, Math.min(6, Math.round(targetTicks) - 1));
  const roughStep = (max - min) / intervalCount;
  const exponent = 10 ** Math.floor(Math.log10(roughStep));
  const fraction = roughStep / exponent;
  const niceFraction = [1, 2, 2.5, 5, 10].find(candidate => candidate >= fraction) ?? 10;
  const step = niceFraction * exponent;
  min = Math.floor(min / step) * step;
  max = Math.ceil(max / step) * step;
  const count = Math.round((max - min) / step);
  const ticks = Array.from({length: count + 1}, (_, index) => {
    const value = min + index * step;
    return Math.abs(value) < step * 1e-9 ? 0 : Number(value.toPrecision(14));
  });
  return {min, max, step, ticks};
}

/** Reject missing measurements instead of drawing them as measured zero. */
export function prepareResponseData(samples = [], mode = 'bending') {
  const points = [];
  samples.forEach((sample, index) => {
    if (!sample || !isNumber(sample.p)) return;
    const raw = mode === 'linear' ? sample.stroke : mode === 'rotation' ? sample.tipAngle : sample.k;
    if (!isNumber(raw)) return;
    const x = sample.p / 1000;
    const y = mode === 'linear' ? raw * 1000 : mode === 'rotation' ? raw * (180 / Math.PI) : raw;
    if (!isNumber(x) || !isNumber(y)) return;
    points.push({x, y, accepted: isAcceptedSample(sample), index, revision:sample.measurementRevision ?? 0});
  });
  return {points, excluded: samples.length - points.length};
}

// The inspector reads the exact points and transforms from the last paint.
// No second set of axes or unfiltered solver samples is used for hit testing.
const inspectors = new WeakMap();
export function observeResponsePlot(canvas, onPaint) {
  inspectors.set(canvas, onPaint);
  return () => inspectors.delete(canvas);
}

/** Draw a responsive, high-DPI chart. The caller redraws when data/theme/size changes. */
export function drawResponseChart(canvas, samples = [], {mode = 'bending', light = false} = {}) {
  const {points, excluded} = prepareResponseData(samples, mode);
  const last = points.at(-1) ?? null;
  const linear = mode === 'linear';
  const yName = linear ? 'Stroke' : mode === 'rotation' ? 'Tip rotation' : 'Curvature';
  const yUnit = linear ? 'mm' : mode === 'rotation' ? '°' : '1/m';
  // Keep round pressure endpoints on ticks, e.g. 0, 2.5, 5, 7.5, 10.
  // The plot already leaves space for the marker and label past the grid.
  const xRange = scaleRange(points.map(point => point.x), canvas?.clientWidth>430 ? 7 : 5, 0);
  const yRange = scaleRange(points.map(point => point.y), 5);
  const description = last
    ? `${yName} against applied pressure. Latest: ${formatTick(last.y, yRange.step / 100)} ${yUnit} at ${formatTick(last.x, xRange.step / 100)} kPa; ${last.accepted ? 'accepted numerical equilibrium' : 'preliminary, not accepted equilibrium'}.${excluded ? ` ${excluded} sample${excluded === 1 ? '' : 's'} omitted because measurements are missing or non-finite.` : ''}`
    : samples.length ? `No finite ${yName.toLowerCase()} measurements to display.`
      : 'No response samples yet. Run the solver to record a response.';
  const result = {count: points.length, excluded, last, description, drawn: false};
  if (!canvas) return result;
  const inspector = inspectors.get(canvas);
  if (!inspector) canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', description);

  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!(width > 0 && height > 0)) { inspector?.(null); return result; } // Hidden result drawer.
  const ctx = canvas.getContext('2d');
  if (!ctx) return result;
  const dpr = Math.max(1, Math.min(3, globalThis.devicePixelRatio || 1));
  const pixelWidth = Math.round(width * dpr), pixelHeight = Math.round(height * dpr);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const colors = light
    ? {background:'#ffffff', text:'#495b74', axis:'#aebcd1', grid:'#e4e9f1', transient:'#4b67e0', accepted:'#087a62'}
    : {background:'#111a27', text:'#b6c1d5', axis:'#566987', grid:'#273449', transient:'#94abff', accepted:'#56d8b2'};
  ctx.fillStyle = colors.background;
  ctx.fillRect(0, 0, width, height);
  ctx.font = '11px system-ui, sans-serif';
  ctx.fillStyle = colors.text;
  ctx.textBaseline = 'middle';

  if (!points.length) {
    inspector?.(null);
    ctx.textAlign = 'center';
    ctx.strokeStyle = colors.axis;
    ctx.beginPath();
    const cx=width/2, cy=height/2-30;
    ctx.moveTo(cx-12,cy-10); ctx.lineTo(cx-12,cy+9);ctx.lineTo(cx+12,cy+9);
    for (let i=-6;i<=10;i+=5) { ctx.moveTo(cx+i,cy+6);ctx.lineTo(cx+i,cy+3); }
    ctx.stroke();
    ctx.font = '600 12px system-ui, sans-serif';
    ctx.fillText(samples.length ? 'Measurement unavailable' : 'No samples yet', cx, height/2+3, width-16);
    ctx.font = '11px system-ui, sans-serif';
    ctx.fillText(samples.length ? 'Check the measurement points.' : 'Run to plot the pressure response.', cx, height/2+22, width-16);
    return {...result, drawn:true};
  }

  const yLabels = yRange.ticks.map(value => formatTick(value, yRange.step));
  const xLabels = xRange.ticks.map(value => formatTick(value, xRange.step));
  const yLabelWidth = Math.max(...yLabels.map(text => ctx.measureText(text).width));
  const rightLabelWidth = ctx.measureText(xLabels.at(-1)).width / 2;
  const left = Math.ceil(Math.max(34, yLabelWidth + 13, ctx.measureText(xLabels[0]).width / 2 + 6));
  const right = Math.ceil(Math.max(14, rightLabelWidth + 4));
  const top = 34, bottom = 48;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  if (plotWidth < 32 || plotHeight < 30) { inspector?.(null); return result; }
  const xPixel = value => left + (value - xRange.min) / (xRange.max - xRange.min) * plotWidth;
  const yPixel = value => top + plotHeight - (value - yRange.min) / (yRange.max - yRange.min) * plotHeight;

  // Horizontal quantity title gives the plot more room than a rotated long label.
  ctx.textAlign = 'left';
  ctx.font = '600 11px system-ui, sans-serif';
  ctx.fillText(`${yName} (${yUnit})`, left, 14, plotWidth);
  ctx.font = '11px system-ui, sans-serif';
  ctx.lineWidth = 1;
  yRange.ticks.forEach((value, index) => {
    const y = yPixel(value);
    ctx.strokeStyle = value === 0 ? colors.axis : colors.grid;
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(width - right, y); ctx.stroke();
    ctx.fillStyle = colors.text;
    ctx.textAlign = 'right';
    ctx.fillText(yLabels[index], left - 8, y);
  });
  const minLabelGap = Math.max(...xLabels.map(text => ctx.measureText(text).width)) + 12;
  const tickStride = Math.max(1, Math.ceil(minLabelGap / (plotWidth / (xRange.ticks.length - 1))));
  xRange.ticks.forEach((value, index) => {
    const x = xPixel(value);
    ctx.strokeStyle = value === 0 ? colors.axis : colors.grid;
    ctx.beginPath(); ctx.moveTo(x, top); ctx.lineTo(x, top + plotHeight); ctx.stroke();
    // Always show endpoints. Skip neighboring ticks if labels would overlap.
    const isEndpoint = index === 0 || index === xRange.ticks.length - 1;
    const lastGap = xRange.ticks.length - 1 - index;
    if (!isEndpoint && (index % tickStride !== 0 || lastGap < tickStride)) return;
    ctx.fillStyle = colors.text;
    ctx.textAlign = 'center';
    ctx.fillText(xLabels[index], x, top + plotHeight + 15);
  });
  ctx.textAlign = 'center';
  ctx.fillText('Applied pressure (kPa)', left + plotWidth / 2, height - 13, plotWidth);

  // Consecutive recorded values are joined by straight segments; invalid gaps
  // are never bridged. Lines connect observations in acquisition order.
  ctx.save();
  ctx.beginPath(); ctx.rect(left - 5, top - 5, plotWidth + 10, plotHeight + 10); ctx.clip();
  // Display dashed loading segments and solid connectors only between
  // adjacent accepted records. Each segment keeps the recorded ordering.
  ctx.lineWidth = 1.65;
  for(const accepted of [false,true]) {
    ctx.strokeStyle=accepted?colors.accepted:colors.transient;
    ctx.setLineDash(accepted?[]:[4,3]);
    ctx.beginPath();
    for(let i=1;i<points.length;i++) {
      const a=points[i-1], b=points[i];
      if(a.index+1!==b.index || a.revision!==b.revision || (a.accepted&&b.accepted)!==accepted) continue;
      ctx.moveTo(xPixel(a.x),yPixel(a.y));ctx.lineTo(xPixel(b.x),yPixel(b.y));
    }
    ctx.stroke();
  }
  ctx.setLineDash([]);
  // Draw accepted markers last so a transient sample cannot obscure one.
  for (const accepted of [false, true]) {
    for (const point of points) {
      if (point.accepted !== accepted) continue;
      const x = xPixel(point.x), y = yPixel(point.y);
      ctx.fillStyle = accepted ? colors.accepted : colors.transient;
      ctx.strokeStyle = colors.background;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      if (accepted) ctx.rect(x - 4, y - 4, 8, 8);
      else ctx.arc(x, y, points.length === 1 || point === last ? 3.5 : 2.25, 0, Math.PI * 2);
      ctx.fill(); ctx.stroke();
    }
  }
  ctx.restore();
  inspector?.({points, xPixel, yPixel, left, top, plotHeight, plotWidth, yName, yUnit});
  return {...result, drawn:true};
}
