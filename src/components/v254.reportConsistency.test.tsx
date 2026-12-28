// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import * as XLSX from 'xlsx';
import App from '../App';
import type { Department, Employee, Scenario } from '../types';
import { computeHealthReport, flattenDepartments } from '../utils/analytics';
import { findIndustryTemplate, loadIndustryTemplate } from '../utils/industryTemplates';
import { createProject, loadProject, persistProject } from '../utils/project';
import { computeScenarioDiff, computeScenarioTotals } from '../utils/scenarioDiff';
import { HealthPage } from './HealthDrawer';
import { buildDiffExcelBytes, ManagementReport } from './ManagementReport';
import { ScenarioDiffView } from './ScenarioDiffView';

const employee = (id: string, extra: Partial<Employee> = {}): Employee =>
  ({ id, employeeId: id, name: id, level: '', ...extra });
const dept = (id: string, employees: Employee[], extra: Partial<Department> = {}): Department =>
  ({ id, name: id, employees, expanded: true, level: 1, children: [], ...extra });
const scenario = (root: Department): Scenario => ({
  ...createProject('对照').scenarios[0], levelConfigs: [], departments: [root],
  allEmployeesFlat: flattenDepartments([root]).flatMap((d) => d.employees),
});
function nested(headcount: number) {
  const child = dept('子部门', [employee('Q', { positionId: '岗', cost: 5 })], {
    level: 2, parentId: '总部',
    positions: [{ id: '岗', name: '岗', departmentId: '子部门', status: 'active', headcount, createdAt: '', updatedAt: '' }],
  });
  return scenario(dept('总部', [employee('P', { cost: 2 })], { children: [child] }));
}
async function exportRows(base: Scenario, target: Scenario, sheet = '缺口与成本汇总') {
  const bytes = await buildDiffExcelBytes('对照', base, target, computeScenarioDiff(base, target), []);
  return XLSX.utils.sheet_to_json<Record<string, unknown>>(XLSX.read(bytes, { type: 'array' }).Sheets[sheet]);
}
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it('只给子岗位设置编制，场景总人数和部门人数均不减少，Excel 与健康度一致', async () => {
  const base = nested(0);
  const target = nested(1);
  for (const s of [base, target]) {
    expect(computeHealthReport(s.departments, []).totals.totalEmployees).toBe(2);
    expect(computeScenarioTotals(s)).toMatchObject({ totalEmployees: 2, totalCost: 7 });
  }
  expect(computeScenarioTotals(target).totalGap).toBe(0);
  const rows = await exportRows(base, target);
  expect(rows.find(r => r.项 === '总人数')).toMatchObject({ 基线: 2, 目标: 2, Δ: 0 });
  expect((await exportRows(base, target, '部门差异')).every(r => r.实际Δ === 0)).toBe(true);
});

it('未知成本保留已知小计，页面和真实 Excel 都不可比，显式 0 可比', async () => {
  const make = (cost?: number) => scenario(dept('部门', [employee('Z', { cost })]));
  const baseline = make(5);
  const target = make();
  expect(computeScenarioTotals(target)).toMatchObject({ totalCost: null, knownCost: 0, unknownEmployees: 1 });
  expect(computeScenarioDiff(target, baseline).totals.costDelta).toBeNull();
  const a = await exportRows(baseline, target);
  expect(a.find(r => r.项 === '月人力成本(万元/月)')).toMatchObject({
    基线: 5, 目标: '已知小计 0 万元/月（缺失 1 人）', Δ: '无数据/不可比',
  });
  const b = await exportRows(baseline, make(0));
  expect(b.find(r => r.项 === '月人力成本(万元/月)')).toMatchObject({ 基线: 5, 目标: 0, Δ: -5 });
  const props = { open: true, baseline, target, onClose: vi.fn(), onLocateDept: vi.fn(), onLocateEmployee: vi.fn() };
  const view = render(<ScenarioDiffView {...props} scenarios={[baseline, target]} onSelectBaseline={vi.fn()}
    onSelectTarget={vi.fn()} onExportReport={vi.fn()} />);
  const checkCost = () => {
    const box = screen.getByText('月人力成本').parentElement!;
    expect(box.textContent).toContain('已知小计 0 万元/月（缺失 1 人）');
    expect(box.textContent).toContain('无数据/不可比');
  };
  checkCost();
  view.unmount();
  render(<ManagementReport {...props} projectName="对照" onToast={vi.fn()} />);
  checkCost();
  expect(screen.getByText('月人力成本').closest('[data-print-report]')).toBeTruthy();
});

it('场景差异页点击管理幅度明细，显示两个场景各自的直管分布', () => {
  const make = (count: number) => scenario(dept('部门', [employee('A'),
    ...Array.from({ length: count }, (_, i) => employee(String(i))),
  ], { leaderId: 'A' }));
  const baseline = make(2);
  const target = make(3);
  render(<ScenarioDiffView open baseline={baseline} target={target} scenarios={[baseline, target]}
    onClose={vi.fn()} onLocateDept={vi.fn()} onLocateEmployee={vi.fn()} onSelectBaseline={vi.fn()}
    onSelectTarget={vi.fn()} onExportReport={vi.fn()} />);
  const card = screen.getByText('管理幅度').closest('div.rounded-2xl')!;
  fireEvent.click(within(card as HTMLElement).getByRole('button', { name: /口径与明细/ }));
  expect(card.textContent).toContain('中位数 2 人');
  expect(card.textContent).toContain('中位数 3 人');
});

it('真人去重、兼岗排除和职级成本兜底不受缺失记录影响', () => {
  const e = employee('K', { level: 'L1' });
  const target = scenario(dept('根', [e, employee('缺'), employee('兼', { isVirtual: true, cost: 9 })],
    { children: [dept('子', [e, employee('个人', { level: 'L1', cost: 2 })], { level: 2 })] }));
  target.levelConfigs = [{ code: 'L', number: '1', label: '一级', color: '#000000', cost: 4 }];
  expect(computeScenarioTotals(target)).toMatchObject({ totalEmployees: 3, totalCost: null, knownCost: 6, unknownEmployees: 1 });
  expect(computeHealthReport(target.departments, target.levelConfigs).costBreakdown).toMatchObject({ knownCost: 6, unknownEmployees: 1 });
});

it('汇报线按实际有效上级比较，负责人变化单列，异常引用不推断为调动', async () => {
  const make = (leaderId: string, reportsToEmployeeId: string) => scenario(dept('部门', [
    employee('A'), employee('B'), employee('C'), employee('X', { reportsToEmployeeId }),
  ], { leaderId, leaderName: leaderId }));
  const a = make('A', 'A');
  const b = make('A', 'B');
  const c = make('C', 'B');
  expect(await exportRows(a, b, '人员调动')).toEqual([
    expect.objectContaining({ 工号: 'X', 类型: '换汇报线', 原直接上级: 'A', 新直接上级: 'B' }),
  ]);
  expect((await exportRows(b, c, '人员调动')).some(r => r.工号 === 'X')).toBe(false);
  expect((await exportRows(b, c, '部门差异'))[0].变化类型).toBe('改负责人');
  expect(await exportRows(b, make('A', '不存在'), '人员调动')).toEqual([]);
});

it('真实工作台只修改父部门直属编制，合计支持撤销、重做、保存重开和清空', async () => {
  const storage = new Map<string, string>([['org-designer.onboarded', '1']]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const project = createProject('对照');
  const s = nested(5);
  Object.assign(project.scenarios[0], { departments: s.departments, allEmployeesFlat: s.allEmployeesFlat });
  persistProject(project);
  const open = async () => {
    const view = render(<App />);
    fireEvent.click(screen.getByTitle('组织健康度'));
    await screen.findByLabelText('总部直属编制');
    return view;
  };
  const input = () => screen.getByLabelText<HTMLInputElement>('总部直属编制');
  const check = (direct: string, total: number) => {
    expect(input().value).toBe(direct);
    expect(within(input().closest('td')!).getByText(String(total))).toBeTruthy();
  };
  const view = await open();
  check('', 5);
  vi.useFakeTimers();
  fireEvent.change(input(), { target: { value: '1' } });
  check('1', 6);
  fireEvent.click(screen.getByLabelText('撤销'));
  check('', 5);
  fireEvent.click(screen.getByLabelText('重做'));
  check('1', 6);
  act(() => { vi.advanceTimersByTime(900); });
  expect(loadProject()!.scenarios[0].departments[0].headcount).toBe(1);
  view.unmount();
  vi.useRealTimers();
  await open();
  check('1', 6);
  fireEvent.change(input(), { target: { value: '' } });
  check('', 5);
});

const health = (departments: Department[]) => render(<HealthPage open departments={departments} currentScenarioName="对照"
  onUpdateHeadcount={vi.fn()} onClose={vi.fn()} onFocusDept={vi.fn()} onClearFocus={vi.fn()}
  scenarios={[]} onOpenScenarioDiff={vi.fn()} onExportReport={vi.fn()} />);

it('超编按实际人数作分母，偏离与灯号同色，按 Esc 折叠并恢复按钮焦点', () => {
  health([dept('部门', Array.from({ length: 82 }, (_, i) => employee(String(i))), { headcount: 67 })]);
  const toggle = screen.getByRole('button', { name: '空岗率' });
  const row = within(toggle.closest('tr')!);
  expect(row.getByText('-22.4%')).toBeTruthy();
  expect(row.getByText('超编 15 人，占实际 82 人的 18.3%').className).toContain('text-amber-600');
  expect(row.getByText('关注')).toBeTruthy();
  expect(row.queryByText('区间内')).toBeNull();
  fireEvent.click(toggle);
  const detail = document.getElementById(toggle.getAttribute('aria-controls')!)!;
  expect(detail.hidden).toBe(false);
  fireEvent.keyDown(detail, { key: 'Escape' });
  expect(detail.hidden).toBe(true);
  expect(document.activeElement).toBe(toggle);
});

it('零售示例按类型解释触发关注的单点，不使用全员中位数判健康', () => {
  health(loadIndustryTemplate(findIndustryTemplate('retail')!).departments);
  const row = within(screen.getByRole('button', { name: '管理幅度' }).closest('tr')!);
  expect(row.getByText('知识型最宽 16 人').className).toContain('text-amber-600');
  expect(row.getByText('关注')).toBeTruthy();
  expect(row.queryByText('区间内')).toBeNull();
  expect(screen.getByRole('region', { name: '关键事实' }).textContent).toContain('纳入总评 6 项，其中暂不判定');
});

it('重新导入后，按唯一姓名或工号解析的上级变更在对比和管理层差异表保持一致', async () => {
  const { buildDepartmentTree, mapEmployeeRows, resolveReportsToEmployeeIds } = await import('../utils/excel');
  const make = (version: string, boss: string) => {
    const rows = [{ 姓名: '甲', 工号: 'A' }, { 姓名: '乙', 工号: 'B' },
      { 姓名: '丙', 工号: 'C', 直接上级: boss }, { 姓名: '丁', 工号: 'D', 直接上级工号: 'A' }];
    const people = resolveReportsToEmployeeIds(mapEmployeeRows(rows.map(row => ({ ...row, 一级部门: '总部', 三级部门: '合成部' })))
      .map(e => ({ ...e, id: version + e.employeeId })));
    const result = scenario(buildDepartmentTree(people, [])[0]);
    result.name = version + '极长名称' + 'LongScenarioName'.repeat(16);
    return result;
  };
  const baseline = make('旧', '甲');
  const target = make('新', '乙');
  render(<ScenarioDiffView open baseline={baseline} target={target} scenarios={[baseline, target]}
    onClose={vi.fn()} onLocateDept={vi.fn()} onLocateEmployee={vi.fn()} onSelectBaseline={vi.fn()}
    onSelectTarget={vi.fn()} onExportReport={vi.fn()} />);
  expect(screen.getByLabelText('基线场景').title).toBe(baseline.name);
  expect(screen.getByLabelText('目标场景').title).toBe(target.name);
  expect(screen.getByText('换汇报线')).toBeTruthy();
  expect(screen.queryByText('换部门')).toBeNull();
  expect(await exportRows(baseline, target, '人员调动')).toEqual([
    expect.objectContaining({ 工号: 'C', 类型: '换汇报线', 原直接上级: '甲', 新直接上级: '乙' }),
  ]);
});
