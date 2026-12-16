// Trend-Jacking Optimizer AI backend.
// Keeps the Gemini API key secret on the server and only runs the two tasks the site needs.
const MAX_TREND_BATCH = 25;

const clip = (v, n) => String(v ?? "").slice(0, n);
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

function brandBlock(b) {
  return `Brand: ${b.bn}\nIndustry: ${b.ind}\nBrand type: ${b.bt}\nMarket: ${b.co}\nGoal: ${b.gl}\nWho they are: ${b.bd}\nNever touch: ${b.nv}`;
}

function findPrompt(b) {
  return `List 15 short-form video trends popular on TikTok, Instagram Reels and YouTube Shorts in the ${b.co} market right now (this week, ${b.date}), useful for ${b.ind || "consumer"} brands. Mix sounds, memes, challenges and formats, at least 3 of each. Skip anything about tragedy or politics.\nReply with only a JSON array:\n[{"name":"short name","category":"sound|meme|challenge|format","what":"what people do, max 20 words","days_in":days since it started,"stage":"emerging|rising|peak|fading","buzz":1-6 how big it is,"reels_lag":days until it reaches Reels (0-3, or -1 if it won't),"shorts_lag":days until it reaches Shorts (0-4, or -1)}]`;
}

function scorePrompt(b, trends) {
  const items = trends.map((x, i) => `${i}. ${x.n} [${x.c}]${x.what ? " - " + x.what : ""}`).join("\n");
  return `You are a social media strategist for this brand.\n\n${brandBlock(b)}\n\nFor each trend below, judge how well it fits the brand and write the brand's angle on it. Almost any trend can be made to relate to a brand with the right twist, and virality is fleeting, so look hard for a genuine angle before scoring low. Only score safety 1-2 when the trend touches tragedy, politics, cruelty, health claims, legal or brand-reputation risk, or the never-touch list.\n\nTrends:\n${items}\n\nReply with only a JSON array, one object per trend in the same order:\n[{"i":0,"audience":1-5,"tone":1-5,"product":1-5,"safety":1-5,"angle":"the brand's take, max 18 words","idea":"hook plus 2-3 shots, max 35 words","film_hours":1-8,"edit_days":0-2}]`;
}

async function askGemini(key, prompt, web) {
  const model = Netlify.env.get("GEMINI_MODEL") || "gemini-flash-latest";
  const call = async (withSearch) => {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        ...(withSearch ? { tools: [{ google_search: {} }] } : {}),
        generationConfig: { maxOutputTokens: 6000 },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data?.error?.message || "upstream error");
      err.status = res.status;
      throw err;
    }
    return data;
  };
  let data;
  try { data = await call(web); }
  catch (e) { if (!web) throw e; data = await call(false); }   // free search quota used up: answer without search
  const cand = data?.candidates?.[0] || {};
  const text = (cand.content?.parts || []).map((p) => p.text || "").join("");
  const sources = (cand.groundingMetadata?.groundingChunks || [])
    .map((c) => c.web).filter((w) => w?.uri).slice(0, 10).map((w) => ({ url: w.uri, title: w.title || w.uri }));
  return { text, sources };
}

export default async (req) => {
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== new URL(req.url).host) return json({ error: "origin" }, 403);
  const key = Netlify.env.get("GEMINI_API_KEY");
  if (!key) return json({ error: "missing_key" }, 500);

  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }
  const b0 = body?.brand || {};
  const b = {
    bn: clip(b0.bn, 40), ind: clip(b0.ind, 40), bt: clip(b0.bt, 20), co: clip(b0.co, 20),
    gl: clip(b0.gl, 20), bd: clip(b0.bd, 800), nv: clip(b0.nv, 200), date: clip(b0.date, 10),
  };

  let prompt, web = false;
  if (body?.task === "find") { prompt = findPrompt(b); web = true; }
  else if (body?.task === "score") {
    const trends = (Array.isArray(body.trends) ? body.trends : []).slice(0, MAX_TREND_BATCH)
      .map((t) => ({ n: clip(t?.n, 60), c: clip(t?.c, 12), what: clip(t?.what, 160) })).filter((t) => t.n);
    if (!trends.length) return json({ error: "bad_request" }, 400);
    prompt = scorePrompt(b, trends);
  } else return json({ error: "bad_request" }, 400);

  // Stream spaces while the AI works so the connection stays open, then send the JSON answer.
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctrl) {
      const ping = setInterval(() => ctrl.enqueue(enc.encode(" ")), 5000);
      try {
        const out = await askGemini(key, prompt, web);
        ctrl.enqueue(enc.encode(JSON.stringify(out)));
      } catch (e) {
        ctrl.enqueue(enc.encode(JSON.stringify({ error: e.status === 429 ? "rate" : "upstream" })));
      } finally {
        clearInterval(ping);
        ctrl.close();
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
};

export const config = { path: "/api/ai" };
