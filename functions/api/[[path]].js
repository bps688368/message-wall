// 互动留言墙 · 后端 v1.0（Cloudflare Pages Functions）
// 路由：本文件以 [[path]] 捕获 /api/* 下的全部请求。
// 数据：Cloudflare D1，绑定名 DB。管理员口令：环境变量 / Secret ADMIN_PASSWORD（不要写死）。
//
// 性能设计（200-300 人晚宴，照着考试项目 v2.4.8 / v2.7 的教训来）：
//   * 轮询全部是“回包后再约下一轮”（递归 setTimeout），绝不用 setInterval；
//     前端带 in-flight 守卫 + 8 秒超时 + 10 秒无回包看门狗。
//   * 留言总数 / 点赞总数 / 点赞雨 / 撒花总数存在 wall_state 计数器里，
//     写操作顺手 +1/-1；手机轮询只读这一行 + 自己的几条留言，
//     不做全表扫描、不做 COUNT(*)。参与人数只在投屏页每 30 秒算一次。
//   * /api/wall 支持 lite=1：手机只拿 totals + 自己的留言 + 特效，
//     不拉精选列表和全量新留言；ids=1,2,3 只回传“我”的留言的最新点赞/精选状态。
//   * 特效行只保留 10 分钟，写特效时顺手清理过期行。
//   * 人气榜 TOP 3：每次轮询只读 likes 最高的前 3 行（有索引），不做 COUNT(*)。
//   * 干杯：total_cheers 计数器 + cheers 表（只做每人 5 秒限流，旧行顺手清理）；
//     总数到 100 / 200 / 300 整数关口自动插一条烟花特效，两块投屏轮询到即庆祝。
//   * 真心话环节：truth_mode=1 时精选接口只返回匿名精选留言；reveal_id 是当前
//     被揭晓身份的那条留言 id，只有它在公开接口返回实名，其余匿名留言仍脱敏。
//   * 霸屏时刻：spotlight_id + spotlight_until（10 秒）；过期后服务端直接返回
//     null，前端自动收起遮罩。
// 匿名发布：anonymous=1 的留言，库里仍存真实姓名/花名（仅管理员后台可见，
// 便于管理）；公开接口只返回 displayName——实名时是姓名，匿名时是花名，
// 没花名就是“匿名嘉宾”；displayCompany 恒为空（不收集公司）。
// 真心话揭晓时，被揭晓的那条才在公开接口返回实名。前端一律用 displayName 渲染。
// 内容安全：用户内容入库不转义，输出时前端 esc() 转义，绝不 innerHTML 裸插。

export const EFFECT_TYPES = ["heart", "flower", "applause", "firework"];
export const MAX_NAME_LEN = 20;
export const MAX_NICKNAME_LEN = 12;
export const MAX_CONTENT_LEN = 100;
export const RATE_LIMIT_MS = 8000; // 同一台手机两次留言至少间隔 8 秒
export const EFFECT_TTL_MS = 600000; // 特效行保留 10 分钟
export const CHEERS_RATE_LIMIT_MS = 5000; // 同一人两次干杯至少间隔 5 秒
export const CHEERS_MILESTONES = [100, 200, 300]; // 干杯总数里程碑：到整数关口放烟花
export const SPOTLIGHT_MS = 10000; // 霸屏时长 10 秒

// 纯函数：校验留言（便于单元测试，不碰数据库）。
// 返回 { ok:true, name, nickname, content } 或 { ok:false, error }。
export function validateMessage(name, content, nickname) {
  const n = String(name || "").trim();
  const c = String(content || "").trim();
  const nick = String(nickname || "").trim();
  if (!n) return { ok: false, error: "请先填写姓名。" };
  if ([...n].length > MAX_NAME_LEN) return { ok: false, error: "姓名最多 20 个字。" };
  if (nick && [...nick].length > MAX_NICKNAME_LEN) return { ok: false, error: "花名最多 12 个字。" };
  if (!c) return { ok: false, error: "留言内容不能为空。" };
  if ([...c].length > MAX_CONTENT_LEN) return { ok: false, error: "留言最多 100 个字。" };
  return { ok: true, name: n, nickname: nick, content: c };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
function fail(message, status = 400) { return json({ ok: false, error: message }, status); }

function messageView(m, isAdmin) {
  if (!m) return null;
  const anon = m.anonymous ? 1 : 0;
  const nick = String(m.nickname || "").trim();
  // 显示名规则：实名 → 姓名（花名不显示）；匿名 → 花名，没花名 → “匿名嘉宾”。
  const displayName = anon ? (nick || "匿名嘉宾") : m.name;
  // 公开接口绝不泄露匿名留言的真实姓名；只有管理员后台和留言者本人可见实名。
  // nickname 字段也只给管理员/本人（实名留言的花名不公开）。
  const showReal = isAdmin || !anon;
  const v = {
    id: m.id,
    name: showReal ? m.name : displayName,
    displayName,
    displayCompany: "",
    anonymous: anon,
    content: m.content,
    likes: m.likes || 0, featured: m.featured ? 1 : 0,
    featuredAt: m.featured_at || null, hidden: m.hidden ? 1 : 0,
    createdAt: m.created_at,
  };
  if (isAdmin) v.nickname = nick;
  return v;
}
function effectView(e) {
  return { id: e.id, type: e.type, count: e.count || 0, createdAt: e.created_at };
}

// 防御性兜底：wall_state 种子行万一不存在（比如只建了表没跑最后那行 INSERT），
// 写路径先补一行；已存在时 INSERT OR IGNORE 是空操作。
async function ensureWallState(db, now) {
  await db.prepare(
    "INSERT OR IGNORE INTO wall_state (id, status, total_messages, total_likes, total_hearts, total_flowers, total_cheers, truth_mode, reveal_id, spotlight_id, spotlight_until, updated_at) VALUES (1, 'open', 0, 0, 0, 0, 0, 0, NULL, NULL, NULL, ?)"
  ).bind(now).run();
}
async function bumpCounters(db, msgDelta, likeDelta, heartDelta, flowerDelta, now) {
  // 四个计数器一次 UPDATE；增量为 0 的列照样写，不影响正确性。
  await db.prepare(
    "UPDATE wall_state SET total_messages = total_messages + ?, total_likes = total_likes + ?, total_hearts = total_hearts + ?, total_flowers = total_flowers + ?, updated_at = ? WHERE id = 1"
  ).bind(msgDelta, likeDelta, heartDelta, flowerDelta, now).run();
}
async function readTotals(db) {
  const ws = await db.prepare("SELECT * FROM wall_state WHERE id = 1").bind().first();
  return {
    messages: ws ? (ws.total_messages || 0) : 0,
    likes: ws ? (ws.total_likes || 0) : 0,
    hearts: ws ? (ws.total_hearts || 0) : 0,
    flowers: ws ? (ws.total_flowers || 0) : 0,
    totalCheers: ws ? (ws.total_cheers || 0) : 0,
    status: ws ? (ws.status || "open") : "open",
    truthMode: ws && ws.truth_mode ? 1 : 0,
    revealId: ws ? (ws.reveal_id || null) : null,
    spotlightId: ws ? (ws.spotlight_id || null) : null,
    spotlightUntil: ws ? (ws.spotlight_until || null) : null,
  };
}
// 精选列表（真心话模式只返回匿名精选；被揭晓的那条返回实名并打 revealed 标记）
async function getFeatured(db, truthMode, revealId) {
  const sql = truthMode
    ? "SELECT * FROM messages WHERE featured = 1 AND hidden = 0 AND anonymous = 1 ORDER BY featured_at DESC LIMIT 20"
    : "SELECT * FROM messages WHERE featured = 1 AND hidden = 0 ORDER BY featured_at DESC LIMIT 20";
  const { results } = await db.prepare(sql).bind().all();
  return results.map((m) => {
    const v = messageView(m, m.id === revealId);
    v.revealed = m.id === revealId ? 1 : 0;
    return v;
  });
}
// 霸屏：过期（spotlight_until < now）、已隐藏或已删除都返回 null
async function getSpotlight(db, meta, now) {
  if (!meta.spotlightId || !meta.spotlightUntil || meta.spotlightUntil <= now) return null;
  const m = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(meta.spotlightId).first();
  if (!m || m.hidden) return null;
  const v = messageView(m);
  v.until = meta.spotlightUntil;
  return v;
}
function parseIds(raw) {
  return String(raw || "").split(",").map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 20);
}

function checkAdmin(request, env) {
  const pw = request.headers.get("x-admin-password") || "";
  const expected = env.ADMIN_PASSWORD || "";
  if (!expected) return { ok: false, error: "服务器未设置 ADMIN_PASSWORD，请先在 Cloudflare 后台配置管理员口令。" };
  if (!pw || pw !== expected) return { ok: false, error: "管理员口令不正确。" };
  return { ok: true };
}

// ---------- 参会者 / 公开接口 ----------

async function apiMessage(db, body) {
  const v = validateMessage(body.name, body.content, body.nickname);
  if (!v.ok) return fail(v.error);
  // 不收集公司：body.company 即使传了也直接忽略，不入库、不返回。
  const token = String(body.token || "").trim().slice(0, 64);
  const anonymous = Number(body.anonymous) === 1 ? 1 : 0;
  const now = Date.now();
  if (token) {
    const last = await db.prepare(
      "SELECT created_at FROM messages WHERE sender_token = ? ORDER BY created_at DESC LIMIT 1"
    ).bind(token).first();
    if (last && now - last.created_at < RATE_LIMIT_MS) {
      const wait = Math.ceil((RATE_LIMIT_MS - (now - last.created_at)) / 1000);
      return fail("发送太快了，请 " + wait + " 秒后再发。", 429);
    }
  }
  await ensureWallState(db, now);
  const res = await db.prepare(
    "INSERT INTO messages (name, nickname, content, anonymous, likes, featured, hidden, sender_token, created_at) VALUES (?, ?, ?, ?, 0, 0, 0, ?, ?)"
  ).bind(v.name, v.nickname || null, v.content, anonymous, token || null, now).run();
  await bumpCounters(db, 1, 0, 0, 0, now);
  const m = await db.prepare("SELECT * FROM messages WHERE id = ?").bind(res.meta.last_row_id).first();
  // 回给发送者本人：显示实名（“我的留言”里仍能看到自己的身份）
  return json({ ok: true, message: messageView(m, true) });
}

async function apiWall(db, url) {
  const since = Number(url.searchParams.get("since") || 0) || 0;
  const effectsSince = Number(url.searchParams.get("effectsSince") || 0) || 0;
  const lite = url.searchParams.get("lite") === "1";
  const wantLikes = url.searchParams.get("likes") === "1";
  const wantStats = url.searchParams.get("stats") === "1";
  const ids = parseIds(url.searchParams.get("ids"));

  // 计数器 + 环节状态只读 wall_state 这一行，不扫描全表（手机热路径）。
  const totals = await readTotals(db);
  const now = Date.now();

  // 新留言：只返回 id > since 且未隐藏的（投屏滚动用），最多 100 条。
  let fresh = [];
  let featured = [];
  if (!lite) {
    const r = await db.prepare(
      "SELECT * FROM messages WHERE id > ? AND hidden = 0 ORDER BY id ASC LIMIT 100"
    ).bind(since).all();
    fresh = r.results;
    featured = await getFeatured(db, totals.truthMode, totals.revealId);
  }
  // 人气榜 TOP 3：按点赞倒序、同赞先发者在前；只取有赞的（无赞时榜单为空）。
  // lite 也返回（手机人气榜用），每次只读 3 行，不做 COUNT(*）。
  const topRes = await db.prepare(
    "SELECT * FROM messages WHERE hidden = 0 ORDER BY likes DESC, created_at ASC LIMIT 3"
  ).bind().all();
  const topLiked = topRes.results.filter((m) => (m.likes || 0) > 0).map((m) => messageView(m));
  // 我发过的留言（手机“我的留言”刷新点赞 / 精选状态用），最多 20 条。
  // 回给本人：显示实名，不论是否匿名发布。
  let mine = [];
  if (ids.length) {
    const r = await db.prepare(
      "SELECT * FROM messages WHERE id IN (" + ids.join(",") + ")"
    ).bind().all();
    mine = r.results.map((m) => messageView(m, true));
  }
  // 参与人数（去重 token）：只有投屏页每 30 秒带 stats=1 才算，手机绝不算。
  if (wantStats) {
    const r = await db.prepare("SELECT sender_token FROM messages WHERE hidden = 0").bind().all();
    totals.participants = new Set(r.results.map((x) => x.sender_token).filter(Boolean)).size;
  }
  // 最新点赞数（投屏每 20 秒刷新一次卡片上的 ❤️，不重建列表）。
  let likeCounts = [];
  if (wantLikes) {
    const r = await db.prepare(
      "SELECT id, likes FROM messages WHERE hidden = 0 ORDER BY id DESC LIMIT 60"
    ).bind().all();
    likeCounts = r.results.map((x) => ({ id: x.id, likes: x.likes || 0 }));
  }
  const e = await db.prepare(
    "SELECT * FROM effects WHERE id > ? ORDER BY id ASC LIMIT 20"
  ).bind(effectsSince).all();
  const spotlight = await getSpotlight(db, totals, now);
  return json({
    ok: true,
    messages: fresh.map((m) => messageView(m)),
    featured,
    mine,
    topLiked,
    totals, likeCounts,
    effects: e.results.map(effectView),
    status: totals.status,
    truthMode: totals.truthMode,
    revealId: totals.revealId,
    spotlight,
    serverNow: now,
  });
}

async function apiLike(db, body) {
  const id = Number(body.id);
  if (!id) return fail("留言不存在。", 404);
  const m = await db.prepare("SELECT id, likes FROM messages WHERE id = ?").bind(id).first();
  if (!m) return fail("留言不存在。", 404);
  const now = Date.now();
  await db.prepare("UPDATE messages SET likes = likes + 1 WHERE id = ?").bind(id).run();
  await ensureWallState(db, now);
  await bumpCounters(db, 0, 1, 0, 0, now);
  return json({ ok: true, id, likes: (m.likes || 0) + 1 });
}

async function apiEffect(db, body) {
  const type = String(body.type || "");
  if (!EFFECT_TYPES.includes(type)) return fail("未知的特效类型。");
  const count = Math.max(1, Math.min(100, Number(body.count) || 20));
  const now = Date.now();
  await ensureWallState(db, now);
  const res = await db.prepare(
    "INSERT INTO effects (type, count, created_at) VALUES (?, ?, ?)"
  ).bind(type, count, now).run();
  if (type === "heart") await bumpCounters(db, 0, 0, count, 0, now);
  if (type === "flower") await bumpCounters(db, 0, 0, 0, count, now);
  // 顺手清理 10 分钟前的旧特效行；失败也不影响本次返回。
  try {
    await db.prepare("DELETE FROM effects WHERE created_at < ?").bind(now - EFFECT_TTL_MS).run();
  } catch (err) { /* best-effort */ }
  return json({ ok: true, id: res.meta.last_row_id, type, count });
}

async function apiCheers(db, body) {
  const token = String(body.token || "").trim().slice(0, 64);
  if (!token) return fail("请先填写姓名再干杯。");
  const now = Date.now();
  const last = await db.prepare(
    "SELECT created_at FROM cheers WHERE sender_token = ? ORDER BY created_at DESC LIMIT 1"
  ).bind(token).first();
  if (last && now - last.created_at < CHEERS_RATE_LIMIT_MS) {
    const wait = Math.ceil((CHEERS_RATE_LIMIT_MS - (now - last.created_at)) / 1000);
    return fail("干杯太快了，请 " + wait + " 秒后再来。", 429);
  }
  await ensureWallState(db, now);
  await db.prepare("INSERT INTO cheers (sender_token, created_at) VALUES (?, ?)").bind(token, now).run();
  const before = (await readTotals(db)).totalCheers;
  await db.prepare("UPDATE wall_state SET total_cheers = total_cheers + 1, updated_at = ? WHERE id = 1").bind(now).run();
  const total = before + 1;
  // 里程碑：总数刚好到 100 / 200 / 300 时，插一条烟花特效，两块投屏自动庆祝。
  if (CHEERS_MILESTONES.includes(total)) {
    await db.prepare("INSERT INTO effects (type, count, created_at) VALUES ('firework', 40, ?)").bind(now).run();
  }
  // 顺手清理 1 小时前的旧干杯记录（只用来限流，不长期保存）；失败也不影响返回。
  try {
    await db.prepare("DELETE FROM cheers WHERE created_at < ?").bind(now - 3600000).run();
  } catch (err) { /* best-effort */ }
  return json({ ok: true, totalCheers: total });
}

async function apiFeatured(db) {
  const totals = await readTotals(db);
  const featured = await getFeatured(db, totals.truthMode, totals.revealId);
  return json({ ok: true, featured, truthMode: totals.truthMode, revealId: totals.revealId, serverNow: Date.now() });
}

// ---------- 管理员接口 ----------

async function adminDashboard(db) {
  const { results } = await db.prepare(
    "SELECT * FROM messages ORDER BY created_at DESC, id DESC LIMIT 200"
  ).bind().all();
  const totals = await readTotals(db);
  const stats = {
    total: totals.messages,
    likes: totals.likes,
    hearts: totals.hearts,
    flowers: totals.flowers,
    totalCheers: totals.totalCheers,
    featured: results.filter((m) => m.featured === 1 && m.hidden === 0).length,
    hidden: results.filter((m) => m.hidden === 1).length,
    shown: results.length,
  };
  return json({ ok: true, stats, messages: results.map((m) => messageView(m, true)),
    truthMode: totals.truthMode, revealId: totals.revealId,
    spotlightId: totals.spotlightId, spotlightUntil: totals.spotlightUntil,
    serverNow: Date.now() });
}

async function adminFeature(db, body) {
  const id = Number(body.id);
  const featured = Number(body.featured) === 1 ? 1 : 0;
  const m = await db.prepare("SELECT id FROM messages WHERE id = ?").bind(id).first();
  if (!m) return fail("留言不存在。", 404);
  const now = Date.now();
  await db.prepare(
    "UPDATE messages SET featured = ?, featured_at = ? WHERE id = ?"
  ).bind(featured, featured ? now : null, id).run();
  return json({ ok: true, id, featured });
}

async function adminHide(db, body) {
  const id = Number(body.id);
  const hidden = Number(body.hidden) === 1 ? 1 : 0;
  const m = await db.prepare("SELECT id, likes, hidden FROM messages WHERE id = ?").bind(id).first();
  if (!m) return fail("留言不存在。", 404);
  const now = Date.now();
  const wasHidden = m.hidden ? 1 : 0;
  if (wasHidden !== hidden) {
    // 隐藏 / 恢复要同步修正计数器，否则总数会对不上。
    const dMsg = hidden ? -1 : 1;
    const dLikes = hidden ? -(m.likes || 0) : (m.likes || 0);
    await ensureWallState(db, now);
    await bumpCounters(db, dMsg, dLikes, 0, 0, now);
  }
  await db.prepare("UPDATE messages SET hidden = ? WHERE id = ?").bind(hidden, id).run();
  return json({ ok: true, id, hidden });
}

async function adminTruth(db, body) {
  const on = Number(body.on) === 1 ? 1 : 0;
  const now = Date.now();
  await ensureWallState(db, now);
  if (on) {
    await db.prepare("UPDATE wall_state SET truth_mode = 1, updated_at = ? WHERE id = 1").bind(now).run();
  } else {
    // 关闭环节时顺手清除揭晓（揭晓只在真心话环节里有意义）
    await db.prepare("UPDATE wall_state SET truth_mode = 0, reveal_id = NULL, updated_at = ? WHERE id = 1").bind(now).run();
  }
  return json({ ok: true, truthMode: on });
}

async function adminReveal(db, body) {
  const id = Number(body.id);
  const reveal = Number(body.reveal) === 1 ? 1 : 0;
  const now = Date.now();
  await ensureWallState(db, now);
  if (!reveal) {
    await db.prepare("UPDATE wall_state SET reveal_id = NULL, updated_at = ? WHERE id = 1").bind(now).run();
    return json({ ok: true, revealId: null });
  }
  const m = await db.prepare("SELECT id, anonymous FROM messages WHERE id = ?").bind(id).first();
  if (!m) return fail("留言不存在。", 404);
  if (!m.anonymous) return fail("只有匿名留言可以揭晓身份。");
  await db.prepare("UPDATE wall_state SET reveal_id = ?, updated_at = ? WHERE id = 1").bind(id, now).run();
  return json({ ok: true, revealId: id });
}

async function adminSpotlight(db, body) {
  const id = Number(body.id);
  const m = await db.prepare("SELECT id, hidden FROM messages WHERE id = ?").bind(id).first();
  if (!m) return fail("留言不存在。", 404);
  if (m.hidden) return fail("这条留言已隐藏，不能霸屏。");
  const now = Date.now();
  await ensureWallState(db, now);
  await db.prepare(
    "UPDATE wall_state SET spotlight_id = ?, spotlight_until = ?, updated_at = ? WHERE id = 1"
  ).bind(id, now + SPOTLIGHT_MS, now).run();
  return json({ ok: true, spotlightId: id, spotlightUntil: now + SPOTLIGHT_MS });
}

async function adminSpotlightClear(db) {
  const now = Date.now();
  await ensureWallState(db, now);
  await db.prepare(
    "UPDATE wall_state SET spotlight_id = NULL, spotlight_until = NULL, updated_at = ? WHERE id = 1"
  ).bind(now).run();
  return json({ ok: true });
}

async function adminDeleteMessage(db, url) {
  const id = Number(url.searchParams.get("id"));
  const m = await db.prepare("SELECT id, likes, hidden FROM messages WHERE id = ?").bind(id).first();
  if (!m) return fail("留言不存在。", 404);
  const now = Date.now();
  if (!m.hidden) {
    await ensureWallState(db, now);
    await bumpCounters(db, -1, -(m.likes || 0), 0, 0, now);
  }
  await db.prepare("DELETE FROM messages WHERE id = ?").bind(id).run();
  return json({ ok: true, id });
}

async function adminClear(db) {
  const now = Date.now();
  await db.prepare("DELETE FROM messages").run();
  await db.prepare("DELETE FROM effects").run();
  await db.prepare("DELETE FROM cheers").run();
  await db.prepare(
    "UPDATE wall_state SET total_messages = 0, total_likes = 0, total_hearts = 0, total_flowers = 0, total_cheers = 0, truth_mode = 0, reveal_id = NULL, spotlight_id = NULL, spotlight_until = NULL, updated_at = ? WHERE id = 1"
  ).bind(now).run();
  return json({ ok: true });
}

function csvEscape(v) {
  const x = String(v ?? "");
  return /[",\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
}
// 北京时间（UTC+8）格式化：2027-01-15 19:23:05
function fmtTime(ts) {
  const d = new Date(Number(ts) + 8 * 3600 * 1000);
  return d.toISOString().slice(0, 19).replace("T", " ");
}

async function adminExport(db) {
  const { results } = await db.prepare(
    "SELECT * FROM messages ORDER BY created_at ASC, id ASC LIMIT 1000"
  ).bind().all();
  const lines = [["姓名", "花名", "留言", "点赞", "精选", "时间"].join(",")];
  for (const m of results) {
    lines.push([
      m.name, m.nickname || "", m.content, m.likes || 0,
      m.featured ? "是" : "否", fmtTime(m.created_at),
    ].map(csvEscape).join(","));
  }
  return new Response("﻿" + lines.join("\r\n"), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": 'attachment; filename="message-wall-export.csv"',
    },
  });
}

// ---------- 路由入口 ----------
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const db = env.DB;
  if (!db) return fail("服务器未绑定 D1 数据库（绑定名 DB），请检查 Cloudflare 后台配置。", 500);
  try {
    if (request.method === "POST" && path === "/api/message") return apiMessage(db, await request.json());
    if (request.method === "GET" && path === "/api/wall") return apiWall(db, url);
    if (request.method === "POST" && path === "/api/like") return apiLike(db, await request.json());
    if (request.method === "POST" && path === "/api/effect") return apiEffect(db, await request.json());
    if (request.method === "POST" && path === "/api/cheers") return apiCheers(db, await request.json());
    if (request.method === "GET" && path === "/api/featured") return apiFeatured(db);
    if (path.startsWith("/api/admin")) {
      const chk = checkAdmin(request, env);
      if (!chk.ok) return fail(chk.error, 401);
      if (request.method === "GET" && path === "/api/admin/dashboard") return adminDashboard(db);
      if (request.method === "POST" && path === "/api/admin/feature") return adminFeature(db, await request.json());
      if (request.method === "POST" && path === "/api/admin/hide") return adminHide(db, await request.json());
      if (request.method === "POST" && path === "/api/admin/truth") return adminTruth(db, await request.json());
      if (request.method === "POST" && path === "/api/admin/reveal") return adminReveal(db, await request.json());
      if (request.method === "POST" && path === "/api/admin/spotlight") return adminSpotlight(db, await request.json());
      if (request.method === "POST" && path === "/api/admin/spotlight/clear") return adminSpotlightClear(db);
      if (request.method === "DELETE" && path === "/api/admin/message") return adminDeleteMessage(db, url);
      if (request.method === "POST" && path === "/api/admin/effect") return apiEffect(db, await request.json());
      if (request.method === "POST" && path === "/api/admin/clear") return adminClear(db);
      if (request.method === "GET" && path === "/api/admin/export.csv") return adminExport(db);
      return fail("未知的管理接口。", 404);
    }
    return fail("未知的接口。", 404);
  } catch (e) {
    return fail("服务器处理出错：" + (e && e.message ? e.message : String(e)), 500);
  }
}
