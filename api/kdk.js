// Vercel Serverless Function: /api/kdk
// Free DB: Upstash Redis (via Vercel Storage Marketplace, zero npm packages needed)
// Required Env Vars (auto-added when you connect Upstash Redis in Vercel Storage):
//   UPSTASH_REDIS_REST_URL   (or KV_REST_API_URL)
//   UPSTASH_REDIS_REST_TOKEN (or KV_REST_API_TOKEN)
// Optional Env Var:
//   ADMIN_PIN (default: "4321")

const REDIS_KEY = "pickleball_kdk:tournaments:v1";

function getRedisConfig() {
  const url =
    process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL || "";
  const token =
    process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN || "";
  return {
    url: url.replace(/\/+$/, ""),
    token: token.trim(),
  };
}

function getAdminPin() {
  return String(process.env.ADMIN_PIN || "4321").trim();
}

function nowKstString() {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(
    d.getUTCDate()
  )} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(
    d.getUTCSeconds()
  )}`;
}

async function redisCommand(commandArray) {
  const { url, token } = getRedisConfig();
  if (!url || !token) {
    const err = new Error("missing_env_UPSTASH_REDIS");
    err.code = "missing_env_UPSTASH_REDIS";
    throw err;
  }
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commandArray),
  });
  const data = await resp.json().catch(() => null);
  if (!resp.ok || (data && data.error)) {
    const msg = (data && data.error) || `redis_http_${resp.status}`;
    throw new Error(msg);
  }
  return data ? data.result : null;
}

async function loadTournaments() {
  const raw = await redisCommand(["GET", REDIS_KEY]);
  if (!raw) return [];
  try {
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

async function saveTournaments(list) {
  await redisCommand(["SET", REDIS_KEY, JSON.stringify(list)]);
}

function getLatestUpdated(list) {
  let latest = "";
  for (const t of list) {
    if (t && t.updatedAt && t.updatedAt > latest) latest = t.updatedAt;
  }
  return latest;
}

function sanitizeTournament(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const title = String(raw.title || "").trim().slice(0, 120);
  const date = String(raw.date || "").trim().slice(0, 20);
  const courtCount = Math.max(1, Math.min(3, parseInt(raw.courtCount, 10) || 1));
  const gamesPerPlayer = Math.max(
    3,
    Math.min(6, parseInt(raw.gamesPerPlayer, 10) || 4)
  );
  const status = raw.status === "completed" ? "completed" : "in_progress";
  const players = Array.isArray(raw.players) ? raw.players : [];
  const matches = Array.isArray(raw.matches) ? raw.matches : [];
  return {
    id,
    title,
    date,
    courtCount,
    gamesPerPlayer,
    status,
    players,
    matches,
  };
}

function setNoCache(res) {
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Content-Type", "application/json; charset=utf-8");
}

function readJsonBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch (e) {
      return {};
    }
  }
  return req.body;
}

module.exports = async function handler(req, res) {
  setNoCache(res);

  if (req.method === "OPTIONS") {
    res.setHeader("Allow", "GET, POST, OPTIONS");
    return res.status(200).json({ ok: true });
  }

  const { url, token } = getRedisConfig();
  if (!url || !token) {
    return res.status(500).json({
      ok: false,
      error: "missing_env_UPSTASH_REDIS",
      message:
        "Vercel Storage에서 Upstash Redis를 연결한 뒤 Redeploy해 주세요. (환경변수 UPSTASH_REDIS_REST_URL / TOKEN 필요)",
    });
  }

  try {
    if (req.method === "GET") {
      const list = await loadTournaments();
      return res.status(200).json({
        ok: true,
        storage: "upstash_redis",
        tournaments: list,
        last_updated: getLatestUpdated(list),
      });
    }

    if (req.method !== "POST") {
      return res
        .status(405)
        .json({ ok: false, error: "method_not_allowed" });
    }

    const body = readJsonBody(req);
    const action = String(body.action || "").trim();
    const pin = String(body.pin || "").trim();
    const adminPin = getAdminPin();

    if (action === "verify_pin") {
      if (!pin || pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "invalid_pin",
          message: "비밀번호가 일치하지 않습니다.",
        });
      }
      return res.status(200).json({ ok: true });
    }

    const list = await loadTournaments();
    const ts = nowKstString();

    if (action === "upsert") {
      const clean = sanitizeTournament(body.tournament);
      if (!clean) {
        return res
          .status(400)
          .json({ ok: false, error: "invalid_tournament" });
      }
      const idx = list.findIndex((t) => t && t.id === clean.id);
      if (idx >= 0 && list[idx].status === "completed" && pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "locked",
          message: "종료된 경기입니다. 관리자 비밀번호가 필요합니다.",
        });
      }
      clean.updatedAt = ts;
      if (idx >= 0) {
        list[idx] = clean;
      } else {
        list.unshift(clean);
      }
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: clean,
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "score") {
      const id = String(body.id || "").trim();
      const matchId = String(body.matchId || "").trim();
      const teamNum = body.teamNum;
      const scoreRaw = body.score;

      if (!id || !matchId || (teamNum !== 1 && teamNum !== 2)) {
        return res.status(400).json({ ok: false, error: "invalid_payload" });
      }

      let score = null;
      if (scoreRaw !== null && scoreRaw !== undefined && scoreRaw !== "") {
        const n = parseInt(scoreRaw, 10);
        if (!Number.isFinite(n) || n < 0 || n > 99) {
          return res.status(400).json({ ok: false, error: "invalid_score" });
        }
        score = n;
      }

      const idx = list.findIndex((t) => t && t.id === id);
      if (idx < 0) {
        return res.status(404).json({ ok: false, error: "not_found" });
      }
      const target = list[idx];
      if (target.status === "completed" && pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "locked",
          message: "종료된 경기입니다. 관리자 비밀번호가 필요합니다.",
        });
      }

      const match = (target.matches || []).find((m) => m && m.id === matchId);
      if (!match) {
        return res.status(404).json({ ok: false, error: "match_not_found" });
      }
      if (teamNum === 1) match.score1 = score;
      else match.score2 = score;

      target.updatedAt = ts;
      list[idx] = target;
      await saveTournaments(list);

      return res.status(200).json({
        ok: true,
        tournament: target,
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "finish") {
      const id = String(body.id || "").trim();
      const idx = list.findIndex((t) => t && t.id === id);
      if (idx < 0) {
        return res.status(404).json({ ok: false, error: "not_found" });
      }
      if (list[idx].status === "completed" && pin && pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "invalid_pin",
          message: "비밀번호가 일치하지 않습니다.",
        });
      }
      list[idx].status = "completed";
      list[idx].updatedAt = ts;
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: list[idx],
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "set_age_order") {
      const id = String(body.id || "").trim();
      const idx = list.findIndex((t) => t && t.id === id);
      if (idx < 0) {
        return res.status(404).json({ ok: false, error: "not_found" });
      }
      const orders = body.ageOrders && typeof body.ageOrders === "object" ? body.ageOrders : {};
      const players = Array.isArray(list[idx].players) ? list[idx].players : [];
      for (const p of players) {
        if (!p || !p.id) continue;
        if (Object.prototype.hasOwnProperty.call(orders, p.id)) {
          const n = parseInt(orders[p.id], 10);
          if (Number.isFinite(n) && n >= 1 && n <= 99) {
            p.ageOrder = n;
          } else {
            delete p.ageOrder;
          }
        }
      }
      list[idx].players = players;
      list[idx].updatedAt = ts;
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournament: list[idx],
        tournaments: list,
        last_updated: ts,
      });
    }

    if (action === "delete") {
      const id = String(body.id || "").trim();
      const idx = list.findIndex((t) => t && t.id === id);
      if (idx < 0) {
        return res.status(404).json({ ok: false, error: "not_found" });
      }
      if (pin !== adminPin) {
        return res.status(403).json({
          ok: false,
          error: "locked",
          message: "경기 기록 삭제는 관리자 비밀번호가 필요합니다.",
        });
      }
      list.splice(idx, 1);
      await saveTournaments(list);
      return res.status(200).json({
        ok: true,
        tournaments: list,
        last_updated: getLatestUpdated(list),
      });
    }

    return res.status(400).json({ ok: false, error: "unknown_action" });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: "server_error",
      message: String(err && err.message ? err.message : err),
    });
  }
};
