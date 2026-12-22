import gearsRecent from '../data/out/gears-recent.js';
import * as G from '../src/game.ts';
import { solveExact } from '../src/solver/exact.ts';
import { speedStatOf } from '../src/solver/materia.ts';

const gearById = new Map(gearsRecent.map(gear => [gear.id, gear]));

function phantomPool(job) {
  const schema = G.jobSchemas[job];
  const speed = speedStatOf(job);
  if (schema.secondaryStat === 'TEN') return ['CRT', 'DET', 'TEN', speed];
  if (schema.secondaryStat === 'PIE') return ['CRT', 'DET', 'PIE', speed];
  return ['CRT', 'DET', 'DHT', speed];
}

function validateCustomStats(result, job, errors) {
  const allocations = new Map();
  for (const item of result.gears) {
    const data = gearById.get(item.id);
    if (data === undefined) {
      errors.push(`unknown gear ${item.id}`);
      continue;
    }
    if (!data.customizable) {
      if (item.customStats !== undefined) errors.push(`non-custom gear ${item.id} has custom stats`);
      continue;
    }
    const isPldSword = job === 'PLD' && data.slot === 1;
    const isPldShield = job === 'PLD' && data.slot === 2;
    const high = isPldSword ? 319 : isPldShield ? 128 : 447;
    const low = isPldSword ? 76 : isPldShield ? 32 : 108;
    const entries = Object.entries(item.customStats ?? {});
    const highCount = entries.filter(([, value]) => value === high).length;
    const lowCount = entries.filter(([, value]) => value === low).length;
    const pool = phantomPool(job);
    if (entries.length !== 3 || highCount !== 2 || lowCount !== 1 ||
        entries.some(([stat]) => !pool.includes(stat))) {
      errors.push(`illegal phantom allocation ${item.id}: ${JSON.stringify(item.customStats)}`);
    }
    const allocationKey = entries
      .slice()
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([stat, value]) => `${stat}${value === high ? 'H' : 'L'}`).join(',');
    if (job === 'PLD') {
      const piece = data.slot === 1 ? 'sword' : data.slot === 2 ? 'shield' : 'other';
      allocations.set(piece, allocationKey);
    }
  }
  if (job === 'PLD' && allocations.has('sword') && allocations.has('shield') &&
      allocations.get('sword') !== allocations.get('shield')) {
    errors.push(`PLD sword/shield allocations differ: ${allocations.get('sword')} vs ${allocations.get('shield')}`);
  }
}

function validateMateria(result, job, errors) {
  const speed = speedStatOf(job);
  const allowedStats = new Set(['CRT', 'DET', 'DHT', speed, ...(G.jobSchemas[job].secondaryStat === 'TEN' ? ['TEN'] : [])]);
  for (const item of result.gears) {
    const data = gearById.get(item.id);
    if (data === undefined) continue;
    const expectedSlots = data.materiaAdvanced ? 5 : data.materiaSlot;
    if (item.materias.length !== expectedSlots) {
      errors.push(`gear ${item.id} materia count ${item.materias.length}, expected ${expectedSlots}`);
    }
    item.materias.forEach((materia, index) => {
      if (materia === null) return;
      if (!allowedStats.has(materia.stat)) errors.push(`gear ${item.id} illegal materia stat ${materia.stat}`);
      const canRestricted = index <= data.materiaSlot && data.level >= 290;
      if (data.level < G.materiaGradeRequiredLevels[materia.grade - 1]) {
        errors.push(`gear ${item.id} grade ${materia.grade} exceeds item level`);
      }
      if (!canRestricted && G.materiaGradeIsRestricted[materia.grade]) {
        errors.push(`gear ${item.id} restricted grade ${materia.grade} in slot ${index}`);
      }
      if (materia.advanced !== (index >= data.materiaSlot)) {
        errors.push(`gear ${item.id} wrong advanced flag in slot ${index}`);
      }
    });
  }
}

function validateRings(result, errors) {
  const rings = result.gears.filter(gear => gear.slot === 12 || gear.slot === -12);
  if (rings.length === 2) {
    const first = gearById.get(rings[0].id);
    const second = gearById.get(rings[1].id);
    if (first?.unique && second?.unique && first.id === second.id) {
      errors.push(`duplicate unique ring ${first.id}`);
    }
  }
}

function validateResult(result, input) {
  const errors = [];
  validateCustomStats(result, input.job, errors);
  validateMateria(result, input.job, errors);
  validateRings(result, errors);
  if (input.mode === 'target-gcd' && Math.round(result.gcd * 100) !== input.targetGcd) {
    errors.push(`gcd ${result.gcd} does not match target ${input.targetGcd / 100}`);
  }
  if (!result.gears.every(gear => gearById.get(gear.id)?.level >= input.minItemLevel &&
      gearById.get(gear.id)?.level <= input.maxItemLevel)) {
    errors.push('result contains gear outside item level range');
  }
  return errors;
}

const cases = [
  { job: 'SAM', mode: 'target-gcd', targetGcd: 200 },
  { job: 'SAM', mode: 'dps' },
  { job: 'PLD', mode: 'target-gcd', targetGcd: 228 },
  { job: 'PLD', mode: 'dps' },
  { job: 'BLM', mode: 'target-gcd', targetGcd: 230 },
  { job: 'WHM', mode: 'dps' },
];

let failed = false;
for (const testCase of cases) {
  const input = {
    job: testCase.job, jobLevel: 100, clan: 0, mode: testCase.mode, targetGcd: testCase.targetGcd,
    minItemLevel: 790, maxItemLevel: 795, maxResults: 3,
  };
  const summary = solveExact(input);
  if (summary.results.length === 0) {
    console.error(`${testCase.job}/${testCase.mode}: no result`);
    failed = true;
    continue;
  }
  const errors = summary.results.flatMap((result, index) =>
    validateResult(result, input).map(error => `#${index + 1}: ${error}`));
  if (errors.length > 0) {
    failed = true;
    console.error(`${testCase.job}/${testCase.mode}: illegal result`);
    for (const error of errors) console.error('  ' + error);
  } else {
    console.log(`${testCase.job}/${testCase.mode}: ok (${summary.results.length} results, best=${summary.results[0].score})`);
  }
}
if (failed) process.exit(1);
