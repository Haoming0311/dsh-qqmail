/**
 * dsh-qqmail 的 kimi-webbridge 通道 —— 浏览器后端（QQ 邮箱网页版 / 花瓣邮箱网页版）共用。
 *
 * 只负责：把一条命令 POST 到本机 daemon（默认 http://127.0.0.1:10086），
 * 统一检查 ok 信封，并把已知的失败翻译成可执行的中文提示。
 */

export const BRIDGE_SESSION = 'dsh-qqmail';

export const DAEMON = (process.env.KIMI_WEBBRIDGE_URL ?? 'http://127.0.0.1:10086').replace(/\/+$/, '');

/** 调 kimi-webbridge daemon 的 /command 端点。 */
export async function bridgeCall(action, args = {}, signal) {
  let res;
  try {
    res = await fetch(`${DAEMON}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, args, session: BRIDGE_SESSION }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw new Error('qqmail: 已取消');
    throw new Error(`qqmail: 连不上 kimi-webbridge daemon（${DAEMON}）：${error?.message ?? String(error)}`);
  }
  let j = null;
  try {
    j = await res.json();
  } catch {
    /* 下面统一报错 */
  }
  if (!j) throw new Error(`qqmail: daemon 返回了非 JSON（HTTP ${res.status}）`);
  if (!j.ok) {
    const e = j.error ?? {};
    if (e.code === 'extension_not_connected') {
      throw new Error('qqmail: 浏览器扩展未连接——请打开装了 kimi-webbridge 扩展的 Chrome/Edge 并确认扩展已启用');
    }
    throw new Error(`qqmail: ${action} 失败（${e.code ?? 'unknown'}）：${e.message ?? ''}`);
  }
  return j.data;
}

/** 在当前标签页执行 JS（daemon 会 await 返回的 Promise），取字符串结果。 */
export async function bridgeEval(code, signal) {
  const data = await bridgeCall('evaluate', { code }, signal);
  return data?.value;
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(new Error('qqmail: 已取消'));
        },
        { once: true },
      );
    }
  });
}
