import type { ModuleStaffingAssignment, ModuleStaffingRole, ProjectCalendarConfig, Resource, ResourceCapacity, Task, UxStage } from '../types';
import { DEFAULT_PROJECT_CALENDAR, getNextWorkingDays, isWorkingDay } from '../utils/dateUtils';
import { getEffectiveDailyCapacity, getResourceAvailability, mergeCapacity } from './capacityService';
import { taskHoursPerWorkingDay } from './schedulingKernel';
import { getActiveLeafTasks } from '../utils/taskHierarchy';
import { getTaskAssigneeIds } from '../utils/taskAssignee';

export interface ModuleStaffingMatch {
  configured: boolean;
  assignment?: ModuleStaffingAssignment;
  role?: ModuleStaffingRole;
  label: string;
  scoreBonus: number;
  confidencePenalty: number;
  requiresReview: boolean;
  allocationRatio: number;
  reviewRatio: number;
}

export const MODULE_STAFFING_ROLE_LABEL: Record<ModuleStaffingRole, string> = {
  primary: '正负责人',
  secondary: '子负责人',
  backup: '备援负责人',
  base_pool: '基地支援',
};

export function normalizeModuleName(value?: string): string {
  return (value || '').trim().replace(/\s+/g, ' ').toLocaleLowerCase('zh-CN');
}

export function isModuleStaffingActive(assignment: ModuleStaffingAssignment, day: Date = new Date()): boolean {
  if (!assignment.active) return false;
  const dayValue = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  if (assignment.effectiveFrom) {
    const start = new Date(`${assignment.effectiveFrom}T00:00:00`).getTime();
    if (Number.isFinite(start) && dayValue < start) return false;
  }
  if (assignment.effectiveTo) {
    const end = new Date(`${assignment.effectiveTo}T23:59:59`).getTime();
    if (Number.isFinite(end) && dayValue > end) return false;
  }
  return true;
}

export function getModuleStageAssignments(
  assignments: ModuleStaffingAssignment[],
  projectId: number,
  moduleName: string | undefined,
  stage: UxStage | undefined,
  day: Date = new Date(),
): ModuleStaffingAssignment[] {
  const normalizedModule = normalizeModuleName(moduleName);
  if (!normalizedModule || !stage) return [];
  return assignments
    .filter(assignment => assignment.projectId === projectId)
    .filter(assignment => assignment.stage === stage)
    .filter(assignment => normalizeModuleName(assignment.moduleName) === normalizedModule)
    .filter(assignment => isModuleStaffingActive(assignment, day))
    .sort((left, right) => staffingRoleOrder(left.role) - staffingRoleOrder(right.role) || left.resourceId - right.resourceId);
}

export function isStaffingAssignmentCompatible(
  assignment: Pick<ModuleStaffingAssignment, 'stage' | 'role'>,
  resource: Pick<Resource, 'type'>,
): boolean {
  const resourceType = resource.type || 'internal';
  if (assignment.stage === 'ui_design') {
    return assignment.role === 'base_pool' ? resourceType === 'base' : resourceType === 'internal';
  }
  if (assignment.stage === 'interaction') return resourceType === 'internal';
  return resourceType !== 'cp';
}

export function getModuleStaffingMatch(
  task: Task,
  stage: UxStage | undefined,
  resource: Resource,
  assignments: ModuleStaffingAssignment[],
  day: Date = new Date(),
): ModuleStaffingMatch {
  const moduleAssignments = getModuleStageAssignments(assignments, task.projectId, task.module, stage, day);
  if (!task.module || !stage || moduleAssignments.length === 0) {
    return {
      configured: false,
      label: task.module && stage ? '模块尚未配置固定阵容' : '任务模块或岗位待确认',
      scoreBonus: 0,
      confidencePenalty: task.module && stage ? 10 : 0,
      requiresReview: false,
      allocationRatio: 1,
      reviewRatio: 0,
    };
  }

  const assignment = moduleAssignments.find(item => item.resourceId === resource.id);
  if (!assignment || !isStaffingAssignmentCompatible(assignment, resource)) {
    return {
      configured: true,
      label: '跨模块临时支援',
      scoreBonus: -140,
      confidencePenalty: 25,
      requiresReview: true,
      allocationRatio: 1,
      reviewRatio: 0,
    };
  }

  const allocationRatio = clampRatio(assignment.allocationRatio, 1);
  const reviewRatio = clampRatio(assignment.reviewRatio, 0);
  const role = assignment.role;
  const primaryExists = moduleAssignments.some(item => item.role === 'primary');
  const stageLabel = stage === 'interaction' ? '交互' : stage === 'ui_design' ? '视觉' : '岗位';
  const labels: Record<ModuleStaffingRole, string> = {
    primary: stage === 'interaction' ? '固定交互负责人' : '视觉正负责人',
    secondary: '视觉子负责人',
    backup: `${stageLabel}备援负责人`,
    base_pool: '视觉基地支援',
  };
  const scoreBonus: Record<ModuleStaffingRole, number> = {
    primary: 180,
    secondary: 125,
    backup: 85,
    base_pool: 60,
  };
  const confidencePenalty: Record<ModuleStaffingRole, number> = {
    primary: 0,
    secondary: primaryExists ? 5 : 15,
    backup: 10,
    base_pool: primaryExists ? 15 : 30,
  };

  return {
    configured: true,
    assignment,
    role,
    label: labels[role],
    scoreBonus: scoreBonus[role],
    confidencePenalty: confidencePenalty[role],
    requiresReview: role === 'backup' || role === 'base_pool' || (role === 'secondary' && !primaryExists),
    allocationRatio,
    reviewRatio,
  };
}

export function staffingRoleOrder(role: ModuleStaffingRole): number {
  return role === 'primary' ? 0 : role === 'secondary' ? 1 : role === 'backup' ? 2 : 3;
}

export interface StaffingAvailability {
  nextAvailableDate?: Date;
  nextAvailableHours: number;
  availableHoursNext10Days: number;
  status: 'available' | 'tight' | 'full' | 'unavailable';
}

/**
 * Estimate the first meaningful free slot for one configured module member.
 * Capacity is restricted by both the member's global capacity and the module
 * allocation ratio, so a 50% module commitment cannot masquerade as a full day.
 */
export function calculateStaffingAvailability(
  resource: Resource,
  tasks: Task[],
  capacity: ResourceCapacity | undefined,
  allocationRatio: number,
  today: Date = new Date(),
  calendarConfig: ProjectCalendarConfig = DEFAULT_PROJECT_CALENDAR,
  horizonDays = 42,
): StaffingAvailability {
  if (!resource.id || resource.status === 'departed') {
    return { nextAvailableHours: 0, availableHoursNext10Days: 0, status: 'unavailable' };
  }
  const mergedCapacity = mergeCapacity(resource, capacity);
  const leafTasks = getActiveLeafTasks(tasks).filter(task => getTaskAssigneeIds(task).includes(resource.id!));
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const workingDays = getNextWorkingDays(start, horizonDays, calendarConfig);
  let nextAvailableDate: Date | undefined;
  let nextAvailableHours = 0;
  let availableHoursNext10Days = 0;
  let countedWorkingDays = 0;

  workingDays.forEach(day => {
    if (!isWorkingDay(day, calendarConfig)) return;
    const availability = getResourceAvailability(resource, day);
    const moduleCapacityHours = getEffectiveDailyCapacity(mergedCapacity)
      * availability.capacityMultiplier
      * Math.max(0.05, Math.min(1, allocationRatio || 1))
      * 8;
    const scheduledHours = leafTasks
      .filter(task => task.startDate && task.endDate)
      .filter(task => new Date(task.startDate!).setHours(0, 0, 0, 0) <= day.getTime() && new Date(task.endDate!).setHours(0, 0, 0, 0) >= day.getTime())
      .reduce((sum, task) => sum + taskHoursPerWorkingDay(task, calendarConfig), 0);
    const freeHours = Math.max(0, moduleCapacityHours - scheduledHours);
    if (!nextAvailableDate && freeHours >= 2) {
      nextAvailableDate = new Date(day);
      nextAvailableHours = freeHours;
    }
    if (countedWorkingDays < 10) {
      availableHoursNext10Days += freeHours;
      countedWorkingDays += 1;
    }
  });

  const roundedAvailableHours = Math.round(availableHoursNext10Days * 10) / 10;
  const status = !nextAvailableDate
    ? 'full'
    : roundedAvailableHours >= 24
      ? 'available'
      : roundedAvailableHours >= 8
        ? 'tight'
        : 'full';
  return {
    nextAvailableDate,
    nextAvailableHours: Math.round(nextAvailableHours * 10) / 10,
    availableHoursNext10Days: roundedAvailableHours,
    status,
  };
}

function clampRatio(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0.05, Math.min(1, value));
}
