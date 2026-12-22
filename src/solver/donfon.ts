import * as G from '../game.ts';
import { generateCandidates, generateFoodCandidates } from './candidates.ts';
import type { SolverGear } from './candidates.ts';
import { calculateEffects } from './calculate.ts';
import type { SolverInput, SolverResult, SolverGearResult, SolverMateria } from './types.ts';
import type {
  GearOptimizationInput, GearOptimizationResult, OptimizerFood, OptimizerGear,
  OptimizerMateriaStat, OptimizerStat, OptimizerStats,
} from './vendor/optimizer.ts';
import { optimizeGearset, planGearOptimization } from './vendor/optimizer.ts';

/**
 * Adapter between our candidate pipeline (item-level sync, relic allocation
 * enumeration, source filters) and the vendored don-fon optimization engine.
 * Relic allocation variants become distinct synthetic ids; the reverse mapping
 * reconstructs customStats in the final result.
 */

export interface AdaptedInput {
  input: GearOptimizationInput,
  /** Synthetic optimizer gear id -> original gear id and relic allocation. */
  variants: Map<number, { gearId: G.GearId, customStats?: G.Stats }>,
}

function concretizeStats(job: G.Job, stats: G.Stats): OptimizerStats {
  const schema = G.jobSchemas[job];
  const result: OptimizerStats = {};
  for (const [rawStat, value] of Object.entries(stats) as G.StatPairs) {
    let stat: string = rawStat;
    if (stat === 'main') stat = schema.mainStat!;
    else if (stat === 'secondary') stat = schema.secondaryStat!;
    result[stat as OptimizerStat] = (result[stat as OptimizerStat] ?? 0) + value;
  }
  return result;
}

/** Ported from don-fon optimizerInput.ts: highest materia grade meldable in a slot. */
function maximumMateriaGradeForSlot(gearLevel: number, materiaIndex: number,
  materiaSlotCount: number): G.MateriaGrade | undefined {
  const canUseRestrictedMateria = materiaIndex <= materiaSlotCount;
  return G.materiaGrades.find(candidate =>
    gearLevel >= G.materiaGradeRequiredLevels[candidate - 1] &&
    (canUseRestrictedMateria || !G.materiaGradeIsRestricted[candidate]));
}

function adaptGear(job: G.Job, gear: SolverGear, syntheticId: number): OptimizerGear {
  const materiaSlots: { grade: number, value: number }[] = [];
  if (gear.syncedLevel === undefined) {
    const slotCount = gear.data.materiaAdvanced ? 5 : gear.data.materiaSlot;
    for (let index = 0; index < slotCount; index++) {
      const grade = maximumMateriaGradeForSlot(gear.data.level, index, gear.data.materiaSlot);
      if (grade !== undefined) {
        materiaSlots.push({ grade, value: G.materias.CRT![grade - 1] });
      }
    }
  }
  return {
    id: syntheticId,
    name: gear.data.name,
    level: gear.data.level,
    slot: gear.data.slot,
    unique: gear.data.unique === true,
    stats: concretizeStats(job, gear.stats),
    caps: concretizeStats(job, G.getCaps(gear.data)),
    materiaSlots,
    synced: gear.syncedLevel !== undefined,
  };
}

const damageSecondaryStats: OptimizerMateriaStat[] = ['CRT', 'DET', 'DHT', 'TEN'];

export function buildOptimizationInput(input: SolverInput): AdaptedInput {
  const schema = G.jobSchemas[input.job];
  if (schema.mainStat === undefined || schema.statModifiers === undefined ||
      schema.traitDamageMultiplier === undefined) {
    throw new Error('该职业不支持自动配装。');
  }
  if (input.targetGcd === undefined) throw new Error('需要目标 GCD。');
  const candidates = generateCandidates(input);
  const speedStat: 'SKS' | 'SPS' = schema.stats.includes('SKS') ? 'SKS' : 'SPS';
  const secondaryStats = damageSecondaryStats.concat(speedStat);

  const variants = new Map<number, { gearId: G.GearId, customStats?: G.Stats }>();
  const gears: OptimizerGear[] = [];
  const slots: number[] = [];
  let nextSynthetic = 1;
  for (const group of candidates.groups) {
    for (const bundle of group.bundles) {
      for (const gear of bundle.gears) {
        // Synthetic ids must be unique per relic allocation variant and must not
        // collide with real gear ids: real ids are positive and small, so use a
        // high-bit namespace.
        const syntheticId = gear.customStats === undefined && gear.allocationKey === undefined
          ? Math.abs(gear.data.id)
          : 1_000_000_000 + (nextSynthetic++);
        variants.set(syntheticId, { gearId: gear.data.id, customStats: gear.customStats });
        gears.push(adaptGear(input.job, gear, syntheticId));
      }
    }
    for (const slot of group.slots) {
      const positive = Math.abs(slot);
      if (!slots.includes(positive)) slots.push(positive);
    }
  }
  slots.sort((a, b) => a - b);

  const foods: OptimizerFood[] = generateFoodCandidates(input).filter(food => (food.stats.PIE ?? 0) === 0).map((food: G.Food) => ({
    id: food.id,
    name: food.name,
    stats: concretizeStats(input.job, food.stats),
    statRates: concretizeStats(input.job, food.statRates),
  }));

  // Base stats mirror the store formula exactly: level-scaled main/sub values
  // adjusted by the job stat modifiers, plus clan bonuses. Getting these right is
  // essential — the speed lattice routing keys off the base speed value.
  const level = G.jobLevelModifiers[input.jobLevel];
  const fixedStats: OptimizerStats = { PDMG: 0, MDMG: 0, DLY: 0 };
  for (const stat of schema.stats as G.Stat[]) {
    const baseStat = G.baseStats[stat] ?? 0;
    if (typeof baseStat === 'number') {
      fixedStats[stat as OptimizerStat] = baseStat;
    } else {
      fixedStats[stat as OptimizerStat] =
        Math.floor((level[baseStat] as number) * ((schema.statModifiers as G.Stats)?.[stat] ?? 100) / 100) +
        (G.clanStats[stat]?.[input.clan] ?? 0);
    }
  }

  const optimizationInput: GearOptimizationInput = {
    syncLevel: input.syncLevel,
    fixedStats,
    gears,
    slots,
    lockedGearIds: Object.values(input.lockedGears ?? {}).map(id => Math.abs(id)),
    excludedGearIds: input.bannedGearIds?.map(id => Math.abs(id)),
    materiaStats: schema.stats.filter((stat): stat is OptimizerMateriaStat =>
      secondaryStats.includes(stat as OptimizerMateriaStat)),
    speedStat,
    targetGcd: input.targetGcd / 100,
    foods,
    damage: {
      job: input.job,
      jobLevel: input.jobLevel,
      mainStat: schema.mainStat,
      statModifiers: schema.statModifiers,
      traitDamageMultiplier: schema.traitDamageMultiplier,
      partyBonus: schema.partyBonus,
      level,
      baseStats: fixedStats,
      bluMdmgAdditions: G.bluMdmgAdditions,
    },
  };
  if (input.minTenacityMitigation !== undefined && input.minTenacityMitigation > 0) {
    optimizationInput.objective = { type: 'minimumTenacity', minimumTenacityMitigation: input.minTenacityMitigation };
  } else if (input.mitigationExchange !== undefined && input.mitigationExchange > 0) {
    optimizationInput.objective = { type: 'tenacityTradeoff', mitigationPointsPerDamagePercent: input.mitigationExchange };
  }
  return { input: optimizationInput, variants };
}

export function adaptResult(result: GearOptimizationResult,
  variants: Map<number, { gearId: G.GearId, customStats?: G.Stats }>): SolverResult {
  const gears: SolverGearResult[] = [];
  let ringsSeen = 0;
  for (const choice of result.gears) {
    const variant = variants.get(choice.id);
    const materias: (SolverMateria | null)[] = [];
    for (const meld of choice.melds) {
      const meldSlot = meld.slot ?? 0;
      while (materias.length < meldSlot) materias.push(null);
      materias.push({
        stat: meld.stat as G.Stat,
        grade: meld.grade as G.MateriaGrade,
        advanced: false,
      });
    }
    // The engine reports both rings with positive slot 12; the store's negative-slot
    // convention distinguishes the second ring for equipment application.
    let slot = choice.slot;
    if (slot === 12) {
      ringsSeen++;
      if (ringsSeen === 2) slot = -12;
    }
    gears.push({
      id: variant?.gearId ?? choice.id as G.GearId,
      slot,
      materias,
      customStats: variant?.customStats,
    });
  }
  return {
    score: result.score ?? result.damage,
    damage: result.damage,
    gcd: 0,
    stats: result.stats as G.Stats,
    gears,
    foodId: result.food?.id as G.GearId | undefined,
  };
}

/** Finish adaptation: compute the true GCD and trim stats to the display shape. */
export function finalizeResult(result: SolverResult, job: G.Job, jobLevel: G.JobLevel,
  fixedStats: OptimizerStats): SolverResult {
  const effects = calculateEffects(job, jobLevel, result.stats, fixedStats as G.Stats);
  const schema = G.jobSchemas[job];
  const stats: G.Stats = {};
  for (const [key, value] of Object.entries(result.stats) as [G.Stat, number][]) {
    if (key === schema.mainStat || schema.stats.includes(key)) stats[key] = value;
  }
  return { ...result, gcd: effects?.gcd ?? 0, stats };
}

export { optimizeGearset, planGearOptimization };