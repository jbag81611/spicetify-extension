// NAME: 확장 업데이트
// AUTHOR: 지훈
// DESCRIPTION: GitHub 저장소에 확장 새 버전이 올라오면 알려주고, 버튼 한 번으로 PowerShell 업데이트를 실행합니다.
// VERSION: 1.2.4
//
// - Spotify를 켤 때, 그 뒤 10초마다, Spotify 창으로 돌아올 때 새 버전을 확인합니다.
//   LocalCast 보조 프로그램이 저장소의 최신 커밋 번호를 대신 읽어 줌 (횟수 제한·캐시 없음) → 바뀌었을 때만 manifest.json을 받음.
//   보조 프로그램이 없으면 GitHub API로 90초마다 확인 (로그인 없이는 1시간에 60번까지라 더 자주 못 함).
// - 프로필 메뉴 "내 업데이트" 옆 새로고침 버튼: 누르면 바로 확인.
// - 프로필 메뉴 "확장 관리": 버전 보기, 켜고 끄기. (LocalCast는 자기 설정 창이 따로 있어서 뺌)
// - 새 버전이 있으면: 안내 창(새 버전마다 한 번), 프로필 아이콘의 파란 점, 프로필 메뉴 "내 업데이트" 칸에 목록.
// - [업데이트]를 누르면 브라우저가 열리고 jihoon-updater:// 로 PowerShell 업데이트가 실행됩니다.
//   (처음 한 번 installer/install.ps1 로 설치해야 합니다)
// - manifest.packages: 확장 말고 PC에 따로 깔리는 프로그램(예: C:\LocalCast 보조 프로그램)도 같은 방식으로 업데이트.
//   지금 버전은 그 프로그램이 켜져 있으면 http://127.0.0.1:<port>/config 의 version 으로 읽음.

(function extUpdater() {
    "use strict";
    if (!document.body || !window.Spicetify) {
        setTimeout(extUpdater, 300);
        return;
    }
    if (window.__extUpdaterLoaded) return;
    window.__extUpdaterLoaded = true;

    const OWNER = "jbag81611";
    const REPO = "spicetify-extension";
    const BRANCH = "main";
    const API_URL = `https://api.github.com/repos/${OWNER}/${REPO}/contents/manifest.json?ref=${BRANCH}`;
    const RAW_URL = `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/manifest.json`;
    const UPDATE_PAGE = `https://${OWNER.toLowerCase()}.github.io/${REPO}/`;
    const HEAD_URL = "http://127.0.0.1:8765/repo_head";
    const RAW_AT = (sha) => `https://raw.githubusercontent.com/${OWNER}/${REPO}/${sha}/manifest.json`;
    const CHECK_MS = 8 * 1000;        // 보조 프로그램이 있을 때
    const API_CHECK_MS = 90 * 1000;   // 없을 때 (1시간 60번 제한)
    const OFF_KEY = "jihoon-ext:off"; // 관리 창에서 끈 확장. 각 확장이 시작할 때 읽음
    const LIST_KEY = "extUpdater:manifest";
    const SEEN_KEY = "extUpdater:seen";
    const LOG = "[확장 업데이트]";

    let updates = [];
    let lastCheck = 0;
    let checking = null;

    // ---------- 버전 ----------
    const parseVersion = (text) => {
        const m = /^\s*\/\/\s*VERSION:\s*v?(\d+(?:\.\d+)*)/m.exec(text) ||
            /\bVERSION\s*=\s*["']v?(\d+(?:\.\d+)*)/.exec(text);
        return m ? m[1] : null;
    };
    const cmp = (a, b) => {
        const x = String(a).split(".").map(Number);
        const y = String(b).split(".").map(Number);
        for (let i = 0; i < Math.max(x.length, y.length); i++) {
            const d = (x[i] || 0) - (y[i] || 0);
            if (d) return d > 0 ? 1 : -1;
        }
        return 0;
    };

    // Spicetify가 Spotify 안에 복사해 둔 확장 파일에서 지금 버전을 읽음 (없으면 설치 안 된 것)
    async function installedVersion(file) {
        try {
            const res = await fetch(`extensions/${file}?t=${Date.now()}`, { cache: "no-store" });
            if (!res.ok) return null;
            return parseVersion(await res.text()) || "0";
        } catch (e) {
            return null;
        }
    }

    // PC에 깔린 패키지 버전 (보조 프로그램이 꺼져 있으면 모름 → null)
    const PKG_VERSION_URL = { localcast: "http://127.0.0.1:8765/config" };
    async function installedPackageVersion(id) {
        const url = PKG_VERSION_URL[id];
        if (!url) return null;
        try {
            const ctl = new AbortController();
            const t = setTimeout(() => ctl.abort(), 2500);
            const res = await fetch(url, { cache: "no-store", signal: ctl.signal });
            clearTimeout(t);
            if (!res.ok) return null;
            const m = /v?(\d+(?:\.\d+)*)/.exec(String((await res.json()).version || ""));
            return m ? m[1] : null;
        } catch (e) {
            return null;
        }
    }

    // ---------- 최신 목록 받기 ----------
    let etag = null;
    let manifest = null;     // 마지막으로 받은 목록
    let manifestSha = null;  // 그 목록의 커밋
    let apiAt = 0;
    const installed = {};    // 파일 → 지금 버전 (null: 설치 안 됨)
    try { manifest = JSON.parse(localStorage.getItem(LIST_KEY)) || null; } catch (e) { /* 처음 */ }
    let known = false;       // 이번에 켠 뒤로 한 번이라도 확인했는지

    async function repoHead() {
        try {
            const res = await fetch(HEAD_URL, { cache: "no-store", signal: AbortSignal.timeout(9000) });
            const sha = res.ok ? (await res.json()).sha : null;
            return /^[0-9a-f]{40}$/.test(sha || "") ? sha : null;
        } catch (e) {
            return null;
        }
    }
    // 새로 받았으면 true, 바뀐 게 없으면 false. 못 받으면 오류
    async function refreshManifest(force) {
        const sha = await repoHead();
        if (sha) {
            if (known && sha === manifestSha) return false;
            const res = await fetch(RAW_AT(sha)); // 커밋 번호로 받으므로 오래된 사본일 수 없음
            if (!res.ok) throw new Error(`manifest ${res.status}`);
            manifest = await res.json();
            manifestSha = sha;
            return true;
        }
        if (known && !force && Date.now() - apiAt < API_CHECK_MS) return false;
        apiAt = Date.now();
        try {
            const headers = { Accept: "application/vnd.github.raw+json" };
            if (etag && known) headers["If-None-Match"] = etag;
            const res = await fetch(API_URL, { cache: "no-store", headers });
            if (res.status === 304) return false;
            if (res.ok) {
                etag = res.headers.get("ETag");
                manifest = await res.json();
                return true;
            }
        } catch (e) { /* 아래 raw로 */ }
        const res = await fetch(`${RAW_URL}?t=${Date.now()}`, { cache: "no-store" });
        if (!res.ok) throw new Error(`manifest ${res.status}`);
        manifest = await res.json();
        return true;
    }

    // 결과: true 확인함, false 확인 못 함
    function check(force = false) {
        if (checking) return force ? checking.then(() => check(true)) : checking;
        checking = (async () => {
            try {
                const changed = await refreshManifest(force);
                if (!changed && known && !force) return true;
                const list = [];
                for (const ext of manifest.extensions || []) {
                    if (!ext?.file || !ext.version) continue;
                    const cur = installed[ext.file] = await installedVersion(ext.file);
                    if (cur === null) list.push({ ...ext, from: null, isNew: true });
                    else if (cmp(ext.version, cur) > 0) list.push({ ...ext, from: cur, isNew: false });
                }
                for (const pkg of manifest.packages || []) {
                    if (!pkg?.file || !pkg.version) continue;
                    const cur = await installedPackageVersion(pkg.id);
                    if (cur !== null && cmp(pkg.version, cur) > 0) list.push({ ...pkg, from: cur, isNew: false });
                }
                updates = list;
                known = true;
                try { localStorage.setItem(LIST_KEY, JSON.stringify({ extensions: manifest.extensions })); } catch (e) { /* 무시 */ }
                render();
                maybePopup();
                return true;
            } catch (e) {
                console.warn(LOG, "확인 실패:", e);
                return false;
            } finally {
                lastCheck = Date.now(); // 실패해도 다음 차례에 다시
                checking = null;
            }
        })();
        return checking;
    }

    // ---------- 새로고침 버튼 ----------
    const REFRESH_SVG = '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.6 8a5.6 5.6 0 1 1-1.7-4"/><path d="M13.8 1.6v3h-3"/></svg>';
    let refreshing = false;
    let refreshNote = "";
    let noteTimer = null;
    async function manualCheck() {
        if (refreshing) return;
        refreshing = true;
        refreshNote = "확인 중…";
        paintRefresh();
        const [ok] = await Promise.all([check(true), new Promise((r) => setTimeout(r, 500))]);
        refreshing = false;
        refreshNote = !ok ? "확인하지 못했어요" : updates.length ? `새 버전 ${updates.length}개` : "최신 버전이에요";
        paintRefresh();
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => { refreshNote = ""; paintRefresh(); }, 6000);
    }
    function paintRefresh() {
        document.querySelectorAll(".ext-upd-refresh").forEach((box) => {
            box.querySelector("button").classList.toggle("is-busy", refreshing);
            const note = box.querySelector("span");
            if (note.textContent !== refreshNote) note.textContent = refreshNote;
        });
    }
    function refreshButton() {
        const box = el("span", "ext-upd-refresh");
        const b = el("button", "ext-upd-refresh-btn");
        b.type = "button";
        b.title = "새 버전 확인";
        b.setAttribute("aria-label", "새 버전 확인");
        b.innerHTML = REFRESH_SVG;
        // 메뉴 안에 있으므로 누를 때 메뉴가 닫히지 않게 함
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) b.addEventListener(type, (e) => e.stopPropagation());
        b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); manualCheck(); });
        const note = el("span", "ext-upd-refresh-note", refreshNote);
        note.setAttribute("aria-live", "polite");
        box.append(b, note);
        b.classList.toggle("is-busy", refreshing);
        return box;
    }

    // ---------- 업데이트 실행 ----------
    function runUpdate(files) {
        const only = files && files.length ? `?only=${encodeURIComponent(files.join(","))}` : "";
        const a = document.createElement("a");
        a.href = UPDATE_PAGE + only;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
        Spicetify.showNotification?.("브라우저에서 'jihoon-updater 열기'를 허용하면 PowerShell이 업데이트를 시작해요", false, 6000);
        closePopup();
    }

    // ---------- 스타일 ----------
    const style = document.createElement("style");
    style.id = "ext-updater-style";
    style.textContent = `
html.ext-upd-has [data-testid="user-widget-link"] { position: relative; overflow: visible !important; }
html.ext-upd-has [data-testid="user-widget-link"]::after {
    content: ""; position: absolute; top: 0; right: 0; width: 10px; height: 10px; border-radius: 50%;
    background: #3d91f4; box-shadow: 0 0 0 2px #000; pointer-events: none; z-index: 2;
}
.ext-upd-menu { padding: 4px 12px 8px; display: flex; flex-direction: column; gap: 6px; }
.ext-upd-menu-head { padding: 10px 12px 4px; font-size: 14px; font-weight: 700; color: #fff; }
.ext-upd-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(255,255,255,.06); }
.ext-upd-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ext-upd-name { font-size: 14px; font-weight: 700; color: #fff; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ext-upd-ver { font-size: 12px; color: #4fb3ff; }
.ext-upd-notes { font-size: 12px; color: #b3b3b3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ext-upd-btn { flex: none; border: 0; border-radius: 999px; padding: 6px 12px; font: inherit; font-size: 12px; font-weight: 700;
    background: #3d91f4; color: #fff; cursor: pointer; }
.ext-upd-btn:hover { filter: brightness(1.12); }
.ext-upd-btn.is-ghost { background: rgba(255,255,255,.1); }
.ext-upd-all { display: flex; justify-content: flex-end; }
.ext-upd-overlay { position: fixed; inset: 0; z-index: 2147483000; background: rgba(0,0,0,.55);
    display: flex; align-items: center; justify-content: center; animation: ext-upd-fade .15s ease; }
.ext-upd-dialog { width: min(420px, calc(100vw - 32px)); max-height: calc(100vh - 64px); display: flex; flex-direction: column;
    background: #121212; color: #fff; border: 1px solid rgba(255,255,255,.1); border-radius: 16px;
    box-shadow: 0 24px 60px rgba(0,0,0,.5); overflow: hidden; }
.ext-upd-head { display: flex; align-items: flex-start; gap: 12px; padding: 18px 18px 14px; border-bottom: 1px solid rgba(255,255,255,.08); }
.ext-upd-titles { flex: 1; min-width: 0; }
.ext-upd-title { margin: 0; font-size: 17px; font-weight: 800; }
.ext-upd-sub { margin: 4px 0 0; font-size: 13px; color: #a7a7a7; }
.ext-upd-x { border: 0; background: transparent; color: #b3b3b3; width: 30px; height: 30px; border-radius: 8px; cursor: pointer; font-size: 18px; line-height: 1; }
.ext-upd-x:hover { background: rgba(255,255,255,.08); color: #fff; }
.ext-upd-body { padding: 14px 18px; overflow: auto; display: flex; flex-direction: column; gap: 8px; }
.ext-upd-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 18px 16px; }
.ext-upd-foot .ext-upd-btn { padding: 9px 16px; font-size: 13px; }
.ext-upd-refresh { display: inline-flex; align-items: center; gap: 6px; margin-left: 3px; vertical-align: middle; position: relative; top: -2px; }
.ext-upd-refresh-btn { border: 0; background: transparent; color: #b3b3b3; width: 22px; height: 22px; border-radius: 50%; padding: 0;
    display: inline-flex; align-items: center; justify-content: center; cursor: pointer; }
.ext-upd-refresh-btn:hover { background: rgba(255,255,255,.1); color: #fff; }
.ext-upd-refresh-btn:focus-visible, .ext-upd-switch:focus-visible, .ext-upd-btn:focus-visible, .ext-upd-x:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
.ext-upd-refresh-btn.is-busy svg { animation: ext-upd-spin .8s linear infinite; }
.ext-upd-refresh-note { font-size: 12px; font-weight: 400; color: #b3b3b3; white-space: nowrap; }
.ext-upd-head .ext-upd-refresh-btn { width: 30px; height: 30px; }
.ext-upd-head .ext-upd-refresh { margin-left: 0; top: 0; gap: 8px; flex-direction: row-reverse; }
.ext-upd-dialog.is-manager { width: min(780px, calc(100vw - 32px)); }
.ext-upd-dialog.is-manager .ext-upd-body { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-content: start; }
@media (max-width: 640px) { .ext-upd-dialog.is-manager .ext-upd-body { grid-template-columns: minmax(0, 1fr); } }
.ext-upd-dialog.is-manager .ext-upd-row-main .ext-upd-btn { align-self: flex-start; margin-top: 6px; }
.ext-upd-dialog.is-manager .ext-upd-notes { white-space: normal; word-break: keep-all; line-height: 1.4; }
.ext-upd-dialog.is-manager .ext-upd-row { padding: 12px 14px; gap: 14px; }
.ext-upd-name-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ext-upd-now { flex: none; font-size: 12px; color: #b3b3b3; font-variant-numeric: tabular-nums; }
.ext-upd-row.is-off .ext-upd-name, .ext-upd-row.is-off .ext-upd-notes { color: #8a8a8a; }
.ext-upd-always { flex: none; font-size: 12px; color: #b3b3b3; }
.ext-upd-switch { flex: none; position: relative; width: 42px; height: 24px; border: 0; border-radius: 999px; padding: 0; background: #535353; cursor: pointer; transition: background .15s; }
.ext-upd-switch::after { content: ""; position: absolute; top: 3px; left: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff; transition: transform .15s; }
.ext-upd-switch[aria-checked="true"] { background: #1ed760; }
.ext-upd-switch[aria-checked="true"]::after { transform: translateX(18px); }
.ext-upd-foot.is-split { align-items: center; border-top: 1px solid rgba(255,255,255,.08); padding-top: 14px; }
.ext-upd-foot-text { flex: 1; font-size: 13px; line-height: 1.4; color: #b3b3b3; }
@keyframes ext-upd-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .ext-upd-refresh-btn.is-busy svg { animation-duration: 3s; } .ext-upd-switch, .ext-upd-switch::after { transition: none; } }
@keyframes ext-upd-fade { from { opacity: 0; } to { opacity: 1; } }
`;
    document.head.appendChild(style);

    const el = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    };
    const verText = (u) => (u.isNew ? `새 확장 · ${u.version}` : `${u.from} → ${u.version}`);

    function rowEl(u, withButton) {
        const row = el("div", "ext-upd-row");
        const main = el("div", "ext-upd-row-main");
        main.append(el("div", "ext-upd-name", u.name || u.file), el("div", "ext-upd-ver", verText(u)));
        if (u.notes) {
            const notes = el("div", "ext-upd-notes", u.notes);
            notes.title = u.notes;
            main.append(notes);
        }
        row.append(main);
        if (withButton) {
            const b = el("button", "ext-upd-btn", u.isNew ? "설치" : "업데이트");
            b.type = "button";
            b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); runUpdate([u.file]); });
            row.append(b);
        }
        return row;
    }

    // ---------- 파란 점 ----------
    function render() {
        document.documentElement.classList.toggle("ext-upd-has", updates.length > 0);
        document.querySelectorAll(".ext-upd-menu").forEach(fillMenu);
        if (manager) fillManager();
    }

    // ---------- 프로필 메뉴 "내 업데이트" ----------
    const HEADINGS = ["내 업데이트", "What's new", "What’s new", "What's New", "새로운 소식"];
    function fillMenu(box) {
        box.textContent = "";
        box.style.display = updates.length ? "" : "none";
        for (const u of updates) box.append(rowEl(u, true));
        if (updates.length > 1) {
            const all = el("div", "ext-upd-all");
            const b = el("button", "ext-upd-btn", "모두 업데이트");
            b.type = "button";
            b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); runUpdate(null); });
            all.append(b);
            box.append(all);
        }
    }
    function findHeading(root) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = walker.nextNode())) {
            if (HEADINGS.includes((n.nodeValue || "").trim()) && !n.parentElement?.closest(".ext-upd-menu-head")) return n.parentElement;
        }
        return null;
    }
    function patchMenus() {
        const roots = document.querySelectorAll("[data-tippy-root], #context-menu, [role='dialog']");
        for (const root of roots) {
            if (root.closest(".ext-upd-overlay")) continue;
            const heading = findHeading(root);
            const isProfile = /로그아웃|Log out/.test(root.textContent || "");
            const menu = isProfile && root.querySelector("ul[role='menu'], [role='menu']");
            if (menu) {
                // 프로필 메뉴: 제목은 버튼이 붙은 것 하나만 둠. Spotify 제목은 늦게 뜨기도 해서 뜰 때마다 숨김
                if (!root.querySelector(".ext-upd-menu-head")) {
                    const head = el("div", "ext-upd-menu-head", "내 업데이트");
                    head.append(refreshButton());
                    const box = el("div", "ext-upd-menu");
                    fillMenu(box);
                    const block = heading && [...menu.children].find((c) => c.contains(heading));
                    if (block) block.before(head, box);
                    else menu.append(head, box);
                }
                if (heading && heading.style.display !== "none") heading.style.display = "none";
                continue;
            }
            if (!heading) continue;
            // 프로필 메뉴가 아닌 곳의 "내 업데이트": 제목 옆에 버튼, 아래에 목록
            if (!root.querySelector(".ext-upd-refresh")) heading.append(refreshButton());
            if (root.querySelector(".ext-upd-menu")) continue;
            let anchor = heading;
            while (anchor.parentElement && anchor.parentElement !== root && anchor.parentElement.children.length === 1) anchor = anchor.parentElement;
            const box = el("div", "ext-upd-menu");
            fillMenu(box);
            anchor.insertAdjacentElement("afterend", box);
        }
        // 확장 업데이트가 있으면 Spotify의 "모든 업데이트를 확인했습니다" 문구는 숨김
        for (const root of roots) {
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
            let n;
            while ((n = walker.nextNode())) {
                if (CAUGHT_UP.includes((n.nodeValue || "").trim()) && n.parentElement && !n.parentElement.closest(".ext-upd-menu")) {
                    n.parentElement.style.display = updates.length ? "none" : "";
                }
            }
        }
    }
    const CAUGHT_UP = ["모든 업데이트를 확인했습니다", "You're all caught up", "You’re all caught up"];
    let patchTimer = null;
    new MutationObserver(() => {
        if (patchTimer) return;
        patchTimer = setTimeout(() => { patchTimer = null; try { patchMenus(); } catch (e) { /* 무시 */ } }, 60);
    }).observe(document.body, { childList: true, subtree: true });

    // ---------- 안내 창 (새 버전 묶음마다 한 번) ----------
    let overlay = null;
    const keyOf = () => updates.map((u) => `${u.file}@${u.version}`).sort().join("|");
    function maybePopup() {
        if (!updates.length) return;
        let seen = "";
        try { seen = localStorage.getItem(SEEN_KEY) || ""; } catch (e) { /* 무시 */ }
        if (seen === keyOf()) return;
        openPopup();
    }
    function closePopup() {
        if (!overlay) return;
        try { localStorage.setItem(SEEN_KEY, keyOf()); } catch (e) { /* 무시 */ }
        overlay.remove();
        overlay = null;
        window.removeEventListener("keydown", onKey, true);
    }
    function onKey(e) {
        if (e.key === "Escape" && overlay) { e.preventDefault(); e.stopImmediatePropagation(); closePopup(); }
    }
    function openPopup() {
        if (overlay || manager || !updates.length) return;
        overlay = el("div", "ext-upd-overlay");
        const dialog = el("section", "ext-upd-dialog");
        dialog.setAttribute("role", "dialog");
        const head = el("header", "ext-upd-head");
        const titles = el("div", "ext-upd-titles");
        titles.append(el("h2", "ext-upd-title", "업데이트가 있어요"),
            el("p", "ext-upd-sub", `확장 ${updates.length}개에 새 버전이 나왔어요`));
        const x = el("button", "ext-upd-x", "✕");
        x.type = "button";
        x.setAttribute("aria-label", "닫기");
        x.addEventListener("click", closePopup);
        head.append(titles, x);
        const body = el("div", "ext-upd-body");
        for (const u of updates) body.append(rowEl(u, false));
        const foot = el("footer", "ext-upd-foot");
        const later = el("button", "ext-upd-btn is-ghost", "나중에");
        later.type = "button";
        later.addEventListener("click", closePopup);
        const go = el("button", "ext-upd-btn", "업데이트");
        go.type = "button";
        go.addEventListener("click", () => runUpdate(null));
        foot.append(later, go);
        dialog.append(head, body, foot);
        overlay.append(dialog);
        overlay.addEventListener("pointerdown", (e) => { if (e.target === overlay) closePopup(); });
        document.body.append(overlay);
        window.addEventListener("keydown", onKey, true);
    }

    // ---------- 확장 관리 창 ----------
    const isLocalCast = (file) => file === "localcast.js";
    // 영어로 시작하는 이름 먼저, 그다음 가나다순 (한국어 정렬은 한글을 앞에 두므로 따로 나눔)
    const latinFirst = (e) => (/^[\x00-\x7f]/.test(e.name || e.file) ? 0 : 1);
    // 끌 수 없는 것(항상 켜짐)은 맨 뒤에
    const alwaysOn = (e) => (e.file === "extUpdater.js" ? 1 : 0);
    const byName = (a, b) => alwaysOn(a) - alwaysOn(b) || latinFirst(a) - latinFirst(b) || (a.name || a.file).localeCompare(b.name || b.file, "ko");
    const readOff = () => { try { const v = JSON.parse(localStorage.getItem(OFF_KEY)); return Array.isArray(v) ? v : []; } catch (e) { return []; } };
    const offAtStart = readOff(); // 켤 때 꺼져 있던 것 = 지금 실제로 안 돌고 있는 것
    // 바로 켜고 끌 수 있는 확장은 window.jihoonExtensions 에 스스로 등록해 둠. 나머지는 화면을 새로 고쳐야 적용됨
    const live = (file) => window.jihoonExtensions?.[file];
    const isOn = (file) => (live(file) ? !!live(file).isOn() : !readOff().includes(file));
    const waiting = () => (manifest?.extensions || []).filter((e) => !live(e.file) && readOff().includes(e.file) !== offAtStart.includes(e.file));
    function flip(file) {
        if (live(file)) live(file).toggle();
        else {
            const off = readOff();
            const next = off.includes(file) ? off.filter((f) => f !== file) : [...off, file];
            try { localStorage.setItem(OFF_KEY, JSON.stringify(next)); } catch (e) { Spicetify.showNotification?.("설정을 저장하지 못했어요", true); }
        }
        fillManager();
    }

    let manager = null;
    let backTo = null;
    function managerRow(ext) {
        const on = ext.file === "extUpdater.js" || isOn(ext.file);
        const cur = installed[ext.file];
        const up = updates.find((u) => u.file === ext.file);
        const row = el("div", `ext-upd-row${on ? "" : " is-off"}`);
        const main = el("div", "ext-upd-row-main");
        const line = el("div", "ext-upd-name-line");
        line.append(el("div", "ext-upd-name", ext.name || ext.file),
            el("span", "ext-upd-now", cur ? `v${cur}` : cur === null ? "설치 안 됨" : ""));
        main.append(line);
        if (up) main.append(el("div", "ext-upd-ver", up.isNew ? `새 확장 v${up.version}` : `새 버전 v${up.version}이 나왔어요`));
        if (ext.notes) main.append(el("div", "ext-upd-notes", ext.notes));
        row.append(main);
        if (up) {
            const b = el("button", "ext-upd-btn", up.isNew ? "설치" : "업데이트");
            b.type = "button";
            b.addEventListener("click", () => { closeManager(); runUpdate([ext.file]); });
            main.append(b);
        }
        if (ext.file === "extUpdater.js") row.append(el("span", "ext-upd-always", "항상 켜짐"));
        else if (cur !== null) {
            const sw = el("button", "ext-upd-switch");
            sw.type = "button";
            sw.dataset.file = ext.file;
            sw.setAttribute("role", "switch");
            sw.setAttribute("aria-checked", String(on));
            sw.setAttribute("aria-label", ext.name || ext.file);
            sw.addEventListener("click", () => flip(ext.file));
            row.append(sw);
        }
        return row;
    }
    function fillManager() {
        const body = manager.querySelector(".ext-upd-body");
        const foot = manager.querySelector(".ext-upd-foot");
        const focused = document.activeElement?.dataset?.file;
        const top = body.scrollTop;
        body.textContent = "";
        const list = (manifest?.extensions || []).filter((e) => !isLocalCast(e.file)).sort(byName);
        if (!list.length) body.append(el("div", "ext-upd-notes", "목록을 아직 받지 못했어요. 새로고침 버튼을 눌러 주세요."));
        for (const ext of list) body.append(managerRow(ext));
        body.scrollTop = top;
        if (focused) body.querySelector(`[data-file="${focused}"]`)?.focus();
        manager.querySelector(".ext-upd-sub").textContent = `${list.length}개 중 ${list.filter((e) => e.file === "extUpdater.js" || isOn(e.file)).length}개 켜짐`;
        foot.textContent = "";
        const n = waiting();
        foot.append(el("div", "ext-upd-foot-text", n.length
            ? `${n.map((e) => e.name).join(", ")}: 화면을 새로 고치면 적용돼요`
            : "LocalCast는 프로필 메뉴의 'LocalCast 설정'에서 관리해요"));
        if (n.length) {
            const b = el("button", "ext-upd-btn", "새로 고쳐서 적용");
            b.type = "button";
            b.addEventListener("click", () => location.reload());
            foot.append(b);
        }
    }
    function closeManager() {
        if (!manager) return;
        manager.remove();
        manager = null;
        window.removeEventListener("keydown", onManagerKey, true);
        backTo?.isConnected && backTo.focus?.();
    }
    function onManagerKey(e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); closeManager(); return; }
        if (e.key !== "Tab") return;
        const all = [...manager.querySelectorAll("button")];
        const edge = e.shiftKey ? all[0] : all[all.length - 1];
        if (document.activeElement === edge || !manager.contains(document.activeElement)) {
            e.preventDefault();
            (e.shiftKey ? all[all.length - 1] : all[0]).focus();
        }
    }
    async function openManager() {
        if (manager) return;
        closePopup();
        backTo = document.querySelector('[data-testid="user-widget-link"]');
        manager = el("div", "ext-upd-overlay");
        const dialog = el("section", "ext-upd-dialog is-manager");
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        dialog.setAttribute("aria-label", "확장 관리");
        const head = el("header", "ext-upd-head");
        const titles = el("div", "ext-upd-titles");
        titles.append(el("h2", "ext-upd-title", "확장 관리"), el("p", "ext-upd-sub", ""));
        const x = el("button", "ext-upd-x", "✕");
        x.type = "button";
        x.setAttribute("aria-label", "닫기");
        x.addEventListener("click", closeManager);
        head.append(titles, refreshButton(), x);
        dialog.append(head, el("div", "ext-upd-body"), el("footer", "ext-upd-foot is-split"));
        manager.append(dialog);
        manager.addEventListener("pointerdown", (e) => { if (e.target === manager) closeManager(); });
        fillManager();
        document.body.append(manager);
        window.addEventListener("keydown", onManagerKey, true);
        x.focus();
        // 확인 전이면 지금 버전부터 읽어서 채움
        const files = (manifest?.extensions || []).map((e) => e.file).filter((f) => installed[f] === undefined);
        if (files.length) {
            await Promise.all(files.map(async (f) => { installed[f] = await installedVersion(f); }));
            if (manager) fillManager();
        }
    }

    // 프로필 메뉴 줄. 메뉴는 등록한 순서대로 나오므로, 먼저 등록된 내 확장 줄들을 뒤로 다시 등록해서 Home config 바로 아래에 오게 함
    const MANAGE_ICON = '<path d="M2 3.25A1.25 1.25 0 0 1 3.25 2h3.5A1.25 1.25 0 0 1 8 3.25v3.5A1.25 1.25 0 0 1 6.75 8h-3.5A1.25 1.25 0 0 1 2 6.75v-3.5zm1.5.25v3h3v-3h-3zM11.25 1.5h1.5v2h2V5h-2v2h-1.5V5h-2V3.5h2v-2zM2 10.25h12v1.5H2v-1.5zm0 3h12v1.5H2v-1.5z"/>';
    let menuTries = 0;
    (function registerMenu() {
        menuTries += 1;
        const retry = () => { if (menuTries < 240) setTimeout(registerMenu, 500); };
        if (!(Spicetify.Menu?.Item && Spicetify.ReactJSX?.jsx && Spicetify.ContextMenuV2?.Item && Spicetify.ReactComponent?.MenuItem)) return retry();
        try {
            new Spicetify.Menu.Item("확장 관리", false, () => { setTimeout(openManager, 50); }, MANAGE_ICON).register();
            for (const item of [...(window.__jihoonMenu || [])]) { item.deregister(); item.register(); }
        } catch (e) { retry(); }
    })();

    // ---------- 시작 ----------
    setTimeout(check, 4000);
    setInterval(() => { if (Date.now() - lastCheck >= CHECK_MS) check(); }, 2000);
    // Spotify 창으로 돌아오면 바로 확인
    const onBack = () => { if (!document.hidden && Date.now() - lastCheck >= 2000) check(); };
    window.addEventListener("focus", onBack);
    document.addEventListener("visibilitychange", onBack);

    // 개발자 도구용: extUpdater.check(), extUpdater.show()
    window.extUpdater = {
        check,
        show: openPopup,
        manage: openManager,
        get updates() { return updates.slice(); },
        update: runUpdate,
    };
})();
