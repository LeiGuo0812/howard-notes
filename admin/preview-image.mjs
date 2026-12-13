import sizes from "./memory-sizes.json" with { type: "json" }
import { revision } from "../scripts/lib/thumbnail-set.mjs"
import { DEFAULT_IMAGE_HOST } from "../scripts/lib/image-host.mjs"

export function memoryThumbnail(source) {
  const prefix = "https://raw.githubusercontent.com/"
  if (!source.startsWith(prefix)) return
  let url
  try {
    url = new URL(source)
  } catch {
    return
  }
  if (url.search || url.username || url.password) return
  const path = url.pathname.split("/")
  const name = path.pop()
  if (!/^[a-f0-9]{64}\.(?:png|jpg|webp|avif)$/.test(name)) return
  const marker = /^#hn-preview=(\d{1,3})x(\d{1,3})$/.exec(url.hash)
  if (
    marker &&
    /^[a-f0-9]{40}$/.test(path[3]) &&
    marker.slice(1).every((v) => +v > 0 && +v <= 640)
  ) {
    url.hash = ""
    url.pathname = path.join("/") + "/previews/v1/" + name + ".webp"
    return { src: url.href, width: +marker[1], height: +marker[2] }
  }
  const base = prefix + DEFAULT_IMAGE_HOST.repository + "/"
  const size = sizes[name.slice(0, 16)]
  if (
    size &&
    source.startsWith(base) &&
    /^[a-f0-9]{40}$/.test(path[3]) &&
    path.slice(4).join("/") === "img/memory"
  )
    return {
      src: base + revision + "/img/previews/v1/memory/" + name + ".webp",
      width: size[0],
      height: size[1],
    }
}
export function displayMemoryImage(image, url) {
  const preview = memoryThumbnail(url)
  image.loading = "lazy"
  image.decoding = "async"
  image.referrerPolicy = "no-referrer"
  if (preview) {
    image.width = preview.width
    image.height = preview.height
    image.dataset.fullSize = url
    image.addEventListener(
      "error",
      () => {
        image.src = url
      },
      { once: true },
    )
  }
  image.src = preview?.src || url
}
