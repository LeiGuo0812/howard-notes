import { clearPending, hasPendingLogin, resumeSignIn, signIn } from "./auth.mjs"
import { hasSessionHint, restoreSession } from "./session.mjs"

const INTENT = "howard-maintenance-return"
const RETURN_MS = 300000
const EXPIRED = "登录状态已过期，请重新授权。"

function readIntent() {
  try {
    const intent = JSON.parse(sessionStorage.getItem(INTENT))
    if (intent?.expires > Date.now()) return intent
  } catch {}
}

function clearIntent() {
  try {
    sessionStorage.removeItem(INTENT)
  } catch {}
}

function messageFor(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError")
    return "连接超时，请检查网络后重新授权。"
  if (error?.name === "TypeError") return "连接失败，请检查网络后重新授权。"
  const text = error?.message
  return typeof text === "string" && text.length <= 300 && /[\u3400-\u9fff]/.test(text)
    ? text
    : "未能完成 GitHub 登录，请重新授权。"
}

// One owner per document, shared by the top link and all reconnect controls.
// Explicit login takes precedence over a passive cookie check, never over an
// in-flight redirect or a single-use result claim.
export function createLoginFlow({ siteBase, connect, preservePage, mainSite = false }) {
  let active, feedback
  const controls = () =>
    document.querySelectorAll(mainSite ? "[data-maintenance-login]" : "#login-button,#reconnect")
  function attach() {
    if (feedback && !feedback.isConnected) document.body.append(feedback)
    for (const el of controls()) {
      if (active && active.stage !== "session") el.setAttribute("aria-busy", "true")
      else el.removeAttribute("aria-busy")
    }
  }
  function hide() {
    feedback?.remove()
    feedback = null
    attach()
  }
  function show(text, state, action) {
    feedback ||= document.createElement("div")
    feedback.className = mainSite ? "maintenance-notice login-feedback" : "login-feedback"
    feedback.dataset.state = state
    feedback.setAttribute("role", state === "error" ? "alert" : "status")
    const message = document.createElement("span")
    message.textContent = text
    feedback.replaceChildren(message)
    function button(label, callback) {
      const control = document.createElement("button")
      control.type = "button"
      control.textContent = label
      control.onclick = callback
      feedback.append(control)
    }
    if (state === "error") {
      button("重新授权", () => void login())
      button("关闭", hide)
    } else if (action) button("取消", action)
    attach()
  }
  function finish(attempt, error) {
    if (active !== attempt) return
    active = null
    clearTimeout(attempt.timer)
    if (mainSite && attempt.stage !== "session") clearIntent()
    if (error) show(messageFor(error), "error")
    else hide()
  }
  function interrupt(attempt) {
    if (active !== attempt) return
    attempt.controller.abort()
    if (attempt.stage === "redirect") clearPending()
    finish(attempt, new Error("未完成 GitHub 授权。"))
  }
  async function run(stage) {
    if (active) {
      if (stage !== "login" || active.stage !== "session") return
      active.controller.abort()
    }
    const attempt = { stage, controller: new AbortController() }
    active = attempt
    const { signal } = attempt.controller
    const intent = stage === "callback" ? readIntent() : null
    try {
      let credentials
      if (stage === "login") {
        const popup = !!preservePage()
        show(
          popup ? "请在新窗口完成 GitHub 授权。" : "正在前往 GitHub 授权…",
          "pending",
          popup ? () => interrupt(attempt) : null,
        )
        if (navigator.onLine === false) throw new Error("网络已断开，请联网后重新授权。")
        const returnTo = new URL(location.href)
        returnTo.searchParams.delete("login")
        if (!popup && mainSite) {
          try {
            sessionStorage.setItem(
              INTENT,
              JSON.stringify({
                url: returnTo.href,
                scroll: window.scrollY,
                expires: Date.now() + RETURN_MS,
              }),
            )
          } catch {}
        }
        credentials = await signIn({ preservePage: popup, returnTo: returnTo.href, signal })
        if (active !== attempt) return
        if (!credentials) {
          // location.assign only schedules a navigation. A blocked navigation
          // or the Back button must not leave the page permanently busy.
          attempt.stage = "redirect"
          attempt.timer = setTimeout(() => {
            if (active !== attempt) return
            finish(attempt, new Error("尚未跳转到 GitHub，请检查网络或重新授权。"))
          }, 10000)
          return
        }
      } else if (stage === "callback") {
        show("正在确认 GitHub 授权…", "pending", () => interrupt(attempt))
        credentials = await resumeSignIn({ signal })
      } else {
        const expected = hasSessionHint()
        credentials = await restoreSession(siteBase(), { signal, reportFailure: expected })
        if (active !== attempt) return
        if (expected && !credentials) throw new Error(EXPIRED)
      }
      if (active !== attempt) return
      if (credentials) {
        if (stage !== "session") {
          attempt.stage = "connect"
          show("授权已返回，正在连接网站…", "pending")
        }
        await connect(credentials, signal)
        if (active !== attempt) return
        if (intent?.url === location.href && Number.isFinite(intent.scroll))
          requestAnimationFrame(() => window.scrollTo({ top: Math.max(0, intent.scroll) }))
      }
      finish(attempt)
    } catch (error) {
      finish(attempt, error)
    }
  }
  const login = () => run("login")
  function resume() {
    if (active) return
    if (hasPendingLogin()) return run("callback")
    if (mainSite && readIntent()?.url === location.href) {
      clearIntent()
      show("本次登录没有收到 GitHub 授权结果。", "error")
      return
    }
    if (!mainSite || hasSessionHint()) return run("session")
  }
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && active?.stage === "redirect") interrupt(active)
  })
  function reset() {
    if (active) {
      active.controller.abort()
      clearTimeout(active.timer)
      active = null
    }
    hide()
  }
  function expired() {
    // An old session can expire while GitHub is already open. Keep that
    // reauthorization alive and never confuse expiry with manual sign-out.
    if (!active) show(EXPIRED, "error")
  }
  return { login, resume, attach, reset, expired }
}
