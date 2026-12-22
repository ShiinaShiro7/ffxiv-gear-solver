import { generateCandidates, generateFoodCandidates } from '../src/solver/candidates.ts';
import { solveExact } from '../src/solver/exact.ts';
import { createFixedContext, solveFixedGearset } from '../src/solver/fixed.ts';
import { upperBoundGearsets } from '../src/solver/upper.ts';

const baseInput = {
  job: 'SAM',
  jobLevel: 100,
  clan: 0,
  minItemLevel: 790,
  maxItemLevel: 795,
  maxResults: 1,
};

function bruteForceBest(input) {
  const candidates = generateCandidates(input);
  const foodData = generateFoodCandidates(input);
  const context = createFixedContext(input, foodData);
  const entries = upperBoundGearsets(input, candidates, context, foodData);
  let best;
  let feasible = 0;
  for (const entry of entries) {
    const evaluation = solveFixedGearset(input, context, entry.bundles);
    if (evaluation === undefined) continue;
    feasible++;
    if (evaluation.score > entry.upperScore + 1e-9) {
      throw new Error(`invalid upper bound: exact=${evaluation.score} upper=${entry.upperScore}`);
    }
    if (best === undefined || evaluation.score > best.score) best = evaluation;
  }
  return { best, feasible, combinations: entries.length };
}

for (const mode of ['target-gcd', 'dps']) {
  const input = {
    ...baseInput,
    mode,
    targetGcd: mode === 'target-gcd' ? 200 : undefined,
  };
  const exact = solveExact(input);
  const brute = bruteForceBest(input);
  const exactScore = exact.results[0]?.score;
  const bruteScore = brute.best?.score;
  console.log(
    `${mode}: exact=${exactScore} brute=${bruteScore} ` +
    `combinations=${brute.combinations} feasible=${brute.feasible} exactEvals=${exact.examined}`,
  );
  if (exactScore === undefined || bruteScore === undefined || Math.abs(exactScore - bruteScore) > 1e-9) {
    throw new Error(`${mode} full-space brute force mismatch`);
  }
}
console.log('full-space brute force: ok');
