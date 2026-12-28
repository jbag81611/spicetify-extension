// NAME: 스피커 끊김 방지
// AUTHOR: 지훈
// DESCRIPTION: Connect 스피커(오라스튜디오)에서 플리 마지막 곡·검색한 곡이 끝나고 자동재생으로 넘어갈 때 화면에서 연결이 풀리는 Spotify 버그를 막고, 풀리면 다시 연결합니다.
// VERSION: 1.1.0
//
// 버그(영상으로 확인): 자동재생 곡으로 "저절로" 넘어가는 순간 재생 기기가 이 컴퓨터로 바뀌고, 새 곡이 멈춘 채 4:03:55 같은 엉뚱한 시간으로 보임.
//   - 다음 곡 버튼으로 넘기거나, 플리 앞쪽 곡부터 이어서 들으면 생기지 않음.
// 1) 미리 막기: 스피커로 듣는 중이고 다음 곡이 자동재생이면, 끝나기 직전에 다음 곡 버튼을 대신 누름
// 2) 복구: 그래도 풀리면(위 버그 모습일 때만) 먼저 화면 정보만 새로 받아 보고, 안 되면 재생 위치를 바로잡은 뒤 스피커로 다시 연결
//   - 엉뚱한 위치(4:03:55)를 그대로 스피커에 보내면 스피커가 곡이 끝난 줄 알고 다음 곡을 건너뛰므로 꼭 위치부터 고침
// - 직접 "이 컴퓨터"로 바꾼 경우에는 아무것도 하지 않습니다.
// - 프로필 메뉴 "스피커 끊김 방지"로 켜고 끌 수 있습니다.

(function connectKeeper() {
    "use strict";
    if (!window.Spicetify?.Player?.origin || !Spicetify.Platform?.ConnectAPI || !Spicetify.Platform?.PlayerAPI) {
        setTimeout(connectKeeper, 300);
        return;
    }
    if (window.__connectKeeperLoaded) return;
    window.__connectKeeperLoaded = true;

    const LOG = "[끊김 방지]";
    const STORE_KEY = "connectKeeper:enabled";
    const TICK_MS = 200;
    // 곡 끝나기 이만큼 전에 다음 곡으로 넘김. 명령이 스피커에 닿는 데 0.2~0.4초쯤 걸려 0보다는 커야 함.
    // 너무 늦어서 버그가 나면 LEAD_STEP씩 늘려서 기억함
    const LEAD_MIN = 600;
    const LEAD_MAX = 1200;
    const LEAD_STEP = 200;
    const LEAD_KEY = "connectKeeper:lead";
    const NEAR_END_MS = 8000;      // 끊기기 직전 곡이 끝에서 이 안쪽이었을 때만 버그로 봄
    const SETTLE_MS = 700;         // 끊긴 뒤 화면 정보가 다 바뀔 때까지 기다림
    const RECOVER_GAP_MS = 4000;   // 복구를 연달아 하지 않게
    const MAX_RECOVER = 6;         // 10분에 최대 횟수
    const SLEEP_END_OF_TRACK = 2;  // 취침 타이머 종류: 0 꺼짐, 1 시간, 2 곡 끝
    const MIN_LEFT_MS = 300;       // 이보다 적게 남았으면 이미 넘어가는 중일 수 있어 누르지 않음 (두 곡 넘어가는 것 방지)

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const platform = () => Spicetify.Platform || {};

    // LocalCast 보조 프로그램이 켜져 있으면 LocalCast 폴더의 localcast.log 에도 남김 (문제 확인용)
    function record(msg) {
        console.log(LOG, msg);
        fetch("http://127.0.0.1:8765/log", {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ msg: `${LOG} ${msg}` }),
        }).catch(() => { /* 보조 프로그램이 없으면 무시 */ });
    }

    // ---------- 상태 읽기 ----------
    function activeDevice() {
        const st = platform().ConnectAPI?.state;
        const d = st?.activeDevice || (st?.devices || []).find((x) => x.isActive) || null;
        return d && { id: d.id, name: d.name, local: !!d.isLocal, speaker: !d.isLocal && String(d.type).toLowerCase() === "speaker" };
    }
    function playback() {
        const s = platform().PlayerAPI.getState?.() || Spicetify.Player.data;
        if (!s?.item) return null;
        return {
            uri: s.item.uri, uid: s.item.uid || "", name: s.item.name || s.item.metadata?.title || s.item.uri,
            provider: s.item.provider || "", ctx: s.context?.uri || "", paused: !!s.isPaused,
            sleepAtEnd: s.sleepTimer?.type === SLEEP_END_OF_TRACK, isTrack: !s.item.type || s.item.type === "track",
            pos: Number(Spicetify.Player.getProgress()) || 0, dur: Number(Spicetify.Player.getDuration()) || 0,
        };
    }
    const keyOf = (p) => (p ? `${p.uri}|${p.uid}` : "");
    function readQueue() {
        try { return platform().PlayerAPI.getQueue?.() || null; } catch (e) { return null; }
    }
    // 다음이 자동재생 곡인지. 한 곡만 튼 경우에는 끝날 때까지 다음 목록이 비어 있기도 함
    function nextIsAutoplay() {
        const q = readQueue();
        if (!q || (q.queued || []).length) return false; // 대기열에 넣은 곡이 먼저 나옴
        const next = q.nextUp?.[0];
        return next ? next.provider === "autoplay" : Spicetify.Player.getRepeat() === 0;
    }

    // ---------- 스피커로 다시 연결 ----------
    const isBad = (p) => !!p && p.dur > 0 && p.pos > p.dur + 2000; // 4:03:55 같은 엉뚱한 위치
    async function until(check, ms) {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            if (check()) return true;
            await sleep(150);
        }
        return !!check();
    }
    const onSpeaker = () => { const d = activeDevice(); return !!d && !d.local; };
    async function reconnect(speaker, elapsed) {
        const p = platform();
        const song = playback();
        // 1. 스피커는 계속 재생 중이고 화면만 놓친 경우: 기기 정보를 새로 받으면 끊김 없이 돌아옴
        Promise.resolve().then(() => p.ConnectDiscoveryAPI?.startActiveDiscovery?.()).catch(() => { /* 무시 */ });
        if (await until(onSpeaker, 2000)) {
            await sleep(400);
            if (playback()?.paused) Spicetify.Player.play();
            return "화면만 새로고침";
        }
        // 2. 재생 위치부터 바로잡음
        for (let i = 0; i < 2 && isBad(playback()); i++) {
            const to = Math.min(elapsed(), Math.max(0, (song?.dur || 60000) - 10000));
            if (p.PlayerAPI.seekTo) await Promise.resolve(p.PlayerAPI.seekTo(to)).catch(() => { /* 무시 */ });
            else Spicetify.Player.seek(to);
            await until(() => !isBad(playback()), 900);
        }
        const fixed = !isBad(playback());
        // 3. 스피커로 옮김
        const sender = typeof p.ConnectTransferAPI?.transferPlayback === "function" ? p.ConnectTransferAPI : p.ConnectAPI;
        for (let attempt = 1; attempt <= 2; attempt++) {
            const list = p.ConnectAPI?.state?.devices || [];
            const target = list.find((d) => d.id === speaker.id) || list.find((d) => !d.isLocal && d.name === speaker.name) || speaker;
            await sender.transferPlayback(target.id, { interactionId: "", pageInstanceId: "" });
            if (await until(onSpeaker, 6000)) {
                await sleep(800);
                const now = playback();
                let how = fixed ? "위치 고치고 연결" : "위치를 못 고친 채 연결";
                if (now && song && now.uri !== song.uri && !isBad(now) && now.pos < 2800) {
                    // 그래도 한 곡 건너뛰었으면 되돌림
                    if (p.PlayerAPI.skipToPrevious) await Promise.resolve(p.PlayerAPI.skipToPrevious()).catch(() => { /* 무시 */ });
                    else Spicetify.Player.back();
                    how += `, ${now.name}(으)로 건너뛰어서 ${song.name}(으)로 되돌림`;
                    await sleep(700);
                }
                if (playback()?.paused) Spicetify.Player.play();
                return how;
            }
        }
        return "";
    }

    // ---------- 감시 ----------
    let enabled = true;
    try { enabled = localStorage.getItem(STORE_KEY) !== "0"; } catch (e) { /* 무시 */ }

    let lead = LEAD_MIN;
    try { lead = Math.min(LEAD_MAX, Math.max(LEAD_MIN, Number(localStorage.getItem(LEAD_KEY)) || LEAD_MIN)); } catch (e) { /* 무시 */ }

    let last = null;          // 스피커로 재생 중이던 마지막 모습 { at, device, song }
    let flowedCtx = null;     // 이 플리에서 앞 곡이 저절로 이어져 온 적이 있으면 그 플리 (이때는 버그가 안 생김)
    let skippedFor = "";
    let notedFor = "";
    let recovering = false;
    let recovers = [];

    async function onLost(before) {
        recovering = true;
        const lostAt = Date.now();
        try {
            await sleep(SETTLE_MS);
            const dev = activeDevice();
            const now = playback();
            if (!enabled || !now || (dev && !dev.local)) return;
            // LocalCast가 로컬파일 때문에 PC로 옮긴 것은 정상
            const lc = window.LocalCastAPI?.getState?.();
            if (now.uri.startsWith("spotify:local:") || lc?.busy || lc?.casting) return;
            // 버그 모습: 새 곡이 멈춘 채 엉뚱한 위치로 보이거나, 곡 끝 무렵에 풀리면서 멈춤. (직접 PC로 바꾸면 같은 곡이 계속 재생됨)
            const changed = keyOf(now) !== keyOf(before.song);
            if (!now.paused || !(isBad(now) || (changed && before.nearEnd))) return;
            if (before.preSkipped && lead < LEAD_MAX) {
                lead = Math.min(LEAD_MAX, lead + LEAD_STEP);
                try { localStorage.setItem(LEAD_KEY, String(lead)); } catch (e) { /* 무시 */ }
                record(`미리 넘기기가 늦었음 → 다음부터 ${lead}ms 전에 넘김`);
            }
            recovers = recovers.filter((t) => Date.now() - t < 600000);
            if (recovers.length >= MAX_RECOVER || (recovers.length && Date.now() - recovers[recovers.length - 1] < RECOVER_GAP_MS)) {
                record("연결이 또 풀림 → 반복되어 자동 연결을 쉬어요");
                return;
            }
            recovers.push(Date.now());
            record(`연결 풀림 감지: ${before.song.name} → ${now.name} (표시 시간 ${Math.round(now.pos / 1000)}초) → ${before.device.name} 다시 연결`);
            let ok = await reconnect(before.device, () => Date.now() - lostAt);
            // 다시 붙은 직후에 또 풀리는 경우까지 확인 (이때 하단의 녹색 표시가 사라짐)
            const again = Date.now();
            if (ok && await until(() => !onSpeaker() && isBad(playback()), 2500)) {
                record("붙자마자 또 풀림 → 한 번 더 연결");
                ok = await reconnect(before.device, () => Date.now() - again);
            }
            record(ok ? `다시 연결됨: ${ok} (${Date.now() - lostAt}ms) → 지금 ${playback()?.name || "?"}` : "다시 연결 실패");
            if (!ok) Spicetify.showNotification?.(`${before.device.name}에 다시 연결하지 못했어요`, true);
        } catch (e) {
            record("복구 오류: " + (e?.message || e));
        } finally {
            last = null;
            recovering = false;
        }
    }

    function skipNow(song) {
        const now = playback();
        if (!enabled || recovering || !activeDevice()?.speaker) return;
        const left = now ? now.dur - now.pos : 0;
        if (!now || now.paused || keyOf(now) !== keyOf(song) || left > lead + 1500 || left < MIN_LEFT_MS) { // 그 사이 멈추거나 되감았거나 이미 늦음
            skippedFor = "";
            return;
        }
        record(`${song.name} 끝나기 ${Math.round(left)}ms 전 → 자동재생 곡으로 미리 넘김`);
        // 어느 곡으로 갈지 정해서 보냄. 이미 넘어간 뒤에 닿아도 한 곡을 더 건너뛰지 않음
        const next = readQueue()?.nextUp?.[0];
        const api = platform().PlayerAPI;
        if (next?.uri && api.skipToNext) Promise.resolve(api.skipToNext({ uri: next.uri, uid: next.uid ?? null })).catch(() => Spicetify.Player.next());
        else Spicetify.Player.next();
    }

    function tick() {
        if (!enabled || recovering) return;
        const dev = activeDevice();
        const song = playback();
        if (!song) return;

        if (dev?.speaker) {
            if (last && keyOf(last.song) !== keyOf(song)) {
                // 앞 곡이 끝까지 재생되고 같은 플리 안에서 저절로 넘어온 경우만 안전. 직접 고른 곡이면 다시 위험
                const natural = last.song.dur > 0 && last.song.dur - last.song.pos < 2500 && skippedFor !== keyOf(last.song);
                flowedCtx = natural && song.ctx === last.song.ctx && song.provider !== "queue" ? song.ctx : null;
                skippedFor = "";
            } else if (last && song.pos < last.song.pos - 3000) {
                flowedCtx = null; // 같은 곡을 다시 틀거나 앞으로 되감음
                skippedFor = "";
            }
            last = { at: Date.now(), device: dev, song };

            const left = song.dur - song.pos;
            // 왜 넘겼는지/안 넘겼는지 나중에 확인할 수 있게 곡 끝에서 한 번 남김
            if (!song.paused && song.dur > 20000 && left < 6000 && left > 2000 && notedFor !== keyOf(song)) {
                notedFor = keyOf(song);
                const q = readQueue();
                record(`곡 끝: ${song.name} (${song.provider || "?"}) / 다음 ${q?.nextUp?.[0]?.name || "없음"} (${q?.nextUp?.[0]?.provider || "?"}) / 대기열 ${q?.queued?.length || 0} / 이어 듣기 ${!!(flowedCtx && flowedCtx === song.ctx)} / 반복 ${Spicetify.Player.getRepeat()}${song.sleepAtEnd ? " / 곡 끝 취침" : ""}`);
            }
            // 끝이 가까우면 정확한 시각에 넘기도록 예약
            if (!song.paused && song.isTrack && !song.sleepAtEnd && song.dur > 20000 && left <= lead + 2 * TICK_MS && left > -3000
                && song.provider !== "autoplay" && skippedFor !== keyOf(song)
                && !(flowedCtx && flowedCtx === song.ctx)
                && Spicetify.Player.getRepeat() !== 2 && nextIsAutoplay()) {
                skippedFor = keyOf(song);
                setTimeout(() => skipNow(song), Math.max(0, left - lead));
            }
            return;
        }

        // 스피커로 듣다가 방금 이 컴퓨터(또는 기기 없음)로 바뀜
        if (last && (!dev || dev.local)) {
            const before = { ...last, preSkipped: skippedFor === keyOf(last.song) };
            last = null;
            flowedCtx = null;
            before.nearEnd = before.song.dur > 0 && before.song.dur - before.song.pos < NEAR_END_MS;
            if (Date.now() - before.at < 3000 && !before.song.paused) onLost(before);
        } else if (dev) {
            last = null;
        }
    }
    setInterval(() => { try { tick(); } catch (e) { console.warn(LOG, e); } }, TICK_MS);

    // ---------- 프로필 메뉴 ----------
    let tries = 0;
    (function registerMenu() {
        tries += 1;
        const retry = () => { if (tries < 240) setTimeout(registerMenu, 500); };
        if (!(Spicetify.Menu?.Item && Spicetify.ReactJSX?.jsx && Spicetify.ContextMenuV2?.Item && Spicetify.ReactComponent?.MenuItem)) return retry();
        try {
            new Spicetify.Menu.Item("스피커 끊김 방지", enabled, (self) => {
                enabled = !enabled;
                self.setState(enabled);
                last = null;
                try { localStorage.setItem(STORE_KEY, enabled ? "1" : "0"); } catch (e) { /* 무시 */ }
            }).register();
        } catch (e) { retry(); }
    })();
})();
