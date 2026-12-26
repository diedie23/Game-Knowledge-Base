// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { UxStageTable } from './UxStageTable';

const state = vi.hoisted(() => ({ open: vi.fn(), resources: [
  { id: 1, name: '小林', role: 'UI设计' },
  { id: 2, name: '小陈', role: 'UI设计' },
  { id: 3, name: '小赵', role: 'UX设计', tapdAccount: 'v_xiaozhao' },
], tasks: [
  { id: 1, title: '商城需求', projectId: 1, status: 'todo', priority: 'high', module: '商城' },
  { id: 2, parentId: 1, title: '【视觉设计】商城初稿', status: 'done', projectId: 1, assigneeIds: [1] },
  { id: 3, parentId: 1, title: '【视觉设计】商城修改', status: 'todo', projectId: 1, assigneeIds: [2], isBlocked: true, blockReason: '等待素材' },
  { id: 8, parentId: 1, title: '【交互案】商城', status: 'todo', projectId: 1, tapdOwner: 'v_xiaozhao' },
  { id: 9, parentId: 1, title: '【还原】商城', status: 'in_progress', projectId: 1, assigneeIds: [2], tapdOwner: 'v_unknown_restore' },
  { id: 10, parentId: 1, title: '【动效】商城', status: 'todo', projectId: 1, assigneeIds: ['2'] as unknown as number[] },
  { id: 6, parentId: 1, title: '商城程序接入', status: 'in_progress', projectId: 1, tapdWorkitemTypeName: '开发子需求', externalUrl: 'https://tapd.example/story/6' },
  { id: 7, parentId: 1, title: '商城环境音效', status: 'todo', projectId: 1, tapdWorkitemTypeName: '音频子需求', externalUrl: 'https://tapd.example/story/7' },
  { id: 4, title: '活动需求', projectId: 1, status: 'done', priority: 'medium', module: '活动' },
  { id: 5, title: '拒绝需求', projectId: 1, status: 'cancelled', priority: 'low', module: '活动' },
] }));
vi.mock('../db/db', () => ({ db: {
  tasks: { where: () => ({ equals: () => ({ toArray: () => state.tasks }) }) },
  resources: { toArray: () => state.resources },
} }));
vi.mock('dexie-react-hooks', () => ({ useLiveQuery: (query: () => unknown) => query() }));
vi.mock('../store/useStore', () => ({ useStore: () => ({ selectedProjectId: 1, openTaskModal: state.open }) }));

beforeEach(() => { cleanup(); state.open.mockClear(); });
describe('UX stage table', () => {
  it('shows owners and opens the exact child from stage details', () => {
    render(<UxStageTable />);
    expect(screen.getByText('UI设计-小林、UI设计-小陈')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '商城需求 · 视觉：阻塞' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getAllByText('等待素材').length).toBeGreaterThan(0);
    fireEvent.click(screen.getAllByText('查看 / 编辑任务')[1]);
    expect(state.open).toHaveBeenCalledWith(3);
  });
  it('uses the TAPD owner when local assigneeIds are not populated', () => {
    render(<UxStageTable />);
    expect(screen.getByText('UX设计-小赵')).toBeTruthy();
    expect(screen.queryByText('待分配')).toBeNull();
    expect(screen.queryByText('环节未分配负责人')).toBeNull();
  });
  it('does not append a TAPD owner beside an existing local assignment', () => {
    render(<UxStageTable />);
    expect(screen.getAllByText('UI设计-小陈').length).toBeGreaterThan(0);
    expect(screen.queryByText('TAPD-v_unknown_restore')).toBeNull();
  });
  it('does not show downstream integration as a UX card point', () => {
    render(<UxStageTable />);
    expect(screen.queryByText(/卡点：程序接入/)).toBeNull();
    expect(screen.queryByText(/卡点：音频制作/)).toBeNull();
    expect(screen.queryByText('开发')).toBeNull();
  });
  it('keeps completed demands out of active follow-up until the archive is opened', () => {
    render(<UxStageTable />);
    expect(screen.queryByText('活动需求')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /显示已完成与已取消需求/ }));
    const completedLabel = screen.getByText('父需求已完成');
    expect(completedLabel.closest('tr')?.className).toContain('bg-emerald');
    expect(completedLabel.className).toContain('text-emerald');
  });
  it('shows a rejected parent as an overall rejected row', () => {
    render(<UxStageTable />);
    expect(screen.queryByText('父需求已拒绝')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /显示已完成与已取消需求/ }));
    const rejectedLabel = screen.getByText('父需求已拒绝');
    expect(rejectedLabel.closest('tr')?.className).toContain('bg-red');
    fireEvent.change(screen.getByLabelText('环节状态筛选'), { target: { value: 'cancelled' } });
    expect(screen.getByRole('button', { name: '拒绝需求' })).toBeTruthy();
  });
  it('combines owner and status on the same child', () => {
    render(<UxStageTable />);
    fireEvent.change(screen.getByLabelText('视觉处理人筛选'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('环节状态筛选'), { target: { value: 'blocked' } });
    expect(screen.getByText('没有符合条件的需求')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('视觉处理人筛选'), { target: { value: '2' } });
    expect(screen.getByRole('button', { name: '商城需求' })).toBeTruthy();
  });
  it('searches child titles and resets filters', () => {
    render(<UxStageTable />);
    fireEvent.change(screen.getByLabelText('搜索需求'), { target: { value: '初稿' } });
    expect(screen.queryByRole('button', { name: '活动需求' })).toBeNull();
    fireEvent.click(screen.getByText('清除筛选'));
    expect(screen.queryByRole('button', { name: '活动需求' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /显示已完成与已取消需求/ }));
    expect(screen.getByRole('button', { name: '活动需求' })).toBeTruthy();
  });
  it('filters by module category and places completed demands after unfinished work', () => {
    render(<UxStageTable />);
    const titles = screen.getAllByText(/商城需求|活动需求/).map(node => node.textContent);
    expect(titles).toEqual(['商城需求']);
    fireEvent.change(screen.getByLabelText('模块分类筛选'), { target: { value: '活动' } });
    expect(screen.queryByRole('button', { name: '商城需求' })).toBeNull();
    expect(screen.queryByRole('button', { name: '活动需求' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /显示已完成与已取消需求/ }));
    expect(screen.getByRole('button', { name: '活动需求' })).toBeTruthy();
  });
  it('filters missing work by the selected stage', () => {
    render(<UxStageTable />);
    fireEvent.change(screen.getByLabelText('环节筛选'), { target: { value: 'ui_design' } });
    fireEvent.change(screen.getByLabelText('环节状态筛选'), { target: { value: 'missing' } });
    expect(screen.queryByRole('button', { name: '商城需求' })).toBeNull();
    expect(screen.getByRole('button', { name: '活动需求' })).toBeTruthy();
  });
  it('deduplicates CP workflow accounts in stage owner filters', () => {
    const originalResources = state.resources;
    state.resources = [
      ...originalResources,
      { id: 20, name: '古藤-预估', role: 'UI设计', type: 'cp', status: 'active', tapdAccount: 'guteng_estimate' },
      { id: 21, name: '古藤-定标', role: 'UI设计', type: 'cp', status: 'active', tapdAccount: 'guteng_final' },
      { id: 22, name: '待发', role: 'UI设计', type: 'cp', status: 'active', tapdAccount: 'pending' },
    ] as typeof state.resources;

    try {
      render(<UxStageTable />);
      const ownerFilter = screen.getByLabelText('视觉处理人筛选') as HTMLSelectElement;
      const optionValues = Array.from(ownerFilter.options).map(option => option.value);
      expect(optionValues).toContain('20');
      expect(optionValues).not.toContain('21');
      expect(optionValues).not.toContain('22');
    } finally {
      cleanup();
      state.resources = originalResources;
    }
  });
});
