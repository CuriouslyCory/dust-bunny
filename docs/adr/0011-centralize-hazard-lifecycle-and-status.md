---
status: accepted
---

# The Hazard manager owns lifecycle and status for each Run

The headless Run assembly imports the content registries and installs the director before notifying browser observers. The manager owns live Hazards and steps their statuses before updating behavior each simulation tick. Each Hazard's group stays at the world origin, with the model positioned inside it. That lets a Hazard add floor decals in world coordinates. Each decal owns its geometry and material and is disposed with its Hazard. Decals sit above rugs and render without writing depth.

Contact goes through the manager in order. It checks absorption, gives gameplay abilities a chance to handle the contact, and calls the Hazard's own handler if neither applies. A Hazard ignoring the Bunny still separates its body but deals no damage. Intangible Hazards such as the Expansion bypass contact.

Status effects live in one module so each stun cause follows the same boss Hit rules. An accepted stun arms one Hit, a landed Hit consumes it and adjusts the remaining stun, and only Ability stuns share a per-boss cooldown. Reapplying an active effect cannot shorten it. A Hazard reacts to a stun with its own hook, leaving the timer and event emission centralized.
