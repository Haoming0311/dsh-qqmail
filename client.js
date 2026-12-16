/**
 * dsh-qqmail — Client 半：「邮箱」控制台页面。
 *
 * 入口：左侧导航栏「邮箱」（sidebar.panellist）+ 主页面（main，key = qqmail）。
 * 两栏：
 *   · 已收到 —— 后台轮询看到的新邮件，带类型、命中哪条索要、投递状态；可点开抓正文预览。
 *   · 等待中 —— 各对话登记的索要（可暂停/删除），以及「主动投递」的待确认项（允许/忽略）。
 *
 * 数据来自 Host 的 /api/qqmail/*（同源 fetch，走浏览器 cookie 鉴权），页面可见时 15 秒轮询。
 */

window.__ModuleLoader__.load({
  id: '@hao0311/dsh-qqmail',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const NS = 'qqmail';
    const API = '/api/qqmail';
    const POLL_MS = 15000;
    const PANEL_ID = 'qqmail';

    const zh = {
      nav: '邮箱',
      pageTitle: '邮箱',
      pageSubtitle: '后台盯着 QQ 邮箱：对话里索要的邮件到了就送过去；主动投递先在这里确认。',
      received: '已收到',
      waiting: '等待中的索要',
      pendingTitle: '待确认投递',
      emptyMails: '还没有新邮件。后台会按下面的间隔检查。',
      emptyMailsHint: '也可以在对话里说「最近有什么邮件」，直接用 qqmail_list 读。',
      emptyWatches: '还没有对话向插件索要邮件。',
      emptyWatchesHint: '在对话里说「帮我盯一下 XX 发来的面试邮件」，就会在这里出现一条等待项。',
      emptyPending: '没有待确认的主动投递。',
      pollingOn: '轮询中',
      pollingOff: '已暂停',
      everyMinutes: '每 {n} 分钟',
      lastCheck: '上次检查',
      nextCheck: '下次检查',
      never: '还没检查过',
      checkNow: '立即检查',
      checking: '检查中…',
      refresh: '刷新',
      pause: '暂停轮询',
      resume: '开启轮询',
      saveInterval: '保存间隔',
      intervalLabel: '间隔（分钟）',
      statusError: '上次出错',
      matchedWatches: '命中',
      deliveredTo: '已投递',
      notDelivered: '未投递',
      autoDeliver: '命中即投递',
      needConfirm: '需确认',
      allow: '允许投递',
      dismiss: '忽略',
      pauseWatch: '暂停',
      resumeWatch: '恢复',
      removeWatch: '删除',
      open: '抓取正文',
      loadingBody: '正在抓取…',
      hideBody: '收起',
      bodyEmpty: '正文为空。',
      archivePath: '归档',
      mailid: 'mailid',
      sender: '发件人',
      subject: '主题',
      type: '类型',
      time: '时间',
      target: '目标对话',
      expires: '有效期',
      minutesLeft: '约 {n} 分钟后过期',
      expired: '已过期',
      matchedCount: '命中 {n} 次',
      requestCount: '{n} 条',
      noPending: '无',
      loadFailed: '读取失败：{error}',
      actionFailed: '操作失败：{error}',
      saved: '已保存',
      queueHint: '{n} 条投递在排队（目标对话未运行，下次打开时送出）',
      typeAll: '不限类型',
    };

    const en = {
      nav: 'Mailbox',
      pageTitle: 'Mailbox',
      pageSubtitle: 'Watches QQ Mail in the background; requested mail is delivered to its conversation, proactive delivery waits for your confirmation here.',
      received: 'Received',
      waiting: 'Waiting requests',
      pendingTitle: 'Awaiting confirmation',
      emptyMails: 'No new mail yet. The watcher checks on the interval below.',
      emptyMailsHint: 'You can also ask a conversation for recent mail with qqmail_list.',
      emptyWatches: 'No conversation has requested mail yet.',
      emptyWatchesHint: 'Ask a conversation to watch for something, and its request appears here.',
      emptyPending: 'Nothing awaiting confirmation.',
      pollingOn: 'Watching',
      pollingOff: 'Paused',
      everyMinutes: 'every {n} min',
      lastCheck: 'Last check',
      nextCheck: 'Next check',
      never: 'never',
      checkNow: 'Check now',
      checking: 'Checking…',
      refresh: 'Refresh',
      pause: 'Pause',
      resume: 'Resume',
      saveInterval: 'Save interval',
      intervalLabel: 'Interval (min)',
      statusError: 'Last error',
      matchedWatches: 'Matched',
      deliveredTo: 'Delivered',
      notDelivered: 'Not delivered',
      autoDeliver: 'Auto-deliver',
      needConfirm: 'Needs confirmation',
      allow: 'Allow',
      dismiss: 'Dismiss',
      pauseWatch: 'Pause',
      resumeWatch: 'Resume',
      removeWatch: 'Remove',
      open: 'Fetch body',
      loadingBody: 'Fetching…',
      hideBody: 'Hide',
      bodyEmpty: 'Empty body.',
      archivePath: 'Archive',
      mailid: 'mailid',
      sender: 'From',
      subject: 'Subject',
      type: 'Type',
      time: 'Time',
      target: 'Conversation',
      expires: 'Expires',
      minutesLeft: '~{n} min left',
      expired: 'expired',
      matchedCount: '{n} matched',
      requestCount: '{n}',
      noPending: 'none',
      loadFailed: 'Load failed: {error}',
      actionFailed: 'Action failed: {error}',
      saved: 'Saved',
      queueHint: '{n} delivery item(s) queued until their conversation opens',
      typeAll: 'Any type',
    };

    const TYPE_STYLE = {
      code: { fg: 'var(--dsw-alias-state-error-primary, #e5484d)', bg: 'var(--dsw-alias-bg-layer-2)' },
      admit: { fg: 'var(--dsw-alias-brand-primary, #4d6bfe)', bg: 'var(--dsw-alias-bg-layer-2)' },
      bill: { fg: 'var(--dsw-alias-state-warn-primary, #d97706)', bg: 'var(--dsw-alias-bg-layer-2)' },
      delivery: { fg: 'var(--dsw-alias-state-success-primary, #16a34a)', bg: 'var(--dsw-alias-bg-layer-2)' },
      meeting: { fg: 'var(--dsw-alias-brand-primary, #4d6bfe)', bg: 'var(--dsw-alias-bg-layer-2)' },
      system: { fg: 'var(--dsw-alias-label-secondary)', bg: 'var(--dsw-alias-bg-layer-2)' },
      news: { fg: 'var(--dsw-alias-label-secondary)', bg: 'var(--dsw-alias-bg-layer-2)' },
      promo: { fg: 'var(--dsw-alias-label-secondary)', bg: 'var(--dsw-alias-bg-layer-2)' },
      other: { fg: 'var(--dsw-alias-label-secondary)', bg: 'var(--dsw-alias-bg-layer-2)' },
    };

    function fmtTime(ms) {
      if (!ms) return '—';
      const d = new Date(Number(ms));
      if (Number.isNaN(d.getTime())) return '—';
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function typeLabel(t, type) {
      const hit = t(`type_${type}`) !== `type_${type}` ? t(`type_${type}`) : type;
      return hit;
    }

    function withTypes(zh2, en2) {
      for (const [id, label] of Object.entries({
        code: '验证码/安全',
        admit: '录取/招聘',
        bill: '账单/发票',
        delivery: '物流/快递',
        meeting: '会议/日程',
        system: '系统通知',
        news: '订阅/资讯',
        promo: '广告/营销',
        other: '其他',
      })) {
        zh2[`type_${id}`] = label;
      }
      for (const [id, label] of Object.entries({
        code: 'Code / security',
        admit: 'Admission / hiring',
        bill: 'Billing',
        delivery: 'Shipping',
        meeting: 'Meetings',
        system: 'System notices',
        news: 'Newsletters',
        promo: 'Promotions',
        other: 'Other',
      })) {
        en2[`type_${id}`] = label;
      }
    }
    withTypes(zh, en);

    async function api(path, options) {
      const res = await fetch(path, {
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        ...options,
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      if (!res.ok || !json || json.ok === false) {
        throw new Error(json?.error || json?.result?.error || `HTTP ${res.status}`);
      }
      return json;
    }

    const S = {
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        height: '20px',
        padding: '0 7px',
        borderRadius: '10px',
        fontSize: '11px',
        lineHeight: '20px',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-layer-2)',
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      button: {
        height: '28px',
        padding: '0 12px',
        borderRadius: '6px',
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: '12px',
        cursor: 'pointer',
      },
      buttonPrimary: {
        height: '28px',
        padding: '0 12px',
        borderRadius: '6px',
        border: '1px solid transparent',
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        fontSize: '12px',
        cursor: 'pointer',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: '10px',
        background: 'var(--dsw-alias-bg-layer-1)',
        padding: '12px 14px',
        marginBottom: '10px',
      },
      muted: { fontSize: '11px', color: 'var(--dsw-alias-label-secondary)' },
      rowTitle: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      mono: { fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace', fontSize: '11px' },
    };

    function TypeChip({ t, type, label }) {
      const style = TYPE_STYLE[type] ?? TYPE_STYLE.other;
      return h('span', { style: { ...S.chip, color: style.fg } }, label || typeLabel(t, type));
    }

    function MailCard({ t, mail, watches, onGrab, onToggleBody, bodyState }) {
      const [busy, setBusy] = React.useState(false);
      const matchedLabels = (mail.matched ?? [])
        .map((id) => watches.find((w) => w.id === id)?.label)
        .filter(Boolean);
      const delivered = (mail.delivered ?? []).length > 0;
      const bodyOpen = Boolean(bodyState?.open);
      return h(
        'div',
        { style: { ...S.card, marginBottom: '8px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' } },
          h(TypeChip, { t, type: mail.type, label: mail.typeLabel }),
          mail.account === 'petal' ? h('span', { style: S.chip }, '花瓣') : null,
          h('span', { style: S.muted }, mail.time || fmtTime(mail.ms)),
          h('span', { style: S.muted }, mail.unread ? '未读' : '已读'),
          h('span', { style: { flex: 1 } }),
          delivered
            ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-success-primary, #16a34a)' } }, `${t('deliveredTo')} ${(mail.delivered ?? []).length}`)
            : matchedLabels.length
              ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, t('notDelivered'))
              : null,
        ),
        h('div', { style: S.rowTitle, title: mail.subject }, mail.subject || '(无主题)'),
        h('div', { style: { ...S.muted, marginTop: '2px' } }, mail.sender || '—'),
        matchedLabels.length
          ? h(
              'div',
              { style: { display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '6px' } },
              ...matchedLabels.map((label) => h('span', { key: label, style: S.chip }, `${t('matchedWatches')}：${label}`)),
            )
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '8px', alignItems: 'center' } },
          h(
            'button',
            {
              type: 'button',
              style: S.button,
              disabled: busy,
              onClick: async () => {
                if (bodyOpen) {
                  onToggleBody(mail.id, false);
                  return;
                }
                if (bodyState?.preview) {
                  onToggleBody(mail.id, true);
                  return;
                }
                setBusy(true);
                try {
                  await onGrab(mail);
                } finally {
                  setBusy(false);
                }
              },
            },
            busy ? t('loadingBody') : bodyOpen ? t('hideBody') : t('open'),
          ),
          mail.archived ? h('span', { style: { ...S.muted, ...S.mono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, `${t('archivePath')}：${mail.archived}`) : null,
          h('span', { style: { ...S.muted, ...S.mono } }, `${t('mailid')}：${mail.id}`),
        ),
        bodyOpen
          ? h(
              'pre',
              {
                style: {
                  marginTop: '8px',
                  maxHeight: '260px',
                  overflow: 'auto',
                  padding: '10px',
                  borderRadius: '8px',
                  background: 'var(--dsw-alias-bg-layer-2)',
                  color: 'var(--dsw-alias-label-primary)',
                  fontSize: '12px',
                  lineHeight: '18px',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                },
              },
              bodyState.preview || t('bodyEmpty'),
            )
          : null,
      );
    }

    function WatchCard({ t, watch, onOp, busy }) {
      const expired = watch.status === 'expired';
      const filters = [];
      if (watch.senders?.length) filters.push(`发件人含 ${watch.senders.join(' / ')}`);
      if (watch.subjects?.length) filters.push(`主题含 ${watch.subjects.join(' / ')}`);
      if (watch.types?.length) filters.push(`类型 ${watch.types.map((x) => typeLabel(t, x)).join(' / ')}`);
      return h(
        'div',
        { style: { ...S.card, marginBottom: '8px', opacity: expired ? 0.6 : 1 } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' } },
          h('span', { style: S.rowTitle, title: watch.label }, watch.label),
          h('span', {
            style: {
              ...S.chip,
              color: watch.proactive ? 'var(--dsw-alias-state-warn-primary, #d97706)' : 'var(--dsw-alias-state-success-primary, #16a34a)',
            },
          }, watch.proactive ? t('needConfirm') : t('autoDeliver')),
          watch.status === 'paused' ? h('span', { style: S.chip }, t('pause')) : null,
          expired ? h('span', { style: S.chip }, t('expired')) : null,
        ),
        h('div', { style: { ...S.muted, marginTop: '2px' } }, `${t('target')}：${watch.sessionTitle || watch.sessionId}`),
        h('div', { style: { ...S.muted, marginTop: '2px', whiteSpace: 'normal' } }, filters.join('；') || t('typeAll')),
        h(
          'div',
          { style: { ...S.muted, marginTop: '4px' } },
          `${t('matchedCount', { n: watch.matched ?? 0 })} · ${watch.expiresInMinutes === null ? '' : t('minutesLeft', { n: watch.expiresInMinutes })}`,
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
          watch.status === 'paused' || expired
            ? h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => onOp('resume', watch.id) }, t('resumeWatch'))
            : h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => onOp('pause', watch.id) }, t('pauseWatch')),
          h('button', { type: 'button', style: { ...S.button, color: 'var(--dsw-alias-state-error-primary, #e5484d)' }, disabled: busy, onClick: () => onOp('remove', watch.id) }, t('removeWatch')),
        ),
      );
    }

    function PendingCard({ t, item, onDecide, busy }) {
      return h(
        'div',
        { style: { ...S.card, marginBottom: '8px', borderColor: 'var(--dsw-alias-state-warn-primary, #d97706)' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' } },
          h(TypeChip, { t, type: item.type, label: item.typeLabel }),
          h('span', { style: S.muted }, item.time || ''),
          h('span', { style: { flex: 1 } }),
          h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, item.label || t('pendingTitle')),
        ),
        h('div', { style: S.rowTitle, title: item.subject }, item.subject || '(无主题)'),
        h('div', { style: { ...S.muted, marginTop: '2px' } }, `${item.sender || '—'} → ${t('target')}：${item.sessionTitle || item.sessionId}`),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', marginTop: '8px' } },
          h('button', { type: 'button', style: S.buttonPrimary, disabled: busy, onClick: () => onDecide(item.id, 'allow') }, t('allow')),
          h('button', { type: 'button', style: S.button, disabled: busy, onClick: () => onDecide(item.id, 'dismiss') }, t('dismiss')),
        ),
      );
    }

    function createPage() {
      return function QQMailPage(props) {
        const t = typeof props?.t === 'function' ? props.t : (key, vars) => {
          let text = zh[key] ?? key;
          for (const [k, v] of Object.entries(vars ?? {})) text = text.replaceAll(`{${k}}`, String(v));
          return text;
        };
        const [data, setData] = React.useState(null);
        const [error, setError] = React.useState('');
        const [busy, setBusy] = React.useState('');
        const [bodies, setBodies] = React.useState({});
        const [intervalDraft, setIntervalDraft] = React.useState('');
        const [notice, setNotice] = React.useState('');

        const load = React.useCallback(async () => {
          try {
            const next = await api(`${API}/state`);
            setData(next);
            setError('');
            setIntervalDraft((prev) => prev || String(next?.settings?.pollMinutes ?? 5));
          } catch (cause) {
            setError(String(cause?.message ?? cause));
          }
        }, []);

        React.useEffect(() => {
          let alive = true;
          const tick = () => {
            if (!alive || document.visibilityState === 'hidden') return;
            load();
          };
          tick();
          const id = setInterval(tick, POLL_MS);
          document.addEventListener('visibilitychange', tick);
          return () => {
            alive = false;
            clearInterval(id);
            document.removeEventListener('visibilitychange', tick);
          };
        }, [load]);

        const act = async (key, fn) => {
          setBusy(key);
          setNotice('');
          try {
            await fn();
          } catch (cause) {
            setError(t('actionFailed', { error: String(cause?.message ?? cause) }));
          } finally {
            setBusy('');
          }
        };

        const checkNow = () =>
          act('poll', async () => {
            const res = await api(`${API}/poll`, { method: 'POST', body: '{}' });
            const r = res.result ?? {};
            setNotice(
              r.ok
                ? `检查完成：新邮件 ${r.fresh ?? 0} 封、投递 ${r.delivered ?? 0} 封、新增待确认 ${r.pending ?? 0} 项。`
                : `检查失败：${r.error ?? '未知原因'}`,
            );
            await load();
          });

        const togglePolling = () =>
          act('settings', async () => {
            await api(`${API}/settings`, {
              method: 'POST',
              body: JSON.stringify({ enabled: !data?.settings?.enabled }),
            });
            await load();
          });

        const saveInterval = () =>
          act('settings', async () => {
            await api(`${API}/settings`, {
              method: 'POST',
              body: JSON.stringify({ pollMinutes: Number(intervalDraft) }),
            });
            setNotice(t('saved'));
            await load();
          });

        const decide = (id, decision) =>
          act(`pending:${id}`, async () => {
            await api(`${API}/confirm`, { method: 'POST', body: JSON.stringify({ id, decision }) });
            await load();
          });

        const watchOp = (op, id) =>
          act(`watch:${id}`, async () => {
            await api(`${API}/watch`, { method: 'POST', body: JSON.stringify({ op, id }) });
            await load();
          });

        const grab = (mail) =>
          act(`mail:${mail.id}`, async () => {
            const res = await api(`${API}/grab`, { method: 'POST', body: JSON.stringify({ id: mail.id, folder: mail.folder }) });
            setBodies((prev) => ({
              ...prev,
              [mail.id]: { open: true, preview: res.preview || '', file: res.file || '' },
            }));
            await load();
          });

        const toggleBody = (id, open) => setBodies((prev) => ({ ...prev, [id]: { ...(prev[id] ?? {}), open } }));

        const settings = data?.settings ?? {};
        const status = data?.status ?? {};
        const mails = data?.mails ?? [];
        const watches = data?.watches ?? [];
        const activeWatches = watches.filter((w) => w.status !== 'expired');
        const pending = data?.pending ?? [];
        const queued = status.queue ?? 0;

        const header = h(
          'div',
          { style: { marginBottom: '16px' } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: '10px', flexWrap: 'wrap' } },
            h('div', { style: { fontSize: '17px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('pageTitle')),
            h('span', { style: { ...S.chip, color: settings.enabled ? 'var(--dsw-alias-state-success-primary, #16a34a)' : 'var(--dsw-alias-label-secondary)' } },
              settings.enabled ? `${t('pollingOn')} · ${t('everyMinutes', { n: settings.pollMinutes ?? 5 })}` : t('pollingOff')),
            h('span', { style: S.muted }, `${t('lastCheck')}：${status.lastCheckAt ? fmtTime(status.lastCheckAt) : t('never')}`),
            settings.enabled && status.nextRunAt ? h('span', { style: S.muted }, `${t('nextCheck')}：${fmtTime(status.nextRunAt)}`) : null,
            queued ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, t('queueHint', { n: queued })) : null,
          ),
          h('div', { style: { ...S.muted, marginTop: '4px' } }, t('pageSubtitle')),
          status.lastError ? h('div', { style: { fontSize: '11px', marginTop: '6px', color: 'var(--dsw-alias-state-error-primary, #e5484d)' } }, `${t('statusError')}：${status.lastError}`) : null,
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: '8px', marginTop: '12px', flexWrap: 'wrap' } },
            h('button', { type: 'button', style: S.buttonPrimary, disabled: busy === 'poll', onClick: checkNow }, busy === 'poll' ? t('checking') : t('checkNow')),
            h('button', { type: 'button', style: S.button, disabled: Boolean(busy), onClick: () => load() }, t('refresh')),
            h('button', { type: 'button', style: S.button, disabled: busy === 'settings', onClick: togglePolling }, settings.enabled ? t('pause') : t('resume')),
            h('span', { style: { ...S.muted, marginLeft: '4px' } }, t('intervalLabel')),
            h('input', {
              type: 'number',
              min: 1,
              max: 1440,
              value: intervalDraft,
              onChange: (event) => setIntervalDraft(event.target.value),
              style: {
                width: '64px',
                height: '26px',
                boxSizing: 'border-box',
                borderRadius: '6px',
                border: '1px solid var(--dsw-alias-border-l1)',
                background: 'var(--dsw-alias-bg-layer-2)',
                color: 'var(--dsw-alias-label-primary)',
                padding: '0 6px',
                fontSize: '12px',
              },
            }),
            h('button', { type: 'button', style: S.button, disabled: busy === 'settings', onClick: saveInterval }, t('saveInterval')),
            notice ? h('span', { style: { ...S.muted, marginLeft: '6px' } }, notice) : null,
          ),
          error ? h('div', { style: { fontSize: '11px', marginTop: '6px', color: 'var(--dsw-alias-state-error-primary, #e5484d)' } }, t('loadFailed', { error })) : null,
        );

        const left = h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
            h('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('received')),
            h('span', { style: S.chip }, String(mails.length)),
          ),
          mails.length
            ? mails.map((mail) =>
                h(MailCard, {
                  key: mail.id,
                  t,
                  mail,
                  watches,
                  bodyState: bodies[mail.id],
                  onGrab: grab,
                  onToggleBody: toggleBody,
                }),
              )
            : h('div', { style: { ...S.card, ...S.muted, padding: '18px' } },
                h('div', null, t('emptyMails')),
                h('div', { style: { marginTop: '4px' } }, t('emptyMailsHint')),
              ),
        );

        const right = h(
          'div',
          { style: { minWidth: 0 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px' } },
            h('span', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, t('waiting')),
            h('span', { style: S.chip }, t('requestCount', { n: activeWatches.length })),
            pending.length ? h('span', { style: { ...S.chip, color: 'var(--dsw-alias-state-warn-primary, #d97706)' } }, `${t('pendingTitle')} ${pending.length}`) : null,
          ),
          pending.length
            ? h(
                'div',
                { style: { marginBottom: '12px' } },
                ...pending.map((item) =>
                  h(PendingCard, {
                    key: item.id,
                    t,
                    item,
                    busy: busy === `pending:${item.id}`,
                    onDecide: decide,
                  }),
                ),
              )
            : null,
          activeWatches.length
            ? activeWatches.map((watch) =>
                h(WatchCard, {
                  key: watch.id,
                  t,
                  watch,
                  busy: busy === `watch:${watch.id}`,
                  onOp: watchOp,
                }),
              )
            : h('div', { style: { ...S.card, ...S.muted, padding: '18px' } },
                h('div', null, t('emptyWatches')),
                h('div', { style: { marginTop: '4px' } }, t('emptyWatchesHint')),
              ),
          h('div', { style: { ...S.muted, marginTop: '6px', ...S.mono } }, status.statePath ? `state: ${status.statePath}` : ''),
        );

        return h(
          'div',
          { style: { height: '100%', overflowY: 'auto', padding: '22px 26px 40px' } },
          h(
            'div',
            { style: { maxWidth: '1180px' } },
            header,
            h(
              'div',
              {
                style: {
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))',
                  gap: '18px',
                  alignItems: 'start',
                },
              },
              left,
              right,
            ),
          ),
        );
      };
    }

    function PanelIcon(props) {
      const size = props?.size ?? 18;
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
        h('rect', { x: '1.8', y: '3.2', width: '12.4', height: '9.6', rx: '1.4', stroke: 'currentColor', strokeWidth: '1.2' }),
        h('path', { d: 'M2.3 4.1 8 8.4l5.7-4.3', stroke: 'currentColor', strokeWidth: '1.2', strokeLinecap: 'round', strokeLinejoin: 'round' }),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          if (ctx.locale && typeof ctx.locale.register === 'function') {
            ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'qqmail: locale dictionaries');
          }
        } catch {
          /* 没有 locale 服务时页面仍可用 */
        }
        if (!ctx.slots || typeof ctx.slots.inject !== 'function') return;
        const tr = typeof ctx.locale?.bind === 'function' ? ctx.locale.bind(NS) : (key) => zh[key] ?? key;
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 32,
              locale: NS,
              label: () => tr('nav'),
            },
            PanelIcon,
          ),
        );
        ctx.slots.inject('main', () =>
          ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS,
            },
            createPage(),
          ),
        );
      },
    };
  },
});
