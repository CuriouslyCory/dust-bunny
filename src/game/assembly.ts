import { installAbilities } from '../abilities';
import type { EventBus } from '../core/events';
import { Rng } from '../core/rng';
import { HazardDirector } from '../hazards/director';
import { HazardFx } from '../hazards/fx';
import '../hazards/content';
import { installCharacterPerks } from '../perks/character';
import { installCombatHooks } from '../perks/combat';
import { registerPerks } from '../perks/perks';
import { createPickupDirector } from '../pickups/director';
import { registerPickups } from '../pickups/pickups';
import { Run, type RunConfig } from './run';

export interface GameplayRules {
  hazards?: boolean;
  pickups?: boolean;
  abilities?: boolean;
}

let contentRegistered = false;

export function registerGameplayContent(): void {
  if (contentRegistered) return;
  contentRegistered = true;
  registerPickups();
  registerPerks();
}

const hazardDirectors = new WeakMap<Run, HazardDirector>();

export function createRun(events: EventBus, config: RunConfig, rules: GameplayRules = {}): Run {
  registerGameplayContent();
  const run = new Run(events, config);
  installGameplay(run, rules);
  if (config.resume) run.restore(config.resume);
  return run;
}

export function installGameplay(run: Run, rules: GameplayRules = {}): void {
  registerGameplayContent();
  installCombatHooks(run);
  if (rules.hazards !== false && !hazardDirectors.has(run)) {
    const director = new HazardDirector(new Rng(`${run.config.seed}:hazard-director`), run.difficulty);
    run.hazards.director = (dt, r, mgr) => director.update(dt, r, mgr);
    run.addSystem(new HazardFx());
    hazardDirectors.set(run, director);
  }
  if (rules.pickups !== false) run.pickups.director ??= createPickupDirector();
  if (rules.abilities !== false) installAbilities(run);
  installCharacterPerks(run);
}

export function getHazardDirector(run: Run): HazardDirector | undefined {
  return hazardDirectors.get(run);
}
