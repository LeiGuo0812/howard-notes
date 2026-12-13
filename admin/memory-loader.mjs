import { requestOwnerAccess } from "./owner-access.mjs"
import { mountHomeMemoryPreviews } from "./home-memory-previews.mjs"

let modulePromise
let mountedHub
let controller
let version = 0
let homeController, mountedHome

function setupHomeMemories() {
  const home = document.getElementById("home-memory-previews")
  if (!home || home === mountedHome) return
  mountedHome = home
  homeController?.destroy()
  homeController = mountHomeMemoryPreviews(home, {
    siteBase: new URL(home.dataset.memoryBase, location.href).href,
  })
  window.addCleanup?.(() => {
    homeController?.destroy()
    homeController = null
    mountedHome = null
  })
}

export function setupMemories() {
  setupHomeMemories()
  const hub = document.getElementById("memory-hub")
  if (!hub || hub === mountedHub) return
  const request = ++version
  mountedHub = hub
  const base = new URL(hub.dataset.memoryBase, location.href)
  // Overlap only the anonymous default page with the versioned client.
  const shouldPrefetch = !location.search && !requestOwnerAccess()?.token
  let prefetchConfig
  const runtimeConfig = fetch(new URL("runtime-config.json", base), { cache: "no-store" })
    .catch(() => null)
    .then((response) => {
      if (shouldPrefetch) prefetchConfig = response?.clone()
      return response
    })
  const initialPage = {}
  if (shouldPrefetch) {
    initialPage.result = runtimeConfig
      .then(async (response) => {
        if (!response?.ok || request !== version || !hub.isConnected) return
        const config = await prefetchConfig.json()
        if (!config.enabled || requestOwnerAccess()?.token) return
        const url = new URL(config.apiBase, base)
        if (url.origin !== location.origin) return
        initialPage.url =
          url.href.replace(/\/$/, "") +
          "/memories?page=1&pageSize=20&sort=created-desc&q=&tag=&status=NORMAL"
        const page = await fetch(initialPage.url, { cache: "no-store", credentials: "omit" })
        if (page.ok) return page.json()
      })
      .catch(() => null)
  }
  if (!modulePromise) {
    modulePromise = (async () => {
      const response = await fetch(new URL("memory-assets/manifest.json", base), {
        cache: "no-store",
      })
      if (!response.ok) throw new Error("记忆卡组件暂时无法加载。")
      const manifest = await response.json()
      if (!/^memory-[A-Z0-9]+\.js$/.test(manifest.entry))
        throw new Error("记忆卡版本不正确，请刷新后重试。")
      return import(new URL(`memory-assets/${manifest.entry}`, base).href)
    })().catch((error) => {
      modulePromise = null
      throw error
    })
  }
  void modulePromise
    .then(async ({ mountMemories }) => {
      if (request !== version || !hub.isConnected) return
      controller?.destroy()
      controller = await mountMemories(hub, { siteBase: base.href, runtimeConfig, initialPage })
      window.addCleanup?.(() => {
        version++
        controller?.destroy()
        controller = null
        mountedHub = null
      })
    })
    .catch((error) => {
      if (request === version && hub.isConnected) {
        hub.removeAttribute("data-first-load")
        hub.querySelector("#memory-message").textContent = error.message
        mountedHub = null
      }
    })
}
