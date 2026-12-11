import { select } from '../curriculum/input.js';

export const expansionStatuses = Object.freeze(['pending', 'full', 'partial', 'cancelled']);
export const expansionLabels = Object.freeze({
  pending: '待兑现',
  full: '全额到货',
  partial: '部分到货',
  cancelled: '已取消'
});

export const poolChoices = Object.freeze([
  ['teacher', 'math'], ['teacher', 'systems'], ['teacher', 'design'],
  ['lab', 'basic'], ['lab', 'advanced'], ['lab', 'compute']
]);

export function poolKey(type, id, term) {
  return [type, id, term].join('/');
}

export function validatePool(type, id) {
  select(type, ['teacher', 'lab'], '资源类别');
  const allowed = poolChoices.filter(([kind]) => kind === type).map(([, pool]) => pool);
  select(id, allowed, '资源池');
  return [type, id];
}

// 只有验收定级后的到货时数才进入现行已确认供给；待兑现拟增与取消记录一律计 0。
export function confirmedHours(expansion) {
  if (expansion.status === 'full') return expansion.plannedHours;
  if (expansion.status === 'partial') return expansion.arrivedHours ?? 0;
  return 0;
}

export function contingentHours(expansion) {
  return expansion.status === 'pending' ? expansion.plannedHours : 0;
}

export function summarizeExpansions(expansions) {
  const confirmed = new Map();
  const contingent = new Map();
  const records = new Map();
  for (const expansion of expansions) {
    const key = poolKey(expansion.poolType, expansion.poolId, expansion.term);
    confirmed.set(key, (confirmed.get(key) ?? 0) + confirmedHours(expansion));
    contingent.set(key, (contingent.get(key) ?? 0) + contingentHours(expansion));
    if (!records.has(key)) records.set(key, []);
    records.get(key).push(expansion.id);
  }
  return { confirmed, contingent, records };
}

export function isTerminal(expansion) {
  return expansion.status === 'full' || expansion.status === 'partial' || expansion.status === 'cancelled';
}

export function gradeOutcome(plannedHours, actualHours) {
  if (!Number.isSafeInteger(actualHours) || actualHours < 1 || actualHours > plannedHours) {
    return null;
  }
  return actualHours === plannedHours ? 'full' : 'partial';
}
