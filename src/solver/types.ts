import type * as G from '../game.ts';

export type SolverMode = 'target-gcd' | 'dps';

export interface SolverInput {
  job: G.Job,
  jobLevel: G.JobLevel,
  clan: number,
  /** Item-level sync of the target content. Undefined means no sync. */
  syncLevel?: number,
  mode: SolverMode,
  /** Centiseconds. Required when mode is target-gcd. */
  targetGcd?: number,
  minItemLevel: number,
  maxItemLevel: number,
  sources?: string[],
  sourcePriority?: string[],
  bannedGearIds?: G.GearId[],
  lockedGears?: { [index: number]: G.GearId },
  foodIds?: G.GearId[],
  includeCustomizable?: boolean,
  maxResults?: number,
  /**
   * Wall-clock budget per worker in milliseconds. When exceeded the search stops early:
   * results are still the best found, just not proven optimal. Undefined means no limit.
   */
  timeLimitMs?: number,
  /**
   * Tank mitigation hard constraint: required minimum tenacity mitigation fraction
   * (e.g. 0.1 means at least 10% damage reduction). Only meaningful for tank jobs.
   */
  minTenacityMitigation?: number,
  /**
   * Mitigation-for-damage exchange rate X (the input-box percentage number): scores
   * gearsets as damage × (1 + mitigation / X).
   */
  mitigationExchange?: number,
  /** Internal parallel-search partition. Only shard.index modulo shard.count of weapon bundles is used. */
  shard?: {
    index: number,
    count: number,
  },
}

export interface SolverMateria {
  stat: G.Stat,
  grade: G.MateriaGrade,
  advanced: boolean,
}

export interface SolverGearResult {
  id: G.GearId,
  slot: number,
  materias: (SolverMateria | null)[],
  customStats?: G.Stats,
}

export interface SolverResult {
  score: number,
  damage: number,
  gcd: number,
  stats: G.Stats,
  gears: SolverGearResult[],
  foodId?: G.GearId,
}

export interface SolverProgress {
  /** Branch-and-bound tree nodes expanded so far. */
  expandedNodes: number,
  /** Complete gearsets reached so far. */
  leafNodes: number,
  /** Fixed gearsets fully evaluated (materia DP) so far. */
  exactEvaluations: number,
  /** Best exact score found so far; absent before the first feasible result. */
  incumbent?: number,
  /**
   * Valid upper bound on every unexplored branch. Once this drops at or below the
   * incumbent, the incumbent is proven optimal even though pruning verification continues.
   */
  remainingBound: number,
  /** Milliseconds since this search started. */
  elapsedMs: number,
  /** Milliseconds since search start at which the incumbent last improved. */
  lastImprovementMs?: number,
  /** Partitions fully proven so far (vendored engine progress). */
  completedGroups?: number,
  totalGroups?: number,
  /** Work-weighted completion fraction 0..1 across partitions. */
  searchFraction?: number,
}

/** Progress listener. Hooks are passed separately from SolverInput because inputs cross worker boundaries. */
export interface SolveHooks {
  onProgress?: (progress: SolverProgress) => void,
}

export interface SolveSummary {
  results: SolverResult[],
  examined: number,
  combinationCount: number,
  elapsedMs: number,
  /** True when the search hit the time limit: results are best-effort, not proven optimal. */
  timedOut?: boolean,
  /**
   * Valid upper bound on unexplored branches at the moment the search ended.
   * Meaningful only when timedOut; compare against results[0].score for the unproven gap.
   */
  remainingBound?: number,
}
