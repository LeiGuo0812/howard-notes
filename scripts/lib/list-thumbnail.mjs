import { revision, articles } from "./thumbnail-set.mjs"
import { DEFAULT_IMAGE_HOST } from "./image-host.mjs"
const base = "https://raw.githubusercontent.com/" + DEFAULT_IMAGE_HOST.repository + "/"
export function articlePreview(source) {
  if (!source.startsWith(base + "main/img/")) return
  const name = source.slice((base + "main/img/").length)
  if (articles.includes(name)) return base + revision + "/img/previews/v1/" + name + ".webp"
}
