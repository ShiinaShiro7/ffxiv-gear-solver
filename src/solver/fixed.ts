import * as G from '../game.ts';
import { computeBaseStats, floor, speedRangeForGcd } from './calculate.ts';
import { evaluateNumericValues, initialFastLayer, extendFastLayer, numericFood, reconstructFastMateria, pruneDominatedFastLayer } from './fast.ts';
import { V_SPD, V_TEN, statOfVectorIndex } from './materia.ts';
import { tuneSpeedForTarget } from './speedtune.ts';
import type { NumericContext, NumericFood } from './fast.ts';
import type { GearBundle } from './candidates.ts';
import type { StatVector } from './materia.ts';
import type { SpeedTuningResult } from './speedtune.ts';
import type { SolverInput } from './types.ts';

export interface FixedEvaluation {
  score: number,
  damage: number,
  gcd: number,
  attack: number,
  weaponDamage: number,
  vector: StatVector,
  food?: NumericFood,
  terminalStateIndex: number,
  layers: import('./fast.ts').FastLayer[],
  speedTuning?: SpeedTuningResult,
}

export interface FixedContext {
  numeric: NumericContext,
  baseVector: StatVector,
  foods: (NumericFood | undefined)[],
  targetRange?: [number, number],
}

export function createFixedContext(input: SolverInput, foodData: G.Food[]): FixedContext {
  const schema = G.jobSchemas[input.job];
  const mainStat = schema.mainStat!;
  const attackStat = (mainStat === 'VIT' ? 'STR' : mainStat) as G.Stat;
  const magicWeapon = mainStat === 'MND' || mainStat === 'INT';
  const baseStats = computeBaseStats(input.job, input.jobLevel, input.clan);
  const baseVector: StatVector = [0, 0, 0, 0, 0];
  for (let index = 0; index < 5; index++) {
    const stat = statOfVectorIndex(input.job, index)!;
    baseVector[index] = baseStats[stat] ?? 0;
  }
  const levelMod = G.jobLevelModifiers[input.jobLevel];
  if (baseStats.TEN === undefined) baseVector[V_TEN] = levelMod.sub;
  return {
    numeric: {
      job: input.job,
      jobLevel: input.jobLevel,
      attackStat,
      magicWeapon,
      baseAttack: baseStats[attackStat] ?? 0,
      ap: mainStat === 'VIT' ? levelMod.apTank : levelMod.ap,
      main: levelMod.main,
      sub: levelMod.sub,
      div: levelMod.div,
      det: levelMod.det,
      detTrunc: levelMod.detTrunc,
      attackModifier: (schema.statModifiers as G.Stats | undefined)?.[attackStat] ?? 100,
      partyBonus: schema.partyBonus ?? 1.05,
      traitDamageMultiplier: schema.traitDamageMultiplier ?? 1,
      bluMimicry: input.job === 'BLU' ? 200 : 0,
    },
    baseVector,
    foods: [undefined, ...foodData.map(food => numericFood(food, input.job))],
    targetRange: input.mode === 'target-gcd' ?
      speedRangeForGcd(input.job, input.jobLevel, input.targetGcd!) : undefined,
  };
}

function addFood(values: number[], food: NumericFood | undefined): void {
  if (food === undefined) return;
  for (let index = 0; index < 5; index++) {
    if (food.caps[index] === 0) continue;
    values[index] += food.rates[index] === 0 ? food.caps[index] :
      Math.min(food.caps[index], floor(values[index] * food.rates[index] / 100));
  }
}

function speedFoodBonus(food: NumericFood | undefined, preFoodSpeed: number): number {
  if (food === undefined || food.caps[V_SPD] === 0) return 0;
  return Math.min(food.caps[V_SPD], floor(preFoodSpeed * food.rates[V_SPD] / 100));
}

function filterFastLayer(layer: import('./fast.ts').FastLayer, keep: (stateIndex: number) => boolean): import('./fast.ts').FastLayer {
  let write = 0;
  for (let read = 0; read < layer.count; read++) {
    if (!keep(read)) continue;
    if (write !== read) {
      layer.data.copyWithin(write * 5, read * 5, read * 5 + 5);
      layer.parent[write] = layer.parent[read];
      layer.choice[write] = layer.choice[read];
    }
    write++;
  }
  return {
    count: write,
    data: layer.data.slice(0, write * 5),
    parent: layer.parent.slice(0, write),
    choice: layer.choice.slice(0, write),
  };
}

export function solveFixedGearset(
  input: SolverInput,
  context: FixedContext,
  bundles: GearBundle[],
): FixedEvaluation | undefined {
  const attackStat = context.numeric.attackStat;
  const weaponDamageStat = context.numeric.magicWeapon ? 'MDMG' : 'PDMG';
  let attack = context.numeric.baseAttack;
  let weaponDamage = 0;
  let baseSpeed = context.baseVector[V_SPD];
  const gears = bundles.flatMap(bundle => bundle.gears);
  for (const gear of gears) {
    attack += gear.stats[attackStat] ?? 0;
    weaponDamage += gear.stats[weaponDamageStat] ?? 0;
    baseSpeed += gear.baseVector[V_SPD];
  }

  const compressSpeed = false;
  const remainingSpeedPotential = new Array<number>(gears.length + 1).fill(0);
  if (input.mode === 'target-gcd') {
    const speedStat = G.jobSchemas[input.job].stats.includes('SPS') ? 'SPS' : 'SKS';
    for (let gearIndex = gears.length - 1; gearIndex >= 0; gearIndex--) {
      const gear = gears[gearIndex];
      const slotCount = gear.meldOptions[0]?.statIndexes.length ?? 0;
      const capSpace = slotCount === 0 ? 0 :
        Math.max(0, (G.getCaps(gear.data)[speedStat] ?? 0) - gear.baseVector[V_SPD]);
      remainingSpeedPotential[gearIndex] = remainingSpeedPotential[gearIndex + 1] +
        gear.baseVector[V_SPD] + Math.min(slotCount * 54, capSpace);
    }
  }
  let layer = initialFastLayer(context.baseVector);
  const layers = [layer];
  for (let gearIndex = 0; gearIndex < gears.length; gearIndex++) {
    layer = extendFastLayer(layer, gears[gearIndex], compressSpeed);
    if (input.mode === 'dps' && (gearIndex % 2 === 1 || gearIndex === gears.length - 1)) {
      layer = pruneDominatedFastLayer(layer);
    }
    if (input.mode === 'target-gcd') {
      const [targetMin] = context.targetRange!;
      const futurePotential = remainingSpeedPotential[gearIndex + 1];
      layer = filterFastLayer(layer, stateIndex => {
        const upperPreFood = layer.data[stateIndex * 5 + V_SPD] + futurePotential;
        return context.foods.some(food =>
          upperPreFood + speedFoodBonus(food, upperPreFood) >= targetMin);
      });
      if (layer.count === 0) return undefined;
    }
    layers.push(layer);
  }

  if (input.mode === 'target-gcd') {
    const [targetMin, targetMax] = context.targetRange!;
    const candidates: { encoded: number, score: number }[] = [];
    const foodCount = context.foods.length;

    for (let stateIndex = 0; stateIndex < layer.count; stateIndex++) {
      const offset = stateIndex * 5;
      const base0 = layer.data[offset];
      const base1 = layer.data[offset + 1];
      const base2 = layer.data[offset + 2];
      const base3 = layer.data[offset + 3];
      const base4 = layer.data[offset + 4];
      for (let foodIndex = 0; foodIndex < foodCount; foodIndex++) {
        const food = context.foods[foodIndex];
        const maxPreFood = base3;
        const minPostFood = baseSpeed + speedFoodBonus(food, baseSpeed);
        const maxPostFood = maxPreFood + speedFoodBonus(food, maxPreFood);
        if (minPostFood > targetMax || maxPostFood < targetMin) continue;
        const values = [base0, base1, base2, base3, base4];
        addFood(values, food);
        const effects = evaluateNumericValues(context.numeric, attack, weaponDamage,
          values[0], values[1], values[2], values[3], values[4]);
        candidates.push({ encoded: stateIndex * foodCount + foodIndex, score: effects.damage });
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const candidate of candidates) {
      const stateIndex = Math.floor(candidate.encoded / foodCount);
      const foodIndex = candidate.encoded % foodCount;
      const food = context.foods[foodIndex];
      const offset = stateIndex * 5;
      const values = [
        layer.data[offset],
        layer.data[offset + 1],
        layer.data[offset + 2],
        layer.data[offset + 3],
        layer.data[offset + 4],
      ];
      const maxPreFood = values[V_SPD];
      addFood(values, food);
      let speedTuning: SpeedTuningResult | undefined;
      const maxPostFood = maxPreFood + speedFoodBonus(food, maxPreFood);
      if (maxPostFood > targetMax) {
        const materiaOptions = reconstructFastMateria(layers, gears, stateIndex);
        speedTuning = tuneSpeedForTarget(input.job, gears, materiaOptions, baseSpeed,
          context.targetRange!, food);
        if (speedTuning === undefined) continue;
        values[V_SPD] = speedTuning.postFoodSpeed;
      } else if (maxPostFood < targetMin) {
        continue;
      }
      const effects = evaluateNumericValues(context.numeric, attack, weaponDamage,
        values[0], values[1], values[2], values[3], values[4]);
      const resultGcdCentis = Math.round(effects.gcd * 100);
      if (resultGcdCentis !== input.targetGcd) continue;
      return {
        score: effects.damage,
        damage: effects.damage,
        gcd: effects.gcd,
        attack,
        weaponDamage,
        vector: values as StatVector,
        food,
        terminalStateIndex: stateIndex,
        layers: layers.slice(),
        speedTuning,
      };
    }
    return undefined;
  }

  let best: FixedEvaluation | undefined;
  for (let stateIndex = 0; stateIndex < layer.count; stateIndex++) {
    const offset = stateIndex * 5;
    const values = [
      layer.data[offset],
      layer.data[offset + 1],
      layer.data[offset + 2],
      layer.data[offset + 3],
      layer.data[offset + 4],
    ];
    for (const food of context.foods) {
      const foodValues = values.slice();
      addFood(foodValues, food);
      const effects = evaluateNumericValues(context.numeric, attack, weaponDamage,
        foodValues[0], foodValues[1], foodValues[2], foodValues[3], foodValues[4]);
      const score = effects.damage / effects.gcd;
      if (best === undefined || score > best.score) {
        best = {
          score,
          damage: effects.damage,
          gcd: effects.gcd,
          attack,
          weaponDamage,
          vector: foodValues as StatVector,
          food,
          terminalStateIndex: stateIndex,
          layers: layers.slice(),
        };
      }
    }
  }
  return best;
}
