"use strict";

const { FORM_URL, MAX_TABLE_BYTES } = require("./erogamescape");
const official = new URL(FORM_URL);
const MAX_PAGE_BYTES = 1024 * 1024;
const NORMAL_WAIT = 22000;
const HUMAN_WAIT = 120000;

function isForm(url) {
  try {
    const u = new URL(url);
    return u.origin === official.origin && u.pathname === official.pathname && !u.username && !u.password;
  } catch { return false; }
}

// 이 세션은 메모리에서만 유지한다. 앱의 저장소, 각종 권한, 외부 창과 다운로드는 공유하지 않는다.
function restrictSession(ses) {
  ses.setPermissionRequestHandler((_wc, _permission, decide) => decide(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on("will-download", event => event.preventDefault());
  ses.webRequest.onBeforeRequest((details, done) => {
    let allow = false;
    try {
      const u = new URL(details.url);
      allow = details.resourceType === "mainFrame" ? isForm(u.href) :
        (u.origin === official.origin || u.origin === "https://challenges.cloudflare.com");
    } catch {}
    done({ cancel: !allow });
  });
}

// 외부 페이지의 스크립트와 다른 컨텍스트에서 결과 표의 텍스트만 읽는다.
// 보안 확인 화면에는 실행하지 않고, 클릭·쿠키·인증값 처리를 하지 않는다.
function readForm() {
  const text = document.body?.innerText || "";
  if (text.length > 1024 * 1024) return { error: "TOO_LARGE" };
  const tables = Array.from(document.querySelectorAll("table"));
  const table = tables.find(t => Array.from(t.rows[0]?.cells || []).some(c => c.textContent.trim() === "request_vn"));
  if (table) {
    const rows = Array.from(table.rows, row => Array.from(row.cells, c => c.textContent.trim()).join("\t"));
    return { table: rows.join("\n") };
  }
  if (/ERROR:|実行を中断しました|SQLエラー/i.test(text)) return { error: "SQL_ERROR" };
  if (Array.from(document.querySelectorAll("h3")).some(h => h.textContent.includes("SQLの実行結果"))) {
    return tables.length ? { error: "SQL_ERROR" } : { table: "SQLの実行結果" };
  }
  const form = document.querySelector('textarea[name="sql"]')?.form;
  return { form: form?.method === "post" && form.action };
}

function createLookup({ BrowserWindow, session }, getParent) {
  let isolated;
  return function lookup(query, signal) {
    if (!isolated) {
      isolated = session.fromPartition("erogamescape-public-sql", { cache: false });
      restrictSession(isolated);
    }
    const parent = getParent();
    if (!parent || parent.isDestroyed() || signal.aborted) return Promise.reject({ code: "CLOSED" });
    const win = new BrowserWindow({
      parent, show: false, width: 790, height: 650, autoHideMenuBar: true,
      title: "에로스케이프 · 사이트 보안 확인이 필요합니다",
      webPreferences: {
        session: isolated, nodeIntegration: false, contextIsolation: true,
        sandbox: true, webSecurity: true, devTools: false, spellcheck: false,
        webviewTag: false, navigateOnDragDrop: false
      }
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    win.on("page-title-updated", event => event.preventDefault());
    return new Promise((resolve, reject) => {
      let timer, ended = false, submitted = false, checking = false;
      let shown = false, challengePage = false, generation = 0, status = 0;
      const cancel = () => finish("CLOSED");
      function finish(code, table) {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        parent.removeListener("closed", cancel);
        isolated.webRequest.onHeadersReceived(null);
        if (!win.isDestroyed()) win.destroy();
        if (code) reject(Object.assign(new Error(code), { code }));
        else resolve(table);
      }
      function deadline(ms) {
        clearTimeout(timer);
        timer = setTimeout(() => finish(checking ? "SECURITY" : "TIMEOUT"), ms);
      }
      function showCheck() {
        if (ended) return;
        checking = true;
        if (!shown) {
          shown = true;
          deadline(HUMAN_WAIT);
          win.show();
        }
      }
      function load(options) {
        deadline(NORMAL_WAIT);
        // did-fail-load handles actual failures. A site navigation can interrupt loadURL.
        wc.loadURL(FORM_URL, options).catch(() => {});
      }

      signal.addEventListener("abort", cancel, { once: true });
      parent.once("closed", cancel);
      win.once("closed", cancel);
      wc.once("render-process-gone", () => finish("NETWORK"));
      wc.on("did-start-navigation", event => {
        if (event.isMainFrame && !event.isSameDocument) {
          generation++;
          status = 0;
          challengePage = false;
        }
      });
      wc.on("did-fail-load", (_event, code, _desc, _url, mainFrame) => {
        if (mainFrame && code !== -3) finish("NETWORK");
      });
      isolated.webRequest.onHeadersReceived((details, done) => {
        if (ended || details.resourceType !== "mainFrame" ||
            (details.webContentsId != null && details.webContentsId !== wc.id)) return done({});
        const headers = Object.fromEntries(Object.entries(details.responseHeaders || {}).map(([k,v]) =>
          [k.toLowerCase(), Array.isArray(v) ? v[0] : v]));
        if (Number(headers["content-length"]) > MAX_PAGE_BYTES) {
          done({ cancel: true });
          return finish("TOO_LARGE");
        }
        challengePage = headers["cf-mitigated"] === "challenge";
        if (challengePage && details.statusCode !== 429) showCheck();
        done({});
      });
      wc.on("did-navigate", (_event, url, code) => {
        if (ended) return;
        if (!isForm(url)) return finish("RESTRICTED");
        status = code;
        if (code === 429) return finish("RATE_LIMIT");
        if (challengePage) return;
        if (code !== 200) return finish(code === 403 || code === 401 ? "RESTRICTED" : "NETWORK");
      });
      wc.on("dom-ready", async () => {
        if (ended || challengePage || status !== 200 || !isForm(wc.getURL())) return;
        const page = generation;
        try {
          const result = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `(${readForm.toString()})()` }]);
          if (ended || page !== generation) return;
          if (result.error) return finish(result.error);
          if (submitted && typeof result.table === "string") {
            if (Buffer.byteLength(result.table) > MAX_TABLE_BYTES) return finish("TOO_LARGE");
            return finish(null, result.table);
          }
          if (submitted || !isForm(result.form)) return finish(checking ? "SECURITY" : "UNEXPECTED_RESPONSE");
          // 공식 입력 양식을 확인한 뒤 사용자가 요청한 조회 한 건만 보낸다.
          submitted = true;
          checking = false;
          if (win.isVisible()) win.hide();
          shown = false;
          const bytes = Buffer.from(new URLSearchParams({ sql: query }).toString());
          load({
            postData: [{ type: "rawData", bytes }],
            extraHeaders: "Content-Type: application/x-www-form-urlencoded; charset=UTF-8"
          });
        } catch {
          if (!ended && page === generation) finish("NETWORK");
        }
      });
      load();
    });
  };
}

module.exports = { createLookup, isForm, readForm };
