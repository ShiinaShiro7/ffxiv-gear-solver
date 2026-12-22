import * as React from 'react';
import * as mobxReact from 'mobx-react-lite';
import classNames from 'clsx';
import { Button } from './@rmwc/button';
import { Radio } from './@rmwc/radio';
import { Switch } from './@rmwc/switch';
import * as G from '../game';
import { gearData } from '../stores';
import { solveInWorkers } from '../solver/client.ts';
import { generateCandidates } from '../solver/candidates.ts';
import { speedStatOf } from '../solver/materia.ts';
import { useStore } from './components/contexts';
import type { SolverRun } from '../solver/client.ts';
import type { SolveSummary, SolverInput, SolverMode, SolverProgress, SolverResult } from '../solver/types.ts';

const LARGE_SEARCH_THRESHOLD = 2_000_000;

function toggleSetValue<T>(set: Set<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function formatStatList(stats: G.Stats | undefined): string {
  if (stats === undefined) return '';
  return Object.entries(stats)
    .map(([stat, value]) => `${G.statNames[stat as G.Stat]}${value}`)
    .join(' / ');
}

function formatCombinationCount(count: number): string {
  if (count >= 100_000_000) return `${(count / 100_000_000).toFixed(1)}亿`;
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)}万`;
  return String(count);
}

/**
 * Slowest possible GCD for the job (zero skill/spell speed), using the same flooring as
 * the game. Jobs with a gcd passive modifier (e.g. SAM 87%) can never reach 2.50, so the
 * default target must be their own slowest tier instead.
 */
function defaultGcdText(job: G.Job, jobLevel: G.JobLevel): string {
  const modifier = jobLevel >= 80 ? G.jobSchemas[job].statModifiers?.gcd ?? 100 : 100;
  const centis = Math.floor(2500 * modifier / 1000 + 1e-7);
  return (centis / 100).toFixed(2);
}

export const SolverPanel = mobxReact.observer(() => {
  const store = useStore();
  const job = store.job!;
  const schema = store.schema;
  const [mode, setMode] = React.useState<SolverMode>('target-gcd');
  const [targetText, setTargetText] = React.useState(() => defaultGcdText(job, store.jobLevel));
  const [timeLimitText, setTimeLimitText] = React.useState('120');
  const [workerCountText, setWorkerCountText] = React.useState('');
  const [minMitigationText, setMinMitigationText] = React.useState('');
  const [exchangeText, setExchangeText] = React.useState('');
  const [excludedSources, setExcludedSources] = React.useState<Set<string>>(new Set());
  const [sourcePriority, setSourcePriority] = React.useState('');
  const [includeCustomizable, setIncludeCustomizable] = React.useState(true);
  const [excludedFoodIds, setExcludedFoodIds] = React.useState<Set<number>>(new Set());
  const [lockedSlots, setLockedSlots] = React.useState<Set<number>>(new Set());
  const [bannedGearIds, setBannedGearIds] = React.useState<Set<number>>(new Set());
  const [summary, setSummary] = React.useState<SolveSummary | undefined>();
  const [progress, setProgress] = React.useState<SolverProgress | undefined>();
  const [running, setRunning] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [expandedResult, setExpandedResult] = React.useState<number>();
  const [appliedResult, setAppliedResult] = React.useState<number>();
  const runRef = React.useRef<SolverRun | undefined>(undefined);

  React.useEffect(() => () => runRef.current?.cancel(), []);
  React.useEffect(() => {
    setTargetText(defaultGcdText(job, store.jobLevel));
  }, [job, store.jobLevel]);

  const solverMinLevel = store.minLevel;
  const solverMaxLevel = store.maxLevel;

  const candidateGears = React.useMemo(() => {
    const result: G.Gear[] = [];
    for (const item of gearData.values()) {
      const gear = item as G.Gear;
      if (gear.slot < 0 || gear.slot === 17) continue;
      if (!G.jobCategories[gear.jobCategory]?.[job]) continue;
      if (gear.equipLevel > store.jobLevel) continue;
      if (gear.level < solverMinLevel || gear.level > solverMaxLevel) continue;
      if (gear.obsolete) continue;
      result.push(gear);
    }
    return result.sort((a, b) => a.slot - b.slot || b.level - a.level || a.id - b.id);
  }, [job, store.jobLevel, solverMinLevel, solverMaxLevel]);

  const sources = React.useMemo(() => {
    return [...new Set(candidateGears.map(gear => gear.source).filter((source): source is string => source !== undefined))]
      .sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [candidateGears]);

  const foods = React.useMemo(() => {
    const available: G.Food[] = [];
    for (const item of gearData.values()) {
      if (item.slot !== -1) continue;
      const food = item as G.Food;
      if (!G.jobCategories[food.jobCategory]?.[job] || !food.best) continue;
      available.push(food);
    }
    const highestLevel = Math.max(...available.map(food => food.level));
    return available
      .filter(food => food.level === highestLevel)
      .sort((a, b) => a.id - b.id);
  }, [job]);

  const equipmentSlots = schema.slots.filter(slot => slot.slot > 0 || slot.slot === -12);
  const selectedSources = sources.filter(source => !excludedSources.has(source));
  const selectedFoodIds = foods.filter(food => !excludedFoodIds.has(food.id)).map(food => food.id);

  const lockedGears = React.useMemo(() => {
    const result: { [index: number]: G.GearId } = {};
    for (const slot of lockedSlots) {
      const gear = store.equippedGears.get(slot.toString());
      if (gear !== undefined) result[slot] = Math.abs(gear.id) as G.GearId;
    }
    return result;
  }, [lockedSlots, store.equippedGears]);

  const estimatedCombinations = React.useMemo(() => {
    if (solverMinLevel <= 0 || solverMaxLevel <= 0 || solverMinLevel > solverMaxLevel) return 0;
    try {
      return generateCandidates({
        job,
        jobLevel: store.jobLevel,
        clan: store.clan,
        syncLevel: store.syncLevel,
        mode,
        targetGcd: mode === 'target-gcd' ? Math.round(Number(targetText) * 100) : undefined,
        minItemLevel: solverMinLevel,
        maxItemLevel: solverMaxLevel,
        sources: selectedSources,
        sourcePriority: sourcePriority === '' ? undefined : [sourcePriority],
        bannedGearIds: [...bannedGearIds] as G.GearId[],
        lockedGears,
        includeCustomizable,
      }).combinationCount;
    } catch {
      return 0;
    }
  }, [job, store.jobLevel, store.clan, store.syncLevel, mode, targetText, solverMinLevel, solverMaxLevel,
    selectedSources, sourcePriority, bannedGearIds, lockedGears, includeCustomizable]);

  const buildInput = (): SolverInput | string => {
    const targetSeconds = Number(targetText);
    if (solverMinLevel < 0 || solverMaxLevel <= 0 || solverMinLevel > solverMaxLevel) {
      return '主界面的品级范围无效，请先在主界面调整';
    }
    if (mode === 'target-gcd' && (!Number.isFinite(targetSeconds) || targetSeconds < 1 || targetSeconds > 3)) {
      return '请输入 1.00 到 3.00 秒之间的目标 GCD';
    }
    if (selectedSources.length === 0) return '至少需要选择一种装备来源';
    if (estimatedCombinations === 0) return '当前过滤条件下没有可用装备组合';
    return {
      job,
      jobLevel: store.jobLevel,
      clan: store.clan,
      syncLevel: store.syncLevel,
      mode,
      targetGcd: mode === 'target-gcd' ? Math.round(targetSeconds * 100) : undefined,
      minItemLevel: solverMinLevel,
      maxItemLevel: solverMaxLevel,
      sources: selectedSources,
      sourcePriority: sourcePriority === '' ? undefined : [sourcePriority],
      bannedGearIds: [...bannedGearIds] as G.GearId[],
      lockedGears,
      foodIds: excludedFoodIds.size === 0 ? undefined : selectedFoodIds as G.GearId[],
      includeCustomizable,
      maxResults: 10,
      timeLimitMs: timeLimitText.trim() === '' || Number(timeLimitText) <= 0 ?
        undefined : Math.round(Number(timeLimitText) * 1000),
      minTenacityMitigation: minMitigationText.trim() === '' || Number(minMitigationText) <= 0 ?
        undefined : Number(minMitigationText) / 100,
      mitigationExchange: exchangeText.trim() === '' || Number(exchangeText) <= 0 ?
        undefined : Number(exchangeText),
    };
  };

  const startSolve = () => {
    const input = buildInput();
    if (typeof input === 'string') {
      setError(input);
      return;
    }
    runRef.current?.cancel();
    setError(undefined);
    setSummary(undefined);
    setProgress(undefined);
    setAppliedResult(undefined);
    setExpandedResult(undefined);
    setRunning(true);
    const workerCount = parseInt(workerCountText, 10);
    const shardCount = Number.isFinite(workerCount) && workerCount >= 1 ?
      Math.min(32, workerCount) : undefined;
    const run = solveInWorkers(input, shardCount, nextProgress => {
      if (runRef.current !== run) return;
      setProgress(nextProgress);
    });
    runRef.current = run;
    run.promise.then(result => {
      if (runRef.current !== run) return;
      setSummary(result);
      setRunning(false);
      if (result.results.length === 0) setError('没有找到满足条件的配装');
    }, exception => {
      if (runRef.current !== run) return;
      setError(exception instanceof Error ? exception.message : String(exception));
      setRunning(false);
    });
  };

  const cancelSolve = () => {
    runRef.current?.cancel();
    runRef.current = undefined;
    setRunning(false);
    setError('已取消求解');
  };

  const applyResult = (result: SolverResult, index: number) => {
    const missing = store.applySolverResult(result);
    if (missing.length > 0) {
      setError(`无法应用结果，以下装备尚未加载：${missing.map(Math.abs).join(', ')}`);
    } else {
      setError(undefined);
      setAppliedResult(index);
    }
  };

  const renderProgress = () => {
    if (!running) return null;
    const incumbent = progress?.incumbent;
    const bound = progress?.remainingBound;
    const finiteBound = bound !== undefined && Number.isFinite(bound);
    const proven = incumbent !== undefined && finiteBound && bound! <= incumbent;
    const fillRatio = incumbent === undefined || !finiteBound ? 0 :
      Math.min(1, incumbent / Math.max(bound!, 1e-9));
    const gapPercent = incumbent !== undefined && finiteBound && bound! > incumbent ?
      (bound! - incumbent) / incumbent * 100 : 0;

    let headline: string;
    if (incumbent === undefined) {
      headline = '正在搜索候选分支，等待第一个可行解…';
    } else if (proven) {
      headline = '已找到可证明的最优解，正在完成收尾验证';
    } else if (!finiteBound) {
      headline = '正在建立全局搜索上界…';
    } else {
      headline = `距证明最优还差约 ${gapPercent >= 1 ? gapPercent.toFixed(1) : gapPercent.toFixed(2)}%`;
    }

    const elapsedText = ((progress?.elapsedMs ?? 0) / 1000).toFixed(1);
    const statParts = [`已用 ${elapsedText} 秒`];
    if (incumbent !== undefined) {
      let best = `当前最优 ${incumbent.toFixed(5)}`;
      if (progress?.lastImprovementMs !== undefined) {
        const ago = (progress.elapsedMs - progress.lastImprovementMs) / 1000;
        best += ago < 0.2 ? '（刚刚刷新）' : `（${ago.toFixed(1)} 秒前刷新）`;
      }
      statParts.push(best);
    }
    if (finiteBound && !proven) {
      statParts.push(`理论上界 ${bound!.toFixed(5)}`);
    }
    if (progress !== undefined) {
      statParts.push(`扩展节点 ${formatCombinationCount(progress.expandedNodes)}`);
      statParts.push(`精确评估 ${progress.exactEvaluations}`);
    }

    return (
      <div className="solver_progress-area">
        <div className="solver_progress-headline">{headline}</div>
        <div className="solver_progress-bar">
          <div
            className={classNames('solver_progress-fill', incumbent === undefined && '-indeterminate')}
            style={incumbent === undefined ? undefined : { width: `${(fillRatio * 100).toFixed(1)}%` }}
          />
        </div>
        <div className="solver_progress-stats">{statParts.join(' · ')}</div>
      </div>
    );
  };

  return (
    <div className="solver card">
      <div className="solver_header">
        <span className="solver_title">配装求解</span>
        <span className="solver_range">估算候选组合：{formatCombinationCount(estimatedCombinations)}</span>
        <span className="solver_sync">品级 {solverMinLevel} - {solverMaxLevel}（随主界面同步设置）</span>
        {estimatedCombinations > LARGE_SEARCH_THRESHOLD && (
          <span className="solver_large-hint">
            搜索空间很大，精确证明可能无法在时间上限内完成；建议缩小品级/来源范围或锁定部分装备
          </span>
        )}
        {store.syncLevel !== undefined && [345, 375, 475].includes(store.syncLevel) && (
          <span className="solver_large-hint" title="义军武器（ilvl 515/535）使用点数自由分配制，与幻境/曼德维尔武器的离散自选规则不同，暂时无法正确求解">
            注意：义军武器（点数制自选属性）暂不支持，已自动排除
          </span>
        )}
        {(store.syncLevel !== undefined || store.jobLevel !== schema.jobLevel) && (
          <span className="solver_sync">
            {store.syncLevel !== undefined ? `品级同步 ${store.syncLevel}` : `等级同步 ${store.jobLevel}级`}
            （随主界面同步设置）
          </span>
        )}
        <span className="solver_header-right">
          {running ? (
            <Button className="solver_cancel" onClick={cancelSolve}>取消</Button>
          ) : (
            <Button className="solver_start" onClick={startSolve}>开始求解</Button>
          )}
          <Button className="solver_close" onClick={store.toggleSolverPanel}>关闭</Button>
        </span>
      </div>

      <div className="solver_controls">
        <section className="solver_section solver_section-objective">
          <div className="solver_section-title">目标</div>
          <Radio
            name="solver-mode"
            label="指定 GCD 后最大化每威力伤害"
            checked={mode === 'target-gcd'}
            onChange={() => setMode('target-gcd')}
          />
          <Radio
            name="solver-mode"
            label="直接最大化每威力伤害 / GCD"
            checked={mode === 'dps'}
            onChange={() => setMode('dps')}
          />
          {mode === 'target-gcd' && (
            <label className="solver_inline-input">
              目标 GCD
              <input
                type="number"
                min="1"
                max="3"
                step="0.01"
                value={targetText}
                onChange={e => setTargetText(e.target.value)}
              />
              秒
            </label>
          )}
          <label className="solver_inline-input" title="超时后返回当前已找到的最优解，但不保证数学上已证明最优；留空表示不限时">
            时间上限
            <input
              type="number"
              min="0"
              step="10"
              value={timeLimitText}
              onChange={e => setTimeLimitText(e.target.value)}
            />
            秒
          </label>
          <label className="solver_inline-input" title="留空自动（约为CPU逻辑核数-2，上限16）。求解期间CPU占用高，如果需要同时玩 FF14 或使用其他大型程序，可以调低">
            并行线程
            <input
              type="number"
              min="1"
              max="32"
              step="1"
              placeholder="自动"
              value={workerCountText}
              onChange={e => setWorkerCountText(e.target.value)}
            />
          </label>
          <label className="solver_switch-row">
            包含自选属性武器
            <Switch checked={includeCustomizable} onChange={e => setIncludeCustomizable(e.currentTarget.checked)} />
          </label>
          {schema.mainStat === 'VIT' && (
            <>
              <label className="solver_inline-input" title="硬约束：只保留坚韧减伤不低于该值的配装（百分数，如 10 表示至少 10% 减伤）；留空不限制">
                最低减伤
                <input
                  type="number"
                  min="0"
                  max="30"
                  step="0.5"
                  placeholder="不限"
                  value={minMitigationText}
                  onChange={e => setMinMitigationText(e.target.value)}
                />
                %
              </label>
              <label className="solver_inline-input" title="减伤换伤害的折衷评分：每 X 点减伤百分比按 1% 伤害计入评分（如填 5 表示 5% 减伤价值等同 1% 伤害）；留空则纯伤害评分">
                减伤折衷
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  placeholder="不用"
                  value={exchangeText}
                  onChange={e => setExchangeText(e.target.value)}
                />
              </label>
            </>
          )}
        </section>

        <section className="solver_section">
          <div className="solver_section-title">装备来源（{selectedSources.length}/{sources.length}）</div>
          <div className="solver_checklist solver_sources">
            {sources.map(source => (
              <label key={source}>
                <input
                  type="checkbox"
                  checked={!excludedSources.has(source)}
                  onChange={() => setExcludedSources(set => toggleSetValue(set, source))}
                />
                {source}
              </label>
            ))}
          </div>
          <label className="solver_select-row">
            同属性优先
            <select value={sourcePriority} onChange={e => setSourcePriority(e.target.value)}>
              <option value="">默认</option>
              {sources.map(source => <option key={source} value={source}>{source}</option>)}
            </select>
          </label>
        </section>

        <section className="solver_section">
          <div className="solver_section-title">食品</div>
          <div className="solver_checklist solver_foods">
            {foods.map(food => (
              <label key={food.id} title={formatStatList(food.stats)}>
                <input
                  type="checkbox"
                  checked={!excludedFoodIds.has(food.id)}
                  onChange={() => setExcludedFoodIds(set => toggleSetValue(set, food.id))}
                />
                {food.name}
              </label>
            ))}
          </div>
          <div className="solver_section-title solver_lock-title">锁定当前装备</div>
          <div className="solver_checklist solver_locks">
            {equipmentSlots.map(slot => {
              const gear = store.equippedGears.get(slot.slot.toString());
              return (
                <label key={slot.slot} className={classNames(gear === undefined && '-disabled')}>
                  <input
                    type="checkbox"
                    disabled={gear === undefined}
                    checked={lockedSlots.has(slot.slot)}
                    onChange={() => setLockedSlots(set => toggleSetValue(set, slot.slot))}
                  />
                  {slot.name}{gear === undefined ? '（空）' : `：${gear.name}`}
                </label>
              );
            })}
          </div>
        </section>

        <section className="solver_section solver_section-banned">
          <div className="solver_section-title">禁用装备（{bannedGearIds.size}）</div>
          <div className="solver_checklist solver_banned">
            {candidateGears.map(gear => (
              <label key={gear.id}>
                <input
                  type="checkbox"
                  checked={bannedGearIds.has(gear.id)}
                  onChange={() => setBannedGearIds(set => toggleSetValue(set, gear.id))}
                />
                il{gear.level} {gear.name}
              </label>
            ))}
          </div>
        </section>
      </div>

      {error !== undefined && <div className="solver_error">{error}</div>}
      {renderProgress()}
      {summary !== undefined && !running && (
        <div className="solver_status">
          {summary.timedOut === true ? '已达时间上限，搜索提前结束' : '搜索完成'}
          ：候选组合 {summary.combinationCount}，精确评估 {summary.examined}，耗时 {(summary.elapsedMs / 1000).toFixed(2)} 秒。
          {summary.timedOut === true && summary.results.length > 0 && summary.remainingBound !== undefined &&
            Number.isFinite(summary.remainingBound) && summary.remainingBound > summary.results[0].score && (
            <div className="solver_timeout-note">
              以下结果为当前已找到的最优解，但尚未完成最优性证明：理论上最多还可能再提升
              {' '}{((summary.remainingBound - summary.results[0].score) / summary.results[0].score * 100).toFixed(1)}%
              （通常实际最优就是当前结果，可以应用后直接使用；想获得证明请缩小范围或延长时间上限后重试）。
            </div>
          )}
        </div>
      )}

      {summary !== undefined && summary.results.length > 0 && (
        <SolverResults
          summary={summary}
          expandedResult={expandedResult}
          appliedResult={appliedResult}
          onToggleExpanded={index => setExpandedResult(expandedResult === index ? undefined : index)}
          onApply={applyResult}
        />
      )}
    </div>
  );
});

const SolverResults = mobxReact.observer<{
  summary: SolveSummary,
  expandedResult: number | undefined,
  appliedResult: number | undefined,
  onToggleExpanded: (index: number) => void,
  onApply: (result: SolverResult, index: number) => void,
}>(({ summary, expandedResult, appliedResult, onToggleExpanded, onApply }) => {
  const store = useStore();
  const speedStat = speedStatOf(store.job!);
  const statColumns = ['CRT', 'DET', 'DHT', speedStat,
    ...(store.schema.secondaryStat === 'TEN' ? ['TEN'] : [])] as G.Stat[];
  const slotName = (slot: number) => {
    const slotSchema = store.schema.slots.find(item => item.slot === slot);
    if (slotSchema === undefined) return String(slot);
    return slot === 12 ? '戒指（左）' : slot === -12 ? '戒指（右）' : slotSchema.name;
  };
  return (
    <table className="solver_results table">
      <thead>
        <tr>
          <th>#</th>
          <th>评分</th>
          <th>每威力伤害</th>
          <th>GCD</th>
          {statColumns.map(stat => <th key={stat}>{G.statNames[stat]}</th>)}
          <th>食品</th>
          <th style={{ width: '99%' }} />
        </tr>
      </thead>
      <tbody>
        {summary.results.map((result, index) => (
          <React.Fragment key={index}>
            <tr className={classNames(appliedResult === index && '-selected')}>
              <td>{index + 1}</td>
              <td>{result.score.toFixed(5)}</td>
              <td>{result.damage.toFixed(5)}</td>
              <td>{result.gcd.toFixed(2)}</td>
              {statColumns.map(stat => <td key={stat}>{result.stats[stat] ?? '-'}</td>)}
              <td>{result.foodId === undefined ? '无' : gearData.get(result.foodId)?.name}</td>
              <td className="solver_result-actions">
                <Button onClick={() => onApply(result, index)}>
                  {appliedResult === index ? '已应用' : '应用'}
                </Button>
                <Button onClick={() => onToggleExpanded(index)}>
                  {expandedResult === index ? '收起' : '详情'}
                </Button>
              </td>
            </tr>
            {expandedResult === index && (
              <tr className="solver_detail-row">
                <td colSpan={statColumns.length + 6}>
                  <div className="solver_gear-grid">
                    {result.gears.map(item => {
                      const data = gearData.get(item.id) as G.Gear | undefined;
                      const materiaText = item.materias.length === 0 ? '无孔' : item.materias
                        .map(materia => materia === null ? '空' :
                          G.getMateriaName(materia.stat, materia.grade, store.setting.materiaDisplayName === 'stat'))
                        .join(' / ');
                      return (
                        <div key={`${item.slot}-${item.id}`} className="solver_gear-detail">
                          <b>{slotName(item.slot)}</b>
                          <span className="solver_gear-name">{data?.name ?? item.id}</span>
                          {item.customStats !== undefined && (
                            <span className="solver_gear-custom">{formatStatList(item.customStats)}</span>
                          )}
                          <span className="solver_gear-materias">{materiaText}</span>
                        </div>
                      );
                    })}
                  </div>
                </td>
              </tr>
            )}
          </React.Fragment>
        ))}
      </tbody>
    </table>
  );
});
