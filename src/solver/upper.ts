import * as G from '../game.ts';
import { floor, speedRangeForGcd } from './calculate.ts';
import { numericFood } from './fast.ts';
import { meldableStatIndexes, statOfVectorIndex, V_CRT, V_DET, V_DHT, V_SPD, V_TEN } from './materia.ts';
import type { NumericContext, NumericFood } from './fast.ts';
import type { GearBundle, SolverCandidates } from './candidates.ts';
import type { StatVector } from './materia.ts';
import type { SolverInput } from './types.ts';
import type { FixedContext } from './fixed.ts';

export interface UpperGearset {
  bundles: GearBundle[],
  upperScore: number,
  attack: number,
  weaponDamage: number,
}

interface Aggregate {
  attack: number,
  weaponDamage: number,
  baseVector: StatVector,
  capSpace: StatVector,
  totalSlots: number,
  /** Lowest possible equipment/base speed represented by this aggregate relaxation. */
  minimumSpeed: number,
}

function maximizeFactorProduct(
  factors: Float64Array[],
  statIndexes: number[],
  totalSlots: number,
  dp: Float64Array,
  next: Float64Array,
): number {
  const firstStat = statIndexes[0];
  if (firstStat === undefined) return 1;
  const firstFactor = factors[firstStat];
  for (let count = 0; count <= totalSlots; count++) dp[count] = firstFactor[count];
  let current = dp;
  let target = next;
  for (let statPosition = 1; statPosition < statIndexes.length; statPosition++) {
    target.fill(0, 0, totalSlots + 1);
    const factor = factors[statIndexes[statPosition]];
    for (let used = 0; used <= totalSlots; used++) {
      const base = current[used];
      for (let count = 0; count <= totalSlots - used; count++) {
        const value = base * factor[count];
        const targetIndex = used + count;
        if (value > target[targetIndex]) target[targetIndex] = value;
      }
    }
    const temporary = current;
    current = target;
    target = temporary;
  }
  return current[totalSlots];
}

function statContribution(context: NumericContext, statIndex: number, value: number): number {
  const { main, sub, div, det, detTrunc } = context;
  switch (statIndex) {
    case V_CRT: {
      const crtChance = floor(200 * (value - sub) / div + 50 + context.bluMimicry) / 1000;
      const crtDamage = floor(200 * (value - sub) / div + 1400) / 1000;
      return (crtDamage - 1) * crtChance + 1;
    }
    case V_DET:
      return floor((140 * (value - main) / det + 1000) / detTrunc) * detTrunc / 1000;
    case V_DHT:
      return 0.25 * (floor(550 * (value - sub) / div + context.bluMimicry) / 1000) + 1;
    case V_TEN:
      return floor(112 * (value - sub) / div + 1000) / 1000;
    case V_SPD: {
      const gcd = floor(floor((1000 - floor(130 * (value - sub) / div)) * 2500 / 1000) *
        (context.jobLevel >= 80 && G.jobSchemas[context.job].statModifiers?.gcd || 100) / 1000) / 100;
      return 1 / gcd;
    }
    default:
      return 1;
  }
}

function emptyVector(): StatVector {
  return [0, 0, 0, 0, 0];
}

function createUpperEvaluator(
  input: SolverInput,
  context: FixedContext,
  foodData: G.Food[],
): (aggregate: Aggregate) => number {
  const numeric: NumericContext = context.numeric;
  const meldStats = meldableStatIndexes(input.job);
  const foods: (NumericFood | undefined)[] = [undefined, ...foodData.map(food => numericFood(food, input.job))];
  const targetRange = input.mode === 'target-gcd' ?
    speedRangeForGcd(input.job, input.jobLevel, input.targetGcd!) : undefined;
  const meldPositions = new Array<number>(5).fill(-1);
  for (let i = 0; i < meldStats.length; i++) meldPositions[meldStats[i]] = i;
  const optimizedStats = meldStats.filter(statIndex => input.mode === 'dps' || statIndex !== V_SPD);
  const optimizedStatFlags = [false, false, false, false, false];
  for (const statIndex of optimizedStats) optimizedStatFlags[statIndex] = true;
  const fixedStats = [V_CRT, V_DET, V_DHT, V_SPD, V_TEN].filter(statIndex => !optimizedStats.includes(statIndex));
  const maxSlots = 80;
  const factors = Array.from({ length: 5 }, () => new Float64Array(maxSlots));
  const speedPost = new Float64Array(maxSlots);
  const dp = new Float64Array(maxSlots);
  const nextDp = new Float64Array(maxSlots);

  return aggregate => {
    const { attack, weaponDamage, baseVector, capSpace, totalSlots, minimumSpeed } = aggregate;
    const bluAddition = numeric.job === 'BLU' ? G.bluMdmgAdditions[attack - numeric.baseAttack] ?? 0 : 0;
    const totalWeaponDamage = floor(numeric.main * numeric.attackModifier / 1000) + weaponDamage + bluAddition;
    const mainDamage = floor(numeric.ap * (floor(attack * numeric.partyBonus) - numeric.main) / numeric.main + 100) / 100;
    const constant = 0.01 * totalWeaponDamage * mainDamage * numeric.traitDamageMultiplier;

    let upperScore = 0;
    for (const food of foods) {
      for (let statIndex = 0; statIndex < 5; statIndex++) {
        const values = factors[statIndex];
        const position = meldPositions[statIndex];
        const foodCap = food?.caps[statIndex] ?? 0;
        const foodRate = food?.rates[statIndex] ?? 0;
        const highestNeededCount = optimizedStatFlags[statIndex] || statIndex === V_SPD ? totalSlots : 0;
        for (let count = 0; count <= highestNeededCount; count++) {
          const gain = position === -1 ? 0 : Math.min(count * 54, capSpace[statIndex]);
          const preFood = baseVector[statIndex] + gain;
          const bonus = foodCap === 0 ? 0 : foodRate === 0 ? foodCap :
            Math.min(foodCap, floor(preFood * foodRate / 100));
          const postFood = preFood + bonus;
          values[count] = statIndex === V_SPD && input.mode === 'target-gcd' ? 1 :
            statContribution(numeric, statIndex, postFood);
          if (statIndex === V_SPD) speedPost[count] = postFood;
        }
      }

      let availableSlots = totalSlots;
      if (input.mode === 'target-gcd') {
        const speedFoodCap = food?.caps[V_SPD] ?? 0;
        const speedFoodRate = food?.rates[V_SPD] ?? 0;
        const lowerBonus = speedFoodCap === 0 ? 0 : speedFoodRate === 0 ? speedFoodCap :
          Math.min(speedFoodCap, floor(minimumSpeed * speedFoodRate / 100));
        if (minimumSpeed + lowerBonus > targetRange![1]) continue;
        let requiredSpeedMateria = -1;
        for (let count = 0; count <= totalSlots; count++) {
          if (speedPost[count] >= targetRange![0]) {
            requiredSpeedMateria = count;
            break;
          }
        }
        if (requiredSpeedMateria === -1) continue;
        availableSlots -= requiredSpeedMateria;
      }
      let score = constant;
      for (const statIndex of fixedStats) score *= factors[statIndex][0];
      score *= maximizeFactorProduct(factors, optimizedStats, availableSlots, dp, nextDp);
      if (score > upperScore) upperScore = score;
    }
    // Multiplication order differs slightly from the exact evaluator. Inflate by a
    // tiny relative margin so floating-point roundoff can never make the bound invalid.
    return upperScore * (1 + 1e-12);
  };
}

function aggregateOfBundle(bundle: GearBundle, input: SolverInput, context: FixedContext): Aggregate {
  const attackStat = context.numeric.attackStat;
  const weaponDamageStat = context.numeric.magicWeapon ? 'MDMG' : 'PDMG';
  const aggregate: Aggregate = {
    attack: 0,
    weaponDamage: 0,
    baseVector: emptyVector(),
    capSpace: emptyVector(),
    totalSlots: 0,
    minimumSpeed: 0,
  };
  for (const gear of bundle.gears) {
    aggregate.attack += gear.stats[attackStat] ?? 0;
    aggregate.weaponDamage += gear.stats[weaponDamageStat] ?? 0;
    // Synced gear exposes a single empty meld option: no slots and no cap space.
    const effectiveSlots = gear.meldOptions[0]?.statIndexes.length ?? 0;
    aggregate.totalSlots += effectiveSlots;
    for (let index = 0; index < 5; index++) {
      aggregate.baseVector[index] += gear.baseVector[index];
      if (effectiveSlots > 0) {
        const stat = statOfVectorIndex(input.job, index)!;
        const cap = G.getCaps(gear.data)[stat] ?? 0;
        aggregate.capSpace[index] += Math.max(0, cap - gear.baseVector[index]);
      }
    }
  }
  aggregate.minimumSpeed = aggregate.baseVector[V_SPD];
  return aggregate;
}

function addAggregate(target: Aggregate, addition: Aggregate): void {
  target.attack += addition.attack;
  target.weaponDamage += addition.weaponDamage;
  target.totalSlots += addition.totalSlots;
  target.minimumSpeed += addition.minimumSpeed;
  for (let index = 0; index < 5; index++) {
    target.baseVector[index] += addition.baseVector[index];
    target.capSpace[index] += addition.capSpace[index];
  }
}

function subtractAggregate(target: Aggregate, subtraction: Aggregate): void {
  target.attack -= subtraction.attack;
  target.weaponDamage -= subtraction.weaponDamage;
  target.totalSlots -= subtraction.totalSlots;
  target.minimumSpeed -= subtraction.minimumSpeed;
  for (let index = 0; index < 5; index++) {
    target.baseVector[index] -= subtraction.baseVector[index];
    target.capSpace[index] -= subtraction.capSpace[index];
  }
}

function setUpperEvaluationAggregate(
  target: Aggregate,
  current: Aggregate,
  addition: Aggregate,
  suffix: Aggregate,
): void {
  target.attack = current.attack + addition.attack + suffix.attack;
  target.weaponDamage = current.weaponDamage + addition.weaponDamage + suffix.weaponDamage;
  target.totalSlots = current.totalSlots + addition.totalSlots + suffix.totalSlots;
  target.minimumSpeed = current.minimumSpeed + addition.minimumSpeed + suffix.minimumSpeed;
  for (let index = 0; index < 5; index++) {
    target.baseVector[index] = current.baseVector[index] + addition.baseVector[index] + suffix.baseVector[index];
    target.capSpace[index] = current.capSpace[index] + addition.capSpace[index] + suffix.capSpace[index];
  }
}

function initialAggregate(context: FixedContext): Aggregate {
  return {
    attack: context.numeric.baseAttack,
    weaponDamage: 0,
    baseVector: context.baseVector.slice() as StatVector,
    capSpace: emptyVector(),
    totalSlots: 0,
    minimumSpeed: context.baseVector[V_SPD],
  };
}

function copyAggregate(aggregate: Aggregate): Aggregate {
  return {
    attack: aggregate.attack,
    weaponDamage: aggregate.weaponDamage,
    baseVector: aggregate.baseVector.slice() as StatVector,
    capSpace: aggregate.capSpace.slice() as StatVector,
    totalSlots: aggregate.totalSlots,
    minimumSpeed: aggregate.minimumSpeed,
  };
}

function optimisticSuffixAggregates(
  input: SolverInput,
  candidates: SolverCandidates,
  aggregateFor: (bundle: GearBundle) => Aggregate,
): Aggregate[] {
  const suffix: Aggregate[] = Array.from({ length: candidates.groups.length + 1 }, () => ({
    attack: 0,
    weaponDamage: 0,
    baseVector: emptyVector(),
    capSpace: emptyVector(),
    totalSlots: 0,
    minimumSpeed: 0,
  }));
  for (let groupIndex = candidates.groups.length - 1; groupIndex >= 0; groupIndex--) {
    const current = copyAggregate(suffix[groupIndex + 1]);
    const first = aggregateFor(candidates.groups[groupIndex].bundles[0]);
    const maxima: Aggregate = {
      attack: first.attack,
      weaponDamage: first.weaponDamage,
      baseVector: first.baseVector.slice() as StatVector,
      capSpace: first.capSpace.slice() as StatVector,
      totalSlots: first.totalSlots,
      minimumSpeed: first.minimumSpeed,
    };
    let minimumSpeed = first.baseVector[V_SPD];
    for (const bundle of candidates.groups[groupIndex].bundles.slice(1)) {
      const aggregate = aggregateFor(bundle);
      maxima.attack = Math.max(maxima.attack, aggregate.attack);
      maxima.weaponDamage = Math.max(maxima.weaponDamage, aggregate.weaponDamage);
      maxima.totalSlots = Math.max(maxima.totalSlots, aggregate.totalSlots);
      minimumSpeed = Math.min(minimumSpeed, aggregate.baseVector[V_SPD]);
      for (let statIndex = 0; statIndex < 5; statIndex++) {
        maxima.baseVector[statIndex] = Math.max(maxima.baseVector[statIndex], aggregate.baseVector[statIndex]);
        maxima.capSpace[statIndex] = Math.max(maxima.capSpace[statIndex], aggregate.capSpace[statIndex]);
      }
    }
    maxima.minimumSpeed = minimumSpeed;
    addAggregate(current, maxima);
    suffix[groupIndex] = current;
  }
  return suffix;
}

interface UpperNode {
  groupIndex: number,
  parent?: UpperNode,
  bundle?: GearBundle,
  upperScore: number,
}

export interface UpperSearchControl {
  /** Complete subtrees whose upper bound cannot beat this score are skipped. */
  minimumScore: number,
  expandedNodes?: number,
  createdNodes?: number,
  leafNodes?: number,
  upperEvaluations?: number,
  upperCacheHits?: number,
  /**
   * Valid upper bound on every not-yet-explored leaf, maintained from the strongest
   * unvisited sibling at each depth of the current search path. Negative infinity once
   * the search space is exhausted. Read-only for consumers; written by the generator.
   */
  remainingBound?: number,
  /** Invoked periodically during long expansion stretches so callers can report progress. */
  pulse?: () => void,
  /** Set externally (e.g. on time limit) to unwind the search early with results so far. */
  aborted?: boolean,
}

/**
 * Lazily yields complete gearsets with depth-first branch-and-bound ordering.
 *
 * Children are visited in descending optimistic-bound order so strong leaves are found
 * early. `control.minimumScore` is intentionally mutable: the exact solver raises it as
 * Top-N incumbents improve, and this generator checks it before expanding or yielding every
 * node. The partial suffix relaxation is componentwise optimistic and therefore safe to
 * use for pruning. For target-GCD mode it tracks minimum future equipment speed separately:
 * speed is a feasibility constraint there, and using only a maximum could incorrectly
 * reject low-speed completions. At leaf nodes the aggregate is exact rather than relaxed.
 */
export function* iterateUpperGearsets(
  input: SolverInput,
  candidates: SolverCandidates,
  context: FixedContext,
  foodData: G.Food[],
  control: UpperSearchControl = { minimumScore: Number.NEGATIVE_INFINITY },
): Generator<UpperGearset> {
  if (candidates.groups.some(group => group.bundles.length === 0)) return;
  const evaluateUpper = createUpperEvaluator(input, context, foodData);
  const aggregateCache = new Map<string, Aggregate>();
  const aggregateFor = (bundle: GearBundle) => {
    let aggregate = aggregateCache.get(bundle.key);
    if (aggregate === undefined) {
      aggregate = aggregateOfBundle(bundle, input, context);
      aggregateCache.set(bundle.key, aggregate);
    }
    return aggregate;
  };
  const suffix = optimisticSuffixAggregates(input, candidates, aggregateFor);
  const upperCache = new Map<string, number>();
  const evaluateCachedUpper = (aggregate: Aggregate): number => {
    const key = [
      aggregate.attack,
      aggregate.weaponDamage,
      aggregate.totalSlots,
      aggregate.minimumSpeed,
      ...aggregate.baseVector,
      ...aggregate.capSpace,
    ].join(',');
    let score = upperCache.get(key);
    if (score === undefined) {
      score = evaluateUpper(aggregate);
      if (upperCache.size >= 4096) upperCache.clear();
      upperCache.set(key, score);
      control.upperEvaluations = (control.upperEvaluations ?? 0) + 1;
    } else {
      control.upperCacheHits = (control.upperCacheHits ?? 0) + 1;
    }
    return score;
  };

  const evaluationScratch: Aggregate = {
    attack: 0,
    weaponDamage: 0,
    baseVector: emptyVector(),
    capSpace: emptyVector(),
    totalSlots: 0,
    minimumSpeed: 0,
  };

  // frontier[depth] is the upper bound of the strongest unvisited sibling at that depth
  // of the current search path. Every unexplored leaf branches off the current path under
  // exactly one such sibling, so the maximum is a valid bound on all remaining work.
  const frontier: number[] = [];
  const updateRemainingBound = () => {
    let maximum = Number.NEGATIVE_INFINITY;
    for (const bound of frontier) {
      if (bound > maximum) maximum = bound;
    }
    control.remainingBound = maximum;
  };

  function* visit(node: UpperNode, currentAggregate: Aggregate): Generator<UpperGearset> {
    if (control.aborted === true) return;
    if (node.upperScore <= control.minimumScore) return;
    if (node.groupIndex === candidates.groups.length) {
      control.leafNodes = (control.leafNodes ?? 0) + 1;
      const bundles: GearBundle[] = [];
      for (let current: UpperNode | undefined = node; current?.bundle !== undefined; current = current.parent) {
        bundles.unshift(current.bundle);
      }
      yield {
        bundles,
        upperScore: node.upperScore,
        attack: currentAggregate.attack,
        weaponDamage: currentAggregate.weaponDamage,
      };
      return;
    }

    control.expandedNodes = (control.expandedNodes ?? 0) + 1;
    if (control.pulse !== undefined && control.expandedNodes % 2048 === 0) control.pulse();
    const children: UpperNode[] = [];
    const aggregateByBundle = new Map<GearBundle, Aggregate>();
    for (const bundle of candidates.groups[node.groupIndex].bundles) {
      control.createdNodes = (control.createdNodes ?? 0) + 1;
      const bundleAggregate = aggregateFor(bundle);
      aggregateByBundle.set(bundle, bundleAggregate);
      setUpperEvaluationAggregate(
        evaluationScratch,
        currentAggregate,
        bundleAggregate,
        suffix[node.groupIndex + 1],
      );
      children.push({
        groupIndex: node.groupIndex + 1,
        parent: node,
        bundle,
        upperScore: evaluateCachedUpper(evaluationScratch),
      });
    }
    children.sort((a, b) => b.upperScore - a.upperScore);
    const depth = node.groupIndex;
    for (let childIndex = 0; childIndex < children.length; childIndex++) {
      const child = children[childIndex];
      const nextSibling = children[childIndex + 1];
      frontier[depth] = nextSibling === undefined ? Number.NEGATIVE_INFINITY : nextSibling.upperScore;
      frontier.length = depth + 1;
      updateRemainingBound();
      const bundleAggregate = aggregateByBundle.get(child.bundle!)!;
      addAggregate(currentAggregate, bundleAggregate);
      yield* visit(child, currentAggregate);
      subtractAggregate(currentAggregate, bundleAggregate);
    }
    frontier.length = depth;
    updateRemainingBound();
  }

  const initial = initialAggregate(context);
  setUpperEvaluationAggregate(
    evaluationScratch,
    initial,
    suffix[candidates.groups.length],
    suffix[0],
  );
  const rootBound = evaluateCachedUpper(evaluationScratch);
  control.remainingBound = rootBound;
  yield* visit({
    groupIndex: 0,
    upperScore: rootBound,
  }, initial);
  // On a time-limited abort the frontier bound is still meaningful: it quantifies how much
  // better unproven branches could theoretically be. Only a naturally exhausted search
  // proves there is nothing left.
  if (control.aborted !== true) control.remainingBound = Number.NEGATIVE_INFINITY;
}

/** Materializes every upper bound in search order. Intended for small-space verification. */
export function upperBoundGearsets(
  input: SolverInput,
  candidates: SolverCandidates,
  context: FixedContext,
  foodData: G.Food[],
): UpperGearset[] {
  return [...iterateUpperGearsets(input, candidates, context, foodData)];
}
