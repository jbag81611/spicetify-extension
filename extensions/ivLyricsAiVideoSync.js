// NAME: ivLyrics AI Video Sync
// AUTHOR: 지훈
// DESCRIPTION: ivLyrics 하단 싱크 바(영상)에 "AI로 조절하기" 버튼을 추가해 영상 배경 시작 지점을 자동으로 맞춤
// VERSION: 1.3.1
//
// 원리
//  - Gemini가 지금 나오는 유튜브 영상을 직접 듣고 가사 줄마다 "영상의 몇 분 몇 초에 부르는지"를 알려줍니다.
//    가사 시각과의 차이를 여러 줄에서 모아 영상 시작 지점을 정합니다.
//    한 번 전체를 듣고, 짧은 구간 3곳을 입모양 위주로 자세히 다시 봐서 다듬습니다. 중간에 대사·간주가 끼어든 뮤비는 그 부분을 건너뛰게 합니다.
//  - "입이 빨라요 / 입이 늦어요": 눈으로 보면서 누르면 폭을 반씩 줄여 가며 0.05초 단위까지 맞춥니다.
//  - ivLyrics는 영상이 0.5초까지 어긋나도 그냥 두므로, 재생 속도를 아주 살짝 바꿔 0.03초 안쪽으로 계속 붙여 둡니다. (끊김 없음)
//  - AI로 맞춘 적 없는 곡은 8초쯤 들으면 처음 한 번만 자동으로 맞춥니다. 그 뒤로는 버튼을 눌렀을 때만 동작합니다.
//    (직접 영상을 고르거나 입모양을 맞춘 곡, 뮤비가 아니라서 앨범커버로 바뀌는 곡은 자동으로 하지 않음)
//  - 결과는 이 컴퓨터에만(현재 곡 + 현재 영상) 저장됩니다.
//  - 모두가 이 시점을 쓰게 하려면 옆에 생기는 "모두에게 공유"를 두 번 누르면 됩니다. (ivLyrics 커뮤니티에 등록)
//
// 필요한 것: ivLyrics 설정의 AI에 등록된 Google Gemini API 키 (유튜브 영상을 들을 수 있는 AI가 Gemini뿐)

(function ivLyricsAiVideoSync() {
    // "확장 관리" 창에서 껐으면 실행하지 않음
    try { if ((JSON.parse(localStorage.getItem("jihoon-ext:off")) || []).includes("ivLyricsAiVideoSync.js")) return; } catch (e) { /* 켜진 것으로 봄 */ }
    if (!window.Spicetify?.Player || !document.body) {
        setTimeout(ivLyricsAiVideoSync, 300);
        return;
    }
    if (window.__ivlAiVideoSyncLoaded) return;
    window.__ivlAiVideoSyncLoaded = true;

    const LOG = "[AI 영상 싱크]";
    const DONE_KEY = "ivl-ai-video-sync:done";
    const TRIED_KEY = "ivl-ai-video-sync:tried";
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
    // 자동으로 이미 해 본 곡 (실패했어도 다시 하지 않음)
    const readTried = () => { try { return JSON.parse(localStorage.getItem(TRIED_KEY)) || {}; } catch (e) { return {}; } };
    function markTried(key) {
        const all = readTried();
        delete all[key];
        all[key] = 1;
        const keys = Object.keys(all);
        keys.slice(0, Math.max(0, keys.length - 3000)).forEach((k) => delete all[k]);
        try { localStorage.setItem(TRIED_KEY, JSON.stringify(all)); } catch (e) { /* 무시 */ }
    }
    class Fail extends Error {}
    class Busy extends Fail {} // 사용량 초과·서버 문제처럼 나중에 다시 하면 될 수 있는 실패
    // LocalCast 보조 프로그램이 켜져 있으면 C:\\LocalCast\\localcast.log에 남김 (문제 생겼을 때 확인용)
    function record(msg) {
        console.log(LOG, msg);
        fetch("http://127.0.0.1:8765/log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg: `${LOG} ${msg}` }) }).catch(() => {});
    }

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
        if (!uri || video?.trackUri !== uri || !video.youtubeVideoId) return null;
        // ivLyrics가 영상 길이를 비워 두는 경우가 있어서 플레이어에서 직접 읽음
        if (!(Number(video.videoDurationSeconds) > 0)) {
            const length = Number(getPlayer()?.getDuration?.()) || 0;
            if (length > 0) return { ...video, videoDurationSeconds: length };
        }
        return video;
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
    async function askGemini(videoId, prompt, signal, clip) {
        const { keys, model, base } = geminiConfig();
        let last = "";
        for (const key of keys) {
            const res = await fetch(`${base}/models/${model}:generateContent`, {
                method: "POST",
                signal,
                headers: { "Content-Type": "application/json", "x-goog-api-key": key },
                body: JSON.stringify({
                    contents: [{ role: "user", parts: [{ file_data: { file_uri: `https://www.youtube.com/watch?v=${videoId}` }, ...(clip ? { video_metadata: clip } : {}) }, { text: prompt }] }],
                    generationConfig: { responseMimeType: "application/json" },
                }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                if (job) { job.tokensIn = (job.tokensIn || 0) + (data.usageMetadata?.promptTokenCount || 0); job.tokensOut = (job.tokensOut || 0) + (data.usageMetadata?.candidatesTokenCount || 0) + (data.usageMetadata?.thoughtsTokenCount || 0); }
                const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
                return JSON.parse(text.replace(/^```(?:json)?|```$/gm, "").trim());
            }
            last = `${res.status} ${data.error?.message || ""}`;
            console.warn(LOG, "Gemini", last);
            if (res.status !== 429 && res.status !== 403) break;
        }
        if (/api key/i.test(last)) throw new Busy("ivLyrics에 넣은 Gemini API 키가 맞지 않아요.");
        if (/^5/.test(last)) throw new Busy("Gemini 서버가 바빠요. 잠시 뒤에 다시 눌러 주세요.");
        if (/^429/.test(last)) throw new Busy("Gemini 사용량을 다 썼어요. 잠시 뒤에 다시 눌러 주세요.");
        throw new Fail("Gemini가 이 영상을 볼 수 없었어요. (비공개·연령 제한 영상이거나 모델이 영상을 지원하지 않음)");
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
    // AI가 소수점 없이 초 단위로만 답하면 평균적으로 조금 이르게 나오므로 반쯤 보정
    function toTimes(rows) {
        const list = (rows || []).map((r) => ({ i: Number(r?.i), t: parseTime(r?.t) })).filter((r) => Number.isInteger(r.i) && Number.isFinite(r.t));
        const whole = list.length >= 5 && list.filter((r) => r.t % 1000 === 0).length >= list.length * 0.9;
        return whole ? list.map((r) => ({ i: r.i, t: r.t + 250 })) : list;
    }
    // 노래 순서대로 시간 차이가 같은 줄끼리 묶음. 중간에 대사·간주가 끼어든 뮤비는 묶음이 여러 개가 됨
    function splitParts(rows) {
        let rest = rows;
        const parts = [];
        while (rest.length >= 5 && parts.length < 4) {
            const best = densest(rest, 1400);
            if (best.items.length < 5) break;
            const from = Math.min(...best.items.map((x) => x.i)), to = Math.max(...best.items.map((x) => x.i));
            if (parts.every((p) => to < p.from || from > p.to)) parts.push({ from, to, items: best.items, shift: median(best.items.map((x) => x.v)) });
            rest = rest.filter((x) => !best.items.includes(x));
        }
        return parts.sort((x, y) => x.from - y.from);
    }
    // 짧은 구간을 입모양 위주로 자세히 다시 보기. 돌려주는 값은 줄별 (영상 시각 - 가사 시각)
    async function lookCloser(track, video, lines, parts, signal) {
        const length = Number(video.videoDurationSeconds) || Infinity;
        const spots = [];
        for (const part of parts) {
            for (let i = part.from; i <= part.to; i++) {
                const from = Math.floor((lines[i].t + part.shift) / 1000 - 4);
                if (from < 0 || from + 20 > length) continue;
                const inside = lines.map((l, k) => ({ k, at: (l.t + part.shift) / 1000 })).filter((l) => l.k >= part.from && l.k <= part.to && l.at > from + 1.5 && l.at < from + 18);
                const gap = i ? lines[i].t - lines[i - 1].t : 9999;
                if (inside.length >= 2) spots.push({ from, inside, part, i, score: Math.min(inside.length, 5) + (gap > 6000 ? 1 : 0) });
            }
        }
        const chosen = [];
        const total = lines.length;
        for (const [lo, hi] of [[0, total / 3], [total / 3, (total * 2) / 3], [(total * 2) / 3, total]]) {
            const best = spots.filter((x) => x.i >= lo && x.i < hi).sort((x, y) => y.score - x.score)[0];
            if (best) chosen.push(best);
        }
        const jobs = chosen.map(async (spot) => {
            const prompt = `This is a 20-second clip of the music video for "${track.title}" by ${track.artist}.
I need frame-accurate lip sync. For each lyric line below, find the exact moment its FIRST syllable starts.
If the singer's face is visible, use the moment the mouth starts forming that syllable together with the voice; otherwise use the onset of the voice.
Time is measured from the start of this clip. Always give tenths of a second. Skip lines you cannot hear.
Return JSON only: {"lines":[{"i":0,"t":"00:03.4"}]}

${spot.inside.map((l) => `${l.k}\t${lines[l.k].text}`).join("\n")}`;
            const out = await askGemini(video.youtubeVideoId, prompt, signal, { start_offset: `${spot.from}s`, end_offset: `${spot.from + 20}s`, fps: 8 });
            return toTimes(out?.lines).filter((r) => spot.inside.some((l) => l.k === r.i)).map((r) => {
                // 구간 기준 시각인지 영상 전체 기준 시각인지 예상 위치에 가까운 쪽으로 판단
                const want = lines[r.i].t + spot.part.shift;
                const at = [r.t, r.t + spot.from * 1000].sort((x, y) => Math.abs(x - want) - Math.abs(y - want))[0];
                return { i: r.i, v: at - lines[r.i].t, part: spot.part };
            }).filter((r) => Math.abs(r.v - r.part.shift) <= 1500);
        });
        const done = await Promise.allSettled(jobs);
        if (signal.aborted) throw new Error("aborted");
        return done.flatMap((d) => (d.status === "fulfilled" ? d.value : []));
    }
    // 여러 번 들은 값을 합침: 가장 빽빽한 곳의 평균 (자세히 본 값을 더 믿음)
    function blend(rough, fine) {
        const weight = fine.length ? Math.max(3, (3 * rough.length) / fine.length) : 1;
        const all = [...rough.map((v) => ({ v, w: 1 })), ...fine.map((v) => ({ v, w: weight }))];
        const best = densest(all, 600);
        return best.items.reduce((a, x) => a + x.v * x.w, 0) / best.weight;
    }

    // 영상 시각 - 가사 시각 (ms)
    async function findShift(track, video, signal) {
        const lines = track.lines.slice(0, 80);
        const prompt = `Listen to the vocals in this YouTube video. It should contain the song "${track.title}" by ${track.artist}.
The video may have an intro, dialogue or pauses that are not in the song.
Below are the lyric lines in singing order. For each line you clearly hear, give the exact moment its first syllable is sung, measured on this video's own timeline.
Listen to the audio only; ignore on-screen text. Always give tenths of a second. Skip lines you are not sure about.
Return JSON only: {"lines":[{"i":0,"t":"MM:SS.s"}]}

${lines.map((l, i) => `${i}\t${l.text}`).join("\n")}`;
        let out = await askGemini(video.youtubeVideoId, prompt, signal);
        if (!toTimes(out?.lines).length) out = await askGemini(video.youtubeVideoId, prompt, signal); // 가끔 빈 답이 와서 한 번만 더 물어봄
        const diffs = toTimes(out?.lines).filter((r) => lines[r.i]).map((r) => ({ i: r.i, v: r.t - lines[r.i].t, w: 1 }));
        const best = diffs.length ? densest(diffs, 1400) : null;
        const info = `${track.title} / ${video.youtubeVideoId} / 곡 ${Math.round(track.duration / 1000)}초 영상 ${Math.round(video.videoDurationSeconds || 0)}초`;
        record(`${info} / 일치 ${best?.items.length || 0}/${diffs.length}줄 / 차이(초) ${diffs.map((d) => (d.v / 1000).toFixed(1)).join(" ")}`);
        if (!best || best.items.length < 5 || best.items.length < diffs.length * 0.4) {
            throw new Fail("이 영상에서 가사를 제대로 못 들어서 그대로 뒀어요.");
        }
        const parts = splitParts(diffs);
        const fine = await lookCloser(track, video, lines, parts, signal);
        for (const part of parts) part.shift = blend(part.items.map((x) => x.v), fine.filter((f) => f.part === part).map((f) => f.v));
        record(`자세히 본 줄 ${fine.length} / ${fine.map((f) => (f.v / 1000).toFixed(1)).join(" ")} → ${parts.map((p) => `${p.from + 1}~${p.to + 1}줄 ${(p.shift / 1000).toFixed(2)}초`).join(", ")}`);
        let shift = parts[0].shift;
        // 중간에 끼어든 부분(노래에 없는 대사·간주)은 건너뛰게 함
        const skips = [];
        let broken = false;
        for (let k = 1; k < parts.length; k++) {
            const extra = parts[k].shift - parts[k - 1].shift;
            if (extra < 1500) { broken = true; break; }
            const end = lines[parts[k].from].t + parts[k].shift - 1000;
            skips.push({ start: Math.round((end - extra) / 100) / 10, end: Math.round(end / 100) / 10 });
        }
        // 영상과 노래 길이가 같으면 같은 음원이라 0초부터 겹치는 게 정답
        const trackOffset = Number(await Promise.resolve(window.TrackSyncDB?.getOffset?.(track.uri)).catch(() => 0)) || 0;
        const sameLength = Math.abs(Number(video.videoDurationSeconds) * 1000 - track.duration) <= 1500;
        if (sameLength && Math.abs(shift + trackOffset) <= 1200) shift = -trackOffset;
        // 영상이 노래보다 짧지도 않은데 노래보다 늦게 시작하거나, 영상이 끝난 뒤에 노래가 남는 결과는 잘못 들은 것
        // (그대로 쓰면 ivLyrics가 그 시간만큼 영상을 첫 화면에서 멈춰 둠)
        const length = Number(video.videoDurationSeconds) * 1000 || 0;
        if (length) {
            const early = shift + trackOffset < -1500 && length >= track.duration - 3000;
            const late = track.lines[track.lines.length - 1].t + parts[parts.length - 1].shift > length + 2000;
            if (early || late) throw new Fail("AI가 영상 시점을 잘못 들은 것 같아서 그대로 뒀어요. 한 번 더 눌러 보세요.");
        }
        if (shift + trackOffset < 0 && shift + trackOffset >= -1500) shift = -trackOffset;
        return { shift, skips, broken, matched: parts.reduce((a, x) => a + x.items.length, 0) };
    }

    // ivLyrics가 곡별로 고른 영상을 저장하는 곳 (이 컴퓨터에만)
    function withSaved(mode, work) {
        return new Promise((resolve, reject) => {
            const open = indexedDB.open("ivLyricsSelectedVideos", 1);
            open.onupgradeneeded = () => {
                if (!open.result.objectStoreNames.contains("selectedVideos")) open.result.createObjectStore("selectedVideos", { keyPath: "trackUri" });
            };
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
                const db = open.result;
                const tx = db.transaction("selectedVideos", mode);
                const out = {};
                work(tx.objectStore("selectedVideos"), out);
                tx.oncomplete = () => { db.close(); resolve(out.value); };
                tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
            };
        });
    }
    const readSaved = (uri) => withSaved("readonly", (store, out) => { store.get(uri).onsuccess = (e) => { out.value = e.target.result || null; }; });
    const removeSaved = (uri) => withSaved("readwrite", (store) => { store.delete(uri); });
    const saveLocal = (video) => withSaved("readwrite", (store) => {
        store.get(video.trackUri).onsuccess = (e) => {
            const old = e.target.result;
            if (old && old.youtubeVideoId !== video.youtubeVideoId) return; // 다른 영상을 골라 둔 곡은 안 건드림
            store.put({ ...video, ...old, captionStartTime: video.captionStartTime, skipSegments: video.skipSegments || [], isAutoGenerated: false, trackUri: video.trackUri, savedAt: Date.now() });
        };
    });
    // 지금 나오는 영상에 바로 적용
    function show(video) {
        const live = readVideo();
        if (!live || live.youtubeVideoId !== video.youtubeVideoId) return;
        const next = { ...video, playerReady: live.playerReady, videoDurationSeconds: live.videoDurationSeconds ?? video.videoDurationSeconds };
        window.ivLyricsActiveCommunityVideoInfo = next;
        window.dispatchEvent(new CustomEvent("ivLyrics:community-video-start-changed", {
            detail: {
                trackUri: next.trackUri, youtubeVideoId: next.youtubeVideoId, captionStartTime: next.captionStartTime,
                isAutoGenerated: next.isAutoGenerated === true, videoDurationSeconds: next.videoDurationSeconds ?? null,
            },
        }));
    }
    async function apply(video, start, skips) {
        const next = { ...video, captionStartTime: start, skipSegments: skips, isAutoGenerated: false };
        show(next);
        follow = null; // 새 위치에서 다시 재고, 얼마나 맞는지 기록도 다시 남김
        await saveLocal(next);
    }
    // 시작 지점이 첫 가사보다 앞이면 그 차이만큼 영상이 첫 화면에서 멈춤.
    // 영상이 노래보다 짧지 않은데 그렇다면 잘못된 값이므로 처음부터 재생되게 풀어 줌 (직접 맞춘 곡은 안 건드림)
    let unfrozen = null;
    async function unfreeze() {
        const video = readVideo();
        if (!video || video.playerReady !== true || job) return;
        const key = doneKey(video);
        if (unfrozen === key) return;
        const first = window.ivLyrics_firstLyricTime;
        const length = Number(video.videoDurationSeconds);
        const item = Spicetify.Player.data?.item;
        const duration = Number(item?.duration?.milliseconds) || Number(item?.metadata?.duration) || 0;
        if (first == null || !(length > 0) || !(duration > 0)) return;
        unfrozen = key;
        const start = video.captionStartTime == null || video.captionStartTime === "" ? NaN : Number(video.captionStartTime);
        const auto = Math.abs(start) < 0.001 && (video.isAutoGenerated === true || (video.isAutoGenerated !== false && video.submitterId === "system"));
        const wait = Number(first) / 1000 - start;
        if (!Number.isFinite(start) || auto || wait <= 1.5 || length * 1000 < duration - 3000) return;
        const mine = key in readDone();
        const saved = await readSaved(video.trackUri).catch(() => null);
        if (saved && !mine) return; // 직접 고르거나 맞춘 영상
        if (doneKey(readVideo() || {}) !== key) return;
        record(`멈춤 풀기: ${item?.metadata?.title || ""} / ${video.youtubeVideoId} / 시작 ${start}초인데 첫 가사 ${(Number(first) / 1000).toFixed(1)}초 (${mine ? "AI 결과" : "커뮤니티 값"})`);
        show({ ...video, captionStartTime: Number(first) / 1000 });
        if (mine) {
            const all = readDone();
            delete all[key];
            try { localStorage.setItem(DONE_KEY, JSON.stringify(all)); } catch (e) { /* 무시 */ }
            // 버튼 누르기 전 값으로 돌아가게, 이 버튼이 저장한 기록만 지움
            if (saved && "playerReady" in saved) await removeSaved(video.trackUri).catch(() => {});
            else if (saved) await saveLocal({ ...video, captionStartTime: Number(first) / 1000 }).catch(() => {});
        }
    }
    function getPlayer() {
        const frame = document.querySelector('.lyrics-lyricsContainer-LyricsContainer iframe[src*="youtube"]');
        return frame?.id ? window.YT?.get?.(frame.id) || null : null;
    }

    // ---------- 영상 위치를 정확히 붙여 두기 ----------
    // ivLyrics는 0.5초(불러오기가 느리면 그 이상)까지 어긋나도 그냥 둠. 다시 불러오면 화면이 끊기므로,
    // 소리 없는 배경 영상의 재생 속도를 잠깐 살짝 바꿔서 따라붙게 함
    const FOLLOW_MAX = 3; // 이보다 많이 어긋나면 ivLyrics가 다시 불러오게 둠
    let follow = null; // { key, samples, rate, first, told, jumps, off }
    let baseOffset = { uri: "", ms: 0 };
    window.addEventListener("ivLyrics:offset-changed", (e) => { if (e.detail?.trackUri === baseOffset.uri) baseOffset.ms = Number(e.detail.offset) || 0; });
    // ivLyrics와 같은 계산으로 지금 영상이 있어야 할 위치(초)
    function targetTime(video) {
        if (baseOffset.uri !== video.trackUri) {
            const uri = video.trackUri;
            baseOffset = { uri, ms: 0 };
            Promise.resolve(window.TrackSyncDB?.getOffset?.(uri)).then((v) => { if (baseOffset.uri === uri) baseOffset.ms = Number(v) || 0; }).catch(() => { /* 무시 */ });
        }
        const visual = window.CONFIG?.visual;
        const snap = window.ivLyricsPlaybackPosition?.getPlayerPlaybackSnapshot?.();
        if (!visual || (snap?.uri && snap.uri !== video.trackUri)) return null;
        const position = Number.isFinite(snap?.position) ? snap.position : Number(Spicetify.Player.getProgress());
        const first = window.ivLyrics_firstLyricTime;
        const start = video.captionStartTime == null || video.captionStartTime === "" ? NaN : Number(video.captionStartTime);
        const auto = Math.abs(start) < 0.001 && (video.isAutoGenerated === true || (video.isAutoGenerated !== false && video.submitterId === "system"));
        const gap = Number.isFinite(start) && first != null && !auto ? start - Number(first) / 1000 : 0;
        let time = position / 1000 + gap + (baseOffset.ms + (Number(visual.delay) || 0) + (Number(visual["global-sync-offset"]) || 0)) / 1000;
        if (time < 0) return null;
        for (const s of [...(video.skipSegments || [])].sort((x, y) => x.start - y.start)) {
            const from = Math.max(Math.max(0, start || 0), Number(s.start));
            if (Number(s.end) > from && time + 0.001 >= from) time += Number(s.end) - from;
        }
        const length = Number(video.videoDurationSeconds);
        return length > 0 && time >= length - 1 ? null : time;
    }
    function followTick() {
        const video = readVideo();
        const player = video?.playerReady ? getPlayer() : null;
        const setRate = (rate) => { if (follow && player && follow.rate !== rate) { follow.rate = rate; player.setPlaybackRate?.(rate); } };
        const key = video && doneKey(video);
        if (!player?.getCurrentTime) { follow = null; return; }
        if (follow?.key !== key || follow.player !== player) follow = { key, player, samples: [], rate: 1, jumps: [], at: Date.now() };
        if (follow.off || document.hidden || player.getPlayerState?.() !== 1 || Spicetify.Player.isPlaying?.() === false || window.VideoBackgroundDepend?.isAdPlayback?.(player)) {
            follow.samples = [];
            return setRate(1);
        }
        const target = targetTime(video);
        const now = Number(player.getCurrentTime());
        const drift = now - target;
        if (target == null || !Number.isFinite(drift) || Math.abs(drift) > FOLLOW_MAX) { follow.samples = []; return setRate(1); }
        // 맞춰 놓은 위치가 자꾸 튀면 ivLyrics와 계산이 다른 것이므로 이 영상에서는 손 떼기
        const prev = follow.samples[follow.samples.length - 1];
        if (prev != null && Math.abs(drift - prev) > 0.4) {
            follow.jumps = follow.jumps.filter((t) => Date.now() - t < 30000);
            follow.jumps.push(Date.now());
            follow.samples = [];
            if (follow.jumps.length >= 6) { follow.off = true; record(`영상 위치가 계속 튀어서 속도 보정을 쉼: ${video.youtubeVideoId}`); return setRate(1); }
        }
        follow.samples.push(drift);
        if (follow.samples.length > 4) follow.samples.shift();
        if (follow.samples.length < 3) return;
        const d = median(follow.samples);
        follow.first ??= d;
        const size = Math.abs(d);
        if (size < (follow.rate === 1 ? 0.03 : 0.015)) setRate(1);
        else {
            const step = Math.min(size > 0.6 ? 0.5 : 0.25, Math.max(0.05, Math.round(size * 0.6 * 20) / 20));
            setRate(Math.round((d > 0 ? 1 - step : 1 + step) * 100) / 100);
        }
        if (!follow.told && Date.now() - follow.at > 12000) {
            follow.told = true;
            record(`영상 위치 보정: ${video.youtubeVideoId} 처음 ${follow.first.toFixed(2)}초 → 지금 ${d.toFixed(3)}초`);
        }
    }
    setInterval(() => { try { followTick(); } catch (e) { /* 무시 */ } }, 250);

    // ---------- 눈으로 보면서 입모양 맞추기 ----------
    let tune = null; // { key, step, dir, at }
    async function nudge(dir) { // -1: 입이 빨라요(영상을 늦춤), +1: 입이 늦어요(영상을 앞당김)
        const video = readVideo();
        if (!video || job) return;
        const firstMs = Number(window.ivLyrics_firstLyricTime);
        const raw = video.captionStartTime == null || video.captionStartTime === "" ? NaN : Number(video.captionStartTime);
        const auto = Math.abs(raw) < 0.001 && video.isAutoGenerated !== false;
        if (window.ivLyrics_firstLyricTime == null || !Number.isFinite(firstMs)) return toast("error", "싱크가 있는 가사가 있어야 맞출 수 있어요.");
        const start = Number.isFinite(raw) && !auto ? raw : firstMs / 1000;
        const key = doneKey(video);
        if (tune?.key !== key || Date.now() - tune.at > 90000) tune = { key, step: 0.3, dir };
        else if (tune.dir !== dir) tune = { ...tune, step: Math.max(0.05, tune.step / 2), dir };
        tune.at = Date.now();
        const next = Math.round(Math.max(0, start + dir * tune.step) * 100) / 100;
        const live = { ...video, captionStartTime: next, isAutoGenerated: false };
        window.ivLyricsActiveCommunityVideoInfo = live;
        if (follow) follow.samples = [];
        // 위치 변경 신호 대신 정보 갱신 신호만 보냄: 다시 불러오지 않고 속도 보정으로 부드럽게 따라감
        window.dispatchEvent(new CustomEvent("ivLyrics:communityVideoChanged", { detail: { trackUri: live.trackUri } }));
        await saveLocal(live).catch((e) => console.warn(LOG, e));
    }

    // 영상이 안 움직이면 상태를 로그에 남김
    let still = null;
    function watchStill() {
        const video = readVideo();
        const player = getPlayer();
        if (!video?.playerReady || !player?.getCurrentTime || !Spicetify.Player.isPlaying?.() || document.hidden) { still = null; return; }
        const time = Number(player.getCurrentTime()) || 0;
        const key = doneKey(video);
        if (still?.key !== key || Math.abs(time - still.time) > 0.2) { still = { key, time, at: Date.now(), told: false }; return; }
        if (!still.told && Date.now() - still.at > 6000) {
            still.told = true;
            record(`영상 멈춤: ${video.youtubeVideoId} / 상태 ${player.getPlayerState?.()} / 영상 ${time.toFixed(1)}초 (전체 ${Math.round(video.videoDurationSeconds || 0)}초) / 노래 ${(Spicetify.Player.getProgress() / 1000).toFixed(1)}초 / 시작 ${video.captionStartTime} / 첫 가사 ${window.ivLyrics_firstLyricTime}`);
        }
    }
    setInterval(() => { unfreeze().catch((e) => console.warn(LOG, e)); try { watchStill(); } catch (e) { /* 무시 */ } }, 1000);

    async function run({ auto = false } = {}) {
        if (job) { if (!auto) job.controller.abort(); return; }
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
            const { shift, skips, matched, broken } = await findShift(track, video, controller.signal);
            const firstMs = window.ivLyrics_firstLyricTime;
            const first = firstMs != null && Number.isFinite(Number(firstMs)) ? Number(firstMs) : track.lines[0].t;
            const limit = Math.min(3600, Number(video.videoDurationSeconds) || 3600);
            const start = Math.round(Math.max(0, Math.min(limit, (first + shift) / 1000)) * 100) / 100;
            await apply(video, start, skips);
            tune = null;
            markDone(video, start);
            markTried(doneKey(video));
            record(`${auto ? "자동으로 " : ""}맞춤: ${track.title} / 첫 가사 = 영상 ${start}초 / 토큰 입력 ${mine.tokensIn || 0} 출력 ${mine.tokensOut || 0}`);
            if (auto) return toast("success", "이 곡의 영상 싱크를 자동으로 맞췄어요.");
            const at = `${Math.floor(start / 60)}:${(start % 60).toFixed(1).padStart(4, "0")}`;
            toast("success", `영상 싱크를 맞췄어요. (첫 가사 = 영상 ${at}, ${matched}줄 확인)${skips.length ? " 중간에 끼어든 부분은 건너뛰게 했어요." : ""}${broken ? " 중간에 편집이 다른 영상이라 뒷부분은 어긋날 수 있어요." : ""}`);
        } catch (e) {
            if (mine.skipped) { /* 곡이 바뀌어서 조용히 멈춤. 다음에 들을 때 다시 함 */ }
            else if (auto) {
                record(`자동 맞춤 실패: ${track.title} / ${mine.timedOut ? "시간 초과" : controller.signal.aborted ? "취소함" : e?.message || e}`);
                later.add(doneKey(video));
                if (e instanceof Busy) pauseUntil = Date.now() + 10 * 60000;
                else if ((e instanceof Fail || controller.signal.aborted) && !mine.timedOut) markTried(doneKey(video));
            } else if (controller.signal.aborted) toast(mine.timedOut ? "error" : "success", mine.timedOut ? "너무 오래 걸려서 멈췄어요." : "영상 싱크 조절을 취소했어요.");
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

    // ---------- 처음 듣는 곡은 자동으로 한 번 ----------
    const later = new Set(); // 이번 실행 동안은 다시 안 함
    let pauseUntil = 0;
    let heard = { key: "", seconds: 0 };
    const readList = (k) => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
    // "뮤비만" 확장이 앨범커버로 바꿀 영상이면 맞출 필요가 없음. 아직 판단 중이면 null
    function worthIt(video) {
        const off = readList("jihoon-ext:off");
        if (!window.__ivlMvOnlyLoaded || localStorage.getItem("ivl-mv-only:enabled") === "0" || (Array.isArray(off) && off.includes("ivLyricsMvOnly.js"))) return true;
        const kind = readList("ivl-mv-only:kinds")[video.youtubeVideoId];
        if (!kind) return heard.seconds > 25 ? true : null;
        return kind === "mv" || Object.keys(readList("ivl-mv-only:keep")).some((k) => k.includes(video.youtubeVideoId));
    }
    async function autoTick() {
        const video = readVideo();
        if (!video || job || Date.now() < pauseUntil) return;
        const key = doneKey(video);
        if (heard.key !== key) heard = { key, seconds: 0 };
        if (later.has(key) || video.playerReady !== true || !getPlayer() || Spicetify.Player.isPlaying?.() === false) return;
        heard.seconds++;
        if (heard.seconds < 8) return; // 넘기면서 듣는 곡은 건너뜀
        if (key in readDone() || key in readTried()) { later.add(key); return; }
        const worth = worthIt(video);
        if (worth === false) later.add(key);
        if (!worth || !geminiConfig().keys.length) return;
        const track = readTrack();
        if (!track || track.lines.length < 4) return;
        // 가사 싱크를 먼저 맞추고 나서
        if (window.__ivlAiLyricSync?.settled && !window.__ivlAiLyricSync.settled(track.uri) && heard.seconds < 60) return;
        const saved = await readSaved(track.uri).catch(() => null);
        if (saved) { later.add(key); return; } // 직접 고르거나 맞춘 영상
        const now = readVideo();
        if (!job && now && doneKey(now) === key) await run({ auto: true });
    }
    setInterval(() => { autoTick().catch((e) => console.warn(LOG, e)); }, 1000);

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
.ivl-lip{order:4;flex:0 0 auto;display:inline-flex;align-items:center;margin-left:6px;border-radius:999px;background:rgba(var(--spice-rgb-text),.07)}
.ivl-lip button{height:28px;padding:0 10px;border:0;border-radius:999px;font:inherit;font-size:11px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer;color:rgba(var(--spice-rgb-text),.8);background:transparent}
.ivl-lip button:hover{color:var(--spice-text,#fff);background:rgba(var(--spice-rgb-text),.12)}
.ivl-lip button:focus-visible{outline:2px solid var(--spice-text,#fff);outline-offset:-2px}
.lyrics-track-sync-pill:not(.is-video-mode) :is(.ivl-ai-video-btn,.ivl-lip){display:none}
.lyrics-track-sync-pill .lyrics-track-sync-share{order:6;width:auto;gap:5px;padding:0 10px;font:inherit;font-size:11px;font-weight:700;white-space:nowrap}
.lyrics-track-sync-pill .lyrics-track-sync-share::after{content:"모두에게 공유"}
.lyrics-track-sync-pill .lyrics-track-sync-share[data-ivl-confirm]{color:#ffd479}
.lyrics-track-sync-pill .lyrics-track-sync-share[data-ivl-confirm]::after{content:"한 번 더 누르면 공유"}
@container ivl-quick-sync (max-width:830px){.lyrics-track-sync-pill{flex-wrap:wrap;height:auto;row-gap:3px;--iv-track-sync-pill-radius:18px}}
@container ivl-quick-sync (max-width:480px){.lyrics-track-sync-pill:has(.lyrics-track-sync-mode) .ivl-ai-sync-btn,.lyrics-track-sync-pill:has(.lyrics-track-sync-mode) .ivl-lip{grid-column:1/-1;justify-self:stretch;justify-content:center;margin:0}}`;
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
                const lip = document.createElement("div");
                lip.className = "ivl-lip";
                lip.setAttribute("role", "group");
                lip.setAttribute("aria-label", "입모양 맞추기");
                for (const [dir, text, title] of [[-1, "입이 빨라요", "입이 노래보다 먼저 움직이면 누르세요. 누를수록 폭이 줄어들어요"], [1, "입이 늦어요", "입이 노래보다 늦게 움직이면 누르세요. 누를수록 폭이 줄어들어요"]]) {
                    const b = document.createElement("button");
                    b.type = "button";
                    b.textContent = text;
                    b.title = title;
                    b.addEventListener("click", (e) => { e.stopPropagation(); b.blur(); nudge(dir); });
                    lip.appendChild(b);
                }
                pill.appendChild(lip);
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

    window.__ivlAiVideoSync = { run, autoTick, nudge, targetTime, splitParts, blend, getFollow: () => follow, findShift, readTrack, readVideo };
})();
