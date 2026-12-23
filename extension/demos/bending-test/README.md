# Bending actuator test

The two millimeter-based STL files are the reconstructions from Section 7.2 and Figure 8. The assembled part measures 80 × 20 × 20 mm. Five chambers share a passage. The walls and roof are 2 mm thick and the ends are 4 mm thick.

## Geometry and layers

Load Ecoflex-00-30.stl first. Add Mold-Star-30-flush.stl second using the same origin. The 2 mm blue insert replaces material within the base. The white edges reach the same bottom plane. The insert is 72 mm long, 16 mm wide under the chambers and 12 mm wide under the passages. Do not add thickness or move either part.

## Editable study

In Sigma select Bending actuator test. The material presets are Ecoflex 00-30 Yeoh Y2 and Mold Star 30 Yeoh Y2. Grid 80 resolves the insert with two cells and gives 16,384 H8 elements. Confirm one closed pressure cavity, 441 fixed nodes at the −X face, zero pin depth and free +X output. The target of 7.651 kPa is the first inflation’s peak gauge reading. The editor computes tip rotation from the undeformed reference without gravity. The calculation can take several minutes. Inspect equilibrium before using the result.

## Saved comparison

The three records in bending-pairs.csv are inflations of one casting. The data come from Sigma 0.21.0 under Node.js at grid 120 with 55,296 elements, with inlet inclinations of 21°, 41° and 43° from downward vertical. Each calculation includes gravity. Added bend is measured from the change in the directions of the projected backing at its two ends relative to the gravity-settled state. The preview shows the original pressure-loaded fields. The editor uses a different resolution, baseline and angle measurement. The saved results remain independent of edits to this example.

The file setup.json records the inputs and source file checksums. Load the example directly from the test menu to apply these settings. The manual case importer expects a conforming mesh case.
