# Linear actuator test

Bellows.stl is the archived reconstruction in millimeters from the linear test in Section 7. It represents both castings. The outside diameter is 40 mm and the height is 20 mm. A cut section informed the estimated walls (1.8 mm above and 2.4 mm below), 4 mm central cap and 9 mm tapered recess. The reconstruction does not establish the internal dimensions of each intact specimen.

## Editable study

Select Linear actuator test on the home screen or Start guided study. The H8 mesh has 18,716 elements at grid 50. The base is fixed at −Z with zero pin depth, the free end points along +Z, and only the closed cavity carries pressure. Ecoflex 00-30 uses the Yeoh Y2 approximation to the Roels response. The four editor loads are 1, 2, 3 and 4 kPa. The editor reports mean axial stroke without gravity. The settings in setup.json are for reference. For manual import choose millimeters and reapply the settings.

## Saved comparison

The home preview shows all six peak-pressure results from the study. It uses the archived 76,352-element solutions at grid 80 from Sigma 0.21.0 under Node.js. Gravity was applied before inflation. The lift is the change in median projected height over the central 10 mm relative to the settled baseline. The display uses true displacements and each reading corresponds to a separate inflation. The browser mesh and output measure differ from those of this comparison.

The accompanying linear-pairs.csv records the six inflations across two castings, including five earlier readings per inflation. The six rows labeled peak pressure correspond to the saved comparison. display_Pa is the gauge reading and measured_mm the tracked lift from the first image. predicted_mm is the grid 80 prediction. browser_grid_mm is the same quantity on grid 50, the only one of the three study grids within the editor's element limit. Both columns were computed outside the browser with gravity and give projected lift. The editor reports mean axial stroke without gravity, so its readout matches neither column. error_mm and error_pct compare predicted_mm with measured_mm. The setup.json file describes the settings used when opening the built-in example.
