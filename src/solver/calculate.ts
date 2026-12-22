import * as G from '../game.ts';

export function floor(value: number) {
  return Math.trunc(value + 1e-7);
}

export function computeBaseStats(job: G.Job, jobLevel: G.JobLevel, clan: number): G.Stats {
  const schema = G.jobSchemas[job];
  const levelModifier = G.jobLevelModifiers[jobLevel];
  const stats: G.Stats = { PDMG: 0, MDMG: 0, DLY: 0 };
  for (const stat of schema.stats) {
    const baseStat = G.baseStats[stat] ?? 0;
    if (typeof baseStat === 'number') {
      stats[stat] = baseStat;
    } else {
      stats[stat] = floor(levelModifier[baseStat] * ((schema.statModifiers as G.Stats | undefined)?.[stat] ?? 100) / 100) +
        (G.clanStats[stat]?.[clan] ?? 0);
    }
  }
  return stats;
}

export function applyFoodStats(statsWithoutFood: G.Stats, food: G.Food): G.Stats {
  const stats: G.Stats = { ...statsWithoutFood };
  for (const stat of Object.keys(statsWithoutFood) as G.Stat[]) {
    const cap = food.stats[stat];
    if (cap === undefined) continue;
    const rate = food.statRates[stat];
    stats[stat] = (stats[stat] ?? 0) + (rate === undefined ? cap :
      Math.min(cap, floor((statsWithoutFood[stat] ?? 0) * rate / 100)));
  }
  return stats;
}

export interface CombatEffects {
  crtChance: number,
  crtDamage: number,
  detDamage: number,
  dhtChance: number,
  tenDamage: number,
  damage: number,
  gcd: number,
  ssDamage: number,
}

export function calculateEffects(
  job: G.Job,
  jobLevel: G.JobLevel,
  stats: G.Stats,
  baseStats: G.Stats,
): CombatEffects | undefined {
  const schema = G.jobSchemas[job];
  const { statModifiers, mainStat, traitDamageMultiplier, partyBonus } = schema;
  if (statModifiers === undefined || mainStat === undefined || traitDamageMultiplier === undefined) return undefined;
  const levelMod = G.jobLevelModifiers[jobLevel];
  const { main, sub, div, det, detTrunc } = levelMod;
  const { CRT, DET, DHT, TEN, SKS, SPS, PDMG, MDMG } = stats;
  const attackMainStat = mainStat === 'VIT' ? 'STR' : mainStat;
  const bluAetherialMimicry = job === 'BLU' ? 200 : 0;
  const crtChance = floor(200 * (CRT! - sub) / div + 50 + bluAetherialMimicry) / 1000;
  const crtDamage = floor(200 * (CRT! - sub) / div + 1400) / 1000;
  const detDamage = floor((140 * (DET! - main) / det + 1000) / detTrunc) * detTrunc / 1000;
  const dhtChance = floor(550 * (DHT! - sub) / div + bluAetherialMimicry) / 1000;
  const tenDamage = floor(112 * ((TEN ?? sub) - sub) / div + 1000) / 1000;
  const weaponDamage = floor(main * statModifiers[attackMainStat]! / 1000) +
    ((mainStat === 'MND' || mainStat === 'INT' ? MDMG : PDMG) ?? 0) +
    (job === 'BLU' ? G.bluMdmgAdditions[(stats.INT ?? 0) - (baseStats.INT ?? 0)] ?? 0 : 0);
  const mainDamage = floor((mainStat === 'VIT' ? levelMod.apTank : levelMod.ap) *
    (floor((stats[attackMainStat] ?? 0) * (partyBonus ?? 1.05)) - main) / main + 100) / 100;
  const damage = 0.01 * weaponDamage * mainDamage * detDamage * tenDamage * traitDamageMultiplier *
    ((crtDamage - 1) * crtChance + 1) * (0.25 * dhtChance + 1);
  const gcd = floor(floor((1000 - floor(130 * ((SKS ?? SPS)! - sub) / div)) * 2500 / 1000) *
    (jobLevel >= 80 && statModifiers.gcd || 100) / 1000) / 100;
  const ssDamage = floor(130 * ((SKS ?? SPS)! - sub) / div + 1000) / 1000;
  return { crtChance, crtDamage, detDamage, dhtChance, tenDamage, damage, gcd, ssDamage };
}

const speedRangeCache = new Map<string, [number, number]>();

/** Returns the inclusive stat range that produces the requested centisecond GCD. */
export function speedRangeForGcd(job: G.Job, jobLevel: G.JobLevel, targetGcd: number): [number, number] {
  const cacheKey = `${job},${jobLevel},${targetGcd}`;
  const cached = speedRangeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const schema = G.jobSchemas[job];
  const levelMod = G.jobLevelModifiers[jobLevel];
  const { sub, div } = levelMod;
  const gcdFactor = (jobLevel >= 80 && schema.statModifiers?.gcd || 100) / 1000;
  let min = Infinity;
  let max = -Infinity;
  for (let speed = sub; speed <= sub + div * 3; speed++) {
    const gcdCentis = floor(floor((1000 - floor(130 * (speed - sub) / div)) * 2500 / 1000) * gcdFactor);
    if (gcdCentis === targetGcd) {
      min = Math.min(min, speed);
      max = Math.max(max, speed);
    }
  }
  const result: [number, number] = min === Infinity ? [Infinity, -Infinity] : [min, max];
  speedRangeCache.set(cacheKey, result);
  return result;
}
