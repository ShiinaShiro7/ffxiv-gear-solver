import { solveFlat } from './searchFlat.ts';
import type { SolverInput } from './types.ts';

interface SolveRequest {
  requestId: number,
  input: SolverInput,
}

(globalThis as any).onmessage = (event: MessageEvent<SolveRequest>) => {
  const { requestId, input } = event.data;
  const started = Date.now();
  try {
    const summary = solveFlat(input, {
      onProgress: progress => {
        (globalThis as any).postMessage({ requestId, type: 'progress', progress });
      },
    });
    (globalThis as any).postMessage({ requestId, type: 'done', summary });
  } catch (error) {
    (globalThis as any).postMessage({
      requestId,
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
      elapsedMs: Date.now() - started,
    });
  }
};
