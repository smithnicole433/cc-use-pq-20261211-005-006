import { createHash } from 'node:crypto';
import { degreeAudit } from '../curriculum/program.js';
import { capacityChanges, resourceAudit } from '../allocation/budget.js';

export function inputFingerprint(plan, portfolio, expansions = []) {
  return createHash('sha256').update(JSON.stringify({
    plan: [plan.id, plan.version],
    portfolio: portfolio.map(record => [record.id, record.edition]),
    expansions: expansions.map(record => [record.id, record.status, record.plannedHours, record.arrivedHours ?? 0])
  })).digest('hex');
}

export function auditCandidate(plan, portfolio, catalog, expansions = []) {
  const unchanged = portfolio.filter(other => other.id !== plan.id);
  const degree = degreeAudit(plan, catalog);
  const baseline = resourceAudit(portfolio, catalog);
  const capacity = resourceAudit([...unchanged, plan], catalog, { expansions });
  return {
    fingerprint: inputFingerprint(plan, portfolio, expansions),
    degree,
    capacity,
    changes: capacityChanges(baseline, capacity),
    comparableEditions: portfolio.map(item => ({ program: item.id, edition: item.edition, entrants: item.entrants }))
  };
}

export function relevantSignatures(signatures, fingerprint) {
  return ['degree', 'capacity'].map(key => {
    const signature = signatures[key];
    return {
      key,
      recorded: signature ?? null,
      valid: Boolean(signature && signature.fingerprint === fingerprint)
    };
  });
}
