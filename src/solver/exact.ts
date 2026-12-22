import * as G from '../game.ts';
import { generateCandidates, generateFoodCandidates } from './candidates.ts';
import { createFixedContext, solveFixedGearset } from './fixed.ts';
import { reconstructFastMateria } from './fast.ts';
import { statOfVectorIndex, V_CRT, V_DET, V_DHT, V_SPD, V_TEN } from './materia.ts';
import { solverResultKey } from './dedupe.ts';
import { iterateUpperGearsets } from './upper.ts';
import type { UpperSearchControl } from './upper.ts';
import type { FixedEvaluation } from './fixed.ts';
import type { GearBundle } from './candidates.ts';
import type { SolveHooks, SolverInput, SolverResult, SolveSummary } from './types.ts';

export function buildSolverResult(
  input: SolverInput,
  evaluation: FixedEvaluation,
  bundles: GearBundle[],
): SolverResult {
  const gearsFlat = bundles.flatMap(bundle => bundle.gears.map((gear, index) => ({
    gear,
    slot: bundle.slots[index],
  })));
  const solverGears = gearsFlat.map(entry => entry.gear);
  const materiaOptions = reconstructFastMateria(evaluation.layers, solverGears, evaluation.terminalStateIndex);
  const gears = gearsFlat.map(({ gear, slot }, index) => ({
    id: gear.data.id,
    slot,
    customStats: gear.customStats,
    materias: materiaOptions[index].statIndexes.map((statIndex, slotIndex) => {
      let grade = materiaOptions[index].grades[slotIndex];
      if (evaluation.speedTuning !== undefined && statIndex === V_SPD) {
        const assignment = evaluation.speedTuning.assignments[index];
        const speedPosition = assignment.speedPositions.indexOf(slotIndex);
        const tunedGrade = speedPosition === -1 ? undefined : assignment.grades[speedPosition];
        if (tunedGrade === undefined) return null;
        grade = tunedGrade;
      }
      return {
        stat: statOfVectorIndex(input.job, statIndex)!,
        grade,
        advanced: slotIndex >= gear.data.materiaSlot,
      };
    }),
  }));
  const schema = G.jobSchemas[input.job];
  const attackStat = schema.mainStat === 'VIT' ? 'STR' : schema.mainStat!;
  const stats: G.Stats = { [attackStat]: evaluation.attack };
  const vectorStats = [V_CRT, V_DET, V_DHT, V_SPD, V_TEN];
  for (const index of vectorStats) {
    const stat = statOfVectorIndex(input.job, index)!;
    if (schema.stats.includes(stat)) stats[stat] = evaluation.vector[index];
  }
  return {
    score: evaluation.score,
    damage: evaluation.damage,
    gcd: evaluation.gcd,
    stats,
    gears,
    foodId: evaluation.food?.id,
  };
}

function insertResult(top: SolverResult[], result: SolverResult, maxResults: number): void {
  const resultKey = solverResultKey(result);
  const duplicateIndex = top.findIndex(existing => solverResultKey(existing) === resultKey);
  if (duplicateIndex !== -1) {
    if (result.score <= top[duplicateIndex].score) return;
    top.splice(duplicateIndex, 1);
  }
  if (top.length >= maxResults && result.score <= top[top.length - 1].score) return;
  let position = top.length;
  while (position > 0 && result.score > top[position - 1].score) position--;
  top.splice(position, 0, result);
  if (top.length > maxResults) top.length = maxResults;
}

/**
 * Exact branch-and-bound solve. The aggregate materia relaxation is a valid upper bound.
 * Gearsets are visited strongest-first locally, while the mutable Top-N threshold prunes
 * complete subtrees inside the lazy enumeration.
 */
export function solveExact(input: SolverInput, hooks?: SolveHooks): SolveSummary {
  const started = Date.now();
  const candidates = generateCandidates(input);
  const foodData = generateFoodCandidates(input);
  const context = createFixedContext(input, foodData);
  const maxResults = input.maxResults ?? 10;
  const top: SolverResult[] = [];
  let exactEvaluations = 0;
  let lastImprovementMs: number | undefined;

  const control: UpperSearchControl = { minimumScore: 0 };
  let lastEmit = 0;
  const emitProgress = (force = false) => {
    if (hooks?.onProgress === undefined) return;
    const now = Date.now();
    if (!force && now - lastEmit < 200) return;
    lastEmit = now;
    hooks.onProgress({
      expandedNodes: control.expandedNodes ?? 0,
      leafNodes: control.leafNodes ?? 0,
      exactEvaluations,
      incumbent: top[0]?.score,
      remainingBound: control.remainingBound ?? Number.POSITIVE_INFINITY,
      elapsedMs: now - started,
      lastImprovementMs,
    });
  };
  let boundAtAbort: number | undefined;
  const checkTimeLimit = () => {
    if (control.aborted === true) return;
    if (input.timeLimitMs !== undefined && Date.now() - started >= input.timeLimitMs) {
      // Snapshot the frontier bound now: unwinding the recursion would otherwise erase it,
      // and it is exactly the valid bound on everything not yet explored.
      boundAtAbort = control.remainingBound;
      control.aborted = true;
    }
  };
  control.pulse = () => {
    checkTimeLimit();
    emitProgress();
  };

  const upper = iterateUpperGearsets(input, candidates, context, foodData, control);
  for (const entry of upper) {
    checkTimeLimit();
    if (control.aborted === true) break;
    if (entry.upperScore <= control.minimumScore) continue;
    const evaluation = solveFixedGearset(input, context, entry.bundles);
    exactEvaluations++;
    if (evaluation !== undefined) {
      const previousBest = top[0]?.score;
      insertResult(top, buildSolverResult(input, evaluation, entry.bundles), maxResults);
      if (top[0] !== undefined && top[0].score !== previousBest) {
        lastImprovementMs = Date.now() - started;
      }
    }
    control.minimumScore = top.length >= maxResults ? top[top.length - 1].score : 0;
    emitProgress();
  }
  emitProgress(true);

  return {
    results: top,
    examined: exactEvaluations,
    combinationCount: candidates.combinationCount,
    elapsedMs: Date.now() - started,
    timedOut: control.aborted === true ? true : undefined,
    remainingBound: control.aborted === true ? boundAtAbort ?? Number.POSITIVE_INFINITY : undefined,
  };
}
