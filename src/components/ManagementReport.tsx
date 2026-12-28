import { saveFile } from '../utils/tauri';
import type { HealthThresholds } from '../utils/healthThresholds';
import { useDialogFocus } from '../utils/useDialogFocus';
import { exportCanvas } from '../utils/exportCanvas';
import { useMemo, useRef, useState } from 'react';
import { ArrowLeft, Printer, Image as ImageIcon, FileSpreadsheet } from 'lucide-react';
import { Scenario, LevelConfig } from '../types';
import {
  computeScenarioDiff,
  computeScenarioTotals,
  summarizeRatingChanges,
  DeptDiff,
  PersonnelChange,
  ScenarioDiffResult,
} from '../utils/scenarioDiff';
import { HEALTH_STATUS_LABEL, METRIC_CALIBER_NOTES, getHealthThresholds, DEFAULT_HEALTH_THRESHOLDS } from '../utils/analytics';
import {
  buildGapListRows,
  summarizeGapList,
  GAP_LIST_CALIBER,
  type GapListRow,
} from '../utils/gapList';
import { deriveBoard } from '../utils/boardScope';
import type { CompetencySummary } from '../utils/competency';
import { STATUS_STYLE, fmt, fmtMetric, fmtCost, formatMonthlyCostSide, formatGapCostSide, formatGapCostDelta } from '../utils/statusUI';
import { APP_VERSION } from '../version';

interface ManagementReportProps {
  healthThresholds?: HealthThresholds;
  open: boolean;
  onClose: () => void;
  baseline: Scenario;
  target: Scenario;
  projectName: string;
  /** v2.1.1：职级配置（岗位级缺口成本核算用） */
  levelConfigs?: LevelConfig[];
  onLocateDept: (deptId: string) => void;
  onLocateEmployee: (employeeId: string) => void;
  onToast: (msg: string) => void;
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** 只缩短建议文件名，不裁剪正文和表格中的场景名。 */
function reportFileName(baseline: string, target: string, ext: 'png' | 'xlsx') {
  const part = (name: string) => Array.from(name.replace(/\.xlsx?$/i, '').replace(/[\\/:*?"<>|]/g, '_')).slice(0, 28).join('');
  return `管理层报告-${part(baseline)}-vs-${part(target)}.${ext}`;
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
}

const CHANGE_LABEL: Record<DeptDiff['changeType'], string> = {
  added: '新增',
  removed: '删除',
  reparented: '改汇报线',
  moved: '改层级',
  'leader-changed': '改负责人',
  'config-changed': '编制/成本变化',
  unchanged: '无变化',
};

const PERSON_LABEL: Record<PersonnelChange['type'], string> = {
  'moved-dept': '换部门',
  'moved-reporting': '换汇报线',
  added: '新增',
  removed: '移除',
};

/** 3~5 条「关键变化」自动摘录（按差异幅度/结构变化/灯号变化排序；只陈述事实，不评判优劣） */
function buildHighlights(diff: ScenarioDiffResult): string[] {
  const out: string[] = [];
  if (diff.overall.baseline && diff.overall.target && diff.overall.baseline !== diff.overall.target) {
    out.push(
      `整体健康度由「${HEALTH_STATUS_LABEL[diff.overall.baseline]}」变为「${HEALTH_STATUS_LABEL[diff.overall.target]}」`,
    );
  }
  const byAbs = diff.metrics
    .filter((m) => m.comparable)
    .sort((a, b) => Math.abs(b.delta ?? 0) - Math.abs(a.delta ?? 0));
  for (const m of byAbs.slice(0, 2)) {
    if (m.delta !== null && m.delta !== 0) {
      out.push(`指标「${m.label}」由 ${fmtMetric(m.baseline, m.unit)} → ${fmtMetric(m.target, m.unit)}（Δ ${m.delta > 0 ? '+' : ''}${m.delta}${m.unit}）`);
    }
  }
  const structural = diff.departmentDiffs.filter(
    (d) => d.changeType !== 'unchanged' && d.changeType !== 'config-changed',
  );
  for (const d of structural.slice(0, 2)) {
    out.push(`部门「${d.name}」${CHANGE_LABEL[d.changeType]}`);
  }
  const incomparable = diff.metrics.filter((m) => !m.comparable);
  if (incomparable.length > 0) {
    out.push(`指标「${incomparable.map((m) => m.label).join('、')}」场景数据不一致，按无数据/不可比呈现`);
  }
  const pc = diff.personnelChanges;
  if (pc.length > 0) {
    out.push(
      `人员调动 ${pc.length} 项（换部门 ${pc.filter((p) => p.type === 'moved-dept').length} / 换汇报线 ${pc.filter((p) => p.type === 'moved-reporting').length} / 新增 ${pc.filter((p) => p.type === 'added').length} / 移除 ${pc.filter((p) => p.type === 'removed').length}）`,
    );
  }
  return out.slice(0, 5);
}

/** 岗位缺口清单 → Excel 行（与界面岗位明细表使用同一份编号结果，A31） */
function gapRowsToSheet(rows: GapListRow[]): Record<string, string | number>[] {
  return rows.map((r) => ({
    场景: r.scenario,
    完整部门路径: r.deptPath,
    岗位: r.position,
    职级带宽: r.levelBand,
    岗位状态: r.statusLabel,
    编制配置状态: r.headcountStatusLabel,
    编制: r.headcount,
    主岗占用: r.primaryOccupied,
    兼岗关系数: r.secondaryRelations,
    待补人数: r.pendingCount,
    超额人数: r.overflowCount,
    成本估算状态: r.costStatusLabel,
    '估算值(万元/月)': r.unitCost ?? '',
    '缺口成本(万元/月)': r.gapCost ?? '',
    估算依据: r.costBasis,
  }));
}

/** 差异表 → Excel 字节（管理层报告 E2；复用现有 XLSX 导出模式） */
export async function buildDiffExcelBytes(
  projectName: string,
  baseline: Scenario,
  target: Scenario,
  diff: ScenarioDiffResult,
  gapRows: GapListRow[],
): Promise<Uint8Array> {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();

  const metricRows = diff.metrics.map((m) => ({
    指标: m.label,
    单位: m.unit,
    基线值: m.baseline ?? '',
    目标值: m.target ?? '',
    变化Δ: m.delta ?? '',
    基线灯号: m.baselineStatus ? HEALTH_STATUS_LABEL[m.baselineStatus] : '无数据',
    目标灯号: m.targetStatus ? HEALTH_STATUS_LABEL[m.targetStatus] : '无数据',
    可比性: m.comparable ? '可比' : '无数据/不可比',
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(metricRows), '指标对比');

  const deptRows = diff.departmentDiffs.map((d) => ({
    部门: d.name,
    变化类型: CHANGE_LABEL[d.changeType],
    基线负责人: d.baseline?.leaderName ?? '',
    目标负责人: d.target?.leaderName ?? '',
    基线编制: d.baseline?.headcount ?? '',
    目标编制: d.target?.headcount ?? '',
    编制Δ: d.delta.headcount ?? '',
    实际Δ: d.delta.actual ?? '',
    缺口Δ: d.delta.gap ?? '',
    '缺口成本Δ(万元/月)': d.delta.gapCost ?? '',
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(deptRows), '部门差异');

  const personRows = diff.personnelChanges.map((p) => ({
    姓名: p.name,
    工号: p.employeeId,
    类型: PERSON_LABEL[p.type],
    原部门: p.fromDeptName ?? '',
    新部门: p.toDeptName ?? '',
    原直接上级: p.fromLeaderName ?? '',
    新直接上级: p.toLeaderName ?? '',
    兼岗: p.isVirtual ? '是' : '否',
  }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(personRows), '人员调动');

  const bT = computeScenarioTotals(baseline);
  const tT = computeScenarioTotals(target);
  const summaryRows = [
    { 项目: projectName, 基线场景: baseline.name, 目标场景: target.name, 口径: '差异 = 目标 − 基线；总人数按架构内真人去重，缺口仅统计编制覆盖范围。成本缺失时只展示已知小计，不计算差额' },
    { 项: '总编制', 基线: bT.totalHeadcount ?? '未配置', 目标: tT.totalHeadcount ?? '未配置', Δ: diff.totals.headcountDelta ?? '无数据/不可比' },
    { 项: '总人数', 基线: bT.totalEmployees, 目标: tT.totalEmployees, Δ: tT.totalEmployees - bT.totalEmployees },
    { 项: '总缺口', 基线: bT.totalGap ?? '未配置', 目标: tT.totalGap ?? '未配置', Δ: diff.totals.gapDelta ?? '无数据/不可比' },
    { 项: '月人力成本(万元/月)', 基线: bT.totalCost ?? formatMonthlyCostSide(bT),
      目标: tT.totalCost ?? formatMonthlyCostSide(tT), Δ: diff.totals.costDelta ?? '无数据/不可比' },
    { 项: '缺口成本(万元/月)', 基线: formatGapCostSide(bT), 目标: formatGapCostSide(tT), Δ: diff.totals.gapCostDelta === null ? '无数据/不可比' : diff.totals.gapCostDelta },
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summaryRows), '缺口与成本汇总');

  // v2.3 M4：补齐界面已有的岗位明细（此前 Excel 构建路径缺此工作表）
  if (gapRows.length > 0) {
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(gapRowsToSheet(gapRows)), '岗位缺口清单');
    const s = summarizeGapList(gapRows);
    const gapMeta = [
      { 项: '项目', 值: projectName },
      { 项: '场景', 值: target.name },
      { 项: '生成时间', 值: new Date().toLocaleString('zh-CN', { dateStyle: 'long', timeStyle: 'short' }) },
      { 项: '待补人数合计', 值: s.pendingTotal },
      { 项: '超额人数合计', 值: s.overflowTotal },
      { 项: '净额（仅补充，不用超编抵消待补）', 值: s.netTotal },
      { 项: '编制冻结岗位数', 值: s.frozenPositions },
      { 项: '未配置编制岗位数', 值: s.unconfiguredPositions },
      { 项: '已知缺口成本合计(万元/月)', 值: s.costPartial ? `${s.knownCostTotal}（已知部分，另有 ${s.costMissingPositions} 个岗位无法估算）` : s.knownCostTotal },
      ...GAP_LIST_CALIBER.map((line, i) => ({ 项: `口径 ${i + 1}`, 值: line })),
    ];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(gapMeta), '岗位清单口径');
  }

  const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
  return new Uint8Array(out as ArrayBuffer);
}

export function ManagementReport({
  healthThresholds,
  open,
  onClose,
  baseline,
  target,
  projectName,
  levelConfigs = [],
  onLocateDept,
  onLocateEmployee,
  onToast,
}: ManagementReportProps) {
  const reportRef = useRef<HTMLDivElement>(null);
  const [notes, setNotes] = useState('');
  const [calibersOpen, setCalibersOpen] = useState(false);

  const fallbackThresholds = useMemo(() => open ? getHealthThresholds() : DEFAULT_HEALTH_THRESHOLDS, [open]);
  const thresholds = healthThresholds ?? fallbackThresholds;
  const diff: ScenarioDiffResult = useMemo(() => computeScenarioDiff(baseline, target, thresholds), [baseline, target, thresholds]);

  // —— v2.3 M4：岗位缺口清单（与界面岗位明细表使用同一份 deriveBoard 派生，Excel 同源）——
  // v2.3.1：去掉 `as never`，用带类型的空 Map（类型本就匹配 BoardInput.competencySummaries）。
  const emptySummaries = useMemo(() => new Map<string, CompetencySummary>(), []);
  const gapBoard = useMemo(
    () => deriveBoard({
      departments: open ? target.departments : [],
      allEmployees: open ? target.allEmployeesFlat : [],
      // v2.3 M4 修复：岗位以部门树为结构来源；Scenario.positions 仅作兜底（可能过期）
      allPositions: open ? target.positions ?? [] : [],
      assessments: open ? target.assessments ?? [] : [],
      competencyModel: target.competencyModel ?? { dimensions: [] },
      positionAssignments: open ? target.positionAssignments ?? [] : [],
      levelConfigs: open ? target.levelConfigs ?? levelConfigs : [],
      competencySummaries: emptySummaries,
      matchStates: [],
      scopeDeptId: null,
      includeChildren: true,
      filter: 'all',
    }),
    [open, target, levelConfigs, emptySummaries],
  );
  /** 目标场景岗位缺口清单（界面与 Excel 逐行同源） */
  const gapRows = useMemo(() => buildGapListRows(gapBoard, target.name), [gapBoard, target.name]);
  const gapSummary = useMemo(() => summarizeGapList(gapRows), [gapRows]);

  const generatedAt = useMemo(
    () => new Date().toLocaleString('zh-CN', { dateStyle: 'long', timeStyle: 'short' }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [open],
  );

  const dialogRef = useDialogFocus(open, onClose);

  if (!open) return null;

  const highlights = buildHighlights(diff);
  const bT = computeScenarioTotals(baseline);
  const tT = computeScenarioTotals(target);

  const handlePrint = async () => {
    try {
      // macOS 的 Tauri 窗口返回 Promise，浏览器同步返回。
      await window.print();
    } catch {
      onToast('无法打开打印窗口，请检查应用的打印权限');
    }
  };

  const handleExportPng = async () => {
    if (!reportRef.current) return;
    try {
      const canvas = await exportCanvas(reportRef.current);
      const dataUrl = canvas.toDataURL('image/png');
      const base64 = dataUrl.split(',')[1];
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const ok = await saveFile(reportFileName(baseline.name, target.name, 'png'), bytes, 'image/png');
      onToast(ok ? 'PNG 已导出' : '已取消导出');
    } catch (error) {
      console.error('导出管理层报告PNG失败:', error);
      onToast('导出管理层报告PNG失败');
    }
  };

  const handleExportExcel = async () => {
    try {
      const bytes = await buildDiffExcelBytes(projectName, baseline, target, diff, gapRows);
      const ok = await saveFile(
        reportFileName(baseline.name, target.name, 'xlsx'),
        bytes,
        XLSX_MIME,
      );
      onToast(ok ? '差异表 Excel 已导出' : '已取消导出');
    } catch (error) {
      console.error('导出差异表Excel失败:', error);
      onToast('导出差异表Excel失败');
    }
  };

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="管理层报告" tabIndex={-1} className="fixed inset-0 z-[95] bg-white/95 backdrop-blur-lg overflow-y-auto">
      {/* 顶部工具条（打印时隐藏） */}
      <div className="sticky top-0 z-10 bg-white/80 backdrop-blur border-b border-slate-100 px-6 py-3 flex flex-wrap items-center gap-2 justify-between no-print">
        <div className="flex min-w-[12rem] flex-1 items-center gap-3">
          <button
            onClick={onClose}
            className="flex shrink-0 items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm text-slate-600 hover:bg-slate-100 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            返回编辑
          </button>
          <span className="shrink-0 text-sm font-semibold text-slate-800">管理层报告</span>
          <span className="truncate text-xs text-slate-500" title={`${baseline.name} vs ${target.name}`}>
            {baseline.name} vs {target.name}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={handleExportExcel}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors"
          >
            <FileSpreadsheet className="w-4 h-4" />
            导出差异表Excel
          </button>
          <button
            onClick={handleExportPng}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-sm font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors"
          >
            <ImageIcon className="w-4 h-4" />
            导出PNG
          </button>
          <button
            onClick={handlePrint}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-sm font-medium text-white bg-gradient-to-r from-indigo-500 to-violet-500 shadow-md hover:shadow-lg transition-all"
          >
            <Printer className="w-4 h-4" />
            打印/导出PDF
          </button>
        </div>
      </div>

      {/* 报告正文 */}
      <div ref={reportRef} data-print-report="" className="max-w-5xl mx-auto px-6 py-8 space-y-8 bg-white [overflow-wrap:anywhere]">
        {/* ① 报告头（含场景 updatedAt 快照时间戳） */}
        <header className="border-b-2 border-slate-900 pb-4">
          <h1 className="text-2xl font-bold text-slate-900">组织调整管理层报告 · 场景差异</h1>
          <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs text-slate-500">
            <span>项目：{projectName}</span>
            <span>
              基线：{baseline.name}（快照 {fmtTime(baseline.updatedAt)}）
            </span>
            <span>
              目标：{target.name}（快照 {fmtTime(target.updatedAt)}）
            </span>
            <span>生成时间：{generatedAt}</span>
            <span>版本 v{APP_VERSION}</span>
          </div>
        </header>

        {/* ② 一页结论 + 建议动作（留白可编辑，工具不自动写评语） */}
        <section className="report-section">
          <h2 className="text-base font-bold text-slate-900 mb-3">一页结论</h2>
          <div className="rounded-2xl border border-slate-100 shadow-soft p-5">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
              <div className={`rounded-xl border ${diff.overall.baseline ? STATUS_STYLE[diff.overall.baseline].border : 'border-slate-200'} p-3`}>
                <div className="text-xs text-slate-500">基线整体健康度</div>
                <div className={`text-xl font-bold ${diff.overall.baseline ? STATUS_STYLE[diff.overall.baseline].text : 'text-slate-500'}`}>
                  {diff.overall.baseline ? HEALTH_STATUS_LABEL[diff.overall.baseline] : '无数据'}
                </div>
              </div>
              <div className={`rounded-xl border ${diff.overall.target ? STATUS_STYLE[diff.overall.target].border : 'border-slate-200'} p-3`}>
                <div className="text-xs text-slate-500">目标整体健康度</div>
                <div className={`text-xl font-bold ${diff.overall.target ? STATUS_STYLE[diff.overall.target].text : 'text-slate-500'}`}>
                  {diff.overall.target ? HEALTH_STATUS_LABEL[diff.overall.target] : '无数据'}
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <div className="text-xs text-slate-500">指标灯号变化</div>
                <div className="text-xl font-bold text-slate-800">
                  {summarizeRatingChanges(diff.metrics).improved} 项改善
                </div>
              </div>
              <div className="rounded-xl border border-slate-200 p-3">
                <div className="text-xs text-slate-500">人员调动</div>
                <div className="text-xl font-bold text-slate-800">{diff.personnelChanges.length} 项</div>
              </div>
            </div>
            <div className="text-sm text-slate-700">
              <div className="text-xs font-semibold text-slate-500 mb-1.5">关键变化（自动摘录，只陈述事实）</div>
              {highlights.length === 0 ? (
                <p className="text-sm text-slate-500">两个场景未发现可摘录的差异。</p>
              ) : (
                <ul className="space-y-1.5 list-disc list-inside text-sm leading-relaxed">
                  {highlights.map((h, i) => (
                    <li key={i}>{h}</li>
                  ))}
                </ul>
              )}
            </div>
            <div className="mt-4">
              <div className="text-xs font-semibold text-slate-500 mb-1.5">
                建议动作（留白：由 HRBP / 业务负责人填写，工具不自动生成结论）
              </div>
              <textarea
                aria-label="建议动作"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={4}
                placeholder="（在此填写建议动作，如：建议对新增的 XX 部门补充负责人任命 / 缺口部门优先补齐关键岗位…）"
                className="w-full rounded-xl border border-slate-200 p-3 text-sm focus-ring resize-y no-print"
              />
              <p className="hidden print:block whitespace-pre-wrap break-words text-sm">{notes || "—"}</p>
            </div>
          </div>
        </section>

        {/* ③ 四项指标并排对比 + 口径折叠块 */}
        <section className="report-section">
          <h2 className="text-base font-bold text-slate-900 mb-3">指标并排对比</h2>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {diff.metrics.map((m) => (
              <div key={m.key} className="rounded-2xl border border-slate-100 shadow-soft p-4">
                <div className="text-xs text-slate-500">{m.label}</div>
                <div className="mt-1 flex items-baseline justify-between">
                  <span className={`text-xl font-bold tabular-nums ${m.baselineStatus ? STATUS_STYLE[m.baselineStatus].text : 'text-slate-500'}`}>
                    {fmtMetric(m.baseline, m.unit)}
                  </span>
                  <span className="text-slate-300 text-xs">→</span>
                  <span className={`text-xl font-bold tabular-nums text-right ${m.targetStatus ? STATUS_STYLE[m.targetStatus].text : 'text-slate-500'}`}>
                    {fmtMetric(m.target, m.unit)}
                  </span>
                </div>
                <div className="mt-1 text-xs">
                  {m.comparable ? (
                    m.delta === null ? (
                      <span className="text-slate-500">Δ —</span>
                    ) : (
                      <span className={`font-medium ${m.delta > 0 ? 'text-sky-600' : m.delta < 0 ? 'text-slate-500' : 'text-slate-500'}`}>
                        Δ {m.delta > 0 ? '↑' : m.delta < 0 ? '↓' : '—'} {fmtMetric(Math.abs(m.delta), m.unit)}
                      </span>
                    )
                  ) : (
                    <span className="text-slate-500">无数据/不可比</span>
                  )}
                </div>
                <div className="mt-1 flex items-center gap-2 text-xs">
                  <span className={m.baselineStatus ? STATUS_STYLE[m.baselineStatus].text : 'text-slate-500'}>
                    ● {m.baselineStatus ? HEALTH_STATUS_LABEL[m.baselineStatus] : '无数据'}
                  </span>
                  <span className="text-slate-300">→</span>
                  <span className={m.targetStatus ? STATUS_STYLE[m.targetStatus].text : 'text-slate-500'}>
                    ● {m.targetStatus ? HEALTH_STATUS_LABEL[m.targetStatus] : '无数据'}
                  </span>
                </div>
              </div>
            ))}
          </div>
          <div className="mt-3">
            <button
              type="button"
              onClick={() => setCalibersOpen((v) => !v)}
              className="text-xs font-medium text-indigo-600 hover:underline"
            >
              {calibersOpen ? '收起口径与边界 ▲' : '指标口径（折叠）▼'}
            </button>
            {calibersOpen && (
              <div className="mt-2 grid grid-cols-1 md:grid-cols-2 gap-3 rounded-2xl border border-slate-100 shadow-soft p-4">
                {diff.metrics.map((m) => (
                  <div key={m.key}>
                    <div className="text-xs font-semibold text-slate-600 mb-1">{m.label}</div>
                    <div className="text-xs leading-snug text-slate-500">{METRIC_CALIBER_NOTES[m.key].replace(/\*\*/g, '')}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* ④ 部门结构差异 */}
        <section className="report-section">
          <h2 className="text-base font-bold text-slate-900 mb-3">部门结构差异</h2>
          {diff.departmentDiffs.filter((d) => d.changeType !== 'unchanged').length === 0 ? (
            <p className="text-sm text-slate-500">无部门差异。</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-slate-500 uppercase tracking-wide border-b border-slate-200">
                  <th className="text-left py-2 font-medium">部门</th>
                  <th className="text-left py-2 font-medium">变化</th>
                  <th className="text-left py-2 font-medium">负责人</th>
                  <th className="text-right py-2 font-medium">编制</th>
                  <th className="text-right py-2 font-medium">实际</th>
                  <th className="text-right py-2 font-medium">缺口</th>
                  <th className="text-right py-2 font-medium">缺口成本<br />（万元/月）</th>
                </tr>
              </thead>
              <tbody>
                {diff.departmentDiffs
                  .filter((d) => d.changeType !== 'unchanged')
                  .map((d) => (
                    <tr
                      key={d.deptId}
                      onClick={() => onLocateDept(d.deptId)}
                      className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer"
                    >
                      <td className="py-2 text-slate-700">{d.name}</td>
                      <td className="py-2 text-slate-600">{CHANGE_LABEL[d.changeType]}</td>
                      <td className="py-2 text-slate-600">
                        {d.baseline?.leaderName ?? '—'} → {d.target?.leaderName ?? '—'}
                      </td>
                      <td className="py-2 text-right tabular-nums text-slate-700">
                        {fmt(d.baseline?.headcount ?? null)} → {fmt(d.target?.headcount ?? null)}
                        {d.delta.headcount !== null && (
                          <span className="block text-xs text-slate-500">
                            Δ {d.delta.headcount > 0 ? '+' : ''}
                            {d.delta.headcount}
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-right tabular-nums text-slate-700">
                        {d.baseline?.actual ?? 0} → {d.target?.actual ?? 0}
                        {d.delta.actual !== null && (
                          <span className="block text-xs text-slate-500">
                            Δ {d.delta.actual > 0 ? '+' : ''}
                            {d.delta.actual}
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-right tabular-nums text-slate-700">
                        {fmt(d.baseline?.gap ?? null)} → {fmt(d.target?.gap ?? null)}
                        {d.delta.gap === null ? (
                          <span className="block text-xs text-slate-500">无数据/不可比</span>
                        ) : (
                          <span className="block text-xs text-slate-500">
                            Δ {d.delta.gap > 0 ? '+' : ''}
                            {d.delta.gap}
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-right tabular-nums text-slate-700">
                        {fmt(d.baseline?.gapCost ?? null)} → {fmt(d.target?.gapCost ?? null)}
                        {d.delta.gapCost === null ? (
                          <span className="block text-xs text-slate-500">无数据/不可比</span>
                        ) : (
                          <span className="block text-xs text-slate-500">
                            Δ {d.delta.gapCost > 0 ? '+' : ''}
                            {d.delta.gapCost}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          )}
        </section>

        {/* ⑤ 人员调动清单 */}
        <section className="report-section">
          <h2 className="text-base font-bold text-slate-900 mb-3">人员调动清单</h2>
          {diff.personnelChanges.length === 0 ? (
            <p className="text-sm text-slate-500">无人员调动。</p>
          ) : (
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-slate-500 uppercase tracking-wide border-b border-slate-200">
                  <th className="text-left py-2 font-medium">类型</th>
                  <th className="text-left py-2 font-medium">姓名</th>
                  <th className="text-left py-2 font-medium">工号</th>
                  <th className="text-left py-2 font-medium">原部门/汇报</th>
                  <th className="text-left py-2 font-medium">新部门/汇报</th>
                  <th className="text-left py-2 font-medium">备注</th>
                </tr>
              </thead>
              <tbody>
                {diff.personnelChanges.map((p, i) => (
                  <tr
                    key={`${p.employeeId}-${p.type}-${i}`}
                    onClick={() => onLocateEmployee(p.employeeId)}
                    className="border-b border-slate-100 hover:bg-slate-50 cursor-pointer"
                  >
                    <td className="py-2 text-slate-600">{PERSON_LABEL[p.type]}</td>
                    <td className="py-2 text-slate-700">{p.name}</td>
                    <td className="py-2 text-slate-500">{p.employeeId}</td>
                    <td className="py-2 text-slate-600">
                      {p.type === 'moved-reporting' ? (p.fromLeaderName ?? '—')
                        : p.type === 'added' ? '—' : (p.fromDeptName ?? '未入架构')}
                    </td>
                    <td className="py-2 text-slate-600">
                      {p.type === 'moved-reporting' ? (p.toLeaderName ?? '—')
                        : p.type === 'removed' ? '—' : (p.toDeptName ?? '未入架构')}
                    </td>
                    <td className="py-2 text-slate-500 text-xs">
                      {p.isVirtual ? '兼岗' : ''}
                      {p.type === 'added' && !p.toDeptName ? '未入架构' : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        {/* ⑥ 缺口与成本汇总 */}
        <section className="report-section">
          <h2 className="text-base font-bold text-slate-900 mb-3">缺口与成本汇总</h2>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
            <div className="rounded-2xl border border-slate-100 shadow-soft p-4">
              <div className="text-xs text-slate-500">总编制</div>
              <div className="text-xl font-bold tabular-nums text-slate-800">
                {fmt(bT.totalHeadcount)} → {fmt(tT.totalHeadcount)}
              </div>
              <div className="text-xs text-slate-500">
                {diff.totals.headcountDelta === null ? '无数据/不可比' : diff.totals.headcountDelta > 0 ? `+${diff.totals.headcountDelta} 人` : `${diff.totals.headcountDelta} 人`}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-100 shadow-soft p-4">
              <div className="text-xs text-slate-500">总人数</div>
              <div className="text-xl font-bold tabular-nums text-slate-800">
                {bT.totalEmployees} → {tT.totalEmployees}
              </div>
              <div className="text-xs text-slate-500">
                {tT.totalEmployees - bT.totalEmployees > 0
                  ? `+${tT.totalEmployees - bT.totalEmployees} 人`
                  : `${tT.totalEmployees - bT.totalEmployees} 人`}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-100 shadow-soft p-4">
              <div className="text-xs text-slate-500">总缺口</div>
              <div className="text-xl font-bold tabular-nums text-slate-800">
                {fmt(bT.totalGap)} → {fmt(tT.totalGap)}
              </div>
              <div className="text-xs text-slate-500">
                {diff.totals.gapDelta === null ? '无数据/不可比' : diff.totals.gapDelta > 0 ? `+${diff.totals.gapDelta} 人` : `${diff.totals.gapDelta} 人`}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-100 shadow-soft p-4">
              <div className="text-xs text-slate-500">月人力成本</div>
              <div className="text-xl font-bold tabular-nums text-slate-800">
                {formatMonthlyCostSide(bT)} → {formatMonthlyCostSide(tT)}
              </div>
              <div className="text-xs text-slate-500">
                {diff.totals.costDelta === null
                  ? '无数据/不可比'
                  : `Δ ${diff.totals.costDelta > 0 ? '+' : ''}${fmtCost(diff.totals.costDelta)}`}
              </div>
            </div>
            <div className="rounded-2xl border border-slate-100 shadow-soft p-4">
              <div className="text-xs text-slate-500">缺口成本</div>
              <div className="text-xl font-bold tabular-nums text-slate-800">
                {formatGapCostSide(bT)} → {formatGapCostSide(tT)}
              </div>
              <div className="text-xs text-slate-500">
                {formatGapCostDelta(diff.totals.gapCostDelta)}
              </div>
            </div>
          </div>
        </section>

        {/* ⑥b 岗位缺口清单（v2.3 M4：编制缺口事实，与导出 Excel 同源；待补与超额分开） */}
        {gapRows.length > 0 && (
          <section className="report-section">
            <h2 className="text-base font-bold text-slate-900 mb-3">岗位缺口清单（编制缺口事实，非已批准招聘需求）</h2>
            <div className="flex flex-wrap items-center gap-4 text-xs mb-2">
              <span className="text-amber-600">待补 {gapSummary.pendingTotal} 人 · {gapSummary.pendingPositions} 个岗位</span>
              <span className="text-red-600">超额 {gapSummary.overflowTotal} 人 · {gapSummary.overflowPositions} 个岗位</span>
              <span className="text-slate-600">净额 {gapSummary.netTotal}（仅补充，不用超编抵消待补）</span>
              <span className="text-slate-600">
                已知缺口成本 {fmtCost(gapSummary.knownCostTotal)}
                {gapSummary.costPartial ? `（已知部分；${gapSummary.costMissingPositions} 个待补岗位无法估算）` : ''}
              </span>
              <span className="text-slate-500">冻结 {gapSummary.frozenPositions} · 未配置编制 {gapSummary.unconfiguredPositions}</span>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-slate-500 uppercase tracking-wide border-b border-slate-200">
                  <th className="text-left py-2 font-medium">岗位</th>
                  <th className="text-left py-2 font-medium">完整部门路径</th>
                  <th className="text-left py-2 font-medium">职级带宽</th>
                  <th className="text-left py-2 font-medium">岗位状态</th>
                  <th className="text-right py-2 font-medium">编制</th>
                  <th className="text-right py-2 font-medium">主岗占用</th>
                  <th className="text-right py-2 font-medium">兼岗</th>
                  <th className="text-right py-2 font-medium">待补</th>
                  <th className="text-right py-2 font-medium">超额</th>
                  <th className="text-right py-2 font-medium">缺口成本(万元/月)</th>
                </tr>
              </thead>
              <tbody>
                {gapRows.map((r) => (
                  <tr key={`${r.deptPath}-${r.position}`} className="border-b border-slate-100">
                    <td className="py-2 text-slate-700">{r.position}</td>
                    <td className="py-2 text-slate-500">{r.deptPath}</td>
                    <td className="py-2 text-slate-600 tabular-nums">{r.levelBand}</td>
                    <td className={`py-2 ${r.headcountStatusLabel === '已配置' ? 'text-slate-600' : 'text-amber-600'}`}>
                      {r.statusLabel}{r.headcountStatusLabel === '已配置' ? '' : ` · ${r.headcountStatusLabel}`}
                    </td>
                    <td className="py-2 text-right text-slate-600 tabular-nums">{r.headcount}</td>
                    <td className="py-2 text-right text-slate-700 tabular-nums">{r.primaryOccupied}</td>
                    <td className="py-2 text-right text-slate-500 tabular-nums">{r.secondaryRelations}</td>
                    <td className="py-2 text-right text-amber-600 tabular-nums">{r.pendingCount || '—'}</td>
                    <td className="py-2 text-right text-red-600 tabular-nums">{r.overflowCount || '—'}</td>
                    <td className="py-2 text-right text-slate-600 tabular-nums">
                      {r.gapCost === null
                        ? (r.pendingCount > 0 ? <span className="text-amber-600 text-xs">无法估算</span> : '—')
                        : fmt(r.gapCost)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-xs text-slate-500 mt-2 leading-snug">
              缺成本显示「无法估算」而非 0；冻结与未配置编制单独表达，不当作满编或零缺口。
              成本依据顺序：岗位职级带宽 → 在岗目标职级成本均值 → 在岗实际成本均值。
              本清单不含个人姓名、工号、个人薪酬、评分或复核依据。
            </p>
          </section>
        )}

        {/* ⑦ 口径与边界 */}
        <section className="report-section">
          <h2 className="text-base font-bold text-slate-900 mb-3">口径与边界</h2>
          <div className="rounded-2xl border border-slate-100 shadow-soft p-5 space-y-3">
            <p className="text-sm text-slate-700 leading-relaxed">
              差异 = <b>目标场景 − 基线场景</b>。建议动作由 HRBP 或业务负责人结合业务背景填写。
            </p>
            <p className="text-sm text-slate-700 leading-relaxed">
              总人数按架构内真人去重，缺口只统计有效编制覆盖范围。个人成本优先，缺失时按职级成本估算。
            </p>
            <p className="text-sm text-slate-700 leading-relaxed">
              管理幅度展示直管人数中位数，按管理类型分别判读。个人汇报以明确上级为先，无明确上级时向上查找正职负责人。
              汇报链长度取完整人员汇报链的 <b>P90</b>，单条过长的链也会提示关注。部门层级仅供参考。
              管理者比 = <b>内部正职负责人和有明确下属者的并集</b> ÷ 含管理者的全员人数。
            </p>
            <p className="text-sm text-slate-700 leading-relaxed">
              场景数据不一致（如一侧未配置编制）时，差异按 <b>无数据/不可比</b> 呈现，不把缺失当 0 计算。
            </p>
            <p className="text-sm text-slate-700 leading-relaxed">
              数据全程本地处理，差异为运行时派生，不新增持久化字段；导出图片与表格请在受控设备上妥善管理。
            </p>
          </div>
        </section>

        {/* ⑧ 页脚 */}
        <footer className="text-xs text-slate-500 text-center pt-4 border-t border-slate-100">
          由组织罗盘 OrgCompass v{APP_VERSION} 生成 · {projectName} · {baseline.name} vs {target.name} · {generatedAt}
        </footer>
      </div>
    </div>
  );
}
