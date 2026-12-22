import { generateCandidates, generateFoodCandidates } from '../src/solver/candidates.ts';
import { solveExact, buildSolverResult } from '../src/solver/exact.ts';
import { createFixedContext, solveFixedGearset } from '../src/solver/fixed.ts';

function solveBruteforce(input) {
  const candidates = generateCandidates(input);
  const foodData = generateFoodCandidates(input);
  const context = createFixedContext(input, foodData);
  let best;
  let evaluations = 0;
  const chosen = [];
  const visit = index => {
    if (index === candidates.groups.length) {
      const evaluation = solveFixedGearset(input, context, chosen);
      evaluations++;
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
  return { best, evaluations, combinationCount: candidates.combinationCount };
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
    name: 'SAM target-gcd reduced',
    input: {
      job: 'SAM', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 200,
      minItemLevel: 790, maxItemLevel: 795, lockedGears: samLocks, maxResults: 1,
    },
  },
  {
    name: 'SAM dps reduced',
    input: {
      job: 'SAM', jobLevel: 100, clan: 0, mode: 'dps',
      minItemLevel: 790, maxItemLevel: 795, lockedGears: samLocks, maxResults: 1,
    },
  },
  {
    name: 'PLD target-gcd reduced',
    input: {
      job: 'PLD', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 228,
      minItemLevel: 790, maxItemLevel: 795, lockedGears: pldLocks, maxResults: 1,
    },
  },
  {
    name: 'PLD dps reduced',
    input: {
      job: 'PLD', jobLevel: 100, clan: 0, mode: 'dps',
      minItemLevel: 790, maxItemLevel: 795, lockedGears: pldLocks, maxResults: 1,
    },
  },
];

let failed = false;
for (const testCase of cases) {
  const exact = solveExact(testCase.input);
  const brute = solveBruteforce(testCase.input);
  const exactBest = exact.results[0];
  const bruteBest = brute.best && buildSolverResult(testCase.input, brute.best.evaluation, brute.best.bundles);
  if (exactBest === undefined || bruteBest === undefined) {
    if (exactBest === bruteBest) {
      console.log(`${testCase.name}: ok (both infeasible)`);
      continue;
    }
    console.error(`${testCase.name}: feasibility mismatch exact=${exactBest !== undefined} brute=${bruteBest !== undefined}`);
    failed = true;
    continue;
  }
  const difference = Math.abs(exactBest.score - bruteBest.score);
  const gcdMismatch = Math.round(exactBest.gcd * 100) !== Math.round(bruteBest.gcd * 100);
  if (difference > 1e-9 || gcdMismatch) {
    failed = true;
    console.error(`${testCase.name}: mismatch exact=${exactBest.score}/${exactBest.gcd} brute=${bruteBest.score}/${bruteBest.gcd}`);
  } else {
    console.log(`${testCase.name}: ok score=${exactBest.score}, gcd=${exactBest.gcd}, combinations=${brute.combinationCount}, bruteEvals=${brute.evaluations}, exactEvals=${exact.examined}`);
  }
}
if (failed) process.exit(1);
