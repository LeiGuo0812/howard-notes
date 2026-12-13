import { articlePreview } from "../../../scripts/lib/list-thumbnail.mjs"
// A list keeps only the active page in the DOM. Timeline builds its full set
// only after the visitor asks for it. Both views use the same public data.
export type ListingItem = {
  noteId: string
  title: string
  created: string
  modified: string
  category: string
  excerpt: string
  href: string
  thumbnail: string
  tags: Set<string>
  search: string
  showCategory: boolean
}
type CompactRow = [string, string, string, string, string, string, [string, string][], string]
export function articleRecords(list: HTMLOListElement) {
  const data = document.getElementById("listing-records")?.textContent
  // Navigation can cross a deployment while an older HTML response is in flight.
  if (!data)
    return Array.from(list.querySelectorAll<HTMLLIElement>(":scope>li")).map((li) => {
      const d = li.dataset
      let tags: string[] = []
      try {
        tags = JSON.parse(d.tags || "[]")
      } catch {}
      li.hidden = false
      return {
        noteId: d.noteId || "",
        title: d.title || "",
        created: d.created || "",
        modified: d.modified || "",
        category: li.querySelector("small")?.textContent || "",
        excerpt: li.querySelector("p")?.textContent || "",
        href: li.querySelector("a")?.href || "",
        thumbnail: li.querySelector("img")?.src || "",
        tags: new Set(tags),
        search: (d.search || "").toLocaleLowerCase(),
        showCategory: !!li.querySelector("small"),
      }
    })
  const { notes, showCategory, base } = JSON.parse(data) as {
    notes: CompactRow[]
    showCategory: boolean
    base: string
  }
  return notes.map(
    ([noteId, title, created, modified, category, excerpt, labels, thumbnail]): ListingItem => ({
      noteId,
      title,
      created,
      modified,
      category,
      excerpt,
      showCategory,
      thumbnail,
      href: base + noteId,
      search: [title, category, ...labels.map((t) => t[1])].join(" ").toLocaleLowerCase(),
      tags: new Set(labels.map((t) => t[0])),
    }),
  )
}
function element<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string) {
  const node = document.createElement(tag)
  node.className = cls
  if (text) node.textContent = text
  return node
}
export function articleLink(row: ListingItem, field: "modified" | "created") {
  const link = element("a", "internal article-row")
  link.href = row.href
  link.dataset.noPopover = "true"
  const body = element("div", "article-row-copy")
  const meta = element("div", "article-row-meta")
  if (row.showCategory) meta.append(element("small", "", row.category))
  const time = element("time", "", row[field])
  time.dateTime = row[field]
  time.title = "创建 " + row.created + " · 更新 " + row.modified
  meta.append(time)
  body.append(element("span", "article-row-title", row.title), meta)
  if (row.excerpt) body.append(element("p", "article-row-excerpt", row.excerpt))
  link.append(body)
  if (row.thumbnail) {
    const wrapper = element("span", "article-thumbnail")
    wrapper.setAttribute("aria-hidden", "true")
    const image = document.createElement("img")
    image.loading = "lazy"
    image.decoding = "async"
    image.alt = ""
    image.width = 128
    image.height = 96
    image.referrerPolicy = "no-referrer"
    image.dataset.articleThumbnail = ""
    const preview = articlePreview(row.thumbnail)
    if (preview) image.dataset.original = row.thumbnail
    image.src = preview || row.thumbnail
    wrapper.append(image)
    link.append(wrapper)
  }
  return link
}
export function drawListing(
  list: HTMLOListElement,
  items: ListingItem[],
  field: "modified" | "created",
) {
  const current = new Map(
    Array.from(list.children).map((el) => [(el as HTMLElement).dataset.noteId, el]),
  )
  const visible = items.map((row) => {
    let li = current.get(row.noteId)
    if (!li) {
      const node = document.createElement("li")
      node.dataset.noteId = row.noteId
      node.append(articleLink(row, field))
      li = node
    } else {
      const time = li.querySelector("time")
      if (time && time.dateTime !== row[field]) time.textContent = time.dateTime = row[field]
    }
    return li
  })
  if (
    visible.length !== list.children.length ||
    visible.some((li, index) => li !== list.children[index])
  )
    list.replaceChildren(...visible)
}
