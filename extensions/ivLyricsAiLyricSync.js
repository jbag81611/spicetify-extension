// NAME: ivLyrics AI Lyric Sync
// AUTHOR: 지훈
// DESCRIPTION: ivLyrics 하단 싱크 바에 "AI로 조절하기" 버튼을 추가해 현재 곡의 가사 싱크를 자동으로 맞춤
// VERSION: 1.3.1
//
// 원리
//  1. 실제 노래를 듣습니다. Spotify가 곡마다 공개하는 30초 미리듣기(같은 음원)를 받아서
//     - Spotify의 곡 분석 자료(소리 크기·음 높이 흐름)와 맞춰 보고 그 30초가 곡의 몇 초 지점인지 찾고
//     - Gemini에게 들려줘서 어느 가사가 몇 초에 시작하는지 받습니다.
//     둘을 합치면 가사가 실제 노래보다 얼마나 빠르거나 늦은지 나옵니다.
//  2. Spotify 공식 가사, LRCLIB에 올라온 같은 길이의 가사들과도 줄 단위로 비교합니다. 이 가사들도 틀릴 수 있어서
//     귀로 들은 값에 맞는 것만 쓰고(0.1초 단위까지 정확함), 맞는 게 없으면 들은 값을 그대로 씁니다.
//  3. 미리듣기를 못 쓰는 곡은 비교한 가사들이 서로 맞는지로 정하고, 그것도 안 되면 길이가 같은 유튜브 영상을 듣습니다.
//  - AI로 맞춘 적 없는 곡은 처음 한 번만 자동으로 맞춥니다. 확실할 때만 바꾸고, 그 뒤로는 버튼을 눌렀을 때만 동작합니다.
//    예전에 비교만으로 맞춘 곡도 노래를 들어 보고 한 번 더 확인합니다.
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
    const TRIED_KEY = "ivl-ai-lyric-sync:tried3"; // 노래를 듣는 방식으로 확인한 곡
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
    async function askGemini(media, prompt, signal) {
        const { keys, model, base } = geminiConfig();
        let last = "";
        for (const key of keys) {
            const res = await fetch(`${base}/models/${model}:generateContent`, {
                method: "POST",
                signal,
                headers: { "Content-Type": "application/json", "x-goog-api-key": key },
                body: JSON.stringify({
                    contents: [{ role: "user", parts: [media, { text: prompt }] }],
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
        throw new Fail("Gemini가 노래를 듣지 못했어요.");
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
        const out = await askGemini({ file_data: { file_uri: `https://www.youtube.com/watch?v=${video.youtubeVideoId}` } }, prompt, signal);
        const diffs = (out?.lines || [])
            .map((r) => ({ v: lines[r?.i]?.t - parseTime(r?.t), w: 1 }))
            .filter((d) => Number.isFinite(d.v) && Math.abs(d.v) <= MAX_SHIFT * 2);
        const best = diffs.length ? densest(diffs, 1400) : null;
        if (!best || best.items.length < 4 || best.items.length < diffs.length * 0.4) return null;
        return median(best.items.map((x) => x.v));
    }

    // ---------- 미리듣기로 실제 노래 듣기 ----------
    const RATE = 22050, HOP = 0.02;
    function trackGid(id) {
        let n = 0n;
        for (const c of id) n = n * 62n + BigInt("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ".indexOf(c));
        return n.toString(16).padStart(32, "0");
    }
    async function previewUrl(id) {
        const url = `https://spclient.wg.spotify.com/metadata/4/track/${trackGid(id)}?market=from_token`;
        const pick = (m) => { const f = (m?.preview || []).concat(...(m?.alternative || []).map((v) => v.preview || []))[0]; return f?.file_id || f?.fileId || ""; };
        let file = "", why = "";
        try { file = pick(await Promise.race([Spicetify.CosmosAsync.get(url, null, { Accept: "application/json" }), sleep(7000)])); } catch (e) { why = e?.message || String(e); }
        if (!file) {
            const P = Spicetify.Platform, token = P?.AuthorizationAPI?.getState?.()?.token?.accessToken || P?.Session?.accessToken;
            const res = await fetch(url, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } });
            if (!res.ok) throw new Error(`곡 정보 ${res.status} ${why}`);
            const raw = new Uint8Array(await res.arrayBuffer());
            if (raw[0] === 123) file = pick(JSON.parse(new TextDecoder().decode(raw)));
            else file = previewIn(raw);
        }
        if (!/^[0-9a-f]{40}$/i.test(file)) throw new Error("이 곡은 미리듣기가 없음");
        return `https://p.scdn.co/mp3-preview/${file}`;
    }
    // 곡 정보가 JSON이 아니라 protobuf로 올 때: 15번 칸(미리듣기) 안의 1번 칸이 파일 ID. 13번 칸은 같은 곡의 다른 등록본
    function fields(b) {
        const out = [];
        let i = 0;
        const num = () => { let v = 0, k = 1, c; do { c = b[i++]; v += (c & 127) * k; k *= 128; } while (c & 128 && i < b.length); return v; };
        while (i < b.length) {
            const tag = num(), type = tag % 8, no = Math.floor(tag / 8);
            if (type === 0) num(); else if (type === 1) i += 8; else if (type === 5) i += 4;
            else if (type === 2) { const n = num(); out.push([no, b.subarray(i, i + n)]); i += n; }
            else break;
        }
        return out;
    }
    function previewIn(b) {
        const all = fields(b);
        for (const [no, v] of all) if (no === 15) { const id = fields(v).find(([n, x]) => n === 1 && x.length === 20); if (id) return [...id[1]].map((x) => x.toString(16).padStart(2, "0")).join(""); }
        for (const [no, v] of all) if (no === 13) { const id = previewIn(v); if (id) return id; }
        return "";
    }
    // 앞뒤 1초 평균을 빼서 음량 차이를 없애고 오르내림만 남김
    function flatten(env) {
        const w = Math.round(1 / HOP), sum = new Float64Array(env.length + 1), out = new Float32Array(env.length);
        for (let i = 0; i < env.length; i++) sum[i + 1] = sum[i] + env[i];
        for (let i = 0; i < env.length; i++) { const a = Math.max(0, i - w), b = Math.min(env.length, i + w + 1); out[i] = env[i] - (sum[b] - sum[a]) / (b - a); }
        return out;
    }
    function clipShape(x) {
        const step = Math.round(RATE * HOP), env = new Float32Array(Math.floor(x.length / step));
        for (let i = 0; i < env.length; i++) { let e = 0; for (let j = i * step; j < (i + 1) * step; j++) e += x[j] * x[j]; env[i] = Math.max(-45, 10 * Math.log10(e / step + 1e-9)); }
        // 0.1초마다 12음의 세기
        const N = 4096, notes = [];
        const re = new Float64Array(N), im = new Float64Array(N);
        for (let at = 0; at + N <= x.length; at += RATE / 10) {
            for (let i = 0; i < N; i++) { re[i] = x[Math.floor(at) + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); im[i] = 0; }
            fft(re, im);
            const c = new Float32Array(12);
            for (let k = Math.ceil(80 * N / RATE); k < 2000 * N / RATE; k++) c[((Math.round(12 * Math.log2(k * RATE / N / 440)) + 9) % 12 + 12) % 12] += Math.hypot(re[k], im[k]);
            notes.push(center(c));
        }
        return { env: flatten(env), notes, lead: N / 2 / RATE }; // lead: 창의 가운데까지의 시간
    }
    function fft(re, im) {
        const n = re.length;
        for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
        for (let len = 2; len <= n; len <<= 1) {
            const a = -2 * Math.PI / len, half = len >> 1;
            for (let k = 0; k < half; k++) {
                const c = Math.cos(a * k), d = Math.sin(a * k);
                for (let i = k; i < n; i += len) { const j = i + half, r2 = re[j] * c - im[j] * d, i2 = re[j] * d + im[j] * c; re[j] = re[i] - r2; im[j] = im[i] - i2; re[i] += r2; im[i] += i2; }
            }
        }
    }
    function center(c) { // 평균 0, 크기 1
        const m = c.reduce((a, b) => a + b, 0) / 12, out = Float32Array.from(c, (v) => v - m), len = Math.hypot(...out) || 1;
        return out.map((v) => v / len);
    }
    function songShape(segments, seconds) {
        const env = new Float32Array(Math.floor(seconds / HOP)).fill(-45), notes = [];
        let k = 0;
        for (let i = 0; i < env.length; i++) {
            const t = i * HOP + HOP / 2;
            while (k + 1 < segments.length && segments[k + 1].start <= t) k++;
            const g = segments[k], next = segments[k + 1], up = Math.max(0.005, g.loudness_max_time), into = t - g.start;
            const end = next ? next.loudness_start : g.loudness_end ?? g.loudness_start;
            env[i] = Math.max(-45, into < up ? g.loudness_start + (g.loudness_max - g.loudness_start) * into / up : g.loudness_max + (end - g.loudness_max) * Math.min(1, (into - up) / Math.max(0.01, g.duration - up)));
        }
        k = 0;
        for (let t = 0; t < seconds; t += 0.1) { while (k + 1 < segments.length && segments[k + 1].start <= t) k++; notes.push(center(segments[k].pitches || new Array(12).fill(0))); }
        return { env: flatten(env), notes };
    }
    // 30초가 곡의 어디인지. { at: 초, score, margin }
    function locate(clip, song) {
        const n = clip.env.length, last = song.env.length - n;
        const loudAt = (from) => {
            let xy = 0, xx = 0, yy = 0;
            for (let i = 0; i < n; i++) { const a = clip.env[i], b = song.env[from + i]; xy += a * b; xx += a * a; yy += b * b; }
            return xy / (Math.sqrt(xx * yy) || 1);
        };
        const noteAt = (from) => { // from: 초
            let sum = 0, count = 0;
            for (let i = 0; i < clip.notes.length; i++) {
                const row = song.notes[Math.round((from + clip.lead) * 10) + i];
                if (!row) break;
                for (let j = 0; j < 12; j++) sum += clip.notes[i][j] * row[j];
                count++;
            }
            return count ? sum / count : 0;
        };
        const list = [];
        for (let i = 0; i <= Math.max(0, last); i++) { const l = loudAt(i); list.push({ i, l, v: l }); }
        list.forEach((q) => { if (q.l > 0.05) q.v += noteAt(q.i * HOP); });
        const best = list.reduce((a, q) => (q.v > a.v ? q : a), list[0]);
        const rival = list.reduce((a, q) => (Math.abs(q.i - best.i) > 1 / HOP && q.v > a ? q.v : a), -2);
        // 소리 크기만으로 한 칸(0.02초)보다 잘게 다듬음
        let top = best.i;
        for (let i = Math.max(1, best.i - 8); i <= Math.min(list.length - 2, best.i + 8); i++) if (list[i].l > list[top].l) top = i;
        const [p, q, z] = [list[top - 1]?.l, list[top].l, list[top + 1]?.l], bend = p - 2 * q + z;
        return { at: (top + (bend < 0 ? (p - z) / 2 / bend : 0)) * HOP, loud: list[top].l, score: best.v, margin: best.v - rival };
    }
    const base64 = (bytes) => { let t = ""; for (let i = 0; i < bytes.length; i += 32768) t += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(t); };
    async function hearClip(track, signal) {
        if (!track.id || !geminiConfig().keys.length) return null;
        const [mp3, data] = await Promise.all([
            previewUrl(track.id).then((u) => fetch(u, { signal })).then((res) => { if (!res.ok) throw new Error(`미리듣기 ${res.status}`); return res.arrayBuffer(); }),
            Promise.race([Spicetify.getAudioData(track.uri), sleep(12000)]),
        ]);
        const segments = data?.segments;
        if (!(segments?.length > 20)) throw new Error("Spotify 곡 분석 자료가 없음");
        const sent = base64(new Uint8Array(mp3));
        const sound = await new OfflineAudioContext(1, RATE, RATE).decodeAudioData(mp3);
        const spot = locate(clipShape(sound.getChannelData(0)), songShape(segments, Math.max(track.duration / 1000, data.track?.duration || 0)));
        const where = `미리듣기 = 곡의 ${spot.at.toFixed(2)}초부터 (일치 ${spot.score.toFixed(2)}, 다른 곳보다 +${spot.margin.toFixed(2)})`;
        if (spot.score < 0.6 || spot.margin < 0.08) throw new Error(`위치가 확실하지 않음: ${where}`);
        const near = track.lines.map((l, i) => ({ ...l, i })).filter((l) => l.t / 1000 > spot.at - 9 && l.t / 1000 < spot.at + sound.duration + 7);
        if (near.length < 2) throw new Error(`이 부분에는 가사가 없음: ${where}`);
        const prompt = `This is a ${Math.round(sound.duration)}-second excerpt of the song "${track.title}" by ${track.artist}.
Below are lyric lines around this part, in singing order. Not all of them are in the excerpt.
Listen to the singing voice only. For each line whose FIRST syllable you clearly hear being sung in this excerpt, give the exact moment that syllable starts, in seconds from the start of the excerpt with two decimals.
Do not space the times evenly and do not guess: skip a line if its beginning is cut off or unclear. The first listed line is not necessarily at 0.
Return JSON only: {"lines":[{"i":0,"t":3.42}]}

${near.map((l, n) => `${n}\t${l.text}`).join("\n")}`;
        const diffs = [];
        let best = null;
        // 들은 값이 고르지 않으면 한 번 더 들음
        for (let turn = 0; turn < 2; turn++) {
            const out = await askGemini({ inline_data: { mime_type: "audio/mpeg", data: sent } }, prompt, signal);
            for (const row of out?.lines || []) {
                const line = near[row?.i], t = typeof row?.t === "string" && row.t.includes(":") ? parseTime(row.t) / 1000 : Number(row?.t);
                if (line && t > 0.3 && t < sound.duration) diffs.push({ v: line.t - (spot.at + t) * 1000, w: 1, i: line.i });
            }
            best = diffs.length ? densest(diffs, 700) : null;
            const mid = best && median(best.items.map((x) => x.v));
            if (best && new Set(best.items.map((x) => x.i)).size >= 3 && best.items.length >= diffs.length * 0.6 && median(best.items.map((x) => Math.abs(x.v - mid))) <= 150) break;
        }
        const lines = best ? new Set(best.items.map((x) => x.i)).size : 0;
        const note = `${where} / 줄별 차이(ms) ${diffs.map((d) => Math.round(d.v)).join(" ") || "없음"}`;
        if (lines < 2 || best.items.length < diffs.length * 0.5) throw new Error(`들은 값이 고르지 않음: ${note}`);
        const v = median(best.items.map((x) => x.v));
        if (Math.abs(v) > MAX_SHIFT) throw new Error(`너무 많이 달라서 무시함: ${note}`);
        return { v, sure: lines >= 3 && median(diffs.map((x) => Math.abs(x.v - v))) <= 250, note };
    }

    // ---------- 조절 ----------
    async function findOffset(track, signal) {
        let real = null, broke = null;
        const [official, community] = await Promise.all([
            track.id && !/^spotify/i.test(track.provider) ? fetchSpotifyLines(track.id).catch(() => []) : [],
            fetchLrclib(track, signal),
            hearClip(track, signal).then((v) => { real = v; }, (e) => { if (signal.aborted) throw e; broke = e; }),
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
        record(`${track.title} / 지금 가사: ${track.provider || "?"} / 비교: ${results.map((r) => `${r.from} ${Math.round(r.v)}${r.exact ? "" : "(대강)"}`).join(", ") || "없음"}`);
        if (real || broke) record(real ? `노래 듣기: ${Math.round(real.v)}ms${real.sure ? "" : " (불확실)"} / ${real.note}` : `노래 듣기 못 함: ${broke?.message || broke}`);
        if (real) {
            // 귀로 들은 값 근처에 모인 비교 결과가 있으면 그쪽이 더 고름
            const near = densest([...results, { v: 0, w: 1, exact: true, from: "현재" }].filter((r) => r.exact && Math.abs(r.v - real.v) <= 350), 120);
            if (near) return { offset: median(near.items.map((x) => x.v)), how: `노래를 듣고 ${near.items.some((x) => x.from === "Spotify") ? "Spotify 공식 가사" : near.items.some((x) => x.from === "현재") ? "지금 가사" : `가사 ${near.items.length}개`}로 확인` };
            if (real.sure) return { offset: real.v, how: "노래를 직접 들음" };
        }
        const best = results.length ? densest(results, 220) : null;
        const total = results.reduce((a, r) => a + r.w, 0);
        const agreed = best && best.weight >= 2 && best.weight >= total * 0.4;
        if (agreed) return { offset: median(best.items.flatMap((x) => (x.w >= 1.5 ? [x.v, x.v] : [x.v]))), how: best.items.some((x) => x.from === "Spotify") ? "Spotify 공식 가사와 비교" : `가사 ${best.items.length}개와 비교`, retry: broke instanceof Busy };

        if (broke instanceof Busy) throw broke;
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
            const { offset, how, unsure, retry } = await findOffset(track, controller.signal);
            if (controller.signal.aborted) throw new Error("aborted");
            if (auto && unsure) throw new Fail(`확실하지 않아서 그대로 둠 (${Math.round(offset)}ms, ${how})`);
            const value = Math.round(offset / 10) * 10 || 0;
            const before = Number(await store.getOffset?.(track.uri)) || 0;
            store.queueOffset(track.uri, value);
            markDone(track.uri, value);
            // 사용량 초과 등으로 노래를 못 들었으면 다음에 다시 확인
            if (retry) { later.add(track.uri); pauseUntil = Date.now() + 10 * 60000; }
            else markTried(track.uri);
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
    const finished = (uri) => later.has(uri) || uri in readTried() || !uri.startsWith("spotify:track:");
    async function autoTick() {
        const uri = Spicetify.Player.data?.item?.uri || "";
        if (heard.uri !== uri) heard = { uri, seconds: 0 };
        if (!uri || job || Date.now() < pauseUntil || later.has(uri) || Spicetify.Player.isPlaying?.() === false) return;
        const track = readTrack();
        if (!track || track.lines.length < 4 || !window.TrackSyncDB?.queueOffset) return;
        heard.seconds++;
        if (heard.seconds < 6) return; // 넘기면서 듣는 곡은 건너뜀
        if (finished(uri)) { later.add(uri); return; }
        const set = Number(await window.TrackSyncDB.getOffset?.(uri)) || 0;
        if (set !== (readDone()[uri] || 0)) { later.add(uri); return; } // 직접 맞춰 둔 곡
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

    window.__ivlAiLyricSync = { run, autoTick, settled, compare, parseLrc, densest, findOffset, readTrack, clipShape, songShape, locate, trackGid, hearClip };
})();
