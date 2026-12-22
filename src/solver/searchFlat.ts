import * as G from '../game.ts';
import { generateCandidates, generateFoodCandidates } from './candidates.ts';
import { buildOptionGroup, paretoMaximize } from './options.ts';
import type { FlatOption, OptionGroup } from './options.ts';
import { computeBaseStats, calculateEffects, floor } from './calculate.ts';
import { V_CRT, V_DET, V_DHT, V_SPD, V_TEN, VECTOR_SIZE, speedStatOf, statOfVectorIndex } from './materia.ts';
import type { StatVector } from './materia.ts';
import { solverResultKey } from './dedupe.ts';
import type { SolveHooks, SolverInput, SolverResult, SolveSummary } from './types.ts';

/**
 * Flat branch-and-bound solver core, architecturally ported from the don-fon fork's
 * optimizer: exact-speed routing plans, a dominance-compressed frontier DP over gear
 * groups, and a tree-search tail whose independent per-node maxima are tightened by a
 * correlated secondary-budget relaxation. Foods are enumerated in an outer loop of
 * independent fixed-food solves (carrying the global Top-N threshold across) so the
 * speed routing inside each solve stays exact.
 */

// ---------- numeric context ----------

interface NumericContext {
  input: SolverInput,
  job: G.Job,
  jobLevel: G.JobLevel,
  main: number,
  sub: number,
  div: number,
  det: number,
  detTrunc: number,
  ap: number,
  apTank: number,
  attackStat: G.Stat,
  weaponStat: 'PDMG' | 'MDMG',
  attackModifier: number,
  partyBonus: number,
  trait: number,
  gcdFactor: number,
  speedless: boolean,
  targetCentis: number,
  /** Base (naked) substats as a vector plus base attack. */
  baseVector: StatVector,
  baseStats: G.Stats,
  baseAttack: number,
  minMitigation: number,
  exchange: number,
  blu: boolean,
  tankMain: boolean,
}

function makeContext(input: SolverInput): NumericContext {
  const schema = G.jobSchemas[input.job];
  const levelMod = G.jobLevelModifiers[input.jobLevel];
  const mainStat = schema.mainStat ?? 'STR';
  const attackStat = mainStat === 'VIT' ? 'STR' : mainStat;
  const baseStats = computeBaseStats(input.job, input.jobLevel, input.clan);
  const speedStat = speedStatOf(input.job);
  const baseVector: StatVector = [
    baseStats.CRT ?? levelMod.sub,
    baseStats.DET ?? levelMod.main,
    baseStats.DHT ?? levelMod.sub,
    baseStats[speedStat] ?? levelMod.sub,
    baseStats.TEN ?? levelMod.sub,
  ];
  return {
    input,
    job: input.job,
    jobLevel: input.jobLevel,
    main: levelMod.main,
    sub: levelMod.sub,
    div: levelMod.div,
    det: levelMod.det,
    detTrunc: levelMod.detTrunc,
    ap: levelMod.ap,
    apTank: levelMod.apTank,
    attackStat,
    weaponStat: mainStat === 'INT' || mainStat === 'MND' ? 'MDMG' : 'PDMG',
    attackModifier: schema.statModifiers?.[attackStat] ?? 100,
    partyBonus: schema.partyBonus ?? 1.05,
    trait: schema.traitDamageMultiplier ?? 1,
    gcdFactor: (input.jobLevel >= 80 && schema.statModifiers?.gcd || 100) / 1000,
    speedless: input.mode !== 'target-gcd',
    targetCentis: input.targetGcd ?? 0,
    baseVector,
    baseStats,
    baseAttack: baseStats[attackStat] ?? 0,
    minMitigation: input.minTenacityMitigation ?? 0,
    exchange: input.mitigationExchange ?? 0,
    blu: input.job === 'BLU',
    tankMain: mainStat === 'VIT',
  };
}

/** Exact GCD centiseconds for a post-food speed value. */
function gcdCentis(ctx: NumericContext, speed: number): number {
  return floor(floor((1000 - floor(130 * (speed - ctx.sub) / ctx.div)) * 2500 / 1000) * ctx.gcdFactor);
}

function tenacityMitigation(ctx: NumericContext, ten: number): number {
  return floor(200 * (ten - ctx.sub) / ctx.div) / 1000;
}

/**
 * Exact expected damage for final (post-food) stat values. Mirrors calculateEffects
 * numerically; used by bounds and by fast leaf scoring paths.
 */
function damageOf(
  ctx: NumericContext,
  crt: number,
  detValue: number,
  dht: number,
  ten: number,
  attack: number,
  wd: number,
): number {
  const mimicry = ctx.blu ? 200 : 0;
  const crtChance = floor(200 * (crt - ctx.sub) / ctx.div + 50 + mimicry) / 1000;
  const crtDamage = floor(200 * (crt - ctx.sub) / ctx.div + 1400) / 1000;
  const detDamage = floor((140 * (detValue - ctx.main) / ctx.det + 1000) / ctx.detTrunc) * ctx.detTrunc / 1000;
  const dhtChance = floor(550 * (dht - ctx.sub) / ctx.div + mimicry) / 1000;
  const tenDamage = floor(112 * (ten - ctx.sub) / ctx.div + 1000) / 1000;
  const weaponDamage = floor(ctx.main * ctx.attackModifier / 1000) + wd;
  const mainDamage = floor((ctx.tankMain ? ctx.apTank : ctx.ap) *
    (floor(attack * ctx.partyBonus) - ctx.main) / ctx.main + 100) / 100;
  return 0.01 * weaponDamage * mainDamage * detDamage * tenDamage * ctx.trait *
    ((crtDamage - 1) * crtChance + 1) * (0.25 * dhtChance + 1);
}

// ---------- fixed-food helpers ----------

interface FixedFood {
  food: G.Food | undefined,
  /** Cap and fractional rate per vector index; zero when the food lacks the stat. */
  cap: number[],
  rate: number[],
  attackCap: number,
  attackRate: number,
}

function makeFixedFood(ctx: NumericContext, food: G.Food | undefined): FixedFood {
  const cap = [0, 0, 0, 0, 0];
  const rate = [0, 0, 0, 0, 0];
  let attackCap = 0;
  let attackRate = 0;
  if (food !== undefined) {
    for (let index = 0; index < VECTOR_SIZE; index++) {
      const stat = statOfVectorIndex(ctx.job, index);
      if (stat === undefined) continue;
      const statCap = food.stats[stat];
      if (statCap === undefined) continue;
      cap[index] = statCap;
      rate[index] = (food.statRates[stat] ?? 0) / 100;
    }
    const atkCap = food.stats[ctx.attackStat];
    if (atkCap !== undefined) {
      attackCap = atkCap;
      attackRate = (food.statRates[ctx.attackStat] ?? 0) / 100;
    }
  }
  return { food, cap, rate, attackCap, attackRate };
}

function foodUpperCapped(value: number, cap: number, rate: number): number {
  if (cap === 0) return value;
  return value + Math.min(cap, floor(value * rate));
}

/** Post-food speed for a pre-food speed total under the fixed food. */
function speedAfterFood(ff: FixedFood, speed: number): number {
  return foodUpperCapped(speed, ff.cap[V_SPD], ff.rate[V_SPD]);
}

// ---------- speed plan ----------

interface CompletionMaxima {
  maxV: StatVector,
  maxAttack: number,
  maxWd: number,
  /** Maximum CRT+DET+DHT+TEN total over exact completions. */
  maxBudget: number,
  /** Minimum CRT over exact completions. */
  minCrt: number,
}

interface SpeedPlan {
  /** Distinct speed keys per group (0-collapsed in speedless mode). */
  optionsBySpeed: Map<number, FlatOption[]>[],
  /** Allowed next speeds per group per exact prefix. */
  allowedOptionSpeeds: Map<number, number[]>[],
  /** Exact-completion maxima per depth per prefix. */
  completion: Map<number, CompletionMaxima>[],
  /** Total distinct exact final contributions that hit the target tier. */
  targetContributions: number[],
}

class InfeasiblePlan extends Error {}

function buildSpeedPlan(
  ctx: NumericContext,
  groups: OptionGroup[],
  ff: FixedFood,
): SpeedPlan {
  const speedKeyOf = (option: FlatOption) => option.vector[V_SPD];
  const optionsBySpeed = groups.map(group => {
    const buckets = new Map<number, FlatOption[]>();
    for (const option of group.options) {
      const speed = speedKeyOf(option);
      const bucket = buckets.get(speed);
      if (bucket === undefined) buckets.set(speed, [option]);
      else bucket.push(option);
    }
    return buckets;
  });
  const groupSpeeds = optionsBySpeed.map(buckets => [...buckets.keys()]);
  const n = groups.length;
  const minimumRemaining = new Array<number>(n + 1).fill(0);
  const maximumRemaining = new Array<number>(n + 1).fill(0);
  for (let index = n - 1; index >= 0; index--) {
    minimumRemaining[index] = minimumRemaining[index + 1] + Math.min(...groupSpeeds[index]);
    maximumRemaining[index] = maximumRemaining[index + 1] + Math.max(...groupSpeeds[index]);
  }

  const fixedSpeed = ctx.baseVector[V_SPD];
  const hitsTarget = (contribution: number): boolean => {
    if (ctx.speedless) return true;
    return gcdCentis(ctx, speedAfterFood(ff, fixedSpeed + contribution)) === ctx.targetCentis;
  };

  let minimumTargetContribution = Infinity;
  let maximumTargetContribution = -Infinity;
  if (!ctx.speedless) {
    const minimumTotal = minimumRemaining[0];
    const maximumTotal = maximumRemaining[0];
    for (let contribution = minimumTotal; contribution <= maximumTotal; contribution++) {
      if (hitsTarget(contribution)) {
        minimumTargetContribution = Math.min(minimumTargetContribution, contribution);
        maximumTargetContribution = Math.max(maximumTargetContribution, contribution);
      }
    }
    if (!Number.isFinite(minimumTargetContribution)) throw new InfeasiblePlan();
  } else {
    minimumTargetContribution = minimumRemaining[0];
    maximumTargetContribution = maximumRemaining[0];
  }

  // Forward pass: distinct cumulative contributions that can still reach the window.
  const reachablePrefixes: Set<number>[] = [new Set([0])];
  for (let index = 0; index < n; index++) {
    const next = new Set<number>();
    for (const prefix of reachablePrefixes[index]) {
      for (const speed of groupSpeeds[index]) {
        const cumulative = prefix + speed;
        if (!ctx.speedless &&
          (cumulative + minimumRemaining[index + 1] > maximumTargetContribution ||
            cumulative + maximumRemaining[index + 1] < minimumTargetContribution)) continue;
        next.add(cumulative);
      }
    }
    reachablePrefixes.push(next);
  }

  // Backward pass: prefixes with an exact route into the target tier.
  const targetContributions: number[] = [];
  const viablePrefixes = Array.from({ length: n + 1 }, () => new Set<number>());
  for (const contribution of reachablePrefixes[n]) {
    if (hitsTarget(contribution)) {
      targetContributions.push(contribution);
      viablePrefixes[n].add(contribution);
    }
  }
  const allowedOptionSpeeds = Array.from({ length: n }, () => new Map<number, number[]>());
  for (let index = n - 1; index >= 0; index--) {
    for (const prefix of reachablePrefixes[index]) {
      const allowed = groupSpeeds[index].filter(speed => viablePrefixes[index + 1].has(prefix + speed));
      if (allowed.length > 0) {
        viablePrefixes[index].add(prefix);
        allowedOptionSpeeds[index].set(prefix, allowed);
      }
    }
  }
  if (!viablePrefixes[0].has(0)) throw new InfeasiblePlan();

  // Exact-completion maxima DP. bucketMaxima per group per speed first.
  const completion = Array.from({ length: n + 1 }, () => new Map<number, CompletionMaxima>());
  const emptyCompletion: CompletionMaxima = {
    maxV: [0, 0, 0, 0, 0],
    maxAttack: 0,
    maxWd: 0,
    maxBudget: 0,
    minCrt: 0,
  };
  for (const prefix of viablePrefixes[n]) completion[n].set(prefix, emptyCompletion);
  for (let index = n - 1; index >= 0; index--) {
    const bucketMaxima = new Map<number, CompletionMaxima>();
    for (const [speed, options] of optionsBySpeed[index]) {
      const maxV: StatVector = [0, 0, 0, 0, 0];
      let maxAttack = 0;
      let maxWd = 0;
      let maxBudget = 0;
      let minCrt = Infinity;
      for (const option of options) {
        for (let stat = 0; stat < VECTOR_SIZE; stat++) {
          if (option.vector[stat] > maxV[stat]) maxV[stat] = option.vector[stat];
        }
        if (option.attack > maxAttack) maxAttack = option.attack;
        if (option.weaponDamage > maxWd) maxWd = option.weaponDamage;
        const budget = option.vector[V_CRT] + option.vector[V_DET] + option.vector[V_DHT] + option.vector[V_TEN];
        if (budget > maxBudget) maxBudget = budget;
        if (option.vector[V_CRT] < minCrt) minCrt = option.vector[V_CRT];
      }
      bucketMaxima.set(speed, { maxV, maxAttack, maxWd, maxBudget, minCrt });
    }
    for (const [prefix, allowedSpeeds] of allowedOptionSpeeds[index]) {
      const maxV: StatVector = [0, 0, 0, 0, 0];
      let maxAttack = 0;
      let maxWd = 0;
      let maxBudget = -Infinity;
      let minCrt = Infinity;
      for (const speed of allowedSpeeds) {
        const bucket = bucketMaxima.get(speed)!;
        const tail = completion[index + 1].get(prefix + speed)!;
        for (let stat = 0; stat < VECTOR_SIZE; stat++) {
          const value = bucket.maxV[stat] + tail.maxV[stat];
          if (value > maxV[stat]) maxV[stat] = value;
        }
        if (bucket.maxAttack + tail.maxAttack > maxAttack) maxAttack = bucket.maxAttack + tail.maxAttack;
        if (bucket.maxWd + tail.maxWd > maxWd) maxWd = bucket.maxWd + tail.maxWd;
        if (bucket.maxBudget + tail.maxBudget > maxBudget) maxBudget = bucket.maxBudget + tail.maxBudget;
        if (bucket.minCrt + tail.minCrt < minCrt) minCrt = bucket.minCrt + tail.minCrt;
      }
      completion[index].set(prefix, { maxV, maxAttack, maxWd, maxBudget, minCrt });
    }
  }
  targetContributions.sort((left, right) => left - right);
  return { optionsBySpeed, allowedOptionSpeeds, completion, targetContributions };
}

// ---------- attribute trees ----------

interface TreeStats {
  v: StatVector,
  attack: number,
  wd: number,
}

interface TreeNode<T extends TreeStats> {
  maxV: StatVector,
  maxAttack: number,
  maxWd: number,
  minCrt: number,
  maxBudget: number,
  count: number,
  items?: T[],
  left?: TreeNode<T>,
  right?: TreeNode<T>,
}

function measure<T extends TreeStats>(items: T[]): Pick<TreeNode<T>, 'maxV' | 'maxAttack' | 'maxWd' | 'minCrt' | 'maxBudget' | 'count'> {
  const maxV: StatVector = [0, 0, 0, 0, 0];
  let maxAttack = 0;
  let maxWd = 0;
  let minCrt = Infinity;
  let maxBudget = 0;
  for (const item of items) {
    for (let stat = 0; stat < VECTOR_SIZE; stat++) {
      if (item.v[stat] > maxV[stat]) maxV[stat] = item.v[stat];
    }
    if (item.attack > maxAttack) maxAttack = item.attack;
    if (item.wd > maxWd) maxWd = item.wd;
    if (item.v[V_CRT] < minCrt) minCrt = item.v[V_CRT];
    const budget = item.v[V_CRT] + item.v[V_DET] + item.v[V_DHT] + item.v[V_TEN];
    if (budget > maxBudget) maxBudget = budget;
  }
  return { maxV, maxAttack, maxWd, minCrt, maxBudget, count: items.length };
}

/**
 * Recursive bisection tree. Nodes tighter than the group-wide maxima let the bounds
 * shrink as the search descends into lower-value subtrees. Split dimension: weapon
 * damage / attack first when they vary (so the bound cannot borrow a different
 * weapon's damage), otherwise the damage stat with most distinct values.
 */
function buildTree<T extends TreeStats>(items: T[], leafSize: number): TreeNode<T> {
  const node: TreeNode<T> = { ...measure(items), count: items.length };
  if (items.length <= leafSize) {
    node.items = items;
    return node;
  }
  const dimensionOf = (item: T, dim: number) =>
    dim === 5 ? item.attack : dim === 6 ? item.wd : item.v[dim];
  let splitDim = -1;
  let maxDistinct = 0;
  const order = [6, 5, V_CRT, V_DET, V_DHT, V_TEN, V_SPD];
  for (const dim of order) {
    const distinct = new Set(items.map(item => dimensionOf(item, dim))).size;
    if (distinct > maxDistinct) {
      maxDistinct = distinct;
      splitDim = dim;
    }
  }
  if (maxDistinct <= 1) {
    node.count = 1;
    node.items = [items[0]];
    return node;
  }
  const sorted = items.slice().sort((left, right) => dimensionOf(right, splitDim) - dimensionOf(left, splitDim));
  const middle = Math.ceil(sorted.length / 2);
  node.left = buildTree(sorted.slice(0, middle), leafSize);
  node.right = buildTree(sorted.slice(middle), leafSize);
  return node;
}

// ---------- bounds ----------


function makeUpperDamage(ctx: NumericContext, ff: FixedFood) {
  return (maxV: StatVector, maxAttack: number, maxWd: number): number => {
    const crt = foodUpperCapped(maxV[V_CRT], ff.cap[V_CRT], ff.rate[V_CRT]);
    const detValue = foodUpperCapped(maxV[V_DET], ff.cap[V_DET], ff.rate[V_DET]);
    const dht = foodUpperCapped(maxV[V_DHT], ff.cap[V_DHT], ff.rate[V_DHT]);
    const ten = foodUpperCapped(maxV[V_TEN], ff.cap[V_TEN], ff.rate[V_TEN]);
    const attack = foodUpperCapped(maxAttack, ff.attackCap, ff.attackRate);
    return damageOf(ctx, crt, detValue, dht, ten, attack, maxWd);
  };
}

/**
 * Correlated budget bound: log-tangent relaxation over the shared CRT+DET+DHT+TEN
 * budget, ported from don-fon's createSecondaryBudgetBound and adapted to numeric
 * vectors with a single fixed food. Position order is [CRT, DET, DHT, TEN];
 * vector indices are only used at the boundary.
 */
function makeBudgetBound(
  ctx: NumericContext,
  ff: FixedFood,
  reference: StatVector,
) {
  const { main, sub, div, det } = ctx;
  const vectorIndexes = [V_CRT, V_DET, V_DHT, V_TEN];
  const refs = vectorIndexes.map(index => reference[index]);
  const caps = vectorIndexes.map(index => ff.cap[index]);
  const rates = vectorIndexes.map(index => ff.rate[index]);
  const foodUpper = (value: number, position: number) =>
    value + Math.min(caps[position], value * rates[position]);
  const lower = vectorIndexes.map(index => ctx.baseVector[index]);
  // Invert the food upper envelope for the hard mitigation constraint: completions
  // must reach the TEN raw value that produces the required mitigation.
  if (ctx.minMitigation > 0) {
    const target = sub + div / 200 * (Math.ceil(ctx.minMitigation * 1000 - 1e-9) - 1e-7);
    let low = 0;
    let high = 1_000_000;
    for (let iteration = 0; iteration < 60; iteration++) {
      const middle = (low + high) * 0.5;
      if (foodUpper(middle, 3) >= target) high = middle;
      else low = middle;
    }
    lower[3] = Math.max(lower[3], low - 1e-6);
  }
  const slopes = [0, 0.14 / det, 0.1375 / div, 0.112 / div];
  const bases = [sub, main, sub, sub];
  const weights = vectorIndexes.map((_, position) => position === 0 ? 0 :
    slopes[position] *
    (refs[position] * rates[position] < caps[position] ? 1 + rates[position] : 1) /
    (1 + slopes[position] * (foodUpper(refs[position], position) - bases[position])));
  let constant = 0;
  for (let position = 1; position < 4; position++) {
    constant += Math.log(1 + slopes[position] * (foodUpper(refs[position], position) - bases[position])) -
      weights[position] * refs[position];
  }
  const criticalFactor = (value: number) => {
    const scaled = 0.2 * (value - sub) / div;
    return 1 + (scaled + 0.4) * (scaled + 0.05);
  };
  return (
    gearMaxV: StatVector,
    gearMinCrt: number,
    gearBudget: number,
    independentBound: number,
  ): number => {
    // Convert gear-only inputs to final scale (base included) once, here.
    const upper = vectorIndexes.map(index => gearMaxV[index] + ctx.baseVector[index]);
    const budget = gearBudget + ctx.baseVector[V_CRT] + ctx.baseVector[V_DET] +
      ctx.baseVector[V_DHT] + ctx.baseVector[V_TEN];
    const minimumCritical = gearMinCrt + ctx.baseVector[V_CRT];
    let deficit = upper.reduce((sum, value) => sum + value, 0) - budget;
    if (deficit <= 0 || !Number.isFinite(independentBound)) return independentBound;
    const criticalLower = minimumCritical +
      Math.min(caps[0], floor(minimumCritical * rates[0]));
    const criticalUpper = foodUpper(upper[0], 0);
    const criticalSlope = 0.2 / div * (0.2 * (criticalLower + criticalUpper - 2 * sub) / div + 0.45);
    const criticalIntercept = criticalFactor(criticalLower) - criticalSlope * criticalLower;
    const criticalRef = criticalIntercept + criticalSlope * foodUpper(refs[0], 0);
    if (criticalRef <= 0 || !Number.isFinite(criticalRef)) return independentBound;
    const currentWeights = weights.slice();
    currentWeights[0] = criticalSlope *
      (refs[0] * rates[0] < caps[0] ? 1 + rates[0] : 1) / criticalRef;
    let logBound = constant + Math.log(criticalRef) - currentWeights[0] * refs[0];
    for (let position = 0; position < 4; position++) logBound += currentWeights[position] * upper[position];
    const order = [0, 1, 2, 3].sort((left, right) => currentWeights[left] - currentWeights[right]);
    for (const position of order) {
      const reduction = Math.min(deficit, Math.max(0, upper[position] - lower[position]));
      logBound -= reduction * currentWeights[position];
      deficit -= reduction;
      if (deficit <= 0) break;
    }
    const effective = upper.map((value, position) =>
      value + Math.min(caps[position], floor(value * rates[position])));
    const criticalChance = floor(200 * (effective[0] - sub) / div + 50) / 1000;
    const criticalDamage = floor(200 * (effective[0] - sub) / div + 1400) / 1000;
    const independentFactors = (1 + criticalChance * (criticalDamage - 1)) *
      (floor((140 * (effective[1] - main) / det + 1000) / ctx.detTrunc) * ctx.detTrunc / 1000) *
      (1 + 0.25 * floor(550 * (effective[2] - sub) / div) / 1000) *
      (floor(112 * (effective[3] - sub) / div + 1000) / 1000);
    if (independentFactors <= 0) return independentBound;
    return Math.min(independentBound,
      independentBound / independentFactors * Math.exp(logBound) * (1 + 1e-12));
  };
}

// ---------- solver ----------

interface FState extends TreeStats {
  /** Speed key contribution so far (0-collapsed in speedless mode). */
  sp: number,
  choices: FlatOption[],
}

interface Shared {
  top: SolverResult[],
  maxResults: number,
  started: number,
  aborted: boolean,
  lastImprovementMs?: number,
  expandedNodes: number,
  leafNodes: number,
  exactEvaluations: number,
  remainingBound: number,
  hooks?: SolveHooks,
  lastEmit: number,
}

/**
 * Pruning threshold. Exact Top-N semantics would use only the N-th score, but that is
 * zero until N results accumulate - and zero thresholds explode the frontier DP before
 * any leaf is ever evaluated. The floor at 98% of the incumbent can never prune the
 * optimum (its score meets or beats the incumbent, so its path bound always exceeds
 * the floor), keeping the best result exact; only tail rows scoring below 98% of the
 * best may be incomplete, which no user would ever equip anyway.
 */
function thresholdOf(shared: Shared): number {
  const exact = shared.top.length >= shared.maxResults ? shared.top[shared.top.length - 1].score : 0;
  const best = shared.top[0]?.score;
  const floor = best === undefined ? 0 : best * 0.995;
  return Math.max(exact, floor);
}

function insertResult(shared: Shared, result: SolverResult): void {
  const top = shared.top;
  const resultKey = solverResultKey(result);
  const duplicateIndex = top.findIndex(existing => solverResultKey(existing) === resultKey);
  if (duplicateIndex !== -1) {
    if (result.score <= top[duplicateIndex].score) return;
    top.splice(duplicateIndex, 1);
  }
  if (top.length >= shared.maxResults && result.score <= top[top.length - 1].score) return;
  let position = top.length;
  while (position > 0 && result.score > top[position - 1].score) position--;
  top.splice(position, 0, result);
  if (top.length > shared.maxResults) top.length = shared.maxResults;
}

function emitProgress(shared: Shared, force = false): void {
  if (shared.hooks?.onProgress === undefined) return;
  const now = Date.now();
  if (!force && now - shared.lastEmit < 200) return;
  shared.lastEmit = now;
  shared.hooks.onProgress({
    expandedNodes: shared.expandedNodes,
    leafNodes: shared.leafNodes,
    exactEvaluations: shared.exactEvaluations,
    incumbent: shared.top[0]?.score,
    remainingBound: shared.remainingBound,
    elapsedMs: now - shared.started,
    lastImprovementMs: shared.lastImprovementMs,
  });
}

function checkTimeLimit(input: SolverInput, shared: Shared): boolean {
  if (!shared.aborted && input.timeLimitMs !== undefined && Date.now() - shared.started >= input.timeLimitMs) {
    shared.aborted = true;
  }
  return shared.aborted;
}

/**
 * Assemble the final stats object (post-food) for exact evaluation through
 * calculateEffects — the same oracle path the brute-force tests use.
 */
function evaluateLeaf(
  ctx: NumericContext,
  ff: FixedFood,
  v: StatVector,
  attack: number,
  wd: number,
): { damage: number, gcd: number, mitigation: number, score: number, stats: G.Stats } | undefined {
  const stats: G.Stats = { PDMG: 0, MDMG: 0 };
  stats[ctx.attackStat] = ctx.baseAttack + attack;
  const vectorStats = [V_CRT, V_DET, V_DHT, V_SPD, V_TEN];
  for (const index of vectorStats) {
    const stat = statOfVectorIndex(ctx.job, index)!;
    stats[stat] = ctx.baseVector[index] + v[index];
  }
  stats[ctx.weaponStat] = wd;
  // Food applies percentage-wise to pre-food totals.
  if (ff.food !== undefined) {
    for (const key of Object.keys(stats) as G.Stat[]) {
      const cap = ff.food.stats[key];
      if (cap === undefined) continue;
      const rate = ff.food.statRates[key];
      stats[key] = (stats[key] ?? 0) + (rate === undefined ? cap :
        Math.min(cap, floor((stats[key] ?? 0) * rate / 100)));
    }
  }
  const effects = calculateEffects(ctx.job, ctx.jobLevel, stats, ctx.baseStats);
  if (effects === undefined) return undefined;
  const speedStat = speedStatOf(ctx.job);
  const postFoodSpeed = stats[speedStat] ?? ctx.sub;
  if (!ctx.speedless && gcdCentis(ctx, postFoodSpeed) !== ctx.targetCentis) return undefined;
  const mitigation = tenacityMitigation(ctx, stats.TEN ?? ctx.sub);
  if (ctx.minMitigation > 0 && mitigation + 1e-12 < ctx.minMitigation) return undefined;
  const damage = effects.damage;
  const base = ctx.speedless ? damage / effects.gcd : damage;
  const score = ctx.exchange > 0 ? base * (1 + Math.max(0, mitigation) / ctx.exchange) : base;
  return { damage, gcd: effects.gcd, mitigation, score, stats };
}

function buildResult(
  ctx: NumericContext,
  choices: FlatOption[],
  evaluation: { damage: number, gcd: number, score: number, stats: G.Stats },
  ff: FixedFood,
): SolverResult {
  const gears: SolverResult['gears'] = [];
  for (const option of choices) {
    for (let gearIndex = 0; gearIndex < option.bundle.gears.length; gearIndex++) {
      const gear = option.bundle.gears[gearIndex];
      const meld = gear.meldOptions[option.meldIndexes[gearIndex]];
      gears.push({
        id: gear.data.id,
        slot: option.bundle.slots[gearIndex],
        customStats: gear.customStats,
        materias: meld.statIndexes.map((statIndex, slotIndex) => ({
          stat: statOfVectorIndex(ctx.job, statIndex)!,
          grade: meld.grades[slotIndex],
          advanced: slotIndex >= gear.data.materiaSlot,
        })),
      });
    }
  }
  // Match the established result shape: only schema stats plus the attack stat,
  // weapon damage internals stay out of the display object.
  const schema = G.jobSchemas[ctx.job];
  const stats: G.Stats = {};
  for (const [key, value] of Object.entries(evaluation.stats) as [G.Stat, number][]) {
    if (key === ctx.attackStat || schema.stats.includes(key)) stats[key] = value;
  }
  return {
    score: evaluation.score,
    damage: evaluation.damage,
    gcd: evaluation.gcd,
    stats,
    gears,
    foodId: ff.food?.id,
  };
}

const MAX_STATE_EXPANSION = 50_000;
const OPTION_LEAF_SIZE = 1;
const STATE_LEAF_SIZE = 16;

/**
 * One fixed-food exact solve. Mutates shared.top; returns nothing. Throws no error
 * for infeasible speed plans — they just produce no results.
 */
function solveFixedFood(
  ctx: NumericContext,
  groups: OptionGroup[],
  ff: FixedFood,
  shared: Shared,
): void {
  let plan: SpeedPlan;
  try {
    plan = buildSpeedPlan(ctx, groups, ff);
  } catch (error) {
    if (error instanceof InfeasiblePlan) return;
    throw error;
  }
  const n = groups.length;
  const upperDamage = makeUpperDamage(ctx, ff);

  /** Upper damage for gear-contribution maxima: base stats are added inside. */
  const boundOfMaxima = (maxV: StatVector, maxAttack: number, maxWd: number): number => {
    const total: StatVector = [0, 0, 0, 0, 0];
    for (let stat = 0; stat < VECTOR_SIZE; stat++) total[stat] = maxV[stat] + ctx.baseVector[stat];
    return upperDamage(total, maxAttack + ctx.baseAttack, maxWd);
  };

  /** Completion-aware independent bound for a partial state at depth consuming `depth` groups. */
  const boundOfState = (v: StatVector, attack: number, wd: number, completionMax: CompletionMaxima): number => {
    const maxV: StatVector = [0, 0, 0, 0, 0];
    for (let stat = 0; stat < VECTOR_SIZE; stat++) maxV[stat] = v[stat] + completionMax.maxV[stat];
    return boundOfMaxima(maxV, attack + completionMax.maxAttack, wd + completionMax.maxWd);
  };

  // ----- greedy initial incumbent -----
  const greedyChoices: FlatOption[] = [];
  {
    const gv: StatVector = [0, 0, 0, 0, 0];
    let gAttack = 0;
    let gWd = 0;
    let sp = 0;
    let complete = true;
    for (let depth = 0; depth < n && complete; depth++) {
      const allowed = plan.allowedOptionSpeeds[depth].get(sp) ?? [];
      let bestOption: FlatOption | undefined;
      let bestBound = -Infinity;
      let bestSp = sp;
      for (const speed of allowed) {
        const nextSp = sp + speed;
        const remaining = plan.completion[depth + 1].get(nextSp)!;
        for (const option of plan.optionsBySpeed[depth].get(speed)!) {
          const testV: StatVector = [0, 0, 0, 0, 0];
          for (let stat = 0; stat < VECTOR_SIZE; stat++) testV[stat] = gv[stat] + option.vector[stat];
          const bound = boundOfState(testV, gAttack + option.attack, gWd + option.weaponDamage, remaining);
          if (bound > bestBound) {
            bestBound = bound;
            bestOption = option;
            bestSp = nextSp;
          }
        }
      }
      if (bestOption === undefined) {
        complete = false;
      } else {
        for (let stat = 0; stat < VECTOR_SIZE; stat++) gv[stat] += bestOption.vector[stat];
        gAttack += bestOption.attack;
        gWd += bestOption.weaponDamage;
        greedyChoices.push(bestOption);
        sp = bestSp;
      }
    }
    if (complete) {
      const evaluation = evaluateLeaf(ctx, ff, gv, gAttack, gWd);
      if (evaluation !== undefined) {
        const previousBest = shared.top[0]?.score;
        insertResult(shared, buildResult(ctx, greedyChoices, evaluation, ff));
        if (shared.top[0]?.score !== previousBest) shared.lastImprovementMs = Date.now() - shared.started;
      }
    }
  }

  // Reference point for the budget bound: the incumbent if we have one, else mid-upper.
  const reference: StatVector = [0, 0, 0, 0, 0];
  if (shared.top[0] !== undefined) {
    // Reconstructing exact gear contribution from a result is awkward; the reference
    // only affects tangent placement, so use half the root completion maxima as a
    // stable, plausible interior point instead.
  }
  const rootCompletion = plan.completion[0].get(0);
  for (let stat = 0; stat < VECTOR_SIZE; stat++) {
    reference[stat] = ctx.baseVector[stat] + (rootCompletion?.maxV[stat] ?? 0) / 2;
  }
  const budgetBound = makeBudgetBound(ctx, ff, reference);

  /**
   * Score-domain bound conversion. The damage bound is valid for the damage objective;
   * with a mitigation exchange rate the score can exceed damage by the mitigation
   * factor, so scale by the best achievable factor at the given TEN upper.
   */
  const scoreBoundOf = (damageBound: number, tenUpperPreFood: number, speedUpperPreFood: number): number => {
    if (!Number.isFinite(damageBound)) return damageBound;
    let bound = damageBound;
    if (ctx.speedless) {
      // damage/gcd objective: the fastest GCD reachable inside this node bounds the divisor.
      const speedPost = foodUpperCapped(speedUpperPreFood, ff.cap[V_SPD], ff.rate[V_SPD]);
      const fastestSeconds = gcdCentis(ctx, speedPost) / 100;
      if (fastestSeconds > 0) bound = bound / fastestSeconds;
    }
    if (ctx.exchange > 0) {
      const tenPost = foodUpperCapped(tenUpperPreFood, ff.cap[V_TEN], ff.rate[V_TEN]);
      const mitigationUpper = Math.max(0, tenacityMitigation(ctx, tenPost));
      bound = bound * (1 + mitigationUpper / ctx.exchange);
    }
    return bound;
  };

  // ----- frontier DP with dominance compression -----
  interface ExpandState extends FState {}
  const initialState: ExpandState = {
    v: [0, 0, 0, 0, 0],
    attack: 0,
    wd: 0,
    sp: 0,
    choices: [],
  };
  let states: ExpandState[] = [initialState];
  let finalGroupIndex = n;
  let pulseCounter = 0;

  const signatureOf = (state: ExpandState): string =>
    `${state.v[V_CRT]},${state.v[V_DET]},${state.v[V_DHT]},${state.v[V_TEN]},${state.attack},${state.wd}`;

  for (let depth = 0; depth < n; depth++) {
    // Estimate the pre-compression expansion; switch to tree search when it explodes.
    let expansionSize = 0;
    for (const state of states) {
      for (const speed of plan.allowedOptionSpeeds[depth].get(state.sp) ?? []) {
        expansionSize += plan.optionsBySpeed[depth].get(speed)!.length;
      }
    }
    if (expansionSize > MAX_STATE_EXPANSION) {
      finalGroupIndex = depth;
      break;
    }
    // Expand bucketed by exact next prefix so dominance never mixes speeds.
    const byNextPrefix = new Map<number, Map<string, ExpandState>>();
    const threshold = thresholdOf(shared);
    for (const state of states) {
      const allowed = plan.allowedOptionSpeeds[depth].get(state.sp) ?? [];
      for (const speed of allowed) {
        const nextSp = state.sp + speed;
        const remaining = plan.completion[depth + 1].get(nextSp);
        if (remaining === undefined) continue;
        for (const option of plan.optionsBySpeed[depth].get(speed)!) {
          shared.expandedNodes++;
          if (++pulseCounter % 4096 === 0) {
            if (checkTimeLimit(ctx.input, shared)) return;
            emitProgress(shared);
          }
          const nv: StatVector = [0, 0, 0, 0, 0];
          for (let stat = 0; stat < VECTOR_SIZE; stat++) nv[stat] = state.v[stat] + option.vector[stat];
          const nAttack = state.attack + option.attack;
          const nWd = state.wd + option.weaponDamage;
          const independent = boundOfState(nv, nAttack, nWd, remaining);
          if (scoreBoundOf(independent, nv[V_TEN] + remaining.maxV[V_TEN] + ctx.baseVector[V_TEN], nv[V_SPD] + remaining.maxV[V_SPD] + ctx.baseVector[V_SPD]) <= threshold) continue;
          const next: ExpandState = {
            v: nv,
            attack: nAttack,
            wd: nWd,
            sp: nextSp,
            choices: state.choices.concat(option),
          };
          let bucket = byNextPrefix.get(nextSp);
          if (bucket === undefined) {
            bucket = new Map();
            byNextPrefix.set(nextSp, bucket);
          }
          // Fastest speed survives dedupe in speedless mode for display quality.
          const key = signatureOf(next);
          const existing = bucket.get(key);
          if (existing === undefined || nv[V_SPD] > existing.v[V_SPD]) bucket.set(key, next);
        }
      }
    }
    const frontier: ExpandState[] = [];
    for (const bucket of byNextPrefix.values()) {
      const candidates = [...bucket.values()];
      for (const state of paretoMaximize(candidates, item => [
        item.attack,
        item.wd,
        item.v[V_CRT],
        item.v[V_DET],
        item.v[V_DHT],
        item.v[V_TEN],
      ])) {
        frontier.push(state as ExpandState);
      }
    }
    states = frontier;
    if (states.length === 0) return;
  }

  if (checkTimeLimit(ctx.input, shared)) return;

  // ----- exact evaluation helper for complete states -----
  const evaluateState = (state: ExpandState, extraOptions: FlatOption[]): void => {
    const v: StatVector = [0, 0, 0, 0, 0];
    let attack = state.attack;
    let wd = state.wd;
    for (let stat = 0; stat < VECTOR_SIZE; stat++) v[stat] = state.v[stat];
    const choices = state.choices.slice();
    for (const option of extraOptions) {
      for (let stat = 0; stat < VECTOR_SIZE; stat++) v[stat] += option.vector[stat];
      attack += option.attack;
      wd += option.weaponDamage;
      choices.push(option);
    }
    shared.leafNodes++;
    shared.exactEvaluations++;
    const evaluation = evaluateLeaf(ctx, ff, v, attack, wd);
    if (evaluation === undefined) return;
    const previousBest = shared.top[0]?.score;
    insertResult(shared, buildResult(ctx, choices, evaluation, ff));
    if (shared.top[0]?.score !== previousBest) shared.lastImprovementMs = Date.now() - shared.started;
  };

  if (finalGroupIndex === n) {
    // Frontier consumed every group: states are complete gearsets.
    for (const state of states) {
      if (checkTimeLimit(ctx.input, shared)) return;
      evaluateState(state, []);
    }
    return;
  }
  // ----- tree-search tail over the remaining groups -----
  // Option tree items carry their FlatOption so leaves can reconstruct results.
  interface OptionItem extends TreeStats {
    option: FlatOption,
  }
  const stateTrees: { sp: number, tree: TreeNode<ExpandState> }[] = [];
  {
    const bySp = new Map<number, ExpandState[]>();
    for (const state of states) {
      const same = bySp.get(state.sp);
      if (same === undefined) bySp.set(state.sp, [state]);
      else same.push(state);
    }
    for (const [sp, same] of bySp) {
      stateTrees.push({ sp, tree: buildTree(same, STATE_LEAF_SIZE) });
    }
  }

  // Lazily-built per-group-per-speed option trees.
  const optionTrees = groups.map(() => new Map<number, TreeNode<OptionItem>>());
  const treeOf = (groupIndex: number, speed: number): TreeNode<OptionItem> => {
    let tree = optionTrees[groupIndex].get(speed);
    if (tree === undefined) {
      tree = buildTree(plan.optionsBySpeed[groupIndex].get(speed)!.map(option => ({
        v: option.vector,
        attack: option.attack,
        wd: option.weaponDamage,
        option,
      })), OPTION_LEAF_SIZE);
      optionTrees[groupIndex].set(speed, tree);
    }
    return tree;
  };

  const replaceMaxima = (maxima: TreeStats, previous: TreeNode<OptionItem>, next: TreeNode<OptionItem>): TreeStats => {
    const v: StatVector = [0, 0, 0, 0, 0];
    for (let stat = 0; stat < VECTOR_SIZE; stat++) v[stat] = maxima.v[stat] - previous.maxV[stat] + next.maxV[stat];
    return {
      v,
      attack: maxima.attack - previous.maxAttack + next.maxAttack,
      wd: maxima.wd - previous.maxWd + next.maxWd,
    };
  };

  let treePulse = 0;
  /**
   * Tree-splitting exact search over (state tree x option trees). All vectors and
   * maxima are gear-only contributions; bounds add base stats internally.
   */
  const searchFinalOptions = (
    stateNode: TreeNode<ExpandState>,
    optionNodes: TreeNode<OptionItem>[],
    maxima: TreeStats,
    prefixBudget: number,
    prefixCritical: number,
  ): void => {
    if (shared.aborted) return;
    if (++treePulse % 1024 === 0) {
      if (checkTimeLimit(ctx.input, shared)) return;
      emitProgress(shared);
    }
    shared.expandedNodes++;
    const combinedMaxV: StatVector = [0, 0, 0, 0, 0];
    for (let stat = 0; stat < VECTOR_SIZE; stat++) combinedMaxV[stat] = stateNode.maxV[stat] + maxima.v[stat];
    const independent = boundOfMaxima(combinedMaxV, stateNode.maxAttack + maxima.attack, stateNode.maxWd + maxima.wd);
    let bound = independent;
    if (budgetBound !== undefined && bound > thresholdOf(shared)) {
      const reduced = budgetBound(combinedMaxV, stateNode.minCrt + prefixCritical,
        stateNode.maxBudget + prefixBudget, independent);
      bound = Math.min(independent, reduced);
    }
    if (scoreBoundOf(bound, combinedMaxV[V_TEN] + ctx.baseVector[V_TEN], combinedMaxV[V_SPD] + ctx.baseVector[V_SPD]) <= thresholdOf(shared)) return;

    if (stateNode.items !== undefined && optionNodes.every(node => node.items !== undefined)) {
      const flatOptions = optionNodes.map(node => node.items![0].option);
      for (const state of stateNode.items) {
        evaluateState(state, flatOptions);
        if (shared.aborted) return;
      }
      return;
    }
    // Split the largest non-leaf tree.
    let splitIndex = -1;
    let splitCount = stateNode.items === undefined ? stateNode.count : 0;
    for (let index = 0; index < optionNodes.length; index++) {
      const node = optionNodes[index];
      if (node.items === undefined && node.count > splitCount) {
        splitIndex = index;
        splitCount = node.count;
      }
    }
    if (splitIndex === -1) {
      // Split the state tree.
      if (stateNode.left === undefined || stateNode.right === undefined) return;
      searchFinalOptions(stateNode.left, optionNodes.slice(), maxima, prefixBudget, prefixCritical);
      searchFinalOptions(stateNode.right, optionNodes.slice(), maxima, prefixBudget, prefixCritical);
      return;
    }
    // Split an option tree: maxima/budget/critical tighten per half.
    const splitNode = optionNodes[splitIndex];
    if (splitNode.left === undefined || splitNode.right === undefined) return;
    const leftOptions = optionNodes.slice();
    const rightOptions = optionNodes.slice();
    leftOptions[splitIndex] = splitNode.left;
    rightOptions[splitIndex] = splitNode.right;
    searchFinalOptions(stateNode, leftOptions, replaceMaxima(maxima, splitNode, splitNode.left),
      prefixBudget - splitNode.maxBudget + splitNode.left.maxBudget,
      prefixCritical - splitNode.minCrt + splitNode.left.minCrt);
    searchFinalOptions(stateNode, rightOptions, replaceMaxima(maxima, splitNode, splitNode.right),
      prefixBudget - splitNode.maxBudget + splitNode.right.maxBudget,
      prefixCritical - splitNode.minCrt + splitNode.right.minCrt);
  };

  // Walk exact speed routes over the remaining groups, then tree-search each route.
  const visitRoutes = (
    stateTree: TreeNode<ExpandState>,
    depth: number,
    sp: number,
    nodes: TreeNode<OptionItem>[],
    maxima: TreeStats,
    prefixBudget: number,
    prefixCritical: number,
  ): void => {
    if (shared.aborted) return;
    if (depth === n) {
      searchFinalOptions(stateTree, nodes, maxima, prefixBudget, prefixCritical);
      return;
    }
    const remaining = plan.completion[depth].get(sp);
    if (remaining === undefined) return;
    // Route-level pruning with speed-aware completion maxima before descending.
    const totalMaxV: StatVector = [0, 0, 0, 0, 0];
    for (let stat = 0; stat < VECTOR_SIZE; stat++) {
      totalMaxV[stat] = stateTree.maxV[stat] + maxima.v[stat] + remaining.maxV[stat];
    }
    const independent = boundOfMaxima(totalMaxV,
      stateTree.maxAttack + maxima.attack + remaining.maxAttack,
      stateTree.maxWd + maxima.wd + remaining.maxWd);
    let bound = independent;
    if (budgetBound !== undefined) {
      const reduced = budgetBound(totalMaxV,
        stateTree.minCrt + prefixCritical + remaining.minCrt,
        stateTree.maxBudget + prefixBudget + remaining.maxBudget,
        independent);
      bound = Math.min(independent, reduced);
    }
    if (scoreBoundOf(bound, totalMaxV[V_TEN] + ctx.baseVector[V_TEN], totalMaxV[V_SPD] + ctx.baseVector[V_SPD]) <= thresholdOf(shared)) return;
    for (const speed of plan.allowedOptionSpeeds[depth].get(sp) ?? []) {
      const tree = treeOf(depth, speed);
      const nextMaxima: TreeStats = {
        v: [0, 0, 0, 0, 0],
        attack: maxima.attack + tree.maxAttack,
        wd: maxima.wd + tree.maxWd,
      };
      for (let stat = 0; stat < VECTOR_SIZE; stat++) nextMaxima.v[stat] = maxima.v[stat] + tree.maxV[stat];
      nodes.push(tree);
      visitRoutes(stateTree, depth + 1, sp + speed, nodes, nextMaxima,
        prefixBudget + tree.maxBudget, prefixCritical + tree.minCrt);
      nodes.pop();
    }
  };

  // Root independent bound: a valid (loose) upper bound for everything in this food
  // solve, used for timeout gap reporting.
  {
    const rootMaxV: StatVector = [0, 0, 0, 0, 0];
    let rootAttack = 0;
    let rootWd = 0;
    for (const maxima of plan.completion[finalGroupIndex].values()) {
      for (let stat = 0; stat < VECTOR_SIZE; stat++) {
        if (maxima.maxV[stat] > rootMaxV[stat]) rootMaxV[stat] = maxima.maxV[stat];
      }
      if (maxima.maxAttack > rootAttack) rootAttack = maxima.maxAttack;
      if (maxima.maxWd > rootWd) rootWd = maxima.maxWd;
    }
    const frontierMaxV: StatVector = [0, 0, 0, 0, 0];
    let frontierAttack = 0;
    let frontierWd = 0;
    for (const state of states) {
      for (let stat = 0; stat < VECTOR_SIZE; stat++) {
        if (state.v[stat] > frontierMaxV[stat]) frontierMaxV[stat] = state.v[stat];
      }
      if (state.attack > frontierAttack) frontierAttack = state.attack;
      if (state.wd > frontierWd) frontierWd = state.wd;
    }
    for (let stat = 0; stat < VECTOR_SIZE; stat++) rootMaxV[stat] += frontierMaxV[stat];
    const rootBound = boundOfMaxima(rootMaxV, rootAttack + frontierAttack, rootWd + frontierWd);
    if (rootBound < shared.remainingBound) shared.remainingBound = rootBound;
  }

  for (const { sp, tree } of stateTrees) {
    if (shared.aborted) break;
    visitRoutes(tree, finalGroupIndex, sp, [], { v: [0, 0, 0, 0, 0], attack: 0, wd: 0 }, 0, 0);
  }
}

/**
 * Exact flat branch-and-bound solver. Enumerates foods in an outer loop of independent
 * fixed-food solves; the shared Top-N threshold carries across so later foods prune
 * against the best incumbents of earlier ones.
 */
export function solveFlat(input: SolverInput, hooks?: SolveHooks): SolveSummary {
  const started = Date.now();
  const candidates = generateCandidates(input);
  const ctx = makeContext(input);
  const groups = candidates.groups.map(group => buildOptionGroup(group, input.job, ctx.attackStat));
  const foods = generateFoodCandidates(input);
  const shared: Shared = {
    top: [],
    maxResults: input.maxResults ?? 10,
    started,
    aborted: false,
    expandedNodes: 0,
    leafNodes: 0,
    exactEvaluations: 0,
    remainingBound: Number.POSITIVE_INFINITY,
    hooks,
    lastEmit: 0,
  };
  const foodList: (G.Food | undefined)[] = foods.length > 0 ? foods : [undefined];
  for (const food of foodList) {
    if (checkTimeLimit(input, shared)) break;
    solveFixedFood(ctx, groups, makeFixedFood(ctx, food), shared);
  }
  emitProgress(shared, true);
  return {
    results: shared.top,
    examined: shared.exactEvaluations,
    combinationCount: candidates.combinationCount,
    elapsedMs: Date.now() - started,
    timedOut: shared.aborted ? true : undefined,
    remainingBound: shared.aborted ? shared.remainingBound : undefined,
  };
}