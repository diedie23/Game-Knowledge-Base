import React, { useMemo, useState } from 'react';
import { Building2, Check, Pencil, Plus, Trash2, Users, X } from 'lucide-react';
import { db } from '../db/db';
import type { ModuleStaffingAssignment, ModuleStaffingRole, ProjectCalendarConfig, Resource, ResourceCapacity, Task, UxStage } from '../types';
import { calculateStaffingAvailability, isStaffingAssignmentCompatible, MODULE_STAFFING_ROLE_LABEL, normalizeModuleName, staffingRoleOrder } from '../services/moduleStaffingService';
import { resourceStage } from '../services/uxStageView';

interface Props {
  projectId?: number;
  tasks: Task[];
  resources: Resource[];
  capacities: ResourceCapacity[];
  assignments: ModuleStaffingAssignment[];
  calendarConfig?: ProjectCalendarConfig;
}

const STAGE_LABEL: Record<'interaction' | 'ui_design', string> = {
  interaction: '交互',
  ui_design: '视觉',
};

const ROLE_STYLE: Record<ModuleStaffingRole, string> = {
  primary: 'border-indigo-500/30 bg-indigo-500/10 text-indigo-200',
  secondary: 'border-sky-500/30 bg-sky-500/10 text-sky-200',
  backup: 'border-amber-500/30 bg-amber-500/10 text-amber-200',
  base_pool: 'border-violet-500/30 bg-violet-500/10 text-violet-200',
};

function assignmentLabel(stage: UxStage, role: ModuleStaffingRole): string {
  if (stage === 'interaction' && role === 'primary') return '固定负责人';
  if (stage === 'interaction' && role === 'backup') return '备援负责人';
  return MODULE_STAFFING_ROLE_LABEL[role];
}

function formatShortDate(value?: Date): string {
  return value ? `${value.getMonth() + 1}/${value.getDate()}` : '未来6周无空档';
}

function ownershipLabel(resource?: Resource): string {
  if (resource?.type === 'base') return '基地';
  if (resource?.type === 'cp') return 'CP';
  return '正子';
}

export function ModuleStaffingPanel({ projectId, tasks, resources, capacities, assignments, calendarConfig }: Props) {
  const modules = useMemo(() => {
    const values = new Map<string, string>();
    tasks.forEach(task => {
      const name = task.module?.trim();
      if (name) values.set(normalizeModuleName(name), name);
    });
    assignments.forEach(assignment => values.set(normalizeModuleName(assignment.moduleName), assignment.moduleName));
    return [...values.values()].sort((left, right) => left.localeCompare(right, 'zh-CN'));
  }, [tasks, assignments]);
  const resourceById = useMemo(() => new Map(resources.filter(resource => resource.id).map(resource => [resource.id!, resource])), [resources]);
  const capacityByResourceId = useMemo(() => new Map(capacities.map(capacity => [capacity.resourceId, capacity])), [capacities]);
  const [editorOpen, setEditorOpen] = useState(false);
  const [moduleName, setModuleName] = useState('');
  const [stage, setStage] = useState<'interaction' | 'ui_design'>('interaction');
  const [role, setRole] = useState<ModuleStaffingRole>('primary');
  const [resourceId, setResourceId] = useState<number | ''>('');
  const [allocationPercent, setAllocationPercent] = useState(100);
  const [reviewPercent, setReviewPercent] = useState(10);
  const [message, setMessage] = useState('');

  const stageResources = useMemo(() => resources
    .filter(resource => resource.id && resource.status !== 'departed')
    .filter(resource => resourceStage(resource) === stage)
    .filter(resource => isStaffingAssignmentCompatible({ stage, role }, resource))
    .sort((left, right) => (left.sortOrder ?? left.id ?? 0) - (right.sortOrder ?? right.id ?? 0) || left.name.localeCompare(right.name, 'zh-CN')), [resources, stage, role]);

  const roleOptions: Array<{ value: ModuleStaffingRole; label: string }> = stage === 'interaction'
    ? [{ value: 'primary', label: '固定负责人' }, { value: 'backup', label: '备援负责人' }]
    : [{ value: 'primary', label: '正负责人' }, { value: 'secondary', label: '子负责人' }, { value: 'base_pool', label: '基地支援' }];

  const openEditor = (targetModule?: string) => {
    setModuleName(targetModule || modules[0] || '');
    setEditorOpen(true);
    setMessage('');
  };

  const saveAssignment = async () => {
    if (!projectId || !moduleName.trim() || !resourceId) {
      setMessage('请先选择模块和人员');
      return;
    }
    const normalized = normalizeModuleName(moduleName);
    const sameSlot = assignments.find(item => item.projectId === projectId
      && normalizeModuleName(item.moduleName) === normalized
      && item.stage === stage
      && item.role === role);
    const record: ModuleStaffingAssignment = {
      id: sameSlot?.id,
      projectId,
      moduleName: moduleName.trim(),
      stage,
      role,
      resourceId,
      allocationRatio: Math.max(0.05, Math.min(1, allocationPercent / 100)),
      reviewRatio: role === 'primary' ? Math.max(0.05, Math.min(1, reviewPercent / 100)) : 0,
      active: true,
      updatedAt: Date.now(),
    };
    await db.moduleStaffingAssignments.put(record);
    setMessage(`${STAGE_LABEL[stage]}${assignmentLabel(stage, role)}已保存`);
  };

  const removeAssignment = async (id?: number) => {
    if (id !== undefined) await db.moduleStaffingAssignments.delete(id);
  };

  const grouped = useMemo(() => modules.map(name => {
    const normalized = normalizeModuleName(name);
    return {
      moduleName: name,
      taskCount: tasks.filter(task => normalizeModuleName(task.module) === normalized).length,
      interaction: assignments.filter(item => normalizeModuleName(item.moduleName) === normalized && item.stage === 'interaction' && item.active).sort((a, b) => staffingRoleOrder(a.role) - staffingRoleOrder(b.role)),
      visual: assignments.filter(item => normalizeModuleName(item.moduleName) === normalized && item.stage === 'ui_design' && item.active).sort((a, b) => staffingRoleOrder(a.role) - staffingRoleOrder(b.role)),
    };
  }), [modules, tasks, assignments]);

  return (
    <section className="rounded-2xl border border-cyan-500/20 bg-gray-900/45 p-5 shadow-lg">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-base font-semibold text-white"><Building2 size={18} className="text-cyan-300" />模块固定阵容</h2>
          <p className="mt-1 text-xs text-gray-500">交互按固定负责人优先；视觉按“1正 + 1子 + 1基地”承接。排期先尊重模块连续性，再比较空档。</p>
        </div>
        <button onClick={() => openEditor()} disabled={!projectId} className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-3 py-2 text-xs font-medium text-cyan-200 hover:bg-cyan-500/20 disabled:opacity-40"><Plus size={14} />配置模块阵容</button>
      </div>

      {grouped.length === 0 ? (
        <button onClick={() => openEditor()} className="mt-4 w-full rounded-xl border border-dashed border-gray-700 px-4 py-7 text-center text-xs text-gray-500 hover:border-cyan-500/40 hover:text-cyan-200">当前任务还没有模块字段；可先手动新建模块阵容</button>
      ) : (
        <div className="mt-4 grid gap-3 xl:grid-cols-2">
          {grouped.map(group => <article key={normalizeModuleName(group.moduleName)} className="rounded-xl border border-gray-700/60 bg-gray-950/30 p-3.5">
            <div className="flex items-center justify-between gap-3"><div><div className="font-medium text-gray-100">{group.moduleName}</div><div className="mt-0.5 text-[10px] text-gray-600">当前任务 {group.taskCount} 项</div></div><button onClick={() => openEditor(group.moduleName)} className="inline-flex items-center gap-1 text-[10px] text-gray-500 hover:text-cyan-300"><Pencil size={11} />编辑阵容</button></div>
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {(['interaction', 'ui_design'] as const).map(targetStage => {
                const list = targetStage === 'interaction' ? group.interaction : group.visual;
                return <div key={targetStage} className="rounded-lg border border-white/[0.05] bg-black/15 p-2.5">
                  <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-gray-300"><Users size={12} className={targetStage === 'interaction' ? 'text-violet-300' : 'text-sky-300'} />{STAGE_LABEL[targetStage]}</div>
                  {list.length === 0 ? <div className="text-[10px] text-orange-300">尚未配置固定阵容</div> : <div className="space-y-2">{list.map(item => {
                    const resource = resourceById.get(item.resourceId);
                    const availability = resource
                      ? calculateStaffingAvailability(resource, tasks, capacityByResourceId.get(item.resourceId), item.allocationRatio, new Date(), calendarConfig)
                      : undefined;
                    return <div key={item.id} className="rounded-md border border-white/[0.04] bg-gray-950/35 px-2 py-1.5">
                      <div className="flex items-center justify-between gap-2"><span className={`rounded border px-1.5 py-0.5 text-[9px] ${ROLE_STYLE[item.role]}`}>{assignmentLabel(item.stage, item.role)}</span><span className={`shrink-0 rounded border px-1 py-0.5 text-[8px] ${resource?.type === 'base' ? 'border-amber-500/30 bg-amber-500/10 text-amber-200' : 'border-cyan-500/25 bg-cyan-500/10 text-cyan-200'}`}>{ownershipLabel(resource)}</span><span className="min-w-0 flex-1 truncate text-[10px] text-gray-300">{resource?.name || `成员 #${item.resourceId}`}</span><span className="text-[9px] text-gray-600">{Math.round(item.allocationRatio * 100)}%</span></div>
                      {availability && <div className={`mt-1 text-[9px] ${availability.status === 'available' ? 'text-emerald-300' : availability.status === 'tight' ? 'text-amber-300' : 'text-red-300'}`}>最早 {formatShortDate(availability.nextAvailableDate)} · 未来10个工作日空余 {availability.availableHoursNext10Days}h</div>}
                    </div>;
                  })}</div>}
                </div>;
              })}
            </div>
          </article>)}
        </div>
      )}

      {editorOpen && <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm" onClick={() => setEditorOpen(false)}><div className="w-full max-w-2xl rounded-2xl border border-gray-700 bg-[#151925] shadow-2xl" onClick={event => event.stopPropagation()}><div className="flex items-center justify-between border-b border-gray-700 px-5 py-4"><div><h3 className="font-semibold text-white">配置模块固定阵容</h3><p className="mt-1 text-xs text-gray-500">同一职责再次保存会替换原人员，不会修改 TAPD。</p></div><button onClick={() => setEditorOpen(false)} className="rounded p-1.5 text-gray-500 hover:bg-gray-800 hover:text-white"><X size={16} /></button></div><div className="grid gap-4 p-5 sm:grid-cols-2"><label className="text-xs text-gray-400">模块名称<input list="module-staffing-modules" value={moduleName} onChange={event => setModuleName(event.target.value)} placeholder="输入或选择模块" className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none focus:border-cyan-500"/><datalist id="module-staffing-modules">{modules.map(name => <option key={name} value={name} />)}</datalist></label><label className="text-xs text-gray-400">岗位阶段<select value={stage} onChange={event => { const next = event.target.value as typeof stage; setStage(next); setRole('primary'); setResourceId(''); }} className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none"><option value="interaction">交互</option><option value="ui_design">视觉</option></select></label><label className="text-xs text-gray-400">职责<select value={role} onChange={event => { setRole(event.target.value as ModuleStaffingRole); setResourceId(''); }} className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none">{roleOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label><label className="text-xs text-gray-400">人员<select value={resourceId} onChange={event => setResourceId(event.target.value ? Number(event.target.value) : '')} className="mt-1.5 w-full rounded-lg border border-gray-700 bg-gray-950 px-3 py-2.5 text-sm text-gray-200 outline-none"><option value="">选择人员</option>{stageResources.map(resource => <option key={resource.id} value={resource.id}>[{ownershipLabel(resource)}] {resource.name} · {resource.role}</option>)}</select></label><label className="text-xs text-gray-400">模块投入比例：{allocationPercent}%<input type="range" min="5" max="100" step="5" value={allocationPercent} onChange={event => setAllocationPercent(Number(event.target.value))} className="mt-2 w-full"/></label>{role === 'primary' && <label className="text-xs text-gray-400">协作评审预留：{reviewPercent}%<input type="range" min="5" max="50" step="5" value={reviewPercent} onChange={event => setReviewPercent(Number(event.target.value))} className="mt-2 w-full"/></label>}</div><div className="border-t border-gray-700 px-5 py-4"><div className="mb-3 flex flex-wrap gap-2">{assignments.filter(item => normalizeModuleName(item.moduleName) === normalizeModuleName(moduleName) && item.stage === stage).map(item => <span key={item.id} className={`inline-flex items-center gap-1.5 rounded border px-2 py-1 text-[10px] ${ROLE_STYLE[item.role]}`}>{assignmentLabel(item.stage, item.role)} · {resourceById.get(item.resourceId)?.name || `#${item.resourceId}`}<button onClick={() => removeAssignment(item.id)} title="移除配置" className="hover:text-white"><Trash2 size={11} /></button></span>)}</div><div className="flex items-center justify-between gap-3"><span className={`text-xs ${message.includes('保存') ? 'text-emerald-300' : 'text-orange-300'}`}>{message}</span><button onClick={saveAssignment} className="inline-flex items-center gap-1.5 rounded-lg bg-cyan-500 px-3 py-2 text-xs font-medium text-gray-950 hover:bg-cyan-400"><Check size={14} />保存职责</button></div></div></div></div>}
    </section>
  );
}
