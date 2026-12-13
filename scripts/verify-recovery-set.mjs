// Offline only. Run after authenticated backup-verify.mjs in an isolated directory.
// This tool reads a restored database. It never applies it to a running service.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { parseArgs } from "node:util"
import { fileInfo, validateBackupManifest, verifyFile } from "./lib/offsite-backup.mjs"

const { values: v } = parseArgs({
  options: Object.fromEntries(
    ["snapshot", "database", "report", "source", "images", "projection"].map((k) => [
      k,
      { type: "string" },
    ]),
  ),
})
for (const k of ["snapshot", "database", "report", "source", "images"])
  assert(v[k], "Missing --" + k)
const json = async (p) => JSON.parse(await readFile(p, "utf8"))
const asset = (name) => path.join(v.snapshot, name)
const receipt = await json(asset("receipt.json"))
const manifest = await json(asset("manifest.json"))
const { completedAt, id } = manifest.snapshot
const tag =
  "hn-offsite-snapshot-" +
  new Date(completedAt).toISOString().slice(0, 10) +
  "-" +
  manifest.identity.slice(0, 24)
validateBackupManifest(
  { identity: manifest.identity, kind: "snapshot", tag, completedAt },
  manifest,
  receipt,
)
for (const file of receipt.files) await verifyFile(asset(file.name), file)
const report = await json(v.report)
assert(
  report.snapshot === id && report.integrity === "ok" && report.originalBytesVerified === true,
  "Unverified restoration",
)
const temp = await mkdtemp(path.join(tmpdir(), "hn-offline-check-"))
const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: "file", GIT_TERMINAL_PROMPT: "0" },
  })
async function clone(name) {
  const file = path.resolve(v[name])
  // Check the entire archive before running Git. Never check out recovered files.
  const { sha256, bytes } = await fileInfo(file, "archive.gitbundle")
  const entry = manifest.archives.find((a) => a.asset.sha256 === sha256 && a.asset.bytes === bytes)
  assert(entry, "Wrong " + name + " bundle")
  const repo = path.join(temp, name)
  git(temp, "clone", "--bare", "--quiet", "--", file, repo)
  git(repo, "fsck", "--full", "--no-progress")
  assert.equal(git(repo, "rev-parse", "HEAD").toString().trim(), entry.head.sha)
  return { repo, ...entry }
}
let db
try {
  const source = await clone("source"),
    images = await clone("images")
  assert(source.repository !== images.repository)
  const catalog = JSON.parse(git(source.repo, "show", "HEAD:library/catalog.json"))
  const published = catalog.articles.filter((a) => a.published)
  const publicIds = new Set(published.map((a) => a.id))
  assert.equal(publicIds.size, published.length)
  const tree = new Map(
    git(source.repo, "ls-tree", "-rz", "HEAD", "--", "library/notes")
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((row) => [row.slice(row.indexOf("\t") + 1), row.split("\t")[0].split(" ")[2]]),
  )
  const projection = v.projection ? await json(v.projection) : null
  if (projection) {
    assert.equal(projection.commit, source.head.sha)
    assert.equal(projection.documents.length, published.length)
  }
  for (const { file, id } of published) {
    const blob = tree.get("library/" + file)
    assert(blob, "Missing public file")
    if (projection)
      assert(
        projection.documents.some((d) => d.id === id && d.file === file && d.sourceSha === blob),
        "Public source mismatch",
      )
  }
  db = new DatabaseSync(path.resolve(v.database), { readOnly: true })
  db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON")
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok")
  for (const [table, n] of Object.entries(report.rowCounts)) {
    assert(/^[a-z_]+$/.test(table))
    assert.equal(db.prepare("SELECT count(*) AS n FROM " + table).get().n, n)
  }
  const privateIds = db.prepare("SELECT id FROM personal_articles WHERE status='ACTIVE'").all()
  assert(
    privateIds.every((a) => !publicIds.has(a.id)),
    "Private/public id overlap",
  )
  let matched = 0,
    other = 0
  for (const row of db
    .prepare("SELECT metadata,sha256,size FROM memory_files WHERE complete=1")
    .iterate()) {
    const s = JSON.parse(row.metadata).storage
    if (s?.provider !== "github") {
      other++
      continue
    }
    assert(
      s.repository === images.repository &&
        /^[a-f0-9]{40}$/.test(s.commit) &&
        typeof s.path === "string" &&
        !s.path.split("/").some((p) => !p || p === ".." || p === "."),
      "Unexpected attachment reference",
    )
    const data = git(images.repo, "cat-file", "blob", s.commit + ":" + s.path)
    assert(
      data.length === row.size &&
        row.size === s.size &&
        s.sha256 === row.sha256 &&
        createHash("sha256").update(data).digest("hex") === row.sha256,
      "Attachment mismatch",
    )
    matched++
  }
  console.log(
    JSON.stringify({
      snapshot: id,
      published: published.length,
      sourceHashesChecked: !!projection,
      activePrivate: privateIds.length,
      rows: report.rows,
      verifiedGitHubFiles: matched,
      otherStorage: other,
    }),
  )
} finally {
  db?.close()
  await rm(temp, { recursive: true, force: true })
}
