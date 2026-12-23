// Default Ogden fits come from Roels et al., Table 2.
// Source moduli are specified below in Pa. The solver converts them once.

function roels(name, density, mu1, a1, mu2, a2, product) {
  const filaflex = product === null;
  const bulk = 100 * (mu1 + mu2);
  return {
    name, density,
    densitySource:filaflex
      ? 'Recreus Filaflex 60A PRO technical data sheet (2021), DIN EN ISO 1183-1-A, 1.07 g/cm³. Use the measured printed density for a porous part.'
      : 'Smooth-On product specific gravity. https://www.smooth-on.com/products/'+product+'/',
    source:'Roels, Costa Cornellà and Brancart (2026), Advanced Intelligent Systems 8, Table 2. DOI:10.1002/aisy.202500699.',
    testConditions:'Uniaxial tension and compression. The authors used Abaqus to fit a second-order Ogden law.',
    specimenPreparation:'Dogbone tensile coupons. Room temperature, 20–25 °C.',
    sourceParameters:{model:'Ogden (two terms)', convention:'abaqus', mu:[mu1/1e6,mu2/1e6], muUnits:'MPa', alpha:[a1,a2], D:[0,0], table:'2', loading:'uniaxial tension and compression'},
    modelNotes:'The source gives D₁ = D₂ = 0. Sigma approximates incompressibility with a finite bulk penalty of '+Number((bulk/1e6).toPrecision(9))+' MPa. Sigma converts each signed term once using 2μ/α.',
    validity:'The parameters describe the published specimens. Check transfer to your batch and strain range. Verify local stability before relying on highly deformed states.'+(filaflex?' The elastic fit cannot reproduce yielding or a printed part’s anisotropy.':''),
    convention:'abaqus', terms:[{mu:mu1,alpha:a1},{mu:mu2,alpha:a2}], bulk,
    bulkAssumption:'Sigma uses K = 100 G₀ in K (ln J)² / 2. This numerical penalty approximates incompressibility.',
    calibrationStatus:'Peer-reviewed constitutive fit for the cited specimens'
  };
}

export const ACTIVE_PRESETS = {
  ecoflex_00_20_roels2026:roels('Ecoflex 00-20',1070,11000,3.295,23000,2.011,'ecoflex-00-20'),
  ecoflex_00_30_roels2026:roels('Ecoflex 00-30',1070,18000,1,25000,2.477,'ecoflex-00-30'),
  ecoflex_00_50_roels2026:roels('Ecoflex 00-50',1070,36000,2.647,26000,-4.137,'ecoflex-00-50'),
  dragon_skin_20_roels2026:roels('Dragon Skin 20',1080,2222000,1.796,-2110000,1.594,'dragon-skin-20'),
  dragon_skin_30_roels2026:roels('Dragon Skin 30',1080,9131000,1.524,-8938000,1.426,'dragon-skin-30'),
  mold_max_14nv_roels2026:roels('Mold Max 14NV',1120,550000,2.855,-471000,2.468,'mold-max-14nv'),
  mold_star_30_roels2026:roels('Mold Star 30',1120,11990000,1.920,-11720000,1.586,'mold-star-30'),
  filaflex_60a_roels2026:roels('Filaflex 60A',1070,45.2,11.25,2796000,0.617,null)
};

export const CURRENT_MATERIAL_KEYS = Object.freeze(Object.fromEntries(
  Object.keys(ACTIVE_PRESETS).map(key => [key.replace(/_roels2026$/, ''),key])
));

// Imports default to Ogden. The actuator tests use Y2 with density and
// bulk modulus taken from the corresponding Roels grade.
function yeoh(grade, series, coefficients, rmsPa) {
  const ref = ACTIVE_PRESETS[CURRENT_MATERIAL_KEYS[grade]];
  const base = {
    name:ref.name+' · Yeoh '+series, model:'yeoh', energyModel:'yeoh-isochoric',
    coefficients, bulk:ref.bulk, density:ref.density, densitySource:ref.densitySource,
    bulkAssumption:'K (ln J)² / 2 uses the same bulk modulus as the corresponding Roels preset.'
  };
  const params = {model:'Yeoh', series, coefficients:[...coefficients], units:'Pa'};
  if (series === 'Y1') return {
    ...base,
    source:'Martínez-Sánchez et al. (2023), Machines 11, 779, Table 1. DOI 10.3390/machines11080779.',
    sourceParameters:{...params, table:'1', doi:'10.3390/machines11080779'},
    calibrationStatus:'Y1 uses the published deviatoric coefficients only.',
    testConditions:'The authors characterized the elastomers in uniaxial tension, compression and pure shear.',
    modelNotes:'Sigma replaces the published volumetric terms with its own bulk penalty.',
    validity:'Negative C₃₀ can cause loss of stiffness at large strain. Check the working range before use.',
    notice:'Y1 uses Martínez-Sánchez et al. coefficients with Sigma’s bulk penalty. Avoid high-strain extrapolation.'
  };
  if (series === 'Y2') return {
    ...base,
    source:'Sigma approximation of Roels et al. (2026), Table 2, Ogden response. DOI 10.1002/aisy.202500699.',
    sourceParameters:{...params, doi:'10.1002/aisy.202500699', target:CURRENT_MATERIAL_KEYS[grade], rmsPa, stretchRange:[0.75,2.5], samples:176},
    calibrationStatus:'Y2 matches the initial shear modulus of the Roels Ogden fit. It uses simulated stresses only.',
    modelNotes:'C₁₀ = G₀/2. C₂₀ and C₃₀ minimize the squared difference in incompressible uniaxial nominal stress at 176 equally spaced stretches from 0.75 to 2.50, with C₃₀ ≥ 0. RMS difference '+(rmsPa/1000).toPrecision(3)+' kPa.',
    validity:'Matching initial stiffness does not ensure agreement at finite strain or under multiaxial loading.',
    notice:'Y2 matches Roels’ initial shear modulus. The RMS stress difference from the Ogden curve is '+(rmsPa/1000).toPrecision(3)+' kPa over λ = 0.75–2.50.'
  };
  if (series === 'Y3' && grade === 'ecoflex_00_30') return {
    ...base,
    source:'Tang et al. (2023), Nature Communications, Methods and Supplementary Fig. 4a. DOI 10.1038/s41467-023-42214-5.',
    sourceParameters:{...params, doi:'10.1038/s41467-023-42214-5', loading:'uniaxial tension', crossheadSpeedMmMin:50},
    calibrationStatus:'Y3 uses the published fit for white Ecoflex 00-30.',
    testConditions:'Uniaxial tension, ASTM D638 Type IV, crosshead speed 50 mm/min.',
    specimenPreparation:'The authors mixed equal parts A and B with a small amount of white paste.',
    modelNotes:'Sigma approximates incompressibility with a finite bulk penalty and uses the base grade’s density.',
    validity:'Check transfer to your formulation, loading and strain range.',
    notice:'Y3 uses Tang et al.’s tensile fit for white Ecoflex 00-30. Added white paste may affect transfer to other batches.'
  };
  throw new Error('Unknown experimental Yeoh preset.');
}

export const YEOH_PRESETS = {
  ecoflex_00_30_yeoh_y1:yeoh('ecoflex_00_30','Y1',[10200,6.69,-0.000845]),
  mold_star_30_yeoh_y1:yeoh('mold_star_30','Y1',[62000,248,-0.674]),
  ecoflex_00_30_yeoh_y2:yeoh('ecoflex_00_30','Y2',[21500,-72.80618670635745,21.161945545544977],169.59075212681455),
  mold_star_30_yeoh_y2:yeoh('mold_star_30','Y2',[135000,119499.26171842402,0],284163.3847096598),
  ecoflex_00_30_yeoh_y3:yeoh('ecoflex_00_30','Y3',[12200,-1800,500])
};

export const CASE_PRESETS = Object.freeze({...ACTIVE_PRESETS,...YEOH_PRESETS});

export function materialName(key, custom={}) {
  return (ACTIVE_PRESETS[key] || YEOH_PRESETS[key] || custom[key])?.name || `Unknown material (${key})`;
}

export function materialOptions(custom={}) {
  const options = Object.entries(ACTIVE_PRESETS).map(([key, m]) => ({key, label:m.name+' · Roels'}));
  for (const [key,m] of Object.entries(YEOH_PRESETS)) options.push({key,label:m.name});
  for (const [key, m] of Object.entries(custom)) {
    if (!Object.hasOwn(ACTIVE_PRESETS,key) && !Object.hasOwn(YEOH_PRESETS,key)) {
      options.push({key, label:`Custom: ${m.name}`});
    }
  }
  return options;
}
