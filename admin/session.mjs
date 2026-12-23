const HINT = "howard-notes:session-present:v1"
export function hasSessionHint() {
  try {
    return Number(localStorage.getItem(HINT)) > Date.now()
  } catch {
    return false
  }
}
async function request(siteBase, options) {
  const signal = options.signal || AbortSignal.timeout(12000)
  const response = await fetch(new URL("runtime-config.json", siteBase), {
    cache: "no-store",
    signal,
    redirect: "error",
  })
  if (!response.ok) throw new Error("无法读取登录配置。")
  const config = await response.json()
  const api = new URL(config.apiBase, siteBase)
  if (
    !config.enabled ||
    api.origin !== location.origin ||
    !api.pathname.replace(/\/$/, "").endsWith("/api/content")
  )
    return null
  const session = await fetch(api.href.replace(/\/$/, "") + "/session", {
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    ...options,
    signal,
  })
  if (session.status === 401 || session.status === 403) return null
  if (!session.ok) throw new Error("登录状态暂时无法验证。")
  return session.json()
}
export async function restoreSession(siteBase, { signal, reportFailure = false } = {}) {
  try {
    const result = await request(siteBase, {
      method: "GET",
      signal:
        signal && AbortSignal.any
          ? AbortSignal.any([signal, AbortSignal.timeout(12000)])
          : undefined,
    })
    if (signal?.aborted) return null
    if (!result?.token) {
      try {
        localStorage.removeItem(HINT)
      } catch {}
    }
    return result
  } catch {
    if (reportFailure && !signal?.aborted)
      throw new Error("暂时无法恢复登录，请检查网络或重新授权。")
    return null
  }
}
export async function rememberSession(siteBase, credentials) {
  try {
    const result = await request(siteBase, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${credentials.token}` },
      body: JSON.stringify({
        expiresAt: credentials.expiresAt,
        serverTime: credentials.serverTime,
      }),
    })
    if (result?.status === "remembered") {
      try {
        localStorage.setItem(HINT, String(result.expiresAt))
      } catch {}
    }
  } catch {}
}
export async function clearSession(siteBase) {
  try {
    localStorage.removeItem(HINT)
  } catch {}
  try {
    await request(siteBase, { method: "DELETE" })
  } catch {}
}
