// T4U TRAFFIC: kopīgās kartes serveris (Cloudflare Worker "karte" + D1 datubāze "t4u-karte").
// Bindings: DB (D1), DRIVER_CODE (secret), LIMIT and WRITES (rate limits). No secrets belong in this file.
// Every call is a POST with a text/plain JSON body {code, op, ...}: browsers send it without a preflight request.

const ORIGIN = "https://transfer4yo-traffic.github.io";
const HOUR = 3600000;
// Police checks are deliberately not accepted: they go to WhatsApp only.
const LIFE = { help: 4, closed: 12, accident: 4, chains: 4, ice: 4, rock: 4, snow: 4, jam: 4, works: 4, other: 4 };
const NO_MERGE = ["help", "other"];

const clip = (v, n) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, n) : "");
const isId = v => typeof v === "string" && /^[0-9a-f-]{36}$/.test(v);
const num = (v, a, b) => (typeof v === "number" && v >= a && v <= b ? v : null);

async function sameSecret(given, secret) {
  const h = s => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  const [a, b] = await Promise.all([h(given), h(secret)]);
  return crypto.subtle.timingSafeEqual(a, b);
}
function reply(status, data) {
  return Response.json(data, { status, headers: { "Access-Control-Allow-Origin": ORIGIN, "Vary": "Origin", "Cache-Control": "no-store" } });
}

async function add(env, b, now) {
  const life = LIFE[b.ev] * HOUR;
  if (!life || !isId(b.id)) return reply(400, { error: "bad" });
  const lat = num(b.lat, 35, 60), lon = num(b.lon, -10, 20), hasPos = lat !== null && lon !== null;
  const place = clip(b.place, 160), note = clip(b.note, 300), dir = ["up", "down", "both"].includes(b.dir) ? b.dir : null;
  if (!hasPos && !place) return reply(400, { error: "bad" });
  // an alert written without internet arrives later: keep the time when it was really reported
  const t = Math.min(now, Math.max(now - 6 * HOUR, num(b.t, 0, 1e14) ?? now));
  if (hasPos && !NO_MERGE.includes(b.ev)) {
    const old = await env.DB.prepare(
      "SELECT id FROM alerts WHERE ev=? AND cleared IS NULL AND expires>? AND id<>? AND abs(lat-?)<0.003 AND abs(lon-?)<0.004 AND coalesce(dir,'')=? ORDER BY seen DESC LIMIT 1"
    ).bind(b.ev, now, b.id, lat, lon, dir ?? "").first();
    if (old) {
      await env.DB.prepare("UPDATE alerts SET seen=max(seen,?), expires=max(expires,?), note=CASE WHEN ?='' THEN note ELSE ? END WHERE id=?")
        .bind(t, t + life, note, note, old.id).run();
      return reply(200, { id: old.id });
    }
  }
  await env.DB.prepare(
    "INSERT OR IGNORE INTO alerts (id,ev,title,place,descr,note,dir,lat,lon,created,seen,expires) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
  ).bind(b.id, b.ev, b.ev === "other" ? clip(b.title, 80) : "", place, clip(b.descr, 200), note, dir, hasPos ? lat : null, hasPos ? lon : null, t, t, t + life).run();
  return reply(200, { id: b.id });
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || request.headers.get("Origin") !== ORIGIN) return reply(403, { error: "forbidden" });
    const ip = request.headers.get("CF-Connecting-IP") ?? "";
    if (env.LIMIT && !(await env.LIMIT.limit({ key: ip })).success) return reply(429, { error: "slow down" });
    if (Number(request.headers.get("Content-Length") ?? 0) > 4096) return reply(413, { error: "too big" });
    let b;
    try { b = JSON.parse(await request.text()); } catch { b = null; }
    if (!b || typeof b !== "object") return reply(400, { error: "bad" });
    if (!env.DRIVER_CODE || !(await sameSecret(String(b.code ?? ""), env.DRIVER_CODE))) return reply(401, { error: "code" });
    const now = Date.now();
    try {
      if (b.op === "list") {
        const { results } = await env.DB.prepare(
          "SELECT id,ev,title,place,descr,note,dir,lat,lon,created,seen,expires FROM alerts WHERE cleared IS NULL AND expires>? ORDER BY seen DESC LIMIT 200"
        ).bind(now).all();
        return reply(200, { alerts: results });
      }
      if (env.WRITES && !(await env.WRITES.limit({ key: ip })).success) return reply(429, { error: "slow down" });
      if (b.op === "add") return await add(env, b, now);
      if (b.op === "gone" && isId(b.id)) {
        await env.DB.prepare("UPDATE alerts SET cleared=? WHERE id=?").bind(now, b.id).run();
        return reply(200, { id: b.id });
      }
      if (b.op === "still" && isId(b.id)) {
        const a = await env.DB.prepare("SELECT ev FROM alerts WHERE id=?").bind(b.id).first();
        if (a) await env.DB.prepare("UPDATE alerts SET cleared=NULL, seen=?, expires=max(expires,?) WHERE id=?").bind(now, now + (LIFE[a.ev] ?? 4) * HOUR, b.id).run();
        return reply(200, { id: b.id });
      }
      return reply(400, { error: "bad" });
    } catch (e) {
      console.error(JSON.stringify({ op: b.op, error: String(e) }));
      return reply(500, { error: "server" });
    }
  },
  // every hour: delete everything that has expired or was cleared more than an hour ago
  async scheduled(event, env) {
    const now = Date.now();
    await env.DB.prepare("DELETE FROM alerts WHERE expires<? OR cleared<?").bind(now, now - HOUR).run();
  },
};
