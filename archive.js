/**
 * dsh-qqmail 归档写入层 —— 浏览器后端（index.js）与 IMAP 后端（imap.js）共用。
 *
 * 目录结构：
 *   <outDir>/<序号>_<日期时间>_<发件人>__<标题>.html   可直接双击打开，头部带元信息
 *   <outDir>/raw/<同名>.json                          原始数据（后端相关）
 *   <outDir>/index.md                                 追加式索引表
 *   <outDir>/manifest.json                            mailid → 文件名，去重依据
 */

import { mkdir, readFile, readdir, writeFile, appendFile } from 'node:fs/promises';
import { join } from 'node:path';

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitize(s) {
  let out = String(s ?? '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  if (out.length > 70) out = out.slice(0, 70);
  return out;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function ymd(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function ymdhm(d) {
  return `${ymd(d)}_${pad2(d.getHours())}${pad2(d.getMinutes())}`;
}

/**
 * 打开（必要时初始化）一个存档目录，返回写入器。
 * @param {string} outDir 绝对路径
 */
export async function openArchive(outDir) {
  await mkdir(join(outDir, 'raw'), { recursive: true });

  const manifestPath = join(outDir, 'manifest.json');
  let manifest = {};
  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch {
    manifest = {};
  }

  const existing = await readdir(outDir).catch(() => []);
  let nextN = 1;
  for (const fname of existing) {
    const m = /^([0-9]+)_/.exec(fname);
    if (m) nextN = Math.max(nextN, parseInt(m[1], 10) + 1);
  }

  const indexPath = join(outDir, 'index.md');
  if (!existing.includes('index.md')) {
    const day = ymd(new Date());
    await writeFile(
      indexPath,
      `# QQ邮箱抓取索引（${day}）\n\n由 dsh-qqmail 插件生成；raw/ 为后端返回的原始数据，manifest.json 记录 mailid 去重。\n\n| # | 时间 | 文件夹 | 抓取前 | 发件人 | 标题 | 文件 |\n|---|---|---|---|---|---|---|\n`,
      'utf8',
    );
  }

  return {
    outDir,
    manifestPath,
    indexPath,
    manifest,
    /** 已抓过则返回文件名，否则 undefined。 */
    done(id) {
      return manifest[id];
    },
    /**
     * 写一封邮件。已抓过（manifest 命中）则跳过，返回 { skipped: true, file }。
     * @param {{ id: string, date: Date, sender: string, subj: string, folderLabel: string,
     *           wasUnread: boolean, meta: string, bodyHtml: string, raw: unknown }} mail
     */
    async save(mail) {
      const prior = manifest[mail.id];
      if (prior) return { skipped: true, file: prior };

      const seq = nextN++;
      const base = `${pad2(seq)}_${ymdhm(mail.date)}_${sanitize(`${mail.sender}__${mail.subj}`)}`;
      const html =
        '<!DOCTYPE html><html><head><meta charset="utf-8"><title>' +
        escapeHtml(mail.subj) +
        '</title></head><body style="font-family:system-ui,sans-serif;max-width:800px;margin:16px auto;padding:0 12px">' +
        '<h1 style="font-size:18px">' +
        escapeHtml(mail.subj) +
        '</h1><p style="color:#555;font-size:13px;white-space:pre-wrap">' +
        escapeHtml(mail.meta) +
        '</p><hr>' +
        String(mail.bodyHtml ?? '') +
        '</body></html>';

      await writeFile(join(outDir, `${base}.html`), html, 'utf8');
      await writeFile(join(outDir, 'raw', `${base}.json`), JSON.stringify(mail.raw, null, 2), 'utf8');

      manifest[mail.id] = `${base}.html`;
      await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

      const line =
        `| ${pad2(seq)} | ${mail.date.toLocaleString('sv-SE', { hour12: false })} | ${mail.folderLabel} | ` +
        `${mail.wasUnread ? '未读' : '已读'} | ${mail.sender} | ${String(mail.subj).replace(/\|/g, '/')} | ` +
        `[${base}.html](${encodeURIComponent(`${base}.html`)}) |`;
      await appendFile(indexPath, `${line}\n`, 'utf8');

      return { skipped: false, file: `${base}.html`, seq };
    },
  };
}
