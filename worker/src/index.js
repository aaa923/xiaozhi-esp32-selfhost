/**
 * xiaozhi-qa-worker
 * 小智（xiaozhi-esp32-server）固定问答路由器 —— Cloudflare Workers 版
 *
 * 兼容 OpenAI 接口：POST /v1/chat/completions（也接受 /chat/completions）
 * 命中 KV 里的问答表就直接回答，未命中转发给免费大模型。
 *
 * 路由：
 *   GET  /health         健康检查
 *   POST /v1/chat/completions
 *   GET  /admin          网页版问答表编辑器
 *   GET  /admin/qa       以 JSON 读取问答表
 *   POST /admin/qa       保存问答表（需要 X-Admin-Token）
 */

const VERSION = "1.0.0";
const TZ = "Asia/Shanghai";
const DEFAULT_REPLY = "我还没接上大模型，这个问题我暂时答不了。";

// 首次部署、KV 还没写入时用的兜底表（之后以 KV 为准）
const DEFAULT_TABLE = {
  items: [
    { ask: ["你是谁", "你叫什么", "你叫什么名字", "介绍一下你自己", "自我介绍"], answer: "我是小智，住在面包板里的语音小伙伴，喊我名字就行。" },
    { ask: ["现在几点", "几点了", "报个时间", "现在时间"], answer: "现在是 {time}。" },
    { ask: ["今天几号", "今天日期", "今天是几月几号"], answer: "今天是 {date}。" },
    { ask: ["讲个笑话", "说个笑话", "来个笑话"], answer: "程序员去买菜，老板问要不要香菜，他说：不用了，我只要异常。" },
    { ask: ["关掉音乐", "停止播放", "别放了"], answer: "好，安静下来了。" },
    { ask: ["晚安", "睡觉了", "我去睡了"], answer: "晚安，做个好梦，明天见。" },
    { ask: ["你能做什么", "你会什么", "有什么功能"], answer: "我能回答几个固定问题，其他问题会转给大模型帮我一起想。" },
  ],
};

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Admin-Token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

/* ---------------- 文本归一化与相似度 ---------------- */

const PUNCT = /[\s\u3000，。！？、；：,.!?;:"'“”‘’()（）\[\]【】{}<>《》~…—\-_/\\|+*&^%$#@`]/g;

function toHalfWidth(s) {
  return s
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ");
}

function normalize(input) {
  return toHalfWidth(String(input == null ? "" : input))
    .toLowerCase()
    .replace(PUNCT, "");
}

function bigrams(s) {
  const set = new Set();
  if (s.length === 1) set.add(s);
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  return set;
}

// Dice 系数：中文短句上比编辑距离更稳，计算量 O(n)
function dice(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const gram of a) if (b.has(gram)) inter += 1;
  return (2 * inter) / (a.size + b.size);
}

/* ---------------- 问答表索引与缓存 ---------------- */

function buildIndex(table) {
  const items = [];
  const rawItems = Array.isArray(table) ? table : table && Array.isArray(table.items) ? table.items : [];
  for (const it of rawItems) {
    if (!it) continue;
    const answer = String(it.answer == null ? "" : it.answer).trim();
    if (!answer) continue;
    const list = Array.isArray(it.ask) ? it.ask : [it.ask];
    const asks = [];
    for (const a of list) {
      const norm = normalize(a);
      if (!norm) continue;
      asks.push({ norm, bi: bigrams(norm) });
    }
    if (!asks.length) continue;
    items.push({ asks, answer, exactOnly: it.exact_only === true });
  }
  return { items, count: items.length };
}

let cache = { index: null, loadedAt: 0 };
const CACHE_TTL = 30 * 1000;

async function getIndex(env) {
  const now = Date.now();
  if (cache.index && now - cache.loadedAt < CACHE_TTL) return cache.index;

  let parsed = DEFAULT_TABLE;
  try {
    const raw = await env.QA.get("qa_table", "text");
    if (raw) parsed = JSON.parse(raw);
  } catch (e) {
    console.warn("[KV] 读取或解析失败，使用内置表：" + e.message);
  }

  cache = { index: buildIndex(parsed), loadedAt: now };
  return cache.index;
}

/* ---------------- 匹配 ---------------- */

function pick(index, question, fuzzy) {
  const q = normalize(question);
  if (!q) return null;

  // 1) 完全相等
  for (const item of index.items) {
    for (const a of item.asks) {
      if (a.norm === q) return { item, score: 1, how: "完全匹配" };
    }
  }

  // 2) 互相包含
  let best = null;
  for (const item of index.items) {
    if (item.exactOnly) continue;
    for (const a of item.asks) {
      let score = 0;
      let how = "";
      if (a.norm.length >= 2 && q.includes(a.norm)) {
        score = Math.min(0.99, 0.6 + (a.norm.length / Math.max(q.length, 1)) * 0.39);
        how = "包含";
      } else if (q.length >= 2 && a.norm.includes(q)) {
        score = Math.min(0.95, 0.55 + (q.length / Math.max(a.norm.length, 1)) * 0.4);
        how = "被包含";
      }
      if (score > 0 && (!best || score > best.score)) best = { item, score, how };
    }
  }

  // 3) 相似度兜底
  if (!best || best.score < 0.99) {
    const qb = bigrams(q);
    for (const item of index.items) {
      if (item.exactOnly) continue;
      for (const a of item.asks) {
        const score = dice(qb, a.bi);
        if (score >= fuzzy && (!best || score > best.score)) best = { item, score, how: "相似" };
      }
    }
  }

  return best;
}

function fillPlaceholders(answer) {
  if (!/\{(time|date)\}/.test(answer)) return answer;
  const now = new Date();
  const date = new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ, year: "numeric", month: "long", day: "numeric", weekday: "long",
  }).format(now);
  const time = new Intl.DateTimeFormat("zh-CN", {
    timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(now);
  return answer.replace(/\{time\}/g, time).replace(/\{date\}/g, date);
}

/* ---------------- OpenAI 兼容响应 ---------------- */

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function splitText(text, size) {
  const out = [];
  let buf = "";
  for (const ch of text) {
    buf += ch;
    if (buf.length >= size && /[，。！？；,.!?;]/.test(ch)) {
      out.push(buf);
      buf = "";
    } else if (buf.length >= size * 2) {
      out.push(buf);
      buf = "";
    }
  }
  if (buf) out.push(buf);
  return out.length ? out : [text];
}

function openAIResponse(text, stream, model, chunkSize) {
  const id = "chatcmpl-" + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
  const created = Math.floor(Date.now() / 1000);

  if (!stream) {
    return json({
      id, object: "chat.completion", created, model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  }

  const frames = [
    { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
    ...splitText(text, chunkSize).map((piece) => ({
      id, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
    })),
    { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];

  const body = new ReadableStream({
    start(controller) {
      const enc = new TextEncoder();
      for (const f of frames) controller.enqueue(enc.encode(`data: ${JSON.stringify(f)}\n\n`));
      controller.enqueue(enc.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(body, {
    headers: {
      ...CORS,
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}

/* ---------------- 对话处理 ---------------- */

function lastUserText(body) {
  const msgs = body && Array.isArray(body.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (!m || m.role !== "user") continue;
    const c = m.content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) {
      return c.map((p) => (typeof p === "string" ? p : (p && p.text) || "")).join(" ");
    }
  }
  return "";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 这个问题是要被喇叭念出来的，Markdown 符号会被逐字读出来
const VOICE_HINT =
  "你的回答会被语音直接朗读。请用口语化的中文，控制在 1 到 3 句话内说完；" +
  "不要使用 Markdown（星号、井号、反引号）、列表、表格、表情符号或括号补充说明。";

function withVoiceHint(messages) {
  const list = Array.isArray(messages) ? messages.map((m) => ({ ...m })) : [];
  const idx = list.findIndex((m) => m && m.role === "system");
  if (idx >= 0) {
    const old = typeof list[idx].content === "string" ? list[idx].content : "";
    list[idx].content = old ? `${old}\n\n${VOICE_HINT}` : VOICE_HINT;
  } else {
    list.unshift({ role: "system", content: VOICE_HINT });
  }
  return list;
}

async function forwardToUpstream(body, env, chunkSize) {
  const base = String(env.UPSTREAM_BASE || "").replace(/\/+$/, "");
  const key = env.UPSTREAM_KEY;
  const model = env.UPSTREAM_MODEL || body.model || "glm-4.7-flash";

  if (!base || !key) {
    return openAIResponse(DEFAULT_REPLY, body.stream === true, model, chunkSize);
  }

  const payload = { ...body, model };

  // 思考型模型（如 glm-4.7-flash）默认会把 token 全花在 reasoning 上，
  // content 为空，语音场景等于没回答。设 UPSTREAM_THINKING=disabled 关掉。
  if (env.UPSTREAM_THINKING) {
    payload.thinking = { type: env.UPSTREAM_THINKING };
  }

  if (env.VOICE_HINT !== "off") {
    payload.messages = withVoiceHint(payload.messages);
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const res = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
      });

      if (res.ok) {
        return new Response(res.body, {
          headers: {
            ...CORS,
            "Content-Type": res.headers.get("content-type") || "application/json",
            "Cache-Control": "no-cache",
          },
        });
      }

      const detail = await res.text();
      console.warn(`[上游 ${res.status}] ${detail.slice(0, 300)}`);

      // 免费模型偶发限流（智谱 1305）或网关抖动，退避后重试一次
      if (attempt === 0 && (res.status === 429 || res.status >= 500 || detail.includes("1305"))) {
        await sleep(800);
        continue;
      }
      return openAIResponse(DEFAULT_REPLY, body.stream === true, model, chunkSize);
    } catch (e) {
      console.warn("[上游异常] " + e.message);
      if (attempt === 0) {
        await sleep(800);
        continue;
      }
    }
  }

  return openAIResponse(DEFAULT_REPLY, body.stream === true, model, chunkSize);
}

async function handleChat(request, env) {
  if (request.method !== "POST") return json({ error: { message: "只支持 POST" } }, 405);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: { message: "请求体不是合法 JSON" } }, 400);
  }

  const question = lastUserText(body);
  const fuzzy = Number(env.FUZZY || 0.55) || 0.55;
  const chunkSize = Math.max(1, Number(env.CHUNK || 12) || 12);
  const stream = body.stream === true;
  const model = body.model || "qa-router";

  const index = await getIndex(env);
  const hit = question ? pick(index, question, fuzzy) : null;

  if (hit) {
    const text = fillPlaceholders(hit.item.answer);
    console.log(`[命中 ${hit.score.toFixed(2)} ${hit.how}] ${question} -> ${text}`);
    return openAIResponse(text, stream, model, chunkSize);
  }

  console.log(`[未命中] ${question || "(空)"}`);
  return forwardToUpstream(body, env, chunkSize);
}

/* ---------------- 管理接口 ---------------- */

function isAuthed(request, env) {
  if (!env.ADMIN_TOKEN) return false;
  const url = new URL(request.url);
  const given = request.headers.get("x-admin-token") || url.searchParams.get("token") || "";
  return given === env.ADMIN_TOKEN;
}

async function handleAdmin(request, env, path) {
  if (path === "/admin" && request.method === "GET") {
    return new Response(adminPage(), {
      headers: { ...CORS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  if (!isAuthed(request, env)) {
    return json({
      error: {
        message: env.ADMIN_TOKEN
          ? "管理令牌不正确"
          : "还没设置 ADMIN_TOKEN，先执行 npx wrangler secret put ADMIN_TOKEN",
      },
    }, 401);
  }

  if (path === "/admin/qa" && request.method === "GET") {
    let table = DEFAULT_TABLE;
    try {
      const raw = await env.QA.get("qa_table", "text");
      if (raw) table = JSON.parse(raw);
    } catch (e) {
      console.warn("[KV] 读取失败：" + e.message);
    }
    return json(table);
  }

  if (path === "/admin/qa" && request.method === "POST") {
    let data;
    try {
      data = await request.json();
    } catch {
      return json({ error: { message: "请求体不是合法 JSON" } }, 400);
    }
    const table = Array.isArray(data) ? { items: data } : data;
    if (!table || !Array.isArray(table.items)) {
      return json({ error: { message: "格式应为 {\"items\":[{\"ask\":[...],\"answer\":\"...\"}]}" } }, 400);
    }
    const index = buildIndex(table);
    if (!index.count) {
      return json({ error: { message: "没有任何有效条目，每条都要有 ask 和 answer" } }, 400);
    }
    await env.QA.put("qa_table", JSON.stringify(table));
    cache = { index: null, loadedAt: 0 };
    return json({ ok: true, count: index.count, note: "已保存，全局生效最长约 60 秒" });
  }

  return json({ error: { message: "未找到该管理接口" } }, 404);
}

/* ---------------- 入口 ---------------- */

function normalizePath(pathname) {
  let p = pathname.replace(/\/+$/, "");
  p = p.replace(/^(?:\/v1)+(?=\/|$)/, "");
  return p || "/";
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = normalizePath(url.pathname);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    if (path === "/health") {
      const index = await getIndex(env);
      return json({
        status: "ok",
        version: VERSION,
        qa_items: index.count,
        upstream_ready: Boolean(env.UPSTREAM_BASE && env.UPSTREAM_KEY),
        upstream_model: env.UPSTREAM_MODEL || null,
        admin_ready: Boolean(env.ADMIN_TOKEN),
        time: new Date().toISOString(),
      });
    }

    if (path === "/models") {
      return json({
        object: "list",
        data: [{ id: env.UPSTREAM_MODEL || "qa-router", object: "model", owned_by: "self" }],
      });
    }

    if (path === "/admin" || path.indexOf("/admin/") === 0) {
      return handleAdmin(request, env, path);
    }

    if (path === "/chat/completions") return handleChat(request, env);

    return json({ error: { message: `未找到 ${url.pathname}` } }, 404);
  },
};

/* ---------------- 管理页面 ---------------- */

function adminPage() {
  const css =
    'body{margin:0;padding:16px;font:15px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#0f1115;color:#e6e6e6}' +
    'h1{font-size:18px;margin:0 0 4px}p.tip{margin:0 0 14px;color:#8b93a1;font-size:13px}' +
    '.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px}' +
    'input,textarea{font:14px/1.6 ui-monospace,Menlo,Consolas,monospace;background:#171a21;color:#e6e6e6;border:1px solid #2a2f3a;border-radius:8px;padding:8px 10px}' +
    'input{flex:1;min-width:180px}textarea{width:100%;height:52vh;box-sizing:border-box;resize:vertical}' +
    'button{font:14px/1 inherit;padding:9px 16px;border-radius:8px;border:0;background:#3b82f6;color:#fff;cursor:pointer}' +
    'button.ghost{background:#232833;color:#c7ccd6}#msg{font-size:13px;color:#8b93a1}' +
    '#msg.ok{color:#4ade80}#msg.err{color:#f87171}';

  const js =
    '(function(){' +
    "var tk=document.getElementById('tk'),ta=document.getElementById('ta'),msg=document.getElementById('msg');" +
    "tk.value=localStorage.getItem('qa_admin_token')||'';" +
    "function say(t,c){msg.textContent=t;msg.className=c||''}" +
    "function token(){var v=tk.value.trim();if(v)localStorage.setItem('qa_admin_token',v);return v}" +
    "function call(method,body){return fetch('/admin/qa',{method:method,headers:{'Content-Type':'application/json','X-Admin-Token':token()},body:body?JSON.stringify(body):undefined}).then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j}})})}" +
    "document.getElementById('load').onclick=function(){say('读取中…');call('GET').then(function(res){if(!res.ok)throw new Error((res.j.error&&res.j.error.message)||'读取失败');ta.value=JSON.stringify(res.j,null,2);say('已读取 '+((res.j.items&&res.j.items.length)||0)+' 条','ok')}).catch(function(e){say(e.message,'err')})};" +
    "document.getElementById('save').onclick=function(){var d;try{d=JSON.parse(ta.value)}catch(e){say('JSON 格式错误：'+e.message,'err');return}say('保存中…');call('POST',d).then(function(res){if(!res.ok)throw new Error((res.j.error&&res.j.error.message)||'保存失败');say('已保存 '+res.j.count+' 条，约 60 秒内全网生效','ok')}).catch(function(e){say(e.message,'err')})};" +
    '})();';

  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>小智问答表</title>' +
    '<style>' + css + '</style></head><body>' +
    '<h1>小智 · 固定问答表</h1>' +
    '<p class="tip">改完点保存，设备下一次请求就生效（KV 全局同步最长约 60 秒）。</p>' +
    '<div class="row"><input id="tk" type="password" placeholder="管理令牌 ADMIN_TOKEN" autocomplete="current-password">' +
    '<button id="load" class="ghost">读取</button></div>' +
    '<textarea id="ta" spellcheck="false" placeholder=\'{"items":[{"ask":["你好"],"answer":"你好呀"}]}\'></textarea>' +
    '<div class="row" style="margin-top:10px"><button id="save">保存</button><span id="msg"></span></div>' +
    '<script>' + js + '</script></body></html>';
}
