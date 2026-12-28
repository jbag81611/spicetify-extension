// NAME: ivLyrics Device Delay
// AUTHOR: 지훈
// DESCRIPTION: 스피커마다 다른 소리 지연을 기기별로 기억해서, 재생 기기가 바뀌면 가사·영상 싱크를 자동으로 바꿈
// VERSION: 1.2.1
//
// 원리
//  - ivLyrics의 "전체 싱크"(모든 곡에 더해지는 값)를 기기마다 따로 저장해 두고, 기기가 바뀔 때 그 기기 값으로 바꿔 끼웁니다.
//    곡별 싱크·AI로 맞춘 값은 그대로 두고 그 위에 더해지므로 다시 맞출 필요가 없습니다. 영상 배경(입모양)에도 같이 적용됩니다.
//  - 하단 가사 싱크 바의 스피커 버튼을 누르면 지금 기기의 지연을 맞출 수 있습니다. 기기마다 한 번만 하면 됩니다.
//  - Wi-Fi 스피커는 곡이 시작될 때 위치를 한 번만 알려줘서, 실제 소리가 그보다 늦으면 멈췄다 재생할 때까지 계속 어긋납니다.
//    멈추는 순간 예상 위치와 스피커가 알려준 위치를 비교해 그 차이를 배우고(비슷한 값이 두 번 이상 나와야 씀), 다음 곡부터 자동으로 빼 줍니다.
//  - ivLyrics 설정에서 전체 싱크를 직접 바꿔도 지금 기기의 값으로 기억합니다.

(function ivLyricsDeviceDelay() {
    // "확장 관리" 창에서 껐으면 실행하지 않음
    try { if ((JSON.parse(localStorage.getItem("jihoon-ext:off")) || []).includes("ivLyricsDeviceDelay.js")) return; } catch (e) { /* 켜진 것으로 봄 */ }
    if (!window.Spicetify?.Player || !window.Spicetify?.Platform?.ConnectAPI || !document.body) {
        setTimeout(ivLyricsDeviceDelay, 300);
        return;
    }
    if (window.__ivlDeviceDelayLoaded) return;
    window.__ivlDeviceDelayLoaded = true;

    const LOG = "[기기별 싱크]";
    const KEY = "ivl-device-delay:offsets";
    const SETTING = "global-sync-offset";
    const FIRST_STEP = 200, MIN_STEP = 25, LIMIT = 3000;

    let offsets;
    try { offsets = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { offsets = {}; }
    // ---------- 스피커가 알려준 위치와 실제 소리의 차이 ----------
    // learned[기기][어떻게 재생이 시작됐는지: start 곡 시작 / seek 위치 이동 / resume 멈췄다 재생] = 최근에 잰 차이(ms)
    const LAG_KEY = "ivl-device-delay:lag";
    let learned;
    try { learned = JSON.parse(localStorage.getItem(LAG_KEY)) || {}; } catch (e) { learned = {}; }
    let lag = 0;       // 지금 빼고 있는 값(ms, 0 이하)
    let anchor = null; // 스피커가 마지막으로 알려준 위치 { id, base, at, kind, playing, key }
    function lagFor(key, kind) {
        // 가운데 값 근처에 모인 것만 평균 냄. 어쩌다 튀는 값 하나로 풀리지 않게 함
        const list = [...(learned[key]?.[kind] || [])].sort((a, b) => a - b);
        const mid = list[Math.floor(list.length / 2)], near = list.filter((v) => Math.abs(v - mid) <= 200);
        if (near.length < 2 || near.length < list.length / 2) return 0;
        const v = near.reduce((a, b) => a + b, 0) / near.length;
        return v >= 150 && v <= 4000 ? -Math.round(v / 10) * 10 : 0;
    }
    function watchSpeaker() {
        const dev = device(), st = Spicetify.Platform.PlayerAPI?._state || Spicetify.Platform.PlayerAPI?.getState?.();
        const base = Number(st?.positionAsOfTimestamp), at = Number(st?.timestamp), length = Number(st?.duration?.milliseconds ?? st?.duration) || Number(st?.item?.duration?.milliseconds) || 0;
        if (!dev.key.startsWith("connect:") || !st?.item?.uri || !(at > 0) || !Number.isFinite(base) || (length > 0 && base > length)) { if (!dev.key.startsWith("connect:")) anchor = null; return; }
        if (st.isBuffering) return;
        const id = `${st.item.uri}|${st.playbackId || ""}`, playing = !st.isPaused;
        const same = anchor && anchor.id === id && anchor.key === dev.key;
        if (same && anchor.base === base && anchor.at === at && anchor.playing === playing) return;
        let kind = "join"; // 듣는 중간에 화면을 켠 경우
        if (!same) { if (base <= 50 && (anchor || Date.now() - at < 5000)) kind = "start"; else if (anchor) kind = "seek"; } // 0초부터가 아니면 끊김 방지가 위치를 다시 알려준 곡이라 이미 정확함
        else if (!anchor.playing) kind = playing ? (Math.abs(base - anchor.base) < 1500 ? "resume" : "seek") : anchor.kind;
        else {
            const span = at - anchor.at, early = anchor.base + span - base; // 스피커 시계끼리 비교하므로 통신 지연은 안 섞임
            kind = anchor.kind;
            if (span > 3000 && Math.abs(early) < 5000 && kind !== "join") {
                record(`스피커 위치 확인: ${kind} 뒤 ${(span / 1000).toFixed(1)}초, 예상 ${((base + early) / 1000).toFixed(2)}초 / 실제 ${(base / 1000).toFixed(2)}초 → ${early}ms 앞서 있었음 (빼고 있던 값 ${lag}ms)`);
                const mine = learned[dev.key] ||= {};
                mine[kind] = [...(mine[kind] || []), early].slice(-5);
                try { localStorage.setItem(LAG_KEY, JSON.stringify(learned)); } catch (e) { /* 무시 */ }
            }
            if (playing) kind = Math.abs(early) > 1500 ? "seek" : "report"; // report: 듣는 중에 새로 알려준 정확한 위치
        }
        anchor = { id, base, at, kind, playing, key: dev.key };
    }
    // 배운 차이를 지금 곡에 적용. 새로 정확한 위치를 받으면 되돌림
    function applyLag() {
        const want = anchor && now && anchor.key === now.key ? lagFor(now.key, anchor.kind) : 0;
        if (want === lag || !now || !ready()) return;
        lag = want;
        writeGlobal((offsets[now.key] || 0) + lag);
    }
    const save = () => { try { localStorage.setItem(KEY, JSON.stringify(offsets)); } catch (e) { /* 무시 */ } };
    function record(msg) {
        console.log(LOG, msg);
        fetch("http://127.0.0.1:8765/log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg: `${LOG} ${msg}` }) }).catch(() => {});
    }

    // ---------- 지금 소리가 나오는 기기 ----------
    function device() {
        try {
            const lc = window.LocalCastAPI?.getState?.();
            if (lc?.casting) return { key: `airplay:${lc.speakerName || ""}`, name: `${lc.speakerName || "스피커"} (로컬파일)` };
        } catch (e) { /* 아래로 */ }
        const st = Spicetify.Platform.ConnectAPI?.state;
        const dev = st?.activeDevice || (st?.devices || []).find((d) => d.isActive);
        if (!dev || dev.isLocal) return { key: "pc", name: "이 컴퓨터" };
        return { key: `connect:${dev.name || dev.id}`, name: dev.name || "스피커" };
    }

    // ---------- ivLyrics 전체 싱크 읽고 쓰기 ----------
    const ready = () => !!window.CONFIG?.visual;
    const readGlobal = () => Math.round(Number(window.CONFIG?.visual?.[SETTING]) || 0);
    let writing = false;
    function writeGlobal(ms) {
        writing = true;
        try {
            window.CONFIG.visual[SETTING] = ms;
            if (window.StorageManager?.saveConfig) window.StorageManager.saveConfig(SETTING, ms);
            else localStorage.setItem(`ivLyrics:visual:${SETTING}`, String(ms));
            window.dispatchEvent(new CustomEvent("ivLyrics:global-offset-changed", { detail: { offset: ms } }));
            window.dispatchEvent(new CustomEvent("ivLyrics", { detail: { type: "config", name: SETTING, value: ms } }));
        } finally {
            writing = false;
        }
    }
    let pending = null; // 바뀐 것처럼 보이는 기기
    let now = null; // 값을 적용해 둔 기기
    function sync() {
        if (!ready()) return;
        const dev = device();
        // 스피커 연결이 1~2초 깜빡이는 동안에는 값을 바꾸지 않음
        if (now?.key !== dev.key && pending?.key !== dev.key) pending = { key: dev.key, at: Date.now() };
        if (now && now.key !== dev.key && dev.key === "pc" && Date.now() - pending.at < 1500) return paint();
        if (now?.key !== dev.key) {
            const from = now;
            now = dev;
            if (!Number.isFinite(offsets[dev.key])) {
                // 처음 보는 기기는 지금 값에서 시작
                offsets[dev.key] = readGlobal() - lag;
                save();
            }
            tune = null;
            lag = 0;
            if (readGlobal() !== offsets[dev.key]) writeGlobal(offsets[dev.key]);
            pending = null;
            if (from) record(`${from.name} → ${dev.name}: ${offsets[dev.key]}ms`);
        }
        paint();
    }
    // 설정이나 다른 곳에서 전체 싱크를 직접 바꾸면 지금 기기 값으로 기억
    function onOutsideChange(value) {
        if (writing || !now || device().key !== now.key) return;
        const ms = Math.round(Number(value)) - lag;
        if (!Number.isFinite(ms) || offsets[now.key] === ms) return;
        offsets[now.key] = ms;
        save();
        paint();
    }
    window.addEventListener("ivLyrics:global-offset-changed", (e) => onOutsideChange(e.detail?.offset));
    window.addEventListener("ivLyrics", (e) => { if (e.detail?.type === "config" && e.detail.name === SETTING) onOutsideChange(e.detail.value); });

    function setOffset(ms) {
        if (!ready() || !now) return;
        const value = Math.max(-LIMIT, Math.min(LIMIT, Math.round(ms)));
        offsets[now.key] = value;
        save();
        writeGlobal(value + lag);
        paint();
    }
    // 같은 쪽을 계속 누르면 같은 폭, 반대쪽을 누르면 폭이 반으로 줄어듦
    let tune = null; // { step, dir }
    function nudge(dir) {
        if (!tune) tune = { step: FIRST_STEP, dir };
        else if (tune.dir !== dir) tune = { step: Math.max(MIN_STEP, tune.step / 2), dir };
        setOffset(offsets[now.key] + dir * tune.step);
    }

    // ---------- 화면 ----------
    const style = document.createElement("style");
    style.textContent = `
.ivl-dd-btn{order:7;flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:28px;margin-left:4px;padding:0 10px;border:0;border-radius:999px;font:inherit;font-size:11px;font-weight:700;line-height:1;
 white-space:nowrap;font-variant-numeric:tabular-nums;cursor:pointer;color:var(--spice-text,#fff);background:rgba(var(--spice-rgb-text),.12);transition:background .15s ease}
.ivl-dd-btn:hover,.ivl-dd-btn[aria-expanded="true"]{background:rgba(var(--spice-rgb-text),.2)}
.ivl-dd-btn svg{width:14px;height:14px;flex:none}
.lyrics-track-sync-pill.is-video-mode .ivl-dd-btn{display:none}
.ivl-dd-pop{position:fixed;z-index:2147483000;box-sizing:border-box;width:300px;padding:16px;border-radius:16px;color:#fff;background:rgba(24,24,24,.94);border:1px solid rgba(255,255,255,.12);
 box-shadow:0 14px 40px rgba(0,0,0,.45);backdrop-filter:blur(18px) saturate(135%);line-height:1.4;font-size:13px}
.ivl-dd-pop b{display:block;font-size:14px;font-weight:700;overflow-wrap:anywhere}
.ivl-dd-pop p{margin:4px 0 12px;font-size:12px;color:rgba(255,255,255,.7);word-break:keep-all}
.ivl-dd-pop .v{margin:0 0 12px;text-align:center;font-size:22px;font-weight:700;font-variant-numeric:tabular-nums}
.ivl-dd-pop .r{display:flex;gap:8px}
.ivl-dd-pop button{flex:1;min-height:38px;padding:0 10px;border:0;border-radius:10px;font:inherit;font-size:13px;font-weight:700;cursor:pointer;color:#fff;background:rgba(255,255,255,.12)}
.ivl-dd-pop button:hover{background:rgba(255,255,255,.2)}
.ivl-dd-pop .z{margin-top:8px;width:100%;min-height:30px;font-size:12px;font-weight:600;color:rgba(255,255,255,.7);background:transparent}
.ivl-dd-btn:focus-visible,.ivl-dd-pop button:focus-visible{outline:2px solid #fff;outline-offset:-2px}
@container ivl-quick-sync (max-width:800px){.lyrics-track-sync-pill{flex-wrap:wrap;height:auto;row-gap:3px;--iv-track-sync-pill-radius:18px}}
@container ivl-quick-sync (max-width:480px){.lyrics-track-sync-pill:has(.lyrics-track-sync-mode) .ivl-dd-btn{grid-column:1/-1;justify-self:stretch;justify-content:center;margin:0}}`;
    document.head.appendChild(style);
    const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2" width="14" height="20" rx="3"/><circle cx="12" cy="14" r="4"/><path d="M12 6h.01"/></svg>';
    const text = (ms) => `${ms > 0 ? "+" : ms < 0 ? "−" : ""}${String(Math.abs(ms) / 1000)}초`;

    let pop = null;
    function closePop() {
        pop?.el.remove();
        pop = null;
        paint();
    }
    function openPop(btn) {
        const el = document.createElement("div");
        el.className = "ivl-dd-pop";
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-label", "기기별 싱크");
        el.innerHTML = `<b></b><p>노래를 들으면서 맞을 때까지 누르세요. 이 기기에서만 쓰는 값이고, 모든 곡과 영상에 적용돼요.</p><div class="v"></div>
<div class="r"><button type="button" data-d="-1">가사가 빨라요</button><button type="button" data-d="1">가사가 늦어요</button></div><button type="button" class="z">0으로 되돌리기</button>`;
        el.addEventListener("click", (e) => {
            const b = e.target.closest("button");
            if (!b) return;
            b.blur();
            if (b.dataset.d) nudge(Number(b.dataset.d));
            else { tune = null; setOffset(0); }
        });
        pop = { el, btn };
        paint();
    }
    document.addEventListener("pointerdown", (e) => { if (pop && !pop.el.contains(e.target) && !e.target.closest?.(".ivl-dd-btn")) closePop(); }, true);
    document.addEventListener("keydown", (e) => { if (pop && e.key === "Escape") { e.stopPropagation(); closePop(); } }, true);

    function paint() {
        for (const pill of document.querySelectorAll(".lyrics-track-sync-pill:not([data-video-sync])")) {
            let btn = pill.querySelector(":scope > .ivl-dd-btn");
            if (!btn) {
                btn = document.createElement("button");
                btn.type = "button";
                btn.className = "ivl-dd-btn";
                btn.innerHTML = `${ICON}<span></span>`;
                btn.addEventListener("click", (e) => { e.stopPropagation(); btn.blur(); if (pop) closePop(); else openPop(btn); });
                pill.appendChild(btn);
            }
            const label = now ? text(offsets[now.key] || 0) : "";
            const span = btn.querySelector("span");
            if (span.textContent !== label) span.textContent = label;
            const title = now ? `${now.name}로 들을 때의 싱크` : "";
            if (btn.title !== title) { btn.title = title; btn.setAttribute("aria-label", `${title} ${label}`); }
            btn.setAttribute("aria-expanded", String(!!pop));
        }
        if (!pop) return;
        // 곡이 바뀌면 하단 바가 새로 그려지므로 버튼을 다시 찾음
        const btn = pop.btn.isConnected ? pop.btn : [...document.querySelectorAll(".ivl-dd-btn")].find((b) => b.offsetParent);
        if (!btn || !now || !btn.offsetParent) { const el = pop.el; pop = null; el.remove(); return; }
        pop.btn = btn;
        const host = document.fullscreenElement || document.body;
        if (pop.el.parentNode !== host) host.appendChild(pop.el);
        const set = (sel, value) => { const n = pop.el.querySelector(sel); if (n.textContent !== value) n.textContent = value; };
        set("b", `${now.name}로 들을 때`);
        set(".v", text(offsets[now.key] || 0));
        const box = btn.getBoundingClientRect();
        pop.el.style.left = `${Math.max(12, Math.min(innerWidth - 312, box.right - 300))}px`;
        pop.el.style.bottom = `${innerHeight - (btn.closest(".lyrics-track-sync-pill") || btn).getBoundingClientRect().top + 8}px`;
    }

    setInterval(sync, 400);
    setInterval(() => { try { watchSpeaker(); applyLag(); } catch (e) { console.warn(LOG, e); } }, 150);
    sync();
    window.__ivlDeviceDelay = { sync, nudge, setOffset, device, offsets, learned, getLag: () => ({ lag, anchor }) };
})();
