// NAME: ivLyrics AI Video Sync
// AUTHOR: 지훈
// DESCRIPTION: ivLyrics 하단 싱크 바(영상)에 "AI로 조절하기" 버튼을 추가해 영상 배경 시작 지점을 자동으로 맞춤
// VERSION: 1.0.0
//
// 원리
//  - Gemini가 지금 나오는 유튜브 영상을 직접 듣고 가사 줄마다 "영상의 몇 분 몇 초에 부르는지"를 알려줍니다.
//    가사 시각과의 차이를 여러 줄에서 모아 영상 시작 지점을 정합니다.
//  - 버튼을 눌렀을 때만 동작하고, 결과는 이 컴퓨터에만(현재 곡 + 현재 영상) 저장됩니다.
//  - 모두가 이 시점을 쓰게 하려면 옆에 생기는 "모두에게 공유"를 두 번 누르면 됩니다. (ivLyrics 커뮤니티에 등록)
//
// 필요한 것: ivLyrics 설정의 AI에 등록된 Google Gemini API 키 (유튜브 영상을 들을 수 있는 AI가 Gemini뿐)

(function ivLyricsAiVideoSync() {
    if (!window.Spicetify?.Player || !document.body) {
        setTimeout(ivLyricsAiVideoSync, 300);
        return;
    }
    if (window.__ivlAiVideoSyncLoaded) return;
    window.__ivlAiVideoSyncLoaded = true;

    const LOG = "[AI 영상 싱크]";
    const DONE_KEY = "ivl-ai-video-sync:done";
    let job = null; // { uri, videoId, controller }

    // ---------- 공통 ----------
    const readDone = () => { try { return JSON.parse(localStorage.getItem(DONE_KEY)) || {}; } catch (e) { return {}; } };
    const doneKey = (v) => `${v.trackUri}|${v.youtubeVideoId}`;
    function markDone(video, start) {
        const all = readDone();
        delete all[doneKey(video)];
        all[doneKey(video)] = start;
        const keys = Object.keys(all);
        keys.slice(0, Math.max(0, keys.length - 1000)).forEach((k) => delete all[k]);
        try { localStorage.setItem(DONE_KEY, JSON.stringify(all)); } catch (e) { /* 무시 */ }
    }
    function toast(kind, text) {
        try {
            if (typeof window.Toast?.[kind] === "function") return window.Toast[kind](text);
        } catch (e) { /* 아래로 */ }
        Spicetify.showNotification?.(text, kind === "error");
    }
    class Fail extends Error {}

    // ---------- 현재 곡·가사·영상 ----------
    function plainText(line) {
        for (const v of [line?.originalText, line?.text, line?.words]) {
            if (typeof v === "string" && v.trim()) {
                return v.replace(/<rt>.*?<\/rt>/g, "").replace(/<[^>]+>/g, "").trim();
            }
        }
        if (Array.isArray(line?.syllables)) return line.syllables.map((s) => s?.text || "").join("").trim();
        return "";
    }
    function toLines(rows) {
        if (!Array.isArray(rows)) return [];
        return rows
            .map((r) => ({ t: r?.startTime == null ? NaN : Number(r.startTime), text: plainText(r) }))
            .filter((r) => Number.isFinite(r.t) && r.t >= 0 && !/^[♪♫\s]*$/.test(r.text));
    }
    function readVideo() {
        const video = window.ivLyricsActiveCommunityVideoInfo;
        const uri = Spicetify.Player.data?.item?.uri;
        return uri && video?.trackUri === uri && video.youtubeVideoId ? video : null;
    }
    function readTrack() {
        const item = Spicetify.Player.data?.item;
        const state = window.lyricContainer?.state;
        if (!item?.uri || state?.uri !== item.uri) return null;
        const lines = [state.synced, state.karaoke, state.currentLyrics].map(toLines).find((l) => l.length >= 4) || [];
        const meta = item.metadata || {};
        return {
            uri: item.uri,
            title: meta.title || item.name || "",
            artist: item.artists?.[0]?.name || meta.artist_name || "",
            duration: Number(item.duration?.milliseconds) || Number(meta.duration) || Spicetify.Player.getDuration?.() || 0,
            lines,
        };
    }

    // ---------- Gemini에게 영상 들려주기 ----------
    function geminiConfig() {
        const get = (k) => { try { return window.AIAddonManager?.getAddonSetting?.("gemini", k, null); } catch (e) { return null; } };
        let raw = get("api-keys") || get("api-key") || "";
        if (typeof raw === "string") {
            try { raw = raw.trim().startsWith("[") ? JSON.parse(raw) : [raw]; } catch (e) { raw = [raw]; }
        }
        return {
            keys: raw.map((k) => String(k || "").trim()).filter(Boolean),
            model: String(get("model") || "gemini-flash-latest").replace(/^models\//, ""),
            base: String(get("base-url") || "https://generativelanguage.googleapis.com/v1beta").replace(/\/$/, ""),
        };
    }
    async function askGemini(videoId, prompt, signal) {
        const { keys, model, base } = geminiConfig();
        let last = "";
        for (const key of keys) {
            const res = await fetch(`${base}/models/${model}:generateContent`, {
                method: "POST",
                signal,
                headers: { "Content-Type": "application/json", "x-goog-api-key": key },
                body: JSON.stringify({
                    contents: [{ role: "user", parts: [{ file_data: { file_uri: `https://www.youtube.com/watch?v=${videoId}` } }, { text: prompt }] }],
                    generationConfig: { responseMimeType: "application/json" },
                }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
                return JSON.parse(text.replace(/^```(?:json)?|```$/gm, "").trim());
            }
            last = `${res.status} ${data.error?.message || ""}`;
            console.warn(LOG, "Gemini", last);
            if (res.status !== 429 && res.status !== 403) break;
        }
        if (/api key/i.test(last)) throw new Fail("ivLyrics에 넣은 Gemini API 키가 맞지 않아요.");
        throw new Fail(/^429/.test(last) ? "Gemini 사용량을 다 썼어요. 잠시 뒤에 다시 눌러 주세요." : "Gemini가 이 영상을 볼 수 없었어요. (비공개·연령 제한 영상이거나 모델이 영상을 지원하지 않음)");
    }
    function parseTime(v) {
        const p = String(v ?? "").trim().split(":").map(Number);
        if (!p.length || p.some((n) => !Number.isFinite(n)) || p.length < 2) return NaN;
        return p.reduce((a, n) => a * 60 + n, 0) * 1000;
    }
    // ---------- 시작 지점 찾기 ----------
    const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    // 값들이 가장 빽빽하게 모인 곳
    function densest(values, width) {
        const s = [...values].sort((a, b) => a.v - b.v);
        let best = null, lo = 0, sum = 0;
        for (let hi = 0; hi < s.length; hi++) {
            sum += s[hi].w;
            while (s[hi].v - s[lo].v > width) sum -= s[lo++].w;
            if (!best || sum > best.weight + 1e-9) best = { weight: sum, items: s.slice(lo, hi + 1) };
        }
        return best;
    }
    // 영상 시각 - 가사 시각 (ms)
    async function findShift(track, video, signal) {
        const lines = track.lines.slice(0, 80);
        const prompt = `Listen to the vocals in this YouTube video. It should contain the song "${track.title}" by ${track.artist}.
The video may have an intro, dialogue or pauses that are not in the song.
Below are the lyric lines in singing order. For each line you clearly hear, give the exact moment its first syllable is sung, measured on this video's own timeline.
Listen to the audio only; ignore on-screen text. Skip lines you are not sure about.
Return JSON only: {"lines":[{"i":0,"t":"MM:SS.s"}]}

${lines.map((l, i) => `${i}\t${l.text}`).join("\n")}`;
        const out = await askGemini(video.youtubeVideoId, prompt, signal);
        const diffs = (out?.lines || []).map((r) => ({ v: parseTime(r?.t) - lines[r?.i]?.t, w: 1 })).filter((d) => Number.isFinite(d.v));
        const best = diffs.length ? densest(diffs, 1400) : null;
        console.log(LOG, "들은 줄", diffs.length, "일치", best?.items.length || 0, diffs.map((d) => Math.round(d.v)).join(" "));
        if (!best || best.items.length < 4 || best.items.length < diffs.length * 0.3) {
            throw new Fail("이 영상에서 가사를 제대로 못 들어서 그대로 뒀어요.");
        }
        let shift = median(best.items.map((x) => x.v));
        // 영상과 노래 길이가 같으면 같은 음원이라 0초부터 겹치는 게 정답
        const trackOffset = Number(await Promise.resolve(window.TrackSyncDB?.getOffset?.(track.uri)).catch(() => 0)) || 0;
        const sameLength = Math.abs(Number(video.videoDurationSeconds) * 1000 - track.duration) <= 1500;
        if (sameLength && Math.abs(shift + trackOffset) <= 1200) shift = -trackOffset;
        return { shift, matched: best.items.length, broken: best.items.length < diffs.length * 0.7 };
    }

    // ivLyrics가 곡별로 고른 영상을 저장하는 곳에 시작 지점만 바꿔 저장 (이 컴퓨터에만)
    function saveLocal(video) {
        return new Promise((resolve, reject) => {
            const open = indexedDB.open("ivLyricsSelectedVideos", 1);
            open.onupgradeneeded = () => {
                if (!open.result.objectStoreNames.contains("selectedVideos")) open.result.createObjectStore("selectedVideos", { keyPath: "trackUri" });
            };
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction("selectedVideos", "readwrite");
                const store = tx.objectStore("selectedVideos");
                const get = store.get(video.trackUri);
                get.onsuccess = () => {
                    const old = get.result;
                    if (old && old.youtubeVideoId !== video.youtubeVideoId) return; // 다른 영상을 골라 둔 곡은 안 건드림
                    store.put({ ...video, ...old, captionStartTime: video.captionStartTime, isAutoGenerated: false, trackUri: video.trackUri, savedAt: Date.now() });
                };
                tx.oncomplete = () => { db.close(); resolve(); };
                tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
            };
        });
    }
    async function apply(video, start) {
        const next = { ...video, captionStartTime: start, isAutoGenerated: false };
        const live = readVideo();
        if (live && live.youtubeVideoId === video.youtubeVideoId) {
            Object.assign(next, { playerReady: live.playerReady, videoDurationSeconds: live.videoDurationSeconds ?? video.videoDurationSeconds });
            window.ivLyricsActiveCommunityVideoInfo = next;
            window.dispatchEvent(new CustomEvent("ivLyrics:community-video-start-changed", {
                detail: {
                    trackUri: next.trackUri, youtubeVideoId: next.youtubeVideoId, captionStartTime: start,
                    isAutoGenerated: false, videoDurationSeconds: next.videoDurationSeconds ?? null,
                },
            }));
        }
        await saveLocal(next);
    }
    async function run() {
        if (job) { job.controller.abort(); return; }
        const track = readTrack();
        const video = readVideo();
        if (!track || !video) return toast("error", "가사와 영상이 다 뜬 뒤에 눌러 주세요.");
        if (track.lines.length < 4) return toast("error", "싱크가 있는 가사가 있어야 영상을 맞출 수 있어요.");
        if (!geminiConfig().keys.length) {
            return toast("error", "ivLyrics 설정 → AI에 Google Gemini API 키를 넣어야 쓸 수 있어요. (영상을 들을 수 있는 AI가 Gemini뿐이에요)");
        }
        const controller = new AbortController();
        job = { uri: track.uri, videoId: video.youtubeVideoId, controller };
        const mine = job;
        const timer = setTimeout(() => { mine.timedOut = true; controller.abort(); }, 240000);
        refresh();
        try {
            const { shift, matched, broken } = await findShift(track, video, controller.signal);
            const firstMs = window.ivLyrics_firstLyricTime;
            const first = firstMs != null && Number.isFinite(Number(firstMs)) ? Number(firstMs) : track.lines[0].t;
            const limit = Math.min(3600, Number(video.videoDurationSeconds) || 3600);
            const start = Math.round(Math.max(0, Math.min(limit, (first + shift) / 1000)) * 100) / 100;
            await apply(video, start);
            markDone(video, start);
            const at = `${Math.floor(start / 60)}:${(start % 60).toFixed(1).padStart(4, "0")}`;
            toast("success", `영상 싱크를 맞췄어요. (첫 가사 = 영상 ${at}, ${matched}줄 확인)${broken ? " 중간에 노래가 끊기는 영상이라 그 뒤는 어긋날 수 있어요." : ""}`);
        } catch (e) {
            if (mine.skipped) { /* 곡이 바뀌어서 조용히 멈춤 */ }
            else if (controller.signal.aborted) toast(mine.timedOut ? "error" : "success", mine.timedOut ? "너무 오래 걸려서 멈췄어요." : "영상 싱크 조절을 취소했어요.");
            else {
                console.warn(LOG, e);
                toast("error", e instanceof Fail ? e.message : "영상 싱크를 맞추지 못했어요.");
            }
        } finally {
            clearTimeout(timer);
            job = null;
            refresh();
        }
    }

    // ---------- 하단 바 버튼 ----------
    const style = document.createElement("style");
    style.textContent = `
.ivl-ai-sync-btn{order:5;flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:28px;margin-left:4px;padding:0 10px;border:0;border-radius:999px;
 font:inherit;font-size:11px;font-weight:700;line-height:1;white-space:nowrap;cursor:pointer;color:var(--spice-text,#fff);background:rgba(var(--spice-rgb-text),.12);transition:background .15s ease}
.ivl-ai-sync-btn:hover{background:rgba(var(--spice-rgb-text),.2)}
.ivl-ai-sync-btn:focus-visible{outline:2px solid var(--spice-text,#fff);outline-offset:-2px}
.ivl-ai-sync-btn svg{width:13px;height:13px;flex:none}
.ivl-ai-sync-btn[data-busy="true"] svg{animation:ivl-ai-sync-spin 1s linear infinite}
@keyframes ivl-ai-sync-spin{to{transform:rotate(360deg)}}
.lyrics-track-sync-pill:not(.is-video-mode) .ivl-ai-video-btn{display:none}
.lyrics-track-sync-pill .lyrics-track-sync-share{order:6;width:auto;gap:5px;padding:0 10px;font:inherit;font-size:11px;font-weight:700;white-space:nowrap}
.lyrics-track-sync-pill .lyrics-track-sync-share::after{content:"모두에게 공유"}
.lyrics-track-sync-pill .lyrics-track-sync-share[data-ivl-confirm]{color:#ffd479}
.lyrics-track-sync-pill .lyrics-track-sync-share[data-ivl-confirm]::after{content:"한 번 더 누르면 공유"}
@container ivl-quick-sync (max-width:660px){.lyrics-track-sync-pill{flex-wrap:wrap;height:auto;row-gap:3px;--iv-track-sync-pill-radius:18px}}
@container ivl-quick-sync (max-width:480px){.lyrics-track-sync-pill:has(.lyrics-track-sync-mode) .ivl-ai-sync-btn{grid-column:1/-1;justify-self:stretch;justify-content:center;margin:0}}`;
    document.head.appendChild(style);
    const SPARK = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 3l1.9 5.6a3 3 0 0 0 1.9 1.9L20.4 12.4l-5.6 1.9a3 3 0 0 0-1.9 1.9L11 21.8l-1.9-5.6a3 3 0 0 0-1.9-1.9L1.6 12.4l5.6-1.9a3 3 0 0 0 1.9-1.9z"/><path d="M19 2l.8 2.2L22 5l-2.2.8L19 8l-.8-2.2L16 5l2.2-.8z"/></svg>';
    const SPIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9"/></svg>';
    function paint(btn) {
        const video = readVideo();
        const busy = !!job;
        const done = !busy && video && doneKey(video) in readDone();
        const mode = busy ? "busy" : done ? "done" : "idle";
        if (btn.dataset.mode === mode) return;
        btn.dataset.mode = mode;
        btn.dataset.busy = String(busy);
        btn.innerHTML = `${busy ? SPIN : SPARK}<span>${busy ? "영상 듣는 중… (취소)" : done ? "AI로 재조정" : "AI로 조절하기"}</span>`;
        btn.title = busy ? "누르면 취소" : "이 곡의 영상 시작 지점만 자동으로 맞춤 (나만 적용)";
    }
    function refresh() {
        for (const pill of document.querySelectorAll(".lyrics-track-sync-pill:not([data-video-sync])")) {
            let btn = pill.querySelector(":scope > .ivl-ai-video-btn");
            if (!btn) {
                btn = document.createElement("button");
                btn.type = "button";
                btn.className = "ivl-ai-sync-btn ivl-ai-video-btn";
                btn.addEventListener("click", (e) => { e.stopPropagation(); btn.blur(); run(); });
                pill.appendChild(btn);
            }
            paint(btn);
        }
    }
    setInterval(refresh, 600);
    Spicetify.Player.addEventListener?.("songchange", () => {
        if (job && job.uri !== Spicetify.Player.data?.item?.uri) { job.skipped = true; job.controller.abort(); }
        setTimeout(refresh, 50);
    });

    // "모두에게 공유"는 다른 사람들 화면도 바꾸는 버튼이라 두 번 눌러야 ivLyrics로 넘어감
    window.addEventListener("click", (e) => {
        const share = e.target?.closest?.(".lyrics-track-sync-share");
        if (!share || share.disabled) return;
        if (share.hasAttribute("data-ivl-confirm")) {
            share.removeAttribute("data-ivl-confirm");
            return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        share.setAttribute("data-ivl-confirm", "");
        setTimeout(() => share.removeAttribute("data-ivl-confirm"), 4000);
    }, true);

    window.__ivlAiVideoSync = { run, findShift, readTrack, readVideo };
})();
