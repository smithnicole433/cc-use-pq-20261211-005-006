import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { buildCatalog } from '../curriculum/catalog.js';
import { fields, identifier, label, lookup, number, select, conflict, assertFact } from '../curriculum/input.js';
import { degreeAudit, normalizeProgram } from '../curriculum/program.js';
import { auditCandidate, relevantSignatures } from './audit.js';
import { compareEditions } from './compare.js';
import { portfolioPool, portfolioTerm } from '../allocation/portfolio.js';
import { capacityCalendar, resourceAudit } from '../allocation/budget.js';
import {
  confirmedHours, expansionLabels, gradeOutcome, poolKey, summarizeExpansions, validatePool
} from '../allocation/expansion.js';
import {
  auditAtEntrants, defaultRelevantIds, evaluateConditionalSign, expansionBasisSnapshot,
  maxFloorEntrants, poolLabel, poolTitleOf, settlementStatus
} from './conditional.js';

const schema = `
  PRAGMA foreign_keys=ON;
  PRAGMA busy_timeout=4000;
  PRAGMA journal_mode=WAL;
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, release INTEGER NOT NULL, draft TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS editions (
    id TEXT NOT NULL REFERENCES plans(id), edition INTEGER NOT NULL, snapshot TEXT NOT NULL,
    PRIMARY KEY(id,edition)
  );
  CREATE TABLE IF NOT EXISTS actions (
    request TEXT PRIMARY KEY, digest TEXT NOT NULL, id TEXT NOT NULL,
    stamp TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS plan_actions ON actions(id, stamp);
  CREATE TABLE IF NOT EXISTS expansions (
    id TEXT PRIMARY KEY, poolType TEXT NOT NULL, poolId TEXT NOT NULL, term INTEGER NOT NULL,
    plannedHours INTEGER NOT NULL, arrivedHours INTEGER, status TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '', createdStamp TEXT NOT NULL,
    gradedStamp TEXT, gradeNote TEXT NOT NULL DEFAULT ''
  );
`;

const actionNames = ['create', 'revise', 'sign', 'publish', 'settle',
  'expand-register', 'expand-grade', 'expand-cancel'];
const expansionActions = new Set(['expand-register', 'expand-grade', 'expand-cancel']);

// 兼容不同工位脚本可能使用的同义动作名，统一归一到本台的规范动作。
const actionAliases = Object.freeze({
  'expansion-register': 'expand-register',
  'expansion.register': 'expand-register',
  'register-expansion': 'expand-register',
  'expansion-create': 'expand-register',
  'expansion-add': 'expand-register',
  'expansion-grade': 'expand-grade',
  'expansion.grade': 'expand-grade',
  'expand-arrive': 'expand-grade',
  'expansion-confirm': 'expand-grade',
  'confirm-arrival': 'expand-grade',
  'arrival-confirm': 'expand-grade',
  'grade-expansion': 'expand-grade',
  'expansion-cancel': 'expand-cancel',
  'expansion.cancel': 'expand-cancel',
  'cancel-expansion': 'expand-cancel',
  'conditional-settle': 'settle',
  'conditional-fulfill': 'settle',
  'fulfill-conditional': 'settle',
  'conditional-publish': 'settle',
  'settle-conditional': 'settle',
  'conditional-implement': 'settle'
});

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right, 'en'))
      .map(([key, data]) => [key, sortKeys(data)]));
  }
  return value;
}

function commandDigest(input) {
  return createHash('sha256').update(JSON.stringify(sortKeys(input))).digest('hex');
}

function brief({ id, version, edition, title, entrants, offerings, signatures }) {
  return { id, version, edition, title, entrants, courseCount: offerings.length, signed: Object.keys(signatures).length };
}

function issueView(issue) {
  return { ...issue, poolTitle: poolTitleOf(issue.type, issue.pool) };
}

export class Store {
  constructor(path, clock = () => new Date()) {
    this.db = new DatabaseSync(path);
    this.db.exec(schema);
    this.migrateActionsForeignKey();
    this.clock = clock;
    this.catalog = buildCatalog();
  }

  // 基线版本的 actions 带 plans 外键；扩充台账动作以扩充编号为对象，需要解除该外键。
  migrateActionsForeignKey() {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actions'").get();
    if (!row?.sql?.includes('REFERENCES plans')) return;
    this.db.exec('PRAGMA foreign_keys=OFF');
    this.db.exec(`
      BEGIN;
      CREATE TABLE actions_new (
        request TEXT PRIMARY KEY, digest TEXT NOT NULL, id TEXT NOT NULL,
        stamp TEXT NOT NULL, action TEXT NOT NULL, result TEXT NOT NULL
      );
      INSERT INTO actions_new(request,digest,id,stamp,action,result)
        SELECT request,digest,id,stamp,action,result FROM actions;
      DROP TABLE actions;
      ALTER TABLE actions_new RENAME TO actions;
      CREATE INDEX IF NOT EXISTS plan_actions ON actions(id, stamp);
      COMMIT;
      PRAGMA foreign_keys=ON;
    `);
  }

  close() {
    this.db.close();
  }

  raw(id) {
    const row = this.db.prepare('SELECT draft FROM plans WHERE id=?').get(id);
    return row ? JSON.parse(row.draft) : undefined;
  }

  plan(id) {
    return lookup(this.raw(identifier(id, '方案编号')), '培养方案');
  }

  expansions() {
    return this.db.prepare('SELECT * FROM expansions ORDER BY id').all();
  }

  expansion(id) {
    return lookup(this.db.prepare('SELECT * FROM expansions WHERE id=?').get(id), '扩充计划');
  }

  expansionLedger() {
    const expansions = this.expansions();
    const totals = summarizeExpansions(expansions);
    const pools = capacityCalendar().map(row => {
      const key = poolKey(row.type, row.id, row.term);
      const expansionHours = totals.confirmed.get(key) ?? 0;
      return {
        type: row.type, id: row.id, title: row.title, term: row.term,
        limit: row.limit, protectedHours: row.protectedHours,
        baseAvailable: row.limit - row.protectedHours,
        expansionHours,
        available: row.limit - row.protectedHours + expansionHours
      };
    });
    return {
      expansions: expansions.map(expansion => ({
        ...expansion,
        statusLabel: expansionLabels[expansion.status],
        confirmedHours: confirmedHours(expansion),
        poolTitle: poolLabel(expansion)
      })),
      pools
    };
  }

  supplyBasisSnapshot(stamp, expansions = this.expansions()) {
    const totals = summarizeExpansions(expansions);
    const pools = [...totals.confirmed.entries()].map(([key, hours]) => {
      const [type, id, termText] = key.split('/');
      const term = Number(termText);
      const calendar = capacityCalendar().find(row => row.type === type && row.id === id && row.term === term);
      const baseAvailable = calendar ? calendar.limit - calendar.protectedHours : 0;
      return {
        type, id, term, poolTitle: poolTitleOf(type, id),
        baseAvailable, confirmedExpansionHours: hours, baseAvailablePlus: baseAvailable + hours
      };
    });
    return {
      stamp,
      expansions: expansions.map(expansion => ({ ...expansionBasisSnapshot(expansion), poolTitle: poolLabel(expansion) })),
      pools
    };
  }

  registerExpansion(data, stamp) {
    fields(data, ['poolType', 'poolId', 'term', 'plannedHours', 'note'], '扩充登记');
    const [poolType, poolId] = validatePool(data.poolType, data.poolId);
    const term = number(data.term, '学期', 1, 6);
    const plannedHours = number(data.plannedHours, '拟增时数', 1, 240);
    const note = typeof data.note === 'string' && data.note.trim()
      ? label(data.note, '扩充说明', 160) : '';
    const count = this.db.prepare('SELECT COUNT(*) AS n FROM expansions').get().n;
    const id = 'EXP-' + String(count + 1).padStart(2, '0');
    this.db.prepare(`
      INSERT INTO expansions(id,poolType,poolId,term,plannedHours,arrivedHours,status,note,createdStamp,gradedStamp,gradeNote)
      VALUES(?,?,?,?,?,NULL,'pending',?,?,NULL,'')
    `).run(id, poolType, poolId, term, plannedHours, note, stamp);
    return this.expansion(id);
  }

  gradeExpansion(id, data, stamp) {
    fields(data, ['actualHours', 'note'], '到货核定');
    const expansion = this.expansion(identifier(id, '扩充编号'));
    conflict(expansion.status === 'pending', 'EXPANSION_STATE', '该扩充已完成到货核定，不能重复定级');
    const outcome = gradeOutcome(expansion.plannedHours, data.actualHours);
    conflict(outcome !== null, 'EXPANSION_HOURS',
      '实到新增时数须为 1 至 ' + expansion.plannedHours + ' 之间的整数；为 0 请使用取消扩充');
    const gradeNote = typeof data.note === 'string' && data.note.trim()
      ? label(data.note, '核定说明', 160) : '';
    this.db.prepare(`
      UPDATE expansions SET status=?, arrivedHours=?, gradedStamp=?, gradeNote=? WHERE id=?
    `).run(outcome, data.actualHours, stamp, gradeNote, expansion.id);
    return this.expansion(expansion.id);
  }

  cancelExpansion(id, data, stamp) {
    fields(data, ['note'], '取消扩充');
    const expansion = this.expansion(identifier(id, '扩充编号'));
    conflict(expansion.status === 'pending', 'EXPANSION_STATE', '该扩充已完成到货核定，不能取消');
    const gradeNote = typeof data.note === 'string' && data.note.trim()
      ? label(data.note, '取消说明', 160) : '';
    this.db.prepare(`
      UPDATE expansions SET status='cancelled', arrivedHours=NULL, gradedStamp=?, gradeNote=? WHERE id=?
    `).run(stamp, gradeNote, expansion.id);
    return this.expansion(expansion.id);
  }

  portfolio() {
    return this.db.prepare(`
      SELECT e.snapshot FROM plans p JOIN editions e ON e.id=p.id AND e.edition=p.release
      ORDER BY p.id
    `).all().map(row => JSON.parse(row.snapshot).plan);
  }

  publishedTerm(term, type) {
    return portfolioTerm(this.portfolio(), this.catalog, term, type, this.expansions());
  }

  publishedPool(term, type, rawId) {
    const id = select(rawId, ['math', 'systems', 'design', 'basic', 'advanced', 'compute'], '资源编号');
    return lookup(portfolioPool(this.portfolio(), this.catalog, term, type, id, this.expansions()), '该资源池');
  }

  save(plan) {
    this.db.prepare(`
      INSERT INTO plans(id,version,release,draft) VALUES (?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version,release=excluded.release,draft=excluded.draft
    `).run(plan.id, plan.version, plan.edition, JSON.stringify(plan));
  }

  candidates({ after = '', limit = 10 } = {}) {
    if (after) identifier(after, '页码位置');
    number(limit, '每页数量', 1, 24);
    const rows = this.db.prepare('SELECT draft FROM plans WHERE id>? ORDER BY id LIMIT ?').all(after, limit + 1);
    const plans = rows.slice(0, limit).map(row => brief(JSON.parse(row.draft)));
    return { plans, next: rows.length > limit ? plans.at(-1).id : null };
  }

  overview(id) {
    const plan = this.plan(id);
    const audit = auditCandidate(plan, this.portfolio(), this.catalog, this.expansions());
    const conditionalSignature = plan.signatures?.conditional ?? null;
    return {
      ...brief(plan),
      degreePassed: audit.degree.passed,
      capacityPassed: audit.capacity.passed,
      foundationCredits: audit.degree.foundationCredits,
      practiceCredits: audit.degree.practiceCredits,
      degreeIssues: audit.degree.evidence.length,
      capacityIssues: audit.capacity.overbooked.length,
      conditional: conditionalSignature ? {
        floorEntrants: conditionalSignature.basis.floorEntrants,
        targetEntrants: conditionalSignature.basis.targetEntrants,
        expansionIds: conditionalSignature.basis.expansionIds,
        note: conditionalSignature.note
      } : null,
      signatures: relevantSignatures(plan.signatures, audit.fingerprint)
    };
  }

  curriculum(id) {
    const plan = this.plan(id);
    const degree = degreeAudit(plan, this.catalog);
    return {
      version: plan.version, plan: { title: plan.title, entrants: plan.entrants, offerings: plan.offerings },
      catalog: this.catalog.inDependencyOrder().map(course => ({ id: course.id, title: course.title })),
      ...degree
    };
  }

  allocation(id) {
    const plan = this.plan(id);
    const audit = auditCandidate(plan, this.portfolio(), this.catalog, this.expansions());
    return { version: plan.version, ...audit.capacity, changes: audit.changes,
      compared: audit.comparableEditions };
  }

  conditional(id) {
    const plan = this.plan(id);
    const expansions = this.expansions();
    const portfolio = this.portfolio();
    const audit = auditCandidate(plan, portfolio, this.catalog, expansions);
    const confirmed = audit.capacity;
    const relevantIds = defaultRelevantIds(plan, confirmed, expansions);
    const contingent = relevantIds.length
      ? resourceAudit(
        [...portfolio.filter(other => other.id !== id), plan], this.catalog,
        { expansions, contingentIds: relevantIds })
      : null;
    const maxFloor = maxFloorEntrants(plan, portfolio, this.catalog, expansions);
    const settlement = settlementStatus({
      signature: plan.signatures?.conditional ?? null, plan, portfolio,
      catalog: this.catalog, expansions
    });
    return {
      version: plan.version,
      fingerprint: audit.fingerprint,
      plan: { id: plan.id, title: plan.title, entrants: plan.entrants },
      degree: {
        passed: audit.degree.passed,
        foundationCredits: audit.degree.foundationCredits,
        practiceCredits: audit.degree.practiceCredits,
        foundations: audit.degree.foundations,
        evidence: audit.degree.evidence
      },
      confirmed: { passed: confirmed.passed, issues: confirmed.overbooked.map(issueView) },
      contingent: {
        ids: relevantIds,
        passed: contingent?.contingentPassed ?? false,
        issues: (contingent?.contingentOverbooked ?? []).map(issueView)
      },
      floor: { maxEntrants: maxFloor },
      expansions: expansions.map(expansion => ({
        ...expansionBasisSnapshot(expansion),
        statusLabel: expansionLabels[expansion.status],
        poolTitle: poolLabel(expansion),
        relevant: relevantIds.includes(expansion.id)
      })),
      canSign: audit.degree.passed && !confirmed.passed
        && expansions.some(expansion => expansion.status === 'pending'),
      signature: plan.signatures?.conditional ?? null,
      settlement
    };
  }

  history(id) {
    this.plan(id);
    return this.db.prepare('SELECT edition,snapshot FROM editions WHERE id=? ORDER BY edition DESC').all(id)
      .map(row => {
        const { plan, stamp, audit } = JSON.parse(row.snapshot);
        return { edition: row.edition, title: plan.title, entrants: plan.entrants, stamp,
          foundationCredits: audit.degree.foundationCredits, practiceCredits: audit.degree.practiceCredits };
      });
  }

  edition(id, edition) {
    this.plan(id);
    number(edition, '发布版号', 1, Number.MAX_SAFE_INTEGER);
    const row = this.db.prepare('SELECT snapshot FROM editions WHERE id=? AND edition=?').get(id, edition);
    return JSON.parse(lookup(row, '发布版').snapshot);
  }

  activity(id, before = Number.MAX_SAFE_INTEGER) {
    this.plan(id);
    number(before, '操作记录截点', 1, Number.MAX_SAFE_INTEGER);
    const rows = this.db.prepare(`
      SELECT rowid AS sequence,action,stamp,result FROM actions WHERE id=? AND rowid<?
      ORDER BY rowid DESC LIMIT 13
    `).all(id, before);
    const events = rows.slice(0, 12).map(row => {
      const result = JSON.parse(row.result);
      return { number: row.sequence, action: row.action, stamp: row.stamp,
        version: result.plan?.version ?? result.version ?? 0, publication: result.published ?? null };
    });
    return { events, before: rows.length > 12 ? events.at(-1).number : null };
  }

  difference(id, before, after) {
    return compareEditions(this.edition(id, before), this.edition(id, after));
  }

  execute(input) {
    fields(input, ['id', 'request', 'version', 'action', 'data'], '操作');
    const id = identifier(input.id, '操作对象编号');
    const request = identifier(input.request, '请求编号');
    number(input.version, '候选版次', 0, Number.MAX_SAFE_INTEGER);
    if (actionAliases[input.action]) input.action = actionAliases[input.action];
    select(input.action, actionNames, '操作类型');
    const fingerprint = commandDigest(input);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.db.prepare('SELECT digest,result FROM actions WHERE request=?').get(request);
      if (previous) {
        conflict(previous.digest === fingerprint, 'REQUEST_USED', '请求编号已用于其他操作');
        this.db.exec('COMMIT');
        return { ...JSON.parse(previous.result), replayed: true };
      }
      const stamp = this.clock().toISOString();
      if (expansionActions.has(input.action)) {
        const result = this.applyExpansionAction(input, stamp);
        this.db.prepare('INSERT INTO actions(request,digest,id,stamp,action,result) VALUES(?,?,?,?,?,?)')
          .run(request, fingerprint, id, stamp, input.action, JSON.stringify(result));
        this.db.exec('COMMIT');
        return { ...result, replayed: false };
      }

      const plan = this.raw(id);
      if (input.action === 'create') {
        conflict(!plan && input.version === 0, 'DUPLICATE_PLAN', '同名方案已经存在或初始版次有误');
      } else {
        lookup(plan, '培养方案');
        conflict(plan.version === input.version, 'STALE_PLAN', '候选版本已变更，请读取最新版',
          { version: plan.version });
      }

      const { current, published } = this.apply(plan, input, stamp);
      this.save(current);
      if (published) {
        this.db.prepare('INSERT INTO editions(id,edition,snapshot) VALUES(?,?,?)')
          .run(id, published.plan.edition, JSON.stringify(published));
      }
      const result = { plan: brief(current), published: published?.plan.edition ?? null, stamp };
      this.db.prepare('INSERT INTO actions(request,digest,id,stamp,action,result) VALUES(?,?,?,?,?,?)')
        .run(request, fingerprint, id, stamp, input.action, JSON.stringify(result));
      this.db.exec('COMMIT');
      return { ...result, replayed: false };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  applyExpansionAction(input, stamp) {
    if (input.action === 'expand-register') return { expansion: this.registerExpansion(input.data, stamp) };
    if (input.action === 'expand-grade') {
      return { expansion: this.gradeExpansion(input.id, input.data, stamp) };
    }
    return { expansion: this.cancelExpansion(input.id, input.data, stamp) };
  }

  apply(plan, input, stamp) {
    if (input.action === 'create' || input.action === 'revise') {
      return { current: { ...normalizeProgram(input.data, this.catalog), id: input.id,
        version: (plan?.version ?? 0) + 1, edition: plan?.edition ?? 0, signatures: {} } };
    }
    const audit = auditCandidate(plan, this.portfolio(), this.catalog, this.expansions());
    if (input.action === 'sign') {
      const rawKey = select(input.data.key,
        ['degree', 'capacity', 'conditional', 'capacity-conditional', 'conditional-capacity'], '论证岗位');
      const key = rawKey === 'capacity-conditional' || rawKey === 'conditional-capacity'
        ? 'conditional' : rawKey;
      const note = label(input.data.note, '审阅意见', 160);
      conflict(input.data.fingerprint === audit.fingerprint, 'STALE_AUDIT', '论证依据已变更，请重新阅读');
      if (key === 'conditional') return this.applyConditionalSign(plan, input.data, note, audit, stamp);
      fields(input.data, ['key', 'note', 'fingerprint'], '签署');
      conflict(audit[key].passed, 'AUDIT_FAILED', '论证有未解决事项', { key });
      return { current: { ...plan, signatures: { ...plan.signatures,
        [key]: { key, note, stamp, fingerprint: audit.fingerprint } } } };
    }

    if (input.action === 'settle') {
      fields(input.data, ['note', 'scale', 'entrants'], '附条件核定落地');
      const scale = select(input.data.scale, ['full', 'floor'], '落地方式');
      const note = label(input.data.note, '核定说明', 160);
      return this.applySettle(plan, input.data, scale, note, stamp);
    }

    fields(input.data, ['note'], '发布');
    const note = label(input.data.note, '发布说明', 160);
    conflict(audit.degree.passed && audit.capacity.passed, 'AUDIT_FAILED', '先修与资源检查须全部通过',
      { degree: audit.degree.evidence, capacity: audit.capacity.overbooked });
    conflict(relevantSignatures(plan.signatures, audit.fingerprint).every(item => item.valid),
      'SIGNATURE_REQUIRED', '需要当前候选与有效供给下的两项签署');
    const current = { ...plan, version: plan.version + 1, edition: plan.edition + 1, signatures: {} };
    const published = {
      plan: { ...current, signatures: plan.signatures }, audit, note, stamp,
      supplyBasis: this.supplyBasisSnapshot(stamp, this.expansions())
    };
    return { current, published };
  }

  applyConditionalSign(plan, data, note, audit, stamp) {
    assertFact(Array.isArray(data.expansionIds), 'FIELDS', '关联扩充须为编号数组');
    const expansions = this.expansions();
    const evaluation = evaluateConditionalSign({
      plan, portfolio: this.portfolio(), catalog: this.catalog, expansions,
      expansionIds: data.expansionIds, floorEntrants: data.floorEntrants
    });
    const signature = {
      key: 'conditional', note, stamp, fingerprint: audit.fingerprint,
      basis: {
        expansionIds: evaluation.linked.map(item => item.id),
        floorEntrants: data.floorEntrants,
        targetEntrants: plan.entrants,
        portfolio: this.portfolio().map(record => [record.id, record.edition]),
        confirmedOverbooked: evaluation.confirmed.overbooked,
        contingentOverbooked: evaluation.contingent.contingentOverbooked,
        floorOverbooked: evaluation.floor.overbooked,
        degree: {
          foundationCredits: evaluation.degree.foundationCredits,
          practiceCredits: evaluation.degree.practiceCredits,
          foundations: evaluation.degree.foundations
        }
      }
    };
    return { current: { ...plan, signatures: { ...plan.signatures, conditional: signature } } };
  }

  applySettle(plan, data, scale, note, stamp) {
    const signature = plan.signatures?.conditional;
    conflict(Boolean(signature), 'CONDITIONAL_SIGN_REQUIRED', '请先办理附条件资源签署');
    const basis = signature.basis;
    const portfolio = this.portfolio();
    const currentPortfolio = portfolio.map(record => [record.id, record.edition]);
    conflict(JSON.stringify(currentPortfolio) === JSON.stringify(basis.portfolio ?? []),
      'CONDITIONAL_BASIS_LOST', '附条件签署后已有其他方案发版挤占同池余量，旧签署失效，须重新审阅',
      { portfolio: currentPortfolio });
    const expansions = this.expansions();
    const linked = basis.expansionIds.map(id => this.expansion(id));
    const status = settlementStatus({ signature, plan, portfolio, catalog: this.catalog, expansions });
    conflict(status.state !== 'pending-arrival', 'EXPANSION_PENDING', '关联扩充尚未全部完成到货核定');

    let approved;
    if (scale === 'full') {
      conflict(status.allFull, 'FULL_ARRIVAL_REQUIRED',
        '关联扩充未全部全额到货，原满额规模不能落实');
      approved = plan.entrants;
      conflict(status.fullFeasible, 'SETTLE_CAPACITY',
        '全额到货后的实到供给仍不能覆盖满额需求，须下调人数重核重签',
        { overbooked: status.fullIssues });
    } else {
      approved = data.entrants === null || data.entrants === undefined
        ? basis.floorEntrants : data.entrants;
      number(approved, '核定人数', 1, basis.floorEntrants);
      const floorAudit = auditAtEntrants(plan, approved, portfolio, this.catalog, expansions);
      conflict(floorAudit.passed, 'SETTLE_CAPACITY',
        '核定人数超出当时实到可用余量，仅允许在覆盖范围内落地或下调人数重核重签',
        { overbooked: floorAudit.overbooked, maxEntrants: status.maxFloor });
    }

    const landed = { ...plan, entrants: approved };
    const degree = degreeAudit(landed, this.catalog);
    conflict(degree.passed, 'COVERAGE_REQUIRED',
      '任何保底或核减安排都严禁删减基础与实践课程，严禁跌破 10 学分跨两教学部基础覆盖或 5 学分实践覆盖', {
        foundationCredits: degree.foundationCredits,
        practiceCredits: degree.practiceCredits,
        evidence: degree.evidence
      });
    const candidateAudit = auditCandidate(landed, portfolio, this.catalog, expansions);
    conflict(candidateAudit.capacity.passed, 'SETTLE_CAPACITY', '核定人数在当时实到供给下仍超额',
      { overbooked: candidateAudit.capacity.overbooked });

    const settlement = {
      kind: scale === 'full' ? 'conditional-full' : 'conditional-floor',
      note, stamp,
      targetEntrants: basis.targetEntrants,
      approvedEntrants: approved,
      floorEntrants: basis.floorEntrants,
      expansionBasis: linked.map(expansion => ({
        ...expansionBasisSnapshot(expansion), poolTitle: poolLabel(expansion)
      })),
      portfolio: currentPortfolio,
      degree: {
        foundationCredits: degree.foundationCredits,
        practiceCredits: degree.practiceCredits,
        foundations: degree.foundations
      }
    };
    const current = { ...plan, entrants: approved, version: plan.version + 1, edition: plan.edition + 1, signatures: {} };
    const published = {
      plan: { ...current, signatures: plan.signatures },
      audit: candidateAudit, note, stamp, settlement,
      supplyBasis: this.supplyBasisSnapshot(stamp, expansions)
    };
    return { current, published };
  }

  review(id) {
    const plan = this.plan(id);
    const { fingerprint, degree, capacity } = auditCandidate(plan, this.portfolio(), this.catalog, this.expansions());
    return {
      version: plan.version, fingerprint,
      degree: { passed: degree.passed, evidence: degree.evidence },
      capacity: { passed: capacity.passed, evidence: capacity.overbooked },
      signatures: relevantSignatures(plan.signatures, fingerprint)
    };
  }
}
