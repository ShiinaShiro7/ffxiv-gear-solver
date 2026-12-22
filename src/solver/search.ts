import * as G from '../game.ts';
import { applyFoodStats, calculateEffects, computeBaseStats, speedRangeForGcd } from './calculate.ts';
import { generateCandidates, generateFoodCandidates } from './candidates.ts';
import { V_CRT, V_DHT, V_DET, V_SPD, V_TEN, statOfVectorIndex, vectorIndexOfStat } from './materia.ts';
import type { GearBundle, SolverCandidates, SolverGear } from './candidates.ts';
import type { MeldOption, StatVector } from './materia.ts';
import type { SolverInput, SolverResult } from './types.ts';

interface DpState {
  vector: StatVector,
  parent: number,
  optionIndex: number,
}

interface DpLayer {
  states: DpState[],
}

interface PreparedBundle {
  bundle: GearBundle,
  fixedStats: G.Stats,
  baseSpeed: number,
}

interface PreparedGroup {
  key: string,
  slots: number[],
  bundles: PreparedBundle[],
}

interface CandidateEvaluation {
  score: number,
  damage: number,
  gcd: number,
  stats: G.Stats,
  food?: G.Food,
  chosen: PreparedBundle[],
  layers: DpLayer[],
  terminalStateIndex: number,
  approximateSpeedFeasible?: boolean,
}

function zero(): StatVector {
  return [0, 0, 0, 0, 0];
}

function initialLayer(): DpLayer {
  return { states: [{ vector: zero(), parent: -1, optionIndex: 0 }] };
}

function targetKey(vector: StatVector, compressSpeed: boolean): string {
  return compressSpeed ?
    `${vector[V_CRT]},${vector[V_DET]},${vector[V_DHT]},${vector[V_TEN]}` :
    vector.join(',');
}

function extendLayer(layer: DpLayer, gear: SolverGear, compressSpeed: boolean): DpLayer {
  const map = new Map<string, number>();
  const states: DpState[] = [];
  for (let stateIndex = 0; stateIndex < layer.states.length; stateIndex++) {
    const state = layer.states[stateIndex];
    for (let optionIndex = 0; optionIndex < gear.meldOptions.length; optionIndex++) {
      const option = gear.meldOptions[optionIndex];
      const vector = state.vector.map((value, index) => value + option.vector[index]) as StatVector;
      const key = targetKey(vector, compressSpeed);
      const existingIndex = map.get(key);
      if (existingIndex === undefined) {
        map.set(key, states.length);
        states.push({ vector, parent: stateIndex, optionIndex });
      } else if (compressSpeed && vector[V_SPD] > states[existingIndex].vector[V_SPD]) {
        states[existingIndex] = { vector, parent: stateIndex, optionIndex };
      }
    }
  }
  return { states };
}

function addStatsInto(target: G.Stats, addition: G.Stats): void {
  for (const [stat, value] of Object.entries(addition) as G.StatPairs) {
    target[stat] = (target[stat] ?? 0) + value;
  }
}

function fixedContribution(gear: SolverGear, job: G.Job): G.Stats {
  const stats: G.Stats = {};
  for (const [stat, value] of Object.entries(gear.stats) as G.StatPairs) {
    if (vectorIndexOfStat(job, stat) !== undefined) continue;
    stats[stat] = (stats[stat] ?? 0) + value;
  }
  return stats;
}

function prepareCandidates(candidates: SolverCandidates, job: G.Job): PreparedGroup[] {
  return candidates.groups.map(group => ({
    key: group.key,
    slots: group.slots,
    bundles: group.bundles.map(bundle => {
      const fixedStats: G.Stats = {};
      let baseSpeed = 0;
      for (const gear of bundle.gears) {
        addStatsInto(fixedStats, fixedContribution(gear, job));
        baseSpeed += gear.baseVector[V_SPD];
      }
      return { bundle, fixedStats, baseSpeed };
    }),
  }));
}

function statsForVector(base: G.Stats, vector: StatVector, job: G.Job): G.Stats {
  const stats: G.Stats = { ...base };
  for (let index = 0; index < vector.length; index++) {
    const stat = statOfVectorIndex(job, index);
    if (stat === undefined) continue;
    stats[stat] = (stats[stat] ?? 0) + vector[index];
  }
  return stats;
}

function foodSpeedBonus(food: G.Food | undefined, speedStat: 'SKS' | 'SPS', preFoodSpeed: number): number {
  if (food === undefined) return 0;
  const cap = food.stats[speedStat];
  if (cap === undefined) return 0;
  const rate = food.statRates[speedStat];
  if (rate === undefined) return cap;
  return Math.min(cap, Math.trunc(preFoodSpeed * rate / 100 + 1e-7));
}

function insertEvaluation(top: CandidateEvaluation[], evaluation: CandidateEvaluation, maxResults: number): void {
  if (top.length >= maxResults && evaluation.score <= top[top.length - 1].score) return;
  let position = top.length;
  while (position > 0 && evaluation.score > top[position - 1].score) position--;
  top.splice(position, 0, evaluation);
  if (top.length > maxResults) top.length = maxResults;
}

function reconstructMateria(layers: DpLayer[], gears: SolverGear[], terminalStateIndex: number): MeldOption[] {
  const options: MeldOption[] = new Array(gears.length);
  let stateIndex = terminalStateIndex;
  for (let gearIndex = gears.length - 1; gearIndex >= 0; gearIndex--) {
    const layer = layers[gearIndex + 1];
    const state = layer.states[stateIndex];
    options[gearIndex] = gears[gearIndex].meldOptions[state.optionIndex];
    stateIndex = state.parent;
  }
  return options;
}

export interface SolveSummary {
  results: SolverResult[],
  examined: number,
  combinationCount: number,
  elapsedMs: number,
}

export function solve(input: SolverInput): SolveSummary {
  const started = Date.now();
  const candidates = generateCandidates(input);
  const groups = prepareCandidates(candidates, input.job);
  const foods: (G.Food | undefined)[] = [undefined, ...generateFoodCandidates(input)];
  const baseStats = computeBaseStats(input.job, input.jobLevel, input.clan);
  const compressSpeed = input.mode === 'target-gcd';
  const speedStat = input.job && G.jobSchemas[input.job].stats.includes('SPS') ? 'SPS' as const : 'SKS' as const;
  const targetRange = input.mode === 'target-gcd' ?
    speedRangeForGcd(input.job, input.jobLevel, input.targetGcd!) : undefined;
  const maxResults = input.maxResults ?? 10;
  const top: CandidateEvaluation[] = [];
  let examined = 0;

  const evaluateLeaf = (
    layer: DpLayer,
    layers: DpLayer[],
    fixedStats: G.Stats,
    baseSpeed: number,
    chosen: PreparedBundle[],
  ) => {
    examined++;
    for (let stateIndex = 0; stateIndex < layer.states.length; stateIndex++) {
      const vector = layer.states[stateIndex].vector;
      const statsWithoutFood = statsForVector(fixedStats, vector, input.job);
      for (const food of foods) {
        if (input.mode === 'target-gcd') {
          const [targetMin, targetMax] = targetRange!;
          const maxPreFood = vector[V_SPD];
          const minPostFood = baseSpeed + foodSpeedBonus(food, speedStat, baseSpeed);
          const maxPostFood = maxPreFood + foodSpeedBonus(food, speedStat, maxPreFood);
          if (maxPostFood < targetMin || minPostFood > targetMax) continue;
        }
        const stats = applyFoodStats(statsWithoutFood, food ?? { stats: {}, statRates: {} } as G.Food);
        const effects = calculateEffects(input.job, input.jobLevel, stats, baseStats);
        if (effects === undefined) continue;
        const score = input.mode === 'target-gcd' ? effects.damage : effects.damage / effects.gcd;
        insertEvaluation(top, {
          score,
          damage: effects.damage,
          gcd: effects.gcd,
          stats,
          food,
          chosen: chosen.slice(),
          layers: layers.slice(),
          terminalStateIndex: stateIndex,
          approximateSpeedFeasible: input.mode === 'target-gcd' ? true : undefined,
        }, maxResults);
      }
    }
  };

  const visitGroup = (
    groupIndex: number,
    layer: DpLayer,
    layers: DpLayer[],
    fixedStats: G.Stats,
    baseSpeed: number,
    chosen: PreparedBundle[],
    gearsFlat: SolverGear[],
  ) => {
    if (groupIndex === groups.length) {
      evaluateLeaf(layer, layers, fixedStats, baseSpeed, chosen);
      return;
    }
    const group = groups[groupIndex];
    for (const prepared of group.bundles) {
      let currentLayer = layer;
      const currentLayers = layers.slice();
      const currentGears = gearsFlat.slice();
      for (const gear of prepared.bundle.gears) {
        currentLayer = extendLayer(currentLayer, gear, compressSpeed);
        currentLayers.push(currentLayer);
        currentGears.push(gear);
      }
      const currentFixed = { ...fixedStats };
      addStatsInto(currentFixed, prepared.fixedStats);
      chosen.push(prepared);
      visitGroup(groupIndex + 1, currentLayer, currentLayers, currentFixed,
        baseSpeed + prepared.baseSpeed, chosen, currentGears);
      chosen.pop();
    }
  };

  const initialFixed = { ...baseStats };
  visitGroup(0, initialLayer(), [initialLayer()], initialFixed, 0, [], []);

  const results: SolverResult[] = top.map(evaluation => {
    const gearsFlat = evaluation.chosen.flatMap(prepared => prepared.bundle.gears);
    const materiaOptions = reconstructMateria(evaluation.layers, gearsFlat, evaluation.terminalStateIndex);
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
    return {
      score: evaluation.score,
      damage: evaluation.damage,
      gcd: evaluation.gcd,
      stats: evaluation.stats,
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
