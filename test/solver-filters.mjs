import { generateCandidates } from '../src/solver/candidates.ts';
import { solveExact } from '../src/solver/exact.ts';

const baseInput = {
  job: 'SAM',
  jobLevel: 100,
  clan: 0,
  mode: 'target-gcd',
  targetGcd: 200,
  minItemLevel: 790,
  maxItemLevel: 795,
  maxResults: 1,
};

function solve(overrides = {}) {
  const summary = solveExact({ ...baseInput, ...overrides });
  if (summary.results.length === 0) throw new Error(`no result for ${JSON.stringify(overrides)}`);
  return summary.results[0];
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const base = solve();
const bannedWeapon = base.gears.find(gear => gear.slot === 13)?.id;
const banned = solve({ bannedGearIds: [bannedWeapon] });
assert(!banned.gears.some(gear => gear.id === bannedWeapon), 'banned weapon appears in result');

const lockedHead = base.gears.find(gear => gear.slot === 3)?.id;
const locked = solve({ lockedGears: { 3: lockedHead } });
assert(locked.gears.find(gear => gear.slot === 3)?.id === lockedHead, 'locked head gear was not used');

const noCustom = solve({ includeCustomizable: false });
assert(noCustom.gears.every(gear => gear.customStats === undefined), 'customizable weapon used despite being disabled');

const noFood = solve({ foodIds: [] });
assert(noFood.foodId === undefined, 'food used despite empty food selection');

const noRelicSource = solve({ sources: ['点数强化/记忆', '零式/重量级', '绝境战/妖星乱舞'] });
assert(noRelicSource.gears.every(gear => gear.customStats === undefined), 'relic source appears after source filtering');

const priorityCandidates = generateCandidates({
  ...baseInput,
  minItemLevel: 780,
  sourcePriority: ['新月岛/北征之章'],
});
const duplicateStatHead = priorityCandidates.groups.find(group => group.key === 'slot3').bundles
  .map(bundle => bundle.gears[0])
  .find(gear => gear.stats.CRT === 184 && gear.stats.DET === 263);
assert(duplicateStatHead?.data.id === 51851, 'source priority did not select the preferred duplicate gear');

console.log('solver filters: ok');

