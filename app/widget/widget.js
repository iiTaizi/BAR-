/**
 * 一线 · 注意力条 — standalone floating widget front end.
 * Same-origin local API + SSE; pointer long-press moves the window, and
 * dragging a card grip moves a thread between the three lanes.
 */
const API_ROOT = "/api/v1";
const app = document.getElementById("app");
const bridge = window.attentionWindow || null;

const ICONS = {
  search: "M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0M15 15l6 6",
  plus: "M12 5v14M5 12h14",
  chevron: "M6 9l6 6 6-6",
  arrow: "M5 12h14M13 6l6 6-6 6",
  close: "M6 6l12 12M18 6L6 18",
  minus: "M6 12h12",
  trash: "M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5",
  check: "M20 6L9 17l-5-5"
};

const EMPTY_DRAFT = Object.freeze({ title: "", module: "", stoppedAt: "", next: "" });
const ui = {
  loading: true,
  loadError: "",
  open: false,
  adding: false,
  formError: "",
  actionError: "",
  saveState: "saved",
  saveError: "",
  doneOpen: false,
  sse: "connecting"
};

let state = null;
let draft = { ...EMPTY_DRAFT };
let pendingEdit = null;
let savePromise = null;
let debounceTimer = null;
let deferredState = null;
let eventSource = null;
let actionLock = false;
let cardDragId = null;
let handoff = null;
let quick = null;
let shortcutReady = null;
let editSession = null;
let flashTimer = null;
const openHistories = new Set();
const stepTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false
});
let windowPress = null;
let suppressClick = false;
let suppressTimer = null;

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function esc(value) {
  return String(value === null || value === undefined ? "" : value).replace(/[&<>"']/g, function (character) {
    return ESCAPES[character];
  });
}

function icon(name, className) {
  return '<svg class="icon' + (className ? " " + className : "") + '" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="' + ICONS[name] + '" /></svg>';
}

function gripHtml() {
  return '<span class="grip" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></span>';
}

function brandHtml() {
  return '<span class="bar-brand" aria-hidden="true">' + gripHtml() + '<span class="brand-word">一线</span></span>';
}

function cardGripHtml() {
  return '<span class="card-grip" data-drag-handle draggable="true" title="拖动卡片到其它分组" role="img" aria-label="拖动卡片到其它分组">' + gripHtml() + "</span>";
}

function titleOf(task) {
  return task && String(task.title || "").trim() ? String(task.title).trim() : "未命名线程";
}

function nextOf(task) {
  return task && String(task.next || "").trim() ? String(task.next).trim() : "待定下一步";
}

function moduleOf(task) {
  return task && String(task.module || "").trim() ? String(task.module).trim() : "";
}

function getActive(source) {
  const current = source || state;
  return current ? current.tasks.find(function (task) { return task.id === current.activeId && !task.done; }) || null : null;
}

function getPending(source) {
  const current = source || state;
  return current ? current.tasks.filter(function (task) { return !task.done && task.id !== current.activeId; }) : [];
}

function getDone(source) {
  const current = source || state;
  return current ? current.tasks.filter(function (task) { return task.done; }) : [];
}

function emptyDraft() {
  return { ...EMPTY_DRAFT };
}

function hideButtonHtml() {
  if (!bridge) return "";
  return '<button class="icon-btn" type="button" aria-label="收起到托盘" title="收起到托盘（后台继续运行）" data-action="hide-window">' + icon("minus") + "</button>";
}

function saveIndicatorHtml() {
  const status = ui.saveState === "error" ? "error" : ui.saveState === "saving" ? "saving" : "saved";
  let content = "";
  if (status === "saving") content = "<span>保存中…</span>";
  else if (status === "error") {
    content = "<span>保存失败</span>" + (ui.saveError ? '<span class="save-reason">' + esc(ui.saveError) + "</span>" : "")
      + '<button class="link-btn" type="button" data-action="retry-save">重试</button>';
  } else content = "<span>已保存</span>";
  return '<span class="save-wrap" id="save-indicator" data-state="' + status + '" role="status" aria-live="polite">' + content + "</span>";
}

function connectionHtml() {
  const name = ui.sse === "online" ? "online" : ui.sse === "reconnecting" ? "reconnecting" : "connecting";
  const text = name === "online" ? "实时同步" : name === "reconnecting" ? "正在重连…" : "正在连接…";
  return '<span class="conn" id="connection-indicator" data-state="' + name + '">' + text + "</span>";
}

function paintSaveIndicator() {
  const old = document.getElementById("save-indicator");
  if (old) old.outerHTML = saveIndicatorHtml();
  const panel = app.querySelector(".panel");
  if (panel) panel.setAttribute("aria-busy", ui.saveState === "saving" ? "true" : "false");
}

function paintConnection() {
  const old = document.getElementById("connection-indicator");
  if (old) old.outerHTML = connectionHtml();
}

function viewLoad() {
  const error = ui.loadError;
  const body = error
    ? '<span class="loading-line"><span class="load-mark" aria-hidden="true">!</span><span class="bar-title is-error">连不上本机后端</span><button class="btn btn--small btn--quiet" type="button" data-action="retry-load">重试</button></span>'
    : '<span class="loading-line"><span class="spinner" aria-hidden="true"></span>正在读取本机状态…</span>';
  return (
    '<div class="shell">' +
      '<header class="bar">' +
        '<div class="bar-main bar-main--loading" role="status" aria-live="polite">' +
          brandHtml() +
          '<span class="bar-text">' + body + "</span>" +
        "</div>" +
        hideButtonHtml() +
      "</header>" +
    "</div>" +
    (error ? '<p class="load-detail" role="status">' + esc(error) + "</p>" : "")
  );
}

function addFormHtml(hasActive) {
  const modules = Array.from(new Set(state.tasks.map(function (task) { return String(task.module || "").trim(); }).filter(Boolean)));
  const requiredTitle = Boolean(ui.formError && !draft.title.trim());
  return (
    '<form class="add-form" data-form="add" novalidate>' +
      '<div class="add-head">' +
        "<div>" +
          '<h2 class="add-title">新线程</h2>' +
        "</div>" +
        '<button class="icon-btn" type="button" aria-label="关闭新线程表单" data-action="cancel-add">' + icon("close") + "</button>" +
      "</div>" +
      '<div class="form-grid">' +
        '<label class="field"><span class="field-label">标题 <em>*</em></span>' +
          '<input class="input" type="text" maxlength="120" autocomplete="off" data-draft-field="title" data-focus="add-title" value="' + esc(draft.title) + '" aria-invalid="' + (requiredTitle ? "true" : "false") + '"' + (ui.formError ? ' aria-describedby="add-form-error"' : "") + " />" +
        "</label>" +
        '<label class="field"><span class="field-label">模块</span>' +
          '<input class="input" type="text" maxlength="60" autocomplete="off" list="module-options" data-draft-field="module" data-focus="add-module" value="' + esc(draft.module) + '" />' +
        "</label>" +
        '<label class="field field--wide"><span class="field-label">下一步</span>' +
          '<textarea class="textarea" rows="2" maxlength="500" data-draft-field="next" data-focus="add-next">' + esc(draft.next) + "</textarea>" +
        "</label>" +
        '<label class="field field--wide"><span class="field-label">停在这里</span>' +
          '<textarea class="textarea" rows="2" maxlength="500" data-draft-field="stoppedAt" data-focus="add-stopped">' + esc(draft.stoppedAt) + "</textarea>" +
        "</label>" +
      "</div>" +
      '<datalist id="module-options">' + modules.map(function (name) { return '<option value="' + esc(name) + '"></option>'; }).join("") + "</datalist>" +
      (ui.formError ? '<p class="error-text" id="add-form-error" role="alert">' + esc(ui.formError) + "</p>" : "") +
      '<div class="form-actions">' +
        '<button class="btn btn--primary btn--small" type="submit">' + (hasActive ? "收进待做" : "设为正在做") + "</button>" +
        '<button class="btn btn--small btn--quiet" type="button" data-action="cancel-add">取消</button>' +
      "</div>" +
    "</form>"
  );
}

function historyHtml(task) {
  if (!task.history?.length) return "";
  const id = esc(task.id);
  const rows = task.history.slice().reverse().map((entry) =>
    '<li><time>' + stepTime.format(entry.completedAt) + '</time><span>' + esc(entry.step) + '</span></li>'
  ).join("");
  return '<details class="steps" data-history="' + id + '"' + (openHistories.has(task.id) ? " open" : "") + '>' +
    '<summary data-focus="history-' + id + '">推进记录 · ' + task.history.length + ' 步</summary>' +
    '<ol>' + rows + '</ol>' +
    '</details>';
}

function handoffHtml(task) {
  return '<h2 class="handoff-title">' + esc(titleOf(task)) + '</h2>' +
    '<div class="completed-step">' + icon("check") + '<span>' + esc(task.next) + '</span></div>' +
    '<form data-form="advance">' +
      '<textarea class="note-input" data-focus="step-next" aria-label="接下来做什么" maxlength="500" rows="1" placeholder="接下来做什么？">' + esc(handoff.next) + '</textarea>' +
      '<div class="card-actions">' +
        '<button class="btn btn--primary btn--small" type="submit"' + (handoff.next.trim() ? "" : " disabled") + '>' + icon("arrow") + '继续推进</button>' +
        '<button type="button" class="btn btn--quiet btn--small" data-action="step-later">稍后再想</button>' +
        '<button type="button" class="btn btn--quiet btn--small" data-action="step-finish">结束线程</button>' +
        '<span class="action-spacer"></span>' +
        '<button type="button" class="btn btn--quiet btn--small" data-action="step-cancel">取消</button>' +
      '</div>' +
    '</form>';
}

function currentHtml(active) {
  const dropHint = '<span class="drop-hint">拖到这里，设为正在做</span>';
  if (!active) {
    return (
      '<div class="lane-head"><span class="lane-label">正在做</span>' + dropHint + '<span class="lane-rule"></span></div>' +
      '<div class="empty-slot empty-slot--with-padding" role="status">' +
        '<p class="empty-title">暂无当前线程</p>' +
      "</div>"
    );
  }
  return (
    '<article class="card card--current" data-card-id="' + esc(active.id) + '" data-card-status="active">' +
      '<div class="current-top">' +
        '<span class="state is-on"><span class="state-dot" aria-hidden="true"></span>正在做</span>' + dropHint +
        '<span class="card-module" title="' + esc(moduleOf(active)) + '">' + esc(moduleOf(active)) + "</span>" +
        cardGripHtml() +
      "</div>" +
      (handoff ? handoffHtml(active) :
      '<label class="sr-only" for="current-title">正在做的线程标题</label>' +
      '<input class="current-title" id="current-title" type="text" maxlength="120" autocomplete="off" spellcheck="false" placeholder="线程标题" title="' + esc(active.title) + '" value="' + esc(active.title) + '" data-edit-field="title" data-focus="title" />' +
      '<div class="current-flow">' +
        '<div class="flow-field flow-field--stopped">' +
          '<label class="flow-label" for="current-stopped">停在这里</label>' +
          '<textarea class="note-input" id="current-stopped" rows="2" maxlength="500" data-edit-field="stoppedAt" data-focus="stoppedAt">' + esc(active.stoppedAt) + "</textarea>" +
        "</div>" +
        '<div class="flow-field flow-field--next">' +
          '<label class="flow-label" for="current-next">当前步骤</label>' +
          '<textarea class="note-input" id="current-next" rows="2" maxlength="500" placeholder="接下来做什么？" data-edit-field="next" data-focus="next">' + esc(active.next) + "</textarea>" +
        "</div>" +
      "</div>" +
      '<div class="card-actions">' +
        '<button class="btn btn--primary btn--small" type="button" data-action="begin-step" data-focus="begin-step"' + (active.next.trim() ? "" : " disabled") + '>' + icon("check") + "完成这一步</button>" +
        '<button class="btn btn--small btn--quiet" type="button" data-action="pause" data-focus="pause">放回待做</button>' +
        '<span class="action-spacer"></span>' +
        '<details class="thread-menu"><summary aria-label="更多操作" data-focus="more">···</summary>' +
          '<div><button class="btn btn--small btn--quiet" type="button" data-action="complete" data-focus="complete">结束线程</button>' +
          '<button class="remove-link" type="button" data-action="remove-task" data-id="' + esc(active.id) + '" data-focus="remove-current">' + icon("trash") + "移除</button></div>" +
        '</details>' +
      "</div>" + historyHtml(active)) +
    "</article>"
  );
}

function pendingCardHtml(task) {
  const title = titleOf(task);
  const module = moduleOf(task);
  return (
    '<article class="card card--pending" data-card-id="' + esc(task.id) + '" data-card-status="pending">' +
      cardGripHtml() +
      '<div class="card-body">' +
        '<button class="task-title-btn" type="button" data-action="resume" data-id="' + esc(task.id) + '" data-focus="pending-main-' + esc(task.id) + '" aria-label="继续：' + esc(title) + '" title="' + esc(title) + '">' + esc(title) + "</button>" +
        '<div class="task-meta">' +
          (module ? '<span class="task-module">' + esc(module) + "</span>" : "") +
          '<span class="task-next-arrow" aria-hidden="true">→</span><span class="task-next-text" title="' + esc(nextOf(task)) + '">' + esc(nextOf(task)) + "</span>" +
        "</div>" + historyHtml(task) +
      "</div>" +
      '<div class="card-side">' +
        '<button class="text-action" type="button" data-action="resume" data-id="' + esc(task.id) + '" data-focus="pending-continue-' + esc(task.id) + '" aria-label="继续：' + esc(title) + '">继续</button>' +
        '<button class="icon-btn icon-btn--row" type="button" data-action="remove-task" data-id="' + esc(task.id) + '" data-focus="pending-remove-' + esc(task.id) + '" aria-label="移除：' + esc(title) + '" title="移除">' + icon("trash") + "</button>" +
      "</div>" +
    "</article>"
  );
}

function pendingHtml(pending) {
  if (pending.length === 0) {
    return '<p class="empty-small">暂无待做线程</p>';
  }
  return '<div class="pending-list">' + pending.map(pendingCardHtml).join("") + "</div>";
}

function doneCardHtml(task) {
  const title = titleOf(task);
  const module = moduleOf(task);
  return (
    '<article class="card card--done" data-card-id="' + esc(task.id) + '" data-card-status="done">' +
      cardGripHtml() +
      '<div class="card-body">' +
        '<span class="task-title">' + esc(title) + "</span>" +
        (module ? '<div class="task-meta"><span class="task-module">' + esc(module) + "</span></div>" : "") +
        historyHtml(task) +
      "</div>" +
      '<div class="card-side">' +
        '<button class="text-action" type="button" data-action="restore" data-id="' + esc(task.id) + '" data-focus="done-restore-' + esc(task.id) + '">恢复</button>' +
        '<button class="icon-btn icon-btn--row" type="button" data-action="remove-task" data-id="' + esc(task.id) + '" data-focus="done-remove-' + esc(task.id) + '" aria-label="移除：' + esc(title) + '" title="移除">' + icon("trash") + "</button>" +
      "</div>" +
    "</article>"
  );
}

function quickView() {
  return '<div class="shell quick-shell">' +
    '<header class="bar quick-heading">' + icon("search") +
      '<input data-focus="quick" role="combobox" aria-label="搜索或速记" aria-controls="quick-results" aria-expanded="true" aria-autocomplete="list" autocomplete="off" maxlength="120" placeholder="搜索或速记" value="' + esc(quick.query) + '">' +
      '<button type="button" class="icon-btn" data-action="close-quick" aria-label="退出搜索" title="退出搜索 Esc">' + icon("close") + '</button>' +
    '</header>' +
    '<div id="quick-results" role="listbox" aria-label="未完成线程"></div>' +
    '<div class="quick-error" role="alert">' + esc(quick.error) + '</div>' +
    '</div>';
}

function quickOptions() {
  const title = quick.query.trim();
  const words = title.toLowerCase().split(/\s+/);
  const matches = getPending().filter(task => {
    const text = [task.title, task.module, task.next, task.stoppedAt].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
  return [
    ...matches.map(task => ({ id: task.id, title: titleOf(task), detail: [moduleOf(task), task.next].filter(Boolean).join(" · ") })),
    ...(title ? [{ id: "", title, detail: getActive() ? "记入待做" : "新建并开始" }] : [])
  ];
}

function paintQuick(direction = 0) {
  const list = document.getElementById("quick-results");
  if (!quick || !list) return;
  const options = quickOptions();
  let index = Math.max(0, options.findIndex(option => option.id === quick.selected));
  if (options.length) index = (index + direction + options.length) % options.length;
  quick.selected = options[index]?.id;
  list.innerHTML = options.map((item, i) =>
    '<div id="option-' + i + '" role="option" aria-selected="' + (index === i) + '" data-action="choose-quick" data-id="' + esc(item.id) + '">' +
      icon(item.id ? "arrow" : "plus") + '<div><strong>' + esc(item.title) + '</strong>' +
      (item.id && item.detail ? '<small>' + esc(item.detail) + '</small>' : '') +
      '</div><span>' + (item.id ? "切换" : item.detail) + '</span></div>'
  ).join("") || '<p class="empty-small">暂无待做线程</p>';
  const input = app.querySelector('[data-focus="quick"]');
  const selected = list.querySelector('[aria-selected="true"]');
  if (selected) {
    input.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  } else input.removeAttribute("aria-activedescendant");
}

function openQuick(fromTray = false) {
  if (actionLock || cardDragId || ui.loadError) return;
  if (!quick) {
    quick = { query: "", fromTray, focus: document.activeElement?.dataset?.focus, error: "" };
    render();
  }
  app.querySelector('[data-focus="quick"]')?.focus();
}

function closeQuick() {
  const { focus, fromTray } = quick;
  quick = null;
  render();
  focusPreferred([focus ? '[data-focus="' + CSS.escape(focus) + '"]' : '[data-focus="bar-main"]', '[data-focus="bar-main"]']);
  if (fromTray) bridge?.hide();
}

async function chooseQuick(id) {
  if (!quick || actionLock || id === undefined) return;
  const title = quick.query.trim();
  if (!id && !title) return;
  actionLock = true;
  try {
    if (!(await ensureSaved())) throw new Error("当前编辑未保存，请先重试保存。");
    if (id && handoff?.next.trim() && !window.confirm("切换会放弃尚未提交的下一步，继续切换？")) return;
    const payload = id ? await api("PUT", "/active", { id }) : await api("POST", "/tasks", { title });
    acceptSnapshot(payload.state);
    if (id) {
      ui.open = true;
      ui.adding = false;
    }
    const returnToTray = !id && quick.fromTray;
    quick = null;
    render();
    if (returnToTray) bridge?.hide();
    else if (id) focusSelector(getActive()?.next.trim() ? '[data-focus="title"]' : '[data-focus="next"]');
    else if (!ui.open) {
      const count = app.querySelector(".bar-count");
      const original = count.textContent;
      count.setAttribute("role", "status");
      count.textContent = state.activeId === payload.task.id ? "已开始" : "已记入待做";
      setTimeout(() => { if (count.isConnected) count.textContent = original; }, 1800);
      focusSelector('[data-focus="bar-main"]');
    }
    else if (ui.adding || handoff) focusSelector(handoff ? '[data-focus="step-next"]' : '[data-focus="add-title"]');
    else focusPreferred(['[data-focus="pending-main-' + payload.task.id + '"]', '[data-focus="next"]', '[data-focus="bar-main"]']);
  } catch (error) {
    if (!quick) throw error;
    quick.error = error.message;
    app.querySelector(".quick-error").textContent = quick.error;
    app.querySelector('[data-focus="quick"]').focus();
  } finally {
    actionLock = false;
  }
}

function flashStatus(text) {
  const node = app.querySelector(".bar-count") || app.querySelector(".foot-hint");
  if (!node) return;
  const previous = node.textContent;
  node.textContent = text;
  if (flashTimer !== null) window.clearTimeout(flashTimer);
  flashTimer = window.setTimeout(function () {
    flashTimer = null;
    if (node.isConnected) node.textContent = previous;
  }, 1800);
}

async function undoLastAction() {
  if (!state || actionLock) return;
  actionLock = true;
  try {
    if (!(await ensureSaved())) return;
    const payload = await api("POST", "/undo", {});
    acceptSnapshot(payload.state);
    flushDeferredIfIdle();
    if (state && deferredState && deferredState.revision <= state.revision) deferredState = null;
    editSession = null;
    handoff = null;
    ui.saveState = "saved";
    ui.saveError = "";
    ui.actionError = "";
    render();
    flashStatus("已撤销：" + (payload.undone || "上一步"));
  } catch (error) {
    const message = error && error.message ? error.message : "没有可撤销的操作。";
    if (ui.open) {
      ui.actionError = message;
      render();
    } else if (!ui.loading && !ui.loadError) {
      flashStatus(message);
    }
  } finally {
    actionLock = false;
  }
}

function viewLoaded() {
  if (quick) return quickView();
  const active = getActive();
  const pending = getPending();
  const done = getDone();
  const stateWord = active ? "正在做" : "空闲";
  const title = active ? titleOf(active) : "一线";
  const nextText = active ? nextOf(active) : pending.length ? titleOf(pending[0]) : "暂无待做线程";
  const barLabel = ui.open ? "一线，收起面板" : stateWord + "：" + title + "。当前步骤：" + nextText + "。" + pending.length + " 条待做。展开面板";
  const barToggleTitle = (ui.open ? "单击收起" : "单击展开") + " · 长按拖动窗口";

  const summary = ui.open ? "" :
    '<span class="bar-text">' +
      '<span class="bar-line">' +
        '<span class="state' + (active ? " is-on" : "") + '"><span class="state-dot" aria-hidden="true"></span>' + stateWord + "</span>" +
        '<span class="bar-title' + (active ? "" : " is-empty") + '" title="' + esc(title) + '">' + esc(title) + "</span>" +
      "</span>" +
      '<span class="bar-next">' + icon("arrow") + '<span class="bar-next-text" title="' + esc(nextText) + '">' + esc(nextText) + "</span></span>" +
    "</span>";
  const bar =
    '<header class="bar">' +
      '<button class="bar-main" type="button" data-action="toggle-open" data-focus="bar-main" aria-expanded="' + (ui.open ? "true" : "false") + '" aria-controls="ab-panel" aria-label="' + esc(barLabel) + '" title="' + barToggleTitle + '">' +
        brandHtml() + summary +
        (ui.open ? "" : '<span class="bar-count">' + pending.length + " 条待做</span>") +
      "</button>" +
      (!ui.open && active?.next.trim() ? '<button class="icon-btn quick-step" type="button" data-action="begin-step" data-focus="quick-step" title="完成这一步" aria-label="完成这一步">' + icon("check") + '</button>' : "") +
      '<button class="icon-btn quick-button" type="button" data-action="open-quick" data-focus="quick-button" aria-label="搜索与速记" aria-keyshortcuts="Control+k" title="搜索与速记 · Ctrl+K' + (shortcutReady ? ' · 全局 Ctrl+Alt+K' : '') + '">' + icon("search") + '</button>' +
      (ui.open ? '<button class="new-thread-btn" type="button" data-action="open-add" data-focus="add-button" aria-expanded="' + ui.adding + '">' + icon("plus") + "新线程</button>" : "") +
      '<button class="icon-btn chevron-btn" type="button" data-action="toggle-open" data-focus="chevron" aria-expanded="' + (ui.open ? "true" : "false") + '" aria-controls="ab-panel" aria-label="' + (ui.open ? "收起" : "展开") + '">' + icon("chevron") + "</button>" +
      hideButtonHtml() +
    "</header>";

  const panel = ui.open
    ? '<section class="panel" id="ab-panel" role="region" aria-label="线程" aria-busy="' + (ui.saveState === "saving" ? "true" : "false") + '">' +
        (ui.actionError ? '<div class="alert" role="alert"><span>' + esc(ui.actionError) + '</span><button class="link-btn" type="button" data-action="dismiss-error">关闭</button></div>' : "") +
        (ui.adding ? addFormHtml(Boolean(active)) : "") +
        '<section class="lane lane--active" data-drop-zone="active" aria-label="正在做">' +
          currentHtml(active) +
        "</section>" +
        '<section class="lane lane--pending" data-drop-zone="pending" aria-label="待做">' +
          '<div class="lane-head"><h2 class="lane-label">待做</h2><span class="lane-count">' + pending.length + '</span><span class="drop-hint">拖到这里，放回待做</span><span class="lane-rule"></span></div>' +
          pendingHtml(pending) +
        "</section>" +
        '<section class="lane lane--done" data-drop-zone="done" aria-label="已完成">' +
          '<details class="done-details" data-done-group' + (ui.doneOpen ? " open" : "") + ">" +
            '<summary class="lane-head done-summary"><span class="lane-label">已完成</span><span class="lane-count">' + done.length + '</span><span class="drop-hint">拖到这里，标记完成</span><span class="lane-rule"></span><span class="done-caret" aria-hidden="true"></span></summary>' +
            '<div class="done-body">' + (done.length ? done.map(doneCardHtml).join("") : '<p class="empty-small">暂无已完成线程</p>') + "</div>" +
          "</details>" +
        "</section>" +
        '<footer class="panel-foot">' +
          '<span class="foot-hint" role="status">' + (shortcutReady === false ? "全局快捷键不可用" : "") + '</span>' +
          '<span class="foot-status">' + connectionHtml() + saveIndicatorHtml() + "</span>" +
          '<span class="foot-links">' +
            '<button class="link-btn" type="button" data-action="reset-demo" data-focus="reset-demo">重置演示</button>' +
            '<button class="link-btn link-btn--danger" type="button" data-action="clear-all" data-focus="clear-all"' + (state.tasks.length === 0 ? " disabled" : "") + ">清空全部</button>" +
          "</span>" +
        "</footer>" +
      "</section>"
    : "";

  return '<div class="shell' + (ui.open ? " is-open" : "") + '">' + bar + panel + "</div>";
}

function view() {
  return ui.loading || ui.loadError || !state ? viewLoad() : viewLoaded();
}

function render() {
  if (handoff && (getActive()?.id !== handoff.id || getActive().next !== handoff.step ||
      (getActive().history?.length || 0) !== handoff.count)) {
    handoff = null;
  }
  const previous = app.contains(document.activeElement) ? document.activeElement : null;
  const focusKey = previous ? previous.getAttribute("data-focus") : null;
  let selectionStart = null;
  let selectionEnd = null;
  if (previous && (previous.tagName === "INPUT" || previous.tagName === "TEXTAREA")) {
    try {
      selectionStart = previous.selectionStart;
      selectionEnd = previous.selectionEnd;
    } catch (error) { /* selection is not available on every input type. */ }
  }
  const oldPanel = app.querySelector(".panel");
  const scrollTop = oldPanel ? oldPanel.scrollTop : 0;
  app.setAttribute("data-loading", ui.loading ? "true" : "false");
  app.innerHTML = view();
  if (quick) paintQuick();
  if (focusKey) {
    const target = Array.from(app.querySelectorAll("[data-focus]")).find(function (element) {
      return element.getAttribute("data-focus") === focusKey;
    });
    if (target) {
      try {
        target.focus({ preventScroll: true });
        if (selectionStart !== null && typeof target.setSelectionRange === "function") target.setSelectionRange(selectionStart, selectionEnd);
      } catch (error) { /* focus restoration is best-effort. */ }
    }
  }
  const panel = app.querySelector(".panel");
  if (panel) panel.scrollTop = scrollTop;
  const details = app.querySelector("details[data-done-group]");
  if (details) details.addEventListener("toggle", function () { ui.doneOpen = details.open; });
  for (const history of app.querySelectorAll("[data-history]")) {
    history.addEventListener("toggle", () => {
      if (!history.isConnected) return;
      if (history.open) openHistories.add(history.dataset.history);
      else openHistories.delete(history.dataset.history);
    });
  }
}

function focusSelector(selector) {
  window.requestAnimationFrame(function () {
    const target = app.querySelector(selector);
    if (!target) return;
    try {
      target.focus({ preventScroll: true });
      if (typeof target.setSelectionRange === "function" && target.value !== undefined) {
        const end = target.value.length;
        target.setSelectionRange(end, end);
      }
      target.scrollIntoView({ block: "nearest" });
    } catch (error) { /* focus is best-effort */ }
  });
}

function focusPreferred(selectors) {
  for (const selector of selectors) {
    if (app.querySelector(selector)) {
      focusSelector(selector);
      return;
    }
  }
}

async function readJson(response) {
  try { return await response.json(); } catch (error) { return null; }
}

async function api(method, pathname, body, extraHeaders) {
  const headers = { accept: "application/json", ...(extraHeaders || {}) };
  if (method !== "GET" && !headers["content-type"]) headers["content-type"] = "application/json";
  const response = await fetch(API_ROOT + pathname, {
    method: method,
    headers: headers,
    cache: "no-store",
    credentials: "same-origin",
    body: method === "GET" ? undefined : JSON.stringify(body === undefined ? {} : body)
  });
  const payload = await readJson(response);
  if (!response.ok) {
    const message = payload && payload.error && payload.error.message ? payload.error.message : "HTTP " + response.status;
    const error = new Error(message);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function mergeFields(sourceState, edit) {
  if (!edit) return sourceState;
  return {
    ...sourceState,
    tasks: sourceState.tasks.map(function (task) {
      return task.id === edit.taskId ? { ...task, ...edit.fields } : task;
    })
  };
}

function armSaveTimer() {
  if (debounceTimer !== null) window.clearTimeout(debounceTimer);
  debounceTimer = window.setTimeout(function () {
    debounceTimer = null;
    void flushSave();
  }, 600);
}

function flushSave() {
  if (debounceTimer !== null) {
    window.clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (savePromise) return savePromise;
  if (!pendingEdit) return Promise.resolve();

  const sending = { taskId: pendingEdit.taskId, fields: { ...pendingEdit.fields }, undoGroup: pendingEdit.undoGroup };
  pendingEdit = null;
  ui.saveState = "saving";
  ui.saveError = "";
  paintSaveIndicator();

  savePromise = (async function () {
    try {
      const payload = await api("PATCH", "/tasks/" + encodeURIComponent(sending.taskId), sending.fields,
        sending.undoGroup ? { "x-attention-undo-group": sending.undoGroup } : undefined);
      let nextState = payload.state;
      if (pendingEdit && pendingEdit.taskId === sending.taskId) nextState = mergeFields(nextState, pendingEdit);
      // A save acknowledgement shouldn't replace the input under the pointer
      // or interrupt a composition in the next field.
      const previousState = state;
      state = nextState;
      ui.saveState = pendingEdit ? "saving" : "saved";
      ui.saveError = "";
      if (!pendingEdit && deferredState && deferredState.revision > state.revision) state = deferredState;
      if (deferredState && (!pendingEdit || deferredState.revision <= state.revision)) deferredState = null;
      if (ui.open && previousState.activeId === state.activeId &&
          JSON.stringify(previousState.tasks) === JSON.stringify(state.tasks)) paintSaveIndicator();
      else render();
    } catch (error) {
      if (pendingEdit && pendingEdit.taskId === sending.taskId) {
        pendingEdit = { taskId: sending.taskId, fields: { ...sending.fields, ...pendingEdit.fields }, undoGroup: pendingEdit.undoGroup || sending.undoGroup };
      } else if (!pendingEdit) {
        pendingEdit = { taskId: sending.taskId, fields: { ...sending.fields }, undoGroup: sending.undoGroup };
      }
      ui.saveState = "error";
      ui.saveError = error && error.message ? error.message : "未知错误";
      paintSaveIndicator();
    } finally {
      savePromise = null;
    }
    if (pendingEdit && ui.saveState !== "error") return flushSave();
    return undefined;
  })();
  return savePromise;
}

async function ensureSaved() {
  if (pendingEdit || savePromise) await flushSave();
  if (pendingEdit && ui.saveState !== "error") await flushSave();
  return !pendingEdit && ui.saveState !== "error";
}

function queueEdit(field, value) {
  const active = getActive();
  if (!active) return;
  if (!editSession || editSession.taskId !== active.id || editSession.field !== field) {
    editSession = { taskId: active.id, field: field, group: "edit:" + Date.now().toString(36) + ":" + Math.random().toString(36).slice(2, 9) };
  }
  if (!pendingEdit || pendingEdit.taskId !== active.id) {
    pendingEdit = { taskId: active.id, fields: {}, undoGroup: editSession.group };
  } else if (!pendingEdit.undoGroup) {
    pendingEdit.undoGroup = editSession.group;
  }
  pendingEdit.fields[field] = value;
  state = {
    ...state,
    tasks: state.tasks.map(function (task) {
      return task.id === active.id ? { ...task, [field]: value } : task;
    })
  };
  ui.saveState = "saving";
  ui.saveError = "";
  paintSaveIndicator();
  armSaveTimer();
}

// SSE can deliver a newer mutation before our own HTTP response arrives.
function acceptSnapshot(next) {
  if (!state || next.revision > state.revision) state = next;
}

function applyRemoteState(next) {
  if (!state || !next || typeof next.revision !== "number") return;
  if (next.revision <= state.revision) return;
  if (pendingEdit || savePromise || cardDragId) {
    if (!deferredState || next.revision > deferredState.revision) deferredState = next;
    return;
  }
  state = next;
  if (quick && app.querySelector("#quick-results")) {
    paintQuick();
    return;
  }
  render();
}

function flushDeferredIfIdle() {
  if (cardDragId || pendingEdit || savePromise) return;
  if (!deferredState || !state || deferredState.revision <= state.revision) return;
  state = deferredState;
  deferredState = null;
  render();
}

function connectEvents() {
  if (eventSource) {
    eventSource.close();
    eventSource = null;
  }
  ui.sse = "connecting";
  paintConnection();
  try {
    eventSource = new EventSource(API_ROOT + "/events");
    eventSource.addEventListener("open", function () {
      ui.sse = "online";
      paintConnection();
    });
    eventSource.addEventListener("state", function (event) {
      try {
        const payload = JSON.parse(event.data);
        if (payload && payload.state) applyRemoteState(payload.state);
      } catch (error) { /* ignore malformed event; next snapshot replaces it. */ }
    });
    eventSource.addEventListener("error", function () {
      ui.sse = "reconnecting";
      paintConnection();
    });
  } catch (error) {
    ui.sse = "reconnecting";
    paintConnection();
  }
}

async function loadInitial() {
  ui.loading = true;
  ui.loadError = "";
  render();
  try {
    const payload = await api("GET", "/state");
    if (!payload || !payload.state) throw new Error("后端返回了空状态");
    state = payload.state;
    ui.loading = false;
    ui.loadError = "";
    render();
    if (quick) focusSelector('[data-focus="quick"]');
    connectEvents();
  } catch (error) {
    ui.loading = false;
    ui.loadError = error && error.message ? error.message : "未知错误";
    render();
  }
}

function dismissActionError() {
  if (!ui.actionError) return;
  ui.actionError = "";
  render();
}

async function submitAdd() {
  if (!state || !ui.adding || actionLock) return;
  const title = draft.title.trim();
  const next = draft.next.trim();
  if (!title) {
    ui.formError = "请输入标题";
    render();
    focusSelector('[data-focus="add-title"]');
    return;
  }
  actionLock = true;
  try {
    if (!(await ensureSaved())) return;
    const payload = await api("POST", "/tasks", {
      title: title,
      module: draft.module.trim(),
      stoppedAt: draft.stoppedAt.trim(),
      next: next
    });
    acceptSnapshot(payload.state);
    ui.adding = false;
    ui.formError = "";
    ui.actionError = "";
    draft = emptyDraft();
    render();
    if (payload.task && payload.state.activeId === payload.task.id) focusSelector('[data-focus="title"]');
    else if (payload.task) focusSelector('[data-focus="pending-main-' + payload.task.id + '"]');
  } catch (error) {
    ui.actionError = error && error.message ? error.message : "添加失败";
    render();
  } finally {
    actionLock = false;
  }
}

async function removeTask(id) {
  const task = state && state.tasks.find(function (item) { return item.id === id; });
  if (!task) return;
  if (!window.confirm("移除“" + titleOf(task) + "”以及它的停在这里、下一步和完成记录？")) return;
  if (!(await ensureSaved())) return;
  actionLock = true;
  try {
    const payload = await api("DELETE", "/tasks/" + encodeURIComponent(id));
    acceptSnapshot(payload.state);
    ui.actionError = "";
    render();
    focusPreferred(['[data-focus="title"]', '[data-focus^="pending-main-"]', '[data-focus="add-button"]', '[data-focus="bar-main"]']);
  } catch (error) {
    ui.actionError = error && error.message ? error.message : "移除失败";
    render();
  } finally {
    actionLock = false;
  }
}

function endCardDragVisuals() {
  document.body.classList.remove("is-dragging-card");
  app.querySelectorAll(".is-dragged").forEach(function (element) { element.classList.remove("is-dragged"); });
  app.querySelectorAll(".lane.is-drop-target").forEach(function (element) { element.classList.remove("is-drop-target"); });
  cardDragId = null;
}

function setDropTarget(zone) {
  app.querySelectorAll(".lane.is-drop-target").forEach(function (element) {
    if (element !== zone) element.classList.remove("is-drop-target");
  });
  if (zone && !zone.classList.contains("is-drop-target")) zone.classList.add("is-drop-target");
}

function clearDropTargets() {
  app.querySelectorAll(".lane.is-drop-target").forEach(function (element) { element.classList.remove("is-drop-target"); });
}

function suppressNextClick() {
  suppressClick = true;
  if (suppressTimer !== null) window.clearTimeout(suppressTimer);
  suppressTimer = window.setTimeout(function () {
    suppressClick = false;
    suppressTimer = null;
  }, 420);
}

function canStartWindowDrag(target) {
  if (!bridge || typeof bridge.startDrag !== "function") return false;
  if (!(target instanceof Element)) return false;
  if (target.closest(".bar")) {
    if (target.closest("input, textarea, select")) return false;
    if (target.closest("button:not(.bar-main)")) return false;
    return true;
  }
  if (target.closest("button, a, input, textarea, select, label, summary, [data-card-id], .add-form, [role=option]")) return false;
  return Boolean(target.closest(".panel, .panel-head, .panel-foot, .lane-head"));
}

function beginWindowDrag() {
  if (!windowPress || windowPress.dragging) return;
  windowPress.dragging = true;
  if (windowPress.timer !== null) {
    window.clearTimeout(windowPress.timer);
    windowPress.timer = null;
  }
  try { windowPress.target.setPointerCapture(windowPress.pointerId); } catch (error) { /* synthetic pointers may not support capture */ }
  document.body.classList.add("is-window-dragging");
  try { bridge.startDrag(); } catch (error) { /* ignore */ }
}

function finishWindowPress(event, cancelled) {
  if (!windowPress || event.pointerId !== windowPress.pointerId) return;
  const wasDragging = windowPress.dragging;
  const wasAction = Boolean(windowPress.target.closest && windowPress.target.closest("[data-action]"));
  if (windowPress.timer !== null) window.clearTimeout(windowPress.timer);
  windowPress = null;
  if (wasDragging) {
    document.body.classList.remove("is-window-dragging");
    try { bridge.endDrag(); } catch (error) { /* ignore */ }
    if (!cancelled && wasAction) suppressNextClick();
  }
}

function onWindowPointerDown(event) {
  if (event.button !== 0 || windowPress) return;
  if (!canStartWindowDrag(event.target)) return;
  windowPress = {
    pointerId: event.pointerId,
    startX: event.screenX,
    startY: event.screenY,
    dragging: false,
    target: event.target,
    timer: null
  };
  windowPress.timer = window.setTimeout(beginWindowDrag, 230);
}

function onWindowPointerMove(event) {
  if (!windowPress || event.pointerId !== windowPress.pointerId || windowPress.dragging) return;
  if (Math.abs(event.screenX - windowPress.startX) > 6 || Math.abs(event.screenY - windowPress.startY) > 6) beginWindowDrag();
}

function onWindowPointerUp(event) {
  finishWindowPress(event, false);
}

function onWindowPointerCancel(event) {
  finishWindowPress(event, true);
}

async function moveCardByDrop(id, zoneName) {
  if (!state) return;
  const task = state.tasks.find(function (item) { return item.id === id; });
  if (!task) return;
  const status = task.done ? "done" : state.activeId === id ? "active" : "pending";
  if ((zoneName === "active" && status === "active") || (zoneName === "pending" && status === "pending") || (zoneName === "done" && status === "done")) return;
  if (!["active", "pending", "done"].includes(zoneName)) return;
  actionLock = true;
  try {
    if (!(await ensureSaved())) return;
    const compositeDrag = status === "done" && zoneName === "active";
    const undoHeaders = compositeDrag
      ? { "x-attention-undo-group": "drag:" + Date.now().toString(36) + ":" + Math.random().toString(36).slice(2, 9) }
      : undefined;
    if (zoneName === "active") {
      if (status === "done") {
        const reopened = await api("PATCH", "/tasks/" + encodeURIComponent(id), { done: false }, undoHeaders);
        acceptSnapshot(reopened.state);
      }
      const payload = await api("PUT", "/active", { id: id }, undoHeaders);
      acceptSnapshot(payload.state);
    } else if (zoneName === "pending") {
      if (status === "done") {
        const payload = await api("PATCH", "/tasks/" + encodeURIComponent(id), { done: false });
        acceptSnapshot(payload.state);
      } else if (status === "active") {
        const payload = await api("PUT", "/active", { id: null });
        acceptSnapshot(payload.state);
      }
    } else if (zoneName === "done") {
      const payload = await api("PATCH", "/tasks/" + encodeURIComponent(id), { done: true });
      acceptSnapshot(payload.state);
    }
    ui.actionError = "";
    render();
    if (zoneName === "active") focusSelector('[data-focus="title"]');
    else if (zoneName === "pending") focusSelector('[data-focus="pending-main-' + id + '"]');
    else focusPreferred(['[data-focus="done-restore-' + id + '"]', '[data-focus="bar-main"]']);
  } catch (error) {
    ui.actionError = error && error.message ? error.message : "移动失败";
    render();
  } finally {
    actionLock = false;
  }
}

function cancelHandoff() {
  handoff = null;
  render();
  focusSelector('[data-focus="begin-step"]');
}

async function beginStep() {
  const active = getActive();
  if (!active?.next.trim()) return;
  if (!(await ensureSaved()) || getActive()?.id !== active.id || getActive().next !== active.next.trim()) return;
  handoff ??= { id: active.id, step: getActive().next, count: active.history?.length || 0, next: "" };
  ui.open = true;
  ui.adding = false;
  ui.actionError = "";
  render();
  focusSelector('[data-focus="step-next"]');
}

async function changeStep(id, action, fields) {
  if (!id || actionLock) return;
  actionLock = true;
  try {
    if (!(await ensureSaved())) return;
    if (action === "advance" && handoff?.id !== id) return;
    const payload = await api("POST", "/tasks/" + encodeURIComponent(id) + "/" + action,
      { ...fields, expectedRevision: state.revision });
    acceptSnapshot(payload.state);
    if (id === handoff?.id) handoff = null;
    ui.actionError = "";
    if (!payload.task.history?.length) openHistories.delete(id);
    render();
    if (state.activeId === id) focusSelector('[data-focus="next"]');
    else focusPreferred(['[data-focus="pending-main-' + id + '"]', '[data-focus^="pending-main-"]', '[data-focus="add-button"]']);
  } catch (error) {
    ui.actionError = error.message;
    render();
    app.querySelector(".alert")?.scrollIntoView({ block: "nearest" });
  } finally {
    actionLock = false;
  }
}

async function handleAction(action, element) {
  if (!action || actionLock) return;
  const id = element.getAttribute("data-id");
  if (action === "open-quick") return openQuick();
  if (action === "close-quick") return closeQuick();
  if (action === "choose-quick") return chooseQuick(id);
  if (action === "begin-step") return beginStep();
  if (action === "step-cancel") return cancelHandoff();
  if (action === "step-later") return changeStep(handoff?.id, "advance", { later: true });
  if (action === "step-finish") return changeStep(handoff?.id, "advance", { finish: true });
  if (action === "toggle-open") {
    if (ui.loading || ui.loadError || !state) return;
    if (ui.open) void flushSave();
    ui.open = !ui.open;
    render();
    return;
  }
  if (action === "hide-window") {
    if (bridge && typeof bridge.hide === "function") bridge.hide();
    return;
  }
  if (action === "retry-load") {
    void loadInitial();
    return;
  }
  if (action === "dismiss-error") {
    dismissActionError();
    return;
  }
  if (action === "open-add") {
    if (!state) return;
    handoff = null;
    if (ui.adding) {
      focusSelector('[data-focus="add-title"]');
      return;
    }
    ui.adding = true;
    ui.formError = "";
    render();
    focusSelector('[data-focus="add-title"]');
    return;
  }
  if (action === "cancel-add") {
    if (ui.adding) {
      ui.adding = false;
      ui.formError = "";
      draft = emptyDraft();
      render();
    }
    focusPreferred(['[data-focus="add-button"]', '[data-focus="bar-main"]']);
    return;
  }
  if (action === "retry-save") {
    if (pendingEdit) {
      ui.saveError = "";
      void flushSave();
    } else if (ui.saveState === "error") {
      ui.saveState = "saved";
      ui.saveError = "";
      paintSaveIndicator();
    }
    return;
  }
  if (action === "complete") {
    if (!getActive()) return;
    if (!(await ensureSaved())) return;
    actionLock = true;
    try {
      const active = getActive();
      if (!active) return;
      const payload = await api("PATCH", "/tasks/" + encodeURIComponent(active.id), { done: true });
      acceptSnapshot(payload.state);
      ui.actionError = "";
      render();
      focusPreferred(['[data-focus^="pending-main-"]', '[data-focus="add-button"]', '[data-focus="bar-main"]']);
    } catch (error) {
      ui.actionError = error && error.message ? error.message : "完成失败";
      render();
    } finally {
      actionLock = false;
    }
    return;
  }
  if (action === "pause") {
    if (!getActive()) return;
    if (!(await ensureSaved())) return;
    actionLock = true;
    try {
      const payload = await api("PUT", "/active", { id: null });
      acceptSnapshot(payload.state);
      ui.actionError = "";
      render();
      focusPreferred(['[data-focus^="pending-main-"]', '[data-focus="add-button"]', '[data-focus="bar-main"]']);
    } catch (error) {
      ui.actionError = error && error.message ? error.message : "操作失败";
      render();
    } finally {
      actionLock = false;
    }
    return;
  }
  if (action === "resume") {
    if (!id || !state) return;
    if (!(await ensureSaved())) return;
    actionLock = true;
    try {
      const payload = await api("PUT", "/active", { id: id });
      acceptSnapshot(payload.state);
      ui.actionError = "";
      ui.adding = false;
      render();
      focusSelector(getActive()?.next.trim() ? '[data-focus="title"]' : '[data-focus="next"]');
    } catch (error) {
      ui.actionError = error && error.message ? error.message : "操作失败";
      render();
    } finally {
      actionLock = false;
    }
    return;
  }
  if (action === "restore") {
    if (!id) return;
    if (!(await ensureSaved())) return;
    actionLock = true;
    try {
      const payload = await api("PATCH", "/tasks/" + encodeURIComponent(id), { done: false });
      acceptSnapshot(payload.state);
      ui.actionError = "";
      render();
      focusSelector('[data-focus="pending-main-' + id + '"]');
    } catch (error) {
      ui.actionError = error && error.message ? error.message : "恢复失败";
      render();
    } finally {
      actionLock = false;
    }
    return;
  }
  if (action === "remove-task") {
    await removeTask(id);
    return;
  }
  if (action === "reset-demo") {
    if (!window.confirm("清空你写的内容，恢复 5 条初始演示线程？可用 Ctrl+Z 撤销。")) return;
    if (!(await ensureSaved())) return;
    actionLock = true;
    try {
      const payload = await api("POST", "/reset", {});
      acceptSnapshot(payload.state);
      ui.adding = false;
      ui.formError = "";
      ui.actionError = "";
      ui.doneOpen = false;
      draft = emptyDraft();
      render();
      focusSelector('[data-focus="title"]');
    } catch (error) {
      ui.actionError = error && error.message ? error.message : "重置失败";
      render();
    } finally {
      actionLock = false;
    }
    return;
  }
  if (action === "clear-all") {
    if (!window.confirm("清空全部线程？可用 Ctrl+Z 撤销。")) return;
    if (!(await ensureSaved())) return;
    actionLock = true;
    try {
      const payload = await api("POST", "/clear", {});
      acceptSnapshot(payload.state);
      ui.adding = false;
      ui.formError = "";
      ui.actionError = "";
      ui.doneOpen = false;
      draft = emptyDraft();
      render();
      focusPreferred(['[data-focus="add-button"]', '[data-focus="bar-main"]']);
    } catch (error) {
      ui.actionError = error && error.message ? error.message : "清空失败";
      render();
    } finally {
      actionLock = false;
    }
  }
}

app.addEventListener("click", function (event) {
  if (suppressClick) {
    suppressClick = false;
    if (suppressTimer !== null) {
      window.clearTimeout(suppressTimer);
      suppressTimer = null;
    }
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
  }
}, true);

app.addEventListener("click", function (event) {
  const menu = app.querySelector(".thread-menu[open]");
  if (menu && !menu.contains(event.target)) menu.open = false;
  const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
  if (!target || !app.contains(target) || target.disabled) return;
  void handleAction(target.getAttribute("data-action"), target);
});

app.addEventListener("input", function (event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (quick && target.dataset.focus === "quick") {
    quick.query = target.value;
    quick.selected = undefined;
    quick.error = "";
    app.querySelector(".quick-error").textContent = "";
    paintQuick();
    return;
  }
  if (target.dataset.focus === "step-next" && handoff) {
    handoff.next = target.value;
    target.form.querySelector('[type="submit"]').disabled = !target.value.trim();
    return;
  }
  const draftField = target.getAttribute("data-draft-field");
  if (draftField) {
    draft = { ...draft, [draftField]: target.value };
    if (draftField === "title" && ui.formError && draft.title.trim()) {
      ui.formError = "";
      target.setAttribute("aria-invalid", "false");
      target.removeAttribute("aria-describedby");
      document.getElementById("add-form-error")?.remove();
    }
    return;
  }
  const editField = target.getAttribute("data-edit-field");
  if (editField) {
    if (editField === "next") app.querySelector('[data-focus="begin-step"]').disabled = !target.value.trim();
    if (!event.isComposing) queueEdit(editField, target.value);
  }
});

app.addEventListener("compositionend", function (event) {
  const field = event.target.dataset.editField;
  if (field) queueEdit(field, event.target.value);
});

app.addEventListener("focusout", function (event) {
  const target = event.target;
  if (target instanceof HTMLElement && target.hasAttribute("data-edit-field")) {
    editSession = null;
    if (pendingEdit) void flushSave();
  }
});

app.addEventListener("submit", function (event) {
  if (event.target.dataset.form === "advance") {
    event.preventDefault();
    if (handoff?.next.trim()) void changeStep(handoff.id, "advance", { next: handoff.next.trim() });
    return;
  }
  const form = event.target instanceof Element ? event.target.closest('form[data-form="add"]') : null;
  if (!form) return;
  event.preventDefault();
  void submitAdd();
});

app.addEventListener("dragstart", function (event) {
  const handle = event.target instanceof Element ? event.target.closest("[data-drag-handle]") : null;
  const card = handle ? handle.closest("[data-card-id]") : null;
  if (!card || !event.dataTransfer) return;
  const id = card.getAttribute("data-card-id");
  if (!id) return;
  cardDragId = id;
  event.dataTransfer.effectAllowed = "move";
  try { event.dataTransfer.setData("text/plain", id); } catch (error) { /* ignore */ }
  try { event.dataTransfer.setDragImage(card, 24, 20); } catch (error) { /* use the native image */ }
  document.body.classList.add("is-dragging-card");
  card.classList.add("is-dragged");
});

function onDragOver(event) {
  if (!cardDragId) return;
  const zone = event.target instanceof Element ? event.target.closest("[data-drop-zone]") : null;
  if (!zone) {
    clearDropTargets();
    return;
  }
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  setDropTarget(zone);
}

app.addEventListener("dragenter", onDragOver);
app.addEventListener("dragover", onDragOver);

app.addEventListener("drop", function (event) {
  if (!cardDragId) return;
  const zone = event.target instanceof Element ? event.target.closest("[data-drop-zone]") : null;
  if (!zone) return;
  event.preventDefault();
  const id = cardDragId;
  const zoneName = zone.getAttribute("data-drop-zone");
  endCardDragVisuals();
  void moveCardByDrop(id, zoneName);
});

app.addEventListener("dragend", function () {
  endCardDragVisuals();
  flushDeferredIfIdle();
});

app.addEventListener("pointerdown", onWindowPointerDown);
window.addEventListener("pointermove", onWindowPointerMove);
window.addEventListener("pointerup", onWindowPointerUp);
window.addEventListener("pointercancel", onWindowPointerCancel);
window.addEventListener("blur", function () {
  if (windowPress) finishWindowPress({ pointerId: windowPress.pointerId }, true);
});

document.addEventListener("keydown", function (event) {
  if (event.isComposing || event.keyCode === 229) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "z") {
    if (quick) return;
    const textField = event.target instanceof Element ? event.target.closest("input, textarea") : null;
    if (textField && !textField.hasAttribute("data-edit-field")) return;
    event.preventDefault();
    if (!event.repeat && !actionLock) void undoLastAction();
    return;
  }
  if (event.ctrlKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    openQuick();
    return;
  }
  if (quick) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (!actionLock) closeQuick();
    } else if (event.target.dataset?.focus === "quick") {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        paintQuick(event.key === "ArrowDown" ? 1 : -1);
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (!event.repeat) void chooseQuick(event.ctrlKey ? "" : quick.selected);
      }
    }
    return;
  }
  if (event.key === "Enter" && event.target.dataset?.focus === "add-title") {
    event.preventDefault();
    if (!event.repeat) event.target.form.requestSubmit();
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && event.target.dataset?.focus === "step-next") {
    event.preventDefault();
    if (!event.repeat) event.target.form.requestSubmit();
    return;
  }
  if (event.key !== "Escape") return;
  if (!ui.open || !app.contains(document.activeElement)) return;
  const menu = app.querySelector(".thread-menu[open]");
  if (menu) {
    menu.open = false;
    menu.querySelector("summary").focus();
    return;
  }
  if (handoff) return cancelHandoff();
  ui.open = false;
  render();
  focusSelector('[data-focus="bar-main"]');
});

window.addEventListener("pagehide", function () {
  if (!pendingEdit || !state) return;
  try {
    fetch(API_ROOT + "/tasks/" + encodeURIComponent(pendingEdit.taskId), {
      method: "PATCH",
      keepalive: true,
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        ...(pendingEdit.undoGroup ? { "x-attention-undo-group": pendingEdit.undoGroup } : {})
      },
      body: JSON.stringify(pendingEdit.fields)
    });
  } catch (error) { /* unload is already underway */ }
});

// Keep the grip outside the rendered tree so SSE updates cannot break capture.
if (bridge?.setWidth) {
  const grip = document.getElementById("width-grip");
  let drag = null;
  grip.hidden = false;
  const syncWidth = () => grip.setAttribute("aria-valuenow", String(window.innerWidth));
  syncWidth();
  window.addEventListener("resize", syncWidth);
  grip.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    grip.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x: event.screenX, width: window.innerWidth };
  });
  grip.addEventListener("pointermove", event => {
    if (drag?.id === event.pointerId) bridge.setWidth(drag.width + event.screenX - drag.x);
  });
  grip.addEventListener("lostpointercapture", () => { drag = null; });
  grip.addEventListener("dblclick", () => bridge.setWidth(640));
  grip.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight", "Home"].includes(event.key)) return;
    event.preventDefault();
    bridge.setWidth(event.key === "Home" ? 640 : window.innerWidth + (event.key === "ArrowRight" ? 16 : -16));
  });
}

// Textarea wrapping, font loads and native details toggles can all resize the panel.
if (bridge && typeof bridge.resize === "function") {
  new ResizeObserver(([entry]) => {
    const height = Math.ceil(entry.contentRect.height);
    if (height > 0) bridge.resize(height);
  }).observe(app);
}

bridge?.onQuick?.(openQuick);
bridge?.onShortcutStatus?.(registered => {
  shortcutReady = registered;
  if (state && !quick) render();
});
void loadInitial();
