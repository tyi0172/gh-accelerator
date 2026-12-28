/**
 * GitHub 加速下载 · Cloudflare Worker（单文件、零依赖，可直接粘贴部署）
 *
 * 修订说明（对应 README「实现细节与优化点」）：
 *  [修复 1] Release 标签解析：原代码 tail.indexOf('/tag/') 永远匹配不到，
 *           导致 releases/tag/vX 全部回落成 latest。现按标签精准获取，
 *           并支持 releases/download 直链（不消耗 API 配额）。
 *  [修复 2] 代理完整性：请求上游强制 Accept-Encoding: identity，响应剥离
 *           Content-Encoding 与失配的 Content-Length，避免文件被二次解压损坏。
 *  [修复 3] HEAD 请求：原代码一律发 GET，下载器探测会白耗流量。现按原方法透传。
 *  [修复 4] 文件名：优先取上游 Content-Disposition，支持 RFC 5987，
 *           中文 / 空格 / 特殊字符不再乱码。
 *  [修复 5] XSS：前端结果区改为 DOM 构建 + textContent，不再拼 innerHTML。
 *  [修复 6] 未授权响应：/api/* 与 /proxy 返回 JSON / 纯文本 401，不再回一张 HTML 登录页。
 *  [修复 7] 入参校验：owner/repo/ref 只接受合法字符，避免拼进 API 路径。
 *  [修复 8] 请求方法：API 仅允许 GET，/proxy 仅 GET/HEAD，其余 405。
 *  [修复 9] 错误提示：区分 404 / Token 失效 / 配额耗尽（附恢复时间），不再只吐 GitHub 原文。
 *  [修复 10] 界面重做：响应式布局、深浅双主题、文件类型图标、筛选、复制全部、空/错/载入状态。
 *  [修复 11] 1101 兜底：最外层 try/catch 把任何未预期异常转为可读的 500 页面 / JSON，
 *           不再把 Cloudflare「Error 1101 Worker threw a JavaScript exception」抛给访客。
 *  [修复 12] 线上诊断：公开的 /__health 与所有响应的 X-App-Version 头，便于确认
 *           「Worker 是否在线」「线上跑的是哪一版」。
 *  [修复 13] Release 无附件回退：GitHub API 的 assets 为空时（如 microsoft/vscode、
 *           nodejs/node 的 Release 只写更新日志），自动列出该 tag 的源码包
 *           .zip / .tar.gz，不再显示「没有可下载的文件」。
 */

var GITHUB_API = 'https://api.github.com';
var UA = 'GitHub-Accelerator/2.0 (+https://github.com/)';
var APP_VERSION = '2.3.0';

// ====== GitHub Token 配置 ======
// 方式1（不推荐）: 直接填在这里 — 仅限本地测试，开源部署请勿使用！
// 方式2（推荐）: Dashboard → Worker 设置 → 变量和密钥 → 添加 GITHUB_TOKEN（类型选「密钥」）
// 获取 Token: https://github.com/settings/tokens → 勾选 public_repo → 生成
// 不填也能用，但 API 限流 60 次/小时；填了提升到 5000 次/小时
var USER_TOKEN = ''; // <-- 开源部署时请留空

// ====== 访问密钥（一次性验证）配置 ======
// 开启后，任何路径（首页 / /api/* / /proxy 下载）都必须先通过密钥验证，
// 验证一次后写入 HttpOnly 签名 Cookie，过期或被篡改则重新验证。
// ✅ 推荐：Dashboard → Worker → 设置 → 变量和密钥 → 添加 ACCESS_KEY（类型选「密钥」）
// ⚠️ 方式2: 直接填在下面 — 仅限本地测试，不要把真实密钥提交到仓库
// ⚠️ 两者都为空时访问校验自动关闭（避免配漏变量把自己锁在门外）
var USER_ACCESS_KEY = '';
var DEFAULT_SESSION_TTL = 7 * 24 * 60 * 60; // 验证通过后免验证有效期（秒），默认 7 天
var COOKIE_NAME = 'gh_acc_auth';
var LOGIN_PATH = '/__auth';   // 验证页 / 提交验证
var LOGOUT_PATH = '/__logout'; // 主动退出（清除 Cookie）

// 允许代理的域名（含子域）
var ALLOWED_HOSTS = [
  'github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
  'github-production-release-asset-2e65be.s3.amazonaws.com'
];

// 未配置 Token 时，公开元数据在单实例内短暂缓存，缓解 60 次/小时的配额
var MEMO_TTL = 60 * 1000;
var MEMO_MAX = 200;
var MEMO = new Map();

export default {
  async fetch(request, env) {
    // 最外层兜底：任何未捕获异常都转换成可读响应，避免 Cloudflare 直接抛出 Error 1101
    try {
      return await handleRequest(request, env);
    } catch (e) {
      return fatalResponse(e, request);
    }
  }
};

async function handleRequest(request, env) {
  var url = new URL(request.url);
  var method = request.method.toUpperCase();

  // CORS 预检不需要密钥，否则浏览器端跨域调用会直接失败
  if (method === 'OPTIONS') return preflight();

  // 公开的健康检查：不经过密钥校验，用来确认 Worker 是否在线、线上是哪一版
  if (url.pathname === '/__health') {
    return new Response(method === 'HEAD' ? null : 'ok ' + APP_VERSION + '\n', {
      status: 200,
      headers: {
        'Content-Type': 'text/plain;charset=UTF-8',
        'Cache-Control': 'no-store',
        'X-App-Version': APP_VERSION,
        'Access-Control-Allow-Origin': '*'
      }
    });
  }

  var authKey = getAuthKey(env);
  if (authKey) {
    var gate = await checkAccess(request, url, authKey, env);
    if (gate) return gate;
  }

  return await route(request, env, url, authKey);
}

async function route(request, env, url, authKey) {
  var method = request.method.toUpperCase();
  var path = url.pathname;
  var token = getToken(env);

  if (path === '/favicon.ico') {
    return new Response(null, { status: 204, headers: { 'Cache-Control': 'public, max-age=86400' } });
  }

  if (path === '/robots.txt') {
    return new Response('User-agent: *\nDisallow: /\n', {
      headers: { 'Content-Type': 'text/plain;charset=UTF-8', 'Cache-Control': 'no-store' }
    });
  }

  if (path === '/api/release' || path === '/api/raw' || path === '/api/repo') {
    if (method !== 'GET') return methodNotAllowed('GET');
    try {
      if (path === '/api/release') return json(await getRelease(url.searchParams.get('url'), token));
      if (path === '/api/raw') return json(await getRaw(url.searchParams.get('url')));
      return json(await getRepo(url.searchParams.get('name'), token));
    } catch (e) {
      return json({ success: false, error: messageOf(e) }, statusOf(e));
    }
  }

  if (path === '/proxy') {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET, HEAD');
    return await handleProxy(request, url);
  }

  if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed('GET');

  var nonce = makeNonce();
  var html = buildHtml(nonce, !!authKey);
  return new Response(method === 'HEAD' ? null : html, {
    status: 200,
    headers: htmlHeaders(nonce)
  });
}

// ====== 通用响应 ======

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-App-Version': APP_VERSION
    }
  });
}

function plain(text, status) {
  return new Response(String(text) + '\n', {
    status: status || 200,
    headers: {
      'Content-Type': 'text/plain;charset=UTF-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-App-Version': APP_VERSION
    }
  });
}

function methodNotAllowed(allow) {
  return new Response(JSON.stringify({ success: false, error: '不支持的请求方法' }), {
    status: 405,
    headers: {
      'Content-Type': 'application/json;charset=UTF-8',
      'Allow': allow,
      'Access-Control-Allow-Origin': '*'
    }
  });
}

function preflight() {
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Access-Key, Authorization, Range, If-Range',
      'Access-Control-Max-Age': '86400'
    }
  });
}

function htmlHeaders(nonce) {
  return {
    'Content-Type': 'text/html;charset=UTF-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-App-Version': APP_VERSION,
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'nonce-" + nonce + "'; script-src 'nonce-" + nonce + "'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  };
}

class AppError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'AppError';
    this.status = status || 400;
  }
}

function messageOf(e) {
  if (e instanceof AppError) return e.message;
  if (e && typeof e.message === 'string' && e.message) return e.message;
  return '未知错误';
}

function statusOf(e) {
  var s = e && e.status;
  return typeof s === 'number' && s >= 400 && s <= 599 ? s : 500;
}

// 最后一道防线：任何逃出来的异常都变成人类可读的 500，而不是 Cloudflare 的 1101 错误页
function fatalResponse(e, request) {
  var message = messageOf(e);
  var accept = '';
  try { accept = (request.headers.get('Accept') || '').toLowerCase(); } catch (err) { accept = ''; }

  if (accept.indexOf('text/html') !== -1) {
    return new Response(
      '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>服务暂时不可用</title></head>' +
      '<body style="font-family:system-ui,-apple-system,sans-serif;padding:32px;line-height:1.75;max-width:720px;margin:0 auto">' +
      '<h1 style="font-size:20px">服务暂时不可用</h1>' +
      '<p>Worker 处理请求时出现未预期错误（已兜底，不是 1101）：</p>' +
      '<pre style="white-space:pre-wrap;background:#f4f5f8;padding:12px;border-radius:8px">' + escapeHtml(message) + '</pre>' +
      '<p><a href="/">返回首页</a> · 稍后重试；若反复出现请到 Dashboard → Worker → Logs 查看异常栈。</p>' +
      '</body></html>',
      {
        status: 500,
        headers: { 'Content-Type': 'text/html;charset=UTF-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
      }
    );
  }

  return json({ success: false, error: '服务内部错误：' + message }, 500);
}

// ====== 访问校验：密钥 / 会话 / 验证页 ======

function getAuthKey(env) {
  var k = (env && (env.ACCESS_KEY || env.ACCESS_PASSWORD)) || USER_ACCESS_KEY || '';
  return String(k).trim();
}

function getToken(env) {
  var t = (env && env.GITHUB_TOKEN) || USER_TOKEN || '';
  return String(t).trim();
}

function getSessionTTL(env) {
  var ttl = parseInt(env && env.SESSION_TTL, 10);
  if (!ttl || isNaN(ttl)) ttl = DEFAULT_SESSION_TTL;
  if (ttl < 300) ttl = 300;                               // 最少 5 分钟
  if (ttl > 30 * 24 * 60 * 60) ttl = 30 * 24 * 60 * 60;   // 最多 30 天
  return ttl;
}

/**
 * 返回 null 表示「已通过验证，继续走正常路由」；
 * 返回 Response 表示「拦下这个请求」（验证页 / 登录提交结果 / 重定向 / 401）。
 */
async function checkAccess(request, url, authKey, env) {
  var path = url.pathname;
  var ttl = getSessionTTL(env);

  if (path === LOGOUT_PATH) return redirectTo('/', clearCookie(url));
  if (path === LOGIN_PATH) return await handleLogin(request, url, authKey, ttl);

  // 已持有有效会话 → 放行（任何路径都不再弹验证）
  if (await verifySession(request, authKey)) return null;

  // 无 Cookie 的客户端（curl / 下载器）：允许用请求头或 ?key= 直接验证
  var provided = readCredential(request, url);
  if (provided && safeEqualStr(provided, authKey)) {
    // 浏览器用 ?key= 打开页面时，顺手种下会话 Cookie 并跳回干净地址，避免密钥留在地址栏
    if (request.method === 'GET' && url.searchParams.has('key') && wantsHtml(request)) {
      return redirectTo(cleanPath(url), await makeCookie(authKey, ttl, url));
    }
    return null;
  }

  var next = safeNext(cleanPath(url), '/');

  // 接口 / 下载器调用：给机器可读的 401，而不是一张 HTML 验证页
  if (!wantsHtml(request)) {
    if (path === '/proxy') {
      return new Response('401 需要访问密钥：请添加请求头 X-Access-Key，或在链接后追加 &key=…\n', {
        status: 401,
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          'Cache-Control': 'no-store',
          'WWW-Authenticate': 'AccessKey realm="github-accelerator"'
        }
      });
    }
    if (path.indexOf('/api/') === 0) {
      return json({
        success: false,
        error: '未通过访问验证',
        hint: '在请求头添加 X-Access-Key，或在地址后追加 ?key=…',
        login: LOGIN_PATH + '?next=' + encodeURIComponent(next)
      }, 401);
    }
  }

  return loginResponse(next, ttl, '', 401, makeNonce());
}

async function handleLogin(request, url, authKey, ttl) {
  var next = safeNext(url.searchParams.get('next'), '/');
  var nonce = makeNonce();

  if (request.method !== 'POST') return loginResponse(next, ttl, '', 200, nonce);

  var ct = (request.headers.get('Content-Type') || '').toLowerCase();
  if (ct.indexOf('application/x-www-form-urlencoded') === -1) {
    return loginResponse(next, ttl, '提交格式不正确，请重新输入', 415, nonce);
  }

  var body = '';
  try { body = await request.text(); } catch (e) { body = ''; }
  if (body.length > 4096) return loginResponse(next, ttl, '提交内容过长', 413, nonce);

  var fields = parseForm(body);
  var pw = String(fields.pw || '');

  if (!pw || pw.length > 200 || !safeEqualStr(pw, authKey)) {
    // 失败加一点延迟，降低暴力猜解速度（Worker 无状态，做不了精确限流）
    await sleep(400 + Math.floor(Math.random() * 400));
    return loginResponse(next, ttl, '密钥不正确，请重新输入', 401, makeNonce());
  }

  return redirectTo(next, await makeCookie(authKey, ttl, url));
}

function parseForm(body) {
  var out = {};
  var parts = String(body || '').split('&');
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part) continue;
    var idx = part.indexOf('=');
    var k = idx === -1 ? part : part.slice(0, idx);
    var v = idx === -1 ? '' : part.slice(idx + 1);
    try {
      out[decodeURIComponent(k.replace(/\+/g, ' '))] = decodeURIComponent(v.replace(/\+/g, ' '));
    } catch (e) { /* 忽略非法编码的字段 */ }
  }
  return out;
}

function redirectTo(location, setCookie) {
  var headers = { 'Location': location, 'Cache-Control': 'no-store' };
  if (setCookie) headers['Set-Cookie'] = setCookie;
  return new Response(null, { status: 302, headers: headers });
}

// ---- 会话 Cookie：HMAC 签名，密钥即签名材料，改 ACCESS_KEY 会让所有旧会话立即失效 ----

async function makeCookie(authKey, ttl, url) {
  var exp = Math.floor(Date.now() / 1000) + ttl;
  var sig = await sign(authKey, 'v1.' + exp);
  var secure = url.protocol === 'https:' ? '; Secure' : '';
  return COOKIE_NAME + '=v1.' + exp + '.' + sig + '; Path=/; Max-Age=' + ttl + '; HttpOnly; SameSite=Lax' + secure;
}

function clearCookie(url) {
  var secure = url.protocol === 'https:' ? '; Secure' : '';
  return COOKIE_NAME + '=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax' + secure;
}

async function verifySession(request, authKey) {
  var raw = getCookie(request, COOKIE_NAME);
  if (!raw) return false;
  var parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  var exp = parseInt(parts[1], 10);
  if (!exp || isNaN(exp)) return false;
  if (exp <= Math.floor(Date.now() / 1000)) return false;
  var expect = await sign(authKey, 'v1.' + exp);
  return safeEqualStr(parts[2], expect);
}

async function sign(authKey, msg) {
  var enc = new TextEncoder();
  var k = await crypto.subtle.importKey('raw', enc.encode('gh-acc-v1|' + authKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  var buf = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return toB64Url(new Uint8Array(buf));
}

function toB64Url(bytes) {
  var s = '';
  for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getCookie(request, name) {
  var raw = request.headers.get('Cookie') || '';
  var parts = raw.split(';');
  for (var i = 0; i < parts.length; i++) {
    var p = parts[i].trim();
    var idx = p.indexOf('=');
    if (idx === -1) continue;
    if (p.slice(0, idx) === name) return p.slice(idx + 1);
  }
  return '';
}

function readCredential(request, url) {
  var h = request.headers.get('Authorization') || '';
  var m = h.match(/^Bearer\s+(.+)$/i);
  if (m) return m[1].trim();
  var x = request.headers.get('X-Access-Key');
  if (x) return x.trim();
  var q = url.searchParams.get('key');
  if (q) return q;
  return '';
}

function wantsHtml(request) {
  return (request.headers.get('Accept') || '').toLowerCase().indexOf('text/html') !== -1;
}

function cleanPath(url) {
  var u = new URL(url.toString());
  u.searchParams.delete('key');
  return u.pathname + u.search;
}

function safeNext(raw, fallback) {
  if (!raw) return fallback;
  var s = String(raw).trim();
  if (s.charAt(0) !== '/') return fallback;
  if (s.charAt(1) === '/' || s.charAt(1) === '\\') return fallback;
  if (s.indexOf('\\') !== -1) return fallback;
  try {
    var u = new URL('https://safe.local' + s);
    u.searchParams.delete('key');
    var out = u.pathname + u.search;
    if (out.charAt(0) !== '/') return fallback;
    return out;
  } catch (e) { return fallback; }
}

// 定长时间比较，避免按字符逐个提前返回泄露信息
function safeEqualStr(a, b) {
  a = String(a == null ? '' : a);
  b = String(b == null ? '' : b);
  if (!b) return false;
  var diff = a.length ^ b.length;
  var max = Math.max(a.length, b.length);
  for (var i = 0; i < max; i++) {
    var ca = i < a.length ? a.charCodeAt(i) : 0;
    var cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sleep(ms) {
  return new Promise(function (r) { setTimeout(r, ms); });
}

function makeNonce() {
  var bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return toB64Url(bytes);
}

// ====== GitHub API ======

async function ghFetch(path, token) {
  var headers = {
    'User-Agent': UA,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (token) headers['Authorization'] = 'Bearer ' + token;

  var options = { headers: headers };
  try {
    if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) options.signal = AbortSignal.timeout(15000);
  } catch (e) { /* 老运行时没有 AbortSignal.timeout，忽略 */ }

  var res;
  try {
    res = await fetch(GITHUB_API + path, options);
  } catch (e) {
    if (e && e.name === 'TimeoutError') throw new AppError('GitHub API 响应超时，请稍后重试', 504);
    throw new AppError('连接 GitHub API 失败，请检查网络后重试', 502);
  }

  var text = '';
  try { text = await res.text(); } catch (e) { text = ''; }

  var data = null;
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = null; }
  }

  if (!res.ok) {
    var status = 502;
    if (res.status === 404) status = 404;
    else if (res.status === 401) status = 401;
    else if (res.status === 403 || res.status === 429) {
      // 配额耗尽用 429 更准确，普通拒绝保持 403
      status = res.headers.get('x-ratelimit-remaining') === '0' || res.status === 429 ? 429 : 403;
    }
    throw new AppError(explainGithubError(res, data), status);
  }
  if (!data) throw new AppError('GitHub API 返回了无法解析的数据', 502);
  return data;
}

function explainGithubError(res, data) {
  var raw = data && data.message ? String(data.message) : '';
  var remaining = res.headers.get('x-ratelimit-remaining');
  var reset = parseInt(res.headers.get('x-ratelimit-reset'), 10);

  if (res.status === 404) return '未找到该仓库或资源：请确认名称拼写正确，且仓库是公开仓库';
  if (res.status === 401) return 'GitHub Token 无效或已过期，请更新 GITHUB_TOKEN 后重新部署';
  if (res.status === 403 || res.status === 429) {
    if (remaining === '0' || /rate limit/i.test(raw)) {
      var tip = '';
      if (reset && !isNaN(reset)) {
        var mins = Math.ceil((reset * 1000 - Date.now()) / 60000);
        if (mins > 0 && mins < 120) tip = '，约 ' + mins + ' 分钟后恢复';
      }
      return 'GitHub API 配额已用尽' + tip + '。配置 GITHUB_TOKEN 可提升到 5000 次/小时';
    }
    return 'GitHub 拒绝了这次请求：' + (raw || '可能触发了滥用检测，请稍后再试');
  }
  if (res.status >= 500) return 'GitHub 服务暂时不可用，请稍后重试';
  return raw || ('GitHub API 返回 ' + res.status);
}

function memoGet(key) {
  var hit = MEMO.get(key);
  if (!hit) return null;
  if (hit.exp < Date.now()) {
    MEMO.delete(key);
    return null;
  }
  return hit.data;
}

function memoSet(key, data) {
  if (MEMO.size >= MEMO_MAX) MEMO.clear();
  MEMO.set(key, { data: data, exp: Date.now() + MEMO_TTL });
}

// ====== 入参解析（严格校验，避免拼接注入） ======

var NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

function validName(s) {
  return typeof s === 'string' && NAME_RE.test(s) && s !== '.' && s !== '..';
}

function stripGit(s) {
  return String(s || '').replace(/\.git$/i, '');
}

function safeDecode(s) {
  try { return decodeURIComponent(String(s)); } catch (e) { return String(s); }
}

function encodeSegments(s) {
  return String(s).split('/').map(function (x) { return encodeURIComponent(x); }).join('/');
}

function trimInput(raw) {
  var s = String(raw == null ? '' : raw).trim();
  var hash = s.indexOf('#');
  if (hash !== -1) s = s.slice(0, hash);
  var q = s.indexOf('?');
  if (q !== -1) s = s.slice(0, q);
  s = s.replace(/\/+$/, '');
  return s;
}

/** 解析 Release 输入：latest / tag / download 直链 / owner/repo */
function parseReleaseInput(raw) {
  var s = trimInput(raw);
  if (!s) throw new AppError('请输入 Release 链接或 owner/repo', 400);

  var m = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^\/]+)\/([^\/]+)((?:\/.*)?)$/i);
  if (!m) {
    var sh = s.match(/^([^\/\s]+)\/([^\/\s]+)$/);
    if (sh && validName(sh[1]) && validName(stripGit(sh[2]))) {
      return { owner: sh[1], repo: stripGit(sh[2]), tag: null, file: null };
    }
    throw new AppError('无法识别链接，请粘贴 github.com/owner/repo/releases/... 或 owner/repo', 400);
  }

  var owner = m[1];
  var repo = stripGit(m[2]);
  var rest = m[3] || '';
  if (!validName(owner) || !validName(repo)) throw new AppError('仓库名不合法', 400);

  var tag = null;
  var file = null;

  var dl = rest.match(/^\/releases\/download\/(.+)$/i);
  if (dl) {
    var seg = dl[1].split('/');
    tag = safeDecode(seg[0]);
    file = safeDecode(seg.slice(1).join('/'));
    if (!tag || !file) throw new AppError('下载直链不完整，请粘贴完整的 releases/download 地址', 400);
  } else {
    var tg = rest.match(/^\/releases\/tag\/(.+)$/i);
    if (tg) tag = safeDecode(tg[1]).replace(/\/+$/, '');
  }

  return { owner: owner, repo: repo, tag: tag || null, file: file };
}

/** 解析 Raw 输入：blob / raw / raw.githubusercontent.com */
function parseRawInput(raw) {
  var s = trimInput(raw);
  if (!s) throw new AppError('请输入文件链接', 400);

  var owner = '';
  var repo = '';
  var rest = '';

  var m = s.match(/^(?:https?:\/\/)?(?:www\.)?raw\.githubusercontent\.com\/([^\/]+)\/([^\/]+)\/(.+)$/i);
  if (m) {
    owner = m[1];
    repo = stripGit(m[2]);
    rest = m[3];
  } else {
    var g = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([^\/]+)\/([^\/]+)\/(?:blob|raw)\/(.+)$/i);
    if (!g) throw new AppError('无法识别文件链接，请粘贴 github.com/owner/repo/blob/分支/路径', 400);
    owner = g[1];
    repo = stripGit(g[2]);
    rest = g[3];
  }

  if (!validName(owner) || !validName(repo)) throw new AppError('仓库名不合法', 400);

  var segs = rest.split('/');
  if (segs.length < 2) throw new AppError('链接里缺少文件路径', 400);

  var ref = safeDecode(segs.shift());
  var filePath = segs.map(safeDecode).join('/');
  if (!ref || !filePath) throw new AppError('链接里缺少分支或文件路径', 400);

  var rawUrl = 'https://raw.githubusercontent.com/' + owner + '/' + repo + '/' + encodeSegments(ref) + '/' + encodeSegments(filePath);
  return {
    owner: owner,
    repo: repo,
    ref: ref,
    path: filePath,
    filename: filePath.split('/').pop(),
    raw: rawUrl
  };
}

/** 解析仓库输入：owner/repo、完整仓库地址、/tree/分支 */
function parseRepoInput(raw) {
  var s = trimInput(raw);
  if (!s) throw new AppError('请输入 owner/repo', 400);

  var body = s.replace(/^https?:\/\//i, '').replace(/^www\./i, '');
  var hasHost = /^github\.com\//i.test(body);
  if (hasHost) body = body.slice('github.com/'.length);

  var segs = body.split('/').filter(function (x) { return x.length > 0; });
  if (segs.length < 2) throw new AppError('请使用 owner/repo 格式，例如 microsoft/vscode', 400);

  var owner = segs[0];
  var repo = stripGit(segs[1]);
  if (!validName(owner) || !validName(repo)) throw new AppError('仓库名不合法', 400);

  var branch = null;
  // 只取 /tree/ 后的第一段作为分支：tree/main/src 视为 main 分支
  if (segs[2] === 'tree' && segs.length > 3) branch = safeDecode(segs[3]);

  return { owner: owner, repo: repo, branch: branch && branch.trim() ? branch.trim() : null };
}

// ====== 业务接口 ======

function proxyUrl(targetUrl) {
  return '/proxy?url=' + encodeURIComponent(targetUrl);
}

async function getRelease(input, token) {
  var p = parseReleaseInput(input);
  var repoFull = p.owner + '/' + p.repo;

  // releases/download 直链：不查 API，直接转发
  if (p.file) {
    var direct = 'https://github.com/' + repoFull + '/releases/download/' + encodeSegments(p.tag) + '/' + encodeSegments(p.file);
    return {
      success: true,
      repo: repoFull,
      tag: p.tag,
      assets: [{ name: p.file, size: 0, url: proxyUrl(direct), browser_url: direct }]
    };
  }

  var cacheKey = 'rel:' + repoFull + ':' + (p.tag || 'latest');
  var data = token ? null : memoGet(cacheKey);

  if (!data) {
    if (p.tag) {
      data = await ghFetch('/repos/' + repoFull + '/releases/tags/' + encodeURIComponent(p.tag), token);
    } else {
      try {
        data = await ghFetch('/repos/' + repoFull + '/releases/latest', token);
      } catch (e) {
        if (e.status !== 404) throw e;
        // 没有「最新发布」时退化为列表第一条（例如只打了 tag 没建 Release）
        var list = await ghFetch('/repos/' + repoFull + '/releases?per_page=1', token);
        if (!Array.isArray(list) || !list.length) throw new AppError('该仓库还没有发布 Release，可以改用「仓库 ZIP」输入 owner/repo 下载源码', 404);
        data = list[0];
      }
    }
    if (!token) memoSet(cacheKey, data);
  }

  var assets = [];
  var rawList = Array.isArray(data.assets) ? data.assets : [];
  for (var i = 0; i < rawList.length; i++) {
    var a = rawList[i];
    if (!a || !a.browser_download_url) continue;
    assets.push({
      name: a.name || 'download',
      size: typeof a.size === 'number' ? a.size : 0,
      url: proxyUrl(a.browser_download_url),
      browser_url: a.browser_download_url
    });
  }

  // 很多仓库的 Release 只写更新日志，安装包放在自家下载站（如 vscode、node），
  // GitHub API 返回的 assets 就是 0。此时回退到 GitHub 为该 tag 自动生成的源码包
  // （.zip / .tar.gz），避免「有 Release 却没有任何文件」。
  var tagName = data.tag_name || p.tag || '';
  var sourceOnly = false;
  if (!assets.length && tagName) {
    sourceOnly = true;
    var archiveBase = 'https://github.com/' + repoFull + '/archive/refs/tags/' + encodeSegments(tagName);
    assets.push({
      name: p.repo + '-' + tagName + '.zip',
      size: 0,
      url: proxyUrl(archiveBase + '.zip'),
      browser_url: archiveBase + '.zip',
      source: true
    });
    assets.push({
      name: p.repo + '-' + tagName + '.tar.gz',
      size: 0,
      url: proxyUrl(archiveBase + '.tar.gz'),
      browser_url: archiveBase + '.tar.gz',
      source: true
    });
  }

  return {
    success: true,
    repo: repoFull,
    tag: tagName || null,
    name: data.name || '',
    published_at: data.published_at || '',
    html_url: data.html_url || ('https://github.com/' + repoFull + '/releases'),
    assets: assets,
    source_only: sourceOnly
  };
}

async function getRaw(input) {
  var p = parseRawInput(input);
  return {
    success: true,
    repo: p.owner + '/' + p.repo,
    ref: p.ref,
    path: p.path,
    filename: p.filename,
    url: proxyUrl(p.raw),
    browser_url: p.raw
  };
}

async function getRepo(input, token) {
  var p = parseRepoInput(input);
  var repoFull = p.owner + '/' + p.repo;
  var cacheKey = 'repo:' + repoFull;
  var data = token ? null : memoGet(cacheKey);

  if (!data) {
    data = await ghFetch('/repos/' + repoFull, token);
    if (!token) memoSet(cacheKey, data);
  }

  var branch = p.branch || data.default_branch || 'main';
  var zipUrl = 'https://github.com/' + repoFull + '/archive/refs/heads/' + encodeSegments(branch) + '.zip';

  return {
    success: true,
    repo: repoFull,
    branch: branch,
    description: data.description || '',
    size: typeof data.size === 'number' ? data.size * 1024 : 0,
    stars: typeof data.stargazers_count === 'number' ? data.stargazers_count : 0,
    url: proxyUrl(zipUrl),
    browser_url: zipUrl
  };
}

// ====== 代理转发 ======

function hostAllowed(host) {
  var h = String(host || '').toLowerCase().replace(/\.$/, '');
  for (var i = 0; i < ALLOWED_HOSTS.length; i++) {
    var allowed = ALLOWED_HOSTS[i];
    if (h === allowed || h.slice(-(allowed.length + 1)) === '.' + allowed) return true;
  }
  return false;
}

async function handleProxy(request, url) {
  var target = url.searchParams.get('url');
  if (!target) return plain('缺少 url 参数', 400);

  var parsed;
  try {
    parsed = new URL(target);
  } catch (e) {
    return plain('目标地址格式无效', 400);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return plain('只支持 http / https 地址', 400);
  }
  if (!hostAllowed(parsed.hostname)) {
    return plain('禁止代理该域名：' + parsed.hostname, 403);
  }

  var method = request.method.toUpperCase() === 'HEAD' ? 'HEAD' : 'GET';

  var upstreamHeaders = {
    'User-Agent': 'Cloudflare-GitHub-Proxy/2.0',
    'Accept': '*/*',
    // 关键：禁止上游压缩，否则边缘解压后若仍带 Content-Encoding 会损坏文件
    'Accept-Encoding': 'identity'
  };

  var passThrough = ['Range', 'If-Range', 'If-None-Match', 'If-Modified-Since'];
  for (var i = 0; i < passThrough.length; i++) {
    var v = request.headers.get(passThrough[i]);
    if (v) upstreamHeaders[passThrough[i]] = v;
  }

  var resp;
  try {
    resp = await fetch(parsed.toString(), { method: method, headers: upstreamHeaders, redirect: 'follow' });
  } catch (e) {
    return plain('上游请求失败：' + (e && e.message ? e.message : '网络错误'), 502);
  }

  var headers = new Headers();
  var keep = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'cache-control'];
  for (var j = 0; j < keep.length; j++) {
    var val = resp.headers.get(keep[j]);
    if (val !== null) headers.set(keep[j], val);
  }

  // 上游仍返回压缩内容时：丢掉编码头与长度，改成流式下发，避免客户端二次解压出错
  if (resp.headers.has('content-encoding')) headers.delete('content-length');

  var name = filenameFromDisposition(resp.headers.get('content-disposition')) || filenameFromUrl(parsed);
  headers.set('Content-Disposition', contentDisposition(name));
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified');
  headers.set('X-Content-Type-Options', 'nosniff');

  return new Response(method === 'HEAD' ? null : resp.body, {
    status: resp.status,
    statusText: resp.statusText,
    headers: headers
  });
}

function filenameFromDisposition(cd) {
  if (!cd) return '';
  var star = cd.match(/filename\*\s*=\s*([^']*)''([^;]+)/i);
  if (star) {
    var decoded = '';
    try { decoded = decodeURIComponent(star[2].trim().replace(/^"|"$/g, '')); } catch (e) { decoded = star[2].trim(); }
    var clean = sanitizeFilename(decoded);
    if (clean) return clean;
  }
  var quoted = cd.match(/filename\s*=\s*"([^"]*)"/i);
  if (quoted) return sanitizeFilename(quoted[1]);
  var bare = cd.match(/filename\s*=\s*([^;]+)/i);
  if (bare) return sanitizeFilename(bare[1].trim());
  return '';
}

function filenameFromUrl(u) {
  var path = u.pathname || '';
  var last = path.slice(path.lastIndexOf('/') + 1);
  last = safeDecode(last);
  if (!last) last = u.hostname;
  return sanitizeFilename(last) || 'download';
}

function sanitizeFilename(name) {
  var s = String(name == null ? '' : name);
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/[\\/:*?"<>|]/g, '_');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.length > 150) s = s.slice(0, 150);
  return s;
}

function contentDisposition(name) {
  var clean = sanitizeFilename(name) || 'download';
  var ascii = clean.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
  if (!ascii) ascii = 'download';
  var encoded = ascii;
  try { encoded = encodeURIComponent(clean).replace(/['()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); } catch (e) { encoded = ascii; }
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encoded;
}

// ====== 页面：样式 / 结构 / 脚本（模板字符串，注意不要出现反斜杠） ======

var CSS_TOKENS = `
*,*::before,*::after{box-sizing:border-box}
:root{
  --bg:#080d1c;--text:#e9edfb;--muted:#9dabc9;--faint:#7d8bac;
  --line:rgba(255,255,255,.09);--line-strong:rgba(255,255,255,.17);
  --card:rgba(17,24,45,.72);--card-2:rgba(255,255,255,.04);--panel:#131b35;
  --accent:#7a8dff;--accent-2:#b06bff;--accent-3:#35d6c0;
  --danger:#ff6b81;--radius:20px;
  --shadow:0 30px 70px -40px rgba(0,0,0,.9);
  --ring:0 0 0 3px rgba(122,141,255,.28);
}
html[data-theme=light]{
  --bg:#f2f5fc;--text:#101a33;--muted:#4e5b78;--faint:#5c6884;
  --line:rgba(16,26,64,.10);--line-strong:rgba(16,26,64,.20);
  --card:rgba(255,255,255,.86);--card-2:rgba(16,26,64,.035);--panel:#ffffff;
  --shadow:0 24px 60px -44px rgba(16,26,64,.55);
  --ring:0 0 0 3px rgba(122,141,255,.22);
}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;min-height:100vh;background:var(--bg);color:var(--text);
  font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;
  font-size:15px;line-height:1.65;display:flex;flex-direction:column;align-items:center;
}
body::before{
  content:"";position:fixed;inset:0;z-index:-2;pointer-events:none;
  background:
    radial-gradient(900px 520px at 8% -12%,rgba(122,141,255,.34),transparent 62%),
    radial-gradient(760px 460px at 92% -4%,rgba(176,107,255,.28),transparent 60%),
    radial-gradient(820px 520px at 50% 112%,rgba(53,214,192,.16),transparent 62%);
}
body::after{
  content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;opacity:.35;
  background-image:linear-gradient(rgba(255,255,255,.035) 1px,transparent 1px),linear-gradient(90deg,rgba(255,255,255,.035) 1px,transparent 1px);
  background-size:64px 64px;
  -webkit-mask-image:radial-gradient(ellipse at 50% 0%,#000 18%,transparent 76%);
  mask-image:radial-gradient(ellipse at 50% 0%,#000 18%,transparent 76%);
}
html[data-theme=light] body::before{opacity:.5}
html[data-theme=light] body::after{
  opacity:.55;
  background-image:linear-gradient(rgba(16,26,64,.05) 1px,transparent 1px),linear-gradient(90deg,rgba(16,26,64,.05) 1px,transparent 1px);
}
[hidden]{display:none!important}
a{color:inherit;text-decoration:none}
p{margin:0}
button{font:inherit}
::selection{background:rgba(122,141,255,.4)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

.wrap{width:100%;max-width:940px;padding:0 24px}
.topbar{width:100%;max-width:940px;display:flex;align-items:center;justify-content:space-between;gap:16px;padding:20px 24px 0}
.brand{display:flex;align-items:center;gap:10px;font-weight:700;font-size:.92rem;letter-spacing:.2px}
.brand .mark{width:30px;height:30px;border-radius:9px;display:grid;place-items:center;background:linear-gradient(135deg,var(--accent),var(--accent-2));box-shadow:0 10px 22px -12px rgba(122,141,255,.95)}
.brand .mark svg{width:17px;height:17px;fill:#fff}
.top-actions{display:flex;align-items:center;gap:8px}
.icon-btn{width:36px;height:36px;border-radius:11px;border:1px solid var(--line);background:var(--card-2);color:var(--muted);display:grid;place-items:center;cursor:pointer;transition:transform .18s,color .18s,border-color .18s;padding:0}
.icon-btn:hover{color:var(--text);border-color:var(--line-strong);transform:translateY(-1px)}
.icon-btn svg{width:17px;height:17px}
.i-sun{display:none}
html[data-theme=light] .i-sun{display:block}
html[data-theme=light] .i-moon{display:none}
.link-btn{font-size:.8rem;color:var(--faint);border:1px solid var(--line);border-radius:10px;padding:7px 13px;transition:.18s}
.link-btn:hover{color:var(--text);border-color:var(--line-strong);background:var(--card-2)}

.hero{text-align:center;padding:54px 0 36px}
.hero h1{margin:0 0 14px;font-size:clamp(1.95rem,5.2vw,3rem);line-height:1.14;font-weight:800;letter-spacing:-.02em}
.hero h1 .grad{background:linear-gradient(100deg,#8fa2ff,#bb8bff 45%,#3fe0c8);-webkit-background-clip:text;background-clip:text;color:transparent}
html[data-theme=light] .hero h1 .grad{background:linear-gradient(100deg,#4f66e0,#8b4fe0 45%,#0f9e8a);-webkit-background-clip:text;background-clip:text}
.hero p{margin:0 auto;max-width:600px;color:var(--muted);font-size:1rem}
.pills{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:22px}
.pill{font-size:.76rem;color:var(--muted);border:1px solid var(--line);background:var(--card-2);padding:4px 12px;border-radius:999px;display:inline-flex;align-items:center;gap:7px}
.pill .dot{width:6px;height:6px;border-radius:50%;background:var(--accent-3);box-shadow:0 0 10px var(--accent-3)}

.card{background:var(--card);border:1px solid var(--line);border-radius:var(--radius);box-shadow:var(--shadow);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);padding:22px}
.card + .card,.section{margin-top:18px}

.tabs{display:inline-flex;gap:4px;padding:4px;border-radius:15px;background:var(--card-2);border:1px solid var(--line);margin-bottom:20px;max-width:100%;overflow-x:auto;scrollbar-width:none}
.tabs::-webkit-scrollbar{display:none}
.tab{appearance:none;border:0;background:transparent;color:var(--muted);font-size:.86rem;font-weight:600;padding:9px 15px;border-radius:10px;cursor:pointer;display:inline-flex;align-items:center;gap:7px;white-space:nowrap;transition:background .2s,color .2s}
.tab:hover{color:var(--text)}
.tab[aria-selected=true]{color:#fff;background:linear-gradient(135deg,rgba(122,141,255,.95),rgba(176,107,255,.9));box-shadow:0 10px 24px -16px rgba(122,141,255,1)}
.tab .tab-ico{font-size:.95rem;line-height:1}

.panel[hidden]{display:none}
.field{position:relative}
.field input{width:100%;padding:15px 48px 15px 16px;border-radius:14px;border:1px solid var(--line-strong);background:var(--card-2);color:var(--text);font:inherit;font-size:.94rem;outline:none;transition:border-color .18s,box-shadow .18s,background .18s}
.field input::placeholder{color:var(--faint)}
.field input:focus{border-color:rgba(122,141,255,.65);box-shadow:var(--ring);background:rgba(122,141,255,.06)}
.clear-btn{position:absolute;right:8px;top:50%;transform:translateY(-50%);width:30px;height:30px;border:0;border-radius:9px;background:transparent;color:var(--faint);cursor:pointer;display:none;place-items:center;font-size:17px;line-height:1;padding:0}
.clear-btn:hover{color:var(--text);background:var(--card-2)}
.field.filled .clear-btn{display:grid}

.row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;margin-top:14px}
.btn{appearance:none;border:0;font-weight:600;border-radius:12px;padding:12px 20px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:8px;transition:transform .18s,box-shadow .18s,background .18s,border-color .18s;text-decoration:none;white-space:nowrap;font-size:.9rem}
.btn:disabled{opacity:.6;cursor:progress}
.btn-primary{color:#fff;background:linear-gradient(135deg,#7a8dff,#a06bff);box-shadow:0 14px 30px -18px rgba(122,141,255,.95)}
.btn-primary:not(:disabled):hover{transform:translateY(-2px);box-shadow:0 18px 34px -18px rgba(122,141,255,1)}
.btn-ghost{color:var(--text);background:var(--card-2);border:1px solid var(--line)}
.btn-ghost:not(:disabled):hover{border-color:var(--line-strong);background:rgba(122,141,255,.1)}
.btn-sm{padding:8px 14px;font-size:.8rem;border-radius:10px}
.btn .spin{width:14px;height:14px;border-radius:50%;border:2px solid rgba(255,255,255,.35);border-top-color:#fff;animation:spin .7s linear infinite;display:none}
.btn.is-busy .spin{display:block}
.hint{color:var(--faint);font-size:.78rem}

.examples{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px;align-items:center}
.examples .label{color:var(--faint);font-size:.76rem}
.chip{font-size:.76rem;color:var(--muted);background:var(--card-2);border:1px solid var(--line);padding:5px 11px;border-radius:999px;cursor:pointer;transition:.16s}
.chip:hover{color:var(--text);border-color:rgba(122,141,255,.5);background:rgba(122,141,255,.1)}

.results{margin-top:18px}
.results-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px;flex-wrap:wrap;margin-bottom:14px}
.results-titles{min-width:0}
.res-title{font-size:1.02rem;font-weight:700;margin:0;display:flex;align-items:center;gap:9px;flex-wrap:wrap;overflow-wrap:anywhere}
.res-sub{color:var(--faint);font-size:.79rem;margin:3px 0 0;overflow-wrap:anywhere}
.tag-chip{font-size:.72rem;font-weight:600;color:#bcd0ff;background:rgba(122,141,255,.16);border:1px solid rgba(122,141,255,.35);padding:1px 9px;border-radius:999px}
html[data-theme=light] .tag-chip{color:#3b54a8}
.filter{width:100%;margin-bottom:12px;padding:10px 14px;border-radius:11px;border:1px solid var(--line);background:var(--card-2);color:var(--text);font:inherit;font-size:.84rem;outline:none}
.filter:focus{border-color:rgba(122,141,255,.55);box-shadow:var(--ring)}
.assets{display:flex;flex-direction:column;gap:8px;max-height:min(54vh,520px);overflow:auto;padding-right:4px}
.asset{display:flex;align-items:center;gap:12px;padding:11px 13px;border-radius:14px;border:1px solid var(--line);background:var(--card-2);transition:border-color .16s,background .16s}
.asset:hover{border-color:rgba(122,141,255,.42);background:rgba(122,141,255,.07)}
.asset-ico{flex:0 0 auto;width:38px;height:38px;border-radius:11px;display:grid;place-items:center;font-size:18px;background:rgba(122,141,255,.13);border:1px solid rgba(122,141,255,.22)}
.asset-main{flex:1 1 auto;min-width:0}
.asset-name{font-weight:600;font-size:.88rem;overflow-wrap:anywhere}
.asset-meta{color:var(--faint);font-size:.74rem;margin-top:2px;overflow-wrap:anywhere}
.asset-actions{flex:0 0 auto;display:flex;gap:8px}

.state{display:flex;flex-direction:column;align-items:center;gap:8px;padding:34px 12px;color:var(--faint);text-align:center}
.state-ico{font-size:26px;line-height:1}
.state-title{font-weight:600;color:var(--muted);font-size:.88rem}
.state-desc{font-size:.78rem;max-width:420px}
.spinner{width:26px;height:26px;border-radius:50%;border:2.5px solid rgba(122,141,255,.25);border-top-color:var(--accent);animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}

.section h2{font-size:1.02rem;margin:0 0 16px;display:flex;align-items:center;gap:10px;font-weight:700}
.section h2 .ico{width:28px;height:28px;border-radius:9px;display:grid;place-items:center;background:rgba(122,141,255,.14);border:1px solid rgba(122,141,255,.25);font-size:14px}
.steps{display:grid;gap:14px}
.step{display:grid;grid-template-columns:auto 1fr;gap:11px;align-items:start}
.step .num{width:24px;height:24px;border-radius:8px;font-size:.72rem;font-weight:700;display:grid;place-items:center;color:#fff;background:linear-gradient(135deg,var(--accent),var(--accent-2));margin-top:2px}
.step b{display:block;font-size:.88rem}
.step span{color:var(--muted);font-size:.82rem}
.step code,.faq-body code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em;background:rgba(122,141,255,.13);border:1px solid var(--line);border-radius:5px;padding:0 4px}

details.faq{border:1px solid var(--line);border-radius:13px;background:var(--card-2);padding:0 14px;margin-bottom:8px}
details.faq summary{cursor:pointer;padding:12px 0;font-size:.86rem;font-weight:600;list-style:none;display:flex;justify-content:space-between;gap:10px}
details.faq summary::-webkit-details-marker{display:none}
details.faq summary::after{content:"+";color:var(--faint);font-weight:400}
details.faq[open] summary::after{content:"−"}
details.faq .faq-body{color:var(--muted);font-size:.82rem;padding:0 0 13px;line-height:1.8}
details.faq[open]{border-color:rgba(122,141,255,.35)}
.about p{margin:0 0 .55rem}
.about p:last-child{margin-bottom:0}

.foot{width:100%;max-width:940px;display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center;color:var(--faint);font-size:.76rem;padding:34px 24px 40px}
.foot .sep{opacity:.5}
.foot a{text-decoration:underline;text-underline-offset:2px}
.foot a:hover{color:var(--muted)}

.toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,18px);opacity:0;pointer-events:none;background:rgba(12,18,36,.95);color:#fff;border:1px solid var(--line-strong);border-radius:12px;padding:11px 18px;font-size:.84rem;box-shadow:0 22px 44px -22px #000;transition:opacity .24s,transform .24s;z-index:60;max-width:calc(100vw - 40px);text-align:center}
.toast.show{opacity:1;transform:translate(-50%,0)}
.toast.err{border-color:rgba(255,107,129,.55)}
.clip-helper{position:fixed;top:0;left:0;opacity:0;pointer-events:none}

.modal{position:fixed;inset:0;z-index:70;display:grid;place-items:center;padding:18px;background:rgba(4,8,18,.62);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}
.modal-card{width:100%;max-width:470px;background:var(--panel);border:1px solid var(--line-strong);border-radius:18px;box-shadow:0 30px 70px -30px #000;padding:22px}
.modal-card h3{margin:0 0 8px;font-size:1rem}
.modal-card p{margin:0 0 14px;color:var(--muted);font-size:.82rem;line-height:1.7}
.modal-card input{width:100%;padding:12px 14px;border-radius:11px;border:1px solid var(--line-strong);background:var(--card-2);color:var(--text);font:inherit;font-size:.84rem;outline:none}
.modal-card input:focus{border-color:rgba(122,141,255,.65);box-shadow:var(--ring)}
.modal-actions{display:flex;justify-content:flex-end;margin-top:14px}

@media (max-width:640px){
  .wrap{padding:0 14px}
  .topbar{padding:14px 14px 0}
  .hero{padding:36px 0 26px}
  .card{padding:16px}
  .asset{flex-wrap:wrap}
  .asset-actions{width:100%;justify-content:flex-end}
  .assets{max-height:none}
  .foot{padding:26px 14px 34px}
}
@media (prefers-reduced-motion:reduce){
  *{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important}
}
`;

var CSS_APP = `
.hero + main{padding-bottom:18px}
`;

var CSS_AUTH = `
body{align-items:center;justify-content:center;padding:24px}
.auth{width:100%;max-width:410px;display:flex;flex-direction:column;align-items:center;gap:18px}
.auth-card{width:100%;background:var(--card);border:1px solid var(--line);border-radius:22px;box-shadow:var(--shadow);backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px);padding:30px 26px 26px;text-align:center}
.auth-badge{width:52px;height:52px;border-radius:15px;margin:0 auto 18px;display:grid;place-items:center;background:rgba(122,141,255,.16);border:1px solid rgba(122,141,255,.35);color:#a9b8ff}
.auth-badge svg{width:23px;height:23px}
.auth-card h1{font-size:1.22rem;margin:0 0 8px;font-weight:700}
.auth-sub{color:var(--muted);font-size:.84rem;line-height:1.75;margin:0 0 20px}
.err{margin:0 0 16px;padding:10px 14px;border-radius:10px;background:rgba(239,68,68,.12);border:1px solid rgba(239,68,68,.35);color:#ffb3bf;font-size:.82rem;text-align:left}
.auth-form{text-align:left}
.auth-form label{display:block;font-size:.8rem;color:var(--muted);margin-bottom:7px}
.auth-field{position:relative}
.auth-field input{width:100%;padding:14px 66px 14px 15px;border-radius:13px;border:1px solid var(--line-strong);background:var(--card-2);color:var(--text);font:inherit;font-size:.95rem;outline:none;transition:border-color .18s,box-shadow .18s}
.auth-field input:focus{border-color:rgba(122,141,255,.65);box-shadow:var(--ring)}
.auth-eye{position:absolute;right:6px;top:50%;transform:translateY(-50%);border:0;background:transparent;color:var(--faint);font-size:.76rem;cursor:pointer;padding:7px 10px;border-radius:8px}
.auth-eye:hover{color:var(--text);background:var(--card-2)}
.auth-submit{width:100%;margin-top:14px;padding:13px}
.auth-foot{color:var(--faint);font-size:.73rem;line-height:1.8;margin:18px 0 0}
.auth-brand{color:var(--faint);font-size:.75rem;letter-spacing:.4px}
`;

var AUTH_JS = `(function(){var b=document.getElementById('toggle'),i=document.getElementById('pw');if(!b||!i)return;b.addEventListener('click',function(){var show=i.type==='password';i.type=show?'text':'password';b.textContent=show?'隐藏':'显示';b.setAttribute('aria-label',show?'隐藏密码':'显示密码');});})();`;

var APP_JS = `(function(){
  'use strict';
  var doc = document;
  var root = doc.documentElement;
  var $ = function (id) { return doc.getElementById(id); };
  var el = function (tag, cls, text) {
    var node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };

  /* ---------------- 主题 ---------------- */
  var THEME_KEY = 'ghacc-theme';
  function setTheme(t) {
    root.setAttribute('data-theme', t);
    try { localStorage.setItem(THEME_KEY, t); } catch (e) {}
  }
  try {
    var saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') root.setAttribute('data-theme', saved);
  } catch (e) {}
  var themeBtn = $('themeBtn');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      setTheme(root.getAttribute('data-theme') === 'light' ? 'dark' : 'light');
    });
  }

  /* ---------------- 轻提示 ---------------- */
  var toastEl = $('toast');
  var toastTimer = 0;
  function toast(msg, isErr) {
    if (!toastEl) return;
    toastEl.textContent = String(msg);
    toastEl.className = 'toast show' + (isErr ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.className = 'toast'; }, 2800);
  }

  /* ---------------- 标签页 ---------------- */
  var TABS = [
    { tab: 'tabRelease', panel: 'panelRelease', input: 'inpRelease', api: '/api/release?url=', kind: 'release' },
    { tab: 'tabRaw', panel: 'panelRaw', input: 'inpRaw', api: '/api/raw?url=', kind: 'raw' },
    { tab: 'tabRepo', panel: 'panelRepo', input: 'inpRepo', api: '/api/repo?name=', kind: 'repo' }
  ];

  function selectTab(index, focus) {
    for (var i = 0; i < TABS.length; i++) {
      var t = TABS[i];
      var btn = $(t.tab);
      var panel = $(t.panel);
      var on = i === index;
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
      panel.hidden = !on;
      if (on && focus) $(t.input).focus();
    }
  }

  for (var ti = 0; ti < TABS.length; ti++) {
    (function (idx) {
      var btn = $(TABS[idx].tab);
      btn.addEventListener('click', function () { selectTab(idx); });
      btn.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        var next = e.key === 'ArrowRight' ? (idx + 1) % TABS.length : (idx + TABS.length - 1) % TABS.length;
        selectTab(next, true);
      });
    })(ti);
  }

  /* ---------------- 输入框辅助 ---------------- */
  function syncFilled(input) {
    var field = input.parentNode;
    if (field && field.classList) field.classList.toggle('filled', !!input.value);
  }

  for (var vi = 0; vi < TABS.length; vi++) {
    (function (t) {
      var input = $(t.input);
      input.addEventListener('input', function () { syncFilled(input); });
      syncFilled(input);
    })(TABS[vi]);
  }

  var clears = doc.querySelectorAll('[data-clear]');
  for (var ci = 0; ci < clears.length; ci++) {
    (function (btn) {
      btn.addEventListener('click', function () {
        var input = $(btn.getAttribute('data-clear'));
        if (!input) return;
        input.value = '';
        syncFilled(input);
        input.focus();
      });
    })(clears[ci]);
  }

  var chips = doc.querySelectorAll('.chip');
  for (var qi = 0; qi < chips.length; qi++) {
    (function (chip) {
      chip.addEventListener('click', function () {
        var idx = Number(chip.getAttribute('data-tab')) || 0;
        var fill = chip.getAttribute('data-fill') || '';
        selectTab(idx);
        var input = $(TABS[idx].input);
        input.value = fill;
        syncFilled(input);
        input.focus();
      });
    })(chips[qi]);
  }

  /* ---------------- 结果渲染 ---------------- */
  var LAST = { items: [], rows: [], sub: '' };

  var EXT_ICONS = {
    zip: '📦', gz: '📦', tgz: '📦', tar: '📦', '7z': '📦', rar: '📦', xz: '📦', bz2: '📦',
    exe: '🪟', msi: '🪟', msix: '🪟', dll: '🧩',
    dmg: '🍎', pkg: '🍎', app: '🍎',
    deb: '🐧', rpm: '🐧', apk: '🐧', appimage: '🐧',
    js: '📜', mjs: '📜', ts: '📜', json: '🧾', yml: '🧾', yaml: '🧾', toml: '🧾',
    md: '📝', txt: '📄', log: '📄', csv: '📊', pdf: '📕',
    png: '🖼', jpg: '🖼', jpeg: '🖼', gif: '🖼', svg: '🖼', webp: '🖼', ico: '🖼',
    mp4: '🎬', mkv: '🎬', mp3: '🎵', wav: '🎵',
    iso: '💿', jar: '☕', whl: '🐍', py: '🐍', wasm: '⚙️', bin: '⚙️', sh: '⌨️'
  };

  function extOf(name) {
    var base = String(name || '').split('/').pop();
    var dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
  }

  function iconFor(name) {
    return EXT_ICONS[extOf(name)] || '📄';
  }

  function fmtSize(n) {
    var v = Number(n);
    if (!isFinite(v) || v <= 0) return '';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v = v / 1024; i++; }
    var out = i === 0 ? String(Math.round(v)) : (v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.round(v)));
    return out + ' ' + units[i];
  }

  function fmtStars(n) {
    var v = Number(n) || 0;
    if (v >= 1000) return (v / 1000).toFixed(1).replace('.0', '') + 'k';
    return String(v);
  }

  function absUrl(u) {
    try { return new URL(u, location.href).href; } catch (e) { return String(u); }
  }

  function stateBox(emoji, title, desc) {
    var box = el('div', 'state');
    box.appendChild(el('div', 'state-ico', emoji));
    if (title) box.appendChild(el('div', 'state-title', title));
    if (desc) box.appendChild(el('div', 'state-desc', desc));
    return box;
  }

  function showResults(title, sub) {
    LAST.sub = sub;
    $('resTitle').textContent = title;
    $('resSub').textContent = sub;
    $('results').hidden = false;
  }

  function assetRow(item) {
    var row = el('div', 'asset');
    var ico = el('div', 'asset-ico', iconFor(item.name));
    ico.setAttribute('aria-hidden', 'true');
    row.appendChild(ico);

    var main = el('div', 'asset-main');
    main.appendChild(el('div', 'asset-name', item.name));
    var meta = [];
    if (item.size) meta.push(fmtSize(item.size));
    if (item.note) meta.push(item.note);
    var ext = extOf(item.name);
    if (ext) meta.push(ext.toUpperCase());
    main.appendChild(el('div', 'asset-meta', meta.join(' · ')));
    row.appendChild(main);

    var actions = el('div', 'asset-actions');
    var dl = el('a', 'btn btn-sm btn-primary', '下载');
    dl.href = item.url;
    dl.setAttribute('download', '');
    actions.appendChild(dl);

    var cp = el('button', 'btn btn-sm btn-ghost', '复制');
    cp.type = 'button';
    cp.setAttribute('aria-label', '复制 ' + item.name + ' 的下载链接');
    cp.addEventListener('click', function () { copy(absUrl(item.url)); });
    actions.appendChild(cp);

    row.appendChild(actions);
    return row;
  }

  function render(kind, d) {
    var items = [];
    var title = '';
    var sub = '';

    if (kind === 'release') {
      var list = Array.isArray(d.assets) ? d.assets : [];
      var total = 0;
      for (var i = 0; i < list.length; i++) {
        var a = list[i];
        if (!a || !a.url) continue;
        var size = Number(a.size) || 0;
        total += size;
        items.push({ name: a.name || 'download', size: size, url: a.url, note: a.source ? '源码包' : '' });
      }
      title = d.repo || 'Release';
      var bits = [];
      if (d.tag) bits.push(d.tag);
      if (d.source_only) {
        bits.push('未上传附件 · 已列出自动生成的源码包');
      } else {
        bits.push(items.length + ' 个附件');
        if (total > 0) bits.push('共 ' + fmtSize(total));
      }
      sub = bits.join(' · ');
    } else if (kind === 'raw') {
      items.push({ name: d.filename || 'file', size: 0, url: d.url, note: '单文件' });
      title = d.filename || 'Raw 文件';
      var rb = [];
      if (d.repo) rb.push(d.repo);
      if (d.ref) rb.push('分支 ' + d.ref);
      sub = rb.join(' · ') || '文件直链';
    } else {
      var repoFull = String(d.repo || 'repo');
      var shortName = repoFull.split('/')[1] || 'repo';
      items.push({ name: shortName + '-' + (d.branch || 'main') + '.zip', size: 0, url: d.url, note: '源码压缩包' });
      title = repoFull;
      var bb = [];
      if (d.branch) bb.push('分支 ' + d.branch);
      if (d.stars) bb.push('⭐ ' + fmtStars(d.stars));
      if (d.size) bb.push('约 ' + fmtSize(d.size));
      sub = bb.join(' · ');
    }

    LAST.items = items;
    LAST.rows = [];

    var box = $('assets');
    box.textContent = '';
    if (!items.length) {
      box.appendChild(stateBox('📭', '没有可下载的文件', kind === 'release' ? '这个 Release 还没有上传附件，可以改用「仓库 ZIP」下载源码。' : '没有解析到可下载链接。'));
    } else {
      for (var k = 0; k < items.length; k++) {
        var row = assetRow(items[k]);
        box.appendChild(row);
        LAST.rows.push({ node: row, name: items[k].name });
      }
    }

    $('filter').value = '';
    $('filter').hidden = items.length <= 8;
    $('copyAll').disabled = items.length === 0;
    showResults(title, sub);
  }

  function showLoading() {
    $('results').hidden = false;
    $('resTitle').textContent = '正在获取资源…';
    $('resSub').textContent = '正在向 GitHub 拉取信息，请稍候';
    $('filter').hidden = true;
    $('copyAll').disabled = true;
    var box = $('assets');
    box.textContent = '';
    var st = el('div', 'state');
    st.appendChild(el('div', 'spinner'));
    st.appendChild(el('div', 'state-title', '获取中'));
    box.appendChild(st);
    LAST.items = [];
    LAST.rows = [];
  }

  function showError(msg) {
    $('results').hidden = false;
    $('resTitle').textContent = '获取失败';
    $('resSub').textContent = msg;
    $('filter').hidden = true;
    $('copyAll').disabled = true;
    var box = $('assets');
    box.textContent = '';
    box.appendChild(stateBox('⚠️', '没有获取到资源', msg));
    LAST.items = [];
    LAST.rows = [];
  }

  function showExpired() {
    $('results').hidden = false;
    $('resTitle').textContent = '验证已过期';
    $('resSub').textContent = '访问凭证已失效，重新验证后即可继续';
    $('filter').hidden = true;
    $('copyAll').disabled = true;
    var box = $('assets');
    box.textContent = '';
    var st = stateBox('🔒', '需要重新验证', '');
    var link = el('a', 'btn btn-sm btn-primary', '去验证');
    link.href = '/';
    st.appendChild(link);
    box.appendChild(st);
    LAST.items = [];
    LAST.rows = [];
  }

  /* ---------------- 复制 ---------------- */
  function fallbackCopy(text) {
    var ta = doc.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'clip-helper';
    doc.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = doc.execCommand('copy'); } catch (e) { ok = false; }
    doc.body.removeChild(ta);
    if (ok) toast('链接已复制');
    else openCopyModal(text);
  }

  function copy(text) {
    if (!text) { toast('没有可复制的内容', true); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('链接已复制'); }, function () { fallbackCopy(text); });
    } else {
      fallbackCopy(text);
    }
  }

  var copyBox = $('copyBox');
  var copyInput = $('copyInput');

  function openCopyModal(text) {
    if (!copyBox || !copyInput) { toast('复制失败，请手动选择链接', true); return; }
    copyInput.value = text;
    copyBox.hidden = false;
    copyInput.focus();
    copyInput.select();
  }

  function closeCopyModal() {
    if (copyBox) copyBox.hidden = true;
  }

  var copyClose = $('copyClose');
  if (copyClose) copyClose.addEventListener('click', closeCopyModal);
  if (copyBox) {
    copyBox.addEventListener('click', function (e) {
      if (e.target === copyBox) closeCopyModal();
    });
  }
  doc.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') closeCopyModal();
  });

  var copyAll = $('copyAll');
  if (copyAll) {
    copyAll.addEventListener('click', function () {
      if (!LAST.items.length) { toast('还没有可复制的链接', true); return; }
      var lines = [];
      for (var i = 0; i < LAST.items.length; i++) lines.push(absUrl(LAST.items[i].url));
      copy(lines.join(String.fromCharCode(10)));
    });
  }

  /* ---------------- 筛选 ---------------- */
  var filterEl = $('filter');
  if (filterEl) {
    filterEl.addEventListener('input', function () {
      var q = String(filterEl.value || '').trim().toLowerCase();
      var shown = 0;
      for (var i = 0; i < LAST.rows.length; i++) {
        var r = LAST.rows[i];
        var hit = !q || r.name.toLowerCase().indexOf(q) !== -1;
        r.node.hidden = !hit;
        if (hit) shown++;
      }
      $('resSub').textContent = q ? ('筛选出 ' + shown + ' / ' + LAST.rows.length + ' 个文件') : LAST.sub;
    });
  }

  /* ---------------- 请求 ---------------- */
  var busy = false;

  function setBusy(btn, on) {
    btn.classList.toggle('is-busy', on);
    btn.disabled = on;
    var label = btn.querySelector('.btn-text');
    if (label) label.textContent = on ? '获取中…' : (btn.getAttribute('data-label') || '获取');
  }

  function submit(idx) {
    if (busy) return;
    var t = TABS[idx];
    var input = $(t.input);
    var value = String(input.value || '').trim();
    if (!value) {
      toast('请先填入链接', true);
      input.focus();
      return;
    }
    if (value.length > 500) {
      toast('链接太长了，请检查一下', true);
      return;
    }
    run(t, value);
  }

  async function run(t, value) {
    var form = $(t.panel);
    var btn = form.querySelector('button[type=submit]');
    busy = true;
    if (btn) setBusy(btn, true);
    showLoading();

    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 30000);

    try {
      var res = await fetch(t.api + encodeURIComponent(value), {
        signal: ctrl.signal,
        headers: { 'Accept': 'application/json' }
      });
      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }

      if (res.status === 401) { showExpired(); return; }
      if (!data) throw new Error('服务器返回了无法解析的内容');
      if (!data.success) throw new Error(data.error || '请求失败');

      render(t.kind, data);
    } catch (e) {
      var msg = e && e.name === 'AbortError' ? '请求超时，请重试' : (e && e.message ? e.message : '请求失败');
      showError(msg);
      toast(msg, true);
    } finally {
      clearTimeout(timer);
      busy = false;
      if (btn) setBusy(btn, false);
    }
  }

  for (var fi = 0; fi < TABS.length; fi++) {
    (function (idx) {
      var form = $(TABS[idx].panel);
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        submit(idx);
      });
    })(fi);
  }

  selectTab(0);
})();`;

function buildHtml(nonce, authEnabled) {
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="color-scheme" content="dark light">
<meta name="description" content="通过 Cloudflare Workers 全球边缘网络加速 GitHub Release、Raw 文件与仓库源码下载">
<title>GitHub 加速下载</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%237a8dff'/%3E%3Cpath d='M35 9 19 36h12l-2 19 17-28H33l2-18z' fill='%23fff'/%3E%3C/svg%3E">
<style nonce="${nonce}">${CSS_TOKENS}${CSS_APP}</style>
</head>
<body>
<div class="topbar">
  <div class="brand">
    <span class="mark" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M13 2 4.5 13.5H11l-1.2 8.5L19.5 10H13l1-8z"/></svg></span>
    <span>GitHub 加速下载</span>
  </div>
  <div class="top-actions">
    <button class="icon-btn" id="themeBtn" type="button" aria-label="切换深浅主题" title="切换深浅主题">
      <svg class="i-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>
      <svg class="i-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
    </button>
    ${authEnabled ? '<a class="link-btn" href="/__logout">退出</a>' : ''}
  </div>
</div>

<header class="hero">
  <h1>让 GitHub 下载 <span class="grad">快人一步</span></h1>
  <p>Release 附件、Raw 文件、仓库源码，一键走 Cloudflare 全球边缘节点，流式转发不落盘。</p>
  <div class="pills">
    <span class="pill"><i class="dot"></i>全球边缘加速</span>
    <span class="pill"><i class="dot"></i>支持断点续传</span>
    <span class="pill"><i class="dot"></i>无损原始文件</span>
  </div>
</header>

<main class="wrap">
  <section class="card" aria-label="下载入口">
    <div class="tabs" role="tablist" aria-label="选择下载方式">
      <button class="tab" id="tabRelease" type="button" role="tab" aria-selected="true" aria-controls="panelRelease" tabindex="0"><span class="tab-ico" aria-hidden="true">🚀</span>Release 下载</button>
      <button class="tab" id="tabRaw" type="button" role="tab" aria-selected="false" aria-controls="panelRaw" tabindex="-1"><span class="tab-ico" aria-hidden="true">📄</span>Raw 文件</button>
      <button class="tab" id="tabRepo" type="button" role="tab" aria-selected="false" aria-controls="panelRepo" tabindex="-1"><span class="tab-ico" aria-hidden="true">🗂️</span>仓库 ZIP</button>
    </div>

    <form class="panel" id="panelRelease" role="tabpanel" aria-labelledby="tabRelease" novalidate>
      <label class="sr-only" for="inpRelease">Release 链接</label>
      <div class="field">
        <input id="inpRelease" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/repo/releases/latest">
        <button class="clear-btn" type="button" data-clear="inpRelease" aria-label="清空">×</button>
      </div>
      <div class="row">
        <button class="btn btn-primary" type="submit" data-label="获取下载资源"><span class="spin" aria-hidden="true"></span><span class="btn-text">获取下载资源</span></button>
        <span class="hint">支持 latest / tag / download 直链，也可只填 owner/repo</span>
      </div>
      <div class="examples">
        <span class="label">试试</span>
        <button class="chip" type="button" data-tab="0" data-fill="https://github.com/microsoft/vscode/releases/latest">vscode</button>
        <button class="chip" type="button" data-tab="0" data-fill="https://github.com/nodejs/node/releases/latest">node</button>
        <button class="chip" type="button" data-tab="0" data-fill="https://github.com/curl/curl/releases/tag/curl-8_4_0">tag 版本</button>
        <button class="chip" type="button" data-tab="0" data-fill="microsoft/vscode">owner/repo</button>
      </div>
    </form>

    <form class="panel" id="panelRaw" role="tabpanel" aria-labelledby="tabRaw" novalidate hidden>
      <label class="sr-only" for="inpRaw">文件链接</label>
      <div class="field">
        <input id="inpRaw" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://github.com/owner/repo/blob/main/path/file.ext">
        <button class="clear-btn" type="button" data-clear="inpRaw" aria-label="清空">×</button>
      </div>
      <div class="row">
        <button class="btn btn-primary" type="submit" data-label="获取文件链接"><span class="spin" aria-hidden="true"></span><span class="btn-text">获取文件链接</span></button>
        <span class="hint">blob 链接与 raw.githubusercontent.com 链接都支持</span>
      </div>
      <div class="examples">
        <span class="label">试试</span>
        <button class="chip" type="button" data-tab="1" data-fill="https://github.com/microsoft/vscode/blob/main/package.json">package.json</button>
        <button class="chip" type="button" data-tab="1" data-fill="https://raw.githubusercontent.com/nodejs/node/main/README.md">raw 直链</button>
      </div>
    </form>

    <form class="panel" id="panelRepo" role="tabpanel" aria-labelledby="tabRepo" novalidate hidden>
      <label class="sr-only" for="inpRepo">仓库名</label>
      <div class="field">
        <input id="inpRepo" type="text" autocomplete="off" spellcheck="false" placeholder="owner/repo，例如 microsoft/vscode">
        <button class="clear-btn" type="button" data-clear="inpRepo" aria-label="清空">×</button>
      </div>
      <div class="row">
        <button class="btn btn-primary" type="submit" data-label="下载 ZIP"><span class="spin" aria-hidden="true"></span><span class="btn-text">下载 ZIP</span></button>
        <span class="hint">自动识别默认分支，也支持完整仓库链接与 /tree/分支</span>
      </div>
      <div class="examples">
        <span class="label">试试</span>
        <button class="chip" type="button" data-tab="2" data-fill="microsoft/vscode">microsoft/vscode</button>
        <button class="chip" type="button" data-tab="2" data-fill="curl/curl">curl/curl</button>
      </div>
    </form>
  </section>

  <section class="card results" id="results" hidden aria-live="polite">
    <div class="results-head">
      <div class="results-titles">
        <h2 class="res-title" id="resTitle">结果</h2>
        <p class="res-sub" id="resSub"></p>
      </div>
      <button class="btn btn-sm btn-ghost" id="copyAll" type="button">复制全部链接</button>
    </div>
    <input class="filter" id="filter" type="search" placeholder="筛选文件名…" aria-label="筛选文件名" hidden>
    <div class="assets" id="assets"></div>
  </section>

  <section class="card section">
    <h2><span class="ico" aria-hidden="true">🧭</span>使用指南</h2>
    <div class="steps">
      <div class="step"><span class="num">1</span><div><b>Release 下载</b><span>下载项目发布版附件，如 <code>.zip</code>、<code>.tar.gz</code>、<code>.exe</code>、<code>.dmg</code>。</span></div></div>
      <div class="step"><span class="num">2</span><div><b>Raw 文件</b><span>下载仓库中的单个文件，粘贴 <code>blob</code> 链接即可，也接受 <code>raw.githubusercontent.com</code>。</span></div></div>
      <div class="step"><span class="num">3</span><div><b>仓库 ZIP</b><span>输入 <code>owner/repo</code>，自动识别默认分支并打包整个仓库源码。</span></div></div>
    </div>
  </section>

  <section class="card section">
    <h2><span class="ico" aria-hidden="true">💬</span>常见问题</h2>
    <details class="faq">
      <summary>为什么要用这个工具？</summary>
      <div class="faq-body">国内直连 GitHub 下载速度慢且容易中断。本工具通过 Cloudflare Workers 的全球边缘节点代理下载，边下边传，通常能显著提速。</div>
    </details>
    <details class="faq">
      <summary>支持哪些链接格式？</summary>
      <div class="faq-body">Release：<code>releases/latest</code>、<code>releases/tag/v1.0.0</code>、<code>releases/download/...</code>，或直接填 <code>owner/repo</code>。<br>Raw：<code>github.com/o/r/blob/分支/路径</code>、<code>github.com/o/r/raw/分支/路径</code>、<code>raw.githubusercontent.com/...</code>。<br>仓库：<code>owner/repo</code>、完整仓库链接、带 <code>/tree/分支</code> 的链接。</div>
    </details>
    <details class="faq">
      <summary>下载失败怎么办？</summary>
      <div class="faq-body">先确认链接正确、仓库为公开仓库；再检查 GitHub API 配额（未配置 <code>GITHUB_TOKEN</code> 时每小时 60 次）。大文件偶发失败可以直接重试，支持 Range 断点续传。</div>
    </details>
    <details class="faq">
      <summary>能下载私有仓库吗？</summary>
      <div class="faq-body">不能。本工具只代理 GitHub 公开资源，私有仓库请使用 GitHub CLI 或登录后下载。</div>
    </details>
    <details class="faq">
      <summary>下载的文件和原始文件一样吗？</summary>
      <div class="faq-body">完全一致。代理层请求上游时声明 <code>identity</code> 编码并剥离可能冲突的压缩头，文件内容与原始文件逐字节相同，不会二次压缩或改写。</div>
    </details>
    <details class="faq">
      <summary>大文件会超时或占满内存吗？</summary>
      <div class="faq-body">不会。<code>/proxy</code> 采用流式转发，不把文件读入内存也不落盘，只受 Worker 时长与平台出口带宽限制。</div>
    </details>
    <details class="faq">
      <summary>提示「需要访问密钥」怎么办？</summary>
      <div class="faq-body">站点开启了密钥保护：在页面上验证一次即可（默认 7 天）。下载器（IDM / aria2）不共享浏览器 Cookie，请给链接追加 <code>&amp;key=密钥</code>，或设置请求头 <code>X-Access-Key</code>。</div>
    </details>
  </section>

  <section class="card section">
    <h2><span class="ico" aria-hidden="true">ℹ️</span>关于本工具</h2>
    <div class="faq-body about">
      <p>开源项目，运行在 <b>Cloudflare Workers</b> 之上，通过全球节点代理下载来加速 GitHub 资源的获取。</p>
      <p><b>技术架构：</b>Cloudflare Workers（Serverless）+ GitHub REST API v3</p>
      <p><b>使用限制：</b>GitHub API 未认证请求每小时 60 次，配置 Token 后 5000 次/小时</p>
      <p><b>声明：</b>本工具仅为学习研究用途，请遵守 GitHub 服务条款及相关法律法规，不得用于下载侵权或违法内容。</p>
    </div>
  </section>
</main>

<footer class="foot">
  <span>Powered by Cloudflare Workers</span>
  <span class="sep">·</span>
  <span>仅转发公开资源，不存储文件</span>
  ${authEnabled ? '<span class="sep">·</span><a href="/__logout">退出登录</a>' : ''}
</footer>

<div class="modal" id="copyBox" hidden>
  <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="copyTitle">
    <h3 id="copyTitle">复制链接</h3>
    <p>浏览器阻止了自动复制，请按 Ctrl / ⌘ + C 复制下面的链接。</p>
    <input id="copyInput" type="text" readonly>
    <div class="modal-actions"><button class="btn btn-sm btn-primary" id="copyClose" type="button">完成</button></div>
  </div>
</div>
<div class="toast" id="toast" role="status" aria-live="polite"></div>
<script nonce="${nonce}">${APP_JS}</script>
</body>
</html>`;
}

function loginResponse(next, ttl, error, status, nonce) {
  var action = LOGIN_PATH + '?next=' + encodeURIComponent(next);
  var days = Math.max(1, Math.round(ttl / 86400));
  var errBlock = error ? '<div class="err" role="alert">' + escapeHtml(error) + '</div>' : '';

  var html = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<meta name="color-scheme" content="dark light">
<title>访问验证 · GitHub 加速下载</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%237a8dff'/%3E%3Cpath d='M35 9 19 36h12l-2 19 17-28H33l2-18z' fill='%23fff'/%3E%3C/svg%3E">
<style nonce="${nonce}">${CSS_TOKENS}${CSS_AUTH}</style>
</head>
<body>
<div class="auth">
  <div class="auth-card">
    <div class="auth-badge" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10.5" width="16" height="10.5" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/></svg></div>
    <h1>需要访问密钥</h1>
    <p class="auth-sub">该站点已开启密钥保护，输入正确密钥后即可继续访问。</p>
    ${errBlock}
    <form class="auth-form" method="POST" action="${action}">
      <label for="pw">访问密钥</label>
      <div class="auth-field">
        <input class="sr-only" type="text" name="user" value="access" autocomplete="username" tabindex="-1" aria-hidden="true" readonly>
        <input id="pw" name="pw" type="password" autocomplete="current-password" autofocus required maxlength="200" placeholder="请输入密钥">
        <button class="auth-eye" id="toggle" type="button" aria-label="显示密码">显示</button>
      </div>
      <button class="btn btn-primary auth-submit" type="submit">验证并进入</button>
    </form>
    <p class="auth-foot">验证通过后 ${days} 天内无需重复输入<br>密钥由站长在 Worker 环境变量 <code>ACCESS_KEY</code> 中配置</p>
  </div>
  <div class="auth-brand">GitHub 加速下载</div>
</div>
<script nonce="${nonce}">${AUTH_JS}</script>
</body>
</html>`;

  return new Response(html, {
    status: status || 200,
    headers: htmlHeaders(nonce)
  });
}
