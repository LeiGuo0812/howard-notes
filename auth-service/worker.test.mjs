import test from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import fs from "node:fs"
import { handle, seal, unseal } from "./worker.mjs"

const origin = "https://login.example.test"
const channel = "c".repeat(43)
const app = {
  clientId: "Iv1.test",
  clientSecret: "server-secret-must-not-leak",
  slug: "howard-notes-test",
}
function environment() {
  const sqlite = new DatabaseSync(":memory:")
  sqlite.exec(fs.readFileSync(new URL("schema.sql", import.meta.url), "utf8"))
  const env = {
    ENCRYPTION_KEY: "a".repeat(43),
    SETUP_KEY: "s".repeat(43),
    OWNER_ID: "50766698",
    OWNER_LOGIN: "LeiGuo0812",
    REPOSITORY: "LeiGuo0812/howard-notes",
    ADMIN_URL: "https://leiguo0812.github.io/howard-notes/admin/",
    DB: {
      prepare(sql) {
        const statement = sqlite.prepare(sql)
        let values = []
        return {
          bind(...args) {
            values = args
            return this
          },
          async first() {
            return statement.get(...values) || null
          },
          async run() {
            const result = statement.run(...values)
            return { meta: { changes: Number(result.changes) } }
          },
        }
      },
    },
  }
  return { env, sqlite }
}
async function configured() {
  const state = environment()
  await state.env.DB.prepare("INSERT INTO app_config (id, encrypted) VALUES (1, ?)")
    .bind(await seal(app, state.env, "config"))
    .run()
  return state
}
async function start(env) {
  const response = await handle(new Request(`${origin}/login?channel=${channel}`), env)
  assert.equal(response.status, 302)
  const authorize = new URL(response.headers.get("Location"))
  assert.equal(authorize.origin, "https://github.com")
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256")
  assert.equal(authorize.searchParams.get("redirect_uri"), `${origin}/oauth/callback`)
  const cookie = response.headers.get("Set-Cookie")
  assert.match(cookie, /HttpOnly; Secure; SameSite=Lax; Path=\//)
  return { authorize, cookie: cookie.split(";")[0] }
}
test("repository authorization guides preserve notes access, support another image repo and never expose credentials", async () => {
  const { env } = await configured()
  const response = await handle(
    new Request(`${origin}/ready?repository=LeiGuo0812/another-images`),
    env,
  )
  const body = await response.text()
  assert.equal(response.status, 200)
  assert.match(body, /howard-notes/)
  assert.match(body, /LeiGuo0812\/another-images/)
  assert.match(body, /https:\/\/github.com\/apps\/howard-notes-test\/installations\/new/)
  assert.ok(!body.includes(app.clientSecret))
  assert.equal(
    (await handle(new Request(`${origin}/ready?repository=${encodeURIComponent("<script>")}`), env))
      .status,
    400,
  )
})
function callback(pending, additions = "code=code-from-github-123") {
  return new Request(
    `${origin}/oauth/callback?state=${pending.authorize.searchParams.get("state")}&${additions}`,
    { headers: { Cookie: pending.cookie } },
  )
}
function upstream({ user = 50766698, push = true, expires = 28800 } = {}) {
  const calls = []
  return {
    calls,
    fetcher: async (url, options) => {
      calls.push({ url, options })
      if (url.endsWith("/access_token"))
        return Response.json({
          access_token: "ghu_mock-short-lived-access",
          token_type: "bearer",
          expires_in: expires,
          refresh_token: "must-not-reach-browser",
        })
      if (url.endsWith("/user")) return Response.json({ id: user, login: "LeiGuo0812" })
      if (url.endsWith("/repos/LeiGuo0812/howard-notes"))
        return Response.json({ permissions: { push } })
      throw new Error(`Unexpected test URL: ${url}`)
    },
  }
}
test("login uses PKCE, encrypted cookie and one-use state; secrets are never in its URL", async () => {
  const { env } = await configured()
  const pending = await start(env)
  const api = upstream()
  const response = await handle(callback(pending), env, api.fetcher)
  assert.equal(response.status, 200)
  const body = await response.text()
  assert.match(body, /ghu_mock-short-lived-access/)
  assert.match(body, /https:\/\/leiguo0812.github.io/)
  assert.ok(!body.includes(app.clientSecret))
  assert.ok(!body.includes("must-not-reach-browser"))
  assert.ok(!body.includes("code-from-github-123"))
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/)
  const verifier = api.calls[0].options.body.get("code_verifier")
  const challenge = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url")
  assert.equal(challenge, pending.authorize.searchParams.get("code_challenge"))
  assert.equal(api.calls[0].options.body.get("client_secret"), app.clientSecret)
  const again = await handle(callback(pending), env, api.fetcher)
  assert.equal(again.status, 400)
  assert.equal(api.calls.length, 3)
})
test("wrong state, missing cookie and tampered cookie cannot exchange a code", async () => {
  const { env } = await configured(),
    pending = await start(env),
    api = upstream()
  for (const request of [
    new Request(callback(pending).url),
    new Request(callback(pending).url.replace("state=", "state=wrong"), {
      headers: { Cookie: pending.cookie },
    }),
    new Request(callback(pending).url, { headers: { Cookie: pending.cookie + "tampered" } }),
  ])
    assert.equal((await handle(request, env, api.fetcher)).status, 400)
  assert.equal(api.calls.length, 0)
})
test("expired requests fail before GitHub and encryption binds the purpose", async () => {
  const { env, sqlite } = await configured(),
    pending = await start(env),
    api = upstream()
  sqlite.exec("UPDATE login_flows SET expires = 1")
  assert.equal((await handle(callback(pending), env, api.fetcher)).status, 400)
  assert.equal(api.calls.length, 0)
  const sealed = await seal({ value: "secret" }, env, "config")
  await assert.rejects(unseal(sealed, env, "flow"))
})
test("other accounts and read-only access cannot obtain editor credentials", async () => {
  for (const options of [{ user: 1234 }, { push: false }]) {
    const { env } = await configured(),
      pending = await start(env),
      api = upstream(options)
    const response = await handle(callback(pending), env, api.fetcher)
    const body = await response.text()
    assert.equal(response.status, 400)
    assert.ok(!body.includes("ghu_mock"))
    assert.ok(body.includes(channel))
  }
})
test("cancelled authorization reports a bounded message and consumes the request", async () => {
  const { env } = await configured(),
    pending = await start(env),
    api = upstream()
  const response = await handle(
    callback(pending, "error=access_denied&error_description=untrusted-text"),
    env,
    api.fetcher,
  )
  const body = await response.text()
  assert.match(body, /取消 GitHub 授权/)
  assert.ok(!body.includes("untrusted-text"))
  assert.equal(api.calls.length, 0)
  assert.equal((await handle(callback(pending), env, api.fetcher)).status, 400)
})
test("GitHub configuration errors are distinguished from an explicit authorization refusal", async () => {
  for (const [code, message] of [
    ["redirect_uri_mismatch", /回调地址不匹配/],
    ["application_suspended", /登录应用已暂停/],
    ["unknown_error", /未完成本次授权/],
    ["", /未完成本次授权/],
  ]) {
    const { env } = await configured()
    const pending = await startResult(env)
    const api = upstream()
    const response = await handle(
      callback(
        pending,
        new URLSearchParams({ error: code, error_description: "untrusted-detail" }),
      ),
      env,
      api.fetcher,
    )
    assert.equal(response.status, 400)
    const payload = await (await handle(resultRequest(env), env)).json()
    assert.match(payload.error, message)
    assert.ok(!payload.error.includes("取消"))
    assert.ok(!payload.error.includes("untrusted-detail"))
    assert.equal(payload.token, undefined)
    assert.equal(api.calls.length, 0)
    assert.equal((await handle(resultRequest(env), env)).status, 403)
  }
})
test("setup requires a secret and same origin before creating a GitHub manifest", async () => {
  const { env } = environment()
  const entry = await handle(new Request(`${origin}/setup`), env)
  assert.equal(entry.headers.get("Referrer-Policy"), "strict-origin")
  const request = (key, requestOrigin = origin) =>
    new Request(`${origin}/setup/start`, {
      method: "POST",
      headers: { Origin: requestOrigin },
      body: new URLSearchParams({ key }),
    })
  assert.equal((await handle(request("wrong"), env)).status, 403)
  assert.equal((await handle(request(env.SETUP_KEY, "https://attacker.test"), env)).status, 403)
  assert.equal((await handle(request(env.SETUP_KEY, "null"), env)).status, 403)
  const response = await handle(request(env.SETUP_KEY), env)
  const body = await response.text()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("Referrer-Policy"), "strict-origin")
  assert.ok(body.includes("contents&quot;:&quot;write"))
  assert.ok(!body.includes(env.SETUP_KEY))
  assert.ok(body.includes("public&quot;:false"))
  assert.ok(body.includes("/github/events&quot;,&quot;active&quot;:false"))
})
test("manifest setup stores only encrypted credentials, checks ownership and cannot replace an app", async () => {
  for (const owner of [1234, 50766698]) {
    const { env, sqlite } = environment()
    const started = await handle(
      new Request(`${origin}/setup/start`, {
        method: "POST",
        headers: { Origin: origin },
        body: new URLSearchParams({ key: env.SETUP_KEY }),
      }),
      env,
    )
    const html = await started.text(),
      state = html.match(/apps\/new\?state=([A-Za-z0-9_-]+)/)[1]
    const response = await handle(
      new Request(`${origin}/setup/callback?state=${state}&code=manifest-code-123`, {
        headers: { Cookie: started.headers.get("Set-Cookie").split(";")[0] },
      }),
      env,
      async () =>
        Response.json({
          owner: { id: owner },
          permissions: { contents: "write", metadata: "read" },
          client_id: app.clientId,
          client_secret: app.clientSecret,
          slug: app.slug,
          pem: "never-store-private-key",
        }),
    )
    const row = sqlite.prepare("SELECT encrypted FROM app_config").get()
    if (owner === 1234) {
      assert.equal(response.status, 400)
      assert.equal(row, undefined)
    } else {
      assert.equal(response.status, 302)
      assert.ok(!row.encrypted.includes(app.clientSecret))
      assert.deepEqual(await unseal(row.encrypted, env, "config"), app)
      const repeated = await handle(
        new Request(`${origin}/setup/start`, {
          method: "POST",
          headers: { Origin: origin },
          body: new URLSearchParams({ key: env.SETUP_KEY }),
        }),
        env,
      )
      assert.equal(repeated.status, 400)
    }
  }
})

const resultSecret = Buffer.alloc(32, 7).toString("base64url")
const resultChannel = Buffer.alloc(32, 9).toString("base64url")
const wrongSecret = Buffer.alloc(32, 11).toString("base64url")
async function secretChallenge(secret = resultSecret) {
  return Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)),
  ).toString("base64url")
}
async function startResult(env, mode = "popup", requestChannel = resultChannel, returnTo) {
  const challenge = await secretChallenge()
  const url = new URL(`${origin}/login`)
  url.search = new URLSearchParams({
    channel: requestChannel,
    challenge,
    mode,
    ...(returnTo !== undefined ? { returnTo } : {}),
  }).toString()
  assert.ok(!url.href.includes(resultSecret))
  const response = await handle(new Request(url), env)
  assert.equal(response.status, 302)
  const authorize = new URL(response.headers.get("Location"))
  assert.equal(authorize.origin, "https://github.com")
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256")
  assert.ok(!authorize.href.includes(resultSecret))
  return {
    authorize,
    cookie: response.headers.get("Set-Cookie").split(";")[0],
    channel: requestChannel,
    challenge,
  }
}
function resultRequest(env, options = {}) {
  const {
    requestOrigin = new URL(env.ADMIN_URL).origin,
    secret = resultSecret,
    requestChannel = resultChannel,
    contentType = "application/json",
    body = JSON.stringify({ channel: requestChannel, secret }),
    endpoint = "/result",
  } = options
  const headers = { "Content-Type": contentType }
  if (requestOrigin !== null) headers.Origin = requestOrigin
  return new Request(`${origin}${endpoint}`, { method: "POST", headers, body })
}
function assertPrivateResponse(response, allowedOrigin = null) {
  assert.equal(response.headers.get("Cache-Control"), "no-store")
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), allowedOrigin)
  assert.notEqual(response.headers.get("Access-Control-Allow-Credentials"), "true")
}
function assertNoCredentials(text) {
  for (const value of [
    "ghu_mock-short-lived-access",
    "must-not-reach-browser",
    app.clientSecret,
    "code-from-github-123",
    resultSecret,
  ])
    assert.ok(!text.includes(value), `Response unexpectedly included ${value}`)
}

test("result-based login starts pending with only a hashed secret and never consumes a pending result", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  const row = sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel)
  assert.equal(row.challenge, pending.challenge)
  assert.equal(row.encrypted, null)
  assert.ok(row.expires > Date.now())
  assert.ok(!JSON.stringify(row).includes(resultSecret))
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await handle(resultRequest(env), env)
    assert.equal(response.status, 202)
    assertPrivateResponse(response, new URL(env.ADMIN_URL).origin)
    assertNoCredentials(await response.text())
    assert.equal(
      sqlite
        .prepare("SELECT count(*) AS count FROM login_results WHERE channel = ?")
        .get(resultChannel).count,
      1,
    )
  }
})

test("popup callback stores an encrypted five-minute result and its HTML contains no token", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  const api = upstream()
  const before = Date.now()
  const response = await handle(callback(pending), env, api.fetcher)
  const after = Date.now()
  assert.equal(response.status, 200)
  const body = await response.text()
  assertNoCredentials(body)
  assert.ok(!body.includes("postMessage"))
  assertPrivateResponse(response)
  assert.match(response.headers.get("Set-Cookie"), /Max-Age=0/)
  const row = sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel)
  assert.ok(row.expires >= before + 300000)
  assert.ok(row.expires <= after + 300000)
  assert.ok(!row.encrypted.includes("ghu_mock"))
  const payload = await unseal(row.encrypted, env, "login-result")
  assert.equal(payload.token, "ghu_mock-short-lived-access")
  assert.equal(payload.login, "LeiGuo0812")
  assert.ok(payload.expiresAt > Date.now())
  assert.ok(!JSON.stringify(payload).includes("must-not-reach-browser"))
  await assert.rejects(unseal(row.encrypted, env, "config"))
  await assert.rejects(unseal(row.encrypted, env, "flow"))
})

test("same-page callback returns only to the fixed admin URL with a non-secret login channel", async () => {
  const { env } = await configured()
  const pending = await startResult(env, "redirect")
  const api = upstream()
  const response = await handle(callback(pending), env, api.fetcher)
  assert.equal(response.status, 302)
  const returned = new URL(response.headers.get("Location"))
  const fixed = new URL(env.ADMIN_URL)
  assert.equal(returned.origin, fixed.origin)
  assert.equal(returned.pathname, fixed.pathname)
  assert.deepEqual([...returned.searchParams], [["login", resultChannel]])
  assert.equal(returned.hash, "")
  assertNoCredentials(returned.href)
  assertNoCredentials(await response.text())
  assertPrivateResponse(response)
})

test("main-site callback preserves its validated article path, query and anchor without exposing credentials", async () => {
  for (const returnTo of [
    "https://leiguo0812.github.io/howard-notes/",
    "https://leiguo0812.github.io/howard-notes/notes/article-one?sort=latest&tag=%E6%8A%80%E6%9C%AF#heading-two",
    "/howard-notes/tags/learning?order=oldest#top",
    "https://leiguo0812.github.io/howard-notes/notes/%E4%B8%AD%E6%96%87#%E7%AB%A0%E8%8A%82",
  ]) {
    const { env } = await configured()
    const pending = await startResult(env, "redirect", resultChannel, returnTo)
    assert.ok(!pending.authorize.href.includes("returnTo"))
    const encryptedFlow = pending.cookie.slice(pending.cookie.indexOf("=") + 1)
    const flow = await unseal(encryptedFlow, env, "flow")
    assert.equal(flow.returnTo, new URL(returnTo, env.ADMIN_URL).href)
    const response = await handle(callback(pending), env, upstream().fetcher)
    assert.equal(response.status, 302)
    const returned = new URL(response.headers.get("Location"))
    const expected = new URL(returnTo, env.ADMIN_URL)
    expected.searchParams.set("login", resultChannel)
    assert.equal(returned.href, expected.href)
    assertNoCredentials(returned.href)
    assertNoCredentials(await response.text())
    const claimed = await handle(resultRequest(env), env)
    assert.equal(claimed.status, 200)
    const credentials = await claimed.json()
    assert.equal(credentials.token, "ghu_mock-short-lived-access")
    assert.ok(credentials.serverTime > 0)
    assert.equal((await handle(resultRequest(env), env)).status, 403)
  }
})

test("declined main-site authorization still returns to the initiating page with a one-use error", async () => {
  const { env } = await configured()
  const returnTo = "https://leiguo0812.github.io/howard-notes/notes/one?view=reading#part-three"
  const pending = await startResult(env, "redirect", resultChannel, returnTo)
  const api = upstream()
  const response = await handle(callback(pending, "error=access_denied"), env, api.fetcher)
  const expected = new URL(returnTo)
  expected.searchParams.set("login", resultChannel)
  assert.equal(response.status, 302)
  assert.equal(response.headers.get("Location"), expected.href)
  assertNoCredentials(expected.href)
  const claimed = await handle(resultRequest(env), env)
  assert.match((await claimed.json()).error, /取消 GitHub 授权/)
  assert.equal(api.calls.length, 0)
  assert.equal((await handle(resultRequest(env), env)).status, 403)
})

test("main-site return scope follows the deployment base for root sites and slashless admin configuration", async () => {
  for (const [adminUrl, returnTo] of [
    ["https://notes.example.test/admin/", "https://notes.example.test/notes/one#chapter"],
    [
      "https://leiguo0812.github.io/howard-notes/admin",
      "https://leiguo0812.github.io/howard-notes/?sort=latest#activity",
    ],
  ]) {
    const { env } = await configured()
    env.ADMIN_URL = adminUrl
    const pending = await startResult(env, "redirect", resultChannel, returnTo)
    const response = await handle(callback(pending), env, upstream().fetcher)
    const expected = new URL(returnTo)
    expected.searchParams.set("login", resultChannel)
    assert.equal(response.status, 302)
    assert.equal(response.headers.get("Location"), expected.href)
    const claimed = await handle(resultRequest(env), env)
    assert.equal(claimed.status, 200)
    assert.equal(claimed.headers.get("Access-Control-Allow-Origin"), new URL(adminUrl).origin)
  }
})

test("external, sibling repository and ambiguous return URLs fail before any login state is created", async () => {
  const { env, sqlite } = await configured()
  const challenge = await secretChallenge()
  for (const returnTo of [
    "https://attacker.test/howard-notes/",
    "//attacker.test/howard-notes/",
    "javascript:alert(1)",
    "http://leiguo0812.github.io/howard-notes/",
    "https://user:pass@leiguo0812.github.io/howard-notes/",
    "https://leiguo0812.github.io/another-repository/",
    "https://leiguo0812.github.io/howard-notes-evil/",
    "/",
    "/howard-notes/../another-repository/",
    "/howard-notes/%2e%2e/another-repository/",
    "/howard-notes/%252e%252e/another-repository/",
    "/howard-notes/%25252e%25252e/another-repository/",
    "/howard-notes/%2fnotes/one",
    "/howard-notes/%252fnotes/one",
    "/howard-notes/%5cnotes/one",
    "/howard-notes/%00notes/one",
    "/howard-notes/\\notes/one",
    "/howard-notes/\nnotes/one",
    "",
    "/howard-notes/" + "x".repeat(2048),
  ]) {
    const login = new URL(`${origin}/login`)
    login.search = new URLSearchParams({
      channel: resultChannel,
      challenge,
      mode: "redirect",
      returnTo,
    }).toString()
    const response = await handle(new Request(login), env)
    assert.equal(response.status, 400, returnTo)
    assert.equal(response.headers.get("Location"), null, returnTo)
    assertNoCredentials(await response.text())
    assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_flows").get().count, 0)
    assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_results").get().count, 0)
  }
})

test("completion revalidates the encrypted return destination instead of trusting stored redirect text", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(
    env,
    "redirect",
    resultChannel,
    "/howard-notes/notes/one#section",
  )
  const flow = await unseal(pending.cookie.slice(pending.cookie.indexOf("=") + 1), env, "flow")
  pending.cookie = `__Host-howard-flow=${await seal(
    { ...flow, returnTo: "https://attacker.test/howard-notes/" },
    env,
    "flow",
  )}`
  const response = await handle(callback(pending), env, upstream().fetcher)
  assert.equal(response.status, 400)
  assert.equal(response.headers.get("Location"), null)
  assertNoCredentials(await response.text())
  assert.equal(
    sqlite.prepare("SELECT encrypted FROM login_results WHERE channel = ?").get(resultChannel)
      .encrypted,
    null,
  )
})

test("the initiating secret retrieves exactly one result and replay is rejected", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  const api = upstream()
  await handle(callback(pending), env, api.fetcher)
  const response = await handle(resultRequest(env), env)
  assert.equal(response.status, 200)
  assertPrivateResponse(response, new URL(env.ADMIN_URL).origin)
  const payload = await response.json()
  assert.equal(payload.type, "howard-github-auth")
  assert.equal(payload.channel, resultChannel)
  assert.equal(payload.token, "ghu_mock-short-lived-access")
  assert.equal(payload.login, "LeiGuo0812")
  assert.ok(payload.expiresAt > Date.now())
  assert.ok(!JSON.stringify(payload).includes("must-not-reach-browser"))
  assert.equal(
    sqlite
      .prepare("SELECT count(*) AS count FROM login_results WHERE channel = ?")
      .get(resultChannel).count,
    0,
  )
  const replay = await handle(resultRequest(env), env)
  assert.equal(replay.status, 403)
  assertNoCredentials(await replay.text())
  assert.equal((await handle(callback(pending), env, api.fetcher)).status, 400)
  assert.equal(api.calls.length, 3)
})

test("concurrent result retrieval has only one winner in real SQLite", async () => {
  const { env } = await configured()
  const pending = await startResult(env)
  await handle(callback(pending), env, upstream().fetcher)
  const responses = await Promise.all(
    Array.from({ length: 8 }, () => handle(resultRequest(env), env)),
  )
  assert.equal(responses.filter((response) => response.status === 200).length, 1)
  assert.equal(responses.filter((response) => response.status === 403).length, 7)
  for (const response of responses) {
    const body = await response.text()
    if (response.status === 200) assert.match(body, /ghu_mock-short-lived-access/)
    else assertNoCredentials(body)
  }
})

test("wrong origins and secrets cannot read or consume a completed result", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  await handle(callback(pending), env, upstream().fetcher)
  const legitimateOrigin = new URL(env.ADMIN_URL).origin
  for (const requestOrigin of [
    null,
    "null",
    "https://attacker.test",
    legitimateOrigin + ".attacker.test",
    legitimateOrigin + "/",
    origin,
  ]) {
    const response = await handle(resultRequest(env, { requestOrigin }), env)
    assert.equal(response.status, 403)
    assertPrivateResponse(response)
    assertNoCredentials(await response.text())
  }
  const wrong = await handle(resultRequest(env, { secret: wrongSecret }), env)
  assert.equal(wrong.status, 403)
  assertNoCredentials(await wrong.text())
  assert.equal(
    sqlite
      .prepare("SELECT count(*) AS count FROM login_results WHERE channel = ?")
      .get(resultChannel).count,
    1,
  )
  assert.equal((await handle(resultRequest(env), env)).status, 200)
})

test("invalid result bodies or content types cannot consume a valid result", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  await handle(callback(pending), env, upstream().fetcher)
  for (const options of [
    { contentType: "text/plain" },
    { contentType: "application/x-www-form-urlencoded" },
    { body: "{" },
    { body: "null" },
    { body: "[]" },
    { body: JSON.stringify({ channel: resultChannel }) },
    { secret: "bad-secret" },
    { requestChannel: "bad-channel" },
    {
      body: JSON.stringify({
        channel: resultChannel,
        secret: resultSecret,
        padding: "x".repeat(1024),
      }),
    },
  ]) {
    const response = await handle(resultRequest(env, options), env)
    assert.equal(response.status, 400)
    assertNoCredentials(await response.text())
  }
  assert.equal(
    sqlite
      .prepare("SELECT count(*) AS count FROM login_results WHERE channel = ?")
      .get(resultChannel).count,
    1,
  )
  assert.equal((await handle(resultRequest(env), env)).status, 200)
})

test("pending and completed result expiry fail without returning credentials", async () => {
  for (const complete of [false, true]) {
    const { env, sqlite } = await configured()
    const pending = await startResult(env)
    if (complete) await handle(callback(pending), env, upstream().fetcher)
    sqlite.prepare("UPDATE login_results SET expires = ? WHERE channel = ?").run(1, resultChannel)
    const response = await handle(resultRequest(env), env)
    assert.equal(response.status, 403)
    assertNoCredentials(await response.text())
  }
})

test("result preflight admits only the admin origin, POST method and content-type header", async () => {
  const { env } = await configured()
  const legitimateOrigin = new URL(env.ADMIN_URL).origin
  const preflight = (requestOrigin, method = "POST", requestHeaders = "content-type") =>
    new Request(`${origin}/result`, {
      method: "OPTIONS",
      headers: {
        Origin: requestOrigin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": requestHeaders,
      },
    })
  const response = await handle(preflight(legitimateOrigin), env)
  assert.equal(response.status, 204)
  assertPrivateResponse(response, legitimateOrigin)
  assert.equal(response.headers.get("Access-Control-Allow-Methods"), "POST")
  assert.equal(response.headers.get("Access-Control-Allow-Headers")?.toLowerCase(), "content-type")
  assert.match(response.headers.get("Vary"), /Origin/i)
  for (const request of [
    preflight("https://attacker.test"),
    preflight("null"),
    preflight(legitimateOrigin, "GET"),
    preflight(legitimateOrigin, "PUT"),
    preflight(legitimateOrigin, "POST", "content-type,authorization"),
    preflight(legitimateOrigin, "POST", "x-custom-header"),
  ]) {
    const denied = await handle(request, env)
    assert.equal(denied.status, 403)
    assert.notEqual(denied.headers.get("Access-Control-Allow-Origin"), "*")
    assert.notEqual(denied.headers.get("Access-Control-Allow-Headers"), "*")
    assertNoCredentials(await denied.text())
  }
})

test("result-based errors remain retrievable once without exposing access or refresh tokens", async () => {
  for (const scenario of [
    { options: { user: 1234 }, message: /所有者/ },
    { options: { push: false }, message: /写入权限/ },
    { options: { expires: 0 }, message: /短期/ },
    { options: { expires: 28801 }, message: /短期/ },
    { cancelled: true, message: /取消 GitHub 授权/ },
  ]) {
    const { env, sqlite } = await configured()
    const pending = await startResult(env, "redirect")
    const api = upstream(scenario.options)
    const completed = await handle(
      callback(
        pending,
        scenario.cancelled
          ? "error=access_denied&error_description=untrusted-text"
          : "code=code-from-github-123",
      ),
      env,
      api.fetcher,
    )
    assert.equal(completed.status, 302)
    assertNoCredentials(completed.headers.get("Location"))
    assertNoCredentials(await completed.text())
    const row = sqlite
      .prepare("SELECT encrypted FROM login_results WHERE channel = ?")
      .get(resultChannel)
    const stored = await unseal(row.encrypted, env, "login-result")
    assert.match(stored.error, scenario.message)
    assert.equal(stored.token, undefined)
    const response = await handle(resultRequest(env), env)
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.type, "howard-github-auth")
    assert.equal(payload.channel, resultChannel)
    assert.match(payload.error, scenario.message)
    assertNoCredentials(JSON.stringify(payload))
    assert.ok(!JSON.stringify(payload).includes("untrusted-text"))
    assert.equal((await handle(resultRequest(env), env)).status, 403)
    if (scenario.cancelled) assert.equal(api.calls.length, 0)
  }
})

test("invalid challenges and transport modes are rejected before creating a pending result", async () => {
  const { env, sqlite } = await configured()
  const validChallenge = await secretChallenge()
  for (const parameters of [
    { challenge: "short", mode: "popup" },
    { challenge: "a".repeat(44), mode: "popup" },
    { challenge: "+".repeat(43), mode: "popup" },
    { challenge: validChallenge, mode: "unsupported" },
    { challenge: validChallenge, mode: "" },
    { challenge: validChallenge, mode: "https://attacker.test/" },
  ]) {
    const url = new URL(`${origin}/login`)
    url.search = new URLSearchParams({ channel: resultChannel, ...parameters }).toString()
    const response = await handle(new Request(url), env)
    assert.equal(response.status, 400)
    assert.equal(response.headers.get("Location"), null)
    assertNoCredentials(await response.text())
  }
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_results").get().count, 0)
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_flows").get().count, 0)
})

test("a repeated channel cannot replace a pending or completed proof-bound result", async () => {
  for (const complete of [false, true]) {
    const { env, sqlite } = await configured()
    const pending = await startResult(env)
    if (complete) await handle(callback(pending), env, upstream().fetcher)
    const previous = sqlite
      .prepare("SELECT * FROM login_results WHERE channel = ?")
      .get(resultChannel)
    const url = new URL(`${origin}/login`)
    url.search = new URLSearchParams({
      channel: resultChannel,
      challenge: await secretChallenge(wrongSecret),
      mode: "redirect",
    }).toString()
    const repeated = await handle(new Request(url), env)
    assert.equal(repeated.status, 400)
    assert.equal(repeated.headers.get("Location"), null)
    assertNoCredentials(await repeated.text())
    assert.deepEqual(
      sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel),
      previous,
    )
    assert.equal((await handle(resultRequest(env, { secret: wrongSecret }), env)).status, 403)
    assert.equal((await handle(resultRequest(env), env)).status, complete ? 200 : 202)
  }
})

test("popup authorization errors expose only a bounded message while their result remains consumable", async () => {
  const { env } = await configured()
  const pending = await startResult(env)
  const api = upstream()
  const response = await handle(
    callback(pending, "error=access_denied&error_description=untrusted-text"),
    env,
    api.fetcher,
  )
  assert.equal(response.status, 400)
  const body = await response.text()
  assert.match(body, /取消 GitHub 授权/)
  assertNoCredentials(body)
  assert.ok(!body.includes("untrusted-text"))
  assert.ok(!body.includes("postMessage"))
  const result = await handle(resultRequest(env), env)
  assert.equal(result.status, 200)
  const payload = await result.json()
  assert.match(payload.error, /取消 GitHub 授权/)
  assert.equal(payload.token, undefined)
  assert.equal(api.calls.length, 0)
})

async function prepareRequest(env, options = {}) {
  return resultRequest(env, {
    endpoint: "/prepare",
    body: JSON.stringify({ channel: resultChannel, challenge: await secretChallenge() }),
    ...options,
  })
}

test("the configured Cloudflare site can prepare, finish and claim a proof-bound login", async () => {
  const { env } = await configured()
  const siteOrigin = "https://howard-notes.howard-notes-login.workers.dev"
  env.ADDITIONAL_ADMIN_URLS = siteOrigin + "/howard-notes/admin/"
  const prepared = await handle(await prepareRequest(env, { requestOrigin: siteOrigin }), env)
  assert.equal(prepared.status, 201)
  assertPrivateResponse(prepared, siteOrigin)
  const returnTo = siteOrigin + "/howard-notes/notes/one?view=reading#chapter"
  const pending = await startResult(env, "redirect", resultChannel, returnTo)
  const response = await handle(callback(pending), env, upstream().fetcher)
  const expected = new URL(returnTo)
  expected.searchParams.set("login", resultChannel)
  assert.equal(response.headers.get("Location"), expected.href)
  const claimed = await handle(resultRequest(env, { requestOrigin: siteOrigin }), env)
  assert.equal(claimed.status, 200)
  assertPrivateResponse(claimed, siteOrigin)
})

test("additional login origins retain repository scope and reject unconfigured sites", async () => {
  for (const returnTo of [
    "https://howard-notes.howard-notes-login.workers.dev/other/notes/one",
    "https://howard-notes.howard-notes-login.workers.dev.attacker.test/howard-notes/",
    "https://unconfigured.workers.dev/howard-notes/",
  ]) {
    const { env } = await configured()
    env.ADDITIONAL_ADMIN_URLS =
      "https://howard-notes.howard-notes-login.workers.dev/howard-notes/admin/"
    const url = new URL(`${origin}/login`)
    url.search = new URLSearchParams({
      channel: resultChannel,
      challenge: await secretChallenge(),
      mode: "redirect",
      returnTo,
    }).toString()
    const response = await handle(new Request(url), env)
    assert.equal(response.status, 400)
  }
})

test("preparing the proof before opening GitHub permits polling without a navigation race", async () => {
  const { env, sqlite } = await configured()
  const response = await handle(await prepareRequest(env), env)
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { ready: true })
  assertPrivateResponse(response, new URL(env.ADMIN_URL).origin)
  const row = sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel)
  assert.equal(row.challenge, await secretChallenge())
  assert.equal(row.encrypted, null)
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_flows").get().count, 0)
  const polled = await handle(resultRequest(env), env)
  assert.equal(polled.status, 202)
  assertNoCredentials(await polled.text())
  assert.deepEqual(
    sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel),
    row,
  )
})

test("a prepared login can finish through popup or same-page return and retrieve the result", async () => {
  for (const mode of ["popup", "redirect"]) {
    const { env } = await configured()
    assert.equal((await handle(await prepareRequest(env), env)).status, 201)
    const pending = await startResult(env, mode)
    const response = await handle(callback(pending), env, upstream().fetcher)
    assert.equal(response.status, mode === "popup" ? 200 : 302)
    assertNoCredentials(await response.text())
    const result = await handle(resultRequest(env), env)
    assert.equal(result.status, 200)
    assert.equal((await result.json()).token, "ghu_mock-short-lived-access")
  }
})

test("duplicate prepares cannot replace pending or completed login results", async () => {
  for (const complete of [false, true]) {
    const { env, sqlite } = await configured()
    assert.equal((await handle(await prepareRequest(env), env)).status, 201)
    if (complete) {
      const pending = await startResult(env)
      await handle(callback(pending), env, upstream().fetcher)
    }
    const previous = sqlite
      .prepare("SELECT * FROM login_results WHERE channel = ?")
      .get(resultChannel)
    for (const challenge of [await secretChallenge(), await secretChallenge(wrongSecret)]) {
      const response = await handle(
        await prepareRequest(env, { body: JSON.stringify({ channel: resultChannel, challenge }) }),
        env,
      )
      assert.equal(response.status, 409)
      assertNoCredentials(await response.text())
      assert.deepEqual(
        sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel),
        previous,
      )
    }
    assert.equal((await handle(resultRequest(env), env)).status, complete ? 200 : 202)
  }
})

test("preparation rejects wrong origins and malformed inputs before allocating any login state", async () => {
  const { env, sqlite } = await configured()
  for (const requestOrigin of [null, "null", "https://attacker.test", origin]) {
    const response = await handle(await prepareRequest(env, { requestOrigin }), env)
    assert.equal(response.status, 403)
    assertPrivateResponse(response)
    assertNoCredentials(await response.text())
  }
  for (const options of [
    { contentType: "text/plain" },
    { body: "{" },
    { body: "null" },
    { body: "[]" },
    { body: JSON.stringify({ channel: resultChannel }) },
    { body: JSON.stringify({ channel: "short", challenge: await secretChallenge() }) },
    { body: JSON.stringify({ channel: resultChannel, challenge: "short" }) },
    {
      body: JSON.stringify({
        channel: resultChannel,
        challenge: await secretChallenge(),
        padding: "x".repeat(1024),
      }),
    },
  ]) {
    const response = await handle(await prepareRequest(env, options), env)
    assert.equal(response.status, 400)
    assertNoCredentials(await response.text())
  }
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_results").get().count, 0)
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM login_flows").get().count, 0)
})

test("prepare preflight is restricted to the admin origin and JSON POSTs", async () => {
  const { env } = await configured()
  const allowedOrigin = new URL(env.ADMIN_URL).origin
  const makeRequest = (requestOrigin, method = "POST", requestedHeaders = "content-type") =>
    new Request(`${origin}/prepare`, {
      method: "OPTIONS",
      headers: {
        Origin: requestOrigin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": requestedHeaders,
      },
    })
  const allowed = await handle(makeRequest(allowedOrigin), env)
  assert.equal(allowed.status, 204)
  assertPrivateResponse(allowed, allowedOrigin)
  assert.equal(allowed.headers.get("Access-Control-Allow-Methods"), "POST")
  for (const request of [
    makeRequest("https://attacker.test"),
    makeRequest(allowedOrigin, "GET"),
    makeRequest(allowedOrigin, "POST", "content-type,authorization"),
  ]) {
    const response = await handle(request, env)
    assert.equal(response.status, 403)
    assertNoCredentials(await response.text())
  }
})

test("matching pending GET login retries preserve the proof while completed results reject a new flow", async () => {
  const { env, sqlite } = await configured()
  await handle(await prepareRequest(env), env)
  const previous = sqlite
    .prepare("SELECT * FROM login_results WHERE channel = ?")
    .get(resultChannel)
  const pending = await startResult(env)
  await startResult(env)
  assert.deepEqual(
    sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel),
    previous,
  )
  await handle(callback(pending), env, upstream().fetcher)
  const completed = sqlite
    .prepare("SELECT * FROM login_results WHERE channel = ?")
    .get(resultChannel)
  const url = new URL(`${origin}/login`)
  url.search = new URLSearchParams({
    channel: resultChannel,
    challenge: await secretChallenge(),
    mode: "popup",
  }).toString()
  const again = await handle(new Request(url), env)
  assert.equal(again.status, 400)
  assertNoCredentials(await again.text())
  assert.deepEqual(
    sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel),
    completed,
  )
  assert.equal((await handle(resultRequest(env), env)).status, 200)
})

test("a later callback from a pending retry cannot replace the first completed result", async () => {
  const { env, sqlite } = await configured()
  const first = await startResult(env)
  const retry = await startResult(env)
  assert.equal((await handle(callback(first), env, upstream().fetcher)).status, 200)
  const completed = sqlite
    .prepare("SELECT * FROM login_results WHERE channel = ?")
    .get(resultChannel)
  const late = await handle(callback(retry), env, upstream().fetcher)
  assert.equal(late.status, 400)
  assertNoCredentials(await late.text())
  assert.deepEqual(
    sqlite.prepare("SELECT * FROM login_results WHERE channel = ?").get(resultChannel),
    completed,
  )
  const result = await handle(resultRequest(env), env)
  assert.equal(result.status, 200)
  assert.equal((await result.json()).token, "ghu_mock-short-lived-access")
})

test("result delivery adds a fresh server clock and overrides a stored timestamp", async (t) => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  await handle(callback(pending), env, upstream().fetcher)
  const row = sqlite
    .prepare("SELECT encrypted FROM login_results WHERE channel = ?")
    .get(resultChannel)
  const stored = await unseal(row.encrypted, env, "login-result")
  sqlite
    .prepare("UPDATE login_results SET encrypted = ? WHERE channel = ?")
    .run(await seal({ ...stored, serverTime: 1 }, env, "login-result"), resultChannel)
  const deliveredAt = Date.now() + 2000
  t.mock.method(Date, "now", () => deliveredAt)
  const response = await handle(resultRequest(env), env)
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.serverTime, deliveredAt)
  assert.equal(payload.expiresAt, stored.expiresAt)
  assert.ok(payload.expiresAt > payload.serverTime)
  assert.ok(payload.expiresAt - payload.serverTime <= 28800000)
  assert.equal(payload.channel, resultChannel)
})

test("an access token that expires before result delivery is consumed without exposing credentials", async (t) => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  await handle(callback(pending), env, upstream({ expires: 1 }).fetcher)
  const row = sqlite
    .prepare("SELECT encrypted, expires FROM login_results WHERE channel = ?")
    .get(resultChannel)
  const stored = await unseal(row.encrypted, env, "login-result")
  const deliveredAt = stored.expiresAt + 1
  assert.ok(row.expires > deliveredAt)
  t.mock.method(Date, "now", () => deliveredAt)
  const response = await handle(resultRequest(env), env)
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.type, "howard-github-auth")
  assert.equal(payload.channel, resultChannel)
  assert.equal(payload.serverTime, deliveredAt)
  assert.match(payload.error, /登录凭据已过期/)
  assert.equal(payload.token, undefined)
  assertNoCredentials(JSON.stringify(payload))
  assert.equal((await handle(resultRequest(env), env)).status, 403)
})

test("owner and repository validation time is not added to the GitHub token lifetime", async (t) => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  const api = upstream()
  const exchangeAt = Date.now()
  let serverClock = exchangeAt
  t.mock.method(Date, "now", () => serverClock)
  const fetcher = async (...args) => {
    const response = await api.fetcher(...args)
    serverClock += 2000
    return response
  }
  const response = await handle(callback(pending), env, fetcher)
  assert.equal(response.status, 200)
  const row = sqlite
    .prepare("SELECT encrypted FROM login_results WHERE channel = ?")
    .get(resultChannel)
  const stored = await unseal(row.encrypted, env, "login-result")
  assert.equal(serverClock, exchangeAt + 6000)
  assert.equal(stored.expiresAt, exchangeAt + 28800000)
  const delivered = await (await handle(resultRequest(env), env)).json()
  assert.equal(delivered.serverTime, serverClock)
  assert.equal(delivered.expiresAt - delivered.serverTime, 28794000)
})

test("OAuth identity and repository reads start together and neither can release credentials alone", async () => {
  const { env, sqlite } = await configured()
  const pending = await startResult(env)
  const api = upstream()
  let releaseIdentity,
    releaseAccess,
    bothStarted,
    finished = false,
    timer
  const identityGate = new Promise((resolve) => (releaseIdentity = resolve))
  const accessGate = new Promise((resolve) => (releaseAccess = resolve))
  const started = new Set()
  const parallel = new Promise((resolve) => (bothStarted = resolve))
  const fetcher = async (url, options) => {
    const response = await api.fetcher(url, options)
    if (url.endsWith("/user")) {
      started.add("identity")
      if (started.size === 2) bothStarted()
      await identityGate
    } else if (url.endsWith("/repos/LeiGuo0812/howard-notes")) {
      started.add("access")
      if (started.size === 2) bothStarted()
      await accessGate
    }
    return response
  }
  const callbackResult = handle(callback(pending), env, fetcher).then((response) => {
    finished = true
    return response
  })
  try {
    await Promise.race([
      parallel,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("GitHub reads did not start together")), 1000)
      }),
    ])
    clearTimeout(timer)
    releaseAccess()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(finished, false)
    assert.equal(
      sqlite.prepare("SELECT encrypted FROM login_results WHERE channel = ?").get(resultChannel)
        .encrypted,
      null,
    )
    releaseIdentity()
    assert.equal((await callbackResult).status, 200)
    const credentials = await (await handle(resultRequest(env), env)).json()
    assert.equal(credentials.login, "LeiGuo0812")
    assert.equal(credentials.token, "ghu_mock-short-lived-access")
    assert.equal(api.calls.length, 3)
  } finally {
    clearTimeout(timer)
    releaseIdentity()
    releaseAccess()
    await callbackResult
  }
})

test("concurrent OAuth checks retain identity-before-repository errors and never release a rejected token", async () => {
  for (const value of [
    {
      userError: "身份接口暂时无法连接。",
      accessError: "仓库接口暂时无法连接。",
      expected: /身份接口/,
    },
    { user: 1234, accessError: "仓库接口暂时无法连接。", expected: /仅允许博客所有者/ },
    { accessError: "仓库接口暂时无法连接。", expected: /仓库接口/ },
    { push: false, expected: /写入权限/ },
  ]) {
    const { env } = await configured()
    const pending = await startResult(env)
    const api = upstream(value)
    const fetcher = (url, options) => {
      if (url.endsWith("/user") && value.userError) throw new Error(value.userError)
      if (url.endsWith("/repos/LeiGuo0812/howard-notes") && value.accessError)
        throw new Error(value.accessError)
      return api.fetcher(url, options)
    }
    assert.equal((await handle(callback(pending), env, fetcher)).status, 400)
    const payload = await (await handle(resultRequest(env), env)).json()
    assert.match(payload.error, value.expected)
    assert.equal(payload.token, undefined)
    assertNoCredentials(JSON.stringify(payload))
  }
})

test("explicit login asks for an account and concurrent tabs keep independent single-use cookies", async () => {
  const { env } = await configured()
  const a = await startResult(env, "redirect", "a".repeat(43))
  const b = await startResult(env, "redirect", "b".repeat(43))
  assert.equal(a.authorize.searchParams.get("prompt"), "select_account")
  assert.equal(a.authorize.searchParams.has("login"), false)
  const first = a.cookie.split("=")[0],
    second = b.cookie.split("=")[0]
  assert.notEqual(first, second)
  const jar = a.cookie + "; " + b.cookie
  const api = upstream()
  const malformed = await handle(
    new Request(origin + "/oauth/callback?state=broken", { headers: { cookie: jar } }),
    env,
    api.fetcher,
  )
  assert.equal(malformed.status, 400)
  assert.equal(malformed.headers.has("Set-Cookie"), false)
  const denied = await handle(
    callback({ ...b, cookie: jar }, "error=access_denied"),
    env,
    api.fetcher,
  )
  assert.equal(denied.status, 302)
  assert.equal(denied.headers.get("Set-Cookie").split("=")[0], second)
  const ok = await handle(callback({ ...a, cookie: jar }), env, api.fetcher)
  assert.equal(ok.status, 302)
  assert.equal(ok.headers.get("Set-Cookie").split("=")[0], first)
  assert.equal(api.calls.length, 3)
  assert.equal((await handle(callback(a), env, api.fetcher)).status, 400)
  assert.equal(
    (await (await handle(resultRequest(env, { requestChannel: a.channel }), env)).json()).login,
    "LeiGuo0812",
  )
  assert.match(
    (await (await handle(resultRequest(env, { requestChannel: b.channel }), env)).json()).error,
    /GH01/,
  )
})
test("abandoned requests expire only older scoped cookies and preserve in-flight legacy cookies", async () => {
  const { env } = await configured()
  const pending = await start(env)
  const cookies = ["a", "b", "c"].map((x) => "__Host-howard-flow-" + x.repeat(43) + "=abandoned")
  const res = await handle(
    new Request(`${origin}/login?channel=${channel}`, { headers: { Cookie: cookies.join("; ") } }),
    env,
  )
  assert.equal(res.status, 302)
  const issued = res.headers.getSetCookie()
  assert.equal(issued.length, 2)
  assert.ok(issued[1].startsWith(cookies[0].split("=")[0] + "=;"))
  assert.match(issued[1], /Max-Age=0/)
  pending.cookie = "__Host-howard-flow=" + pending.cookie.split("=")[1]
  const legacy = await handle(callback(pending), env, upstream().fetcher)
  assert.equal(legacy.status, 200)
  assert.match(legacy.headers.get("Set-Cookie"), /^__Host-howard-flow=;/)
})
test("the exchange is sent once, reports a fixed stage and never echoes an upstream message", async () => {
  for (const [error, stage] of [
    ["bad_verification_code", "GH02"],
    ["incorrect_client_credentials", "GH03"],
    ["redirect_uri_mismatch", "GH03"],
    ["unverified_user_email", "GH01"],
    ["unknown", "GH04"],
    ["timeout", "GH04"],
  ]) {
    const { env } = await configured()
    const pending = await startResult(env, "redirect")
    let count = 0
    const exchange = async (url, options) => {
      count++
      assert.equal(options.redirect, "manual")
      assert.equal(options.headers["User-Agent"], "Howard-Notes-Login")
      if (error === "timeout") throw new Error("不应返回敏感上游文本")
      return Response.json({ error, error_description: "不应返回敏感上游文本" }, { status: 400 })
    }
    assert.equal((await handle(callback(pending), env, exchange)).status, 302)
    assert.equal(count, 1)
    const payload = await (await handle(resultRequest(env), env)).json()
    assert.ok(payload.error.startsWith("[" + stage + "]"))
    assert.ok(!payload.error.includes("不应返回"))
    assert.equal(payload.token, undefined)
    assert.equal((await handle(resultRequest(env), env)).status, 403)
  }
})
test("only temporary GitHub read failures get one retry and repository denial never grants access", async () => {
  for (const status of [503, 403, 404]) {
    const { env } = await configured()
    const pending = await startResult(env, "redirect")
    const api = upstream()
    let reads = 0
    const fetcher = (url, options) => {
      if (url.includes("/repos/") && ++reads === 1)
        return new Response("private details", { status })
      return api.fetcher(url, options)
    }
    await handle(callback(pending), env, fetcher)
    const payload = await (await handle(resultRequest(env), env)).json()
    assert.equal(reads, status === 503 ? 2 : 1)
    assert.equal(api.calls.filter((x) => x.url.endsWith("/access_token")).length, 1)
    if (status === 503) assert.equal(payload.login, "LeiGuo0812")
    else {
      assert.equal(payload.token, undefined)
      assert.match(payload.error, /GH06/)
      assert.ok(!payload.error.includes("private details"))
    }
  }
})

test("GitHub rate limits preserve retry windows, avoid replay, and never return upstream bodies", async () => {
  for (const [endpoint, status, headers, delay] of [
    ["/access_token", 429, { "Retry-After": "73" }, 73],
    ["/access_token", 429, {}, 60],
    ["/user", 429, { "Retry-After": "11" }, 11],
    [
      "/repos/",
      403,
      {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 90),
      },
      90,
    ],
  ]) {
    const { env } = await configured()
    const pending = await startResult(env, "redirect")
    const api = upstream()
    let hits = 0
    const fetcher = (url, options) => {
      if (url.includes(endpoint)) {
        hits++
        return new Response("private upstream text", { status, headers })
      }
      return api.fetcher(url, options)
    }
    const start = Date.now()
    const callbackResult = await handle(callback(pending), env, fetcher)
    assert.equal(callbackResult.status, 302)
    assert.equal(hits, 1)
    const payload = await (await handle(resultRequest(env), env)).json()
    assert.match(payload.error, /GH09/)
    assert.ok(!payload.error.includes("private upstream text"))
    assert.equal(payload.token, undefined)
    assert.ok(Math.abs(payload.retryAt - start - delay * 1000) < 2200)
    assert.equal((await handle(resultRequest(env), env)).status, 403)
  }
})
test("the worker uses manual redirect handling for every GitHub request and fails closed on redirects", async () => {
  for (const target of ["/access_token", "/user", "/repos/"]) {
    const { env } = await configured()
    const pending = await startResult(env, "redirect")
    const api = upstream()
    const modes = []
    await handle(callback(pending), env, (url, options) => {
      modes.push(options.redirect)
      if (url.includes(target))
        return new Response("bad", {
          status: 307,
          headers: { Location: "https://elsewhere.invalid" },
        })
      return api.fetcher(url, options)
    })
    const payload = await (await handle(resultRequest(env), env)).json()
    assert.equal(payload.token, undefined)
    assert.match(payload.error, /GH0[456]/)
    assert.deepEqual(modes, Array(target === "/access_token" ? 1 : 3).fill("manual"))
  }
})
