import gearsRecent from '../data/out/gears-recent.js';
import gears661 from '../data/out/gears-661.js';
import gears730 from '../data/out/gears-730.js';

const lowLevelGears = [...gears661, ...gears730];
import * as G from '../src/game.ts';
import { effectiveGearStats, resolveSyncedLevel } from '../src/solver/materia.ts';
import { generateCandidates, generateFoodCandidates } from '../src/solver/candidates.ts';
import { solveExact, buildSolverResult } from '../src/solver/exact.ts';
import { createFixedContext, solveFixedGearset } from '../src/solver/fixed.ts';

let failed = false;
function check(name, condition, detail) {
  if (condition) {
    console.log(`${name}: ok`);
  } else {
    failed = true;
    console.error(`${name}: FAILED ${detail ?? ''}`);
  }
}

const weapon795 = gearsRecent.find(gear => gear.id === 49594);
const phantomArmor = gearsRecent.find(gear => gear.id === 51811);

// 1. resolveSyncedLevel rules mirror stores/Gear.ts
check(
  'sync: high-level gear syncs down',
  resolveSyncedLevel(weapon795, 100, 700) === 700,
  `got ${resolveSyncedLevel(weapon795, 100, 700)}`,
);
const lowGear = lowLevelGears.find(gear => gear.slot === 3 && gear.level < 700 &&
  G.jobCategories[gear.jobCategory]?.SAM);
if (lowGear !== undefined) {
  check(
    'sync: gear below sync level untouched',
    resolveSyncedLevel(lowGear, 100, 700) === undefined,
    `got ${resolveSyncedLevel(lowGear, 100, 700)}`,
  );
  check(
    'sync: jobLevel below equipLevel forces sync even without explicit sync level',
    resolveSyncedLevel(weapon795, 90, undefined) === Math.min(weapon795.level, G.syncLevelOfJobLevels[90]),
    `got ${resolveSyncedLevel(weapon795, 90, undefined)}`,
  );
} else {
  check('sync: test gear ilvl690 exists', false);
}

// 2. effective stats: capped per-stat at the synced caps
const syncedStats = effectiveGearStats(weapon795, 'SAM', undefined, 700);
const caps700 = G.getCaps(weapon795, 700);
let capMismatch = [];
for (const [stat, value] of Object.entries(weapon795.stats)) {
  const expected = Math.min(value, caps700[stat]);
  if (syncedStats[stat] !== expected) capMismatch.push(`${stat}:${syncedStats[stat]}!=${expected}`);
}
check('sync: stats capped per-stat', capMismatch.length === 0, capMismatch.join(','));

// 3. phantom gear bonus applies only at sync 700, after capping
const phantom700 = effectiveGearStats(phantomArmor, 'SAM', undefined, 700);
const phantomCaps = G.getCaps(phantomArmor, 700);
const expectedStr = Math.min(phantomArmor.stats.STR, phantomCaps.STR) + 40;
check('sync: phantom gear +40 main stat at sync 700', phantom700.STR === expectedStr,
  `got ${phantom700.STR}, expected ${expectedStr}`);
const phantomNoSync = effectiveGearStats(phantomArmor, 'SAM');
check('sync: phantom bonus absent without sync', phantomNoSync.STR === phantomArmor.stats.STR,
  `got ${phantomNoSync.STR}`);
const phantom705 = effectiveGearStats(phantomArmor, 'SAM', undefined, 705);
const expected705 = Math.min(phantomArmor.stats.STR, G.getCaps(phantomArmor, 705).STR);
check('sync: phantom bonus absent at other sync levels', phantom705.STR === expected705,
  `got ${phantom705.STR} vs ${expected705}`);

// 4. solver candidates reflect sync: synced gear has no meld options
const input = {
  job: 'SAM', jobLevel: 100, clan: 0, syncLevel: 700, mode: 'dps',
  minItemLevel: 780, maxItemLevel: 795, maxResults: 1,
};
const candidates = generateCandidates(input);
const sampleWeapon = candidates.groups[0].bundles.flatMap(bundle => bundle.gears)[0];
check('sync: synced weapon loses all materia slots',
  sampleWeapon.syncedLevel === 700 && sampleWeapon.meldOptions.length === 1 &&
  sampleWeapon.meldOptions[0].statIndexes.length === 0,
  `synced=${sampleWeapon.syncedLevel} slots=${sampleWeapon.meldOptions[0]?.statIndexes.length}`);

// 5. brute-force crosscheck on a reduced locked space, both modes
const locks = {
  4: 49614, 5: 49692, 7: 49693, 8: 49694,
  9: 49639, 10: 49721, 11: 49726, 12: 49654, [-12]: 49731,
};
function solveBruteforce(bruteInput) {
  const bruteCandidates = generateCandidates(bruteInput);
  const foodData = generateFoodCandidates(bruteInput);
  const context = createFixedContext(bruteInput, foodData);
  let best;
  const chosen = [];
  const visit = index => {
    if (index === bruteCandidates.groups.length) {
      const evaluation = solveFixedGearset(bruteInput, context, chosen);
      if (evaluation !== undefined && (best === undefined || evaluation.score > best.evaluation.score)) {
        best = { evaluation, bundles: chosen.slice() };
      }
      return;
    }
    for (const bundle of bruteCandidates.groups[index].bundles) {
      chosen.push(bundle);
      visit(index + 1);
      chosen.pop();
    }
  };
  visit(0);
  return { best, combinationCount: bruteCandidates.combinationCount };
}

for (const mode of ['target-gcd', 'dps']) {
  const caseInput = {
    job: 'SAM', jobLevel: 100, clan: 0, syncLevel: 700, mode, targetGcd: 210,
    minItemLevel: 780, maxItemLevel: 795, lockedGears: locks, maxResults: 1,
  };
  const exact = solveExact(caseInput);
  const brute = solveBruteforce(caseInput);
  const exactBest = exact.results[0];
  const bruteBest = brute.best && buildSolverResult(caseInput, brute.best.evaluation, brute.best.bundles);
  if (exactBest === undefined || bruteBest === undefined) {
    check(`sync crosscheck ${mode}`, exactBest === bruteBest,
      `exact=${exactBest !== undefined} brute=${bruteBest !== undefined}`);
  } else {
    const difference = Math.abs(exactBest.score - bruteBest.score);
    const scoreOk = difference <= 1e-9;
    const gcdOk = Math.round(exactBest.gcd * 100) === Math.round(bruteBest.gcd * 100);
    if (!scoreOk || !gcdOk) {
      console.error(`diag ${mode}: scoreOk=${scoreOk} diff=${difference} gcdOk=${gcdOk} exactGcdRaw=${exactBest.gcd * 100} bruteGcdRaw=${bruteBest.gcd * 100}`);
    }
    check(`sync crosscheck ${mode}`, scoreOk && gcdOk,
      `exact=${exactBest.score}/${exactBest.gcd} brute=${bruteBest.score}/${bruteBest.gcd}`);
  }
}

// 6. low-level gear keeps working materia in synced content
const mixedInput = {
  job: 'SAM', jobLevel: 100, clan: 0, syncLevel: 700, mode: 'dps',
  minItemLevel: 660, maxItemLevel: 795, maxResults: 1,
};
const mixedCandidates = generateCandidates(mixedInput);
const armorGroup = mixedCandidates.groups.find(group => group.key === 'slot3');
const unsynced = armorGroup.bundles.map(bundle => bundle.gears[0]).filter(gear => gear.syncedLevel === undefined);
check('sync: lower-level gear stays unsynced with materia',
  unsynced.length > 0 && unsynced.every(gear => gear.meldOptions[0].statIndexes.length > 0),
  `unsynced count ${unsynced.length}`);

if (failed) process.exit(1);
