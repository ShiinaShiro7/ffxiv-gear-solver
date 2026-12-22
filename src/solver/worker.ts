import { materializeOptimizationCandidate, optimizeGearset, planGearOptimization } from './vendor/optimizer.ts';
import type { GearOptimizationInput, OptimizerSearchBackend } from './vendor/optimizer.ts';
import { createWasmSearchBackend } from './vendor/optimizerWasm.ts';

/* eslint-disable no-restricted-globals */

export type SolverWorkerRequest =
  { type: 'plan', input: GearOptimizationInput, shards?: number } |
  { type: 'optimize', input: GearOptimizationInput };

let wasmBackend: Promise<OptimizerSearchBackend> | undefined;
function loadWasmBackend(): Promise<OptimizerSearchBackend> {
  wasmBackend ??= (async () => {
    const response = await fetch(new URL('./vendor/optimizerSearch.wasm', import.meta.url));
    if (!response.ok) throw new Error(`无法加载求解引擎 (${response.status})，请刷新页面重试。`);
    return createWasmSearchBackend(await response.arrayBuffer());
  })().catch(error => {
    wasmBackend = undefined;
    throw error;
  });
  return wasmBackend;
}

self.onmessage = async (event: MessageEvent<SolverWorkerRequest>) => {
  const { input } = event.data;
  try {
    const native = await loadWasmBackend();
    // Warm-start with a bounded search before the full proof whenever the estimated
    // work is large (the wasm-warm mode in the source project). Crucial for hard inputs.
    native.warmStartMinimumWork = 10_000_000_000;
    if (event.data.type === 'plan') {
      native.candidateShardCount = event.data.shards ?? 1;
      const plan = planGearOptimization(input, native);
      self.postMessage({ type: 'plan', plan });
      return;
    }
    // Wrap the backend so incumbent improvements stream out mid-search: the pool
    // shares them across partitions, and the UI can show progress results.
    const backend: OptimizerSearchBackend = (task, report) => native({
      ...task,
      onCandidate: candidate => {
        try {
          const result = materializeOptimizationCandidate(task.input, candidate);
          if (result !== undefined) self.postMessage({ type: 'candidate', result });
        } catch {
          // Streaming is best-effort; the final result message is authoritative.
        }
        task.onCandidate?.(candidate);
      },
    }, report);
    Object.assign(backend, native);
    const result = optimizeGearset(input, progress => {
      self.postMessage({ type: 'progress', progress });
    }, backend);
    self.postMessage({ type: 'result', result });
  } catch (error) {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
};

export {};