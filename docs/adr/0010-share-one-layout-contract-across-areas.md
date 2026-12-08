---
status: accepted
---

# All Areas share the House layout contract

Every Area generator produces deterministic data from a seed. Keeping the same layout shape lets collision, Debris spawning, and Hazards work from the House through the Universe. Later Areas use zones in place of rooms, permanent scenery as furniture obstacles, and map barriers or coasts as walls. The Region and Continent paint features on a grid, then merge the cells into nonoverlapping rectangles. Overlapping features use paint order, so a river or motorway can cut through the underlying zone.

Each Area scales its simulation coordinates to a local unit. Tier thresholds stay in real centimeters so progression remains comparable between Areas. Floor generation is independent of the renderer, and the simulation can run headless. During play, the renderer supplies camera framing that the Debris spawner uses to reject visible candidates. Headless runs use default framing, so different camera framing can change where Debris spawns. The Globe's generator and view rasterize the same seeded land and ice shapes at different resolutions so terrain and art agree.

World X stays continuous on the Globe to keep distances and the camera continuous across the seam. Static positions are stored in one canonical lap and mapped into it for lookup. The seam is kept free of obstacles, and half a lap extends past the normal view so moving distant Debris and Pickups to their nearer image stays out of sight. The renderer draws adjacent laps around the camera. Orbit lanes can span the seam without ending there.
