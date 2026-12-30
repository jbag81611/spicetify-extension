// NAME: 폰 연결층
// AUTHOR: 지훈
// DESCRIPTION: PC용 확장 js를 안드로이드 앱 안에서 고치지 않고 그대로 실행하게 해 주는 층
// VERSION: 1.1.0
//
// 원리
//  - 앱이 보이지 않는 웹 화면을 하나 열고 이 파일 → extensions/*.js 순서로 불러옵니다.
//  - 확장은 PC에서처럼 Spicetify.Player, window.lyricContainer 같은 것을 읽고 씁니다.
//    여기서 그 이름들을 만들어 두고, 실제 값은 앱(JihoonNative)에서 받아 오고 앱으로 보냅니다.
//  - 확장이 화면에 만드는 버튼과 카운트다운은 앱의 진짜 버튼으로 비춰 보여 줍니다. (mirror)
//  - 이 파일은 앱과 따로 업데이트됩니다. 앱 쪽 함수가 바뀌면 manifest의 api 번호를 올려야 합니다.
(function jihoonShim() {
    const N = window.JihoonNative;
    const parse = (s, d) => { try { return JSON.parse(s) ?? d; } catch (e) { return d; } };
    const readMap = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
    function writeMap(k, id, value) {
        const all = readMap(k);
        delete all[id];
        if (value !== undefined) all[id] = value;
        const keys = Object.keys(all);
        keys.slice(0, Math.max(0, keys.length - 1500)).forEach((x) => delete all[x]);
        try { localStorage.setItem(k, JSON.stringify(all)); } catch (e) { /* 무시 */ }
    }
    const config = parse(N.config(), {});
    try { localStorage.setItem("jihoon-ext:off", JSON.stringify(config.off || [])); } catch (e) { /* 무시 */ }

    // ---------- 앱에서 받는 지금 상태 ----------
    let cur = { uri: "" };                              // 곡·가사·영상 (바뀔 때만 옴)
    let item = null;
    let clock = { at: 0, pos: 0, playing: false };      // 재생 위치 (1초에 네 번까지)
    let vs = null;                                      // 배경 영상의 지금 위치
    let video = null;                                   // ivLyrics의 영상 정보와 같은 모양

    // ---------- Spicetify ----------
    const listeners = {};
    const position = () => {
        const p = clock.pos + (clock.playing ? Date.now() - clock.at : 0);
        return cur.duration > 0 ? Math.min(cur.duration, p) : p;
    };
    window.Spicetify = {
        Player: {
            get data() { return item ? { item } : null; },
            isPlaying: () => !!clock.playing,
            getProgress: () => position(),
            getDuration: () => cur.duration || 0,
            addEventListener: (type, f) => { (listeners[type] ||= []).push(f); },
            removeEventListener: (type, f) => { listeners[type] = (listeners[type] || []).filter((x) => x !== f); },
        },
        LocalStorage: { get: (k) => localStorage.getItem(k), set: (k, v) => localStorage.setItem(k, v), remove: (k) => localStorage.removeItem(k) },
        CosmosAsync: { get: async () => { throw new Error("폰에서는 쓸 수 없음"); } },
        getAudioData: async () => { throw new Error("폰에서는 곡 분석 자료를 못 받음"); },
        showNotification: (text, isError) => N.toast(isError ? "error" : "success", String(text)),
        Platform: {},
    };
    window.CONFIG = { visual: { delay: 0, get "global-sync-offset"() { return cur.baseOffset || 0; } } };

    // 동기화 확장이 폰 설정을 읽고 쓰는 길. 앱 2번째 판(host 2)부터 있음
    if (typeof N.exportSettings === "function") {
        window.__jihoonPhone = { exportSettings: () => N.exportSettings(), importSettings: (s) => N.importSettings(s), applySettings: () => N.applySettings(), openUrl: (u) => N.openUrl(u) };
    }

    // ---------- 네트워크: 앱이 대신 요청함 (CORS 없음) ----------
    let nextId = 1;
    const waiting = new Map();
    const ask = (send, signal) => new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
        const id = nextId++;
        const stop = () => { waiting.delete(id); N.cancel(id); reject(new DOMException("aborted", "AbortError")); };
        waiting.set(id, { resolve: (v) => { signal?.removeEventListener("abort", stop); resolve(v); }, reject: (e) => { signal?.removeEventListener("abort", stop); reject(e); } });
        signal?.addEventListener("abort", stop, { once: true });
        send(id);
    });
    const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    window.fetch = async (input, init = {}) => {
        const url = String(input?.url || input);
        if (url.startsWith("http://127.0.0.1")) { // PC에서는 LocalCast 로그로 가는 기록
            const msg = parse(init.body, {}).msg;
            if (msg) N.log(String(msg));
            return new Response("{}");
        }
        if (url.includes("spclient.wg.spotify.com")) return new Response("", { status: 404 }); // 폰에는 Spotify 로그인 정보가 없음
        const request = { url, method: init.method || "GET", headers: Object.fromEntries(new Headers(init.headers || {})), body: init.body == null ? null : String(init.body) };
        const r = await ask((id) => N.http(id, JSON.stringify(request)), init.signal);
        if (r.error) throw new TypeError(r.error);
        return new Response([204, 205, 304].includes(r.status) ? null : bytes(r.body || ""), { status: r.status, headers: r.type ? { "Content-Type": r.type } : {} });
    };

    // ---------- AI ----------
    function toJson(text) {
        const s = String(text || "").replace(/^\s*```(?:json)?|```\s*$/g, "");
        const from = s.indexOf("{"), to = s.lastIndexOf("}");
        return JSON.parse(from >= 0 && to > from ? s.slice(from, to + 1) : s);
    }
    window.AIAddonManager = {
        getAddonSetting(addon, key, fallback) {
            if (addon !== "gemini") return fallback;
            const g = parse(N.gemini(), {});
            const v = { "api-keys": g.keys, "api-key": g.keys?.[0], model: g.model, "base-url": g.base }[key];
            return v == null || v === "" ? fallback : v;
        },
        getEnabledProvidersFor: () => parse(N.providers(), []).map((id) => ({
            id,
            generateCharacterPronunciation: async ({ characterPronunciationPrompt }) => {
                const r = await ask((n) => N.ai(n, id, characterPronunciationPrompt));
                if (r.error) throw new Error(r.error);
                return toJson(r.text);
            },
        })),
    };

    // ---------- 곡별 가사 싱크 ----------
    const offsetChanged = (uri, offset) => window.dispatchEvent(new CustomEvent("ivLyrics:offset-changed", { detail: { trackUri: uri, offset } }));
    window.TrackSyncDB = {
        getOffset: async (uri) => (uri === cur.uri ? cur.trackOffset || 0 : Number(N.getOffset(uri)) || 0),
        queueOffset(uri, value) {
            if (uri === cur.uri) cur.trackOffset = value;
            N.setOffset(uri, Math.round(value));
            offsetChanged(uri, value);
        },
    };

    // ---------- 배경 영상 ----------
    // 앱의 영상 화면 안에 넣는 코드: 건너뛸 구간, 재생 속도, 처음 한 번 바로 맞추기, 지금 위치 알려 주기
    N.videoScript(`(function(){if(window.__jhv||!window.ivLyricsSyncVideo)return;
var old=window.ivLyricsSyncVideo,h=window.__jhv={rate:1,skips:[],done:false,start:null};
h.setRate=function(r){h.rate=r;try{if(ready&&!isAdPlayback())player.setPlaybackRate(r);}catch(e){}};
h.status=function(){try{if(!player||!ready)return null;return {d:player.getDuration()||0,c:player.getCurrentTime()||0,s:player.getPlayerState(),r:player.getPlaybackRate()||1,at:Date.now()};}catch(e){return null;}};
window.ivLyricsSyncVideo=function(p,playing,first,off,has,start,auto,on,hard){
try{var gap=has&&!auto?Number(start||0)-Number(first||0):0,t=p+gap+off,add=0,base=Math.max(0,has?Number(start)||0:0);
h.skips.slice().sort(function(a,b){return a.start-b.start;}).forEach(function(s){var f=Math.max(base,Number(s.start));if(Number(s.end)>f&&t+add+0.001>=f)add+=Number(s.end)-f;});
p+=add;t+=add;
var key=start+"|"+first;if(h.start!==key){h.start=key;h.done=false;}
if(!h.done&&playing&&hard&&ready&&t>=0&&player.getPlayerState()===1&&!isAdPlayback()){var len=player.getDuration()||0,d=Math.abs(player.getCurrentTime()-t);if(len>0&&t<len-1){h.done=true;if(d>0.6&&d<=3.25)player.seekTo(t,true);}}
}catch(e){}
var r=old(p,playing,first,off,has,start,auto,on,hard);
try{if(ready&&player.getPlayerState()===1&&!isAdPlayback()&&player.getPlaybackRate()!==h.rate)player.setPlaybackRate(h.rate);}catch(e){}
return r;};})()`);

    const skipsOf = (uri, id) => readMap("jh:skips")[`${uri}|${id}`] || [];
    const saveSkips = (uri, id, skips) => writeMap("jh:skips", `${uri}|${id}`, skips?.length ? skips : undefined);
    const sendSkips = () => N.skips(video?.youtubeVideoId || "", JSON.stringify(video?.skipSegments || []));
    Object.defineProperty(window, "ivLyricsActiveCommunityVideoInfo", {
        configurable: true,
        get: () => video,
        set(v) { // 확장이 영상 시작 지점을 바꿀 때
            if (!v || v.youtubeVideoId !== video?.youtubeVideoId || v.trackUri !== cur.uri) return;
            const moved = v.captionStartTime !== video.captionStartTime;
            video = v;
            saveSkips(v.trackUri, v.youtubeVideoId, v.skipSegments); // 앱이 곡 정보를 다시 보내도 남아 있게
            sendSkips();
            if (moved && v.captionStartTime != null) N.showVideo(v.trackUri, v.youtubeVideoId, Number(v.captionStartTime), v.isAutoGenerated === true);
        },
    });

    const players = {};
    function makePlayer(id) {
        const here = () => (vs && vs.id === id ? vs : null);
        return {
            getDuration: () => here()?.d || 0,
            getPlayerState: () => here()?.s ?? -1,
            getPlaybackRate: () => here()?.r || 1,
            getCurrentTime: () => { const v = here(); return v ? v.c + (v.s === 1 ? ((Date.now() - v.at) / 1000) * v.r : 0) : 0; },
            setPlaybackRate(r) {
                const v = here();
                if (!v) return;
                vs = { ...v, c: this.getCurrentTime(), at: Date.now(), r };
                N.rate(id, r);
            },
        };
    }
    window.YT = { get: () => (video?.playerReady && vs?.id === video.youtubeVideoId ? (players[vs.id] ||= makePlayer(vs.id)) : null) };

    // 확장이 "직접 고르거나 맞춘 영상"을 저장하는 곳. 폰에서는 앱의 영상 선택 저장소로 이어 줌
    const savedVideo = (uri) => {
        const v = parse(N.savedVideo(uri), null);
        if (!v?.youtubeVideoId) return null;
        const out = { ...v, trackUri: uri, skipSegments: skipsOf(uri, v.youtubeVideoId) };
        if (readMap("jh:mine")[uri] === v.youtubeVideoId) out.playerReady = true; // 확장이 저장한 기록이라는 표시
        return out;
    };
    const putVideo = (v) => {
        saveSkips(v.trackUri, v.youtubeVideoId, v.skipSegments);
        if (!savedVideo(v.trackUri)) writeMap("jh:mine", v.trackUri, v.youtubeVideoId);
        N.saveVideo(v.trackUri, JSON.stringify({ youtubeVideoId: v.youtubeVideoId, youtubeTitle: v.youtubeTitle || "", captionStartTime: v.captionStartTime ?? null }));
    };
    const dropVideo = (uri) => { writeMap("jh:mine", uri, undefined); N.saveVideo(uri, ""); };
    const later = (f) => setTimeout(f, 0);
    const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore() { /* 이미 있는 것으로 봄 */ },
        close() { /* 없음 */ },
        transaction() {
            const tx = {};
            let left = 1;
            const end = () => { if (--left === 0) later(() => tx.oncomplete?.({ target: tx })); };
            const run = (work) => {
                const req = {};
                left++;
                later(() => {
                    try { req.result = work(); req.onsuccess?.({ target: req }); } catch (e) { req.error = tx.error = e; req.onerror?.({ target: req }); }
                    end();
                });
                return req;
            };
            tx.objectStore = () => ({ get: (uri) => run(() => savedVideo(uri) || undefined), put: (v) => run(() => putVideo(v)), delete: (uri) => run(() => dropVideo(uri)) });
            later(end);
            return tx;
        },
    };
    Object.defineProperty(window, "indexedDB", { configurable: true, value: { open() { const req = { result: db }; later(() => req.onsuccess?.({ target: req })); return req; } } });

    // ---------- 후리가나 ----------
    let furi = null; // { key, rows: [{ i, p, text, html }], sent }
    let reading = null, cursor = 0;
    const cut = (html, from, to) => {
        let pos = 0, out = "";
        for (const m of html.matchAll(/<ruby>([^<]+)<rt>([^<]*)<\/rt><\/ruby>|([^<]+)/g)) {
            const text = m[1] || m[3], s = pos, e = pos + text.length;
            pos = e;
            if (e <= from || s >= to) continue;
            out += m[1] && s >= from && e <= to ? m[0] : text.slice(Math.max(0, from - s), to - s);
        }
        return out;
    };
    window.FuriganaConverter = {
        // 앱이 이미 붙인 후리가나를 돌려줌. 확장이 줄의 일부만 물어보면 그 부분만 잘라 줌
        convertToFurigana(text) {
            if (!reading) return text;
            if (text === reading.text) return reading.html || text;
            const at = reading.text.indexOf(text, cursor);
            if (at < 0 || !reading.html) return text;
            cursor = at + text.length;
            return cut(reading.html, at, cursor);
        },
    };
    function renderFurigana() {
        if (!furi || furi.key !== cur.key) return;
        const rows = furi.rows.map((row) => {
            reading = row;
            cursor = 0;
            const html = window.FuriganaConverter.convertToFurigana(row.text);
            reading = null;
            return { i: row.i, p: row.p, html: html || "" };
        });
        const sent = JSON.stringify(rows.map((r) => r.html));
        if (sent === furi.sent) return;
        furi.sent = sent;
        N.furigana(furi.key, JSON.stringify(rows));
    }

    // ---------- 가사 화면 ----------
    window.lyricContainer = {
        state: { uri: "" },
        reRenderLyricsPage: false,
        forceUpdate: () => renderFurigana(),
        getEffectiveBackgroundMode: () => (cur.videoMode ? "video-background" : "gradient-background"),
        selectBackgroundForCurrentTrack: (mode, uri) => N.background(uri, mode),
    };

    // ---------- 확장이 만든 버튼과 카운트다운을 앱에 비추기 ----------
    document.body.insertAdjacentHTML("beforeend", `<div class="lyrics-lyricsContainer-LyricsContainer"><iframe id="jh-video" src="about:blank#youtube"></iframe></div><div class="lyrics-track-sync-pill"></div>`);
    const find = (s) => document.querySelector(s);
    const textOf = (s) => find(s)?.textContent.trim() || "";
    let shown = "";
    function mirror() {
        const box = find(".ivl-mvonly");
        const ui = JSON.stringify({
            lyric: textOf(".ivl-ai-lyric-btn span"),
            video: textOf(".ivl-ai-video-btn span"),
            mv: box ? { title: textOf(".ivl-mvonly b"), text: textOf(".ivl-mvonly small"), left: Number(textOf(".ivl-mvonly .n")) || 0 } : null,
            sync: window.__ivlSync ? window.__ivlSync.view() : null,
        });
        if (ui === shown) return;
        shown = ui;
        N.ui(ui);
    }
    setInterval(mirror, 200);

    // ---------- 앱이 부르는 함수 ----------
    window.__jh = {
        track(m) {
            const before = cur.uri, offsetBefore = cur.trackOffset;
            cur = m || { uri: "" };
            if (!cur.uri) { item = null; }
            else if (before !== cur.uri || !item) {
                item = { uri: cur.uri, name: cur.title, artists: [{ name: cur.artist }], duration: { milliseconds: cur.duration }, metadata: { title: cur.title, artist_name: cur.artist, duration: String(cur.duration) } };
            } else {
                item.duration.milliseconds = cur.duration;
                item.metadata.duration = String(cur.duration);
            }
            const v = cur.video;
            video = v?.id ? {
                trackUri: cur.uri, youtubeVideoId: v.id, youtubeTitle: v.title || "", captionStartTime: v.start ?? null, isAutoGenerated: v.auto === true,
                submitterId: v.submitter || "", playerReady: v.ready === true, skipSegments: skipsOf(cur.uri, v.id),
                get videoDurationSeconds() { return vs?.id === v.id && vs.d > 0 ? vs.d : null; },
            } : null;
            if (video) video = Object.assign({}, video, { videoDurationSeconds: video.videoDurationSeconds });
            sendSkips();
            window.ivLyrics_firstLyricTime = cur.first >= 0 && cur.uri ? cur.first : null;
            const state = window.lyricContainer.state;
            Object.assign(state, { uri: cur.uri, provider: cur.provider || "", trackBackgroundOverride: cur.override ? {} : null, isFullscreen: false });
            state.synced = (cur.lines || []).map(([startTime, text]) => ({ startTime, text }));
            if (before !== cur.uri) (listeners.songchange || []).forEach((f) => { try { f(); } catch (e) { console.warn(e); } });
            else if (offsetBefore !== cur.trackOffset) offsetChanged(cur.uri, cur.trackOffset || 0);
            renderFurigana();
        },
        tick(m) {
            clock = { at: m.t, pos: m.pos, playing: m.playing };
            vs = m.v || null;
            if (video && vs?.id === video.youtubeVideoId && vs.d > 0) video.videoDurationSeconds = vs.d;
        },
        reply(id, r) { const w = waiting.get(id); waiting.delete(id); w?.resolve(r); },
        furigana(m) { furi = { ...m, sent: JSON.stringify(m.rows.map((r) => r.html)) }; renderFurigana(); },
        click(name) {
            if (name === "sync" || name === "syncOut") {
                if (window.__ivlSync) name === "sync" ? window.__ivlSync.press() : window.__ivlSync.logout();
                else N.toast("error", "동기화 기능을 불러오지 못했어요. 앱과 확장을 업데이트해 주세요.");
                return;
            }
            const target = { lyric: ".ivl-ai-lyric-btn", video: ".ivl-ai-video-btn", early: ".ivl-lip button:nth-child(1)", late: ".ivl-lip button:nth-child(2)", keep: ".ivl-mvonly button" }[name];
            const button = target && find(target);
            if (button) button.click();
            else if (name !== "keep") N.toast("error", "아직 준비 중이거나 꺼 둔 기능이에요.");
            setTimeout(mirror, 0);
        },
    };
    window.addEventListener("error", (e) => N.log(`오류: ${e.message} (${String(e.filename).split("/").pop()}:${e.lineno})`));
    window.addEventListener("unhandledrejection", (e) => { if (e.reason?.name !== "AbortError") N.log(`오류: ${e.reason?.message || e.reason}`); });
})();
