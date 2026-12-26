import { describe, expect, it } from 'vitest';
import type { ModuleStaffingAssignment, Resource, ResourceCapacity, Task } from '../types';
import { calculateStaffingAvailability, getModuleStaffingMatch, getModuleStageAssignments, isModuleStaffingActive, isStaffingAssignmentCompatible, normalizeModuleName } from './moduleStaffingService';
import { buildTapdScheduleSuggestion } from './tapdPlanningAssistant';

const day = new Date('2026-12-26T09:00:00');

function assignment(overrides: Partial<ModuleStaffingAssignment> = {}): ModuleStaffingAssignment {
  return {
    id: 1,
    projectId: 7,
    moduleName: '战斗系统',
    stage: 'interaction',
    resourceId: 2,
    role: 'primary',
    allocationRatio: 0.8,
    reviewRatio: 0.1,
    active: true,
    updatedAt: 1,
    ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 10,
    projectId: 7,
    title: '【交互设计】战斗入口优化',
    module: '战斗系统',
    status: 'todo',
    priority: 'medium',
    assigneeIds: [],
    estimatedHours: 8,
    ...overrides,
  } as Task;
}

describe('module staffing rules', () => {
  it('normalizes module names and respects effective dates', () => {
    expect(normalizeModuleName('  战斗  系统 ')).toBe('战斗 系统');
    expect(isModuleStaffingActive(assignment({ effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }), day)).toBe(true);
    expect(isModuleStaffingActive(assignment({ effectiveTo: '2026-12-20' }), day)).toBe(false);
  });

  it('returns only active assignments for the matching project, module and stage', () => {
    const values = [
      assignment(),
      assignment({ id: 2, projectId: 8 }),
      assignment({ id: 3, stage: 'ui_design' }),
      assignment({ id: 4, active: false }),
    ];
    expect(getModuleStageAssignments(values, 7, '战斗系统', 'interaction', day).map(item => item.id)).toEqual([1]);
  });

  it('distinguishes fixed ownership from cross-module support', () => {
    const owner = { id: 2, name: '固定交互', role: 'UX设计', type: 'internal' } as Resource;
    const outsider = { id: 1, name: '临时支援', role: 'UX设计', type: 'internal' } as Resource;
    const values = [assignment()];
    expect(getModuleStaffingMatch(task(), 'interaction', owner, values, day)).toMatchObject({
      label: '固定交互负责人',
      scoreBonus: 180,
      requiresReview: false,
      allocationRatio: 0.8,
    });
    expect(getModuleStaffingMatch(task(), 'interaction', outsider, values, day)).toMatchObject({
      label: '跨模块临时支援',
      requiresReview: true,
    });
  });

  it('prefers the configured interaction owner over an equally available outsider', () => {
    const resources: Resource[] = [
      { id: 1, name: '临时支援', role: 'UX设计', type: 'internal' } as Resource,
      { id: 2, name: '固定交互', role: 'UX设计', type: 'internal' } as Resource,
    ];
    const source = task();
    const suggestion = buildTapdScheduleSuggestion(
      source,
      ['unscheduled'],
      [source],
      resources,
      day,
      [],
      undefined,
      undefined,
      undefined,
      [assignment()],
    );
    expect(suggestion.resource?.id).toBe(2);
    expect(suggestion.staffingLabel).toBe('固定交互负责人');
    expect(suggestion.moduleConfigured).toBe(true);
    expect(suggestion.effectiveDailyHours).toBeCloseTo(5.12);
  });

  it('calculates module-specific free capacity instead of exposing the whole workday', () => {
    const owner = { id: 2, name: '固定交互', role: 'UX设计', type: 'internal' } as Resource;
    const capacities: ResourceCapacity = { resourceId: 2, dailyCapacity: 1, capacityFactor: 1, availabilityRatio: 1, maxParallelTasks: 2, updatedAt: 1 };
    const busy = task({ id: 11, assigneeIds: [2], estimatedHours: 2, startDate: new Date('2026-12-28'), endDate: new Date('2026-12-28') });
    const result = calculateStaffingAvailability(owner, [busy], capacities, 0.5, day, undefined, 10);
    expect(result.nextAvailableDate?.toDateString()).toBe(new Date('2026-12-28').toDateString());
    expect(result.nextAvailableHours).toBe(2);
    expect(result.availableHoursNext10Days).toBe(38);
  });

  it('keeps visual primary/secondary roles in the internal pool and base support in the base pool', () => {
    const internal = { id: 2, name: '正子视觉', role: 'UI设计', type: 'internal' } as Resource;
    const base = { id: 3, name: '基地视觉', role: 'UI设计', type: 'base' } as Resource;
    expect(isStaffingAssignmentCompatible(assignment({ stage: 'ui_design', role: 'primary' }), internal)).toBe(true);
    expect(isStaffingAssignmentCompatible(assignment({ stage: 'ui_design', role: 'secondary' }), base)).toBe(false);
    expect(isStaffingAssignmentCompatible(assignment({ stage: 'ui_design', role: 'base_pool' }), base)).toBe(true);
    expect(isStaffingAssignmentCompatible(assignment({ stage: 'ui_design', role: 'base_pool' }), internal)).toBe(false);
    expect(getModuleStaffingMatch(
      task({ title: '【视觉设计】战斗界面' }),
      'ui_design',
      base,
      [assignment({ stage: 'ui_design', resourceId: 3, role: 'primary' })],
      day,
    )).toMatchObject({ label: '跨模块临时支援', requiresReview: true });
  });

  it('marks visual base-pool support for confirmation', () => {
    const base = { id: 3, name: '基地视觉', role: 'UI设计', type: 'base' } as Resource;
    const values = [assignment({ stage: 'ui_design', resourceId: 3, role: 'base_pool', allocationRatio: 1 })];
    const match = getModuleStaffingMatch(task({ title: '【视觉设计】战斗界面', assigneeIds: [3] }), 'ui_design', base, values, day);
    expect(match).toMatchObject({ label: '视觉基地支援', requiresReview: true, confidencePenalty: 30 });
  });
});
