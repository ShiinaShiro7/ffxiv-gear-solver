import * as G from '../game.ts';

export const V_CRT = 0;
export const V_DET = 1;
export const V_DHT = 2;
export const V_SPD = 3;
export const V_TEN = 4;
export const VECTOR_SIZE = 5;
export type StatVector = [number, number, number, number, number];

export function zeroVector(): StatVector {
  return [0, 0, 0, 0, 0];
}

export function speedStatOf(job: G.Job): 'SKS' | 'SPS' {
  return G.jobSchemas[job].stats.includes('SPS') ? 'SPS' : 'SKS';
}

export function statOfVectorIndex(job: G.Job, index: number): G.Stat | undefined {
  switch (index) {
    case V_CRT: return 'CRT';
    case V_DET: return 'DET';
    case V_DHT: return 'DHT';
    case V_SPD: return speedStatOf(job);
    case V_TEN: return 'TEN';
    default: return undefined;
  }
}

export function vectorIndexOfStat(job: G.Job, stat: G.Stat): number | undefined {
  if (stat === 'CRT') return V_CRT;
  if (stat === 'DET') return V_DET;
  if (stat === 'DHT') return V_DHT;
  if (stat === 'TEN') return V_TEN;
  if (stat === speedStatOf(job)) return V_SPD;
  return undefined;
}

export function vectorKey(vector: number[]): string {
  return vector.join(',');
}

function concretizeStat(job: G.Job, stat: G.Stat): G.Stat {
  if (stat === 'main') return G.jobSchemas[job].mainStat!;
  if (stat === 'secondary') return G.jobSchemas[job].secondaryStat!;
  return stat;
}

/**
 * Mirrors the item-level-sync rules of the original app (stores/Gear.ts):
 * explicit sync below the gear level syncs to that level; otherwise, when the content
 * level is below the equip requirement, the gear syncs to that level's item level and
 * materia stop working even if the stats themselves do not shrink.
 */
export function resolveSyncedLevel(
  gear: G.Gear,
  jobLevel: G.JobLevel,
  syncLevel?: number,
): number | undefined {
  let syncCap = syncLevel ?? Infinity;
  if (gear.equipLevelVariable) {
    syncCap = Math.min(syncCap, G.syncLevelOfJobLevels[jobLevel]);
  }
  if (syncCap < gear.level) return syncCap;
  if (jobLevel < gear.equipLevel) {
    return Math.min(gear.level, G.syncLevelOfJobLevels[jobLevel]);
  }
  return undefined;
}

/**
 * Effective gear stats exactly as the original app computes them: bare stats plus custom
 * allocations, capped per-stat when synced, with unconditional/conditional bonus stats
 * added afterwards. Materia are never included here.
 */
export function effectiveGearStats(
  gear: G.Gear,
  job: G.Job,
  customStats?: G.Stats,
  syncedLevel?: number,
): G.Stats {
  const stats: G.Stats = {};
  for (const [stat, value] of Object.entries(gear.stats) as G.StatPairs) {
    stats[concretizeStat(job, stat)] = value;
  }
  if (customStats !== undefined) Object.assign(stats, customStats);
  if (syncedLevel !== undefined) {
    const caps = G.getCaps(gear, syncedLevel);
    for (const [stat, value] of Object.entries(stats) as G.StatPairs) {
      stats[stat] = Math.min(value, caps[stat] ?? value);
    }
  }
  if (gear.bonusStats !== undefined &&
      (gear.bonusType === 9 && syncedLevel === 700 || gear.bonusType === 11)) {
    for (const [stat, value] of Object.entries(gear.bonusStats) as G.StatPairs) {
      const concrete = concretizeStat(job, stat);
      stats[concrete] = (stats[concrete] ?? 0) + value;
    }
  }
  return stats;
}

export function baseVectorFromStats(stats: G.Stats, job: G.Job): StatVector {
  const vector = zeroVector();
  for (const [stat, value] of Object.entries(stats) as G.StatPairs) {
    const index = vectorIndexOfStat(job, stat);
    if (index !== undefined) vector[index] += value;
  }
  return vector;
}

export function baseVectorOf(gear: G.Gear, job: G.Job, customStats?: G.Stats): StatVector {
  return baseVectorFromStats(effectiveGearStats(gear, job, customStats), job);
}

export function meldableStatIndexes(job: G.Job): number[] {
  const schema = G.jobSchemas[job];
  const result = [V_CRT, V_DET, V_DHT, V_SPD];
  if (schema.secondaryStat === 'TEN') result.push(V_TEN);
  return result.sort((a, b) => a - b);
}

export function legalMateriaGrades(gear: G.Gear, slotIndex: number): G.MateriaGrade[] {
  const canRestricted = slotIndex <= gear.materiaSlot && gear.level >= 290;
  return G.materiaGrades.filter(grade => {
    if (gear.level < G.materiaGradeRequiredLevels[grade - 1]) return false;
    return canRestricted || !G.materiaGradeIsRestricted[grade];
  });
}

function highestMateriaGrade(gear: G.Gear, slotIndex: number): G.MateriaGrade | undefined {
  return legalMateriaGrades(gear, slotIndex)[0];
}

export interface MeldOption {
  /** Total substat contribution of this gear, including base/custom substats and capped materia gains. */
  vector: StatVector,
  /** Effective capped materia gains, without base stats. */
  gains: StatVector,
  statIndexes: number[],
  grades: G.MateriaGrade[],
}

function effectiveGains(
  gear: G.Gear,
  job: G.Job,
  base: StatVector,
  rawGains: StatVector,
): StatVector {
  const caps = G.getCaps(gear);
  const gains = zeroVector();
  for (let index = 0; index < VECTOR_SIZE; index++) {
    const stat = statOfVectorIndex(job, index);
    if (stat === undefined) continue;
    const cap = caps[stat] ?? 0;
    const baseValue = base[index];
    gains[index] = Math.min(baseValue + rawGains[index], Math.max(baseValue, cap)) - baseValue;
  }
  return gains;
}

function isDominated(vectorA: number[], vectorB: number[]): boolean {
  let strictly = false;
  for (let i = 0; i < vectorA.length; i++) {
    if (vectorB[i] < vectorA[i]) return false;
    if (vectorB[i] > vectorA[i]) strictly = true;
  }
  return strictly;
}

/** Enumerates non-dominated full-meld options using the highest legal grade in every slot. */
export function enumerateMeldOptions(gear: G.Gear, job: G.Job, customStats?: G.Stats): MeldOption[] {
  const slotCount = gear.materiaAdvanced ? 5 : gear.materiaSlot;
  const base = baseVectorOf(gear, job, customStats);
  if (slotCount <= 0) {
    return [{ vector: base, gains: zeroVector(), statIndexes: [], grades: [] }];
  }
  const statIndexes = meldableStatIndexes(job);
  const grades: (G.MateriaGrade | undefined)[] = [];
  for (let i = 0; i < slotCount; i++) grades.push(highestMateriaGrade(gear, i));
  if (grades.some(grade => grade === undefined) || statIndexes.length === 0) {
    return [{ vector: base, gains: zeroVector(), statIndexes: [], grades: [] }];
  }

  const deduped = new Map<string, MeldOption>();
  const current: number[] = new Array(slotCount);
  const visit = (position: number) => {
    if (position === slotCount) {
      const rawGains = zeroVector();
      const actualGrades: G.MateriaGrade[] = [];
      for (let i = 0; i < slotCount; i++) {
        const statIndex = current[i];
        const stat = statOfVectorIndex(job, statIndex)!;
        const grade = grades[i]!;
        rawGains[statIndex] += G.materias[stat]![grade - 1];
        actualGrades.push(grade);
      }
      const gains = effectiveGains(gear, job, base, rawGains);
      const vector = base.map((value, index) => value + gains[index]) as StatVector;
      const key = vectorKey(vector);
      if (!deduped.has(key)) {
        deduped.set(key, {
          vector,
          gains,
          statIndexes: current.slice(),
          grades: actualGrades,
        });
      }
      return;
    }
    for (const statIndex of statIndexes) {
      current[position] = statIndex;
      visit(position + 1);
    }
  };
  visit(0);

  const options = [...deduped.values()];
  return options.filter(option =>
    !options.some(other => other !== option && isDominated(option.vector, other.vector)));
}

/** Counts the number of speed materia slots in an option. */
export function speedMateriaCount(option: MeldOption): number {
  return option.statIndexes.filter(index => index === V_SPD).length;
}
