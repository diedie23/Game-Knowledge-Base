import React, { useEffect, useMemo, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { AlertTriangle, ArrowRight, CalendarClock, CheckCircle2, Clock3, Database, RefreshCw, ShieldCheck, Sparkles, Users } from 'lucide-react';
import { db } from '../db/db';
import { useStore } from '../store/useStore';
import type { Task } from '../types';
import { calculateStaffingAvailability, isStaffingAssignmentCompatible, normalizeModuleName } from '../services/moduleStaffingService';
import { buildTapdScheduleSuggestion } from '../services/tapdPlanningAssistant';
import { resourceStage } from '../services/uxStageView';
import { ModuleStaffingPanel } from './ModuleStaffingPanel';
import { DEFAULT_PROJECT_CALENDAR } from '../utils/dateUtils';

const STAGE_LABEL: Record<'interaction' | 'ui_design', string> = {
  interaction: '交互',
  ui_design: '视觉',
};

const ROLE_LABEL = {
  primary: '正负责人',
  secondary: '子负责人',
  backup: '备援负责人',
  base_pool: '基地支援',
} as const;

function formatDate(value?: Date): string {
  if (!value) return '暂无可用窗口';
  return `${value.getMonth() + 1}月${value.getDate()}日`;
}

function latestSyncAt(tasks: Task[]): number | undefined {
  return tasks.reduce<number | undefined>((latest, task) => {
    const value = task.syncedAt || (task.syncSource?.startsWith('tapd') ? task.updatedAt : undefined);
    return value && (!latest || value > latest) ? value : latest;
  }, undefined);
}

function syncLabel(timestamp?: number): string {
  if (!timestamp) return '尚无TAPD同步记录';
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 10) return '数据刚刚刷新';
  if (minutes < 60) return `${minutes}分钟前刷新`;
  return `${Math.floor(minutes / 60)}小时前刷新`;
}

export function PreScheduleDashboard() {
  const { selectedProjectId, openTapdModal, setCurrentView } = useStore();
  const tasks = useLiveQuery(
    () => selectedProjectId ? db.tasks.where('projectId').equals(selectedProjectId).toArray() : [],
    [selectedProjectId],
  ) || [];
  const project = useLiveQuery(() => selectedProjectId ? db.projects.get(selectedProjectId) : undefined, [selectedProjectId]);
  const resources = useLiveQuery(() => db.resources.toArray()) || [];
  const capacities = useLiveQuery(() => db.resourceCapacities.toArray()) || [];
  const assignments = useLiveQuery(
    () => selectedProjectId ? db.moduleStaffingAssignments.where('projectId').equals(selectedProjectId).toArray() : [],
    [selectedProjectId],
  ) || [];
  const calendarConfig = project?.calendarConfig || DEFAULT_PROJECT_CALENDAR;
  const resourceById = useMemo(() => new Map(resources.filter(resource => resource.id).map(resource => [resource.id!, resource])), [resources]);
  const capacityByResourceId = useMemo(() => new Map(capacities.map(capacity => [capacity.resourceId, capacity])), [capacities]);
  const modules = useMemo(() => {
    const values = new Map<string, string>();
    tasks.forEach(task => { if (task.module?.trim()) values.set(normalizeModuleName(task.module), task.module.trim()); });
    assignments.forEach(item => values.set(normalizeModuleName(item.moduleName), item.moduleName));
    return [...values.values()].sort((left, right) => left.localeCompare(right, 'zh-CN'));
  }, [tasks, assignments]);
  const [selectedModule, setSelectedModule] = useState('');
  const [stage, setStage] = useState<'interaction' | 'ui_design'>('interaction');
  const [personDays, setPersonDays] = useState(3);
  const [desiredEnd, setDesiredEnd] = useState('');
  const [showResult, setShowResult] = useState(false);

  useEffect(() => {
    if (!selectedModule && modules.length > 0) setSelectedModule(modules[0]);
    if (selectedModule && !modules.some(moduleName => normalizeModuleName(moduleName) === normalizeModuleName(selectedModule))) {
      setSelectedModule(modules[0] || '');
    }
  }, [modules, selectedModule]);

  const selectedAssignments = useMemo(() => assignments
    .filter(item => item.active)
    .filter(item => normalizeModuleName(item.moduleName) === normalizeModuleName(selectedModule))
    .filter(item => item.stage === stage), [assignments, selectedModule, stage]);

  const staffingRows = useMemo(() => selectedAssignments.map(assignment => {
    const resource = resourceById.get(assignment.resourceId);
    const availability = resource
      ? calculateStaffingAvailability(resource, tasks, capacityByResourceId.get(assignment.resourceId), assignment.allocationRatio, new Date(), calendarConfig)
      : undefined;
    return { assignment, resource, availability };
  }).filter(row => row.resource && isStaffingAssignmentCompatible(row.assignment, row.resource)), [selectedAssignments, resourceById, tasks, capacityByResourceId, calendarConfig]);

  const quickEstimate = useMemo(() => {
    if (!showResult || !selectedProjectId || !selectedModule) return undefined;
    const parentId = -900001;
    const taskId = -900002;
    const parent: Task = {
      id: parentId,
      projectId: selectedProjectId,
      title: `预排试算：${selectedModule}`,
      module: selectedModule,
      status: 'todo',
      priority: 'medium',
      progress: 0,
      dependencies: [],
      type: 'task',
      assigneeIds: [],
      tapdWorkitemTypeName: 'UIStory',
      endDate: desiredEnd ? new Date(`${desiredEnd}T00:00:00`) : undefined,
    } as Task;
    const source: Task = {
      id: taskId,
      projectId: selectedProjectId,
      parentId,
      title: stage === 'interaction' ? '【交互设计】新增需求试算' : '【视觉设计】新增需求试算',
      module: selectedModule,
      status: 'todo',
      priority: 'medium',
      progress: 0,
      dependencies: [],
      type: 'task',
      assigneeIds: [],
      estimatedHours: Math.max(0.5, personDays) * 8,
    } as Task;
    const suggestion = buildTapdScheduleSuggestion(
      source,
      ['unscheduled', 'unassigned'],
      [...tasks, parent, source],
      resources,
      new Date(),
      capacities,
      undefined,
      undefined,
      calendarConfig,
      assignments,
    );
    const missesDesiredEnd = desiredEnd ? suggestion.endDate.getTime() > new Date(`${desiredEnd}T23:59:59`).getTime() : false;
    return { suggestion, missesDesiredEnd };
  }, [showResult, selectedProjectId, selectedModule, stage, personDays, desiredEnd, tasks, resources, capacities, calendarConfig, assignments]);

  const syncAt = latestSyncAt(tasks);
  const configuredModules = new Set(assignments.filter(item => item.active).map(item => normalizeModuleName(item.moduleName))).size;
  const activeResources = resources.filter(resource => {
    const stageKey = resourceStage(resource);
    return resource.status !== 'departed'
      && resource.type !== 'cp'
      && (stageKey === 'interaction' || stageKey === 'ui_design');
  });
  const internalUxCount = activeResources.filter(resource => (resource.type || 'internal') === 'internal').length;
  const baseUxCount = activeResources.filter(resource => resource.type === 'base').length;
  const soonest = staffingRows.map(row => row.availability?.nextAvailableDate).filter((value): value is Date => Boolean(value)).sort((left, right) => left.getTime() - right.getTime())[0];

  return (
    <main className="flex-1 overflow-y-auto bg-[#0d111a] p-6 text-gray-300 custom-scrollbar">
      <div className="mx-auto max-w-[1500px] space-y-5">
        <section className="overflow-hidden rounded-2xl border border-cyan-500/25 bg-gray-900/65">
          <div className="flex flex-wrap items-start justify-between gap-4 border-b border-gray-800 px-6 py-5">
            <div>
              <div className="flex items-center gap-2"><Sparkles size={20} className="text-cyan-300" /><h1 className="text-xl font-semibold text-white">UX预排查询</h1><span className="rounded-full border border-emerald-500/25 bg-emerald-500/10 px-2 py-0.5 text-[10px] text-emerald-300">只读TAPD</span></div>
              <p className="mt-2 max-w-3xl text-sm text-gray-400">给模块PM查询固定UX阵容、人员空档和新增需求预计排期。这里生成的是预排建议，不会自动修改TAPD。</p>
            </div>
            <div className="flex items-center gap-2"><button onClick={() => setCurrentView('planning')} className="rounded-lg border border-gray-700 bg-gray-800 px-3 py-2 text-xs text-gray-300 hover:text-white">进入内部协同排期</button><button onClick={openTapdModal} className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3 py-2 text-xs text-cyan-200 hover:bg-cyan-500/20"><RefreshCw size={14} />读取TAPD数据</button></div>
          </div>
          <div className="grid gap-px bg-gray-800 sm:grid-cols-2 xl:grid-cols-4">
            <div className="bg-gray-900/90 px-5 py-4"><div className="flex items-center gap-1.5 text-xs text-gray-500"><Database size={13} />数据状态</div><div className="mt-2 text-lg font-medium text-white">{syncLabel(syncAt)}</div><div className="mt-1 text-[10px] text-gray-600">本地任务 {tasks.length} 项</div></div>
            <div className="bg-gray-900/90 px-5 py-4"><div className="flex items-center gap-1.5 text-xs text-gray-500"><ShieldCheck size={13} />已配置模块</div><div className="mt-2 text-lg font-medium text-cyan-200">{configuredModules} / {modules.length}</div><div className="mt-1 text-[10px] text-gray-600">固定阵容覆盖情况</div></div>
            <div className="bg-gray-900/90 px-5 py-4"><div className="flex items-center gap-1.5 text-xs text-gray-500"><Users size={13} />可用UX人员</div><div className="mt-2 text-lg font-medium text-white">{activeResources.length} 人</div><div className="mt-1 text-[10px] text-gray-600">正子 {internalUxCount} · 基地 {baseUxCount} · 不含CP</div></div>
            <div className="bg-gray-900/90 px-5 py-4"><div className="flex items-center gap-1.5 text-xs text-gray-500"><Clock3 size={13} />当前模块最早空档</div><div className="mt-2 text-lg font-medium text-emerald-300">{formatDate(soonest)}</div><div className="mt-1 text-[10px] text-gray-600">按模块投入与已有排期计算</div></div>
          </div>
        </section>

        <section className="grid gap-5 xl:grid-cols-[minmax(0,1.55fr)_minmax(340px,.75fr)]">
          <div className="rounded-2xl border border-gray-700/60 bg-gray-900/45 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3"><div><h2 className="flex items-center gap-2 text-base font-semibold text-white"><Users size={18} className="text-cyan-300" />模块阵容与人员空档</h2><p className="mt-1 text-xs text-gray-500">人员“有空”只是必要条件；固定模块归属和职责层级优先。</p></div><div className="flex items-center gap-2"><select aria-label="需求模块" value={selectedModule} onChange={event => { setSelectedModule(event.target.value); setShowResult(false); }} className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-xs text-gray-200 outline-none"><option value="">选择模块</option>{modules.map(moduleName => <option key={moduleName} value={moduleName}>{moduleName}</option>)}</select><select aria-label="UX类型" value={stage} onChange={event => { setStage(event.target.value as typeof stage); setShowResult(false); }} className="rounded-lg border border-gray-700 bg-gray-950 px-3 py-2 text-xs text-gray-200 outline-none"><option value="interaction">交互</option><option value="ui_design">视觉</option></select></div></div>
            {staffingRows.length === 0 ? <div className="mt-4 rounded-xl border border-dashed border-orange-500/30 bg-orange-500/[0.04] px-4 py-9 text-center"><AlertTriangle size={20} className="mx-auto text-orange-300"/><div className="mt-2 text-sm text-orange-200">当前模块尚未配置{STAGE_LABEL[stage]}固定阵容</div><div className="mt-1 text-xs text-gray-500">请在下方“模块固定阵容”中配置后再对外提供预排日期。</div></div> : <div className="mt-4 grid gap-3 md:grid-cols-2">{staffingRows.map(({ assignment, resource, availability }) => <article key={assignment.id} className="rounded-xl border border-gray-700/60 bg-gray-950/35 p-4"><div className="flex items-start justify-between gap-3"><div><div className="flex items-center gap-2 font-medium text-gray-100">{resource!.name}<span className={`rounded border px-1.5 py-0.5 text-[9px] ${resource!.type === 'base' ? 'border-amber-500/30 bg-amber-500/10 text-amber-200' : 'border-cyan-500/25 bg-cyan-500/10 text-cyan-200'}`}>{resource!.type === 'base' ? '基地' : '正子'}</span></div><div className="mt-1 text-[11px] text-gray-500">{resource!.role} · {assignment.role === 'primary' && stage === 'interaction' ? '固定负责人' : ROLE_LABEL[assignment.role]}</div></div><span className="rounded border border-cyan-500/25 bg-cyan-500/10 px-2 py-1 text-[10px] text-cyan-200">模块投入 {Math.round(assignment.allocationRatio * 100)}%</span></div><div className="mt-4 grid grid-cols-2 gap-2"><div className="rounded-lg bg-gray-900 px-3 py-2"><div className="text-[10px] text-gray-600">最早可接</div><div className={`mt-1 text-sm font-medium ${availability?.nextAvailableDate ? 'text-emerald-300' : 'text-red-300'}`}>{formatDate(availability?.nextAvailableDate)}</div></div><div className="rounded-lg bg-gray-900 px-3 py-2"><div className="text-[10px] text-gray-600">未来10工作日空余</div><div className="mt-1 text-sm font-medium text-white">{availability?.availableHoursNext10Days || 0}h</div></div></div>{assignment.role === 'primary' && assignment.reviewRatio > 0 && <div className="mt-2 text-[10px] text-violet-300">已预留 {Math.round(assignment.reviewRatio * 100)}% 协作评审比例</div>}</article>)}</div>}
          </div>

          <div className="rounded-2xl border border-indigo-500/25 bg-gray-900/55 p-5">
            <div><h2 className="flex items-center gap-2 text-base font-semibold text-white"><CalendarClock size={18} className="text-indigo-300" />新增需求快速试算</h2><p className="mt-1 text-xs text-gray-500">输入工作量和期望时间，计算固定阵容中的可排窗口。</p></div>
            <div className="mt-4 space-y-3"><label className="block text-xs text-gray-400">需求模块<select aria-label="需求模块" value={selectedModule} onChange={event => { setSelectedModule(event.target.value); setShowResult(false); }} className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none"><option value="">选择模块</option>{modules.map(moduleName => <option key={moduleName} value={moduleName}>{moduleName}</option>)}</select></label><label className="block text-xs text-gray-400">UX类型<select aria-label="UX类型" value={stage} onChange={event => { setStage(event.target.value as typeof stage); setShowResult(false); }} className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none"><option value="interaction">交互设计</option><option value="ui_design">视觉设计</option></select></label><label className="block text-xs text-gray-400">预计工作量：{personDays}人日<input type="range" min="0.5" max="20" step="0.5" value={personDays} onChange={event => { setPersonDays(Number(event.target.value)); setShowResult(false); }} className="mt-2 w-full"/></label><label className="block text-xs text-gray-400">期望完成日期（可选）<input type="date" value={desiredEnd} onChange={event => { setDesiredEnd(event.target.value); setShowResult(false); }} className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none"/></label><button disabled={!selectedModule || staffingRows.length === 0} onClick={() => setShowResult(true)} className="w-full rounded-lg bg-indigo-500 px-3 py-2.5 text-sm font-medium text-white hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-40">计算可排窗口</button></div>
            {quickEstimate && <div className={`mt-4 rounded-xl border p-4 ${quickEstimate.missesDesiredEnd ? 'border-orange-500/30 bg-orange-500/[0.06]' : 'border-emerald-500/25 bg-emerald-500/[0.05]'}`}><div className="flex items-start justify-between gap-3"><div><div className="flex items-center gap-1.5 text-sm font-medium text-white">{quickEstimate.missesDesiredEnd ? <AlertTriangle size={15} className="text-orange-300"/> : <CheckCircle2 size={15} className="text-emerald-300"/>}{quickEstimate.suggestion.resource?.name || '待人工指定'}</div><div className="mt-1 text-xs text-gray-400">{quickEstimate.suggestion.staffingLabel || '模块关系待确认'}</div></div><span className="rounded border border-gray-700 bg-gray-950/50 px-2 py-1 text-[10px] text-gray-300">可信度 {quickEstimate.suggestion.confidence}%</span></div><div className="mt-3 flex items-center gap-2 text-sm"><span className="text-emerald-300">{formatDate(quickEstimate.suggestion.startDate)}</span><ArrowRight size={13} className="text-gray-600"/><span className={quickEstimate.missesDesiredEnd ? 'text-orange-300' : 'text-emerald-300'}>{formatDate(quickEstimate.suggestion.endDate)}</span></div><div className="mt-2 text-[11px] leading-5 text-gray-400">{quickEstimate.suggestion.reasons.join('；')}</div>{quickEstimate.missesDesiredEnd && <div className="mt-2 text-[11px] text-orange-300">当前固定阵容无法在期望日期内完成，建议调整范围、启用备援/基地或协商截止日期。</div>}{quickEstimate.suggestion.alternatives?.length ? <div className="mt-3 border-t border-gray-700/60 pt-3 text-[10px] text-gray-500">备选：{quickEstimate.suggestion.alternatives.map(option => `${option.resource.name} ${formatDate(option.startDate)}—${formatDate(option.endDate)}`).join('；')}</div> : null}</div>}
          </div>
        </section>

        <ModuleStaffingPanel projectId={selectedProjectId || undefined} tasks={tasks} resources={resources} capacities={capacities} assignments={assignments} calendarConfig={calendarConfig} />

        <section className="rounded-2xl border border-gray-800 bg-gray-900/30 px-5 py-4"><div className="flex flex-wrap items-center justify-between gap-3"><div><div className="text-sm font-medium text-gray-200">内部项目管理仍保留原有五个工作分页</div><div className="mt-1 text-xs text-gray-600">协同排期、时间排期、执行看板、需求清单和资源负载不会被预排查询替代。</div></div><button onClick={() => setCurrentView('planning')} className="inline-flex items-center gap-1.5 text-xs text-cyan-300 hover:text-white">进入协同排期<ArrowRight size={13}/></button></div></section>
      </div>
    </main>
  );
}
