import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { application } from '../server/http.js';
import { Store } from '../editions/store.js';
import { manufacturing } from '../editions/demo.js';
import { actor } from '../tests/scenario.js';
import { build } from './build.js';
import { browserProcess, handset, sample } from './device.js';

const clock = () => new Date('2026-12-11T00:00:00Z');

async function openTab(page, title) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: title, exact: true }).first().waitFor();
}

async function signDegree(page) {
  await page.getByLabel('培养审阅意见').fill('已核对先修链与基础实践覆盖');
  await page.getByRole('button', { name: '签署培养审阅', exact: true }).click();
  await page.getByText('已保存', { exact: true }).waitFor();
}

async function overflowState(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    ok: document.documentElement.scrollWidth <= window.innerWidth
  }));
}

async function conditionalScenario(browser, mode) {
  const store = new Store(':memory:', clock);
  store.execute({
    id: 'COND-01', request: 'COND-CREATE-01', version: 0, action: 'create',
    data: manufacturing(35)
  });
  const server = application(store, resolve('dist'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { page, context } = await handset(browser, origin);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const profile = [];
  const overflow = [];

  async function shot(stage) {
    const result = await sample(page, stage);
    profile.push(result);
    const layout = await overflowState(page);
    overflow.push({ stage, ...layout });
    assert.ok(result.cls <= 0.05, stage + ' 累计 CLS 超出 0.05：' + result.cls);
    assert.ok(layout.ok, stage + ' 横向溢出：scrollWidth=' + layout.scrollWidth + ' > ' + layout.innerWidth);
    return result;
  }

  try {
    await page.goto(origin + '/' + mode + '/');
    await page.getByRole('button', { name: /^COND-01/ }).waitFor();
    const initial = await shot('directory-ready');
    assert.equal(initial.scripts.requests, 1);
    assert.equal(initial.data.requests, 1);
    assert.ok(initial.resources.some(item => item.path === '/api/plans'));
    assert.ok(initial.data.body < 1900, '/api/plans 体积 ' + initial.data.body);
    if (mode === 'split') assert.ok(initial.scripts.body <= 9500, 'split 首屏脚本 ' + initial.scripts.body);

    // 1. 资源岗位登记两条待兑现扩充：数理师资第1学期拟增 4h；综合实验室第4学期拟增 8h。
    await page.getByRole('button', { name: '扩充台账', exact: true }).click();
    await page.getByRole('heading', { name: '扩充供给台账', exact: true }).waitFor();
    const ledgerOpen = await shot('ledger-open');
    if (mode === 'split') {
      assert.ok(ledgerOpen.resources.some(item => /\/expansions-[a-z0-9]+\.js$/.test(item.path)));
      assert.ok(!ledgerOpen.resources.some(item => /\/conditional-[a-z0-9]+\.js$/.test(item.path)));
    }
    const registerForm = page.locator('.ledger form').first();

    await registerForm.getByLabel('资源池').selectOption('teacher/math');
    await registerForm.getByLabel('学期').selectOption('1');
    await registerForm.getByLabel('拟增时数（小时）', { exact: true }).fill('4');
    await page.getByRole('button', { name: '登记待兑现扩充', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor();
    await page.getByText('EXP-01 · 数理教学部 · 师资 · 第 1 学期', { exact: false }).waitFor();

    await registerForm.getByLabel('资源池').selectOption('lab/advanced');
    await registerForm.getByLabel('学期').selectOption('4');
    await registerForm.getByLabel('拟增时数（小时）', { exact: true }).fill('8');
    await page.getByRole('button', { name: '登记待兑现扩充', exact: true }).click();
    await page.getByText('EXP-02 · 综合实验室 · 第 4 学期', { exact: false }).waitFor();
    await shot('expansion-registered');

    // 待兑现拟增绝不能进入现行确认供给。
    assert.equal(store.expansionLedger().expansions.length, 2);
    assert.equal(store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced').available, 20);
    assert.equal(store.publishedTerm(1, 'teacher').budgets.find(row => row.id === 'math').available, 24);

    // 2. 打开候选，完成培养审阅签署，再办理附条件资源签署并约定保底 25 人。
    await page.getByRole('button', { name: /^COND-01/ }).click();
    await page.getByRole('heading', { name: /COND-01 · 智能制造/ }).waitFor();
    await openTab(page, '签署发布');
    await signDegree(page);

    await openTab(page, '附条件签署');
    await page.getByText('满额 35 人在现行已确认供给下超额 2 项').waitFor();
    await page.getByText(/可以平衡满额需求/).waitFor();
    await page.getByLabel('保底招生规模（现行确认供给可承载）', { exact: true }).fill('25');
    await page.getByLabel('附条件意见', { exact: true }).fill('培养达标，同意附条件签署，保底 25 人');
    await page.getByRole('button', { name: '办理附条件签署', exact: true }).click();
    await page.getByText('已保存', { exact: true }).waitFor();
    await openTab(page, '附条件签署');
    await page.getByText('保底招生规模 25 人 · 原满额目标 35 人').waitFor();
    await page.getByText('关联扩充 EXP-01').waitFor();
    await page.getByText('关联扩充 EXP-02').waitFor();
    await shot('conditional-signed');

    // 3. 到货分级核定：EXP-01 全额 4h；EXP-02 仅实到 2h（部分到货）。
    await page.getByRole('button', { name: '扩充台账', exact: true }).click();
    await page.getByRole('heading', { name: '扩充供给台账', exact: true }).waitFor();
    const card1 = page.locator('.expansion-card', { hasText: 'EXP-01 ·' }).first();
    await card1.getByRole('button', { name: '确认全额到货', exact: true }).click();
    await card1.getByText('全额到货', { exact: true }).waitFor();

    const card2 = page.locator('.expansion-card', { hasText: 'EXP-02 ·' }).first();
    await card2.getByLabel('EXP-02 实到新增时数', { exact: true }).fill('2');
    await card2.getByRole('button', { name: '确认部分到货', exact: true }).click();
    await card2.getByText('部分到货', { exact: true }).waitFor();
    await shot('arrival-graded');

    const ledgerAfter = store.expansionLedger();
    const exp1 = ledgerAfter.expansions.find(row => row.id === 'EXP-01');
    const exp2 = ledgerAfter.expansions.find(row => row.id === 'EXP-02');
    assert.equal(exp1.status, 'full');
    assert.equal(exp1.confirmedHours, 4);
    assert.equal(exp2.status, 'partial');
    assert.equal(exp2.arrivedHours, 2);
    assert.equal(exp2.confirmedHours, 2);
    assert.equal(store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced').available, 22);
    assert.equal(store.publishedTerm(1, 'teacher').budgets.find(row => row.id === 'math').available, 28);

    // 4. 回到附条件核定：满额 35 被拦截（综合实验室第4学期仍缺 2h），按保底 25 人落地。
    await page.getByRole('button', { name: /^COND-01/ }).click();
    await page.getByRole('heading', { name: /COND-01 · 智能制造/ }).waitFor();
    await openTab(page, '附条件签署');
    await page.getByText('到货分级核定实况').waitFor();
    await page.getByText(/原满额 35 人已拦截/).waitFor();
    await page.getByText(/综合实验室 第 4 学期仍缺 2h/).waitFor();
    await page.getByText('EXP-01 · 数理教学部 · 师资 · 第 1 学期 · 拟增 4h').waitFor();
    await page.getByText('EXP-02 · 综合实验室 · 第 4 学期 · 拟增 8h').waitFor();
    await expectDisabled(page.getByRole('button', { name: '按满额 35 人落实生效', exact: true }));
    await page.getByLabel('核定说明（保底落地）', { exact: true }).fill('EXP-02 仅实到 2h，按保底 25 人核定落地');
    await page.getByRole('button', { name: '按保底 25 人核定落地', exact: true }).click();
    await page.getByText('已发布版本 1', { exact: true }).waitFor();
    await shot('conditional-settled');

    const frozen1 = store.edition('COND-01', 1);
    assert.equal(frozen1.plan.entrants, 25);
    assert.equal(frozen1.settlement.kind, 'conditional-floor');
    assert.equal(frozen1.settlement.targetEntrants, 35);
    assert.equal(frozen1.settlement.approvedEntrants, 25);
    assert.equal(frozen1.audit.capacity.passed, true);
    assert.ok(frozen1.settlement.expansionBasis.some(row => row.id === 'EXP-02'
      && row.status === 'partial' && row.arrivedHours === 2 && row.confirmedHours === 2));
    assert.deepEqual(store.portfolio().map(plan => [plan.id, plan.edition, plan.entrants]),
      [['COND-01', 1, 25]]);
    const advancedAfter = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
    assert.equal(advancedAfter.committed, 16);
    assert.equal(advancedAfter.available, 22);
    assert.equal(advancedAfter.remaining, 6);

    // 5. 下调到 26 人走常规重核重签发版 v2，跨版对比记录实到依据与核定人数。
    const desk = actor(store, 'CONDACC');
    desk.revise('COND-01', manufacturing(26));
    desk.approve('COND-01');

    await page.getByRole('button', { name: /^COND-01/ }).click();
    await page.getByRole('heading', { name: /COND-01 · 智能制造/ }).waitFor();
    await openTab(page, '发布历史');
    await page.getByRole('button', { name: '比较版本', exact: true }).click();
    await page.getByRole('heading', { name: '比较版本 1 → 2', exact: true }).waitFor();
    await page.getByText('招生 25 → 26 人', { exact: true }).waitFor();
    await page.getByText('实到供给依据与核定人数差异').waitFor();
    await page.getByText(/EXP-02/).first().waitFor();
    await shot('compare-basis');

    assert.deepEqual(errors, []);
    return {
      profile, overflow, errors,
      history: store.history('COND-01'),
      frozen1,
      frozen2: store.edition('COND-01', 2),
      difference: store.difference('COND-01', 1, 2),
      ledger: store.expansionLedger()
    };
  } finally {
    await context.close();
    const closed = once(server, 'close');
    server.close();
    await closed;
    store.close();
  }
}

async function expectDisabled(locator) {
  await locator.waitFor({ state: 'visible' });
  assert.ok(await locator.isDisabled(), '满额落实按钮应当禁用并拦截');
}

await build();
const browser = await browserProcess();
try {
  const split = await conditionalScenario(browser, 'split');
  const single = await conditionalScenario(browser, 'single');

  assert.ok(split.profile[0].scripts.body <= 9500, 'split 首屏脚本解码体积突破 9500');
  assert.ok(split.profile[0].scripts.body * 1.45 < single.profile[0].scripts.body,
    'single 首屏脚本须大于 split 的 1.45 倍');
  assert.ok(split.profile[0].data.body < 1900 && single.profile[0].data.body < 1900);
  for (const result of [...split.profile, ...single.profile]) {
    assert.ok(result.cls <= 0.05, result.stage + ' CLS=' + result.cls);
  }
  for (const layout of [...split.overflow, ...single.overflow]) {
    assert.ok(layout.ok, layout.stage + ' 横向溢出 ' + JSON.stringify(layout));
  }
  assert.deepEqual(split.errors, []);
  assert.deepEqual(single.errors, []);
  assert.deepEqual(split.history, single.history);
  assert.deepEqual(split.frozen1, single.frozen1);
  assert.deepEqual(split.frozen2, single.frozen2);
  assert.deepEqual(split.difference, single.difference);
  assert.deepEqual(split.ledger, single.ledger);

  console.log(JSON.stringify({
    chromium: browser.version(),
    sameOutcomes: true,
    gates: {
      splitFirstScript: split.profile[0].scripts.body,
      singleFirstScript: single.profile[0].scripts.body,
      ratio: single.profile[0].scripts.body / split.profile[0].scripts.body,
      plansBytes: split.profile[0].data.body,
      maxCls: Math.max(...split.profile.map(item => item.cls), ...single.profile.map(item => item.cls))
    },
    stages: split.profile.map(item => ({ stage: item.stage, cls: item.cls, scripts: item.scripts.body })),
    editions: split.history,
    difference: split.difference
  }, null, 2));
} finally {
  await browser.close();
}
