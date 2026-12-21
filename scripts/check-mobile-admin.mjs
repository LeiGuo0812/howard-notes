// Optional Playwright check against the built assets. No browser profile or network access.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { BRANCH, REPOSITORY } from "./lib/catalog.mjs"
const { chromium } = createRequire(import.meta.url)("playwright")
const site = "https://local.invalid/howard-notes/"
const root = path.resolve("public")
const login = "mobile-fixture"
const articles = Array.from({ length: 48 }, (_, index) => ({
  id: "test-" + index,
  file: "notes/test-" + index + ".md",
  title: "测试文章" + String(index).padStart(2, "0") + (index === 24 ? "长标题abc".repeat(36) : ""),
  category: "专题",
  date: "2026-01-01",
  published: true,
}))
const blobs = new Map()
function file(name, text) {
  const sha = createHash("sha1")
    .update("blob " + Buffer.byteLength(text) + "\0" + text)
    .digest("hex")
  blobs.set(sha, Buffer.from(text).toString("base64"))
  return { path: name, mode: "100644", type: "blob", sha }
}
const tree = [
  file("library/site.json", await fs.readFile("library/site.json", "utf8")),
  file("library/catalog.json", JSON.stringify({ version: 2, articles })),
  ...articles.map((a) => file("library/" + a.file, "正文")),
]
async function fixture(route) {
  const req = route.request()
  const url = new URL(req.url())
  const json = (data) =>
    route.fulfill({ json: data, headers: { "access-control-allow-origin": "*" } })
  if (url.hostname === "api.github.com") {
    if (req.method() === "OPTIONS")
      return route.fulfill({
        headers: {
          "access-control-allow-origin": "*",
          "access-control-allow-headers": "authorization,content-type,accept,x-github-api-version",
        },
      })
    const repo = "/repos/" + REPOSITORY
    if (url.pathname === "/user") return json({ login })
    if (url.pathname === repo) return json({ permissions: { push: true } })
    const api = url.pathname.slice(repo.length)
    if (api === "/git/ref/heads/" + BRANCH) return json({ object: { sha: "a".repeat(40) } })
    if (api.startsWith("/git/commits/")) return json({ tree: { sha: "b".repeat(40) } })
    if (api.startsWith("/git/trees/")) return json({ tree, truncated: false })
    if (api.startsWith("/git/blobs/"))
      return json({ content: blobs.get(api.split("/").pop()), encoding: "base64" })
    return route.abort()
  }
  if (!url.href.startsWith(site)) return route.abort()
  const name = decodeURIComponent(url.pathname.slice(new URL(site).pathname.length)) || "index.html"
  if (name === "runtime-config.json")
    return json({ enabled: true, version: 1, apiBase: site + "api/content" })
  if (name === "api/content/session")
    return json({
      login,
      token: "fixture",
      expiresAt: Date.now() + 3600000,
      serverTime: Date.now(),
    })
  if (name.startsWith("api/content/personal/")) {
    const key = name.split("/").pop()
    return json({ [key]: [], total: 0, pageSize: 200, page: 1 })
  }
  const asset = path.resolve(root, name)
  if (!asset.startsWith(root + path.sep)) return route.abort()
  try {
    await route.fulfill({ path: asset })
  } catch {
    await route.abort()
  }
}
const browser = await chromium.launch()
try {
  for (const panel of [false, true]) {
    const page = await browser.newPage({
      viewport: { width: 352, height: 714 },
      isMobile: true,
      hasTouch: true,
      serviceWorkers: "block",
    })
    page.setDefaultTimeout(10000)
    await page.addInitScript(() =>
      localStorage.setItem("howard-notes:session-present:v1", String(Date.now() + 60000)),
    )
    await page.route("**/*", fixture)
    await page.goto(site + (panel ? "" : "admin/index.html"), { waitUntil: "domcontentloaded" })
    if (panel) await page.locator('[data-maintenance-action="articles"]').first().tap()
    const list = page.locator("#article-list")
    const rows = list.locator("button.article-item")
    await rows.last().waitFor()
    assert.equal(await rows.count(), articles.length)
    for (const [width, height, minRows] of [
      [320, 568, 4],
      [844, 390, 2],
      [352, 714, 7],
    ]) {
      await page.setViewportSize({ width, height })
      const sizes = await list.evaluate((el) => {
        const root = el.getRootNode()
        const tabs = root.querySelector("#admin-tabs")
        const outer = root.host || document.documentElement
        const box = el.getBoundingClientRect()
        const fits = [tabs, outer, el, el.parentElement].every(
          (node) => node.scrollWidth <= node.clientWidth + 1,
        )
        return {
          fits,
          visible: [...el.children].filter((item) => {
            const b = item.getBoundingClientRect()
            return b.top >= box.top - 1 && b.bottom <= Math.min(innerHeight, box.bottom) + 1
          }).length,
        }
      })
      assert(sizes.fits && sizes.visible >= minRows, JSON.stringify({ panel, width, sizes }))
    }
    const offset = await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight
      return el.scrollTop
    })
    assert(offset > 0)
    await rows.last().tap()
    const body = page.locator("#body")
    await body.fill("未保存的改动")
    await page.locator("#back-to-list").tap()
    assert.equal(await list.evaluate((el) => el.scrollTop), offset)
    await page.locator("#resume-edit").tap()
    assert.equal(await body.inputValue(), "未保存的改动")
    await page.locator("#tab-articles").tap()
    await page.locator("#search").fill("长标题")
    assert.equal(await rows.count(), 1)
    assert.equal(await page.locator("#article-count").textContent(), "1 / 48 篇")
    await page.close()
    console.log(panel ? "Main-site panel passed." : "Standalone admin passed.")
  }
} finally {
  await browser.close()
}
