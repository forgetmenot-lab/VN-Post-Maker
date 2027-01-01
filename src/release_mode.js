/**
 * RELEASE_MODE.JS
 * ================
 * 참고용 파일. 실제 동작 코드는 vndb_tool.html 하단 <script> 인라인.
 * 이 파일은 main.js/server.js에서 로드되지 않으며, package.json build.files에도
 * 포함되지 않는다 (multi_mode.js와 동일한 취급 — 저장소 가독성용).
 *
 * 목적: 검색창에 릴리즈(r) 주소가 단독으로 입력됐을 때의 전용 파이프라인.
 * VN 주소(v) 입력과는 완전히 다른 출력 폼을 사용한다.
 *
 * VN별 원제와 영어 제목은 titles.lang 기준으로 고르고 별도 타이틀 행은 유지한다.
 */

function extractReleaseId(url) {
  return inputId(url, "r");
}

async function fetchReleaseFull(rId) {
  const r = await fetch(PROXY_RELEASE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filters: ["id", "=", rId],
      fields: "title, alttitle, minage, released, languages.lang, " +
               "producers.name, producers.developer, producers.publisher, " +
               "vns.id, vns.title, vns.alttitle, vns.olang, vns.titles.lang, vns.titles.title, " +
               "vns.titles.latin, vns.titles.main, vns.titles.official, vns.rating, vns.votecount, " +
               "vns.tags.id, vns.tags.name, vns.tags.rating, vns.tags.spoiler, vns.tags.category"
    })
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  return data.results?.[0] || null;
}

// ---- 개발사 보강 (릴리즈에 없을 때만) ----

async function fetchVnDeveloper(vnId) {
  const r = await fetch(PROXY_VN, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filters: ["id", "=", vnId], fields: "developers.name" })
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  return data.results?.[0]?.developers?.map(d => d.name).join(", ") || "";
}

// ---- 게임 개요 조회 (release에 없는 필드라 VN 모드처럼 별도 호출) ----

async function fetchVnDescription(vnId) {
  const r = await fetch(PROXY_VN, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ filters: ["id", "=", vnId], fields: "description" })
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  return data.results?.[0]?.description || "";
}

// ---- 퍼블리셔 포맷 (릴리즈 기준 단순화, VN 모드처럼 다중 언어 집계 안 함) ----

function formatReleasePublisher(release) {
  const pubs = (release.producers || []).filter(p => p.publisher).map(p => p.name);
  if (!pubs.length) return "미상";
  const releaseLangs = new Set((release.languages || []).map(l => l.lang));
  const supported = ["ja", "en", "zh-Hans"].filter(lang => releaseLangs.has(lang));
  if (!supported.length) return "미상";
  return supported.map(lang => `[${LANG_CODE[lang]}] ${pubs.join(" & ")}`).join("\n");
}

// ---- 연령등급 포맷. null이면 fallback 필요 신호로 null 반환 ----

function formatReleaseAge(minage) {
  if (minage === null || minage === undefined) return null;
  if (minage === 0) return "전연령";
  return `${minage}+`;
}

// ---- HTML 생성 ----

function buildReleaseHtml(rId, release, developer, ageRatingStr, tagHtml, descHtml) {
  const vn = release.vns?.[0] || {};
  const releaseTitle = release.title || vn.title || "미상";
  const releaseAltTitle = titleHtml(titleLines({ ...vn, title: vn.title || release.alttitle || releaseTitle }));
  const publisher = formatReleasePublisher(release);
  const rating = vn.rating || null;
  const votecount = vn.votecount || null;
  const ratingStr = rating ? `${(rating / 10).toFixed(2)} / 10.00` : "정보 없음";
  const voteStr = votecount ? `${votecount.toLocaleString()}표` : "정보 없음";
  const releaseUrl = `https://vndb.org/${rId}`;
  const th = 'style="width:100px;"';
  const tagRow = tagHtml
    ? `<tr><td ${th}><b>게임 태그</b></td><td><details><summary>스포 주의 (클릭하여 펼치기)</summary><div data-type="detailsContent">${tagHtml}</div></details></td></tr>`
    : "";

  return `<p><br></p>
<table>
<tr><td ${th}><b>타이틀</b></td><td>${escapeHtml(releaseTitle)}</td></tr>
<tr><td ${th}><b>원제</b></td><td>${releaseAltTitle}</td></tr>
<tr><td ${th}><b>개발사</b></td><td>${escapeHtml(developer || "미상")}</td></tr>
<tr><td ${th}><b>퍼블리셔</b></td><td>${publisher.split("\n").map(escapeHtml).join("<br>")}</td></tr>
<tr><td ${th}><b>VNDB</b></td><td>${linkHtml(releaseUrl, releaseUrl)}</td></tr>
<tr><td ${th}><b>발매일</b></td><td>${escapeHtml(release.released || "정보 없음")}</td></tr>
<tr><td ${th}><b>연령등급</b></td><td>${escapeHtml(ageRatingStr)}</td></tr>
<tr><td ${th}><b>평점</b></td><td>${ratingStr} (${escapeHtml(voteStr)})</td></tr>
${tagRow}
</table>
${postTail(descHtml)}`;
}

// ---- 릴리즈 모드 메인 진입점 ----

async function runRelease(rId, apiKey, log) {
  log("릴리즈 데이터 조회 중...", "run");
  let release;
  try {
    release = await fetchReleaseFull(rId);
  } catch (e) {
    log(`릴리즈 조회 실패: ${e.message}`, "fail");
    return null;
  }
  if (!release) { log("결과 없음 — ID를 확인해주세요.", "fail"); return null; }
  log(`타이틀: ${release.title}`, "ok");

  const vnId = release.vns?.[0]?.id;
  if (!vnId) { log("연결된 VN을 찾을 수 없습니다.", "fail"); return null; }

  // 개발사: 릴리즈 producers에 developer 표시 없으면 VN 별도 조회
  let developer = (release.producers || []).filter(p => p.developer).map(p => p.name).join(", ");
  if (!developer) {
    log("릴리즈에 개발사 정보 없음 → VN 정보 조회 중...", "run");
    try { developer = await fetchVnDeveloper(vnId); }
    catch (e) { log(`개발사 조회 실패: ${e.message}`, "fail"); }
  }

  // 연령등급: 릴리즈 자체 minage 없으면 기존 fetchAgeRating(VN ja 릴리즈 집계) 재사용
  let ageRatingStr = formatReleaseAge(release.minage);
  if (ageRatingStr === null) {
    log("릴리즈에 연령등급 정보 없음 → VN 릴리즈 목록 조회 중...", "run");
    try { ageRatingStr = await fetchAgeRating(vnId); }
    catch (e) { ageRatingStr = "정보 없음"; log(`연령등급 조회 실패: ${e.message}`, "fail"); }
  }

  // 태그 번역 (VN 소속 필드, 이미 release 쿼리에서 중첩 조회됨)
  const vn = release.vns[0];
  const rawTags = (vn.tags || []).sort((a, b) => b.rating - a.rating).slice(0, 5);
  let translatedTags = "";
  if (rawTags.length > 0) {
    const tagNames = rawTags.map(t => t.name).join("\n");
    if (apiKey) {
      log("태그 번역 중...", "run");
      try {
        translatedTags = await translateWithGemini(tagNames, apiKey, "tags");
        log("태그 번역 완료", "ok");
      } catch (e) {
        log(e.message === "CONTENT_BLOCKED" ? "태그 번역 거부 — 원문 사용" : `태그 번역 실패: ${e.message} → 원문 사용`, "fail");
      }
    }
  }

  log("작품 소개 조회 중…", "run");
  let rawDesc = "";
  try {
    if (uploadEnabled) {
      const data = await loadVn(vnId);
      rawDesc = data.description;
      await saveImages(vnId, data);
    } else rawDesc = await fetchVnDescription(vnId);
  } catch (e) { log(`작품 소개 조회 실패 · ${e.message}`, "fail"); }

  const descHtml = await descriptionHtml(rawDesc, apiKey);
  const html = buildReleaseHtml(rId, release, developer, ageRatingStr, buildTagHtml(rawTags, translatedTags), descHtml);
  return html;
}
