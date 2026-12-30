// 지훈 가사 동기화 서버 (Cloudflare Workers)
//
//  - 처음 디스코드로 로그인한 계정이 주인이 되고, 그 뒤로 다른 계정은 로그인할 수 없음
//  - 로그인: 기기가 비밀 값을 만들고 그 지문(c)만 브라우저로 넘김 → 디스코드 확인 → 화면의 번호가 기기의 번호와 같으면 "허용"
//    → 기기가 비밀 값을 보여 주고 기기 열쇠를 받아 감. 디스코드 토큰은 계정 확인에만 쓰고 저장하지 않음
//  - 실시간: 기기마다 /live에 웹소켓을 하나 열어 두고, 다른 기기가 바꾸면 "바뀌었다"는 말만 보냄. 내용은 기기가 /sync로 받아 감
//  - 저장: 이름과 값의 목록. 바뀔 때마다 번호(rev)가 올라가고, 기기는 마지막으로 본 번호 뒤의 것만 받아 감
import { DurableObject } from "cloudflare:workers";

const LOGIN_MS = 10 * 60 * 1000;
const MAX_VALUE = 900_000, MAX_BODY = 1_500_000, MAX_ITEMS = 20_000;
const HEX64 = /^[0-9a-f]{64}$/;
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS", "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Max-Age": "86400" };

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const json = (body, status = 200) => Response.json(body, { status, headers: { ...CORS, "Cache-Control": "no-store" } });
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// 기기와 브라우저에 같이 보이는 여섯 자리 번호 (확장도 같은 계산을 함)
const codeOf = (challenge) => String(parseInt(challenge.slice(0, 12), 16) % 1_000_000).padStart(6, "0");

const MARK = `<svg viewBox="6 6 96 96" aria-hidden="true"><path fill="#12343b" d="M0 0h108v108H0z"/><g fill="none" stroke="#e9f3f4" stroke-width="6.5" stroke-linecap="round"><path d="M22.52 42.54A33.5 33.5 0 0 1 78.90 31.58"/><path d="M85.48 65.46A33.5 33.5 0 0 1 29.10 76.42"/></g><g fill="#e9f3f4" stroke="#e9f3f4" stroke-width="2.5" stroke-linejoin="round"><path d="M86.18 26.29L85.36 40.48L71.61 36.87Z"/><path d="M21.82 81.71L22.64 67.52L36.39 71.13Z"/></g><g fill="none" stroke-linecap="round"><path d="M40 42.5H57" stroke="#8fa9ad" stroke-width="6"/><path d="M40 54H68" stroke="#ffd166" stroke-width="7.5"/><path d="M40 65.5H52" stroke="#8fa9ad" stroke-width="6"/></g></svg>`;
function page(title, body, status = 200) {
    return new Response(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title><style>
:root{color-scheme:dark}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101418;color:#e9edf0;font:16px/1.6 system-ui,"Malgun Gothic",sans-serif}
main{box-sizing:border-box;width:min(440px,100%);padding:32px 24px}h1{margin:0 0 12px;font-size:22px;line-height:1.35}p{margin:0 0 16px;color:#aab4bb}
svg{display:block;width:64px;height:64px;margin:0 0 20px;border-radius:16px}.code{margin:20px 0;font-size:44px;font-weight:700;letter-spacing:.12em;font-variant-numeric:tabular-nums;color:#ffd166}
button{min-height:48px;width:100%;border:0;border-radius:12px;background:#ffd166;color:#16191c;font:inherit;font-weight:700;cursor:pointer}button:focus-visible{outline:3px solid #fff;outline-offset:2px}
</style></head><body><main>${MARK}<h1>${escape(title)}</h1>${body}</main></body></html>`, {
        status,
        headers: {
            "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        },
    });
}
const sorry = (text, status = 400) => page("로그인하지 못했어요", `<p>${escape(text)}</p>`, status);

export default {
    fetch(request, env) {
        if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
        // 쓰는 사람이 한 명이라 저장소도 하나
        return env.STORE.get(env.STORE.idFromName("main")).fetch(request);
    },
};

export class Store extends DurableObject {
    constructor(ctx, env) {
        super(ctx, env);
        this.sql = ctx.storage.sql;
        this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS logins (state TEXT PRIMARY KEY, challenge TEXT, device TEXT, ticket TEXT, ok INTEGER DEFAULT 0, at INTEGER);
CREATE TABLE IF NOT EXISTS devices (token TEXT PRIMARY KEY, name TEXT, at INTEGER, seen INTEGER);
CREATE TABLE IF NOT EXISTS items (k TEXT PRIMARY KEY, v TEXT, rev INTEGER, by TEXT);
CREATE INDEX IF NOT EXISTS items_rev ON items (rev);`);
        ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); // 서버를 깨우지 않고 답함
    }
    one(query, ...args) { return this.sql.exec(query, ...args).toArray()[0]; }
    meta(k) { return this.one("SELECT v FROM meta WHERE k = ?", k)?.v ?? null; }
    setMeta(k, v) { this.sql.exec("INSERT INTO meta VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, String(v)); }

    async fetch(request) {
        const url = new URL(request.url), at = `${request.method} ${url.pathname}`;
        try {
            if (at === "GET /") return this.home();
            if (at === "GET /login") return this.login(url);
            if (at === "GET /callback") return await this.callback(url);
            if (at === "POST /approve") return await this.approve(request, url);
            if (at === "POST /token") return await this.token(request);
            const device = await this.device(request);
            if (!device) return json({ error: "login" }, 401);
            if (at === "GET /live") return this.live(request, device);
            if (at === "POST /sync") return await this.sync(request, device);
            if (at === "POST /logout") {
                this.sql.exec("DELETE FROM devices WHERE token = ?", device.token);
                for (const ws of this.ctx.getWebSockets(device.token)) ws.close(4001, "logout");
                return json({ ok: true });
            }
            const song = /^\/song\/([A-Za-z0-9]{22})$/.exec(url.pathname);
            if (song && request.method === "GET") { const row = this.one("SELECT v, rev FROM items WHERE k = ?", `song:${song[1]}`); return json({ rev: row?.rev || 0, value: row?.v ? JSON.parse(row.v) : null }); }
            if (song && request.method === "PUT") {
                const before = this.meta("rev"), rev = this.put(`song:${song[1]}`, JSON.stringify(await this.body(request)), device);
                if (this.meta("rev") !== before) this.tell({ song: song[1] }, device);
                return json({ rev });
            }
            return json({ error: "not found" }, 404);
        } catch (e) {
            if (e instanceof Bad) return json({ error: e.message }, 400);
            console.error(e?.stack || e);
            return json({ error: "server" }, 500);
        }
    }
    async body(request) {
        if (Number(request.headers.get("Content-Length")) > MAX_BODY) throw new Bad("too large");
        const text = await request.text();
        if (text.length > MAX_BODY) throw new Bad("too large");
        try { const v = JSON.parse(text); if (v && typeof v === "object") return v; } catch (e) { /* 아래로 */ }
        throw new Bad("bad json");
    }

    // ---------- 로그인 ----------
    home() {
        if (!this.env.DISCORD_CLIENT_ID || !this.env.DISCORD_CLIENT_SECRET) return page("설정이 더 필요해요", `<p>서버가 아직 못 받은 값: ${["DISCORD_CLIENT_ID", "DISCORD_CLIENT_SECRET"].filter((k) => !this.env[k]).join(", ")}</p><p>Cloudflare의 Settings에서 <b>Build 칸이 아니라 위쪽의 Variables and Secrets</b>에 넣고 Deploy를 눌러 주세요.</p>`);
        return page("동기화 서버가 켜져 있어요", this.meta("owner")
            ? "<p>주인이 정해져 있어서 그 디스코드 계정으로만 로그인할 수 있어요. 로그인은 PC나 폰의 '내 동기화'에서 해요.</p>"
            : "<p>아직 주인이 없어요. PC나 폰의 '내 동기화'에서 처음 로그인한 디스코드 계정이 주인이 돼요.</p>");
    }
    login(url) {
        const challenge = url.searchParams.get("c") || "", device = (url.searchParams.get("n") || "기기").slice(0, 40);
        if (!HEX64.test(challenge)) return sorry("PC나 폰의 '내 동기화'에서 로그인을 눌러 주세요.");
        if (!this.env.DISCORD_CLIENT_ID || !this.env.DISCORD_CLIENT_SECRET) return this.home();
        this.sql.exec("DELETE FROM logins WHERE at < ?", Date.now() - LOGIN_MS);
        if (this.one("SELECT COUNT(*) AS n FROM logins").n > 200) return sorry("로그인 시도가 너무 많아요. 10분 뒤에 다시 해 주세요.", 429);
        const state = random();
        this.sql.exec("INSERT INTO logins (state, challenge, device, at) VALUES (?, ?, ?, ?)", state, challenge, device, Date.now());
        const to = new URL(`${this.env.DISCORD_WEB || "https://discord.com"}/oauth2/authorize`);
        to.search = new URLSearchParams({ client_id: this.env.DISCORD_CLIENT_ID, response_type: "code", redirect_uri: `${url.origin}/callback`, scope: "identify", state });
        return new Response(null, { status: 302, headers: { Location: to.href, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
    }
    async callback(url) {
        const state = url.searchParams.get("state") || "", code = url.searchParams.get("code");
        const row = this.one("SELECT * FROM logins WHERE state = ? AND at > ? AND ticket IS NULL", state, Date.now() - LOGIN_MS);
        if (!row) return sorry("로그인 시간이 지났어요. 처음부터 다시 해 주세요.");
        if (!code) return sorry("디스코드에서 취소했어요.");
        this.sql.exec("UPDATE logins SET ticket = 'used' WHERE state = ?", state);
        const api = this.env.DISCORD_API || "https://discord.com/api/v10";
        const got = await fetch(`${api}/oauth2/token`, {
            method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: this.env.DISCORD_CLIENT_ID, client_secret: this.env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code", code, redirect_uri: `${url.origin}/callback` }),
        });
        if (!got.ok) { console.warn("discord token", got.status); return sorry("디스코드 확인에 실패했어요. Client Secret과 Redirect 주소를 확인해 주세요.", 502); }
        const { access_token } = await got.json();
        const who = await fetch(`${api}/users/@me`, { headers: { Authorization: `Bearer ${access_token}` } });
        if (!who.ok) return sorry("디스코드 계정을 읽지 못했어요.", 502);
        const user = await who.json();
        if (!/^\d{5,25}$/.test(user.id || "")) return sorry("디스코드 계정을 읽지 못했어요.", 502);
        const owner = this.meta("owner");
        if (owner && owner !== user.id) return sorry("이 서버의 주인이 아닌 디스코드 계정이에요.", 403);
        const ticket = random(), name = String(user.global_name || user.username || "").slice(0, 40);
        // PC와 폰에 "누구로 연동 중"인지 보여 주려고
        this.setMeta(`name:${user.id}`, name);
        this.setMeta(`user:${user.id}`, JSON.stringify({ username: String(user.username || "").slice(0, 40), avatar: /^(a_)?[0-9a-f]{32}$/.test(user.avatar || "") ? `${user.id}/${user.avatar}` : "" }));
        this.sql.exec("UPDATE logins SET ticket = ? WHERE state = ?", await sha256(`${ticket}:${user.id}`), state);
        return page("이 기기를 연결할까요?", `<p>${escape(name)} 님, <b>${escape(row.device)}</b>에 보이는 번호가 아래와 같을 때만 허용하세요.</p><div class="code">${codeOf(row.challenge)}</div>
<form method="post" action="/approve"><input type="hidden" name="state" value="${state}"><input type="hidden" name="ticket" value="${ticket}"><input type="hidden" name="user" value="${user.id}"><button>번호가 같아요, 허용</button></form>${owner ? "" : "<p style=\"margin-top:16px\">첫 로그인이라 이 계정이 서버의 주인이 돼요.</p>"}`);
    }
    async approve(request, url) {
        const origin = request.headers.get("Origin");
        if (origin && origin !== "null" && origin !== url.origin) return sorry("다른 곳에서 온 요청이에요.", 403);
        const form = await request.formData(), state = String(form.get("state")), user = String(form.get("user"));
        const ticket = await sha256(`${form.get("ticket")}:${user}`);
        const row = this.one("SELECT * FROM logins WHERE state = ? AND ticket = ? AND ok = 0 AND at > ?", state, ticket, Date.now() - LOGIN_MS);
        const owner = this.meta("owner");
        if (!row || (owner && owner !== user)) return sorry("로그인 시간이 지났어요. 처음부터 다시 해 주세요.");
        if (!owner) this.setMeta("owner", user);
        this.sql.exec("UPDATE logins SET ok = 1 WHERE state = ?", state);
        return page("연결했어요", `<p>이 창을 닫고 ${escape(row.device)}(으)로 돌아가세요.</p>`);
    }
    async token(request) {
        const { secret } = await this.body(request);
        if (!HEX64.test(secret || "")) throw new Bad("bad secret");
        const challenge = await sha256(secret);
        const row = this.one("SELECT * FROM logins WHERE challenge = ? AND ok = 1 AND at > ?", challenge, Date.now() - LOGIN_MS);
        if (!row) return json({ pending: true }, 202);
        this.sql.exec("DELETE FROM logins WHERE challenge = ?", challenge);
        const token = random();
        this.sql.exec("INSERT INTO devices VALUES (?, ?, ?, ?)", await sha256(token), row.device, Date.now(), Date.now());
        return json({ token });
    }
    async device(request) {
        const token = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") || "")?.[1]
            || /^jihoon-sync, ?([0-9a-f]{64})$/.exec(request.headers.get("Sec-WebSocket-Protocol") || "")?.[1]; // 웹소켓은 Authorization을 못 붙임
        const row = token && this.one("SELECT * FROM devices WHERE token = ?", await sha256(token));
        if (row && Date.now() - row.seen > 3600_000) this.sql.exec("UPDATE devices SET seen = ? WHERE token = ?", Date.now(), row.token);
        return row || null;
    }

    // ---------- 실시간 ----------
    live(request, device) {
        if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return json({ error: "websocket" }, 426);
        for (const old of this.ctx.getWebSockets(device.token)) old.close(4000, "new connection"); // 기기마다 하나만
        const [client, server] = Object.values(new WebSocketPair());
        this.ctx.acceptWebSocket(server, [device.token]);
        server.serializeAttachment({ name: device.name, token: device.token });
        this.tellOnline();
        return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": "jihoon-sync" } });
    }
    sockets() { return this.ctx.getWebSockets().filter((ws) => ws.readyState === WebSocket.OPEN); }
    tell(message, from) {
        for (const ws of this.sockets()) {
            if (from && ws.deserializeAttachment()?.token === from.token) continue;
            try { ws.send(JSON.stringify(message)); } catch (e) { /* 끊긴 기기는 다시 이으면서 받아 감 */ }
        }
    }
    online(except) { return [...new Set(this.sockets().filter((ws) => ws !== except).map((ws) => ws.deserializeAttachment()?.name))].sort(); }
    tellOnline(except) { this.tell({ online: this.online(except) }); }
    webSocketMessage() { /* 받을 말이 없음 */ }
    webSocketClose(ws) {
        try { ws.close(1000, "bye"); } catch (e) { /* 이미 닫힘 */ } // 답을 해 줘야 기기가 끊긴 것을 바로 앎
        this.tellOnline(ws);
    }
    webSocketError(ws) { this.tellOnline(ws); }

    // ---------- 저장 ----------
    put(k, v, device) {
        const old = this.one("SELECT v, rev FROM items WHERE k = ?", k);
        if (old && old.v === v) return old.rev;
        if (!old && this.one("SELECT COUNT(*) AS n FROM items").n >= MAX_ITEMS) throw new Bad("full");
        const rev = Number(this.meta("rev") || 0) + 1;
        this.setMeta("rev", rev);
        this.sql.exec("INSERT INTO items VALUES (?, ?, ?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v, rev = excluded.rev, by = excluded.by", k, v, rev, device.name);
        return rev;
    }
    // 보낼 것을 저장하고, since 뒤로 바뀐 설정을 돌려줌 (곡별 싱크는 곡마다 따로 받아 감)
    async sync(request, device) {
        const { since = 0, changes = {} } = await this.body(request);
        const list = Object.entries(changes);
        for (const [k, v] of list) {
            if (k.length > 300 || k.startsWith("song:") || !(v === null || typeof v === "string")) throw new Bad("bad item");
            if (v !== null && v.length > MAX_VALUE) throw new Bad("too large");
        }
        const before = this.meta("rev");
        this.ctx.storage.transactionSync(() => { for (const [k, v] of list) this.put(k, v, device); });
        if (this.meta("rev") !== before) this.tell({ rev: Number(this.meta("rev")) }, device);
        const out = {};
        let size = 0, rev = Number(since) || 0, more = false;
        for (const row of this.sql.exec("SELECT k, v, rev FROM items WHERE rev > ? AND k NOT LIKE 'song:%' ORDER BY rev", rev)) {
            size += (row.v?.length || 0) + row.k.length;
            if (size > 4_000_000 && Object.keys(out).length) { more = true; break; }
            out[row.k] = row.v;
            rev = row.rev;
        }
        if (!more) rev = Math.max(rev, Number(this.meta("rev") || 0));
        return json({ rev, items: out, more, ...this.who(device) });
    }
    who(device) {
        const owner = this.meta("owner"), name = this.meta(`name:${owner}`) || "";
        const devices = this.sql.exec("SELECT DISTINCT name FROM devices WHERE seen > ? ORDER BY name", Date.now() - 30 * 86400_000).toArray().map((d) => d.name);
        return { who: name, me: { name, ...JSON.parse(this.meta(`user:${owner}`) || "{}"), linked: device.at, devices }, online: this.online() };
    }
}
class Bad extends Error {}
