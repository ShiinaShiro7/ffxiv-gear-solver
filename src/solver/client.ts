import { buildOptimizationInput, adaptResult, finalizeResult } from './donfon.ts';
import { runOptimizationPool } from './vendor/optimizerPool.ts';
import type { GearOptimizationInput, GearOptimizationPlan, GearOptimizationResult } from './vendor/optimizer.ts';
import type { SolveSummary, SolverInput, SolverProgress, SolverResult } from './types.ts';

export interface SolverRun {
  promise: Promise<SolveSummary>,
  cancel: () => void,
}

function createSolverWorker(): Worker {
  return new Worker(new URL('./worker.ts', import.meta.url));
}

interface WorkerMessage {
  type: 'plan' | 'progress' | 'candidate' | 'result' | 'error',
  plan?: GearOptimizationPlan,
  progress?: never,
  result?: GearOptimizationResult,
  message?: string,
}

function planInWorker(input: GearOptimizationInput, shards: number): Promise<GearOptimizationPlan> {
  return new Promise((resolve, reject) => {
    const worker = createSolverWorker();
    worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
      if (event.data.type === 'plan' && event.data.plan !== undefined) {
        worker.terminate();
        resolve(event.data.plan);
      } else if (event.data.type === 'error') {
        worker.terminate();
        reject(new Error(event.data.message));
      }
    };
    worker.onerror = event => {
      worker.terminate();
      reject(new Error(event.message || '求解规划失败'));
    };
    worker.postMessage({ type: 'plan', input, shards });
  });
}

/**
 * Exact solver orchestration: a planning worker partitions the search by speed
 * contribution and food, then a worker pool proves each partition with shared
 * incumbents (the vendored don-fon engine). Results are streamed as they improve;
 * when the time limit hits, the pool is cancelled and the best streamed result
 * is returned unproven.
 */
export function solveInWorkers(
  input: SolverInput,
  workerCount?: number,
  onProgress?: (progress: SolverProgress) => void,
): SolverRun {
  const started = Date.now();
  let cancelPool: (() => void) | undefined;
  let cancelled = false;
  const promise = (async (): Promise<SolveSummary> => {
    const adapted = buildOptimizationInput(input);
    const workers = Math.max(1, workerCount ??
      Math.min(16, Math.max(4, (navigator.hardwareConcurrency || 4) - 2)));
    const plan = await planInWorker(adapted.input, workers);
    if (cancelled) throw new Error('已取消');

    let best: GearOptimizationResult | undefined = plan.heuristicResult;
    let finished = false;
    const summary = await new Promise<SolveSummary>((resolve, reject) => {
      const finish = (timedOut: boolean) => {
        if (finished) return;
        finished = true;
        const elapsedMs = Date.now() - started;
        if (best === undefined || best.empty === true) {
          resolve({ results: [], examined: 0, combinationCount: 0, elapsedMs, timedOut });
          return;
        }
        const result = finalizeResult(adaptResult(best, adapted.variants),
          input.job, input.jobLevel, adapted.input.fixedStats);
        resolve({
          results: [result],
          examined: best.exploredStates,
          combinationCount: 0,
          elapsedMs,
          timedOut,
        });
      };
      const timeLimit = input.timeLimitMs ?? 120_000;
      const timer = setTimeout(() => {
        cancelPool?.();
        finish(true);
      }, timeLimit);
      const pool = runOptimizationPool({
        input: adapted.input,
        plan,
        workerCount: workers,
        createWorker: createSolverWorker,
        isActive: () => !cancelled,
        onProgress: progress => {
          onProgress?.({
            expandedNodes: 0,
            leafNodes: 0,
            exactEvaluations: progress.states,
            incumbent: best?.damage,
            remainingBound: 0,
            elapsedMs: Date.now() - started,
            completedGroups: progress.completedGroups,
            totalGroups: progress.totalGroups,
            searchFraction: progress.searchProgress,
          });
        },
        onBest: result => {
          best = result;
        },
        onDone: result => {
          clearTimeout(timer);
          best = result;
          finish(false);
        },
        onError: message => {
          clearTimeout(timer);
          reject(new Error(message));
        },
      });
      cancelPool = pool.cancel;
    });
    return summary;
  })();
  return {
    promise,
    cancel: () => {
      cancelled = true;
      cancelPool?.();
    },
  };
}

export type { SolverResult };