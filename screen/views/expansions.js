import { button, chooser, el, form, input, labeled } from '../elements.js';

const POOL_CHOICES = [
  ['teacher/math', '数理教学部 · 师资'],
  ['teacher/systems', '工程教学部 · 师资'],
  ['teacher/design', '交叉实践中心 · 师资'],
  ['lab/basic', '基础实验室'],
  ['lab/advanced', '综合实验室'],
  ['lab/compute', '计算实验室']
];
const TERM_CHOICES = [1, 2, 3, 4, 5, 6].map(term => [String(term), '第 ' + term + ' 学期']);
const STATUS_CLASS = {
  pending: 'badge-pending', full: 'badge-full',
  partial: 'badge-partial', cancelled: 'badge-cancelled'
};

function requestCode() {
  return 'WEB-' + crypto.randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase();
}

async function postAction(record) {
  const response = await fetch('/api/actions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...record, request: requestCode() })
  });
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.message), value);
  return value;
}

export async function render(context) {
  const data = await context.get('/api/expansions');
  const pane = el('section', undefined, 'pane ledger');
  pane.append(el('h2', '扩充供给台账'));
  pane.append(el('p', '待兑现的拟增时数在到货核定前不计入生效供给；只有确认全额或部分到货的实到时数，才进入 /api/portfolio 的现行已确认可用余量。', 'muted'));

  const pool = chooser('pool', POOL_CHOICES, 'lab/advanced');
  const term = chooser('term', TERM_CHOICES, '4');
  const planned = input('plannedHours', 'number', '8');
  planned.min = 1;
  planned.max = 240;
  // 扩充说明可选：不使用 input() 的 required 标记，避免空说明触发浏览器拦截提交。
  const note = el('input');
  note.type = 'text';
  note.name = 'note';
  note.maxLength = 160;
  pane.append(el('h3', '登记待兑现扩充'));
  pane.append(form('登记待兑现扩充', [
    labeled('资源池', pool),
    labeled('学期', term),
    labeled('拟增时数（小时）', planned),
    labeled('扩充说明', note)
  ], async values => {
    const [poolType, poolId] = values.get('pool').split('/');
    await postAction({
      id: 'EXPANSION', version: 0, action: 'expand-register',
      data: {
        poolType, poolId,
        term: Number(values.get('term')),
        plannedHours: Number(values.get('plannedHours')),
        note: values.get('note') ?? ''
      }
    });
    await refresh();
  }));

  const listHost = el('div');
  pane.append(el('h3', '扩充记录'), listHost);

  function poolSummary(row) {
    return data.pools.find(item => item.type === row.poolType && item.id === row.poolId && item.term === row.term);
  }

  function card(row) {
    const article = el('article', undefined, 'expansion-card');
    const head = el('h4');
    head.append(el('span', row.id + ' · ' + row.poolTitle + ' · 第 ' + row.term + ' 学期'));
    head.append(el('span', row.statusLabel, 'badge ' + (STATUS_CLASS[row.status] ?? '')));
    article.append(head);
    const outcome = row.status === 'pending'
      ? '拟增 ' + row.plannedHours + 'h · 待兑现，尚未计入现行供给'
      : row.status === 'cancelled'
        ? '拟增 ' + row.plannedHours + 'h · 已取消，计入供给 0h'
        : '拟增 ' + row.plannedHours + 'h · 实到 ' + (row.arrivedHours ?? 0)
          + 'h · 计入现行供给 ' + row.confirmedHours + 'h';
    article.append(el('p', outcome, 'muted'));
    const summary = poolSummary(row);
    if (summary) {
      article.append(el('p', '该池现行确认可用 ' + summary.available + 'h（基础余量 '
        + summary.baseAvailable + 'h ＋ 已核定扩充 ' + summary.expansionHours + 'h）', 'muted'));
    }
    if (row.note) article.append(el('p', '登记说明：' + row.note, 'muted'));

    if (row.status === 'pending') {
      const arrived = input('arrived-' + row.id, 'number', String(row.planned));
      arrived.min = 1;
      arrived.max = row.planned;
      const gradeNote = input('gradeNote-' + row.id, 'text');
      gradeNote.maxLength = 160;
      const fieldsRow = el('div', undefined, 'grade-fields');
      fieldsRow.append(
        labeled(row.id + ' 实到新增时数', arrived),
        labeled(row.id + ' 核定说明', gradeNote));
      const actions = el('div', undefined, 'grade-actions');
      const statusOut = el('output');

      async function grade(action, payload) {
        for (const control of actions.querySelectorAll('button')) control.disabled = true;
        statusOut.className = '';
        statusOut.textContent = '正在核定';
        try {
          await postAction({ id: row.id, version: 0, action, data: payload });
          statusOut.textContent = '已核定';
          await refresh();
        } catch (error) {
          statusOut.className = 'problem';
          statusOut.textContent = error.message;
          for (const control of actions.querySelectorAll('button')) control.disabled = false;
        }
      }

      actions.append(
        button('确认全额到货', () => grade('expand-grade', {
          actualHours: row.plannedHours, note: gradeNote.value
        })),
        button('确认部分到货', () => {
          const actual = Number(arrived.value);
          if (!Number.isInteger(actual) || actual < 1 || actual >= row.planned) {
            statusOut.className = 'problem';
            statusOut.textContent = '部分到货须填写 1 至 ' + (row.planned - 1) + ' 之间的实到时数';
            return;
          }
          grade('expand-grade', { actualHours: actual, note: gradeNote.value });
        }),
        button('取消扩充', () => grade('expand-cancel', { note: gradeNote.value }))
      );
      article.append(fieldsRow, actions, statusOut);
    } else if (row.gradeNote) {
      article.append(el('p', '核定说明：' + row.gradeNote, 'muted'));
    }
    return article;
  }

  function renderCards(latest) {
    data.expansions = latest.expansions;
    data.pools = latest.pools;
    listHost.replaceChildren(...latest.expansions.map(card));
    if (!latest.expansions.length) listHost.append(el('p', '暂无扩充计划，请在上方登记', 'muted'));
  }

  async function refresh() {
    if (!context.active()) return;
    const latest = await context.get('/api/expansions');
    if (context.active()) renderCards(latest);
  }

  renderCards(data);
  return pane;
}
