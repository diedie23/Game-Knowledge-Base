import React, { useMemo, useState } from 'react';
import { AlertCircle, ArrowRight, CalendarClock, Check, ChevronLeft, ChevronRight, Copy, ExternalLink, GitBranch, LocateFixed, RefreshCw, Search, ShieldAlert, UserRoundX, X } from 'lucide-react';
import type { ModuleStaffingAssignment, ProjectCalendarConfig, Resource, Task } from '../types';
import type { ResourceCapacity } from '../types/scheduling';
import { assessTapdScheduleReadiness, buildBatchTapdScheduleSuggestions, buildDemandSchedulePlan, buildTapdPlanningItems, buildTapdPlanningSummary, buildTapdScheduleSuggestion, findDemandForTask, formatTapdAdjustmentChecklist, getTapdScheduleDecision, getTapdScheduleDecisionLabel, latestTapdSyncAt } from '../services/tapdPlanningAssistant';
import { applyScheduleChanges } from '../services/scheduleChangeService';
import { useStore } from '../store/useStore';
import { getPriorityLabel } from '../utils/priority';
import { auditTaskDataQuality, getScheduleGate } from '../services/dataQualityService';
import { buildTaskHierarchyIndex } from '../utils/taskHierarchy';
import type { ScheduleSnapshotRecommendation } from '../services/scheduleSnapshotService';
import { getTaskAssigneeIds, getTaskOwnerTokens, hasTaskAssignee } from '../utils/taskAssignee';
import { buildCanonicalResourceIdIndex, dedupeResourcesForDisplay } from '../utils/resourceDedup';
import { formatResourceShortName } from '../utils/resourceDisplay';

interface Props {
  tasks: Task[];
  resources: Resource[];
  capacities: ResourceCapacity[];
  moduleStaffingAssignments: ModuleStaffingAssignment[];
  calendarConfig?: ProjectCalendarConfig;
}

type QueueFilter = 'all' | 'ready' | 'review' | 'blocked' | 'capacity' | 'unassigned';
type FocusFilter = 'action' | 'all' | 'today' | 'urgent' | 'dueSoon' | 'capacity' | 'unassigned' | 'hasOwner';

const STAGE_LABEL = { interaction: '交互', ui_design: '视觉', implementation: '还原', motion: '动效' } as const;

const formatDate = (date?: Date) => date ? `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')}` : '未排期';

const LEVEL_STYLE = {
  critical: { label: '严重', card: 'border-red-500/30 bg-red-500/[0.07]', badge: 'border-red-500/30 bg-red-500/15 text-red-300' },
  high: { label: '高风险', card: 'border-orange-500/30 bg-orange-500/[0.06]', badge: 'border-orange-500/30 bg-orange-500/15 text-orange-300' },
  medium: { label: '关注', card: 'border-amber-500/20 bg-amber-500/[0.04]', badge: 'border-amber-500/25 bg-amber-500/10 text-amber-300' },
  low: { label: '提醒', card: 'border-yellow-500/20 bg-yellow-500/[0.03]', badge: 'border-yellow-500/25 bg-yellow-500/10 text-yellow-300' },
} as const;

const CONFIDENCE_STYLE = {
  high: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
  medium: 'border-amber-500/30 bg-amber-500/10 text-amber-300',
  low: 'border-red-500/30 bg-red-500/10 text-red-300',
} as const;

function syncFreshness(timestamp: number | null) {
  if (!timestamp) return { label: '尚无同步记录', tone: 'text-gray-400 bg-gray-800 border-gray-700' };
  const minutes = Math.max(0, Math.floor((Date.now() - timestamp) / 60_000));
  if (minutes < 10) return { label: '刚刚同步', tone: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/20' };
  if (minutes < 60) return { label: `${minutes} 分钟前同步`, tone: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/20' };
  const hours = Math.floor(minutes / 60);
  if (hours < 6) return { label: `${hours} 小时前同步`, tone: 'text-amber-300 bg-amber-500/10 border-amber-500/20' };
  return { label: `${hours} 小时前同步，建议刷新`, tone: 'text-red-300 bg-red-500/10 border-red-500/20' };
}

export function DashboardTapdPlanner({ tasks, resources, capacities, moduleStaffingAssignments, calendarConfig }: Props) {
  const { setCurrentView, setHighlightedTaskIds, openTapdModal, openTaskModal } = useStore();
  const [filter, setFilter] = useState<QueueFilter>('all');
  const [focusFilter, setFocusFilter] = useState<FocusFilter>('action');
  const [stageFilter, setStageFilter] = useState<'all' | keyof typeof STAGE_LABEL>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [showChecklist, setShowChecklist] = useState(false);
  const [copied, setCopied] = useState(false);
  const [applyingId, setApplyingId] = useState<number | null>(null);
  const [appliedMessage, setAppliedMessage] = useState('');
  const [applyError, setApplyError] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const today = useMemo(() => {
    const value = new Date();
    value.setHours(0, 0, 0, 0);
    return value;
  }, []);
  const dataAudit = useMemo(() => auditTaskDataQuality(tasks, resources, today), [tasks, resources, today]);
  const scheduleGate = useMemo(() => getScheduleGate(dataAudit), [dataAudit]);
  const criticalQualityByTask = useMemo(() => {
    const result = new Map<number, string[]>();
    dataAudit.issues.filter(issue => issue.severity === 'critical').forEach(issue => {
      (issue.taskIds || (issue.task?.id ? [issue.task.id] : [])).forEach(taskId => {
        result.set(taskId, [...(result.get(taskId) || []), `${issue.title}：${issue.detail}`]);
      });
    });
    return result;
  }, [dataAudit]);
  const hierarchy = useMemo(() => buildTaskHierarchyIndex(tasks), [tasks]);
  const allItems = useMemo(() => buildTapdPlanningItems(tasks, resources, today), [tasks, resources, today]);
  // The cockpit is a risk queue, not only an unscheduled queue. Scheduled tasks
  // with overdue, dependency or capacity risks must remain visible for follow-up.
  const planningItems = useMemo(() => allItems, [allItems]);
  const planningEntries = useMemo(() => planningItems.map(item => ({
    ...item,
    readiness: assessTapdScheduleReadiness(item.task, item.tags, resources),
  })), [planningItems, resources]);
  const allSuggestions = useMemo(
    () => buildBatchTapdScheduleSuggestions(planningEntries, tasks, resources, today, capacities, calendarConfig, moduleStaffingAssignments),
    [planningEntries, tasks, resources, today, capacities, calendarConfig, moduleStaffingAssignments],
  );
  const suggestionsGeneratedAt = useMemo(() => Date.now(), [planningEntries, tasks, resources, today, capacities]);
  const planningSummary = useMemo(
    () => buildTapdPlanningSummary(planningItems, allSuggestions, today),
    [planningItems, allSuggestions, today],
  );
  const filteredItems = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return planningEntries.filter(item => {
      const task = item.task;
      const deadline = task.endDate ? new Date(task.endDate) : undefined;
      const daysToDeadline = deadline ? Math.ceil((deadline.getTime() - today.getTime()) / 86_400_000) : undefined;
      const capacityRisk = item.tags.includes('overload')
        || item.tags.includes('overlap')
        || allSuggestions.get(task.id || 0)?.dailyCapacityStatus === 'tight'
        || allSuggestions.get(task.id || 0)?.dailyCapacityStatus === 'overloaded';
      const todayMustHandle = item.tags.includes('overdue')
        || item.tags.includes('blocked')
        || item.tags.includes('dependency')
        || capacityRisk
        || (daysToDeadline !== undefined && daysToDeadline <= 0)
        || (item.tags.includes('unassigned') && (daysToDeadline === undefined || daysToDeadline <= 7));
      const urgent = task.priority === 'high' || item.tags.includes('overdue') || item.tags.includes('blocked') || (daysToDeadline !== undefined && daysToDeadline <= 3);
      const dueSoon = daysToDeadline !== undefined && daysToDeadline >= 0 && daysToDeadline <= 7;
      if (stageFilter !== 'all' && item.readiness.stage !== stageFilter) return false;
      if (filter === 'ready' && !item.readiness.ready) return false;
      if (filter === 'review' && item.readiness.ready) return false;
      if (filter === 'blocked' && !item.tags.includes('blocked') && !item.tags.includes('dependency')) return false;
      if (filter === 'capacity' && !capacityRisk) return false;
      if (filter === 'unassigned' && !item.tags.includes('unassigned')) return false;
      if (focusFilter === 'today' && !todayMustHandle) return false;
      if (focusFilter === 'urgent' && !urgent) return false;
      if (focusFilter === 'dueSoon' && !dueSoon) return false;
      if (focusFilter === 'capacity' && !capacityRisk) return false;
      if (focusFilter === 'unassigned' && hasTaskAssignee(task)) return false;
      if (focusFilter === 'hasOwner' && !hasTaskAssignee(task)) return false;
      if (focusFilter === 'action' && !todayMustHandle && !dueSoon && !item.tags.includes('unscheduled')) return false;
      if (!query) return true;
      const searchable = [task.title, task.tapdId, task.tapdOwner, task.module, task.tapdWorkitemTypeName]
        .filter(Boolean).join(' ').toLowerCase();
      return searchable.includes(query);
    });
  }, [planningEntries, filter, focusFilter, stageFilter, searchQuery, today, allSuggestions]);
  const pageCount = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  React.useEffect(() => setPage(current => Math.min(current, pageCount)), [pageCount]);
  React.useEffect(() => setPage(1), [filter, focusFilter, stageFilter, searchQuery, pageSize]);
  const visibleEntries = useMemo(
    () => filteredItems.slice((page - 1) * pageSize, page * pageSize),
    [filteredItems, page, pageSize],
  );
  const suggestionById = allSuggestions;
  const items = useMemo(
    () => visibleEntries.map(item => ({ ...item, suggestion: item.task.id ? suggestionById.get(item.task.id) : undefined })).filter(item => item.suggestion),
    [visibleEntries, suggestionById],
  ) as Array<typeof visibleEntries[number] & { suggestion: NonNullable<ReturnType<typeof buildTapdScheduleSuggestion>> }>;
  const latestSyncAt = useMemo(() => latestTapdSyncAt(tasks), [tasks]);
  const freshness = syncFreshness(latestSyncAt);
  const counts = useMemo(() => ({
    ready: planningEntries.filter(item => item.readiness.ready).length,
    review: planningEntries.filter(item => !item.readiness.ready).length,
    blocked: planningEntries.filter(item => item.tags.includes('blocked') || item.tags.includes('dependency')).length,
    unassigned: planningEntries.filter(item => item.tags.includes('unassigned')).length,
  }), [planningEntries]);
  const resourceById = useMemo(() => {
    const visibleResources = dedupeResourcesForDisplay(resources);
    const canonicalResourceIdById = buildCanonicalResourceIdIndex(resources);
    const visibleById = new Map(visibleResources.filter(resource => resource.id).map(resource => [resource.id!, resource]));
    const result = new Map<number, Resource>();
    resources.forEach(resource => {
      if (!resource.id) return;
      result.set(resource.id, visibleById.get(canonicalResourceIdById.get(resource.id) || resource.id) || resource);
    });
    return result;
  }, [resources]);

  const locateInGantt = (task: Task) => {
    if (task.id) setHighlightedTaskIds([task.id]);
    setCurrentView('gantt');
  };
  const enterRiskGantt = () => {
    setHighlightedTaskIds(items.map(item => item.task.id).filter((id): id is number => !!id));
    setCurrentView('gantt');
  };
  const selectedItems = useMemo(() => planningEntries
    .filter(item => item.task.id && selectedIds.has(item.task.id))
    .map(item => ({ ...item, suggestion: item.task.id ? suggestionById.get(item.task.id) : undefined }))
    .filter((item): item is typeof item & { suggestion: NonNullable<typeof item.suggestion> } => !!item.suggestion),
  [planningEntries, selectedIds, suggestionById]);
  const applicableSelectedItems = useMemo(() => selectedItems.filter(item => !item.suggestion.requiresReview && !criticalQualityByTask.has(item.task.id!)), [selectedItems, criticalQualityByTask]);
  const selectedDemandPlan = useMemo(() => {
    const anchor = selectedItems[0];
    if (!anchor || selectedItems.length < 2) return null;
    const demand = findDemandForTask(anchor.task, tasks, hierarchy);
    return buildDemandSchedulePlan(demand, planningItems, tasks, resources, today, capacities, calendarConfig, moduleStaffingAssignments);
  }, [selectedItems, planningItems, tasks, resources, today, capacities, hierarchy, calendarConfig, moduleStaffingAssignments]);
  const scenarioImpact = useMemo(() => {
    if (!selectedItems.length) return null;
    const proposedStarts = applicableSelectedItems.map(item => item.suggestion.startDate.getTime());
    const proposedEnds = applicableSelectedItems.map(item => item.suggestion.endDate.getTime());
    return {
      currentMissingSchedule: selectedItems.filter(item => !item.task.startDate || !item.task.endDate).length,
      currentUnassigned: selectedItems.filter(item => !hasTaskAssignee(item.task)).length,
      currentPeakUtilization: Math.max(0, ...selectedItems.map(item => item.suggestion.currentPeakUtilization)),
      applicable: applicableSelectedItems.length,
      review: selectedItems.length - applicableSelectedItems.length,
      proposedPeakUtilization: Math.max(0, ...applicableSelectedItems.map(item => item.suggestion.peakUtilization)),
      deadlineLate: selectedItems.filter(item => item.suggestion.parentDeadlineStatus === 'late').length,
      assigneeChanged: applicableSelectedItems.filter(item => item.suggestion.assigneeChanged).length,
      rangeStart: proposedStarts.length ? new Date(Math.min(...proposedStarts)) : undefined,
      rangeEnd: proposedEnds.length ? new Date(Math.max(...proposedEnds)) : undefined,
    };
  }, [selectedItems, applicableSelectedItems]);
  const checklist = useMemo(() => formatTapdAdjustmentChecklist(selectedItems, resources), [selectedItems, resources]);
  const toggleSelection = (taskId?: number) => {
    if (!taskId) return;
    setSelectedIds(current => {
      const next = new Set(current);
      if (next.has(taskId)) next.delete(taskId); else next.add(taskId);
      return next;
    });
  };
  const selectVisible = () => setSelectedIds(current => new Set([...current, ...items.filter(item => !item.suggestion.requiresReview && !criticalQualityByTask.has(item.task.id!)).map(item => item.task.id).filter((id): id is number => !!id)]));
  const selectSameDemand = (task: Task) => {
    const demand = findDemandForTask(task, tasks, hierarchy);
    const sameDemandIds = planningEntries.filter(item => findDemandForTask(item.task, tasks, hierarchy).id === demand.id).map(item => item.task.id).filter((id): id is number => !!id);
    setSelectedIds(current => new Set([...current, ...sameDemandIds]));
  };
  const copyChecklist = async () => {
    await navigator.clipboard.writeText(checklist);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };
  const applySuggestedDates = async (item: typeof items[number]) => {
    if (!item.task.id || !item.suggestion || item.suggestion.requiresReview || criticalQualityByTask.has(item.task.id)) return;
    setApplyingId(item.task.id);
    setApplyError(false);
    try {
      const change = {
        taskId: item.task.id,
        startDate: item.suggestion.startDate,
        endDate: item.suggestion.endDate,
        assigneeIds: item.suggestion.resource?.id ? [item.suggestion.resource.id] : item.task.assigneeIds,
      };
      const recommendation: ScheduleSnapshotRecommendation = {
        taskId: item.task.id,
        resourceId: item.suggestion.resource?.id,
        startDate: item.suggestion.startDate,
        endDate: item.suggestion.endDate,
        decision: item.suggestion.decision,
        reasons: item.suggestion.reasons,
      };
      const result = await applyScheduleChanges({
        source: 'tapd-planner',
        tasks,
        resources,
        capacities,
        calendarConfig,
        changes: [change],
        recommendations: [recommendation],
        reason: `应用排期建议：${item.task.title}`,
        description: '记录排期助手生成的建议、容量快照及实际保存结果；不会自动回写 TAPD。',
        projectId: item.task.projectId,
        generatedAt: suggestionsGeneratedAt,
      });
      if (!result.applied) throw new Error(result.message);
      setAppliedMessage(`已将「${item.task.title}」的建议人员与日期保存到本地排期；已记录排期方案快照，不会自动回写 TAPD。`);
    } catch (error) {
      setApplyError(true);
      setAppliedMessage(`应用建议失败：${error instanceof Error ? error.message : '请稍后重试'}`);
    } finally {
      setApplyingId(null);
    }
  };
  const applySelectedDates = async () => {
    if (applicableSelectedItems.length === 0) return;
    setApplyingId(-1);
    setApplyError(false);
    const changes = applicableSelectedItems
      .filter(item => item.task.id && item.suggestion)
      .map(item => ({
        taskId: item.task.id!,
        startDate: item.suggestion.startDate,
        endDate: item.suggestion.endDate,
        assigneeIds: item.suggestion.resource?.id ? [item.suggestion.resource.id] : item.task.assigneeIds,
      }));
    const recommendations: ScheduleSnapshotRecommendation[] = applicableSelectedItems
      .filter(item => item.task.id && item.suggestion)
      .map(item => ({
        taskId: item.task.id!,
        resourceId: item.suggestion.resource?.id,
        startDate: item.suggestion.startDate,
        endDate: item.suggestion.endDate,
        decision: item.suggestion.decision,
        reasons: item.suggestion.reasons,
      }));
    try {
      const result = await applyScheduleChanges({
        source: 'tapd-planner',
        tasks,
        resources,
        capacities,
        calendarConfig,
        changes,
        recommendations,
        reason: `批量应用排期建议：${changes.length} 项`,
        description: '记录批量排期建议、成员与容量快照，以及应用后的实际任务结果。',
        projectId: changes.length ? tasks.find(task => task.id === changes[0].taskId)?.projectId : undefined,
        generatedAt: suggestionsGeneratedAt,
      });
      setApplyError(!result.applied);
      setAppliedMessage(result.applied
        ? `已将 ${changes.length} 项建议人员与日期保存到本地排期；不会自动回写 TAPD。`
        : `批量应用失败：${result.message}`);
    } catch (error) {
      setApplyError(true);
      setAppliedMessage(`批量应用失败：${error instanceof Error ? error.message : '请稍后重试'}`);
    } finally {
      setSelectedIds(new Set());
      setApplyingId(null);
    }
  };

  return (
    <section className="rounded-2xl border border-indigo-500/20 bg-gradient-to-br from-indigo-500/[0.08] via-gray-900/60 to-gray-900/80 p-5 shadow-lg">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <ShieldAlert size={19} className="text-indigo-300" />
            <h2 className="text-base font-bold text-white">排期决策工作台</h2>
            <span className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${freshness.tone}`}>{freshness.label}</span>
          </div>
          <p className="mt-1 text-xs text-gray-400">读取 TAPD 任务，在本地按工时、个人有效日产能、WIP、依赖和截止日生成预排建议；结果仅保存到本地，供您手动调整 TAPD。</p>
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[10px]">
            <span className={`rounded border px-2 py-1 ${scheduleGate.allowed ? 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300' : 'border-red-500/25 bg-red-500/10 text-red-300'}`}>
              {scheduleGate.allowed ? (dataAudit.warningCount > 0 ? '数据可排期，存在提醒' : '数据质量通过') : '存在关键问题，按任务阻断'}
            </span>
            <span className="rounded border border-gray-700 bg-gray-900/50 px-2 py-1 text-gray-400">质量分 {dataAudit.score}</span>
            <span className="rounded border border-gray-700 bg-gray-900/50 px-2 py-1 text-gray-400">关键 {dataAudit.criticalCount} · 提醒 {dataAudit.warningCount}</span>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={enterRiskGantt} className="inline-flex items-center gap-1.5 rounded-lg border border-gray-700 bg-gray-800/70 px-3 py-2 text-xs text-gray-300 hover:border-indigo-500/40 hover:text-white">
            <CalendarClock size={14} />进入甘特预排
          </button>
          <button onClick={openTapdModal} className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-500/30 bg-indigo-500/15 px-3 py-2 text-xs font-medium text-indigo-200 hover:bg-indigo-500/25 hover:text-white">
            <RefreshCw size={14} />TAPD 数据读取
          </button>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[
          { focus: 'today' as const, label: '今日必须处理', value: planningSummary.todayMustHandle, icon: ShieldAlert, color: 'text-red-300' },
          { focus: 'dueSoon' as const, label: '未来7天到期', value: planningSummary.dueNext7Days, icon: CalendarClock, color: 'text-orange-300' },
          { focus: 'capacity' as const, label: '未来7天容量风险', value: planningSummary.capacityRisk, icon: AlertCircle, color: 'text-amber-300' },
          { focus: 'all' as const, label: '待处理风险', value: planningSummary.total, icon: GitBranch, color: 'text-indigo-300' },
          { focus: 'unassigned' as const, label: '未分配处理人', value: planningSummary.unassigned, icon: UserRoundX, color: 'text-sky-300' },
        ].map(summary => <button key={summary.label} onClick={() => setFocusFilter(focusFilter === summary.focus ? 'action' : summary.focus)} className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors ${focusFilter === summary.focus ? 'border-indigo-500/50 bg-indigo-500/15' : 'border-gray-700/60 bg-gray-950/30 hover:border-gray-600'}`}><summary.icon size={14} className={summary.color} /><span className="text-lg font-bold text-white">{summary.value}</span><span className="text-[11px] text-gray-500">{summary.label}</span></button>)}
      </div>

      <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[
          { filter: 'ready' as const, label: '可直接排期', value: counts.ready, icon: Check, color: 'text-emerald-300' },
          { filter: 'review' as const, label: '需要人工确认', value: counts.review, icon: AlertCircle, color: 'text-orange-300' },
          { filter: 'blocked' as const, label: '有卡点/依赖', value: counts.blocked, icon: ShieldAlert, color: 'text-amber-300' },
          { filter: 'capacity' as const, label: '容量需调整', value: planningSummary.capacityRisk, icon: CalendarClock, color: 'text-yellow-300' },
          { filter: 'unassigned' as const, label: '未匹配人员', value: counts.unassigned, icon: UserRoundX, color: 'text-sky-300' },
        ].map(summary => <button key={summary.label} onClick={() => setFilter(filter === summary.filter ? 'all' : summary.filter)} className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors ${filter === summary.filter ? 'border-indigo-500/50 bg-indigo-500/15' : 'border-gray-700/60 bg-gray-950/30 hover:border-gray-600'}`}><summary.icon size={14} className={summary.color} /><span className="text-lg font-bold text-white">{summary.value}</span><span className="text-[11px] text-gray-500">{summary.label}</span></button>)}
      </div>

      {appliedMessage && <div className={`mt-3 flex items-center justify-between gap-3 rounded-lg border px-3 py-2 text-xs ${applyError ? 'border-red-500/20 bg-red-500/[0.07] text-red-300' : 'border-emerald-500/20 bg-emerald-500/[0.07] text-emerald-300'}`}><span>{appliedMessage}</span><button onClick={() => setAppliedMessage('')} className="shrink-0 text-gray-400 hover:text-white">关闭</button></div>}

      {dataAudit.criticalCount > 0 && <div className="mt-3 flex items-center justify-between gap-3 rounded-lg border border-red-500/25 bg-red-500/[0.07] px-3 py-2 text-xs text-red-200"><span><strong>{dataAudit.criticalCount} 项关键数据异常</strong>，相关任务已禁止直接应用排期，需先修复重复记录、父子关系或日期错误。</span><button onClick={openTapdModal} className="shrink-0 font-medium text-sky-300 hover:text-white">前往核查</button></div>}

      {selectedDemandPlan && (
        <div className="mt-4 rounded-xl border border-cyan-500/25 bg-cyan-500/[0.04] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div><span className="text-xs font-medium text-cyan-200">整体排期方案</span><span className="ml-2 text-[10px] text-gray-500">以「{selectedDemandPlan.demand.title}」为一组，按前置依赖和每日空余安排</span></div>
            <span className="text-[10px] text-gray-400">{formatDate(selectedDemandPlan.startDate)}–{formatDate(selectedDemandPlan.endDate)}</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-2 text-[10px]">
            <span className="rounded border border-cyan-500/20 bg-cyan-500/10 px-2 py-1 text-cyan-200">子需求 {selectedDemandPlan.orderedItems.length} 项</span>
            <span className={`rounded border px-2 py-1 ${selectedDemandPlan.blockedByCapacity > 0 ? 'border-red-500/25 bg-red-500/10 text-red-300' : 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300'}`}>{selectedDemandPlan.blockedByCapacity > 0 ? `${selectedDemandPlan.blockedByCapacity} 项当日无足够空余` : '每日空余满足'}</span>
            <span className={`rounded border px-2 py-1 ${selectedDemandPlan.unresolvedDependencies.length > 0 ? 'border-orange-500/25 bg-orange-500/10 text-orange-300' : 'border-emerald-500/20 bg-emerald-500/10 text-emerald-300'}`}>{selectedDemandPlan.unresolvedDependencies.length > 0 ? `${selectedDemandPlan.unresolvedDependencies.length} 项前置未确认` : '前置依赖已满足'}</span>
          </div>
          {selectedDemandPlan.unresolvedDependencies.length > 0 && <p className="mt-2 text-[10px] text-orange-300">前置任务：{selectedDemandPlan.unresolvedDependencies.slice(0, 3).map(item => `${item.task.title} ← ${item.dependencyTitle || `#${item.dependencyId}`}`).join('；')}</p>}
        </div>
      )}

      {scenarioImpact && (
        <div className="mt-4 overflow-hidden rounded-xl border border-indigo-500/25 bg-gray-950/30">
          <div className="flex items-center justify-between gap-3 border-b border-gray-800 px-4 py-2.5">
            <div><span className="text-xs font-medium text-white">当前数据 vs 推荐方案</span><span className="ml-2 text-[10px] text-gray-500">已选择 {selectedItems.length} 项</span></div>
            <span className="text-[10px] text-gray-500">推荐区间 {formatDate(scenarioImpact.rangeStart)}–{formatDate(scenarioImpact.rangeEnd)}</span>
          </div>
          <div className="grid grid-cols-2 divide-x divide-gray-800">
            <div className="p-3">
              <div className="mb-2 text-[10px] font-medium text-gray-500">当前数据</div>
              <div className="grid grid-cols-3 gap-2 text-center">
                <div className="rounded-lg bg-gray-900/70 px-2 py-2"><div className="text-base font-semibold text-orange-300">{scenarioImpact.currentMissingSchedule}</div><div className="text-[10px] text-gray-500">缺少排期</div></div>
                <div className="rounded-lg bg-gray-900/70 px-2 py-2"><div className="text-base font-semibold text-sky-300">{scenarioImpact.currentUnassigned}</div><div className="text-[10px] text-gray-500">未匹配人员</div></div>
                <div className="rounded-lg bg-gray-900/70 px-2 py-2"><div className="text-base font-semibold text-gray-300">{Math.round(scenarioImpact.currentPeakUtilization * 100)}%</div><div className="text-[10px] text-gray-500">峰值负载</div></div>
              </div>
            </div>
            <div className="p-3">
              <div className="mb-2 text-[10px] font-medium text-indigo-300">推荐方案</div>
              <div className="grid grid-cols-5 gap-2 text-center">
                <div className="rounded-lg bg-emerald-500/[0.07] px-2 py-2"><div className="text-base font-semibold text-emerald-300">{scenarioImpact.applicable}</div><div className="text-[10px] text-gray-500">可直接应用</div></div>
                <div className="rounded-lg bg-orange-500/[0.07] px-2 py-2"><div className="text-base font-semibold text-orange-300">{scenarioImpact.review}</div><div className="text-[10px] text-gray-500">需确认</div></div>
                <div className="rounded-lg bg-blue-500/[0.07] px-2 py-2"><div className="text-base font-semibold text-blue-300">{Math.round(scenarioImpact.proposedPeakUtilization * 100)}%</div><div className="text-[10px] text-gray-500">峰值负载</div></div>
                <div className="rounded-lg bg-violet-500/[0.07] px-2 py-2"><div className="text-base font-semibold text-violet-300">{scenarioImpact.assigneeChanged}</div><div className="text-[10px] text-gray-500">调整人员</div></div>
                <div className={`rounded-lg px-2 py-2 ${scenarioImpact.deadlineLate ? 'bg-red-500/[0.08]' : 'bg-emerald-500/[0.07]'}`}><div className={`text-base font-semibold ${scenarioImpact.deadlineLate ? 'text-red-300' : 'text-emerald-300'}`}>{scenarioImpact.deadlineLate}</div><div className="text-[10px] text-gray-500">突破截止</div></div>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="mt-4 grid grid-cols-2 gap-2">
        {planningEntries.length > 0 && <div className="col-span-2 flex flex-wrap items-center justify-between gap-2 px-1 text-[10px] text-gray-500">
          <div className="flex flex-wrap items-center gap-2">
            <span>风险任务队列（父需求不计入）</span>
            <div className="flex items-center gap-1 rounded border border-gray-700 bg-gray-900 px-2 py-1">
              <Search size={11} className="text-gray-500" />
              <input value={searchQuery} onChange={event => setSearchQuery(event.target.value)} placeholder="搜标题 / TAPD / 模块" className="w-32 bg-transparent text-[10px] text-gray-300 outline-none placeholder:text-gray-600" />
            </div>
            <select value={focusFilter} onChange={event => setFocusFilter(event.target.value as FocusFilter)} className="rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 text-[10px] text-indigo-200 outline-none"><option value="action">需要处理</option><option value="today">今日必须处理</option><option value="all">全部风险任务</option><option value="urgent">优先处理</option><option value="dueSoon">未来7天到期</option><option value="capacity">容量风险</option><option value="unassigned">未分配处理人</option><option value="hasOwner">已有处理人</option></select>
            <select value={stageFilter} onChange={event => setStageFilter(event.target.value as typeof stageFilter)} className="rounded border border-gray-700 bg-gray-900 px-2 py-1 text-[10px] text-gray-300 outline-none"><option value="all">全部岗位</option>{Object.entries(STAGE_LABEL).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select>
            <select value={pageSize} onChange={event => setPageSize(Number(event.target.value))} className="rounded border border-gray-700 bg-gray-900 px-2 py-1 text-[10px] text-gray-300 outline-none"><option value={10}>每页 10 项</option><option value={20}>每页 20 项</option><option value={50}>每页 50 项</option></select>
            {(filter !== 'all' || focusFilter !== 'action' || stageFilter !== 'all' || searchQuery) && <button onClick={() => { setFilter('all'); setFocusFilter('action'); setStageFilter('all'); setSearchQuery(''); }} className="rounded bg-indigo-500/10 px-1.5 py-0.5 text-indigo-300 hover:text-white">清除筛选</button>}
            <button onClick={selectVisible} className="hover:text-white">选择本页可排期项</button>
            {selectedIds.size > 0 && <button onClick={() => setSelectedIds(new Set())} className="hover:text-white">清空选择</button>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span>第 {page}/{pageCount} 页 · 共 {filteredItems.length} 项</span>
            <button disabled={page <= 1} onClick={() => setPage(current => Math.max(1, current - 1))} className="rounded border border-gray-700 p-1 text-gray-300 hover:border-gray-500 disabled:opacity-30" aria-label="上一页"><ChevronLeft size={12} /></button>
            <button disabled={page >= pageCount} onClick={() => setPage(current => Math.min(pageCount, current + 1))} className="rounded border border-gray-700 p-1 text-gray-300 hover:border-gray-500 disabled:opacity-30" aria-label="下一页"><ChevronRight size={12} /></button>
            <button disabled={applicableSelectedItems.length === 0 || applyingId !== null} onClick={applySelectedDates} className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 font-medium text-emerald-300 hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40">{applyingId === -1 ? '正在应用...' : `保存到本地排期（${applicableSelectedItems.length}）`}</button>
            <button disabled={selectedItems.length === 0} onClick={() => setShowChecklist(true)} className="rounded-md border border-indigo-500/30 bg-indigo-500/10 px-2 py-1 font-medium text-indigo-300 hover:bg-indigo-500/20 disabled:cursor-not-allowed disabled:opacity-40">生成手动调整清单（{selectedItems.length}）</button>
          </div>
        </div>}
        {items.length === 0 && <div className="col-span-2 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] px-4 py-5 text-center text-sm text-emerald-300">{planningEntries.length === 0 ? '当前没有需要跟进的 TAPD 叶子任务' : '当前筛选条件下没有任务；可切换为“全部风险任务”查看'}</div>}
        {items.map(item => {
          const style = LEVEL_STYLE[item.level];
          const suggestion = item.suggestion!;
          const assignees = getTaskAssigneeIds(item.task).map(id => {
            const resource = resourceById.get(id);
            return resource ? formatResourceShortName(resource) : `#${id}`;
          }).join('、')
            || getTaskOwnerTokens(item.task.tapdOwner).join('、')
            || '未匹配处理人';
          const isSelected = !!item.task.id && selectedIds.has(item.task.id);
          const qualityReasons = item.task.id ? (criticalQualityByTask.get(item.task.id) || []) : [];
          const decision = suggestion.decision || getTapdScheduleDecision(suggestion, qualityReasons.length > 0);
          const canApply = decision !== 'manual';
          const decisionStyle = decision === 'ready'
            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
            : decision === 'adjust'
              ? 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300'
              : 'border-orange-500/30 bg-orange-500/10 text-orange-300';
          const demand = findDemandForTask(item.task, tasks, hierarchy);
          const deadlineLabel = suggestion.parentDeadlineStatus === 'safe'
            ? `不晚于父需求 ${formatDate(suggestion.parentDeadline)}`
            : suggestion.parentDeadlineStatus === 'late'
              ? `晚于父需求 ${formatDate(suggestion.parentDeadline)}`
              : '父需求未设置截止日期';
          const estimateLabel = suggestion.estimateSource === 'task'
            ? `${suggestion.estimatedHours}h TAPD/本地工时`
            : suggestion.estimateSource === 'existing_schedule'
              ? `${suggestion.estimatedHours}h 按原排期`
              : suggestion.estimateSource === 'stage_median'
                ? `${suggestion.estimatedHours}h 岗位中位数估算`
                : `${suggestion.estimatedHours}h 默认估算`;
          return <article key={item.task.id} className={`rounded-xl border p-3 ${isSelected ? 'ring-1 ring-indigo-400/60' : ''} ${style.card}`}>
            <div className="flex items-start gap-2">
              <button onClick={() => toggleSelection(item.task.id)} className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border ${isSelected ? 'border-indigo-400 bg-indigo-500 text-white' : 'border-gray-600 bg-gray-900/60 text-transparent hover:border-indigo-400'}`} aria-label={isSelected ? '取消选择' : '选择任务'}><Check size={11} /></button>
              <div className="min-w-0 flex-1">
                <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                  <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${style.badge}`}>{style.label}</span>
                  <span className={`rounded border px-1.5 py-0.5 text-[9px] font-semibold ${decisionStyle}`}>{getTapdScheduleDecisionLabel(decision)}</span>
                  <span className="rounded border border-gray-700 bg-gray-800/70 px-1.5 py-0.5 text-[9px] text-gray-300">{getPriorityLabel(item.task.priority)}</span>
                  <span className={`rounded border px-1.5 py-0.5 text-[9px] font-medium ${CONFIDENCE_STYLE[suggestion.confidenceLevel]}`}>置信度 {suggestion.confidence}%</span>
                  {suggestion.staffingLabel && <span className={`rounded border px-1.5 py-0.5 text-[9px] ${suggestion.moduleConfigured ? 'border-cyan-500/25 bg-cyan-500/10 text-cyan-200' : 'border-gray-700 bg-gray-800/70 text-gray-400'}`}>{suggestion.staffingLabel}</span>}
                  <span className="text-[10px] text-gray-500">{assignees}</span>
                </div>
                {demand.id !== item.task.id && <div className="mb-1 flex items-center gap-1.5 text-[10px] text-cyan-300/80"><GitBranch size={10} /><button type="button" onClick={() => demand.externalUrl ? window.open(demand.externalUrl, '_blank', 'noopener,noreferrer') : openTaskModal(demand.id)} className="max-w-[75%] truncate hover:text-cyan-200" title={demand.title}>{demand.title}</button><button type="button" onClick={() => selectSameDemand(item.task)} className="ml-auto rounded bg-cyan-500/10 px-1.5 py-0.5 text-cyan-300 hover:bg-cyan-500/20">整组排期</button></div>}
                <button onClick={() => openTaskModal(item.task.id)} title={item.task.title} className="line-clamp-1 text-left text-xs font-medium text-gray-200 hover:text-white">{item.task.title}</button>
                <p className="mt-1 line-clamp-1 text-[10px] text-gray-400">{item.reasons.slice(0, 2).join('；')}</p>
                <div className="mt-2 grid grid-cols-[36px_1fr] gap-x-2 gap-y-1 rounded-lg border border-white/[0.06] bg-black/15 px-2 py-1.5 text-[10px]">
                  <span className="text-gray-500">当前</span><span className="truncate text-gray-400">{assignees} · {formatDate(item.task.startDate)}–{formatDate(item.task.endDate)} · 当期 {suggestion.currentConflictCount} 项任务</span>
                  <span className="font-medium text-indigo-300">建议</span><span className="flex min-w-0 items-center gap-1 text-indigo-200"><span className="truncate">{suggestion.resource?.name || '待人工指定'} · {formatDate(suggestion.startDate)}–{formatDate(suggestion.endDate)} · 当期 {suggestion.suggestedConflictCount} 项任务</span><ArrowRight size={10} className="shrink-0" /></span>
                  <span className="text-gray-500">依据</span><span className="truncate text-gray-500" title={suggestion.reasons.join('；')}>{suggestion.reasons.join('；')}</span>
                  <span className="text-gray-500">空余</span><span className={`truncate ${suggestion.dailyCapacityStatus === 'overloaded' ? 'text-red-300' : suggestion.dailyCapacityStatus === 'tight' ? 'text-orange-300' : 'text-emerald-300'}`}>{suggestion.dailyCapacityStatus === 'overloaded' ? '当日无足够空余' : suggestion.dailyCapacityStatus === 'tight' ? `仅 ${suggestion.availableWorkingDays || 0}/${suggestion.durationDays} 天满足空余` : `每日最低空余 ${(suggestion.minimumAvailableHours || 0).toFixed(1)}h`}</span>
                </div>
                <div className="mt-2 grid grid-cols-2 gap-1.5 text-[10px]">
                  <div className="rounded-md border border-white/[0.05] bg-black/10 px-2 py-1.5"><span className="text-gray-500">工种</span><span className="ml-2 font-medium text-gray-300">{suggestion.stage ? STAGE_LABEL[suggestion.stage] : '待确认'}</span></div>
                  <div className="rounded-md border border-white/[0.05] bg-black/10 px-2 py-1.5"><span className="text-gray-500">模块归属</span><span className={`ml-2 font-medium ${suggestion.moduleConfigured ? 'text-cyan-200' : 'text-orange-300'}`}>{suggestion.staffingLabel || '待配置'}{suggestion.allocationRatio ? ` · ${Math.round(suggestion.allocationRatio * 100)}%投入` : ''}</span></div>
                  <div className="rounded-md border border-white/[0.05] bg-black/10 px-2 py-1.5"><span className="text-gray-500">工期</span><span className="ml-2 font-medium text-gray-300">{suggestion.durationDays} 个工作日 · {estimateLabel}</span></div>
                  <div className="rounded-md border border-white/[0.05] bg-black/10 px-2 py-1.5"><span className="text-gray-500">人员负载</span><span className="ml-2 font-medium text-gray-300">{Math.round(suggestion.currentPeakUtilization * 100)}% → {Math.round(suggestion.peakUtilization * 100)}% · 日产能 {suggestion.effectiveDailyHours.toFixed(1)}h</span></div>
                  <div className={`rounded-md border px-2 py-1.5 ${suggestion.parentDeadlineStatus === 'late' ? 'border-red-500/20 bg-red-500/[0.06] text-red-300' : 'border-white/[0.05] bg-black/10 text-gray-300'}`}><span className="text-gray-500">截止影响</span><span className="ml-2 font-medium">{deadlineLabel}</span></div>
                </div>
                {decision === 'manual' && <p className="mt-2 rounded-md border border-orange-500/20 bg-orange-500/[0.06] px-2 py-1.5 text-[10px] text-orange-300">人工确认原因：{[...qualityReasons, ...suggestion.reviewReasons].join('；') || '缺少可验证的人员、工时或依赖信息'}</p>}
                {decision === 'adjust' && <p className="mt-2 rounded-md border border-indigo-500/20 bg-indigo-500/[0.06] px-2 py-1.5 text-[10px] text-indigo-300">调整建议：{suggestion.reasons.join('；') || '需要按推荐日期或推荐人员调整'}{suggestion.alternatives?.length ? `。可替代：${suggestion.alternatives.map(alternative => `${alternative.resource.name} ${formatDate(alternative.startDate)}–${formatDate(alternative.endDate)}`).join('；')}` : ''}</p>}
              </div>
              <span className="shrink-0 rounded bg-white/[0.05] px-2 py-1 text-[10px] font-medium text-gray-300">{item.actionLabel}</span>
            </div>
            <div className="mt-2 flex items-center justify-end gap-3 border-t border-white/[0.05] pt-2">
              <button onClick={() => locateInGantt(item.task)} className="inline-flex items-center gap-1 text-[10px] text-gray-400 hover:text-indigo-300"><LocateFixed size={11} />甘特图定位</button>
              <button disabled={applyingId !== null || !canApply} onClick={() => applySuggestedDates(item)} title={canApply ? '仅保存到本地排期，不回写 TAPD' : [...qualityReasons, ...suggestion.reviewReasons].join('；')} className="inline-flex items-center gap-1 text-[10px] font-medium text-emerald-300 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"><CalendarClock size={11} />{applyingId === item.task.id ? '正在保存...' : canApply ? decision === 'adjust' ? '保存调整方案' : '保存本地方案' : qualityReasons.length ? '数据异常待修复' : '请先人工确认'}</button>
              {item.task.externalUrl ? <a href={item.task.externalUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-[10px] font-medium text-sky-300 hover:text-white">打开 TAPD 调整<ExternalLink size={11} /></a> : <button onClick={() => openTaskModal(item.task.id)} className="text-[10px] font-medium text-sky-300 hover:text-white">查看本地详情</button>}
            </div>
          </article>;
        })}
      </div>
      {showChecklist && <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm" onClick={() => setShowChecklist(false)}><div className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-gray-700 bg-[#121722] shadow-2xl" onClick={event => event.stopPropagation()}><div className="flex items-center justify-between border-b border-gray-700 px-5 py-4"><div><h3 className="font-semibold text-white">TAPD 排期调整清单</h3><p className="mt-1 text-xs text-gray-500">复制后可作为本轮调整记录，按顺序进入 TAPD 修改。</p></div><button onClick={() => setShowChecklist(false)} className="rounded p-1.5 text-gray-500 hover:bg-gray-800 hover:text-white"><X size={16} /></button></div><textarea readOnly value={checklist} className="m-5 min-h-80 flex-1 resize-none rounded-xl border border-gray-700 bg-gray-950/60 p-4 font-mono text-xs leading-6 text-gray-300 outline-none" /><div className="flex items-center justify-between border-t border-gray-700 px-5 py-4"><span className="text-xs text-gray-500">已选择 {selectedItems.length} 项；不会自动回写 TAPD。</span><button onClick={copyChecklist} className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3 py-2 text-xs font-medium text-white hover:bg-indigo-400">{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? '已复制' : '复制调整清单'}</button></div></div></div>}
    </section>
  );
}
