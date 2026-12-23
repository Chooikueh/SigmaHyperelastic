import {APP_VERSION} from '../app-info.js';

const runtime = globalThis.chrome?.runtime;
document.getElementById('version').textContent = 'v' + (runtime?.getManifest?.().version || APP_VERSION);
const launch = document.getElementById('launch');
const label = document.getElementById('launch-label');
const error = document.getElementById('error');

// On a hosted preview the relative link works without extension APIs.
if (runtime?.id && chrome.tabs?.create) {
  launch.addEventListener('click', async event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (launch.hasAttribute('aria-disabled')) return;
    launch.setAttribute('aria-disabled', 'true');
    label.textContent = 'Opening…';
    error.hidden = true;
    try {
      await chrome.tabs.create({url: runtime.getURL('editor.html')});
      window.close();
    } catch {
      error.textContent = 'Chrome could not open a new tab. Retry or reload the extension.';
      error.hidden = false;
    } finally {
      label.textContent = error.hidden ? 'Open workbench' : 'Try again';
      launch.removeAttribute('aria-disabled');
    }
  });
}

// Subdivide the Bézier outlines of the decorative strip in its own SVG space.
function stripCurve([a,b,c,d],t) {
  const r=1-t;
  return a*r*r*r+3*b*t*r*r+3*c*r*t*t+d*t*t*t;
}
const paths = [], rows=[[],[]];
for (let i=0;i<=18;i++) {
  const t=i/18;
  const upper=[stripCurve([63,145,210,287],t),stripCurve([49,56,48,5],t)];
  const middle=[stripCurve([48,138,198,272],t),stripCurve([61,69,67,16],t)];
  const lower=[stripCurve([48,141,211,292],t),stripCurve([94,102,99,42],t)];
  if(i>0 && i<18) paths.push('M'+upper+'L'+middle+'L'+lower);
  for (let j=1;j<3;j++) {
    const point=middle.map((value,k)=>value+(lower[k]-value)*j/3);
    rows[j-1].push(point);
  }
}
for(const row of rows) paths.push('M'+row.join('L'));
const meshPath=document.createElementNS('http://www.w3.org/2000/svg','path');
meshPath.setAttribute('d',paths.join(''));
document.getElementById('strip-grid').append(meshPath);
