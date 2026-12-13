import YAML from "yaml"
import { slugTag } from "@quartz-community/utils"
import { unified } from "unified"
import remarkParse from "remark-parse"
import remarkMath from "remark-math"
import { GitHubFlavoredMarkdown } from "@quartz-community/github-flavored-markdown"
import { topicList, collectionArticles, validateSite } from "./site-settings.mjs"
import { splitNote } from "./library-render.mjs"
import { safeRelative } from "./catalog.mjs"
import { createdDay, modifiedDay } from "./note-dates.mjs"
import { sectionLimit, sitePages } from "./site-design.mjs"

const utf8 = new TextDecoder("utf-8", { ignoreBOM: true })

export const EXCERPT_VERSION = "semantic-1"
const excerptParser = unified()
  .use(remarkParse)
  .use(remarkMath)
  .use(GitHubFlavoredMarkdown({ enableSmartyPants: false }).markdownPlugins({}))
function excerpt(bytes, title) {
  if (!bytes) return ""
  const tree = excerptParser.parse(splitNote(utf8.decode(bytes)).body)
  const textOf = (node) => {
    if (["code", "html", "image", "imageReference", "math", "definition"].includes(node.type))
      return ""
    if (node.type === "inlineMath") {
      const compact = node.value.trim()
      const symbols = {
        "\\kappa": "κ",
        "\\alpha": "α",
        "\\beta": "β",
        "\\sigma": "σ",
        "\\mu": "μ",
        "\\rho": "ρ",
        "\\pi": "π",
      }
      return symbols[compact] || (/^[\p{L}\d+\-=.,() ]{1,24}$/u.test(compact) ? compact : "")
    }
    return node.value ?? node.children?.map(textOf).join("") ?? ""
  }
  const plain = (text) =>
    text
      .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, name, alias) => alias || name)
      .replace(/https?:\/\/\S+/g, "")
      .replace(/\s+/g, " ")
      .trim()
  const paragraphs = [],
    tables = [],
    headings = []
  const collect = (node) => {
    if (node.type === "paragraph") {
      const text = plain(textOf(node))
      if (text && !/^(?:\s*#[\p{L}\p{N}_/-]+\s*)+$/u.test(text) && text !== title)
        paragraphs.push(text)
    } else if (node.type === "table") {
      const rows = node.children
        .slice(0, 2)
        .map((row) =>
          row.children
            .map((cell) => plain(textOf(cell)))
            .filter(Boolean)
            .join(" · "),
        )
        .filter(Boolean)
      if (rows.length) tables.push(rows.join("　/　"))
    } else if (node.type === "heading") {
      const label = plain(textOf(node))
      if (label && label !== title) headings.push(label)
    } else if (["root", "blockquote", "list", "listItem"].includes(node.type))
      node.children.forEach(collect)
  }
  collect(tree)
  const summary = paragraphs.join(" ") || tables[0] || headings.join(" · ")
  return Array.from(summary).slice(0, 140).join("")
}
export function tagList(articles) {
  const tags = new Map()
  for (const article of articles.filter((a) => a.published)) {
    const seen = new Set()
    for (const name of article.tags || []) {
      const parts = name.trim().split("/")
      for (let length = 1; length <= parts.length; length++) {
        const title = parts.slice(0, length).join("/"),
          id = slugTag(title)
        if (!id || !safeRelative(`tags/${id}/index.md`) || seen.has(id)) continue
        seen.add(id)
        const tag = tags.get(id) || { id, title, articleIds: [] }
        tag.articleIds.push(article.id)
        tags.set(id, tag)
      }
    }
  }
  return [...tags.values()]
    .map((tag) => ({ ...tag, count: tag.articleIds.length }))
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, "zh-CN"))
}

export function generateSitePages(
  settings,
  catalog,
  activity,
  legacyPageSize = 24,
  sources = new Map(),
  encode = (text) => Buffer.from(text),
  excerpts = new Map(),
  thumbnails = new Map(),
) {
  validateSite(settings)
  const output = new Map()
  const published = catalog.articles.filter((article) => article.published)
  const topics = topicList(settings, catalog.articles)
  const tags = tagList(published)
  const row = (article) => ({
    id: article.id,
    title: article.title,
    date: modifiedDay(article),
    created: createdDay(article),
    modified: modifiedDay(article),
    category:
      topics.find((topic) => topic.category === article.category)?.title || article.category,
    categoryKey: article.category,
    excerpt:
      article.description ||
      (excerpts.has(article.id)
        ? excerpts.get(article.id)
        : excerpt(sources.get(article.file), article.title)),
    tags: tags
      .filter((tag) => tag.articleIds.includes(article.id))
      .map(({ id, title }) => ({ id, title })),
    ...(thumbnails.has(article.id) ? { thumbnail: thumbnails.get(article.id) } : {}),
  })
  const rows = new Map(published.map((article) => [article.id, row(article)]))
  const markdown = (data, body = "") =>
    encode(`---\n${YAML.stringify({ publish: true, draft: false, ...data })}---\n${body}`)
  output.set(
    "index.md",
    markdown({
      title: settings.home.title,
      description: settings.home.description || settings.brand.subtitle,
      type: "home",
    }),
  )
  output.set("topics/index.md", markdown({ title: "专题", type: "topic-hub" }))
  output.set("tags/index.md", markdown({ title: "标签", type: "tag-hub" }))
  // Only the shell is public; memory data and permissions live in the independent API.
  output.set("memory/index.md", markdown({ title: "记忆卡", type: "memory-hub" }))
  output.set("private/index.md", markdown({ title: "私密文章", type: "private-hub" }))
  output.set("about.md", markdown({ title: settings.about.title }, settings.about.body))
  function listing(route, title, articles, parent, parentLabel, topicId) {
    const aliases = Array.from(
      { length: Math.max(0, Math.ceil(articles.length / legacyPageSize) - 1) },
      (_, i) => `${route}-p${i + 2}`,
    )
    output.set(
      `${route}.md`,
      markdown({
        title,
        type: "listing",
        ...(aliases.length ? { aliases } : {}),
        listing: {
          rows: articles.map((article) => rows.get(article.id)),
          baseRoute: route,
          parent,
          parentLabel,
          total: articles.length,
          ...(topicId ? { topicId } : {}),
        },
      }),
    )
  }
  const all = collectionArticles("all", published)
  listing("notes/index", "文章", all, "index", "首页")
  listing("collections/index", "文章", all, "index", "首页")
  for (const topic of topics)
    listing(
      `topics/${topic.id}`,
      topic.title,
      collectionArticles(
        "recent",
        published.filter((article) => article.category === topic.category),
      ),
      "topics/index",
      "专题",
      topic.id,
    )
  for (const collection of settings.collections)
    listing(
      `collections/${collection.id}`,
      collection.title,
      collectionArticles(collection.id, published),
      "notes/index",
      "全部文章",
    )
  for (const tag of tags)
    listing(
      `tags/${tag.id}`,
      `#${tag.title}`,
      all.filter((article) => tag.articleIds.includes(article.id)),
      "tags/index",
      "标签",
    )
  return {
    output,
    data: {
      settings,
      total: published.length,
      activity,
      topics: topics.map((topic) => {
        const previewPool = collectionArticles(
          "recent",
          published.filter((a) => a.category === topic.category),
        )
          .slice(0, 5)
          .map((a) => rows.get(a.id))
        return {
          ...topic,
          preview: previewPool.slice(0, sitePages(settings).topicPreviewCount),
          previewPool,
        }
      }),
      tags: tags.map(({ articleIds, ...tag }) => tag),
      articles: all.map((article) => rows.get(article.id)),
      featured: collectionArticles("featured", published).map((a) => rows.get(a.id)),
      recent: collectionArticles("recent", published)
        .slice(0, sectionLimit(settings.home.sections.find((section) => section.id === "recent")))
        .map((a) => rows.get(a.id)),
      collections: settings.collections.map((item) => ({
        ...item,
        count: collectionArticles(item.id, published).length,
      })),
    },
  }
}
