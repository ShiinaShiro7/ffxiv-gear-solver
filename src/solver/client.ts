import { generateCandidates } from './candidates.ts';
import { dedupeResults } from './dedupe.ts';
import type { SolveSummary, SolverInput, SolverProgress, SolverResult } from './types.ts';

interface WorkerResponse {
  requestId: number,
  type: 'done' | 'error' | 'progress',
  summary?: SolveSummary,
  progress?: SolverProgress,
  message?: string,
}

export interface SolverRun {
  promise: Promise<SolveSummary>,
  cancel: () => void,
}

function compareResults(a: SolverResult, b: SolverResult): number {
  return b.score - a.score;
}

/**
 * Runs independent exact branch-and-bound searches over disjoint weapon-candidate shards.
 * Keeping maxResults in every shard is sufficient: any global Top-N entry is also a Top-N
 * entry of the shard containing it.
 */
export function solveInWorkers(
  input: SolverInput,
  shardCount?: number,
  onProgress?: (progress: SolverProgress) => void,
): SolverRun {
  let estimatedCombinations = 0;
  if (shardCount === undefined) {
    try {
      estimatedCombinations = generateCandidates(input).combinationCount;
    } catch {
      estimatedCombinations = 0;
    }
  }
  // Small searches do not parallelize well: every shard repeats candidate generation and
  // most of the non-weapon branch-and-bound work, which can cost more than it saves.
  // For large searches scale with the machine: leave two logical threads for the UI and
  // system, and cap at 16 — beyond physical core counts extra workers only add startup
  // and memory cost. hardwareConcurrency reports logical threads, so hyperthreading
  // already gives this formula some slack.
  const defaultWorkerCount = estimatedCombinations > 100_000 ?
    Math.min(16, Math.max(4, (navigator.hardwareConcurrency || 4) - 2)) : 1;
  const workerCount = Math.max(1, shardCount ?? defaultWorkerCount);
  const started = Date.now();
  const workers: Worker[] = [];
  let cancelled = false;
  let completed = 0;
  let examined = 0;
  let combinationCount = 0;
  const results: SolverResult[] = [];
  const shardProgress: (SolverProgress | undefined)[] = new Array(workerCount).fill(undefined);
  const shardDone: boolean[] = new Array(workerCount).fill(false);
  const shardTimedOut: boolean[] = new Array(workerCount).fill(false);
  const shardRemainingBounds: (number | undefined)[] = new Array(workerCount).fill(undefined);
  let aggregateIncumbent: number | undefined;
  let aggregateImprovementMs: number | undefined;

  const emitAggregateProgress = () => {
    if (onProgress === undefined) return;
    let expandedNodes = 0;
    let leafNodes = 0;
    let exactEvaluations = 0;
    let incumbent: number | undefined;
    let remainingBound = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < workerCount; index++) {
      const progress = shardProgress[index];
      if (progress === undefined) continue;
      expandedNodes += progress.expandedNodes;
      leafNodes += progress.leafNodes;
      exactEvaluations += progress.exactEvaluations;
      if (progress.incumbent !== undefined &&
          (incumbent === undefined || progress.incumbent > incumbent)) {
        incumbent = progress.incumbent;
      }
      if (!shardDone[index] && progress.remainingBound > remainingBound) {
        remainingBound = progress.remainingBound;
      }
    }
    // A shard that has not reported yet still has all of its work ahead; without its
    // bound the aggregate would be optimistically low, so treat the search as unbounded
    // until every active shard reported at least once.
    for (let index = 0; index < workerCount; index++) {
      if (!shardDone[index] && shardProgress[index] === undefined) {
        remainingBound = Number.POSITIVE_INFINITY;
        break;
      }
    }
    if (incumbent !== undefined &&
        (aggregateIncumbent === undefined || incumbent > aggregateIncumbent)) {
      aggregateIncumbent = incumbent;
      aggregateImprovementMs = Date.now() - started;
    }
    onProgress({
      expandedNodes,
      leafNodes,
      exactEvaluations,
      incumbent,
      remainingBound,
      elapsedMs: Date.now() - started,
      lastImprovementMs: aggregateImprovementMs,
    });
  };

  const promise = new Promise<SolveSummary>((resolve, reject) => {
    const finishIfReady = () => {
      if (completed !== workerCount) return;
      const maxResults = input.maxResults ?? 10;
      const anyTimedOut = shardTimedOut.some(flag => flag);
      resolve({
        results: dedupeResults(results.sort(compareResults)).slice(0, maxResults),
        examined,
        combinationCount,
        elapsedMs: Date.now() - started,
        timedOut: anyTimedOut ? true : undefined,
        remainingBound: anyTimedOut ?
          Math.max(...shardRemainingBounds.map(bound => bound ?? Number.NEGATIVE_INFINITY)) : undefined,
      });
    };
    const fail = (error: Error) => {
      for (const worker of workers) worker.terminate();
      reject(error);
    };

    for (let index = 0; index < workerCount; index++) {
      const worker = new Worker(new URL('./worker.ts', import.meta.url));
      workers.push(worker);
      worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
        if (cancelled) return;
        const response = event.data;
        if (response.type === 'progress') {
          shardProgress[response.requestId] = response.progress!;
          emitAggregateProgress();
          return;
        }
        shardDone[response.requestId] = true;
        worker.terminate();
        if (response.type === 'error') {
          fail(new Error(response.message ?? '求解器 worker 失败'));
          return;
        }
        const summary = response.summary!;
        examined += summary.examined;
        combinationCount += summary.combinationCount;
        results.push(...summary.results);
        shardTimedOut[response.requestId] = summary.timedOut === true;
        shardRemainingBounds[response.requestId] = summary.remainingBound;
        completed++;
        emitAggregateProgress();
        finishIfReady();
      };
      worker.onerror = event => {
        if (!cancelled) fail(new Error(event.message || '求解器 worker 失败'));
      };
      worker.postMessage({
        requestId: index,
        input: { ...input, shard: { index, count: workerCount } },
      });
    }
  });

  return {
    promise,
    cancel: () => {
      cancelled = true;
      for (const worker of workers) worker.terminate();
    },
  };
}
