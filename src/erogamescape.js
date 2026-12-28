"use strict";

// 클라이언트가 제공한 SQL이나 주소를 실행하지 않는다. 자동·수동 모두 같은 열을 검사한다.
const FORM_URL = "https://erogamescape.org/~ap2/ero/toukei_kaiseki/sql_for_erogamer_form.php";
const FIELDS = [
  "request_vn","pov_list","game_id","vndb","gamename","brandname","brand_url",
  "sellday","model","erogame","median","average2","count2","stdev","max2","min2",
  "total_play_time_median","time_before_understanding_fun_median"
];
const REVIEW_FIELDS = ["review_id","review_user","tokuten","review_text_hex"];
const VN_ID = /^v[1-9]\d{0,8}$/;
const GAME_ID = /^[1-9]\d{0,9}$/;
const MAX_ROWS = 100;
const MAX_TABLE_BYTES = 256 * 1024;
const MAX_REVIEW_BYTES = 80 * 1024;

function assertInput(input) {
  if (!input || typeof input.vnId !== "string" || !VN_ID.test(input.vnId) ||
      typeof input.reviews !== "boolean" || typeof input.title !== "string" ||
      input.title.length > 300 || /[\x00-\x1f\x7f]/.test(input.title) ||
      Object.keys(input).some(k => !["vnId","title","reviews","table"].includes(k))) {
    throw new Error("올바른 VNDB 작품 ID와 원제를 확인해주세요.");
  }
}

// 제목은 UTF-8 바이트를 16진수로만 넣어 따옴표나 SQL 기호가 문법에 영향을 주지 않게 한다.
function buildQuery(input) {
  assertInput(input);
  const { vnId, title, reviews } = input;
  const titleMatch = title ? `
   OR (NOT EXISTS (SELECT 1 FROM gamelist WHERE vndb='${vnId}')
       AND g.gamename=convert_from(decode('${Buffer.from(title, "utf8").toString("hex")}','hex'),'UTF8'))` : "";
  // 등록 수를 합산해 작품당 한 칸에 담는다. 리뷰와 조인해도 태그 수가 늘어나지 않는다.
  const povJoin = `
LEFT JOIN LATERAL (
  SELECT string_agg(id::text || ':' || encode(convert_to(title,'UTF8'),'hex'),
                    ',' ORDER BY votes DESC,id) AS pov_list
  FROM (
    SELECT p.id,p.title,sum(t.count) AS votes
    FROM povgroups_toukei t JOIN povlist p ON p.id=t.pov
    WHERE t.game=g.id AND t.count>0 AND btrim(p.title)<>''
    GROUP BY p.id,p.title ORDER BY votes DESC,p.id LIMIT 5
  ) ranked
) tags ON true`;
  // 동점일 때는 장문, 최신 작성일, ID 순으로 고른다. 같은 글을 두 번 선택하지 않는다.
  const reviewJoin = reviews ? `
LEFT JOIN LATERAL (
  WITH eligible AS (
    SELECT u.id,u.uid,u.tokuten,u.tourokubi,
           coalesce(u.memo,'') ~ '[^[:space:]　]' AS long_form,
           CASE WHEN coalesce(u.memo,'') ~ '[^[:space:]　]' THEN u.memo ELSE u.hitokoto END AS body,
           min(u.tokuten) OVER () AS lowest, max(u.tokuten) OVER () AS highest
    FROM userreview u
    WHERE u.game=g.id AND u.review_private=false AND u.tokuten IS NOT NULL
      AND (coalesce(u.hitokoto,'') ~ '[^[:space:]　]' OR coalesce(u.memo,'') ~ '[^[:space:]　]')
  ), candidates AS (
    SELECT * FROM eligible
    WHERE tokuten NOT IN (lowest,highest)
       OR (SELECT count(*) FROM eligible WHERE tokuten NOT IN (lowest,highest)) < 4
  ), high_scores AS (
    SELECT * FROM candidates
    ORDER BY tokuten DESC,long_form DESC,tourokubi DESC NULLS LAST,id LIMIT 2
  ), low_scores AS (
    SELECT * FROM candidates WHERE id NOT IN (SELECT id FROM high_scores)
    ORDER BY tokuten ASC,long_form DESC,tourokubi DESC NULLS LAST,id LIMIT 2
  )
  SELECT * FROM high_scores
  UNION ALL
  SELECT * FROM low_scores
) r ON true` : "";
  return `SELECT '${vnId}' AS request_vn,g.id AS game_id,g.vndb,g.gamename,b.brandname,tags.pov_list,
       b.url AS brand_url,g.sellday,g.model,g.erogame,g.median,g.average2,
       g.count2,g.stdev,g.max2,g.min2,g.total_play_time_median,g.time_before_understanding_fun_median,
       ${reviews ? "r.id AS review_id,r.uid AS review_user,r.tokuten,encode(convert_to(r.body,'UTF8'),'hex') AS review_text_hex," : ""}'ok' AS row_end
FROM gamelist g LEFT JOIN brandlist b ON b.id=g.brandname${povJoin}${reviewJoin}
WHERE g.vndb='${vnId}'${titleMatch}
ORDER BY g.id${reviews ? ",r.tokuten DESC,r.long_form DESC,r.tourokubi DESC NULLS LAST,r.id" : ""} LIMIT ${MAX_ROWS + 1}`;
}

function decodeReview(hex) {
  if (!hex || hex.length % 2 || hex.length > MAX_REVIEW_BYTES * 2 || !/^[a-f0-9]+$/i.test(hex)) {
    throw new Error("리뷰 원문이 누락되었거나 길이 제한을 넘었습니다. 결과를 확인해주세요.");
  }
  const bytes = Buffer.from(hex, "hex");
  const text = bytes.toString("utf8");
  if (!bytes.equals(Buffer.from(text, "utf8")) || !text.trim() || text.includes("\0")) {
    throw new Error("리뷰 원문을 읽을 수 없습니다. 다시 조회해주세요.");
  }
  return text;
}

function parsePovs(value) {
  if (!value) return [];
  const entries = value.split(",");
  const ids = new Set();
  if (entries.length > 5) throw new Error("게임 태그 수를 확인해주세요.");
  return entries.map(entry => {
    const [id, hex, extra] = entry.split(":");
    if (!GAME_ID.test(id) || ids.has(id) || !hex || hex.length > 800 || extra !== undefined) {
      throw new Error("게임 태그를 확인해주세요.");
    }
    ids.add(id);
    const title = decodeReview(hex).trim();
    if (title.length > 200 || /[\x00-\x1f\x7f]/.test(title)) throw new Error("게임 태그를 확인해주세요.");
    return { id, title };
  });
}

function parseTable(input) {
  assertInput(input);
  const { table, vnId, title, reviews } = input;
  if (typeof table !== "string" || Buffer.byteLength(table) > MAX_TABLE_BYTES) {
    throw new Error("결과 표만 복사해주세요. 가져오기 한도는 256 KB입니다.");
  }
  const lines = table.replace(/\r\n?/g, "\n").split("\n");
  const required = [...FIELDS, ...(reviews ? REVIEW_FIELDS : []), "row_end"];
  const start = lines.findIndex(line => line.includes("\t") && line.split("\t").some(s => s.trim() === "request_vn"));
  if (start < 0) {
    if (/ERROR:|エラー|Just a moment|Cloudflare|アクセスが拒否|実行を中断しました/i.test(table)) {
      throw new Error("공식 화면에서 오류가 발생했습니다. 실행 결과를 확인해주세요.");
    }
    if (/SQLの実行結果/.test(table)) return [];
    throw new Error("열 이름을 포함한 실행 결과 표를 복사해주세요.");
  }
  const header = lines[start].split("\t").map(s => s.trim());
  if (new Set(header).size !== header.length || !required.every(k => header.includes(k)) ||
      header.includes("review_id") !== reviews || header.includes("review_text_hex") !== reviews) {
    throw new Error("열 구성이 다릅니다. 현재 리뷰 설정으로 다시 조회해주세요.");
  }
  const games = new Map();
  let count = 0;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) continue;
    if (!line.includes("\t") && !/^v\d+/.test(line)) break;
    if (++count > MAX_ROWS) throw new Error("후보가 너무 많습니다. 작품 연결을 확인해주세요.");
    const cells = line.split("\t").map(s => s.trim());
    if (cells.length !== header.length) throw new Error("표에 누락된 열이 있습니다. 전체 표를 다시 복사해주세요.");
    const row = Object.fromEntries(required.map(k => [k, cells[header.indexOf(k)]]));
    if (row.row_end !== "ok" || row.request_vn !== vnId || !GAME_ID.test(row.game_id) ||
        !row.gamename || (row.vndb !== vnId && (!title || row.gamename !== title))) {
      throw new Error("입력한 VNDB 작품의 결과가 아닙니다. 조회문을 다시 확인해주세요.");
    }
    for (const k of FIELDS.slice(FIELDS.indexOf("median"))) {
      if (row[k] && !/^\d{1,9}(?:\.\d{1,6})?$/.test(row[k])) throw new Error("통계 열의 숫자를 확인해주세요.");
    }
    if (!games.has(row.game_id)) {
      games.set(row.game_id, { ...Object.fromEntries(FIELDS.map(k => [k, row[k]])), povs: parsePovs(row.pov_list), reviews: [] });
    }
    const game = games.get(row.game_id);
    if (FIELDS.some(k => game[k] !== row[k])) throw new Error("같은 작품의 통계가 다릅니다. 하나의 결과 표만 복사해주세요.");
    if (reviews && (row.review_id || row.review_user || row.review_text_hex || row.tokuten)) {
      if (!GAME_ID.test(row.review_id) || !row.review_user || row.review_user.length > 200 ||
          /[\x00-\x1f\x7f]/.test(row.review_user) ||
          !/^(?:100|[1-9]?\d)$/.test(row.tokuten)) throw new Error("리뷰 열을 확인해주세요.");
      if (!game.reviews.some(r => r.id === row.review_id)) {
        const review = { id: row.review_id, user: row.review_user, score: Number(row.tokuten), text: decodeReview(row.review_text_hex) };
        game.reviews.push(review);
        if (game.reviews.length > 4) throw new Error("리뷰 수가 올바르지 않습니다.");
        game.reviews.sort((a,b) => b.score - a.score);
      }
    }
  }
  const all = Array.from(games.values());
  const exact = all.filter(g => g.vndb === vnId);
  return exact.length ? exact : all;
}

function registerEgs(expressApp, log = () => {}, lookup) {
  const cache = new Map();
  let pending;
  let nextLookup = 0;

  function remember(query, games) {
    if (!games.length) return;
    cache.set(query, { games, expires: Date.now() + 15 * 60 * 1000 });
    if (cache.size > 32) cache.delete(cache.keys().next().value);
  }

  expressApp.post("/egs", async (req, res) => {
    const input = req.body;
    let query;
    try {
      query = buildQuery(input);
      if (input.table !== undefined) {
        const games = parseTable(input);
        remember(query, games);
        return res.json({ games });
      }
    } catch (err) {
      log("WARN", "egs_import_failed");
      return res.status(400).json({ error: err.message });
    }

    const saved = cache.get(query);
    if (saved?.expires > Date.now()) return res.json({ games: saved.games, cached: true });
    cache.delete(query);
    if (!lookup) return res.json({ query, form: FORM_URL });
    if (req.headers?.["x-vndb-app"] !== "1") return res.sendStatus(403);
    if (pending || Date.now() < nextLookup) {
      return res.status(429).json({ error: "이미 요청 중이거나 직전에 조회했습니다. 잠시 후 다시 시도해주세요." });
    }

    const controller = new AbortController();
    pending = controller;
    const cancel = () => controller.abort();
    res.once("close", cancel);
    nextLookup = Date.now() + 3000;
    try {
      const table = await lookup(query, controller.signal);
      if (controller.signal.aborted) return;
      const games = parseTable({ ...input, table });
      remember(query, games);
      return res.json({ games });
    } catch (err) {
      if (controller.signal.aborted) return;
      const codes = ["SECURITY", "RESTRICTED", "TIMEOUT", "NETWORK", "CLOSED", "TOO_LARGE", "SQL_ERROR", "RATE_LIMIT"];
      const reason = codes.includes(err?.code) ? err.code : "UNEXPECTED_RESPONSE";
      if (reason === "RATE_LIMIT") nextLookup = Date.now() + 60000;
      log("WARN", "egs_lookup_failed", { reason });
      return res.json({ query, form: FORM_URL, reason });
    } finally {
      res.removeListener("close", cancel);
      pending = undefined;
    }
  });
}

module.exports = { registerEgs, buildQuery, parseTable, FORM_URL, MAX_TABLE_BYTES };
