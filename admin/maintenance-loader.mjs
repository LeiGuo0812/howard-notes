import { createLoginFlow } from "./login-flow.mjs"
// The reader loads only this launcher. Editor/preview dependencies arrive on demand.
let loadCount = 0
let runtimePromise
let runtime
let mounted = false
let invocation = 0
let explicitlySignedOut = false
let flow

function siteBase() {
  const link = document.querySelector("[data-maintenance-login]")
  return new URL("../", link.href)
}
function notice(text) {
  let status = document.getElementById("maintenance-notice")
  if (!status) {
    status = document.createElement("p")
    status.id = "maintenance-notice"
    status.className = "maintenance-notice"
    status.setAttribute("role", "status")
    document.querySelector(".blog-header")?.after(status)
  }
  status.textContent = text
  status.hidden = !text
}
async function loadRuntime() {
  if (!runtimePromise) {
    const base = siteBase()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 15000)
    const load = (async () => {
      const response = await fetch(new URL("maintenance-assets/manifest.json", base), {
        cache: "no-store",
        signal: controller.signal,
      })
      if (!response.ok) throw new Error("维护组件暂时无法加载，请稍后重试。")
      const manifest = await response.json()
      if (!/^maintenance-[A-Z0-9]+\.js$/.test(manifest.entry))
        throw new Error("维护组件版本不正确，请刷新后重试。")
      const entry = new URL(`maintenance-assets/${manifest.entry}`, base)
      // Failed module requests can remain cached in this document. Retry
      // the same validated entry under a fresh URL on an explicit retry.
      if (loadCount++) entry.searchParams.set("retry", String(loadCount))
      const module = await import(entry.href)
      controller.signal.throwIfAborted()
      return module.createMaintenance({
        siteBase: base.href,
        version: manifest.version,
        onLogin: () => flow.login(),
      })
    })()
    const timeout = new Promise((_, reject) =>
      controller.signal.addEventListener(
        "abort",
        () => reject(new Error("维护组件加载超时，请检查网络后重试。")),
        { once: true },
      ),
    )
    runtimePromise = Promise.race([load, timeout])
      .then((instance) => {
        runtime = instance
        return instance
      })
      .catch((error) => {
        runtimePromise = null
        throw error
      })
      .finally(() => clearTimeout(timer))
  }
  return runtimePromise
}
async function invoke(callback, control) {
  const request = ++invocation
  control?.setAttribute("aria-busy", "true")
  notice("正在打开维护窗口…")
  try {
    const controller = await loadRuntime()
    await callback(controller)
    if (request === invocation) notice("")
  } catch (error) {
    if (request === invocation) notice(error.message || "维护操作失败，请重试。")
  } finally {
    control?.removeAttribute("aria-busy")
  }
}
function warmRuntime(event) {
  if (runtimePromise || navigator.connection?.saveData) return
  const target = event.target.closest?.("[data-maintenance-action]")
  if (target) void loadRuntime().catch(() => {})
}
export function setupMaintenance() {
  if (mounted || window.parent !== window) return
  mounted = true
  flow = createLoginFlow({
    mainSite: true,
    siteBase,
    preservePage: () => runtime?.preservePage?.() || !!runtime?.getOwnerAccess(),
    async connect(credentials, signal) {
      const received = performance.now()
      const controller = await loadRuntime()
      signal.throwIfAborted()
      const elapsed = Math.ceil(performance.now() - received)
      await controller.accept(
        { ...credentials, serverTime: credentials.serverTime + elapsed },
        signal,
      )
    },
  })
  document.addEventListener("howard-owner-access-request", (event) => {
    if (typeof event.detail?.reply === "function")
      event.detail.reply(
        runtime?.getOwnerAccess() || (explicitlySignedOut ? { loggedOut: true } : null),
      )
  })
  document.addEventListener("howard-owner-statechange", (event) => {
    explicitlySignedOut = event.detail?.loggedIn === false
    if (event.detail?.expired) flow.expired()
    else if (explicitlySignedOut) flow.reset()
  })
  // Document delegation survives Quartz's DOM replacements without duplicate bindings.
  document.addEventListener("click", (event) => {
    const target = event.target.closest?.("[data-maintenance-login],[data-maintenance-action]")
    if (!target || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const action = target.dataset.maintenanceAction
    if (!action || action === "reconnect") {
      void flow.login()
      return
    }
    void invoke((controller) => controller.perform(action), target)
  })
  // Pointer intent and keyboard focus warm the shared editor before the click;
  // credentials stay on demand and data-saving browsers keep the lazy path.
  document.addEventListener("pointerover", warmRuntime, { passive: true })
  document.addEventListener("focusin", warmRuntime)
  document.addEventListener("prenav", () => runtime?.beforeNavigation())
  // Boot from the parsed page even if unrelated component imports never
  // finish. Subsequent SPA navigations only reattach the current controls.
  let started = false
  function resume() {
    if (started || !document.querySelector("[data-maintenance-login]")) return
    started = true
    void flow.resume()
  }
  document.addEventListener("nav", () => {
    resume()
    flow.attach()
    runtime?.afterNavigation()
  })
  if (document.readyState === "loading")
    document.addEventListener("readystatechange", resume, { once: true })
  else resume()
}
