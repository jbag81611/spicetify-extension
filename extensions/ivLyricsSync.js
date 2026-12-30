// NAME: ivLyrics My Sync
// AUTHOR: 지훈
// DESCRIPTION: 디스코드로 로그인하면 ivLyrics 설정과 곡별 싱크를 PC와 폰에서 자동으로 똑같이 맞춤
// VERSION: 1.4.0
//
// 무엇을 맞추나
//  - PC끼리: ivLyrics "설정 내보내기"에 들어가는 것 전부 (글꼴 크기, 배경 블러, 프리셋, 불러온 가사 등)
//  - 폰끼리: 앱 설정 전부
//  - PC와 폰: 둘 다에 있고 뜻이 같은 설정 (SHARED 목록), 곡별 가사 싱크, 곡별 영상 싱크
//  - 올리지 않음: API 키·토큰과 그것을 보내는 주소, 스피커마다 달라지는 전체 싱크 값
//
// 곡별 싱크는 숫자를 그대로 옮기지 않습니다. PC와 폰이 서로 다른 가사를 쓰면 같은 숫자가 틀리기 때문입니다.
//  가사 몇 줄이 "실제로 불리는 시각"을 저장해 두고, 받는 쪽이 자기 가사와 비교해 숫자를 다시 구합니다.
//
// 저장하는 곳: 지훈의 Cloudflare 서버 (sync-server 폴더). 주인의 디스코드 계정만 로그인할 수 있습니다.
// 여는 곳: PC는 ivLyrics 설정 → 정보 탭의 "내 동기화" 칸이나 프로필 메뉴 → "내 동기화", 폰은 설정 → 고급 → "확장 관리와 업데이트"

(function ivLyricsSync() {
    const SERVER = "https://jihoon-lyrics-sync.jbag81611.workers.dev";
    try { if ((JSON.parse(localStorage.getItem("jihoon-ext:off")) || []).includes("ivLyricsSync.js")) return; } catch (e) { /* 켜진 것으로 봄 */ }
    if (!SERVER) return;
    if (!window.Spicetify?.Player || !document.body) { setTimeout(ivLyricsSync, 300); return; }
    if (window.__ivlSync) return;

    const phone = window.__jihoonPhone || null;
    const LOG = "[내 동기화]";
    const EVERY = 60_000, UNLINKED = 15_000; // 실시간 연결이 있을 때와 끊겼을 때, 놓친 것이 없는지 확인하는 간격
    const K = { token: "jihoon-sync:token", since: "jihoon-sync:since", shadow: "jihoon-sync:shadow", songs: "jihoon-sync:songs", last: "jihoon-sync:last", who: "jihoon-sync:who", me: "jihoon-sync:me" };
    const readJson = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } };
    const writeJson = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn(LOG, e); } };
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    function record(msg) {
        console.log(LOG, msg);
        fetch("http://127.0.0.1:8765/log", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg: `${LOG} ${msg}` }) }).catch(() => { /* 보조 프로그램이 없으면 무시 */ });
    }
    // 값이 바뀌었는지만 알면 되므로 짧은 지문만 저장
    function hash(text) {
        let a = 0xdeadbeef, b = 0x41c6ce57;
        for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677); }
        a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
        b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
        return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
    }

    // ---------- 서버 ----------
    let token = localStorage.getItem(K.token) || "";
    let note = "", code = "", lastSync = 0, paint = () => {}; // note: 문제가 있거나 로그인하는 중일 때만 채움
    const say = (text) => { if (note !== text) { note = text; paint(); } };
    // 연동 상태를 보여 주는 말. PC의 칸과 창, 폰이 모두 이것을 씀
    const headline = () => (token ? "연동 중입니다" : "Discord 계정으로 연동하세요");
    function detail() {
        if (!token) return note;
        const at = Number(localStorage.getItem(K.last)) || 0, today = new Date().toDateString() === new Date(at).toDateString();
        const when = at ? `마지막 동기화 ${new Date(at).toLocaleString("ko-KR", today ? { hour: "numeric", minute: "2-digit" } : { month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })}` : note ? "" : "아직 맞춘 적 없음";
        return [when, note || (live ? "실시간 연결됨" : "")].filter(Boolean).join(" · ");
    }
    async function call(method, path, body) {
        const res = await fetch(SERVER + path, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
        if (res.status === 401 && token) { forget(); say("로그인이 풀렸어요. 다시 로그인해 주세요."); throw new Error("로그인 필요"); }
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(`서버 ${res.status} ${data.error || ""}`);
        return data;
    }
    function forget() {
        token = "";
        hangUp();
        for (const k of Object.values(K)) localStorage.removeItem(k);
        current = null;
    }

    // ---------- 실시간 연결: 다른 기기가 바꾸면 서버가 바로 알려 줌 ----------
    let socket = null, live = false, online = [], heard = 0, fails = 0, dialTimer = null;
    function hangUp() {
        clearTimeout(dialTimer);
        const old = socket;
        socket = null; live = false; online = [];
        try { old?.close(); } catch (e) { /* 이미 끊김 */ }
    }
    function dial() {
        clearTimeout(dialTimer);
        if (!token || socket || (phone && document.hidden)) return;
        let ws;
        const lost = () => {
            if (socket !== ws) return;
            hangUp();
            paint();
            dialTimer = setTimeout(dial, Math.min(60_000, 1000 * 2 ** fails++) * (0.8 + Math.random() * 0.4));
        };
        try { ws = new WebSocket(`${SERVER.replace(/^http/, "ws")}/live`, ["jihoon-sync", token]); } catch (e) { console.warn(LOG, e); return; }
        socket = ws;
        heard = Date.now();
        ws.onopen = () => {
            if (socket !== ws) return;
            live = true; heard = Date.now();
            if (current) { current.remote = null; current.asked = 0; } // 끊긴 사이에 바뀐 것
            soon(0);
            paint();
        };
        ws.onmessage = (e) => {
            if (socket !== ws) return;
            heard = Date.now(); fails = 0;
            let m = null;
            try { m = JSON.parse(e.data); } catch (x) { return; } // "pong"
            if (m?.rev) soon(50);
            if (m?.song && current?.id === m.song) { current.remote = null; current.asked = 0; songTick(); }
            if (Array.isArray(m?.online)) { online = m.online; paint(); }
        };
        ws.onclose = ws.onerror = lost;
    }
    setInterval(() => {
        if (!token) return;
        if (phone && document.hidden) { if (socket) hangUp(); return; }
        if (!socket) return;
        if (Date.now() - heard > 70_000 || socket.readyState > 1) { hangUp(); dial(); paint(); return; } // 잠자기 뒤처럼 조용히 끊긴 연결
        if (live) try { socket.send("ping"); } catch (e) { /* 위에서 다시 이음 */ }
    }, 25_000);
    // 새로고침 단추: 서버에 직접 물어봐서 지금도 연동돼 있는지 확인
    let checking = false;
    async function check() {
        if (checking || !token) return;
        checking = true;
        paint();
        const from = Date.now();
        fails = 0;
        dial();
        while (busy) await sleep(100);
        await sync();
        while (token && !live && Date.now() - from < 4000) await sleep(100);
        await sleep(Math.max(0, 600 - (Date.now() - from)));
        checking = false;
        const ok = !!token && lastSync >= from;
        Spicetify.showNotification?.(!token ? "연동이 풀렸어요. 다시 로그인해 주세요." : !ok ? "서버에 연결하지 못했어요. 인터넷을 확인해 주세요."
            : live ? "연동 중이에요. 바뀌면 바로 반영돼요." : "연동 중이에요. 실시간 연결은 다시 시도하고 있어요.", !ok);
        paint();
    }

    const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
    let loginRun = 0;
    async function login() {
        const run = ++loginRun;
        const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
        const challenge = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
        code = String(parseInt(challenge.slice(0, 12), 16) % 1_000_000).padStart(6, "0");
        say("브라우저에서 디스코드로 로그인해 주세요.");
        paint();
        openUrl(`${SERVER}/login?c=${challenge}&n=${encodeURIComponent(phone ? "폰" : "PC")}`);
        for (const end = Date.now() + 10 * 60_000; Date.now() < end && run === loginRun;) {
            await sleep(2000);
            try {
                const got = await call("POST", "/token", { secret });
                if (run !== loginRun) return;
                if (!got.token) continue;
                token = got.token;
                localStorage.setItem(K.token, token);
                code = "";
                say("처음 맞추는 중이에요.");
                Spicetify.showNotification?.("내 동기화를 연동했어요.");
                current = null;
                dial();
                sync();
                return;
            } catch (e) { /* 잠깐 끊긴 것이면 다시 물어봄 */ }
        }
        if (run === loginRun) { code = ""; say("로그인 시간이 지났어요. 다시 눌러 주세요."); paint(); }
    }
    async function logout() {
        loginRun++;
        try { if (token) await call("POST", "/logout", {}); } catch (e) { /* 서버에 못 알려도 이 기기에서는 나감 */ }
        forget();
        code = "";
        say("");
        paint();
    }
    function openUrl(url) {
        if (phone) return phone.openUrl(url);
        const a = document.createElement("a");
        a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        a.remove();
    }

    // ---------- 설정 읽고 쓰기 ----------
    const V = "ivLyrics:visual:";
    const LYRICS_KEY = "ivLyrics:local-lyrics";
    function isPrivate(key) {
        const plain = key.toLowerCase().replace(/[^a-z0-9]+/g, "").replace(/max(?:output)?tokens?/g, "");
        return /(apikey|token|password|secret|credential|clientid|userhash)/.test(plain)
            || /(^|[:_])(extra-endpoints|fallback-providers|base-url|baseurl|base_url|api-base|apiurl|lrclib_playback_endpoint)$/i.test(key);
    }
    // 기기마다 달라야 하는 값 (기기별 싱크 확장이 스피커에 맞춰 계속 바꿈), 곡별 싱크는 아래에서 따로
    const PER_DEVICE = new Set([`${V}global-sync-offset`, `${V}delay`, "ivLyrics:track-sync-offsets", "global_sync_offset_ms", "language_rules_v2"]);

    // PC와 폰에 똑같이 있는 설정. pc: visual 이름, ph: 앱 설정 이름 ("l." 은 가사 제공자 설정)
    const bool = { pc: (v) => v === "true", toPc: String, ph: Boolean, toPh: Boolean };
    const number = (max) => ({ pc: Number, toPc: String, ph: Number, toPh: (v) => Math.max(0, Math.min(max, Math.round(v))) });
    const text = { pc: String, toPc: String, ph: String, toPh: String };
    const SHARED = {
        furigana: ["furigana-enabled", "japanese_furigana_enabled", bool],
        bounce: ["karaoke-bounce", "karaoke_bounce_effect", bool],
        motion: ["karaoke-motion-style", "karaoke_motion_style", text],
        notes: ["cultural-annotations-enabled", "cultural_annotations_enabled", bool],
        titles: ["translate-metadata", "metadata_translation_enabled", bool],
        breaks: ["instrumental-break-auto-detect", "auto_instrumental_break", bool],
        speakers: ["sync-data-custom-speaker-colors-enabled", "use_sync_creator_speaker_colors", bool],
        notation: ["translate:pronunciation-notation", "pronunciation_notation_v1", text],
        brightness: ["background-brightness", "background_brightness", number(100)],
        blur: ["album-bg-blur", "background_blur", number(100)],
        noise: ["noise", "background_noise", bool],
        color: ["solid-background-color", "background_solid_color", text],
        syncData: ["prefer-sync-data-provider", "l.prefer_sync_data_provider", bool],
        typeFirst: ["prefer-lyrics-type-over-provider-order", "l.prefer_lyrics_type_over_provider_order", bool],
    };
    const MODES = ["video-background", "blur-gradient-background", "solid-background", "gradient-background"];
    const LANGS = { japanese: "ja", english: "en", korean: "ko", chinese: "zh", russian: "ru", vietnamese: "vi", german: "de", swedish: "sv", spanish: "es", french: "fr", italian: "it", portuguese: "pt", dutch: "nl", polish: "pl", turkish: "tr", arabic: "ar", hindi: "hi", thai: "th", indonesian: "id", malay: "ms" };

    const pc = {
        prefix: "pc:",
        async read() {
            const all = await window.StorageManager.exportConfig(), out = {};
            const used = new Set(MODES.map((m) => V + m));
            for (const [name, [key, , kind]] of Object.entries(SHARED)) {
                used.add(V + key);
                if (all[V + key] != null) out[`s:${name}`] = JSON.stringify(kind.pc(String(all[V + key])));
            }
            if (MODES.some((m) => all[V + m] != null)) {
                const on = MODES.find((m) => window.CONFIG.visual[m] === true);
                if (on) out["s:background"] = JSON.stringify(on);
            }
            for (const [name, lang] of Object.entries(LANGS)) {
                const p = `${V}translation-mode:${name}`, t = `${V}translation-mode-2:${name}`;
                used.add(p); used.add(t);
                if (all[p] != null || all[t] != null) out[`s:lang:${lang}`] = JSON.stringify([!!all[t] && all[t] !== "none", !!all[p] && all[p] !== "none"]);
            }
            for (const [key, value] of Object.entries(all)) {
                if (used.has(key) || PER_DEVICE.has(key) || isPrivate(key)) continue;
                if (key === LYRICS_KEY) { // 불러온 가사는 곡마다 따로 올림
                    let songs = {};
                    try { songs = JSON.parse(value) || {}; } catch (e) { /* 깨진 값은 안 올림 */ }
                    for (const [id, song] of Object.entries(songs)) out[`pc:lyrics:${id}`] = JSON.stringify(song);
                } else out[`pc:${key}`] = String(value);
            }
            return out;
        },
        async write(changes) {
            const items = {}, songs = {};
            for (const [key, value] of Object.entries(changes)) {
                if (key.startsWith("pc:lyrics:")) songs[key.slice(10)] = value;
                else if (key.startsWith("pc:")) { const k = key.slice(3); if (k.startsWith("ivLyrics:") && !isPrivate(k) && !PER_DEVICE.has(k)) items[k] = value; }
                else if (value === null) continue;
                else if (key === "s:background") { const on = JSON.parse(value); if (MODES.includes(on)) for (const m of MODES) items[V + m] = String(m === on); }
                else if (key.startsWith("s:lang:")) {
                    const name = Object.keys(LANGS).find((n) => LANGS[n] === key.slice(7)), [t, p] = JSON.parse(value);
                    if (name) for (const [k, on, mode] of [[`translation-mode-2:${name}`, t, "gemini_ko"], [`translation-mode:${name}`, p, "gemini_romaji"]]) {
                        const old = window.CONFIG.visual[k];
                        if ((!!old && old !== "none") !== on) items[V + k] = on ? mode : "none";
                    }
                } else { const s = SHARED[key.slice(2)]; if (s) items[V + s[0]] = s[2].toPc(JSON.parse(value)); }
            }
            const store = window.StorageManager, visual = window.CONFIG.visual;
            for (const [key, value] of Object.entries(items)) {
                if (value === null) { store.removeItem(key); continue; }
                store.setItem(key, value);
                if (!key.startsWith(V)) continue;
                // 새로고침 없이 바로 보이게
                const name = key.slice(V.length), old = visual[name];
                const next = typeof old === "boolean" ? value === "true" : typeof old === "number" && Number.isFinite(Number(value)) ? Number(value) : value;
                visual[name] = next;
                window.dispatchEvent(new CustomEvent("ivLyrics", { detail: { type: "config", name, value: next } }));
            }
            if (Object.keys(songs).length) {
                const all = readJson(LYRICS_KEY, {});
                for (const [id, value] of Object.entries(songs)) { if (value === null) delete all[id]; else all[id] = JSON.parse(value); }
                store.setItem(LYRICS_KEY, JSON.stringify(all));
            }
            const page = window.lyricContainer;
            (page?.queueLyricsViewRefresh || page?.refreshLyricsView || page?.forceUpdate)?.call(page);
        },
        done() { /* 이미 반영됨 */ },
        ready: () => !!(window.StorageManager?.exportConfig && window.CONFIG?.visual),
    };
    const mobile = {
        prefix: "ph:",
        touched: false,
        async read() {
            const all = JSON.parse(phone.exportSettings()), out = {};
            const flat = { ...all.aiLyrics };
            for (const [k, v] of Object.entries(all.lyricsProviders || {})) flat[`l.${k}`] = v;
            const used = new Set(["background_mode"]);
            for (const [name, [, key, kind]] of Object.entries(SHARED)) {
                used.add(key);
                if (flat[key] != null) out[`s:${name}`] = JSON.stringify(kind.ph(flat[key]));
            }
            if (MODES.includes(flat.background_mode)) out["s:background"] = JSON.stringify(flat.background_mode);
            const rules = this.rules(flat);
            for (const lang of Object.values(LANGS)) if (rules.rules[lang]) out[`s:lang:${lang}`] = JSON.stringify([!!rules.rules[lang].translation, !!rules.rules[lang].pronunciation]);
            for (const [key, value] of Object.entries(flat)) if (!used.has(key) && !PER_DEVICE.has(key) && !isPrivate(key)) out[`ph:${key}`] = JSON.stringify(value);
            return out;
        },
        rules(flat) { let r = {}; try { r = JSON.parse(flat.language_rules_v2 || "{}"); } catch (e) { /* 새로 씀 */ } return { ...r, rules: { ...r.rules } }; },
        async write(changes) {
            const before = JSON.parse(phone.exportSettings()), ai = {}, providers = {};
            const put = (key, value) => { if (key.startsWith("l.")) providers[key.slice(2)] = value; else ai[key] = value; };
            const rules = this.rules(before.aiLyrics || {});
            for (const [key, value] of Object.entries(changes)) {
                if (value === null) continue; // 앱은 설정을 지우지 않고 값만 바꿈
                if (key.startsWith("ph:")) { const k = key.slice(3); if (!isPrivate(k) && !PER_DEVICE.has(k)) put(k, JSON.parse(value)); }
                else if (key === "s:background") { const on = JSON.parse(value); if (MODES.includes(on)) put("background_mode", on); }
                else if (key.startsWith("s:lang:")) {
                    const lang = key.slice(7), [translation, pronunciation] = JSON.parse(value);
                    rules.rules[lang] = { target: rules.default?.target, ...rules.rules[lang], translation, pronunciation };
                    put("language_rules_v2", JSON.stringify(rules));
                } else { const s = SHARED[key.slice(2)]; if (s) put(s[1], s[2].toPh(JSON.parse(value))); }
            }
            phone.importSettings(JSON.stringify({ aiLyrics: ai, lyricsProviders: providers }));
            this.touched = true;
        },
        done() { if (this.touched) { this.touched = false; phone.applySettings(); } }, // 화면을 새로 그림
        ready: () => true,
    };
    const device = phone ? mobile : pc;

    // ---------- 설정 맞추기 ----------
    let busy = false, again = false, timer = null, tried = 0;
    function soon(ms) { clearTimeout(timer); timer = setTimeout(sync, ms); }
    async function sync() {
        if (!token || !device.ready()) return;
        if (busy) { again = true; return; }
        busy = true;
        tried = Date.now();
        try {
            const first = localStorage.getItem(K.since) == null;
            const shadow = readJson(K.shadow, {});
            let since = readJson(K.since, 0), local = await device.read(), incoming = {};
            for (let more = true; more;) { const r = await call("POST", "/sync", { since }); Object.assign(incoming, r.items); since = r.rev; more = r.more; if (r.online) online = r.online; if (r.who) localStorage.setItem(K.who, r.who); if (r.me) localStorage.setItem(K.me, JSON.stringify(r.me)); }
            const apply = {};
            for (const [k, v] of Object.entries(incoming)) {
                if (!k.startsWith("s:") && !k.startsWith(device.prefix)) continue;
                const mine = local[k] === undefined ? null : hash(local[k]);
                if ((v === null ? null : hash(v)) === mine) { if (mine) shadow[k] = mine; else delete shadow[k]; continue; }
                if (!first && mine !== (shadow[k] ?? null)) continue; // 여기서도 바꿨으면 여기 것을 올림
                apply[k] = v;
            }
            const names = Object.keys(apply);
            if (names.length) {
                await device.write(apply);
                local = await device.read();
                for (const k of names) { if (local[k] === undefined) delete shadow[k]; else shadow[k] = hash(local[k]); }
                record(`다른 기기에서 받은 설정 ${names.length}개 적용: ${names.slice(0, 6).join(", ")}${names.length > 6 ? " …" : ""}`);
            }
            const send = {};
            for (const [k, v] of Object.entries(local)) { if (v.length > 850_000) { if (shadow[k] !== "big") record(`너무 커서 못 올림: ${k}`); shadow[k] = "big"; } else if (hash(v) !== shadow[k]) send[k] = v; }
            const gone = Object.keys(shadow).filter((k) => local[k] === undefined && !k.startsWith("s:"));
            // 한꺼번에 많이 사라졌으면 설정을 초기화했거나 덜 읽힌 것이므로, 서버의 것까지 지우지는 않음
            if (gone.length <= 20 || gone.length < Object.keys(shadow).length * 0.3) for (const k of gone) send[k] = null;
            const list = Object.entries(send);
            for (let i = 0; i < list.length;) {
                const part = {};
                for (let size = 0; i < list.length && (size === 0 || size + (list[i][1]?.length || 0) < 300_000); i++) { part[list[i][0]] = list[i][1]; size += (list[i][1]?.length || 0) + 60; }
                await call("POST", "/sync", { since: Number.MAX_SAFE_INTEGER, changes: part });
                for (const [k, v] of Object.entries(part)) { if (v === null) delete shadow[k]; else shadow[k] = hash(v); }
                writeJson(K.shadow, shadow);
            }
            if (list.length) record(`설정 ${list.length}개 올림`);
            writeJson(K.shadow, shadow);
            writeJson(K.since, since);
            lastSync = Date.now();
            localStorage.setItem(K.last, String(lastSync));
            say("");
            paint();
            device.done();
        } catch (e) {
            if (token) { say(`지금은 맞추지 못했어요. 곧 다시 해 볼게요. (${e?.message || e})`); console.warn(LOG, e); }
        } finally {
            busy = false;
            if (again) { again = false; soon(200); }
        }
    }

    // ---------- 곡별 싱크 ----------
    const plain = (line) => { for (const v of [line?.originalText, line?.text, line?.words]) if (typeof v === "string" && v.trim()) return v.replace(/<rt>.*?<\/rt>/g, "").replace(/<[^>]+>/g, "").trim(); return Array.isArray(line?.syllables) ? line.syllables.map((s) => s?.text || "").join("").trim() : ""; };
    const toLines = (rows) => (Array.isArray(rows) ? rows : []).map((r) => ({ t: r?.startTime == null ? NaN : Number(r.startTime), h: plain(r).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") }))
        .filter((r) => Number.isFinite(r.t) && r.t >= 0 && r.h.length >= 2).map((r) => ({ t: r.t, h: hash(r.h).slice(0, 7) }));
    const middle = (a) => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    // 가사 몇 줄이 실제로 불리는 시각 (가사 시각 - 싱크)
    function sung(lines, offset) {
        const step = Math.max(1, lines.length / 12), out = [];
        for (let i = 0; i < lines.length && out.length < 12; i += step) { const l = lines[Math.floor(i)]; out.push([l.h, Math.round(l.t - offset)]); }
        return out;
    }
    // 내 가사로 그 시각이 되려면 싱크가 얼마여야 하는지. 겹치는 줄이 모자라면 null
    function offsetFrom(lines, times) {
        const diffs = [];
        for (const [h, at] of times) for (const l of lines) if (l.h === h && Math.abs(l.t - at) <= 10000) diffs.push(l.t - at);
        diffs.sort((a, b) => a - b);
        let best = [];
        for (let lo = 0, hi = 0; hi < diffs.length; hi++) { while (diffs[hi] - diffs[lo] > 400) lo++; if (hi - lo + 1 > best.length) best = diffs.slice(lo, hi + 1); }
        return best.length >= 3 && best.length >= times.length * 0.35 ? Math.round(middle(best) / 10) * 10 || 0 : null;
    }
    const videos = (mode, work) => new Promise((resolve, reject) => {
        const open = indexedDB.open("ivLyricsSelectedVideos", 1);
        open.onupgradeneeded = () => { if (!open.result.objectStoreNames.contains("selectedVideos")) open.result.createObjectStore("selectedVideos", { keyPath: "trackUri" }); };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
            const db = open.result, tx = db.transaction("selectedVideos", mode), out = {};
            work(tx.objectStore("selectedVideos"), out);
            tx.oncomplete = () => { db.close(); resolve(out.value); };
            tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
        };
    });
    const savedVideo = (uri) => videos("readonly", (store, out) => { store.get(uri).onsuccess = (e) => { out.value = e.target.result || null; }; }).catch(() => null);
    const startOf = (v) => (v?.captionStartTime == null || v.captionStartTime === "" ? null : Number(v.captionStartTime));
    const signOf = (v) => (v?.youtubeVideoId ? hash(JSON.stringify([v.youtubeVideoId, startOf(v), v.skipSegments || []])) : "");
    const mark = (key, uri, value) => { const all = readJson(key, {}); delete all[uri]; all[uri] = value; writeJson(key, all); };

    let current = null; // { uri, id, remote, asked, since, changedAt, sign }
    let songBusy = false;
    async function songTick() {
        const uri = Spicetify.Player.data?.item?.uri || "", id = /^spotify:track:([A-Za-z0-9]{22})$/.exec(uri)?.[1];
        if (!token || !id || songBusy) return;
        songBusy = true;
        try {
            if (current?.uri !== uri) current = { uri, id, remote: null, asked: 0, since: Date.now() };
            const now = current, state = window.lyricContainer?.state, store = window.TrackSyncDB;
            if (!now.remote) {
                if (Date.now() - now.asked < 15_000) return;
                now.asked = Date.now();
                now.remote = await call("GET", `/song/${id}`);
            }
            if (current !== now || state?.uri !== uri || !store?.queueOffset) return;
            const lines = [state.synced, state.karaoke, state.currentLyrics].map(toLines).find((l) => l.length >= 4) || [];
            const first = window.ivLyrics_firstLyricTime == null ? null : Number(window.ivLyrics_firstLyricTime);
            const songs = readJson(K.songs, {}), seen = songs[id]; // [싱크, 영상 지문, 서버 번호]
            let offset = Number(await store.getOffset(uri)) || 0, saved = await savedVideo(uri);
            if (current !== now) return;
            const remember = () => {
                delete songs[id];
                songs[id] = [offset, signOf(saved), now.remote.rev];
                const keys = Object.keys(songs);
                keys.slice(0, Math.max(0, keys.length - 3000)).forEach((k) => delete songs[k]);
                writeJson(K.songs, songs);
            };
            const checked = uri in readJson("ivl-ai-lyric-sync:done", {});
            const changed = seen ? offset !== seen[0] || signOf(saved) !== seen[1] : offset !== 0 || checked || !!saved;
            const value = now.remote.value;

            if (value && now.remote.rev !== seen?.[2] && !(seen && changed)) { // 다른 기기에서 맞춘 것을 가져옴
                if (value.l && lines.length < 4 && Date.now() - now.since < 20_000) return; // 가사가 아직 안 뜸
                const did = [];
                const want = value.l && lines.length >= 4 ? offsetFrom(lines, value.l.t) : null;
                if (want != null) {
                    mark("ivl-ai-lyric-sync:tried3", uri, 1); // 이미 맞춘 곡이므로 AI가 다시 하지 않게
                    mark("ivl-ai-lyric-sync:done", uri, want);
                    if (Math.abs(want - offset) >= 20) { store.queueOffset(uri, want); did.push(`가사 ${offset} → ${want}ms`); offset = want; }
                }
                const v = value.v;
                if (v?.id && /^[\w-]{11}$/.test(v.id) && (v.g == null || (first != null && first >= 0))) {
                    const start = v.g == null ? null : Math.max(0, Math.round((v.g + (first - offset) / 1000) * 100) / 100);
                    const same = saved?.youtubeVideoId === v.id && (startOf(saved) === start || Math.abs(startOf(saved) - start) < 0.03);
                    if (!same) {
                        const live = window.ivLyricsActiveCommunityVideoInfo, base = live?.youtubeVideoId === v.id && live.trackUri === uri ? live : {};
                        saved = { ...base, trackUri: uri, youtubeVideoId: v.id, youtubeTitle: v.n || base.youtubeTitle || "", captionStartTime: start, skipSegments: v.k || [], isAutoGenerated: false, savedAt: Date.now() };
                        const put = saved;
                        await videos("readwrite", (s) => { s.put(put); });
                        if (base.youtubeVideoId) {
                            window.ivLyricsActiveCommunityVideoInfo = { ...live, captionStartTime: start, skipSegments: put.skipSegments, isAutoGenerated: false };
                            window.dispatchEvent(new CustomEvent("ivLyrics:community-video-start-changed", { detail: { trackUri: uri, youtubeVideoId: v.id, captionStartTime: start, isAutoGenerated: false, videoDurationSeconds: live.videoDurationSeconds ?? null } }));
                        }
                        saved = await savedVideo(uri);
                        did.push(`영상 ${v.id} ${start ?? "-"}초`);
                    }
                }
                remember();
                if (did.length) record(`곡별 싱크 가져옴: ${state.title || id} / ${did.join(", ")}`);
                return;
            }
            // 여기서 바꾼 것을 올림. 여러 번 누르는 중일 수 있어 2초 동안 그대로일 때만
            if (!changed) { if (!seen && value) remember(); return; }
            const sign = `${offset}|${signOf(saved)}|${lines.length}`;
            if (now.sign !== sign) { now.sign = sign; now.changedAt = Date.now(); return; }
            if (Date.now() - now.changedAt < 2000) return;
            const next = { ...value };
            if (lines.length >= 4 && (offset !== 0 || checked || value?.l)) next.l = { t: sung(lines, offset) };
            if (saved?.youtubeVideoId) {
                const start = startOf(saved);
                if (start == null || (first != null && first >= 0)) next.v = { id: saved.youtubeVideoId, n: saved.youtubeTitle || "", g: start == null ? null : Math.round((start - (first - offset) / 1000) * 1000) / 1000, k: saved.skipSegments || [] };
            }
            if (!next.l && !next.v) return;
            const { rev } = await call("PUT", `/song/${id}`, next);
            now.remote = { rev, value: next };
            remember();
            record(`곡별 싱크 올림: ${id} / 가사 ${offset}ms${next.v ? `, 영상 ${next.v.id}` : ""}`);
        } catch (e) {
            console.warn(LOG, e);
        } finally {
            songBusy = false;
        }
    }

    // ---------- 언제 ----------
    setTimeout(sync, 5000);
    setTimeout(dial, 1000);
    setInterval(() => { if (!(phone && document.hidden) && Date.now() - tried >= (live ? EVERY : UNLINKED)) sync(); }, 5000);
    setInterval(songTick, 1000);
    // 설정을 바꾸면 바로 올림 (막대를 끄는 중이면 멈춘 뒤 한 번). 받아서 적용하는 중에 바꾼 것도 놓치지 않게 한 번 더 확인
    const changedHere = (key) => { if (token && !PER_DEVICE.has(key) && !isPrivate(key)) soon(700); };
    window.addEventListener("ivLyrics", (e) => { if (e.detail?.type === "config") changedHere(V + e.detail.name); });
    if (phone) {
        let before = "";
        setInterval(() => { if (!token || document.hidden) return; const now = phone.exportSettings(); if (before && now !== before) soon(300); before = now; }, 1500);
    } else (function hook() { // 화면 설정이 아닌 것(AI 모델 등)은 위의 알림이 안 와서 저장할 때 봄
        const store = window.StorageManager;
        if (!store?.setItem || !store.removeItem) { setTimeout(hook, 2000); return; }
        try {
            for (const name of ["setItem", "removeItem"]) { const old = store[name]; store[name] = function (key, ...rest) { const out = old.call(this, key, ...rest); if (String(key).startsWith("ivLyrics:")) changedHere(String(key)); return out; }; }
        } catch (e) { console.warn(LOG, e); /* 못 바꾸면 1분마다 확인할 때 올림 */ }
    })();
    const back = () => { if (!document.hidden) dial(); if (!document.hidden && Date.now() - lastSync > 10_000) { if (current) current.remote = null; soon(300); } };
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    setTimeout(function wait() { if (token && !lastSync && !device.ready()) setTimeout(wait, 2000); else if (token && !lastSync) sync(); }, 7000);

    const who = () => (token ? localStorage.getItem(K.who) || "" : "");
    const view = () => ({ on: !!token, code, text: token ? [headline(), who(), detail()].filter(Boolean).join(" · ") : note || headline(), last: lastSync });
    window.__ivlSync = { login, logout, sync, check, live: () => live, songTick, view, offsetFrom, sung, toLines, isPrivate, press: () => (token ? check() : login()) };

    // ---------- PC 창 (폰은 앱의 확장 관리에 보임) ----------
    if (phone) return;
    const style = document.createElement("style");
    style.textContent = `
#ivLyrics-config-container [data-section-key="about-account"],#ivLyrics-config-container [data-section-key="cloud-sync"]{display:none!important}
.ivl-sync-back{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;background:rgba(0,0,0,.6)}
.ivl-sync{box-sizing:border-box;width:min(420px,calc(100vw - 32px));padding:24px;border-radius:12px;background:var(--spice-card,#282828);color:var(--spice-text,#fff);font-size:14px;line-height:1.55;word-break:keep-all}
.ivl-sync h2{margin:0 0 8px;font-size:20px;font-weight:700}.ivl-sync p{margin:0 0 12px;color:var(--spice-subtext,#b3b3b3)}
.ivl-sync .now{color:var(--spice-text,#fff)}.ivl-sync .code{margin:4px 0 12px;font-size:36px;font-weight:700;letter-spacing:.12em;font-variant-numeric:tabular-nums}
.ivl-sync .row{display:flex;flex-wrap:wrap;gap:8px;margin-top:16px}
.ivl-sync button{min-height:36px;padding:0 16px;border:0;border-radius:999px;font:inherit;font-weight:700;cursor:pointer;color:var(--spice-text,#fff);background:rgba(var(--spice-rgb-text,255,255,255),.12)}
.ivl-sync-card .in{padding:16px;word-break:keep-all;color:var(--text,#fff)}.ivl-sync-card .in>*{margin:0 0 16px}.ivl-sync-card .in>:last-child{margin-bottom:0}
.ivl-sync-card .top{display:flex;align-items:center;gap:16px}.ivl-sync-card .names{flex:1;min-width:0}.ivl-sync-card .line{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.ivl-sync-card .photo{position:relative;flex:none;display:grid;place-items:center;overflow:hidden;box-sizing:border-box;width:52px;height:52px;border:1px solid var(--line,rgba(255,255,255,.1));border-radius:50%;background:#12343b;color:#fff;font-size:18px;font-weight:700}
.ivl-sync-card .photo.app{border:0;border-radius:10px}.ivl-sync-card .photo img,.ivl-sync-card .photo svg{position:absolute;inset:0;width:100%;height:100%;object-fit:cover}
.ivl-sync-card .in h3{margin:0;font-size:17px;font-weight:700;overflow-wrap:anywhere}.ivl-sync-card .names p{margin:4px 0 0;font-size:13px;line-height:1.5;color:var(--text-2,#b3b3b3)}
.ivl-sync-card .badge{padding:3px 8px;border:1px solid rgba(34,197,94,.24);border-radius:999px;font-size:10px;font-weight:700;color:var(--ok,#4ade80);background:rgba(34,197,94,.14)}
.ivl-sync-card .times{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:12px;color:var(--text-3,#a7a7a7)}.ivl-sync-card .note{font-size:13px;line-height:1.6;color:var(--text-2,#b3b3b3)}
.ivl-sync-card .code{font-size:32px;line-height:1.2;font-weight:700;letter-spacing:.12em;font-variant-numeric:tabular-nums}
.ivl-sync-card .btns{display:flex;flex-wrap:wrap;gap:10px}.ivl-sync-card .b{flex:1 1 220px;min-height:40px;padding:10px 16px;border:1px solid var(--line,rgba(255,255,255,.14));border-radius:8px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;color:var(--text,#fff);background:rgba(128,128,128,.14)}
.ivl-sync-card .b:hover{background:rgba(128,128,128,.24)}.ivl-sync-card .b:focus-visible{outline:2px solid var(--text,#fff);outline-offset:2px}
.ivl-sync-card .b.out{flex-basis:160px;border-color:rgba(239,68,68,.2);color:#f87171;background:rgba(239,68,68,.08)}.ivl-sync-card .b.out:hover{background:rgba(239,68,68,.16)}
.ivl-sync-card .refresh{flex:none;display:grid;place-items:center;width:36px;height:36px;padding:0;border:1px solid var(--line,rgba(255,255,255,.14));border-radius:8px;cursor:pointer;color:var(--text,#fff);background:rgba(128,128,128,.14)}
.ivl-sync-card .refresh:hover{background:rgba(128,128,128,.24)}.ivl-sync-card .refresh:focus-visible{outline:2px solid var(--text,#fff);outline-offset:2px}
.ivl-sync-card .turning svg{animation:ivl-sync-turn .8s linear infinite}@keyframes ivl-sync-turn{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){.ivl-sync-card .turning svg{animation:none;opacity:.5}}
.ivl-sync-card .state::before{content:"";display:inline-block;width:7px;height:7px;margin-right:6px;border-radius:50%;background:currentColor;opacity:.6}.ivl-sync-card .state.on{color:var(--ok,#4ade80)}.ivl-sync-card .state.on::before{opacity:1}
.ivl-sync-card .dev{display:flex;align-items:center;gap:10px}
.ivl-sync-card .inner{display:grid;gap:4px;padding:14px 16px;border:1px solid var(--line,rgba(255,255,255,.1));border-radius:10px;background:rgba(128,128,128,.08);font-size:12px;color:var(--text-3,#a7a7a7)}.ivl-sync-card .inner b{font-size:15px;color:var(--text,#fff)}
.ivl-sync button.main{color:#000;background:var(--spice-button,#1ed760)}.ivl-sync button:focus-visible{outline:2px solid var(--spice-text,#fff);outline-offset:2px}`;
    document.head.appendChild(style);
    let box = null, returnTo = null;
    function close() { box?.remove(); box = null; window.removeEventListener("keydown", onKey, true); returnTo?.isConnected && returnTo.focus?.(); }
    function onKey(e) {
        if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); return close(); }
        if (e.key !== "Tab") return;
        const all = [...box.querySelectorAll("button")], edge = e.shiftKey ? all[0] : all[all.length - 1];
        if (document.activeElement === edge || !box.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? all[all.length - 1] : all[0]).focus(); }
    }
    function open() {
        if (box) return;
        returnTo = document.querySelector('[data-testid="user-widget-link"]');
        box = document.createElement("div");
        box.className = "ivl-sync-back";
        box.innerHTML = `<section class="ivl-sync" role="dialog" aria-modal="true" aria-label="내 동기화"><h2>내 동기화</h2>
<p>ivLyrics 설정과 곡별 싱크를 PC와 폰에서 똑같이 맞춰요. API 키는 올리지 않아요.</p><p class="now" role="status"></p><p class="more"></p><div class="code" hidden></div><p class="hint" hidden>브라우저에 보이는 번호가 이 번호와 같을 때만 허용하세요.</p><div class="row"></div></section>`;
        box.addEventListener("pointerdown", (e) => { if (e.target === box) close(); });
        document.body.append(box);
        window.addEventListener("keydown", onKey, true);
        paint();
        box.querySelector("button")?.focus();
    }
    function paintBox() {
        if (!box) return;
        const mode = token ? "on" : code ? "wait" : "off", row = box.querySelector(".row");
        box.querySelector(".now").textContent = [headline(), who()].filter(Boolean).join(" · ");
        box.querySelector(".more").textContent = detail();
        box.querySelector(".code").textContent = code;
        box.querySelector(".code").hidden = box.querySelector(".hint").hidden = mode !== "wait";
        if (row.dataset.mode === mode) return;
        row.dataset.mode = mode;
        row.textContent = "";
        const add = (label, run, main) => { const b = document.createElement("button"); b.type = "button"; b.textContent = label; if (main) b.className = "main"; b.addEventListener("click", run); row.append(b); return b; };
        if (mode === "on") { add("지금 맞추기", () => sync(), true); add("로그아웃", logout); }
        else add(mode === "wait" ? "브라우저 다시 열기" : "디스코드로 로그인", login, true);
        add("닫기", close);
        if (!row.contains(document.activeElement)) row.querySelector("button").focus();
    }

    // ---------- ivLyrics 설정 → 정보 탭 맨 위 칸 ----------
    // 헷갈리지 않게 ivLyrics의 "계정 연동"(정보)과 "클라우드 동기화"(고급) 칸은 아래 스타일로 숨김. 로그아웃하거나 지우지는 않음
    const MARK = '<svg viewBox="6 6 96 96" aria-hidden="true"><path fill="#12343b" d="M0 0h108v108H0z"/><g fill="none" stroke="#e9f3f4" stroke-width="6.5" stroke-linecap="round"><path d="M22.52 42.54A33.5 33.5 0 0 1 78.90 31.58"/><path d="M85.48 65.46A33.5 33.5 0 0 1 29.10 76.42"/></g><g fill="#e9f3f4" stroke="#e9f3f4" stroke-width="2.5" stroke-linejoin="round"><path d="M86.18 26.29L85.36 40.48L71.61 36.87Z"/><path d="M21.82 81.71L22.64 67.52L36.39 71.13Z"/></g><g fill="none" stroke-linecap="round"><path d="M40 42.5H57" stroke="#8fa9ad" stroke-width="6"/><path d="M40 54H68" stroke="#ffd166" stroke-width="7.5"/><path d="M40 65.5H52" stroke="#8fa9ad" stroke-width="6"/></g></svg>';
    let card = null;
    function placeCard() {
        const account = document.querySelector('[data-section-key="about-account"]');
        if (!account) { card = null; return; }
        if (card?.isConnected && card.previousElementSibling === account) return;
        card?.remove();
        card = document.createElement("section");
        card.className = "settings-section ivl-sync-card";
        card.dataset.sectionKey = "jihoon-sync";
        card.innerHTML = `<div class="section-title" data-setting-key="jihoon-sync"><div class="section-title-content"><div class="section-text"><h3>내 동기화</h3><p class="head" role="status"></p></div></div></div>
<div class="settings-section-body"><div class="settings-group"><div class="in"></div></div></div>`;
        account.after(card);
        painted = "";
        paintCard();
    }
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };
    const button = (cls, text, run) => { const b = el("button", cls, text); b.type = "button"; b.addEventListener("click", run); return b; };
    const when = (at) => new Date(at).toLocaleString("ko-KR", { year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" });
    function readMe() { try { return JSON.parse(localStorage.getItem(K.me)) || {}; } catch (e) { return {}; } }
    // 모양과 순서는 ivLyrics의 "계정 연동" 카드와 같게: 사진·이름·연동됨 → 시각 → 버튼 → 안쪽 칸
    let painted = "";
    function paintCard() {
        if (!card?.isConnected) return;
        const me = readMe(), last = Number(localStorage.getItem(K.last)) || 0, box = card.querySelector(".in");
        const now = JSON.stringify([!!token, code, note, last, who(), me, live, online, checking]);
        if (now === painted && box.firstChild) return;
        painted = now;
        const hadFocus = box.contains(document.activeElement) ? document.activeElement.className : "";
        card.querySelector(".head").textContent = headline();
        const top = el("div", "top"), photo = el("div", token ? "photo" : "photo app"), names = el("div", "names"), line = el("div", "line");
        const name = token ? who() || "연동된 계정" : "Discord";
        if (!token) photo.innerHTML = MARK;
        else {
            photo.textContent = name.slice(0, 1).toUpperCase();
            if (/^\d+\/(a_)?[0-9a-f]{32}$/.test(me.avatar || "")) {
                const img = el("img");
                img.alt = ""; img.referrerPolicy = "no-referrer";
                img.addEventListener("error", () => img.remove());
                img.src = `https://cdn.discordapp.com/avatars/${me.avatar}.png?size=128`;
                photo.append(img);
            }
        }
        line.append(el("h3", "", name));
        if (token) line.append(el("span", "badge", "연동됨"));
        names.append(line);
        if (!token) names.append(el("p", "", "ivLyrics 설정과 곡별 싱크를 PC와 폰에서 똑같이 맞춰요."));
        else if (me.username) names.append(el("p", "", `@${me.username}`));
        top.append(photo, names);
        if (token) {
            const again = button(`refresh${checking ? " turning" : ""}`, "", check);
            again.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M23 4v6h-6"/><path d="M20.5 15a9 9 0 1 1-2.1-9.4L23 10"/></svg>';
            again.title = checking ? "확인하는 중" : "연동 상태 새로고침";
            again.setAttribute("aria-label", again.title);
            top.append(again);
        }
        const parts = [top];
        if (token) {
            const times = el("div", "times");
            if (me.linked) times.append(el("span", "", `연동 시각: ${when(me.linked)}`));
            times.append(el("span", "", `마지막 동기화: ${last ? when(last) : "아직 없음"}`));
            times.append(el("span", live ? "state on" : "state", live ? "실시간 연결됨" : "실시간 연결을 다시 잇는 중"));
            parts.push(times);
            if (note) parts.push(el("p", "note", note));
            const row = el("div", "btns");
            row.append(button("b sync", "지금 맞추기", () => sync()), button("b out", "로그아웃", logout));
            parts.push(row);
            const names = Array.isArray(me.devices) ? me.devices.filter((d) => typeof d === "string") : [];
            if (names.length) {
                const inner = el("div", "inner");
                inner.append(el("span", "", "연동된 기기"));
                for (const d of names) { const row = el("div", "dev"); row.append(el("b", "", d), el("span", online.includes(d) ? "state on" : "state", online.includes(d) ? "지금 연결됨" : "지금은 꺼져 있음")); inner.append(row); }
                if (!names.includes("폰")) inner.append(el("span", "", "폰 앱에서도 같은 계정으로 로그인하면 PC와 똑같이 맞춰져요."));
                parts.push(inner);
            }
        } else {
            if (note) parts.push(el("p", "note", note));
            if (code) parts.push(el("div", "code", code), el("p", "note", "브라우저에 보이는 번호가 이 번호와 같을 때만 허용하세요."));
            const row = el("div", "btns");
            row.append(button("b in-btn", code ? "브라우저 다시 열기" : "Discord로 로그인", login));
            parts.push(row);
        }
        box.replaceChildren(...parts);
        if (hadFocus) (box.querySelector(`.${hadFocus.split(" ").filter((c) => c !== "turning").pop()}`) || box.querySelector("button")).focus();
    }
    paint = () => { paintBox(); paintCard(); };
    setInterval(() => { placeCard(); paintCard(); }, 500);

    const ICON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 0 0-14.3-4L3 9.5M3 4v5.5h5.5M4 13a8 8 0 0 0 14.3 4l2.700-2.500M21 20v-5.500h-5.500"/></svg>';
    let tries = 0;
    (function menu() {
        if (!(Spicetify.Menu?.Item && Spicetify.ReactJSX?.jsx && Spicetify.ContextMenuV2?.Item && Spicetify.ReactComponent?.MenuItem)) { if (++tries < 240) setTimeout(menu, 500); return; }
        try { new Spicetify.Menu.Item("내 동기화", false, () => setTimeout(open, 50), ICON).register(); } catch (e) { console.warn(LOG, e); }
    })();
    window.__ivlSync.open = open;
})();
