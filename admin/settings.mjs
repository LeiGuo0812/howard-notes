import { validateSite, topicList } from "../scripts/lib/site-settings.mjs"
import {
  ACCENT_COLORS,
  DEFAULT_DESIGN,
  CHINESE_FONTS,
  ENGLISH_FONTS,
  normalizeSite,
  applyHomeTemplate,
  sectionLimit,
  orderedSections,
  moveHomeSection,
  applySitePalette,
  applyDesignVariables,
} from "../scripts/lib/site-design.mjs"
import { SITE_PALETTES } from "../scripts/lib/site-palettes.mjs"
import { imageHostSettings } from "../scripts/lib/image-host.mjs"
import { GitHubImageHost } from "./images.mjs"
import { brokerOrigin } from "./auth.mjs"
import { createSitePreview } from "./site-preview.mjs"
import {
  readLayoutDraft,
  writeLayoutDraft,
  clearLayoutDraft,
  resolveTopic,
  pendingTopicIds,
  publicLayout,
  rebaseTopicDraft,
} from "./layout-draft.mjs"
import { publicLibrarySnapshot } from "./public-library.mjs"
const node = (tag, text, cls) => {
  const el = document.createElement(tag)
  if (text !== undefined) el.textContent = text
  if (cls) el.className = cls
  return el
}
const get = (obj, path) => path.split(".").reduce((value, key) => value[key], obj)
const set = (obj, path, value) => {
  const parts = path.split("."),
    key = parts.pop()
  const target = parts.length ? get(obj, parts.join(".")) : obj
  target[key] = value
}
export function createSettings({
  root = document,
  siteBase = new URL("../", location.href),
  getSnapshot,
  action,
  message,
  onSaved,
  onMaintenance,
  refresh,
}) {
  const ownerSnapshot = getSnapshot,
    refreshOwner = refresh
  getSnapshot = () => publicLibrarySnapshot(ownerSnapshot())
  refresh = async () => publicLibrarySnapshot(await refreshOwner())
  const $ = (id) => root.querySelector(`[data-admin-id="${id}"]`) || root.querySelector(`#${id}`)
  const listeners = new AbortController()
  const listen = (target, type, handler, options = {}) =>
    target.addEventListener(type, handler, { ...options, signal: listeners.signal })
  const dragCleanups = new Set()
  let disposed = false
  let editorTopicIds = new Set()
  let persisted = false
  let working,
    baseline = "",
    openedSha,
    baseSettings,
    storage
  try {
    storage = localStorage
  } catch {}
  const dirty = () => !!working && JSON.stringify(working) !== baseline
  const preview = createSitePreview(
    () => working && publicLayout(working, editorTopicIds),
    getSnapshot,
    { root, siteBase },
  )
  const paletteSelect = $("site-form").querySelector('[data-setting="design.palette"]')
  paletteSelect.replaceChildren(
    ...[{ id: "current", name: "原有配色" }, ...SITE_PALETTES].map((palette) => {
      const option = node("option", palette.name)
      option.value = palette.id
      return option
    }),
  )
  for (const [path, fonts] of [
    ["design.chineseFont", CHINESE_FONTS],
    ["design.englishFont", ENGLISH_FONTS],
  ]) {
    const select = $("site-form").querySelector(`[data-setting="${path}"]`)
    const groups = new Map()
    for (const font of fonts) {
      if (!groups.has(font.group)) {
        const group = node("optgroup")
        group.label = font.group
        groups.set(font.group, group)
      }
      const option = node("option", font.label)
      option.value = font.id
      groups.get(font.group).append(option)
    }
    select.replaceChildren(...groups.values())
  }
  const persist = (currentSha = getSnapshot().siteSha) => {
    persisted = false
    try {
      validateSite(working)
      if (!storage) throw new Error("unavailable")
      if (dirty()) writeLayoutDraft(storage, openedSha, working, [...editorTopicIds], baseSettings)
      else clearLayoutDraft(storage)
      persisted = true
      $("settings-state").textContent = dirty()
        ? openedSha !== currentSha
          ? "草稿版本已过期"
          : "草稿已暂存"
        : "已发布"
      return true
    } catch {
      $("settings-state").textContent = "未暂存，可导出"
      return false
    }
  }
  const changed = (currentSha) => {
    const saved = persist(currentSha)
    $("image-host-state").textContent = ""
    if (!$("authorize-images").hidden) {
      const link = new URL($("authorize-images").href)
      link.searchParams.set("repository", working.imageHost.repository)
      $("authorize-images").href = link.href
    }
    preview.update()
    return saved
  }
  function bindFields() {
    for (const input of $("site-form").querySelectorAll("[data-setting]")) {
      if (input.type === "checkbox") input.checked = get(working, input.dataset.setting)
      else input.value = get(working, input.dataset.setting)
      input.oninput = () => {
        const path = input.dataset.setting
        const value =
          input.type === "checkbox"
            ? input.checked
            : input.hasAttribute("data-number")
              ? Number(input.value)
              : input.value
        if (path === "design.palette") {
          working = applySitePalette(working, value)
          bindFields()
        } else if (path === "pages.homeTemplate") {
          working = applyHomeTemplate(working, value)
          bindFields()
          renderRows()
        } else {
          set(working, path, value)
          if (path === "accent") {
            ;[working.design.accentColor, working.design.darkAccentColor] = ACCENT_COLORS[value]
            bindFields()
          }
          if (path === "home.activityPinned") renderRows()
        }
        changed()
      }
    }
  }
  function ordered(container, items, kind) {
    const root = $(container)
    root.replaceChildren()
    items.forEach((item, index) => {
      const row = node("div", undefined, "setting-row")
      row.dataset.itemId = item.id
      const visibility = kind === "navigation" || kind === "topic" ? "visible" : "enabled",
        titleKey = kind === "navigation" ? "label" : "title"
      const handle = node("button", "⠿", "drag-handle")
      handle.type = "button"
      handle.dataset.boundary = "false"
      handle.setAttribute("aria-label", `拖动${item[titleKey]}`)
      handle.title = "拖动排序"
      const moveItem = (from, to) => {
        if (kind === "section") {
          moveHomeSection(working, item.id, to)
          $("site-form").querySelector('[data-setting="home.activityPinned"]').checked =
            working.home.activityPinned
        } else items.splice(to, 0, items.splice(from, 1)[0])
      }
      handle.onpointerdown = (event) => {
        if (event.button !== 0 || handle.disabled) return
        event.preventDefault()
        row.classList.add("dragging")
        const pointerId = event.pointerId
        const move = (event) => {
          if (event.pointerId !== pointerId) return
          event.preventDefault()
          const tree = root.getRootNode()
          const hit = (
            tree.elementFromPoint?.(event.clientX, event.clientY) ||
            document.elementFromPoint(event.clientX, event.clientY)
          )?.closest(".setting-row")
          // Some browsers expose only the shadow host through document hit testing.
          const target =
            hit?.parentElement === root
              ? hit
              : [...root.children].find((candidate) => {
                  const bounds = candidate.getBoundingClientRect()
                  return (
                    event.clientX >= bounds.left &&
                    event.clientX <= bounds.right &&
                    event.clientY >= bounds.top &&
                    event.clientY <= bounds.bottom
                  )
                })
          if (target && target.parentElement === root && target !== row) {
            const from = items.findIndex((entry) => entry.id === item.id),
              to = items.findIndex((entry) => entry.id === target.dataset.itemId)
            moveItem(from, to)
            const rows = new Map([...root.children].map((child) => [child.dataset.itemId, child]))
            root.append(...items.map((entry) => rows.get(entry.id)))
            changed()
          }
          // The overlay scrolls at its host; inline editing shares the page's scroll container.
          const scroller = tree.host?.classList.contains("is-panel")
            ? tree.host
            : root.closest(".maintenance-scroll") || document.scrollingElement
          const bounds =
            scroller === document.scrollingElement
              ? { top: 0, bottom: innerHeight }
              : scroller.getBoundingClientRect()
          if (event.clientY < bounds.top + 75) scroller.scrollBy(0, -14)
          if (event.clientY > bounds.bottom - 75) scroller.scrollBy(0, 14)
        }
        const cleanup = () => {
          window.removeEventListener("pointermove", move)
          window.removeEventListener("pointerup", end)
          window.removeEventListener("pointercancel", end)
          dragCleanups.delete(cleanup)
          row.classList.remove("dragging")
        }
        const end = (event) => {
          if (event.pointerId !== pointerId) return
          cleanup()
          renderRows()
          $(container)
            .querySelector(`[data-item-id="${item.id}"] .drag-handle`)
            ?.focus({ preventScroll: true })
        }
        dragCleanups.add(cleanup)
        listen(window, "pointermove", move, { passive: false })
        listen(window, "pointerup", end)
        listen(window, "pointercancel", end)
      }
      const check = node("input")
      check.type = "checkbox"
      check.checked = item[visibility]
      check.setAttribute("aria-label", `显示${item[titleKey]}`)
      check.title = `显示${item[titleKey]}`
      check.onchange = () => {
        item[visibility] = check.checked
        changed()
      }
      const title = node("input")
      title.value = item[titleKey]
      title.required = true
      title.maxLength = kind === "navigation" ? 20 : kind === "topic" ? 60 : 40
      title.setAttribute(
        "aria-label",
        `${kind === "topic" ? "专题" : "模块"}名称 ${item[titleKey]}`,
      )
      title.oninput = () => {
        item[titleKey] = title.value
        changed()
      }
      row.append(handle, check, title)
      if (kind === "section" && ["featured", "curated", "recent"].includes(item.id)) {
        const count = node("input", undefined, "module-count")
        count.type = "number"
        count.min = 1
        count.max = item.id === "curated" ? 8 : item.id === "featured" ? 6 : 20
        count.value = sectionLimit(item)
        count.setAttribute("aria-label", `${item[titleKey]}展示篇数`)
        count.title = `${item[titleKey]}展示篇数`
        count.oninput = () => {
          item.limit = Number(count.value)
          changed()
        }
        row.append(count)
      }
      if (kind === "topic") {
        const pending = editorTopicIds.has(item.id)
        const count = getSnapshot().catalog.articles.filter(
          (a) => a.published && a.category === item.category,
        ).length
        const status = node("small", pending ? "待公开" : String(count))
        if (pending) status.title = "仅在文章公开时发布，发布页面时跳过"
        row.append(status)
      }
      for (const [symbol, delta, label] of [
        ["↑", -1, "上移"],
        ["↓", 1, "下移"],
      ]) {
        const button = node("button", symbol)
        button.type = "button"
        button.disabled = index + delta < 0 || index + delta >= items.length
        button.dataset.boundary = String(button.disabled)
        button.setAttribute("aria-label", `${label}${item[titleKey]}`)
        button.title = label
        button.onclick = () => {
          const target = index + delta
          if (target < 0 || target >= items.length) return
          moveItem(index, target)
          renderRows()
          changed()
        }
        row.append(button)
      }
      if (kind === "topic") {
        const remove = node("button", "×")
        remove.type = "button"
        remove.setAttribute("aria-label", `删除专题${item.title}`)
        remove.onclick = () => {
          if (getSnapshot().catalog.articles.some((a) => a.category === item.category)) {
            message("此专题仍有文章，请先调整文章专题。", true)
            return
          }
          editorTopicIds.delete(item.id)
          items.splice(items.indexOf(item), 1)
          renderRows()
          changed()
        }
        row.append(remove)
      }
      root.append(row)
    })
  }
  function renderRows() {
    const sections = orderedSections(working)
    working.home.sections.splice(0, working.home.sections.length, ...sections)
    ordered("section-settings", working.home.sections, "section")
    ordered("topic-settings", working.topics, "topic")
    ordered("collection-settings", working.collections, "collection")
    ordered("navigation-settings", working.navigation, "navigation")
  }
  function currentLayout(snapshot) {
    const layout = normalizeSite(snapshot.settings)
    layout.imageHost = { ...imageHostSettings(layout) }
    layout.topics = topicList(
      layout,
      snapshot.catalog.articles.filter((a) => a.published),
    ).map(({ count, ...topic }) => topic)
    return layout
  }
  function load(snapshot, restoreDraft = true, additions = []) {
    snapshot = publicLibrarySnapshot(snapshot)
    const themeTarget =
      root.host ||
      root.getRootNode?.()?.host ||
      root.ownerDocument?.documentElement ||
      root.documentElement
    if (themeTarget) applyDesignVariables(themeTarget, snapshot.settings)
    openedSha = snapshot.siteSha
    baseSettings = snapshot.settings
    working = currentLayout(snapshot)
    baseline = JSON.stringify(working)
    const saved = restoreDraft && storage && readLayoutDraft(storage)
    const draft = saved && rebaseTopicDraft(saved, snapshot)
    editorTopicIds = new Set()
    if (draft) {
      working = normalizeSite(draft.settings)
      working.imageHost = { ...imageHostSettings(working) }
      openedSha = draft.openedSha
      editorTopicIds = pendingTopicIds(working.topics, new Set(draft.editorTopicIds), snapshot)
      if (openedSha !== snapshot.siteSha) {
        baseSettings = draft.baseSettings
        message("已恢复旧版本草稿，远端设置有更新，请先导出草稿再重新载入。", true)
      }
    }
    for (const topic of additions) {
      if (!working.topics.some((item) => item.category === topic.category)) {
        working.topics.push(topic)
        editorTopicIds.add(topic.id)
      }
    }
    bindFields()
    renderRows()
    changed(snapshot.siteSha)
    preview.load()
  }
  function reconcileTopics(snapshot = getSnapshot()) {
    snapshot = publicLibrarySnapshot(snapshot)
    if (!working || openedSha === snapshot.siteSha) return
    if (!dirty()) return load(snapshot, false)
    const draft = rebaseTopicDraft(
      { openedSha, baseSettings, settings: working, editorTopicIds: [...editorTopicIds] },
      snapshot,
    )
    if (draft.openedSha !== snapshot.siteSha) {
      $("settings-state").textContent = "草稿版本已过期"
      return
    }
    openedSha = draft.openedSha
    baseSettings = snapshot.settings
    baseline = JSON.stringify(currentLayout(snapshot))
    working.topics = draft.settings.topics
    editorTopicIds = new Set(draft.editorTopicIds)
    ordered("topic-settings", working.topics, "topic")
    changed(snapshot.siteSha)
  }
  // A category created from the settings pane may first be used for a draft.
  // Keep it local as well until a public article actually uses it.
  function reserveTopic(category) {
    const snapshot = getSnapshot()
    const topic = working.topics.find((item) => item.category === category)
    if (
      !topic ||
      editorTopicIds.has(topic.id) ||
      snapshot.settings.topics.some((item) => item.category === category) ||
      snapshot.catalog.articles.some((item) => item.published && item.category === category)
    )
      return
    editorTopicIds.add(topic.id)
    ordered("topic-settings", working.topics, "topic")
    changed()
  }
  let requestedAuthorization = false
  function loadAuthorization() {
    if (requestedAuthorization) return
    requestedAuthorization = true
    fetch(new URL("admin/auth-config.json", siteBase), { cache: "no-store" })
      .then((response) => response.json())
      .then((config) => {
        if (disposed) return
        const link = new URL("/ready", brokerOrigin(config.brokerOrigin))
        link.searchParams.set("repository", working.imageHost.repository)
        $("authorize-images").href = link.href
        $("authorize-images").hidden = false
      })
      .catch(() => {
        requestedAuthorization = false
      })
  }
  const workspace = $("settings-workspace")
  const toggle = $("toggle-settings-preview")
  const groups = workspace.querySelectorAll("[data-settings-group]")
  const panes = workspace.querySelectorAll("[data-settings-pane]")
  const paneScroll = new Map()
  let firstDevice = true
  function scroller() {
    for (let el = workspace; el; el = el.parentElement || el.getRootNode()?.host)
      if (/auto|scroll/.test(getComputedStyle(el).overflowY)) return el
    return document.scrollingElement
  }
  function savePosition() {
    paneScroll.set(group, scroller()?.scrollTop || 0)
  }
  function restorePosition() {
    const target = scroller()
    if (target) target.scrollTop = paneScroll.get(group) || 0
  }
  let group = "home",
    active = false,
    compact = false,
    showingPreview = false,
    maintenanceOpen = false
  function display() {
    const viewing = compact && showingPreview
    workspace.classList.toggle("is-compact", compact)
    workspace.classList.toggle("is-viewing", viewing)
    toggle.hidden = !compact
    toggle.textContent = viewing ? "返回编辑" : "查看预览"
    toggle.setAttribute("aria-pressed", String(viewing))
    for (const button of groups)
      button.setAttribute("aria-pressed", String(group === button.dataset.settingsGroup))
    for (const pane of panes) pane.hidden = group !== pane.dataset.settingsPane
    const maintenance = active && group === "maintenance" && !viewing
    $("backup-manager").hidden = !maintenance
    if (maintenance && !maintenanceOpen) {
      loadAuthorization()
      onMaintenance?.()
    }
    maintenanceOpen = maintenance
    preview.setActive(active && (!compact || viewing))
  }
  function measure() {
    const width = workspace.clientWidth
    if (!width) return
    compact = width < 880 || window.innerWidth < 1000
    if (firstDevice) {
      $("preview-device").value = width < 560 ? "mobile" : compact ? "tablet" : "desktop"
      firstDevice = false
    }
    if (!compact) showingPreview = false
  }
  const layout = new ResizeObserver(() => {
    const before = compact
    measure()
    if (before !== compact) display()
  })
  layout.observe(workspace)
  function choose(next) {
    if (!showingPreview) savePosition()
    group = next
    showingPreview = false
    display()
    restorePosition()
  }
  for (const button of groups) listen(button, "click", () => choose(button.dataset.settingsGroup))
  listen(toggle, "click", () => {
    if (!showingPreview) savePosition()
    showingPreview = !showingPreview
    display()
    if (showingPreview) workspace.querySelector(".settings-grid").scrollIntoView({ block: "start" })
    else restorePosition()
  })
  // Native validation must be able to focus the first invalid field, even
  // when it lives in a different group or behind the mobile preview.
  let revealing = false
  listen(
    $("site-form"),
    "invalid",
    (event) => {
      const pane = event.target.closest("[data-settings-pane]")
      if (!pane || revealing) return
      revealing = true
      choose(pane.dataset.settingsPane)
      setTimeout(() => {
        revealing = false
      })
    },
    { capture: true },
  )
  $("test-image-host").onclick = () =>
    action(async () => {
      $("image-host-state").textContent = "正在检查…"
      try {
        await new GitHubImageHost(getSnapshot().client, working.imageHost).checkAccess()
        $("image-host-state").textContent = "仓库公开，分支可访问"
      } catch (error) {
        $("image-host-state").textContent = "连接失败"
        throw error
      }
    })
  function addTopic(raw, fromEditor = false) {
    const snapshot = getSnapshot()
    reconcileTopics(snapshot)
    if (openedSha !== snapshot.siteSha)
      throw new Error("页面设置已有更新，请先保留布局草稿并重新载入设置。")
    const { topic, created } = resolveTopic(working.topics, raw)
    if (!created) return { topic, created }
    working.topics.push(topic)
    if (fromEditor) editorTopicIds.add(topic.id)
    ordered("topic-settings", working.topics, "topic")
    return { topic, created, persisted: changed() }
  }
  $("add-topic").onclick = () => {
    const input = $("new-topic")
    try {
      const { created } = addTopic(input.value)
      if (!created) throw new Error("专题已存在。")
      input.value = ""
    } catch (error) {
      message(error.message, true)
      input.focus()
    }
  }
  $("new-topic").onkeydown = (event) => {
    if (!event.isComposing && event.key === "Enter") {
      event.preventDefault()
      $("add-topic").click()
    }
  }
  $("save-layout-draft").onclick = () => {
    persist()
    if ($("settings-state").textContent === "草稿已暂存") message("布局草稿已保存在当前浏览器。")
  }
  $("reset-design").onclick = () => {
    working = applySitePalette(
      { ...working, design: { ...DEFAULT_DESIGN, lineHeight: 1.87 } },
      "mist-blue",
    )
    bindFields()
    changed()
  }
  $("restore-settings").onclick = () =>
    action(async () => {
      working = normalizeSite(await getSnapshot().client.previousSettings())
      working.imageHost = { ...imageHostSettings(working) }
      // Preserve occupied topic URLs when restoring an older layout.
      const occupied = new Set(getSnapshot().catalog.articles.map((article) => article.category))
      for (const current of getSnapshot().settings.topics) {
        if (!occupied.has(current.category)) continue
        const previous = working.topics.find((topic) => topic.category === current.category)
        if (previous) previous.id = current.id
        else working.topics.push(structuredClone(current))
      }
      bindFields()
      renderRows()
      changed()
      message("已载入上一版设置，发布后生效。")
    })
  $("site-form").onsubmit = (event) => {
    event.preventDefault()
    reconcileTopics()
    try {
      validateSite(working)
    } catch (error) {
      message(error.message, true)
      return
    }
    if (openedSha !== getSnapshot().siteSha) {
      message("远端设置有更新，请先导出草稿再重新载入。", true)
      return
    }
    const submitted = structuredClone(publicLayout(working, editorTopicIds))
    if (editorTopicIds.size && JSON.stringify(submitted) === baseline) {
      message("待公开专题会随文章发布，其他页面设置没有变化。")
      return
    }
    action(
      async () => {
        message("正在发布页面…")
        const result = await getSnapshot().client.saveSettings({ openedSha, settings: submitted })
        const latest = result.snapshot || (await refresh())
        // Retain pending topics anywhere in the order, including those
        // appended from the editor while the layout write was in flight.
        const additions = working.topics.filter((item) => editorTopicIds.has(item.id))
        load(latest, false, additions)
        const sync = await onSaved(latest, result)
        message(
          sync?.status === "synchronized"
            ? "页面已上线。"
            : sync?.status === "pending"
              ? "页面已保存到 GitHub，等待同步。"
              : "页面已发布，正在部署。",
          false,
          sync?.status === "static"
            ? "https://github.com/LeiGuo0812/howard-notes/actions"
            : undefined,
        )
      },
      { completion: { kind: "settings" } },
    )
  }
  $("reload-settings").onclick = () => {
    if (!dirty() || confirm("放弃布局草稿并载入已发布设置？"))
      action(async () => {
        const latest = await refresh()
        if (storage) clearLayoutDraft(storage)
        load(latest, false)
        message("已载入已发布设置。")
      })
  }
  $("export-settings").onclick = () => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(working, null, 2) + "\n"], { type: "application/json" }),
    )
    const link = node("a")
    link.href = url
    link.download = "site.json"
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return {
    load,
    // Pending categories are already stored. They require no layout action
    // and must not trap the owner in an unload warning after every save.
    dirty: () =>
      dirty() && (!persisted || JSON.stringify(publicLayout(working, editorTopicIds)) !== baseline),
    reconcileTopics,
    reserveTopic,
    addEditorTopic: (raw) => addTopic(raw, true),
    topicDraft: () => (dirty() ? { openedSha, settings: working } : null),
    setVisible(value) {
      active = !!value
      if (active) {
        reconcileTopics()
        measure()
      }
      if (!active) showingPreview = false
      display()
    },
    dispose() {
      disposed = true
      layout.disconnect()
      listeners.abort()
      for (const cleanup of dragCleanups) cleanup()
      preview.dispose()
    },
  }
}
