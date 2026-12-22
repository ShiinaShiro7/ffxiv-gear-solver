import { buildOptimizationInput, adaptResult, optimizeGearset } from '../src/solver/donfon.ts';
import { calculateEffects } from '../src/solver/calculate.ts';
import { createWasmSearchBackend } from '../src/solver/vendor/optimizerWasm.ts';
import { readFileSync } from 'node:fs';

const input = {
  job: 'SAM', jobLevel: 100, clan: 0,
  mode: 'target-gcd', targetGcd: 217,
  minItemLevel: 780, maxItemLevel: 795,
};

console.log('building input...');
const t0 = Date.now();
const adapted = buildOptimizationInput(input);
console.log(`input built in ${Date.now() - t0}ms: ${adapted.input.gears.length} gears, ${adapted.input.foods.length} foods, slots=${adapted.input.slots.join(',')}`);

const t1 = Date.now();
let lastProgress = 0;
const wasmBytes = readFileSync('src/solver/vendor/optimizerSearch.wasm');
const backend = await createWasmSearchBackend(wasmBytes);
console.log('wasm backend loaded');
const result = optimizeGearset(adapted.input, progress => {
  if (Date.now() - lastProgress > 5000) {
    lastProgress = Date.now();
    console.log(`  progress: groups ${progress.completedGroups}/${progress.totalGroups} states=${progress.states}`);
  }
});
const elapsed = Date.now() - t1;
console.log(`\nsolve: ${elapsed}ms  damage=${result.damage} score=${result.score} empty=${result.empty} explored=${result.exploredStates}`);
console.log(`food: ${result.food?.name}  tenMit=${result.tenacityMitigation}`);

// Cross-check with our calculateEffects oracle on the final stats.
const baseStats = adapted.input.fixedStats;
const ours = calculateEffects('SAM', 100, result.stats, baseStats);
console.log(`\ncross-check: their damage=${result.damage}  ours=${ours?.damage}  gcd=${ours?.gcd}`);
console.log(`damage diff: ${ours ? Math.abs(result.damage - ours.damage).toExponential(3) : "n/a"}`);

const adaptedResult = adaptResult(result, adapted.variants);
console.log(`\ngears: ${adaptedResult.gears.length} pieces`);
for (const gear of adaptedResult.gears.slice(0, 3)) {
  console.log(`  slot ${gear.slot}: id=${gear.id} melds=${gear.materias.filter(Boolean).length} custom=${gear.customStats ? 'yes' : 'no'}`);
}
console.log(`expected damage reference: 103.016 (our solver exact)`);