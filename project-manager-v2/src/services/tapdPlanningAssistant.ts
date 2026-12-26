import type { ModuleStaffingAssignment, ModuleStaffingRole, ProjectCalendarConfig, Resource, Task } from '../types';
import type { ResourceCapacity } from '../types/scheduling';
import { getTaskIdentity } from '../utils/tapdIdentity';
import { isTaskTerminal } from '../utils/taskState';
import { buildTaskHierarchyIndex, getTaskParent, type TaskHierarchyIndex } from '../utils/taskHierarchy';
import { DEFAULT_PROJECT_CALENDAR, getNextWorkingDays, isWorkingDay } from '../utils/dateUtils';
import { smartAssignService } from './smartAssignService';
import { estimateTaskEffort, getResourceDailyHours, getScenarioCapacity, taskDurationDays, taskHoursPerWorkingDay as sharedTaskHoursPerWorkingDay, createScheduleScenario, type ScheduleScenario } from './schedulingKernel';
import { relatedCheckpointLabel, resourceStage, taskStage, taskStatus, type CoreUxStage } from './uxStageView';
import { getTaskAssigneeIds, hasTaskAssignee } from '../utils/taskAssignee';
import { assessTaskRisk, buildTaskRiskContext, type RiskLevel, type RiskTag } from './workloadService';
import { getModuleStaffingMatch } from './moduleStaffingService';
import { buildCanonicalResourceIdIndex, canonicalizeResourceIds, dedupeResourcesForDisplay } from '../utils/resourceDedup';
import { formatResourceShortName } from '../utils/resourceDisplay';

export interface TapdScheduleAlternative {
  resource: Resource;
  startDate: Date;
  endDate: Date;
  peakUtilization: number;
  dailyCapacityStatus: 'available' | 'tight' | 'overloaded';
  availableWorkingDays: number;
}

export type TapdScheduleDecision = 'ready' | 'adjust' | 'manual';

export interface TapdScheduleSuggestion {
  resource?: Resource;
  startDate: Date;
  endDate: Date;
  currentConflictCount: number;
  suggestedConflictCount: number;
  assigneeChanged: boolean;
  scheduleChanged: boolean;
  reasons: string[];
  stage?: CoreUxStage;
  durationDays: number;
  parentDeadline?: Date;
  parentDeadlineStatus: 'safe' | 'late' | 'unknown';
  requiresReview: boolean;
  reviewReasons: string[];
  confidence: number;
  confidenceLevel: 'high' | 'medium' | 'low';
  estimatedHours: number;
  estimateSource: 'task' | 'existing_schedule' | 'stage_median' | 'fallback';
  effectiveDailyHours: number;
  currentPeakUtilization: number;
  peakUtilization: number;
  capacitySource: 'configured' | 'default';
  /** Minimum free hours on the suggested working days after existing load. */
  minimumAvailableHours?: number;
  /** Number of suggested working days with enough capacity for this task. */
  availableWorkingDays?: number;
  dailyCapacityStatus?: 'available' | 'tight' | 'overloaded';
  decision?: TapdScheduleDecision;
  alternatives?: TapdScheduleAlternative[];
  staffingRole?: ModuleStaffingRole;
  staffingLabel?: string;
  moduleConfigured?: boolean;
  allocationRatio?: number;
  reviewRatio?: number;
}

export interface TapdDemandSchedulePlan {
  demand: Task;
  orderedItems: TapdPlanningItem[];
  suggestions: Map<number, TapdScheduleSuggestion>;
  unresolvedDependencies: Array<{ task: Task; dependencyId: number; dependencyTitle?: string }>;
  blockedByCapacity: number;
  startDate?: Date;
  endDate?: Date;
}

export interface TapdScheduleReadiness {
  ready: boolean;
  stage?: CoreUxStage;
  reasons: string[];
}

export interface TapdPlanningItem {
  task: Task;
  level: Exclude<RiskLevel, 'none'>;
  reasons: string[];
  tags: Array<RiskTag | 'unscheduled' | 'unassigned'>;
  actionLabel: string;
  score: number;
  suggestion?: TapdScheduleSuggestion;
}

export interface TapdPlanningSummary {
  total: number;
  unscheduled: number;
  overdue: number;
  dueToday: number;
  dueNext7Days: number;
  blocked: number;
  dependency: number;
  capacityRisk: number;
  unassigned: number;
  todayMustHandle: number;
}

export function getTapdScheduleDecision(
  suggestion: Pick<TapdScheduleSuggestion, 'resource' | 'requiresReview' | 'assigneeChanged' | 'scheduleChanged'>,
  blockedByDataQuality = false,
): TapdScheduleDecision {
  if (blockedByDataQuality || suggestion.requiresReview || !suggestion.resource) return 'manual';
  if (suggestion.assigneeChanged || suggestion.scheduleChanged) return 'adjust';
  return 'ready';
}

export function getTapdScheduleDecisionLabel(decision: TapdScheduleDecision): string {
  return decision === 'ready' ? '可直接排' : decision === 'adjust' ? '需要调整' : '需要人工确认';
}

export interface DemandRiskGroup {
  demand: Task;
  level: Exclude<RiskLevel, 'none'>;
  items: TapdPlanningItem[];
  checkpoints: Array<{ task: Task; label: string }>;
  overdueCount: number;
  blockedCount: number;
  staffingCount: number;
  summaryReasons: string[];
  ownerNames: string[];
  nearestDeadline?: Date;
  maxOverdueDays: number;
  staleDays?: number;
  escalation: 'normal' | 'watch' | 'escalate';
  score: number;
}

const LEVEL_SCORE: Record<Exclude<RiskLevel, 'none'>, number> = {
  critical: 400,
  high: 300,
  medium: 200,
  low: 100,
};

const PRIORITY_SCORE: Record<string, number> = { high: 40, medium: 20, low: 0 };

function resolveAction(tags: TapdPlanningItem['tags']): string {
  if (tags.includes('unscheduled')) return '补充 TAPD 排期';
  if (tags.includes('blocked') || tags.includes('dependency')) return '处理卡点';
  if (tags.includes('overload') || tags.includes('overlap')) return '调整负责人或日期';
  if (tags.includes('unassigned')) return '补充 TAPD 处理人';
  return '调整 TAPD 排期';
}

function startOfDay(value: Date): Date {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date;
}

function sameDay(left?: Date, right?: Date): boolean {
  return !!left && !!right && startOfDay(left).getTime() === startOfDay(right).getTime();
}

function daysToDeadline(task: Task, today: Date): number | undefined {
  if (!task.endDate) return undefined;
  return Math.ceil((startOfDay(new Date(task.endDate)).getTime() - startOfDay(today).getTime()) / 86_400_000);
}

export function buildTapdPlanningSummary(
  items: TapdPlanningItem[],
  suggestions: ReadonlyMap<number, TapdScheduleSuggestion> = new Map(),
  today: Date = new Date(),
): TapdPlanningSummary {
  const summary: TapdPlanningSummary = {
    total: items.length,
    unscheduled: 0,
    overdue: 0,
    dueToday: 0,
    dueNext7Days: 0,
    blocked: 0,
    dependency: 0,
    capacityRisk: 0,
    unassigned: 0,
    todayMustHandle: 0,
  };
  items.forEach(item => {
    const days = daysToDeadline(item.task, today);
    const overdue = item.tags.includes('overdue') || (days !== undefined && days < 0);
    const dueToday = days === 0;
    const dueNext7Days = days !== undefined && days > 0 && days <= 7;
    const blocked = item.tags.includes('blocked');
    const dependency = item.tags.includes('dependency');
    const unassigned = item.tags.includes('unassigned');
    const suggestion = item.task.id === undefined ? undefined : suggestions.get(item.task.id);
    const capacityRiskDetected = item.tags.includes('overload')
      || item.tags.includes('overlap')
      || suggestion?.dailyCapacityStatus === 'tight'
      || suggestion?.dailyCapacityStatus === 'overloaded';
    const capacityStart = suggestion?.startDate || item.task.startDate || item.task.endDate;
    const capacityDays = capacityStart
      ? Math.ceil((startOfDay(new Date(capacityStart)).getTime() - startOfDay(today).getTime()) / 86_400_000)
      : undefined;
    const capacityRisk = capacityRiskDetected && (capacityDays === undefined || capacityDays <= 7);

    if (item.tags.includes('unscheduled')) summary.unscheduled += 1;
    if (overdue) summary.overdue += 1;
    if (dueToday) summary.dueToday += 1;
    if (dueNext7Days) summary.dueNext7Days += 1;
    if (blocked) summary.blocked += 1;
    if (dependency) summary.dependency += 1;
    if (capacityRisk) summary.capacityRisk += 1;
    if (unassigned) summary.unassigned += 1;
    if (overdue || dueToday || blocked || dependency || capacityRisk || (unassigned && (days === undefined || days <= 7))) {
      summary.todayMustHandle += 1;
    }
  });
  return summary;
}

function periodFrom(
  start: Date,
  duration: number,
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
): [Date, Date] {
  const days = getNextWorkingDays(startOfDay(start), duration, calendarConfig);
  return [days[0], days[days.length - 1]];
}

function nextWorkingDayAfter(
  value: Date,
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
): Date {
  const next = startOfDay(value);
  next.setDate(next.getDate() + 1);
  return getNextWorkingDays(next, 1, calendarConfig)[0];
}

function dependencyConstraint(
  task: Task,
  tasks: Task[],
  taskById?: Map<number, Task>,
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
): { readyAt?: Date; unresolved: string[] } {
  const dependencies = task.dependencies || [];
  const unresolved: string[] = [];
  const dated: Date[] = [];
  dependencies.forEach(dependencyId => {
    const dependency = taskById?.get(dependencyId) || tasks.find(candidate => candidate.id === dependencyId);
    if (!dependency) {
      unresolved.push(`#${dependencyId}`);
      return;
    }
    if (isTaskTerminal(dependency)) return;
    if (!dependency.endDate) {
      unresolved.push(dependency.title);
      return;
    }
    dated.push(new Date(dependency.endDate));
  });
  dated.sort((left, right) => right.getTime() - left.getTime());
  return { readyAt: dated[0] ? nextWorkingDayAfter(dated[0], calendarConfig) : undefined, unresolved };
}

function logicalTaskKey(task: Task): string {
  return getTaskIdentity(task);
}

interface SlotMetrics {
  activeCount: number;
  peakUtilization: number;
  overCapacity: boolean;
  minimumAvailableHours: number;
  availableWorkingDays: number;
}

interface TapdPlanningContext {
  hierarchy: TaskHierarchyIndex;
  tasksByResourceId: Map<number, Task[]>;
}

function buildTapdPlanningContext(tasks: Task[]): TapdPlanningContext {
  const tasksByResourceId = new Map<number, Task[]>();
  tasks.forEach(task => {
    (task.assigneeIds || []).forEach(resourceId => {
      const bucket = tasksByResourceId.get(resourceId) || [];
      bucket.push(task);
      tasksByResourceId.set(resourceId, bucket);
    });
  });
  return { hierarchy: buildTaskHierarchyIndex(tasks), tasksByResourceId };
}

function replaceTaskInPlanningContext(context: TapdPlanningContext, taskId: number, nextTask: Task): void {
  context.hierarchy.taskById.set(taskId, nextTask);
  context.tasksByResourceId.forEach((bucket, resourceId) => {
    const filtered = bucket.filter(task => task.id !== taskId);
    if (filtered.length > 0) context.tasksByResourceId.set(resourceId, filtered);
    else context.tasksByResourceId.delete(resourceId);
  });
  (nextTask.assigneeIds || []).forEach(resourceId => {
    const bucket = context.tasksByResourceId.get(resourceId) || [];
    bucket.push(nextTask);
    context.tasksByResourceId.set(resourceId, bucket);
  });
}

function slotMetrics(
  resource: Resource | undefined,
  task: Task,
  tasks: Task[],
  start: Date,
  end: Date,
  candidateDailyHours: number,
  scenario: ScheduleScenario,
  context?: TapdPlanningContext,
): SlotMetrics {
  if (!resource?.id) return { activeCount: 0, peakUtilization: 0, overCapacity: false, minimumAvailableHours: 0, availableWorkingDays: 0 };
  const planningContext = context || buildTapdPlanningContext(tasks);
  const candidates = planningContext.tasksByResourceId.get(resource.id) || tasks;
  const parentIds = planningContext.hierarchy.parentTaskIds;
  const sourceIdentity = logicalTaskKey(task);
  const seen = new Set<string>();
  const relevant = candidates.filter(candidate => {
    if (candidate.id === task.id || isTaskTerminal(candidate) || candidate.status === 'paused') return false;
    if (candidate.id !== undefined && parentIds.has(candidate.id)) return false;
    const candidateIdentity = logicalTaskKey(candidate);
    if (candidateIdentity === sourceIdentity || seen.has(candidateIdentity)) return false;
    if (!candidate.assigneeIds?.includes(resource.id!) || !candidate.startDate || !candidate.endDate) return false;
    const overlaps = startOfDay(candidate.startDate) <= end && startOfDay(candidate.endDate) >= start;
    if (overlaps) seen.add(candidateIdentity);
    return overlaps;
  });
  const capacity = getScenarioCapacity(resource, scenario);
  const dailyHours = getResourceDailyHours(resource, scenario);
  let peakUtilization = 0;
  let activeCount = 1;
  let minimumAvailableHours = dailyHours;
  let availableWorkingDays = 0;
  for (let cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
    if (!isWorkingDay(cursor, scenario.calendarConfig)) continue;
    const active = relevant.filter(candidate => startOfDay(candidate.startDate!) <= cursor && startOfDay(candidate.endDate!) >= cursor);
    const usedHours = active.reduce((sum, candidate) => sum + sharedTaskHoursPerWorkingDay(candidate), 0);
    const freeHours = Math.max(0, dailyHours - usedHours);
    minimumAvailableHours = Math.min(minimumAvailableHours, freeHours);
    if (freeHours >= candidateDailyHours && active.length + 1 <= capacity.maxParallelTasks) availableWorkingDays += 1;
    peakUtilization = Math.max(peakUtilization, (usedHours + candidateDailyHours) / dailyHours);
    activeCount = Math.max(activeCount, active.length + 1);
  }
  return {
    activeCount,
    peakUtilization,
    overCapacity: peakUtilization > 1 || activeCount > capacity.maxParallelTasks,
    minimumAvailableHours,
    availableWorkingDays,
  };
}

function isAvailable(
  resource: Resource,
  start: Date,
  end: Date,
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
): boolean {
  if (resource.status === 'departed') return false;
  const leaveDates = new Set(resource.leaveDates || []);
  for (let cursor = new Date(start); cursor <= end; cursor.setDate(cursor.getDate() + 1)) {
    if (isWorkingDay(cursor, calendarConfig) && leaveDates.has(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-${String(cursor.getDate()).padStart(2, '0')}`)) return false;
  }
  return true;
}

function candidateType(task: Task, currentResources: Resource[]): Resource['type'] | undefined {
  if (task.workCategory === 'cp_follow' || /[（(]\s*CP\s*[^）)]*[）)]/i.test(task.title)) return 'cp';
  const types = [...new Set(currentResources.map(resource => resource.type).filter(Boolean))];
  return types.length === 1 ? types[0] : undefined;
}

function buildCanonicalResourceMap(resources: Resource[]): Map<number, Resource> {
  const visibleResources = dedupeResourcesForDisplay(resources);
  const canonicalResourceIdById = buildCanonicalResourceIdIndex(resources);
  const visibleById = new Map(visibleResources.filter(resource => resource.id).map(resource => [resource.id!, resource]));
  const result = new Map<number, Resource>();
  resources.forEach(resource => {
    if (!resource.id) return;
    result.set(resource.id, visibleById.get(canonicalResourceIdById.get(resource.id) || resource.id) || resource);
  });
  return result;
}

function matchingResources(task: Task, resources: Resource[]): Resource[] {
  const visibleResources = dedupeResourcesForDisplay(resources);
  const canonicalResourceIdById = buildCanonicalResourceIdIndex(resources);
  const resourceById = new Map(visibleResources.filter(resource => resource.id).map(resource => [resource.id!, resource]));
  const currentResources = canonicalizeResourceIds(getTaskAssigneeIds(task), resources)
    .map(id => resourceById.get(canonicalResourceIdById.get(id) || id))
    .filter((resource): resource is Resource => !!resource);
  const expectedStage = taskStage(task, resources);
  const currentRoles = [...new Set(currentResources.map(resource => (resource.role || '').trim().toLowerCase()).filter(Boolean))];
  const expectedRole = expectedStage ? undefined : currentRoles.length === 1 ? currentRoles[0] : undefined;
  const expectedType = candidateType(task, currentResources);
  return visibleResources
    .filter(resource => resource.id && resource.status !== 'departed')
    .filter(resource => expectedType ? resource.type === expectedType : resource.type !== 'cp')
    .filter(resource => expectedStage
      ? resourceStage(resource) === expectedStage
      : expectedRole
        ? (resource.role || '').trim().toLowerCase() === expectedRole
        : false);
}

export function assessTapdScheduleReadiness(
  task: Task,
  tags: TapdPlanningItem['tags'],
  resources: Resource[],
): TapdScheduleReadiness {
  const stage = taskStage(task, resources);
  const reasons: string[] = [];
  if (!stage && getTaskAssigneeIds(task).length === 0) reasons.push('无法确认任务工种');
  if (matchingResources(task, resources).length === 0) reasons.push('没有匹配的同工种人员');
  if (!task.estimatedHours || task.estimatedHours <= 0) reasons.push('缺少预估工时');
  if (tags.includes('blocked')) reasons.push('任务存在卡点');
  if (tags.includes('dependency')) reasons.push('存在未解决依赖');
  return { ready: reasons.length === 0, stage, reasons };
}

function findSuggestedPeriod(
  resource: Resource | undefined,
  task: Task,
  tasks: Task[],
  preferredStart: Date,
  duration: number,
  candidateDailyHours: number,
  scenario: ScheduleScenario,
  context?: TapdPlanningContext,
): [Date, Date, SlotMetrics] {
  const firstDay = isWorkingDay(preferredStart, scenario.calendarConfig)
    ? startOfDay(preferredStart)
    : getNextWorkingDays(preferredStart, 1, scenario.calendarConfig)[0];
  let fallback: [Date, Date, SlotMetrics] | null = null;
  for (let offset = 0; offset < 45; offset += 1) {
    const cursor = new Date(firstDay);
    cursor.setDate(cursor.getDate() + offset);
    if (!isWorkingDay(cursor, scenario.calendarConfig)) continue;
    const [start, end] = periodFrom(cursor, duration, scenario.calendarConfig);
    const metrics = slotMetrics(resource, task, tasks, start, end, candidateDailyHours, scenario, context);
    if (!fallback || metrics.peakUtilization < fallback[2].peakUtilization || (metrics.peakUtilization === fallback[2].peakUtilization && metrics.activeCount < fallback[2].activeCount)) {
      fallback = [start, end, metrics];
    }
    if (!metrics.overCapacity) return [start, end, metrics];
  }
  return fallback || [...periodFrom(firstDay, duration, scenario.calendarConfig), { activeCount: resource ? 1 : 0, peakUtilization: 0, overCapacity: false, minimumAvailableHours: resource ? 0 : 0, availableWorkingDays: 0 }];
}

function getDailyCapacityStatus(metrics: SlotMetrics, duration: number): 'available' | 'tight' | 'overloaded' {
  return metrics.overCapacity
    ? 'overloaded'
    : metrics.availableWorkingDays < duration
      ? 'tight'
      : 'available';
}

export function buildTapdScheduleSuggestion(
  task: Task,
  tags: TapdPlanningItem['tags'],
  tasks: Task[],
  resources: Resource[],
  today: Date,
  capacities: ResourceCapacity[] = [],
  scenario?: ScheduleScenario,
  planningContext?: TapdPlanningContext,
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
  moduleStaffingAssignments: ModuleStaffingAssignment[] = [],
): TapdScheduleSuggestion {
  const visibleResources = dedupeResourcesForDisplay(resources);
  const canonicalResourceIdById = buildCanonicalResourceIdIndex(resources);
  const normalizedTasks = tasks.map(item => item.assigneeIds?.length
    ? { ...item, assigneeIds: canonicalizeResourceIds(item.assigneeIds, resources) }
    : item);
  const normalizedTask = task.assigneeIds?.length
    ? { ...task, assigneeIds: canonicalizeResourceIds(task.assigneeIds, resources) }
    : task;
  const scheduleScenario = scenario || createScheduleScenario(normalizedTasks, visibleResources, capacities, today, calendarConfig);
  const context = planningContext || buildTapdPlanningContext(normalizedTasks);
  const effectiveCalendar = scheduleScenario.calendarConfig;
  const resourceById = new Map(visibleResources.filter(resource => resource.id).map(resource => [resource.id!, resource]));
  const currentResources = getTaskAssigneeIds(normalizedTask)
    .map(id => resourceById.get(canonicalResourceIdById.get(id) || id))
    .filter((resource): resource is Resource => !!resource);
  const currentResource = currentResources[0];
  const effort = estimateTaskEffort(normalizedTask, normalizedTasks, visibleResources, effectiveCalendar);
  const currentDailyHours = currentResource ? getResourceDailyHours(currentResource, scheduleScenario) : 8;
  const currentDuration = taskDurationDays(task, effort.hours, currentDailyHours, 20, effectiveCalendar);
  const todayStart = startOfDay(today);
  const currentStart = task.startDate ? startOfDay(task.startDate) : todayStart;
  const currentEnd = task.endDate ? startOfDay(task.endDate) : periodFrom(currentStart, currentDuration, effectiveCalendar)[1];
  const currentMetrics = currentResource
    ? slotMetrics(currentResource, normalizedTask, normalizedTasks, currentStart, currentEnd, effort.hours / currentDuration, scheduleScenario, context)
    : { activeCount: 0, peakUtilization: 0, overCapacity: false, minimumAvailableHours: 0, availableWorkingDays: 0 };
  const currentConflictCount = currentMetrics.activeCount;
  const expectedType = candidateType(task, currentResources);
  const expectedStage = taskStage(task, resources);
  const parentModule = getTaskParent(task, context.hierarchy)?.module;
  const staffingTask = task.module || !parentModule ? task : { ...task, module: parentModule };
  const currentStaffing = currentResource
    ? getModuleStaffingMatch(staffingTask, expectedStage, currentResource, moduleStaffingAssignments, today)
    : undefined;
  const shouldReassign = !currentResource
    || tags.includes('overload')
    || tags.includes('overlap')
    || currentMetrics.overCapacity
    || Boolean(currentStaffing?.configured && !currentStaffing.assignment);
  const currentRoles = [...new Set(currentResources.map(resource => (resource.role || '').trim().toLowerCase()).filter(Boolean))];
  const expectedRole = expectedStage ? undefined : currentRoles.length === 1 ? currentRoles[0] : undefined;
  const dependency = dependencyConstraint(task, tasks, context.hierarchy.taskById, effectiveCalendar);
  const preferredStart = !task.startDate || currentEnd < todayStart ? todayStart : currentStart;
  const baseStart = dependency.readyAt && dependency.readyAt > preferredStart ? dependency.readyAt : preferredStart;

  const candidates = visibleResources
    .filter(resource => resource.id && resource.status !== 'departed')
    .filter(resource => {
      const staffing = getModuleStaffingMatch(staffingTask, expectedStage, resource, moduleStaffingAssignments, today);
      return staffing.assignment ? true : expectedType ? resource.type === expectedType : resource.type !== 'cp';
    })
    .filter(resource => expectedStage
      ? resourceStage(resource) === expectedStage
      : expectedRole
        ? (resource.role || '').trim().toLowerCase() === expectedRole
        : false)
    .map(resource => {
      const staffing = getModuleStaffingMatch(staffingTask, expectedStage, resource, moduleStaffingAssignments, today);
      const dailyHours = getResourceDailyHours(resource, scheduleScenario) * staffing.allocationRatio;
      const duration = taskDurationDays(task, effort.hours, dailyHours, 20, effectiveCalendar);
      const [previewStart, previewEnd] = periodFrom(baseStart, duration, effectiveCalendar);
      if (!isAvailable(resource, previewStart, previewEnd, effectiveCalendar)) return null;
      const skill = smartAssignService.calcSkillScore(resource, normalizedTask.title, normalizedTasks);
      const workload = smartAssignService.calcWorkloadScore(resource, normalizedTasks.filter(item => item.id !== normalizedTask.id), previewStart, previewEnd);
      const availability = smartAssignService.calcAvailabilityScore(resource, normalizedTasks.filter(item => item.id !== normalizedTask.id), previewStart, previewEnd, effectiveCalendar);
      const capacity = getScenarioCapacity(resource, scheduleScenario);
      const previewMetrics = slotMetrics(resource, normalizedTask, normalizedTasks, previewStart, previewEnd, effort.hours / duration, scheduleScenario, context);
      const sameRoleBonus = currentResources.some(current => current.role === resource.role) ? 20 : 0;
      const capacityScore = dailyHours * 4 - previewMetrics.peakUtilization * 40 - Math.max(0, previewMetrics.activeCount - capacity.maxParallelTasks) * 80;
      return { resource, score: skill.score + workload.score + availability.score + sameRoleBonus + capacityScore + staffing.scoreBonus, skill, workload, dailyHours, duration, staffing };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => !!candidate)
    .sort((left, right) => right.score - left.score || left.workload.activeCount - right.workload.activeCount || (left.resource.id || 0) - (right.resource.id || 0));

  const best = candidates[0];
  const selectedResource = shouldReassign && best ? best.resource : currentResource || best?.resource;
  const selectedStaffing = selectedResource
    ? getModuleStaffingMatch(staffingTask, expectedStage, selectedResource, moduleStaffingAssignments, today)
    : undefined;
  const selectedDailyHours = selectedResource
    ? getResourceDailyHours(selectedResource, scheduleScenario) * (selectedStaffing?.allocationRatio || 1)
    : 8;
  const duration = taskDurationDays(task, effort.hours, selectedDailyHours, 20, effectiveCalendar);
  const candidateDailyHours = effort.hours / duration;
  const [startDate, endDate, suggestedMetrics] = findSuggestedPeriod(selectedResource, normalizedTask, normalizedTasks, baseStart, duration, candidateDailyHours, scheduleScenario, context);
  const suggestedConflictCount = suggestedMetrics.activeCount;
  const dailyCapacityStatus = getDailyCapacityStatus(suggestedMetrics, duration);
  const parent = getTaskParent(task, context.hierarchy);
  const parentDeadline = parent?.endDate ? startOfDay(parent.endDate) : undefined;
  const parentDeadlineStatus = !parentDeadline ? 'unknown' : endDate <= parentDeadline ? 'safe' : 'late';
  const readiness = assessTapdScheduleReadiness(task, tags, resources);
  const reviewReasons = [...readiness.reasons];
  const selectedCapacity = selectedResource ? getScenarioCapacity(selectedResource, scheduleScenario) : undefined;
  if (suggestedMetrics.peakUtilization > 1) reviewReasons.push(`建议时段峰值负载 ${Math.round(suggestedMetrics.peakUtilization * 100)}%`);
  if (dailyCapacityStatus === 'tight') reviewReasons.push(`建议时段仅 ${suggestedMetrics.availableWorkingDays}/${duration} 个工作日有足够空余`);
  if (dailyCapacityStatus === 'overloaded') reviewReasons.push(`建议时段每日空余不足，最低仅 ${suggestedMetrics.minimumAvailableHours.toFixed(1)} 小时`);
  if (selectedCapacity && suggestedConflictCount > selectedCapacity.maxParallelTasks) reviewReasons.push(`建议时段并行任务 ${suggestedConflictCount} 项，超过 WIP 上限 ${selectedCapacity.maxParallelTasks} 项`);
  if (parentDeadlineStatus === 'late') reviewReasons.push('建议完成时间晚于父需求截止日期');
  if (dependency.unresolved.length > 0) reviewReasons.push(`前置任务尚未排期：${dependency.unresolved.slice(0, 2).join('、')}`);
  if (selectedStaffing?.requiresReview) reviewReasons.push(`${selectedStaffing.label}方案需要确认模块协作与交接`);
  const assigneeChanged = !!selectedResource && selectedResource.id !== currentResource?.id;
  const scheduleChanged = !sameDay(task.startDate, startDate) || !sameDay(task.endDate, endDate);
  const alternatives: TapdScheduleAlternative[] = candidates
    .filter(candidate => candidate.resource.id !== selectedResource?.id)
    .slice(0, 2)
    .map(candidate => {
      const alternativeDuration = taskDurationDays(task, effort.hours, candidate.dailyHours, 20, effectiveCalendar);
      const alternativeDailyHours = effort.hours / alternativeDuration;
      const [alternativeStart, alternativeEnd, alternativeMetrics] = findSuggestedPeriod(
        candidate.resource,
        normalizedTask,
        normalizedTasks,
        baseStart,
        alternativeDuration,
        alternativeDailyHours,
        scheduleScenario,
        context,
      );
      return {
        resource: candidate.resource,
        startDate: alternativeStart,
        endDate: alternativeEnd,
        peakUtilization: alternativeMetrics.peakUtilization,
        dailyCapacityStatus: getDailyCapacityStatus(alternativeMetrics, alternativeDuration),
        availableWorkingDays: alternativeMetrics.availableWorkingDays,
      };
    });
  const decision = getTapdScheduleDecision({
    resource: selectedResource,
    requiresReview: reviewReasons.length > 0,
    assigneeChanged,
    scheduleChanged,
  });
  const reasons: string[] = [];
  if (selectedStaffing?.assignment) reasons.push(`${selectedStaffing.label}，模块投入 ${Math.round(selectedStaffing.allocationRatio * 100)}%`);
  else if (selectedStaffing?.configured) reasons.push('当前为跨模块临时支援，不属于固定阵容');
  else if (selectedStaffing?.label) reasons.push(selectedStaffing.label);
  if (assigneeChanged) reasons.push(`同岗位候选中容量更合适（峰值 ${Math.round(suggestedMetrics.peakUtilization * 100)}%）`);
  else if (selectedResource) reasons.push(`保留当前处理人，建议时段峰值负载 ${Math.round(suggestedMetrics.peakUtilization * 100)}%`);
  if (!task.startDate || !task.endDate) reasons.push(`按 ${effort.hours} 小时 / ${duration} 个工作日补齐排期`);
  else if (currentEnd < todayStart) reasons.push(`原排期已过期，按原工期顺延`);
  else if (suggestedConflictCount < currentConflictCount) reasons.push(`并行任务由 ${currentConflictCount} 项降至 ${suggestedConflictCount} 项`);
  if (!selectedResource) reasons.push('暂无匹配岗位人员，需在 TAPD 手动指定');
  if (parentDeadlineStatus === 'late') reasons.push('建议排期将突破父需求截止日期');
  if (dependency.readyAt) reasons.push(`已避让前置任务，最早从 ${dependency.readyAt.toLocaleDateString('zh-CN')} 开始`);

  let confidence = 100;
  if (!selectedResource) confidence -= 45;
  if (!task.estimatedHours || task.estimatedHours <= 0) confidence -= 20;
  if (!expectedStage) confidence -= 20;
  if (parentDeadlineStatus === 'late') confidence -= 25;
  if (suggestedMetrics.peakUtilization > 0.85) confidence -= Math.min(25, Math.round((suggestedMetrics.peakUtilization - 0.85) * 100));
  if (dailyCapacityStatus === 'tight') confidence -= 15;
  if (dailyCapacityStatus === 'overloaded') confidence -= 25;
  if (selectedCapacity && suggestedConflictCount > selectedCapacity.maxParallelTasks) confidence -= 25;
  if (dependency.unresolved.length) confidence -= 30;
  if (tags.includes('blocked')) confidence -= 20;
  if (selectedStaffing) confidence -= selectedStaffing.confidencePenalty;
  confidence = Math.max(10, confidence);
  const confidenceLevel = confidence >= 80 ? 'high' : confidence >= 60 ? 'medium' : 'low';

  return {
    resource: selectedResource,
    startDate,
    endDate,
    currentConflictCount,
    suggestedConflictCount,
    assigneeChanged,
    scheduleChanged,
    reasons,
    stage: expectedStage,
    durationDays: duration,
    parentDeadline,
    parentDeadlineStatus,
    requiresReview: reviewReasons.length > 0,
    reviewReasons: [...new Set(reviewReasons)],
    confidence,
    confidenceLevel,
    estimatedHours: effort.hours,
    estimateSource: effort.source,
    effectiveDailyHours: selectedDailyHours,
    currentPeakUtilization: currentMetrics.peakUtilization,
    peakUtilization: suggestedMetrics.peakUtilization,
    capacitySource: selectedResource && scheduleScenario.capacityByResourceId.has(selectedResource.id || 0) ? 'configured' : 'default',
    minimumAvailableHours: suggestedMetrics.minimumAvailableHours,
    availableWorkingDays: suggestedMetrics.availableWorkingDays,
    dailyCapacityStatus,
    decision,
    alternatives,
    staffingRole: selectedStaffing?.role,
    staffingLabel: selectedStaffing?.label,
    moduleConfigured: selectedStaffing?.configured,
    allocationRatio: selectedStaffing?.allocationRatio,
    reviewRatio: selectedStaffing?.reviewRatio,
  };
}

/** Build suggestions as one scenario so earlier recommendations reserve capacity for later tasks. */
export function buildBatchTapdScheduleSuggestions(
  items: TapdPlanningItem[],
  tasks: Task[],
  resources: Resource[],
  today: Date = new Date(),
  capacities: ResourceCapacity[] = [],
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
  moduleStaffingAssignments: ModuleStaffingAssignment[] = [],
): Map<number, TapdScheduleSuggestion> {
  const result = new Map<number, TapdScheduleSuggestion>();
  const planningResources = dedupeResourcesForDisplay(resources);
  const scenarioTasks = tasks.map(task => task.assigneeIds?.length
    ? { ...task, assigneeIds: canonicalizeResourceIds(task.assigneeIds, resources) }
    : task);
  const planningContext = buildTapdPlanningContext(scenarioTasks);
  const itemById = new Map(items.map(item => [item.task.id, item]).filter(([id]) => id !== undefined) as Array<[number, TapdPlanningItem]>);
  const indegree = new Map<number, number>();
  const dependents = new Map<number, number[]>();
  itemById.forEach((item, id) => {
    const internalDependencies = (item.task.dependencies || []).filter(dependencyId => itemById.has(dependencyId));
    indegree.set(id, internalDependencies.length);
    internalDependencies.forEach(dependencyId => {
      const bucket = dependents.get(dependencyId) || [];
      bucket.push(id);
      dependents.set(dependencyId, bucket);
    });
  });
  const ready: TapdPlanningItem[] = [...itemById.values()].filter(item => indegree.get(item.task.id!) === 0);
  const ordered: TapdPlanningItem[] = [];
  const sortByPriority = (left: TapdPlanningItem, right: TapdPlanningItem) => right.score - left.score || (left.task.endDate?.getTime() || Infinity) - (right.task.endDate?.getTime() || Infinity);
  while (ready.length > 0) {
    ready.sort(sortByPriority);
    const next = ready.shift()!;
    ordered.push(next);
    (dependents.get(next.task.id!) || []).forEach(dependentId => {
      const nextDegree = (indegree.get(dependentId) || 0) - 1;
      indegree.set(dependentId, nextDegree);
      if (nextDegree === 0) ready.push(itemById.get(dependentId)!);
    });
  }
  // Keep cyclic or malformed dependency groups visible instead of silently dropping them.
  if (ordered.length < itemById.size) {
    [...itemById.values()]
      .filter(item => !ordered.some(existing => existing.task.id === item.task.id))
      .sort(sortByPriority)
      .forEach(item => ordered.push(item));
  }
  ordered.forEach(item => {
    if (!item.task.id) return;
    const suggestion = buildTapdScheduleSuggestion(
      item.task,
      item.tags,
      scenarioTasks,
      resources,
      today,
      capacities,
      createScheduleScenario(scenarioTasks, planningResources, capacities, today, calendarConfig),
      planningContext,
      calendarConfig,
      moduleStaffingAssignments,
    );
    result.set(item.task.id, suggestion);
    if (!suggestion.resource) return;
    const scheduledTask: Task = {
      ...item.task,
      startDate: suggestion.startDate,
      endDate: suggestion.endDate,
      assigneeIds: [suggestion.resource.id!],
      status: item.task.status === 'done' ? 'todo' : item.task.status,
    };
    const scenarioIndex = scenarioTasks.findIndex(task => task.id === item.task.id);
    if (scenarioIndex >= 0) scenarioTasks[scenarioIndex] = scheduledTask;
    else scenarioTasks.push(scheduledTask);
    replaceTaskInPlanningContext(planningContext, item.task.id, scheduledTask);
  });
  return result;
}

/**
 * Generate one complete plan for a demand group. Only leaf planning items are
 * accepted; the batch scheduler then reserves each suggested slot in dependency
 * order so later work cannot consume capacity before its predecessors finish.
 */
export function buildDemandSchedulePlan(
  demand: Task,
  items: TapdPlanningItem[],
  tasks: Task[],
  resources: Resource[],
  today: Date = new Date(),
  capacities: ResourceCapacity[] = [],
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
  moduleStaffingAssignments: ModuleStaffingAssignment[] = [],
): TapdDemandSchedulePlan {
  const hierarchy = buildTaskHierarchyIndex(tasks);
  const groupItems = items.filter(item => findDemandForTask(item.task, tasks, hierarchy).id === demand.id);
  const suggestions = buildBatchTapdScheduleSuggestions(groupItems, tasks, resources, today, capacities, calendarConfig, moduleStaffingAssignments);
  const orderedItems = [...groupItems].sort((left, right) => {
    const leftSuggestion = left.task.id ? suggestions.get(left.task.id) : undefined;
    const rightSuggestion = right.task.id ? suggestions.get(right.task.id) : undefined;
    return (leftSuggestion?.startDate.getTime() || Infinity) - (rightSuggestion?.startDate.getTime() || Infinity)
      || right.score - left.score;
  });
  const groupIds = new Set(groupItems.map(item => item.task.id).filter((id): id is number => id !== undefined));
  const unresolvedDependencies: TapdDemandSchedulePlan['unresolvedDependencies'] = [];
  groupItems.forEach(item => {
    (item.task.dependencies || []).forEach(dependencyId => {
      if (groupIds.has(dependencyId)) return;
      const dependency = tasks.find(candidate => candidate.id === dependencyId);
      if (!dependency || (!dependency.endDate && !isTaskTerminal(dependency))) {
        unresolvedDependencies.push({ task: item.task, dependencyId, dependencyTitle: dependency?.title });
      }
    });
  });
  const ranges = [...suggestions.values()];
  const startTimes = ranges.map(suggestion => suggestion.startDate.getTime());
  const endTimes = ranges.map(suggestion => suggestion.endDate.getTime());
  return {
    demand,
    orderedItems,
    suggestions,
    unresolvedDependencies,
    blockedByCapacity: ranges.filter(suggestion => suggestion.dailyCapacityStatus === 'overloaded').length,
    startDate: startTimes.length ? new Date(Math.min(...startTimes)) : undefined,
    endDate: endTimes.length ? new Date(Math.max(...endTimes)) : undefined,
  };
}

/** Build a TAPD-first planning queue from leaf tasks, using the same risk rules as the Gantt view. */
export function buildTapdPlanningItems(
  tasks: Task[],
  resources: Resource[],
  today: Date = new Date(),
  _calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
): TapdPlanningItem[] {
  const context = buildTaskRiskContext(tasks, resources);
  const seenTaskKeys = new Set<string>();

  return tasks.flatMap(task => {
    if (!task.id || context.parentIds.has(task.id) || isTaskTerminal(task) || task.status === 'paused') return [];
    if (!task.tapdId && !task.externalUrl && task.syncSource !== 'tapd' && task.syncSource !== 'tapd-import') return [];
    // Program integration, development and audio are cross-pipeline checkpoints.
    // They may block a UIStory, but their staffing is owned outside the UX pipeline.
    if (relatedCheckpointLabel(task, resources)) return [];
    const taskKey = logicalTaskKey(task);
    if (seenTaskKeys.has(taskKey)) return [];
    seenTaskKeys.add(taskKey);

    const assessed = assessTaskRisk(task, tasks, resources, today, context);
    const missingSchedule = !task.startDate || !task.endDate;
    const missingAssignee = !hasTaskAssignee(task);
    const reasons = assessed.riskReasons.map(reason => reason.text);
    const tags: TapdPlanningItem['tags'] = assessed.riskReasons.map(reason => reason.tag);

    if (missingSchedule) {
      reasons.unshift(`缺少${!task.startDate && !task.endDate ? '开始和结束日期' : !task.startDate ? '开始日期' : '结束日期'}`);
      tags.unshift('unscheduled');
    }
    if (missingAssignee) {
      reasons.push('未匹配到处理人');
      tags.push('unassigned');
    }
    if (reasons.length === 0) return [];

    let level: TapdPlanningItem['level'] = assessed.level === 'none' ? 'medium' : assessed.level;
    if (missingSchedule && task.priority === 'high' && level === 'medium') level = 'high';
    const dateScore = task.endDate
      ? Math.max(0, 30 - Math.max(-30, Math.round((new Date(task.endDate).getTime() - today.getTime()) / 86_400_000)))
      : 0;
    const score = LEVEL_SCORE[level] + (PRIORITY_SCORE[task.priority || ''] || 0) + dateScore;

    const uniqueTags = [...new Set(tags)];
    return [{ task, level, reasons: [...new Set(reasons)], tags: uniqueTags, actionLabel: resolveAction(uniqueTags), score }];
  }).sort((left, right) => right.score - left.score || (left.task.endDate?.getTime() || Infinity) - (right.task.endDate?.getTime() || Infinity));
}

function normalizedWorkitemType(task: Task): string {
  return String(task.tapdWorkitemTypeName || '').trim().toLowerCase().replace(/[\s·_\-—:：]/g, '');
}

function isUiStory(task: Task): boolean {
  const type = normalizedWorkitemType(task);
  return type === 'uistory' || type === 'uistory父需求' || type === 'ui需求';
}

export function findDemandForTask(task: Task, tasks: Task[], hierarchy = buildTaskHierarchyIndex(tasks)): Task {
  let current = task;
  let fallback = task;
  const visited = new Set<number>();
  while (true) {
    const parent = getTaskParent(current, hierarchy);
    if (!parent || parent.projectId !== task.projectId || parent.id === undefined || visited.has(parent.id)) break;
    visited.add(parent.id);
    fallback = parent;
    if (isUiStory(parent)) return parent;
    current = parent;
  }
  return isUiStory(task) ? task : fallback;
}

/** Aggregate leaf risks and external pipeline checkpoints under their parent UIStory. */
export function buildDemandRiskGroups(
  tasks: Task[],
  resources: Resource[],
  today: Date = new Date(),
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
): DemandRiskGroup[] {
  const items = buildTapdPlanningItems(tasks, resources, today, calendarConfig);
  const hierarchy = buildTaskHierarchyIndex(tasks);
  const groups = new Map<string, DemandRiskGroup>();
  const levelRank: Record<Exclude<RiskLevel, 'none'>, number> = { low: 1, medium: 2, high: 3, critical: 4 };

  const ensureGroup = (task: Task): DemandRiskGroup => {
    const demand = findDemandForTask(task, tasks, hierarchy);
    const key = logicalTaskKey(demand);
    let group = groups.get(key);
    if (!group) {
      group = {
        demand,
        level: 'low',
        items: [],
        checkpoints: [],
        overdueCount: 0,
        blockedCount: 0,
        staffingCount: 0,
        summaryReasons: [],
        ownerNames: [],
        nearestDeadline: undefined,
        maxOverdueDays: 0,
        staleDays: undefined,
        escalation: 'normal',
        score: 0,
      };
      groups.set(key, group);
    }
    return group;
  };

  items.forEach(item => {
    const group = ensureGroup(item.task);
    group.items.push(item);
    if (levelRank[item.level] > levelRank[group.level]) group.level = item.level;
    if (item.tags.includes('overdue')) group.overdueCount += 1;
    if (item.tags.includes('blocked') || item.tags.includes('dependency')) group.blockedCount += 1;
    if (item.tags.includes('unassigned') || item.tags.includes('overload') || item.tags.includes('overlap')) group.staffingCount += 1;
    group.score += item.score;
  });

  const seenCheckpoints = new Set<string>();
  tasks.forEach(task => {
    if (!task.id || isTaskTerminal(task) || task.status === 'paused') return;
    const label = relatedCheckpointLabel(task, resources);
    if (!label) return;
    const key = logicalTaskKey(task);
    if (seenCheckpoints.has(key)) return;
    const status = taskStatus(task);
    const overdue = !!task.endDate && startOfDay(task.endDate) < startOfDay(today);
    if (status !== 'blocked' && status !== 'in_progress' && !overdue) return;
    seenCheckpoints.add(key);
    const group = ensureGroup(task);
    group.checkpoints.push({ task, label });
    group.blockedCount += status === 'blocked' ? 1 : 0;
    group.overdueCount += overdue ? 1 : 0;
    const checkpointLevel: DemandRiskGroup['level'] = status === 'blocked' || overdue ? 'high' : 'medium';
    if (levelRank[checkpointLevel] > levelRank[group.level]) group.level = checkpointLevel;
    group.score += LEVEL_SCORE[checkpointLevel] + (overdue ? 30 : 10);
  });

  const resourceById = buildCanonicalResourceMap(resources);
  return [...groups.values()].map(group => {
    const reasons: string[] = [];
    if (group.overdueCount) reasons.push(`${group.overdueCount} 项逾期`);
    if (group.blockedCount) reasons.push(`${group.blockedCount} 项卡点/依赖`);
    if (group.staffingCount) reasons.push(`${group.staffingCount} 项人员或并行风险`);
    if (group.checkpoints.length) reasons.push(`${group.checkpoints.length} 个跨管线卡点`);
    const unscheduled = group.items.filter(item => item.tags.includes('unscheduled')).length;
    if (unscheduled) reasons.push(`${unscheduled} 项待排期`);
    const groupTasks = [...group.items.map(item => item.task), ...group.checkpoints.map(item => item.task)];
    const owners = new Set<string>();
    groupTasks.forEach(task => {
      (task.assigneeIds || []).forEach(id => {
        const resource = resourceById.get(id);
        if (resource) owners.add(formatResourceShortName(resource));
      });
      String(task.tapdOwner || '').split(/[;,，；]/).map(value => value.trim()).filter(Boolean).forEach(value => owners.add(value));
    });
    const deadlines = groupTasks.map(task => task.endDate).filter((date): date is Date => !!date).sort((a, b) => a.getTime() - b.getTime());
    const maxOverdueDays = deadlines.reduce((max, deadline) => Math.max(max, Math.floor((startOfDay(today).getTime() - startOfDay(deadline).getTime()) / 86_400_000)), 0);
    const latestUpdate = groupTasks.map(task => Number(task.updatedAt || 0)).filter(Boolean).sort((a, b) => b - a)[0];
    const staleDays = latestUpdate ? Math.max(0, Math.floor((startOfDay(today).getTime() - startOfDay(new Date(latestUpdate)).getTime()) / 86_400_000)) : undefined;
    const ownerNames = [...owners].slice(0, 4);
    const escalation: DemandRiskGroup['escalation'] = group.blockedCount > 0 || maxOverdueDays >= 3
      ? 'escalate'
      : maxOverdueDays > 0 || ownerNames.length === 0 || (staleDays !== undefined && staleDays >= 3)
        ? 'watch'
        : 'normal';
    if (maxOverdueDays > 0) reasons.push(`最长逾期 ${maxOverdueDays} 天`);
    if (staleDays !== undefined && staleDays >= 3) reasons.push(`${staleDays} 天未更新`);
    return { ...group, summaryReasons: [...new Set(reasons)], ownerNames, nearestDeadline: deadlines[0], maxOverdueDays, staleDays, escalation, score: group.score + maxOverdueDays * 5 };
  }).filter(group => group.items.length > 0 || group.checkpoints.length > 0)
    .sort((left, right) => {
      const escalationRank = { normal: 0, watch: 1, escalate: 2 };
      return escalationRank[right.escalation] - escalationRank[left.escalation] || levelRank[right.level] - levelRank[left.level] || right.score - left.score;
    });
}

export function latestTapdSyncAt(tasks: Task[]): number | null {
  const timestamps = tasks
    .filter(task => task.tapdId || task.syncSource === 'tapd' || task.syncSource === 'tapd-import')
    .map(task => Number(task.syncedAt || 0))
    .filter(value => Number.isFinite(value) && value > 0);
  return timestamps.length ? Math.max(...timestamps) : null;
}

export function formatTapdAdjustmentChecklist(items: TapdPlanningItem[], resources: Resource[]): string {
  const resourceById = buildCanonicalResourceMap(resources);
  const lines = ['# TAPD 排期调整清单', '', `共 ${items.length} 项，按当前风险优先级排列。`, ''];
  items.forEach((item, index) => {
    const assignees = (item.task.assigneeIds || [])
      .map(id => resourceById.get(id))
      .filter((resource): resource is Resource => Boolean(resource))
      .map(formatResourceShortName)
      .join('、') || '未匹配处理人';
    const priority = item.task.tapdPriorityLabel || (item.task.priority === 'high' ? 'P0' : item.task.priority === 'medium' ? 'P1' : item.task.priority === 'low' ? 'P2' : '无');
    const suggestion = item.suggestion;
    const decision = suggestion ? (suggestion.decision || getTapdScheduleDecision(suggestion)) : 'manual';
    lines.push(
      `${index + 1}. [${priority}] ${item.task.title}`,
      `   - 排期结论：${getTapdScheduleDecisionLabel(decision)}`,
      `   - 问题：${item.reasons.join('；')}`,
      `   - 建议动作：${item.actionLabel}`,
      `   - 当前处理人：${assignees}`,
      `   - 当前排期：${item.task.startDate ? item.task.startDate.toLocaleDateString('zh-CN') : '未排期'} → ${item.task.endDate ? item.task.endDate.toLocaleDateString('zh-CN') : '未排期'}`,
      `   - 建议处理人：${suggestion?.resource ? formatResourceShortName(suggestion.resource) : '待人工指定'}`,
      `   - 建议排期：${suggestion ? `${suggestion.startDate.toLocaleDateString('zh-CN')} → ${suggestion.endDate.toLocaleDateString('zh-CN')}` : '待评估'}`,
      `   - 建议置信度：${suggestion ? `${suggestion.confidence}%` : '待评估'}`,
      `   - 调整依据：${suggestion?.reasons.join('；') || '需结合当前负载人工确认'}`,
      `   - 替代方案：${suggestion?.alternatives?.length ? suggestion.alternatives.map(alternative => `${formatResourceShortName(alternative.resource)} ${alternative.startDate.toLocaleDateString('zh-CN')} → ${alternative.endDate.toLocaleDateString('zh-CN')}`).join('；') : '暂无可验证替代方案'}`,
      `   - TAPD：${item.task.externalUrl || item.task.tapdId || '无链接'}`,
      '',
    );
  });
  return lines.join('\n').trim();
}
