---
status: accepted
---

# Static scenery batches draw calls while preserving occlusion fades

The world view merges walls and furniture into one mesh with vertex colors and per-vertex roughness, metalness, and source-object ids. This keeps the scenery to one draw call per pass regardless of how many original meshes or materials went into the batch. Floors use one mesh per floor material with world-space UVs, and contact shadows use one mesh.

When scenery occludes the Bunny, the view draws the original object with transparency and hides its geometry in the static batch. A visibility texture indexed by source-object id suppresses that object in both the color and shadow passes. The geometry baker also supplies vertex-colored meshes for GLB-backed Debris.
