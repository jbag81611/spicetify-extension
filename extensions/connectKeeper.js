// NAME: Connect Keeper
// AUTHOR: 지훈
// DESCRIPTION: 스피커(Spotify Connect)에서 자동재생 곡으로 넘어갈 때 화면 연결이 풀리는 문제를 스피커 소리는 그대로 둔 채 바로잡음
// VERSION: 2.3.0
//
// 왜 풀리나 (2026-12-28 실제 Aura Studio 5로 확인)
//  - 검색한 곡이나 재생목록 마지막 곡이 끝나고 첫 자동재생 곡으로 넘어가면, 스피커가 곡을 시작한 시각을 4시간쯤 틀리게 보고함.
//  - Spotify 서버와 스피커는 멀쩡히 재생 중인데, PC 화면만 "4시간 전에 끝난 재생"(4:01:25)으로 보고 연결을 놓음.
//  - 이때 스피커에 "지금 위치로 이동" 명령을 한 번 보내면 시각을 제대로 다시 보고하고, PC 화면도 스스로 스피커에 다시 붙음.
//
// 하는 일
//  1) 재생 위치가 곡 길이보다 말도 안 되게 크면(이 버그에서만 나옴) 스피커에 이동 명령을 보냄.
//  2) 고쳐질 때까지(보통 1초 안) 틀린 상태를 화면에 넘기지 않음. 녹색 바·재생 시간·볼륨이 그대로 이어져 보임.
//     Spotify 파일은 안 고치고, 앱 안에서 상태를 전달하는 emit 함수만 감쌈. 6초 안에 못 고치면 진짜 상태를 그대로 보여 줌.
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
    const REACH_MS = 350;        // 명령이 스피커에 닿는 데 걸리는 시간
    const LAG_MS = 500;          // 곡이 바뀌었다는 소식은 실제 시작보다 이만큼 늦게 옴 (정상일 때 0.4~0.6초로 나옴)
    const HOLD_MS = 6000;        // 화면을 붙잡아 두는 최대 시간
    const SUSPECT_MS = 1800;     // 버그인지 확인될 때까지 잠깐 붙잡는 시간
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

    // ---------- 화면 붙잡기 ----------
    // gates: 화면으로 가는 통로. raw = 진짜 최신 상태, shown = 화면에 마지막으로 보낸 상태
    const gates = {};
    let hold = null;      // 붙잡는 중이면 { at, sure, kept }
    let good = null;      // 마지막으로 멀쩡했던 재생 상태
    let onSpeakerAt = 0;  // 마지막으로 스피커가 재생 중이던 시각
    let track = { key: "", at: 0 }; // 지금 곡과 그 곡이 시작된 시각
    // 통로로 들어온 진짜 상태와 화면에 보냈는지를 시간순으로 남김 (확인용)
    let flow = [];
    const brief = (name, d) => name === "볼륨" ? `${Math.round((d?.volume ?? 0) * 100)}%`
        : name === "재생" ? (d?.item ? `${String(d.item.name || "").slice(0, 8)} ${d.isPaused ? "멈춤" : "재생"} ${Math.round((Number(d.positionAsOfTimestamp) || 0) / 100) / 10}` : "곡 없음")
            : connected(d) ? "스피커" : "PC";
    function mark(name, d, how) {
        flow.push({ at: Date.now(), text: `${name}:${brief(name, d)}${how}` });
        if (flow.length > 40) flow.shift();
    }
    const keyOf = (s) => (s?.item ? `${s.item.uri}|${s.item.uid || ""}` : "");
    const masking = () => enabled && !window.LocalCastAPI?.getState?.()?.casting;

    function gate(name, emitter, type, judge) {
        if (typeof emitter?.emit !== "function") return;
        const send = emitter.emit.bind(emitter);
        const g = gates[name] = { raw: null, shown: null, send: (data) => { g.shown = data; return send(type, data); } };
        emitter.emit = (event, data) => {
            if (event !== type) return send(event, data);
            g.raw = data;
            let out = data;
            try { out = judge(data, g); } catch (e) { console.warn(LOG, e); }
            mark(name, data, out === undefined ? "(막음)" : out === data ? "" : "(고쳐 보냄)");
            g.at = Date.now();
            Promise.resolve().then(run);
            return out === undefined ? undefined : g.send(out);
        };
    }
    function startHold(sure) {
        if (!hold) {
            hold = { at: Date.now(), sure: false, volume: volumeBefore() };
            guardLoud(hold.volume);
            // 볼륨 소식은 기기 소식보다 조금 먼저 와서 PC 볼륨이 이미 화면에 나갔을 수 있음 → 스피커 볼륨으로 되돌려 보여줌
            const g = gates.볼륨;
            if (g?.shown && hold.volume !== null && Math.abs((g.shown.volume ?? 0) - hold.volume) > 0.004) g.send({ ...g.shown, volume: hold.volume });
        }
        if (sure) hold.sure = true;
    }
    // 붙잡는 동안 PC가 재생 기기라서, 이때 나온 명령은 PC로 감 (LocalCast가 PC 볼륨을 스피커 볼륨으로 바꿔 버린 적 있음).
    // 볼륨 값은 스피커 것으로 보이게 하고, 명령은 스피커가 돌아온 뒤에 실행함
    // 스피커 볼륨 기록. 넘어가기 직전 0.6초 안의 값은 PC 볼륨이 섞였을 수 있어서 그 전 값을 씀
    const volumes = []; // [{ at, v }] 바뀔 때마다 하나
    function noteVolume(v) {
        if (volumes.length && volumes[volumes.length - 1].v === v) return;
        volumes.push({ at: Date.now(), v });
        if (volumes.length > 30) volumes.shift();
    }
    const volumeBefore = () => (volumes.filter((x) => x.at < Date.now() - 600).pop() || volumes[0])?.v ?? null;
    // 볼륨을 직접 만졌는지: 볼륨 바·음소거·단축키
    let touchedAt = 0;
    const byHand = () => Date.now() - touchedAt < 2500;
    const onVolume = (e) => {
        const key = e.type === "keydown" && ((e.ctrlKey || e.metaKey) && /^Arrow(Up|Down)$/.test(e.key) || /^Audio(Volume|Mute)/.test(e.key || ""));
        if (key || e.target?.closest?.('[class*="volume" i], [data-testid*="volume" i], [aria-label*="볼륨"], [aria-label*="음소거"], [aria-label*="volume" i]')) touchedAt = Date.now();
    };
    for (const type of ["pointerdown", "pointerup", "wheel", "keydown"]) globalThis.document?.addEventListener(type, onVolume, { capture: true, passive: true });
    globalThis.document?.addEventListener("pointermove", (e) => { if (e.buttons) onVolume(e); }, { capture: true, passive: true });
    // 마지막 안전장치: 곡이 바뀐 뒤 6초 동안, 만지지 않았는데 스피커 소리가 커지면 곡 바뀌기 전 볼륨으로 바로 내림
    let setVolumeNow = null, loud = null; // { v: 원래 볼륨, until, sent }
    function guardLoud(v) { if (typeof v === "number") loud = { v: loud && Date.now() < loud.until ? Math.min(v, loud.v) : v, until: Date.now() + 6000, sent: 0 }; }
    function watchLoud(v) {
        if (!loud || hold || Date.now() > loud.until) return;
        if (byHand()) { loud = null; return; }
        if (v <= loud.v + 0.05 || Date.now() - loud.sent < 350 || !setVolumeNow) return;
        loud.sent = Date.now();
        record(`곡이 바뀐 뒤 스피커 볼륨이 ${Math.round(v * 100)}%로 커짐 → ${Math.round(loud.v * 100)}%로 내림`);
        Promise.resolve(setVolumeNow(loud.v)).catch(() => {});
    }
    let seekNow = null; // 이 확장이 쓰는 원래 이동 명령
    function guardVolume(api) {
        let proto = api && Object.getPrototypeOf(api), d = null;
        while (proto && !(d = Object.getOwnPropertyDescriptor(proto, "_volume"))) proto = Object.getPrototypeOf(proto);
        if (!d?.get || !d?.set) return false;
        Object.defineProperty(api, "_volume", {
            configurable: true,
            get() { return hold && hold.volume !== null ? hold.volume : d.get.call(this); },
            set(v) { d.set.call(this, v); },
        });
        return true;
    }
    function defer(api, names) {
        for (const name of names) {
            const original = api?.[name];
            if (typeof original !== "function") continue;
            api[name] = async function (...args) {
                // 붙잡는 동안 손대지 않은 볼륨 명령은 PC 볼륨을 스피커 것으로 잘못 보고 낸 것이라 버림
                if (hold && /Volume$/.test(name) && !byHand()) { record("넘어가는 동안 나온 자동 볼륨 명령을 버림"); return; }
                while (hold) await wait(40);
                return original.apply(this, args);
            };
        }
    }
    function endHold(why) {
        if (!hold) return;
        const took = Date.now() - hold.at, sure = hold.sure;
        hold = null;
        // 그동안 화면에 안 보낸 진짜 상태를 한 번에 보냄
        const vol = gates.볼륨, api = platform().PlaybackAPI;
        if (vol?.raw && vol.shown !== vol.raw && typeof api?.getVolumeInternal === "function") vol.raw = { ...vol.raw, volume: api.getVolumeInternal() };
        for (const [name, g] of Object.entries(gates)) if (g.raw && g.shown !== g.raw) { g.send(g.raw); mark(name, g.raw, "(나중에 보냄)"); }
        const from = Date.now() - took - 2500;
        record(`화면 유지 ${took}ms (${why}${sure ? "" : ", 확인 전"}) 통로: ${flow.filter((f) => f.at >= from).map((f) => `${f.at - (Date.now() - took)} ${f.text}`).join(" | ")}`);
    }
    const connected = (c) => !!c?.activeDevice && !c.activeDevice.isLocal;
    // 틀린 상태를 받으면 "스피커에서 정상 재생 중"인 모습으로 바꿔서 화면에 보냄
    const smooth = (s) => ({
        ...s, positionAsOfTimestamp: Math.max(0, Math.min(Date.now() - track.at, (Number(s.duration) || 1e9) - 1000)), timestamp: Date.now(),
        isPaused: false, isBuffering: false, hasContext: true, speed: good?.speed || 1, restrictions: good?.restrictions || s.restrictions,
    });
    function judgePlayer(s) {
        const p = describe(s);
        const now = Date.now();
        if (masking() && !p) {
            // 넘어가는 순간 곡 정보가 잠깐 비어서 옴. 스피커에서 듣던 중이면 다음 소식이 올 때까지 앞 화면을 둠
            if (good && !(gates.재생?.shown?.isPaused) && now - onSpeakerAt < 10000) { startHold(false); return undefined; }
            return s;
        }
        if (!masking() || p.uri.startsWith("spotify:local:")) return s;
        if (keyOf(s) !== track.key && track.key && !hold && connected(gates.기기?.shown)) guardLoud(volumeBefore());
        if (keyOf(s) !== track.key) track = { key: keyOf(s), at: hold?.nextAt ?? now - LAG_MS };
        const recent = now - onSpeakerAt < 10000;
        if (p.bad && recent && gaveUp !== p.key) { startHold(true); return smooth(s); }
        if (!p.bad && !p.paused) { track.at = now - p.pos; good = s; return s; }
        return hold && p.paused ? smooth(s) : s;
    }
    function judgeDevices(c, g) {
        if (!masking()) return c;
        const now = Date.now(), p = playback();
        if (connected(c)) { if (p && !p.paused) onSpeakerAt = now; return c; }
        if (hold) return undefined;
        // 곡이 바뀌는 때에 스피커를 놓았으면 버그일 수 있으니 확인될 때까지 화면에 안 보냄. 노래 중간에 직접 바꾼 것은 바로 보냄
        const atChange = p && (p.bad || now - track.at < 4000 || (good && good.duration - (now - track.at) < 3000));
        if (connected(g.shown) && atChange && now - onSpeakerAt < 10000) { startHold(p.bad); return undefined; }
        return c;
    }
    // 붙잡은 뒤 PC에서 제대로 재생 중이라는 소식이 왔으면 직접 PC로 바꾼 것
    function movedToPc() {
        const p = playback();
        return !devices().speaker && !!p && !p.bad && !p.paused && gates.재생?.at >= hold.at;
    }
    function watchHold() {
        if (!hold && connected(gates.기기?.raw)) { const v = platform().PlaybackAPI?._volume; if (typeof v === "number" && v >= 0) { watchLoud(v); if (!loud || v <= loud.v + 0.05) noteVolume(v); } }
        if (gates.기기 && connected(gates.기기.raw)) { const p = playback(); if (p && !p.paused && !p.bad) onSpeakerAt = Date.now(); }
        if (!hold) return;
        const took = Date.now() - hold.at;
        // 새 곡 소식 없이 연결만 끊기는 경우도 있음: 직접 PC로 바꿨다면 PC 재생 소식이 바로 오는데 그게 없고, 앞 곡은 이미 끝난 시각임.
        // 스피커는 다음 곡을 재생 중이므로 앞 곡이 끝난 때부터 센 위치를 보냄
        if (!hold.sure && !fixing && took > 400 && !devices().speaker && seen?.id && good && !(gates.재생?.at >= hold.at)) {
            const endAt = track.at + (Number(good.duration) || 0);
            const p = playback();
            if (p && !p.paused && endAt > 0 && Date.now() > endAt + 200 && Date.now() < endAt + 8000 && gaveUp !== p.key) {
                hold.nextAt = seen.startedAt = endAt;
                fix(p);
            }
        }
        if (fixing) hold.sure = true;
        // 통로마다 소식이 따로 오므로 기기 소식을 전하는 통로가 모두 스피커로 돌아온 뒤에 놓음
        const back = healthy() && (connected(gates.녹색바?.raw ?? gates.기기?.raw) || took > 3000);
        if (back) endHold("정상으로 돌아옴");
        else if (hold.sure ? took > HOLD_MS || (!fixing && took > 1500) : took > SUSPECT_MS || (took > 250 && movedToPc())) endHold(hold.sure ? "못 고침" : "버그 아님");
    }

    // ---------- 상태 ----------
    function devices() {
        const st = gates.기기?.raw || platform().ConnectAPI?.state;
        const list = st?.devices || [];
        const active = st?.activeDevice || list.find((d) => d.isActive) || null;
        return { list, active, speaker: active && !active.isLocal ? active : null, local: list.find((d) => d.isLocal) || null };
    }
    function playback() {
        return describe(gates.재생?.raw || platform().PlayerAPI.getState?.() || Spicetify.Player.data);
    }
    function describe(s) {
        if (!s?.item) return null;
        const pos = (Number(s.positionAsOfTimestamp) || 0) + (s.isPaused || !s.timestamp ? 0 : (Date.now() - s.timestamp) * (s.speed ?? 1));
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
        if (changed) {
            seen.key = song.key;
            // 막 바뀐 순간에는 위치나 길이가 아직 엉뚱할 수 있으므로 말이 되는 값만 씀
            seen.startedAt = !song.bad && song.dur > 0 && song.pos <= song.dur && !song.paused ? now - song.pos : hold?.nextAt ?? now - LAG_MS;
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
    // 임시 기기를 자주 등록하면 계정에 이상한 접속으로 보일 수 있어, 모르는 스피커일 때만 찾고 6시간에 한 번을 넘기지 않음
    const ASKED_KEY = "connectKeeper:idsAskedAt";
    function lookupIds() {
        if (!looking) {
            if (Date.now() - (Number(localStorage.getItem(ASKED_KEY)) || 0) < 6 * 3600000) return Promise.resolve();
            try { localStorage.setItem(ASKED_KEY, String(Date.now())); } catch (e) { return Promise.resolve(); }
        }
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
    async function command(target, what) {
        let id = realIds[target.name];
        if (!id) id = await lookupIds().then(() => realIds[target.name]);
        if (!id) throw new Error("스피커의 서버 ID를 모름");
        if (!token()) throw new Error("토큰 없음");
        const command_id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
        const res = await fetch(`${SP}/connect-state/v1/player/command/from/${id}/to/${id}`, {
            method: "POST", headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json" },
            body: JSON.stringify({ command: { ...what, logging_params: { command_id } } }),
        });
        if (res.ok) return true;
        const text = await res.text().catch(() => "");
        if (res.status === 404) { delete realIds[target.name]; try { localStorage.setItem(IDS_KEY, JSON.stringify(realIds)); } catch (e) { /* 무시 */ } lookupIds(); }
        throw new Error(`${res.status} ${text.slice(0, 100)}`);
    }
    // PC가 이미 연결을 놓았으면 PC용 명령은 PC에서만 움직이므로, 스피커를 지정해서 직접 보냄
    const ROUTES = {
        async 화면(target, ms) {
            if (!devices().speaker) return false;
            await (seekNow || ((v) => platform().PlayerAPI.seekTo(v)))(ms);
            return true;
        },
        직접: (target, ms) => command(target, { endpoint: "seek_to", value: ms }),
        async 웹(target, ms) {
            const res = await Spicetify.CosmosAsync.put(`https://api.spotify.com/v1/me/player/seek?position_ms=${ms}&device_id=${target.id}`);
            const status = statusOf(res);
            if (status >= 300) throw new Error(String(status));
            return true;
        },
    };
    const healthy = () => { const p = playback(); return !!devices().speaker && !!p && !p.bad; }; // 고쳐진 뒤 바로 멈춘 것도 정상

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
                    await wait(300);
                    continue;
                }
                const end = Date.now() + 1800;
                while (Date.now() < end && !healthy()) await wait(40);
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
        watchHold();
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
    const devicesAPI = platform().ConnectDevicesAPI || (() => { try { return platform().Registry?.resolve?.(Symbol.for("ConnectDevicesAPI")); } catch (e) { return null; } })();
    const eventsOf = (api) => { try { return api?.getEvents?.() || api?._events || null; } catch (e) { return null; } };
    gate("재생", eventsOf(platform().PlayerAPI), "update", judgePlayer);
    gate("기기", eventsOf(platform().ConnectAPI), "update", judgeDevices);
    if (eventsOf(devicesAPI) !== eventsOf(platform().ConnectAPI)) gate("녹색바", eventsOf(devicesAPI), "update", judgeDevices);
    gate("볼륨", eventsOf(platform().PlaybackAPI), "volume", (v) => (hold ? undefined : v));
    const playerAPI = platform().PlayerAPI;
    if (gates.재생 && gates.기기) {
        if (typeof playerAPI.seekTo === "function") seekNow = playerAPI.seekTo.bind(playerAPI);
        defer(playerAPI, ["play", "pause", "resume", "skipToNext", "skipToPrevious", "seekTo"]);
        if (typeof platform().PlaybackAPI?.setVolume === "function") setVolumeNow = platform().PlaybackAPI.setVolume.bind(platform().PlaybackAPI);
        defer(platform().PlaybackAPI, ["setVolume", "raiseVolume", "lowerVolume"]);
    }
    const volumeSafe = guardVolume(platform().PlaybackAPI);
    if (gates.재생) gates.재생.raw = gates.재생.shown = platform().PlayerAPI.getState?.() || null;
    // 켠 뒤 첫 곡이 끝날 때도 곡 끝인지 알 수 있게 지금 곡을 기억해 둠
    if (gates.재생?.raw) { try { judgePlayer(gates.재생.raw); } catch (e) { /* 다음 소식 때 채워짐 */ } }
    if (gates.기기) gates.기기.raw = gates.기기.shown = platform().ConnectAPI.state || null;
    if (gates.녹색바) gates.녹색바.raw = gates.녹색바.shown = devicesAPI.getConnectState?.() || null;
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
    try { localStorage.removeItem("connectKeeper:soft"); } catch (e) { /* 무시 */ }
    record(`2.3.0 시작 / 화면 통로: ${Object.keys(gates).join(", ") || "없음"}${volumeSafe ? "" : " / 볼륨 값은 못 감쌈"}`);

    // ---------- 켜고 끄기 ("확장 관리" 창의 스위치) ----------
    function toggle() {
        enabled = !enabled;
        try { localStorage.setItem(STORE_KEY, enabled ? "1" : "0"); } catch (e) { /* 무시 */ }
    }
    (window.jihoonExtensions ||= {})["connectKeeper.js"] = { isOn: () => enabled, toggle };
})();
