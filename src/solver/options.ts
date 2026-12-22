import type * as G from '../game.ts';
import { V_CRT, V_DET, V_DHT, V_SPD, V_TEN, VECTOR_SIZE } from './materia.ts';
import type { StatVector } from './materia.ts';
import type { CandidateGroup, GearBundle } from './candidates.ts';

/**
 * A flat candidate: one gear bundle combined with one concrete materia choice per gear.
 * The search tree branches over these directly, so a leaf needs no materia DP at all.
 */
export interface FlatOption {
  /** CRT/DET/DHT/SPD/TEN totals including base stats and capped materia gains. */
  vector: StatVector,
  attack: number,
  weaponDamage: number,
  /** Index into group-owned choice tables, for result reconstruction. */
  bundle: GearBundle,
  /** Meld option index per gear in the bundle. */
  meldIndexes: number[],
}

function statOf(job: G.Job, stats: G.Stats, stat: G.Stat): number {
  return stats[stat] ?? 0;
}

/**
 * Pareto frontier over maximization dimensions. Point A is dominated when some other
 * point is greater or equal in every dimension. Sorting by the first dimension and
 * scanning with a running check is O(n^2) worst-case but n here is at most a few hundred
 * after dedupe — and the scan order makes most comparisons exit early.
 */
export function paretoMaximize<T>(items: T[], dims: (item: T) => number[]): T[] {
  if (items.length <= 1) return items;
  const points = items.map(dims);
  const width = points[0].length;
  const order = items.map((_, index) => index).sort((a, b) => {
    for (let dimension = 0; dimension < width; dimension++) {
      const difference = points[b][dimension] - points[a][dimension];
      if (difference !== 0) return difference;
    }
    return 0;
  });
  const kept: T[] = [];
  const keptPoints: number[][] = [];
  for (const index of order) {
    const point = points[index];
    let dominated = false;
    for (const other of keptPoints) {
      let dominates = true;
      for (let dimension = 0; dimension < width; dimension++) {
        if (other[dimension] < point[dimension]) {
          dominates = false;
          break;
        }
      }
      if (dominates) {
        dominated = true;
        break;
      }
    }
    if (dominated) continue;
    kept.push(items[index]);
    keptPoints.push(point);
  }
  return kept;
}

/**
 * Enumerates the concrete meld combinations of one bundle. Single-gear bundles yield one
 * flat option per meld signature; two-gear bundles (ring pairs, sword+shield) yield the
 * product. Empty products collapse to the bare bundle.
 */
function expandBundle(bundle: GearBundle, job: G.Job, attackStat: G.Stat, magicWeapon: boolean): FlatOption[] {
  const weaponDamageStat = magicWeapon ? 'MDMG' : 'PDMG';
  const perGear = bundle.gears.map(gear => gear.meldOptions);
  const result: FlatOption[] = [];
  const indexes = new Array<number>(perGear.length).fill(0);
  const visit = (position: number) => {
    if (position === perGear.length) {
      const vector: StatVector = [0, 0, 0, 0, 0];
      let attack = 0;
      let weaponDamage = 0;
      for (let gearIndex = 0; gearIndex < perGear.length; gearIndex++) {
        const gear = bundle.gears[gearIndex];
        const option = gear.meldOptions[indexes[gearIndex]];
        for (let index = 0; index < VECTOR_SIZE; index++) vector[index] += option.vector[index];
        attack += statOf(job, gear.stats, attackStat);
        weaponDamage += statOf(job, gear.stats, weaponDamageStat);
      }
      result.push({
        vector,
        attack,
        weaponDamage,
        bundle,
        meldIndexes: indexes.slice(),
      });
      return;
    }
    for (let optionIndex = 0; optionIndex < perGear[position].length; optionIndex++) {
      indexes[position] = optionIndex;
      visit(position + 1);
    }
  };
  visit(0);
  return result;
}

export interface OptionGroup {
  key: string,
  slots: number[],
  options: FlatOption[],
  /** Per-stat maxima over all options in this group (vector order + attack + wd). */
  maxVector: StatVector,
  maxAttack: number,
  maxWeaponDamage: number,
  /** Maximum of the CRT+DET+DHT+TEN+SPD total achievable in this group. */
  maxSubstatTotal: number,
  /** Minimum/maximum speed contribution of any option in this group. */
  minSpeed: number,
  maxSpeed: number,
  /** Maximum tenacity contribution of any option in this group. */
  maxTen: number,
}

/**
 * Builds flat candidates for one slot group and compresses them with per-speed Pareto
 * dominance. Speed is excluded from dominance dimensions: different speeds serve
 * different GCD targets, so only same-speed options may dominate each other. Attack and
 * weapon damage join the damage substats as dominance dimensions because they are
 * monotonically good at every speed.
 */
export function buildOptionGroup(
  group: CandidateGroup,
  job: G.Job,
  attackStat: G.Stat,
): OptionGroup {
  const magicWeapon = attackStat === 'INT' || attackStat === 'MND';
  const expanded: FlatOption[] = [];
  for (const bundle of group.bundles) {
    expanded.push(...expandBundle(bundle, job, attackStat, magicWeapon));
  }
  // Deduplicate identical stat outcomes: many meld arrangements collapse onto the same
  // effective vector once caps bite, and ring orientations can mirror each other.
  const deduped = new Map<string, FlatOption>();
  for (const option of expanded) {
    const key = `${option.vector.join(',')}|${option.attack}|${option.weaponDamage}`;
    if (!deduped.has(key)) deduped.set(key, option);
  }
  const unique = [...deduped.values()];

  const bySpeed = new Map<number, FlatOption[]>();
  for (const option of unique) {
    const speed = option.vector[V_SPD];
    const bucket = bySpeed.get(speed);
    if (bucket === undefined) bySpeed.set(speed, [option]);
    else bucket.push(option);
  }
  const options: FlatOption[] = [];
  for (const sameSpeed of bySpeed.values()) {
    for (const option of paretoMaximize(sameSpeed, item => [
      item.attack,
      item.weaponDamage,
      item.vector[V_CRT],
      item.vector[V_DET],
      item.vector[V_DHT],
      item.vector[V_TEN],
    ])) {
      options.push(option);
    }
  }
  options.sort((a, b) =>
    b.attack - a.attack || b.weaponDamage - a.weaponDamage || b.vector[V_CRT] - a.vector[V_CRT]);

  const maxVector: StatVector = [0, 0, 0, 0, 0];
  let maxAttack = 0;
  let maxWeaponDamage = 0;
  let maxSubstatTotal = 0;
  let minSpeed = Infinity;
  let maxSpeed = -Infinity;
  let maxTen = 0;
  for (const option of options) {
    for (let index = 0; index < VECTOR_SIZE; index++) {
      if (option.vector[index] > maxVector[index]) maxVector[index] = option.vector[index];
    }
    if (option.attack > maxAttack) maxAttack = option.attack;
    if (option.weaponDamage > maxWeaponDamage) maxWeaponDamage = option.weaponDamage;
    const total = option.vector[V_CRT] + option.vector[V_DET] + option.vector[V_DHT] + option.vector[V_TEN];
    if (total > maxSubstatTotal) maxSubstatTotal = total;
    if (option.vector[V_SPD] < minSpeed) minSpeed = option.vector[V_SPD];
    if (option.vector[V_SPD] > maxSpeed) maxSpeed = option.vector[V_SPD];
    if (option.vector[V_TEN] > maxTen) maxTen = option.vector[V_TEN];
  }
  return {
    key: group.key,
    slots: group.slots,
    options,
    maxVector,
    maxAttack,
    maxWeaponDamage,
    maxSubstatTotal,
    minSpeed,
    maxSpeed,
    maxTen,
  };
}