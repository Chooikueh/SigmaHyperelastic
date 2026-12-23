// Local, read-only reference. Each topic is searchable without opening a model.
import {APP_VERSION} from '../app-info.js';

const topics = [
  ['First simulation','M5 4 20 12 5 20Z',`
    <p>Choose a test in the preview and select <b>Start guided study</b>. Both examples use the test STL files with Yeoh Y2 material models. The editor runs without gravity. The preview shows stored results from finer grids with gravity on.</p>
    <p><b>Linear actuator test</b> · The guide applies 1–4 kPa at grid 50 and reports axial stroke. The six saved runs in Figure 7 use grid 80. Lift is the change in median projected height over the central 10 mm of the cap from the gravity-settled state.</p>
    <p><b>Bending actuator test</b> · The guide applies the first peak pressure of 7.651 kPa at grid 80 and reports tip rotation. The three saved runs in Figure 8 use grid 120 and track added turn along the backing from the gravity-settled shape. The 2 mm Mold Star 30 layer sits flush inside the base.</p>
    <p>Under <b>Examples</b>, the download arrow exports the selected STL files, material settings, measurements and a guide. The separate 8 kPa design comparison in Figure 4 uses imported Dragon Skin 30 bellows with the Roels Ogden fit.</p>
    <p><b>For your own STL parts</b></p>
    <ol>
      <li><b>Check geometry and materials</b><br>Use <b>Blank workspace</b> to set units before import. Check dimensions, shared coordinates and each part’s material.</li>
      <li><b>Build the mesh</b><br>Inspect walls and cavities. Repeat at a finer resolution to check the response.</li>
      <li><b>Set the pressure</b><br>Seal inlets to identify cavities. Positive cavity pressure inflates the part. Positive exterior pressure compresses it.</li>
      <li><b>Choose supports</b><br>Select the fixed face, measurement axis and free, loaded or blocked output.</li>
      <li><b>Run the study</b><br>Review warnings and select <b>Run</b>. Check convergence and shape. Save the run for comparison.</li>
    </ol>
    <aside>Have a prepared tetrahedral mesh? Choose <b>Open case</b> and select its JSON file. A case declares "schema": "sigma-case/1" and lists nodes, tets, materials, fixedNodes, cavities and pressureLoads. The setup.json in a downloaded test is a settings record, not a case. Review supports and loads before running.</aside>
  `],
  ['View and section','M12 2 3 7v10l9 5 9-5V7ZM3 7l9 5 9-5M12 12v10',`
    <p>Drag to orbit, scroll to zoom and right-drag to pan. Select <b>Fit</b> to bring the whole actuator back into frame.</p>
    <dl>
      <dt>Orientation</dt><dd>Choose a standard view to align the camera. On larger screens, select a positive or negative axis in the XYZ control to look along it.</dd>
      <dt>Mesh edges and reference</dt><dd>Show the grid on the current surface or compare the deformed boundaries with the original shape. H8 outlines follow the cube edges. T4 outlines include face diagonals.</dd>
      <dt>Color field</dt><dd>Choose nodal von Mises stress in kPa, displacement magnitude in mm or a signed X, Y or Z displacement. Read the legend on each frame. Its limits adjust with the data.</dd>
      <dt>Section</dt><dd>Choose the axis normal to the cut. Drag the slider to move the plane or choose <b>Flip</b> to keep the opposite side. Only the visible surfaces change. The cut does not compute a new stress field in the interior.</dd>
    </dl>
    <aside>Turn off <b>Section</b> to edit measurement probes.</aside>
  `],
  ['Pressure and mesh','M3 5h18v14H3ZM3 12h18M9 5v14M15 5v14M3 5l6 7-6 7M15 5l6 7-6 7',`
    <dl>
      <dt>H8 and T4 elements</dt><dd>H8 uses one hexahedron per voxel with the element-mean volume ratio in the bulk term (mean dilatation). T4 divides each voxel into six linear tetrahedra. Near incompressibility can make T4 appear stiffer. Check predicted stroke or bending across resolutions and element types.</dd>
      <dt>Mesh warnings</dt><dd>Inspect open boundaries and thin walls. A pinched cavity may share nodes with the outer surface. Refine the grid or repair the geometry, then rebuild and verify the pressure surfaces.</dd>
      <dt>Constant pressure and sweeps</dt><dd>Ramp steps apply constant loads gradually. A sweep divides the final target into equal nonzero fractions. Four points at 4 kPa give 1, 2, 3 and 4 kPa. A zero-load reference requires a separate run.</dd>
      <dt>Pressure sources and gas circuits</dt><dd>A prescribed source uses the numerical clock. A gas circuit calculates gauge pressure from the current gas inventory and volume. The isothermal calculation includes headspace and liquid volume. Connected cavities share pressure instantaneously. Apply or discard gas edits before starting.</dd>
      <dt>Contact and F-bar</dt><dd>These options are experimental. Contact checks interactions between separate bodies and holds their surfaces about 0.6 voxel apart. Friction and contact within one body require separate treatment.</dd>
    </dl>
  `],
  ['Convergence','M3 4v16h18M5 7l4 9 3-5 4 4h5',`
    <p>Open <b>Convergence</b> to check the current shape. Reaching the target pressure alone does not establish equilibrium.</p>
    <dl>
      <dt>Static equilibrium</dt><dd>During continuation, the solver can temporarily reduce bulk stiffness. Wait for the final force check at full stiffness. A static point can be accepted at step zero because the explicit clock has not advanced. If the bulk-stiffness ramp fails at full load, the solver restarts from rest with a tenfold higher starting cap, at most three times.</dd>
      <dt>Dynamic relaxation</dt><dd>After the loads settle, force imbalance, motion and kinetic energy must meet the numerical tolerances for the required consecutive checks. The solver also checks the elements and confirms force balance.</dd>
      <dt>Numerical time</dt><dd>Mass scaling changes inertia and the stable timestep. Damping removes numerical motion. Both affect the relaxation path. Steps per animation frame controls how much work runs between display updates. These settings do not calibrate physical actuation time.</dd>
      <dt>Preliminary or stopped</dt><dd>A paused or step-limited shape may still be settling. Resume a paused run to continue. After a failure, review the messages, mesh and loading, then reset before retrying.</dd>
    </dl>
    <aside>Numerical acceptance applies to this model. Confirm predictions against physical measurements under the same loading and supports.</aside>
  `],
  ['Measurement probes','M4 15a9 9 0 0116 0M2 15h4v4H2ZM18 15h4v4h-4ZM10 4h4v4h-4Z',`
    <p>Drag a probe label or choose the point in Results and select a visible surface. The probe snaps to the nearest node on the triangle you select. Editing pauses a run.</p>
    <dl>
      <dt>Curvature · A, B and C</dt><dd>Three material nodes define a circle. Move the points to follow the part of the actuator you want to measure. Space the points apart and keep the same anchors when comparing runs.</dd>
      <dt>Maximum displacement · Umax</dt><dd>The solver finds the largest displacement across all nodes. Moving the label creates a custom U point. The global maximum is still recorded. Choose <b>Follow Umax</b> to restore automatic tracking.</dd>
      <dt>Distance</dt><dd>Choose two nodes to measure their separation and its change from the reference shape.</dd>
      <dt>Coordinates and method</dt><dd>Inspect the zero-based node IDs and their reference and current positions. Exports retain these definitions.</dd>
    </dl>
    <aside>Each edit starts a new measurement revision. Earlier samples stay unchanged. Anchors follow material nodes during deformation and reset when you remesh.</aside>
  `],
  ['Quantities and units','M3 15 15 3l6 6L9 21ZM6 12l3 3M9 9l2 2M12 6l3 3',`
    <dl>
      <dt>Pressure · kPa</dt><dd>Applied pressure acts on the mesh. The target is the requested final level. With several loaded surfaces, the summary shows the signed value with the largest magnitude. Check each surface for the full loading state.</dd>
      <dt>Axial stroke · mm</dt><dd>Change in area-weighted separation of the output and base faces along the original measurement axis. Positive means extension and negative means contraction.</dd>
      <dt>Lateral tip travel · mm</dt><dd>Magnitude of the relative output movement perpendicular to that axis.</dd>
      <dt>Tip rotation · degrees</dt><dd>Unsigned change in the output-face normal from 0° to 180°.</dd>
      <dt>Curvature κ · 1/m and radius R · mm</dt><dd>A circle through three probe nodes gives an unsigned curvature estimate. The radius is its reciprocal after unit conversion. A straight measurement has zero curvature and infinite radius. This fit describes the selected span only.</dd>
      <dt>Maximum displacement · mm</dt><dd>The largest magnitude of nodal displacement anywhere on the mesh. This can differ from axial stroke at the output.</dd>
      <dt>Blocked force · N</dt><dd>The force the actuator exerts on the restraint along the chosen direction, opposite the support reaction. Blocking one coordinate leaves the others free.</dd>
      <dt>Von Mises stress · kPa</dt><dd>The color map shows nodal values. The reported mean averages element values. Predicting failure requires material evidence and a separate failure model.</dd>
      <dt>Volume ratio J = det F</dt><dd>Local volume relative to the reference configuration. J = 1 means unchanged volume. A nonpositive J indicates an invalid or inverted element.</dd>
    </dl>
  `],
  ['Plots and comparison','M3 4v16h18M5 15l4-4 4 1 7-7M5 7l4 1 4 7 7-3',`
    <p>Above the plot choose <b>Tip rotation</b>, <b>Curvature</b> (a circle through probes A, B and C) or <b>Stroke</b> (signed axial stroke). The horizontal axis is gauge pressure in kPa.</p>
    <ol>
      <li><b>Check acceptance</b><br>Use the marked equilibrium points for a settled pressure response. The latest-at-each-pressure option filters the displayed trajectory while preserving the underlying acceptance flags.</li>
      <li><b>Save a reference</b><br>Give the run a short name that identifies its geometry, material or grid. Select <b>Save run</b> before changing the setup.</li>
      <li><b>Change one setting</b><br>Run the model again and save the second response. Open <b>Compare runs</b> and choose which curves to display.</li>
      <li><b>Check the comparison</b><br>Compare matching loads, axes, probe definitions and units. Check the element formulation and mesh before attributing a difference to material behavior.</li>
    </ol>
    <aside>Saved runs stay in this browser profile. Export important records before changing installation or clearing local data.</aside>
  `],
  ['Save and export','M4 14v6h16v-6M12 3v12M7 10l5 5 5-5',`
    <dl>
      <dt>Save case</dt><dd>Save an imported conforming T4 setup in JSON for replay. Export research data separately to retain the deformed state.</dd>
      <dt>Save run</dt><dd>Keep samples and setup metadata in the browser for comparison. Keep the original geometry separately. A comparison record cannot restart a simulation.</dd>
      <dt>Export CSV</dt><dd>Export retained measurements, units, point status and setup context. Blank measurements are unavailable. The solver can reduce the stored trajectory during long runs.</dd>
      <dt>Export research data</dt><dd>The ZIP includes the current mesh and setup, supports, loads, probe definitions, coordinates, displacements, element stresses and J, plus trajectory and accepted-point CSVs. Element diagnostics come from the last force assembly and can precede the current coordinates during settling or failure.</dd>
      <dt>Record whole-mesh history</dt><dd>Start recording before the run to capture nodal positions and velocities at selected intervals. Named node sets support rotation measurements on saved frames.</dd>
      <dt>Export deformed STL</dt><dd>Save the current boundary shape in millimeters. Materials, stresses, pressures and supports are absent from STL. Check acceptance before using a shape.</dd>
      <dt>Replay, figure and interactive report</dt><dd>After an accepted equilibrium, <b>Replay</b> steps through the stored equilibria at true scale. <b>Export figure PNG</b> saves the current field with a legend and scale bar. <b>Export interactive HTML</b> saves a standalone viewer with the 3D states and measurements.</dd>
      <dt>Clear and reset</dt><dd>Clearing the plot removes its trajectory. Resetting deformation restores the initial configuration. Clearing the workspace removes the assembly. Manage saved runs separately in Compare.</dd>
    </dl>
    <aside>Reloading or closing the tab discards unsaved work. Export your records first.</aside>
  `],
  ['Keyboard shortcuts','M2 5h20v14H2ZM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',`
    <dl>
      <dt><kbd>Ctrl</kbd> + <kbd>K</kbd> or <kbd>⌘</kbd> + <kbd>K</kbd></dt><dd>Open the command palette. Type the action you need, move with the arrow keys and press Enter to choose it.</dd>
      <dt><kbd>F</kbd></dt><dd>Fit the assembly to the 3D view.</dd>
      <dt><kbd>Space</kbd></dt><dd>Run or pause with the 3D view focused.</dd>
      <dt><kbd>Esc</kbd></dt><dd>Close this guide or dismiss an open command palette.</dd>
      <dt><kbd>Tab</kbd> and <kbd>Shift</kbd> + <kbd>Tab</kbd></dt><dd>Move forward and back between controls.</dd>
    </dl>
  `],
  ['Materials and limits','M4 6h16v14H4ZM3 3h18v4H3ZM9 11h6',`
    <dl>
      <dt>Compare materials</dt><dd>Choose <b>Compare</b> beside a part’s material. Compare initial shear and Young’s moduli, density and bulk modulus, then apply a grade to that part. Changing a material resets the current solution. <b>Edit a copy</b> keeps the original fit and creates a separate custom material. Use the signed input coefficients in Pa and choose the convention used in your source.</dd>
      <dt>Experimental Yeoh presets</dt><dd>Choose a material separately for each part. Y1 uses the published Martínez-Sánchez coefficients. Y2 approximates the Roels curves at the same initial shear modulus. Y3 uses the Tang et al. tensile fit for white Ecoflex 00-30. Every Yeoh preset keeps the bulk penalty and density of the Roels preset for the same grade. Compare a fresh unloaded state for each law. A failed solve supplies no displacement estimate. Custom material entry remains Ogden only.</dd>
      <dt>Roels materials</dt><dd>New parts use two-term Ogden fits from Roels et al., Table 2, DOI 10.1002/aisy.202500699. The eight grades cover Ecoflex 00-20, 00-30 and 00-50, Dragon Skin 20 and 30, Mold Max 14NV, Mold Star 30 and Filaflex 60A. The listed parameters use the Abaqus convention. Sigma converts them once and sets the bulk penalty to 100 times the initial shear modulus.</dd>
      <dt>Cell stacking</dt><dd>Stacking repeats a unit-cell transform geometrically. It does not solve the assembled actuator for equilibrium, contact or changing boundary conditions.</dd>
      <dt>Physical validation</dt><dd>Agreement depends on material calibration, geometry, supports and mesh resolution. The current model does not establish rate dependence, material damage or fatigue life.</dd>
    </dl>
  `]
];

// Keep stable topic IDs for deep links and for the compact native picker.
const sections = [
  {name:'Set up',ids:[0,1,2]},
  {name:'Check results',ids:[3,4,5,6]},
  {name:'Reference',ids:[7,8,9]}
];
const icon=path=>`<svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"><path d="${path}"/></svg>`;
const content=`
  <header class="help-heading">
    <div><h2 id="sigma-help-title">Workbench guide</h2><span>Sigma v${APP_VERSION}</span></div>
    <button id="sigma-help-close" type="button" aria-label="Close help" title="Close help (Esc)">${icon('M6 6l12 12M6 18 18 6')}</button>
  </header>
  <div class="help-layout">
    <nav aria-label="Guide topics">
      <label>${icon('M17 17l4 4M4 11a7 7 0 1014 0 7 7 0 10-14 0')}<input id="guide-search" type="search" placeholder="Search guide" aria-label="Search guide" autocomplete="off"></label>
      <div class="help-topics">${sections.map(({name,ids})=>`
        <div role="group" aria-label="${name}">
          <h3>${name}</h3>
          ${ids.map(i=>`<button type="button" data-topic="${i}">${icon(topics[i][1])}${topics[i][0]}</button>`).join('')}
        </div>`).join('')}</div>
      <select aria-label="Choose a guide topic"></select>
    </nav>
    <article tabindex="0" aria-label="Current guide topic"></article>
  </div>`;

export function installHelp(doc = document) {
  const trigger = doc.getElementById('btn-help');
  if (!trigger || trigger.dataset.installed) return;
  trigger.dataset.installed = 'true';
  const dialog=doc.createElement('dialog');
  dialog.id='sigma-help';
  dialog.className='help-dialog';
  dialog.setAttribute('aria-labelledby','sigma-help-title');
  dialog.innerHTML=content;
  doc.body.append(dialog);
  const find=selector=>dialog.querySelector(selector);
  const search=find('#guide-search'), select=find('select'), article=find('article');
  const buttons=[...dialog.querySelectorAll('[data-topic]')];
  const groups=[...dialog.querySelectorAll('.help-topics [role=group]')];
  const index=topics.map(([title,,body])=>(title+' '+body.replace(/<[^>]*>/g,' ')).toLowerCase());
  function render(id) {
    buttons.forEach((button,i)=>button.setAttribute('aria-current',String(i===id)));
    select.value=String(id);
    if (id===-1) article.innerHTML='<h3 role="status">No matching topics</h3><p>Try a shorter term such as mesh, pressure or stroke.</p>';
    else {
      const [title,,body]=topics[id];
      article.innerHTML=`<h3 role="status">${title}</h3>${body}`;
    }
    // Walk text nodes so a search term never becomes markup or a pattern.
    const terms=search.value.trim().toLowerCase().split(/\s+/).filter(t=>t.length>1);
    const walker=doc.createTreeWalker(article,4);
    const hits=[];
    if(terms.length) while(walker.nextNode()) {
      const node=walker.currentNode;
      const text=node.data.toLowerCase();
      let offset=0;
      const parts=[];
      while(offset<text.length) {
        let at=-1, size=0;
        for(const term of terms) {
          const i=text.indexOf(term,offset);
          if(i>=0 && (at<0 || i<at || (i===at && term.length>size))) {
            at=i;size=term.length;
          }
        }
        if(at===-1)break;
        const mark=doc.createElement('mark');
        mark.textContent=node.data.slice(at,at+size);
        parts.push(node.data.slice(offset,at),mark);
        offset=at+size;
      }
      if(parts.length)hits.push([node,...parts,node.data.slice(offset)]);
    }
    for(const [node,...parts] of hits)node.replaceWith(...parts);
    article.scrollTop=0;
    const first=article.querySelector('mark');
    if(first && first.getBoundingClientRect().bottom>article.getBoundingClientRect().bottom-15) {
      article.scrollTop=first.getBoundingClientRect().top-article.getBoundingClientRect().top-36;
    }
  }
  function filter() {
    const terms=search.value.trim().toLowerCase().split(/\s+/);
    select.replaceChildren();
    const matches=[];
    sections.forEach(({name,ids},section)=>{
      const group=doc.createElement('optgroup');
      group.label=name;
      for(const i of ids) {
        const match=terms.every(term=>index[i].includes(term));
        buttons[i].hidden=!match;
        if(!match)continue;
        matches.push(i);
        const option=doc.createElement('option');
        option.value=i;option.textContent=topics[i][0];group.append(option);
      }
      groups[section].hidden=!group.childElementCount;
      if(group.childElementCount)select.append(group);
    });
    select.disabled=!matches.length;
    const inTitle=matches.find(i=>terms.every(term=>topics[i][0].toLowerCase().includes(term)));
    render(inTitle??matches[0]??-1);
  }
  search.addEventListener('input',filter);
  buttons.forEach((button,i)=>button.addEventListener('click',()=>render(i)));
  select.addEventListener('change',()=>render(+select.value));
  const menu=doc.getElementById('more-actions');
  let returnFocus;
  trigger.addEventListener('click',()=>{
    const source=doc.activeElement;
    returnFocus=source?.id==='launch-help'||source?.id==='command-trigger'
      ? source : menu?.querySelector('summary')||trigger;
    if(menu) menu.open=false;
    search.value='';filter();
    dialog.showModal();
    find('#sigma-help-close').focus({preventScroll:true});
    find('.help-topics').scrollTop=0;
  });
  find('#sigma-help-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('keydown',event=>{
    event.stopPropagation();
    if(event.key==='Escape'){event.preventDefault();dialog.close();}
    if(event.key==='Enter'&&event.target===search){event.preventDefault();article.focus();}
  });
  dialog.addEventListener('click',event=>{
    if(event.target!==dialog)return;
    const box=dialog.getBoundingClientRect();
    if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)dialog.close();
  });
  dialog.addEventListener('close',()=>returnFocus?.focus({preventScroll:true}));
  return dialog;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => installHelp(), {once:true});
  else installHelp();
}
