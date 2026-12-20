import { topicList, validateSite } from "../scripts/lib/site-settings.mjs"
const KEY = "howard-notes:layout-draft:v1"
export function readLayoutDraft(storage) {
  try {
    const raw = storage.getItem(KEY)
    if (!raw || raw.length > 200000) return null
    const value = JSON.parse(raw)
    if (value.version !== 1 || typeof value.openedSha !== "string") return null
    validateSite(value.settings)
    return value
  } catch {
    return null
  }
}
export function writeLayoutDraft(storage, openedSha, settings) {
  storage.setItem(
    KEY,
    JSON.stringify({ version: 1, openedSha, settings, savedAt: new Date().toISOString() }),
  )
}
export function clearLayoutDraft(storage) {
  storage.removeItem(KEY)
}

// Draft topics are suggestions in the owner editor only. Never merge the
// private catalog or unsaved layout into the public settings snapshot.
export function editorTopics(snapshot, draft) {
  const topics = topicList(snapshot.settings, snapshot.catalog.articles)
  if (!draft || draft.openedSha !== snapshot.siteSha) return topics
  const byCategory = new Map(topics.map((topic) => [topic.category, topic]))
  for (const topic of draft.settings.topics) {
    const title = topic.title.trim()
    if (!title || !topic.category.trim()) continue
    byCategory.set(topic.category, { ...topic, title })
  }
  return [...byCategory.values()]
}
