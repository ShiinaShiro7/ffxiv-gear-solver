import * as G from '../game.ts';
import { computeBaseStats, floor, speedRangeForGcd } from './calculate.ts';
import { generateCandidates, generateFoodCandidates } from './candidates.ts';
import { V_CRT, V_DET, V_DHT, V_SPD, V_TEN, statOfVectorIndex } from './materia.ts';
import type { GearBundle, SolverGear } from './candidates.ts';
import type { MeldOption, StatVector } from './materia.ts';
import type { SolverInput, SolverResult, SolveSummary } from './types.ts';

export interface FastLayer {
  count: number,
  data: Int32Array,
  parent: Int32Array,
  choice: Int32Array,
}

export function initialFastLayer(baseVector: StatVector): FastLayer {
  const data = new Int32Array(5);
  data.set(baseVector);
  return {
    count: 1,
    data,
    parent: new Int32Array([-1]),
    choice: new Int32Array([0]),
  };
}

function hashVector(v0: number, v1: number, v2: number, v3: number, v4: number, compressSpeed: boolean): number {
  let hash = v0 * 73856093 ^ v1 * 19349663 ^ v2 * 83492791 ^ v4 * 2971215073;
  if (!compressSpeed) hash ^= v3 * 43349631;
  return hash >>> 0;
}

export function extendFastLayer(layer: FastLayer, gear: SolverGear, compressSpeed: boolean): FastLayer {
  const options = gear.meldOptions;
  let stateCapacity = Math.max(4, layer.count * 2);
  let tableSize = 16;
  while (tableSize < stateCapacity * 2) tableSize <<= 1;
  let table = new Int32Array(tableSize).fill(-1);
  let data = new Int32Array(stateCapacity * 5);
  let parent = new Int32Array(stateCapacity);
  let choice = new Int32Array(stateCapacity);
  let count = 0;

  const growStates = () => {
    const nextCapacity = stateCapacity * 2;
    const nextData = new Int32Array(nextCapacity * 5);
    nextData.set(data);
    data = nextData;
    const nextParent = new Int32Array(nextCapacity);
    nextParent.set(parent);
    parent = nextParent;
    const nextChoice = new Int32Array(nextCapacity);
    nextChoice.set(choice);
    choice = nextChoice;
    stateCapacity = nextCapacity;
  };

  const rehash = () => {
    const nextTableSize = tableSize * 2;
    const nextTable = new Int32Array(nextTableSize).fill(-1);
    for (let stateIndex = 0; stateIndex < count; stateIndex++) {
      const offset = stateIndex * 5;
      const hash = hashVector(data[offset], data[offset + 1], data[offset + 2], data[offset + 3], data[offset + 4], compressSpeed);
      let slot = hash & (nextTableSize - 1);
      while (nextTable[slot] !== -1) slot = slot + 1 & (nextTableSize - 1);
      nextTable[slot] = stateIndex;
    }
    table = nextTable;
    tableSize = nextTableSize;
  };

  for (let stateIndex = 0; stateIndex < layer.count; stateIndex++) {
    const baseOffset = stateIndex * 5;
    const b0 = layer.data[baseOffset];
    const b1 = layer.data[baseOffset + 1];
    const b2 = layer.data[baseOffset + 2];
    const b3 = layer.data[baseOffset + 3];
    const b4 = layer.data[baseOffset + 4];
    for (let optionIndex = 0; optionIndex < options.length; optionIndex++) {
      const vector = options[optionIndex].vector;
      const v0 = b0 + vector[0];
      const v1 = b1 + vector[1];
      const v2 = b2 + vector[2];
      const v3 = b3 + vector[3];
      const v4 = b4 + vector[4];
      const hash = hashVector(v0, v1, v2, v3, v4, compressSpeed);
      let slot = hash & (tableSize - 1);
      let existing = -1;
      while (true) {
        const candidate = table[slot];
        if (candidate === -1) break;
        const offset = candidate * 5;
        if (data[offset] === v0 && data[offset + 1] === v1 && data[offset + 2] === v2 &&
            data[offset + 4] === v4 && (compressSpeed || data[offset + 3] === v3)) {
          existing = candidate;
          break;
        }
        slot = slot + 1 & (tableSize - 1);
      }
      if (existing !== -1) {
        if (compressSpeed && v3 > data[existing * 5 + 3]) {
          const offset = existing * 5;
          data[offset + 3] = v3;
          parent[existing] = stateIndex;
          choice[existing] = optionIndex;
        }
        continue;
      }
      if (count === stateCapacity) growStates();
      if (count + 1 > tableSize * 0.7) {
        rehash();
        slot = hash & (tableSize - 1);
        while (table[slot] !== -1) slot = slot + 1 & (tableSize - 1);
      }
      const offset = count * 5;
      data[offset] = v0;
      data[offset + 1] = v1;
      data[offset + 2] = v2;
      data[offset + 3] = v3;
      data[offset + 4] = v4;
      parent[count] = stateIndex;
      choice[count] = optionIndex;
      table[slot] = count;
      count++;
    }
  }

  return {
    count,
    data: data.slice(0, count * 5),
    parent: parent.slice(0, count),
    choice: choice.slice(0, count),
  };
}

function suffixMaxDimension(grid: Int32Array, size: number, stride: number, dimensionSize: number): void {
  const high = stride * dimensionSize;
  for (let outer = 0; outer < size; outer += high) {
    for (let coordinate = dimensionSize - 2; coordinate >= 0; coordinate--) {
      const base = outer + coordinate * stride;
      for (let inner = 0; inner < stride; inner++) {
        const index = base + inner;
        const upward = grid[index + stride];
        if (upward > grid[index]) grid[index] = upward;
      }
    }
  }
}

/**
 * Removes states dominated in every damage-relevant dimension. This is only valid for
 * DPS-mode evaluation, where speed is strictly beneficial; exact-GCD mode needs lower-speed
 * configurations for tuning and must not use this pruning.
 */
export function pruneDominatedFastLayer(layer: FastLayer): FastLayer {
  if (layer.count <= 1) return layer;
  const dimensions = [1, 2, 3, 4];
  const sizes: number[] = [];
  const coordinateMaps: Map<number, number>[] = [];
  let gridSize = 1;
  for (const dimension of dimensions) {
    const values = new Set<number>();
    for (let stateIndex = 0; stateIndex < layer.count; stateIndex++) {
      values.add(layer.data[stateIndex * 5 + dimension]);
    }
    const sorted = [...values].sort((a, b) => a - b);
    const map = new Map<number, number>();
    for (let index = 0; index < sorted.length; index++) map.set(sorted[index], index);
    coordinateMaps.push(map);
    sizes.push(sorted.length);
    gridSize *= sorted.length;
    // The grid method is useful for the highly quantized endgame state space, but a very
    // sparse early layer can theoretically have a large coordinate product. Skipping such
    // a layer is conservative and never affects correctness.
    if (gridSize > 8_000_000) return layer;
  }

  const grid = new Int32Array(gridSize).fill(-1);
  const stride = [
    sizes[1] * sizes[2] * sizes[3],
    sizes[2] * sizes[3],
    sizes[3],
    1,
  ];
  const coordinates = new Int32Array(4);
  const gridIndexes = new Int32Array(layer.count);
  for (let stateIndex = 0; stateIndex < layer.count; stateIndex++) {
    const offset = stateIndex * 5;
    for (let dimension = 0; dimension < 4; dimension++) {
      coordinates[dimension] = coordinateMaps[dimension].get(layer.data[offset + dimensions[dimension]])!;
    }
    const gridIndex = ((coordinates[0] * sizes[1] + coordinates[1]) * sizes[2] + coordinates[2]) * sizes[3] + coordinates[3];
    gridIndexes[stateIndex] = gridIndex;
    const crt = layer.data[offset];
    if (crt > grid[gridIndex]) grid[gridIndex] = crt;
  }

  for (let dimension = 0; dimension < 4; dimension++) {
    suffixMaxDimension(grid, gridSize, stride[dimension], sizes[dimension]);
  }

  let write = 0;
  for (let read = 0; read < layer.count; read++) {
    const offset = read * 5;
    const crt = layer.data[offset];
    const gridIndex = gridIndexes[read];
    let dominated = grid[gridIndex] > crt;
    if (!dominated) {
      for (let dimension = 0; dimension < 4; dimension++) {
        const coordinate = coordinateMaps[dimension].get(layer.data[offset + dimensions[dimension]])!;
        if (coordinate + 1 < sizes[dimension] && grid[gridIndex + stride[dimension]] >= crt) {
          dominated = true;
          break;
        }
      }
    }
    if (dominated) continue;
    if (write !== read) {
      layer.data.copyWithin(write * 5, offset, offset + 5);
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

export interface NumericFood {
  id: G.GearId,
  caps: StatVector,
  rates: StatVector,
}

interface PreparedFastBundle {
  bundle: GearBundle,
  attack: number,
  weaponDamage: number,
  baseSpeed: number,
}

interface PreparedFastGroup {
  bundles: PreparedFastBundle[],
}

interface FastEvaluation {
  score: number,
  damage: number,
  gcd: number,
  attack: number,
  weaponDamage: number,
  vector: StatVector,
  food?: NumericFood,
  chosen: PreparedFastBundle[],
  layers: FastLayer[],
  terminalStateIndex: number,
}

export interface NumericContext {
  job: G.Job,
  jobLevel: G.JobLevel,
  attackStat: G.Stat,
  magicWeapon: boolean,
  baseAttack: number,
  ap: number,
  main: number,
  sub: number,
  div: number,
  det: number,
  detTrunc: number,
  attackModifier: number,
  partyBonus: number,
  traitDamageMultiplier: number,
  bluMimicry: number,
}

export function numericFood(food: G.Food, job: G.Job): NumericFood {
  const caps: StatVector = [0, 0, 0, 0, 0];
  const rates: StatVector = [0, 0, 0, 0, 0];
  for (let index = 0; index < 5; index++) {
    const stat = statOfVectorIndex(job, index)!;
    caps[index] = food.stats[stat] ?? 0;
    rates[index] = food.statRates[stat] ?? 0;
  }
  return { id: food.id, caps, rates };
}

export function applyNumericFood(vector: StatVector, food: NumericFood | undefined): StatVector {
  if (food === undefined) return vector.slice() as StatVector;
  const result = vector.slice() as StatVector;
  for (let index = 0; index < 5; index++) {
    if (food.caps[index] === 0) continue;
    const bonus = food.rates[index] === 0 ? food.caps[index] :
      Math.min(food.caps[index], floor(vector[index] * food.rates[index] / 100));
    result[index] += bonus;
  }
  return result;
}

export function evaluateNumericValues(
  context: NumericContext,
  attack: number,
  weaponDamage: number,
  crt: number,
  detStat: number,
  dht: number,
  speed: number,
  ten: number,
) {
  const { main, sub, div, det, detTrunc } = context;
  const crtChance = floor(200 * (crt - sub) / div + 50 + context.bluMimicry) / 1000;
  const crtDamage = floor(200 * (crt - sub) / div + 1400) / 1000;
  const detDamage = floor((140 * (detStat - main) / det + 1000) / detTrunc) * detTrunc / 1000;
  const dhtChance = floor(550 * (dht - sub) / div + context.bluMimicry) / 1000;
  const tenDamage = floor(112 * (ten - sub) / div + 1000) / 1000;
  const bluAddition = context.job === 'BLU' ? G.bluMdmgAdditions[attack - context.baseAttack] ?? 0 : 0;
  const totalWeaponDamage = floor(main * context.attackModifier / 1000) + weaponDamage + bluAddition;
  const mainDamage = floor(context.ap * (floor(attack * context.partyBonus) - main) / main + 100) / 100;
  const damage = 0.01 * totalWeaponDamage * mainDamage * detDamage * tenDamage * context.traitDamageMultiplier *
    ((crtDamage - 1) * crtChance + 1) * (0.25 * dhtChance + 1);
  const gcd = floor(floor((1000 - floor(130 * (speed - sub) / div)) * 2500 / 1000) *
    (context.jobLevel >= 80 && G.jobSchemas[context.job].statModifiers?.gcd || 100) / 1000) / 100;
  return { damage, gcd };
}

export function evaluateNumeric(context: NumericContext, attack: number, weaponDamage: number, vector: StatVector) {
  return evaluateNumericValues(context, attack, weaponDamage,
    vector[V_CRT], vector[V_DET], vector[V_DHT], vector[V_SPD], vector[V_TEN]);
}

function insertFastEvaluation(top: FastEvaluation[], evaluation: FastEvaluation, maxResults: number): void {
  if (top.length >= maxResults && evaluation.score <= top[top.length - 1].score) return;
  let position = top.length;
  while (position > 0 && evaluation.score > top[position - 1].score) position--;
  top.splice(position, 0, evaluation);
  if (top.length > maxResults) top.length = maxResults;
}

export function reconstructFastMateria(layers: FastLayer[], gears: SolverGear[], terminalStateIndex: number): MeldOption[] {
  const options: MeldOption[] = new Array(gears.length);
  let stateIndex = terminalStateIndex;
  for (let gearIndex = gears.length - 1; gearIndex >= 0; gearIndex--) {
    const layer = layers[gearIndex + 1];
    options[gearIndex] = gears[gearIndex].meldOptions[layer.choice[stateIndex]];
    stateIndex = layer.parent[stateIndex];
  }
  return options;
}

export function solveFast(input: SolverInput): SolveSummary {
  const started = Date.now();
  const candidates = generateCandidates(input);
  const schema = G.jobSchemas[input.job];
  const mainStat = schema.mainStat!;
  const attackStat = (mainStat === 'VIT' ? 'STR' : mainStat) as G.Stat;
  const magicWeapon = mainStat === 'MND' || mainStat === 'INT';
  const weaponDamageStat = magicWeapon ? 'MDMG' : 'PDMG';
  const baseStats = computeBaseStats(input.job, input.jobLevel, input.clan);
  const baseVector: StatVector = [0, 0, 0, 0, 0];
  for (let index = 0; index < 5; index++) {
    const stat = statOfVectorIndex(input.job, index)!;
    baseVector[index] = baseStats[stat] ?? 0;
  }
  const levelMod = G.jobLevelModifiers[input.jobLevel];
  const context: NumericContext = {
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
  };

  const groups: PreparedFastGroup[] = candidates.groups.map(group => ({
    bundles: group.bundles.map(bundle => {
      let attack = 0;
      let weaponDamage = 0;
      let baseSpeed = 0;
      for (const gear of bundle.gears) {
        attack += gear.stats[attackStat] ?? 0;
        weaponDamage += gear.stats[weaponDamageStat] ?? 0;
        baseSpeed += gear.baseVector[V_SPD];
      }
      return { bundle, attack, weaponDamage, baseSpeed };
    }),
  }));

  const foods: (NumericFood | undefined)[] = [undefined,
    ...generateFoodCandidates(input).map(food => numericFood(food, input.job))];
  const compressSpeed = input.mode === 'target-gcd';
  const targetRange = input.mode === 'target-gcd' ?
    speedRangeForGcd(input.job, input.jobLevel, input.targetGcd!) : undefined;
  const maxResults = input.maxResults ?? 10;
  const top: FastEvaluation[] = [];
  let examined = 0;

  const layers: FastLayer[] = [initialFastLayer(baseVector)];
  const chosen: PreparedFastBundle[] = [];

  const evaluateLeaf = (attack: number, weaponDamage: number, baseSpeed: number) => {
    examined++;
    const layer = layers[layers.length - 1];
    for (let stateIndex = 0; stateIndex < layer.count; stateIndex++) {
      const offset = stateIndex * 5;
      const vector = Array.from(layer.data.slice(offset, offset + 5)) as StatVector;
      for (const food of foods) {
        if (input.mode === 'target-gcd') {
          const [targetMin, targetMax] = targetRange!;
          const speedFoodIndex = V_SPD;
          const maxPreFood = vector[speedFoodIndex];
          const minBonus = food === undefined || food.caps[speedFoodIndex] === 0 ? 0 :
            Math.min(food.caps[speedFoodIndex], floor(baseSpeed * food.rates[speedFoodIndex] / 100));
          const maxBonus = food === undefined || food.caps[speedFoodIndex] === 0 ? 0 :
            Math.min(food.caps[speedFoodIndex], floor(maxPreFood * food.rates[speedFoodIndex] / 100));
          if (baseSpeed + minBonus > targetMax || maxPreFood + maxBonus < targetMin) continue;
        }
        const finalVector = applyNumericFood(vector, food);
        const effects = evaluateNumeric(context, attack, weaponDamage, finalVector);
        const score = input.mode === 'target-gcd' ? effects.damage : effects.damage / effects.gcd;
        insertFastEvaluation(top, {
          score,
          damage: effects.damage,
          gcd: effects.gcd,
          attack,
          weaponDamage,
          vector: finalVector,
          food,
          chosen: chosen.slice(),
          layers: layers.slice(),
          terminalStateIndex: stateIndex,
        }, maxResults);
      }
    }
  };

  const visitGroup = (groupIndex: number, attack: number, weaponDamage: number, baseSpeed: number) => {
    if (groupIndex === groups.length) {
      evaluateLeaf(attack, weaponDamage, baseSpeed);
      return;
    }
    for (const prepared of groups[groupIndex].bundles) {
      const layerMark = layers.length;
      for (const gear of prepared.bundle.gears) {
        layers.push(extendFastLayer(layers[layers.length - 1], gear, compressSpeed));
      }
      chosen.push(prepared);
      visitGroup(groupIndex + 1, attack + prepared.attack, weaponDamage + prepared.weaponDamage,
        baseSpeed + prepared.baseSpeed);
      chosen.pop();
      layers.length = layerMark;
    }
  };

  visitGroup(0, context.baseAttack, 0, 0);

  const results: SolverResult[] = top.map(evaluation => {
    const gearsFlat = evaluation.chosen.flatMap(prepared => prepared.bundle.gears);
    const materiaOptions = reconstructFastMateria(evaluation.layers, gearsFlat, evaluation.terminalStateIndex);
    const gears = gearsFlat.map((gear, index) => ({
      id: gear.data.id,
      slot: gear.data.slot,
      customStats: gear.customStats,
      materias: materiaOptions[index].statIndexes.map((statIndex, slotIndex) => ({
        stat: statOfVectorIndex(input.job, statIndex)!,
        grade: materiaOptions[index].grades[slotIndex],
        advanced: slotIndex >= gear.data.materiaSlot,
      })),
    }));
    const stats: G.Stats = {
      CRT: evaluation.vector[V_CRT],
      DET: evaluation.vector[V_DET],
      DHT: evaluation.vector[V_DHT],
      TEN: evaluation.vector[V_TEN],
      [G.jobSchemas[input.job].stats.includes('SPS') ? 'SPS' : 'SKS']: evaluation.vector[V_SPD],
      [attackStat]: evaluation.attack,
    };
    return {
      score: evaluation.score,
      damage: evaluation.damage,
      gcd: evaluation.gcd,
      stats,
      gears,
      foodId: evaluation.food?.id,
    };
  });

  return {
    results,
    examined,
    combinationCount: candidates.combinationCount,
    elapsedMs: Date.now() - started,
  };
}
