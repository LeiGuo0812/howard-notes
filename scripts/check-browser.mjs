// Optional Playwright smoke test. Never use an authenticated profile.
import { createRequire } from "node:module"
import assert from "node:assert/strict"
import path from "node:path"
import { parseArgs } from "node:util"
const { chromium } = createRequire(import.meta.url)("playwright")
const {
  values: { base, built, query },
} = parseArgs({
  options: {
    base: { type: "string" },
    built: { type: "boolean" },
    query: { type: "string", default: "时间" },
  },
})
const site = new URL(base)
assert(site.pathname.endsWith("/"))
const browser = await chromium.launch({
  args: ["--enable-unsafe-swiftshader"],
  ...(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY } } : {}),
})
try {
  for (const width of [1440, 390]) {
    const p = await browser.newPage({
      viewport: { width, height: width === 390 ? 844 : 980 },
      locale: "zh-CN",
      serviceWorkers: "block",
    })
    p.setDefaultTimeout(30000)
    const errors = []
    p.on("pageerror", (e) => errors.push(e.message))
    p.on("console", (m) => {
      if (m.type() === "error" && m.text().includes("[Graph]")) errors.push(m.text().slice(0, 160))
    })
    let count = 0
    p.on("request", (r) => {
      if (new URL(r.url()).pathname.endsWith("/static/contentIndex.json")) count++
    })
    if (built)
      await p.route("**/*", async (route) => {
        const u = new URL(route.request().url())
        if (u.origin === "https://cdn.jsdelivr.net" && route.request().resourceType() === "script")
          return route.continue()
        if (!u.href.startsWith(site.href)) return route.abort()
        let name = decodeURIComponent(u.pathname.slice(site.pathname.length))
        if (name.startsWith("api/")) return route.fulfill({ status: 404, body: "" })
        if (name.endsWith("/") || !name) name += "index.html"
        else if (!path.extname(name)) name += ".html"
        const file = path.resolve("public", name)
        if (!file.startsWith(path.resolve("public") + path.sep)) return route.abort()
        try {
          await route.fulfill({ path: file })
        } catch {
          await route.fulfill({ status: 404, body: "" })
        }
      })
    await p.goto(site.href, { waitUntil: "load" })
    const input = p.locator(".search-bar")
    assert.equal(await input.count(), 1)
    await p.waitForTimeout(400)
    assert.equal(count, 0, "Unexpected initial index request")
    await p.keyboard.press("Control+k")
    await input.waitFor({ state: "visible" })
    assert.equal(count, 0)
    await input.fill(query)
    const card = p.locator(".results-container a.result-card").first()
    await card.waitFor()
    assert.equal(count, 1, "One search must load the index just once")
    const url = p.url()
    await input.dispatchEvent("keydown", { key: "Enter", isComposing: true })
    assert.equal(p.url(), url)
    assert(await input.isVisible())
    await input.press("Enter")
    await p.waitForURL((u) => u.href !== url)
    await p.goBack()
    await p.waitForURL(url)
    await p.keyboard.press("Control+Shift+k")
    await p.locator(".tag-suggestion-item").first().waitFor()
    await input.press("Escape")
    await input.waitFor({ state: "hidden" })
    const links = p.locator('a.internal[href*="/notes/note-"]')
    if (!(await links.count())) await p.goto(new URL("notes/", site).href)
    // A retained SVG graph link exposes SVGAnimatedString instead of an HTML href.
    const article = await links
      .first()
      .evaluate((el) => new URL(el.getAttribute("href"), document.baseURI).href)
    count = 0
    await p.goto(article, { waitUntil: "load" })
    const button = p.locator(".global-graph-icon")
    if (await p.locator(".reading-tools summary").isVisible())
      await p.locator(".reading-tools summary").click()
    await button.waitFor()
    assert.equal(count, 0, "Local diagram loaded the global index")
    await button.click()
    const canvas = p.locator(".global-graph-container canvas")
    await canvas.waitFor({ timeout: 44000 })
    await p.waitForFunction(
      () => document.querySelector(".global-graph-container canvas")?.width > 0,
    )
    await p.waitForTimeout(650)
    assert.deepEqual(errors, [])
    assert.equal(count, 1, "One graph must load the index just once")
    await p.keyboard.press("Escape")
    await canvas.waitFor({ state: "hidden" })
    assert.deepEqual(errors, [])
    console.log(width, "search, composition, history, tags, local and global graphs passed")
    await p.close()
  }
} finally {
  await browser.close()
}
