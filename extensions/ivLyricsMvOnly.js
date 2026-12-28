// NAME: ivLyrics MV Only
// AUTHOR: 지훈
// DESCRIPTION: 영상 배경이 뮤비가 아니면(앨범커버만 나오는 영상, 가사 영상, 엉뚱한 영상 등) 10초 뒤 그 곡만 앨범커버 배경으로 바꿈
// VERSION: 1.1.0
//
// 동작
//  - 영상은 먼저 그대로 틀고, 뮤비가 아니라고 판단되면 위쪽에 10초 카운트다운 동그라미를 띄웁니다.
//  - 동그라미에 마우스를 올리면 ✕로 바뀌고, 누르면 그 곡은 계속 영상 배경으로 둡니다.
//  - 그냥 두면 ivLyrics의 "개별 배경"을 그 곡만 앨범커버로 저장합니다. (되돌리기: ivLyrics 메뉴 → 개별 배경)
//  - 직접 배경을 정했거나 영상을 직접 고른 곡은 건드리지 않습니다.
//
// 판단 순서: 영상 제목·채널 → 영상 중간 장면 3장이 거의 같은지(정지 화면) → 그래도 애매하면 Gemini가 영상 30초를 보고 판단
//            (Gemini 키가 없거나 실패하면 애매한 영상은 그대로 둠)
// 켜고 끄기: 프로필 메뉴 → "뮤비 아니면 앨범커버"

(function ivLyricsMvOnly() {
    if (!window.Spicetify?.Player || !document.body) {
        setTimeout(ivLyricsMvOnly, 300);
        return;
    }
    if (window.__ivlMvOnlyLoaded) return;
    window.__ivlMvOnlyLoaded = true;

    const LOG = "[뮤비만]";
    const ENABLED_KEY = "ivl-mv-only:enabled";
    const KIND_KEY = "ivl-mv-only:kinds"; // videoId → 판단 결과
    const KEEP_KEY = "ivl-mv-only:keep"; // 영상 유지를 누른 곡|영상
    const ALBUM_MODE = "gradient-background"; // ivLyrics에서 앨범커버를 배경으로 까는 모드
    const SECONDS = 10;
    const REASONS = {
        static: "앨범커버만 나오는 영상이에요",
        audio: "음원만 올라온 영상이에요",
        lyric: "가사 영상이에요",
        live: "라이브 영상이에요",
        other: "이 곡의 뮤비가 아닌 것 같아요",
    };

    const readJson = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
    function remember(k, id, value) {
        const all = readJson(k);
        delete all[id];
        all[id] = value;
        const keys = Object.keys(all);
        keys.slice(0, Math.max(0, keys.length - 1500)).forEach((x) => delete all[x]);
        try { localStorage.setItem(k, JSON.stringify(all)); } catch (e) { /* 무시 */ }
    }
    let enabled = localStorage.getItem(ENABLED_KEY) !== "0";

    // ---------- 판단 재료 ----------
    async function fetchMeta(id, signal) {
        const page = `https://www.youtube.com/watch?v=${id}`;
        for (const url of [`https://www.youtube.com/oembed?url=${page}&format=json`, `https://noembed.com/embed?url=${page}`]) {
            try {
                const res = await fetch(url, { signal });
                const data = res.ok ? await res.json() : null;
                if (data?.title) return { title: data.title, channel: data.author_name || "" };
            } catch (e) { if (signal.aborted) throw e; }
        }
        return null;
    }
    function loadFrame(url) {
        return new Promise((resolve) => {
            const img = new Image();
            img.crossOrigin = "anonymous";
            const timer = setTimeout(() => resolve(null), 6000);
            img.onerror = () => { clearTimeout(timer); resolve(null); };
            img.onload = () => {
                clearTimeout(timer);
                try {
                    const c = document.createElement("canvas");
                    c.width = 32; c.height = 18;
                    const x = c.getContext("2d", { willReadFrequently: true });
                    x.drawImage(img, 0, 0, 32, 18);
                    resolve(x.getImageData(0, 0, 32, 18).data);
                } catch (e) { resolve(null); }
            };
            img.src = url;
        });
    }
    // 유튜브가 자동으로 만드는 중간 장면 3장의 차이. 앨범커버 영상은 1 미만, 뮤비는 보통 10 이상
    async function frameChange(id) {
        const f = await Promise.all([1, 2, 3].map((n) => loadFrame(`https://i.ytimg.com/vi/${id}/${n}.jpg`)));
        if (f.some((x) => !x)) return null;
        const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) if (i % 4 !== 3) s += Math.abs(a[i] - b[i]); return s / (a.length * 0.75); };
        const max = Math.max(diff(f[0], f[1]), diff(f[1], f[2]), diff(f[0], f[2]));
        return max === 0 ? null : max; // 완전히 같으면 유튜브의 "미리보기 없음" 그림이라 알 수 없음
    }

    const norm = (s) => String(s || "").normalize("NFKC").toLowerCase();
    const squash = (s) => norm(s).replace(/[^\p{L}\p{N}]+/gu, "");
    const MV_WORDS = /\bm\s?[/⁄]?\s?v\b|music\s*video|official\s*(hd\s*|4k\s*)?video|뮤직\s*비디오|뮤비|ミュージック\s*ビデオ|\bpv\b|performance\s*video|special\s*(clip|video)/;
    const NOT_MV = [
        ["lyric", /\blyrics?\b|가사|歌詞|color\s*coded/],
        ["audio", /\baudio\b|음원|visuali[sz]er|\bfull album\b/],
        ["live", /\blive\b|라이브|ライブ|\bconcert\b|콘서트|직캠|fancam/],
        ["other", /\bcover(ed)?\b|커버|歌ってみた|弾いてみた|reaction|리액션|teaser|티저|trailer|예고|dance practice|안무|behind|making|메이킹|비하인드|karaoke|노래방|カラオケ|instrumental|\d+\s*(hour|시간)|nightcore|sped\s*up|slowed|\bamv\b|fan\s*-?made|playlist|플레이리스트|#shorts/],
    ];
    // 제목·채널·장면만으로 판단. "mv" | "static" | "audio" | ... | null(애매함)
    function judgeByFacts(track, meta, change) {
        const isStatic = change != null && change < 3;
        const song = norm(track.title);
        const title = norm(meta?.title);
        const channel = norm(meta?.channel);
        const positive = MV_WORDS.test(title);
        // 노래 제목 자체에 들어 있는 단어(예: "Live Forever")는 빼고 봄
        const negative = NOT_MV.find(([, re]) => re.test(title) && !re.test(song))?.[0] || null;
        if (isStatic) return "static";
        if (/ - (topic|주제|トピック)$/.test(channel)) return "audio";
        if (positive && !negative) return "mv";
        if (!positive && negative) return negative;
        if (!positive && !negative && change != null) {
            const artist = squash(track.artist);
            const official = /vevo$|official|공식/.test(channel) || (artist.length >= 2 && squash(channel).includes(artist));
            const core = squash(String(track.title).split(/\s+[-–—]\s+/)[0].replace(/[([（【].*?[)\]）】]/g, ""));
            if (official && core && squash(title).includes(core)) return "mv";
        }
        return null;
    }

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
    async function judgeByGemini(track, video, meta, signal) {
        const { keys, model, base } = geminiConfig();
        const duration = Number(video.videoDurationSeconds) || Number(window.YT?.get?.(document.querySelector('.lyrics-lyricsContainer-LyricsContainer iframe[src*="youtube"]')?.id)?.getDuration?.()) || 0;
        const from = Math.max(0, Math.floor(duration * 0.35));
        const part = { file_data: { file_uri: `https://www.youtube.com/watch?v=${video.youtubeVideoId}` } };
        if (duration > 60) part.video_metadata = { start_offset: `${from}s`, end_offset: `${from + 30}s` };
        const prompt = `This is a clip from a YouTube video titled "${meta?.title || video.youtubeTitle || ""}" on the channel "${meta?.channel || ""}".
It is being used as the background for the song "${track.title}" by ${track.artist}.
Classify the video:
- "mv": an official music video of this song (live action, animation, or an official performance/dance video)
- "static": a still image or album cover, possibly with small effects or an audio spectrum
- "lyric": a lyric video whose main content is on-screen lyrics
- "live": live concert, TV stage or fan recording
- "other": fan edit, cover, reaction, or unrelated to this song
Return JSON only: {"kind":"mv"}`;
        for (const key of keys) {
            const res = await fetch(`${base}/models/${model}:generateContent`, {
                method: "POST",
                signal,
                headers: { "Content-Type": "application/json", "x-goog-api-key": key },
                body: JSON.stringify({ contents: [{ role: "user", parts: [part, { text: prompt }] }], generationConfig: { responseMimeType: "application/json" } }),
            });
            if (!res.ok) { console.warn(LOG, "Gemini", res.status); if (res.status === 429 || res.status === 403) continue; break; }
            const data = await res.json();
            const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
            const kind = /"kind"\s*:\s*"(mv|static|lyric|live|other)"/.exec(text)?.[1];
            if (kind) return kind;
        }
        return null;
    }
    async function judge(track, video, signal) {
        const id = video.youtubeVideoId;
        const known = readJson(KIND_KEY)[id];
        if (known) return known;
        const [meta, change] = await Promise.all([fetchMeta(id, signal), frameChange(id)]);
        const facts = judgeByFacts(track, meta || { title: video.youtubeTitle, channel: "" }, change);
        let kind = facts;
        if (!kind) {
            try { kind = await judgeByGemini(track, video, meta, signal); } catch (e) { if (signal.aborted) throw e; console.warn(LOG, e); }
        }
        console.log(LOG, meta?.title || id, "장면 변화", change, "→", kind || "모름(영상 유지)", facts ? "" : "(Gemini)");
        if (kind) remember(KIND_KEY, id, kind);
        return kind || "mv";
    }

    // ---------- 지금 상태 ----------
    function current() {
        const page = window.lyricContainer;
        const video = window.ivLyricsActiveCommunityVideoInfo;
        const item = Spicetify.Player.data?.item;
        if (!page?.state || !item?.uri || !video?.youtubeVideoId || video.playerReady !== true) return null;
        if (video.trackUri !== item.uri || page.state.uri !== item.uri) return null;
        if (page.state.trackBackgroundOverride || page.trackBackgroundOverride) return null; // 이 곡 배경을 이미 정해 둠
        if (page.getEffectiveBackgroundMode?.() !== "video-background") return null;
        if (page.state.isFullscreen && page.state.fullscreenPresentation === "video") return null; // 영상 전용 화면
        const meta = item.metadata || {};
        return {
            page, video,
            key: `${item.uri}|${video.youtubeVideoId}`,
            track: { uri: item.uri, title: meta.title || item.name || "", artist: item.artists?.[0]?.name || meta.artist_name || "" },
        };
    }
    // 영상을 직접 골랐거나 싱크를 만진 곡인지 (ivLyrics가 곡별 영상으로 저장해 둠)
    function isChosen(uri) {
        return new Promise((resolve) => {
            const open = indexedDB.open("ivLyricsSelectedVideos", 1);
            open.onupgradeneeded = () => {
                if (!open.result.objectStoreNames.contains("selectedVideos")) open.result.createObjectStore("selectedVideos", { keyPath: "trackUri" });
            };
            open.onerror = () => resolve(false);
            open.onsuccess = () => {
                const db = open.result;
                const get = db.transaction("selectedVideos").objectStore("selectedVideos").get(uri);
                get.onsuccess = () => { db.close(); resolve(!!get.result?.youtubeVideoId); };
                get.onerror = () => { db.close(); resolve(false); };
            };
        });
    }

    // ---------- 카운트다운 ----------
    const style = document.createElement("style");
    style.textContent = `
.ivl-mvonly{position:fixed;z-index:2147483000;transform:translateX(-50%);display:flex;align-items:center;gap:12px;padding:8px 18px 8px 8px;border-radius:999px;max-width:calc(100vw - 40px);
 color:#fff;background:rgba(18,18,18,.78);border:1px solid rgba(255,255,255,.12);box-shadow:0 10px 30px rgba(0,0,0,.35);backdrop-filter:blur(18px) saturate(135%);animation:ivl-mvonly-in .25s ease both}
@keyframes ivl-mvonly-in{from{opacity:0;translate:0 -8px}}
.ivl-mvonly button{position:relative;flex:none;width:44px;height:44px;padding:0;border:0;border-radius:50%;background:rgba(255,255,255,.08);color:#fff;cursor:pointer;font:inherit;font-size:16px;font-weight:700;font-variant-numeric:tabular-nums}
.ivl-mvonly button:hover,.ivl-mvonly button:focus-visible{background:rgba(255,255,255,.2);outline:none}
.ivl-mvonly svg{position:absolute;inset:0;width:100%;height:100%}
.ivl-mvonly .ring{transform:rotate(-90deg)}
.ivl-mvonly .ring circle{fill:none;stroke-width:3;stroke:rgba(255,255,255,.18)}
.ivl-mvonly .ring .left{stroke:#fff;stroke-linecap:round;stroke-dasharray:126;transition:stroke-dashoffset .12s linear}
.ivl-mvonly .x{opacity:0}
.ivl-mvonly button:hover .n,.ivl-mvonly button:focus-visible .n{opacity:0}
.ivl-mvonly button:hover .x,.ivl-mvonly button:focus-visible .x{opacity:1}
.ivl-mvonly .txt{display:flex;flex-direction:column;gap:3px;min-width:0;line-height:1.25}
.ivl-mvonly b{font-size:13px;font-weight:700}
.ivl-mvonly small{font-size:12px;color:rgba(255,255,255,.72)}`;
    document.head.appendChild(style);

    // 배경 영상의 지금 재생 위치(초). 알 수 없으면 null
    function videoTime() {
        const box = document.querySelector(".lyrics-lyricsContainer-LyricsContainer");
        const frame = box?.querySelector('iframe[src*="youtube"]');
        try {
            const player = frame?.id ? window.YT?.get?.(frame.id) : null;
            if (player?.getCurrentTime) return Number(player.getCurrentTime()) || 0;
        } catch (e) { /* 아래로 */ }
        const file = box?.querySelector("video");
        return file ? file.currentTime : null;
    }
    // 시작 지점이 첫 가사보다 앞이면 ivLyrics가 영상을 첫 화면에 세워 두므로, 바로 재생되게 맞춰 줌 (저장은 안 함)
    function release(video) {
        const first = Number(window.ivLyrics_firstLyricTime);
        const start = Number(video.captionStartTime);
        if (!(first > 0) || video.captionStartTime == null || !(start * 1000 < first - 300)) return;
        const live = window.ivLyricsActiveCommunityVideoInfo;
        if (live?.youtubeVideoId !== video.youtubeVideoId || live.trackUri !== video.trackUri) return;
        const next = { ...live, captionStartTime: first / 1000 };
        window.ivLyricsActiveCommunityVideoInfo = next;
        window.dispatchEvent(new CustomEvent("ivLyrics:community-video-start-changed", {
            detail: {
                trackUri: next.trackUri, youtubeVideoId: next.youtubeVideoId, captionStartTime: next.captionStartTime,
                isAutoGenerated: next.isAutoGenerated === true, videoDurationSeconds: next.videoDurationSeconds ?? null,
            },
        }));
    }

    let countdown = null; // { key, el, timer }
    function stopCountdown() {
        if (!countdown) return;
        clearInterval(countdown.timer);
        countdown.el.remove();
        countdown = null;
    }
    function startCountdown(now, kind) {
        stopCountdown();
        const el = document.createElement("div");
        el.className = "ivl-mvonly";
        el.setAttribute("role", "status");
        el.innerHTML = `<button type="button" aria-label="영상 배경 유지" title="영상 배경 유지">
<svg class="ring" viewBox="0 0 44 44" aria-hidden="true"><circle cx="22" cy="22" r="20"/><circle class="left" cx="22" cy="22" r="20"/></svg>
<span class="n">${SECONDS}</span><svg class="x" viewBox="0 0 44 44" aria-hidden="true"><path d="M16 16l12 12M28 16L16 28" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg></button>
<div class="txt"><b>${REASONS[kind] || REASONS.other}</b><small class="s"></small></div>`;
        const num = el.querySelector(".n");
        const sub = el.querySelector(".s");
        const button = el.querySelector("button");
        const ring = el.querySelector(".left");
        // 영상이 실제로 움직인 시간만 10초로 셈. 곡이 재생 중인데 10초 넘게 안 나오면 못 트는 영상으로 보고 그냥 셈
        let played = 0, stuck = 0, last = Date.now(), lastTime = videoTime(), movedAt = 0;
        release(now.video);
        button.addEventListener("click", (e) => {
            e.stopPropagation();
            remember(KEEP_KEY, now.key, 1);
            stopCountdown();
        });
        const tick = () => {
            const live = current();
            if (!enabled || live?.key !== now.key) return stopCountdown();
            const at = Date.now(), step = Math.min(500, at - last), time = videoTime();
            last = at;
            if (time !== lastTime) { lastTime = time; movedAt = at; }
            const playing = Spicetify.Player.isPlaying?.() !== false;
            const moving = time == null || at - movedAt < 600;
            if (playing && moving) played += step;
            else if (playing) { stuck += step; if (stuck > 10000) played += step; }
            const left = Math.max(0, Math.ceil(SECONDS - played / 1000));
            num.textContent = left;
            ring.style.strokeDashoffset = String(Math.min(126, (played / (SECONDS * 1000)) * 126));
            const text = button.matches(":hover, :focus-visible") ? "누르면 영상 배경 유지"
                : played === 0 && !moving ? "영상을 불러오는 중이에요"
                : `${left}초 뒤 앨범커버 배경으로 바꿔요`;
            if (sub.textContent !== text) sub.textContent = text;
            // 전체화면이면 그 안에, 아니면 가사 화면 위쪽 가운데에
            const host = document.fullscreenElement || document.body;
            if (el.parentNode !== host) host.appendChild(el);
            const box = document.querySelector(".lyrics-lyricsContainer-LyricsContainer")?.getBoundingClientRect();
            el.style.left = `${box?.width ? box.left + box.width / 2 : innerWidth / 2}px`;
            el.style.top = `${Math.max(20, (box?.top || 0) + 20)}px`;
            if (played >= SECONDS * 1000) {
                stopCountdown();
                live.page.selectBackgroundForCurrentTrack?.(ALBUM_MODE, live.track.uri);
            }
        };
        countdown = { key: now.key, el, timer: setInterval(tick, 100) };
        tick();
    }

    // ---------- 감시 ----------
    let checked = null; // 이미 판단한(또는 판단 중인) 곡|영상
    let controller = null;
    async function watch() {
        const now = enabled ? current() : null;
        if (!now) {
            // 곡이 넘어가면 다음에 다시 틀 때 새로 판단
            if (checked && !checked.startsWith(`${Spicetify.Player.data?.item?.uri}|`)) { controller?.abort(); checked = null; }
            return;
        }
        if (checked === now.key) return;
        controller?.abort();
        controller = new AbortController();
        const mine = controller;
        checked = now.key;
        if (readJson(KEEP_KEY)[now.key]) return;
        const timer = setTimeout(() => mine.abort(), 90000);
        try {
            if (await isChosen(now.track.uri)) return;
            const kind = await judge(now.track, now.video, mine.signal);
            if (mine.signal.aborted || !enabled || kind === "mv" || current()?.key !== now.key) return;
            if (await isChosen(now.track.uri)) return; // 판단하는 사이에 영상 싱크를 만졌으면 그대로
            startCountdown(now, kind);
        } catch (e) {
            if (!mine.signal.aborted) console.warn(LOG, e);
        } finally {
            clearTimeout(timer);
        }
    }
    setInterval(watch, 800);

    // ---------- 프로필 메뉴 ----------
    let item = null;
    function toggle() {
        enabled = !enabled;
        item?.setState(enabled);
        if (!enabled) stopCountdown();
        checked = null;
        try { localStorage.setItem(ENABLED_KEY, enabled ? "1" : "0"); } catch (e) { /* 무시 */ }
    }
    (window.jihoonExtensions ||= {})["ivLyricsMvOnly.js"] = { isOn: () => enabled, toggle };
    let tries = 0;
    (function registerMenu() {
        tries += 1;
        const retry = () => { if (tries < 240) setTimeout(registerMenu, 500); };
        if (!(Spicetify.Menu?.Item && Spicetify.ReactJSX?.jsx && Spicetify.ContextMenuV2?.Item && Spicetify.ReactComponent?.MenuItem)) return retry();
        try {
            item = new Spicetify.Menu.Item("뮤비 아니면 앨범커버", enabled, toggle);
            item.register();
            (window.__jihoonMenu ||= []).push(item);
        } catch (e) { retry(); }
    })();

    window.__ivlMvOnly = { judgeByFacts, frameChange, judge, current };
})();
