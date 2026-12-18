/**
 * 浏览器后端（QQ 邮箱 / 花瓣邮箱）页面与接口的严格域名白名单。
 *
 * 只按 URL.hostname 精确比较（或严格子域正则），绝不使用字符串 includes / 宽泛后缀匹配；
 * 并且要求 HTTPS。朝生页面（登录跳转、恶意重定向）不满足白名单时，不会在其上执行页面脚本或发出接口请求。
 */
export const QQ_MAIL_HOSTS = Object.freeze(['wx.mail.qq.com', 'mail.qq.com'])
export const PETAL_PAGE_HOSTS = Object.freeze(['www.petalmail.com', 'petalmail.com'])
export const PETAL_API_DEFAULT_ORIGIN = 'https://mailserver-drcn.mail.petalmail.com/'
/** 花瓣邮箱接口只允许 https 的 mailserver-*.mail.petalmail.com（默认 drcn，其它区域同理）。 */
export const PETAL_API_HOST_RE = /^mailserver(?:-[a-z0-9]+)*\.mail\.petalmail\.com$/

function hostOf(raw) {
  try {
    const u = new URL(String(raw))
    if (u.protocol !== 'https:') return ''
    return u.hostname.toLowerCase()
  } catch {
    return ''
  }
}

export function isQqMailHost(hostname) {
  return QQ_MAIL_HOSTS.includes(String(hostname ?? '').toLowerCase())
}

export function isQqMailUrl(raw) {
  return QQ_MAIL_HOSTS.includes(hostOf(raw))
}

export function isPetalPageHost(hostname) {
  return PETAL_PAGE_HOSTS.includes(String(hostname ?? '').toLowerCase())
}

export function isPetalPageUrl(raw) {
  return PETAL_PAGE_HOSTS.includes(hostOf(raw))
}

export function isPetalApiHost(hostname) {
  return PETAL_API_HOST_RE.test(String(hostname ?? '').toLowerCase())
}

export function isPetalApiUrl(raw) {
  return isPetalApiHost(hostOf(raw))
}
