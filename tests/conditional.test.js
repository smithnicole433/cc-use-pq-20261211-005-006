import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { application } from '../server/http.js';
import { Store } from '../editions/store.js';
import { manufacturing } from '../editions/demo.js';
import { rejects, setup } from './scenario.js';

const fixedClock = () => new Date('2026-12-11T00:00:00Z');

function expansionActor(store) {
  let sequence = 0;
  return (id, action, data) => store.execute({
    id, request: 'EXP-REQ-' + String(++sequence).padStart(3, '0'),
    version: 0, action, data
  });
}

// 与验收场景一致的 canonical 数据：COND-01 满额 35 人同时超额数理第1学期师资与综合实验室第4学期。
function seedCanonical(store) {
  store.execute({
    id: 'COND-01', request: 'COND-CREATE', version: 0, action: 'create',
    data: manufacturing(35)
  });
  const act = expansionActor(store);
  const exp1 = act('EXPANSION', 'expand-register', {
    poolType: 'teacher', poolId: 'math', term: 1, plannedHours: 4, note: '师资立项'
  }).expansion;
  const exp2 = act('EXPANSION', 'expand-register', {
    poolType: 'lab', poolId: 'advanced', term: 4, plannedHours: 8, note: '设备立项'
  }).expansion;
  return { act, exp1, exp2 };
}

function signDegree(store, id = 'COND-01') {
  const review = store.review(id);
  store.execute({
    id, request: 'SIGN-DEGREE-' + id, version: review.version, action: 'sign',
    data: { key: 'degree', note: '培养审阅达标', fingerprint: review.fingerprint }
  });
  return review;
}

function conditionalSign(store, { ids = ['EXP-01', 'EXP-02'], floor = 25, request = 'COND-SIGN' } = {}) {
  const view = store.conditional('COND-01');
  return store.execute({
    id: 'COND-01', request, version: view.version, action: 'sign',
    data: {
      key: 'conditional', expansionIds: ids, floorEntrants: floor,
      note: '附条件签署', fingerprint: view.fingerprint
    }
  });
}

test('待兑现拟增时数不计入现行已确认供给，常规发布仍被容量拦截', context => {
  const { store } = setup(context);
  seedCanonical(store);
  const advanced = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  const math = store.publishedTerm(1, 'teacher').budgets.find(row => row.id === 'math');
  assert.equal(advanced.available, 20);
  assert.equal(advanced.expansionHours, 0);
  assert.equal(math.available, 24);
  assert.equal(math.expansionHours, 0);
  const review = store.review('COND-01');
  assert.equal(review.degree.passed, true);
  assert.equal(review.capacity.passed, false);
  rejects(() => {
    store.execute({
      id: 'COND-01', request: 'BAD-CAP-SIGN', version: review.version, action: 'sign',
      data: { key: 'capacity', note: 'x', fingerprint: review.fingerprint }
    });
  }, 'AUDIT_FAILED', { key: 'capacity' });
  rejects(() => {
    store.execute({
      id: 'COND-01', request: 'BAD-PUBLISH', version: review.version, action: 'publish',
      data: { note: '强行满额' }
    });
  }, 'AUDIT_FAILED');
  assert.deepEqual(store.history('COND-01'), []);
  assert.deepEqual(store.portfolio(), []);
});

test('扩充登记校验资源池学期时数，到货定级一次性且区分全额与部分', context => {
  const { store } = setup(context);
  const act = expansionActor(store);
  rejects(() => act('EXPANSION', 'expand-register', {
    poolType: 'lab', poolId: 'math', term: 1, plannedHours: 4, note: ''
  }), 'CHOICE');
  rejects(() => act('EXPANSION', 'expand-register', {
    poolType: 'lab', poolId: 'advanced', term: 9, plannedHours: 4, note: ''
  }), 'NUMBER');
  rejects(() => act('EXPANSION', 'expand-register', {
    poolType: 'lab', poolId: 'advanced', term: 4, plannedHours: 0, note: ''
  }), 'NUMBER');
  rejects(() => act('EXPANSION', 'expand-register', {
    poolType: 'lab', poolId: 'advanced', term: 4, plannedHours: 8, note: '', extra: 1
  }), 'FIELDS');
  const exp = act('EXPANSION', 'expand-register', {
    poolType: 'lab', poolId: 'advanced', term: 4, plannedHours: 8, note: ''
  }).expansion;
  assert.equal(exp.id, 'EXP-01');
  assert.equal(exp.status, 'pending');
  rejects(() => act('EXP-01', 'expand-grade', { actualHours: 0, note: '' }), 'EXPANSION_HOURS');
  rejects(() => act('EXP-01', 'expand-grade', { actualHours: 9, note: '' }), 'EXPANSION_HOURS');
  const partial = act('EXP-01', 'expand-grade', { actualHours: 2, note: '到货一部分' }).expansion;
  assert.equal(partial.status, 'partial');
  assert.equal(partial.arrivedHours, 2);
  rejects(() => act('EXP-01', 'expand-grade', { actualHours: 8, note: '' }), 'EXPANSION_STATE');
  rejects(() => act('EXP-01', 'expand-cancel', { note: '' }), 'EXPANSION_STATE');
  const ledger = store.expansionLedger();
  assert.equal(ledger.expansions[0].confirmedHours, 2);
  assert.equal(ledger.pools.find(row => row.id === 'advanced' && row.term === 4).available, 22);

  const cancelled = act('EXPANSION', 'expand-register', {
    poolType: 'teacher', poolId: 'design', term: 4, plannedHours: 6, note: ''
  }).expansion;
  const canceledRow = act('EXP-02', 'expand-cancel', { note: '设备延期取消' }).expansion;
  assert.equal(canceledRow.status, 'cancelled');
  assert.equal(canceledRow.arrivedHours ?? 0, 0);
  assert.equal(cancelled.id, 'EXP-02');
  assert.equal(store.expansionLedger().pools.find(row => row.id === 'design' && row.term === 4).expansionHours, 0);
});

test('附条件签署要求培养达标、现行超额、关联叠加平衡且保底在现行供给内', context => {
  const { store } = setup(context);
  seedCanonical(store);
  const view = store.conditional('COND-01');
  assert.equal(view.canSign, true);
  assert.equal(view.confirmed.issues.length, 2);
  assert.deepEqual(view.contingent.ids, ['EXP-01', 'EXP-02']);
  assert.equal(view.contingent.passed, true);
  assert.equal(view.floor.maxEntrants, 32);

  // 未先读最新指纹不能签署。
  rejects(() => store.execute({
    id: 'COND-01', request: 'STALE-COND', version: 1, action: 'sign',
    data: { key: 'conditional', expansionIds: ['EXP-01', 'EXP-02'], floorEntrants: 25, note: 'x', fingerprint: 'old' }
  }), 'STALE_AUDIT');

  // 保底人数超过满额或在现行供给下不可行。
  rejects(() => conditionalSign(store, { floor: 36, request: 'COND-BAD-FLOOR-1' }), 'FLOOR_SCALE');
  rejects(() => conditionalSign(store, { floor: 33, request: 'COND-BAD-FLOOR-2' }), 'FLOOR_CAPACITY');
  // 不关联扩充。
  rejects(() => conditionalSign(store, { ids: [], request: 'COND-NO-EXP' }), 'EXPANSION_REQUIRED');
  // 只关联覆盖数理池的 EXP-01，综合实验室缺口仍在。
  rejects(() => conditionalSign(store, { ids: ['EXP-01'], request: 'COND-WEAK' }), 'CONDITIONAL_BASIS');

  signDegree(store);
  const signed = conditionalSign(store);
  assert.equal(signed.plan.signed, 2);
  const record = store.plan('COND-01').signatures.conditional;
  assert.deepEqual(record.basis.expansionIds, ['EXP-01', 'EXP-02']);
  assert.equal(record.basis.floorEntrants, 25);
  assert.deepEqual(record.basis.degree, {
    foundationCredits: 14, practiceCredits: 5,
    foundations: ['数理教学部', '工程教学部']
  });
  const after = store.conditional('COND-01');
  assert.equal(after.settlement.state, 'pending-arrival');
  assert.equal(after.settlement.floorFeasible, true);
});

test('部分到货拦截满额，仅允许按约定保底 25 人核定落地并冻结实到依据', context => {
  const { store } = setup(context);
  const { act } = seedCanonical(store);
  signDegree(store);
  conditionalSign(store);
  act('EXP-01', 'expand-grade', { actualHours: 4, note: '师资按时到位' });
  act('EXP-02', 'expand-grade', { actualHours: 2, note: '设备只到一部分' });

  const view = store.conditional('COND-01');
  assert.equal(view.settlement.state, 'graded');
  assert.equal(view.settlement.allFull, false);
  assert.equal(view.settlement.fullFeasible, false);
  assert.equal(view.settlement.floorFeasible, true);
  assert.deepEqual(view.settlement.fullIssues.map(i => [i.pool, i.term, i.demand, i.available, i.excess]),
    [['advanced', 4, 24, 22, 2]]);

  rejects(() => store.execute({
    id: 'COND-01', request: 'SETTLE-FULL', version: view.version, action: 'settle',
    data: { note: '试图满额', scale: 'full', entrants: null }
  }), 'FULL_ARRIVAL_REQUIRED');

  const command = {
    id: 'COND-01', request: 'SETTLE-FLOOR', version: view.version, action: 'settle',
    data: { note: '部分到货，按保底 25 人落地', scale: 'floor', entrants: null }
  };
  const outcome = store.execute(command);
  assert.equal(outcome.published, 1);
  assert.equal(outcome.plan.entrants, 25);
  assert.equal(outcome.plan.version, 2);
  assert.deepEqual(store.execute(command), { ...outcome, replayed: true });

  const frozen = store.edition('COND-01', 1);
  assert.equal(frozen.plan.entrants, 25);
  assert.equal(frozen.settlement.kind, 'conditional-floor');
  assert.equal(frozen.settlement.targetEntrants, 35);
  assert.equal(frozen.settlement.approvedEntrants, 25);
  assert.equal(frozen.settlement.floorEntrants, 25);
  assert.equal(frozen.audit.degree.foundationCredits, 14);
  assert.equal(frozen.audit.degree.practiceCredits, 5);
  assert.equal(frozen.audit.capacity.passed, true);
  const basis2 = frozen.settlement.expansionBasis.find(row => row.id === 'EXP-02');
  assert.deepEqual([basis2.status, basis2.plannedHours, basis2.arrivedHours, basis2.confirmedHours],
    ['partial', 8, 2, 2]);
  assert.deepEqual(store.portfolio().map(plan => [plan.id, plan.edition, plan.entrants]),
    [['COND-01', 1, 25]]);
  const advanced = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  assert.deepEqual([advanced.committed, advanced.available, advanced.remaining, advanced.expansionHours],
    [16, 22, 6, 2]);
  assert.equal(store.history('COND-01')[0].entrants, 25);
});

test('全额到货且无期间冲突时可按满额 35 人落实生效', context => {
  const { store } = setup(context);
  const { act } = seedCanonical(store);
  signDegree(store);
  conditionalSign(store);
  act('EXP-01', 'expand-grade', { actualHours: 4, note: '' });
  act('EXP-02', 'expand-grade', { actualHours: 8, note: '全额到货' });
  const view = store.conditional('COND-01');
  assert.equal(view.settlement.allFull, true);
  assert.equal(view.settlement.fullFeasible, true);
  const outcome = store.execute({
    id: 'COND-01', request: 'SETTLE-FULL-OK', version: view.version, action: 'settle',
    data: { note: '扩充全额到位，按满额落实', scale: 'full', entrants: null }
  });
  assert.equal(outcome.published, 1);
  assert.equal(outcome.plan.entrants, 35);
  const frozen = store.edition('COND-01', 1);
  assert.equal(frozen.settlement.kind, 'conditional-full');
  assert.equal(frozen.settlement.approvedEntrants, 35);
  assert.equal(frozen.audit.capacity.passed, true);
  const advanced = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  assert.deepEqual([advanced.committed, advanced.available, advanced.remaining], [24, 28, 4]);
});

test('扩充取消时满额被拦截，保底规模仍可在基础供给内落地', context => {
  const { store } = setup(context);
  const { act } = seedCanonical(store);
  signDegree(store);
  conditionalSign(store);
  act('EXP-01', 'expand-grade', { actualHours: 4, note: '' });
  act('EXP-02', 'expand-cancel', { note: '设备延期，本批取消' });
  const view = store.conditional('COND-01');
  assert.equal(view.settlement.state, 'graded');
  assert.equal(view.settlement.fullFeasible, false);
  assert.equal(view.settlement.floorFeasible, true);
  rejects(() => store.execute({
    id: 'COND-01', request: 'SETTLE-FULL-CANCEL', version: view.version, action: 'settle',
    data: { note: 'x', scale: 'full', entrants: null }
  }), 'FULL_ARRIVAL_REQUIRED');
  const outcome = store.execute({
    id: 'COND-01', request: 'SETTLE-FLOOR-CANCEL', version: view.version, action: 'settle',
    data: { note: '取消后按保底落地', scale: 'floor', entrants: null }
  });
  assert.equal(outcome.published, 1);
  assert.equal(outcome.plan.entrants, 25);
  const frozen = store.edition('COND-01', 1);
  const basis2 = frozen.settlement.expansionBasis.find(row => row.id === 'EXP-02');
  assert.equal(basis2.status, 'cancelled');
  assert.equal(basis2.confirmedHours, 0);
  const advanced = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  assert.deepEqual([advanced.available, advanced.committed, advanced.remaining], [20, 16, 4]);
});

test('期间其他方案发版挤占同池余量时旧附条件签署失效，须下调重核重签', context => {
  const { store, approve, revise } = setup(context);
  seedCanonical(store);
  signDegree(store);
  conditionalSign(store);

  // 期间 COMP-01 以 10 人发版，专用 LAB-B 在综合实验室第4学期占 8h。
  store.execute({
    id: 'COMP-01', request: 'COMP-CREATE', version: 0, action: 'create',
    data: manufacturing(10)
  });
  approve('COMP-01');

  const lost = store.conditional('COND-01');
  assert.equal(lost.settlement.state, 'basis-lost');
  assert.equal(lost.settlement.basisLost, true);
  rejects(() => store.execute({
    id: 'COND-01', request: 'SETTLE-LOST', version: lost.version, action: 'settle',
    data: { note: '试图沿用旧签署', scale: 'floor', entrants: null }
  }), 'CONDITIONAL_BASIS_LOST');
  assert.deepEqual(store.history('COND-01'), []);

  // 下调到 12 人（LAB-B 仍为 1 个班 8h），旧签署随候选修订清空，重核重签后常规发布。
  revise('COND-01', manufacturing(12));
  approve('COND-01');
  const editions = store.history('COND-01');
  assert.deepEqual(editions.map(row => [row.edition, row.entrants]), [[1, 12]]);
  assert.deepEqual(store.portfolio().map(plan => [plan.id, plan.edition, plan.entrants]),
    [['COMP-01', 1, 10], ['COND-01', 1, 12]]);
  const advanced = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  assert.equal(advanced.committed, 16);
  assert.equal(advanced.remaining, 4);
});

test('冻结快照与跨版对比记录实到供给依据和核定人数', context => {
  const { store, approve, revise } = setup(context);
  const { act } = seedCanonical(store);
  signDegree(store);
  conditionalSign(store);
  act('EXP-01', 'expand-grade', { actualHours: 4, note: '' });
  act('EXP-02', 'expand-grade', { actualHours: 2, note: '' });
  const view = store.conditional('COND-01');
  store.execute({
    id: 'COND-01', request: 'SETTLE-V1', version: view.version, action: 'settle',
    data: { note: '部分到货保底落地', scale: 'floor', entrants: null }
  });
  revise('COND-01', manufacturing(26));
  approve('COND-01');

  const delta = store.difference('COND-01', 1, 2);
  assert.deepEqual(delta.entrants, { before: 25, after: 26 });
  assert.deepEqual(delta.foundation, { before: 14, after: 14 });
  assert.equal(delta.settlements[0].kind, 'conditional-floor');
  assert.equal(delta.settlements[0].approvedEntrants, 25);
  const partial = delta.settlements[0].expansionBasis.find(row => row.id === 'EXP-02');
  assert.equal(partial.status, 'partial');
  assert.equal(partial.arrivedHours, 2);
  assert.equal(delta.settlements[1].kind, 'standard');
  assert.equal(delta.settlements[1].approvedEntrants, 26);
  const frozen1 = store.edition('COND-01', 1);
  const frozen2 = store.edition('COND-01', 2);
  assert.ok(frozen1.settlement && frozen1.supplyBasis);
  assert.ok(frozen2.supplyBasis.expansions.some(row => row.id === 'EXP-02' && row.status === 'partial'));
  // 历史列表仍给出各版生效人数。
  assert.deepEqual(store.history('COND-01').map(row => row.entrants), [26, 25]);
});

test('同义动作名与端点别名归一到规范流程', context => {
  const { store } = setup(context);
  const registered = store.execute({
    id: 'EXPANSION', request: 'ALIAS-REG-1', version: 0, action: 'expansion-register',
    data: { poolType: 'lab', poolId: 'compute', term: 2, plannedHours: 6, note: '' }
  });
  assert.equal(registered.expansion.id, 'EXP-01');
  const graded = store.execute({
    id: 'EXP-01', request: 'ALIAS-GRADE-1', version: 0, action: 'expansion-grade',
    data: { actualHours: 6, note: '' }
  });
  assert.equal(graded.expansion.status, 'full');
  assert.equal(graded.expansion.arrivedHours, 6);
  assert.equal(store.expansion('EXP-01').status, 'full');
});

async function httpService(context) {
  const dist = await mkdtemp(join(tmpdir(), 'conditional-http-'));
  const store = new Store(':memory:', fixedClock);
  const server = application(store, dist);
  context.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    store.close();
    await rm(dist, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { store, origin, request: (path, options) => fetch(origin + path, options) };
}

test('HTTP 暴露扩充台账与附条件核定视图并经 /api/actions 落账', async context => {
  const { request, store } = await httpService(context);
  const ledger0 = await (await request('/api/expansions')).json();
  assert.equal(ledger0.expansions.length, 0);
  assert.equal(ledger0.pools.length, 36);

  const created = await request('/api/actions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'EXPANSION', request: 'HTTP-EXP-1', version: 0, action: 'expand-register',
      data: { poolType: 'lab', poolId: 'advanced', term: 4, plannedHours: 8, note: 'HTTP 登记' }
    })
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.expansion.id, 'EXP-01');

  const ledger = await (await request('/api/expansions')).json();
  assert.equal(ledger.expansions[0].poolTitle, '综合实验室');
  assert.equal(ledger.pools.find(row => row.id === 'advanced' && row.term === 4).available, 20);

  store.execute({
    id: 'COND-01', request: 'HTTP-CREATE', version: 0, action: 'create', data: manufacturing(35)
  });
  const viewResponse = await request('/api/plans/COND-01/conditional');
  assert.equal(viewResponse.status, 200);
  const view = await viewResponse.json();
  assert.equal(view.plan.entrants, 35);
  assert.equal(view.confirmed.issues.length, 2);
  assert.deepEqual(view.contingent.ids, ['EXP-01']);
  assert.equal(view.contingent.passed, false);

  const grade = await request('/api/actions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 'EXP-01', request: 'HTTP-GRADE-1', version: 0, action: 'expand-grade',
      data: { actualHours: 2, note: '部分到货' }
    })
  });
  assert.equal(grade.status, 201);
  assert.equal((await grade.json()).expansion.status, 'partial');
});
