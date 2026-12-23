// T4U TESTS: separate test project (Cloudflare Worker "tests" + D1 database "t4u-tests"). Real drivers never see its alerts.
// GET serves the page from branch "tests" at commit GIT; POST is the shared map, same as worker/karte.js.
// Bindings: DB (D1), DRIVER_CODE (secret), TOMTOM_KEY (secret, optional: live traffic), LIMIT and WRITES (rate limits).
// No secrets belong in this file.
// Every call is a POST with a text/plain JSON body {code, op, ...}: browsers send it without a preflight request.

const REPO = "https://raw.githubusercontent.com/transfer4yo-traffic/transfer4yo-traffic.github.io/";
const TYPES = { html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", json: "application/json; charset=utf-8", png: "image/png", jpg: "image/jpeg", woff2: "font/woff2" };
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
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

// Map pictures cannot carry the drivers' code, so the list hands out a pass that is valid for this day and the next.
async function trafficPass(env, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.DRIVER_CODE + "|traffic|" + day));
  return [...new Uint8Array(h).slice(0, 10)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function trafficTile(request, env, url) {
  const m = url.pathname.match(/^\/traffic\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})$/), pass = url.searchParams.get("t"), now = Date.now();
  if (!m || !env.TOMTOM_KEY) return new Response(null, { status: 404 });
  if (pass !== (await trafficPass(env, now)) && pass !== (await trafficPass(env, now - 24 * HOUR))) return new Response(null, { status: 403 });
  const [z, x, y] = m.slice(1).map(Number), n = 2 ** z;
  // only the area where the drivers work, so that the free monthly amount is not wasted
  const lon = v => (v / n) * 360 - 180, lat = v => (Math.atan(Math.sinh(Math.PI * (1 - (2 * v) / n))) * 180) / Math.PI;
  if (z < 5 || z > 17 || lon(x + 1) < 4 || lon(x) > 9.5 || lat(y) < 43.5 || lat(y + 1) > 47.8) return new Response(null, { status: 204 });
  if (env.TILES && !(await env.TILES.limit({ key: request.headers.get("CF-Connecting-IP") ?? "" })).success) return new Response(null, { status: 429 });
  const style = url.searchParams.get("s") === "dark" ? "dark" : "light";
  const r = await fetch("https://api.tomtom.com/maps/orbis/traffic/flow/raster/tile/" + z + "/" + x + "/" + y + "?apiVersion=2&tileSize=512&style=" + style, { headers: { "TomTom-Api-Key": env.TOMTOM_KEY } });
  if (!r.ok) {
    console.error(JSON.stringify({ tomtom: r.status, error: (await r.text()).slice(0, 200) }));
    return new Response(null, { status: 502 });
  }
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("Content-Type") ?? "image/png", "Cache-Control": "public, max-age=180" } });
}

async function page(env, url) {
  const path = url.pathname === "/" ? "index.html" : url.pathname.slice(1), type = TYPES[path.split(".").pop()];
  if (!type || !/^(?:(?:lib|fonts)\/)?[\w@-]+(?:[.-][\w-]+)*$/.test(path)) return new Response("Not found", { status: 404 });
  const r = await fetch(REPO + env.GIT + "/" + path, { cf: { cacheEverything: true, cacheTtlByStatus: { "200-299": 86400, "400-599": 0 } } });
  if (!r.ok) return new Response("Not found", { status: r.status === 404 ? 404 : 502 });
  const live = path === "index.html" || path === "sw.js";
  return new Response(r.body, { headers: { "Content-Type": type, "Cache-Control": live ? "no-cache" : "public, max-age=3600", "X-Robots-Tag": "noindex", "X-Content-Type-Options": "nosniff" } });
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
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.startsWith("/traffic/")) return trafficTile(request, env, url);
    if (request.method === "GET" || request.method === "HEAD") return page(env, url);
    if (request.method !== "POST" || request.headers.get("Origin") !== url.origin) return reply(403, { error: "forbidden" });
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
        return reply(200, { alerts: results, traffic: env.TOMTOM_KEY ? await trafficPass(env, now) : null });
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
