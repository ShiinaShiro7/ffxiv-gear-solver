import * as G from '../game.ts';
import { floor } from './calculate.ts';
import { legalMateriaGrades, speedStatOf, V_SPD } from './materia.ts';
import type { SolverGear } from './candidates.ts';
import type { MeldOption } from './materia.ts';
import type { NumericFood } from './fast.ts';

export interface SpeedTuningAssignment {
  speedPositions: number[],
  grades: (G.MateriaGrade | undefined)[],
}

export interface SpeedTuningResult {
  preFoodSpeed: number,
  postFoodSpeed: number,
  assignments: SpeedTuningAssignment[],
}

interface SpeedPossibility {
  gain: number,
  grades: (G.MateriaGrade | undefined)[],
}

function foodSpeedBonus(food: NumericFood | undefined, preFoodSpeed: number): number {
  if (food === undefined || food.caps[V_SPD] === 0) return 0;
  return Math.min(food.caps[V_SPD], floor(preFoodSpeed * food.rates[V_SPD] / 100));
}

function possibilitiesForGear(gear: SolverGear, option: MeldOption, job: G.Job): {
  speedPositions: number[],
  possibilities: SpeedPossibility[],
} {
  const speedPositions: number[] = [];
  option.statIndexes.forEach((statIndex, position) => {
    if (statIndex === V_SPD) speedPositions.push(position);
  });
  if (speedPositions.length === 0) {
    return { speedPositions, possibilities: [{ gain: 0, grades: [] }] };
  }

  const speedStat = speedStatOf(job);
  const cap = G.getCaps(gear.data)[speedStat] ?? 0;
  const base = gear.baseVector[V_SPD];
  const gradesByPosition = speedPositions.map(position => {
    const grades = legalMateriaGrades(gear.data, position);
    return [undefined, ...grades] as (G.MateriaGrade | undefined)[];
  });
  const deduped = new Map<number, SpeedPossibility>();
  const currentGrades: (G.MateriaGrade | undefined)[] = new Array(speedPositions.length);
  const visit = (index: number, rawGain: number) => {
    if (index === speedPositions.length) {
      const gain = Math.min(base + rawGain, Math.max(base, cap)) - base;
      if (!deduped.has(gain)) {
        deduped.set(gain, { gain, grades: currentGrades.slice() });
      }
      return;
    }
    for (const grade of gradesByPosition[index]) {
      currentGrades[index] = grade;
      visit(index + 1, rawGain + (grade === undefined ? 0 : G.materias[speedStat]![grade - 1]));
    }
  };
  visit(0, 0);
  return { speedPositions, possibilities: [...deduped.values()] };
}

/**
 * Finds exact lower-grade/empty speed materia assignments whose post-food speed lands in
 * the inclusive target stat interval. Damage stats are unaffected because only the speed
 * materia selected by the high-grade representative plan are changed.
 */
export function tuneSpeedForTarget(
  job: G.Job,
  gears: SolverGear[],
  options: MeldOption[],
  baseSpeed: number,
  targetRange: [number, number],
  food: NumericFood | undefined,
): SpeedTuningResult | undefined {
  const [targetMin, targetMax] = targetRange;
  if (!Number.isFinite(targetMin)) return undefined;
  const perGear = gears.map((gear, index) => possibilitiesForGear(gear, options[index], job));
  const foodCap = food?.caps[V_SPD] ?? 0;
  const lowerUseful = Math.max(baseSpeed, targetMin - foodCap);
  const upperUseful = targetMax;

  interface SearchState {
    total: number,
    choices: number[],
  }
  let states = new Map<number, SearchState>();
  states.set(baseSpeed, { total: baseSpeed, choices: [] });
  for (let gearIndex = 0; gearIndex < gears.length; gearIndex++) {
    const next = new Map<number, SearchState>();
    for (const state of states.values()) {
      for (let possibilityIndex = 0; possibilityIndex < perGear[gearIndex].possibilities.length; possibilityIndex++) {
        const possibility = perGear[gearIndex].possibilities[possibilityIndex];
        const total = state.total + possibility.gain;
        if (total > upperUseful) continue;
        if (!next.has(total)) {
          next.set(total, { total, choices: [...state.choices, possibilityIndex] });
        }
      }
    }
    states = next;
    if (states.size === 0) return undefined;
  }

  let best: SpeedTuningResult | undefined;
  for (const state of states.values()) {
    if (state.total < lowerUseful) continue;
    const postFoodSpeed = state.total + foodSpeedBonus(food, state.total);
    if (postFoodSpeed < targetMin || postFoodSpeed > targetMax) continue;
    // Prefer the highest pre-food speed inside the tier. It is not stronger mechanically,
    // but it usually means fewer unnecessary downgrades and keeps food utilization high.
    if (best === undefined || state.total > best.preFoodSpeed) {
      const assignments = perGear.map((entry, gearIndex) => ({
        speedPositions: entry.speedPositions,
        grades: entry.possibilities[state.choices[gearIndex]].grades,
      }));
      best = { preFoodSpeed: state.total, postFoodSpeed, assignments };
    }
  }
  return best;
}
