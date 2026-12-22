import { buildOptimizationInput, adaptResult, optimizeGearset } from '../src/solver/donfon.ts';
import { createWasmSearchBackend } from '../src/solver/vendor/optimizerWasm.ts';
import { readFileSync } from 'node:fs';

const backend = await createWasmSearchBackend(readFileSync('src/solver/vendor/optimizerSearch.wasm'));

async function run(label, input) {
  const adapted = buildOptimizationInput(input);
  const t0 = Date.now();
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => optimizeGearset(adapted.input, undefined, backend)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('TIMEOUT 120s')), 120000)),
    ]);
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`${label}: ${elapsed}s damage=${result.damage?.toFixed(5)} tenMit=${result.tenacityMitigation} food=${result.food?.name ?? 'none'}`);
    return result;
  } catch (error) {
    console.log(`${label}: FAILED ${error.message}`);
    return undefined;
  }
}

// The sync-hell case: WAR level 70 sync 375, full pool, gcd 2.50 — our solver timed out at >7min.
await run('war-375-sync gcd2.50', {
  job: 'WAR', jobLevel: 70, clan: 0, mode: 'target-gcd', targetGcd: 250,
  minItemLevel: 350, maxItemLevel: 795, syncLevel: 375,
});
// Tank mitigation hard constraint.
await run('war-100 gcd2.45 minMit10', {
  job: 'WAR', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 245,
  minItemLevel: 780, maxItemLevel: 795, minTenacityMitigation: 0.10,
});
// Tank tradeoff.
await run('pld-100 gcd2.42 tradeoff5', {
  job: 'PLD', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 242,
  minItemLevel: 780, maxItemLevel: 795, mitigationExchange: 5,
});
// SAM loose window 2.50 — the loose-window killer.
await run('sam-100 gcd2.50 loose', {
  job: 'SAM', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 250,
  minItemLevel: 780, maxItemLevel: 795,
});