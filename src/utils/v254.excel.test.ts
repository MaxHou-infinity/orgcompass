import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import type { Department, LevelConfig, OrgTemplate } from '../types';
import {
  buildDepartmentTree, buildOrgExcelBytes, buildSampleEmployeeTemplateBytes, inheritPositionSetup,
  mapEmployeeRows, mapPositionRows, mergeOrgTemplates, parseEmployeeExcel, parseExcelFromBuffer,
  pruneTemplateOnlyEmptyDepts,
} from './excel';
import { deriveManagementLoads } from './management';
import { createProject, parseProject, serializeProject } from './project';
import { computeHealthReport } from './analytics';

function roster(rows: Record<string, unknown>[]) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), '员工信息');
  return parseEmployeeExcel(new File([XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })], '员工.xlsx'));
}

function reopen(departments: Department[]) {
  const project = createProject('导入验证');
  project.scenarios[0].departments = departments;
  return parseProject(serializeProject(project))!.scenarios[0].departments;
}

describe('组织归属以完整父路径和声明层级为准', () => {
  it.each([false, true])('同名部门的人员、岗位、编制和模板负责人均不受行序影响（倒序 %s）', async (reverse) => {
    const rows = [
      { 姓名: '甲', 工号: 'N', 一级部门: '华北', 二级部门: '销售组', 岗位: '销售' },
      { 姓名: '乙', 工号: 'S', 一级部门: '华南', 二级部门: '销售组', 岗位: '销售' },
    ];
    const { employees } = await roster(reverse ? rows.reverse() : rows);
    const positions = mapPositionRows([
      { 一级部门: '华南', 二级部门: '销售组', 岗位名称: '销售', 编制数: 3 },
      { 一级部门: '华北', 二级部门: '销售组', 岗位名称: '销售', 编制数: 2 },
    ]);
    const tree = buildDepartmentTree(employees, [], positions);
    const { departments } = mergeOrgTemplates(tree, [{ dept1: '华南', dept2: '销售组', leaderId: 'S' }]);
    for (const root of departments) {
      const south = root.name === '华南';
      expect(root.employees).toHaveLength(0);
      expect(root.children).toHaveLength(1);
      const group = root.children[0];
      expect(group.leaderId).toBe(south ? 'S' : undefined);
      expect(group.positions).toMatchObject([{ departmentId: group.id, headcount: south ? 3 : 2 }]);
      expect(group.employees).toMatchObject([{ employeeId: south ? 'S' : 'N', positionId: group.positions![0].id }]);
    }
  });

  it('同名部门分属 L2、断档 L3、连续 L3，继承和两张导出表保持声明层级', async () => {
    const rows = [
      { 姓名: '甲', 工号: 'A', 一级部门: '总/部', 二级部门: '产品组', 岗位: '产品' },
      { 姓名: '乙', 工号: 'B', 一级部门: '总/部', 三级部门: '产品组', 岗位: '产品' },
    ];
    const templates = [{ dept1: '总/部', dept2: '研发', dept3: '产品组', leaderId: 'C' }];
    const oldTree = buildDepartmentTree(mapEmployeeRows(rows), templates);
    const tree = buildDepartmentTree(mapEmployeeRows([...rows].reverse()), templates);
    for (const dept of oldTree[0].children) {
      if (dept.positions?.length) dept.positions[0].headcount = dept.level;
    }
    const inherited = inheritPositionSetup(tree, oldTree).departments;
    const children = inherited[0].children;
    expect(children).toHaveLength(3);
    expect(children.find((d) => d.name === '研发')?.children[0].leaderId).toBe('C');
    for (const d of children.filter((child) => child.name === '产品组')) {
      expect(d.positions?.[0].headcount).toBe(d.level);
      expect(d.leaderId).toBeUndefined();
    }

    const bytes = await buildOrgExcelBytes(inherited);
    const book = XLSX.read(bytes, { type: 'array' });
    const sheet = (name: string) => XLSX.utils.sheet_to_json<Record<string, string>>(book.Sheets[name], { defval: '' });
    for (const name of ['员工信息', '组织架构']) {
      expect(sheet(name)).toContainEqual(expect.objectContaining({ 一级部门: '总/部', 二级部门: '', 三级部门: '产品组' }));
      expect(sheet(name)).toContainEqual(expect.objectContaining({ 一级部门: '总/部', 二级部门: '产品组', 三级部门: '' }));
    }
    const reloaded = buildDepartmentTree(mapEmployeeRows(await parseExcelFromBuffer(bytes)), []);
    expect(reloaded[0].children.find((child) => child.level === 3)?.employees[0].employeeId).toBe('B');
  });

  it('已有同父同级重名节点时不猜测模板负责人归属', () => {
    const leaf = buildDepartmentTree([], [{ dept1: '总部' }])[0];
    const ambiguous = [leaf, { ...leaf, id: 'B' }];
    expect(() => mergeOrgTemplates(ambiguous, [{ dept1: '总部', leaderId: 'A' }])).toThrow(/无法唯一/);
    expect(() => inheritPositionSetup([leaf], ambiguous)).toThrow(/无法唯一/);
    const other = buildDepartmentTree([], [{ dept1: '另一大区' }]);
    expect(inheritPositionSetup(other, ambiguous).departments).toEqual(other);
  });

  it('岗位表按声明层级建岗，不能把 L3 空缺路径压到 L2', () => {
    const positions = mapPositionRows([
      { 一级部门: '总部', 二级部门: '产品组', 岗位名称: '产品', 编制数: 2 },
      { 一级部门: '总部', 三级部门: '产品组', 岗位名称: '产品', 编制数: 3 },
    ]);
    const tree = buildDepartmentTree([], [{ dept1: '总部', dept2: '产品组' }, { dept1: '总部', dept3: '产品组' }], positions);
    expect(tree[0].children).toHaveLength(2);
    for (const d of tree[0].children) expect(d.positions?.[0].headcount).toBe(d.level);
  });
});

describe('组织模板重传', () => {
  it('保留空岗、人工配置和 ID，收回没有配置且已移除的模板节点', () => {
    const templates: OrgTemplate[] = ['待建部', '已配编制', '已配负责人', '已配类型', '保留空部门', '旧空部门'].map(dept1 => ({ dept1 }));
    const next = templates.slice(0, -1);
    const tree = buildDepartmentTree([], templates, [{ deptPath: ['待建部'], name: '业务岗', headcount: 3 }]);
    tree.find(d => d.name === '已配编制')!.headcount = 2;
    tree.find(d => d.name === '已配负责人')!.leaderId = 'E1';
    tree.find(d => d.name === '已配类型')!.leaderType = 'vacant';
    const ids = tree.filter(d => d.name !== '旧空部门').map(d => d.id);
    let current = tree;
    for (const previous of [templates, next]) {
      const pruned = pruneTemplateOnlyEmptyDepts(current, previous, next);
      current = reopen(mergeOrgTemplates(pruned.departments, next).departments);
      expect(current.map(d => d.id)).toEqual(ids);
    }
    expect(current.find(d => d.name === '待建部')?.positions).toEqual(tree.find(d => d.name === '待建部')!.positions);
    expect(current.find(d => d.name === '已配编制')?.headcount).toBe(2);
    expect(current.find(d => d.name === '已配负责人')?.leaderId).toBe('E1');
    expect(current.find(d => d.name === '已配类型')?.leaderType).toBe('vacant');
    expect(pruneTemplateOnlyEmptyDepts(current, next, []).removedPaths).toEqual(['保留空部门']);
  });
});

describe('汇报关系和模板成本', () => {
  it.each([false, true])('重名上级进入待核对，工号优先且未命中不改按姓名猜（倒序 %s）', async (reverse) => {
    const bosses = [{ 姓名: '同名', 工号: 'MA' }, { 姓名: '同名', 工号: 'MB' }, { 姓名: '主管', 工号: '同名' }];
    const parsed = await roster([
      ...(reverse ? bosses.reverse() : bosses),
      { 姓名: '甲', 工号: 'A', 直接上级: '同名' },
      { 姓名: '乙', 工号: 'B', 直接上级: '同名', 直接上级工号: 'MB' },
      { 姓名: '丙', 工号: 'C', 直接上级: '主管', 直接上级工号: '不存在' },
    ].map(row => ({ ...row, 一级部门: '总部' })));
    expect(parsed.reportingIssues).toBe(2);
    const graph = deriveManagementLoads(reopen(buildDepartmentTree(parsed.employees, [{ dept1: '总部', leaderId: 'MA' }])));
    expect(graph.parentByKey.has('A')).toBe(false);
    expect(graph.parentByKey.get('B')).toBe('MB');
    expect(graph.parentByKey.has('C')).toBe(false);
    expect(graph.excluded).toMatchObject([{ employeeKey: 'A', reason: '重名无法匹配' }, { employeeKey: 'C', reason: '引用不存在' }]);
    expect(graph.coverage).toBeCloseTo(4 / 6);
  });

  it('重复工号不按姓名或行序选择上级', async () => {
    const parsed = await roster([
      { 姓名: '甲', 工号: 'M', 一级部门: '总部' },
      { 姓名: '乙', 工号: 'M', 一级部门: '总部' },
      { 姓名: '丙', 工号: 'A', 一级部门: '总部', 直接上级: '乙', 直接上级工号: 'M' },
    ]);
    expect(parsed.reportingIssues).toBe(1);
    const graph = deriveManagementLoads(buildDepartmentTree(parsed.employees, []));
    expect(graph.parentByKey.has('A')).toBe(false);
    expect(graph.excluded).toMatchObject([{ employeeKey: 'A', reason: '冲突汇报' }]);
  });

  it('原样导入三人示例无循环，个人成本与职级兜底均使用万元/月，不猜测换算旧列', async () => {
    const bytes = await buildSampleEmployeeTemplateBytes();
    const { employees } = await parseEmployeeExcel(new File([new Uint8Array(bytes)], '示例.xlsx'));
    const rows = await parseExcelFromBuffer(bytes);
    expect(rows[0]).toHaveProperty('个人成本（万元/月）');
    const tree = buildDepartmentTree(employees, []);
    const graph = deriveManagementLoads(tree);
    expect(graph.excluded).toEqual([]);
    expect(graph.coverage).toBe(1);
    expect(graph.parentByKey.size).toBe(2);
    expect(employees.map(e => e.cost)).toEqual([2.4, 1.8, 3.6]);
    expect(computeHealthReport(tree, []).totals.totalCost).toBe(7.8);
    const levels: LevelConfig[] = [{ code: 'L', number: '2.1', label: '样例', color: '#123456', cost: 1.8 }];
    delete employees[1].cost;
    expect(computeHealthReport(tree, levels).totals.totalCost).toBe(7.8);
    expect(mapEmployeeRows([{ 个人成本: 24000 }, { 个人成本: 0 }]).map(e => e.cost)).toEqual([24000, 0]);
  });
});
