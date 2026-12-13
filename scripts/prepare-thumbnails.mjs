// Run against a clean image repository and a *guest* snapshot. Write derived
// files only to a new staging directory. This script never uploads anything.
import fs from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import sharp from "sharp"
import { DEFAULT_IMAGE_HOST as host } from "./lib/image-host.mjs"
const [repo, url, out] = process.argv.slice(2)
if (!repo || !url || !out)
  throw Error(
    "Usage: node scripts/prepare-thumbnails.mjs <image-repo> <site-base> <new-staging-dir>",
  )
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { maxBuffer: 32 * 1024 * 1024 })
const head = git("rev-parse", "HEAD").toString().trim()
const source = "https://raw.githubusercontent.com/" + host.repository + "/"
const cards = []
for (let page = 1; page <= 100; page++) {
  const response = await fetch(new URL("api/content/memories?view=timeline&page=" + page, url), {
    credentials: "omit",
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw Error("Public list unavailable")
  const result = await response.json()
  if (
    result.owner !== false ||
    !result.memories.every((c) => c.visibility === "PUBLIC" && c.status === "NORMAL")
  )
    throw Error("Guest-only snapshot required")
  cards.push(...result.memories)
  if (cards.length === result.total && new Set(cards.map((c) => c.id)).size === result.total) break
  if (!result.memories.length || page === 100) throw Error("Incomplete snapshot")
}
const originals = new Map()
for (const card of cards) {
  for (const { storage } of card.attachments || []) {
    if (
      storage?.repository !== host.repository ||
      !/^img\/memory\/[a-f0-9]{64}\.(png|jpg|webp)$/.test(storage.path)
    )
      continue
    if (storage.path.split("/").pop().split(".")[0] !== storage.sha256)
      throw Error("Incorrect storage digest")
    originals.set(storage.path, storage.sha256)
  }
}
const html = await fs.readFile("public/notes/index.html", "utf8")
const { notes } = JSON.parse(html.match(/id="listing-records">([^<]+)<\/script>/)[1])
for (const row of notes) {
  const src = row[7]
  if (!src?.startsWith(source)) continue
  const [rev, ...rest] = src.slice(source.length).split("/")
  const name = rest.join("/")
  if (!/^img\/(?:\d{10,20}|[a-f0-9]{64})\.(png|jpg|webp)$/.test(name)) continue
  if (rev === "main" && /^img\/\d{10,20}\./.test(name)) originals.set(name, null)
  else if (/^[a-f0-9]{40}$/.test(rev) && /^img\/[a-f0-9]{64}\./.test(name))
    originals.set(name, name.slice(4, 68))
}
await fs.mkdir(out)
const sizes = {},
  articles = []
let oldBytes = 0,
  newBytes = 0,
  skipped = 0
for (const [file, digest] of [...originals].sort()) {
  const original = git("show", head + ":" + file)
  if (digest && createHash("sha256").update(original).digest("hex") !== digest)
    throw Error("Mismatched bytes")
  const name = file.split("/").pop()
  const memory = file.startsWith("img/memory/")
  const key = name.slice(0, 16)
  const limit = memory ? 640 : 320
  const { data, info } = await sharp(original, { limitInputPixels: 50000000 })
    .autoOrient()
    .resize(limit, limit, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 76, effort: 3 })
    .toBuffer({ resolveWithObject: true })
  oldBytes += original.length
  if (data.length >= original.length) {
    skipped++
    newBytes += original.length
    continue
  }
  if (memory) {
    if (Object.hasOwn(sizes, key)) throw Error("Ambiguous prefix")
    sizes[key] = [info.width, info.height]
  } else articles.push(name)
  newBytes += data.length
  const target = "img/previews/v1/" + (memory ? "memory/" : "") + name + ".webp"
  await fs.mkdir(out + "/" + target.slice(0, target.lastIndexOf("/")), { recursive: true })
  await fs.writeFile(out + "/" + target, data, { flag: "wx" })
}
await fs.writeFile(out + "/catalog.json", JSON.stringify({ head, articles, sizes }) + "\n")
console.log({
  memory: Object.keys(sizes).length,
  articles: articles.length,
  skipped,
  oldBytes,
  newBytes,
})
