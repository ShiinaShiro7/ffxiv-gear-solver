import gearsRecent from '../data/out/gears-recent.js';
import * as G from '../src/game.ts';
import { floor, speedRangeForGcd } from '../src/solver/calculate.ts';
import { generateFoodCandidates } from '../src/solver/candidates.ts';
import { createFixedContext, solveFixedGearset } from '../src/solver/fixed.ts';
import { applyNumericFood, evaluateNumeric } from '../src/solver/fast.ts';
import { baseVectorOf, enumerateMeldOptions, V_CRT, V_DET, V_DHT, V_SPD } from '../src/solver/materia.ts';

const job = 'SAM';
const input = {
  job, jobLevel: 100, clan: 0, mode: 'dps',
  minItemLevel: 790, maxItemLevel: 795, maxResults: 1,
};
const realWeapon = gearsRecent.find(gear => gear.id === 49594);
const testWeaponData = {
  ...realWeapon,
  materiaSlot: 1,
  materiaAdvanced: true,
  stats: { ...realWeapon.stats, CRT: 100, DET: 100, DHT: 100, SKS: 100 },
};
const statCarrierData = {
  ...gearsRecent.find(gear => gear.id === 49613),
  materiaSlot: 0,
  materiaAdvanced: undefined,
  stats: { STR: 4000, CRT: 1000, DET: 1000, DHT: 1000, SKS: 1400 },
};

function makeSolverGear(data) {
  return {
    data,
    variantKey: String(data.id),
    stats: data.stats,
    baseVector: baseVectorOf(data, job),
    meldOptions: enumerateMeldOptions(data, job),
  };
}
const testWeapon = makeSolverGear(testWeaponData);
const statCarrier = makeSolverGear(statCarrierData);
const bundle = { key: 'synthetic', slots: [13, 3], gears: [testWeapon, statCarrier] };
const foodData = generateFoodCandidates(input);
const context = createFixedContext(input, foodData);

function bruteForceMateria(mode, targetGcd) {
  const statEntries = [
    [V_CRT, 'CRT'],
    [V_DET, 'DET'],
    [V_DHT, 'DHT'],
    [V_SPD, 'SKS'],
  ];
  const positionChoices = [];
  for (let position = 0; position < 5; position++) {
    const canRestricted = position <= testWeaponData.materiaSlot && testWeaponData.level >= 290;
    const grades = G.materiaGrades.filter(grade =>
      testWeaponData.level >= G.materiaGradeRequiredLevels[grade - 1] &&
      (canRestricted || !G.materiaGradeIsRestricted[grade]));
    const choices = [{ statIndex: -1, grade: 0, value: 0 }];
    for (const [statIndex, stat] of statEntries) {
      for (const grade of grades) {
        choices.push({ statIndex, grade, value: G.materias[stat][grade - 1] });
      }
    }
    positionChoices.push(choices);
  }

  let states = new Map([['0,0,0,0,0', [0, 0, 0, 0, 0]]]);
  for (const choices of positionChoices) {
    const next = new Map();
    for (const vector of states.values()) {
      for (const choice of choices) {
        const gained = vector.slice();
        if (choice.statIndex !== -1) gained[choice.statIndex] += choice.value;
        const key = gained.join(',');
        if (!next.has(key)) next.set(key, gained);
      }
    }
    states = next;
  }

  const attack = context.numeric.baseAttack +
    (testWeaponData.stats.STR ?? 0) + (statCarrierData.stats.STR ?? 0);
  const weaponDamage = (testWeaponData.stats.PDMG ?? 0) + (statCarrierData.stats.PDMG ?? 0);
  const caps = G.getCaps(testWeaponData);
  const targetRange = mode === 'target-gcd' ? speedRangeForGcd(job, 100, targetGcd) : undefined;
  let best;
  for (const rawGains of states.values()) {
    const weaponVector = testWeapon.baseVector.slice();
    for (const [statIndex, stat] of statEntries) {
      const cap = caps[stat] ?? 0;
      const base = testWeapon.baseVector[statIndex];
      weaponVector[statIndex] += Math.min(base + rawGains[statIndex], Math.max(base, cap)) - base;
    }
    const preFood = context.baseVector.slice();
    for (let index = 0; index < 5; index++) {
      preFood[index] += weaponVector[index] + statCarrier.baseVector[index];
    }
    for (const food of context.foods) {
      const vector = applyNumericFood(preFood, food);
      if (mode === 'target-gcd') {
        if (vector[V_SPD] < targetRange[0] || vector[V_SPD] > targetRange[1]) continue;
      }
      const effects = evaluateNumeric(context.numeric, attack, weaponDamage, vector);
      const score = mode === 'target-gcd' ? effects.damage : effects.damage / effects.gcd;
      if (best === undefined || score > best.score) {
        best = { score, damage: effects.damage, gcd: effects.gcd, rawGains, vector };
      }
    }
  }
  return { best, stateCount: states.size };
}

let failed = false;
for (const [mode, targetGcd] of [['dps', undefined], ['target-gcd', 200]]) {
  const modeInput = { ...input, mode, targetGcd };
  const modeContext = createFixedContext(modeInput, foodData);
  const exact = solveFixedGearset(modeInput, modeContext, [bundle]);
  const brute = bruteForceMateria(mode, targetGcd);
  if (exact === undefined || brute.best === undefined) {
    console.error(`${mode}: missing result exact=${exact !== undefined} brute=${brute.best !== undefined}`);
    failed = true;
    continue;
  }
  const difference = Math.abs(exact.score - brute.best.score);
  if (difference > 1e-9) {
    failed = true;
    console.error(`${mode}: mismatch exact=${exact.score}/${exact.damage}/${exact.gcd} brute=${brute.best.score}/${brute.best.damage}/${brute.best.gcd}`);
    console.error('brute raw gains', brute.best.rawGains, 'vector', brute.best.vector);
  } else {
    console.log(`${mode}: ok score=${exact.score}, damage=${exact.damage}, gcd=${exact.gcd}, bruteStates=${brute.stateCount}`);
  }
}
if (failed) process.exit(1);
