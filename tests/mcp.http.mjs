import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { mysqlQuery, closeMysqlPool } from "../server/mysql.mjs";
import { hashPassword } from "../server/accounts.mjs";
import { migrateMysql } from "../scripts/migrations-mysql.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");

test("MCP HTTP : OAuth ChatGPT et jetons Claude coexistent sur MySQL jetable", { timeout: 180000 }, async (t) => {
  assert.equal(process.env.MCP_TEST_DISPOSABLE, "1", "Lancer npm run test:mcp pour créer une base isolée.");
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const callback = "https://chatgpt.com/connector_platform_oauth_redirect";
  const clientId = "gopermis-chatgpt-test", clientSecret = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("base64url");
  const storage = await mkdtemp(join(tmpdir(), "gopermis-mcp-"));
  const adminId = randomUUID(), staffId = randomUUID();
  let app, browser, logs = "";
  const baseEnv = { ...process.env, APP_ORIGIN: origin, STORAGE_DIR: storage,
    MCP_OAUTH_CLIENT_ID: clientId, MCP_OAUTH_CLIENT_SECRET: clientSecret, MCP_OAUTH_REDIRECT_URIS: callback };

  async function stop() {
    if (app && app.exitCode === null && app.signalCode === null) {
      const done = once(app, "exit");
      app.kill("SIGTERM");
      await done;
    }
  }
  async function start(extra = {}) {
    app = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)],
      { env: { ...baseEnv, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
    app.stdout.on("data", (v) => { logs += v; });
    app.stderr.on("data", (v) => { logs += v; });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${origin}/api/health`)).ok) return; } catch {}
      await delay(100);
    }
    throw new Error("Serveur de test MCP indisponible.");
  }
  async function request(path, init = {}, expected = 200) {
    const response = await fetch(origin + path, init);
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    // Ne jamais inclure les corps OAuth réussis (jetons) dans les messages d'échec.
    assert.equal(response.status, expected, `${path} : statut inattendu (${response.status})`);
    return { data, response };
  }
  async function login(email) {
    const { response } = await request("/api/auth/login", { method: "POST", headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ email, password }) });
    return response.headers.get("set-cookie").split(";")[0];
  }
  const api = (path, body, cookie, expected = 200) => request(`/api/${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { cookie, origin, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, expected);
  const rpc = (token, method, params = {}, expected = 200) => request("/api/mcp", {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }, expected);
  const tokenRequest = (params, expected = 200, basic = false) => request("/api/mcp/oauth/token", {
    method: "POST", headers: basic ? { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}` } : {},
    body: new URLSearchParams({ ...(basic ? {} : { client_id: clientId, client_secret: clientSecret }), ...params }),
  }, expected);
  function authParams(scope = "crm.read crm.write") {
    const verifier = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: "code", scope,
      state: "test-state+/é", resource: `${origin}/api/mcp`, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url") });
    return { verifier, params };
  }
  async function consent(cookie, flow = authParams(), scope = "crm.read", extra = {}) {
    const params = new URLSearchParams(flow.params);
    params.set("decision", "allow");
    params.set("granted_scope", scope);
    for (const [k, v] of Object.entries(extra)) params.set(k, v);
    const { data } = await request("/api/mcp/oauth/authorize", { method: "POST", headers: { origin, cookie }, body: params });
    const redirect = new URL(data.redirect);
    assert.equal(redirect.origin + redirect.pathname, callback);
    assert.equal(redirect.searchParams.get("state"), flow.params.get("state"));
    return { ...flow, code: redirect.searchParams.get("code"), redirect };
  }
  const exchange = (flow, extra = {}, expected = 200, basic = false) => tokenRequest({ grant_type: "authorization_code", code: flow.code,
    redirect_uri: callback, code_verifier: flow.verifier, resource: `${origin}/api/mcp`, ...extra }, expected, basic);
  const connect = async (cookie, scope = "crm.read") => (await exchange(await consent(cookie, authParams(), scope))).data;

  try {
    // Migrations réelles et idempotence sur la base vide, sans fixtures métier réelles.
    await migrateMysql();
    await migrateMysql();
    for (const [id, role, email] of [[adminId, "admin", "admin@mcp.test"], [staffId, "staff", "staff@mcp.test"]]) {
      await mysqlQuery("INSERT INTO users (id, first_name, last_name, name, email, password_hash, role, role_preset, is_active) VALUES (?, 'MCP', 'Test', 'MCP Test', ?, ?, ?, 'custom', 1)",
        [id, email, hashPassword(password), role]);
    }
    await mysqlQuery("INSERT INTO user_permissions (id, user_id, permission_name) VALUES (?, ?, 'clients.read')", [randomUUID(), staffId]);
    await start();
    const cookie = await login("admin@mcp.test"), staffCookie = await login("staff@mcp.test");
    const personal = (await api("me/api-tokens", { name: "Claude conservé", scope: "write", expiresInDays: 30 }, cookie, 201)).data;
    let readAccess, writeAccess;

    await t.test("découverte OAuth, challenge HTTP et aucune donnée sans authentification", async () => {
      const { data: metadata } = await request("/.well-known/oauth-authorization-server");
      assert.equal(metadata.issuer, origin);
      assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
      const { data: resource } = await request("/.well-known/oauth-protected-resource/api/mcp");
      assert.equal(resource.resource, `${origin}/api/mcp`);
      assert.deepEqual((await request("/.well-known/oauth-protected-resource")).data, resource);
      for (const method of ["GET", "POST"]) {
        const { response } = await request("/api/mcp", { method }, 401);
        assert.match(response.headers.get("www-authenticate"), /resource_metadata=/);
      }
      await request("/api/mcp", { method: "POST", headers: { origin: "https://intrus.test", authorization: `Bearer ${personal.token}` } }, 403);
      assert.equal((await rpc(personal.token, "initialize", { protocolVersion: "2025-03-26" })).data.result.protocolVersion, "2025-03-26");
    });

    await t.test("consentement : session, origine, URI exacte, PKCE et refus", async () => {
      const flow = authParams();
      await request("/api/mcp/oauth/authorize", { method: "POST", headers: { origin }, body: flow.params }, 401);
      await request("/api/mcp/oauth/authorize", { method: "POST", headers: { origin: "https://intrus.test", cookie }, body: flow.params }, 403);
      for (const [key, value] of [["redirect_uri", "https://intrus.test/callback"], ["client_id", "intrus"],
        ["code_challenge_method", "plain"], ["code_challenge", "short"], ["scope", "admin"], ["resource", "https://intrus.test/api/mcp"]]) {
        const body = new URLSearchParams(flow.params);
        body.set(key, value);
        body.set("decision", "allow");
        await request("/api/mcp/oauth/authorize", { method: "POST", headers: { origin, cookie }, body }, 400);
      }
      const denied = await consent(cookie, flow, "crm.read", { decision: "deny" });
      assert.equal(denied.redirect.searchParams.get("error"), "access_denied");
      assert.equal(denied.code, null);
      const duplicates = new URLSearchParams(flow.params);
      duplicates.append("redirect_uri", "https://intrus.test");
      await request("/api/mcp/oauth/authorize", { method: "POST", headers: { origin, cookie }, body: duplicates }, 400);
    });

    await t.test("échange du code : secret, PKCE, audience, usage unique et expiration", async () => {
      const flow = await consent(cookie);
      await exchange(flow, { client_secret: "incorrect" }, 401);
      await exchange(flow, { code_verifier: randomBytes(32).toString("base64url") }, 400);
      await exchange(flow, { redirect_uri: "https://intrus.test" }, 400);
      await exchange(flow, { resource: "https://intrus.test/api/mcp" }, 400);
      const { data, response } = await exchange(flow, {}, 200, true);
      readAccess = data;
      assert.equal(data.scope, "crm.read");
      assert.equal(response.headers.get("cache-control"), "no-store");
      await exchange(flow, {}, 400);
      const old = await consent(cookie);
      await mysqlQuery("UPDATE mcp_oauth_codes SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE code_hash = ?", [hash(old.code)]);
      await exchange(old, {}, 400);
      const parallel = await consent(cookie);
      const results = await Promise.all([0, 1].map(() => fetch(`${origin}/api/mcp/oauth/token`, { method: "POST", body: new URLSearchParams({
        client_id: clientId, client_secret: clientSecret, grant_type: "authorization_code", code: parallel.code, code_verifier: parallel.verifier, redirect_uri: callback,
      }) })));
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 400]);
    });

    await t.test("MCP : lecture seule imposée, écritures autorisées et annotations", async () => {
      const init = (await rpc(readAccess.access_token, "initialize", { protocolVersion: "2025-06-18" })).data.result;
      assert.equal(init.protocolVersion, "2025-06-18");
      const tools = (await rpc(readAccess.access_token, "tools/list")).data.result.tools;
      assert.equal(tools.length, 6);
      assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
      assert.ok(!(await rpc(readAccess.access_token, "tools/call", { name: "rechercher_eleves" })).data.result.isError);
      assert.equal((await rpc(readAccess.access_token, "tools/call", { name: "creer_eleve", arguments: { prenom: "Refus", nom: "Test", telephone: "0600000011" } })).data.result.isError, true);
      writeAccess = await connect(cookie, "crm.read crm.write");
      assert.equal((await rpc(writeAccess.access_token, "tools/list")).data.result.tools.length, 14);
      const result = (await rpc(writeAccess.access_token, "tools/call", { name: "creer_eleve", arguments: { prenom: "OAuth", nom: "Test", telephone: "0600000022" } })).data.result;
      assert.ok(!result.isError);
      const row = (await mysqlQuery("SELECT source FROM clients WHERE id = ?", [result.structuredContent.eleveId]))[0];
      assert.equal(row.source, "ChatGPT (MCP)");
      const claude = (await rpc(personal.token, "tools/call", { name: "creer_eleve", arguments: { prenom: "Claude", nom: "Test", telephone: "0600000033" } })).data.result;
      assert.ok(!claude.isError);
      assert.equal((await mysqlQuery("SELECT source FROM clients WHERE id = ?", [claude.structuredContent.eleveId]))[0].source, "Claude (MCP)");
    });

    await t.test("contrôles MCP : notifications, JSON invalide, corps volumineux et absence de SSE", async () => {
      for (const body of ["null", "[]", '{"jsonrpc":"2.0","id":{},"method":"ping"}', "{"]) {
        const response = await fetch(`${origin}/api/mcp`, { method: "POST", headers: { authorization: `Bearer ${personal.token}` }, body });
        assert.ok((await response.json()).error);
      }
      await request("/api/mcp", { method: "POST", headers: { authorization: `Bearer ${personal.token}` }, body: "x".repeat(256001) }, 413);
      await request("/api/mcp", { method: "POST", headers: { authorization: `Bearer ${personal.token}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) }, 202);
      await request("/api/mcp", { headers: { authorization: `Bearer ${personal.token}` } }, 405);
    });

    await t.test("permissions et statut du compte revérifiés à chaque appel", async () => {
      const access = await connect(staffCookie, "crm.read crm.write");
      const tools = (await rpc(access.access_token, "tools/list")).data.result.tools;
      assert.ok(tools.some((t) => t.name === "rechercher_eleves"));
      assert.ok(!tools.some((t) => ["planning", "creer_eleve"].includes(t.name)));
      await mysqlQuery("DELETE FROM user_permissions WHERE user_id = ?", [staffId]);
      assert.equal((await rpc(access.access_token, "tools/call", { name: "rechercher_eleves" })).data.result.isError, true);
      await mysqlQuery("UPDATE users SET is_active = 0 WHERE id = ?", [staffId]);
      await rpc(access.access_token, "tools/list", {}, 401);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: access.refresh_token }, 400);
      await mysqlQuery("UPDATE users SET is_active = 1, must_change_password = 1 WHERE id = ?", [staffId]);
      await rpc(access.access_token, "tools/list", {}, 403);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: access.refresh_token }, 400);
    });

    await t.test("renouvellement avec rotation, pas d'élévation des droits, révocation sur réutilisation", async () => {
      await mysqlQuery("UPDATE api_tokens SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE token_hash = ?", [hash(readAccess.access_token)]);
      await rpc(readAccess.access_token, "ping", {}, 401);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: readAccess.refresh_token, scope: "crm.read crm.write" }, 400);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: readAccess.refresh_token, resource: "https://intrus.test" }, 400);
      const refreshed = (await tokenRequest({ grant_type: "refresh_token", refresh_token: readAccess.refresh_token })).data;
      await rpc(refreshed.access_token, "ping");
      await tokenRequest({ grant_type: "refresh_token", refresh_token: readAccess.refresh_token }, 400);
      await rpc(refreshed.access_token, "ping", {}, 401);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: refreshed.refresh_token }, 400);
      assert.equal((await mysqlQuery("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'oauth.refresh_reuse'"))[0].n, 1);
      const expiredAccess = await connect(cookie);
      await mysqlQuery("UPDATE mcp_oauth_grants g JOIN api_tokens t ON t.id = g.token_id SET g.expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 SECOND WHERE t.token_hash = ?", [hash(expiredAccess.access_token)]);
      await rpc(expiredAccess.access_token, "ping", {}, 401);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: expiredAccess.refresh_token }, 400);
    });

    await t.test("révoquer ChatGPT laisse Claude connecté ; révoquer Claude laisse ChatGPT connecté", async () => {
      const [grant] = await mysqlQuery("SELECT id FROM api_tokens WHERE token_hash = ?", [hash(writeAccess.access_token)]);
      const list = (await api("me/api-tokens", undefined, cookie)).data;
      assert.equal(list.find((v) => v.id === grant.id).connection_type, "oauth");
      assert.equal(list.find((v) => v.id === personal.id).connection_type, "personal");
      await api("me/api-tokens/revoke", { id: grant.id }, staffCookie, 403);
      await api("me/api-tokens/revoke", { id: grant.id }, cookie);
      await rpc(writeAccess.access_token, "ping", {}, 401);
      await tokenRequest({ grant_type: "refresh_token", refresh_token: writeAccess.refresh_token }, 400);
      await rpc(personal.token, "ping");
      const other = await connect(cookie);
      const otherPersonal = (await api("me/api-tokens", { name: "Claude secondaire", scope: "read" }, cookie, 201)).data;
      await api("me/api-tokens/revoke", { id: otherPersonal.id }, cookie);
      await rpc(otherPersonal.token, "ping", {}, 401);
      await rpc(other.access_token, "ping");
    });

    await t.test("navigateur : connexion au CRM, consentement par défaut en lecture et section Claude conservée", async () => {
      browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || "/usr/bin/chromium", headless: true, args: ["--no-sandbox"] });
      const page = await browser.newPage();
      await page.route("https://fonts.googleapis.com/**", (route) => route.abort());
      const flow = authParams();
      await page.goto(`${origin}/mcp/authorize?${flow.params}`);
      await page.locator('input[name="identifiant"]').fill("admin@mcp.test");
      await page.locator('input[name="password"]').fill(password);
      await page.getByRole("button", { name: /Se connecter/ }).click();
      await page.getByRole("heading", { name: "Connecter ChatGPT à GoPermis" }).waitFor();
      assert.equal(await page.getByRole("checkbox").isChecked(), false);
      await page.route(`${callback}**`, (route) => route.fulfill({ contentType: "text/plain", body: "Retour ChatGPT simulé pour le test" }));
      await page.getByRole("button", { name: "Autoriser la lecture seule", exact: true }).click();
      await page.waitForURL(`${callback}**`);
      const code = new URL(page.url()).searchParams.get("code");
      assert.equal((await exchange({ ...flow, code })).data.scope, "crm.read");
      await page.goto(origin);
      await page.locator('[title*="Gérer mon profil"]').click();
      await page.getByRole("heading", { name: "Connexions IA (MCP)" }).waitFor();
      assert.equal(await page.getByRole("heading", { name: "Claude Code", exact: true }).count(), 1);
      assert.equal(await page.getByRole("heading", { name: "ChatGPT", exact: true }).count(), 1);
      await browser.close();
      browser = undefined;
    });

    await t.test("sans OAuth configuré, les jetons et outils Claude restent utilisables", async () => {
      await stop();
      await start({ MCP_OAUTH_CLIENT_SECRET: "" });
      await request("/.well-known/oauth-authorization-server", {}, 503);
      const { response } = await request("/api/mcp", {}, 401);
      assert.equal(response.headers.get("www-authenticate"), 'Bearer realm="gopermis-crm"');
      await rpc(personal.token, "initialize", { protocolVersion: "2025-03-26" });
      assert.equal((await rpc(personal.token, "tools/list")).data.result.tools.length, 14);
      await api("me/api-tokens", undefined, cookie);
    });

    assert.ok(!logs.includes(password));
    assert.ok(!logs.includes(clientSecret));
    assert.ok(!logs.includes(readAccess.access_token));
    assert.ok(!logs.includes(personal.token));
  } finally {
    await browser?.close();
    await stop();
    await closeMysqlPool();
    await rm(storage, { recursive: true, force: true });
  }
});
