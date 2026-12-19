const admin = document.documentElement.dataset.operations === 'true';
const notice = document.getElementById('notice');
const tickets = document.getElementById('tickets');
const more = document.getElementById('more');
const panel = document.getElementById('case');
let csrf, next, pending = false;

function element(tag, text, parent) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}
async function api(path, fields) {
  const options = { credentials: 'same-origin', redirect: 'error', cache: 'no-store' };
  if (fields !== undefined) Object.assign(options, { method: 'POST', body: JSON.stringify(fields), headers: {
    'Content-Type': 'application/json', 'X-Eremite-CSRF': csrf, 'X-Eremite-Client-Release': document.documentElement.dataset.release,
  } });
  const response = await fetch(path, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.code);
  return result;
}
function errorMessage(error) {
  const messages = {
    unauthorized: '请先登录再打开工单。', identity_reauthentication_required: '请先在账号安全中重新验证身份。',
    platform_admin_required: '当前账号没有运营权限。', support_rate_limited: '提交次数已达上限，请稍后再试。',
    support_already_resolved: '工单已经处理，请重新打开查看。',
  };
  return messages[error.message] ?? '工单请求失败，请稍后重试。';
}
async function perform(action) {
  if (pending) return;
  pending = true;
  notice.textContent = '';
  try { await action(); } catch (error) {
    notice.textContent = errorMessage(error);
    if (form && error.message === 'unauthorized') {
      form.querySelector('fieldset').disabled = true;
      form.querySelector('button').disabled = true;
      document.getElementById('ticket-access').hidden = false;
      document.getElementById('support-access').href = '/login';
      document.getElementById('support-access').textContent = '登录';
    }
  }
  finally { pending = false; }
}

function showTicket(ticket) {
  panel.replaceChildren();
  panel.hidden = false;
  element('h2', ticket.subject, panel);
  element('pre', ticket.body, panel);
  if (ticket.reply) element('pre', ticket.reply, panel);
  if (ticket.events?.length) {
    element('h3', '操作记录', panel);
    const events = element('ul', undefined, panel);
    const labels = { submitted:'提交工单', opened:'运营查看说明', resolved:'回复并办结' };
    for (const item of ticket.events) element('li', `${labels[item.action]} · ${new Date(item.occurredAt).toLocaleString()}`, events);
  }
  if (ticket.status !== 'open') return;
  const form = element('form', undefined, panel);
  const label = element('label', '回复', form);
  const input = element('textarea', undefined, label);
  input.required = true; input.maxLength = 2000;
  element('button', '回复并办结', form);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void perform(async () => { showTicket(await api('/api/admin/support/resolve', { id: ticket.id, reply: input.value })); await load(true); });
  });
}
async function load(reset) {
  const route = (admin ? '/api/admin/support' : '/api/support/tickets') + (!reset && next ? '?after=' + encodeURIComponent(next) : '');
  const result = await api(route);
  if (reset) tickets.replaceChildren();
  if (admin) document.getElementById('metrics').textContent = `待处理 ${result.counts.open ?? 0} · 邮件失败 ${result.mail.failed ?? 0} · 最近完整备份 ${result.latestBackupMs ? new Date(result.latestBackupMs).toLocaleString() : '暂无'}`;
  if (reset && !result.tickets.length) element('p', '暂无工单。', tickets);
  for (const ticket of result.tickets) {
    const item = element('article', undefined, tickets);
    const status = ticket.status === 'open' ? '待处理' : '已办结';
    const badge = element('span', status, item);
    badge.className = 'ticket-state';
    badge.dataset.state = ticket.status;
    element('h3', ticket.subject ?? ticket.id, item);
    if (admin) {
      const button = element('button', '查看说明', item);
      button.addEventListener('click', () => void perform(async () => showTicket(await api('/api/admin/support/open', { id: ticket.id }))));
    } else {
      element('pre', ticket.body, item);
      if (ticket.reply) element('pre', '支持回复\n' + ticket.reply, item).className = 'ticket-reply';
    }
  }
  next = result.next;
  more.hidden = !next;
}
more.addEventListener('click', () => void perform(() => load(false)));
const form = document.getElementById('new-ticket');
form?.addEventListener('submit', event => {
  event.preventDefault();
  void perform(async () => {
    const submit = form.querySelector('button');
    submit.disabled = true;
    notice.textContent = '正在提交工单…';
    try {
      await api('/api/support/tickets', Object.fromEntries(new FormData(form)));
      form.reset();
      notice.textContent = '工单已提交。';
      try { await load(true); }
      catch { notice.textContent = '工单已提交。暂时无法更新记录，请刷新页面查看，无需重复提交。'; }
    } finally {
      submit.disabled = false;
    }
  });
});
void perform(async () => {
  csrf = (await api('/api/session')).csrfToken;
  if (!csrf) throw new Error('unauthorized');
  const access = document.getElementById('support-access');
  access.href = '/workspace';
  access.textContent = '工作区';
  await load(true);
  if (form) {
    form.querySelector('button').disabled = false;
    form.querySelector('fieldset').disabled = false;
  }
});
