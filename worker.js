// =====================================================================
//  Gritting Decision Tool — Cloudflare Worker ("gritting-brain")
//  Based on my CA2 River Watch worker. Two jobs:
//    GET  /forecast?points=532:53.428:-6.241,875:53.537:-7.362,...
//         -> live Met Éireann point forecasts (HARMONIE), parsed to JSON
//    POST /ask   (or POST /)   { system: "...", messages: [...] }
//         -> Claude's explanation   { reply: "..." } or { error: "..." }
//
//  YOUR API KEY IS NOT IN THIS FILE, AND MUST NEVER BE.
//  Add it in Cloudflare:  Worker -> Settings -> Variables and Secrets
//      -> Add -> Type: Secret -> Name: ANTHROPIC_API_KEY -> paste key
//  Optional: Type: Text -> Name: ALLOWED_ORIGIN -> https://kln-lkn.github.io
//      (limits who can use /ask; /forecast is public data and stays open)
//
//  Live source: Met Éireann open forecast API (licence CC BY 4.0,
//  attribution "Contains Met Éireann data"). No key needed.
// =====================================================================

const MODEL = "claude-sonnet-5-5";   // same brain as CA2 (Claude Sonnet 5.5)
const MAX_CHARS = 100000;            // refuse oversized /ask requests (protects credit)
const MET_URL = "https://openaccess.pf.api.met.ie/metno-wdb2ts/locationforecast";
const FORECAST_HOURS = 48;           // keep tonight + tomorrow night
const MAX_POINTS = 10;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowedList = (env.ALLOWED_ORIGIN || "*").split(",").map(s => s.trim());
    const anyOrigin = allowedList.includes("*");
    const originOk = anyOrigin || allowedList.includes(origin);

    const cors = {
      "Access-Control-Allow-Origin": anyOrigin ? "*" : (originOk ? origin : allowedList[0]),
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      "Vary": "Origin",
    };
    const send = (obj, status = 200) =>
      new Response(JSON.stringify(obj), {
        status,
        headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
      });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    // ---------------- live forecast ----------------
    if (request.method === "GET" && url.pathname === "/forecast") {
      const points = parsePoints(url.searchParams.get("points") || "");
      if (points.error) return send({ error: points.error }, 400);
      const results = await Promise.all(points.list.map(p => getForecast(p)));
      const stations = {};
      for (const r of results) stations[r.id] = r;
      return send({
        fetched_at: new Date().toISOString(),
        source: {
          name: "Met Éireann point forecast (HARMONIE-AROME / ECMWF)",
          url: MET_URL,
          licence: "CC BY 4.0 — Contains Met Éireann data",
          times: "UTC (equal to Irish time in winter)",
        },
        stations,
      });
    }

    // ---------------- Claude ----------------
    if (request.method === "POST" && (url.pathname === "/ask" || url.pathname === "/")) {
      if (!originOk) return send({ error: "This website is not allowed to use this bot." }, 403);
      if (!env.ANTHROPIC_API_KEY) return send({ error: "Worker is missing the ANTHROPIC_API_KEY secret." }, 500);

      let body;
      try { body = await request.json(); }
      catch { return send({ error: "Request body must be JSON." }, 400); }

      const system = typeof body.system === "string" ? body.system : "";
      const messages = body.messages;
      if (!Array.isArray(messages) || messages.length === 0) {
        return send({ error: "Request needs a non-empty 'messages' array." }, 400);
      }
      const size = JSON.stringify(body).length;
      if (size > MAX_CHARS) return send({ error: `Request too large (${size} characters, limit ${MAX_CHARS}).` }, 413);

      let apiRes, data;
      try {
        apiRes = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": env.ANTHROPIC_API_KEY,
            "anthropic-version": "2026-10-21",
            "anthropic-beta": "server-side-fallback-2026-07-01",
          },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: 8000,
            system,
            messages,
            output_config: { effort: "low" }, // short, factual explanations; keeps cost down
            fallbacks: "default",             // if Claude declines, retry on a fallback model
          }),
        });
        data = await apiRes.json();
      } catch (e) {
        return send({ error: "Could not reach Claude: " + e.message }, 502);
      }
      if (!apiRes.ok) {
        const msg = (data && data.error && data.error.message) || "unknown error";
        return send({ error: `Claude API error ${apiRes.status}: ${msg}` }, 502);
      }
      if (data.stop_reason === "refusal") return send({ reply: "Sorry, I can't help with that question." });

      const text = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("\n").trim();
      return send({
        reply: text || "(No answer was returned - please try again.)",
        model: data.model,
        usage: data.usage ? { input_tokens: data.usage.input_tokens, output_tokens: data.usage.output_tokens } : null,
      });
    }

    return send({ error: "Use GET /forecast?points=... or POST /ask." }, 404);
  },
};

// "532:53.428:-6.241,875:53.537:-7.362" -> [{id, lat, lon}], restricted to Ireland
function parsePoints(s) {
  const list = [];
  for (const part of s.split(",").map(x => x.trim()).filter(Boolean)) {
    const [id, lat, lon] = part.split(":");
    const la = Number(lat), lo = Number(lon);
    if (!/^\d{1,6}$/.test(id || "") || !isFinite(la) || !isFinite(lo)) return { error: `Bad point '${part}' (use id:lat:lon).` };
    if (la < 51 || la > 56 || lo < -11 || lo > -5) return { error: `Point '${part}' is outside Ireland.` };
    list.push({ id, lat: la, lon: lo });
  }
  if (list.length === 0) return { error: "No points given." };
  if (list.length > MAX_POINTS) return { error: `At most ${MAX_POINTS} points.` };
  return { list };
}

async function getForecast({ id, lat, lon }) {
  const src = `${MET_URL}?lat=${lat};long=${lon}`;
  try {
    const res = await fetch(src, { cf: { cacheTtl: 0 } });
    if (!res.ok) return { id, lat, lon, error: `Met Éireann returned HTTP ${res.status}` };
    const xml = await res.text();
    return { id, lat, lon, url: src, ...parseMet(xml) };
  } catch (e) {
    return { id, lat, lon, error: "Could not reach Met Éireann: " + e.message };
  }
}

// Met Éireann XML -> { created, model_run, next_run, hours:[{t,temp,dewpt}], precip:[{from,to,mm,prob}] }
function parseMet(xml) {
  const attr = (tag, name) => { const m = tag.match(new RegExp(name + '="([^"]*)"')); return m ? m[1] : null; };
  const created = attr(xml.match(/<weatherdata[^>]*>/)?.[0] || "", "created");
  const harmonie = xml.match(/<model name="harmonie"[^>]*>/)?.[0] || "";
  const limit = Date.now() + FORECAST_HOURS * 3600e3;
  const hours = [], precip = [];
  const re = /<time datatype="forecast" from="([^"]+)" to="([^"]+)">([\s\S]*?)<\/time>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    const [, from, to, body] = m;
    if (Date.parse(from) > limit) break;
    if (from === to) {
      const t = body.match(/<temperature [^>]*value="([^"]+)"/);
      const d = body.match(/<dewpointTemperature [^>]*value="([^"]+)"/);
      if (t) hours.push({ t: from, temp: Number(t[1]), dewpt: d ? Number(d[1]) : null });
    } else if (Date.parse(to) - Date.parse(from) === 3600e3) {   // hourly precipitation only
      const p = body.match(/<precipitation [^>]*>/);
      if (p) precip.push({ from, to, mm: Number(attr(p[0], "value")), prob: Number(attr(p[0], "probability")) });
    }
  }
  return { created, model_run: attr(harmonie, "termin"), next_run: attr(harmonie, "nextrun"), hours, precip };
}
