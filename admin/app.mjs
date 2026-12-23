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

async function loadWorkspace() {
  let timer
  try {
    return await Promise.race([
      import("./workspace.mjs").catch(() => {
        throw new Error("编辑器加载失败，请检查网络并刷新页面。")
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("编辑器加载超时，请检查网络并刷新页面。")), 15000)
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
