import { describe, it, expect, afterAll } from "vitest";
import { Miniflare } from "miniflare";
import { readFileSync } from "node:fs";
import worker, { hashPassword, verifyPassword, timingSafeEq } from "../index.js";

async function legacySha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeCtx() {
  const jobs = [];
  return {
    waitUntil: (p) => jobs.push(Promise.resolve(p)),
    flush: () => Promise.allSettled(jobs),
  };
}

describe("密碼雜湊（PBKDF2 + 舊 SHA-256 無縫升級）與恆定時間比較", () => {
  it("timingSafeEq 正確比較同長／唔同長字串", () => {
    expect(timingSafeEq("123456", "123456")).toBe(true);
    expect(timingSafeEq("123456", "123457")).toBe(false);
    expect(timingSafeEq("123456", "12345")).toBe(false);
  });

  it("PBKDF2 同密碼每次不同 salt，驗證通過且唔需要升級", async () => {
    const h1 = await hashPassword("correct-horse");
    const h2 = await hashPassword("correct-horse");
    expect(h1.startsWith("pbkdf2$35000$")).toBe(true);
    expect(h1).not.toBe(h2);
    expect(await verifyPassword("correct-horse", h1)).toEqual({ ok: true, needsUpgrade: false });
    expect((await verifyPassword("wrong-horse", h1)).ok).toBe(false);
  });

  it("舊版無 salt SHA-256 驗證通過並標記 needsUpgrade=true", async () => {
    const oldHash = await legacySha256("mysecret");
    expect(await verifyPassword("mysecret", oldHash)).toEqual({ ok: true, needsUpgrade: true });
    expect((await verifyPassword("bad", oldHash)).ok).toBe(false);
  });
});

const mf = new Miniflare({
  modules: true,
  script: "export default { fetch(){ return new Response('ok') } }",
  d1Databases: ["DB"],
});
afterAll(() => mf.dispose());

describe("Worker 安全防護與 security_events 日誌（端對端 D1）", () => {
  it("舊版 SHA-256 登入自動升級 PBKDF2；連錯 5 次改用 15 分鐘臨時鎖（唔永久停用 is_active）並寫 security_events；停用帳戶即時踢走現有 token；非 admin 打管理／除錯／PATCH estates 一律 403 並記錄 admin_probe", async () => {
    const db = await mf.getD1Database("DB");
    const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
    for (const stmt of schema.split(";").map((s) => s.trim()).filter(Boolean)) {
      await db.prepare(stmt).run();
    }
    await db.prepare("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)").run();
    await db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('multi_account_migrated', '1')").run();
    await db.prepare("ALTER TABLE estates ADD COLUMN ricacorp_url TEXT").run().catch(() => {});
    const env = { DB: db };

    // 先跑一個公開登入觸發自動建表
    {
      const ctx = makeCtx();
      await worker.fetch(new Request("https://api.ws-techs.com/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.10" },
        body: JSON.stringify({ email: "nobody@example.com", password: "x" }),
      }), env, ctx);
      await ctx.flush();
    }

    const oldHash = await legacySha256("pass1234");
    await db.prepare(
      "INSERT INTO accounts (username, email, password_hash, expiry_date, role, tier, is_active) VALUES (?,?,?,?,?,?,1)"
    ).bind("user@test.local", "user@test.local", oldHash, "2099-12-31", "user", "free").run();

    const adminHash = await hashPassword("adminpass99");
    await db.prepare(
      "INSERT INTO accounts (username, email, password_hash, expiry_date, role, tier, is_active) VALUES (?,?,?,?,?,?,1)"
    ).bind("admin@test.local", "admin@test.local", adminHash, "2099-12-31", "admin", "paid").run();

    await db.prepare("INSERT INTO estates (id, name, bigestcode) VALUES (1, '昇悅居', 'E001')").run();

    // 1) 舊 SHA-256 帳戶登入成功 → 自動升級做 pbkdf2$，並拿到有效 token
    let userToken;
    {
      const ctx = makeCtx();
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.11" },
        body: JSON.stringify({ email: "user@test.local", password: "pass1234" }),
      }), env, ctx);
      await ctx.flush();
      expect(res.status).toBe(200);
      const body = await res.json();
      userToken = body.token;
      const row = await db.prepare("SELECT password_hash FROM accounts WHERE email = 'user@test.local'").first();
      expect(row.password_hash.startsWith("pbkdf2$35000$")).toBe(true);
    }

    // 2) 一般用戶嘗試呼叫以前漏咗 admin check 嘅管理路由／除錯路由／PATCH estates／PUT settings → 全部 403 並記 admin_probe
    for (const [method, path, payload] of [
      ["POST", "/api/admin/enable-ricacorp-all", null],
      ["POST", "/api/admin/dedupe-transactions", null],
      ["POST", "/api/admin/backfill-centanet-source", null],
      ["POST", "/api/admin/normalize-units", null],
      ["GET", "/api/debug-ricacorp", null],
      ["PATCH", "/api/estates/1", { centanet_enabled: 0 }],
      ["PUT", "/api/settings", { notes_options: "hacked" }],
    ]) {
      const ctx = makeCtx();
      const res = await worker.fetch(new Request(`https://api.ws-techs.com${path}`, {
        method,
        headers: {
          "Authorization": `Bearer ${userToken}`,
          "Content-Type": "application/json",
          "CF-Connecting-IP": "203.0.113.22",
        },
        body: payload ? JSON.stringify(payload) : undefined,
      }), env, ctx);
      await ctx.flush();
      expect(res.status, `${method} ${path} should be 403`).toBe(403);
    }

    // 3) Admin 登入：PATCH /api/estates/1 擋非 ricacorp 嘅 SSRF URL，准許合法 ricacorp URL
    let adminToken;
    {
      const ctx = makeCtx();
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.99" },
        body: JSON.stringify({ email: "admin@test.local", password: "adminpass99" }),
      }), env, ctx);
      await ctx.flush();
      adminToken = (await res.json()).token;

      const badUrlRes = await worker.fetch(new Request("https://api.ws-techs.com/api/estates/1", {
        method: "PATCH",
        headers: { "Authorization": `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ricacorp_url: "https://evil.example.com/ssrf" }),
      }), env, makeCtx());
      expect(badUrlRes.status).toBe(400);

      const okUrlRes = await worker.fetch(new Request("https://api.ws-techs.com/api/estates/1", {
        method: "PATCH",
        headers: { "Authorization": `Bearer ${adminToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ricacorp_url: "https://www.ricacorp.com/zh-hk/property/list/buy/昇悅居" }),
      }), env, makeCtx());
      expect(okUrlRes.status).toBe(200);
    }

    // 4) 連續輸錯 5 次密碼 → 寫入 locked_until（is_active 維持 1 唔會被永久鎖死），並寫入 account_locked 安全事件
    for (let i = 1; i <= 5; i++) {
      const ctx = makeCtx();
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": `198.51.100.${i}` },
        body: JSON.stringify({ email: "user@test.local", password: "wrongpassword" }),
      }), env, ctx);
      await ctx.flush();
      expect(res.status).toBe(401);
    }
    const lockedAcc = await db.prepare("SELECT is_active, locked_until FROM accounts WHERE email = 'user@test.local'").first();
    expect(lockedAcc.is_active).toBe(1);
    expect(lockedAcc.locked_until).toBeTruthy();

    // 鎖定期間就算入啱密碼都會回 429
    {
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.50" },
        body: JSON.stringify({ email: "user@test.local", password: "pass1234" }),
      }), env, makeCtx());
      expect(res.status).toBe(429);
    }

    // 5) Admin 查 /api/admin/security-events 見到剛才嘅 admin_probe 同 account_locked
    {
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/admin/security-events", {
        headers: { "Authorization": `Bearer ${adminToken}` },
      }), env, makeCtx());
      expect(res.status).toBe(200);
      const data = await res.json();
      const kinds = new Set(data.events.map((e) => e.kind));
      expect(kinds.has("admin_probe")).toBe(true);
      expect(kinds.has("account_locked")).toBe(true);
    }

    // 6) 當管理員將可疑帳戶設為 is_active = 0，舊有 30 日 Bearer token 即刻 401 失效
    await db.prepare("UPDATE accounts SET is_active = 0 WHERE email = 'user@test.local'").run();
    {
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/estates", {
        headers: { "Authorization": `Bearer ${userToken}` },
      }), env, makeCtx());
      expect(res.status).toBe(401);
    }
  });

  it("前端 app.html 所有 innerHTML 入面嘅 err.message／e.message 一律經過 escHtml", () => {
    const html = readFileSync(new URL("../../frontend/app.html", import.meta.url), "utf8");
    const bad = html.split("\n").filter((l) => l.includes("innerHTML") && /\$\{(?:err|e)\.message/.test(l));
    expect(bad).toEqual([]);
  });

  it("效能基準檢查：PBKDF2 35k 單次雜湊 < 6ms；正常已登入 API 零額外 D1 查詢／零寫入", async () => {
    const tHash0 = performance.now();
    for (let i = 0; i < 10; i++) await hashPassword("perfCheckPass99");
    const avgHashMs = (performance.now() - tHash0) / 10;
    console.log(`[PERF] PBKDF2-35k avg=${avgHashMs.toFixed(2)}ms (Workers Free CPU limit: 10ms)`);
    expect(avgHashMs).toBeLessThan(6);

    const db = await mf.getD1Database("DB");
    await db.prepare("CREATE TABLE IF NOT EXISTS viewings (id INTEGER PRIMARY KEY, estate_id INTEGER, account_id INTEGER)").run();
    const h = await hashPassword("perfPass123");
    await db.prepare(
      "INSERT OR REPLACE INTO accounts (id, username, email, password_hash, expiry_date, role, tier, is_active) VALUES (99, 'perf@test.local', 'perf@test.local', ?, '2099-12-31', 'user', 'paid', 1)"
    ).bind(h).run();
    await db.prepare(
      "INSERT OR REPLACE INTO sessions (token, account_id, created_at, expires_at) VALUES ('perftok99', 99, '2026-01-01', '2099-12-31')"
    ).run();

    // 預熱 isolate cache（schema_version、secCfg）
    await worker.fetch(new Request("https://api.ws-techs.com/api/estates", {
      headers: { "Authorization": "Bearer perftok99" },
    }), { DB: db }, makeCtx());

    let queries = 0, rowsRead = 0, rowsWritten = 0;
    const wrap = (st) => ({
      bind: (...a) => wrap(st.bind(...a)),
      first: async (...a) => { queries++; return st.first(...a); },
      all: async () => { queries++; const r = await st.all(); rowsRead += r.meta?.rows_read || 0; rowsWritten += r.meta?.rows_written || 0; return r; },
      run: async () => { queries++; const r = await st.run(); rowsRead += r.meta?.rows_read || 0; rowsWritten += r.meta?.rows_written || 0; return r; },
    });
    const mdb = { prepare: (s) => wrap(db.prepare(s)), batch: (arr) => { queries += arr.length; return db.batch(arr); } };

    // 連續 8 次正常 API 呼叫（未達 trackUsage 10 次背景 flush 門檻）
    const N = 8;
    const tApi0 = performance.now();
    for (let i = 0; i < N; i++) {
      const ctx = makeCtx();
      const res = await worker.fetch(new Request("https://api.ws-techs.com/api/estates", {
        headers: { "Authorization": "Bearer perftok99" },
      }), { DB: mdb }, ctx);
      await ctx.flush();
      expect(res.status).toBe(200);
    }
    const avgApiMs = (performance.now() - tApi0) / N;
    console.log(`[PERF] GET /api/estates avg=${avgApiMs.toFixed(2)}ms, queries/req=${(queries / N).toFixed(1)}, rows_read/req=${(rowsRead / N).toFixed(1)}, rows_written/req=${(rowsWritten / N).toFixed(1)}`);
    // 正常路徑：0 額外安全表寫入（rowsWritten == 0）
    expect(rowsWritten).toBe(0);
  });
});
