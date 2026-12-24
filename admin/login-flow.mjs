import { hasPendingLogin, resumeSignIn, signIn } from "./auth.mjs"
import { hasSessionHint, restoreSession } from "./session.mjs"

const INTENT = "howard-maintenance-return"
const RETURN_MS = 300000
const RETRY_MS = 120000
const COOLDOWN = "howard-login-retry-at"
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
  let active, feedback, offer, expiryTimer, countdown
  let retryAt = 0
  try {
    const saved = Number(sessionStorage.getItem(COOLDOWN))
    if (saved > Date.now() && saved - Date.now() <= 86400000) retryAt = saved
  } catch {}
  function showCooldown() {
    // The timestamp is the only information remembered across refreshes.
    // A new authorization is always explicit and uses a new claim proof.
    const text = "[GH09] GitHub 暂时限制了登录请求。"
    show(text, "pending")
    const message = feedback.querySelector("span")
    const close = document.createElement("button")
    close.type = "button"
    close.textContent = "关闭"
    close.onclick = hide
    feedback.append(close)
    const tick = () => {
      const remaining = Math.ceil((retryAt - Date.now()) / 1000)
      if (remaining <= 0) {
        retryAt = 0
        try {
          sessionStorage.removeItem(COOLDOWN)
        } catch {}
        show("等待时间已到，可以重新授权。", "error")
        return
      }
      message.textContent = `${text}请在 ${remaining} 秒后重新授权。`
      countdown = setTimeout(tick, 1000)
    }
    feedback.setAttribute("aria-live", "off")
    tick()
  }
  // Recovery lives only in this document. Closing, signing out or starting
  // another attempt discards it. Never extend a credential's expiry.
  function discardOffer() {
    clearTimeout(expiryTimer)
    if (offer?.href && mainSite) clearIntent()
    offer?.discard?.()
    offer = null
  }
  function keepOffer(value, lifetime) {
    discardOffer()
    offer = value
    expiryTimer = setTimeout(() => {
      discardOffer()
      if (!active && feedback) show(EXPIRED, "error")
    }, lifetime)
  }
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
    clearTimeout(countdown)
    discardOffer()
    feedback?.remove()
    feedback = null
    attach()
  }
  function show(text, state, action) {
    clearTimeout(countdown)
    feedback ||= document.createElement("div")
    feedback.removeAttribute("aria-live")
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
      if (offer?.credentials) button("重试连接", () => void run("connect"))
      if (offer?.href) {
        const link = document.createElement("a")
        link.href = offer.href
        link.textContent = "在此页打开 GitHub"
        link.target = "_self"
        link.rel = "noreferrer nofollow"
        link.setAttribute("data-router-ignore", "")
        link.addEventListener("click", () => {
          // Leave the matching proof for the callback, including after a slow navigation.
          clearTimeout(expiryTimer)
        })
        feedback.append(link)
      }
      button("重新授权", () => void login())
      if (!preservePage() && !offer?.credentials)
        button("新窗口登录", () => void run("login", true))
      button("关闭", hide)
    } else if (action) button("取消", action)
    attach()
  }
  function finish(attempt, error) {
    if (active !== attempt) return
    active = null
    clearTimeout(attempt.timer)
    if (mainSite && attempt.stage !== "session" && !offer?.href) clearIntent()
    if (!error && attempt.authenticated) {
      retryAt = 0
      try {
        sessionStorage.removeItem(COOLDOWN)
      } catch {}
    }
    if (!attempt.authenticated && !error && attempt.stage === "session" && retryAt > Date.now())
      return showCooldown()
    if (error?.retryMs) {
      retryAt = Date.now() + error.retryMs
      try {
        sessionStorage.setItem(COOLDOWN, String(retryAt))
      } catch {}
      showCooldown()
      return
    }
    if (error) {
      const message =
        offer?.credentials && ["TypeError", "TimeoutError", "AbortError"].includes(error?.name)
          ? "网站连接暂时中断，请检查网络后重试连接。"
          : messageFor(error)
      const prefix = {
        session: "[S1] 恢复登录时出错。",
        login: "[L1] ",
        redirect: "[L1] ",
        callback: "[L2] ",
        connect: attempt.fromSession ? "[S2] 登录会话加载失败。" : "[L3] GitHub 授权已通过。",
      }[attempt.stage]
      show(/^\[GH\d\d\]/.test(message) ? message : prefix + message, "error")
    } else hide()
  }
  function interrupt(attempt) {
    if (active !== attempt) return
    attempt.controller.abort()
    attempt.discard?.()
    finish(attempt, new Error("未完成 GitHub 授权。"))
  }
  async function run(stage, forcePopup = false) {
    if (active) {
      if (stage !== "login" || active.stage !== "session") return
      active.controller.abort()
    }
    if (stage === "login" && retryAt > Date.now()) {
      if (active?.stage === "session") active = null
      discardOffer()
      showCooldown()
      return
    }
    const retry = stage === "connect" ? offer : null
    discardOffer()
    const attempt = { stage, controller: new AbortController(), fromSession: stage === "session" }
    active = attempt
    const { signal } = attempt.controller
    const intent = stage === "callback" ? readIntent() : retry?.intent
    try {
      let credentials
      if (stage === "login") {
        const popup = forcePopup || !!preservePage()
        show(
          popup ? "请在新窗口完成 GitHub 授权。" : "正在前往 GitHub 授权…",
          "pending",
          popup ? () => interrupt(attempt) : null,
        )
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
        credentials = await signIn({
          preservePage: popup,
          returnTo: returnTo.href,
          signal,
          onRedirect(href, discard) {
            attempt.stage = "redirect"
            attempt.discard = discard
            const fallback = (message) => {
              if (active !== attempt) return
              keepOffer({ href, discard }, RETRY_MS)
              finish(attempt, new Error(message))
            }
            const blocked = () => fallback("尚未跳转到 GitHub，请直接打开授权页。")
            if (navigator.onLine === false) {
              fallback("浏览器提示网络已断开。网络可用时可直接打开授权页。")
              return { manual: true }
            }
            attempt.timer = setTimeout(blocked, 4000)
            return { blocked }
          },
        })
        if (active !== attempt || !credentials) return
      } else if (stage === "connect") {
        if (!retry?.credentials) throw new Error(EXPIRED)
        credentials = retry.credentials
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
        const received = retry?.received ?? performance.now()
        const elapsed = Math.ceil(performance.now() - received)
        const remaining = credentials.expiresAt - credentials.serverTime
        if (retry && elapsed >= Math.min(RETRY_MS, remaining)) throw new Error(EXPIRED)
        try {
          await connect(
            retry ? { ...credentials, serverTime: credentials.serverTime + elapsed } : credentials,
            signal,
          )
        } catch (error) {
          const lifetime = Math.min(RETRY_MS, remaining) - Math.ceil(performance.now() - received)
          if (
            active === attempt &&
            stage !== "session" &&
            lifetime > 0 &&
            ![401, 403].includes(error?.status) &&
            !/已过期|账号与授权返回不一致|登录状态已变化/.test(error?.message)
          ) {
            keepOffer({ credentials, received, intent }, lifetime)
          }
          throw error
        }
        if (active !== attempt) return
        attempt.authenticated = true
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
      show("[L2] 本次登录没有收到 GitHub 授权结果。", "error")
      return
    }
    if (!mainSite || hasSessionHint()) return run("session")
    if (retryAt > Date.now()) showCooldown()
  }
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && active?.stage === "redirect") interrupt(active)
    else if (event.persisted && offer?.href) {
      discardOffer()
      show("[L2] 本次登录没有收到 GitHub 授权结果。", "error")
    }
  })
  function reset() {
    if (active) {
      active.controller.abort()
      active.discard?.()
      clearTimeout(active.timer)
      active = null
    }
    hide()
  }
  function expired() {
    // An old session can expire while GitHub is already open. Keep that
    // reauthorization alive and never confuse expiry with manual sign-out.
    if (!active) {
      discardOffer()
      show(EXPIRED, "error")
    }
  }
  return { login, resume, attach, reset, expired }
}
