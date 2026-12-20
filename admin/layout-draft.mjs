import { defaultTopic, topicList, validateSite } from "../scripts/lib/site-settings.mjs"
const KEY = "howard-notes:layout-draft:v1"
export function readLayoutDraft(storage) {
  try {
    const raw = storage.getItem(KEY)
    if (!raw || raw.length > 200000) return null
    const value = JSON.parse(raw)
    if (value.version !== 1 || typeof value.openedSha !== "string") return null
    validateSite(value.settings)
    value.editorTopicIds = Array.isArray(value.editorTopicIds) ? value.editorTopicIds : []
    return value
  } catch {
    return null
  }
}
export function writeLayoutDraft(storage, openedSha, settings, editorTopicIds = [], baseSettings) {
  storage.setItem(
    KEY,
    JSON.stringify({
      version: 1,
      openedSha,
      settings,
      editorTopicIds,
      baseSettings,
      savedAt: new Date().toISOString(),
    }),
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

// Creation uses the same stable ID as an article published before its layout.
// A display title may have changed independently of the stored category.
export function findTopic(topics, title) {
  return (
    topics.find((item) => item.title.trim() === title) ||
    topics.find((item) => item.category === title)
  )
}

export function resolveTopic(topics, raw) {
  const title = raw.trim()
  if (!title) throw new Error("请输入专题名称。")
  if (title.length > 60) throw new Error("专题名称不能超过 60 个字符。")
  const match = findTopic(topics, title)
  if (match) return { topic: match, created: false }
  if (topics.length >= 80) throw new Error("最多可设置 80 个专题。")
  const topic = defaultTopic(title)
  if (topics.some((item) => item.id === topic.id)) throw new Error("专题标识重复，请换一个名称。")
  return { topic, created: true }
}

// Pending names belong to the local editor. Manual layout publication and
// preview must exclude these rows, even after a rename or visibility toggle.
export function pendingTopicIds(topics, editorTopicIds, snapshot) {
  const known = new Set([
    ...snapshot.settings.topics.map((topic) => topic.category),
    ...snapshot.catalog.articles.filter((a) => a.published).map((a) => a.category),
  ])
  return new Set(
    topics
      .filter((topic) => editorTopicIds.has(topic.id) && !known.has(topic.category))
      .map((topic) => topic.id),
  )
}

export function publicLayout(working, pending) {
  return { ...working, topics: working.topics.filter((topic) => !pending.has(topic.id)) }
}

// An article publication may append default topics while the editor is closed.
// Advance the conflict baseline only when every other public field and every
// previous topic (including its position) is still exactly the one we opened.
export function rebaseTopicDraft(draft, snapshot) {
  if (draft.openedSha === snapshot.siteSha) return draft
  const base = draft.baseSettings
  const next = snapshot.settings
  if (!Array.isArray(base?.topics) || next.topics.length <= base.topics.length) return draft
  const additions = next.topics.slice(base.topics.length)
  const previous = { ...next, topics: next.topics.slice(0, base.topics.length) }
  if (
    JSON.stringify(previous) !== JSON.stringify(base) ||
    additions.some(
      (topic) => JSON.stringify(topic) !== JSON.stringify(defaultTopic(topic.category)),
    )
  )
    return draft

  const topics = [...draft.settings.topics]
  const pending = new Set(draft.editorTopicIds)
  const added = new Set(additions.map((topic) => topic.id))
  for (const topic of additions) {
    const local = topics.find((item) => item.category === topic.category)
    if (local && local.id !== topic.id) return draft
    if (!local && topics.some((item) => item.id === topic.id || item.title === topic.title))
      return draft
    if (!local) topics.push(topic)
  }
  if (topics.length > 80) return draft
  // An untouched editor-only tail follows publication order when several
  // queued articles finish out of order. Preserve explicit reorders/renames.
  const tail = topics.slice(base.topics.length)
  if (
    JSON.stringify(topics.slice(0, base.topics.length)) === JSON.stringify(base.topics) &&
    tail.every((item) => pending.has(item.id) || added.has(item.id)) &&
    JSON.stringify(tail.filter((item) => pending.has(item.id)).map((item) => item.id)) ===
      JSON.stringify([...pending])
  ) {
    const byId = new Map(tail.map((topic) => [topic.id, topic]))
    topics.splice(
      base.topics.length,
      tail.length,
      ...additions.map((item) => byId.get(item.id)),
      ...tail.filter((item) => !added.has(item.id)),
    )
  }
  return {
    ...draft,
    openedSha: snapshot.siteSha,
    baseSettings: next,
    settings: { ...draft.settings, topics },
    editorTopicIds: [...pendingTopicIds(topics, pending, snapshot)],
  }
}
