// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ModuleStaffingAssignment, Resource, Task } from '../types';
import { PreScheduleDashboard } from './PreScheduleDashboard';

const state = vi.hoisted(() => ({
  selectedProjectId: 1 as number | null,
  openTapdModal: vi.fn(),
  setCurrentView: vi.fn(),
  tasks: [] as Task[],
  resources: [] as Resource[],
  capacities: [] as unknown[],
  assignments: [] as ModuleStaffingAssignment[],
  project: { id: 1, name: '测试项目' },
  buildSuggestion: vi.fn(),
}));

vi.mock('../db/db', () => ({
  db: {
    tasks: { where: () => ({ equals: () => ({ toArray: () => state.tasks }) }) },
    projects: { get: () => state.project },
    resources: { toArray: () => state.resources },
    resourceCapacities: { toArray: () => state.capacities },
    moduleStaffingAssignments: { where: () => ({ equals: () => ({ toArray: () => state.assignments }) }) },
  },
}));
vi.mock('dexie-react-hooks', () => ({ useLiveQuery: (query: () => unknown) => query() }));
vi.mock('../store/useStore', () => ({
  useStore: () => ({
    selectedProjectId: state.selectedProjectId,
    openTapdModal: state.openTapdModal,
    setCurrentView: state.setCurrentView,
  }),
}));
vi.mock('../services/moduleStaffingService', () => ({
  normalizeModuleName: (value?: string) => String(value || '').trim().toLowerCase(),
  isStaffingAssignmentCompatible: (assignment: ModuleStaffingAssignment, resource: Resource) => (
    assignment.role === 'base_pool' ? resource.type === 'base' : resource.type !== 'base'
  ),
  calculateStaffingAvailability: () => ({
    nextAvailableDate: new Date('2026-12-29T00:00:00'),
    availableHoursNext10Days: 32,
  }),
}));
vi.mock('../services/tapdPlanningAssistant', () => ({
  buildTapdScheduleSuggestion: (...args: unknown[]) => state.buildSuggestion(...args),
}));
vi.mock('./ModuleStaffingPanel', () => ({
  ModuleStaffingPanel: () => <div>模块固定阵容配置</div>,
}));

function task(task: Partial<Task>): Task {
  return {
    id: 1,
    projectId: 1,
    title: '商城界面需求',
    status: 'todo',
    priority: 'medium',
    progress: 0,
    dependencies: [],
    type: 'story',
    ...task,
  };
}

function assignment(value: Partial<ModuleStaffingAssignment>): ModuleStaffingAssignment {
  return {
    id: 1,
    projectId: 1,
    moduleName: '商城',
    stage: 'interaction',
    resourceId: 10,
    role: 'primary',
    allocationRatio: 0.8,
    reviewRatio: 0,
    active: true,
    updatedAt: Date.now(),
    ...value,
  };
}

beforeEach(() => {
  cleanup();
  state.selectedProjectId = 1;
  state.tasks = [];
  state.resources = [];
  state.capacities = [];
  state.assignments = [];
  state.openTapdModal.mockClear();
  state.setCurrentView.mockClear();
  state.buildSuggestion.mockReset();
  state.buildSuggestion.mockReturnValue({
    resource: { id: 10, name: '小林', role: 'UX设计', status: 'active' },
    staffingLabel: '固定负责人',
    startDate: new Date('2026-12-29T00:00:00'),
    endDate: new Date('2026-12-31T00:00:00'),
    confidence: 92,
    reasons: ['优先使用模块固定负责人'],
    alternatives: [],
  });
});

describe('PreScheduleDashboard', () => {
  it('shows a clear read-only empty state and keeps internal scheduling accessible', () => {
    render(<PreScheduleDashboard />);

    expect(screen.getByRole('heading', { name: 'UX预排查询' })).toBeTruthy();
    expect(screen.getByText('只读TAPD')).toBeTruthy();
    expect(screen.getByText('尚无TAPD同步记录')).toBeTruthy();
    expect(screen.getByText('0 / 0')).toBeTruthy();
    expect(screen.getByText('0 人')).toBeTruthy();
    expect(screen.getByText('当前模块尚未配置交互固定阵容')).toBeTruthy();
    expect(screen.getByRole('button', { name: '计算可排窗口' }).hasAttribute('disabled')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '进入内部协同排期' }));
    expect(state.setCurrentView).toHaveBeenCalledWith('planning');
    fireEvent.click(screen.getByRole('button', { name: /读取TAPD数据/ }));
    expect(state.openTapdModal).toHaveBeenCalledTimes(1);
  });

  it('switches module staffing stages and calculates a local-only schedule estimate', async () => {
    state.tasks = [task({ module: '商城', syncSource: 'tapd', syncedAt: Date.now() })];
    state.resources = [
      { id: 10, name: '小林', role: 'UX设计', status: 'active' } as Resource,
      { id: 11, name: '小陈', role: 'UI设计', status: 'active' } as Resource,
      { id: 12, name: '小赵', role: '程序开发', status: 'active' } as Resource,
      { id: 13, name: '外部供应商', role: 'CP-UI设计', type: 'cp', status: 'active' } as Resource,
    ];
    state.assignments = [
      assignment({ id: 1, resourceId: 10, stage: 'interaction', role: 'primary' }),
      assignment({ id: 2, resourceId: 11, stage: 'ui_design', role: 'secondary', allocationRatio: 0.6 }),
    ];

    render(<PreScheduleDashboard />);

    await waitFor(() => expect(screen.getByText('小林')).toBeTruthy());
    expect(screen.getByText('2 人')).toBeTruthy();
    expect(screen.getByText('未来10工作日空余')).toBeTruthy();
    expect(screen.getByText('32h')).toBeTruthy();

    fireEvent.change(screen.getAllByLabelText('UX类型')[0], { target: { value: 'ui_design' } });
    await waitFor(() => expect(screen.getByText('小陈')).toBeTruthy());
    expect(screen.getByText(/子负责人/)).toBeTruthy();

    fireEvent.change(screen.getAllByLabelText('UX类型')[0], { target: { value: 'interaction' } });
    fireEvent.change(screen.getByLabelText(/预计工作量/), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: '计算可排窗口' }));

    await waitFor(() => expect(state.buildSuggestion).toHaveBeenCalledTimes(1));
    const sourceTask = state.buildSuggestion.mock.calls[0][0] as Task;
    expect(sourceTask.estimatedHours).toBe(32);
    expect(sourceTask.module).toBe('商城');
    expect(screen.getByText('可信度 92%')).toBeTruthy();
    expect(screen.getByText('优先使用模块固定负责人')).toBeTruthy();
  });
});
