import { chromium } from 'playwright';
import { solveFlat } from '../src/solver/searchFlat.ts';

const executablePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const input = {
  job: 'SAM',
  jobLevel: 100,
  clan: 0,
  mode: 'target-gcd',
  targetGcd: 200,
  minItemLevel: 790,
  maxItemLevel: 795,
  maxResults: 1,
};
const result = solveFlat(input).results[0];
if (result === undefined) throw new Error('solver returned no result');

const browser = await chromium.launch({ headless: true, executablePath });
try {
  const page = await browser.newPage();
  await page.goto('http://localhost:8080/');
  await page.waitForFunction(() => window.store !== undefined);
  await page.evaluate(() => window.store.setJob('SAM'));
  await page.waitForFunction(() => window.store.loadingStatus === 'ready');

  const applied = await page.evaluate(solverResult => {
    const store = window.store;
    store.unprotect();
    store.gears.clear();
    store.equippedGears.clear();
    const missing = store.applySolverResult(solverResult);
    const gearChecks = solverResult.gears.map(item => {
      const signedId = item.slot < 0 ? -item.id : item.id;
      const gear = store.equippedGears.get(String(item.slot));
      return {
        slot: item.slot,
        expectedId: item.id,
        equippedId: gear?.data.id,
        instanceExists: store.gears.has(String(signedId)),
        materiaStats: gear?.materias.map(materia => materia.stat ?? null),
        materiaGrades: gear?.materias.map(materia => materia.grade ?? null),
        customStats: gear?.customStats?.toJSON() ?? {},
      };
    });
    return {
      missing,
      damage: store.equippedEffects.damage,
      gcd: store.equippedEffects.gcd,
      stats: {
        STR: store.equippedStats.STR,
        CRT: store.equippedStats.CRT,
        DET: store.equippedStats.DET,
        DHT: store.equippedStats.DHT,
        SKS: store.equippedStats.SKS,
      },
      foodId: store.equippedGears.get('-1')?.data.id,
      gearChecks,
    };
  }, result);

  const failures = [];
  if (applied.missing.length !== 0) failures.push(`missing ${applied.missing.join(',')}`);
  if (Math.abs(applied.damage - result.damage) > 1e-9) failures.push(`damage ${applied.damage} != ${result.damage}`);
  if (Math.abs(applied.gcd - result.gcd) > 1e-9) failures.push(`gcd ${applied.gcd} != ${result.gcd}`);
  for (const [stat, value] of Object.entries(result.stats)) {
    if (applied.stats[stat] !== value) failures.push(`${stat} ${applied.stats[stat]} != ${value}`);
  }
  if ((applied.foodId ?? undefined) !== result.foodId) failures.push(`food ${applied.foodId} != ${result.foodId}`);
  for (const [index, check] of applied.gearChecks.entries()) {
    const expected = result.gears[index];
    if (!check.instanceExists || check.equippedId !== check.expectedId) {
      failures.push(`gear slot ${check.slot} not applied`);
      continue;
    }
    const expectedStats = expected.materias.map(materia => materia?.stat ?? null);
    const expectedGrades = expected.materias.map(materia => materia?.grade ?? null);
    if (JSON.stringify(check.materiaStats) !== JSON.stringify(expectedStats) ||
        JSON.stringify(check.materiaGrades) !== JSON.stringify(expectedGrades)) {
      failures.push(`materia mismatch at slot ${check.slot}`);
    }
    if (JSON.stringify(check.customStats) !== JSON.stringify(expected.customStats ?? {})) {
      failures.push(`custom stats mismatch at slot ${check.slot}`);
    }
  }
  if (failures.length > 0) throw new Error(failures.join('; '));
  console.log(`browser apply: ok damage=${applied.damage} gcd=${applied.gcd}`);
} finally {
  await browser.close();
}
