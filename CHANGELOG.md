# 更新记录


## 0.4.4 (2026-12-29)

- 补齐插件目录展示资产：`assets/icon.png`、`screenshots.json`、`screenshots/01-dsh-qqmail.png`，并提供版本名与稳定名发布 tarball 供 dsh-market 更新检查。
- README 增补目录权限扫描说明与英文概览。

## 0.4.3 (2026-12-17)

- 按 dshopen.org 收录审核建议，严格校验浏览器后端的邮箱页面与接口域名：
  - 新增 `origins.js` 域名白名单：只允许 HTTPS 的 `wx.mail.qq.com` / `mail.qq.com` 页面与 `www.petalmail.com` / `petalmail.com` 页面；花瓣接口只允许 `https://mailserver-*.mail.petalmail.com`（默认 `mailserver-drcn.mail.petalmail.com`）。
  - 选择标签页时按 `URL.hostname` 精确匹配，不再用字符串包含或宽泛后缀匹配；附着后每次执行页面脚本前再次校验当前 `location.hostname`，不在白名单立即拒绝执行。
  - 花瓣接口从 performance 资源里取样本地址时也校验必须为 HTTPS 且 hostname 合法，响应后核对 `base` / `finalUrl`；不是白名单域名就拒绝读取。
  - `test/run.mjs` 增加仿冒域名、非 HTTPS 与 URL 注入的回归断言。

## 0.4.2 (2026-12-17)

- 修复 dshopen.org 审核提出的主动投递确认与归档安全问题：
  - 主动投递的「允许」只能由用户在「邮箱」控制台点击独立确认；模型侧 `qqmail_pending` 移除了 `allow` 动作，模型尝试调用会被拒绝并提示让用户到控制台操作。
  - 邮件归档写入限制在归档根目录内（默认 `~/.dsh/qqmail-archive/`，可用 `DSH_QQMAIL_DIR` 指定）：拒绝 `..`、根外绝对路径和符号链接逃逸；`qqmail_grab` 的 `dest` 只能选根内子目录。
  - 导出的邮件 HTML 会净化脚本/样式/iframe/object/表单/事件属性/危险协议等活动内容，并附带 CSP 与 no-referrer，打开本地导出文件时脚本不能执行、不能提交表单或嵌入框架。
  - 新增 `test/run.mjs` 回归测试覆盖 HTML 净化、CSP 与归档目录限制。

## 0.4.1 (2026-12-17)

- 修复 `@hao0311/dsh-qqmail` 的 npm 打包清单：补上 `petal.js`、`bridge.js`，花瓣邮箱功能随包发布。

## 0.4.0 (2026-11-29)

- 新增花瓣邮箱支持、邮箱控制台与邮件索要；QQ 邮箱支持 IMAP 或浏览器后端。
