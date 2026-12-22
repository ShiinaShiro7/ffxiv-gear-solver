import { chromium } from 'playwright';
import { solveExact } from '../src/solver/exact.ts';

const edgePath = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const baseUrl = process.env.FFXIV_GEARING_URL ?? 'http://localhost:8080/';

const cases = [
  {
    name: 'SAM target gcd',
    input: {
      job: 'SAM', jobLevel: 100, clan: 0, mode: 'target-gcd', targetGcd: 200,
      minItemLevel: 790, maxItemLevel: 795, maxResults: 1,
    },
  },
  {
    name: 'PLD dps',
    input: {
      job: 'PLD', jobLevel: 100, clan: 0, mode: 'dps',
      minItemLevel: 790, maxItemLevel: 795, maxResults: 1,
    },
  },
];

function nearlyEqual(a, b, epsilon = 1e-9) {
  return Math.abs(a - b) <= epsilon;
}

const browser = await chromium.launch({ headless: true, executablePath: edgePath });
let failed = false;

for (const testCase of cases) {
  const started = Date.now();
  const summary = solveExact(testCase.input);
  const result = summary.results[0];
  if (result === undefined) {
    console.error(`${testCase.name}: solver returned no result`);
    failed = true;
    continue;
  }

  const page = await browser.newPage();
  await page.goto(baseUrl);
  await page.waitForFunction(() => window.store !== undefined);
  await page.evaluate(job => window.store.setJob(job), testCase.input.job);

  const signedIds = result.gears.map(gear => gear.slot < 0 ? -gear.id : gear.id);
  await page.waitForFunction(ids => {
    const store = window.store;
    return store.loadingStatus === 'ready' && ids.every(id => {
      const gear = store.gears.get(String(id));
      return gear !== undefined && gear.materias !== undefined;
    });
  }, signedIds, { timeout: 15000 });
  // Gear initialization is triggered by a mobx.when observer; give it one turn after data load.
  await page.waitForTimeout(100);

  const equipReport = await page.evaluate(({ result, foodId }) => {
    const store = window.store;
    const missing = [];
    for (const item of result.gears) {
      const signedId = item.slot < 0 ? -item.id : item.id;
      const gear = store.gears.get(String(signedId));
      if (gear === undefined) {
        missing.push(signedId);
        continue;
      }
      if (item.customStats !== undefined) {
        for (const [stat, value] of Object.entries(item.customStats)) {
          gear.setCustomStat(stat, value);
        }
      }
      for (let index = 0; index < item.materias.length; index++) {
        const materia = item.materias[index];
        gear.materias[index].meld(materia?.stat, materia?.grade);
      }
      store.equip(gear);
    }
    if (foodId !== undefined) {
      const food = store.gears.get(String(foodId));
      if (food === undefined) missing.push(foodId);
      else store.equip(food);
    }
    return { missing };
  }, { result, foodId: result.foodId });

  if (equipReport.missing.length > 0) {
    console.error(`${testCase.name}: missing browser gear objects`, equipReport.missing);
    failed = true;
    await page.close();
    continue;
  }

  const ui = await page.evaluate(() => JSON.parse(JSON.stringify({
    baseStats: window.store.baseStats,
    statsWithoutFood: window.store.equippedStatsWithoutFood,
    stats: window.store.equippedStats,
    effects: window.store.equippedEffects,
  })));

  const mismatches = [];
  for (const [stat, value] of Object.entries(result.stats)) {
    if (ui.stats[stat] !== value) {
      mismatches.push(`${stat}: solver=${value}, ui=${ui.stats[stat]}`);
    }
  }
  if (!nearlyEqual(result.damage, ui.effects.damage)) {
    mismatches.push(`damage: solver=${result.damage}, ui=${ui.effects.damage}`);
  }
  if (!nearlyEqual(result.gcd, ui.effects.gcd)) {
    mismatches.push(`gcd: solver=${result.gcd}, ui=${ui.effects.gcd}`);
  }

  if (mismatches.length > 0) {
    failed = true;
    console.error(`${testCase.name}: mismatch`);
    for (const mismatch of mismatches) console.error('  ' + mismatch);
    console.error('solver result', JSON.stringify(result, null, 2));
    console.error('ui', JSON.stringify(ui, null, 2));
  } else {
    console.log(`${testCase.name}: ok (damage=${result.damage}, gcd=${result.gcd}, solver ${Date.now() - started}ms)`);
  }
  await page.close();
}

await browser.close();
if (failed) process.exit(1);
