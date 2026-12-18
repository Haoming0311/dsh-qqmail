/**
 * dsh-qqmail 的花瓣邮箱（Petal Mail，@petalmail.com）后端。
 *
 * 花瓣邮箱**不支持 IMAP/POP3/SMTP**，只能借浏览器登录态（kimi-webbridge + Chrome/Edge）走它自己的
 * 网页接口：
 *   POST <mailserver>/v1/mail/queryMailList      {mailBoxType,timeStamp,flags,sortOrder,size}
 *   POST <mailserver>/v1/mail/queryMessageDetail {mailBox,uid}
 * 请求需要 cookie（credentials: 'include'）和 sessionStorage 里的 CSRF-TOKEN。
 *
 * mailid 形如 `petal:<uid>`，与 QQ 邮箱的 `uid:<n>` / 网页 mailid 不通用。
 * 读详情不会调用"标记已读"接口，所以不会改已读状态；但附件图片（cid: 引用）不落盘。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { openArchive, pad2, ymd, resolveArchiveDir } from './archive.js';
import { bridgeCall, bridgeEval, sleep } from './bridge.js';
import {
  PETAL_API_DEFAULT_ORIGIN,
  PETAL_API_HOST_RE,
  PETAL_PAGE_HOSTS,
  isPetalApiUrl,
  isPetalPageHost,
  isPetalPageUrl,
} from './origins.js';

const PETAL_ORIGIN = 'https://www.petalmail.com/';
const FOLDER_LABEL = { inbox: '收件箱（花瓣邮箱）', ads: '广告邮件' };

/**
 * 定位（或新开）花瓣邮箱标签页并附着。
 * @returns {Promise<{tab: {tabId: number, url: string}, opened: boolean}>} opened=true 表示这次是我们新开的，用完要关。
 */
async function ensurePetalTab(signal) {
  const tabs = await bridgeCall('list_browser_tabs', {}, signal);
  // 只附着 HTTPS 且 hostname 精确属于花瓣邮箱白名单的标签页。
  const hit = (tabs.tabs ?? []).find((t) => isPetalPageUrl(t.url));
  if (hit) {
    await bridgeCall('attach_tab', { tabId: hit.tabId }, signal);
    return { tab: hit, opened: false };
  }
  const nav = await bridgeCall('navigate', { url: PETAL_ORIGIN, newTab: true, group_title: '花瓣邮箱' }, signal);
  return { tab: { tabId: nav.tabId, url: nav.url }, opened: true };
}

/** 只在确认当前标签页 hostname 属于花瓣邮箱白名单后，才在页面里执行脚本。 */
async function evaluatePetal(code, signal) {
  const host = String((await bridgeEval('location.hostname', signal)) ?? '').toLowerCase();
  if (!isPetalPageHost(host)) {
    throw new Error(`qqmail: 当前标签页域名 ${host || '未知'} 不是花瓣邮箱页面（只允许 ${PETAL_PAGE_HOSTS.join(' / ')}），已拒绝执行页面脚本`);
  }
  return bridgeEval(code, signal);
}

/**
 * 等页面进入登录后的邮箱界面，并确认 CSRF-TOKEN / mailAddr 可用。
 * 返回的 release() 会在本次调用是我们新开标签页时把它关掉（不留常驻页面）。
 * @returns {Promise<{addr: string, href: string, release: () => Promise<void>}>}
 */
async function ensurePetalReady(signal) {
  const { opened } = await ensurePetalTab(signal);
  const release = async () => {
    if (!opened) return;
    try {
      await bridgeCall('close_tab', {}, signal);
    } catch {
      /* 关不掉就算了，不影响读信结果 */
    }
  };
  try {
    return { ...(await waitPetalReady(signal)), release };
  } catch (error) {
    await release();
    throw error;
  }
}

async function waitPetalReady(signal) {
  const deadline = Date.now() + 30000;
  let lastHref = '';
  let lastError = '';
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('qqmail: 已取消');
    let info = null;
    try {
      info = await evaluatePetal(
        "(() => ({ href: location.href, login: !!document.querySelector('input[type=password]'), " +
          "addr: sessionStorage.getItem('mailAddr') || '', tok: !!sessionStorage.getItem('CSRF-TOKEN') }))()",
        signal,
      );
    } catch (error) {
      lastError = String(error?.message ?? error);
      /* 页面还在跳转 */
    }
    if (info && typeof info === 'object') {
      if (typeof info.href === 'string') lastHref = info.href;
      if (info.login) {
        throw new Error(
          'qqmail: 花瓣邮箱页面停在登录页——请在这个浏览器窗口登录 hao311@petalmail.com（一次即可），然后重试',
        );
      }
      if (info.tok && info.addr) return { addr: String(info.addr), href: String(info.href || '') };
    }
    await sleep(800, signal);
  }
  throw new Error(
    `qqmail: 花瓣邮箱页面未就绪（${lastHref || '无页面'}${lastError ? `；${lastError}` : ''}）。请用装了 kimi-webbridge 扩展的浏览器打开并登录 www.petalmail.com 后重试`,
  );
}

/**
 * 在页面里调用花瓣邮箱接口（自动带上 cookie 与 csrf-token），返回解析后的 JSON。
 * @param {string} path 例如 v1/mail/queryMailList
 */
async function petalApi(path, payload, signal) {
  const code = `(async () => {
    const allowedPages = ${JSON.stringify(PETAL_PAGE_HOSTS)};
    if (!allowedPages.includes(String(location.hostname || '').toLowerCase())) {
      return JSON.stringify({ error: 'blocked-page-host', host: location.hostname });
    }
    const apiHostRe = /${PETAL_API_HOST_RE.source}/i;
    const pick = (u) => {
      try {
        const x = new URL(u);
        return x.protocol === 'https:' && apiHostRe.test(x.hostname.toLowerCase()) && x.pathname.includes('/v1/mail/') && x.search.includes('clientid=') ? x : null;
      } catch { return null; }
    };
    const sample = performance.getEntriesByType('resource').map((e) => e.name).map(pick).find(Boolean);
    const base = sample ? sample.origin + '/' : ${JSON.stringify(PETAL_API_DEFAULT_ORIGIN)};
    const qs = sample ? (new URL(sample)).search.replace(/^\\?/, '') : 'version=200300';
    const tok = sessionStorage.getItem('CSRF-TOKEN') || '';
    const res = await fetch(base + ${JSON.stringify(path)} + '?' + qs, {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json', 'csrf-token': tok },
      body: ${JSON.stringify(JSON.stringify(payload))},
    });
    return JSON.stringify({ status: res.status, body: await res.text(), base, finalUrl: res.url || '' });
  })()`;
  const raw = await evaluatePetal(code, signal);
  let env;
  try {
    env = JSON.parse(String(raw));
  } catch {
    throw new Error(`qqmail: 花瓣邮箱接口返回异常（${String(raw).slice(0, 120)}）`);
  }
  if (env?.error === 'blocked-page-host') {
    throw new Error(`qqmail: 花瓣邮箱页面域名 ${env.host || '未知'} 不在允许列表（${PETAL_PAGE_HOSTS.join(' / ')}），已拒绝请求接口`);
  }
  if (!isPetalApiUrl(env?.base) || (env.finalUrl && !isPetalApiUrl(env.finalUrl))) {
    throw new Error(`qqmail: 花瓣邮箱接口地址不在允许的 HTTPS 域名内（${String(env?.base || '')} → ${String(env?.finalUrl || '')}），已拒绝读取响应`);
  }
  if (!env || env.status !== 200) {
    throw new Error(`qqmail: 花瓣邮箱接口 HTTP ${env?.status ?? '?'}（${String(env?.body ?? '').slice(0, 160)}）`);
  }
  let parsed;
  try {
    parsed = JSON.parse(env.body);
  } catch {
    throw new Error(`qqmail: 花瓣邮箱接口返回了非 JSON（${String(env.body).slice(0, 120)}）`);
  }
  if (String(parsed?.retCode) !== '20000000') {
    throw new Error(`qqmail: 花瓣邮箱接口失败（retCode=${parsed?.retCode ?? '?'}，${parsed?.msg ?? ''}）`);
  }
  return parsed.data;
}

async function fetchInbox(size, signal) {
  const data = await petalApi(
    'v1/mail/queryMailList',
    { mailBoxType: 'INBOX', timeStamp: 0, flags: [], sortOrder: 'DESC', size },
    signal,
  );
  return Array.isArray(data) ? data : [];
}

function timeLabel(date) {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}/${date.getDate()}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function mapRow(item) {
  const date = new Date(Number(item?.date) || Date.now());
  const from = Array.isArray(item?.user) ? item.user[0] : null;
  return {
    id: `petal:${item?.uid}`,
    time: timeLabel(date),
    sender: String(from?.nickname || from?.mailAddress || '').trim(),
    subj: String(item?.subject ?? '').trim() || '(无主题)',
    unread: item?.seen === false,
    ms: date.getTime(),
    account: 'petal',
  };
}

/** 借花瓣邮箱页面跑一段逻辑，结束后把「本次新开的标签页」关掉（不留常驻页面）。 */
async function withPetal(signal, fn) {
  const ready = await ensurePetalReady(signal);
  try {
    return await fn(ready);
  } finally {
    await ready.release();
  }
}

/**
 * 列出花瓣邮箱收件箱最近邮件。
 * @param {{ folder?: 'inbox'|'ads', sinceHours?: number, limit?: number, signal?: AbortSignal }} opts
 */
export async function petalList({ folder = 'inbox', sinceHours = 24, limit = 30, signal } = {}) {
  const f = folder === 'ads' ? 'ads' : 'inbox';
  if (f === 'ads') {
    return {
      folder: 'ads',
      folderLabel: FOLDER_LABEL.ads,
      sinceHours,
      count: 0,
      truncated: false,
      account: 'petal',
      rows: [],
      note: '花瓣邮箱没有单独的「广告邮件」文件夹',
    };
  }
  return withPetal(signal, async ({ addr }) => {
    // 花瓣邮箱接口限制单页最多 50 封。
    const size = Math.min(50, Math.max(30, limit * 2));
    const items = await fetchInbox(size, signal);
    const since = Date.now() - sinceHours * 3600000;
    const rows = items
      .map(mapRow)
      .filter((r) => r.ms >= since)
      .sort((a, b) => b.ms - a.ms)
      .slice(0, limit);
    return {
      folder: 'inbox',
      folderLabel: FOLDER_LABEL.inbox,
      sinceHours,
      count: rows.length,
      truncated: items.length >= size,
      account: 'petal',
      accountLabel: `花瓣邮箱 ${addr}`,
      rows,
    };
  });
}

function senderOf(detail, fallback) {
  const from = Array.isArray(detail?.mailFrom) ? detail.mailFrom[0] : null;
  return String(from?.nickname || from?.mailAddress || fallback || '').trim() || 'unknown';
}

function addrList(list) {
  return (Array.isArray(list) ? list : [])
    .map((a) => a.mailAddress || a.nickname || '')
    .filter(Boolean)
    .join(', ');
}

/**
 * 抓取花瓣邮箱邮件正文落盘（不改已读状态）。
 * @param {{ folder?: 'inbox'|'ads', sinceHours?: number, limit?: number, dest?: string,
 *           ids?: string[], signal?: AbortSignal }} opts
 */
export async function petalGrab({ folder = 'inbox', sinceHours = 24, limit = 60, dest, ids, signal } = {}) {
  const f = folder === 'ads' ? 'ads' : 'inbox';
  const empty = {
    dest: '',
    indexPath: '',
    considered: 0,
    grabbed: 0,
    skipped: 0,
    failed: 0,
    truncated: false,
    files: [],
    subjects: [],
    failures: [],
  };
  if (f === 'ads') return { ...empty, note: '花瓣邮箱没有单独的「广告邮件」文件夹' };

  return withPetal(signal, async ({ addr }) => {
    const useIds = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
    const items = await fetchInbox(50, signal);
    const byId = new Map(items.map((it) => [`petal:${it.uid}`, it]));

    let targets;
    if (useIds.length) {
      targets = useIds.map((id) => {
        const m = /^petal:(\d+)$/.exec(id);
        if (!m) throw new Error(`qqmail: mailid "${id}" 不是花瓣邮箱的格式（应为 petal:<数字>）`);
        return { id, uid: Number(m[1]) };
      });
    } else {
      const since = Date.now() - sinceHours * 3600000;
      targets = items
        .filter((it) => Number(it.date) >= since)
        .sort((a, b) => Number(b.date) - Number(a.date))
        .slice(0, limit)
        .map((it) => ({ id: `petal:${it.uid}`, uid: it.uid }));
    }
    if (!targets.length) return empty;

    const outDir = await resolveArchiveDir(dest, archiveRoot());
    const archive = await openArchive(outDir);
    const grabbed = [];
    const skipped = [];
    const failed = [];

    for (const t of targets) {
      if (signal?.aborted) throw new Error('qqmail: 已取消');
      const prior = archive.done(t.id);
      if (prior) {
        skipped.push({ id: t.id, file: prior });
        continue;
      }
      try {
        const detail = await petalApi('v1/mail/queryMessageDetail', { mailBox: 'INBOX', uid: t.uid }, signal);
        const row = byId.get(t.id);
        const date = new Date(Number(detail?.sentDate) || Number(row?.date) || Date.now());
        const sender = senderOf(detail, row?.user?.[0]?.nickname);
        const subj = String(detail?.subject || row?.subject || '').trim() || '(无主题)';
        const meta = [
          `mailid: ${t.id}`,
          `account: 花瓣邮箱 ${addr}`,
          `folder: ${FOLDER_LABEL.inbox}`,
          `date: ${date.toLocaleString('zh-CN', { hour12: false })}`,
          `subject: ${subj}`,
          `from: ${sender} <${detail?.mailFrom?.[0]?.mailAddress ?? ''}>`,
          `to: ${addrList(detail?.mailTo)}`,
        ].join('\n');
        const saved = await archive.save({
          id: t.id,
          date,
          sender,
          subj,
          folderLabel: FOLDER_LABEL.inbox,
          wasUnread: row ? row.seen === false : false,
          meta,
          bodyHtml: String(detail?.content ?? ''),
          raw: detail,
        });
        if (saved.skipped) skipped.push({ id: t.id, file: saved.file });
        else grabbed.push({ id: t.id, file: saved.file, subject: subj });
      } catch (error) {
        failed.push({ id: t.id, error: String(error?.message ?? error) });
      }
    }

    return {
      dest: outDir,
      indexPath: archive.indexPath,
      considered: targets.length,
      grabbed: grabbed.length,
      skipped: skipped.length,
      failed: failed.length,
      truncated: false,
      files: grabbed.map((g) => g.file).slice(0, 20),
      subjects: grabbed.map((g) => g.subject).slice(0, 20),
      failures: failed.slice(0, 5),
    };
  });
}

function archiveRoot() {
  return (
    process.env.DSH_QQMAIL_DIR && process.env.DSH_QQMAIL_DIR.trim()
      ? process.env.DSH_QQMAIL_DIR.trim()
      : join(
          process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh'),
          'qqmail-archive',
        )
  );
}

function archiveDir(day) {
  return join(archiveRoot(), day);
}
