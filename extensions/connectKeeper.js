// NAME: Connect Keeper
// AUTHOR: 지훈
// DESCRIPTION: 스피커(Spotify Connect)에서 자동재생 곡으로 넘어갈 때 화면 연결이 풀리는 문제를 스피커 소리는 그대로 둔 채 바로잡음
// VERSION: 2.0.3
//
// 왜 풀리나 (2026-12-28 실제 Aura Studio 5로 확인)
//  - 검색한 곡이나 재생목록 마지막 곡이 끝나고 첫 자동재생 곡으로 넘어가면, 스피커가 곡을 시작한 시각을 4시간쯤 틀리게 보고함.
//  - Spotify 서버와 스피커는 멀쩡히 재생 중인데, PC 화면만 "4시간 전에 끝난 재생"(4:01:25)으로 보고 연결을 놓음.
//  - 이때 스피커에 "지금 위치로 이동" 명령을 한 번 보내면 시각을 제대로 다시 보고하고, PC 화면도 스스로 스피커에 다시 붙음.
//
// 하는 일: 재생 위치가 곡 길이보다 말도 안 되게 크면(이 버그에서만 나옴) 스피커에 이동 명령을 보냄. 그것뿐.
//  - 기기를 다시 연결하거나 곡을 넘기지 않음. (예전 버전은 다시 연결하다가 다음 곡을 건너뛰었음)

(function connectKeeper() {
    if (!window.Spicetify?.Player || !window.Spicetify?.Platform?.ConnectAPI || !window.Spicetify?.Platform?.PlayerAPI) {
        setTimeout(connectKeeper, 300);
        return;
    }
    if (window.__connectKeeperLoaded) return;
    window.__connectKeeperLoaded = true;

    const LOG = "[끊김 방지]";
    const STORE_KEY = "connectKeeper:enabled";
    const SEEN_KEY = "connectKeeper:seen";
    const BAD_MS = 60000;        // 곡 길이보다 1분 넘게 뒤면 버그 (실제로는 4시간쯤)
    const REACH_MS = 300;        // 명령이 스피커에 닿는 데 걸리는 시간
    const KEEP_MS = 15 * 60000;  // 스피커에서 재생하던 기억을 믿는 시간

    const platform = () => Spicetify.Platform || {};
    const wait = (ms) => new Promise((r) => { const end = Date.now() + ms; waits.push({ end, r }); setTimeout(r, ms); });
    const waits = [];

    // LocalCast 보조 프로그램이 켜져 있으면 LocalCast 폴더의 localcast.log 에도 남김 (문제 확인용)
    function record(msg) {
        console.log(LOG, msg);
        fetch("http://127.0.0.1:8765/log", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg: `${LOG} ${msg}` }),
        }).catch(() => { /* 보조 프로그램이 없으면 무시 */ });
    }

    // ---------- 상태 ----------
    function devices() {
        const st = platform().ConnectAPI?.state;
        const list = st?.devices || [];
        const active = st?.activeDevice || list.find((d) => d.isActive) || null;
        return { list, active, speaker: active && !active.isLocal ? active : null, local: list.find((d) => d.isLocal) || null };
    }
    function playback() {
        const s = platform().PlayerAPI.getState?.() || Spicetify.Player.data;
        if (!s?.item) return null;
        const pos = Number(Spicetify.Player.getProgress()) || 0;
        const dur = Number(s.duration) || Number(s.item.duration?.milliseconds) || Number(Spicetify.Player.getDuration()) || 0;
        return {
            key: `${s.item.uri}|${s.item.uid || ""}`, uri: s.item.uri, name: s.item.name || s.item.metadata?.title || s.item.uri,
            provider: s.item.provider || "", paused: !!s.isPaused, pos, dur, bad: pos > (dur || 3600000) + BAD_MS,
            raw: `${s.positionAsOfTimestamp ?? "?"}/${s.timestamp ? Math.round((Date.now() - s.timestamp) / 1000) : "?"}초 전`,
        };
    }

    // 스피커에서 재생하던 기억: { id, name, key, startedAt, at }. Spotify를 껐다 켜도 이어짐
    let seen = null;
    try { seen = JSON.parse(localStorage.getItem(SEEN_KEY)); } catch (e) { /* 무시 */ }
    let savedAt = 0;
    function remember(speaker, song) {
        const now = Date.now();
        if (speaker) seen = { ...(seen || {}), id: speaker.id, name: speaker.name, at: now };
        if (!seen) return;
        const changed = song && seen.key !== song.key;
        // 처음으로 자동재생에 들어가는 순간. 0.4~0.5초 뒤 화면이 스피커를 놓기 전에 위치를 보내 둠
        if (changed && speaker && seen.key && seen.provider !== "autoplay" && song.provider === "autoplay" && !song.paused) prevent(song);
        if (changed) {
            seen.key = song.key;
            // 막 바뀐 순간에는 위치나 길이가 아직 엉뚱할 수 있으므로 말이 되는 값만 씀
            seen.startedAt = !song.bad && song.dur > 0 && song.pos <= song.dur ? now - song.pos : now;
            seen.changedAt = now;
            seen.provider = song.provider;
        } else if (song && speaker && !song.bad && !song.paused && song.dur > 0 && song.pos <= song.dur) {
            seen.startedAt = now - song.pos;
        }
        if (changed || now - savedAt > 20000) {
            savedAt = now;
            try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch (e) { /* 무시 */ }
        }
    }

    // ---------- 스피커에 이동 명령 보내기 ----------
    const token = () => platform().AuthorizationAPI?.getState?.()?.token?.accessToken || platform().Session?.accessToken || "";
    const SP = "https://spclient.wg.spotify.com";
    // PC 앱이 쓰는 스피커 ID는 서버의 ID와 달라서, 서버의 기기 목록에서 이름으로 진짜 ID를 찾아 둠
    const IDS_KEY = "connectKeeper:ids";
    let realIds = {};
    try { realIds = JSON.parse(localStorage.getItem(IDS_KEY)) || {}; } catch (e) { /* 무시 */ }
    let looking = null;
    function lookupIds() {
        looking ||= (async () => {
            const key = token();
            if (!key) throw new Error("토큰 없음");
            let socket;
            try {
                const connection = await new Promise((resolve, reject) => {
                    socket = new WebSocket(`wss://dealer.spotify.com/?access_token=${encodeURIComponent(key)}`);
                    setTimeout(() => reject(new Error("dealer 응답 없음")), 8000);
                    socket.onerror = () => reject(new Error("dealer 연결 실패"));
                    socket.onmessage = (e) => { try { const id = JSON.parse(e.data)?.headers?.["Spotify-Connection-Id"]; if (id) resolve(id); } catch (err) { /* 다음 메시지 */ } };
                });
                // 목록을 받기 위한 숨은 임시 기기. 연결을 닫으면 사라짐
                const me = [...crypto.getRandomValues(new Uint8Array(18))].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 35);
                const res = await fetch(`${SP}/connect-state/v1/devices/hobs_${me}`, {
                    method: "PUT", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-Spotify-Connection-Id": connection },
                    body: JSON.stringify({ member_type: "CONNECT_STATE", device: { device_info: { capabilities: { can_be_player: false, hidden: true, needs_full_player_state: false } } } }),
                });
                if (!res.ok) throw new Error(`기기 목록 ${res.status}`);
                const found = {};
                for (const [id, d] of Object.entries((await res.json())?.devices || {})) if (d?.name) found[d.name] = id;
                realIds = { ...realIds, ...found };
                localStorage.setItem(IDS_KEY, JSON.stringify(realIds));
                record(`서버 기기 목록: ${Object.entries(found).map(([n, id]) => `${n}=${id.slice(0, 8)}`).join(", ") || "비어 있음"}`);
            } finally {
                socket?.close();
            }
        })().catch((e) => record(`서버 기기 목록을 못 받음: ${e?.message || e}`)).finally(() => { looking = null; });
        return looking;
    }
    const statusOf = (r) => Number(r?.code ?? r?.status) || 200;
    // PC가 이미 연결을 놓았으면 PC용 명령은 PC에서만 움직이므로, 스피커를 지정해서 직접 보냄
    const ROUTES = {
        async 화면(target, ms) {
            if (!devices().speaker) return false;
            await platform().PlayerAPI.seekTo(ms);
            return true;
        },
        async 직접(target, ms) {
            let id = realIds[target.name];
            if (!id) id = await lookupIds().then(() => realIds[target.name]);
            if (!id) throw new Error("스피커의 서버 ID를 모름");
            if (!token()) throw new Error("토큰 없음");
            const command_id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
            const res = await fetch(`${SP}/connect-state/v1/player/command/from/${id}/to/${id}`, {
                method: "POST", headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
                body: JSON.stringify({ command: { endpoint: "seek_to", value: ms, logging_params: { command_id } } }),
            });
            if (res.ok) return true;
            const text = await res.text().catch(() => "");
            if (res.status === 404) { delete realIds[target.name]; lookupIds(); }
            throw new Error(`${res.status} ${text.slice(0, 100)}`);
        },
        async 웹(target, ms) {
            const res = await Spicetify.CosmosAsync.put(`https://api.spotify.com/v1/me/player/seek?position_ms=${ms}&device_id=${target.id}`);
            const status = statusOf(res);
            if (status >= 300) throw new Error(String(status));
            return true;
        },
    };
    const healthy = () => { const p = playback(); return !!devices().speaker && !!p && !p.bad && !p.paused; };

    // 자동재생 첫 곡: 스피커가 틀린 시각을 보고하는 때를 사이에 두고 두 번 보냄
    async function prevent(song) {
        const began = Date.now(), base = Math.max(0, Math.min(2000, song.pos)), notes = [];
        for (const at of [0, 300]) {
            await wait(Math.max(0, began + at - Date.now()));
            if (!devices().speaker) { notes.push(`${at}ms엔 이미 놓음`); break; }
            const ms = Math.round(base + Date.now() - began + REACH_MS);
            const t0 = Date.now();
            try { await platform().PlayerAPI.seekTo(ms); notes.push(`${ms}ms 보냄(${Date.now() - t0}ms 걸림)`); } catch (e) { notes.push(`실패 ${e?.message || e}`); }
        }
        await wait(3500);
        const p = playback();
        record(`첫 자동재생 곡 ${song.name}: ${notes.join(", ")} → 4초 뒤 ${healthy() ? "정상" : "이상"} / ${devices().active?.name || "기기 없음"} / ${Math.round((p?.pos || 0) / 100) / 10}초 / 스피커 ID ${String(seen?.id).slice(0, 6)}`);
    }

    let fixing = false;
    let gaveUp = ""; // 끝내 못 고친 곡
    async function fix(song) {
        fixing = true;
        const began = Date.now();
        const target = { id: seen.id, name: seen.name };
        record(`시각 오류 감지: ${song.name} (${song.provider || "?"}) 표시 ${Math.round(song.pos / 1000)}초 / 화면 ${devices().speaker ? "아직 붙어 있음" : "연결 놓음"} → ${target.name}에 위치 다시 알림`);
        const notes = [];
        try {
            for (const name of ["화면", "직접", "직접", "화면", "직접", "웹"]) {
                const now = playback();
                if (healthy() || !now) break;
                if (now.uri !== song.uri && !now.bad && !now.paused) break; // 다른 곡으로 정상적으로 넘어감
                const ms = Math.max(0, Math.min(Date.now() - seen.startedAt + REACH_MS, (now.dur || 1e9) - 5000));
                try {
                    if (!(await ROUTES[name](target, Math.round(ms)))) continue;
                    notes.push(`${name} ${Math.round(ms)}ms`);
                } catch (e) {
                    notes.push(`${name} 실패(${e?.message || e})`);
                    continue;
                }
                const end = Date.now() + 1800;
                while (Date.now() < end && !healthy()) await wait(100);
                // 스피커는 고쳐졌는데 화면이 아직이면 기기 정보를 새로 받음
                if (!healthy()) Promise.resolve().then(() => platform().ConnectDiscoveryAPI?.startActiveDiscovery?.()).catch(() => { /* 무시 */ });
            }
            const p = playback();
            const ok = healthy();
            if (!ok) gaveUp = song.key;
            record(`${ok ? "해결" : "해결 못 함"} (${Date.now() - began}ms) ${notes.join(", ")} → 지금 ${p?.name || "?"} ${Math.round((p?.pos || 0) / 1000)}초 / ${devices().active?.name || "기기 없음"}`);
        } finally {
            fixing = false;
        }
    }

    // ---------- 감시 ----------
    let enabled = localStorage.getItem(STORE_KEY) !== "0";
    const bornAt = Date.now();
    let wasSpeaker = false;
    let lookedAt = 0;
    let lostAt = 0;        // 화면이 스피커를 놓은 시각
    let traced = "";
    // 곡이 바뀐 뒤 몇 초 동안의 값을 한 줄로 남김 (원인 확인용)
    async function trace(key) {
        const rows = [], began = Date.now();
        for (const at of [0, 100, 250, 500, 900, 1500, 3000]) {
            await wait(Math.max(0, began + at - Date.now()));
            const p = playback(), d = devices();
            rows.push(`${Date.now() - began}ms ${d.speaker ? "스피커" : d.active ? "PC" : "없음"} ${p?.key === key ? "" : "다른곡 "}${p?.paused ? "멈춤" : "재생"} ${Math.round((p?.pos || 0) / 100) / 10}/${Math.round((p?.dur || 0) / 1000)} [${p?.raw}]`);
        }
        record(`곡 바뀜: ${playback()?.name || "?"} | ${rows.join(" | ")}`);
    }
    function check() {
        const now = Date.now();
        for (let i = waits.length - 1; i >= 0; i--) if (waits[i].end <= now) waits.splice(i, 1)[0].r();
        if (!enabled) return;
        const song = playback();
        if (!song) return;
        const dev = devices();
        // 로컬파일·LocalCast(AirPlay)는 이 버그와 무관
        if (song.uri.startsWith("spotify:local:") || window.LocalCastAPI?.getState?.()?.casting) return;
        if (wasSpeaker && !dev.speaker) lostAt = now;
        if (dev.speaker && !realIds[dev.speaker.name] && now - lookedAt > 60000) { lookedAt = now; lookupIds(); }
        wasSpeaker = !!dev.speaker;
        const recent = !!seen && now - seen.at < 10000;
        if (dev.speaker || song.bad || recent) remember(dev.speaker, song);
        if (seen && recent && traced !== song.key && seen.changedAt && now - seen.changedAt < 1000 && now - bornAt > 5000) { traced = song.key; trace(song.key); }
        if (now - bornAt < 3000) return; // 막 켰을 때는 화면 정보가 아직 덜 들어옴
        // 곡이 바뀐 직후에 화면이 스피커를 놓고 멈춘 것으로 보이는 경우도 같은 버그 (직접 PC로 옮기면 멈추지 않고 이어짐)
        const dropped = !dev.speaker && song.paused && lostAt > 0 && now - lostAt > 250 && now - lostAt < 20000 && seen?.changedAt > 0 && Math.abs(lostAt - seen.changedAt) < 6000;
        if (!song.bad && !dropped) { if (dev.speaker) gaveUp = ""; return; }
        if (fixing || !seen?.id || gaveUp === song.key || now - seen.at > KEEP_MS) return;
        // 기억이 이 곡 길이보다 오래됐으면 스피커는 이미 다른 곡일 수 있음
        if (song.dur > 0 && now - seen.startedAt > song.dur) return;
        fix(song);
    }

    // 넘어간 직후 0.5초 안에 보내야 화면이 안 끊기므로 변화가 생기는 즉시 확인.
    // 창이 가려져 있으면 일반 타이머는 1분에 한 번까지 느려져서 워커 타이머를 씀
    const run = () => { try { check(); } catch (e) { console.warn(LOG, e); } };
    for (const api of [platform().PlayerAPI, platform().ConnectAPI]) {
        try { (api.getEvents?.() || api._events)?.addListener?.("update", () => { run(); setTimeout(run, 60); }); } catch (e) { /* 타이머로 충분 */ }
    }
    Spicetify.Player.addEventListener?.("songchange", run);
    try {
        const worker = new Worker(URL.createObjectURL(new Blob(["setInterval(() => postMessage(0), 150)"], { type: "text/javascript" })));
        worker.onmessage = run;
        worker.onerror = () => setInterval(run, 150);
    } catch (e) {
        setInterval(run, 150);
    }
    run();
    setTimeout(lookupIds, 4000); // 켤 때마다 최신 ID로
    record(`2.0.3 시작 / 이 컴퓨터 ID ${/^[0-9a-f]{40}$/i.test(devices().local?.id || "") ? "정상" : `특이(${String(devices().local?.id).slice(0, 12)})`}`);

    // ---------- 프로필 메뉴에서 켜고 끄기 ----------
    let tries = 0;
    (function registerMenu() {
        tries += 1;
        const retry = () => { if (tries < 240) setTimeout(registerMenu, 500); };
        if (!(Spicetify.Menu?.Item && Spicetify.ReactJSX?.jsx && Spicetify.ContextMenuV2?.Item && Spicetify.ReactComponent?.MenuItem)) return retry();
        try {
            new Spicetify.Menu.Item("스피커 끊김 방지", enabled, (self) => {
                enabled = !enabled;
                self.setState(enabled);
                try { localStorage.setItem(STORE_KEY, enabled ? "1" : "0"); } catch (e) { /* 무시 */ }
            }).register();
        } catch (e) { retry(); }
    })();
})();
