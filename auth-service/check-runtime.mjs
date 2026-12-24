// Run from the project root after installing auth-service's locked dependencies.
// Use the actual Workers runtime and ephemeral D1. No external requests.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { randomBytes, createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Miniflare, convertV4MiniflareOptions, Response } from "miniflare"
import { seal } from "./worker.mjs"

const origin = "https://login.invalid"
const site = "https://notes.invalid"
const bindings = {
  ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
  OWNER_ID: "12345",
  OWNER_LOGIN: "tester",
  ADMIN_URL: site + "/notes/admin/",
  REPOSITORY: "tester/notes",
}
let limited = false
const requests = []
const outboundService = async (request) => {
  const url = new URL(request.url)
  requests.push(url.pathname)
  if (url.href === "https://github.com/login/oauth/access_token") {
    const body = new URLSearchParams(await request.text())
    assert.ok(body.get("code_verifier"))
    assert.equal(body.get("redirect_uri"), origin + "/oauth/callback")
    if (limited) return new Response("slow down", { status: 429, headers: { "Retry-After": "71" } })
    return Response.json({
      access_token: "synthetic-login-for-workerd-test",
      token_type: "bearer",
      expires_in: 28800,
    })
  }
  if (url.href === "https://api.github.com/user")
    return Response.json({ id: 12345, login: "tester" })
  if (url.href === "https://api.github.com/repos/tester/notes")
    return Response.json({ permissions: { push: true } })
  throw new Error("Unexpected auth service request")
}
const config = JSON.parse(await readFile(new URL("wrangler.json", import.meta.url), "utf8"))
const mf = new Miniflare(
  await convertV4MiniflareOptions({
    modules: true,
    scriptPath: fileURLToPath(new URL("worker.mjs", import.meta.url)),
    compatibilityDate: config.compatibility_date,
    bindings,
    d1Databases: ["DB"],
    outboundService,
    host: "127.0.0.1",
    port: 0,
  }),
)
try {
  const db = await mf.getD1Database("DB")
  const schema = await readFile(new URL("schema.sql", import.meta.url), "utf8")
  for (const sql of schema.split(";").filter((s) => s.trim())) await db.prepare(sql.trim()).run()
  const app = await seal({ clientId: "test-app", clientSecret: "test-only" }, bindings, "config")
  await db.prepare("INSERT INTO app_config VALUES (1,?)").bind(app).run()
  for (limited of [false, true]) {
    requests.length = 0
    const channel = randomBytes(32).toString("base64url")
    const secret = randomBytes(32).toString("base64url")
    const challenge = createHash("sha256").update(secret).digest("base64url")
    const login = await mf.dispatchFetch(
      origin + "/login?" + new URLSearchParams({ channel, challenge, mode: "redirect" }),
      { redirect: "manual" },
    )
    assert.equal(login.status, 302)
    const authorize = new URL(login.headers.get("Location"))
    assert.equal(authorize.searchParams.get("prompt"), "select_account")
    const callback = new URL(authorize.searchParams.get("redirect_uri"))
    callback.searchParams.set("state", authorize.searchParams.get("state"))
    callback.searchParams.set("code", "local-test-code-only")
    const complete = await mf.dispatchFetch(callback.href, {
      redirect: "manual",
      headers: { Cookie: login.headers.get("Set-Cookie").split(";")[0] },
    })
    assert.equal(complete.status, 302)
    assert.equal(complete.headers.get("Location"), bindings.ADMIN_URL + "?login=" + channel)
    const claim = () =>
      mf.dispatchFetch(origin + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: site },
        body: JSON.stringify({ channel, secret }),
      })
    const result = await (await claim()).json()
    assert.equal((await claim()).status, 403)
    if (limited) {
      assert.match(result.error, /GH09/)
      assert.ok(result.retryAt > result.serverTime)
      assert.equal(result.token, undefined)
      assert.equal(requests.length, 1)
    } else {
      assert.equal(result.error, undefined)
      assert.equal(result.login, "tester")
      assert.equal(requests.length, 3)
    }
  }
  console.log("Workerd login, permission checks, throttling and one-time claim passed.")
} finally {
  await mf.dispose()
}
