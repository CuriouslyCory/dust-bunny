---
status: accepted
---

# Wraparound exits animate through shared materials

The Globe wraps east to west. `HouseView.buildLaps` clones the exit into neighboring laps so it stays visible at the seam. The exit animates through shared materials and texture offsets so every copy stays in sync as the camera changes laps. The floor chevrons and top bar mark a closed gate. Opening the gate streams the chevrons north and reveals an upward beam with rings.

The Solar System and Galaxy reuse that trajectory. Its lighting-independent materials keep the heliopause visible after the Sun goes out. Area-specific artwork is tracked in [issue #98](https://github.com/CuriouslyCory/dust-bunny/issues/98).

Floor textures tile across the full lap and distance fields wrap at its east and west edges to keep the seam visually continuous. See [ADR 0010](0010-share-one-layout-contract-across-areas.md) for the coordinate and collision rules.
