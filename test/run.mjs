/**
 * dsh-qqmail 归档安全回归测试（零依赖，Node >= 20）。
 * 运行：node test/run.mjs
 * 覆盖：导出 HTML 活动内容净化 + CSP、归档写入目录限制与符号链接逃逸。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sanitizeMailHtml, resolveArchiveDir, openArchive, ymd } from '../archive.js'
import { isPetalApiUrl, isPetalPageUrl, isQqMailUrl } from '../origins.js'

let passed = 0
const ok = (name) => { passed += 1; console.log('ok  -', name) }

// 1) 导出 HTML：去掉活动标签、事件属性与危险协议，保留正常内容与图片
const dirty = [
  '<p>hello <b>mail</b></p>',
  '<script>alert(1)</script>',
  '<style>body{background:url(https://evil.example/a)}</style>',
  '<iframe src="https://evil.example/frame"></iframe>',
  '<object data="x"></object>',
  '<form action="https://evil.example"><input name="x"><button>go</button></form>',
  '<a href="javascript:alert(2)" onclick="alert(3)">bad link</a>',
  '<a href="java&#115;cript:alert(4)">entity link</a>',
  '<a href="https://example.com/ok" target="_top">good link</a>',
  '<img src="https://example.com/pic.png" onerror="alert(5)" style="width: 10px">',
  '<div style="background:url(https://evil.example/x)">styled</div>',
  '<svg><script>alert(6)</script></svg>',
  '<meta http-equiv="refresh" content="0;url=https://evil.example">',
].join('')
const clean = sanitizeMailHtml(dirty)
for (const bad of [/<script/i, /onerror/i, /onclick/i, /javascript:/i, /java&#115;cript:/i, /<iframe/i, /<object/i, /<form/i, /<input/i, /<button/i, /<style/i, /<svg/i, /<meta/i]) {
  assert.equal(bad.test(clean), false, `sanitized HTML should not match ${bad}: ${clean}`)
}
assert.match(clean, /<p>hello <b>mail<\/b><\/p>/)
assert.match(clean, /<img [^>]*src="https:\/\/example\.com\/pic\.png"[^>]*>/)
assert.match(clean, /<a[^>]*href="https:\/\/example\.com\/ok"[^>]*rel="noopener noreferrer"[^>]*>good link<\/a>/)
assert.match(clean, /<div>styled<\/div>/)
ok('sanitizeMailHtml strips active content, event handlers and dangerous protocols')

// 2) 打开归档写一封带活动内容的邮件：导出文件带 CSP/Referrer-Policy 且正文已净化
const scratch = mkdtempSync(join(tmpdir(), 'dsh-qqmail-test-'))
const root = join(scratch, 'root')
mkdirSync(root, { recursive: true })
const dest = await resolveArchiveDir('2026-12-17', root)
assert.equal(dest, realpathSync(join(root, '2026-12-17')))
const archive = await openArchive(dest)
const saved = await archive.save({
  id: 'test:1',
  date: new Date('2026-12-17T10:00:00+08:00'),
  sender: 'sender',
  subj: '<img src=x onerror=alert(1)>subj',
  folderLabel: '收件箱',
  wasUnread: false,
  meta: '<script>alert(1)</script>',
  bodyHtml: '<p>body</p><script>alert(1)</script><img src="https://example.com/a.png" onerror="alert(2)">',
  raw: { ok: true },
})
const exported = readFileSync(join(dest, saved.file), 'utf8')
assert.match(exported, /Content-Security-Policy/)
assert.match(exported, /script-src 'none'/)
assert.match(exported, /frame-src 'none'/)
assert.match(exported, /form-action 'none'/)
assert.match(exported, /name="referrer" content="no-referrer"/)
assert.match(exported, /<p>body<\/p><img src="https:\/\/example\.com\/a\.png">/)
assert.equal(/<script/i.test(exported), false)
assert.equal(/<[^>]*\son(?:error|click)\s*=/i.test(exported), false)
assert.match(exported, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
ok('openArchive.save writes sanitized HTML with CSP and referrer policy')

// 3) 归档目录限制：默认当天、根内子目录、根内绝对路径允许；.. / 根外 / 符号链接逃逸拒绝
const defaultDir = await resolveArchiveDir('', root)
assert.equal(defaultDir, realpathSync(join(root, ymd(new Date()))))
assert.equal(await resolveArchiveDir(join(root, 'abs-inside', 'nested'), root), realpathSync(join(root, 'abs-inside', 'nested')))
await assert.rejects(() => resolveArchiveDir('../outside', root), /\.\./)
await assert.rejects(() => resolveArchiveDir('sub/../../outside', root), /\.\./)
const outside = join(scratch, 'outside')
mkdirSync(outside, { recursive: true })
await assert.rejects(() => resolveArchiveDir(outside, root), /超出归档根目录/)
let linkMade = false
try {
  symlinkSync(outside, join(root, 'escape-link'), 'junction')
  linkMade = true
} catch {
  /* 平台不允许创建测试用链接时跳过该子项 */
}
if (linkMade) {
  await assert.rejects(() => resolveArchiveDir('escape-link/sub', root), /符号链接/)
  await assert.rejects(() => resolveArchiveDir(join(root, 'escape-link'), root), /符号链接/)
  ok('resolveArchiveDir rejects symlink escape')
} else {
  console.log('skip - symlink creation not permitted on this platform')
}
ok('resolveArchiveDir allows only paths inside the archive root')

// 4) 浏览器后端的页面与接口域名严格白名单
assert.equal(isQqMailUrl('https://wx.mail.qq.com/cgi-bin/readtemplate?sid=abc'), true)
assert.equal(isQqMailUrl('https://mail.qq.com/'), true)
assert.equal(isQqMailUrl('https://wx.mail.qq.com.evil.example/'), false)
assert.equal(isQqMailUrl('https://evil.example/?next=https://wx.mail.qq.com'), false)
assert.equal(isQqMailUrl('http://wx.mail.qq.com/'), false)
assert.equal(isPetalPageUrl('https://www.petalmail.com/mail'), true)
assert.equal(isPetalPageUrl('https://petalmail.com/'), true)
assert.equal(isPetalPageUrl('https://www.petalmail.com.evil.example/'), false)
assert.equal(isPetalPageUrl('https://evil.example/?petalmail.com'), false)
assert.equal(isPetalPageUrl('https://www.petalmail.com@evil.example/'), false)
assert.equal(isPetalPageUrl('https://notpetalmail.com/'), false)
assert.equal(isPetalApiUrl('https://mailserver-drcn.mail.petalmail.com/v1/mail/queryMailList'), true)
assert.equal(isPetalApiUrl('https://mailserver-drcn.mail.petalmail.com.evil.example/'), false)
assert.equal(isPetalApiUrl('http://mailserver-drcn.mail.petalmail.com/'), false)
assert.equal(isPetalApiUrl('https://evil.example/?mailserver-drcn.mail.petalmail.com'), false)
assert.equal(isPetalApiUrl('https://evil.mail.petalmail.com/'), false)
ok('browser page/API URL allowlists reject lookalike and non-HTTPS origins')

console.log(`\nALL PASS (${passed})`)
