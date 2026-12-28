import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ProjectFile,
  Employee,
  Department,
  Assessment,
  CompetencyModel,
  PositionAssignment,
  OrgTemplate,
  DEFAULT_COMPETENCY_MODEL,
} from '../types';
import {
  createProject,
  createScenario,
  cloneScenario,
  serializeProject,
  parseProject,
  loadProject,
  PROJECT_STORAGE_KEY,
  persistProject,
  projectLoadIssue,
  getCurrentScenario,
  // v2.3.1（F-12）：破坏性写入前的可恢复快照
  snapshotCurrentProject,
  readProjectBackup,
} from './project';
import { reconcilePlacementChange, seedLegacyAssignments } from './placement';
import { flattenPositions } from './positions';
import { getLevelConfigs, useLevelConfigs, updateLevelConfigs } from './levels';
import { useHistoryState, HistorySnapshot } from './history';

export type SaveState = 'saved' | 'saving' | 'unsaved' | 'failed';

function formatTime(iso: string | null): string | null {
  if (!iso) return null;
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  } catch {
    return null;
  }
}

/**
 * 工作区编排 Hook：把「项目文件 + 场景 + 实时快照 + 历史 + 自动保存 + 保存状态」
 * 收敛到一处，供 App 消费。纯逻辑（analytics/project/history）在单测中覆盖，本 Hook 为整合胶水。
 */
export function useOrgWorkspace() {
  const [cursor] = useState(() => ({ raw: null as string | null, conflict: false }));
  const [storageConflict, setStorageConflict] = useState(false);
  const [workspaceRevision, setWorkspaceRevision] = useState(0);
  const [project, setProjectState] = useState<ProjectFile>(() => {
    const loaded = loadProject(cursor) ?? createProject('组织架构项目');
    /*
     * v2.3.2：职级配置以**工作区文件**为准。
     * localStorage 里的职级键只是运行时缓存；刚导入过别人的 .orgproj、或手改过文件时，
     * 两者可能不一致 —— 这里在首屏渲染前对齐，避免先闪一帧错配色。
     * （放在 useState 初始化器里是为了「首次渲染就读到正确值」，effect 会晚一帧。）
     */
    if (loaded.levelConfigs) updateLevelConfigs(loaded.levelConfigs);
    return loaded;
  });
  const [loadIssue] = useState(projectLoadIssue);
  const projectRef = useRef(project);
  const levelConfigs = useLevelConfigs();
  const initialScenario = getCurrentScenario(project);

  const history = useHistoryState<HistorySnapshot>(
    {
      departments: initialScenario.departments,
      allEmployeesFlat: initialScenario.allEmployeesFlat,
      assessments: initialScenario.assessments ?? [],
      competencyModel: structuredClone(initialScenario.competencyModel ?? DEFAULT_COMPETENCY_MODEL),
      positionAssignments: initialScenario.positionAssignments ?? [],
    },
    50,
    // v2.3.1（Q-20）：人工复核确认是**合规留痕**，不能被一次 Ctrl+Z 无痕抹掉。
    // 撤销/重做落地前，把当前状态里存在、而目标快照里缺失的 not_competent 记录并回去；
    // 取消确认必须走显式「撤销确认」（带撤销人/时间/原因），保持 D04「原确认仍可查」。
    (restored, current) => {
      const byId = new Map(restored.positionAssignments.map((a) => [a.id, a]));
      let added = false;
      for (const a of current.positionAssignments) {
        if (a.status !== 'not_competent' || byId.has(a.id)) continue;
        byId.set(a.id, a);
        added = true;
      }
      return added ? { ...restored, positionAssignments: [...byId.values()] } : restored;
    },
  );
  const { state: live, getSnapshot, set: setSnapshot, replace: replaceSnapshot, undo, redo, canUndo, canRedo } = history;
  const { departments, allEmployeesFlat, assessments, competencyModel, positionAssignments } = live;
  const [zoom, setZoomState] = useState<number>(initialScenario.canvas.zoom ?? 100);
  const zoomRef = useRef(zoom);
  useEffect(() => {
    zoomRef.current = zoom;
  }, [zoom]);

  const [saveState, setSaveState] = useState<SaveState>('saved');
  const [lastSavedAt, setLastSavedAt] = useState<string | null>(() =>
    formatTime(initialScenario.updatedAt),
  );

  const dirtyTimer = useRef<number | null>(null);
  // 记住已经持久化的状态引用，避免挂载、切换、恢复后定时器再次改写项目。
  const saved = useRef({ live, zoom, levelConfigs });
  const cancelPending = useCallback(() => {
    if (dirtyTimer.current !== null) window.clearTimeout(dirtyTimer.current);
    dirtyTimer.current = null;
  }, []);

  const markConflict = useCallback(() => {
    cursor.conflict = true;
    cancelPending();
    setStorageConflict(true);
    setSaveState('failed');
  }, [cancelPending, cursor]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if ((event.key === PROJECT_STORAGE_KEY || event.key === null)
          && localStorage.getItem(PROJECT_STORAGE_KEY) !== cursor.raw) markConflict();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [cursor, markConflict]);

  // 同一事件内也读取历史栈的最新值。备份可以在冲突、配额不足时独立导出本页内容。
  const currentProject = useCallback((snapshot = getSnapshot()): ProjectFile => {
    const cur = projectRef.current;
    const levels = getLevelConfigs();
    const now = new Date().toISOString();
    return {
      ...cur,
      levelConfigs: levels,
      scenarios: cur.scenarios.map((scene) => scene.id === cur.currentScenarioId ? {
        ...scene, ...snapshot,
        positions: flattenPositions(snapshot.departments),
        levelConfigs: levels,
        canvas: { ...scene.canvas, zoom: zoomRef.current },
        updatedAt: now,
      } : scene.levelConfigs === levels ? scene : { ...scene, levelConfigs: levels }),
      meta: { ...cur.meta, updatedAt: now },
    };
  }, [getSnapshot]);

  // 项目级操作先持久化再切换画布，失败时保留原项目和仍可导出的编辑。
  const commit = useCallback((next: ProjectFile): boolean => {
    if (loadIssue || !persistProject(next, cursor)) {
      if (cursor.conflict) markConflict();
      else setSaveState('failed');
      return false;
    }
    cancelPending();
    projectRef.current = next;
    setProjectState(next);
    saved.current = { live: getSnapshot(), zoom: zoomRef.current, levelConfigs: getLevelConfigs() };
    setSaveState('saved');
    setLastSavedAt(formatTime(new Date().toISOString()));
    return true;
  }, [cancelPending, cursor, getSnapshot, loadIssue, markConflict]);

  const flushCurrent = useCallback(() => {
    cancelPending();
    const next = currentProject();
    return commit(next) ? next : null;
  }, [cancelPending, currentProject, commit]);

  useEffect(() => {
    if (cursor.conflict || loadIssue) return;
    if (live === saved.current.live && zoom === saved.current.zoom && levelConfigs === saved.current.levelConfigs) {
      setSaveState((state) => state === 'unsaved' ? 'saved' : state);
      return;
    }
    setSaveState('unsaved');
    dirtyTimer.current = window.setTimeout(() => {
      setSaveState('saving');
      flushCurrent();
    }, 800);
    return cancelPending;
  }, [live, zoom, levelConfigs, cancelPending, flushCurrent, cursor, loadIssue]);

  /**
   * v2.3.1（Q-09）：离开页面前把待写快照落盘。
   *
   * 旧实现只有 800ms debounce：编辑后 800ms 内关闭窗口/刷新/WebView 被系统回收 →
   * 最后一次编辑直接丢失（内存状态与磁盘不一致，且用户没有任何补救手段）。
   * 这里补 pagehide（覆盖刷新/关闭/前进后退）与 visibilitychange→hidden（覆盖切后台被杀）。
   */
  useEffect(() => {
    const flushPending = () => {
      if (dirtyTimer.current === null) return; // 无待写内容 → 不打扰
      flushCurrent();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushPending();
    };
    window.addEventListener('pagehide', flushPending);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flushPending);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [flushCurrent]);

  /** —— 快照更新器（历史感知） —— */

  const setDepartments = useCallback(
    (fn: (prev: Department[]) => Department[]) => {
      setSnapshot((prev) => {
        const departments = fn(prev.departments);
        // Preserve the *snapshot*, not just its tree, for refused/no-op moves.
        // Wrapping an unchanged tree would push empty history and destroy redo.
        if (departments === prev.departments) return prev;
        return reconcilePlacementChange(prev, { ...prev, departments }, new Date().toISOString());
      });
    },
    [setSnapshot],
  );

  const setAllEmployeesFlat = useCallback(
    (fn: (prev: Employee[]) => Employee[]) => {
      setSnapshot((prev) => reconcilePlacementChange(prev, { ...prev, allEmployeesFlat: fn(prev.allEmployeesFlat) }, new Date().toISOString()));
    },
    [setSnapshot],
  );

  /** v2.2.0：评估长表（原始事实）更新器（历史感知，支持 fn|value） */
  const setAssessments = useCallback(
    (next: Assessment[] | ((prev: Assessment[]) => Assessment[])) => {
      setSnapshot((prev) => ({
        ...prev,
        assessments: typeof next === 'function' ? next(prev.assessments) : next,
      }));
    },
    [setSnapshot],
  );

  /** v2.2.0：胜任度模型更新器（历史感知，支持 fn|value） */
  const setCompetencyModel = useCallback(
    (next: CompetencyModel | ((prev: CompetencyModel) => CompetencyModel)) => {
      setSnapshot((prev) => ({
        ...prev,
        competencyModel: typeof next === 'function' ? next(prev.competencyModel) : next,
      }));
    },
    [setSnapshot],
  );

  /** v2.2.0：人岗时态关系表更新器（历史感知，支持 fn|value） */
  const setPositionAssignments = useCallback(
    (next: PositionAssignment[] | ((prev: PositionAssignment[]) => PositionAssignment[])) => {
      setSnapshot((prev) => ({
        ...prev,
        positionAssignments: typeof next === 'function' ? next(prev.positionAssignments) : next,
      }));
    },
    [setSnapshot],
  );

  const setBoth = useCallback(
    (fn: (prev: HistorySnapshot) => HistorySnapshot) => {
      setSnapshot((prev) => reconcilePlacementChange(prev, fn(prev), new Date().toISOString()));
    },
    [setSnapshot],
  );

  const currentScenario = getCurrentScenario(project);

  const activate = useCallback((next: ProjectFile): boolean => {
    if (!commit(next)) return false;
    const scene = getCurrentScenario(next);
    const levels = next.levelConfigs ?? getLevelConfigs();
    const snapshot = {
      departments: scene.departments, allEmployeesFlat: scene.allEmployeesFlat,
      assessments: scene.assessments ?? [],
      competencyModel: structuredClone(scene.competencyModel ?? DEFAULT_COMPETENCY_MODEL),
      positionAssignments: scene.positionAssignments ?? [],
    };
    zoomRef.current = scene.canvas.zoom ?? 100;
    saved.current = { live: snapshot, zoom: zoomRef.current, levelConfigs: levels };
    replaceSnapshot(snapshot);
    setZoomState(zoomRef.current);
    if (levels !== getLevelConfigs()) updateLevelConfigs(levels);
    // 重新导入同一个项目，场景 ID 不变，也必须清掉页面上未提交的草稿。
    setWorkspaceRevision((revision) => revision + 1);
    return true;
  }, [commit, replaceSnapshot]);

  const switchScenario = useCallback((sceneId: string) => {
    const cur = currentProject();
    if (cur.currentScenarioId === sceneId || !cur.scenarios.some((s) => s.id === sceneId)) return;
    activate({ ...cur, currentScenarioId: sceneId });
  }, [activate, currentProject]);

  const createNewScenario = useCallback((name: string) => {
    const cur = currentProject();
    const created = createScenario(name, structuredClone(getCurrentScenario(cur)));
    return activate({ ...cur, currentScenarioId: created.id, scenarios: [...cur.scenarios, created] });
  }, [activate, currentProject]);

  const duplicateScenario = useCallback((sceneId: string, switchToCopy = false) => {
    const cur = currentProject();
    const target = cur.scenarios.find((scene) => scene.id === sceneId);
    if (!target) return;
    const copied = cloneScenario(target);
    const next = { ...cur, scenarios: [...cur.scenarios, copied] };
    const ok = switchToCopy ? activate({ ...next, currentScenarioId: copied.id }) : commit(next);
    if (ok) return copied.id;
  }, [activate, commit, currentProject]);

  const renameScenario = useCallback((sceneId: string, name: string) => {
    if (!name.trim()) return;
    const cur = currentProject();
    commit({ ...cur, scenarios: cur.scenarios.map((s) => s.id === sceneId
      ? { ...s, name: name.trim(), updatedAt: cur.meta.updatedAt } : s) });
  }, [commit, currentProject]);

  const deleteScenario = useCallback((sceneId: string): boolean => {
    const cur = currentProject();
    const remaining = cur.scenarios.filter((s) => s.id !== sceneId);
    if (!remaining.length || remaining.length === cur.scenarios.length) return false;
    const next = { ...cur, scenarios: remaining };
    return cur.currentScenarioId === sceneId
      ? activate({ ...next, currentScenarioId: remaining[0].id }) : commit(next);
  }, [activate, commit, currentProject]);

  const renameProject = useCallback((name: string) => {
    if (name.trim()) commit({ ...currentProject(), name: name.trim() });
  }, [commit, currentProject]);

  /** 全量导入只在空场景填充；已有事实时生成独立场景，保留原场景全部关联。 */
  const importWorkspace = useCallback((name: string, tree: Department[], employees: Employee[]): boolean => {
    const cur = currentProject();
    const old = getCurrentScenario(cur);
    const occupied = old.departments.length > 0 || old.allEmployeesFlat.length > 0
      || (old.assessments?.length ?? 0) > 0 || (old.positionAssignments?.length ?? 0) > 0;
    const now = new Date().toISOString();
    const created = createScenario(name, {
      departments: structuredClone(tree), allEmployeesFlat: structuredClone(employees),
      levelConfigs: structuredClone(getLevelConfigs()), canvas: { zoom: 100 },
      competencyModel: structuredClone(getSnapshot().competencyModel), assessments: [],
      positionAssignments: seedLegacyAssignments(employees, tree, [], now),
    }, now);
    if (!occupied) created.id = old.id;
    const next = { ...cur, levelConfigs: structuredClone(getLevelConfigs()), currentScenarioId: created.id,
      scenarios: occupied ? [...cur.scenarios, created] : cur.scenarios.map((s) => s.id === old.id ? created : s),
      meta: { ...cur.meta, updatedAt: now } };
    return activate(next);
  }, [activate, currentProject, getSnapshot]);

  const exportProjectJson = useCallback(() => serializeProject(currentProject()), [currentProject]);

  const protectCurrent = useCallback((reason: string): boolean => {
    const modified = saved.current.live !== getSnapshot() || saved.current.zoom !== zoomRef.current
      || saved.current.levelConfigs !== getLevelConfigs();
    if (cursor.conflict || loadIssue) return false;
    // storage 事件可能还在路上。旧页不能替另一窗口创建或轮换历史快照。
    if (localStorage.getItem(PROJECT_STORAGE_KEY) !== cursor.raw) {
      markConflict();
      return false;
    }
    if (modified && !commit(currentProject())) return false;
    if (cursor.raw === null) return true; // 从未保存过的空白工作区
    if (!snapshotCurrentProject(reason)) {
      setSaveState('failed');
      return false;
    }
    return true;
  }, [commit, currentProject, cursor, getSnapshot, loadIssue, markConflict]);

  const importProjectJson = useCallback((json: string): boolean => {
    const parsed = parseProject(json);
    return !!parsed && protectCurrent('导入 .orgproj') && activate(parsed);
  }, [activate, protectCurrent]);

  const restoreProjectBackup = useCallback((key: string): boolean => {
    const parsed = readProjectBackup(key);
    return !!parsed && protectCurrent('恢复历史快照') && activate(parsed);
  }, [activate, protectCurrent]);

  // 模板与合并后的部门树在同一次写入中生效。失败时也不向历史栈压入半次变更。
  const setOrgTemplates = useCallback((templates: OrgTemplate[], tree?: Department[]): boolean => {
    const prev = getSnapshot();
    const snapshot = tree ? reconcilePlacementChange(prev, { ...prev, departments: tree }, new Date().toISOString()) : prev;
    if (!commit({ ...currentProject(snapshot), orgTemplates: templates.length ? templates : undefined })) return false;
    if (snapshot !== prev) {
      saved.current.live = snapshot;
      setSnapshot(snapshot);
    }
    return true;
  }, [commit, currentProject, getSnapshot, setSnapshot]);

  const updateBusinessContext = useCallback((businessContext: NonNullable<ProjectFile['businessContext']>) =>
    commit({ ...currentProject(), businessContext }), [commit, currentProject]);

  const updateHealthThresholds = useCallback((healthThresholds: NonNullable<ProjectFile['healthThresholds']>) =>
    commit({ ...currentProject(), healthThresholds }), [commit, currentProject]);

  const resetWorkspace = useCallback((): boolean => {
    if (!protectCurrent('清空当前场景')) return false;
    const cur = currentProject();
    return activate({ ...cur, scenarios: cur.scenarios.map((scene) => scene.id === cur.currentScenarioId
      ? { ...scene, departments: [], positions: [], allEmployeesFlat: [], assessments: [],
          competencyModel: structuredClone(DEFAULT_COMPETENCY_MODEL), positionAssignments: [], canvas: { zoom: 100 } }
      : scene) });
  }, [activate, currentProject, protectCurrent]);

  return {
    project,
    loadIssue,
    workspaceRevision,
    storageConflict,
    importWorkspace,
    currentScenario,
    currentScenarioId: project.currentScenarioId,
    zoom,
    setZoom: setZoomState,
    departments,
    allEmployeesFlat,
    assessments,
    competencyModel,
    positionAssignments,
    levelConfigs,
    saveState,
    lastSavedAt,

    setDepartments,
    setAllEmployeesFlat,
    setAssessments,
    setCompetencyModel,
    setPositionAssignments,
    setBoth,

    undo,
    redo,
    canUndo,
    canRedo,

    switchScenario,
    createNewScenario,
    duplicateScenario,
    renameScenario,
    deleteScenario,
    renameProject,

    /** v2.3.2：工作区级组织架构模板（补充层数据源）读 / 写 */
    setOrgTemplates,
    updateHealthThresholds,
    updateBusinessContext,

    exportProjectJson,
    importProjectJson,
    restoreProjectBackup,
    resetWorkspace,
    flushCurrent,
  };
}
