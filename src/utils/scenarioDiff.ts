import type { BusinessContext } from './businessContext';
import { Department, Employee, Scenario } from '../types';
import {
  workforceTotals,
  headcountCoverage,
  computeHealthReport,
  computeL3,
  flattenDepartments,
  HealthStatus,
  HealthThresholds,
  L2Metric,
  L3DeptRow,
} from './analytics';
import { deriveManagementLoads } from './management';

/**
 * 场景差异计算（纯函数，可单测）—— v2.0.9 唯一新特性的计算层。
 *
 * 把「基线场景 → 目标场景」的差异显式算出来，供「场景差异比较视图」与「管理层报告」消费：
 * - L1 四项指标 Δ：复用 analytics.computeL2 的 v2.0.9 口径值
 *   （span=中位数、depth=P90、managerRatio=内部负责人÷含管理者全员），**不重复实现计算逻辑**。
 * - L2 部门差异：增/删/移/改父级/改负责人/编制成本 Δ（L3 口径：子树编制/实际/缺口/缺口成本）。
 * - L3 人员调动清单：换部门 / 换汇报线 / 新增 / 移除（含兼岗 isVirtual 与未入架构员工）。
 * - 缺口与成本汇总：总编制 / 总月成本 / 总缺口 / 总缺口成本 Δ。
 *
 * 红线约定（docs/v209-roadmap.md §3、v209-product-scope.md §1.5）：
 * - 差异 = 「目标 − 基线」；任一方不可算 → delta = null 且 comparable = false（**不把缺失当 0**）。
 * - 只陈述事实、不评判优劣；不含任何黑盒评分 / 推荐逻辑。
 * - 纯函数、无副作用、不 import 组件；差异为运行时派生，不新增任何持久化字段。
 */

/** L2 指标 key（固定顺序，与 computeL2 返回一致） */
const METRIC_KEYS = ['span', 'depth', 'managerRatio', 'vacancy'] as const;

/** —— —— 契约接口（Captain 定稿，frontend-eng 按此消费） —— —— */

/** L1 指标差异（四项指标并排对比的原子数据） */
export interface MetricDiff {
  key: L2Metric['key'];
  includedInOverall?: boolean;
  label: string;
  unit: string;
  /** 基线值；不可算为 null */
  baseline: number | null;
  /** 目标值；不可算为 null */
  target: number | null;
  /** 目标 − 基线；任一方不可算 → null */
  delta: number | null;
  /** 基线健康灯号；不可算 → null（不做「0 值也是健康」的误判） */
  baselineStatus: HealthStatus | null;
  targetStatus: HealthStatus | null;
  /** 双方都可算才 true（「无数据/不可比」由 UI 依据此标志呈现） */
  comparable: boolean;
}

/** 部门差异行的单侧快照（抓取 L3 口径的子树值） */
export interface DeptDiffSnapshot {
  level: number;
  leaderName?: string;
  headcount: number | null;
  actual: number;
  gap: number | null;
  gapCost: number | null;
}

/** L2 部门差异行 */
export interface DeptDiff {
  deptId: string;
  name: string;
  /**
   * 变化类型（单标签，取最重要者）：
   * - added / removed：仅一侧存在；
   * - reparented：父级变化（汇报线变化，最重的结构信号）；
   * - moved：父级不变但层级（level）变化；
   * - leader-changed：负责人变化；
   * - config-changed：编制/实际/缺口/缺口成本变化；
   * - unchanged：完全一致。
   */
  changeType: 'added' | 'removed' | 'moved' | 'reparented' | 'leader-changed' | 'config-changed' | 'unchanged';
  /** 基线条目（仅 removed 时也有；added 时缺失） */
  baseline?: DeptDiffSnapshot;
  /** 目标条目（仅 added 时也有；removed 时缺失） */
  target?: DeptDiffSnapshot;
  /**
   * 数值 Δ：四字段恒存在（契约定稿，无 `?`）——双侧可比 = 目标 − 基线；
   * added = 目标值；removed = 基线值取负；单侧值缺失（如编制未配置）→ 该字段为 null（不把缺失当 0）。
   */
  delta: {
    headcount: number | null;
    actual: number | null;
    gap: number | null;
    gapCost: number | null;
  };
}

/** L3 人员调动清单条目 */
export interface PersonnelChange {
  employeeId: string;
  name: string;
  /** moved-dept：换了部门；moved-reporting：部门不变但有效上级变化 */
  type: 'moved-dept' | 'moved-reporting' | 'added' | 'removed';
  fromDeptName?: string;
  toDeptName?: string;
  fromLeaderName?: string;
  toLeaderName?: string;
  /** 兼岗虚拟员工标记（只读透传，不做判定依据） */
  isVirtual?: boolean;
}

/** 单场景总量（供缺口/成本汇总与 Δ 计算；归并树内员工，避免父/子子树重复累计） */
export interface ScenarioTotals {
  /** 编制合计（只统计配置了编制的 L1 子树；完全未配置 → null） */
  totalHeadcount: number | null;
  /** 实际人数（树内非虚拟员工，按 id 去重） */
  totalEmployees: number;
  /** 总缺口 = 编制合计 − 编制覆盖人数；完全未配置 → null */
  totalGap: number | null;
  /** 任一真人缺少成本依据，完整月成本不可用，只能展示已知小计。 */
  totalCost: number | null;
  knownCost: number;
  unknownEmployees: number;
  /**
   * 总缺口成本（仅 L1 层汇总）。
   * 全部可估（含真实 0）时为确定数值；存在未估项时为 null，不得把未知收成 0。
   */
  totalGapCost: number | null;
  /** 已知小计：只含当前可估的 L1 缺口成本（不完整时仍可展示，不能当作完整总额） */
  gapCostKnownSubtotal: number;
  /** 无法估算的岗位/覆盖项数量（根级去重汇总） */
  gapCostUnestimatedCount: number;
  /** 任一项无法估算即为不完整 */
  gapCostIncomplete: boolean;
}

/** 缺口与成本汇总 Δ */
export interface ScenarioDiffTotals {
  headcountDelta: number | null;
  costDelta: number | null;
  gapDelta: number | null;
  gapCostDelta: number | null;
}

/** 场景差异完整结果 */
export interface ScenarioDiffResult {
  baselineScenarioId: string;
  targetScenarioId: string;
  metrics: MetricDiff[];
  departmentDiffs: DeptDiff[];
  personnelChanges: PersonnelChange[];
  totals: ScenarioDiffTotals;
  /** 整体健康度（取四项指标最差灯号；全部不可算 → null） */
  overall: {
    baseline: HealthStatus | null;
    target: HealthStatus | null;
    comparable: boolean;
  };
}

/** —— —— 内部辅助 —— —— */

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** 工号只用于唯一真人。兼岗与工号冲突的记录按各自稳定 ID 比较，不能让先出现的记录覆盖其他人。 */
function employeeIdentity(baseline: Scenario, target: Scenario) {
  const ambiguous = new Set<string>();
  for (const scenario of [baseline, target]) {
    const seen = new Map<string, string>();
    const inspect = (e: Employee) => {
      if (!e.employeeId || e.isVirtual) return;
      if (seen.has(e.employeeId) && seen.get(e.employeeId) !== e.id) ambiguous.add(e.employeeId);
      seen.set(e.employeeId, e.id);
    };
    for (const d of flattenDepartments(scenario.departments)) d.employees.forEach(inspect);
    scenario.allEmployeesFlat.forEach(inspect);
  }
  return {
    ambiguous,
    key: (e: Employee) => e.isVirtual ? `virtual:${e.id}`
      : e.employeeId && !ambiguous.has(e.employeeId) ? `eid:${e.employeeId}` : `rid:${e.id}`,
  };
}

type EmployeeIdentity = ReturnType<typeof employeeIdentity>;

/** 部门负责人身份 key（用于「是否换负责人」比较）。 */
function deptLeaderKey(d: Department): string {
  return `${d.leaderId ?? ''}||${d.leaderName ?? ''}`;
}

/** 数值 Δ：任一方 null → null（不可比），不把缺失当 0。 */
function numDelta(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return null;
  return round1(b - a);
}

/** 取负（removed 方向用；归一化 -0 → 0，避免 UI 显示「-0」）。 */
function neg(n: number): number {
  return n === 0 ? 0 : -n;
}

/** 取场景四项指标（computeL2 的 v2.0.9 口径值）。特例：组织树为空时层级深度视为不可算（引擎回 0 会误读为「0 层」）。 */
function metricValuesFor(s: Scenario, thresholds?: HealthThresholds, businessContext?: BusinessContext): L2Metric[] {
  const hasDepts = flattenDepartments(s.departments).length > 0;
  const metrics = computeHealthReport(s.departments, s.levelConfigs, undefined, thresholds, { businessContext }).l2;
  if (!hasDepts) return metrics.map((m) => (m.key === 'depth' ? { ...m, value: null } : m));
  return metrics;
}

/** 员工放置信息：在哪个部门节点、个人有效上级（优先使用明确汇报关系）。 */
interface PlacementInfo {
  deptId?: string;
  deptName?: string;
  deptPath?: string;
  leaderNumber?: string;
  leaderId?: string;
  leaderName?: string;
  invalidReporting?: boolean;
}

/** 场景员工放置映射（树内员工优先；未入架构员工补入 flat 列表，无部门）。 */
function employeePlacements(s: Scenario, identity: EmployeeIdentity): Map<string, PlacementInfo> {
  const map = new Map<string, PlacementInfo>();
  const { roles, loads, parentByKey, excluded } = deriveManagementLoads(s.departments);
  const names = new Map(loads.map((manager) => [manager.key, manager.name]));
  const invalid = new Set(excluded.map((row) => row.employeeKey));
  const paths = new Map<string, string>();
  for (const d of flattenDepartments(s.departments)) {
    const parent = d.parentId && paths.get(d.parentId);
    const deptPath = parent ? `${parent} › ${d.name}` : d.name;
    paths.set(d.id, deptPath);
    for (const e of d.employees) {
      const k = identity.key(e);
      if (!map.has(k)) {
        const person = roles.personKey(e);
        const leaderId = e.isVirtual ? undefined : parentByKey.get(person);
        const invalidReporting = !e.isVirtual && (invalid.has(person) || identity.ambiguous.has(person)
          || (leaderId !== undefined && identity.ambiguous.has(leaderId)));
        map.set(k, {
          deptId: d.id, deptName: d.name, deptPath, leaderId, invalidReporting,
          leaderNumber: leaderId ? roles.resolve(leaderId)?.employeeId : undefined,
          leaderName: invalidReporting ? '待核对' : leaderId ? names.get(leaderId) : undefined,
        });
      }
    }
  }
  for (const e of s.allEmployeesFlat) {
    const k = identity.key(e);
    if (!map.has(k)) map.set(k, {});
  }
  return map;
}

/** 员工全集（树内 ∪ 未入架构，按身份 key 去重；含兼岗虚拟员工）。 */
function employeeUniverse(s: Scenario, identity: EmployeeIdentity): Map<string, Employee> {
  const map = new Map<string, Employee>();
  for (const d of flattenDepartments(s.departments)) {
    for (const e of d.employees) {
      const k = identity.key(e);
      if (!map.has(k)) map.set(k, e);
    }
  }
  for (const e of s.allEmployeesFlat) {
    const k = identity.key(e);
    if (!map.has(k)) map.set(k, e);
  }
  return map;
}

/** —— —— L1：四项指标 Δ —— —— */

/**
 * 计算四项指标差异（纯函数；传入两组的 computeL2 结果即可，便于独立单测）。
 * 不重复实现指标计算逻辑——只做「对齐 + 求差 + 可比性」。
 */
export function computeMetricDiffs(baseline: L2Metric[], target: L2Metric[]): MetricDiff[] {
  const keys = [...new Set<L2Metric['key']>([...METRIC_KEYS, ...baseline.map((metric) => metric.key), ...target.map((metric) => metric.key)])];
  return keys.map((key) => {
    const b = baseline.find((m) => m.key === key);
    const t = target.find((m) => m.key === key);
    const bVal = b?.value ?? null;
    const tVal = t?.value ?? null;
    const comparable = bVal !== null && tVal !== null;
    return {
      key,
      includedInOverall: b?.includedInOverall !== false && t?.includedInOverall !== false,
      label: t?.label ?? b?.label ?? key,
      unit: t?.unit ?? b?.unit ?? '',
      baseline: bVal,
      target: tVal,
      delta: !comparable ? null : (t?.unit ?? b?.unit) === '人/岗'
        ? Number((tVal - bVal).toFixed(2)) : round1(tVal - bVal),
      baselineStatus: comparable && b ? b.status : null,
      targetStatus: comparable && t ? t.status : null,
      comparable,
    };
  });
}

/** 有数值可以比较数值，只有两侧都判读过才能评价灯号变化。 */
export function summarizeRatingChanges(metrics: MetricDiff[]) {
  const rank = { healthy: 0, warn: 1, danger: 2 };
  let improved = 0;
  let worsened = 0;
  let flatCount = 0;
  for (const { baselineStatus, targetStatus } of metrics) {
    if (!baselineStatus || baselineStatus === 'nodata' || !targetStatus || targetStatus === 'nodata') continue;
    const delta = rank[targetStatus] - rank[baselineStatus];
    if (delta < 0) improved++;
    else if (delta > 0) worsened++;
    else flatCount++;
  }
  return { improved, worsened, flatCount, comparable: improved + worsened + flatCount };
}

/** —— —— L2：部门差异 —— —— */

function snapshotOf(row: L3DeptRow | undefined, dept: Department | undefined): DeptDiffSnapshot | undefined {
  if (!row || !dept) return undefined;
  return {
    level: dept.level,
    leaderName: dept.leaderName,
    headcount: row.headcount,
    actual: row.subtreeEmployees,
    gap: row.gap,
    gapCost: row.gapCost,
  };
}

function classifyDeptChange(b: Department, t: Department, a: DeptDiffSnapshot, z: DeptDiffSnapshot, parentChanged: boolean): DeptDiff['changeType'] {
  const levelChanged = b.level !== t.level;
  const leaderChanged = deptLeaderKey(b) !== deptLeaderKey(t);
  const configChanged =
    (a.headcount ?? null) !== (z.headcount ?? null) ||
    a.actual !== z.actual ||
    a.gap !== z.gap ||
    a.gapCost !== z.gapCost;
  if (parentChanged) return 'reparented';
  if (levelChanged) return 'moved';
  if (leaderChanged) return 'leader-changed';
  if (configChanged) return 'config-changed';
  return 'unchanged';
}

function deltaOfBoth(a: DeptDiffSnapshot, b: DeptDiffSnapshot): DeptDiff['delta'] {
  return {
    headcount: numDelta(a.headcount, b.headcount),
    actual: round1(b.actual - a.actual),
    gap: numDelta(a.gap, b.gap),
    gapCost: gapCostDeltaOf(a, b),
  };
}

/** 缺口成本 Δ：任一侧编制缺失（gap=null）或成本缺失 → null（不把缺失当 0）。 */
function gapCostDeltaOf(a: DeptDiffSnapshot, b: DeptDiffSnapshot): number | null {
  if (a.gap === null || b.gap === null) return null;
  if (a.gapCost === null || b.gapCost === null) return null;
  return round1(b.gapCost - a.gapCost);
}

function buildDeptDiff(
  base: Department | undefined,
  tgt: Department | undefined,
  baseRows: Map<string, L3DeptRow>,
  tgtRows: Map<string, L3DeptRow>,
  parentChanged: boolean,
): DeptDiff {
  const deptId = (base ?? tgt as Department).id;
  const name = (base ?? tgt as Department).name;
  const baseSnap = snapshotOf(base ? baseRows.get(base.id) : undefined, base);
  const tgtSnap = snapshotOf(tgt ? tgtRows.get(tgt.id) : undefined, tgt);

  let changeType: DeptDiff['changeType'];
  let delta: DeptDiff['delta'];
  if (!baseSnap && tgtSnap) {
    changeType = 'added';
    delta = {
      headcount: tgtSnap.headcount,
      actual: tgtSnap.actual,
      gap: tgtSnap.gap,
      gapCost: tgtSnap.gap === null ? null : tgtSnap.gapCost,
    };
  } else if (baseSnap && !tgtSnap) {
    changeType = 'removed';
    delta = {
      headcount: baseSnap.headcount === null ? null : neg(baseSnap.headcount),
      actual: neg(baseSnap.actual),
      gap: baseSnap.gap === null ? null : neg(baseSnap.gap),
      gapCost: baseSnap.gap === null || baseSnap.gapCost === null ? null : neg(baseSnap.gapCost),
    };
  } else {
    changeType = classifyDeptChange(base as Department, tgt as Department, baseSnap as DeptDiffSnapshot, tgtSnap as DeptDiffSnapshot, parentChanged);
    delta = deltaOfBoth(baseSnap as DeptDiffSnapshot, tgtSnap as DeptDiffSnapshot);
  }
  return { deptId, name, changeType, baseline: baseSnap, target: tgtSnap, delta };
}

/**
 * 场景复制保留 ID，重新导入会生成新 ID。先为稳定 ID 留位，再沿已配对的父节点
 * 比较同级同名且双方唯一的子节点。保留声明层级，父路径不明时不按末级名称猜测。
 */
function alignDepartments(baseline: Scenario, target: Scenario) {
  const baseDepts = flattenDepartments(baseline.departments);
  const tgtDepts = flattenDepartments(target.departments);
  const byId = new Map(tgtDepts.map(d => [d.id, d]));
  const matches = new Map<string, Department>();
  const used = new Set<string>();
  for (const b of baseDepts) {
    const t = byId.get(b.id);
    if (t) { matches.set(b.id, t); used.add(t.id); }
  }

  function uniqueSiblings(nodes: Department[]) {
    const unique = new Map<string, Department | null>();
    for (const d of nodes) {
      const key = `${d.level}:${d.name}`;
      unique.set(key, unique.has(key) ? null : d);
    }
    return unique;
  }
  function matchSiblings(base: Department[], tgt: Department[]) {
    if (!base.length || !tgt.length) return;
    const candidates = uniqueSiblings(tgt);
    for (const [key, b] of uniqueSiblings(base)) {
      const t = candidates.get(key);
      if (!b || !t || matches.has(b.id) || used.has(t.id)) continue;
      matches.set(b.id, t);
      used.add(t.id);
    }
  }
  matchSiblings(baseline.departments, target.departments);
  // flattenDepartments 按父节点在前的顺序遍历。稳定 ID 命中的节点即使改挂，也能继续对齐其子节点。
  for (const b of baseDepts) {
    const t = matches.get(b.id);
    if (t) matchSiblings(b.children, t.children);
  }

  function same(baseId?: string, tgtId?: string) {
    return baseId === tgtId || (baseId !== undefined && tgtId !== undefined && matches.get(baseId)?.id === tgtId);
  }
  return { baseDepts, tgtDepts, matches, used, same };
}

export function computeDeptDiffs(baseline: Scenario, target: Scenario, thresholds?: HealthThresholds,
  alignment = alignDepartments(baseline, target)): DeptDiff[] {
  const { baseDepts, tgtDepts, matches, used, same } = alignment;
  const baseRows = new Map(computeL3(baseline.departments, baseline.levelConfigs, thresholds).map((r) => [r.deptId, r]));
  const tgtRows = new Map(computeL3(target.departments, target.levelConfigs, thresholds).map((r) => [r.deptId, r]));
  const rows = baseDepts.map(b => {
    const t = matches.get(b.id);
    return buildDeptDiff(b, t, baseRows, tgtRows, !same(b.parentId, t?.parentId));
  });
  for (const t of tgtDepts) {
    if (!used.has(t.id)) rows.push(buildDeptDiff(undefined, t, baseRows, tgtRows, false));
  }
  return rows;
}

/** —— —— L3：人员调动清单 —— —— */

/**
 * 人员调动清单：以「基线员工全集 vs 目标员工全集」按身份 key（工号优先）匹配。
 * - 只在一侧存在 → added / removed；
 * - 两侧存在但所属部门不同 → moved-dept（同时带出新旧有效上级，供 UI 展示汇报线变化）；
 * - 部门相同但有效上级变化，任一侧汇报关系异常时不判为变更 → moved-reporting（换汇报线）。
 * 未入架构员工（flat 列表有、树内无）按「无部门」参与匹配，不重复、不遗漏。
 */
export function computePersonnelChanges(baseline: Scenario, target: Scenario,
  alignment = alignDepartments(baseline, target)): PersonnelChange[] {
  const identity = employeeIdentity(baseline, target);
  const baseEmps = employeeUniverse(baseline, identity);
  const tgtEmps = employeeUniverse(target, identity);
  const basePs = employeePlacements(baseline, identity);
  const tgtPs = employeePlacements(target, identity);
  const changes: PersonnelChange[] = [];

  for (const [k, tEmp] of tgtEmps) {
    const bEmp = baseEmps.get(k);
    if (!bEmp) {
      const tp = tgtPs.get(k);
      changes.push({
        employeeId: tEmp.employeeId || tEmp.id,
        name: tEmp.name,
        type: 'added',
        toDeptName: tp?.deptName,
        isVirtual: tEmp.isVirtual,
      });
      continue;
    }
    const bp = basePs.get(k);
    const tp = tgtPs.get(k);
    if (!alignment.same(bp?.deptId, tp?.deptId)) {
      const sameName = bp?.deptName === tp?.deptName;
      changes.push({
        employeeId: tEmp.employeeId || bEmp.employeeId || tEmp.id,
        name: tEmp.name || bEmp.name,
        type: 'moved-dept',
        fromDeptName: sameName ? bp?.deptPath : bp?.deptName,
        toDeptName: sameName ? tp?.deptPath : tp?.deptName,
        fromLeaderName: bp?.leaderName,
        toLeaderName: tp?.leaderName,
        isVirtual: tEmp.isVirtual ?? bEmp.isVirtual,
      });
    } else if (bp?.deptId && !bp.invalidReporting && !tp?.invalidReporting && bp.leaderId !== tp?.leaderId) {
      // 同名且没有可区分的工号时，重新导入生成的记录 ID 不能证明上级发生变更。
      const sameName = bp.leaderName && bp.leaderName === tp?.leaderName;
      if (sameName && (!bp.leaderNumber || !tp?.leaderNumber)) continue;
      changes.push({
        employeeId: tEmp.employeeId || bEmp.employeeId || tEmp.id,
        name: tEmp.name || bEmp.name,
        type: 'moved-reporting',
        fromDeptName: bp.deptName,
        toDeptName: tp?.deptName,
        fromLeaderName: sameName ? `${bp.leaderName}（${bp.leaderNumber}）` : bp.leaderName,
        toLeaderName: sameName ? `${tp?.leaderName}（${tp?.leaderNumber}）` : tp?.leaderName,
        isVirtual: tEmp.isVirtual ?? bEmp.isVirtual,
      });
    }
  }

  for (const [k, bEmp] of baseEmps) {
    if (!tgtEmps.has(k)) {
      const bp = basePs.get(k);
      changes.push({
        employeeId: bEmp.employeeId || bEmp.id,
        name: bEmp.name,
        type: 'removed',
        fromDeptName: bp?.deptName,
        isVirtual: bEmp.isVirtual,
      });
    }
  }

  return changes;
}

/** —— —— 缺口与成本汇总 —— —— */

/**
 * 单场景总量：
 * - 编制/缺口只统计配置了编制的 L1 子树（与空岗率口径一致）；完全未配置 → null（不伪装成 0）。
 * - 月成本 = 树内非虚拟员工成本合计（按 id 去重，避免父子子树重复累计）。
 * - 缺口成本仅累加根级 L3 的岗位已知小计/未估项，不累加重叠子树行。
 */
export function computeScenarioTotals(s: Scenario, thresholds?: HealthThresholds): ScenarioTotals {
  const { employees, knownCost, unknownEmployees } = workforceTotals(s.departments, s.levelConfigs);
  const l3 = computeL3(s.departments, s.levelConfigs, thresholds);
  const rootIds = new Set(s.departments.map((d) => d.id));
  const coverage = headcountCoverage(s.departments);

  let knownGapCost = 0;
  let gapCostUnestimatedCount = 0;
  for (const row of l3) {
    // Root L3 already includes its entire subtree. Never add descendant rows again.
    if (!rootIds.has(row.deptId)) continue;
    knownGapCost += row.gapCostKnownSubtotal;
    gapCostUnestimatedCount += row.gapCostUnestimatedCount;
  }
  const gapCostIncomplete = gapCostUnestimatedCount > 0;
  const gapCostKnownSubtotal = round1(knownGapCost);

  return {
    totalHeadcount: coverage.headcount,
    totalEmployees: employees.size,
    totalGap: coverage.headcount === null ? null : round1(coverage.headcount - coverage.actual),
    totalCost: unknownEmployees ? null : knownCost,
    knownCost,
    unknownEmployees,
    totalGapCost: gapCostIncomplete ? null : gapCostKnownSubtotal,
    gapCostKnownSubtotal,
    gapCostUnestimatedCount,
    gapCostIncomplete,
  };
}

/**
 * 缺口与成本 Δ：单侧「编制完全未配置」（totalGap=null）→ 对应 Δ 为 null（不可比）。
 * 只有两侧成本完整才可计算差额，保留显式 0 和空组织的实际零成本。
 */
export function computeDiffTotals(baseline: Scenario, target: Scenario, thresholds?: HealthThresholds): ScenarioDiffTotals {
  const b = computeScenarioTotals(baseline, thresholds);
  const t = computeScenarioTotals(target, thresholds);
  return {
    headcountDelta: numDelta(b.totalHeadcount, t.totalHeadcount),
    costDelta: numDelta(b.totalCost, t.totalCost),
    gapDelta: numDelta(b.totalGap, t.totalGap),
    // 任一侧编制完全未配置，或任一侧缺口成本不完整 → 差额不可比，不把未知当 0。
    gapCostDelta:
      b.totalGap === null || t.totalGap === null || b.gapCostIncomplete || t.gapCostIncomplete || b.totalGapCost === null || t.totalGapCost === null
        ? null
        : round1(t.totalGapCost - b.totalGapCost),
  };
}

/** —— —— 主入口 —— —— */

/** 整体健康度：取四项指标最差灯号（danger > warn > healthy）；全部不可算 → null。 */
function worstStatus(statuses: (HealthStatus | null)[]): HealthStatus | null {
  if (statuses.includes('danger')) return 'danger';
  if (statuses.includes('warn')) return 'warn';
  if (statuses.some((s) => s === null || s === 'nodata')) return null;
  if (statuses.includes('healthy')) return 'healthy';
  return null;
}

/**
 * 场景差异主入口：基线 vs 目标（1 对 1）。
 * @param baseline 基线场景（默认取项目第一个场景，UI 可手动切换，见 v209-roadmap §3.1）
 * @param target 对比目标场景
 * @param thresholds 阈值配置；缺省沿用 getHealthThresholds()（computeL2 的缺省行为）
 */
export function computeScenarioDiff(baseline: Scenario, target: Scenario, thresholds?: HealthThresholds, businessContext?: BusinessContext): ScenarioDiffResult {
  const alignment = alignDepartments(baseline, target);
  const metrics = computeMetricDiffs(metricValuesFor(baseline, thresholds, businessContext), metricValuesFor(target, thresholds, businessContext));
  const baselineOverall = worstStatus(metrics.filter((m) => m.includedInOverall !== false).map((m) => m.baselineStatus));
  const targetOverall = worstStatus(metrics.filter((m) => m.includedInOverall !== false).map((m) => m.targetStatus));

  return {
    baselineScenarioId: baseline.id,
    targetScenarioId: target.id,
    metrics,
    departmentDiffs: computeDeptDiffs(baseline, target, thresholds, alignment),
    personnelChanges: computePersonnelChanges(baseline, target, alignment),
    totals: computeDiffTotals(baseline, target, thresholds),
    overall: {
      baseline: baselineOverall,
      target: targetOverall,
      comparable: baselineOverall !== null && targetOverall !== null,
    },
  };
}
