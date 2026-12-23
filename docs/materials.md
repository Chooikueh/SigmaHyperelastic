# Material presets

The material picker offers the eight two-term Ogden fits in Roels, Costa Cornellà and Brancart (2026), *Advanced Intelligent Systems* 8, Table 2, [doi.org/10.1002/aisy.202500699](https://doi.org/10.1002/aisy.202500699). The other two models in that table, FsCO-BMI689 and Cheetah, use polynomial fits. They are outside this preset collection.

## Inputs

The code stores the signed Abaqus coefficients in Pa and converts them once to the original Ogden convention via 2μ/α. The sum of the two source moduli gives G₀. The source assumes incompressibility with D₁ = D₂ = 0. Sigma sets K = 100 G₀ as a numerical penalty. The densities are nominal, taken separately from Smooth-On product pages linked in the application and the Recreus [Filaflex 60A PRO technical data sheet](https://ec3d.co.za/wp-content/uploads/2022/01/FILAFLEX-60A-_-TECHNICAL-DATA-SHEET-_-TDS-_-2021.pdf). The printed density can differ.

| Grade | μ₁ (MPa) | α₁ | μ₂ (MPa) | α₂ | G₀ (kPa) | Density (kg/m³) |
|---|---:|---:|---:|---:|---:|---:|
| Ecoflex 00-20 | 0.011 | 3.295 | 0.023 | 2.011 | 34 | 1070 |
| Ecoflex 00-30 | 0.018 | 1 | 0.025 | 2.477 | 43 | 1070 |
| Ecoflex 00-50 | 0.036 | 2.647 | 0.026 | −4.137 | 62 | 1070 |
| Dragon Skin 20 | 2.222 | 1.796 | −2.110 | 1.594 | 112 | 1080 |
| Dragon Skin 30 | 9.131 | 1.524 | −8.938 | 1.426 | 193 | 1080 |
| Mold Max 14NV | 0.550 | 2.855 | −0.471 | 2.468 | 79 | 1120 |
| Mold Star 30 | 11.99 | 1.920 | −11.72 | 1.586 | 270 | 1120 |
| Filaflex 60A | 0.0000452 | 11.25 | 2.796 | 0.617 | 2796.0452 | 1070 |

The source optimized specimen response in Abaqus. The ideal homogeneous incompressible uniaxial law predicts 2.502 MPa nominal stress at 100% strain for Mold Star 30. Table 1 reports 0.70 ± 0.02 MPa for the coupon test. That discrepancy warrants a specimen-level check before quantitative use. The editor warns when this material is selected. The coefficients remain as printed. The elastic fits omit relaxation, hysteresis, failure and contact.

## Stretch limits

Four of the mixed-sign fits lose positive transverse shear stiffness in uniaxial tension at a moderate stretch: Mold Star 30 near 1.15, Dragon Skin 30 near 1.55, Dragon Skin 20 near 1.68 and Mold Max 14NV near 2.26. The editor flags such states. Compare a second material fit before relying on a result that carries this warning.

## Material assignments

New STL parts use the current Ogden catalog. Both actuator tests use the Yeoh Y2 fit to the Roels response. The linear test uses Ecoflex 00-30. The bending test uses Ecoflex 00-30 and a flush Mold Star 30 insert. Each test includes the coefficients, source geometry and settings in setup.json. Read its README.md before comparing the interactive results with the stored observations.

Imported cases must name a supported preset or supply explicit coefficients. Unknown material keys are rejected to prevent a silent change in material behavior.
