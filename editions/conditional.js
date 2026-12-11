import { PlanError, conflict } from '../curriculum/input.js';
import { degreeAudit } from '../curriculum/program.js';
import { departmentNames } from '../curriculum/catalog.js';
import { resourceAudit } from '../allocation/budget.js';
import {
  confirmedHours, expansionLabels, poolKey, isTerminal
} from '../allocation/expansion.js';

const labTitles = { basic: '基础实验室', advanced: '综合实验室', compute: '计算实验室' };

export function poolTitleOf(type, id) {
  if (type === 'teacher') return (departmentNames[id] ?? id) + ' · 师资';
  return labTitles[id] ?? id;
}

export function poolLabel(expansion) {
  return poolTitleOf(expansion.poolType, expansion.poolId);
}

export function issueText(issue) {
  return poolTitleOf(issue.type, issue.pool) + ' · 第 ' + issue.term + ' 学期 需求 '
    + issue.demand + 'h / 可用 ' + issue.available + 'h · 缺口 ' + issue.excess + 'h';
}

function withPoolTitle(issue) {
  return { ...issue, poolTitle: poolTitleOf(issue.type, issue.pool) };
}

// 在现行已确认供给（只含已到货核定）下，候选调整到指定人数后的资源审计。
export function auditAtEntrants(plan, entrants, portfolio, catalog, expansions) {
  const unchanged = portfolio.filter(other => other.id !== plan.id);
  const scaled = { ...plan, entrants };
  return resourceAudit([...unchanged, scaled], catalog, { expansions });
}

// 现行确认供给内可承载的最大招生人数（不超过目标规模）。需求对人数单调不减。
export function maxFloorEntrants(plan, portfolio, catalog, expansions) {
  for (let entrants = plan.entrants; entrants >= 1; entrants -= 1) {
    if (auditAtEntrants(plan, entrants, portfolio, catalog, expansions).passed) return entrants;
  }
  return 0;
}

export function defaultRelevantIds(plan, confirmedAudit, expansions) {
  const blocked = new Set(confirmedAudit.overbooked.map(row =>
    [row.type, row.pool, row.term].join('/')));
  return expansions
    .filter(e => e.status === 'pending' && blocked.has(poolKey(e.poolType, e.poolId, e.term)))
    .map(e => e.id);
}

// 附条件签署的完整核定：培养达标、现行供给超额、关联待兑现叠加后平衡、保底人数在现行供给内可行。
export function evaluateConditionalSign({ plan, portfolio, catalog, expansions, expansionIds, floorEntrants }) {
  const degree = degreeAudit(plan, catalog);
  conflict(degree.passed, 'DEGREE_NOT_PASSED', '培养审阅尚未达标，不能办理附条件资源签署', {
    evidence: degree.evidence
  });
  const confirmed = auditAtEntrants(plan, plan.entrants, portfolio, catalog, expansions);
  conflict(!confirmed.passed, 'CONDITIONAL_NOT_NEEDED',
    '现行已确认供给已能承载满额需求，请直接办理常规资源签署');
  const ids = [...new Set(expansionIds ?? [])];
  conflict(ids.length > 0, 'EXPANSION_REQUIRED', '请至少关联一条待兑现扩充计划');
  const linked = ids.map(id => {
    const expansion = expansions.find(item => item.id === id);
    if (!expansion) throw new PlanError('NOT_FOUND', '扩充计划 ' + id + ' 不存在', 404);
    conflict(expansion.status === 'pending', 'EXPANSION_NOT_PENDING',
      '扩充 ' + id + ' 已完成到货核定，不能作为待兑现依据');
    return expansion;
  });
  const contingent = resourceAudit(
    [...portfolio.filter(other => other.id !== plan.id), plan], catalog,
    { expansions, contingentIds: ids });
  conflict(contingent.contingentPassed, 'CONDITIONAL_BASIS',
    '叠加关联扩充的拟增时数后仍不能平衡满额需求', { overbooked: contingent.contingentOverbooked });
  conflict(Number.isSafeInteger(floorEntrants) && floorEntrants >= 1 && floorEntrants <= plan.entrants,
    'FLOOR_SCALE', '保底招生规模须为 1 至满额 ' + plan.entrants + ' 之间的整数',
    { minimum: 1, maximum: plan.entrants });
  const floorDegree = degreeAudit({ ...plan, entrants: floorEntrants }, catalog);
  conflict(floorDegree.passed, 'COVERAGE_REQUIRED',
    '保底规模不得删减基础与实践课程，且须保持 10 学分跨两教学部基础覆盖与 5 学分实践覆盖', {
      foundationCredits: floorDegree.foundationCredits,
      practiceCredits: floorDegree.practiceCredits,
      evidence: floorDegree.evidence
    });
  const floor = auditAtEntrants(plan, floorEntrants, portfolio, catalog, expansions);
  conflict(floor.passed, 'FLOOR_CAPACITY', '保底规模在现行已确认供给下仍超载，请下调保底人数', {
    overbooked: floor.overbooked
  });
  return { degree, confirmed, contingent, floor, linked };
}

export function expansionBasisSnapshot(expansion) {
  return {
    id: expansion.id,
    poolType: expansion.poolType,
    poolId: expansion.poolId,
    term: expansion.term,
    plannedHours: expansion.plannedHours,
    arrivedHours: expansion.arrivedHours ?? null,
    status: expansion.status,
    statusLabel: expansionLabels[expansion.status],
    confirmedHours: confirmedHours(expansion)
  };
}

// 签署后到货核定与期间发版冲突的实时状态，供核定落地端点与界面使用。
export function settlementStatus({ signature, plan, portfolio, catalog, expansions }) {
  const basis = signature?.basis ?? null;
  if (!basis) return { state: 'none' };
  const portfolioKeys = portfolio.map(record => [record.id, record.edition]);
  const basisLost = JSON.stringify(portfolioKeys) !== JSON.stringify(basis.portfolio ?? []);
  const linked = basis.expansionIds.map(id => expansions.find(e => e.id === id) ?? null);
  const missing = linked.filter(item => !item).map((_, index) => basis.expansionIds[index]);
  const linkedRows = linked.filter(Boolean);
  const allTerminal = linkedRows.length === basis.expansionIds.length
    && linkedRows.every(isTerminal);
  const allFull = allTerminal && linkedRows.every(e => e.status === 'full');
  const confirmedAudit = auditAtEntrants(plan, plan.entrants, portfolio, catalog, expansions);
  const floorEntrants = basis.floorEntrants;
  const floorAudit = auditAtEntrants(plan, floorEntrants, portfolio, catalog, expansions);
  const fullFeasible = confirmedAudit.passed;
  const floorFeasible = floorAudit.passed;
  const maxFloor = maxFloorEntrants(plan, portfolio, catalog, expansions);
  return {
    state: basisLost ? 'basis-lost' : allTerminal ? 'graded' : 'pending-arrival',
    basisLost,
    missing,
    linked: linkedRows.map(expansion => ({
      ...expansionBasisSnapshot(expansion), poolTitle: poolLabel(expansion)
    })),
    allTerminal,
    allFull,
    fullFeasible,
    floorFeasible,
    maxFloor,
    targetEntrants: basis.targetEntrants,
    floorEntrants,
    fullIssues: confirmedAudit.overbooked.map(withPoolTitle),
    floorIssues: floorAudit.overbooked.map(withPoolTitle)
  };
}
