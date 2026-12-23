import { createWorkspace } from "./workspace.mjs"
import { createLoginFlow } from "./login-flow.mjs"
import { mountFrostedSpotlight } from "../scripts/lib/frosted-spotlight.mjs"
import { mountAdminTheme } from "./theme.mjs"
import { mountThemeFavicon } from "./brand-favicon.mjs"

mountAdminTheme(document.getElementById("admin-theme"))
mountThemeFavicon()
mountFrostedSpotlight(document)
const siteBase = new URL("../", location.href)
const workspace = createWorkspace(document.body, {
  siteBase,
  onReauthenticate: () => flow.login(),
  onLogout: () => flow.reset(),
})
const flow = createLoginFlow({
  siteBase: () => siteBase,
  preservePage: () => !!workspace.getSession(),
  connect: (credentials) => workspace.connect(credentials),
})
void flow.resume()
