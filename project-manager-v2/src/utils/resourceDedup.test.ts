import { describe, expect, it } from 'vitest';
import type { Resource } from '../types';
import {
  buildCanonicalResourceIdIndex,
  buildResourceAliasIndex,
  canonicalizeResourceIds,
  chooseCanonicalResource,
  dedupeResourcesForDisplay,
  getResourceAliasIds,
  getSafeResourceMergeKey,
} from './resourceDedup';

const resources: Resource[] = [
  { id: 1, name: '薛珂', role: '动效', type: 'internal' },
  { id: 2, name: '薛珂', role: 'CP-动效', type: 'cp', workforceType: '供应商', tapdAccount: 'xueke' },
  { id: 3, name: '颜媛', role: '动效', type: 'internal' },
  { id: 4, name: '张云鹏', role: 'UX设计', type: 'internal', tapdAccount: 'klaudzhang' },
  { id: 5, name: '张云鹏', role: 'Layout', type: 'base', tapdAccount: 'v_zypgzhang' },
  { id: 6, name: '颜媛', role: 'CP-动效', type: 'cp', workforceType: '供应商', tapdAccount: 'yanyuan' },
];

describe('resource display deduplication', () => {
  it('keeps same-name internal, base and CP records separated by personnel source', () => {
    expect(dedupeResourcesForDisplay(resources).map(item => item.id)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(getResourceAliasIds(resources[1], resources)).toEqual([2]);
  });

  it('keeps legitimate same-name internal/base accounts separate', () => {
    const visible = dedupeResourcesForDisplay(resources).filter(item => item.name === '张云鹏');
    expect(visible.map(item => item.id)).toEqual([4, 5]);
  });

  it('deduplicates repeated CP rows by account or normalized name without touching internal people', () => {
    const values: Resource[] = [
      ...resources,
      { id: 7, name: ' 薛珂 ', role: 'CP-动效', type: 'cp', workforceType: '供应商', tapdAccount: 'xueke' },
    ];
    expect(dedupeResourcesForDisplay(values).filter(item => item.type === 'cp' && item.name.trim() === '薛珂')).toHaveLength(1);
    expect(buildResourceAliasIndex(values).get(2)).toEqual([2, 7]);
    expect(buildResourceAliasIndex(values).get(1)).toEqual([1]);
  });

  it('collapses CP workflow accounts by supplier and hides pure status accounts', () => {
    const values: Resource[] = [
      { id: 10, name: '古藤-预估', role: 'CP-UI设计', type: 'cp', workforceType: '供应商', tapdAccount: 'guteng_estimate' },
      { id: 11, name: '古藤-初步预估', role: 'CP-UI设计', type: 'cp', workforceType: '供应商', tapdAccount: 'guteng_first' },
      { id: 12, name: '古藤-定标确定后12/25开始', role: 'CP-UI设计', type: 'cp', workforceType: '供应商', tapdAccount: 'guteng_start' },
      { id: 13, name: '待发', role: 'CP-动效', type: 'cp', workforceType: '供应商', tapdAccount: 'pending' },
      { id: 14, name: '评估中', role: 'CP-动效', type: 'cp', workforceType: '供应商', tapdAccount: 'estimating' },
    ];
    expect(dedupeResourcesForDisplay(values).map(item => item.id)).toEqual([10]);
    expect(buildResourceAliasIndex(values).get(10)).toEqual([10, 11, 12]);
    expect(buildCanonicalResourceIdIndex(values).get(12)).toBe(10);
    expect(canonicalizeResourceIds([12, 10, 13], values)).toEqual([10, 13]);
  });

  it('uses a safe key for title-generated supplier placeholders', () => {
    const first: Resource = { id: 20, name: '全速', role: 'CP-UI设计', type: 'cp', workforceType: '供应商' };
    const duplicate: Resource = { id: 21, name: 'CP-全速', role: 'CP-动效', type: 'cp', workforceType: '供应商' };
    expect(getSafeResourceMergeKey(first)).toBe('supplier:全速');
    expect(getSafeResourceMergeKey(duplicate)).toBe('supplier:全速');
    expect(chooseCanonicalResource([first, duplicate])?.id).toBe(20);
  });

  it('does not auto-merge different CP people from the same supplier', () => {
    const first: Resource = { id: 30, name: '张三', role: 'CP-UI设计', type: 'cp', supplierAffiliation: '全速', tapdAccount: 'zhangsan' };
    const second: Resource = { id: 31, name: '李四', role: 'CP-UI设计', type: 'cp', supplierAffiliation: '全速', tapdAccount: 'lisi' };
    expect(getSafeResourceMergeKey(first)).toBe('account:zhangsan');
    expect(getSafeResourceMergeKey(second)).toBe('account:lisi');
    expect(dedupeResourcesForDisplay([first, second])).toHaveLength(2);
  });
});
