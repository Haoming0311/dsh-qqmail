/**
 * dsh-qqmail 归档写入层 —— 浏览器后端（index.js）与 IMAP 后端（imap.js）共用。
 *
 * 目录结构：
 *   <outDir>/<序号>_<日期时间>_<发件人>__<标题>.html   可直接双击打开，头部带元信息
 *   <outDir>/raw/<同名>.json                          原始数据（后端相关）
 *   <outDir>/index.md                                 追加式索引表
 *   <outDir>/manifest.json                            mailid → 文件名，去重依据
 */

import { mkdir, readFile, readdir, writeFile, appendFile, realpath } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';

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

function isInsideRoot(root, target) {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 把一次抓取的 dest 约束到邮件归档根目录内（默认当天日期子目录）。
 * dest 可以是相对子目录，或指向归档根目录内部的绝对路径；拒绝 `..`、根目录外路径与符号链接逃逸。
 * 返回校验后的真实绝对路径，调用方只能把 .html / raw / manifest / index 写到这个目录。
 * @param {string|undefined|null} dest
 * @param {string} root 归档根目录（默认 ~/.dsh/qqmail-archive，可由 DSH_QQMAIL_DIR 配置）
 */
export async function resolveArchiveDir(dest, root) {
  const rootPath = resolve(String(root));
  await mkdir(rootPath, { recursive: true });
  const realRoot = await realpath(rootPath);
  const raw = dest === undefined || dest === null ? '' : String(dest).trim();
  const candidate = !raw
    ? resolve(rootPath, ymd(new Date()))
    : isAbsolute(raw)
      ? resolve(raw)
      : resolve(rootPath, raw);
  if (raw) {
    if (raw.split(/[\\/]+/).some((seg) => seg === '..')) {
      throw new Error('qqmail: dest 只能指向归档根目录内的子目录，不允许 ..');
    }
    const lexicalRel = relative(rootPath, candidate);
    if (lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
      throw new Error(`qqmail: dest 超出归档根目录（${rootPath}），拒绝写入`);
    }
  }
  // 在创建任何目录之前先确认最近的已存在祖先仍位于真实根目录内，避免符号链接把写入带出根目录。
  let probe = candidate;
  while (!existsSync(probe)) {
    const parent = resolve(probe, '..');
    if (parent === probe) break;
    probe = parent;
  }
  if (!isInsideRoot(realRoot, await realpath(probe))) {
    throw new Error(`qqmail: dest 经符号链接指向归档根目录（${realRoot}）之外，拒绝写入`);
  }
  await mkdir(candidate, { recursive: true });
  const real = await realpath(candidate);
  if (!isInsideRoot(realRoot, real)) {
    throw new Error(`qqmail: dest 解析后不在归档根目录（${realRoot}）内，拒绝写入`);
  }
  return real;
}

/**
 * 邮件正文是不可信 HTML。导出为本地 .html 时：
 *   1) 去掉脚本、样式、iframe/object/embed、表单、meta/base/link 等活动或可发起请求的标签；
 *   2) 去掉 on* 事件属性、srcdoc/formaction/action/ping 等可触发动作的属性；javascript:/vbscript: 等协议一律丢弃；
 *   3) 配合导出文件里的 CSP（script-src 'none'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'）与
 *      Referrer-Policy，打开文件时活动内容不会执行、不会提交表单或加载外部框架。
 * 这是导出文件自身的隔离，不依赖后续浏览器插件的拦截。
 */
export function sanitizeMailHtml(html) {
  let s = String(html ?? '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  const blockedTags = 'script|style|iframe|frame|frameset|object|embed|applet|form|textarea|select|button|input|base|link|meta|portal|noscript|template|svg|math';
  const paired = new RegExp(`<(${blockedTags})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, 'gi');
  const lone = new RegExp(`<\\/?(?:${blockedTags})\\b[^>]*>`, 'gi');
  for (let i = 0; i < 8; i += 1) {
    const next = s.replace(paired, '');
    if (next === s) break;
    s = next;
  }
  s = s.replace(lone, '');
  s = s.replace(/<([a-zA-Z][\w:-]*)((?:\s+[^<>]*?)?)(\/?)>/g, (_whole, tag, attrsText, slash) => {
    if (new RegExp(`^(?:${blockedTags})$`, 'i').test(tag)) return '';
    const kept = [];
    const attrRe = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let m;
    while ((m = attrRe.exec(attrsText)) !== null) {
      const name = m[1].toLowerCase();
      const rawValue = m[2] ?? m[3] ?? m[4];
      if (/^on/i.test(name)) continue;
      if (['srcdoc', 'formaction', 'action', 'ping', 'xlink:href', 'xmlns', 'xmlns:xlink'].includes(name)) continue;
      if (rawValue === undefined) {
        kept.push(name);
        continue;
      }
      const value = String(rawValue);
      const decoded = value
        .replace(/&#x([0-9a-f]+);?/gi, (_, h) => {
          const n = Number.parseInt(h, 16);
          return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
        })
        .replace(/&#(\d+);?/g, (_, d) => {
          const n = Number(d);
          return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '';
        })
        .replace(/&colon;/gi, ':')
        .replace(/&tab;/gi, '\t')
        .replace(/&newline;/gi, '\n');
      const compact = decoded.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
      if (name === 'style') {
        if (/url\s*\(|expression\s*\(|@import|javascript:|behavior\s*:|-moz-binding/i.test(compact)) continue;
      } else if (name === 'href' || name === 'src' || name === 'cite' || name === 'poster' || name === 'data' || name === 'background') {
        if (/^(?:javascript|vbscript|file|filesystem):/i.test(compact)) continue;
        if (/^data:/i.test(compact) && !(name === 'src' && /^data:image\//i.test(compact))) continue;
      } else if (name === 'target') {
        kept.push('target="_blank"');
        continue;
      }
      if (name === 'rel' || name === 'target') continue;
      const safeValue = value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      kept.push(`${name}="${safeValue}"`);
    }
    if (/^a$/i.test(tag)) kept.push('rel="noopener noreferrer"');
    return `<${tag}${kept.length ? ' ' + kept.join(' ') : ''}${slash ? ' /' : ''}>`;
  });
  return s;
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
        '<!DOCTYPE html><html><head><meta charset="utf-8">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data: https: http:; style-src \'unsafe-inline\'; font-src data:; media-src https: http: data:; script-src \'none\'; object-src \'none\'; frame-src \'none\'; base-uri \'none\'; form-action \'none\'">' +
        '<meta name="referrer" content="no-referrer">' +
        '<title>' +
        escapeHtml(mail.subj) +
        '</title></head><body style="font-family:system-ui,sans-serif;max-width:800px;margin:16px auto;padding:0 12px">' +
        '<h1 style="font-size:18px">' +
        escapeHtml(mail.subj) +
        '</h1><p style="color:#555;font-size:13px;white-space:pre-wrap">' +
        escapeHtml(mail.meta) +
        '</p><hr><div class="mail-body">' +
        sanitizeMailHtml(mail.bodyHtml) +
        '</div>' +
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
