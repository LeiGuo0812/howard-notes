// Run against a local build with no external requests or real account data.
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import { createRequire } from "node:module"
import config from "../admin/auth-config.json" with { type: "json" }

const { chromium } = createRequire(import.meta.url)("playwright")
const site = "https://notes.invalid/howard-notes/"
const root = path.resolve("public")
const browser = await chromium.launch()
const pending = "howard-login-pending"
const hint = "howard-notes:session-present:v1"

async function fixture(width, admin = false, mode = "normal") {
  const page = await browser.newPage({
    viewport: { width, height: width === 352 ? 714 : 920 },
    isMobile: width === 352,
    hasTouch: width === 352,
    serviceWorkers: "block",
  })
  page.setDefaultTimeout(6000)
  const start = site + (admin ? "admin/" : "?tag=hello#notes")
  const login = page.locator(admin ? "#login-button" : "[data-maintenance-login]").first()
  const error = page.locator(".login-feedback[data-state=error]")
  const retry = error.getByRole("button", { name: "重新授权" })
  const requests = []
  const authorizations = []
  let releasePage
  const paused = new Promise((resolve) => {
    releasePage = resolve
  })
  const errors = []
  page.on("pageerror", (e) => errors.push(e.name))
  await page.addInitScript(
    ({ mode, pending, hint }) => {
      if (mode === "interrupted") sessionStorage.setItem(pending, "{}")
      if (mode === "expired" || mode === "slow-session")
        localStorage.setItem(hint, String(Date.now() + 100000))
      if (mode === "storage")
        Object.defineProperty(window, "sessionStorage", {
          get() {
            throw new Error("unavailable")
          },
        })
      if (mode === "blocked-popup") window.open = () => null
    },
    { mode, pending, hint },
  )
  await page.context().route("**/*", async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const json = (data) =>
      route.fulfill({ json: data, headers: { "access-control-allow-origin": "*" } })
    if (url.origin === config.brokerOrigin) {
      requests.push(url.pathname)
      if (url.pathname === "/login") {
        authorizations.push(url)
        if (mode === "stalled" || (mode === "native" && authorizations.length === 1))
          return route.abort("aborted")
        return route.fulfill({ contentType: "text/html", body: "<title>Auth stub</title>" })
      }
      if (url.pathname === "/prepare") return json({ ready: true })
      if (url.pathname === "/result") {
        const { channel } = req.postDataJSON()
        if (
          mode === "pending" ||
          mode === "claim-timeout" ||
          (["popup", "storage"].includes(mode) &&
            !authorizations.some((url) => url.searchParams.get("channel") === channel))
        )
          return route.fulfill({
            status: 202,
            json: { pending: true },
            headers: { "access-control-allow-origin": "*" },
          })
        if (mode === "throttled")
          return json({
            type: "howard-github-auth",
            channel,
            error: "[GH09] GitHub 暂时限制了授权兑换请求（HTTP 429）。",
            serverTime: 1800000000000,
            retryAt: 1800000060000,
          })
        const response =
          mode === "refusal"
            ? { error: "你已取消 GitHub 授权。" }
            : {
                login: "sample",
                token: "synthetic-owner-session",
                expiresAt: Date.now() + 600000,
                serverTime: Date.now(),
              }
        return json({ type: "howard-github-auth", channel, ...response })
      }
      return route.abort()
    }
    if (!url.href.startsWith(site)) return route.abort()
    let name = decodeURIComponent(url.pathname.slice(new URL(site).pathname.length))
    if (name.endsWith("/") || !name) name += "index.html"
    if (name.startsWith("admin/chunks/workspace-")) {
      requests.push("editor")
      if (mode === "retry-editor") {
        if (!url.searchParams.has("retry"))
          return route.fulfill({ status: 503, body: "Unavailable" })
        return route.fulfill({
          contentType: "text/javascript",
          body: 'export function createWorkspace(){return {connect(){document.body.dataset.connected="yes"}}}',
        })
      }
      if (mode === "editor-error") return route.fulfill({ status: 503, body: "Unavailable" })
    }
    if (
      mode === "retry-import" &&
      name.startsWith("maintenance-assets/maintenance-") &&
      !url.searchParams.has("retry")
    )
      return route.fulfill({ status: 503, body: "Unavailable" })
    if (name.startsWith("postscript-")) {
      if (mode === "early") {
        await paused
        return route.abort().catch(() => {})
      }
      if (mode === "missing-page-scripts") return route.fulfill({ status: 503, body: "" })
    }
    if (name === "runtime-config.json")
      return json({ enabled: true, apiBase: site + "api/content" })
    if (name === "api/content/session") {
      if (mode === "slow-session" && req.method() === "GET") return
      return json(null)
    }
    if (name.endsWith("auth-config.json") || name === "maintenance-assets/manifest.json") {
      requests.push(name)
      if (
        mode === "manifest-error" ||
        (mode === "recover" && requests.filter((x) => x === name).length === 1)
      )
        return route.fulfill({ status: 503, body: "Unavailable" })
    }
    const file = path.resolve(root, name)
    if (!file.startsWith(root + path.sep)) return route.abort()
    try {
      await fs.access(file)
      await route.fulfill({ path: file })
    } catch {
      await route.abort()
    }
  })
  await page.goto(start, { waitUntil: mode === "early" ? "commit" : "load" })
  await login.waitFor()
  return { page, login, error, retry, requests, authorizations, start, errors, releasePage }
}

async function check(width, admin, mode) {
  const { page, login, error, retry, requests, authorizations, start, errors, releasePage } =
    await fixture(width, admin, mode)
  async function waitForAuthorization(count) {
    const limit = Date.now() + 3000
    while (authorizations.length < count && Date.now() < limit)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(authorizations.length, count)
  }
  const activate = async (el) => (width === 352 ? el.tap() : el.click())
  try {
    if (mode === "early" || mode === "missing-page-scripts") {
      assert.equal(await page.evaluate(() => !!window.spaNavigate), false)
      await activate(login)
    } else if (mode === "offline") {
      await page.context().setOffline(true)
      await activate(login)
      await retry.waitFor()
      assert.match(await error.innerText(), /网络/)
      assert.equal(authorizations.length, 0)
      await page.context().setOffline(false)
      await activate(retry)
    } else if (mode === "interrupted" || mode === "expired") {
      await retry.waitFor()
      assert.equal(requests.length, 0)
      await activate(retry)
    } else if (mode === "storage") {
      await activate(login)
      await retry.waitFor()
      assert.match(await error.innerText(), /存储/)
      assert.equal(authorizations.length, 0)
      if (!admin) {
        await activate(error.getByRole("button", { name: "新窗口登录" }))
        await page.locator("[data-maintenance-status]").first().waitFor()
        assert.equal(page.url(), start)
        assert.equal(authorizations.length, 1)
        assert.equal(authorizations[0].searchParams.get("mode"), "popup")
      }
      return
    } else if (mode === "native") {
      await page.clock.install()
      await activate(login)
      await waitForAuthorization(1)
      await page.clock.fastForward(4500)
      const link = error.getByRole("link", { name: "在此页打开 GitHub" })
      await link.waitFor()
      assert.equal(await link.getAttribute("href"), authorizations[0].href)
      const box = await link.boundingBox()
      assert.ok(box.x >= 0 && box.x + box.width <= width)
      await activate(link)
      await page.waitForURL(config.brokerOrigin + "/login?**")
      assert.equal(authorizations[1].href, authorizations[0].href)
      const callback = new URL(start)
      callback.searchParams.set("login", authorizations[0].searchParams.get("channel"))
      await page.goto(callback.href)
      await page.locator("[data-maintenance-status]").first().waitFor()
      assert.equal(requests.filter((p) => p === "/result").length, 1)
      return
    } else if (mode === "stalled") {
      await page.clock.install()
      await activate(login)
      await waitForAuthorization(1)
      await page.clock.fastForward(11000)
      await retry.waitFor()
      assert.match(await error.innerText(), /尚未跳转/)
      await activate(retry)
      await waitForAuthorization(2)
      assert.notEqual(
        authorizations[0].searchParams.get("channel"),
        authorizations[1].searchParams.get("channel"),
      )
      return
    } else if (mode === "double") {
      await login.evaluate((el) => {
        el.click()
        el.click()
      })
    } else await activate(login)
    await page.waitForURL(config.brokerOrigin + "/login?**")
    assert.deepEqual(requests, ["/login"])
    assert.equal(authorizations.length, 1)
    const url = authorizations[0]
    assert.equal(url.searchParams.get("mode"), "redirect")
    assert.equal(url.searchParams.get("returnTo"), start)
    assert(!url.searchParams.has("secret"))
    if (mode === "back") {
      await page.goBack()
      await retry.waitFor()
      assert(!requests.includes("/result"))
      return
    }
    if (
      [
        "early",
        "missing-page-scripts",
        "double",
        "expired",
        "slow-session",
        "interrupted",
        "offline",
      ].includes(mode)
    )
      return
    const callback = new URL(start)
    callback.searchParams.set("login", url.searchParams.get("channel"))
    if (["claim-timeout", "active-expiry", "throttled"].includes(mode)) await page.clock.install()
    await page.goto(callback.href, { waitUntil: "load" })
    if (mode === "throttled") {
      const countdown = page.locator(".login-feedback").filter({ hasText: /GH09/ })
      await countdown.waitFor()
      assert.equal(await retry.count(), 0)
      await activate(login)
      assert.equal(authorizations.length, 1)
      await page.reload()
      await countdown.waitFor()
      await page.clock.fastForward(61000)
      await retry.waitFor()
      await activate(retry)
      await page.waitForURL(config.brokerOrigin + "/login?**")
      assert.equal(authorizations.length, 2)
      assert.equal(requests.filter((p) => p === "/result").length, 1)
      assert.notEqual(
        authorizations[0].searchParams.get("channel"),
        authorizations[1].searchParams.get("channel"),
      )
      return
    }
    if (["recover", "retry-import", "retry-editor"].includes(mode)) {
      const reconnect = error.getByRole("button", { name: "重试连接" })
      await reconnect.waitFor({ timeout: 12000 })
      assert.match(await error.innerText(), /L3.*授权已通过/)
      await activate(reconnect)
      if (admin) await page.locator("body[data-connected=yes]").waitFor()
      else await page.locator("[data-maintenance-status]").first().waitFor()
      assert.equal(requests.filter((p) => p === "/result").length, 1)
      assert.equal(authorizations.length, 1)
      assert.equal(await page.evaluate((k) => sessionStorage.getItem(k), pending), null)
      return
    }
    if (mode === "active-expiry") {
      await page.locator("[data-maintenance-status]").first().waitFor()
      await page.clock.fastForward(601000)
      await retry.waitFor()
      assert.match(await error.innerText(), /已过期/)
      await activate(error.getByRole("button", { name: "关闭" }))
      await error.waitFor({ state: "detached" })
      await activate(login)
      await page.waitForURL(config.brokerOrigin + "/login?**")
      assert.equal(authorizations.length, 2)
      return
    }
    if (["normal", "blocked-popup", "popup"].includes(mode)) {
      await page.locator("[data-maintenance-status]").first().waitFor()
      assert.equal(page.url(), start)
      assert.equal(await page.evaluate((k) => sessionStorage.getItem(k), pending), null)
      assert.equal(await page.locator(".login-feedback").count(), 0)
      if (mode === "popup") {
        const before = requests.length
        await page
          .locator('[data-maintenance-action="reconnect"]')
          .first()
          .evaluate((el) => el.click())
        await page.locator(".login-feedback").waitFor({ state: "detached" })
        assert.equal(authorizations.length, 2)
        assert.equal(authorizations[1].searchParams.get("mode"), "popup")
        assert.equal(requests[before], "/prepare")
        assert(requests.slice(before).includes("/result"))
        assert.equal(page.url(), start)
        assert.equal(await page.evaluate((k) => sessionStorage.getItem(k), pending), null)
      }
      if (mode === "blocked-popup") {
        await page
          .locator('[data-maintenance-action="reconnect"]')
          .first()
          .evaluate((el) => el.click())
        await retry.waitFor()
        assert.match(await error.innerText(), /允许.*登录窗口/)
      }
      return
    }
    if (mode === "claim-timeout") {
      await page.locator(".login-feedback button").first().waitFor()
      await page.clock.fastForward(21000)
      await retry.waitFor()
      assert.match(await error.innerText(), /超时/)
    }
    if (mode === "pending") await page.locator(".login-feedback button").first().click()
    await retry.waitFor()
    if (mode === "refusal") assert.match(await error.innerText(), /取消 GitHub 授权/)
    if (mode === "manifest-error") assert.match(await error.innerText(), /维护组件/)
    if (mode === "editor-error") {
      assert(requests.includes("editor"))
      assert.match(await error.innerText(), /编辑器加载失败/)
    }
    assert.equal(page.url(), start)
    assert.equal(await page.evaluate((k) => sessionStorage.getItem(k), pending), null)
    const rect = await retry.boundingBox()
    assert(
      rect.x >= 0 &&
        rect.x + rect.width <= width &&
        rect.y + rect.height <= page.viewportSize().height,
    )
    await activate(retry)
    await page.waitForURL(config.brokerOrigin + "/login?**")
    assert.equal(authorizations.length, 2)
    assert.notEqual(url.searchParams.get("channel"), authorizations[1].searchParams.get("channel"))
  } finally {
    releasePage()
    await page.close()
    assert.deepEqual(errors, [])
  }
}
try {
  for (const [width, admin, modes] of [
    [
      352,
      false,
      [
        "normal",
        "double",
        "refusal",
        "interrupted",
        "expired",
        "back",
        "throttled",
        "stalled",
        "native",
        "recover",
        "retry-import",
        "storage",
        "slow-session",
        "pending",
        "manifest-error",
        "offline",
        "claim-timeout",
        "active-expiry",
        "early",
        "missing-page-scripts",
      ],
    ],
    [1440, false, ["native", "recover", "normal", "refusal", "blocked-popup", "popup"]],
    [
      352,
      true,
      [
        "throttled",
        "retry-editor",
        "editor-error",
        "refusal",
        "double",
        "interrupted",
        "expired",
        "storage",
        "back",
        "offline",
      ],
    ],
  ]) {
    for (const mode of modes) {
      try {
        await check(width, admin, mode)
      } catch (error) {
        console.error("failed", width, admin ? "admin" : "main", mode)
        throw error
      }
    }
    console.log(width, admin ? "admin" : "main", modes.length, "login checks passed")
  }
} finally {
  await browser.close()
}
