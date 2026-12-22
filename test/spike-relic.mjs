import { buildOptimizationInput, adaptResult, optimizeGearset } from '../src/solver/donfon.ts';
import { createWasmSearchBackend } from '../src/solver/vendor/optimizerWasm.ts';
import { readFileSync } from 'node:fs';

const backend = await createWasmSearchBackend(readFileSync('src/solver/vendor/optimizerSearch.wasm'));

// Level 90 SAM, 640-665: manderville majestic (665) relic should be competitive.
const input = {
  job: 'SAM', jobLevel: 90, clan: 0, mode: 'target-gcd', targetGcd: 214,
  minItemLevel: 640, maxItemLevel: 665, includeCustomizable: true,
};
const adapted = buildOptimizationInput(input);
const relicCount = [...adapted.variants.values()].filter(v => v.customStats !== undefined).length;
console.log(`gears=${adapted.input.gears.length} relicVariants=${relicCount}`);
const t0 = Date.now();
const result = optimizeGearset(adapted.input, undefined, backend);
console.log(`solve: ${((Date.now()-t0)/1000).toFixed(1)}s damage=${result.damage.toFixed(5)}`);
const adapted2 = adaptResult(result, adapted.variants);
const relicPick = adapted2.gears.find(g => g.customStats !== undefined);
console.log('relic picked:', relicPick ? `slot ${relicPick.slot} id ${relicPick.id} custom=${JSON.stringify(relicPick.customStats)}` : 'NO');
console.log('weapon melds:', JSON.stringify(adapted2.gears.find(g => g.slot === 13 || g.slot === 1)?.materias?.map(m => m ? `${m.stat}${m.grade}` : null)));