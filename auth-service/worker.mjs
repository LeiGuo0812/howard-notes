// GitHub App authorization bridge. Secrets stay on the server; user access tokens
// are claimed once by the initiating maintenance page and kept in its memory.
const encoder = new TextEncoder()
const COOKIE = "__Host-howard-flow"
const FLOW_SECONDS = 600
const RESULT_SECONDS = 300
const random = (length = 32) => encode(crypto.getRandomValues(new Uint8Array(length)))
const encode = (bytes) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "")
const decode = (value) =>
  Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (ch) => ch.charCodeAt(0))
const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch],
  )
const json = (value) => JSON.stringify(value).replaceAll("<", "\\u003c")

// Only these locally constructed errors may travel from GitHub to the browser.
class LoginIssue extends Error {
  constructor(code, message) {
    super(`[${code}] ${message}`)
    this.code = code
  }
}
// Prefer GitHub's explicit retry window. With no hint, use a one minute
// local cooldown. Do not retry a code exchange after a response or timeout.
function rateLimit(response, step) {
  if (!response) return
  const retry = response.headers.get("retry-after")
  const exhausted = response.headers.get("x-ratelimit-remaining") === "0"
  if (response.status !== 429 && !(response.status === 403 && (retry || exhausted))) return
  const now = Date.now()
  const retrySeconds =
    retry && /^\d+$/.test(retry) ? Number(retry) : (Date.parse(retry) - now) / 1000
  const reset = exhausted ? Number(response.headers.get("x-ratelimit-reset")) - now / 1000 : 0
  const seconds = Math.ceil(
    Math.max(Number.isFinite(retrySeconds) ? retrySeconds : 0, Number.isFinite(reset) ? reset : 0),
  )
  const retryAfter = seconds > 0 && seconds <= 86400 ? seconds : 60
  const issue = new LoginIssue("GH09", `GitHub 暂时限制了${step}请求（HTTP ${response.status}）。`)
  issue.retryAt = now + retryAfter * 1000
  return issue
}

function authorizationFailure(code) {
  if (code === "access_denied") return "你已取消 GitHub 授权。"
  if (code === "redirect_uri_mismatch") return "GitHub 登录回调地址不匹配，请检查应用登录设置。"
  if (code === "application_suspended") return "GitHub 登录应用已暂停，请检查应用状态。"
  return "GitHub 未完成本次授权，请重新选择账号。"
}

async function key(env) {
  const bytes = decode(env.ENCRYPTION_KEY || "")
  if (bytes.length !== 32) throw new Error("登录服务尚未配置。")
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"])
}
export async function seal(value, env, purpose) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(purpose) },
    await key(env),
    encoder.encode(JSON.stringify(value)),
  )
  return `${encode(iv)}.${encode(new Uint8Array(ciphertext))}`
}
export async function unseal(value, env, purpose) {
  const [iv, ciphertext] = value.split(".")
  return JSON.parse(
    new TextDecoder().decode(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: decode(iv), additionalData: encoder.encode(purpose) },
        await key(env),
        decode(ciphertext),
      ),
    ),
  )
}
const clearCookie = (name = COOKIE) => `${name}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
const cookie = (value, name) =>
  `${name}=${value}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${FLOW_SECONDS}`
function headers(extra = {}) {
  return {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    ...extra,
  }
}
function page(title, body, script = "", extra = {}, status = 200) {
  const nonce = random(18)
  return new Response(
    `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escape(title)} · Howard</title><style nonce="${nonce}">body{margin:0;background:#f6f7f5;color:#222;font:16px/1.7 system-ui,sans-serif}main{max-width:440px;margin:16vh auto;padding:32px}h1{font-size:24px}p{color:#526059}button,a{font:inherit}button,.button{display:inline-block;background:#24634b;color:white;padding:10px 20px;border:0;border-radius:8px;text-decoration:none;cursor:pointer}button:disabled{opacity:.5}a{color:#24634b}</style></head><body><main><h1>${escape(title)}</h1>${body}</main>${script ? `<script nonce="${nonce}">${script}</script>` : ""}</body></html>`,
    {
      status,
      headers: headers({
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'`,
        ...extra,
      }),
    },
  )
}
const redirect = (url, value) =>
  new Response(null, {
    status: 302,
    headers: headers({ Location: url, ...(value ? { "Set-Cookie": value } : {}) }),
  })
async function config(env) {
  const row = await env.DB.prepare("SELECT encrypted FROM app_config WHERE id = 1").first()
  return row ? unseal(row.encrypted, env, "config") : null
}
// Each attempt gets its own encrypted verifier. A second tab or a late
// response must never overwrite or erase another attempt's cookie.
function flowName(kind, state) {
  return kind === "login" && /^[A-Za-z0-9_-]{43}$/.test(state || "") ? `${COOKIE}-${state}` : COOKIE
}
function cookies(request) {
  return (request.headers.get("Cookie") || "").split(";").map((part) => part.trim())
}
async function createFlow(env, values) {
  const flow = { ...values, state: random(), expires: Date.now() + FLOW_SECONDS * 1000 }
  await env.DB.prepare("DELETE FROM login_flows WHERE expires < ?").bind(Date.now()).run()
  await env.DB.prepare("INSERT INTO login_flows (state, expires) VALUES (?, ?)")
    .bind(flow.state, flow.expires)
    .run()
  return { flow, cookie: cookie(await seal(flow, env, "flow"), flowName(flow.kind, flow.state)) }
}
async function consumeFlow(request, env, kind) {
  const url = new URL(request.url)
  const scoped = flowName(kind, url.searchParams.get("state"))
  const jar = cookies(request)
  const read = (name) => jar.find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1)
  // Keep the previous cookie format only for in-flight authorizations.
  const name = read(scoped) ? scoped : COOKIE
  const value = read(name)
  if (!value && kind === "login")
    throw new Error(
      "[GH00] 缺少登录 Cookie 或登录已过期。请使用同一浏览器打开本站和 GitHub，允许 Cookie 后重试。",
    )
  let flow
  try {
    flow = await unseal(value || "", env, "flow")
  } catch {
    throw new Error("[GH00] 登录已失效，请在发起登录的浏览器中重试。")
  }
  if (
    flow.kind !== kind ||
    flow.origin !== url.origin ||
    flow.expires <= Date.now() ||
    flow.state !== url.searchParams.get("state")
  )
    throw new Error("[GH00] 登录校验失败，请在发起登录的浏览器中重试。")
  // Consume before the upstream call, so neither success nor failure can be replayed.
  const used = await env.DB.prepare(
    "DELETE FROM login_flows WHERE state = ? AND expires >= ? RETURNING state",
  )
    .bind(flow.state, Date.now())
    .first()
  if (!used) throw new Error("[GH00] 此登录请求已使用，请重新登录。")
  return { ...flow, cookieName: name }
}
async function exchange(fetcher, app, code, flow) {
  // Authorization codes are single use. Never repeat this POST, including
  // after a transport timeout, and never pass upstream text to the client.
  let response, token
  try {
    response = await fetcher("https://github.com/login/oauth/access_token", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: "application/json",
        "User-Agent": "Howard-Notes-Login",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: app.clientId,
        client_secret: app.clientSecret,
        code,
        redirect_uri: `${flow.origin}/oauth/callback`,
        code_verifier: flow.verifier,
      }),
    })
    const limited = rateLimit(response, "授权兑换")
    if (limited) throw limited
    // workerd only supports manual or follow. Never send the App secret
    // to a redirect target and never accept a redirect as a token response.
    if (response.status >= 300 && response.status < 400)
      throw new Error("Unexpected GitHub redirect")
    token = await response.json()
  } catch (error) {
    if (error instanceof LoginIssue) throw error
    throw new LoginIssue("GH04", "登录服务未收到 GitHub 的有效响应，请稍后重新授权。")
  }
  switch (token?.error) {
    case "bad_verification_code":
      throw new LoginIssue("GH02", "GitHub 授权码已过期或无效，请从原页面重新授权一次。")
    case "incorrect_client_credentials":
      throw new LoginIssue("GH03", "GitHub 未接受登录应用凭据，请检查应用配置。")
    case "redirect_uri_mismatch":
    case "application_suspended":
      throw new LoginIssue("GH03", authorizationFailure(token.error))
    case "unverified_user_email":
      throw new LoginIssue("GH01", "请先在 GitHub 验证账号邮箱，再重新授权。")
  }
  if (
    !response.ok ||
    token?.error ||
    typeof token?.access_token !== "string" ||
    !/^[!-~]{16,8192}$/.test(token.access_token) ||
    String(token.token_type).toLowerCase() !== "bearer"
  )
    throw new LoginIssue(
      "GH04",
      `GitHub 未签发有效的登录凭据（HTTP ${response.status}），请稍后重新授权。`,
    )
  return token
}

async function github(fetcher, path, token) {
  const identity = path === "/user"
  const stage = identity ? "GH05" : "GH06"
  const api = identity ? "身份接口" : "仓库接口"
  for (let attempt = 0; ; attempt++) {
    let response
    try {
      response = await fetcher(`https://api.github.com${path}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(8000),
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "Howard-Notes-Login",
          "X-GitHub-Api-Version": "2026-03-10",
          Authorization: `Bearer ${token}`,
        },
      })
      if (response.ok) return await response.json()
      await response.body?.cancel()
    } catch {
      if (attempt) throw new LoginIssue(stage, `GitHub ${api}暂时无法连接，请稍后重新授权。`)
      continue
    }
    const limited = rateLimit(response, api)
    if (limited) throw limited
    if (!attempt && (response.status === 408 || response.status >= 500)) continue
    if (!identity && [403, 404].includes(response.status))
      throw new LoginIssue(
        stage,
        `无法读取 howard-notes 仓库（HTTP ${response.status}），请检查 GitHub 应用的仓库授权。`,
      )
    throw new LoginIssue(stage, `GitHub ${api}返回 HTTP ${response.status}，请稍后重新授权。`)
  }
}
function adminLocations(env) {
  return [env.ADMIN_URL, ...(env.ADDITIONAL_ADMIN_URLS || "").split(",")]
    .filter(Boolean)
    .map((value) => new URL(value.trim()))
    .filter((url) => url.protocol === "https:" && /\/admin\/?$/.test(url.pathname))
}
function returnLocation(value, env) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 2048 ||
    /[\u0000-\u0020\u007f\\]/.test(value)
  )
    throw new Error("登录返回地址不正确。")
  const target = new URL(value, env.ADMIN_URL)
  const admin = adminLocations(env).find((url) => url.origin === target.origin)
  if (!admin) throw new Error("登录返回地址不正确。")
  const prefix = admin.pathname.replace(/admin\/?$/, "")
  if (
    !/\/admin\/?$/.test(admin.pathname) ||
    target.protocol !== "https:" ||
    target.origin !== admin.origin ||
    target.username ||
    target.password ||
    target.href.length > 2048
  )
    throw new Error("登录返回地址不正确。")
  // Check decoded paths too: escaped separators or traversal must not make another
  // GitHub Pages repository a valid destination. Query and fragment remain intact.
  let path = target.pathname
  while (true) {
    if (
      !path.startsWith(prefix) ||
      /[\u0000-\u001f\u007f\\]/.test(path) ||
      /%(?:2f|5c)/i.test(path) ||
      path.split("/").some((part) => part === "." || part === "..")
    )
      throw new Error("登录返回地址不正确。")
    let decoded
    try {
      decoded = decodeURIComponent(path)
    } catch {
      break // A decoded literal percent is a filename character, not another escape.
    }
    if (decoded === path) break
    path = decoded
  }
  return target.href
}
async function complete(env, flow, payload) {
  const returnTo = flow.returnTo ? returnLocation(flow.returnTo, env) : env.ADMIN_URL
  if (flow.challenge) {
    const result = { type: "howard-github-auth", channel: flow.channel, ...payload }
    const saved = await env.DB.prepare(
      "UPDATE login_results SET encrypted = ?, expires = ? WHERE channel = ? AND challenge = ? AND expires >= ? AND encrypted IS NULL",
    )
      .bind(
        await seal(result, env, "login-result"),
        Date.now() + RESULT_SECONDS * 1000,
        flow.channel,
        flow.challenge,
        Date.now(),
      )
      .run()
    if (!saved.meta.changes) throw new Error("登录已失效，请重新登录。")
    if (flow.mode === "redirect") {
      const target = new URL(returnTo)
      target.searchParams.set("login", flow.channel)
      return redirect(target.href, clearCookie(flow.cookieName))
    }
    // This page contains no user token and works even after the opener was severed.
    return page(
      payload.error ? "未能登录" : "登录成功",
      `<p>${escape(payload.error || "请返回原来的页面，登录会自动完成。")}</p><a href="${escape(returnTo)}">返回原页面</a>`,
      'history.replaceState(null,"","/complete");window.close();',
      { "Set-Cookie": clearCookie(flow.cookieName) },
      payload.error ? 400 : 200,
    )
  }
  // Compatibility for admin pages cached before the handoff protocol was deployed.
  return page(
    payload.error ? "未能登录" : "登录成功",
    `<p>${escape(payload.error || "正在返回管理后台…")}</p><a href="${escape(env.ADMIN_URL)}">返回管理后台</a>`,
    `history.replaceState(null,"","/complete");if(window.opener){window.opener.postMessage(${json({ type: "howard-github-auth", channel: flow.channel, ...payload })},${json(new URL(env.ADMIN_URL).origin)});${payload.error ? "" : "window.close();"}}`,
    { "Set-Cookie": clearCookie(flow.cookieName) },
    payload.error ? 400 : 200,
  )
}

function resultHeaders(env, allowed = true, origin = new URL(env.ADMIN_URL).origin) {
  return headers({
    "Content-Type": "application/json; charset=utf-8",
    Vary: "Origin",
    ...(allowed ? { "Access-Control-Allow-Origin": origin } : {}),
  })
}

async function loginBridge(request, env, prepare = false) {
  const requestOrigin = request.headers.get("Origin")
  const allowed = adminLocations(env).some((url) => url.origin === requestOrigin)
  const response = (value, status) =>
    Response.json(value, { status, headers: resultHeaders(env, allowed, requestOrigin) })
  if (!allowed) return response({ error: "登录来源不正确。" }, 403)
  if (request.method === "OPTIONS") {
    const requested = (request.headers.get("Access-Control-Request-Headers") || "")
      .split(",")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
    if (
      request.headers.get("Access-Control-Request-Method") !== "POST" ||
      requested.some((value) => value !== "content-type")
    )
      return response({ error: "登录请求不正确。" }, 403)
    return new Response(null, {
      status: 204,
      headers: {
        ...resultHeaders(env, true, requestOrigin),
        "Access-Control-Allow-Methods": "POST",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "600",
      },
    })
  }
  if (request.method !== "POST") return response({ error: "登录请求不正确。" }, 405)
  try {
    if (
      request.headers.get("Content-Type")?.split(";")[0].trim() !== "application/json" ||
      Number(request.headers.get("Content-Length")) > 1024
    )
      return response({ error: "登录请求不正确。" }, 400)
    // Bound the body even when Content-Length is omitted (e.g. chunked transfer).
    const reader = request.body?.getReader()
    if (!reader) return response({ error: "登录请求不正确。" }, 400)
    let bytes = 0
    const chunks = []
    while (true) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.byteLength
      if (bytes > 1024) {
        await reader.cancel()
        return response({ error: "登录请求不正确。" }, 400)
      }
      chunks.push(next.value)
    }
    const body = new Uint8Array(bytes)
    let offset = 0
    for (const chunk of chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }
    const { channel, secret, challenge: supplied } = JSON.parse(new TextDecoder().decode(body))
    if (
      !/^[a-zA-Z0-9_-]{43}$/.test(channel || "") ||
      !/^[a-zA-Z0-9_-]{43}$/.test((prepare ? supplied : secret) || "")
    )
      return response({ error: "登录请求不正确。" }, 400)
    if (prepare) {
      await env.DB.prepare("DELETE FROM login_results WHERE expires < ?").bind(Date.now()).run()
      const created = await env.DB.prepare(
        "INSERT OR IGNORE INTO login_results (channel, challenge, expires) VALUES (?, ?, ?)",
      )
        .bind(channel, supplied, Date.now() + FLOW_SECONDS * 1000)
        .run()
      if (!created.meta.changes) return response({ error: "请重新发起登录。" }, 409)
      return response({ ready: true }, 201)
    }
    const challenge = encode(
      new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(secret))),
    )
    const pending = await env.DB.prepare(
      "SELECT encrypted FROM login_results WHERE channel = ? AND challenge = ? AND expires >= ?",
    )
      .bind(channel, challenge, Date.now())
      .first()
    if (!pending) return response({ error: "登录已失效，请重新登录。" }, 403)
    if (!pending.encrypted) return response({ pending: true }, 202)
    // The proof must match in the same statement that consumes the result.
    const claimed = await env.DB.prepare(
      "DELETE FROM login_results WHERE channel = ? AND challenge = ? AND expires >= ? AND encrypted IS NOT NULL RETURNING encrypted",
    )
      .bind(channel, challenge, Date.now())
      .first()
    if (!claimed) return response({ error: "登录已失效，请重新登录。" }, 403)
    const payload = await unseal(claimed.encrypted, env, "login-result")
    const serverTime = Date.now()
    if (payload.token && payload.expiresAt <= serverTime)
      return response(
        {
          type: "howard-github-auth",
          channel,
          serverTime,
          error: "GitHub 登录凭据已过期，请重新登录。",
        },
        200,
      )
    // Both expiry and the fresh delivery timestamp use the server clock.
    // A phone's system clock must not reject a valid eight-hour GitHub token.
    return response({ ...payload, serverTime }, 200)
  } catch {
    return response({ error: "登录服务暂时不可用，请重新登录。" }, 400)
  }
}

export async function handle(request, env, fetcher = (...args) => fetch(...args)) {
  const url = new URL(request.url),
    path = url.pathname
  try {
    if (path === "/result" || path === "/prepare")
      return loginBridge(request, env, path === "/prepare")
    if (path === "/health" && request.method === "GET")
      return Response.json({ ok: true, configured: !!(await config(env)) }, { headers: headers() })
    if (path === "/setup" && request.method === "GET") {
      if (await config(env)) return redirect(`${url.origin}/ready`)
      return page(
        "开通 GitHub 登录",
        '<p>使用 LeiGuo0812 创建登录应用。</p><form method="post" action="/setup/start"><input type="hidden" name="key" id="key"><button id="start" disabled>连接 GitHub</button></form><p id="hint"></p>',
        'const k=location.hash.slice(1);history.replaceState(null,"","/setup");if(/^[A-Za-z0-9_-]{43}$/.test(k)){document.getElementById("key").value=k;document.getElementById("start").disabled=false}else{document.getElementById("hint").textContent="请使用本机生成的首次开通链接。"}',
        // HTML form POSTs send Origin: null under no-referrer. Keep the origin,
        // without disclosing paths, query strings or the setup fragment.
        { "Referrer-Policy": "strict-origin" },
      )
    }
    if (path === "/setup/start" && request.method === "POST") {
      if (request.headers.get("Origin") !== url.origin)
        return page(
          "请重新打开开通入口",
          "<p>未能验证页面来源，请重新运行开通程序。</p>",
          "",
          {},
          403,
        )
      if (await config(env)) throw new Error("登录应用已配置，不能重复开通。")
      if (Number(request.headers.get("Content-Length")) > 4096)
        return new Response("Too large", { status: 413 })
      const form = await request.formData()
      const supplied = String(form.get("key") || "")
      // Hash both strings to compare fixed-length values without early termination.
      const [a, b] = await Promise.all(
        [supplied, env.SETUP_KEY || ""].map((v) =>
          crypto.subtle.digest("SHA-256", encoder.encode(v)),
        ),
      )
      let difference = 0
      new Uint8Array(a).forEach((byte, i) => {
        difference |= byte ^ new Uint8Array(b)[i]
      })
      if (!env.SETUP_KEY || difference)
        return page("请重新打开开通入口", "<p>开通链接无效，请重新运行开通程序。</p>", "", {}, 403)
      const pending = await createFlow(env, { kind: "setup", origin: url.origin })
      const manifest = {
        name: `Howard Notes ${env.OWNER_LOGIN} ${random(4)}`,
        url: env.ADMIN_URL,
        redirect_url: `${url.origin}/setup/callback`,
        callback_urls: [`${url.origin}/oauth/callback`],
        setup_url: `${url.origin}/ready`,
        public: false,
        // GitHub requires a URL even when webhook delivery is disabled.
        hook_attributes: { url: `${url.origin}/github/events`, active: false },
        default_permissions: { contents: "write", metadata: "read" },
        default_events: [],
        request_oauth_on_install: false,
      }
      return page(
        "连接 GitHub",
        `<form method="post" action="https://github.com/settings/apps/new?state=${pending.flow.state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button>在 GitHub 创建登录应用</button></form>`,
        "document.forms[0].submit()",
        { "Set-Cookie": pending.cookie, "Referrer-Policy": "strict-origin" },
      )
    }
    if (path === "/setup/callback" && request.method === "GET") {
      await consumeFlow(request, env, "setup")
      if (await config(env)) throw new Error("登录应用已配置。")
      const code = url.searchParams.get("code")
      if (!code || !/^[a-zA-Z0-9_\-]{10,200}$/.test(code))
        throw new Error("GitHub 未完成应用创建，请重新开通。")
      const response = await fetcher(`https://api.github.com/app-manifests/${code}/conversions`, {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "Howard-Notes-Login",
          "X-GitHub-Api-Version": "2026-03-10",
        },
      })
      if (!response.ok) throw new Error("应用创建请求已失效，请重新开通。")
      const app = await response.json()
      if (
        String(app.owner?.id) !== env.OWNER_ID ||
        app.permissions?.contents !== "write" ||
        Object.keys(app.permissions || {}).some((p) => !["metadata", "contents"].includes(p)) ||
        !/^[a-z0-9-]+$/.test(app.slug || "") ||
        !app.client_id ||
        !app.client_secret
      )
        throw new Error("请使用博客所有者 LeiGuo0812 创建仅含文章读写权限的应用。")
      const encrypted = await seal(
        { clientId: app.client_id, clientSecret: app.client_secret, slug: app.slug },
        env,
        "config",
      )
      const result = await env.DB.prepare(
        "INSERT OR IGNORE INTO app_config (id, encrypted) VALUES (1, ?)",
      )
        .bind(encrypted)
        .run()
      if (!result.meta?.changes) throw new Error("登录应用已配置。")
      return redirect(`${url.origin}/ready`, clearCookie())
    }
    if (path === "/ready" && request.method === "GET") {
      const app = await config(env)
      if (!app) throw new Error("请先完成首次开通。")
      const repository = url.searchParams.get("repository") || "LeiGuo0812/pic_cloud_gl"
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(repository) ||
        repository.length > 200
      )
        throw new Error("图片仓库名称不正确。")
      return page(
        "仓库授权",
        `<p>保留 <strong>howard-notes</strong>，并添加图片仓库 <strong>${escape(repository)}</strong>。保存后在后台重新登录。</p><a class="button" href="https://github.com/apps/${escape(app.slug)}/installations/new">管理仓库授权</a><p><a href="${escape(env.ADMIN_URL)}">返回管理后台</a></p>`,
      )
    }
    if (path === "/login" && request.method === "GET") {
      const channel = url.searchParams.get("channel")
      if (!/^[a-zA-Z0-9_-]{43}$/.test(channel || "")) throw new Error("请从管理后台发起登录。")
      const challenge = url.searchParams.get("challenge")
      const mode = url.searchParams.get("mode") ?? "popup"
      if (
        (url.searchParams.has("challenge") && !/^[a-zA-Z0-9_-]{43}$/.test(challenge || "")) ||
        !["popup", "redirect"].includes(mode) ||
        (!challenge && mode === "redirect")
      )
        throw new Error("请从管理后台重新发起登录。")
      const returnTo = url.searchParams.has("returnTo")
        ? returnLocation(url.searchParams.get("returnTo"), env)
        : null
      if (returnTo && !challenge) throw new Error("请从网站重新发起登录。")
      const app = await config(env)
      if (!app) throw new Error("账号登录尚未开通，请先完成首次配置。")
      if (challenge) {
        await env.DB.prepare("DELETE FROM login_results WHERE expires < ?").bind(Date.now()).run()
        await env.DB.prepare(
          "INSERT OR IGNORE INTO login_results (channel, challenge, expires) VALUES (?, ?, ?)",
        )
          .bind(channel, challenge, Date.now() + FLOW_SECONDS * 1000)
          .run()
        const registered = await env.DB.prepare(
          "SELECT challenge, encrypted, expires FROM login_results WHERE channel = ?",
        )
          .bind(channel)
          .first()
        if (
          !registered ||
          registered.challenge !== challenge ||
          registered.encrypted !== null ||
          registered.expires <= Date.now()
        )
          throw new Error("请从管理后台重新发起登录。")
      }
      const verifier = random()
      const pending = await createFlow(env, {
        kind: "login",
        origin: url.origin,
        verifier,
        channel,
        ...(challenge ? { challenge, mode } : {}),
        ...(returnTo ? { returnTo } : {}),
      })
      const authorize = new URL("https://github.com/login/oauth/authorize")
      authorize.search = new URLSearchParams({
        client_id: app.clientId,
        redirect_uri: `${url.origin}/oauth/callback`,
        state: pending.flow.state,
        code_challenge: encode(
          new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))),
        ),
        code_challenge_method: "S256",
        prompt: "select_account",
        allow_signup: "false",
      }).toString()
      const response = redirect(authorize.href, pending.cookie)
      // Bound the size of the cookie jar after abandoned sign-ins. Browsers
      // send same-path cookies in creation order, oldest first.
      const previous = cookies(request)
        .map((pair) => pair.split("=", 1)[0])
        .filter(
          (name) =>
            name.startsWith(`${COOKIE}-`) &&
            /^[A-Za-z0-9_-]{43}$/.test(name.slice(COOKIE.length + 1)),
        )
      for (const name of previous.slice(0, -2))
        response.headers.append("Set-Cookie", clearCookie(name))
      return response
    }
    if (path === "/oauth/callback" && request.method === "GET") {
      const flow = await consumeFlow(request, env, "login")
      let payload
      try {
        if (url.searchParams.has("error"))
          throw new LoginIssue("GH01", authorizationFailure(url.searchParams.get("error")))
        const code = url.searchParams.get("code")
        if (!code || !/^[a-zA-Z0-9_-]{10,200}$/.test(code))
          throw new LoginIssue("GH02", "GitHub 未返回有效授权码，请重新授权。")
        const app = await config(env)
        if (!app) throw new LoginIssue("GH03", "登录应用配置缺失。")
        const exchangeStartedAt = Date.now()
        const token = await exchange(fetcher, app, code, flow)
        // These reads are independent. Retain the original error priority and
        // wait for both checks before returning any maintenance credentials.
        const [identity, access] = await Promise.allSettled([
          github(fetcher, "/user", token.access_token),
          github(fetcher, `/repos/${env.REPOSITORY}`, token.access_token),
        ])
        if (identity.status === "rejected") throw identity.reason
        const user = identity.value
        if (!user?.id || typeof user.login !== "string" || !user.login || user.login.length > 100)
          throw new LoginIssue("GH05", "GitHub 身份接口响应异常，请稍后重试。")
        if (String(user.id) !== env.OWNER_ID)
          throw new LoginIssue("GH05", "此后台仅允许博客所有者登录，请重新授权并选择站长账号。")
        if (access.status === "rejected") throw access.reason
        const repository = access.value
        if (repository?.permissions?.push !== true)
          throw new LoginIssue("GH06", "应用尚无博客写入权限，请确认已授权 howard-notes 仓库。")
        if (
          !Number.isSafeInteger(token.expires_in) ||
          token.expires_in <= 0 ||
          token.expires_in > 28800
        )
          throw new LoginIssue("GH07", "请在 GitHub 应用设置中启用短期用户授权，然后重新登录。")
        // Refresh tokens and the App private key are deliberately never stored or sent to the browser.
        payload = {
          token: token.access_token,
          login: user.login,
          expiresAt: exchangeStartedAt + token.expires_in * 1000,
        }
      } catch (error) {
        const issue =
          error instanceof LoginIssue
            ? error
            : new LoginIssue("GH08", "登录服务处理回调失败，请稍后重新授权。")
        console.warn(
          JSON.stringify({
            service: "login",
            event: "authorization_incomplete",
            reason: issue.code,
          }),
        )
        payload = issue.retryAt
          ? { error: issue.message + " 请稍后再试，避免连续点击。", retryAt: issue.retryAt }
          : { error: issue.message }
      }
      // A failed handoff must not trigger a second write of the same result.
      return await complete(env, flow, payload)
    }
    if (path === "/" && request.method === "GET") return redirect(env.ADMIN_URL)
    return new Response("Not found", { status: 404, headers: headers() })
  } catch (error) {
    // Do not expose upstream bodies, authorization codes or configuration in error pages/logs.
    const known = /[\u3400-\u9fff]/.test(error.message || "")
    if (!known) console.error(JSON.stringify({ service: "login", event: "request_failed" }))
    return page(
      "暂未完成",
      `<p>${escape(known ? error.message : "登录服务暂时不可用，请稍后重试。")}</p><a href="${escape(env.ADMIN_URL)}">返回管理后台</a>`,
      "",
      {},
      400,
    )
  }
}

export default { fetch: (request, env) => handle(request, env) }
