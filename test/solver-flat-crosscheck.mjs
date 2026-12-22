import { generateCandidates, generateFoodCandidates } from '../src/solver/candidates.ts';
import { createFixedContext, solveFixedGearset } from '../src/solver/fixed.ts';
import { solveFlat } from '../src/solver/searchFlat.ts';
import { buildSolverResult } from '../src/solver/exact.ts';

function solveBruteforce(input) {
  const candidates = generateCandidates(input);
  const foodData = generateFoodCandidates(input);
  const context = createFixedContext(input, foodData);
  let best;
  const chosen = [];
  const visit = index => {
    if (index === candidates.groups.length) {
      const evaluation = solveFixedGearset(input, context, chosen);
      if (evaluation !== undefined && (best === undefined || evaluation.score > best.evaluation.score)) {
        best = { evaluation, bundles: chosen.slice() };
      }
      return;
    }
    for (const bundle of candidates.groups[index].bundles) {
      chosen.push(bundle);
      visit(index + 1);
      chosen.pop();
    }
  };
  visit(0);
  return { best, combinationCount: candidates.combinationCount };
}

const samLocks = {
  4: 49614, 5: 49692, 7: 49693, 8: 49694,
  9: 49639, 10: 49721, 11: 49726, 12: 49654, [-12]: 49731,
};
const pldLocks = {
  4: 49604, 5: 49682, 7: 49683, 8: 49684,
  9: 49715, 10: 49643, 11: 49725, 12: 49653, [-12]: 49730,
};

const cases = [
  {
    name: 'SAM target-gcd',
    input: {
      job: 'SAM', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 200,
      minItemLevel: 790, maxItemLevel: 795, lockedGears: samLocks, maxResults: 1,
    },
  },
  {
    name: 'SAM dps',
    input: {
      job: 'SAM', jobLevel: 100, clan: 0, mode: 'dps',
      minItemLevel: 790, maxItemLevel: 795, lockedGears: samLocks, maxResults: 1,
    },
  },
  {
    name: 'PLD target-gcd',
    input: {
      job: 'PLD', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 228,
      minItemLevel: 790, maxItemLevel: 795, lockedGears: pldLocks, maxResults: 1,
    },
  },
  {
    name: 'PLD dps',
    input: {
      job: 'PLD', jobLevel: 100, clan: 0, mode: 'dps',
      minItemLevel: 790, maxItemLevel: 795, lockedGears: pldLocks, maxResults: 1,
    },
  },
];

let failed = false;
for (const testCase of cases) {
  const flat = solveFlat(testCase.input);
  const brute = solveBruteforce(testCase.input);
  const flatBest = flat.results[0];
  const bruteBest = brute.best && buildSolverResult(testCase.input, brute.best.evaluation, brute.best.bundles);
  if (flatBest === undefined || bruteBest === undefined) {
    if ((flatBest === undefined) === (bruteBest === undefined)) {
      console.log(`${testCase.name}: ok (both infeasible)`);
      continue;
    }
    console.log(`${testCase.name}: FAIL feasibility mismatch flat=${flatBest !== undefined} brute=${bruteBest !== undefined}`);
    failed = true;
    continue;
  }
  const scoreMatch = Math.abs(flatBest.score - bruteBest.score) < 1e-6;
  console.log(`${testCase.name}: flat=${flatBest.score.toFixed(6)} brute=${bruteBest.score.toFixed(6)} ${scoreMatch ? 'ok' : 'FAIL'}`);
  if (!scoreMatch) {
    failed = true;
    console.log('  flat gears:', flatBest.gears.map(g => `${g.id}[${g.materias.map(m => m?.stat ?? '-').join('')}]`).join(' '));
    console.log('  brute gears:', bruteBest.gears.map(g => `${g.id}[${g.materias.map(m => m?.stat ?? '-').join('')}]`).join(' '));
  }
}
process.exit(failed ? 1 : 0);