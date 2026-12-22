import * as G from '../game.ts';
// Gear data is split into item-level groups matching data/out/gearGroupBasis.js.
// Solving for synced content needs lower-level gear (materia still works on it), so all
// potentially useful groups are merged here. Groups below ilvl 271 are deliberately
// excluded: the lowest popular sync level is 300-345 (level-70 ultimates), and gear that
// low is never competitive even with working materia. When data is regenerated with
// different group boundaries, update these imports accordingly.
import gears271 from '../../data/out/gears-271.js';
import gears340 from '../../data/out/gears-340.js';
import gears385 from '../../data/out/gears-385.js';
import gears401 from '../../data/out/gears-401.js';
import gears470 from '../../data/out/gears-470.js';
import gears515 from '../../data/out/gears-515.js';
import gears531 from '../../data/out/gears-531.js';
import gears600 from '../../data/out/gears-600.js';
import gears645 from '../../data/out/gears-645.js';
import gears661 from '../../data/out/gears-661.js';
import gears730 from '../../data/out/gears-730.js';
import gearsRecent from '../../data/out/gears-recent.js';
import foodsData from '../../data/out/foods.js';
import { baseVectorFromStats, effectiveGearStats, enumerateMeldOptions, resolveSyncedLevel } from './materia.ts';
import type { MeldOption, StatVector } from './materia.ts';
import type { SolverInput } from './types.ts';

export interface SolverGear {
  data: G.Gear,
  variantKey: string,
  allocationKey?: string,
  customStats?: G.Stats,
  /** Effective stats after item-level-sync capping and bonus rules. */
  stats: G.Stats,
  /** Present when this gear is item-level-synced; synced gear cannot use materia. */
  syncedLevel?: number,
  baseVector: StatVector,
  meldOptions: MeldOption[],
}

export interface GearBundle {
  key: string,
  slots: number[],
  gears: SolverGear[],
}

export interface CandidateGroup {
  key: string,
  slots: number[],
  bundles: GearBundle[],
}

function makeSolverGear(
  gear: G.Gear,
  input: SolverInput,
  customStats?: G.Stats,
  allocationKey?: string,
): SolverGear {
  const job = input.job;
  const customKey = customStats === undefined ? '' :
    ':' + Object.keys(customStats).sort().map(stat => `${stat}${customStats[stat as G.Stat]}`).join('.');
  const syncedLevel = resolveSyncedLevel(gear, input.jobLevel, input.syncLevel);
  const stats = effectiveGearStats(gear, job, customStats, syncedLevel);
  const baseVector = baseVectorFromStats(stats, job);
  return {
    data: gear,
    variantKey: `${gear.id}${customKey}`,
    allocationKey,
    customStats,
    stats,
    syncedLevel,
    baseVector,
    meldOptions: syncedLevel !== undefined ?
      [{ vector: baseVector, gains: [0, 0, 0, 0, 0], statIndexes: [], grades: [] }] :
      enumerateMeldOptions(gear, job, customStats),
  };
}

function customStatPool(job: G.Job): G.Stat[] {
  const schema = G.jobSchemas[job];
  const speed = schema.stats.includes('SPS') ? 'SPS' as const : 'SKS' as const;
  const secondary = schema.secondaryStat === 'TEN' ? 'TEN' as const :
    schema.secondaryStat === 'PIE' ? 'PIE' as const : 'DHT' as const;
  // Piety has no effect on the v1 damage objective, so relic allocations using it are strictly dominated.
  return (['CRT', 'DET', secondary, speed] as G.Stat[]).filter(stat => stat !== 'PIE');
}

export function relicCustomStatVariants(job: G.Job, highValue: number, lowValue: number): G.Stats[] {
  const pool = customStatPool(job);
  const result: G.Stats[] = [];
  for (let a = 0; a < pool.length; a++) {
    for (let b = a + 1; b < pool.length; b++) {
      for (const low of pool.filter((_, index) => index !== a && index !== b)) {
        result.push({
          [pool[a]]: highValue,
          [pool[b]]: highValue,
          [low]: lowValue,
        });
      }
    }
  }
  return result;
}

interface RelicAllocationRule {
  high: number,
  low: number,
  swordHigh: number,
  swordLow: number,
  shieldHigh: number,
  shieldLow: number,
}

function relicAllocationRule(high: number, low: number, swordHigh: number, shieldHigh: number): RelicAllocationRule {
  // High split values are the standard substat budgets of sword/shield at that item level
  // (verified against normal gear: ilvl 795 sword 319/shield 128, ilvl 645 sword 209/shield 84).
  // The low split is not documented anywhere; scale it by the same proportion and keep the
  // total exact. PLD low allocations may be off by one point from the game — everything
  // else is exact.
  const swordLow = Math.round(low * swordHigh / high);
  return {
    high,
    low,
    swordHigh,
    swordLow,
    shieldHigh,
    shieldLow: low - swordLow,
  };
}

/**
 * Discrete relic allocation systems: pick two stats at the high value and one at the low
 * value. Resistance weapons (ilvl 515/535) use a point-buy budget instead and are not
 * modeled; manderville ilvl 630 and below have fixed stats (not customizable at all).
 */
const relicAllocationByLevel: { [level: number]: RelicAllocationRule } = {
  795: { high: 447, low: 108, swordHigh: 319, swordLow: 76, shieldHigh: 128, shieldLow: 32 },
  645: relicAllocationRule(293, 72, 209, 84),
  665: relicAllocationRule(306, 72, 218, 88),
};

function expandGearVariants(gear: G.Gear, input: SolverInput, pldPiece?: 'sword' | 'shield'): SolverGear[] {
  if (!gear.customizable) return [makeSolverGear(gear, input)];
  const rule = relicAllocationByLevel[gear.level];
  if (rule === undefined) return [];
  const highValue = pldPiece === 'sword' ? rule.swordHigh : pldPiece === 'shield' ? rule.shieldHigh : rule.high;
  const lowValue = pldPiece === 'sword' ? rule.swordLow : pldPiece === 'shield' ? rule.shieldLow : rule.low;
  return relicCustomStatVariants(input.job, highValue, lowValue).map(customStats => {
    const highStats = Object.keys(customStats).filter(stat => customStats[stat as G.Stat] === highValue).sort();
    const lowStats = Object.keys(customStats).filter(stat => customStats[stat as G.Stat] === lowValue).sort();
    const allocationKey = `H${highStats.join('.')}:L${lowStats.join('.')}`;
    return makeSolverGear(gear, input, customStats, allocationKey);
  });
}

function sourceMatches(source: string | undefined, filters: string[]): boolean {
  if (filters.length === 0) return true;
  if (source === undefined) return false;
  return filters.some(filter => source === filter || source.startsWith(filter));
}

function sourceRank(source: string | undefined, priority: string[] | undefined): number {
  if (priority === undefined || source === undefined) return 0;
  const index = priority.findIndex(filter => source === filter || source.startsWith(filter));
  return index === -1 ? priority.length : index;
}

function canonicalStatsKey(stats: G.Stats): string {
  return Object.keys(stats).sort().map(stat => `${stat}:${stats[stat as G.Stat]}`).join(',');
}

function dedupeVariants(variants: SolverGear[], input: SolverInput): SolverGear[] {
  const best = new Map<string, SolverGear>();
  for (const variant of variants) {
    const gear = variant.data;
    // The solver only cares about effective stats and achievable meld gain vectors.
    // Item level and raw materia slots are irrelevant once those are fixed — crucially,
    // synced gear of different item levels collapses to identical stats and no melds.
    const meldSignature = variant.meldOptions
      .map(option => option.gains.join(','))
      .sort()
      .join(';');
    const key = [
      gear.slot,
      canonicalStatsKey(variant.stats),
      meldSignature,
    ].join('|');
    const previous = best.get(key);
    if (previous === undefined) {
      best.set(key, variant);
    } else {
      const previousRank = sourceRank(previous.data.source, input.sourcePriority);
      const currentRank = sourceRank(gear.source, input.sourcePriority);
      if (currentRank < previousRank || currentRank === previousRank && gear.id < previous.data.id) {
        best.set(key, variant);
      }
    }
  }
  return [...best.values()];
}

function passesCommonFilters(gear: G.Gear, input: SolverInput): boolean {
  if (!G.jobCategories[gear.jobCategory]?.[input.job]) return false;
  // Equippability depends on the job's real maximum level, not the synced content level:
  // a level-100 player entering level-synced content still equips level-100 gear.
  if (gear.equipLevel > G.jobSchemas[input.job].jobLevel) return false;
  if (gear.level < input.minItemLevel || gear.level > input.maxItemLevel) return false;
  if (gear.obsolete) return false;
  if (gear.customizable && input.includeCustomizable === false) return false;
  if (input.bannedGearIds?.includes(gear.id)) return false;
  if (!sourceMatches(gear.source, input.sources ?? [])) return false;
  return true;
}

function variantsForSlot(
  gears: G.Gear[],
  input: SolverInput,
  slot: number,
  pldPiece?: 'sword' | 'shield',
): SolverGear[] {
  const lockedId = input.lockedGears?.[slot];
  const variants: SolverGear[] = [];
  for (const gear of gears) {
    if (gear.slot !== slot) continue;
    if (lockedId !== undefined) {
      if (gear.id !== lockedId) continue;
    } else if (!passesCommonFilters(gear, input)) {
      continue;
    }
    variants.push(...expandGearVariants(gear, input, pldPiece));
  }
  return dedupeVariants(variants, input);
}

function bundleOf(slots: number[], gears: SolverGear[]): GearBundle {
  return {
    key: gears.map(gear => gear.variantKey).join('+'),
    slots,
    gears,
  };
}

function shardBundles(bundles: GearBundle[], shard: NonNullable<SolverInput['shard']>): GearBundle[] {
  // Custom weapon allocations are generated in contiguous runs. Split every equipment-id
  // group evenly so each worker sees a representative mix of strong and weak allocations,
  // while greedily balancing the total number of weapon bundles assigned to each shard.
  const groups = new Map<string, GearBundle[]>();
  for (const bundle of bundles) {
    const equipmentKey = bundle.gears.map(gear => gear.data.id).join('+');
    const group = groups.get(equipmentKey);
    if (group === undefined) groups.set(equipmentKey, [bundle]);
    else group.push(bundle);
  }
  const orderedGroups = [...groups.values()].sort((a, b) => b.length - a.length);
  const buckets: GearBundle[][] = Array.from({ length: shard.count }, () => []);
  for (const group of orderedGroups) {
    const shardOrder = Array.from({ length: shard.count }, (_, index) => index)
      .sort((a, b) => buckets[a].length - buckets[b].length || a - b);
    for (let index = 0; index < group.length; index++) {
      buckets[shardOrder[index % shard.count]].push(group[index]);
    }
  }
  return buckets[shard.index];
}

function singleGroups(gears: G.Gear[], input: SolverInput, slots: number[]): CandidateGroup[] {
  return slots.map(slot => ({
    key: `slot${slot}`,
    slots: [slot],
    bundles: variantsForSlot(gears, input, slot).map(gear => bundleOf([slot], [gear])),
  }));
}

function weaponGroup(gears: G.Gear[], input: SolverInput): CandidateGroup {
  if (input.job !== 'PLD') {
    return {
      key: 'weapon',
      slots: [13],
      bundles: variantsForSlot(gears, input, 13).map(gear => bundleOf([13], [gear])),
    };
  }

  const swords = variantsForSlot(gears, input, 1, 'sword');
  const shields = variantsForSlot(gears, input, 2, 'shield');
  const bundles: GearBundle[] = [];
  for (const sword of swords) {
    for (const shield of shields) {
      if (sword.data.customizable && shield.data.customizable &&
          sword.allocationKey !== shield.allocationKey) {
        continue;
      }
      bundles.push(bundleOf([1, 2], [sword, shield]));
    }
  }
  return { key: 'weapon', slots: [1, 2], bundles };
}

function ringGroup(gears: G.Gear[], input: SolverInput): CandidateGroup {
  const firstLocked = input.lockedGears?.[12];
  const secondLocked = input.lockedGears?.[-12];
  const buildSide = (locked: G.GearId | undefined) => {
    const variants: SolverGear[] = [];
    for (const gear of gears) {
      if (gear.slot !== 12) continue;
      if (locked !== undefined) {
        if (gear.id !== locked) continue;
      } else if (!passesCommonFilters(gear, input)) {
        continue;
      }
      variants.push(...expandGearVariants(gear, input));
    }
    return dedupeVariants(variants, input);
  };
  const first = buildSide(firstLocked);
  const second = buildSide(secondLocked);
  const bundles: GearBundle[] = [];
  for (let i = 0; i < first.length; i++) {
    for (let j = 0; j < second.length; j++) {
      const a = first[i];
      const b = second[j];
      if (a.data.unique && a.data.id === b.data.id) continue;
      if (a.variantKey === b.variantKey && a.data.unique) continue;
      // Ring positions are interchangeable. Keep one orientation for identical unlocked candidates.
      if (firstLocked === undefined && secondLocked === undefined && j < i) continue;
      bundles.push(bundleOf([12, -12], [a, b]));
    }
  }
  return { key: 'rings', slots: [12, -12], bundles };
}

export interface SolverCandidates {
  groups: CandidateGroup[],
  combinationCount: number,
}

const allGears = [
  ...gears271, ...gears340, ...gears385, ...gears401, ...gears470, ...gears515, ...gears531,
  ...gears600, ...gears645, ...gears661, ...gears730, ...gearsRecent,
] as G.Gear[];

export function generateCandidates(input: SolverInput): SolverCandidates {
  const gears = allGears;
  const armorSlots = [3, 4, 5, 7, 8, 9, 10, 11];
  const groups = [weaponGroup(gears, input), ...singleGroups(gears, input, armorSlots), ringGroup(gears, input)];
  if (input.shard !== undefined) {
    // Sharding must partition the search space disjointly across workers. Any single group
    // dimension works for correctness, but splitting the highest tree level with enough
    // bundles minimizes the upper-tree work every worker redundantly repeats. The weapon
    // is first in tree order, so it is preferred whenever it has enough candidates —
    // crucially, locking the weapon no longer serializes the whole search onto one worker.
    const shard = input.shard;
    // Prefer the highest tree level with enough bundles for every worker. When no group
    // reaches that (heavy locking or narrow filters), fall back to the highest level with
    // the most bundles: partial parallelism with zero duplicated upper-tree work beats a
    // deeper split whose upper tree every worker would have to re-explore.
    let targetIndex = groups.findIndex(group => group.bundles.length >= shard.count);
    if (targetIndex === -1) {
      let bestCount = 0;
      for (let index = 0; index < groups.length; index++) {
        if (groups[index].bundles.length > bestCount) {
          bestCount = groups[index].bundles.length;
          targetIndex = index;
        }
      }
    }
    if (targetIndex === -1 || groups[targetIndex].bundles.length < 2) {
      // Space smaller than the worker count: shard 0 does everything, others exit empty.
      if (shard.index > 0) groups[0] = { ...groups[0], bundles: [] };
    } else {
      const target = groups[targetIndex];
      groups[targetIndex] = { ...target, bundles: shardBundles(target.bundles, shard) };
    }
  }
  for (const group of groups) {
    if (group.bundles.length === 0) {
      if (input.shard === undefined) throw new Error(`没有可用候选装备：${group.key}`);
      return { groups, combinationCount: 0 };
    }
  }
  const combinationCount = groups.reduce((product, group) => product * group.bundles.length, 1);
  return { groups, combinationCount };
}

export function generateFoodCandidates(input: SolverInput): G.Food[] {
  const foods = foodsData as G.Food[];
  const available = foods.filter(food => {
    if (!G.jobCategories[food.jobCategory]?.[input.job]) return false;
    if (input.foodIds !== undefined) return input.foodIds.includes(food.id);
    return food.best === true;
  });
  if (input.foodIds !== undefined) return available;
  const highestLevel = Math.max(...available.map(food => food.level));
  return available.filter(food => food.level === highestLevel);
}
