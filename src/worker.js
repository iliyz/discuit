import { lookupWord } from './dict.js';

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });

const STATUSES = new Set(['new', 'known', 'star']);

// ---- 鉴权：/api/* 全部要求 Bearer 口令 ----
// 口令验证顺序：D1 config 表的 SHA-256 哈希（设置页修改后生效）→ env secret APP_TOKEN（初始后备）
async function sha256Hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function auth(req, env) {
  const h = req.headers.get('Authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) return { ok: false, res: json({ error: 'unauthorized' }, 401) };
  const hash = await sha256Hex(token);
  const row = await env.DB.prepare(`SELECT value FROM config WHERE key = 'app_token_hash'`).first().catch(() => null);
  if (row) {
    if (row.value === hash) return { ok: true };
    return { ok: false, res: json({ error: 'unauthorized' }, 401) };
  }
  if (env.APP_TOKEN && token === env.APP_TOKEN) return { ok: true };
  return { ok: false, res: json({ error: 'unauthorized' }, 401) };
}

// ---- 音频代理：GET /audio?word=xxx（公开静态资源，不走 /api 鉴权）----
// 音源优先级与收录时保持一致：D1 里存好的 dictionaryapi mp3 → 无则 fallback 有道 dictvoice
// 缓存：Cloudflare Cache API（caches.default），跨设备共享，30 天；失败响应不缓存，前端走 TTS 兜底
const AUDIO_WORD_RE = /^[a-zA-Z][a-zA-Z'-]{0,63}$/; // 防滥用/路径注入：仅英文字母开头 + 字母/'/-，≤64 字符
const AUDIO_TTL_SECONDS = 2592000; // 30 天

// 缓存 key：/audio 路由与预取函数必须共用同一构造（完整请求 URL），保证预取写入后 /audio 能命中
function audioCacheKey(origin, word) {
  return `${origin}/audio?word=${encodeURIComponent(word)}`;
}

// 按 word 查 D1 构造候选音源列表：dictionaryapi mp3 优先，有道兜底
// D1 里存的 mp3 地址不少已失效（404），所以必须保留有道作为第二候选，而不是二选一
async function resolveAudioUpstreams(env, word) {
  const youdao = `https://dict.youdao.com/dictvoice?type=2&audio=${encodeURIComponent(word)}`;
  const row = await env.DB.prepare('SELECT audio FROM words WHERE word = ?1')
    .bind(word).first().catch(() => null);
  const audio = String(row?.audio || '');
  const candidates = audio.startsWith('http://') || audio.startsWith('https://')
    ? [audio, youdao]
    : [youdao];
  return [...new Set(candidates)]; // 去重：库里若已存有道地址，避免重复请求
}

// 拉取单个上游音频：只接受 res.ok 且 content-type 含 audio 的响应，其余视为失败返回 null
async function fetchAudioResponse(upstreamUrl) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000); // 上游超时 8s（AbortSignal.timeout 兼容性兜底用 AbortController）
  try {
    const res = await fetch(upstreamUrl, { signal: ac.signal });
    if (!res.ok) { await res.body?.cancel().catch(() => {}); return null; }
    const ct = res.headers.get('Content-Type') || '';
    if (!ct.includes('audio')) { await res.body?.cancel().catch(() => {}); return null; }
    return res;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// 按候选顺序依次尝试，首个有效音频即用；全部失败返回 null（不缓存，前端 TTS 兜底）
async function fetchFirstAvailableAudio(env, word) {
  const candidates = await resolveAudioUpstreams(env, word);
  for (const url of candidates) {
    const res = await fetchAudioResponse(url);
    if (res) return res;
  }
  return null;
}

// 把成功拉到的音频包装成可缓存的响应（30 天 + 正确的 Content-Type/Accept-Ranges）
function buildAudioResponse(res) {
  return new Response(res.body, {
    status: res.status,
    headers: {
      'Content-Type': res.headers.get('Content-Type') || 'audio/mpeg',
      'Cache-Control': `public, max-age=${AUDIO_TTL_SECONDS}`,
      'Accept-Ranges': 'bytes',
    },
  });
}

// 收录词条后的后台预取：Cache 里已有则直接跳过（幂等），否则拉上游写入缓存
// 由 ctx.waitUntil 调用，失败静默（不缓存失败，首次点击时 /audio 会再尝试回填）
async function primeAudioCache(env, word, origin) {
  if (!AUDIO_WORD_RE.test(word)) return;
  const cache = caches.default;
  const key = new Request(audioCacheKey(origin, word));
  if (await cache.match(key)) return; // 幂等：已缓存直接跳过
  const res = await fetchFirstAvailableAudio(env, word);
  if (!res) return; // 所有候选都失败，不缓存
  const cached = buildAudioResponse(res);
  await cache.put(key, cached.clone()); // put 会消费响应体，clone 一份再写入
}

// /audio 路由：命中缓存直接返回；未命中回源并回填缓存
async function handleAudioRequest(req, env) {
  const url = new URL(req.url);
  const word = url.searchParams.get('word') || '';
  if (!AUDIO_WORD_RE.test(word)) return new Response('invalid word', { status: 400 });

  const cache = caches.default;
  const key = new Request(audioCacheKey(url.origin, word));
  const hit = await cache.match(key);
  if (hit) return hit;

  const res = await fetchFirstAvailableAudio(env, word);
  if (!res) return new Response('audio unavailable', { status: 502 }); // 所有候选均失败，不缓存，前端 300ms 内走 TTS 兜底
  const cached = buildAudioResponse(res);
  await cache.put(key, cached.clone()); // put 会消费响应体，clone 一份再写入
  return cached;
}

// ---- 路由 ----
export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);

    // 音频代理：公开静态资源，放在 /api/ 判断之前，不经 Bearer 鉴权
    if (url.pathname === '/audio' && req.method === 'GET') {
      return handleAudioRequest(req, env);
    }

    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(req); // 静态资源
    }

    const a = await auth(req, env);
    if (!a.ok) return a.res;

    try {
      const m = url.pathname.match(/^\/api\/words\/(\d+)$/);
      if (url.pathname === '/api/words' && req.method === 'GET')  return listWords(env);
      if (url.pathname === '/api/words' && req.method === 'POST') return addWord(env, req, ctx);
      if (m && req.method === 'PATCH')  return patchWord(env, Number(m[1]), req);
      if (m && req.method === 'DELETE') return deleteWord(env, Number(m[1]));
      if (url.pathname === '/api/password' && req.method === 'POST') return changePassword(env, req);
      if (url.pathname === '/api/settings' && req.method === 'GET') return getSettings(env);
      if (url.pathname === '/api/settings' && req.method === 'PUT') return putSettings(env, req);
      if (url.pathname === '/api/lookup' && req.method === 'GET') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q || q.length > 64) return json({ error: 'invalid q' }, 400);
        // 设置页填的 Azure key 优先（经 X-Translator-Key 头传入，仅存在内存中转发）
        const key = req.headers.get('X-Translator-Key');
        const env2 = key ? { ...env, AZURE_TRANSLATOR_KEY: key } : env;
        return json(await lookupWord(env2, q));
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e?.message || e) }, 500);
    }
  },
};

// ---- handlers ----
const clampInt = (v, lo, hi) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, n));
};

// 记忆模型排序：红标记浮顶 → 未移尾在前 → 记忆层级浅在前 → 最近更新在前
const ORDER_BY = 'ORDER BY (red > 0) ASC, tail ASC, mem ASC, updated_at DESC';

async function listWords(env) {
  const { results } = await env.DB.prepare(`SELECT * FROM words ${ORDER_BY}`).all();
  return json({ words: results });
}

async function addWord(env, req, ctx) {
  const body = await req.json().catch(() => null);
  const word = String(body?.word || '').trim().toLowerCase();
  if (!word || word.length > 64 || /[<>]/.test(word)) return json({ error: 'invalid word' }, 400);

  const info = await env.DB.prepare(
    `INSERT INTO words (word, created_at, updated_at) VALUES (?1, ?2, ?2) ON CONFLICT(word) DO NOTHING`
  ).bind(word, Date.now()).run();

  if (info.meta.changes === 0) return json({ error: 'exists' }, 409);

  // 自动补全翻译/音标/发音，再写回（同样支持 X-Translator-Key 覆盖）
  const key = req.headers.get('X-Translator-Key');
  const env2 = key ? { ...env, AZURE_TRANSLATOR_KEY: key } : env;
  const lk = await lookupWord(env2, word);
  await env.DB.prepare(
    `UPDATE words SET translation = ?1, phonetic = ?2, audio = ?3, definition = ?4, updated_at = ?5 WHERE word = ?6`
  ).bind(lk.translation, lk.phonetic, lk.audio, lk.definition, Date.now(), word).run();

  // 音频后台预取：写入 D1 后触发，用 ctx.waitUntil 挂到事件生命周期上，
  // 绝不 await —— 添加单词的响应时间不被音频预取拖慢；失败静默（首次点击时回填）
  const origin = new URL(req.url).origin;
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(primeAudioCache(env, word, origin).catch(() => {}));
  }

  const row = await env.DB.prepare('SELECT * FROM words WHERE word = ?1').bind(word).first();
  return json({ word: row, lookup: lk }, 201);
}

async function patchWord(env, id, req) {
  const body = await req.json().catch(() => null);
  if (!body) return json({ error: 'invalid body' }, 400);

  const sets = [], vals = [];
  if (body.status !== undefined) {
    if (!STATUSES.has(body.status)) return json({ error: 'invalid status' }, 400);
    sets.push('status = ?' + (vals.length + 1)); vals.push(body.status);
  }
  if (body.note !== undefined)     { sets.push('note = ?' + (vals.length + 1));        vals.push(String(body.note).slice(0, 2000)); }
  if (body.translation !== undefined) { sets.push('translation = ?' + (vals.length + 1)); vals.push(String(body.translation).slice(0, 2000)); }
  if (body.mem !== undefined) {
    const v = clampInt(body.mem, 0, 99);
    if (v === null) return json({ error: 'invalid mem' }, 400);
    sets.push('mem = ?' + (vals.length + 1)); vals.push(v);
  }
  if (body.red !== undefined) {
    const v = clampInt(body.red, 0, 99);
    if (v === null) return json({ error: 'invalid red' }, 400);
    sets.push('red = ?' + (vals.length + 1)); vals.push(v);
  }
  if (body.tail !== undefined) {
    const v = clampInt(body.tail, 0, 1);
    if (v === null) return json({ error: 'invalid tail' }, 400);
    sets.push('tail = ?' + (vals.length + 1)); vals.push(v);
  }
  if (!sets.length) return json({ error: 'nothing to update' }, 400);

  sets.push('updated_at = ?' + (vals.length + 1)); vals.push(Date.now());
  vals.push(id);
  const info = await env.DB.prepare(`UPDATE words SET ${sets.join(', ')} WHERE id = ?${vals.length}`)
    .bind(...vals).run();
  if (info.meta.changes === 0) return json({ error: 'not found' }, 404);
  const row = await env.DB.prepare('SELECT * FROM words WHERE id = ?1').bind(id).first();
  return json({ word: row });
}

async function deleteWord(env, id) {
  const info = await env.DB.prepare('DELETE FROM words WHERE id = ?1').bind(id).run();
  if (info.meta.changes === 0) return json({ error: 'not found' }, 404);
  return json({ ok: true });
}

// ---- 设置云同步：复用 config 表（key='settings'，value=整包 JSON 字符串）----
// 单人应用，不做字段级合并，整存整取
const SETTINGS_VALUE_MAX = 4096; // 防滥用上限：序列化后的 JSON 字符串长度

async function getSettings(env) {
  const row = await env.DB.prepare(`SELECT value FROM config WHERE key = 'settings'`).first().catch(() => null);
  if (!row) return json({ settings: null });
  try {
    return json({ settings: JSON.parse(row.value) });
  } catch {
    return json({ settings: null }); // 云端值损坏时按无值处理，前端会用本地值接管
  }
}

async function putSettings(env, req) {
  const body = await req.json().catch(() => null);
  // 最基本校验：必须是可 JSON 序列化的普通对象（非数组/null），且序列化后 ≤ 上限
  if (!body || typeof body !== 'object' || Array.isArray(body)) return json({ error: 'invalid settings' }, 400);
  let text;
  try { text = JSON.stringify(body); } catch { return json({ error: 'invalid settings' }, 400); }
  if (!text || text.length > SETTINGS_VALUE_MAX) return json({ error: 'settings too large' }, 400);
  await env.DB.prepare(
    `INSERT INTO config (key, value) VALUES ('settings', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`
  ).bind(text).run();
  return json({ ok: true });
}

// 修改访问口令（需已通过当前口令鉴权）：只存 SHA-256 哈希，不存明文
async function changePassword(env, req) {
  const body = await req.json().catch(() => null);
  const next = String(body?.next || '');
  if (next.length < 6 || next.length > 64) return json({ error: '口令长度需 6-64 字符' }, 400);
  const hash = await sha256Hex(next);
  await env.DB.prepare(
    `INSERT INTO config (key, value) VALUES ('app_token_hash', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`
  ).bind(hash).run();
  return json({ ok: true });
}
