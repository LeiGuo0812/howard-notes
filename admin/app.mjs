import { createLoginFlow } from "./login-flow.mjs"
import { mountFrostedSpotlight } from "../scripts/lib/frosted-spotlight.mjs"
import { mountAdminTheme } from "./theme.mjs"
import { mountThemeFavicon } from "./brand-favicon.mjs"

mountAdminTheme(document.getElementById("admin-theme"))
mountThemeFavicon()
mountFrostedSpotlight(document)
const siteBase = new URL("../", location.href)
let workspace
const flow = createLoginFlow({
  siteBase: () => siteBase,
  preservePage: () => !!workspace?.getSession(),
  async connect(credentials, signal) {
    // The editor is not a prerequisite for the first click or callback.
    const { createWorkspace } = await loadWorkspace()
    signal.throwIfAborted()
    workspace ||= createWorkspace(document.body, {
      siteBase,
      onReauthenticate: () => flow.login(),
      onLogout: () => flow.reset(),
    })
    await workspace.connect(credentials)
  },
})

let importFailed = false
function importWorkspace() {
  // Use the exact chunk from this version of the HTML. Browsers can cache
  // a rejected dynamic import for the rest of the page's lifetime.
  if (importFailed) {
    const chunk = document.querySelector('meta[name="howard-editor-entry"]')?.content
    if (/^workspace-[A-Z0-9]+\.js$/.test(chunk)) {
      const target = new URL(`./chunks/${chunk}`, import.meta.url)
      target.searchParams.set("retry", String(Date.now()))
      return import(target.href)
    }
  }
  return import("./workspace.mjs")
}

async function loadWorkspace() {
  let timer
  try {
    return await Promise.race([
      importWorkspace().catch(() => {
        importFailed = true
        throw new Error("编辑器加载失败，请检查网络后重试连接。")
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          importFailed = true
          reject(new Error("编辑器加载超时，请检查网络后重试连接。"))
        }, 15000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
const button = document.getElementById("login-button")
button.onclick = () => void flow.login()
button.disabled = false
void flow.resume()
