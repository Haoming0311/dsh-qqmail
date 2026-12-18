/**
 * dsh-qqmail — 通过 kimi-webbridge（本机 Edge 登录态）读取 QQ 邮箱，列出新邮件并把正文抓取落盘。
 *
 * 两个模型工具：
 *   qqmail_list — 列出收件箱 / 广告邮件里最近 N 小时的邮件（时间、发件人、主题、已读状态、mailid）
 *   qqmail_grab — 按时间范围（或指定 mailid）抓取正文，落盘 .html + raw/*.json，追加 index.md，
 *                 用 manifest.json 按 mailid 去重
 *
 * 全部经本机 kimi-webbridge daemon（默认 http://127.0.0.1:10086）驱动浏览器，
 * 复用用户在 Edge 里的 QQ 登录态；邮件内容只在本机处理，不上传。
 *
 * 不依赖任何 Harness 包（只用 node: 内置模块 + ctx 服务），工具定义按 ToolDefinition 结构手写。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { openArchive, ymd, resolveArchiveDir } from './archive.js';
import { bridgeCall as call, bridgeEval as evaluate, sleep } from './bridge.js';
import { imapAvailable, imapGrab, imapList } from './imap.js';
import { petalGrab, petalList } from './petal.js';
import { MAIL_TYPES, createWatcher } from './watch.js';
import { isQqMailHost, isQqMailUrl, QQ_MAIL_HOSTS } from './origins.js';

const DEFAULT_SINCE_HOURS = 24;
const LIST_DEFAULT_LIMIT = 30;
const GRAB_DEFAULT_LIMIT = 60;
const MAX_LIMIT = 100;
const FOLDER_LABEL = { inbox: '收件箱', ads: '广告邮件' };
const FOLDER_HASH = { inbox: '#/list/1', ads: '#/list/0' };

/** 支持的账号：qq = QQ 邮箱，petal = 花瓣邮箱（@petalmail.com，只能走浏览器）。 */
const ACCOUNT_LABEL = { qq: 'QQ 邮箱', petal: '花瓣邮箱', all: '全部账号' };

function dshHome() {
  return process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
}

function archiveRoot() {
  return process.env.DSH_QQMAIL_DIR && process.env.DSH_QQMAIL_DIR.trim()
    ? process.env.DSH_QQMAIL_DIR.trim()
    : join(dshHome(), 'qqmail-archive');
}

/** 找到已打开的 QQ 邮箱标签页并附着；没有就新开一个（不抢用户前台）。 */
async function ensureMailTab(signal) {
  const tabs = await call('list_browser_tabs', {}, signal);
  // 只附着 HTTPS 且 hostname 精确为 QQ 邮箱域名的标签页（拒绝 URL 里带域名的第三方页面）。
  const hit = (tabs.tabs ?? []).find((t) => isQqMailUrl(t.url));
  if (hit) {
    await call('attach_tab', { tabId: hit.tabId }, signal);
    return hit;
  }
  const nav = await call('navigate', { url: 'https://mail.qq.com', newTab: true, group_title: 'QQ邮箱' }, signal);
  return { tabId: nav.tabId, url: nav.url };
}

/** 只在确认当前标签页 hostname 属于 QQ 邮箱白名单后，才在页面里执行脚本。 */
async function evaluateMail(code, signal) {
  const host = String((await evaluate('location.hostname', signal)) ?? '').toLowerCase();
  if (!isQqMailHost(host)) {
    throw new Error(`qqmail: 当前标签页域名 ${host || '未知'} 不是 QQ 邮箱页面（只允许 ${QQ_MAIL_HOSTS.join(' / ')}），已拒绝执行页面脚本`);
  }
  return evaluate(code, signal);
}

/** 等邮箱页面重定向完成且邮件列表渲染出来。 */
async function waitListReady(signal) {
  const deadline = Date.now() + 30000;
  let lastHref = '';
  let lastError = '';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('qqmail: 已取消');
    try {
      const href = await evaluateMail('location.href', signal);
      if (typeof href === 'string') lastHref = href;
      const n = Number(await evaluateMail('document.querySelectorAll(".mail-list-page-item").length', signal));
      if (Number.isFinite(n) && n > 0) return;
    } catch (error) {
      lastError = String(error?.message ?? error);
      /* 页面还在跳转，继续等 */
    }
    await sleep(500, signal);
  }
  throw new Error(
    `qqmail: QQ邮箱页面未就绪（${lastHref || '无页面'}${lastError ? `；${lastError}` : ''}）。请确认 Edge 已打开并登录 mail.qq.com，且 kimi-webbridge 扩展已连接。`,
  );
}

/** 切到目标文件夹（inbox / ads）并等列表就绪。 */
async function ensureFolder(folder, signal) {
  const want = FOLDER_HASH[folder] ?? FOLDER_HASH.inbox;
  const href = String((await evaluateMail('location.href', signal)) ?? '');
  if (!href.includes(want)) {
    await evaluateMail(`location.hash = '${want}'`, signal);
    await sleep(1500, signal);
    await waitListReady(signal);
  }
}

/** 读当前页面的 sid（readmail 接口需要）。 */
async function resolveSid(signal) {
  const href = String((await evaluateMail('location.href', signal)) ?? '');
  const m = /[?&]sid=([^&#]+)/.exec(href);
  if (!m) throw new Error(`qqmail: 页面 URL 里没有 sid（${href || '无页面'}），请确认已登录 QQ 邮箱`);
  return decodeURIComponent(m[1]);
}

/**
 * 在页面里滚动收集邮件列表行，直到攒够 limit、出现早于 cutoffMs 的邮件、或滚动不再新增。
 * 时间标签（HH:MM / 昨天 HH:MM / N分钟前 / N小时前 / 刚刚 / M/D / 星期X / YYYY/M/D）就地换算成毫秒。
 */
async function collectRows({ limit, cutoffMs }, signal) {
  const code = `
(async () => {
  const limit = ${Number(limit)};
  const cutoffMs = ${Number(cutoffMs)};
  const now = new Date();
  function labelMs(label) {
    if (!label) return null;
    const t = label.trim();
    let m;
    if ((m = t.match(/^([0-9]{1,2}):([0-9]{2})$/))) { const d = new Date(now); d.setHours(+m[1], +m[2], 0, 0); return d.getTime(); }
    if ((m = t.match(/^昨天\\s+([0-9]{1,2}):([0-9]{2})$/))) { const d = new Date(now); d.setDate(d.getDate() - 1); d.setHours(+m[1], +m[2], 0, 0); return d.getTime(); }
    if (t === '刚刚') return now.getTime();
    if ((m = t.match(/^([0-9]+)分钟前$/))) return now.getTime() - +m[1] * 60000;
    if ((m = t.match(/^([0-9]+)小时前$/))) return now.getTime() - +m[1] * 3600000;
    if ((m = t.match(/^星期([日一二三四五六])$/))) {
      const map = { '日': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6 };
      const d = new Date(now); d.setHours(12, 0, 0, 0);
      d.setDate(d.getDate() - ((d.getDay() - map[m[1]] + 7) % 7));
      return d.getTime();
    }
    if ((m = t.match(/^([0-9]{1,2})\\/([0-9]{1,2})$/))) { const d = new Date(now.getFullYear(), +m[1] - 1, +m[2], 12, 0, 0); if (d.getTime() > now.getTime()) d.setFullYear(d.getFullYear() - 1); return d.getTime(); }
    if ((m = t.match(/^([0-9]{4})\\/([0-9]{1,2})\\/([0-9]{1,2})$/))) return new Date(+m[1], +m[2] - 1, +m[3], 12, 0, 0).getTime();
    return null;
  }
  const out = [];
  const seen = new Set();
  const grab = () => {
    document.querySelectorAll('.mail-list-page-item').forEach((it) => {
      const id = it.getAttribute('data-mailid');
      if (!id || seen.has(id)) return;
      const t = it.querySelector('.mail-time');
      const s = it.querySelector('.mail-sender');
      const j = it.querySelector('.mail-subject');
      out.push({
        id,
        unread: !!it.querySelector('.mail-unread'),
        time: t ? t.textContent.trim() : '',
        sender: s ? s.textContent.trim() : '',
        subj: j ? j.textContent.trim() : '',
      });
      seen.add(id);
    });
  };
  const cands = [...document.querySelectorAll('.ui-float-scroll-body')].filter((e) => e.querySelector('.mail-list-page-item'));
  cands.sort((a, b) => b.scrollHeight - a.scrollHeight);
  const sc = cands[0];
  if (!sc) return JSON.stringify({ error: 'no-scroll-container', rows: [], complete: false });
  const older = (label) => { const ms = labelMs(label); return ms !== null && ms < cutoffMs; };
  const atBottom = () => sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 8;
  grab();
  let stable = 0;
  let last = out.length;
  let complete = false;
  for (let i = 0; i < 80; i++) {
    if (out.length >= limit || out.some((r) => older(r.time))) { complete = true; break; }
    if (stable >= 5) { complete = atBottom(); break; }
    sc.scrollTop += Math.floor(sc.clientHeight * 0.85);
    await new Promise((r) => setTimeout(r, 350));
    grab();
    if (out.length === last) stable++; else { stable = 0; last = out.length; }
  }
  sc.scrollTop = 0;
  return JSON.stringify({ rows: out.slice(0, limit), complete });
})()`;
  const raw = await evaluateMail(code, signal);
  const parsed = JSON.parse(String(raw));
  if (parsed && parsed.error === 'no-scroll-container') {
    throw new Error('qqmail: 找不到邮件列表的滚动容器（页面可能还没加载好），请重试');
  }
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rows) ? parsed.rows : [];
  return { rows, complete: !parsed || parsed.complete !== false };
}

/** 在页面里直接 POST readmail 接口取单封邮件的完整 JSON 文本。 */
async function fetchMailText(mailid, sid, signal) {
  const rnum = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
  const code =
    '(async () => { const r = await fetch("/read/readmail",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},' +
    `body:"mailid=${encodeURIComponent(mailid)}&func=1&language=zh&r=${rnum}&sid=${encodeURIComponent(sid)}"` +
    '}); return await r.text(); })()';
  return String(await evaluateMail(code, signal));
}

/** readmail 响应 → { item }；兼容 body.item 与 body.body.item 两种包法。 */
function parseMail(txt) {
  const m = JSON.parse(txt);
  const item = m?.body?.item ?? m?.body?.body?.item ?? m?.item;
  if (!item) throw new Error(`qqmail: readmail 响应里没有邮件内容（head=${JSON.stringify(m?.head ?? {}).slice(0, 200)}）`);
  return item;
}

function normalizeSinceHours(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_SINCE_HOURS;
  return Math.min(n, 24 * 365);
}

function normalizeLimit(v, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

function normalizeFolder(v) {
  return v === 'ads' ? 'ads' : 'inbox';
}

/** 账号选择：qq / petal / all（默认 all，两个账号都看）。 */
function normalizeAccount(v) {
  const want = String(v ?? '').trim().toLowerCase();
  if (want === 'qq' || want === 'petal') return want;
  return 'all';
}

/**
 * 选后端：显式参数 > 环境变量 DSH_QQMAIL_BACKEND > 有 IMAP 配置就走 IMAP，否则走浏览器。
 * @param {'auto'|'imap'|'browser'|undefined} requested
 * @returns {Promise<'imap'|'browser'>}
 */
async function pickBackend(requested) {
  const want = String(requested ?? '').trim().toLowerCase();
  if (want === 'imap') return 'imap';
  if (want === 'browser' || want === 'webbridge') return 'browser';
  const env = String(process.env.DSH_QQMAIL_BACKEND ?? '').trim().toLowerCase();
  if (env === 'imap') return 'imap';
  if (env === 'browser' || env === 'webbridge') return 'browser';
  return (await imapAvailable()) ? 'imap' : 'browser';
}

/** QQ 邮箱的列表（IMAP 或浏览器后端）。 */
async function listQqMails({ f, hours, n, backend, signal }) {
  if ((await pickBackend(backend)) === 'imap') {
    const listed = await imapList({ folder: f, sinceHours: hours, limit: n, signal });
    return { ...listed, account: 'qq', rows: (listed.rows ?? []).map((r) => ({ ...r, account: 'qq' })) };
  }
  await ensureMailTab(signal);
  await ensureFolder(f, signal);
  await waitListReady(signal);
  const cutoffMs = Date.now() - hours * 3600000;
  const collected = await collectRows({ limit: n, cutoffMs }, signal);
  // 广告邮件分组行（假 mailid）不是真邮件，列表里保留语义、抓取时排除。
  const rows = collected.rows.filter((r) => !String(r.id).startsWith('CAD000')).map((r) => ({ ...r, account: 'qq' }));
  return {
    folder: f,
    folderLabel: FOLDER_LABEL[f],
    sinceHours: hours,
    count: rows.length,
    truncated: !collected.complete,
    account: 'qq',
    rows,
  };
}

function rowMs(row) {
  const ms = Number(row?.ms);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
}

/**
 * 列出最近邮件（默认两个账号都列：QQ 邮箱 + 花瓣邮箱）。
 * @param {{ folder?: 'inbox'|'ads', sinceHours?: number, limit?: number, backend?: 'auto'|'imap'|'browser',
 *           account?: 'all'|'qq'|'petal', signal?: AbortSignal }} opts
 */
export async function listMails({ folder, sinceHours, limit, backend, account, signal } = {}) {
  const f = normalizeFolder(folder);
  const hours = normalizeSinceHours(sinceHours);
  const n = normalizeLimit(limit, LIST_DEFAULT_LIMIT);
  const acc = normalizeAccount(account);

  if (acc === 'qq') return listQqMails({ f, hours, n, backend, signal });
  if (acc === 'petal') return petalList({ folder: f, sinceHours: hours, limit: n, signal });

  // 两个账号：顺序执行（浏览器后端共用同一个标签页游标，不能并发）。
  const parts = [];
  const notes = [];
  try {
    parts.push(await listQqMails({ f, hours, n, backend, signal }));
  } catch (error) {
    notes.push(`QQ 邮箱：${String(error?.message ?? error)}`);
  }
  try {
    parts.push(await petalList({ folder: f, sinceHours: hours, limit: n, signal }));
  } catch (error) {
    notes.push(`花瓣邮箱：${String(error?.message ?? error)}`);
  }
  if (!parts.length) throw new Error(notes.join('；') || 'qqmail: 两个账号都没能读取');

  const rows = parts
    .flatMap((p) => p.rows ?? [])
    .sort((a, b) => rowMs(b) - rowMs(a))
    .slice(0, n);
  return {
    folder: f,
    folderLabel: f === 'ads' ? '广告邮件' : '收件箱',
    sinceHours: hours,
    count: rows.length,
    truncated: parts.some((p) => p.truncated),
    account: 'all',
    accounts: parts.map((p) => ({ account: p.account, accountLabel: p.accountLabel ?? ACCOUNT_LABEL[p.account], count: p.count ?? 0 })),
    notes,
    rows,
  };
}

/** QQ 邮箱的正文抓取（IMAP 或浏览器后端）。 */
async function grabQqMails({ f, hours, n, outDir, useIds, backend, signal }) {
  if ((await pickBackend(backend)) === 'imap') {
    return imapGrab({ folder: f, sinceHours: hours, limit: n, dest: outDir, ids: useIds, signal });
  }

  await ensureMailTab(signal);
  await ensureFolder(f, signal);
  await waitListReady(signal);
  const sid = await resolveSid(signal);

  let targets;
  let truncated = false;
  if (useIds.length > 0) {
    // 指定 ids 时也回列表补一次元数据（时间/发件人/已读状态），索引才填得准；补不到的用空值兜底。
    const all = (await collectRows({ limit: MAX_LIMIT, cutoffMs: 0 }, signal)).rows;
    const byId = new Map(all.map((r) => [r.id, r]));
    targets = useIds.map((id) => byId.get(id) ?? { id, time: '', sender: '', subj: '', unread: false });
  } else {
    const cutoffMs = Date.now() - hours * 3600000;
    const collected = await collectRows({ limit: n, cutoffMs }, signal);
    truncated = !collected.complete;
    targets = collected.rows.filter((r) => !String(r.id).startsWith('CAD000'));
  }

  const archive = await openArchive(outDir);

  const grabbed = [];
  const skipped = [];
  const failed = [];

  for (const row of targets) {
    if (signal?.aborted) throw new Error('qqmail: 已取消');
    const prior = archive.done(row.id);
    if (prior) {
      skipped.push({ id: row.id, file: prior });
      continue;
    }
    try {
      const item = parseMail(await fetchMailText(row.id, sid, signal));
      const date = item?.date?.tdate ? new Date(Number(item.date.tdate) * 1000) : new Date();
      const sender = String(row.sender || item?.from?.nick || '').trim() || 'unknown';
      const subj = String(row.subj || item?.subject || '').trim() || '(无主题)';

      const toStr = (Array.isArray(item?.to?.item) ? item.to.item.map((x) => x.email).filter(Boolean) : []).join(', ');
      const meta = [
        `mailid: ${row.id}`,
        `folder: ${FOLDER_LABEL[f]}`,
        `listTime: ${row.time}`,
        `wasUnread: ${row.unread}`,
        `date: ${date.toLocaleString('zh-CN', { hour12: false })}`,
        `subject: ${subj}`,
        `from: ${item?.from?.nick ?? ''} <${item?.from?.email ?? ''}>`,
        `to: ${toStr}`,
      ].join('\n');

      const saved = await archive.save({
        id: row.id,
        date,
        sender,
        subj,
        folderLabel: FOLDER_LABEL[f],
        wasUnread: Boolean(row.unread),
        meta,
        bodyHtml: String(item?.content ?? ''),
        raw: item,
      });
      if (saved.skipped) {
        skipped.push({ id: row.id, file: saved.file });
        continue;
      }
      grabbed.push({ id: row.id, file: saved.file, subject: subj });
    } catch (error) {
      failed.push({ id: row.id, error: String(error?.message ?? error) });
    }
  }

  return {
    dest: outDir,
    indexPath: archive.indexPath,
    considered: targets.length,
    grabbed: grabbed.length,
    skipped: skipped.length,
    failed: failed.length,
    truncated,
    files: grabbed.map((g) => g.file).slice(0, 20),
    subjects: grabbed.map((g) => g.subject).slice(0, 20),
    failures: failed.slice(0, 5),
  };
}

function mergeGrabs(dest, results, notes) {
  const ok = results.filter(Boolean);
  const merged = {
    dest,
    indexPath: ok.map((r) => r.indexPath).find(Boolean) ?? '',
    considered: ok.reduce((s, r) => s + (r.considered ?? 0), 0),
    grabbed: ok.reduce((s, r) => s + (r.grabbed ?? 0), 0),
    skipped: ok.reduce((s, r) => s + (r.skipped ?? 0), 0),
    failed: ok.reduce((s, r) => s + (r.failed ?? 0), 0),
    truncated: ok.some((r) => r.truncated),
    files: ok.flatMap((r) => r.files ?? []).slice(0, 20),
    subjects: ok.flatMap((r) => r.subjects ?? []).slice(0, 20),
    failures: ok.flatMap((r) => r.failures ?? []).slice(0, 5),
  };
  if (notes?.length) merged.notes = notes;
  return merged;
}

/**
 * 抓取邮件正文落盘（默认两个账号都抓：QQ 邮箱 + 花瓣邮箱）。
 * ids 里 `petal:` 开头的走花瓣邮箱，其余走 QQ 邮箱。
 * @param {{ folder?: 'inbox'|'ads', sinceHours?: number, limit?: number, dest?: string, ids?: string[],
 *           backend?: 'auto'|'imap'|'browser', account?: 'all'|'qq'|'petal', signal?: AbortSignal }} opts
 */
export async function grabMails({ folder, sinceHours, limit, dest, ids, backend, account, signal } = {}) {
  const f = normalizeFolder(folder);
  const hours = normalizeSinceHours(sinceHours);
  const n = normalizeLimit(limit, GRAB_DEFAULT_LIMIT);
  const useIds = Array.isArray(ids) ? ids.map(String).filter(Boolean).slice(0, MAX_LIMIT) : [];
  const acc = normalizeAccount(account);
  const outDir = await resolveArchiveDir(dest, archiveRoot());
  const petalIds = useIds.filter((id) => id.startsWith('petal:'));
  const qqIds = useIds.filter((id) => !id.startsWith('petal:'));

  if (acc === 'petal') {
    return petalGrab({ folder: f, sinceHours: hours, limit: n, dest: outDir, ids: useIds, signal });
  }
  if (acc === 'qq') {
    return grabQqMails({ f, hours, n, outDir, useIds, backend, signal });
  }

  const results = [];
  const notes = [];
  const wantQq = useIds.length ? qqIds.length > 0 : true;
  const wantPetal = useIds.length ? petalIds.length > 0 : true;
  if (wantQq) {
    try {
      results.push(await grabQqMails({ f, hours, n, outDir, useIds: qqIds, backend, signal }));
    } catch (error) {
      notes.push(`QQ 邮箱：${String(error?.message ?? error)}`);
    }
  }
  if (wantPetal) {
    try {
      results.push(await petalGrab({ folder: f, sinceHours: hours, limit: n, dest: outDir, ids: petalIds, signal }));
    } catch (error) {
      notes.push(`花瓣邮箱：${String(error?.message ?? error)}`);
    }
  }
  if (!results.length) throw new Error(notes.join('；') || 'qqmail: 没有可抓取的邮件');
  return mergeGrabs(outDir, results, notes);
}

/** qqmail_list 工具定义。 */
function buildListTool() {
  return {
    name: 'qqmail_list',
    description:
      '列出邮箱最近的邮件，默认同时列 QQ 邮箱和花瓣邮箱（@petalmail.com）。' +
      'QQ 邮箱后端自动选择：配置了 IMAP（~/.dsh/qqmail-imap.json）就直连 IMAP，否则经本机 kimi-webbridge 用浏览器登录态；' +
      '花瓣邮箱官方不提供 IMAP/POP3，只能经 kimi-webbridge 用浏览器登录态（www.petalmail.com）。' +
      '返回时间、发件人、主题、已读状态和 mailid（花瓣邮箱的 mailid 形如 petal:123）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        folder: {
          type: 'string',
          enum: ['inbox', 'ads'],
          description: '收件箱（inbox，默认）或广告邮件文件夹（ads，QQ 误判进广告的邮件在这里）',
        },
        sinceHours: {
          type: 'number',
          description: `只看最近 N 小时内的邮件，默认 ${DEFAULT_SINCE_HOURS}`,
        },
        limit: {
          type: 'number',
          description: `最多返回多少封，默认 ${LIST_DEFAULT_LIMIT}，上限 ${MAX_LIMIT}`,
        },
        backend: {
          type: 'string',
          enum: ['auto', 'imap', 'browser'],
          description: '只对 QQ 邮箱生效：auto（默认，有 IMAP 配置走 IMAP）/ imap / browser（kimi-webbridge）',
        },
        account: {
          type: 'string',
          enum: ['all', 'qq', 'petal'],
          description: 'all（默认，两个账号都列）/ qq（QQ 邮箱）/ petal（花瓣邮箱）',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          folder: { type: 'string', description: 'inbox 或 ads' },
          folderLabel: { type: 'string' },
          sinceHours: { type: 'number' },
          count: { type: 'number' },
          truncated: { type: 'boolean', description: '滚动加载可能不完整时为 true' },
          account: { type: 'string', description: 'all / qq / petal' },
          accounts: { type: 'array', items: { type: 'object' }, description: '每个账号各返回了多少封' },
          notes: { type: 'array', items: { type: 'string' }, description: '某个账号读取失败时的原因' },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                time: { type: 'string' },
                sender: { type: 'string' },
                subj: { type: 'string' },
                unread: { type: 'boolean' },
                ms: { type: 'number', description: '邮件时间的毫秒时间戳（IMAP 后端有；浏览器后端可能缺省）' },
                account: { type: 'string', description: 'qq / petal' },
              },
            },
          },
        },
        required: ['folderLabel', 'sinceHours', 'count', 'truncated', 'rows'],      },
      render(_args, v) {
        const warn = v.truncated ? '\n⚠️ 列表可能不完整（滚动加载中断），建议重试。' : '';
        const notes = v.notes?.length ? `\n⚠️ ${v.notes.join('；')}` : '';
        if (!v.count) return [{ type: 'text', text: `${v.folderLabel}最近 ${v.sinceHours} 小时内没有邮件。${warn}${notes}` }];
        const lines = v.rows.map((r) => {
          const tag = r.account === 'petal' ? '[花瓣]' : '';
          return `${r.time} ${tag}${r.unread ? '[未读]' : '[已读]'} ${r.sender}：${r.subj}`;
        });
        const perAccount =
          v.accounts?.length > 1 ? `（${v.accounts.map((a) => `${a.accountLabel ?? a.account} ${a.count} 封`).join('｜')}）` : '';
        return [
          {
            type: 'text',
            text: `${v.folderLabel}最近 ${v.sinceHours} 小时共 ${v.count} 封${perAccount}：\n${lines.join('\n')}${warn}${notes}`,
          },
        ];
      },
    },
    timeoutMs: 120000,
    async execute(args, exec) {
      return listMails({
        folder: args?.folder,
        sinceHours: args?.sinceHours,
        limit: args?.limit,
        backend: args?.backend,
        account: args?.account,
        signal: exec?.signal,
      });
    },
  };
}

/** qqmail_grab 工具定义。 */
function buildGrabTool() {
  return {
    name: 'qqmail_grab',
    description:
      '把 QQ 邮箱邮件正文抓取落盘：每封生成一个可直接打开的 .html、raw/ 目录里的原始数据，' +
      '并追加 index.md 索引（按 mailid 去重，已抓过的跳过）。' +
      '后端自动选择：有 IMAP 配置走 IMAP（不改已读状态），否则经 kimi-webbridge 走 Edge（会把邮件标为已读）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        folder: {
          type: 'string',
          enum: ['inbox', 'ads'],
          description: '收件箱（inbox，默认）或广告邮件文件夹（ads）',
        },
        sinceHours: {
          type: 'number',
          description: `抓最近 N 小时内的邮件，默认 ${DEFAULT_SINCE_HOURS}；与 ids 二选一`,
        },
        limit: {
          type: 'number',
          description: `最多抓多少封，默认 ${GRAB_DEFAULT_LIMIT}，上限 ${MAX_LIMIT}`,
        },
        dest: {
          type: 'string',
          description: '存档根目录（默认 ~/.dsh/qqmail-archive/，可用 DSH_QQMAIL_DIR 改）内的子目录；可写相对路径或根目录内的绝对路径，不允许 ..、根目录外路径或符号链接逃逸；省略则写当天日期子目录',
        },
        ids: {
          type: 'array',
          items: { type: 'string' },
          description: '指定 mailid 列表直接抓取（来自 qqmail_list），忽略时间过滤；花瓣邮箱的 id 形如 petal:123，QQ 邮箱 IMAP 的形如 uid:123',
        },
        backend: {
          type: 'string',
          enum: ['auto', 'imap', 'browser'],
          description: '只对 QQ 邮箱生效：auto（默认）/ imap / browser；mailid 格式与后端绑定，跨后端不通用',
        },
        account: {
          type: 'string',
          enum: ['all', 'qq', 'petal'],
          description: 'all（默认）/ qq / petal；给了 ids 时会按 id 前缀自动分流',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dest: { type: 'string' },
          indexPath: { type: 'string' },
          considered: { type: 'number' },
          grabbed: { type: 'number' },
          skipped: { type: 'number' },
          failed: { type: 'number' },
          truncated: { type: 'boolean', description: '滚动加载可能不完整时为 true' },
          files: { type: 'array', items: { type: 'string' } },
          subjects: { type: 'array', items: { type: 'string' } },
          failures: { type: 'array', items: { type: 'object' } },
          notes: { type: 'array', items: { type: 'string' }, description: '某个账号抓取失败时的原因' },
        },
        required: ['dest', 'indexPath', 'considered', 'grabbed', 'skipped', 'failed', 'truncated'],
      },
      render(_args, v) {
        const head =
          `已抓取 ${v.grabbed} 封到 ${v.dest}（跳过已存在 ${v.skipped}，失败 ${v.failed}）；` +
          `索引：${v.indexPath}`;
        const warn = v.truncated ? '\n⚠️ 候选列表可能不完整（滚动加载中断），建议重试或缩小 sinceHours。' : '';
        const subjects = v.subjects?.length ? `\n${v.subjects.map((s) => `- ${s}`).join('\n')}` : '';
        const failures = v.failures?.length
          ? `\n失败明细：${v.failures.map((f) => `${f.id}: ${f.error}`).join('；')}`
          : '';
        const notes = v.notes?.length ? `\n⚠️ ${v.notes.join('；')}` : '';
        return [{ type: 'text', text: head + warn + subjects + failures + notes }];
      },
    },
    timeoutMs: 300000,
    async execute(args, exec) {
      return grabMails({
        folder: args?.folder,
        sinceHours: args?.sinceHours,
        limit: args?.limit,
        dest: args?.dest,
        ids: args?.ids,
        backend: args?.backend,
        account: args?.account,
        signal: exec?.signal,
      });
    },
  };
}

/** 把一条索要渲染成便于模型/用户阅读的一行。 */
function watchLine(w) {
  const left = w.expiresInMinutes === null || w.expiresInMinutes === undefined ? '' : `，约 ${w.expiresInMinutes} 分钟后过期`;
  const mode = w.proactive ? '主动投递（需确认）' : '命中即投递';
  return `${w.id}｜${w.label}｜${w.description}｜目标：${w.sessionTitle || w.sessionId}｜${mode}｜状态：${w.status}｜已命中 ${w.matched} 次${left}`;
}

/** qqmail_watch：向插件索要邮件（挂入待办，命中后送到本对话）。 */
function buildWatchTool(watcher) {
  return {
    name: 'qqmail_watch',
    description:
      '向邮箱插件登记一条「邮件索要」：后台按过滤条件（发件人 / 主题关键词 / 邮件类型）盯新邮件，' +
      '命中后把摘要与归档正文送到本对话；对话不在运行时排队，下次打开再送。' +
      'proactive=true 表示「主动投递」：命中后只在「邮箱」控制台生成待确认项，用户点允许后才投递。' +
      '用 action=list 查看当前索要与待确认数量，remove/pause/resume 管理。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'remove', 'pause', 'resume'], description: '默认 list' },
        id: { type: 'string', description: 'remove / pause / resume 时的索要 id（形如 w-xxxxxxxx）' },
        label: { type: 'string', description: '给这条索要起个名字，例如「录取通知」' },
        senders: { type: 'array', items: { type: 'string' }, description: '发件人包含其中任意一个关键词（不区分大小写）' },
        subjects: { type: 'array', items: { type: 'string' }, description: '主题包含其中任意一个关键词（不区分大小写）' },
        types: {
          type: 'array',
          items: { type: 'string', enum: [...MAIL_TYPES.map((t) => t.id), 'any'] },
          description: '邮件类型：code 验证码/安全，admit 录取/招聘，bill 账单/发票，delivery 物流/快递，meeting 会议/日程，system 系统通知，news 订阅/资讯，promo 广告/营销，other 其他，any 不限',
        },
        folder: { type: 'string', enum: ['inbox', 'ads', 'any'], description: '只匹配收件箱（默认）或广告邮件，any 不限' },
        proactive: { type: 'boolean', description: 'true = 命中后先挂起等用户在控制台确认（主动投递）' },
        ttlHours: { type: 'number', description: '有效期小时数，默认 168（7 天），最长 2160' },
        all: { type: 'boolean', description: 'action=list 时列出所有对话的索要（默认只看本对话）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          watch: { type: 'object' },
          watches: { type: 'array', items: { type: 'object' } },
          pendingCount: { type: 'number' },
          queue: { type: 'number' },
        },
        required: ['ok', 'action', 'message'],
      },
      render(_args, v) {
        const lines = [v.message];
        for (const w of v.watches ?? []) lines.push(`- ${watchLine(w)}`);
        if (v.pendingCount) lines.push(`待确认投递：${v.pendingCount} 项（必须由用户在「邮箱」控制台点「允许」或「忽略」独立确认；模型不能代允许）`);
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    timeoutMs: 30000,
    async execute(args, exec) {
      const action = String(args?.action ?? 'list');
      const session = exec?.agent?.session;
      const sessionId = session?.id;
      if (action === 'add') {
        const watch = await watcher.createWatch({
          sessionId,
          sessionTitle: watcher.sessionTitleOf(session),
          label: args?.label,
          folder: args?.folder,
          senders: args?.senders,
          subjects: args?.subjects,
          types: args?.types,
          proactive: args?.proactive,
          ttlHours: args?.ttlHours,
        });
        return {
          ok: true,
          action,
          message: `已登记邮件索要 ${watch.id}：${watch.label}。后台每 ${watcher.state.settings.pollMinutes} 分钟检查一次；命中后会送到本对话。`,
          watch: { id: watch.id, label: watch.label, proactive: watch.proactive, expiresAt: watch.expiresAt },
        };
      }
      if (action === 'remove' || action === 'pause' || action === 'resume') {
        if (!args?.id) throw new Error(`qqmail_watch: action=${action} 需要 id`);
        if (action === 'remove') {
          const removed = await watcher.removeWatch(String(args.id), sessionId);
          return { ok: true, action, message: `已删除邮件索要 ${removed.id}（${removed.label}）。` };
        }
        const watch = await watcher.setWatchStatus(String(args.id), action === 'pause' ? 'paused' : 'active', sessionId);
        return { ok: true, action, message: `邮件索要 ${watch.id}（${watch.label}）已${action === 'pause' ? '暂停' : '恢复'}。` };
      }
      const listed = await watcher.listState({ sessionId, all: Boolean(args?.all) });
      return {
        ok: true,
        action: 'list',
        message: listed.watches.length
          ? `当前${args?.all ? '全部' : '本对话'}有 ${listed.watches.length} 条邮件索要：`
          : '当前没有邮件索要。可以让用户说「帮我盯一下 XX 邮件」，再用 action=add 登记。',
        watches: listed.watches,
        pendingCount: listed.pending.length,
        queue: listed.queue,
      };
    },
  };
}

/** qqmail_pending：查看/结算「主动投递」的待确认项。 */
function buildPendingTool(watcher) {
  return {
    name: 'qqmail_pending',
    description:
      '查看或忽略「主动投递」的待确认邮件。是否允许投递只能由用户在「邮箱」控制台点「允许」独立确认，' +
      '模型不能代用户允许，也不能把 allow 当作默认动作；你只能 list 提醒用户去控制台，或在不需要时 dismiss。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'dismiss'], description: '默认 list；allow 已移除（只能由用户在控制台确认）' },
        id: { type: 'string', description: 'dismiss 时的待确认 id（形如 p-xxxxxxxx）' },
        all: { type: 'boolean', description: 'list 时列出所有对话的待确认项' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          pending: { type: 'array', items: { type: 'object' } },
          result: { type: 'object' },
        },
        required: ['ok', 'action', 'message'],
      },
      render(_args, v) {
        const lines = [v.message];
        for (const p of v.pending ?? []) {
          lines.push(`- ${p.id}｜${p.typeLabel || '其他'}｜${p.subject || '(无主题)'}｜来自 ${p.sender || '未知'}｜${p.time || ''}｜目标：${p.sessionTitle || p.sessionId}`);
        }
        return [{ type: 'text', text: lines.join('\n') }];
      },
    },
    timeoutMs: 60000,
    async execute(args, exec) {
      const action = String(args?.action ?? 'list');
      const sessionId = exec?.agent?.session?.id;
      if (action === 'allow') {
        return {
          ok: false,
          action,
          message: '主动投递不能由模型代允许：请让用户在「邮箱」控制台点「允许」独立确认。',
        };
      }
      if (action === 'list') {
        const listed = await watcher.listState({ sessionId, all: Boolean(args?.all) });
        return {
          ok: true,
          action,
          message: listed.pending.length
            ? `有 ${listed.pending.length} 项待确认投递${args?.all ? '' : '（本对话）'}；请提醒用户在「邮箱」控制台点「允许」独立确认（模型不能代允许）。`
            : '当前没有待确认投递。',
          pending: listed.pending,
        };
      }
      if (!args?.id) throw new Error(`qqmail_pending: action=${action} 需要 id`);
      const result = await watcher.confirmPending(String(args.id), action, sessionId);
      return {
        ok: true,
        action,
        message: `已忽略待确认项 ${args.id}。`,
        result,
      };
    },
  };
}

/** qqmail_poll：立即检查一次新邮件（后台轮询之外的手动触发）。 */
function buildPollTool(watcher) {
  return {
    name: 'qqmail_poll',
    description:
      '立即检查一次 QQ 邮箱新邮件并处理索要。后台默认每几分钟自动检查，一般不需要手动调用；' +
      '刚登记索要、想马上确认有没有命中时可以用。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          message: { type: 'string' },
          result: { type: 'object' },
        },
        required: ['ok', 'message'],
      },
      render(_args, v) {
        return [{ type: 'text', text: v.message }];
      },
    },
    timeoutMs: 180000,
    async execute() {
      const result = await watcher.pollNow('manual');
      return {
        ok: Boolean(result.ok),
        message: result.ok
          ? `检查完成：拉取 ${result.fetched} 封、新邮件 ${result.fresh} 封、投递 ${result.delivered} 封、新增待确认 ${result.pending} 项（后端 ${result.backend}，用时 ${Math.round((result.elapsedMs || 0) / 1000)} 秒）。`
          : `检查失败：${result.error ?? result.skipped ?? '未知原因'}`,
        result,
      };
    },
  };
}

/** Host 路由（供「邮箱」控制台页面调用）。 */
function registerRoutes(ctx, watcher) {
  ctx.inject(['connection'], (connectionCtx) => {
    const fetcher = connectionCtx.connection?.fetch;
    if (!fetcher || typeof fetcher.register !== 'function') return;
    const base = '/api/qqmail';
    const routes = [
      {
        path: `${base}/state`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => jsonResponse(200, { ok: true, ...(await watcher.snapshot()) }),
      },
      {
        path: `${base}/settings`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readJson(request);
          const settings = await watcher.updateSettings(body ?? {});
          return jsonResponse(200, { ok: true, settings });
        },
      },
      {
        path: `${base}/poll`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async () => {
          const result = await watcher.pollNow('manual');
          return jsonResponse(result.ok ? 200 : 500, { ok: result.ok, result });
        },
      },
      {
        path: `${base}/confirm`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readJson(request);
          if (!body || typeof body.id !== 'string' || !body.id.trim()) return jsonResponse(400, { ok: false, error: 'bad-request' });
          if (!['allow', 'dismiss'].includes(String(body.decision ?? ''))) {
            return jsonResponse(400, { ok: false, error: 'bad-decision' });
          }
          try {
            const result = await watcher.confirmPending(String(body.id), String(body.decision));
            return jsonResponse(200, { ok: true, result });
          } catch (error) {
            return jsonResponse(400, { ok: false, error: String(error?.message ?? error) });
          }
        },
      },
      {
        path: `${base}/watch`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readJson(request);
          const op = String(body?.op ?? '');
          if (!body?.id) return jsonResponse(400, { ok: false, error: 'bad-request' });
          try {
            if (op === 'remove') await watcher.removeWatch(String(body.id));
            else if (op === 'pause') await watcher.setWatchStatus(String(body.id), 'paused');
            else if (op === 'resume') await watcher.setWatchStatus(String(body.id), 'active');
            else return jsonResponse(400, { ok: false, error: 'bad-op' });
            return jsonResponse(200, { ok: true });
          } catch (error) {
            return jsonResponse(400, { ok: false, error: String(error?.message ?? error) });
          }
        },
      },
      {
        path: `${base}/grab`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => {
          const body = await readJson(request);
          if (!body || typeof body.id !== 'string' || !body.id.trim()) return jsonResponse(400, { ok: false, error: 'bad-request' });
          try {
            return jsonResponse(200, await watcher.grabMail({ id: String(body.id), folder: body.folder }));
          } catch (error) {
            return jsonResponse(500, { ok: false, error: String(error?.message ?? error) });
          }
        },
      },
    ];
    for (const route of routes) {
      connectionCtx.effect(() => fetcher.register(route), `qqmail: ${route.path}`);
    }
  });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return undefined;
  }
}

function jsonResponse(status, value) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * @param {import('@cordisjs/core').Context} ctx
 */
export function apply(ctx) {
  const watcher = createWatcher(ctx, { listMails, grabMails });
  ctx.tools.register(buildListTool());
  ctx.tools.register(buildGrabTool());
  ctx.tools.register(buildWatchTool(watcher));
  ctx.tools.register(buildPendingTool(watcher));
  ctx.tools.register(buildPollTool(watcher));
  registerRoutes(ctx, watcher);

  // 后台轮询要把结果送到会话，依赖 agents；sessionTitle 可选。
  try {
    ctx.inject(['systemPrompt'], (systemCtx) => {
      systemCtx.effect(
        () =>
          systemCtx.systemPrompt.section({
            name: 'qqmail:mail-requests',
            order: 880,
            text: [
              '## 邮箱（QQ 邮箱插件）',
              '- 插件接了两个邮箱：QQ 邮箱（guohaoming-2011@qq.com，走 IMAP）和花瓣邮箱（hao311@petalmail.com，只能走浏览器登录态）。qqmail_list / qqmail_grab 默认两个都查；只想看一个时传 account="qq" 或 account="petal"（花瓣邮箱的 mailid 形如 petal:123）。',
              '- 用户让你「盯/等/收到某类邮件」时，用 qqmail_watch action=add 登记（发件人/主题关键词/类型），不要只靠一轮 qqmail_list。命中的邮件会作为宿主事件送进本对话。',
              '- 主动投递（proactive=true）先在「邮箱」控制台挂起，只有用户本人在「邮箱」控制台点「允许」才会投递；模型不能代用户允许（qqmail_pending 不再提供 allow）。',
              '- 用户要看最近邮件用 qqmail_list；要看正文用 qqmail_grab。控制台页面在左侧导航「邮箱」，两栏分别看已收到和等待中的索要。',
            ].join('\n'),
          }),
        'qqmail: mail request guidance',
      );
    });
  } catch {
    /* 没有 systemPrompt 服务时忽略 */
  }

  // agent/created 时把离线排队的投递送出去。
  try {
    ctx.on('agent/created', (payload) => {
      try {
        const agent = payload?.agent;
        if (agent) watcher.flushQueue(agent.session.id);
      } catch {
        /* 忽略 */
      }
    });
  } catch {
    /* 忽略 */
  }
}

export const name = 'qqmail';
export const inject = ['tools', 'agents'];
