// NAME: 스피커 끊김 방지
// AUTHOR: 지훈
// DESCRIPTION: Connect 스피커(오라스튜디오)에서 플리 마지막 곡·검색한 곡이 끝나고 자동재생으로 넘어갈 때 화면에서 연결이 풀리는 Spotify 버그를 막고, 풀리면 다시 연결합니다.
// VERSION: 1.0.1
//
// 버그(영상으로 확인): 자동재생 곡으로 "저절로" 넘어가는 순간 재생 기기가 이 컴퓨터로 바뀌고, 새 곡이 멈춘 채 4:03:55 같은 엉뚱한 시간으로 보임.
//   - 다음 곡 버튼으로 넘기거나, 플리 앞쪽 곡부터 이어서 들으면 생기지 않음.
// 1) 미리 막기: 스피커로 듣는 중이고 다음 곡이 자동재생이면, 끝나기 직전에 다음 곡 버튼을 대신 누름
// 2) 복구: 그래도 풀리면(위 버그 모습일 때만) 스피커로 다시 연결하고 이어서 재생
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
    const RECOVER_GAP_MS = 20000;  // 복구를 연달아 하지 않게
    const MAX_RECOVER = 3;         // 10분에 최대 횟수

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
            sleepAtEnd: !!s.sleepTimer && !s.sleepTimer.timestamp, isTrack: !s.item.type || s.item.type === "track",
            pos: Number(Spicetify.Player.getProgress()) || 0, dur: Number(Spicetify.Player.getDuration()) || 0,
        };
    }
    const keyOf = (p) => (p ? `${p.uri}|${p.uid}` : "");
    function nextIsAutoplay() {
        let q = null;
        try { q = platform().PlayerAPI.getQueue?.(); } catch (e) { /* 무시 */ }
        if (!q || (q.queued || []).length) return false; // 대기열에 넣은 곡이 먼저 나옴
        return q.nextUp?.[0]?.provider === "autoplay";
    }

    // ---------- 스피커로 다시 연결 ----------
    async function reconnect(speaker, elapsed) {
        const p = platform();
        const sender = typeof p.ConnectTransferAPI?.transferPlayback === "function" ? p.ConnectTransferAPI : p.ConnectAPI;
        const song = playback();
        for (let attempt = 1; attempt <= 2; attempt++) {
            const list = p.ConnectAPI?.state?.devices || [];
            const target = list.find((d) => d.id === speaker.id) || list.find((d) => !d.isLocal && d.name === speaker.name) || speaker;
            await sender.transferPlayback(target.id, { interactionId: "", pageInstanceId: "" });
            const end = Date.now() + 6000;
            while (Date.now() < end) {
                await sleep(200);
                const a = activeDevice();
                if (a && !a.local) {
                    await sleep(500);
                    // 멈춘 채 엉뚱한 위치(4:03:55)로 넘어왔으면 실제 위치쯤으로 맞추고 이어서 재생
                    const now = playback();
                    if (now && song && now.uri === song.uri) {
                        if (now.dur > 0 && now.pos >= now.dur - 1000) Spicetify.Player.seek(Math.min(elapsed(), Math.max(0, now.dur - 5000)));
                        if (now.paused) { await sleep(200); Spicetify.Player.play(); }
                    }
                    return attempt;
                }
            }
            try { await p.ConnectDiscoveryAPI?.startActiveDiscovery?.(); } catch (e) { /* 무시 */ }
            await sleep(800);
        }
        return 0;
    }

    // ---------- 감시 ----------
    let enabled = true;
    try { enabled = localStorage.getItem(STORE_KEY) !== "0"; } catch (e) { /* 무시 */ }

    let lead = LEAD_MIN;
    try { lead = Math.min(LEAD_MAX, Math.max(LEAD_MIN, Number(localStorage.getItem(LEAD_KEY)) || LEAD_MIN)); } catch (e) { /* 무시 */ }

    let last = null;          // 스피커로 재생 중이던 마지막 모습 { at, device, song }
    let flowedCtx = null;     // 이 플리에서 앞 곡이 저절로 이어져 온 적이 있으면 그 플리 (이때는 버그가 안 생김)
    let skippedFor = "";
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
            // 버그 모습: 곡 끝 무렵에 풀렸고, 새 곡이 멈춘 채로 있음. (직접 PC로 바꾸면 같은 곡이 계속 재생됨)
            const changed = keyOf(now) !== keyOf(before.song);
            const badPos = now.dur > 0 && now.pos > now.dur + 2000;
            if (!now.paused || !(changed || badPos)) return;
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
            const ok = await reconnect(before.device, () => Date.now() - lostAt);
            record(ok ? `다시 연결됨 (${Date.now() - lostAt}ms)` : "다시 연결 실패");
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
        if (!now || now.paused || keyOf(now) !== keyOf(song) || left > lead + 1500) { // 그 사이 멈추거나 되감음
            skippedFor = "";
            return;
        }
        record(`${song.name} 끝나기 ${Math.round(left)}ms 전 → 자동재생 곡으로 미리 넘김`);
        Spicetify.Player.next();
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
            const nearEnd = before.song.dur > 0 && before.song.dur - before.song.pos < NEAR_END_MS;
            if (Date.now() - before.at < 3000 && !before.song.paused && nearEnd) onLost(before);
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
