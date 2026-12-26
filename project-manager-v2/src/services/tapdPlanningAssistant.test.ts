import { describe, expect, it } from 'vitest';
import type { Resource, ResourceCapacity, Task } from '../types';
import { assessTapdScheduleReadiness, buildBatchTapdScheduleSuggestions, buildDemandRiskGroups, buildDemandSchedulePlan, buildTapdPlanningItems, buildTapdPlanningSummary, buildTapdScheduleSuggestion, formatTapdAdjustmentChecklist, getTapdScheduleDecision, getTapdScheduleDecisionLabel, latestTapdSyncAt } from './tapdPlanningAssistant';
import { resourceStage } from './uxStageView';

const task = (id: number, overrides: Partial<Task> = {}): Task => ({
  id,
  title: `任务${id}`,
  status: 'todo',
  priority: 'medium',
  progress: 0,
  dependencies: [],
  type: 'task',
  projectId: 1,
  tapdId: String(id),
  externalUrl: `https://tapd.example/story/${id}`,
  ...overrides,
});

describe('buildTapdPlanningItems', () => {
  const resources: Resource[] = [{ id: 1, name: '设计师', role: 'UI设计', type: 'internal' } as Resource];
  const today = new Date('2026-09-28T09:00:00');

  it('prioritizes overdue TAPD work ahead of unscheduled work and excludes parent rows', () => {
    const tasks = [
      task(1, { title: '父需求', startDate: new Date('2026-09-01'), endDate: new Date('2026-09-30') }),
      task(2, { parentId: 1, assigneeIds: [1], startDate: new Date('2026-09-20'), endDate: new Date('2026-09-25'), status: 'in_progress' }),
      task(3, { priority: 'high', assigneeIds: [1] }),
    ];

    const result = buildTapdPlanningItems(tasks, resources, today);
    expect(result.map(item => item.task.id)).toEqual([2, 3]);
    expect(result[0].tags).toContain('overdue');
    expect(result[1].actionLabel).toBe('补充 TAPD 排期');
  });

  it('ignores completed and local-only tasks', () => {
    const result = buildTapdPlanningItems([
      task(1, { status: 'done' }),
      task(2, { tapdId: undefined, externalUrl: undefined, syncSource: 'local' }),
    ], resources, today);
    expect(result).toEqual([]);
  });

  it('counts only the TAPD child when both parent and child are unscheduled', () => {
    const result = buildTapdPlanningItems([
      task(4, { tapdId: 'parent-4', tapdWorkitemTypeName: 'UIStory' }),
      task(5, { tapdId: 'child-5', tapdParentId: 'parent-4', tapdWorkitemTypeName: 'UI子需求', title: '【视觉设计】子需求' }),
    ], resources, today);

    expect(result.map(item => item.task.id)).toEqual([5]);
    expect(result[0].tags).toContain('unscheduled');
  });

  it('does not count a parent row when only its parent type is available', () => {
    const result = buildTapdPlanningItems([
      task(6, { tapdWorkitemTypeName: 'UIStory', title: '父需求' }),
    ], resources, today);

    expect(result).toEqual([]);
  });

  it('excludes program integration and audio checkpoints from UX assignee risks', () => {
    const result = buildTapdPlanningItems([
      task(10, { title: '【系统】【11月版本】商业化表现优化 - 还原接入', tapdWorkitemTypeName: '开发子需求' }),
      task(11, { title: '爆破手-UI动效接入' }),
      task(12, { title: '环境音效制作', tapdWorkitemTypeName: '音频子需求' }),
      task(13, { title: '【视觉设计】商城图标', tapdWorkitemTypeName: 'UI子需求' }),
    ], resources, today);
    expect(result.map(item => item.task.id)).toEqual([13]);
    expect(result[0].tags).toContain('unassigned');
  });

  it('shows a duplicated TAPD item only once in the planning queue', () => {
    const result = buildTapdPlanningItems([
      task(20, { tapdId: 'same-tapd-item', assigneeIds: [1] }),
      task(21, { tapdId: 'same-tapd-item', assigneeIds: [1] }),
    ], resources, today);
    expect(result).toHaveLength(1);
  });
});

describe('latestTapdSyncAt', () => {
  it('returns the latest TAPD timestamp only', () => {
    expect(latestTapdSyncAt([
      task(1, { syncedAt: 10 }),
      task(2, { syncedAt: 20 }),
      task(3, { tapdId: undefined, externalUrl: undefined, syncSource: 'local', syncedAt: 99 }),
    ])).toBe(20);
  });
});

describe('buildTapdPlanningSummary', () => {
  const today = new Date('2026-09-28T09:00:00');
  const item = (id: number, tags: Array<'overdue' | 'deadline' | 'dependency' | 'overload' | 'overlap' | 'blocked' | 'progress' | 'unscheduled' | 'unassigned'>, overrides: Partial<Task> = {}) => ({
    task: task(id, overrides),
    level: 'high' as const,
    reasons: tags,
    tags,
    actionLabel: '处理风险',
    score: 300,
  });

  it('separates overdue, near-term deadlines, capacity risks and today actions', () => {
    const overdue = item(1, ['overdue'], { endDate: new Date('2026-09-27') });
    const dueSoon = item(2, ['deadline'], { endDate: new Date('2026-10-02') });
    const blocked = item(3, ['blocked', 'unscheduled']);
    const capacity = item(4, ['unscheduled'], { endDate: new Date('2026-10-08') });
    const suggestions = new Map([[4, { dailyCapacityStatus: 'overloaded', startDate: new Date('2026-09-29') } as ReturnType<typeof buildTapdScheduleSuggestion>]]);

    expect(buildTapdPlanningSummary([overdue, dueSoon, blocked, capacity], suggestions, today)).toEqual({
      total: 4,
      unscheduled: 2,
      overdue: 1,
      dueToday: 0,
      dueNext7Days: 1,
      blocked: 1,
      dependency: 0,
      capacityRisk: 1,
      unassigned: 0,
      todayMustHandle: 3,
    });
  });
});

describe('getTapdScheduleDecision', () => {
  it('distinguishes direct scheduling, adjustments and manual review', () => {
    expect(getTapdScheduleDecision({ resource: { id: 1 } as Resource, requiresReview: false, assigneeChanged: false, scheduleChanged: false })).toBe('ready');
    expect(getTapdScheduleDecision({ resource: { id: 1 } as Resource, requiresReview: false, assigneeChanged: true, scheduleChanged: false })).toBe('adjust');
    expect(getTapdScheduleDecision({ resource: { id: 1 } as Resource, requiresReview: true, assigneeChanged: false, scheduleChanged: false })).toBe('manual');
    expect(getTapdScheduleDecisionLabel('adjust')).toBe('需要调整');
  });
});

describe('buildDemandRiskGroups', () => {
  const resources: Resource[] = [{ id: 1, name: '视觉', role: 'UI设计', type: 'internal' } as Resource];
  const today = new Date('2026-09-28T09:00:00');

  it('groups nested UX risks under the UIStory instead of the EPIC', () => {
    const epic = task(100, { title: 'EPIC', tapdWorkitemTypeName: 'EPIC' });
    const story = task(101, { title: '父需求', parentId: 100, tapdWorkitemTypeName: 'UIStory' });
    const container = task(102, { title: '视觉阶段', parentId: 101 });
    const child = task(103, { title: '【视觉设计】商城图标', parentId: 102, assigneeIds: [1] });
    const groups = buildDemandRiskGroups([epic, story, container, child], resources, today);
    expect(groups).toHaveLength(1);
    expect(groups[0].demand.id).toBe(101);
    expect(groups[0].items.map(item => item.task.id)).toEqual([103]);
    expect(groups[0].ownerNames).toEqual(['视觉']);
  });

  it('keeps an active program checkpoint as a parent-demand risk without treating it as UX staffing', () => {
    const story = task(110, { title: '父需求', tapdWorkitemTypeName: 'UIStory' });
    const checkpoint = task(111, {
      title: '程序还原接入',
      parentId: 110,
      tapdWorkitemTypeName: '开发子需求',
      status: 'in_progress',
      startDate: new Date('2026-09-20'),
      endDate: new Date('2026-09-30'),
    });
    const groups = buildDemandRiskGroups([story, checkpoint], resources, today);
    expect(groups).toHaveLength(1);
    expect(groups[0].checkpoints.map(item => item.label)).toEqual(['程序接入']);
    expect(groups[0].staffingCount).toBe(0);
  });

  it('escalates a parent demand when its child has been overdue for three days', () => {
    const story = task(120, { title: '父需求', tapdWorkitemTypeName: 'UIStory' });
    const child = task(121, {
      title: '【视觉设计】逾期任务', parentId: 120, assigneeIds: [1], status: 'in_progress',
      startDate: new Date('2026-09-20'), endDate: new Date('2026-09-24'), updatedAt: new Date('2026-09-23').getTime(),
    });
    const groups = buildDemandRiskGroups([story, child], resources, today);
    expect(groups[0].maxOverdueDays).toBe(4);
    expect(groups[0].escalation).toBe('escalate');
    expect(groups[0].summaryReasons).toContain('最长逾期 4 天');
  });
});

describe('formatTapdAdjustmentChecklist', () => {
  it('creates a TAPD-first checklist with owner, reason and link', () => {
    const source = task(8, { tapdPriorityLabel: 'P0', assigneeIds: [1] });
    const text = formatTapdAdjustmentChecklist([{
      task: source,
      level: 'high',
      reasons: ['缺少结束日期'],
      tags: ['unscheduled'],
      actionLabel: '补充 TAPD 排期',
      score: 340,
      suggestion: {
        resource: { id: 1, name: '设计师', role: 'UI设计', type: 'internal' } as Resource,
        startDate: new Date('2026-09-28'),
        endDate: new Date('2026-09-29'),
        currentConflictCount: 0,
        suggestedConflictCount: 0,
        assigneeChanged: false,
        scheduleChanged: true,
        reasons: ['按 2 个工作日补齐排期'],
        durationDays: 2,
        parentDeadlineStatus: 'unknown',
        requiresReview: false,
        reviewReasons: [],
        confidence: 90,
        confidenceLevel: 'high',
        estimatedHours: 16,
        estimateSource: 'task',
        effectiveDailyHours: 8,
        currentPeakUtilization: 0,
        peakUtilization: 0.5,
        capacitySource: 'default',
      },
    }], [{ id: 1, name: '设计师', role: 'UI设计', type: 'internal' } as Resource]);
    expect(text).toContain('[P0] 任务8');
    expect(text).toContain('当前处理人：设计师');
    expect(text).toContain('建议动作：补充 TAPD 排期');
    expect(text).toContain('建议处理人：设计师');
    expect(text).toContain('调整依据：按 2 个工作日补齐排期');
    expect(text).toContain('建议置信度：90%');
    expect(text).toContain('https://tapd.example/story/8');
  });
});

describe('buildTapdScheduleSuggestion', () => {
  const today = new Date('2026-09-28T09:00:00');

  it('keeps CP work within CP suppliers and chooses the lower-load matching role', () => {
    const resources: Resource[] = [
      { id: 1, name: '内部设计', role: 'UI设计', type: 'internal' } as Resource,
      { id: 2, name: '供应商甲', role: 'UI设计', type: 'cp' } as Resource,
      { id: 3, name: '供应商乙', role: 'UI设计', type: 'cp' } as Resource,
    ];
    const source = task(10, { title: '界面设计（CP全速）', workCategory: 'cp_follow', assigneeIds: [2], startDate: new Date('2026-09-28'), endDate: new Date('2026-09-29') });
    const busy = task(11, { parentId: 99, assigneeIds: [2], startDate: new Date('2026-09-28'), endDate: new Date('2026-09-30') });
    const suggestion = buildTapdScheduleSuggestion(source, ['overlap'], [source, busy], resources, today);
    expect(suggestion.resource?.id).toBe(3);
    expect(suggestion.resource?.type).toBe('cp');
    expect(suggestion.assigneeChanged).toBe(true);
  });

  it('deduplicates CP workflow accounts before ranking candidates', () => {
    const resources: Resource[] = [
      { id: 20, name: '古藤-预估', role: 'UI设计', type: 'cp', status: 'active', tapdAccount: 'guteng_estimate' } as Resource,
      { id: 21, name: '古藤-定标', role: 'UI设计', type: 'cp', status: 'active', tapdAccount: 'guteng_final' } as Resource,
    ];
    const source = task(19, {
      title: '【视觉设计】界面设计（CP全速）',
      workCategory: 'cp_follow',
      assigneeIds: [21],
      estimatedHours: 8,
    });

    const suggestion = buildTapdScheduleSuggestion(source, ['unscheduled'], [source], resources, today);

    expect(suggestion.resource?.id).toBe(20);
    expect(suggestion.alternatives).toHaveLength(0);
  });

  it('moves an overdue task to the next working period using its original duration', () => {
    const resources: Resource[] = [{ id: 1, name: '设计师', role: 'UI设计', type: 'internal' } as Resource];
    const source = task(12, { assigneeIds: [1], startDate: new Date('2026-09-21'), endDate: new Date('2026-09-22') });
    const suggestion = buildTapdScheduleSuggestion(source, ['overdue'], [source], resources, today);
    expect([suggestion.startDate.getFullYear(), suggestion.startDate.getMonth() + 1, suggestion.startDate.getDate()]).toEqual([2026, 9, 28]);
    expect([suggestion.endDate.getFullYear(), suggestion.endDate.getMonth() + 1, suggestion.endDate.getDate()]).toEqual([2026, 9, 29]);
    expect(suggestion.reasons.join('')).toContain('原排期已过期');
  });

  it('never recommends a motion designer for a visual-design task', () => {
    const resources: Resource[] = [
      { id: 1, name: '当前视觉', role: 'UI设计', type: 'internal' } as Resource,
      { id: 2, name: '空闲动效', role: '动效', type: 'internal' } as Resource,
      { id: 3, name: '空闲视觉', role: 'UI设计', type: 'internal' } as Resource,
    ];
    const source = task(30, {
      title: '【视觉设计】商城图标',
      assigneeIds: [1],
      startDate: new Date('2026-09-28'),
      endDate: new Date('2026-09-29'),
    });
    const busy = task(31, {
      assigneeIds: [1],
      startDate: new Date('2026-09-28'),
      endDate: new Date('2026-09-30'),
    });
    const suggestion = buildTapdScheduleSuggestion(source, ['overlap'], [source, busy], resources, today);
    expect(resourceStage(suggestion.resource!)).toBe('ui_design');
    expect(suggestion.resource?.id).not.toBe(2);
  });

  it('leaves an ambiguous unassigned task for manual role confirmation', () => {
    const resources: Resource[] = [
      { id: 1, name: '视觉', role: 'UI设计', type: 'internal' } as Resource,
      { id: 2, name: '动效', role: '动效', type: 'internal' } as Resource,
    ];
    const source = task(32, { title: '待确认制作任务' });
    const suggestion = buildTapdScheduleSuggestion(source, ['unscheduled', 'unassigned'], [source], resources, today);
    expect(suggestion.resource).toBeUndefined();
    expect(suggestion.reasons.join('')).toContain('手动指定');
    expect(suggestion.confidenceLevel).toBe('low');
  });

  it('requires review when effort is missing and allows a complete same-role task', () => {
    const resources: Resource[] = [{ id: 1, name: '视觉', role: 'UI设计', type: 'internal' } as Resource];
    const incomplete = task(40, { title: '【视觉设计】图标', assigneeIds: [1] });
    const complete = task(41, { title: '【视觉设计】图标', assigneeIds: [1], estimatedHours: 16 });
    expect(assessTapdScheduleReadiness(incomplete, ['unscheduled'], resources).ready).toBe(false);
    expect(assessTapdScheduleReadiness(complete, ['unscheduled'], resources).ready).toBe(true);
  });

  it('marks a suggestion for review when it exceeds its parent deadline', () => {
    const resources: Resource[] = [{ id: 1, name: '视觉', role: 'UI设计', type: 'internal' } as Resource];
    const parent = task(50, { endDate: new Date('2026-09-28') });
    const source = task(51, { title: '【视觉设计】图标', parentId: 50, assigneeIds: [1], estimatedHours: 16 });
    const suggestion = buildTapdScheduleSuggestion(source, ['unscheduled'], [parent, source], resources, today);
    expect(suggestion.parentDeadlineStatus).toBe('late');
    expect(suggestion.requiresReview).toBe(true);
    expect(suggestion.confidence).toBeLessThan(80);
  });

  it('counts one active item when parent rows and duplicate TAPD records overlap the source', () => {
    const resources: Resource[] = [{ id: 1, name: '郭旭阳', role: 'UX设计', type: 'internal' } as Resource];
    const source = task(20, {
      tapdId: 'same-tapd-item',
      parentId: 100,
      assigneeIds: [1],
      startDate: new Date('2026-09-28'),
      endDate: new Date('2026-09-28'),
    });
    const duplicatedCache = task(21, {
      tapdId: 'same-tapd-item',
      parentId: 100,
      assigneeIds: [1],
      startDate: new Date('2026-09-28'),
      endDate: new Date('2026-09-28'),
    });
    const parent = task(100, {
      assigneeIds: [1],
      startDate: new Date('2026-09-01'),
      endDate: new Date('2026-09-30'),
    });

    const suggestion = buildTapdScheduleSuggestion(source, ['deadline'], [source, duplicatedCache, parent], resources, today);
    expect(suggestion.currentConflictCount).toBe(1);
  });

  it('uses configured effective capacity when estimating duration and avoiding overloaded slots', () => {
    const resources: Resource[] = [{ id: 1, name: '半日视觉', role: 'UI设计', type: 'internal' } as Resource];
    const busy = task(61, {
      title: '【视觉设计】当天已有任务',
      assigneeIds: [1],
      estimatedHours: 8,
      startDate: new Date('2026-09-28'),
      endDate: new Date('2026-09-28'),
    });
    const source = task(62, {
      title: '【视觉设计】待排任务',
      assigneeIds: [1],
      estimatedHours: 8,
    });
    const capacities: ResourceCapacity[] = [{
      resourceId: 1,
      dailyCapacity: 1,
      capacityFactor: 1,
      availabilityRatio: 0.5,
      maxParallelTasks: 2,
      updatedAt: 1,
    }];

    const suggestion = buildTapdScheduleSuggestion(source, ['unscheduled'], [busy, source], resources, today, capacities);

    expect(suggestion.effectiveDailyHours).toBe(4);
    expect(suggestion.durationDays).toBe(2);
    expect(suggestion.startDate.toDateString()).toBe(new Date('2026-09-29').toDateString());
    expect(suggestion.peakUtilization).toBe(1);
    expect(suggestion.capacitySource).toBe('configured');
    expect(suggestion.dailyCapacityStatus).toBe('available');
    expect(suggestion.availableWorkingDays).toBeGreaterThanOrEqual(suggestion.durationDays);
  });
});

describe('buildDemandSchedulePlan', () => {
  it('plans one demand group in dependency order and reports unresolved predecessors', () => {
    const today = new Date('2026-09-28T09:00:00');
    const resources: Resource[] = [
      { id: 1, name: '交互', role: 'UX设计', type: 'internal' } as Resource,
      { id: 2, name: '视觉', role: 'UI设计', type: 'internal' } as Resource,
    ];
    const demand = task(300, { title: '整体需求', tapdWorkitemTypeName: 'UIStory' });
    const predecessor = task(301, { title: '【交互设计】前置', parentId: 300, assigneeIds: [1], estimatedHours: 8 });
    const successor = task(302, { title: '【视觉设计】后置', parentId: 300, assigneeIds: [2], estimatedHours: 8, dependencies: [301] });
    const items = [predecessor, successor].map(source => ({
      task: source,
      level: 'medium' as const,
      reasons: ['缺少排期'],
      tags: ['unscheduled' as const],
      actionLabel: '补充 TAPD 排期',
      score: 200,
    }));
    const plan = buildDemandSchedulePlan(demand, items, [demand, predecessor, successor], resources, today);

    expect(plan.orderedItems.map(item => item.task.id)).toEqual([301, 302]);
    expect(plan.suggestions.get(301)?.endDate.getTime()).toBeLessThan(plan.suggestions.get(302)?.startDate.getTime() || 0);
    expect(plan.unresolvedDependencies).toHaveLength(0);
  });

  it('does not delay a successor for a terminal predecessor with a stale date', () => {
    const today = new Date('2026-09-28T09:00:00');
    const resources: Resource[] = [{ id: 1, name: '视觉', role: 'UI设计', type: 'internal' } as Resource];
    const demand = task(309, { title: '需求', tapdWorkitemTypeName: 'UIStory' });
    const predecessor = task(310, { title: '已完成前置', status: 'done', endDate: new Date('2026-10-10') });
    const successor = task(311, { title: '【视觉设计】后置', parentId: 309, assigneeIds: [1], estimatedHours: 8, dependencies: [310] });
    const plan = buildDemandSchedulePlan(demand, [{ task: successor, level: 'high', reasons: ['待排'], tags: ['unscheduled'], actionLabel: '补充 TAPD 排期', score: 300 }], [demand, predecessor, successor], resources, today);

    expect(plan.unresolvedDependencies).toHaveLength(0);
    expect(plan.suggestions.get(311)?.startDate.toDateString()).toBe(today.toDateString());
  });

  it('reports an external predecessor that has no confirmed end date', () => {
    const today = new Date('2026-09-28T09:00:00');
    const resources: Resource[] = [{ id: 1, name: '视觉', role: 'UI设计', type: 'internal' } as Resource];
    const demand = task(310, { title: '需求', tapdWorkitemTypeName: 'UIStory' });
    const external = task(311, { title: '外部前置', status: 'in_progress' });
    const item = task(312, { title: '【视觉设计】后置', parentId: 310, assigneeIds: [1], estimatedHours: 8, dependencies: [311] });
    const plan = buildDemandSchedulePlan(demand, [{ task: item, level: 'high', reasons: ['待排'], tags: ['unscheduled'], actionLabel: '补充 TAPD 排期', score: 300 }], [demand, external, item], resources, today);

    expect(plan.unresolvedDependencies.map(entry => entry.dependencyId)).toEqual([311]);
  });
});

describe('buildBatchTapdScheduleSuggestions', () => {
  it('reserves the first recommendation so a second task for the same person uses another period', () => {
    const today = new Date('2026-09-28T09:00:00');
    const resources: Resource[] = [{ id: 1, name: '唯一视觉', role: 'UI设计', type: 'internal' } as Resource];
    const first = task(201, { title: '【视觉设计】任务A', assigneeIds: [1], estimatedHours: 8 });
    const second = task(202, { title: '【视觉设计】任务B', assigneeIds: [1], estimatedHours: 8 });
    const items = [first, second].map((source, index) => ({
      task: source,
      level: 'high' as const,
      reasons: ['缺少开始和结束日期'],
      tags: ['unscheduled' as const],
      actionLabel: '补充 TAPD 排期',
      score: 400 - index,
    }));
    const suggestions = buildBatchTapdScheduleSuggestions(items, [first, second], resources, today);
    expect(suggestions.get(201)?.startDate.toDateString()).not.toBe(suggestions.get(202)?.startDate.toDateString());
    expect(suggestions.get(201)?.suggestedConflictCount).toBe(1);
    expect(suggestions.get(202)?.suggestedConflictCount).toBe(1);
  });

  it('schedules a dependent task after the suggested end of its unscheduled predecessor', () => {
    const today = new Date('2026-09-28T09:00:00');
    const resources: Resource[] = [
      { id: 1, name: '交互', role: 'UX设计', type: 'internal' } as Resource,
      { id: 2, name: '视觉', role: 'UI设计', type: 'internal' } as Resource,
    ];
    const predecessor = task(210, { title: '【交互设计】任务A', assigneeIds: [1], estimatedHours: 16 });
    const dependent = task(211, { title: '【视觉设计】任务B', assigneeIds: [2], estimatedHours: 8, dependencies: [210] });
    const items = [
      { task: dependent, level: 'critical' as const, reasons: ['待排'], tags: ['unscheduled' as const], actionLabel: '补充 TAPD 排期', score: 500 },
      { task: predecessor, level: 'medium' as const, reasons: ['待排'], tags: ['unscheduled' as const], actionLabel: '补充 TAPD 排期', score: 200 },
    ];
    const suggestions = buildBatchTapdScheduleSuggestions(items, [predecessor, dependent], resources, today);
    expect(suggestions.get(210)?.endDate.getTime()).toBeLessThan(suggestions.get(211)?.startDate.getTime() || 0);
    expect(suggestions.get(211)?.reasons.join('')).toContain('已避让前置任务');
  });
});
