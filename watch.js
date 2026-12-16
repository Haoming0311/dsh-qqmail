/**
 * dsh-qqmail 的「邮箱监视」半边 —— 各对话向插件索要邮件、后台轮询、分类、匹配、
 * 投递到对应对话，以及需要用户确认的主动投递（默认只在控制台确认后投递）。
 *
 * 设计要点：
 *   - 状态落在 ~/.dsh/qqmail-watch.json（原子写），重启不丢；邮件只存元数据，正文按需抓取。
 *   - 轮询默认只走 IMAP（浏览器后端会把邮件标为已读，后台轮询不碰它）；手动「立即检查」才允许。
 *   - 普通索要：新邮件命中过滤条件 → 抓正文归档 → 用宿主事件 followup 送到索要的对话。
 *   - 主动投递（proactive）：命中后只生成「待确认」，用户在「邮箱」控制台点允许才投递。
 *   - 会话没在运行（没有 live agent）时进入队列，等该会话下次启动（agent/created）再送。
 *
 * 不依赖任何 Harness 包（只用 node: 内置模块 + ctx 服务）。
 */

import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_SETTINGS = {
  enabled: true,
  pollMinutes: 5,
  firstLookbackHours: 24,
  maxMails: 200,
  maxPending: 100,
  queueHours: 72,
  // 后台轮询只查哪个账号：qq（默认，纯 IMAP，不碰浏览器）/ all（连花瓣邮箱一起，需要浏览器）
  watchAccount: 'qq',
};
const MAX_POLL_MAILS = 60;
const OVERLAP_MS = 10 * 60 * 1000;
const POLL_TIMEOUT_MS = 120000;

/** 邮件类型（规则分类，不调用模型）。顺序即同等命中时的优先级。 */
export const MAIL_TYPES = [
  {
    id: 'code',
    label: '验证码/安全',
    keywords: ['验证码', '校验码', '动态码', '登录代码', 'verification code', 'security code', 'one-time code', 'otp', '登录提醒', '异常登录', 'password reset', '重置密码'],
  },
  {
    id: 'admit',
    label: '录取/招聘',
    keywords: ['录取', 'offer', 'offer letter', '面试', '招聘', '应聘', '笔试', 'admission', 'application status', '人才库'],
  },
  {
    id: 'bill',
    label: '账单/发票',
    keywords: ['账单', '发票', '对账单', '扣款', '退款', '支付成功', '交易提醒', 'invoice', 'receipt', 'payment', 'billing', 'statement'],
  },
  {
    id: 'delivery',
    label: '物流/快递',
    keywords: ['快递', '物流', '发货', '签收', '运单', '包裹', '取件', 'shipping', 'delivery', 'tracking', 'parcel'],
  },
  {
    id: 'meeting',
    label: '会议/日程',
    keywords: ['会议', '邀请', '日程', '预约', 'meeting', 'calendar', 'webinar', 'zoom', 'teams meeting'],
  },
  {
    id: 'system',
    label: '系统通知',
    keywords: ['系统通知', '公告', '维护', '升级通知', '安全提醒', '账号安全', 'notice', 'maintenance', 'security alert'],
  },
  {
    id: 'news',
    label: '订阅/资讯',
    keywords: ['newsletter', '订阅', '周报', '日报', '早报', 'digest', 'weekly', 'daily'],
  },
  {
    id: 'promo',
    label: '广告/营销',
    keywords: ['促销', '优惠', '折扣', '限时', '广告', '大促', 'sale', 'discount', 'unsubscribe', '推广'],
  },
  { id: 'other', label: '其他', keywords: [] },
];

const TYPE_BY_ID = new Map(MAIL_TYPES.map((t) => [t.id, t]));

export function isMailType(v) {
  return TYPE_BY_ID.has(String(v ?? ''));
}

/** 规则分类：主题命中权重 3，发件人 1；取最高分，平手按 MAIL_TYPES 顺序。 */
export function classifyMail(sender, subject) {
  const s = String(subject ?? '').toLowerCase();
  const f = String(sender ?? '').toLowerCase();
  let best = { type: 'other', label: '其他', score: 0 };
  for (const type of MAIL_TYPES) {
    let score = 0;
    for (const kw of type.keywords) {
      const k = kw.toLowerCase();
      if (s.includes(k)) score += 3;
      if (f.includes(k)) score += 1;
    }
    if (score > best.score) best = { type: type.id, label: type.label, score };
  }
  return { type: best.type, label: best.label };
}

function lowerList(list) {
  return (Array.isArray(list) ? list : []).map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean);
}

/** 一封邮件是否命中一条索要。调用方还需检查时间门槛（watch.createdAt）。 */
export function mailMatchesWatch(mail, watch) {
  if (!watch || watch.status !== 'active') return false;
  if (watch.folder && watch.folder !== 'any' && watch.folder !== mail.folder) return false;
  const senders = lowerList(watch.senders);
  if (senders.length && !senders.some((k) => String(mail.sender ?? '').toLowerCase().includes(k))) return false;
  const subjects = lowerList(watch.subjects);
  if (subjects.length && !subjects.some((k) => String(mail.subject ?? '').toLowerCase().includes(k))) return false;
  const types = Array.isArray(watch.types) ? watch.types.map(String) : [];
  if (types.length && !types.includes('any') && !types.includes(mail.type)) return false;
  return true;
}

export function buildDeliveryText(mail, watch, mode = 'matched') {
  const lines = [];
  lines.push(`【邮箱·${mode === 'confirmed' ? '已确认投递' : '收到匹配邮件'}】${watch?.label || '订阅'}`);
  lines.push(`时间：${mail.time || '未知'}｜类型：${mail.typeLabel || '其他'}`);
  lines.push(`发件人：${mail.sender || '(未知)'}`);
  lines.push(`主题：${mail.subject || '(无主题)'}`);
  lines.push(`mailid：${mail.id}（folder=${mail.folder || 'inbox'}）`);
  if (mail.archived) lines.push(`正文已归档：${mail.archived}`);
  else lines.push(`需要正文时调用 qqmail_grab：ids=["${mail.id}"], folder="${mail.folder || 'inbox'}"`);
  if (mode === 'confirmed') lines.push('（用户已在「邮箱」控制台点「允许」，本次投递已获确认。）');
  return lines.join('\n');
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/** Promise + 超时，同时清掉定时器，避免定时器把进程/测试挂住。 */
export function withTimeout(promise, ms, message) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function dshHome() {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
}

export function watchStatePath() {
  const custom = String(process.env.DSH_QQMAIL_WATCH_FILE ?? '').trim();
  return custom || join(dshHome(), 'qqmail-watch.json');
}

export function archiveRoot() {
  return process.env.DSH_QQMAIL_DIR && process.env.DSH_QQMAIL_DIR.trim()
    ? process.env.DSH_QQMAIL_DIR.trim()
    : join(dshHome(), 'qqmail-archive');
}

function freshState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    lastCheckAt: 0,
    lastSuccessAt: 0,
    lastRunAt: 0,
    lastError: '',
    nextRunAt: 0,
    watches: [],
    mails: [],
    pending: [],
    queue: [],
    seen: [],
  };
}

function normalizeState(raw) {
  const base = freshState();
  if (!raw || typeof raw !== 'object') return base;
  const settings = { ...base.settings, ...(raw.settings && typeof raw.settings === 'object' ? raw.settings : {}) };
  settings.enabled = settings.enabled !== false;
  settings.pollMinutes = clampNumber(settings.pollMinutes, 1, 1440, DEFAULT_SETTINGS.pollMinutes);
  settings.firstLookbackHours = clampNumber(settings.firstLookbackHours, 0.25, 24 * 30, DEFAULT_SETTINGS.firstLookbackHours);
  settings.maxMails = clampNumber(settings.maxMails, 20, 2000, DEFAULT_SETTINGS.maxMails);
  settings.maxPending = clampNumber(settings.maxPending, 10, 1000, DEFAULT_SETTINGS.maxPending);
  settings.queueHours = clampNumber(settings.queueHours, 1, 24 * 30, DEFAULT_SETTINGS.queueHours);
  settings.watchAccount = settings.watchAccount === 'all' ? 'all' : 'qq';
  return {
    ...base,
    ...raw,
    settings,
    watches: Array.isArray(raw.watches) ? raw.watches.filter(Boolean) : [],
    mails: Array.isArray(raw.mails) ? raw.mails.filter(Boolean) : [],
    pending: Array.isArray(raw.pending) ? raw.pending.filter(Boolean) : [],
    queue: Array.isArray(raw.queue) ? raw.queue.filter(Boolean) : [],
    seen: Array.isArray(raw.seen) ? raw.seen.map(String) : [],
    lastCheckAt: Number(raw.lastCheckAt) || 0,
    lastSuccessAt: Number(raw.lastSuccessAt) || 0,
    lastRunAt: Number(raw.lastRunAt) || 0,
    lastError: String(raw.lastError ?? ''),
  };
}

/** 回复给模型的索要摘要。 */
export function summarizeWatch(watch, now = Date.now()) {
  const filters = [];
  if (watch.senders?.length) filters.push(`发件人含 ${watch.senders.join(' / ')}`);
  if (watch.subjects?.length) filters.push(`主题含 ${watch.subjects.join(' / ')}`);
  if (watch.types?.length) filters.push(`类型 ${watch.types.map((t) => TYPE_BY_ID.get(t)?.label ?? t).join(' / ')}`);
  const left = watch.expiresAt ? Math.max(0, Math.round((watch.expiresAt - now) / 60000)) : null;
  return {
    id: watch.id,
    sessionId: watch.sessionId,
    sessionTitle: watch.sessionTitle,
    label: watch.label,
    folder: watch.folder,
    senders: watch.senders ?? [],
    subjects: watch.subjects ?? [],
    types: watch.types ?? [],
    proactive: Boolean(watch.proactive),
    status: watch.status,
    createdAt: watch.createdAt,
    expiresAt: watch.expiresAt ?? null,
    matched: watch.matched ?? 0,
    lastMatchAt: watch.lastMatchAt ?? null,
    expiresInMinutes: left,
    description: `${filters.join('；') || '全部新邮件'}${watch.proactive ? '（主动投递，需确认）' : ''}`,
  };
}

export function summarizeMail(mail) {
  return {
    id: mail.id,
    account: mail.account ?? (String(mail.id).startsWith('petal:') ? 'petal' : 'qq'),
    folder: mail.folder,
    sender: mail.sender,
    subject: mail.subject,
    time: mail.time,
    unread: Boolean(mail.unread),
    type: mail.type,
    typeLabel: mail.typeLabel,
    ms: mail.ms,
    matched: mail.matched ?? [],
    delivered: (mail.delivered ?? []).map((d) => ({ sessionId: d.sessionId, at: d.at, mode: d.mode })),
    archived: mail.archived ?? null,
  };
}

function stripHtml(html) {
  let text = String(html ?? '');
  text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
  return text.replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

/**
 * 创建监视器。deps 由 index.js 注入，避免与抓取实现循环依赖。
 * @param {object} ctx
 * @param {{ listMails: Function, grabMails: Function }} deps
 */
export function createWatcher(ctx, deps) {
  const state = freshState();
  let loading = null;
  let timer = null;
  let running = false;
  let writeChain = Promise.resolve();
  let disposed = false;

  const log = (...args) => {
    try {
      ctx.logger?.info?.('[qqmail]', ...args);
    } catch {
      /* 忽略日志失败 */
    }
  };
  const warn = (...args) => {
    try {
      ctx.logger?.warn?.('[qqmail]', ...args);
    } catch {
      /* 忽略日志失败 */
    }
  };

  async function load() {
    if (loading) return loading;
    loading = (async () => {
      try {
        const raw = JSON.parse(await readFile(watchStatePath(), 'utf8'));
        Object.assign(state, normalizeState(raw));
      } catch {
        /* 首次运行或文件损坏：用空状态 */
      }
    })();
    return loading;
  }

  function save() {
    const text = JSON.stringify(state, null, 2);
    writeChain = writeChain
      .then(async () => {
        const path = watchStatePath();
        const tmp = `${path}.tmp`;
        await writeFile(tmp, text, 'utf8');
        await rename(tmp, path);
      })
      .catch((error) => warn('state save failed:', error?.message ?? error));
    return writeChain;
  }

  function sessionTitleOf(session) {
    try {
      const snapshot = ctx.sessionTitle?.get?.(session);
      if (snapshot && typeof snapshot.title === 'string' && snapshot.title.trim()) return snapshot.title.trim();
    } catch {
      /* 可选服务 */
    }
    // 退路：从会话日志里找最近一条 session/title（标题是 latest-wins 的 log-only 事件）。
    try {
      const events = session?.events ?? [];
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const event = events[i];
        if (event?.type !== 'session/title') continue;
        const title = event?.data?.title ?? event?.title;
        if (typeof title === 'string' && title.trim()) return title.trim();
      }
    } catch {
      /* 没有日志访问权限就忽略 */
    }
    return '';
  }

  function addQueue(sessionId, text, kind = 'delivery') {
    state.queue.push({ id: `q-${randomUUID().slice(0, 8)}`, sessionId, text, kind, at: Date.now() });
    const cutoff = Date.now() - state.settings.queueHours * 3600000;
    state.queue = state.queue.filter((item) => item.at >= cutoff).slice(-200);
  }

  /**
   * 把一条宿主事件送到指定会话；会话不在运行时进队列。
   * @returns {'sent'|'queued'}
   */
  function deliver(sessionId, text) {
    if (!sessionId || !text) return 'queued';
    let agent;
    try {
      agent = ctx.agents.get(sessionId);
    } catch {
      agent = undefined;
    }
    if (!agent) {
      addQueue(sessionId, text);
      return 'queued';
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'qqmail' },
    };
    try {
      agent.followup(message);
      return 'sent';
    } catch (error) {
      warn('deliver failed:', error?.message ?? error);
      addQueue(sessionId, text);
      return 'queued';
    }
  }

  function flushQueue(sessionId) {
    const keep = [];
    for (const item of state.queue) {
      if (item.sessionId !== sessionId) {
        keep.push(item);
        continue;
      }
      const result = deliver(item.sessionId, item.text);
      if (result !== 'sent') keep.push(item);
    }
    state.queue = keep;
    save();
  }

  function schedule() {
    if (disposed) return;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!state.settings.enabled) {
      state.nextRunAt = 0;
      return;
    }
    const interval = state.settings.pollMinutes * 60000;
    // 启动后先快速检查一次（15 秒）；之后按间隔跑。
    const delay = state.lastRunAt
      ? Math.max(15000, Math.min(interval, state.lastRunAt + interval - Date.now()))
      : 15000;
    state.nextRunAt = Date.now() + delay;
    timer = setTimeout(async () => {
      timer = null;
      try {
        await pollNow('auto');
      } catch (error) {
        warn('poll failed:', error?.message ?? error);
      }
      schedule();
    }, delay);
    timer.unref?.();
  }

  function knownIdSet() {
    const ids = new Set(state.mails.map((m) => m.id));
    for (const id of state.seen) ids.add(id);
    return ids;
  }

  async function archiveMail(mail) {
    if (mail.archived) return mail.archived;
    try {
      const result = await deps.grabMails({ ids: [mail.id], folder: mail.folder, backend: mail.backend, limit: 1 });
      if (Array.isArray(result?.files) && result.files.length && result.dest) {
        mail.archived = join(result.dest, result.files[0]);
      }
    } catch (error) {
      mail.archiveError = String(error?.message ?? error);
    }
    return mail.archived ?? null;
  }

  function findPendingFor(mailId, watchId) {
    return state.pending.find((p) => p.mailId === mailId && p.watchId === watchId && p.status === 'pending');
  }

  function noteDelivery(mail, watch, mode) {
    const existing = (mail.delivered ?? []).find((d) => d.sessionId === watch.sessionId && d.mode === mode);
    if (!existing) {
      mail.delivered = mail.delivered ?? [];
      mail.delivered.push({ sessionId: watch.sessionId, watchId: watch.id, mode, at: Date.now() });
    }
    watch.lastMatchAt = Date.now();
  }

  async function handleMatched(mail, watch) {
    if (watch.proactive) {
      if (findPendingFor(mail.id, watch.id)) return;
      state.pending.push({
        id: `p-${randomUUID().slice(0, 8)}`,
        mailId: mail.id,
        watchId: watch.id,
        sessionId: watch.sessionId,
        sessionTitle: watch.sessionTitle,
        label: watch.label,
        createdAt: Date.now(),
        status: 'pending',
      });
      watch.lastMatchAt = Date.now();
      watch.matched = (watch.matched ?? 0) + 1;
      return;
    }
    await archiveMail(mail);
    const text = buildDeliveryText(mail, watch, 'matched');
    deliver(watch.sessionId, text);
    watch.matched = (watch.matched ?? 0) + 1;
    noteDelivery(mail, watch, 'auto');
  }

  /**
   * 拉一次新邮件。
   * @param {'auto'|'manual'|'startup'} reason
   */
  async function pollNow(reason = 'manual') {
    await load();
    if (disposed) return { ok: false, error: 'disposed' };
    if (running) return { ok: false, error: 'busy', running: true };
    running = true;
    const started = Date.now();
    state.lastRunAt = started;
    try {
      const backend = reason === 'manual' ? undefined : 'imap';
      const now = Date.now();
      const since = state.lastCheckAt || now - state.settings.firstLookbackHours * 3600000;
      const sinceHours = Math.min(24 * 7, Math.max(0.25, (now - since) / 3600000 + 0.25));
      const listed = await withTimeout(
        deps.listMails({
          folder: 'inbox',
          sinceHours,
          limit: MAX_POLL_MAILS,
          backend,
          account: state.settings.watchAccount,
        }),
        POLL_TIMEOUT_MS,
        'qqmail: 轮询超时',
      );
      const rows = Array.isArray(listed?.rows) ? listed.rows : [];
      const known = knownIdSet();
      const fresh = rows
        .filter((row) => row && row.id && !known.has(row.id))
        .map((row) => {
          const classified = classifyMail(row.sender, row.subj);
          return {
            id: row.id,
            account: row.account ?? (String(row.id).startsWith('petal:') ? 'petal' : 'qq'),
            folder: 'inbox',
            backend: backend ?? listed?.backend ?? 'auto',
            sender: row.sender ?? '',
            subject: row.subj ?? '',
            time: row.time ?? '',
            unread: Boolean(row.unread),
            ms: Number.isFinite(Number(row.ms)) ? Number(row.ms) : 0,
            type: classified.type,
            typeLabel: classified.label,
            matched: [],
            delivered: [],
            archived: null,
            createdAt: Date.now(),
          };
        })
        .sort((a, b) => (a.ms || 0) - (b.ms || 0))
        .slice(-MAX_POLL_MAILS);

      const cutoff = now - state.settings.firstLookbackHours * 3600000;
      let delivered = 0;
      let pendingAdded = 0;

      for (const mail of fresh) {
        if (mail.ms && mail.ms < cutoff) continue;
        state.mails.unshift(mail);
        if (state.mails.length > state.settings.maxMails) state.mails.length = state.settings.maxMails;
        state.seen.push(mail.id);
        if (state.seen.length > 1000) state.seen = state.seen.slice(-1000);
        for (const watch of state.watches) {
          if (!mailMatchesWatch(mail, watch)) continue;
          const gate = (watch.createdAt ?? 0) - 60000;
          if (mail.ms && mail.ms < gate) continue;
          mail.matched.push(watch.id);
          if (watch.expiresAt && watch.expiresAt <= now) continue;
          const before = mail.delivered.length;
          const beforePending = state.pending.length;
          await handleMatched(mail, watch);
          if (mail.delivered.length > before) delivered += 1;
          if (state.pending.length > beforePending) pendingAdded += 1;
        }
      }

      if (state.pending.length > state.settings.maxPending) {
        const active = state.pending.filter((p) => p.status === 'pending');
        const drop = active.length - state.settings.maxPending;
        if (drop > 0) {
          const dropIds = new Set(active.slice(0, drop).map((p) => p.id));
          state.pending = state.pending.filter((p) => !dropIds.has(p.id));
        }
      }

      state.lastCheckAt = now;
      state.lastSuccessAt = now;
      state.lastError = '';
      schedule();
      await save();
      const summary = {
        ok: true,
        reason,
        checkedAt: now,
        fetched: rows.length,
        fresh: fresh.length,
        delivered,
        pending: pendingAdded,
        elapsedMs: Date.now() - started,
        backend: backend ?? 'auto',
      };
      log('poll done', JSON.stringify(summary));
      return summary;
    } catch (error) {
      state.lastError = String(error?.message ?? error);
      await save();
      schedule();
      return { ok: false, error: state.lastError, elapsedMs: Date.now() - started };
    } finally {
      running = false;
    }
  }

  async function createWatch({ sessionId, sessionTitle, label, folder, senders, subjects, types, proactive, ttlHours }) {
    const sendersList = (Array.isArray(senders) ? senders : []).map(String).map((s) => s.trim()).filter(Boolean);
    const subjectsList = (Array.isArray(subjects) ? subjects : []).map(String).map((s) => s.trim()).filter(Boolean);
    const typesList = (Array.isArray(types) ? types : []).map(String).filter((t) => t === 'any' || isMailType(t));
    if (!sendersList.length && !subjectsList.length && !typesList.length) {
      throw new Error('qqmail_watch: 至少要给一个过滤条件（senders / subjects / types），否则会把所有新邮件都算进来');
    }
    if (!sessionId) throw new Error('qqmail_watch: 当前会话不可用（拿不到 sessionId）');
    const hours = clampNumber(ttlHours, 1, 24 * 90, 24 * 7);
    const watch = {
      id: `w-${randomUUID().slice(0, 8)}`,
      sessionId,
      sessionTitle: String(sessionTitle ?? '').trim(),
      label: String(label ?? '').trim() || '邮件索要',
      folder: folder === 'ads' ? 'ads' : folder === 'any' ? 'any' : 'inbox',
      senders: sendersList,
      subjects: subjectsList,
      types: typesList,
      proactive: Boolean(proactive),
      status: 'active',
      createdAt: Date.now(),
      expiresAt: Date.now() + hours * 3600000,
      lastMatchAt: null,
      matched: 0,
    };
    state.watches.unshift(watch);
    await save();
    return watch;
  }

  async function listState({ sessionId, all = false } = {}) {
    await load();
    const now = Date.now();
    for (const watch of state.watches) {
      if (watch.status === 'active' && watch.expiresAt && watch.expiresAt <= now) watch.status = 'expired';
    }
    const inScope = (item) => all || !sessionId || item.sessionId === sessionId;
    return {
      watches: state.watches.filter(inScope).map((w) => summarizeWatch(w, now)),
      pending: state.pending
        .filter((p) => p.status === 'pending' && inScope(p))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((p) => {
          const mail = state.mails.find((m) => m.id === p.mailId);
          return {
            id: p.id,
            mailId: p.mailId,
            watchId: p.watchId,
            sessionId: p.sessionId,
            sessionTitle: p.sessionTitle,
            label: p.label,
            createdAt: p.createdAt,
            type: mail?.type,
            typeLabel: mail?.typeLabel,
            subject: mail?.subject ?? '',
            sender: mail?.sender ?? '',
            time: mail?.time ?? '',
          };
        }),
      queue: state.queue.length,
    };
  }

  async function confirmPending(id, decision, sessionId) {
    await load();
    const item = state.pending.find((p) => p.id === id);
    if (!item) throw new Error(`qqmail: 没有待确认项 ${id}`);
    if (item.status !== 'pending') return { ok: true, already: item.status };
    if (sessionId && item.sessionId !== sessionId) throw new Error('qqmail: 该待确认项不属于当前会话');
    if (decision !== 'allow') {
      item.status = 'dismissed';
      item.decidedAt = Date.now();
      await save();
      return { ok: true, status: item.status };
    }
    const mail = state.mails.find((m) => m.id === item.mailId);
    if (!mail) throw new Error('qqmail: 待确认项对应的邮件元数据已过期（只保留最近若干封），请重新检查');
    const watch = state.watches.find((w) => w.id === item.watchId) ?? { id: item.watchId, sessionId: item.sessionId, label: item.label };
    await archiveMail(mail);
    const text = buildDeliveryText(mail, watch, 'confirmed');
    const delivered = deliver(item.sessionId, text);
    item.status = 'allowed';
    item.decidedAt = Date.now();
    if (watch) watch.lastMatchAt = Date.now();
    if (!Array.isArray(mail.delivered)) mail.delivered = [];
    mail.delivered.push({ sessionId: item.sessionId, watchId: item.watchId, mode: 'confirmed', at: Date.now() });
    await save();
    return { ok: true, status: item.status, delivery: delivered, subject: mail.subject };
  }

  async function updateSettings(patch = {}) {
    await load();
    if (patch.enabled !== undefined) state.settings.enabled = Boolean(patch.enabled);
    if (patch.pollMinutes !== undefined) state.settings.pollMinutes = clampNumber(patch.pollMinutes, 1, 1440, state.settings.pollMinutes);
    if (patch.watchAccount !== undefined) state.settings.watchAccount = patch.watchAccount === 'all' ? 'all' : 'qq';
    schedule();
    await save();
    return { ...state.settings, nextRunAt: state.nextRunAt };
  }

  async function removeWatch(id, sessionId) {
    await load();
    const index = state.watches.findIndex((w) => w.id === id);
    if (index < 0) throw new Error(`qqmail: 没有索要 ${id}`);
    if (sessionId && state.watches[index].sessionId !== sessionId) throw new Error('qqmail: 该索要不属于当前会话');
    const [removed] = state.watches.splice(index, 1);
    await save();
    return removed;
  }

  async function setWatchStatus(id, status, sessionId) {
    await load();
    const watch = state.watches.find((w) => w.id === id);
    if (!watch) throw new Error(`qqmail: 没有索要 ${id}`);
    if (sessionId && watch.sessionId !== sessionId) throw new Error('qqmail: 该索要不属于当前会话');
    if (!['active', 'paused'].includes(status)) throw new Error('qqmail: status 只能是 active 或 paused');
    watch.status = status;
    if (status === 'active' && watch.expiresAt && watch.expiresAt <= Date.now()) watch.expiresAt = Date.now() + 24 * 3600000;
    await save();
    return watch;
  }

  async function grabMail({ id, folder }) {
    await load();
    const mail = state.mails.find((m) => m.id === id);
    const targetFolder = folder || mail?.folder || 'inbox';
    const result = await deps.grabMails({
      ids: [id],
      folder: targetFolder,
      backend: mail?.backend ?? 'auto',
      limit: 1,
    });
    let file = null;
    if (Array.isArray(result?.files) && result.files.length && result.dest) file = join(result.dest, result.files[0]);
    if (!file) file = await findArchivedFile(id);
    if (!file) {
      return {
        ok: false,
        error: result?.failures?.[0]?.error || '没找到已归档的正文（可能抓取失败，请重试）',
        dest: result?.dest ?? '',
      };
    }
    if (mail) {
      mail.archived = file;
      await save();
    }
    let preview = '';
    try {
      preview = stripHtml(await readFile(file, 'utf8')).slice(0, 16000);
    } catch (error) {
      return { ok: false, error: `读取归档失败：${error?.message ?? error}`, file };
    }
    return { ok: true, file, preview };
  }

  async function findArchivedFile(mailId) {
    const root = archiveRoot();
    let dirs = [];
    try {
      dirs = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort().slice(-7);
    } catch {
      return null;
    }
    for (const dir of dirs.reverse()) {
      try {
        const manifest = JSON.parse(await readFile(join(root, dir, 'manifest.json'), 'utf8'));
        if (manifest && manifest[mailId]) return join(root, dir, manifest[mailId]);
      } catch {
        /* 没有 manifest 就跳过 */
      }
    }
    return null;
  }

  async function snapshot() {
    await load();
    const now = Date.now();
    for (const watch of state.watches) {
      if (watch.status === 'active' && watch.expiresAt && watch.expiresAt <= now) watch.status = 'expired';
    }
    return {
      serverNow: now,
      settings: { ...state.settings },
      status: {
        lastCheckAt: state.lastCheckAt,
        lastSuccessAt: state.lastSuccessAt,
        lastRunAt: state.lastRunAt,
        lastError: state.lastError,
        nextRunAt: state.settings.enabled ? state.nextRunAt : 0,
        running,
        queue: state.queue.length,
        statePath: watchStatePath(),
        archiveRoot: archiveRoot(),
      },
      types: MAIL_TYPES.map((t) => ({ id: t.id, label: t.label })),
      mails: state.mails.slice(0, 100).map(summarizeMail),
      watches: state.watches.map((w) => summarizeWatch(w, now)),
      pending: state.pending
        .filter((p) => p.status === 'pending')
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((p) => {
          const mail = state.mails.find((m) => m.id === p.mailId);
          return {
            id: p.id,
            mailId: p.mailId,
            watchId: p.watchId,
            sessionId: p.sessionId,
            sessionTitle: p.sessionTitle,
            label: p.label,
            createdAt: p.createdAt,
            type: mail?.type,
            typeLabel: mail?.typeLabel,
            subject: mail?.subject ?? '',
            sender: mail?.sender ?? '',
            time: mail?.time ?? '',
          };
        }),
    };
  }

  // 启动：加载状态、安排轮询、flush 队列。
  ctx.effect(() => {
    load().then(() => {
      schedule();
      for (const agent of safeRoots()) flushQueue(agent.session.id);
    });
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
    };
  }, 'qqmail: watcher lifecycle');

  function safeRoots() {
    try {
      return ctx.agents.roots?.() ?? [];
    } catch {
      return [];
    }
  }

  return {
    state,
    load,
    save,
    sessionTitleOf,
    deliver,
    flushQueue,
    pollNow,
    snapshot,
    listState,
    createWatch,
    confirmPending,
    updateSettings,
    removeWatch,
    setWatchStatus,
    grabMail,
    schedule,
  };
}
