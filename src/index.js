const API_BASE = "https://api.kichole.com/catalog/api";
const ORG_ID = "0ab00001-0000-0000-0000-000000000001";
const BRANCH_BASE = "https://starcineplex.com/branches";
const BOOKING_URL = "https://cineplexbd.com";
const QUERY = "doomsday";

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

// ── RSC Parser ────────────────────────────────────────────────────────────────

function extractRscPayloads(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\s*\[\s*\d+\s*,\s*("(?:\\.|[^"\\])*")\s*\]\s*\)/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    try { chunks.push(JSON.parse(m[1])); } catch {}
  }
  return chunks.join("");
}

function extractBalanced(src, start) {
  const open = src[start], close = open === "[" ? "]" : open === "{" ? "}" : null;
  if (!close) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (inStr) { esc = !esc && ch === "\\"; if (!esc && ch === '"') inStr = false; continue; }
    if (ch === '"') { inStr = true; }
    else if (ch === open) depth++;
    else if (ch === close && --depth === 0) return src.slice(start, i + 1);
  }
  return null;
}

function findByKey(stream, key, openCh) {
  const results = [], needle = `"${key}":`;
  let pos = 0;
  while (pos < stream.length) {
    const idx = stream.indexOf(needle, pos);
    if (idx === -1) break;
    let vs = idx + needle.length;
    while (vs < stream.length && stream[vs] === " ") vs++;
    if (stream[vs] === openCh) {
      const raw = extractBalanced(stream, vs);
      if (raw) { try { results.push(JSON.parse(raw)); } catch {} }
    }
    pos = idx + needle.length;
  }
  return results;
}

function isShow(o) {
  return o && typeof o.id === "string" && typeof o.movieId === "string" &&
    typeof o.date === "string" && typeof o.time === "string";
}

function isHall(o) {
  return o && typeof o.id === "string" && (o.name || o.displayName || o.hallName);
}

function parseBranch(html) {
  const stream = extractRscPayloads(html) || html;
  let shows = [], halls = [];
  for (const init of findByKey(stream, "initial", "{")) {
    if (Array.isArray(init.shows) && init.shows.some(isShow))
      shows = init.shows.filter(isShow);
    if (Array.isArray(init.halls) && init.halls.some(isHall))
      halls = init.halls.filter(isHall);
    if (!halls.length && init.venue?.halls?.some(isHall))
      halls = init.venue.halls.filter(isHall);
  }
  if (!shows.length)
    for (const arr of findByKey(stream, "shows", "["))
      if (arr.some(isShow)) { shows = arr.filter(isShow); break; }
  if (!halls.length)
    for (const arr of findByKey(stream, "halls", "["))
      if (arr.some(isHall)) { halls = arr.filter(isHall); break; }
  return { shows, halls };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function getText(val, lang = "en") {
  if (typeof val === "string") return val.trim();
  if (val && typeof val === "object") return (val[lang] || val[lang === "en" ? "bn" : "en"] || "").trim();
  return "";
}

function isSelling(s) {
  const st = (s.status || "").toLowerCase();
  if (!["selling","open","available","active"].includes(st)) return false;
  if (typeof s.totalSeats === "number" && s.totalSeats > 0)
    return typeof s.availableSeats === "number" && s.availableSeats > 0;
  return true;
}

function fmt12h(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(t || "");
  if (!m) return t || "";
  const hr = +m[1], sfx = hr >= 12 ? "PM" : "AM";
  return `${hr % 12 || 12}:${m[2]} ${sfx}`;
}

function fmtTaka(paisa) {
  return paisa > 0 ? `৳${Math.round(paisa / 100)}` : "N/A";
}

function findMovie(movies, q) {
  q = q.toLowerCase();
  return movies.find(m =>
    (getText(m.title, "en").toLowerCase().includes(q)) ||
    (getText(m.title, "bn").toLowerCase().includes(q)) ||
    (m.slug || "").includes(q)
  ) || null;
}

function buildSnapshot(movie, shows) {
  if (!movie) return { listed: false, shows: {} };
  return {
    listed: true,
    id: movie.id,
    slug: movie.slug,
    isNowShowing: !!movie.isNowShowing,
    isUpcoming: !!movie.isUpcoming,
    formats: [...(movie.formats || [])].sort(),
    shows: Object.fromEntries(shows.map(s => [s.id, {
      venueId: s.venueId,
      date: s.date, time: s.time, format: s.format,
      status: s.status,
      availableSeats: s.availableSeats,
      totalSeats: s.totalSeats,
      minPaisa: s.priceRange?.minPaisa,
    }])),
  };
}

function computeChanges(prev, curr, venuesMap) {
  if (!prev) return [];
  const changes = [];
  if (!prev.listed && curr.listed) {
    changes.push(`🆕 LISTED: ${curr.slug}`); return changes;
  }
  if (prev.listed && !curr.listed) {
    changes.push("⚠️ Disappeared from catalog!"); return changes;
  }
  for (const [f, label] of [["isNowShowing","Now Showing"],["isUpcoming","Upcoming"],["formats","Formats"]]) {
    if (JSON.stringify(prev[f]) !== JSON.stringify(curr[f]))
      changes.push(`🔄 ${label}: ${JSON.stringify(prev[f])} → ${JSON.stringify(curr[f])}`);
  }
  for (const [sid, s] of Object.entries(curr.shows || {})) {
    const vName = getText(venuesMap[s.venueId]?.name) || s.venueId || "?";
    const timeStr = `${s.date} ${fmt12h(s.time)}`;
    if (!prev.shows?.[sid]) {
      const icon = isSelling(s) ? "🚨 TICKETS LIVE" : "➕ NEW SHOW";
      changes.push(`${icon}: ${vName} | ${timeStr} [${s.format}] ${s.availableSeats}/${s.totalSeats} seats | ${fmtTaka(s.minPaisa)}`);
    } else {
      const old = prev.shows[sid];
      if (old.status !== s.status)
        changes.push(`🚨 STATUS: ${vName} ${timeStr} → ${old.status} → ${s.status}`);
      else if (old.availableSeats !== s.availableSeats) {
        const diff = (s.availableSeats || 0) - (old.availableSeats || 0);
        changes.push(`💺 SEATS: ${vName} ${timeStr} → ${old.availableSeats} → ${s.availableSeats} (${diff > 0 ? "+" : ""}${diff})`);
      }
    }
  }
  return changes;
}

// ── Telegram ──────────────────────────────────────────────────────────────────

async function tgSend(env, chatId, text) {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  }).catch(() => {});
}

// cron alert — শুধু owner-কে
async function sendTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  await tgSend(env, env.TELEGRAM_CHAT_ID, text);
}

async function sendNtfy(env, text, { title = "🎬 Doomsday Alert", priority = "urgent", tags = "rotating_light" } = {}) {
  const topic = env.NTFY_TOPIC;
  if (!topic) return;
  await fetch(`https://ntfy.sh/${topic}`, {
    method: "POST",
    headers: { "Title": title, "Priority": priority, "Tags": tags },
    body: text,
  }).catch(() => {});
}

// ── Telegram command handler ──────────────────────────────────────────────────

async function handleTelegramUpdate(env, update) {
  const msg = update.message || update.edited_message;
  if (!msg || !msg.text) return;

  const chatId = msg.chat.id;
  const text = msg.text.trim().toLowerCase().replace(/^\//, "");

  // optional: শুধু owner allow করো
  if (env.TELEGRAM_CHAT_ID && String(chatId) !== String(env.TELEGRAM_CHAT_ID)) {
    await tgSend(env, chatId, "⛔ Unauthorized.");
    return;
  }

  if (text === "status" || text === "স্ট্যাটাস") {
    const last = await env.DOOMSDAY_KV.get("last_result");
    if (!last) return tgSend(env, chatId, "এখনো কোনো check হয়নি।");
    const r = JSON.parse(last);
    return tgSend(env, chatId,
      `📊 Last check: ${r.checkedAt}\n` +
      `Listed: ${r.listed ? "✅" : "❌"}\n` +
      `Shows: ${r.totalShows} (Selling: ${r.sellingShows})\n` +
      `Changes detected: ${r.changes}\n` +
      (r.branchErrors?.length ? `Errors: ${r.branchErrors.join(", ")}` : "No errors")
    );
  }

  if (text === "check" || text === "চেক") {
    await tgSend(env, chatId, "⏳ Manual check শুরু হচ্ছে...");
    try {
      const result = await runCheck(env);
      return tgSend(env, chatId,
        result.changes.length
          ? `✅ Done! ${result.changes.length} change(s):\n${result.changes.join("\n")}`
          : "✅ Done. কোনো পরিবর্তন নেই।"
      );
    } catch (e) {
      return tgSend(env, chatId, `❌ Check failed: ${e.message}`);
    }
  }

  if (text === "shows" || text === "শোজ") {
    const snap = await env.DOOMSDAY_KV.get("snapshot");
    if (!snap) return tgSend(env, chatId, "কোনো snapshot নেই।");
    const s = JSON.parse(snap);
    if (!s.listed) return tgSend(env, chatId, "Movie এখনো listed না।");
    const showList = Object.values(s.shows);
    if (!showList.length) return tgSend(env, chatId, "কোনো show নেই।");
    const lines = showList
      .sort((a, b) => `${a.date}${a.time}` < `${b.date}${b.time}` ? -1 : 1)
      .map(sh => `• ${sh.date} ${fmt12h(sh.time)} | ${sh.format} | ${sh.status} | ${sh.availableSeats ?? "?"}/${sh.totalSeats ?? "?"} seats`);
    return tgSend(env, chatId, `🎬 Doomsday shows (${showList.length}):\n${lines.join("\n")}`);
  }

  if (text === "help" || text === "হেল্প") {
    return tgSend(env, chatId,
      "📋 Commands:\n" +
      "/status — last check info\n" +
      "/check — force run now\n" +
      "/shows — সব show list\n" +
      "/help — এই message"
    );
  }

  await tgSend(env, chatId, `❓ বুঝিনি। /help লিখলে commands দেখাবে।`);
}

// ── Core ──────────────────────────────────────────────────────────────────────

async function scrapeBranch(slug) {
  const url = `${BRANCH_BASE}/${encodeURIComponent(slug)}`;
  const res = await fetch(url, { headers: { ...HEADERS, Accept: "text/html,application/xhtml+xml" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseBranch(await res.text());
}

async function runCheck(env) {
  const [movies, venues] = await Promise.all([
    fetch(`${API_BASE}/movies?listing=active&orgId=${ORG_ID}`, { headers: HEADERS }).then(r => r.json()),
    fetch(`${API_BASE}/venues?orgId=${ORG_ID}`, { headers: HEADERS }).then(r => r.json()),
  ]);

  const venuesMap = Object.fromEntries(venues.map(v => [v.id, v]));
  const movie = findMovie(movies, QUERY);

  const hallsMap = {};
  const matchingShows = [];
  const branchResults = [];

  await Promise.allSettled(venues.map(async venue => {
    try {
      const parsed = await scrapeBranch(venue.slug);
      parsed.halls.forEach(h => { if (h.id) hallsMap[h.id] = h; });
      const vShows = parsed.shows
        .map(s => ({ ...s, venueId: s.venueId || venue.id }))
        .filter(s => movie && s.movieId === movie.id);
      matchingShows.push(...vShows);
      branchResults.push({ venue, shows: vShows, error: null });
    } catch (e) {
      branchResults.push({ venue, shows: [], error: e.message });
    }
  }));

  let prev = null;
  try { prev = JSON.parse(await env.DOOMSDAY_KV.get("snapshot") || "null"); } catch {}

  const curr = buildSnapshot(movie, matchingShows);
  const changes = computeChanges(prev, curr, venuesMap);

  await env.DOOMSDAY_KV.put("snapshot", JSON.stringify(curr));
  await env.DOOMSDAY_KV.put("last_check", new Date().toISOString());
  await env.DOOMSDAY_KV.put("last_result", JSON.stringify({
    checkedAt: new Date().toISOString(),
    listed: curr.listed,
    totalShows: matchingShows.length,
    sellingShows: matchingShows.filter(isSelling).length,
    changes: changes.length,
    branchErrors: branchResults.filter(b => b.error).map(b => `${b.venue.slug}: ${b.error}`),
  }));

  if (changes.length > 0) {
    const hasTickets = changes.some(c => c.includes("TICKETS LIVE"));
    const alert = `🚨 Doomsday Alert!\n${changes.join("\n")}\n\n🎟️ ${BOOKING_URL}`;
    await Promise.all([
      sendNtfy(env, alert, {
        title: hasTickets ? "🎟️ TICKETS LIVE!" : "🎬 Doomsday Update",
        priority: hasTickets ? "urgent" : "default",
        tags: hasTickets ? "rotating_light,ticket" : "movie_camera",
      }),
      sendTelegram(env, alert),
    ]);
  }

  return { changes, curr, branchResults, movie };
}

// ── Entry ─────────────────────────────────────────────────────────────────────

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env).catch(e => console.error("[cron]", e)));
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Telegram webhook endpoint
    if (url.pathname === "/telegram-webhook" && request.method === "POST") {
      try {
        const update = await request.json();
        ctx.waitUntil(handleTelegramUpdate(env, update));
      } catch {}
      return new Response("ok", { status: 200 });
    }

    if (url.pathname === "/check") {
      const result = await runCheck(env);
      return Response.json({ ok: true, changes: result.changes.length, ...result.curr });
    }

    if (url.pathname === "/state") {
      const snap = await env.DOOMSDAY_KV.get("snapshot");
      return new Response(snap || "{}", { headers: { "Content-Type": "application/json" } });
    }

    const last = await env.DOOMSDAY_KV.get("last_result");
    return Response.json(last ? JSON.parse(last) : { status: "not yet run" });
  },
};
