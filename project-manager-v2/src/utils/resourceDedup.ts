import type { Resource } from '../types';
import {
  isCpWorkflowStatusResource,
  normalizeSupplierIdentity,
  parseCpWorkflowAccountName,
} from './cpSupplier';

function nameKey(resource: Pick<Resource, 'name'>): string {
  return resource.name.normalize('NFKC').trim().replace(/[\u00a0\s]+/g, '').toLowerCase();
}

function roleKey(resource: Pick<Resource, 'role'>): string {
  return /动效|动画|motion|vfx/i.test(resource.role || '') ? 'motion' : 'ui';
}

export function isSupplierPersonResource(resource: Resource): boolean {
  return resource.type === 'cp' && (
    !!resource.tapdAccount
    || !!resource.supplierAffiliation
    || /供应商|外包|合作方/.test(resource.workforceType || '')
  );
}

/** A placeholder generated from a title marker such as "（CP全速）". */
export function isGeneratedSupplierResource(resource: Resource): boolean {
  return resource.type === 'cp'
    && !resource.tapdAccount?.trim()
    && !resource.supplierAffiliation?.trim()
    && /供应商|外包|合作方/.test(resource.workforceType || '')
    && /^CP[-—_：:]?/.test(resource.role || '');
}

/**
 * Return conservative identity keys for a supplier resource.
 * Account and affiliation are authoritative; a name-only key is used only
 * for title-generated placeholders, never for arbitrary CP people.
 */
export function getSupplierResourceIdentityKeys(resource: Resource): string[] {
  if (resource.type !== 'cp') return [];
  const keys = new Set<string>();
  const account = resource.tapdAccount?.trim().toLowerCase();
  if (account) keys.add(`account:${account}`);
  const affiliation = normalizeSupplierIdentity(resource.supplierAffiliation || '');
  if (affiliation.length >= 2) keys.add(`supplier:${affiliation}`);
  if (isGeneratedSupplierResource(resource)) {
    const name = normalizeSupplierIdentity(resource.name || '');
    if (name.length >= 2) keys.add(`supplier:${name}`);
  }
  return [...keys];
}

/**
 * Only return a merge key when the records are safe to consolidate. This
 * deliberately avoids merging two real CP people merely because their names
 * happen to be the same.
 */
export function getSafeResourceMergeKey(resource: Resource): string | undefined {
  const account = resource.tapdAccount?.trim().toLowerCase();
  if (account && resource.type === 'cp') return `account:${account}`;
  if (isGeneratedSupplierResource(resource)) {
    const supplier = normalizeSupplierIdentity(resource.name || '');
    return supplier.length >= 2 ? `supplier:${supplier}` : undefined;
  }
  return undefined;
}

/** Prefer TAPD-backed and richly classified records as canonical records. */
export function chooseCanonicalResource(resources: Resource[]): Resource | undefined {
  return [...resources].sort((left, right) => {
    const score = (item: Resource) => {
      const workflow = parseCpWorkflowAccountName(item.name);
      return (item.tapdAccount?.trim() ? 100 : 0)
        + (item.supplierAffiliation?.trim() ? 20 : 0)
        + (item.typeLocked ? 10 : 0)
        + (item.projectIds?.length || 0)
        + (item.id ? 1 : 0)
        - (workflow ? 50 : 0);
    };
    return score(right) - score(left) || (left.id || 0) - (right.id || 0);
  })[0];
}

/**
 * CP 流程账号按“供应商 + 岗位”聚合；普通 CP 人员按账号或规范化姓名去重。
 * 基地与正子公司人员永远不参与 CP 合并，避免同名人员被跨来源吞掉。
 */
function cpDisplayIdentityKeys(resource: Resource): string[] {
  if (resource.type !== 'cp') return [];
  const workflow = parseCpWorkflowAccountName(resource.name);
  if (workflow?.statusOnly) return [];

  const keys = new Set<string>();
  if (workflow?.supplierName) {
    const supplier = normalizeSupplierIdentity(workflow.supplierName);
    if (supplier.length >= 2) {
      keys.add(`workflow:${supplier}:${roleKey(resource)}`);
      keys.add(`name:${supplier}:${roleKey(resource)}`);
    }
  }
  const account = resource.tapdAccount?.trim().toLowerCase();
  if (account) keys.add(`account:${account}`);
  const normalizedName = workflow?.supplierName
    ? normalizeSupplierIdentity(workflow.supplierName)
    : nameKey(resource);
  if (normalizedName) keys.add(`name:${normalizedName}:${roleKey(resource)}`);
  return [...keys];
}

function buildCpGroups(resources: Resource[]): number[][] {
  const parent = resources.map((_, index) => index);
  const find = (index: number): number => {
    let current = index;
    while (parent[current] !== current) {
      parent[current] = parent[parent[current]];
      current = parent[current];
    }
    return current;
  };
  const union = (left: number, right: number) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };
  const ownerByKey = new Map<string, number>();

  resources.forEach((resource, index) => {
    if (resource.type !== 'cp') return;
    cpDisplayIdentityKeys(resource).forEach(key => {
      const owner = ownerByKey.get(key);
      if (owner === undefined) ownerByKey.set(key, index);
      else union(owner, index);
    });
  });

  const groups = new Map<number, number[]>();
  resources.forEach((resource, index) => {
    if (resource.type !== 'cp' || parseCpWorkflowAccountName(resource.name)?.statusOnly) return;
    const root = find(index);
    const group = groups.get(root) || [];
    group.push(index);
    groups.set(root, group);
  });
  return [...groups.values()];
}

/** Prefer one authoritative CP record when the same supplier person or workflow account exists more than once. */
export function dedupeResourcesForDisplay(resources: Resource[]): Resource[] {
  const hiddenIndexes = new Set<number>();
  resources.forEach((resource, index) => {
    if (resource.type === 'cp' && parseCpWorkflowAccountName(resource.name)?.statusOnly) hiddenIndexes.add(index);
  });
  buildCpGroups(resources).forEach(group => {
    if (group.length < 2) return;
    const canonical = chooseCanonicalResource(group.map(index => resources[index]));
    group.forEach(index => {
      if (resources[index] !== canonical) hiddenIndexes.add(index);
    });
  });
  return resources.filter((_, index) => !hiddenIndexes.has(index));
}

/** Task assignments on hidden duplicate records count toward the visible CP member. */
export type ResourceAliasIndex = Map<number, number[]>;

/**
 * Build the resource alias map once for a resource collection. CP aliases are
 * grouped only with other CP records; internal and base members remain isolated.
 */
export function buildResourceAliasIndex(resources: Resource[]): ResourceAliasIndex {
  const result: ResourceAliasIndex = new Map();
  resources.forEach(resource => {
    if (resource.id) result.set(resource.id, [resource.id]);
  });

  buildCpGroups(resources).forEach(group => {
    const ids = group.map(index => resources[index].id).filter((id): id is number => id != null);
    if (ids.length === 0) return;
    ids.forEach(id => result.set(id, ids));
  });
  return result;
}

/** Map every visible CP alias to the one canonical resource used by selectors and planning views. */
export function buildCanonicalResourceIdIndex(resources: Resource[]): Map<number, number> {
  const result = new Map<number, number>();
  const aliasesById = buildResourceAliasIndex(resources);
  dedupeResourcesForDisplay(resources).forEach(resource => {
    if (!resource.id) return;
    (aliasesById.get(resource.id) || [resource.id]).forEach(aliasId => result.set(aliasId, resource.id!));
  });
  return result;
}

/** Normalize stored resource references without merging internal, base, and CP pools. */
export function canonicalizeResourceIds(resourceIds: readonly number[], resources: Resource[]): number[] {
  const canonicalById = buildCanonicalResourceIdIndex(resources);
  return [...new Set(resourceIds.map(resourceId => canonicalById.get(resourceId) || resourceId))];
}

export function getResourceAliasIds(resource: Resource, allResources: Resource[]): number[] {
  if (!resource.id) return [];
  return buildResourceAliasIndex(allResources).get(resource.id) || [resource.id];
}

export { isCpWorkflowStatusResource };
