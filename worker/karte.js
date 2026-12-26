// T4U TRAFFIC: kopīgās kartes serveris (Cloudflare Worker "karte" + D1 datubāze "t4u-karte").
// Bindings: DB (D1), DRIVER_CODE (secret), TOMTOM_KEY (secret, optional: live traffic), LIMIT and WRITES (rate limits).
// No secrets belong in this file.
// Every call is a POST with a text/plain JSON body {code, op, ...}: browsers send it without a preflight request.

const ORIGIN = "https://transfer4yo-traffic.github.io";
const HOUR = 3600000;
// Police checks are accepted only in France: Swiss law (art. 98a LCR) bans warning a group about them.
const LIFE = { help: 4, closed: 12, accident: 4, chains: 4, ice: 4, rock: 4, snow: 4, jam: 4, works: 4, police: 2, other: 4 };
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
  const r = await fetch("https://api.tomtom.com/maps/orbis/traffic/flow/raster/tile/" + z + "/" + x + "/" + y + "?apiVersion=2&tileSize=512&style=" + style, { headers: { "TomTom-Api-Key": env.TOMTOM_KEY.trim() } });
  if (!r.ok) {
    // never log the key itself, only what it looks like
    const key = env.TOMTOM_KEY.trim();
    console.error(JSON.stringify({ tomtom: r.status, error: (await r.text()).slice(0, 200), keyLength: key.length, keyIsUuid: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key), keyIsPlain: /^[A-Za-z0-9]+$/.test(key) }));
    return new Response(null, { status: 502 });
  }
  return new Response(r.body, { headers: { "Content-Type": r.headers.get("Content-Type") ?? "image/png", "Cache-Control": "public, max-age=180" } });
}

// Official road events (closures, jams, accidents, works) that the French state publishes as open data (Bison Fute, Licence Ouverte).
// The file is about 1.6 MB and changes once an hour, so the cron job reads it and keeps only the short list for the drivers' area.
const FEED = "https://tipi.bison-fute.gouv.fr/bison-fute-ouvert/publicationsDIR/Evenementiel-DIR/grt/RRN/content.xml";
const plain = s => s.replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d))
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const tag = (s, n) => { const m = s.match(new RegExp("<(?:\\w+:)?" + n + "(?: [^>]*)?>([^<]*)<")); return m ? plain(m[1]) : ""; };
function kind(type, text) {
  const shut = /ferm(?:é|et|eture|ée)|coup(?:é|ure)|interdit/i.test(text);
  if (/^AbnormalTraffic$/.test(type)) return "jam";
  if (/^Accident$/.test(type)) return "accident";
  if (/Works$/.test(type)) return "works";
  if (/^WeatherRelated|^NonWeatherRelated|^PoorEnvironment/.test(type)) return /\bcol\b|cormet/i.test(text) && shut ? "pass" : shut ? "closed" : "weather";
  if (/^ReroutingManagement$/.test(type)) return /bretelle/i.test(text) ? "exits" : "limit";
  if (/Obstruction$/.test(type)) return "obstacle";
  if (/Management$/.test(type)) return shut ? "closed" : "limit";
  return "info";
}
function parseFeed(xml, now) {
  const out = [];
  for (let i = xml.indexOf("situation id="); i >= 0; ) {
    const next = xml.indexOf("situation id=", i + 13), s = xml.slice(i, next < 0 ? undefined : next);
    i = next;
    const j = s.indexOf("latitude>");
    if (j < 0) continue;
    const near = parseFloat(s.slice(j + 9, j + 20)), g = s.indexOf("longitude>", j), nearLon = parseFloat(s.slice(g + 10, g + 21));
    if (!(near > 44.9 && near < 46.7 && nearLon > 5.5 && nearLon < 7.3)) continue;
    if (tag(s, "confidentiality") !== "noRestriction") continue;
    const recs = s.split(/<(?:\w+:)?situationRecord /).slice(1).filter(r => { const e = Date.parse(tag(r, "overallEndTime")); return !(e < now); });
    const r = recs[0], type = r?.match(/^xsi:type="(?:\w+:)?(\w+)"/)?.[1];
    if (!type) continue;
    const comments = [...r.matchAll(/<(?:\w+:)?generalPublicComment>([\s\S]*?)<\/(?:\w+:)?generalPublicComment>/g)].map(m => [tag(m[1], "value"), tag(m[1], "commentType")]);
    const text = comments.filter(c => c[1] === "description").map(c => c[0]).join(" "), way = comments.map(c => c[0]).find(c => /^De .+ vers .+/.test(c)) ?? "";
    const names = {};
    for (const m of r.matchAll(/<(?:\w+:)?value lang="fr">([^<]+)<[\s\S]{0,120}?tpegOtherPointDescriptorType>(\w+)</g)) names[m[2]] ??= plain(m[1]);
    const road = (names.linkName || tag(r, "roadNumber") || (text.match(/\bR?([ND])\s?(\d+\w?)/) ?? []).slice(1).join("")).replace(/^R(?=[ND])/, "").replace(/^([A-Z])0*(\d)/, "$1 $2");
    const from = r.match(/<(?:\w+:)?from [\s\S]*?<\/(?:\w+:)?from>/)?.[0] ?? r, t = Date.parse(tag(s, "situationVersionTime")) || now;
    const ev = kind(type, text);
    // a jam that nobody has updated for hours is no longer worth showing
    if (ev === "jam" && now - t > 5 * HOUR) continue;
    out.push({ id: clip(s.slice(14, s.indexOf('"', 14)), 40), ev, road: clip(road, 20), town: clip(names.townName, 60), text: clip(text, 400), way: clip(way, 120),
      queue: Number(tag(r, "queueLength")) || null, lat: +tag(from, "latitude"), lon: +tag(from, "longitude"), t });
  }
  return out;
}
async function readFeed(env, now) {
  for (let i = 0; i < 6; i++) {
    try {
      // their server refuses the secure connection now and then, so try a few times
      const r = await fetch(FEED, { signal: AbortSignal.timeout(20000) });
      if (r.ok) {
        const src = Date.parse(r.headers.get("Last-Modified") ?? "") || now, old = await env.DB.prepare("SELECT src FROM feed WHERE id='fr'").first();
        if (old && old.src === src) { await env.DB.prepare("UPDATE feed SET at=? WHERE id='fr'").bind(now).run(); return; }
        const xml = await r.text();
        if (!xml.includes("situation id=")) throw new Error("unexpected feed");
        await env.DB.prepare("INSERT INTO feed (id,data,src,at) VALUES ('fr',?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, src=excluded.src, at=excluded.at")
          .bind(JSON.stringify(parseFeed(xml, now)), src, now).run();
        return;
      }
      await r.body?.cancel();
    } catch (e) { if (i === 5) console.error(JSON.stringify({ feed: String(e) })); }
    await new Promise(z => setTimeout(z, 1500));
  }
  console.error(JSON.stringify({ feed: "no answer" }));
}

async function add(env, b, now) {
  const life = LIFE[b.ev] * HOUR;
  if (!life || !isId(b.id)) return reply(400, { error: "bad" });
  const lat = num(b.lat, 35, 60), lon = num(b.lon, -10, 20), hasPos = lat !== null && lon !== null;
  const place = clip(b.place, 160), note = clip(b.note, 300), dir = ["up", "down", "both"].includes(b.dir) ? b.dir : null;
  if (b.ev === "police" && (b.cc !== "fr" || !hasPos)) return reply(400, { error: "bad" });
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
        // yesterday's official news is worse than none
        const f = await env.DB.prepare("SELECT data,src FROM feed WHERE id='fr' AND src>?").bind(now - 6 * HOUR).first().catch(() => null);
        return reply(200, { alerts: results, official: f ? { at: f.src, a: JSON.parse(f.data) } : null, traffic: env.TOMTOM_KEY ? await trafficPass(env, now) : null });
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
  // every 15 minutes: read the official events and delete everything that has expired or was cleared more than an hour ago
  async scheduled(event, env) {
    const now = Date.now();
    await env.DB.prepare("DELETE FROM alerts WHERE expires<? OR cleared<?").bind(now, now - HOUR).run();
    await readFeed(env, now);
  },
};
