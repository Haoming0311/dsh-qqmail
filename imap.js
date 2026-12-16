/**
 * dsh-qqmail 的 IMAP 后端 —— 不依赖浏览器/Edge，直连 imap.qq.com。
 *
 * 与浏览器后端的差异：
 *   - 用 BODY.PEEK[] 取原始邮件（source），**不会把邮件标为已读**（浏览器后端会）
 *   - 时间、发件人、已读状态来自 IMAP envelope/flags，不依赖页面滚动，所以没有"列表可能不完整"
 *   - mailid 形如 `uid:12345`（浏览器后端的 mailid 是 QQ 网页内部 id，两者不通用）
 *
 * 凭据：~/.dsh/qqmail-imap.json（或 DSH_QQMAIL_IMAP_USER / DSH_QQMAIL_IMAP_PASS 环境变量）
 *   { "user": "123456789@qq.com", "pass": "授权码", "host": "imap.qq.com", "port": 993,
 *     "adsFolder": "广告邮件" }
 * pass 必须是 QQ 邮箱生成的**授权码**，不是登录密码。
 *
 * 依赖 imapflow / mailparser；没装或没配置时本模块给出可执行的指引，不影响浏览器后端。
 */

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openArchive, pad2, ymd } from './archive.js';

export const IMAP_ID_PREFIX = 'uid:';
const MODULE_DIR = fileURLToPath(new URL('.', import.meta.url));

const FOLDER_LABEL = { inbox: '收件箱', ads: '广告邮件' };
const ADS_NAME_HINTS = ['广告邮件', '广告', 'ads', 'advertising'];
const ADS_FOLDER_ENV = 'DSH_QQMAIL_IMAP_ADS_FOLDER';
const CONFIG_HINT =
  `未配置 IMAP：先在 QQ 邮箱「设置 → 账号 → POP3/IMAP/SMTP 服务」开启 IMAP 并生成授权码，` +
  `然后写入 ${join(homedir(), '.dsh', 'qqmail-imap.json')}：` +
  `{"user":"你的QQ邮箱","pass":"授权码"}（也可用环境变量 DSH_QQMAIL_IMAP_USER / DSH_QQMAIL_IMAP_PASS）`;

export function imapConfigPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(home, 'qqmail-imap.json');
}

/** 读配置；没配置返回 null。 */
export async function loadImapConfig() {
  let file = {};
  try {
    file = JSON.parse(await readFile(imapConfigPath(), 'utf8'));
  } catch {
    file = {};
  }
  const user = String(process.env.DSH_QQMAIL_IMAP_USER || file.user || '').trim();
  const pass = String(process.env.DSH_QQMAIL_IMAP_PASS || file.pass || '').trim();
  if (!user || !pass) return null;
  return {
    host: String(process.env.DSH_QQMAIL_IMAP_HOST || file.host || 'imap.qq.com').trim(),
    port: Number(process.env.DSH_QQMAIL_IMAP_PORT || file.port || 993),
    secure: file.secure !== false,
    user,
    pass,
    adsFolder: String(process.env[ADS_FOLDER_ENV] || file.adsFolder || '').trim() || null,
  };
}

export async function imapAvailable() {
  return (await loadImapConfig()) !== null;
}

async function loadDeps() {
  let imapflow;
  let mailparser;
  try {
    imapflow = await import('imapflow');
  } catch {
    throw new Error(`qqmail: 缺少依赖 imapflow。请在插件目录 ${MODULE_DIR} 执行：npm install imapflow mailparser`);
  }
  try {
    mailparser = await import('mailparser');
  } catch {
    throw new Error(`qqmail: 缺少依赖 mailparser。请在插件目录 ${MODULE_DIR} 执行：npm install imapflow mailparser`);
  }
  return { ImapFlow: imapflow.ImapFlow ?? imapflow.default?.ImapFlow, simpleParser: mailparser.simpleParser };
}

function friendly(error) {
  const msg = String(error?.message ?? error);
  const code = String(error?.responseText ?? error?.code ?? '');
  const all = `${msg} ${code}`;
  if (/LOGIN|AUTH|credential|invalid user or password/i.test(all)) {
    return 'qqmail: IMAP 登录失败——pass 必须是 QQ 邮箱生成的授权码（不是登录密码），且 IMAP 服务已开启';
  }
  if (/ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i.test(all)) {
    return `qqmail: 连不上 IMAP 服务器（${msg}），检查网络或 host/port 配置`;
  }
  return `qqmail: IMAP 操作失败：${msg}`;
}

async function withClient(config, fn) {
  const { ImapFlow } = await loadDeps();
  const client = new ImapFlow({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    greetingTimeout: 15000,
    socketTimeout: 60000,
  });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(friendly(error));
  }
  try {
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        /* 已经断了 */
      }
    }
  }
}

async function resolveMailbox(client, folder, config) {
  if (folder === 'inbox') return 'INBOX';
  if (config.adsFolder) return config.adsFolder;
  const boxes = (await client.list()).filter((b) => !b.specialUse || b.specialUse !== '\\Junk');
  const hit = boxes.find((b) => ADS_NAME_HINTS.some((h) => `${b.name} ${b.path}`.toLowerCase().includes(h.toLowerCase())));
  if (!hit) {
    const names = boxes.map((b) => b.path).slice(0, 20).join('、');
    throw new Error(
      `qqmail: IMAP 里没有「广告邮件」这个文件夹（QQ 没把它暴露成 IMAP 邮箱）。` +
        `现有文件夹：${names || '(空)'}。要看广告邮件请用 backend:"browser"（走 Edge）；` +
        `若你的账号确实有自定义文件夹，可用 adsFolder 指定（配置项或 ${ADS_FOLDER_ENV}）`,
    );
  }
  return hit.path;
}

function timeLabel(date) {
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}/${date.getDate()}`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

function senderOf(envelope) {
  const from = Array.isArray(envelope?.from) ? envelope.from[0] : null;
  if (!from) return '';
  return String(from.name || from.address || '').trim();
}

function dateOf(msg) {
  const d = msg.envelope?.date ?? msg.internalDate;
  const date = d ? new Date(d) : new Date();
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

/**
 * 列出最近邮件（IMAP）。
 * @param {{ folder?: 'inbox'|'ads', sinceHours?: number, limit?: number, signal?: AbortSignal }} opts
 */
export async function imapList({ folder = 'inbox', sinceHours = 24, limit = 30, signal } = {}) {
  const config = await loadImapConfig();
  if (!config) throw new Error(CONFIG_HINT);
  const f = folder === 'ads' ? 'ads' : 'inbox';
  return withClient(config, async (client) => {
    const mailbox = await resolveMailbox(client, f, config);
    const lock = await client.getMailboxLock(mailbox);
    try {
      const since = new Date(Date.now() - sinceHours * 3600000);
      const uids = [(await client.search({ since }, { uid: true })) ?? []].flat();
      if (!uids.length) {
        return { folder: f, folderLabel: FOLDER_LABEL[f], sinceHours, count: 0, truncated: false, rows: [] };
      }
      const asc = [...uids].sort((a, b) => a - b);
      const rows = [];
      for await (const msg of client.fetch(asc, { envelope: true, flags: true, uid: true, internalDate: true }, { uid: true })) {
        if (signal?.aborted) throw new Error('qqmail: 已取消');
        const date = dateOf(msg);
        if (date.getTime() < since.getTime()) continue;
        rows.push({
          id: `${IMAP_ID_PREFIX}${msg.uid}`,
          time: timeLabel(date),
          sender: senderOf(msg.envelope),
          subj: String(msg.envelope?.subject ?? '').trim(),
          unread: !msg.flags?.has('\\Seen'),
          ms: date.getTime(),
        });
      }
      rows.sort((a, b) => b.ms - a.ms);
      const out = rows.slice(0, limit);
      return { folder: f, folderLabel: FOLDER_LABEL[f], sinceHours, count: out.length, truncated: false, rows: out };
    } finally {
      lock.release();
    }
  });
}

function htmlOf(parsed) {
  if (parsed?.html) return String(parsed.html);
  const text = String(parsed?.text ?? '').trim();
  if (!text) return '<p style="color:#888">(无正文)</p>';
  return `<pre style="white-space:pre-wrap;font-family:inherit">${text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')}</pre>`;
}

function addrList(list) {
  return (Array.isArray(list) ? list : []).map((a) => a.address || a.name || '').filter(Boolean).join(', ');
}

/**
 * 抓取邮件正文落盘（IMAP，BODY.PEEK[] 不改已读状态）。
 * @param {{ folder?: 'inbox'|'ads', sinceHours?: number, limit?: number, dest?: string, ids?: string[], signal?: AbortSignal }} opts
 */
export async function imapGrab({ folder = 'inbox', sinceHours = 24, limit = 60, dest, ids, signal } = {}) {
  const config = await loadImapConfig();
  if (!config) throw new Error(CONFIG_HINT);
  const { simpleParser } = await loadDeps();
  const f = folder === 'ads' ? 'ads' : 'inbox';
  const useIds = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];

  return withClient(config, async (client) => {
    const mailbox = await resolveMailbox(client, f, config);
    const lock = await client.getMailboxLock(mailbox);
    try {
      const since = new Date(Date.now() - sinceHours * 3600000);
      let uids;
      if (useIds.length) {
        uids = [];
        for (const id of useIds) {
          const m = /^uid:(\d+)$/.exec(id);
          if (!m) throw new Error(`qqmail: mailid "${id}" 不是 IMAP 格式（应为 uid:<数字>）；浏览器后端的 mailid 与 IMAP 不通用`);
          uids.push(Number(m[1]));
        }
      } else {
        const found = [(await client.search({ since }, { uid: true })) ?? []].flat();
        uids = [...found].sort((a, b) => b - a).slice(0, limit);
      }
      if (!uids.length) {
        return { dest: '', indexPath: '', considered: 0, grabbed: 0, skipped: 0, failed: 0, truncated: false, files: [], subjects: [], failures: [] };
      }

      const outDir = dest && String(dest).trim() ? String(dest).trim() : join(archiveRoot(), ymd(new Date()));
      const archive = await openArchive(outDir);

      const grabbed = [];
      const skipped = [];
      const failed = [];
      for (const uid of uids) {
        if (signal?.aborted) throw new Error('qqmail: 已取消');
        const id = `${IMAP_ID_PREFIX}${uid}`;
        if (archive.done(id)) {
          skipped.push(id);
          continue;
        }
        try {
          const msg = await client.fetchOne(uid, { source: true, envelope: true, flags: true }, { uid: true });
          if (!msg?.source) throw new Error('取不到原始邮件（uid 可能已被移动或删除）');
          const parsed = await simpleParser(msg.source);
          const date = parsed.date ? new Date(parsed.date) : dateOf(msg);
          const sender = String(parsed.from?.value?.[0]?.name || parsed.from?.value?.[0]?.address || senderOf(msg.envelope) || 'unknown').trim();
          const subj = String(parsed.subject || msg.envelope?.subject || '').trim() || '(无主题)';
          const wasUnread = !msg.flags?.has('\\Seen');
          const meta = [
            `mailid: ${id}`,
            `folder: ${FOLDER_LABEL[f]}`,
            `date: ${date.toLocaleString('zh-CN', { hour12: false })}`,
            `subject: ${subj}`,
            `from: ${sender} <${parsed.from?.value?.[0]?.address ?? ''}>`,
            `to: ${addrList(parsed.to?.value)}`,
            ...(Array.isArray(parsed.attachments) && parsed.attachments.length
              ? [`attachments: ${parsed.attachments.map((a) => a.filename || '(未命名)').join(', ')}`]
              : []),
          ].join('\n');

          const saved = await archive.save({
            id,
            date,
            sender,
            subj,
            folderLabel: FOLDER_LABEL[f],
            wasUnread,
            meta,
            bodyHtml: htmlOf(parsed),
            raw: {
              uid,
              envelope: msg.envelope ?? null,
              flags: [...(msg.flags ?? [])],
              headers: parsed.headers ? Object.fromEntries(parsed.headers) : null,
              text: parsed.text ?? null,
              attachments: (parsed.attachments ?? []).map((a) => ({ filename: a.filename, size: a.size, contentType: a.contentType })),
            },
          });
          if (saved.skipped) skipped.push(id);
          else grabbed.push({ id, file: saved.file, subject: subj });
        } catch (error) {
          failed.push({ id, error: String(error?.message ?? error) });
        }
      }

      return {
        dest: outDir,
        indexPath: archive.indexPath,
        considered: uids.length,
        grabbed: grabbed.length,
        skipped: skipped.length,
        failed: failed.length,
        truncated: false,
        files: grabbed.map((g) => g.file).slice(0, 20),
        subjects: grabbed.map((g) => g.subject).slice(0, 20),
        failures: failed.slice(0, 5),
      };
    } finally {
      lock.release();
    }
  });
}

function archiveRoot() {
  return process.env.DSH_QQMAIL_DIR && process.env.DSH_QQMAIL_DIR.trim()
    ? process.env.DSH_QQMAIL_DIR.trim()
    : join(
        process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : join(homedir(), '.dsh'),
        'qqmail-archive',
      );
}
