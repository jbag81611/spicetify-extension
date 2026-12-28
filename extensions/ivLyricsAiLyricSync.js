// NAME: ivLyrics AI Lyric Sync
// AUTHOR: 지훈
// DESCRIPTION: ivLyrics 하단 싱크 바에 "AI로 조절하기" 버튼을 추가해 현재 곡의 가사 싱크를 자동으로 맞춤
// VERSION: 1.2.0
//
// 원리
//  1. 지금 보이는 가사의 시작 시각을 Spotify 공식 가사, LRCLIB에 올라온 같은 길이의 가사들과 줄 단위로 비교합니다.
//     여러 가사가 같은 차이를 가리키면 그 값을 씁니다.
//  2. 비교할 가사가 없거나 서로 말이 다르면, 곡과 길이가 같은 유튜브 영상이 떠 있을 때
//     Gemini에게 직접 듣게 해서 맞춥니다. (ivLyrics에 등록된 Gemini 키를 그대로 사용)
//  - AI로 맞춘 적 없는 곡은 처음 한 번만 자동으로 맞춥니다. 확실할 때만 바꾸고, 그 뒤로는 버튼을 눌렀을 때만 동작합니다.
//    (직접 싱크를 바꿔 둔 곡과 로컬 파일은 자동으로 하지 않음)
//  - 결과는 ivLyrics의 "곡별 싱크"에만 저장됩니다. (전체 싱크는 안 건드림)

(function ivLyricsAiLyricSync() {
    // "확장 관리" 창에서 껐으면 실행하지 않음
    try { if ((JSON.parse(localStorage.getItem("jihoon-ext:off")) || []).includes("ivLyricsAiLyricSync.js")) return; } catch (e) { /* 켜진 것으로 봄 */ }
    if (!window.Spicetify?.Player || !window.Spicetify?.CosmosAsync || !document.body) {
        setTimeout(ivLyricsAiLyricSync, 300);
        return;
    }
    if (window.__ivlAiLyricSyncLoaded) return;
    window.__ivlAiLyricSyncLoaded = true;

    const LOG = "[AI 가사 싱크]";
    const DONE_KEY = "ivl-ai-lyric-sync:done";
    const TRIED_KEY = "ivl-ai-lyric-sync:tried";
    const MAX_SHIFT = 6000; // 이보다 많이 어긋난 건 다른 버전 가사로 보고 무시
    let job = null; // { uri, controller }

    // ---------- 공통 ----------
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const readDone = () => { try { return JSON.parse(localStorage.getItem(DONE_KEY)) || {}; } catch (e) { return {}; } };
    function markDone(uri, offset) {
        const all = readDone();
        delete all[uri];
        all[uri] = offset;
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
    function record(msg) {
        console.log(LOG, msg);
        fetch("http://127.0.0.1:8765/log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg: `${LOG} ${msg}` }) }).catch(() => { /* 보조 프로그램이 없으면 무시 */ });
    }

    // ---------- 현재 곡과 가사 ----------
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
    function readTrack() {
        const item = Spicetify.Player.data?.item;
        const state = window.lyricContainer?.state;
        if (!item?.uri || state?.uri !== item.uri) return null;
        const lines = [state.synced, state.karaoke, state.currentLyrics].map(toLines).find((l) => l.length >= 4) || [];
        const meta = item.metadata || {};
        return {
            uri: item.uri,
            id: /^spotify:track:([A-Za-z0-9]+)$/.exec(item.uri)?.[1] || null,
            title: meta.title || item.name || "",
            artist: item.artists?.[0]?.name || meta.artist_name || "",
            duration: Number(item.duration?.milliseconds) || Number(meta.duration) || Spicetify.Player.getDuration?.() || 0,
            provider: String(state.provider || ""),
            lines,
        };
    }

    // ---------- 비교할 가사 가져오기 ----------
    async function fetchSpotifyLines(id) {
        const url = `https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}?format=json&vocalRemoval=false&market=from_token`;
        const res = await Promise.race([Spicetify.CosmosAsync.get(url), sleep(7000)]);
        const ly = res?.lyrics;
        if (!ly || !/SYNCED/.test(ly.syncType || "") || ly.syncType === "UNSYNCED") return [];
        return toLines((ly.lines || []).map((l) => ({ startTime: l.startTimeMs, text: l.words })));
    }
    function parseLrc(lrc) {
        const shift = Number(/^\[offset:\s*([+-]?\d+)\s*\]/im.exec(lrc)?.[1]) || 0;
        const out = [];
        for (const row of String(lrc).split(/\r?\n/)) {
            const tags = [...row.matchAll(/\[(\d+):(\d+(?:[.:]\d+)?)\]/g)];
            const text = row.replace(/\[[^\]]*\]/g, "").replace(/<\d+:\d+(?:\.\d+)?>/g, "").trim();
            if (!text) continue;
            for (const m of tags) out.push({ startTime: Number(m[1]) * 60000 + Number(m[2].replace(":", ".")) * 1000 - shift, text });
        }
        return toLines(out.sort((a, b) => a.startTime - b.startTime));
    }
    const cleanTitle = (s) => String(s).replace(/\s+[-–—]\s+.*(remaster|version|ver\.|edit|mix|from|live|feat).*$/i, "")
        .replace(/[([（【].*?(feat|with|remaster|ver|from|prod).*?[)\]）】]/gi, "").trim() || String(s);
    async function fetchLrclib(track, signal) {
        const base = "https://lrclib.net/api/search?";
        const title = cleanTitle(track.title);
        const queries = [
            new URLSearchParams({ track_name: title, artist_name: track.artist }),
            new URLSearchParams({ q: `${title} ${track.artist}` }),
        ];
        const found = new Map();
        for (const q of queries) {
            try {
                const res = await fetch(base + q, { signal });
                if (!res.ok) continue;
                for (const r of await res.json()) {
                    if (r?.syncedLyrics && Math.abs(Number(r.duration) * 1000 - track.duration) <= 2500) found.set(r.id, r.syncedLyrics);
                }
            } catch (e) {
                if (signal.aborted) throw e;
            }
            if (found.size >= 3) break;
        }
        // 서로 베낀 가사(시각이 똑같은 것)는 한 표로만 셈
        const unique = new Map();
        for (const lrc of found.values()) {
            const lines = parseLrc(lrc);
            if (lines.length >= 4) unique.set(lines.slice(1, 9).map((l) => Math.round(l.t / 20)).join(), lines);
        }
        return [...unique.values()].slice(0, 12);
    }

    // ---------- 두 가사의 시간 차이 ----------
    const norm = (s) => String(s).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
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
    // 지금 가사가 기준 가사보다 얼마나 늦은지(ms). 못 믿겠으면 null
    function compare(cur, ref) {
        const byText = new Map();
        ref.forEach((r) => { const k = norm(r.text); if (k) (byText.get(k) || byText.set(k, []).get(k)).push(r.t); });
        const diffs = [];
        for (const c of cur) {
            for (const t of byText.get(norm(c.text)) || []) {
                if (Math.abs(c.t - t) <= MAX_SHIFT) diffs.push({ v: c.t - t, w: 1 });
            }
        }
        let best = diffs.length ? densest(diffs, 400) : null;
        if (best && best.items.length >= 4 && best.items.length >= Math.min(cur.length, ref.length) * 0.35) {
            return { v: median(best.items.map((x) => x.v)), exact: true };
        }
        // 글자가 다르면(로마자 가사 등) 줄 간격 모양으로 맞춤
        const pairs = [];
        for (const c of cur) for (const r of ref) if (Math.abs(c.t - r.t) <= 3000) pairs.push({ v: c.t - r.t, w: 1 });
        best = pairs.length ? densest(pairs, 500) : null;
        if (best && best.items.length >= 8 && best.items.length >= Math.min(cur.length, ref.length) * 0.5) {
            return { v: median(best.items.map((x) => x.v)), exact: false };
        }
        return null;
    }

    // 지금 쓰는 가사와 똑같은 사본인지 (사본은 비교 근거가 못 됨)
    function isCopy(cur, ref) {
        const times = ref.map((r) => r.t);
        return cur.filter((c) => times.some((t) => Math.abs(t - c.t) <= 15)).length >= cur.length * 0.95;
    }

    // ---------- Gemini로 직접 듣기 ----------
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
        if (/api key/i.test(last)) throw new Busy("ivLyrics에 넣은 Gemini API 키가 맞지 않아요.");
        if (/^5/.test(last)) throw new Busy("Gemini 서버가 바빠요. 잠시 뒤에 다시 눌러 주세요.");
        if (/^429/.test(last)) throw new Busy("Gemini 사용량을 다 썼어요. 잠시 뒤에 다시 눌러 주세요.");
        throw new Fail("Gemini가 이 영상을 듣지 못했어요.");
    }
    function parseTime(v) {
        const p = String(v ?? "").trim().split(":").map(Number);
        if (!p.length || p.some((n) => !Number.isFinite(n)) || p.length < 2) return NaN;
        return p.reduce((a, n) => a * 60 + n, 0) * 1000;
    }
    async function listen(track, signal) {
        const video = window.ivLyricsActiveCommunityVideoInfo;
        if (video?.trackUri !== track.uri || !video.youtubeVideoId) return null;
        // 길이가 같은 영상만 노래와 같은 음원으로 보고 기준으로 씀
        const length = Number(video.videoDurationSeconds) || Number(window.YT?.get?.(document.querySelector('.lyrics-lyricsContainer-LyricsContainer iframe[src*="youtube"]')?.id)?.getDuration?.()) || 0;
        if (!(Math.abs(length * 1000 - track.duration) <= 1500)) return null;
        if (!geminiConfig().keys.length) return null;
        const lines = track.lines.slice(0, 80);
        const prompt = `Listen to the vocals in this video. The song is "${track.title}" by ${track.artist}.
Below are its lyric lines in singing order. For each line you clearly hear, give the exact moment its first syllable is sung, measured on this video's own timeline.
Listen to the audio only; ignore on-screen text. Skip lines you are not sure about.
Return JSON only: {"lines":[{"i":0,"t":"MM:SS.s"}]}

${lines.map((l, i) => `${i}\t${l.text}`).join("\n")}`;
        const out = await askGemini(video.youtubeVideoId, prompt, signal);
        const diffs = (out?.lines || [])
            .map((r) => ({ v: lines[r?.i]?.t - parseTime(r?.t), w: 1 }))
            .filter((d) => Number.isFinite(d.v) && Math.abs(d.v) <= MAX_SHIFT * 2);
        const best = diffs.length ? densest(diffs, 1400) : null;
        if (!best || best.items.length < 4 || best.items.length < diffs.length * 0.4) return null;
        return median(best.items.map((x) => x.v));
    }

    // ---------- 조절 ----------
    async function findOffset(track, signal) {
        const [official, community] = await Promise.all([
            track.id && !/^spotify/i.test(track.provider) ? fetchSpotifyLines(track.id).catch(() => []) : [],
            fetchLrclib(track, signal),
        ]);
        const votes = [];
        if (official.length >= 4) votes.push({ ref: official, w: 2, from: "Spotify" });
        community.forEach((ref) => votes.push({ ref, w: 1, from: "LRCLIB" }));
        const results = votes.filter((v) => v.from === "Spotify" || !isCopy(track.lines, v.ref)).map((v) => {
            const d = compare(track.lines, v.ref);
            return d && { v: d.v, exact: d.exact, w: d.exact ? v.w : v.w / 2, from: v.from };
        }).filter(Boolean);
        // 지금 가사가 Spotify 공식이면 "그대로"에도 한 표
        if (/^spotify/i.test(track.provider)) results.push({ v: 0, w: 1.5, exact: true, from: "현재" });
        console.log(LOG, "비교 결과", results.map((r) => `${r.from} ${Math.round(r.v)}ms`).join(", ") || "없음");
        const best = results.length ? densest(results, 220) : null;
        const total = results.reduce((a, r) => a + r.w, 0);
        const agreed = best && best.weight >= 2 && best.weight >= total * 0.4;
        if (agreed) return { offset: median(best.items.flatMap((x) => (x.w >= 1.5 ? [x.v, x.v] : [x.v]))), how: best.items.some((x) => x.from === "Spotify") ? "Spotify 공식 가사와 비교" : `가사 ${best.items.length}개와 비교` };

        const heard = await listen(track, signal);
        if (heard != null) {
            // 귀로 들은 값은 0.5초쯤 흔들리므로, 근처에 비교 결과가 있으면 그쪽이 더 정확함
            const near = results.filter((r) => r.exact && Math.abs(r.v - heard) <= 700).sort((a, b) => Math.abs(a.v - heard) - Math.abs(b.v - heard))[0];
            return { offset: near ? near.v : heard, unsure: !near && Math.abs(heard) < 700, how: near ? "Gemini가 듣고 확인" : "Gemini가 직접 들음 (0.5초쯤 오차 가능)" };
        }
        if (best) return { offset: median(best.items.map((x) => x.v)), unsure: true, how: "비교할 가사가 적어 정확하지 않을 수 있음" };
        throw new Fail("비교할 가사를 찾지 못해서 그대로 뒀어요.");
    }
    async function run({ auto = false } = {}) {
        if (job) { if (!auto) job.controller.abort(); return; }
        const track = readTrack();
        if (!track) return toast("error", "가사가 다 뜬 뒤에 눌러 주세요.");
        if (track.lines.length < 4) return toast("error", "싱크가 있는 가사가 아니라서 조절할 수 없어요.");
        const store = window.TrackSyncDB;
        if (!store?.queueOffset) return toast("error", "ivLyrics의 곡별 싱크를 찾지 못했어요.");
        const controller = new AbortController();
        job = { uri: track.uri, controller };
        const timer = setTimeout(() => { job.timedOut = true; controller.abort(); }, 180000);
        const mine = job;
        refresh();
        try {
            const { offset, how, unsure } = await findOffset(track, controller.signal);
            if (controller.signal.aborted) throw new Error("aborted");
            if (auto && unsure) throw new Fail(`확실하지 않아서 그대로 둠 (${Math.round(offset)}ms, ${how})`);
            const value = Math.round(offset / 10) * 10 || 0;
            const before = Number(await store.getOffset?.(track.uri)) || 0;
            store.queueOffset(track.uri, value);
            markDone(track.uri, value);
            markTried(track.uri);
            record(`${auto ? "자동으로 " : ""}맞춤: ${track.title} / ${before} → ${value}ms (${how})`);
            if (auto && Math.abs(before - value) < 20) return;
            if (Math.abs(before - value) < 20) return toast("success", `이미 잘 맞는 싱크예요. (${how})`);
            toast("success", `가사 싱크를 ${auto ? "자동으로 " : ""}${value > 0 ? "+" : ""}${value}ms로 맞췄어요. (${how})`);
        } catch (e) {
            if (mine.skipped) { /* 곡이 바뀌어서 조용히 멈춤. 다음에 들을 때 다시 함 */ }
            else if (auto) {
                record(`자동 맞춤 안 함: ${track.title} / ${mine.timedOut ? "시간 초과" : controller.signal.aborted ? "취소함" : e?.message || e}`);
                later.add(track.uri);
                if (e instanceof Busy) pauseUntil = Date.now() + 10 * 60000;
                else if ((e instanceof Fail || controller.signal.aborted) && !mine.timedOut) markTried(track.uri);
            } else if (controller.signal.aborted) toast(mine.timedOut ? "error" : "success", mine.timedOut ? "너무 오래 걸려서 멈췄어요." : "가사 싱크 조절을 취소했어요.");
            else {
                console.warn(LOG, e);
                toast("error", e instanceof Fail ? e.message : "가사 싱크를 맞추지 못했어요.");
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
    let heard = { uri: "", seconds: 0 };
    const finished = (uri) => later.has(uri) || uri in readDone() || uri in readTried() || !uri.startsWith("spotify:track:");
    async function autoTick() {
        const uri = Spicetify.Player.data?.item?.uri || "";
        if (heard.uri !== uri) heard = { uri, seconds: 0 };
        if (!uri || job || Date.now() < pauseUntil || later.has(uri) || Spicetify.Player.isPlaying?.() === false) return;
        const track = readTrack();
        if (!track || track.lines.length < 4 || !window.TrackSyncDB?.queueOffset) return;
        heard.seconds++;
        if (heard.seconds < 6) return; // 넘기면서 듣는 곡은 건너뜀
        if (finished(uri)) { later.add(uri); return; }
        if (Number(await window.TrackSyncDB.getOffset?.(uri))) { later.add(uri); return; } // 직접 맞춰 둔 곡
        if (!job && Spicetify.Player.data?.item?.uri === uri) await run({ auto: true });
    }
    setInterval(() => { autoTick().catch((e) => console.warn(LOG, e)); }, 1000);
    // 영상 싱크가 차례를 기다릴 때 씀
    const settled = (uri) => !job && (finished(uri) || Date.now() < pauseUntil);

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
.lyrics-track-sync-pill.is-video-mode .ivl-ai-lyric-btn{display:none}
@container ivl-quick-sync (max-width:660px){.lyrics-track-sync-pill{flex-wrap:wrap;height:auto;row-gap:3px;--iv-track-sync-pill-radius:18px}}
@container ivl-quick-sync (max-width:480px){.lyrics-track-sync-pill:has(.lyrics-track-sync-mode) .ivl-ai-sync-btn{grid-column:1/-1;justify-self:stretch;justify-content:center;margin:0}}`;
    document.head.appendChild(style);
    const SPARK = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11 3l1.9 5.6a3 3 0 0 0 1.9 1.9L20.4 12.4l-5.6 1.9a3 3 0 0 0-1.9 1.9L11 21.8l-1.9-5.6a3 3 0 0 0-1.9-1.9L1.6 12.4l5.6-1.9a3 3 0 0 0 1.9-1.9z"/><path d="M19 2l.8 2.2L22 5l-2.2.8L19 8l-.8-2.2L16 5l2.2-.8z"/></svg>';
    const SPIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9"/></svg>';
    function paint(btn) {
        const uri = Spicetify.Player.data?.item?.uri;
        const busy = !!job;
        const done = !busy && uri && uri in readDone();
        const mode = busy ? "busy" : done ? "done" : "idle";
        if (btn.dataset.mode === mode) return;
        btn.dataset.mode = mode;
        btn.dataset.busy = String(busy);
        btn.innerHTML = `${busy ? SPIN : SPARK}<span>${busy ? "맞추는 중… (취소)" : done ? "AI로 재조정" : "AI로 조절하기"}</span>`;
        btn.title = busy ? "누르면 취소" : "이 곡의 가사 싱크만 자동으로 맞춤";
    }
    function refresh() {
        for (const pill of document.querySelectorAll(".lyrics-track-sync-pill:not([data-video-sync])")) {
            let btn = pill.querySelector(":scope > .ivl-ai-lyric-btn");
            if (!btn) {
                btn = document.createElement("button");
                btn.type = "button";
                btn.className = "ivl-ai-sync-btn ivl-ai-lyric-btn";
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

    window.__ivlAiLyricSync = { run, autoTick, settled, compare, parseLrc, densest, findOffset, readTrack };
})();
