import { button, el, form, input, labeled, listing } from '../elements.js';

function issueList(issues) {
  if (!issues.length) return el('p', '无超额事项', 'muted');
  return listing(issues.map(issue => issue.poolTitle
    + ' · 第 ' + issue.term + ' 学期 · 需求 ' + issue.demand + 'h · 可用 '
    + issue.available + 'h · 缺口 ' + issue.excess + 'h'));
}

function basisList(items) {
  return listing(items.map(item => item.id + ' · ' + item.poolTitle + ' · 第 ' + item.term
    + ' 学期 · 拟增 ' + item.plannedHours + 'h → ' + item.statusLabel
    + (item.status === 'full' || item.status === 'partial'
      ? ' · 实到 ' + (item.arrivedHours ?? 0) + 'h' : '')
    + ' · 计入供给 ' + item.confirmedHours + 'h'));
}

export async function render(context) {
  const data = await context.get('conditional');
  const pane = el('section', undefined, 'pane conditional-pane');
  pane.append(el('h3', '附条件签署'));
  pane.append(el('p', '满额目标 ' + data.plan.entrants + ' 人。附条件签署只把关联扩充的待兑现拟增时数作为平衡依据；到货核定前，满额需求不会进入生效供给。', 'muted'));

  pane.append(el('h4', '培养审阅'));
  pane.append(el('p', data.degree.passed
    ? '达标 · 基础覆盖 ' + data.degree.foundationCredits + ' 学分（' + data.degree.foundations.join('、')
      + '）· 实践覆盖 ' + data.degree.practiceCredits + ' 学分'
    : '培养审阅未达标，仍有 ' + data.degree.evidence.length + ' 项问题',
    data.degree.passed ? 'muted' : 'problem'));

  pane.append(el('h4', '现行已确认供给（不含待兑现扩充）'));
  pane.append(el('p', data.confirmed.passed
    ? '满额需求在现行已确认供给下平衡'
    : '满额 ' + data.plan.entrants + ' 人在现行已确认供给下超额 ' + data.confirmed.issues.length + ' 项',
    data.confirmed.passed ? 'muted' : 'problem'));
  pane.append(issueList(data.confirmed.issues));

  const signature = data.signature;
  const settlement = data.settlement;

  if (!signature) {
    pane.append(el('h4', '叠加关联拟增后的平衡试算'));
    pane.append(el('p', data.contingent.passed
      ? '默认勾选与超额池相关的待兑现扩充；其拟增时数叠加后可以平衡满额需求。'
      : '默认关联扩充叠加后仍不能平衡满额需求，请勾选更多待兑现扩充或下调目标规模。',
      data.contingent.passed ? 'muted' : 'problem'));
    pane.append(issueList(data.contingent.issues));

    const checkGroup = el('div', undefined, 'check-group');
    if (!data.expansions.length) {
      checkGroup.append(el('p', '台账中还没有待兑现扩充，请先到「扩充台账」登记。', 'problem'));
    }
    for (const expansion of data.expansions) {
      const label = el('label', undefined, 'check-row');
      const box = el('input');
      box.type = 'checkbox';
      box.name = 'expansion';
      box.value = expansion.id;
      box.checked = expansion.relevant && expansion.status === 'pending';
      box.disabled = expansion.status !== 'pending';
      label.append(box, el('span', expansion.id + ' · ' + expansion.poolTitle + ' · 第 ' + expansion.term
        + ' 学期 · 拟增 ' + expansion.plannedHours + 'h · ' + expansion.statusLabel));
      checkGroup.append(label);
    }

    if (data.canSign) {
      const floor = input('floorEntrants', 'number', String(data.floor.maxEntrants || 1));
      floor.min = 1;
      floor.max = data.plan.entrants;
      const note = input('note', 'text');
      note.maxLength = 160;
      pane.append(form('办理附条件签署', [
        el('h4', '关联待兑现扩充（勾选作为附条件依据）'),
        checkGroup,
        labeled('保底招生规模（现行确认供给可承载）', floor),
        labeled('附条件意见', note)
      ], async values => {
        await context.submit('sign', {
          key: 'conditional',
          expansionIds: values.getAll('expansion'),
          floorEntrants: Number(values.get('floorEntrants')),
          note: values.get('note') ?? '',
          fingerprint: data.fingerprint
        }, data.version);
      }));
    } else {
      pane.append(listing(['当前不满足附条件签署条件：需要培养审阅达标、满额在现行确认供给下超额，且存在待兑现扩充。']));
    }
    return pane;
  }

  const basis = signature.basis;
  pane.append(el('h4', '附条件签署依据'));
  pane.append(el('p', '保底招生规模 ' + basis.floorEntrants + ' 人 · 原满额目标 ' + basis.targetEntrants
    + ' 人 · 意见：' + signature.note + ' · ' + signature.stamp, 'muted'));
  pane.append(listing(basis.expansionIds.map(id => '关联扩充 ' + id)));

  if (settlement.state === 'basis-lost') {
    pane.append(el('p', '签署后期间已有其他方案发版并改变同池余量，旧附条件签署失据失效，必须重新审阅：请下调招生人数，经培养与资源审阅重签后发布。', 'problem'));
    return pane;
  }

  if (settlement.state === 'pending-arrival') {
    pane.append(el('p', '关联扩充尚未全部完成到货核定；请在「扩充台账」按验收实况办理全额到货、部分到货或取消。', 'muted'));
    pane.append(basisList(settlement.linked));
    return pane;
  }

  pane.append(el('h4', '到货分级核定实况'));
  pane.append(basisList(settlement.linked));

  if (!settlement.fullFeasible) {
    pane.append(el('p', '原满额 ' + settlement.targetEntrants + ' 人已拦截：当时实到可用余量仍不能覆盖（'
      + settlement.fullIssues.map(issue => issue.poolTitle + ' 第 ' + issue.term + ' 学期仍缺 ' + issue.excess + 'h').join('；')
      + '），不得按满额生效。', 'problem'));
    const blocked = button('按满额 ' + settlement.targetEntrants + ' 人落实生效', () => {});
    blocked.disabled = true;
    pane.append(blocked);
  } else {
    const fullNote = input('fullNote', 'text');
    fullNote.maxLength = 160;
    pane.append(form('按满额 ' + settlement.targetEntrants + ' 人落实生效', [
      labeled('满额核定说明', fullNote)
    ], values => context.submit('settle', {
      note: values.get('fullNote') ?? '', scale: 'full', entrants: null
    }, data.version)));
  }

  if (settlement.floorFeasible) {
    const floorNote = input('floorNote', 'text');
    floorNote.maxLength = 160;
    pane.append(form('按保底 ' + settlement.floorEntrants + ' 人核定落地', [
      labeled('核定说明（保底落地）', floorNote)
    ], values => context.submit('settle', {
      note: values.get('floorNote') ?? '', scale: 'floor', entrants: null
    }, data.version)));
  } else {
    pane.append(el('p', '保底 ' + settlement.floorEntrants + ' 人在当时实到供给下也不可行（最多可承载 '
      + settlement.maxFloor + ' 人），请下调人数后重核重签。', 'problem'));
  }
  return pane;
}
