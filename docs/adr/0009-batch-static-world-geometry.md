---
status: accepted
---

# Static scenery batches draw calls while preserving occlusion fades

The world view merges walls and furniture into one mesh with vertex colors and per-vertex roughness, metalness, and source-object ids. The batch costs one draw call per pass for each rendered lap. A wrapping view makes two adjacent copies of the lap that share geometry and materials. Within a lap, floors use one mesh per floor material with world-space UVs, and contact shadows use one mesh.

When scenery occludes the Bunny, the view draws the original object with transparency and hides its geometry in the static batch. A visibility texture indexed by source-object id suppresses that object in both the color and shadow passes. The geometry baker also supplies vertex-colored meshes for GLB-backed Debris.
