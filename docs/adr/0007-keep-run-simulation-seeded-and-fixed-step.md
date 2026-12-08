---
status: accepted
---

# Run simulation uses seeded random streams and fixed steps

A seed reproduces the simulation's random sequence across platforms. `Rng` uses a 32-bit FNV-1a hash for string seeds and Mulberry32 for the random stream. Forking derives a stream from the seed and label without consuming the parent. The game can use randomness in one subsystem without shifting draws in another. `Math.random` supplies new seed labels outside the simulation.

`FixedLoop` advances the simulation by a fixed timestep so render frame rate does not change the simulation step. The renderer interpolates between the last two simulation states. After a long stall, the loop caps catch-up steps and discards excess accumulated time to prevent simulation work from keeping subsequent frames behind.

Browser play, balance runs, and integration tests all use the same headless Run assembly. Content registration precedes Run construction because starting Perks resolve through those registries. Gameplay systems install before a saved Run restores its state. Rules can be disabled for balance probes and installed idempotently. The browser attaches its UI separately.
