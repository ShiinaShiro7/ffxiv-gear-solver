import type * as G from '../game.ts';
import type { SolverResult } from './types.ts';

/**
 * Identifies the user-visible outcome of a result.  Different materia layouts or phantom
 * weapon allocations that lead to exactly the same gear ids, food, and final stats are
 * treated as one alternative.
 */
export function solverResultKey(result: SolverResult): string {
  const gears = result.gears.map(gear => `${gear.slot}:${gear.id}`).join(',');
  const stats = Object.keys(result.stats).sort()
    .map(stat => `${stat}:${result.stats[stat as G.Stat]}`)
    .join(',');
  return `${gears}|${result.foodId ?? 0}|${stats}`;
}

export function dedupeResults(results: SolverResult[]): SolverResult[] {
  const seen = new Set<string>();
  return results.filter(result => {
    const key = solverResultKey(result);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
