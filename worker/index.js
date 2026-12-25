/**
 * API Hub 后端代理（Cloudflare Workers）
 *
 * 作用：把上游服务商的 API Key 放在服务端，前端只持有你自己设定的
 * 访问令牌（ACCESS_TOKEN），避免把真实 Key 暴露在网页里。
 *
 * 必需的环境变量 / Secrets（在 Cloudflare 控制台或 wrangler 中设置）：
 *   UPSTREAM_API_KEY  上游服务商的真实 API Key（Secret，不要写进代码）
 *   ACCESS_TOKEN      前端访问代理时使用的令牌，自己生成一串随机字符（Secret）
 * 可选：
 *   UPSTREAM_BASE     上游根地址，默认 https://api.deepseek.com
 *                     例：OpenAI https://api.openai.com/v1
 *   ALLOWED_ORIGINS   允许跨域的来源，逗号分隔；默认只允许 GitHub Pages 站点
 *   ALLOWED_MODELS    允许的模型白名单，逗号分隔；留空表示不限制
 *   MAX_TOKENS_CAP    单次输出上限，默认 4096
 *   RATE_LIMIT_PER_MIN 每 IP 每分钟请求上限，默认 30（内存计数，尽力而为）
 *
 * 前端用法：API Base URL 填 https://<你的worker域名>/v1
 *           API Key 填 ACCESS_TOKEN
 */

const DEFAULT_UPSTREAM = 'https://api.deepseek.com';
const DEFAULT_ORIGINS = ['https://winterfog-art.github.io'];
const MAX_BODY_BYTES = 12 * 1024 * 1024; // 含图片 base64 的请求体上限

// 每 IP 限流（单实例内存计数，Workers 多实例下为近似值；
// 需要严格限流请在 Cloudflare 控制台开启 Rate Limiting 规则）
const buckets = new Map();

function rateLimited(ip, limit) {
  const now = Date.now();
  const windowStart = now - 60_000;
  const hits = (buckets.get(ip) || []).filter(t => t > windowStart);
  hits.push(now);
  buckets.set(ip, hits);
  if (buckets.size > 5000) buckets.clear();
  return hits.length > limit;
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = (env.ALLOWED_ORIGINS
    ? env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : DEFAULT_ORIGINS);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
  if (allowed.includes('*')) headers['Access-Control-Allow-Origin'] = '*';
  else if (origin && allowed.includes(origin)) headers['Access-Control-Allow-Origin'] = origin;
  return headers;
}

function jsonResponse(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders }
  });
}

function errorResponse(message, status, extraHeaders) {
  return jsonResponse({ error: { message, type: 'proxy_error' } }, status, extraHeaders);
}

// 常量时间比较，避免令牌被逐字符猜测
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const enc = new TextEncoder();
  const ab = enc.encode(a), bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) diff |= (ab[i % ab.length] || 0) ^ (bb[i % bb.length] || 0);
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    if (path === '/' || path === '/health') {
      return jsonResponse({ ok: true, service: 'api-hub-proxy' }, 200, cors);
    }

    // 只开放两个 OpenAI 兼容端点（带或不带 /v1 前缀都可以）
    const route = path.replace(/^\/v1/, '');
    const isModels = route === '/models' && request.method === 'GET';
    const isChat = route === '/chat/completions' && request.method === 'POST';
    if (!isModels && !isChat) {
      return errorResponse('Not found', 404, cors);
    }

    if (!env.UPSTREAM_API_KEY || !env.ACCESS_TOKEN) {
      return errorResponse('代理尚未配置 UPSTREAM_API_KEY / ACCESS_TOKEN', 503, cors);
    }

    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!safeEqual(token, env.ACCESS_TOKEN)) {
      return errorResponse('访问令牌不正确', 401, cors);
    }

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const limit = parseInt(env.RATE_LIMIT_PER_MIN || '30', 10);
    if (Number.isFinite(limit) && limit > 0 && rateLimited(ip, limit)) {
      return errorResponse('请求太频繁，请稍后再试', 429, cors);
    }

    const upstreamBase = (env.UPSTREAM_BASE || DEFAULT_UPSTREAM).replace(/\/+$/, '');
    const upstreamUrl = upstreamBase + route;

    let body;
    if (isChat) {
      const raw = await request.text();
      if (raw.length > MAX_BODY_BYTES) {
        return errorResponse('请求体过大', 413, cors);
      }
      let payload;
      try { payload = JSON.parse(raw); }
      catch { return errorResponse('请求体不是合法 JSON', 400, cors); }

      if (!payload.model || !Array.isArray(payload.messages)) {
        return errorResponse('缺少 model 或 messages', 400, cors);
      }
      const allowModels = (env.ALLOWED_MODELS || '').split(',').map(s => s.trim()).filter(Boolean);
      if (allowModels.length && !allowModels.includes(payload.model)) {
        return errorResponse('该模型不在允许列表中：' + payload.model, 403, cors);
      }
      const cap = parseInt(env.MAX_TOKENS_CAP || '4096', 10);
      if (Number.isFinite(cap) && cap > 0) {
        payload.max_tokens = Math.min(
          Number.isFinite(payload.max_tokens) ? payload.max_tokens : cap, cap);
      }
      body = JSON.stringify(payload);
    }

    let upstream;
    try {
      upstream = await fetch(upstreamUrl, {
        method: request.method,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + env.UPSTREAM_API_KEY
        },
        body
      });
    } catch (e) {
      return errorResponse('连接上游服务失败：' + e.message, 502, cors);
    }

    // 流式响应直接透传
    const headers = new Headers(cors);
    const contentType = upstream.headers.get('Content-Type');
    if (contentType) headers.set('Content-Type', contentType);
    headers.set('Cache-Control', 'no-store');
    return new Response(upstream.body, { status: upstream.status, headers });
  }
};
