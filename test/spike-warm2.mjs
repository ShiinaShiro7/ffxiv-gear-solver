import { buildOptimizationInput, optimizeGearset } from '../src/solver/donfon.ts';
import { createWasmSearchBackend } from '../src/solver/vendor/optimizerWasm.ts';
import { readFileSync } from 'node:fs';

const backend = await createWasmSearchBackend(readFileSync('src/solver/vendor/optimizerSearch.wasm'));
backend.warmStartMinimumWork = 10_000_000_000;

async function run(label, input) {
  const adapted = buildOptimizationInput(input);
  const t0 = Date.now();
  try {
    const result = optimizeGearset(adapted.input, undefined, backend);
    console.log(`${label}: ${((Date.now()-t0)/1000).toFixed(1)}s damage=${result.damage?.toFixed(5)} tenMit=${result.tenacityMitigation}`);
  } catch (e) {
    console.log(`${label}: ${((Date.now()-t0)/1000).toFixed(1)}s ERROR: ${e.message.slice(0, 60)}`);
  }
}

// Genuine loose window: BLM can actually hit 2.50.
await run('blm-100 gcd2.50 loose', {
  job: 'BLM', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 250,
  minItemLevel: 780, maxItemLevel: 795,
});
// Tank mitigation hard constraint — took 132s without warm start.
await run('war-100 gcd2.45 minMit10', {
  job: 'WAR', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 245,
  minItemLevel: 780, maxItemLevel: 795, minTenacityMitigation: 0.10,
});
// Tank tradeoff.
await run('pld-100 gcd2.42 tradeoff5', {
  job: 'PLD', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 242,
  minItemLevel: 780, maxItemLevel: 795, mitigationExchange: 5,
});