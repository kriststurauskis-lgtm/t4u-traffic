// T4U TRAFFIC — AI vietas apraksts (Cloudflare Worker)
// Ielīmē šo kodu Cloudflare Worker redaktorā.
// Iestatījumos pievieno slepeno mainīgo (Secret): ANTHROPIC_API_KEY = tava Claude API atslēga.

const ALLOWED_ORIGIN = "https://kriststurauskis-lgtm.github.io";
const MODEL = "claude-haiku-5-5";

const SYSTEM = `Tu palīdzi Transfer4you šoferiem Francijas un Šveices Alpos brīdināt vienam otru par situāciju uz ceļa.
No dotajiem karšu datiem uzraksti VIENU īsu teikumu latviešu valodā (līdz 18 vārdiem), kas precīzi pasaka, KUR tieši tas ir, lai cits šoferis uzreiz saprot.
Noteikumi:
- Sāc ar ceļa numuru, ja tas ir zināms (piem. A40, N205, D902).
- Izmanto tuvāko izbrauktuvi, tuneli, pāreju vai apdzīvotu vietu un attālumu līdz tai.
- Ja zināms virziens, pasaki to (piem. "virzienā uz Chamonix" vai "virzienā uz Ženēvu").
- Vietu nosaukumus raksti oriģinālā (franču), piem. Cluses, Sallanches, Val Thorens.
- Neizdomā neko, kas nav datos. Ja datu maz, raksti īsāk.
- Neatkārto notikumu (sniegs, avārija u.c.), tikai vietu.
- Atbildē tikai pats teikums, bez pēdiņām un bez paskaidrojumiem.`;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin === ALLOWED_ORIGIN ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    if (request.method === "OPTIONS") return new Response(null, { headers: cors(origin) });
    if (request.method !== "POST") return new Response("T4U TRAFFIC AI ok", { headers: cors(origin) });
    // only our own page may use the key
    if (origin !== ALLOWED_ORIGIN) return new Response("forbidden", { status: 403 });

    let facts;
    try { facts = await request.json(); } catch { return new Response("bad json", { status: 400, headers: cors(origin) }); }
    const text = JSON.stringify(facts).slice(0, 3000); // keep requests small and cheap

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 120,
        system: SYSTEM,
        messages: [{ role: "user", content: "Karšu dati:\n" + text }],
      }),
    });
    if (!r.ok) {
      return new Response(JSON.stringify({ error: "ai " + r.status }), { status: 502, headers: { ...cors(origin), "content-type": "application/json" } });
    }
    const j = await r.json();
    const out = (j.content || []).filter(c => c.type === "text").map(c => c.text).join(" ").trim().replace(/^["„]|["“]$/g, "");
    return new Response(JSON.stringify({ text: out }), { headers: { ...cors(origin), "content-type": "application/json" } });
  },
};
