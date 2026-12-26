import type { Resource } from '../types';
import { parseCpWorkflowAccountName } from './cpSupplier';

/** Normalize supplier workflow accounts while preserving the original short name for staff. */
export function formatResourceShortName(resource: Pick<Resource, 'name' | 'type'>): string {
  if (resource.type !== 'cp') return resource.name;
  const workflow = parseCpWorkflowAccountName(resource.name);
  return workflow?.supplierName || resource.name;
}

/** Use role-name for internal members so same-name accounts remain distinguishable. */
export function formatResourceDisplayName(resource: Pick<Resource, 'name' | 'role' | 'type'>): string {
  if (resource.type === 'cp') return formatResourceShortName(resource);
  if ((resource.type || 'internal') !== 'internal' || !resource.role) return resource.name;
  const role = resource.role.trim();
  const name = resource.name.trim();
  if (!role || name.startsWith(`${role}-`) || name.startsWith(`${role}·`)) return name;
  return `${role}-${name}`;
}
