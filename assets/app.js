/* 知新 · 期末刷题 — UI and browser persistence. */
(function () {
  "use strict";

  const BANK = window.EXAM_BANK;
  const Core = window.ReviewCore;
  const app = document.getElementById("app");

  if (!BANK || !Core || !app) {
    document.body.innerHTML = "<p style='padding:2rem;font-family:sans-serif'>页面数据没有加载成功，请确认 data/questions.js 和 assets/review-core.js 与 index.html 放在同一目录结构中。</p>";
    return;
  }

  const QUESTIONS = BANK.questions;
  const QMAP = new Map(QUESTIONS.map(function (q) { return [q.id, q]; }));
  const CHAPTERS = new Map(BANK.chapters.map(function (c) { return [c.id, c]; }));
  const STORAGE_KEY = "zhixin-exam-review-v1";
  const SYNC_META_KEY = "zhixin-exam-review-sync-v1";
  const TARGET = Core.DAILY_TARGET;
  const TYPE_NAMES = { single: "单选题", multiple: "多选题", judge: "判断题" };
  // 同网同步只在「手机同网访问」启动的本地服务上尝试；公网静态托管没有这个接口，
  // 直接按单机模式显示，避免无意义的 404。
  const PRIVATE_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
  const CAN_SYNC = /^https?:$/.test(window.location.protocol) && PRIVATE_HOST_RE.test(window.location.hostname);
  const EXAM_PRESETS = [
    { count: 20, minutes: 20, label: "快速摸底", desc: "20 题 · 20 分钟" },
    { count: 30, minutes: 30, label: "半小时小测", desc: "30 题 · 30 分钟" },
    { count: 50, minutes: 45, label: "标准模考", desc: "50 题 · 45 分钟" },
    { count: 100, minutes: 90, label: "加长模考", desc: "100 题 · 90 分钟" },
  ];
  const CONFUSION_SEEDS = window.EXAM_CONFUSIONS && Array.isArray(window.EXAM_CONFUSIONS.groups)
    ? window.EXAM_CONFUSIONS.groups
    : [];

  let state = loadState();
  let storageFailed = false;
  let syncMeta = loadSyncMeta();
  const SYNC = {
    available: false,
    status: CAN_SYNC ? "connecting" : "local",
    busy: false,
    pushTimer: null,
  };

  const ui = {
    selected: new Set(),
    modal: null,
    lastRoute: null,
    mistakeFilter: "all",
    history: [],
    reviewPos: null,
    examCount: 50,
    examChapter: "all",
    examResultFilter: "wrong",
    confusionFilter: "all",
    confusionQuery: "",
    confusionSelected: new Set(),
  };

  function freshState() {
    const created = Core.createState();
    created.updatedAt = new Date().toISOString();
    return created;
  }

  function loadState() {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return freshState();
      const saved = JSON.parse(raw);
      if (!saved || saved.version !== Core.VERSION || typeof saved.progress !== "object" || typeof saved.days !== "object") {
        return freshState();
      }
      if (!saved.progress) saved.progress = {};
      if (!saved.days) saved.days = {};
      if (!("active" in saved)) saved.active = null;
      if (!("exam" in saved)) saved.exam = null;
      if (!Array.isArray(saved.examHistory)) saved.examHistory = [];
      if (!saved.confusions || typeof saved.confusions !== "object") saved.confusions = { customGroups: [], notes: {} };
      if (!Array.isArray(saved.confusions.customGroups)) saved.confusions.customGroups = [];
      if (!saved.confusions.notes || typeof saved.confusions.notes !== "object") saved.confusions.notes = {};
      if (!saved.settings || typeof saved.settings !== "object") saved.settings = { dailyTarget: Core.DAILY_TARGET };
      saved.settings.dailyTarget = Core.clampTarget(saved.settings.dailyTarget);
      if (!saved.updatedAt) saved.updatedAt = saved.createdAt || new Date().toISOString();
      return saved;
    } catch (err) {
      storageFailed = true;
      if (window.console) console.warn("读取本地进度失败，已使用临时空白进度。", err);
      return freshState();
    }
  }

  function saveState(options) {
    options = options || {};
    if (!options.keepTimestamp) state.updatedAt = new Date().toISOString();
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      storageFailed = false;
    } catch (err) {
      storageFailed = true;
      if (window.console) console.warn("保存进度失败。", err);
      showToast("进度保存失败：浏览器可能禁用了本地存储");
    }
    if (!options.skipSync && CAN_SYNC) {
      syncMeta.dirty = true;
      persistSyncMeta();
      if (SYNC.available) {
        SYNC.status = "syncing";
        updateSyncIndicator();
        scheduleSyncPush();
      }
    }
  }

  /* ----------------------------------------------------------------------
   * Same-Wi-Fi sync (only when this site is served by tools/serve_for_phone.py)
   * -------------------------------------------------------------------- */

  function loadSyncMeta() {
    try {
      const raw = window.localStorage.getItem(SYNC_META_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        if (saved && Number.isFinite(saved.lastRevision)) {
          return { lastRevision: saved.lastRevision, dirty: !!saved.dirty };
        }
      }
    } catch (err) {
      if (window.console) console.warn("读取同步信息失败。", err);
    }
    return { lastRevision: 0, dirty: false };
  }

  function persistSyncMeta() {
    try {
      window.localStorage.setItem(SYNC_META_KEY, JSON.stringify(syncMeta));
    } catch (err) {
      if (window.console) console.warn("保存同步信息失败。", err);
    }
  }

  function stateHasActivity(value) {
    if (!value) return false;
    if (value.active) return true;
    if (value.progress && Object.keys(value.progress).length) return true;
    if (value.days) {
      for (const key of Object.keys(value.days)) {
        const day = value.days[key];
        if (day && (day.answers > 0 || day.primary > 0 || day.retries > 0)) return true;
      }
    }
    return false;
  }

  function stateTimestamp(value) {
    if (!value) return 0;
    const parsed = Date.parse(value.updatedAt || value.createdAt || "");
    return Number.isFinite(parsed) ? parsed : 0;
  }

  function isStateShape(value) {
    return !!(value && value.version === Core.VERSION &&
      value.progress && typeof value.progress === "object" &&
      value.days && typeof value.days === "object");
  }

  function syncPillInfo() {
    if (!CAN_SYNC) {
      return {
        cls: "local-pill sync-pill", iconName: "clock", text: "进度只保存在本机",
        title: "当前是本地文件模式，进度只保存在这个浏览器里", disabled: true,
      };
    }
    if (!SYNC.available) {
      if (SYNC.status === "connecting") {
        return {
          cls: "local-pill sync-pill is-syncing", iconName: "clock", text: "正在连接同步…",
          title: "正在连接电脑上的同步服务", disabled: true,
        };
      }
      return {
        cls: "local-pill sync-pill", iconName: "clock", text: "进度只保存在本机",
        title: "没有连接到同步服务；通过「手机同网访问」窗口打开时可自动同步", disabled: true,
      };
    }
    if (SYNC.status === "error") {
      return {
        cls: "local-pill sync-pill is-error", iconName: "info", text: "同步失败，点此重试",
        title: "同步失败，学习记录仍保存在本机。点击重试。", disabled: false,
      };
    }
    if (SYNC.status === "syncing") {
      return {
        cls: "local-pill sync-pill is-syncing", iconName: "clock", text: "正在同步…",
        title: "正在同步进度到电脑", disabled: false,
      };
    }
    return {
      cls: "local-pill sync-pill is-ok", iconName: "check", text: "已同步",
      title: "手机和电脑共用同一份进度。点击立即刷新。", disabled: false,
    };
  }

  function syncPillHTML() {
    const info = syncPillInfo();
    return '<button type="button" class="' + info.cls + '" data-action="sync-now" aria-label="' +
      esc(info.title) + '" title="' + esc(info.title) + '"' + (info.disabled ? " disabled" : "") + ">" +
      icon(info.iconName) + " <span>" + esc(info.text) + "</span></button>";
  }

  function updateSyncIndicator() {
    const current = app.querySelector(".sync-pill");
    if (current) current.outerHTML = syncPillHTML();
  }

  async function fetchSyncSnapshot() {
    const response = await window.fetch("/api/sync", {
      method: "GET",
      cache: "no-store",
      headers: { "Accept": "application/json" },
    });
    if (!response.ok) throw new Error("HTTP " + response.status);
    const data = await response.json();
    if (!data || typeof data.revision !== "number" || !("state" in data)) {
      throw new Error("同步服务返回格式不对");
    }
    return data;
  }

  function scheduleSyncPush(delay) {
    if (!SYNC.available) return;
    window.clearTimeout(SYNC.pushTimer);
    SYNC.pushTimer = window.setTimeout(function () {
      SYNC.pushTimer = null;
      if (!SYNC.busy) pushSyncNow();
    }, delay == null ? 280 : delay);
  }

  async function pushSyncNow() {
    if (!SYNC.available || SYNC.busy) return;
    window.clearTimeout(SYNC.pushTimer);
    SYNC.pushTimer = null;
    SYNC.busy = true;
    SYNC.status = "syncing";
    updateSyncIndicator();
    const sentUpdatedAt = state.updatedAt;
    let succeeded = false;
    try {
      const response = await window.fetch("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ state: state }),
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const result = await response.json();
      if (!result || typeof result.revision !== "number") throw new Error("同步服务返回格式不对");
      syncMeta.lastRevision = result.revision;
      succeeded = true;
      if (state.updatedAt === sentUpdatedAt) syncMeta.dirty = false;
      persistSyncMeta();
      SYNC.status = syncMeta.dirty ? "syncing" : "synced";
    } catch (err) {
      SYNC.status = "error";
      if (window.console) console.warn("同步到电脑失败。", err);
    } finally {
      SYNC.busy = false;
      updateSyncIndicator();
      if (succeeded && syncMeta.dirty) scheduleSyncPush(80);
    }
  }

  function adoptRemote(snapshot) {
    if (!snapshot || !isStateShape(snapshot.state)) return false;
    state = snapshot.state;
    if (!("exam" in state)) state.exam = null;
    if (!Array.isArray(state.examHistory)) state.examHistory = [];
    if (!state.confusions || typeof state.confusions !== "object") state.confusions = { customGroups: [], notes: {} };
    if (!Array.isArray(state.confusions.customGroups)) state.confusions.customGroups = [];
    if (!state.confusions.notes || typeof state.confusions.notes !== "object") state.confusions.notes = {};
    if (!state.updatedAt) state.updatedAt = state.createdAt || new Date().toISOString();
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      storageFailed = false;
    } catch (err) {
      storageFailed = true;
    }
    syncMeta.lastRevision = snapshot.revision;
    syncMeta.dirty = false;
    persistSyncMeta();
    SYNC.status = "synced";
    ui.selected.clear();
    ui.modal = null;
    render();
    updateSyncIndicator();
    return true;
  }

  async function initSync() {
    if (!CAN_SYNC) return;
    SYNC.status = "connecting";
    updateSyncIndicator();
    let snapshot;
    try {
      snapshot = await fetchSyncSnapshot();
    } catch (err) {
      SYNC.available = false;
      SYNC.status = "local";
      updateSyncIndicator();
      return;
    }
    SYNC.available = true;
    const remote = snapshot.state;
    let adopt = false;
    let pushLocal = false;

    if (!remote) {
      if (stateHasActivity(state)) {
        syncMeta.dirty = true;
        persistSyncMeta();
        pushLocal = true;
      } else {
        syncMeta.lastRevision = snapshot.revision;
        syncMeta.dirty = false;
        persistSyncMeta();
      }
    } else if (!isStateShape(remote)) {
      SYNC.status = "error";
      updateSyncIndicator();
      return;
    } else if (syncMeta.lastRevision > 0) {
      if (snapshot.revision > syncMeta.lastRevision) {
        if (syncMeta.dirty) {
          if (stateTimestamp(remote) > stateTimestamp(state)) adopt = true;
          else pushLocal = true;
        } else {
          adopt = true;
        }
      } else if (snapshot.revision === syncMeta.lastRevision) {
        if (syncMeta.dirty) pushLocal = true;
      } else if (stateHasActivity(state)) {
        pushLocal = true;
      } else {
        adopt = true;
      }
    } else if (!stateHasActivity(state)) {
      adopt = true;
    } else if (stateTimestamp(state) > stateTimestamp(remote)) {
      pushLocal = true;
    } else {
      adopt = true;
    }

    if (adopt) {
      adoptRemote(snapshot);
      return;
    }
    if (pushLocal) {
      syncMeta.dirty = true;
      persistSyncMeta();
      updateSyncIndicator();
      await pushSyncNow();
    } else {
      SYNC.status = "synced";
      persistSyncMeta();
    }
    updateSyncIndicator();
    if (!ui.modal) render();
  }

  async function pullSync(manual) {
    if (!SYNC.available || SYNC.busy) return;
    if (syncMeta.dirty) {
      if (manual) {
        await pushSyncNow();
        if (SYNC.status === "synced") showToast("已同步到电脑");
        else if (SYNC.status === "error") showToast("同步失败，请确认「手机同网访问」窗口还开着");
      }
      return;
    }
    SYNC.busy = true;
    try {
      const snapshot = await fetchSyncSnapshot();
      if (isStateShape(snapshot.state) && snapshot.revision > syncMeta.lastRevision) {
        SYNC.busy = false;
        adoptRemote(snapshot);
        if (manual) showToast("已同步到最新进度");
        return;
      }
      if (!snapshot.state && stateHasActivity(state)) {
        SYNC.busy = false;
        syncMeta.dirty = true;
        persistSyncMeta();
        await pushSyncNow();
        return;
      }
      syncMeta.lastRevision = snapshot.revision;
      persistSyncMeta();
      SYNC.status = "synced";
      if (manual) showToast("已经是最新进度");
    } catch (err) {
      SYNC.status = "error";
      if (manual) showToast("同步失败，请确认「手机同网访问」窗口还开着");
    } finally {
      SYNC.busy = false;
      updateSyncIndicator();
    }
  }

  function syncTick() {
    if (!SYNC.available || SYNC.busy || document.hidden) return;
    if (syncMeta.dirty) {
      if (SYNC.status === "error") pushSyncNow();
      return;
    }
    if (parseRoute() !== "home" || ui.modal) return;
    pullSync(false);
  }

  function handleSyncNow() {
    if (!SYNC.available || SYNC.busy) return;
    pullSync(true);
  }

  function todayStr() {
    return Core.dateStr(new Date());
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
    });
  }

  const ICONS = {
    arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
    arrowUpRight: '<path d="M7 17 17 7M7 7h10v10"/>',
    check: '<path d="m5 12.5 4.2 4.2L19 6.6"/>',
    x: '<path d="m6 6 12 12M18 6 6 18"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
    book: '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15.5H6.5A2.5 2.5 0 0 0 4 21z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/>',
    flame: '<path d="M12 3c1 3.7-3.8 5.2-3.8 9.1a3.8 3.8 0 0 0 7.6 0c0-1.6-.7-3.1-1.6-4.2-.2 2-1.4 2.8-2.2 2.8C11.4 8.8 13.3 5.8 12 3Z"/><path d="M6.5 15.3a6.1 6.1 0 0 0 11 0"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.1"/>',
    listChecks: '<path d="M9 6h11M9 12h11M9 18h11"/><path d="m3.2 6 1.1 1.1L6.4 5M3.2 12l1.1 1.1L6.4 11M3.2 18l1.1 1.1L6.4 17"/>',
    clipboard: '<rect x="5" y="5" width="14" height="16" rx="2.5"/><path d="M9 5V3h6v2M9 11h6M9 15h4"/>',
    compare: '<rect x="3" y="5" width="7" height="14" rx="1.8"/><rect x="14" y="5" width="7" height="14" rx="1.8"/><path d="M10 9h4M10 15h4"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
    chevronLeft: '<path d="m14 6-6 6 6 6"/>',
    chevronRight: '<path d="m10 6 6 6-6 6"/>',
  };

  function icon(name, extraClass) {
    return '<svg class="icon ' + (extraClass || "") + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (ICONS[name] || "") + "</svg>";
  }

  function brandHTML(attrs) {
    return '<a class="brand" href="#/home" ' + (attrs || "") + ' aria-label="知新，回到今日复习">' +
      '<span class="brand-mark" aria-hidden="true">知</span>' +
      '<span class="brand-word"><strong>知新</strong><small>期末刷题</small></span>' +
      "</a>";
  }

  function showToast(message) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = message;
    el.classList.add("is-visible");
    window.clearTimeout(showToast._timer);
    showToast._timer = window.setTimeout(function () { el.classList.remove("is-visible"); }, 2800);
  }

  function weekdayLabel(d) {
    return "周" + "日一二三四五六"[d.getDay()];
  }

  function dateLabel(d) {
    return (d.getMonth() + 1) + "月" + d.getDate() + "日 · " + weekdayLabel(d);
  }

  function greeting(d) {
    const h = d.getHours();
    if (h < 6) return "夜深了，也别忘了休息。";
    if (h < 11) return "上午好，今天也轻松一点。";
    if (h < 14) return "中午好，今天也轻松一点。";
    if (h < 18) return "下午好，今天也轻松一点。";
    return "晚上好，今天也轻松一点。";
  }

  /* ----------------------------------------------------------------------
   * Routing
   * -------------------------------------------------------------------- */

  function parseRoute() {
    const hash = window.location.hash.replace(/^#\/?/, "");
    if (hash === "practice" || hash === "complete" || hash === "mistakes" || hash === "confusions" || hash === "exam") return hash;
    return "home";
  }

  function navigate(route) {
    ui.modal = null;
    ui.selected.clear();
    ui.confusionQuery = "";
    ui.confusionSelected.clear();
    const target = "#/" + route;
    if (window.location.hash === target) {
      render();
    } else {
      window.location.hash = target;
    }
  }

  function setHashSilently(route) {
    try {
      window.history.replaceState(null, "", "#/" + route);
    } catch (err) {
      window.location.hash = "#/" + route;
    }
  }

  /* ----------------------------------------------------------------------
   * Home
   * -------------------------------------------------------------------- */

  function ctaLabel(stats, today) {
    const a = state.active;
    if (stats.cta === "resume") {
      if (a.kind === "chapter") return "继续" + CHAPTERS.get(a.chapter).numberLabel + "练习";
      if (a.kind === "mistakes") return "继续易错题重练";
      return a.date === today ? "继续今天的复习" : "继续上次的复习";
    }
    return {
      complete: "查看本次完成情况",
      start: "开始今天的复习",
      continue: "继续今天的复习",
      extra: "再练一组",
      empty: "今天没有可练的题了",
    }[stats.cta];
  }

  function ctaHint(stats, today) {
    const a = state.active;
    if (stats.cta === "resume") {
      return "上次停在 " + a.primaryDone + " / " + a.queue.length + " 题，进度已自动保存。";
    }
    if (stats.cta === "complete") return "这一组已经完成，打开看看这次的复习情况。";
    if (stats.cta === "empty") return "明天有到期题时会再提醒你。";
    if (stats.cta === "extra") return "今日轻量目标已完成，想多练就再开一组，约 " + stats.estimatedMinutes + " 分钟。";
    if (stats.estimatedMinutes > 0) {
      return "约 " + stats.estimatedMinutes + " 分钟 · 今日目标 " + stats.target + " 题 · 随时可以停。";
    }
    return "轻轻松松，做几题就好。";
  }

  function heroLead(stats) {
    if (stats.dueWeak > 0) {
      return "今天有 <strong>" + stats.dueWeak + "</strong> 道题该复习了，另有 <strong>" + stats.unseen + "</strong> 道没做过。想换口味就点「学新题」。";
    }
    if (stats.dueFamiliar > 0) {
      return "该复习的都是已经很熟的题（<strong>" + stats.dueFamiliar + "</strong> 道），不会挤占名额。想巩固就练新题，想抽查就进章节。";
    }
    if (stats.unseen > 0) {
      return "今天没有到期的复习题。来认识几道新题，给之后的复习打个底。";
    }
    return "今天没有待练的题了。明天到期复习时，这里会再提醒你。";
  }

  function progressStatus(stats) {
    if (stats.primary === 0) return "还没开始，今天的目标是 " + stats.target + " 题。";
    if (!stats.goalReached) return "已完成 " + stats.primary + " / " + stats.target + " 题，还差 " + (stats.target - stats.primary) + " 题。";
    if (stats.primary === stats.target) return "今日目标已达成，刚刚好。";
    return "今日目标已达成，今天还多练了 " + (stats.primary - stats.target) + " 题。";
  }

  /** 首页「今日进度」里的每日题量调节：− / +，步进 5，范围 5–60。 */
  function renderTargetStepper(stats) {
    const min = Core.DAILY_TARGET_MIN;
    const max = Core.DAILY_TARGET_MAX;
    const canDec = stats.target > min;
    const canInc = stats.target < max;
    return (
      '<div class="target-row">' +
        '<span class="target-label">每日目标</span>' +
        '<div class="target-stepper" role="group" aria-label="调节每日题量">' +
          '<button type="button" class="target-btn" data-action="target-dec" aria-label="减少 5 题"' + (canDec ? "" : " disabled") + ">−</button>" +
          '<span class="target-value"><strong>' + stats.target + "</strong><em>题</em></span>" +
          '<button type="button" class="target-btn" data-action="target-inc" aria-label="增加 5 题"' + (canInc ? "" : " disabled") + ">+</button>" +
        "</div>" +
        '<span class="target-hint">约 ' + Math.max(1, Math.round((stats.target * Core.SECONDS_PER_QUESTION) / 60)) + " 分钟</span>" +
      "</div>"
    );
  }

  function handleTargetChange(delta) {
    const current = Core.dailyTarget(state);
    const next = Core.setDailyTarget(state, current + delta);
    saveState();
    render();
    if (next !== current) {
      const running = state.active && !state.active.finished;
      showToast(running
        ? "每日目标改为 " + next + " 题，正在进行的这一组不变"
        : "每日目标改为 " + next + " 题");
    }
  }

  function renderChapterCard(c, stats) {
    const pct = c.questionCount ? Math.round((stats.seen / c.questionCount) * 100) : 0;
    return (
      '<button type="button" class="chapter-card" data-action="open-chapter" data-chapter="' + c.id + '" style="--delay:' + (c.id * 18) + 'ms">' +
        '<span class="chapter-ghost" aria-hidden="true">' + String(c.id).padStart(2, "0") + "</span>" +
        '<span class="chapter-top">' +
          '<span class="chapter-label">' + esc(c.numberLabel) + "</span>" +
          '<span class="chapter-arrow" aria-hidden="true">' + icon("arrowUpRight") + "</span>" +
        "</span>" +
        '<span class="chapter-title">' + esc(c.title) + "</span>" +
        '<span class="chapter-meta">' +
          '<span class="chapter-total">' + c.questionCount + " 题</span>" +
          '<span class="chapter-types">单选 ' + c.counts.single + " · 多选 " + c.counts.multiple + " · 判断 " + c.counts.judge + "</span>" +
        "</span>" +
        '<span class="chapter-progress"><span style="width:' + pct + '%"></span></span>' +
        '<span class="chapter-seen">' + (stats.seen ? "已练过 " + stats.seen + " 题" : "还没练过") + "</span>" +
      "</button>"
    );
  }

  function renderHome(today) {
    const now = new Date();
    const stats = Core.homeStats(state, BANK, today);
    const a = state.active;
    const label = ctaLabel(stats, today);
    const hint = ctaHint(stats, today);
    const disabled = stats.cta === "empty" ? " disabled" : "";
    const chaptersHTML = BANK.chapters.map(function (c) {
      return renderChapterCard(c, Core.chapterStats(state, c.id, QUESTIONS));
    }).join("");
    const mistakeEntries = Core.mistakeEntries(state, BANK);
    const mistakeOpen = mistakeEntries.filter(function (entry) { return entry.progress.needsReview; }).length;
    const lastExam = state.examHistory && state.examHistory[0];
    const lastExamLabel = lastExam
      ? "最近 " + lastExam.score + " / " + lastExam.total + " 题"
      : "随机组卷 · 限时作答";
    const examRunning = state.exam && !state.exam.submitted;
    const customConfusionCount = state.confusions.customGroups.length;
    const resumeEnd = a && !a.finished
      ? '<button type="button" class="text-button resume-end" data-action="end-active">不继续了，结束这一组</button>'
      : "";
    const saveNote = storageFailed
      ? '<p class="storage-warning">' + icon("info") + " 浏览器没有允许保存本地进度，这次答题可能无法在关闭后保留。</p>"
      : "";

    return (
      '<div class="page page-home">' +
        '<header class="topbar">' +
          brandHTML() +
          '<div class="topbar-right">' +
            syncPillHTML() +
            '<button type="button" class="quiet-button" data-action="open-help">怎么复习</button>' +
          "</div>" +
        "</header>" +

        '<main class="home-main">' +
          (examRunning
            ? '<a class="exam-running-banner" href="#/exam">' + icon("clock") +
              "<span>模拟考试进行中，剩余 <strong class=\"exam-banner-time\">" + formatClock(Core.examRemainingMs(state.exam, Date.now())) + "</strong></span>" +
              "<span class=\"exam-banner-link\">继续作答 " + icon("arrow") + "</span></a>"
            : "") +
          '<section class="hero" aria-labelledby="hero-title">' +
            '<div class="hero-copy">' +
              '<p class="eyebrow"><span class="eyebrow-line"></span>' + esc(greeting(now)) + "</p>" +
              '<h1 id="hero-title">今天，先把该复习的<em>记住</em>。</h1>' +
              '<p class="hero-lead">' + heroLead(stats) + "</p>" +
              '<div class="hero-actions">' +
                '<button type="button" class="btn btn-primary btn-hero" data-action="primary-cta"' + disabled + ">" +
                  "<span>" + esc(label) + "</span>" + '<span class="btn-orb">' + icon("arrow") + "</span>" +
                "</button>" +
                (stats.unseen > 0
                  ? '<button type="button" class="btn btn-secondary btn-hero-secondary" data-action="start-fresh">' +
                    "学新题 · 随机一组没做过的" + "</button>"
                  : "") +
                '<p class="hero-hint">' + esc(hint) + "</p>" +
                resumeEnd +
              "</div>" +
            "</div>" +

            '<aside class="today-card" aria-label="今日复习进度">' +
              '<div class="today-head">' +
                '<span class="today-label">今日进度</span>' +
                '<span class="today-date">' + esc(dateLabel(now)) + "</span>" +
              "</div>" +
              '<div class="today-main">' +
                  '<div class="ring" style="--angle:' + (stats.progressPercent * 3.6) + 'deg" role="img" aria-label="今日已完成 ' + stats.primary + ' 题，目标 ' + stats.target + ' 题">' +
                  '<div class="ring-inner">' +
                    '<span class="ring-number">' + stats.primary + "</span>" +
                    '<span class="ring-unit">/ ' + stats.target + " 题</span>" +
                  "</div>" +
                "</div>" +
                '<div class="today-copy">' +
                  '<span class="today-small">今日已完成</span>' +
                  '<p>' + esc(progressStatus(stats)) + "</p>" +
                "</div>" +
              "</div>" +
              '<dl class="today-stats">' +
                '<div><dt>待复习</dt><dd><strong>' + stats.dueWeak + '</strong><span>题</span></dd></div>' +
                '<div><dt>预计用时</dt><dd><strong>' + (stats.estimatedMinutes || "—") + '</strong><span>' + (stats.estimatedMinutes ? "分钟" : "") + "</span></dd></div>" +
                '<div><dt>本周练习</dt><dd><strong>' + stats.weekDays + '</strong><span>天</span></dd></div>' +
              "</dl>" +
              renderTargetStepper(stats) +
            "</aside>" +
          "</section>" +

          '<section class="rhythm-strip" aria-label="复习节奏">' +
            '<div class="rhythm-item"><span class="rhythm-num">01</span><div><strong>到期的先来</strong><p>错题和标了「再复习」的题，会优先排到前面。</p></div></div>' +
            '<div class="rhythm-divider" aria-hidden="true"></div>' +
            '<div class="rhythm-item"><span class="rhythm-num">02</span><div><strong>少量新题</strong><p>复习完还有余量，再补几道没见过的题。</p></div></div>' +
            '<div class="rhythm-divider" aria-hidden="true"></div>' +
            '<div class="rhythm-item"><span class="rhythm-num">03</span><div><strong>当轮再练</strong><p>答错、不会或标「再复习」的题，本轮后段再出现。</p></div></div>' +
          "</section>" +

          '<section class="tool-section" aria-label="专项练习工具">' +
            '<a class="tool-card tool-mistakes" href="#/mistakes">' +
              '<span class="tool-icon">' + icon("listChecks") + "</span>" +
              '<span class="tool-body">' +
                '<span class="section-kicker">易错题辨析</span>' +
                "<strong>把错过的，分清楚</strong>" +
                '<span class="tool-desc">把错过的题、当时选错的选项和正确答案放在一起看。</span>' +
              "</span>" +
              '<span class="tool-side">' +
                '<span class="tool-count">' + mistakeEntries.length + " 道易错题</span>" +
                '<span class="tool-sub">' + (mistakeEntries.length ? mistakeOpen + " 道待巩固" : "答错、不会会自动收入") + "</span>" +
                '<span class="tool-arrow">' + icon("arrow") + "</span>" +
              "</span>" +
            "</a>" +
            '<a class="tool-card tool-confusions" href="#/confusions">' +
              '<span class="tool-icon">' + icon("compare") + "</span>" +
              '<span class="tool-body">' +
                '<span class="section-kicker">易混题辨析</span>' +
                "<strong>长得像的，放在一起看</strong>" +
                '<span class="tool-desc">答题时也会出现入口；系统已挑出易混组，也能搜题添加自己的。</span>' +
              "</span>" +
              '<span class="tool-side">' +
                '<span class="tool-count">' + (CONFUSION_SEEDS.length + customConfusionCount) + " 组辨析</span>" +
                '<span class="tool-sub">' + customConfusionCount + " 组我的</span>" +
                '<span class="tool-arrow">' + icon("arrow") + "</span>" +
              "</span>" +
            "</a>" +
            '<a class="tool-card tool-exam" href="#/exam">' +
              '<span class="tool-icon">' + icon("clipboard") + "</span>" +
              '<span class="tool-body">' +
                '<span class="section-kicker">模拟考试</span>' +
                "<strong>来一套模拟卷</strong>" +
                '<span class="tool-desc">随机组卷、限时作答，交卷后再看分数和逐题对照。</span>' +
              "</span>" +
              '<span class="tool-side">' +
                '<span class="tool-count">' + (state.exam && !state.exam.submitted ? "考试进行中" : (lastExam ? "查看模考" : "还没有记录")) + "</span>" +
                '<span class="tool-sub">' + esc(lastExamLabel) + "</span>" +
                '<span class="tool-arrow">' + icon("arrow") + "</span>" +
              "</span>" +
            "</a>" +
          "</section>" +

          '<section class="chapters" id="chapters" aria-labelledby="chapters-title">' +
            '<div class="section-head">' +
              "<div>" +
                '<p class="section-kicker">按章节练习</p>' +
                '<h2 id="chapters-title">想专攻哪一章？</h2>' +
              "</div>" +
              '<p class="section-note">共 17 章 · ' + BANK.meta.totalQuestions + " 题<br>整章练习同样会保存进度和复习时间。</p>" +
            "</div>" +
            '<div class="chapter-grid">' + chaptersHTML + "</div>" +
          "</section>" +
        "</main>" +

        '<footer class="footer">' +
          '<p>题库来自你提供的 17 章 Word 文档。题目解析与“教材依据”对照《习近平新时代中国特色社会主义思想概论》教材逐题整理，标注了章节与页码，可以翻书核对。</p>' +
          '<p class="footer-soft">知新 · 期末刷题 · ' +
            (SYNC.available ? "已连接同网同步，进度保存在这台电脑上，不经过互联网" : "所有记录只保存在当前浏览器") +
          "</p>" +
        "</footer>" +
        saveNote +
      "</div>"
    );
  }

  /* ----------------------------------------------------------------------
   * Practice
   * -------------------------------------------------------------------- */

  function qtypeHint(q) {
    if (q.type === "multiple") return "";
    if (q.type === "judge") return "请判断这句话是否正确。";
    return "请选出最符合题意的一项。";
  }

  function typeBannerHTML(q) {
    if (q.type !== "multiple") return "";
    return (
      '<p class="qtype-banner" role="note">' +
        '<span class="qtype-banner-mark" aria-hidden="true">☑☑</span>' +
        "<span><b>多选题</b>：可以选多个，全部选对才计分</span>" +
      "</p>"
    );
  }

  function optionsClass(q) {
    return "options" +
      (q.type === "judge" ? " options-judge" : "") +
      (q.type === "multiple" ? " is-multiple" : " is-single");
  }

  function correctAnswerHTML(q) {
    if (q.type === "judge") {
      return '<span class="answer-chip"><b>' + (q.answer[0] === "A" ? "✓" : "×") + "</b>" +
        (q.answer[0] === "A" ? "正确" : "错误") + "</span>";
    }
    return q.answer.map(function (key) {
      const opt = q.options.find(function (o) { return o.key === key; });
      return '<span class="answer-chip"><b>' + esc(key) + "</b>" + esc(opt ? opt.text : "") + "</span>";
    }).join("");
  }

  function renderOption(q, opt, selected, cur) {
    const picked = selected.indexOf(opt.key) !== -1;
    const isCorrect = q.answer.indexOf(opt.key) !== -1;
    const feedback = cur.stage === "feedback";
    let cls = "option";
    if (feedback) {
      if (isCorrect) cls += " is-correct";
      else if (picked) cls += " is-wrong";
      if (picked) cls += " is-picked";
    } else if (picked) {
      cls += " is-selected";
    }
    let status = "";
    if (feedback && (picked || isCorrect)) {
      const good = isCorrect;
      status = '<span class="option-status">' + icon(good ? "check" : "x") + "</span>";
    }
    const role = q.type === "multiple" ? "checkbox" : "radio";
    return (
      '<button type="button" class="' + cls + '" role="' + role + '" aria-checked="' + (picked ? "true" : "false") + '"' +
        ' data-action="select-option" data-key="' + esc(opt.key) + '"' + (feedback ? " disabled" : "") + ">" +
        '<span class="option-key" aria-hidden="true">' + esc(opt.key) + "</span>" +
        '<span class="option-text">' + esc(opt.text) + "</span>" +
        status +
      "</button>"
    );
  }

  function renderFeedback(q, cur, readonly) {
    const dontKnow = !!cur.dontKnow;
    const title = cur.correct ? "回答正确" : (dontKnow ? "不会也没关系" : "回答错误");
    const sub = cur.correct
      ? (cur.isRetry ? "这一遍答对了，记忆又稳了一点。" : "选对了，再确认一下是不是真的会了。")
      : (dontKnow ? "已帮你标记为「再复习」，先看一眼正确答案。" : "没关系，已经替你标记为「再复习」。");
    const explanation = q.explanation
      ? esc(q.explanation)
      : '<span class="muted">原题库未提供解析，先把正确答案记牢。</span>';
    const basisHTML = q.basis && q.basis.quote
      ? '<div class="explanation-basis"><span class="answer-label">教材依据</span>' +
        '<div class="basis-body"><p class="basis-quote">「' + esc(q.basis.quote) + "」</p>" +
        (q.basis.location ? '<cite class="basis-cite">' + esc(q.basis.location) + "</cite>" : "") +
        "</div></div>"
      : "";
    const actions = readonly
      ? ""
      : cur.correct
      ? '<button type="button" class="btn btn-primary" data-action="mark-mastered">会了' + icon("arrow") + "</button>" +
        '<button type="button" class="btn btn-secondary" data-action="mark-again">再复习</button>'
      : '<button type="button" class="btn btn-primary" data-action="continue-wrong">继续练习' + icon("arrow") + "</button>";
    const foot = readonly
      ? "这是回看，已答过的题目不会再记一次成绩。"
      : cur.correct
      ? "选「会了」会拉长下次复习间隔；选「再复习」，本轮后段还会再见到它。"
      : "这一轮后段会再出现一次，明天也会按计划再复习。";
    const tone = cur.correct ? "is-correct" : (dontKnow ? "is-unknown" : "is-wrong");
    const markIcon = cur.correct ? "check" : (dontKnow ? "info" : "x");

    return (
      '<section class="feedback ' + tone + '" aria-live="polite">' +
        '<div class="feedback-head">' +
          '<span class="feedback-mark">' + icon(markIcon) + "</span>" +
          '<div><h2>' + title + "</h2><p>" + esc(sub) + "</p></div>" +
        "</div>" +
        '<div class="answer-box">' +
          '<span class="answer-label">正确答案</span>' +
          '<div class="answer-values">' + correctAnswerHTML(q) + "</div>" +
        "</div>" +
        '<div class="explanation"><span class="answer-label">解析</span><p>' + explanation + "</p></div>" +
        basisHTML +
        renderFeedbackConfusion(q) +
        (actions ? '<div class="feedback-actions">' + actions + "</div>" : "") +
        '<p class="feedback-foot">' + esc(foot) + "</p>" +
      "</section>"
    );
  }

  /**
   * 易混辨析入口：答对、答错、点「不会」都显示。
   * 已在易混组里的题直接给对比入口；还没收录的题给「搜题加入」入口。
   */
  function renderFeedbackConfusion(q) {
    const groups = confusionGroupsForQuestion(q.id);
    const head = '<div class="fc-head">' +
      '<span class="fc-mark">' + icon("compare") + "</span>" +
      '<div class="fc-copy">';

    if (!groups.length) {
      return '<div class="feedback-confusion is-empty">' +
        head + "<strong>这题还没有易混对比</strong>" +
        "<p>把它和你觉得相似的题放进一组，下次就不会混。</p></div></div>" +
        '<button type="button" class="btn btn-secondary btn-fc" data-action="feedback-confusion-add" data-qid="' +
          esc(q.id) + '">搜题加入我的辨析</button>' +
      "</div>";
    }

    const rows = groups.slice(0, 2).map(function (group) {
      const others = otherQuestionsInGroup(group, q.id);
      const names = others.length
        ? others.slice(0, 3).map(function (item) {
            const text = item.stem.replace(/\s+/g, " ").trim();
            return "「" + (text.length > 34 ? text.slice(0, 34) + "…" : text) + "」";
          }).join("")
        : "";
      return '<li class="fc-group"><span class="fc-group-title">' + esc(group.title) + "</span>" +
        (names
          ? '<span class="fc-group-others">和 ' + others.length + " 题对比：" + esc(names) + "</span>"
          : '<span class="fc-group-others">这一组只有这道题。</span>') +
        "</li>";
    }).join("");
    const more = groups.length > 2
      ? '<li class="fc-group fc-more">另有 ' + (groups.length - 2) + " 组相关对比</li>"
      : "";

    return '<div class="feedback-confusion is-linked">' +
      head + "<strong>这道题有易混对比</strong>" +
      "<p>把它和相似的题放在一起看，分清各自问的是什么。</p></div></div>" +
      '<ul class="fc-group-list">' + rows + more + "</ul>" +
      '<button type="button" class="btn btn-secondary btn-fc" data-action="feedback-confusion-open" data-qid="' +
        esc(q.id) + '">展开对比与备注' + icon("arrow") + "</button>" +
    "</div>";
  }

  function renderPractice(today) {
    const a = state.active;
    if (!a) return "";
    const reviewing = ui.reviewPos !== null && ui.history[ui.reviewPos] ? ui.history[ui.reviewPos] : null;
    const cur = reviewing || a.current;
    if (!cur) return "";
    const q = QMAP.get(cur.qid);
    if (!q) return "";
    const selected = (cur.stage === "feedback" ? cur.submitted : Array.from(ui.selected)).filter(function (key) {
      return q.options.some(function (o) { return o.key === key; });
    });
    const pct = Math.round((a.primaryDone / Math.max(1, a.queue.length)) * 100);
    const isRetry = cur.isRetry;
    let sessionKind = "今日复习";
    if (a.kind === "chapter") sessionKind = CHAPTERS.get(a.chapter).numberLabel + " · 章节练习";
    else if (a.kind === "mistakes") sessionKind = "易错题重练 · 最多 15 题";
    else if (a.kind === "fresh") sessionKind = "新题 · 随机一组";
    const counter = reviewing
      ? "回看 " + (ui.reviewPos + 1) + " / " + ui.history.length
      : (isRetry ? "巩固回顾" : "第 " + a.cursor + " / " + a.queue.length + " 题");
    const optionsHTML = q.options.map(function (opt) { return renderOption(q, opt, selected, cur); }).join("");
    const submitDisabled = selected.length === 0 ? " disabled" : "";
    const keyHint = q.type === "judge"
      ? "键盘：1 正确 · 2 错误 · Enter 提交"
      : (q.type === "multiple"
        ? "键盘：A–D 或 1–4 多选，再按一次取消 · Enter 提交"
        : "键盘：A–D 或 1–4 选择 · Enter 提交");
    const selectedNote = cur.stage === "answer"
      ? '<div class="submit-row">' +
          '<button type="button" class="btn btn-primary btn-submit" data-action="submit-answer"' + submitDisabled + ">" +
            (q.type === "multiple" && selected.length ? "提交答案 · 已选 " + selected.length + " 项" : "提交答案") +
            icon("arrow") +
          "</button>" +
          '<button type="button" class="btn btn-secondary btn-unknown" data-action="dont-know" title="不会，直接看正确答案" aria-label="不会，直接看正确答案">不会</button>' +
          '<span class="key-hint">' + esc(keyHint) + "</span>" +
        "</div>"
      : renderFeedback(q, cur, !!reviewing);
    const day = Core.ensureDay(state, today);
    const target = Core.dailyTarget(state);
    const dayDone = Math.min(day.primary, target);

    return (
      '<div class="page page-practice">' +
        '<header class="topbar topbar-practice">' +
          brandHTML() +
          '<div class="practice-top-right">' +
            '<span class="daily-mini">今日已完成 <strong>' + dayDone + "</strong> / " + target + "</span>" +
            '<button type="button" class="exit-button" data-action="exit-practice" aria-label="保存并退出练习">' + icon("x") + "<span>先退出</span></button>" +
          "</div>" +
        "</header>" +

        '<main class="practice-main">' +
          '<section class="practice-progress" aria-label="本轮进度">' +
            '<div class="practice-topline">' +
              '<span class="practice-kind">' + esc(sessionKind) + "</span>" +
              '<span class="practice-count">' + esc(counter) + "</span>" +
            "</div>" +
            '<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="' + a.queue.length + '" aria-valuenow="' + a.primaryDone + '" aria-label="本轮已完成 ' + a.primaryDone + ' 题">' +
              '<span style="width:' + pct + '%"></span>' +
            "</div>" +
          "</section>" +

          '<article class="question-card" data-qtype="' + esc(q.type) + '" aria-labelledby="question-stem">' +
            '<div class="question-meta">' +
              typePillHTML(q, true) +
              '<span class="meta-text">' + esc(q.chapterTitle) + "</span>" +
              (q.difficulty ? '<span class="meta-dot">·</span><span class="meta-text">难度 ' + esc(q.difficulty) + "</span>" : "") +
              (isRetry ? '<span class="retry-badge">再练一次</span>' : "") +
            "</div>" +
            typeBannerHTML(q) +
            '<h1 class="question-stem" id="question-stem">' + esc(q.stem) + "</h1>" +
            (qtypeHint(q) ? '<p class="question-hint">' + esc(qtypeHint(q)) + "</p>" : "") +
            '<div class="' + optionsClass(q) + '" role="' + (q.type === "multiple" ? "group" : "radiogroup") + '" aria-label="答案选项">' +
              optionsHTML +
            "</div>" +
            (cur.stage === "answer" && q.type === "multiple" && selected.length === 1
              ? '<p class="multi-warn">只选了一项。多选题一般不止一个正确答案，确认没漏选？</p>'
              : "") +
            selectedNote +
          "</article>" +

          practiceNavHTML(reviewing) +

          '<p class="autosave-note">' + icon("check") + " " +
            (SYNC.available
              ? "进度会自动保存，并同步到你的手机和电脑。"
              : "进度会自动保存在这台设备上，关掉页面也不会丢。") +
          "</p>" +
        "</main>" +
      "</div>"
    );
  }

  /** 答题页底部的「上一题 / 下一题」条 */
  function practiceNavHTML(reviewing) {
    const canPrev = reviewing ? true : ui.history.length > 0;
    const atEnd = reviewing && ui.reviewPos >= ui.history.length - 1;
    return (
      '<nav class="practice-nav" aria-label="题目导航">' +
        '<button type="button" class="btn btn-secondary btn-nav" data-action="prev-question"' +
          (canPrev ? "" : " disabled") + ">上一题</button>" +
        (reviewing
          ? '<button type="button" class="btn btn-secondary btn-nav" data-action="next-question">' +
            (atEnd ? "回到当前题" : "下一题") + "</button>"
          : "") +
      "</nav>"
    );
  }

  /** 把刚答完的这道题记进回看栈 */
  function pushHistoryEntry() {
    const cur = state.active && state.active.current;
    if (!cur || cur.stage !== "feedback") return;
    ui.history.push({
      qid: cur.qid,
      submitted: (cur.submitted || []).slice(),
      correct: !!cur.correct,
      dontKnow: !!cur.dontKnow,
      isRetry: !!cur.isRetry,
      stage: "feedback",
    });
    ui.reviewPos = null;
  }

  function resetHistory() {
    ui.history = [];
    ui.reviewPos = null;
  }

  /* ----------------------------------------------------------------------
   * 易错题辨析
   * -------------------------------------------------------------------- */

  function two(n) {
    return String(n).padStart(2, "0");
  }

  function formatClock(ms) {
    const total = Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0 ? h + ":" + two(m) + ":" + two(s) : two(m) + ":" + two(s);
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return h + " 小时 " + m + " 分";
    if (m > 0) return m + " 分 " + s + " 秒";
    return s + " 秒";
  }

  function formatWhen(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return two(d.getMonth() + 1) + "-" + two(d.getDate()) + " " + two(d.getHours()) + ":" + two(d.getMinutes());
  }

  function typePillHTML(q) {
    const name = TYPE_NAMES[q.type] || q.typeLabel;
    const loud = arguments[1];
    return '<span class="type-pill type-' + q.type + '">' +
      esc(name + (loud && q.type === "multiple" ? " · 可多选" : "")) + "</span>";
  }

  function optionText(q, key) {
    const opt = q.options.find(function (o) { return o.key === key; });
    return opt ? opt.text : "";
  }

  function renderMistakeCard(entry) {
    const q = QMAP.get(entry.id);
    const p = entry.progress;
    const wrongMap = p.wrongPicks || {};
    const missedMap = p.missedPicks || {};
    const wrongKeys = Object.keys(wrongMap)
      .filter(function (key) { return (wrongMap[key] || 0) > 0 && q.answer.indexOf(key) === -1; })
      .sort(function (a, b) { return (wrongMap[b] || 0) - (wrongMap[a] || 0) || a.localeCompare(b); });
    const missedKeys = q.type === "multiple"
      ? q.answer.filter(function (key) { return (missedMap[key] || 0) > 0; })
        .sort(function (a, b) { return (missedMap[b] || 0) - (missedMap[a] || 0) || a.localeCompare(b); })
      : [];
    const dontKnowCount = p.dontKnowCount || 0;
    const againCount = p.againCount || 0;

    const yourRows = [];
    wrongKeys.forEach(function (key) {
      yourRows.push(
        '<li class="pick-row pick-wrong"><span class="pick-key">' + esc(key) + "</span>" +
          '<span class="pick-text">' + esc(optionText(q, key)) + "</span>" +
          "<em>选过 " + wrongMap[key] + " 次</em></li>"
      );
    });
    missedKeys.forEach(function (key) {
      yourRows.push(
        '<li class="pick-row pick-missed"><span class="pick-key">' + esc(key) + "</span>" +
          '<span class="pick-text">' + esc(optionText(q, key)) + "</span>" +
          "<em>漏选 " + missedMap[key] + " 次</em></li>"
      );
    });
    if (dontKnowCount > 0) {
      yourRows.push('<li class="pick-row pick-note-row"><span class="pick-note">当时直接点了「不会」</span><em>' + dontKnowCount + " 次</em></li>");
    }
    if (againCount > 0) {
      yourRows.push('<li class="pick-row pick-note-row"><span class="pick-note">答对后仍标了「再复习」</span><em>' + againCount + " 次</em></li>");
    }
    if (!yourRows.length) {
      yourRows.push('<li class="pick-row pick-note-row"><span class="pick-note">这题以前没答稳，重新对一遍正确答案。</span></li>');
    }

    const correctRows = q.answer.map(function (key) {
      return '<li class="pick-row pick-right-row"><span class="pick-key">' + esc(key) + "</span>" +
        '<span class="pick-text">' + esc(optionText(q, key)) + "</span></li>";
    }).join("");

    let tip = "";
    if (q.type === "multiple" && missedKeys.length && wrongKeys.length) {
      tip = "你选了 " + wrongKeys.join("、") + " 这些干扰项，同时漏了 " + missedKeys.join("、") +
        "。多选题要逐项判断，全部选对才得分。";
    } else if (q.type === "multiple" && missedKeys.length) {
      tip = "方向是对的，但漏了 " + missedKeys.join("、") +
        "。多选题少选也不得分，下次把正确项选全。";
    } else if (wrongKeys.length) {
      tip = "你当时选了 " + wrongKeys.join("、") + "，正确答案是 " + q.answer.join("、") +
        "。把这两个选项的文字放在一起读，找一找关键词的差别。";
    }
    if (dontKnowCount > 0) {
      tip += (tip ? " " : "") + "有 " + dontKnowCount +
        " 次直接点了「不会」：先记住正确答案里的关键词，下次先排除明显不对的选项。";
    }
    if (againCount > 0) {
      tip += (tip ? " " : "") + "有 " + againCount +
        " 次答对后仍标了「再复习」：说明印象还不稳，下次先自己回忆，再来看选项。";
    }
    if (!tip) tip = "重看题干和正确选项，确认自己不是只记住了位置。";

    return (
      '<article class="mistake-card">' +
        '<header class="mistake-card-head">' +
          '<div class="question-meta">' + typePillHTML(q) +
            '<span class="meta-text">' + esc(q.chapterTitle) + "</span></div>" +
          '<span class="mistake-status ' + (p.needsReview ? "is-open" : "is-done") + '">' +
            (p.needsReview ? "待巩固" : "已巩固") +
          "</span>" +
        "</header>" +
        '<h2 class="mistake-stem">' + esc(q.stem) + "</h2>" +
        '<div class="analysis-grid">' +
          '<section class="analysis-panel analysis-yours">' +
            '<span class="analysis-label">你的作答</span>' +
            '<ul class="pick-list">' + yourRows.join("") + "</ul>" +
          "</section>" +
          '<section class="analysis-panel analysis-right">' +
            '<span class="analysis-label">正确答案</span>' +
            '<ul class="pick-list">' + correctRows + "</ul>" +
          "</section>" +
        "</div>" +
        '<div class="analysis-tip"><span class="tip-mark" aria-hidden="true">辨</span>' +
          "<p><strong>辨析提示</strong>" + esc(tip) + "</p></div>" +
        '<div class="mistake-card-foot">' +
          "<span>累计失手 " + (p.lapses || 0) + " 次</span>" +
          "<span>连续答对 " + (p.streak || 0) + " 次</span>" +
          "<span>下次复习 " + (p.due ? esc(p.due) : "待安排") + "</span>" +
        "</div>" +
      "</article>"
    );
  }

  function renderMistakes() {
    const all = Core.mistakeEntries(state, BANK);
    const openCount = all.filter(function (entry) { return entry.progress.needsReview; }).length;
    const doneCount = all.length - openCount;
    const filter = ui.mistakeFilter;
    const filtered = all.filter(function (entry) {
      if (filter === "open") return entry.progress.needsReview;
      if (filter === "done") return !entry.progress.needsReview;
      return true;
    });
    const filters = [
      { key: "all", label: "全部", count: all.length },
      { key: "open", label: "待巩固", count: openCount },
      { key: "done", label: "已巩固", count: doneCount },
    ];
    const filterHTML = filters.map(function (f) {
      return '<button type="button" class="filter-chip ' + (filter === f.key ? "is-active" : "") +
        '" data-action="mistake-filter" data-filter="' + f.key + '" aria-pressed="' + (filter === f.key ? "true" : "false") +
        '">' + f.label + ' <span>' + f.count + "</span></button>";
    }).join("");
    const blocked = state.active && !state.active.finished;
    let toolbarAction = "";
    if (blocked) {
      toolbarAction = '<div class="toolbar-note"><span>当前有一组练习还没结束</span>' +
        '<button type="button" class="btn btn-primary" data-action="resume-current">继续当前练习' + icon("arrow") + "</button></div>";
    } else if (all.length) {
      toolbarAction = '<button type="button" class="btn btn-primary" data-action="start-mistakes">重练本轮易错题（最多 ' +
        Math.min(15, all.length) + " 题）" + icon("arrow") + "</button>";
    }
    const cards = filtered.map(renderMistakeCard).join("");
    let listHTML;
    if (cards) {
      listHTML = '<section class="mistake-list" aria-label="易错题列表">' + cards + "</section>";
    } else if (!all.length) {
      listHTML = '<div class="empty-state"><span class="empty-mark">' + icon("listChecks") + "</span>" +
        "<h2>还没有易错题</h2><p>答错、点「不会」或标记「再复习」的题，会自动收进这里。先去练一组吧。</p>" +
        '<a class="btn btn-primary" href="#/home">去开始今天的复习' + icon("arrow") + "</a></div>";
    } else {
      listHTML = '<div class="empty-state empty-small"><h2>这个筛选下没有题</h2><p>换一个筛选看看，或者回去继续练习。</p></div>';
    }

    return (
      '<div class="page page-mistakes">' +
        '<header class="topbar topbar-tool">' +
          brandHTML() +
          '<div class="topbar-right">' + syncPillHTML() +
            '<a class="quiet-button" href="#/home">回首页</a>' +
          "</div>" +
        "</header>" +
        '<main class="mistakes-main">' +
          '<section class="mistakes-hero">' +
            "<div>" +
              '<p class="eyebrow"><span class="eyebrow-line"></span>易错题辨析</p>' +
              '<h1 class="mistakes-title">把错过的，<em>分清楚</em>。</h1>' +
              '<p class="hero-lead">这里只收你答错、点过「不会」或标过「再复习」的题。原题库没有解析，所以不编解析——只把你当时的错选和正确答案并排放在一起，差别一眼就能看见。</p>' +
            "</div>" +
            '<div class="mistake-summary" aria-label="易错题统计">' +
              '<div><span>易错题</span><strong>' + all.length + "</strong></div>" +
              '<div><span>待巩固</span><strong>' + openCount + "</strong></div>" +
              '<div><span>已巩固</span><strong>' + doneCount + "</strong></div>" +
            "</div>" +
          "</section>" +
          '<section class="mistakes-toolbar">' +
            '<div class="filter-row" role="group" aria-label="筛选易错题">' + filterHTML + "</div>" +
            toolbarAction +
          "</section>" +
          listHTML +
        "</main>" +
      "</div>"
    );
  }

  /* ----------------------------------------------------------------------
   * 易混题辨析（系统预置 + 我的搜题添加 + 备注）
   * -------------------------------------------------------------------- */

  function allConfusionGroups() {
    const seeds = CONFUSION_SEEDS.map(function (group) {
      return Object.assign({}, group, { isCustom: false });
    });
    const custom = (state.confusions.customGroups || []).map(function (group) {
      return Object.assign({}, group, { isCustom: true, label: "我的辨析" });
    });
    return seeds.concat(custom);
  }

  function confusionGroupsForQuestion(qid) {
    if (!qid) return [];
    return allConfusionGroups().filter(function (group) {
      return (group.questionIds || []).indexOf(qid) !== -1;
    });
  }

  function otherQuestionsInGroup(group, qid) {
    return (group.questionIds || []).filter(function (id) { return id !== qid; })
      .map(function (id) { return QMAP.get(id); })
      .filter(Boolean);
  }

  function searchBankQuestions(query) {
    const raw = String(query || "").trim().toLowerCase();
    if (!raw) return [];
    const terms = raw.split(/\s+/).filter(Boolean);
    const scored = [];
    BANK.questions.forEach(function (q, index) {
      const stem = q.stem.toLowerCase();
      const hay = [stem, q.options.map(function (o) { return o.key + " " + o.text; }).join(" "),
        q.chapterTitle, q.typeLabel, q.id].join(" ").toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (hay.indexOf(term) === -1) {
          score = -1;
          break;
        }
        score += stem.indexOf(term) !== -1 ? 3 : 1;
      }
      if (score >= 0) scored.push({ q: q, score: score, index: index });
    });
    scored.sort(function (a, b) { return b.score - a.score || a.index - b.index; });
    return scored.slice(0, 24).map(function (item) { return item.q; });
  }

  function confusionResultItemHTML(q) {
    const picked = ui.confusionSelected.has(q.id);
    const chapter = CHAPTERS.get(q.chapter);
    return (
      '<div class="confusion-search-item">' +
        '<div class="confusion-search-meta">' + typePillHTML(q) +
          '<span class="meta-text">' + esc(chapter ? chapter.numberLabel : q.chapterTitle) + "</span>" +
        "</div>" +
        '<p class="confusion-search-stem">' + esc(q.stem) + "</p>" +
        '<button type="button" class="pick-add ' + (picked ? "is-selected" : "") +
          '" data-action="confusion-toggle-pick" data-qid="' + esc(q.id) + '">' +
          (picked ? "已选 · 点击取消" : "加入对比") +
        "</button>" +
      "</div>"
    );
  }

  function confusionSearchResultsHTML() {
    const query = String(ui.confusionQuery || "").trim();
    if (!query) {
      return '<p class="confusion-search-empty">输入题干、选项关键词或章节，例如“全过程人民民主”“根本保证”“生态文明”。</p>';
    }
    const results = searchBankQuestions(query);
    if (!results.length) {
      return '<p class="confusion-search-empty">没有搜到。换一个关键词试试，题干和选项文字都能搜。</p>';
    }
    return '<p class="confusion-search-count">' + (results.length >= 24 ? "显示前 24 道相关题" : "找到 " + results.length + " 道相关题") +
      "</p>" + results.map(confusionResultItemHTML).join("");
  }

  function renderConfusionQuestion(q) {
    const chapter = CHAPTERS.get(q.chapter);
    const opts = q.options.map(function (opt) {
      const right = q.answer.indexOf(opt.key) !== -1;
      return '<li class="conf-opt ' + (right ? "is-correct" : "") + '">' +
        '<span class="conf-opt-key">' + esc(opt.key) + "</span>" +
        '<span class="conf-opt-text">' + esc(opt.text) + "</span>" +
        (right ? '<em class="conf-correct-mark">正确</em>' : "") + "</li>";
    }).join("");
    return (
      '<article class="confusion-q">' +
        '<div class="confusion-q-head">' + typePillHTML(q) +
          '<span class="meta-text">' + esc(chapter ? chapter.numberLabel : q.chapterTitle) + "</span>" +
        "</div>" +
        '<h4 class="confusion-q-stem">' + esc(q.stem) + "</h4>" +
        '<ul class="conf-options">' + opts + "</ul>" +
      "</article>"
    );
  }

  function renderConfusionCard(group) {
    const questions = (group.questionIds || []).map(function (id) { return QMAP.get(id); }).filter(Boolean);
    if (!questions.length) return "";
    const isCustom = !!group.isCustom;
    const note = state.confusions.notes[group.id] || "";
    const deleteHTML = isCustom
      ? '<button type="button" class="text-button danger-text" data-action="confusion-delete" data-group="' + esc(group.id) + '">删除这一组</button>'
      : "";
    const hintHTML = group.note
      ? '<div class="analysis-tip confusion-hint"><span class="tip-mark" aria-hidden="true">辨</span>' +
        "<p><strong>辨析提示</strong>" + esc(group.note) + "</p></div>"
      : "";
    return (
      '<article class="confusion-card ' + (isCustom ? "is-custom" : "is-seed") + '" data-group-id="' + esc(group.id) + '">' +
        '<div class="confusion-card-head">' +
          '<div class="confusion-title-row">' +
            '<span class="confusion-badge ' + (isCustom ? "is-custom" : "is-seed") + '">' +
              (isCustom ? "我的辨析" : "系统识别") +
            "</span>" +
            '<span class="confusion-kind">' + esc(group.label || "") + "</span>" +
          "</div>" +
          deleteHTML +
        "</div>" +
        '<h3 class="confusion-group-title">' + esc(group.title) + "</h3>" +
        '<div class="confusion-questions">' + questions.map(renderConfusionQuestion).join("") + "</div>" +
        hintHTML +
        '<div class="confusion-note-area">' +
          '<div class="confusion-note-head">' +
            '<label for="conf-note-' + esc(group.id) + '">我的备注</label>' +
            "<span>自动保存</span>" +
          "</div>" +
          '<textarea id="conf-note-' + esc(group.id) + '" data-confusion-note="' + esc(group.id) +
            '" rows="2" placeholder="写下你的区分口诀、关键词，或它们各自问的是什么……">' +
            esc(note) +
          "</textarea>" +
        "</div>" +
      "</article>"
    );
  }

  function renderConfusions() {
    const seeds = CONFUSION_SEEDS;
    const custom = state.confusions.customGroups || [];
    const all = allConfusionGroups();
    const filter = ui.confusionFilter;
    const filtered = all.filter(function (group) {
      if (filter === "seed") return !group.isCustom;
      if (filter === "custom") return group.isCustom;
      return true;
    });
    const notes = state.confusions.notes || {};
    const noteCount = Object.keys(notes).filter(function (key) { return String(notes[key] || "").trim(); }).length;
    const filters = [
      { key: "all", label: "全部", count: all.length },
      { key: "seed", label: "系统识别", count: seeds.length },
      { key: "custom", label: "我的辨析", count: custom.length },
    ];
    const filterHTML = filters.map(function (f) {
      return '<button type="button" class="filter-chip ' + (filter === f.key ? "is-active" : "") +
        '" data-action="confusion-filter" data-filter="' + f.key + '" aria-pressed="' + (filter === f.key ? "true" : "false") +
        '">' + f.label + ' <span>' + f.count + "</span></button>";
    }).join("");
    let listHTML;
    if (filtered.length) {
      listHTML = '<div class="confusion-list">' + filtered.map(renderConfusionCard).join("") + "</div>";
    } else if (!all.length) {
      listHTML = '<div class="empty-state"><h2>还没有辨析组</h2><p>先在右侧搜题，选几道容易混的题创建一个吧。</p></div>';
    } else {
      listHTML = '<div class="empty-state empty-small"><h2>这个筛选下还没有题</h2><p>先到右侧搜题，选几道容易混的题，创建你自己的第一组辨析。</p></div>';
    }
    const pickedCount = ui.confusionSelected.size;
    const pickedBlock = pickedCount
      ? '<button type="button" class="text-button" data-action="confusion-clear-picked">清空已选</button>'
      : "";

    return (
      '<div class="page page-confusions">' +
        '<header class="topbar topbar-confusions">' +
          brandHTML() +
          '<div class="topbar-right">' + syncPillHTML() +
            '<a class="quiet-button" href="#/home">回首页</a>' +
          "</div>" +
        "</header>" +
        '<main class="confusions-main">' +
          '<section class="confusions-hero">' +
            "<div>" +
              '<p class="eyebrow"><span class="eyebrow-line"></span>易混题辨析</p>' +
              '<h1 class="mistakes-title">把相似的，<em>辨明白</em>。</h1>' +
              '<p class="hero-lead">系统提前整理了一些题干相同或高度相似的易混组；你也可以搜索整个题库，把容易混的题拉进自己的辨析组，并在备注区写下区分口诀。</p>' +
            "</div>" +
            '<div class="mistake-summary" aria-label="易混题统计">' +
              '<div><span>系统辨析组</span><strong>' + seeds.length + "</strong></div>" +
              '<div><span>我的辨析组</span><strong>' + custom.length + "</strong></div>" +
              '<div><span>已写备注</span><strong>' + noteCount + "</strong></div>" +
            "</div>" +
          "</section>" +
          '<div class="confusion-layout">' +
            '<section class="confusion-feed" aria-label="易混辨析组">' +
              '<div class="confusion-toolbar">' +
                '<div class="filter-row" role="group" aria-label="筛选易混辨析">' + filterHTML + "</div>" +
                '<span class="confusion-count">共 ' + filtered.length + " 组</span>" +
              "</div>" +
              listHTML +
            "</section>" +
            '<aside class="confusion-search-panel" aria-label="搜题添加我的易混题">' +
              '<p class="section-kicker">添加我的易混题</p>' +
              "<h2>先搜题，再放在一起。</h2>" +
              '<p class="search-panel-note">支持搜索题干、选项文字和章节。找到题后点「加入对比」，选好再创建自己的辨析组。</p>' +
              '<label class="confusion-search-label" for="confusion-search">搜题</label>' +
              '<div class="confusion-search-box">' + icon("search") +
                '<input id="confusion-search" type="search" autocomplete="off" spellcheck="false" placeholder="题干 / 选项关键词…" value="' + esc(ui.confusionQuery) + '">' +
              "</div>" +
              '<div id="confusion-search-results" class="confusion-search-results">' + confusionSearchResultsHTML() + "</div>" +
              '<div class="confusion-picked-tray">' +
                '<div class="picked-summary"><span>已选 <strong>' + pickedCount + "</strong> 题</span>" + pickedBlock + "</div>" +
                '<button type="button" class="btn btn-primary btn-create-confusion" data-action="confusion-create"' + (pickedCount ? "" : " disabled") + ">" +
                  "创建我的辨析组" + (pickedCount ? "（" + pickedCount + " 题）" : "") + icon("arrow") +
                "</button>" +
                '<p class="picked-hint">选 1 道以上即可；建议把 2 道以上放在一起对比。</p>' +
              "</div>" +
            "</aside>" +
          "</div>" +
        "</main>" +
      "</div>"
    );
  }

  /* ----------------------------------------------------------------------
   * 模拟考试
   * -------------------------------------------------------------------- */

  function examScopeLabel(exam) {
    if (exam.scope === "chapter") {
      const chapter = CHAPTERS.get(exam.chapter);
      return chapter ? chapter.fullTitle : "指定章节";
    }
    return "全部 17 章";
  }

  function examSetupRecentHTML() {
    const history = state.examHistory || [];
    if (!history.length) {
      return '<p class="recent-empty">还没有模考记录，完成一次后会出现在这里。</p>';
    }
    return '<ul class="recent-list">' + history.slice(0, 4).map(function (item) {
      const text = item.scope === "chapter" && CHAPTERS.get(item.chapter)
        ? CHAPTERS.get(item.chapter).numberLabel
        : "全部章节";
      return '<li><div><strong>' + item.score + " / " + item.total + "</strong><span>" + esc(text) +
        " · " + formatWhen(item.submittedAt) + "</span></div><em>" + Math.round((item.score / Math.max(1, item.total)) * 100) + "%</em></li>";
    }).join("") + "</ul>";
  }

  function renderExamSetup() {
    const chapter = ui.examChapter === "all" ? null : Number(ui.examChapter);
    const available = chapter == null
      ? BANK.questions.length
      : BANK.questions.filter(function (q) { return q.chapter === chapter; }).length;
    const selectedPreset = EXAM_PRESETS.find(function (p) { return p.count === ui.examCount; }) || EXAM_PRESETS[2];
    const invalid = selectedPreset.count > available;
    const presetHTML = EXAM_PRESETS.map(function (preset) {
      const unavailable = preset.count > available;
      return '<button type="button" class="exam-preset ' + (ui.examCount === preset.count ? "is-active" : "") + '"' +
        ' data-action="exam-preset" data-count="' + preset.count + '"' + (unavailable ? " disabled" : "") +
        ' aria-pressed="' + (ui.examCount === preset.count ? "true" : "false") + '">' +
        "<strong>" + preset.count + " 题</strong><span>" + preset.label + "</span><em>" + preset.minutes + " 分钟</em></button>";
    }).join("");
    const chapterOptions = '<option value="all"' + (ui.examChapter === "all" ? " selected" : "") + ">全部 17 章（" +
      BANK.questions.length + " 题）</option>" + BANK.chapters.map(function (c) {
        return '<option value="' + c.id + '"' + (String(ui.examChapter) === String(c.id) ? " selected" : "") + ">" +
          esc(c.fullTitle) + "（" + c.questionCount + " 题）</option>";
      }).join("");
    const invalidNote = invalid
      ? '<p class="exam-warning">这个范围只有 ' + available + " 题，请换一个较小的题量或把范围改成全部章节。</p>"
      : "";

    return (
      '<div class="page page-exam">' +
        '<header class="topbar topbar-exam">' +
          brandHTML() +
          '<div class="topbar-right">' + syncPillHTML() +
            '<a class="quiet-button" href="#/home">回首页</a>' +
          "</div>" +
        "</header>" +
        '<main class="exam-main">' +
          '<section class="exam-intro">' +
            '<p class="eyebrow"><span class="eyebrow-line"></span>模拟考试</p>' +
            '<h1 class="exam-title">把会做的，<em>稳定拿下</em>。</h1>' +
            '<p class="hero-lead">随机组卷、限时作答，交卷后才显示分数和逐题对照。模考不会改动日常复习的排期。</p>' +
          "</section>" +
          '<div class="exam-setup-grid">' +
            '<section class="exam-setup-card" aria-label="考试设置">' +
              '<div class="exam-field">' +
                '<div class="exam-field-head"><span class="exam-field-label">题量 / 限时</span><span>按自己的时间选一个</span></div>' +
                '<div class="exam-presets">' + presetHTML + "</div>" +
              "</div>" +
              '<div class="exam-field">' +
                '<label class="exam-field-label" for="exam-chapter">考试范围</label>' +
                '<select id="exam-chapter" class="exam-select">' + chapterOptions + "</select>" +
                '<p class="exam-field-note">当前范围可抽 ' + available + " 题；实际题量取「题量」和可用题数中较小的一个。</p>" +
              "</div>" +
              invalidNote +
              '<button type="button" class="btn btn-primary btn-hero btn-start-exam" data-action="start-exam"' + (invalid ? " disabled" : "") + ">" +
                "<span>开始模拟考试</span><span class=\"btn-orb\">" + icon("arrow") + "</span>" +
              "</button>" +
            "</section>" +
            '<aside class="exam-info-card">' +
              '<p class="section-kicker">考试说明</p>' +
              "<h2>交卷前，不显示答案。</h2>" +
              '<ul class="exam-rules">' +
                "<li>单选题 1 个正确项；多选题全部选对才得分。</li>" +
                "<li>可以跳题、回头修改；时间到会自动交卷。</li>" +
                "<li>中途去首页或刷新，计时不会暂停，可以从答题卡继续。</li>" +
                "<li>模考不会改变日常复习的间隔和下次复习日期。</li>" +
              "</ul>" +
              '<div class="recent-exams">' +
                '<div class="recent-head"><h3>最近模考</h3><span>' + (state.examHistory || []).length + " 次记录</span></div>" +
                examSetupRecentHTML() +
              "</div>" +
            "</aside>" +
          "</div>" +
        "</main>" +
      "</div>"
    );
  }

  function renderExamOption(q, opt, selected) {
    const picked = selected.indexOf(opt.key) !== -1;
    const role = q.type === "multiple" ? "checkbox" : "radio";
    return (
      '<button type="button" class="option ' + (picked ? "is-selected" : "") + '" role="' + role +
        '" aria-checked="' + (picked ? "true" : "false") + '" data-action="exam-select-option" data-key="' + esc(opt.key) + '">' +
        '<span class="option-key" aria-hidden="true">' + esc(opt.key) + "</span>" +
        '<span class="option-text">' + esc(opt.text) + "</span>" +
      "</button>"
    );
  }

  function renderExamRun() {
    const exam = state.exam;
    const total = exam.questions.length;
    const index = Math.max(0, Math.min(total - 1, exam.index));
    const q = QMAP.get(exam.questions[index]);
    const selected = exam.answers[q.id] || [];
    const answeredCount = exam.questions.filter(function (id) { return (exam.answers[id] || []).length > 0; }).length;
    const remaining = Core.examRemainingMs(exam, Date.now());
    const urgent = remaining <= 5 * 60 * 1000;
    const optionsHTML = q.options.map(function (opt) { return renderExamOption(q, opt, selected); }).join("");
    const paletteHTML = exam.questions.map(function (id, i) {
      const answered = (exam.answers[id] || []).length > 0;
      return '<button type="button" class="palette-btn ' + (i === index ? "is-current " : "") +
        (answered ? "is-answered" : "") + '" data-action="exam-goto" data-index="' + i +
        '" aria-label="第 ' + (i + 1) + " 题，" + (answered ? "已答" : "未答") +
        '" aria-current="' + (i === index ? "true" : "false") + '">' + (i + 1) + "</button>";
    }).join("");

    return (
      '<div class="page page-exam page-exam-run">' +
        '<header class="topbar topbar-exam">' +
          brandHTML() +
          '<div class="topbar-right">' + syncPillHTML() +
            '<a class="quiet-button" href="#/home">暂离 · 计时继续</a>' +
          "</div>" +
        "</header>" +
        '<main class="exam-main exam-run-main">' +
          '<section class="exam-run-head">' +
            "<div>" +
              '<p class="section-kicker">模拟考试 · ' + esc(examScopeLabel(exam)) + "</p>" +
              "<h1>保持节奏，先做会做的。</h1>" +
            "</div>" +
            '<div class="exam-clock-box ' + (urgent ? "is-urgent" : "") + '">' +
              "<span>剩余时间</span>" +
              '<strong id="exam-timer" data-ends-at="' + exam.endsAt + '">' + formatClock(remaining) + "</strong>" +
            "</div>" +
          "</section>" +
          '<div class="exam-layout">' +
            '<article class="exam-card" data-qtype="' + esc(q.type) + '" aria-labelledby="exam-question-stem">' +
              '<div class="question-meta">' + typePillHTML(q, true) +
                '<span class="meta-text">' + esc(q.chapterTitle) + "</span>" +
                '<span class="meta-text exam-q-index">第 ' + (index + 1) + " / " + total + " 题</span>" +
              "</div>" +
              typeBannerHTML(q) +
              '<h2 class="question-stem" id="exam-question-stem">' + esc(q.stem) + "</h2>" +
              '<p class="question-hint">' + (qtypeHint(q) ? esc(qtypeHint(q)) + " " : "") + "交卷前不会显示对错。</p>" +
              '<div class="' + optionsClass(q) + '" role="' +
                (q.type === "multiple" ? "group" : "radiogroup") + '" aria-label="考试答案选项">' + optionsHTML + "</div>" +
              '<div class="exam-nav-row">' +
                '<button type="button" class="btn btn-secondary" data-action="exam-prev"' + (index === 0 ? " disabled" : "") + ">" +
                  icon("chevronLeft") + "上一题</button>" +
                '<span class="exam-progress-text">已答 ' + answeredCount + " / " + total + "</span>" +
                '<button type="button" class="btn btn-primary" data-action="exam-next"' + (index === total - 1 ? " disabled" : "") + ">下一题" +
                  icon("chevronRight") + "</button>" +
              "</div>" +
            "</article>" +
            '<aside class="exam-side">' +
              '<section class="exam-side-card palette-card">' +
                '<div class="exam-side-head"><h2>答题卡</h2><span>已答 ' + answeredCount + " / " + total + "</span></div>" +
                '<div class="exam-palette">' + paletteHTML + "</div>" +
                '<p class="palette-legend"><i class="dot-current"></i>当前 <i class="dot-answered"></i>已答 <i class="dot-empty"></i>未答</p>' +
              "</section>" +
              '<section class="exam-side-card exam-submit-card">' +
                "<p>交卷后才会看到对错和正确答案。多选题全部选对才得分。</p>" +
                '<button type="button" class="btn btn-primary btn-submit-exam" data-action="exam-submit-request">交卷</button>' +
                '<button type="button" class="text-button danger-text" data-action="abandon-exam">放弃本次考试</button>' +
              "</section>" +
            "</aside>" +
          "</div>" +
        "</main>" +
      "</div>"
    );
  }

  function examResultDetails() {
    const exam = state.exam;
    return exam.questions.map(function (qid, index) {
      const q = QMAP.get(qid);
      const picked = (exam.answers[qid] || []).slice().sort();
      const correct = picked.length > 0 && picked.length === q.answer.length &&
        picked.every(function (key) { return q.answer.indexOf(key) !== -1; });
      return { q: q, index: index, picked: picked, correct: correct };
    });
  }

  function renderExamReviewItem(detail) {
    const q = detail.q;
    const picked = detail.picked;
    let statusLabel = "未作答";
    let statusClass = "is-empty";
    if (picked.length) {
      statusLabel = detail.correct ? "答对" : "答错";
      statusClass = detail.correct ? "is-good" : "is-bad";
    }
    const yourHTML = picked.length
      ? picked.map(function (key) {
          const bad = q.answer.indexOf(key) === -1;
          return '<span class="review-chip ' + (bad ? "is-bad" : "") + '"><b>' + esc(key) + "</b>" + esc(optionText(q, key)) + "</span>";
        }).join("")
      : '<span class="review-empty">未作答</span>';
    const correctHTML = q.answer.map(function (key) {
      return '<span class="review-chip is-good"><b>' + esc(key) + "</b>" + esc(optionText(q, key)) + "</span>";
    }).join("");
    let note = "";
    if (picked.length && !detail.correct && q.type === "multiple") {
      const missed = q.answer.filter(function (key) { return picked.indexOf(key) === -1; });
      const wrong = picked.filter(function (key) { return q.answer.indexOf(key) === -1; });
      if (missed.length && wrong.length) note = "错选 " + wrong.join("、") + "，漏选 " + missed.join("、");
      else if (missed.length) note = "漏选 " + missed.join("、") + "，多选题少选不得分";
      else if (wrong.length) note = "错选 " + wrong.join("、");
    }
    return (
      '<article class="exam-review-item ' + statusClass + '">' +
        '<div class="review-index">' + (detail.index + 1) + "</div>" +
        '<div class="review-body">' +
          '<div class="review-head">' + typePillHTML(q) +
            '<span class="meta-text">' + esc(q.chapterTitle) + "</span>" +
            '<span class="review-status ' + statusClass + '">' + statusLabel + "</span>" +
          "</div>" +
          '<h3 class="review-stem">' + esc(q.stem) + "</h3>" +
          '<div class="review-answers">' +
            '<div><span class="analysis-label">你的答案</span><div class="review-chips">' + yourHTML + (note ? '<em class="review-note">' + esc(note) + "</em>" : "") + "</div></div>" +
            '<div><span class="analysis-label">正确答案</span><div class="review-chips">' + correctHTML + "</div></div>" +
          "</div>" +
        "</div>" +
      "</article>"
    );
  }

  function renderExamResult() {
    const exam = state.exam;
    const result = exam.result;
    const details = examResultDetails();
    const wrongCount = result.total - result.score;
    let filter = ui.examResultFilter;
    if (filter === "wrong" && wrongCount === 0) filter = "all";
    const shown = filter === "wrong" ? details.filter(function (d) { return !d.correct; }) : details;
    const correctPercent = Math.round((result.score / Math.max(1, result.total)) * 100);
    const bt = result.byType || {};
    const tabs = [
      { key: "wrong", label: "错题与未答", count: wrongCount },
      { key: "all", label: "全部", count: result.total },
    ].map(function (tab) {
      return '<button type="button" class="filter-chip ' + (filter === tab.key ? "is-active" : "") +
        '" data-action="exam-result-filter" data-filter="' + tab.key + '" aria-pressed="' + (filter === tab.key ? "true" : "false") + '">' +
        tab.label + ' <span>' + tab.count + "</span></button>";
    }).join("");
    const reviewHTML = shown.length
      ? '<section class="exam-review-list" aria-label="模考逐题对照">' + shown.map(renderExamReviewItem).join("") + "</section>"
      : '<div class="empty-state empty-small"><h2>这份卷子没有错题</h2><p>如果还想再练手，可以再开一套模拟考试。</p></div>';
    const autoText = result.autoSubmitted ? "时间到，已自动交卷。" : "已交卷，下面可以逐题对照。";
    return (
      '<div class="page page-exam page-exam-result">' +
        '<header class="topbar topbar-exam">' +
          brandHTML() +
          '<div class="topbar-right">' + syncPillHTML() +
            '<a class="quiet-button" href="#/home">回首页</a>' +
          "</div>" +
        "</header>" +
        '<main class="exam-main">' +
          '<section class="exam-result-hero">' +
            "<div>" +
              '<p class="eyebrow"><span class="eyebrow-line"></span>模拟考试 · ' + esc(examScopeLabel(exam)) + "</p>" +
              '<h1 class="exam-title">交卷了。<em>' + correctPercent + "%</em> 正确率。</h1>" +
              '<p class="hero-lead">' + esc(autoText) + " 模考不改动日常复习的间隔；错题逐题对照看一遍，再回首页继续日常复习。</p>" +
            "</div>" +
            '<div class="exam-score-card" aria-label="模考成绩">' +
              '<span>答对</span><strong>' + result.score + '<small> / ' + result.total + "</small></strong>" +
              '<em>正确率 ' + correctPercent + "%</em>" +
            "</div>" +
          "</section>" +
          '<section class="exam-result-stats" aria-label="模考统计">' +
            '<div><span>用时</span><strong>' + formatDuration(result.durationSeconds) + "</strong></div>" +
            '<div><span>已作答</span><strong>' + result.answered + "</strong></div>" +
            '<div><span>未作答</span><strong>' + result.unanswered + "</strong></div>" +
            '<div><span>单选</span><strong>' + (bt.single ? bt.single.correct + " / " + bt.single.total : "—") + "</strong></div>" +
            '<div><span>多选</span><strong>' + (bt.multiple ? bt.multiple.correct + " / " + bt.multiple.total : "—") + "</strong></div>" +
            '<div><span>判断</span><strong>' + (bt.judge ? bt.judge.correct + " / " + bt.judge.total : "—") + "</strong></div>" +
          "</section>" +
          '<section class="exam-result-toolbar">' +
            '<div class="filter-row" role="group" aria-label="筛选模考题目">' + tabs + "</div>" +
            '<p class="exam-result-note">' + icon("check") + " 已保存到模考记录</p>" +
          "</section>" +
          reviewHTML +
          '<div class="exam-result-actions">' +
            '<button type="button" class="btn btn-primary" data-action="exam-retry">再考一次</button>' +
            '<a class="btn btn-secondary" href="#/home">回首页</a>' +
          "</div>" +
        "</main>" +
      "</div>"
    );
  }

  /* ----------------------------------------------------------------------
   * Completion
   * -------------------------------------------------------------------- */

  function renderComplete(today) {
    const a = state.active;
    const s = a.summary;
    const day = Core.ensureDay(state, today);
    const target = Core.dailyTarget(state);
    const goal = day.primary >= target;
    const isChapter = a.kind === "chapter";
    const isMistakes = a.kind === "mistakes";
    const isFresh = a.kind === "fresh";
    const dueRemaining = Core.countDue(state, BANK, today);
    const unseen = Core.countUnseen(state, BANK);
    const canMore = isMistakes || isChapter || dueRemaining + unseen > 0;
    const eyebrow = isMistakes ? "易错题重练完成" : (isFresh ? "新题一组完成" : (isChapter ? "章节练习完成" : (goal ? "今日轻量目标达成" : "本轮练习完成")));
    const title = isMistakes ? "错过的，又过了一遍。" : (isFresh ? "新的，认识了一遍。" : (isChapter ? "这一章，过了一遍。" : "这一组，练完了。"));
    const lead = isMistakes
      ? "这一轮易错题重新辨析完了。答对并确认「会了」的题，已经按间隔排好下一次复习。"
      : isFresh
      ? "这一组都是第一次见的题。答对的明天再来巩固一次，答错或标「再复习」的会更快回来。"
      : isChapter
      ? "把 " + a.chapterTitle + " 从头到尾练了一遍。答错、不会或标了「再复习」的题，已经安排好下一次见面。"
      : (goal ? "轻量目标达成。站起来伸个懒腰，剩下的交给下一次复习。" : "当前能练的题都练完了，明天到期时再来看看。");
    const retryLine = s.retries > 0
      ? "其中还重做了 " + s.retries + " 道巩固题，答错、不会和标「再复习」的题都在本轮后段又见了一次。"
      : "这一轮没有需要当轮重做的题，节奏刚刚好。";
    const todayLine = "今日累计完成 <strong>" + day.primary + "</strong> 题" + (goal ? "，已达到 " + target + " 题的每日目标。" : "。");
    const dueLine = dueRemaining > 0
      ? "今天还有 <strong>" + dueRemaining + "</strong> 道到期题，可以再练一组。"
      : (isChapter ? "今日的到期复习已清空，或可以再回到今日复习看看。" : "目前没有其他到期的复习题了。");
    const secondary = canMore
      ? '<button type="button" class="btn btn-secondary" data-action="practice-more">' +
        (isMistakes ? "再练一轮易错题" : (isChapter ? "再练一遍这一章" : (isFresh ? "再来一组新题" : "再练一组"))) + "</button>"
      : "";
    const extraNote = storageFailed
      ? '<p class="storage-warning">' + icon("info") + " 浏览器没有允许保存本地进度，关闭页面后本次记录可能丢失。</p>"
      : "";
    const confetti = [[8, 18, "c1", 9], [16, 78, "c2", 6], [24, 10, "c3", 5], [31, 88, "c1", 8], [41, 22, "c2", 7], [53, 92, "c3", 5], [63, 15, "c1", 6], [72, 84, "c2", 7], [82, 20, "c3", 8], [90, 75, "c1", 5]]
      .map(function (x) { return '<i class="confetti ' + x[2] + '" style="left:' + x[0] + '%;top:' + x[1] + "%;--size:" + x[3] + 'px"></i>'; }).join("");

    return (
      '<div class="page page-complete">' +
        '<header class="topbar topbar-complete">' + brandHTML() + "</header>" +
        '<main class="complete-main">' +
          '<div class="celebrate" aria-hidden="true">' + confetti + "</div>" +
          '<section class="complete-card" aria-labelledby="complete-title">' +
            '<div class="complete-seal" aria-hidden="true">' + icon("check") + "</div>" +
            '<p class="eyebrow centered">' + esc(eyebrow) + "</p>" +
            '<h1 id="complete-title">' + esc(title) + "</h1>" +
            '<p class="complete-lead">' + esc(lead) + "</p>" +
            '<div class="summary-grid">' +
              '<div><span class="summary-label">完成题数</span><strong>' + s.completed + '</strong><span class="summary-unit">题</span></div>' +
              '<div><span class="summary-label">一次答对</span><strong>' + s.correct + '<small> / ' + s.completed + "</small></strong></div>" +
              '<div><span class="summary-label">仍需复习</span><strong>' + s.lapsed + '</strong><span class="summary-unit">题</span></div>' +
            "</div>" +
            '<p class="retry-line">' + esc(retryLine) + "</p>" +
            '<div class="complete-notes">' +
              '<p>' + todayLine + "</p>" +
              '<p>' + dueLine + "</p>" +
              (s.lapsed > 0 ? "<p>答错、不会或标「再复习」的题，已安排在明天和之后的复习里再次出现。</p>" : "") +
            "</div>" +
            extraNote +
            '<div class="complete-actions">' +
              '<button type="button" class="btn btn-primary btn-end" data-action="end-session">' +
                (isMistakes ? "结束易错重练" : (isChapter ? "结束本章练习" : "结束今天练习")) + "</button>" +
              secondary +
            "</div>" +
            '<p class="complete-small">' + icon("check") + " " +
              (SYNC.available ? "本次进度已保存并自动同步" : "本次进度已保存") +
            "</p>" +
          "</section>" +
        "</main>" +
      "</div>"
    );
  }

  /* ----------------------------------------------------------------------
   * Dialogs
   * -------------------------------------------------------------------- */

  function renderChapterModal(today) {
    const chapter = CHAPTERS.get(ui.modal.chapter);
    if (!chapter) return "";
    const cs = Core.chapterStats(state, chapter.id, QUESTIONS);
    const pct = chapter.questionCount ? Math.round((cs.seen / chapter.questionCount) * 100) : 0;
    const blocked = state.active && !state.active.finished;
    let actionHTML;
    let blockedHTML = "";
    if (blocked) {
      blockedHTML = '<div class="modal-notice">' +
        '<strong>还有一组练习没结束</strong>' +
        "<p>先把它练完，或者在首页结束那一组，再开始新的章节练习。已经答过的题不会丢。</p>" +
        "</div>";
      actionHTML = '<button type="button" class="btn btn-primary" data-action="resume-current">继续当前练习' + icon("arrow") + "</button>";
    } else {
      actionHTML = '<button type="button" class="btn btn-primary" data-action="start-chapter" data-chapter="' + chapter.id + '">' +
        (cs.seen > 0 ? "重新练这一章" : "开始本章练习") + icon("arrow") + "</button>";
    }
    return (
      '<dialog class="modal" aria-labelledby="modal-title">' +
        '<div class="modal-card">' +
          '<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">' + icon("x") + "</button>" +
          '<p class="section-kicker">' + esc(chapter.numberLabel) + ' · 章节练习</p>' +
          '<h2 id="modal-title">' + esc(chapter.title) + "</h2>" +
          '<p class="modal-lead">本章共 ' + chapter.questionCount + " 题，会按题库原顺序练习。答错、不会或标记「再复习」的题，会在本轮后段再次出现。</p>" +
          '<div class="type-breakdown">' +
            '<div><span>单选题</span><strong>' + chapter.counts.single + "</strong></div>" +
            '<div><span>多选题</span><strong>' + chapter.counts.multiple + "</strong></div>" +
            '<div><span>判断题</span><strong>' + chapter.counts.judge + "</strong></div>" +
          "</div>" +
          '<div class="modal-progress">' +
            '<div><span>已练过 ' + cs.seen + " / " + chapter.questionCount + " 题</span><span>" + pct + "%</span></div>" +
            '<div class="progress-track"><span style="width:' + pct + '%"></span></div>' +
          "</div>" +
          blockedHTML +
          '<div class="modal-actions">' +
            actionHTML +
            '<button type="button" class="btn btn-secondary" data-action="close-modal">' + (blocked ? "先看看别的" : "先不练") + "</button>" +
          "</div>" +
        "</div>" +
      "</dialog>"
    );
  }

  function renderHelpModal() {
    const storageHelp = SYNC.available
      ? "现在是通过电脑上的本地服务打开的：每答完一题会先保存在本机，再自动同步到电脑 data 目录里的同一份进度文件。手机和电脑都通过「手机同网访问」窗口里的网址打开时，就会共用进度；这只是同一 Wi-Fi 内的同步，不经过互联网。请不要在两台设备上同时作答；切换设备后点一下顶部的「已同步」或稍等几秒。"
      : "答题结果、下次复习时间和当前练到哪一题，都保存在这个浏览器的本地存储里，不需要登录，也不会上传。换浏览器或清除浏览器数据后，记录不会跟过去。要让手机和电脑共用进度，可以用下面的「导出备份 / 导入备份」，或者用电脑上的「手机同网访问」。";
    const backupTime = state.backupAt ? formatWhen(state.backupAt) : "";
    return (
      '<dialog class="modal modal-help" aria-labelledby="modal-title">' +
        '<div class="modal-card">' +
          '<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">' + icon("x") + "</button>" +
          '<p class="section-kicker">使用说明</p>' +
          '<h2 id="modal-title">少做选择，每天记一点。</h2>' +
          '<p class="modal-lead">打开就做今天安排好的题。通常先复习到期题，再用少量新题把每日目标补到 ' + Core.dailyTarget(state) + " 题左右；状态好也可以再来一组。首页「每日目标」旁的 − / + 可以随时调整题量。</p>" +
          '<div class="help-block">' +
            '<h3>什么时候再见到这道题？</h3>' +
            '<ul class="interval-list">' +
              '<li><span>答错 / 不会 / 再复习</span><b>本轮后段 + 明天</b></li>' +
              '<li><span>第一次答对</span><b>1 天后</b></li>' +
              '<li><span>连续答对 2 次</span><b>3 天后</b></li>' +
              '<li><span>连续答对 3 次</span><b>7 天后</b></li>' +
              '<li><span>连续答对 4 次</span><b>15 天后</b></li>' +
              '<li><span>连续答对 5 次</span><b>30 天后</b></li>' +
              '<li><span>连续答对 6 次及以上</span><b>60 天后</b></li>' +
            "</ul>" +
            '<p class="help-note">实在想不起来时可以直接点「不会」看答案，不需要先乱选。答错、不会或标记「再复习」都会把连续答对次数清零，下一次从 1 天重新开始。每道题各自计算，不用你手动整理错题本。</p>' +
          "</div>" +
          '<div class="help-block">' +
            "<h3>记录放在哪里？</h3>" +
            "<p>" + esc(storageHelp) + "</p>" +
          "</div>" +
          '<div class="help-block">' +
            "<h3>换手机 / 换电脑怎么办？</h3>" +
            '<p>进度只存在当前浏览器里。能下载文件时用「导出备份」，得到一个 JSON 文件；在微信之类不能下载、又不让发超长文字的浏览器里，改用「复制备份文本」，太长时会自动分成几段，一段发一条，接收端全部粘贴到一起再导入。</p>' +
            '<div class="backup-row">' +
              '<button type="button" class="btn btn-secondary btn-backup" data-action="export-backup">导出备份</button>' +
              '<button type="button" class="btn btn-secondary btn-backup" data-action="export-backup-text">复制备份文本</button>' +
              '<button type="button" class="btn btn-secondary btn-backup" data-action="import-backup">导入备份</button>' +
              '<input type="file" id="backup-file" accept="application/json,.json" hidden>' +
            "</div>" +
            '<div class="backup-paste">' +
              '<textarea id="backup-text" rows="3" spellcheck="false" placeholder="或者把另一台设备复制来的备份文本粘贴到这里"></textarea>' +
              '<button type="button" class="btn btn-secondary btn-backup" data-action="import-backup-text">从文本导入</button>' +
            "</div>" +
            '<p class="help-note">' +
              (backupTime ? "上次导出：" + esc(backupTime) + "。" : "还没有导出过备份。") +
              "导入会覆盖当前设备上的进度，建议先导出一份再导入；文本备份不含选项误选明细。" +
            "</p>" +
          "</div>" +
          '<div class="help-block">' +
            "<h3>做题时想比较易混题？</h3>" +
            '<p>每道题提交后，无论答对、答错还是点了「不会」，反馈里都会出现「易混辨析」入口：已经在系统易混组里的题可以直接展开对比并写备注；还没收录的题，可以搜题把它和别的题组成你的辨析组。首页的「易混题辨析」卡片里也能统一查看和补充。</p>' +
          "</div>" +
          '<div class="help-block">' +
            "<h3>关于题库</h3>" +
            "<p>题目来自你提供的 17 章 Word 文档，共 " + BANK.meta.totalQuestions + " 题。原题没有附解析，因此答完会显示正确答案；导入时对题号、选项标号和答案写法做了规范化，需要抽查的地方整理在导入核对清单里。</p>" +
          "</div>" +
          '<div class="modal-actions help-actions">' +
            '<button type="button" class="btn btn-primary" data-action="close-modal">知道了</button>' +
            '<button type="button" class="text-button danger-text" data-action="ask-reset">清空全部学习记录</button>' +
          "</div>" +
        "</div>" +
      "</dialog>"
    );
  }

  /* ----------------------------------------------------------------------
   * 备份：导出 / 导入（公网静态托管没有同步接口时，靠它换设备）
   * -------------------------------------------------------------------- */

  function normalizeState(value) {
    if (!isStateShape(value)) return null;
    const next = value;
    if (!next.progress) next.progress = {};
    if (!next.days) next.days = {};
    if (!("active" in next)) next.active = null;
    if (!("exam" in next)) next.exam = null;
    if (!Array.isArray(next.examHistory)) next.examHistory = [];
    if (!next.confusions || typeof next.confusions !== "object") next.confusions = { customGroups: [], notes: {} };
    if (!Array.isArray(next.confusions.customGroups)) next.confusions.customGroups = [];
    if (!next.confusions.notes || typeof next.confusions.notes !== "object") next.confusions.notes = {};
    if (!next.settings || typeof next.settings !== "object") next.settings = { dailyTarget: Core.DAILY_TARGET };
    next.settings.dailyTarget = Core.clampTarget(next.settings.dailyTarget);
    if (!next.updatedAt) next.updatedAt = next.createdAt || new Date().toISOString();
    return next;
  }

  function handleExportBackup() {
    try {
      state.backupAt = new Date().toISOString();
      saveState({ skipSync: true });
      const payload = {
        app: "zhixin-exam-review",
        kind: "backup",
        version: Core.VERSION,
        exportedAt: state.backupAt,
        state: state,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      const name = "知新备份-" + Core.dateStr(new Date()) + ".json";
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
      showToast("已导出 " + name + "，在另一台设备点「导入备份」选择它");
      if (ui.modal && (ui.modal.type === "help" || ui.modal.type === "confirm")) render();
    } catch (err) {
      if (window.console) console.warn("导出备份失败。", err);
      showToast("导出失败，可以换一个浏览器再试");
    }
  }

  function handleImportPick() {
    const input = document.getElementById("backup-file");
    if (!input) {
      showToast("请先刷新页面再试");
      return;
    }
    input.value = "";
    input.click();
  }

  function handleImportFile(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function () {
      let parsed = null;
      try {
        parsed = JSON.parse(String(reader.result));
      } catch (err) {
        parsed = null;
      }
      const candidate = parsed && parsed.state ? parsed.state : parsed;
      const normalized = normalizeState(candidate);
      if (!normalized) {
        showToast("这个文件不是知新的备份");
        return;
      }
      ui.pendingImport = normalized;
      ui.modal = { type: "confirm", kind: "import-backup" };
      render();
    };
    reader.onerror = function () {
      showToast("读取文件失败，请重试");
    };
    reader.readAsText(file, "utf-8");
  }

  /* 文本备份：微信内置浏览器不让下载文件，也不让发超长文字，ので压缩 + 分段 */
  const BACKUP_PLAIN_PREFIX = "ZXBK1|";
  const BACKUP_ZIP_PREFIX = "ZXBK2";
  const BACKUP_CHUNK_SIZE = 900;

  function compactBackupText() {
    const rows = {};
    Object.keys(state.progress || {}).forEach(function (qid) {
      const p = state.progress[qid];
      if (!p || !p.seen) return;
      rows[qid] = [
        p.streak | 0,
        p.intervalDays | 0,
        (p.due || "").slice(0, 10),
        p.needsReview ? 1 : 0,
        p.attempts | 0,
        p.correctCount | 0,
        p.totalReviews | 0,
        p.lapses | 0,
        p.dontKnowCount | 0,
        p.againCount | 0,
        p.lastResult === "correct" ? 1 : p.lastResult === "wrong" ? 0 : -1,
      ];
    });
    const payload = {
      a: "zhixin",
      k: "bkt",
      v: 2,
      at: new Date().toISOString(),
      t: Core.clampTarget(state.settings && state.settings.dailyTarget),
      p: rows,
      d: state.days || {},
      n: (state.confusions && state.confusions.notes) || {},
      g: (state.confusions && state.confusions.customGroups) || [],
    };
    return JSON.stringify(payload);
  }

  function toB64(bytes) {
    let out = "";
    const step = 8192;
    for (let i = 0; i < bytes.length; i += step) {
      out += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(out);
  }

  function fromB64(text) {
    const bin = atob(text);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  async function deflateText(text) {
    if (typeof CompressionStream !== "function") return null;
    try {
      const stream = new CompressionStream("deflate-raw");
      const writer = stream.writable.getWriter();
      writer.write(new TextEncoder().encode(text));
      writer.close();
      const buf = await new Response(stream.readable).arrayBuffer();
      return toB64(new Uint8Array(buf));
    } catch (err) {
      return null;
    }
  }

  async function inflateText(b64) {
    if (typeof DecompressionStream !== "function") throw new Error("no inflate");
    const stream = new DecompressionStream("deflate-raw");
    const writer = stream.writable.getWriter();
    writer.write(fromB64(b64));
    writer.close();
    const buf = await new Response(stream.readable).arrayBuffer();
    return new TextDecoder().decode(new Uint8Array(buf));
  }

  function chunkText(text) {
    const parts = [];
    for (let i = 0; i < text.length; i += BACKUP_CHUNK_SIZE) {
      parts.push(text.slice(i, i + BACKUP_CHUNK_SIZE));
    }
    return parts;
  }

  function backupChunksFromString(body, compressed) {
    if (!compressed) return [BACKUP_PLAIN_PREFIX + body];
    const parts = chunkText(body);
    if (parts.length === 1) return [BACKUP_ZIP_PREFIX + "|1/1|" + parts[0]];
    return parts.map(function (part, index) {
      return BACKUP_ZIP_PREFIX + "|" + (index + 1) + "/" + parts.length + "|" + part;
    });
  }

  function stateFromPlainJson(raw) {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      parsed = null;
    }
    if (!parsed || parsed.k !== "bkt" || !parsed.p || typeof parsed.p !== "object") return null;
    const out = Core.createState();
    Object.keys(parsed.p).forEach(function (qid) {
      const row = parsed.p[qid];
      if (!Array.isArray(row) || row.length < 3) return;
      const lr = row[10];
      out.progress[qid] = {
        seen: true,
        attempts: row[4] | 0,
        totalReviews: row[6] | 0,
        correctCount: row[5] | 0,
        streak: row[0] | 0,
        intervalDays: row[1] | 0,
        due: row[2] || null,
        lastReviewedAt: null,
        lastResult: lr === 1 ? "correct" : lr === 0 ? "wrong" : null,
        needsReview: row[3] ? true : false,
        lapses: row[7] | 0,
        wrongPicks: {},
        missedPicks: {},
        dontKnowCount: row[8] | 0,
        againCount: row[9] | 0,
      };
    });
    out.days = parsed.d && typeof parsed.d === "object" ? parsed.d : {};
    out.settings = { dailyTarget: Core.clampTarget(parsed.t) };
    out.confusions = {
      customGroups: Array.isArray(parsed.g) ? parsed.g : [],
      notes: parsed.n && typeof parsed.n === "object" ? parsed.n : {},
    };
    out.updatedAt = new Date().toISOString();
    return out;
  }

  async function handleExportBackupText() {
    try {
      const json = compactBackupText();
      const zipped = await deflateText(json);
      ui.backupChunks = backupChunksFromString(zipped || json, !!zipped);
      ui.backupChunkIndex = 0;
      ui.backupChars = zipped ? ui.backupChunks.join("").length : json.length;
      ui.modal = { type: "backupText" };
      render();
      focusBackupChunk();
    } catch (err) {
      if (window.console) console.warn("生成备份文本失败。", err);
      showToast("生成备份文本失败，刷新后重试");
    }
  }

  function backupChunkAt(index) {
    const chunks = ui.backupChunks || [];
    if (!chunks.length) return "";
    const safe = Math.min(Math.max(index | 0, 0), chunks.length - 1);
    ui.backupChunkIndex = safe;
    return chunks[safe];
  }

  function focusBackupChunk() {
    const box = document.getElementById("backup-text-out");
    if (!box) return;
    box.focus();
    box.select();
  }

  function handleCopyBackupText() {
    focusBackupChunk();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (err) {
      ok = false;
    }
    const total = (ui.backupChunks || []).length;
    if (!ok) {
      showToast("已全选，请长按文字或按 Ctrl+C 复制");
      return;
    }
    showToast(total > 1 ? "已复制第 " + (ui.backupChunkIndex + 1) + "/" + total + " 段" : "已复制");
  }

  function handleBackupChunkStep(delta) {
    const total = (ui.backupChunks || []).length;
    if (total < 2) return;
    backupChunkAt((ui.backupChunkIndex | 0) + delta);
    render();
    focusBackupChunk();
  }

  async function handleImportBackupText() {
    const box = document.getElementById("backup-text");
    const rawText = String((box && box.value) || "");
    if (!rawText.trim()) {
      showToast("先粘贴备份文字再导入");
      return;
    }
    let normalized = null;
    try {
      normalized = await decodeBackupText(rawText);
    } catch (err) {
      normalized = null;
    }
    if (!normalized) {
      showToast("这段内容不是知新的备份文本，请检查是否复制完整");
      return;
    }
    ui.pendingImport = normalizeState(normalized);
    ui.modal = { type: "confirm", kind: "import-backup" };
    render();
  }

  async function decodeBackupText(text) {
    const flat = String(text || "").replace(/\s+/g, "");
    if (!flat) return null;
    const markers = [];
    const re = /ZXBK2\|(\d+)\/(\d+)\|/g;
    let match = re.exec(flat);
    while (match) {
      markers.push({ index: Number(match[1]) | 0, total: Number(match[2]) | 0, bodyStart: match.index + match[0].length });
      match = re.exec(flat);
    }
    if (markers.length) {
      const bodies = markers.map(function (item, position) {
        const next = markers[position + 1];
        const end = next ? next.bodyStart - ("ZXBK2|" + next.index + "/" + next.total + "|").length : flat.length;
        return { index: item.index, body: flat.slice(item.bodyStart, end) };
      });
      bodies.sort(function (a, b) { return a.index - b.index; });
      const joined = bodies.map(function (item) { return item.body; }).join("");
      const json = await inflateText(joined);
      return stateFromPlainJson(json);
    }
    let plain = flat;
    if (plain.indexOf(BACKUP_PLAIN_PREFIX) === 0) plain = plain.slice(BACKUP_PLAIN_PREFIX.length);
    if (plain.charAt(0) !== "{") return null;
    return stateFromPlainJson(plain);
  }

  function renderBackupTextModal() {
    const chunks = ui.backupChunks || [];
    const total = chunks.length;
    const index = ui.backupChunkIndex | 0;
    const current = total ? backupChunkAt(index) : "";
    const size = Math.max(1, Math.round(((ui.backupChars || current.length) / 1024) * 10) / 10);
    const counter = total > 1 ? "第 " + (index + 1) + " / " + total + " 段" : "共 1 段";
    return (
      '<dialog class="modal modal-help" aria-labelledby="modal-title">' +
        '<div class="modal-card">' +
          '<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">' + icon("x") + "</button>" +
          '<p class="section-kicker">备份文本 · ' + counter + "</p>" +
          '<h2 id="modal-title">把这段发给另一台设备</h2>' +
          '<p class="modal-lead">复制下面的文字，发到自己的微信或备忘录；在另一台设备打开网站，点「怎么复习」，粘贴到「从文本导入」的框里。</p>' +
          '<textarea id="backup-text-out" class="backup-text-out" readonly spellcheck="false" rows="6">' + esc(current) + "</textarea>" +
          '<p class="help-note">压缩后约 ' + size + " KB。" +
            (total > 1 ? "微信限制单条长度，所以分成了 " + total + " 段：一次复制一段、各发一条，接收端把这几段全部粘在一起就行（顺序随意）。" : "直接发一条即可。") +
            "包含每题复习阶段、下次复习日期和每日题量；不含选项误选明细。</p>" +
          '<div class="backup-row">' +
            (total > 1 ? '<button type="button" class="btn btn-secondary btn-backup" data-action="backup-chunk-prev">上一段</button>' : "") +
            '<button type="button" class="btn btn-secondary btn-backup" data-action="copy-backup-text">复制本段</button>' +
            (total > 1 ? '<button type="button" class="btn btn-secondary btn-backup" data-action="backup-chunk-next">下一段</button>' : "") +
            '<button type="button" class="btn btn-secondary" data-action="close-modal">关闭</button>' +
          "</div>" +
        "</div>" +
      "</dialog>"
    );
  }

  function confirmConfig(kind) {
    if (kind === "reset") {
      return {
        title: "清空全部学习记录？",
        text: "答题记录、连续答对次数、下次复习时间、易错题和模考记录都会被清除，无法恢复。",
        confirmLabel: "清空并重新开始", cancelLabel: "保留记录", danger: true,
      };
    }
    if (kind === "submit-exam") {
      const exam = state.exam;
      const answered = exam ? exam.questions.filter(function (id) { return (exam.answers[id] || []).length > 0; }).length : 0;
      const unanswered = exam ? exam.questions.length - answered : 0;
      return {
        title: "现在交卷？",
        text: unanswered > 0
          ? "还有 " + unanswered + " 题没有作答，未作答会按答错计分。交卷后不再计时，也不能修改答案。"
          : "所有题都已经作答。交卷后不再计时，也不能修改答案。",
        confirmLabel: "确认交卷", cancelLabel: "继续检查", danger: false,
      };
    }
    if (kind === "abandon-exam") {
      return {
        title: "放弃本次模拟考试？",
        text: "这次作答不会保存到模考记录，也不会计分。日常复习进度和易错题不受影响。",
        confirmLabel: "放弃考试", cancelLabel: "继续作答", danger: true,
      };
    }
    if (kind === "delete-confusion") {
      const group = (state.confusions.customGroups || []).find(function (item) { return item.id === ui.modal.groupId; });
      return {
        title: "删除这组易混辨析？",
        text: "「" + (group ? group.title : "我的辨析") + "」和它里面的备注会被删除；题库里的题不会受影响。",
        confirmLabel: "删除这一组", cancelLabel: "保留", danger: true,
      };
    }
    if (kind === "import-backup") {
      return {
        title: "导入这份备份？",
        text: "当前设备上的答题记录、易错题、易混备注和模考记录会被替换成备份里的内容，无法撤销。",
        confirmLabel: "覆盖并导入", cancelLabel: "取消", danger: true,
      };
    }
    return {
      title: "结束这一组练习？",
      text: "已经答过的题和它们的复习时间会保留；这一组还没答的题不会计入完成。之后仍可以重新开始今天的复习。",
      confirmLabel: "结束这一组", cancelLabel: "继续保留", danger: false,
    };
  }

  function renderConfirmModal() {
    const config = confirmConfig(ui.modal.kind);
    return (
      '<dialog class="modal modal-confirm" aria-labelledby="modal-title">' +
        '<div class="modal-card">' +
          '<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">' + icon("x") + "</button>" +
          '<span class="confirm-icon">' + icon("info") + "</span>" +
          '<h2 id="modal-title">' + config.title + "</h2>" +
          '<p class="modal-lead">' + config.text + "</p>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn ' + (config.danger ? "btn-danger" : "btn-primary") + '" data-action="confirm-modal">' + config.confirmLabel + "</button>" +
            '<button type="button" class="btn btn-secondary" data-action="close-modal">' + config.cancelLabel + "</button>" +
          "</div>" +
        "</div>" +
      "</dialog>"
    );
  }

  function renderConfusionModal() {
    const qid = ui.modal.qid;
    const q = QMAP.get(qid);
    const groups = confusionGroupsForQuestion(qid);
    const body = groups.length
      ? groups.map(renderConfusionCard).join("")
      : '<div class="empty-state empty-small"><h2>这一组已经不存在</h2><p>可能刚刚被删除了，可以重新搜题创建。</p></div>';
    return (
      '<dialog class="modal modal-confusion" aria-labelledby="modal-title">' +
        '<div class="modal-card">' +
          '<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">' + icon("x") + "</button>" +
          '<p class="section-kicker">易混题辨析</p>' +
          '<h2 id="modal-title">和它长得像的题</h2>' +
          (q ? '<p class="modal-lead">当前这题：' + esc(q.stem) + "</p>" : "") +
          '<div class="confusion-modal-list">' + body + "</div>" +
          '<div class="modal-actions">' +
            '<button type="button" class="btn btn-secondary" data-action="feedback-confusion-add" data-qid="' + esc(qid) + '">再加入别的题</button>' +
            '<button type="button" class="btn btn-primary" data-action="close-modal">看完了</button>' +
          "</div>" +
        "</div>" +
      "</dialog>"
    );
  }

  function renderConfusionAddModal() {
    const qid = ui.modal.qid;
    const q = QMAP.get(qid);
    const picked = ui.confusionSelected.size;
    const pickedChips = Array.from(ui.confusionSelected).map(function (id) {
      const item = QMAP.get(id);
      if (!item) return "";
      const text = item.stem.replace(/\s+/g, " ").trim();
      return '<span class="fc-picked-chip">' + esc(text.length > 26 ? text.slice(0, 26) + "…" : text) + "</span>";
    }).join("");
    return (
      '<dialog class="modal modal-confusion modal-confusion-add" aria-labelledby="modal-title">' +
        '<div class="modal-card">' +
          '<button type="button" class="modal-close" data-action="close-modal" aria-label="关闭">' + icon("x") + "</button>" +
          '<p class="section-kicker">易混题辨析</p>' +
          '<h2 id="modal-title">把这题放进对比组</h2>' +
          (q ? '<p class="modal-lead">当前这题：' + esc(q.stem) + "</p>" : "") +
          '<label class="confusion-search-label" for="confusion-search">再搜几道容易混的题</label>' +
          '<div class="confusion-search-box">' + icon("search") +
            '<input id="confusion-search" type="search" autocomplete="off" spellcheck="false" placeholder="题干 / 选项关键词…" value="' + esc(ui.confusionQuery) + '">' +
          "</div>" +
          '<div id="confusion-search-results" class="confusion-search-results">' + confusionSearchResultsHTML() + "</div>" +
          '<div class="confusion-picked-tray">' +
            '<div class="picked-summary"><span>已选 <strong data-fc-picked-count>' + picked + "</strong> 题</span>" +
              '<button type="button" class="text-button" data-action="confusion-clear-picked">清空</button></div>' +
            '<div class="fc-picked-chips">' + pickedChips + "</div>" +
            '<button type="button" class="btn btn-primary btn-create-confusion" data-action="confusion-create"' + (picked ? "" : " disabled") + ">" +
              "创建我的辨析组" + (picked ? "（" + picked + " 题）" : "") + icon("arrow") +
            "</button>" +
          "</div>" +
        "</div>" +
      "</dialog>"
    );
  }

  function renderModal(today) {
    if (!ui.modal) return "";
    if (ui.modal.type === "chapter") return renderChapterModal(today);
    if (ui.modal.type === "help") return renderHelpModal();
    if (ui.modal.type === "confirm") return renderConfirmModal();
    if (ui.modal.type === "confusion") return renderConfusionModal();
    if (ui.modal.type === "confusionAdd") return renderConfusionAddModal();
    if (ui.modal.type === "backupText") return renderBackupTextModal();
    return "";
  }

  function syncDialog() {
    const dialog = app.querySelector("dialog.modal");
    if (!dialog) return;
    dialog.addEventListener("cancel", function () { ui.modal = null; });
    dialog.addEventListener("close", function () { ui.modal = null; });
    dialog.addEventListener("click", function (event) {
      if (event.target === dialog) {
        ui.modal = null;
        dialog.close();
      }
    });
    if (typeof dialog.showModal === "function") {
      try { dialog.showModal(); } catch (err) { dialog.setAttribute("open", ""); }
    } else {
      dialog.setAttribute("open", "");
    }
  }

  /* ----------------------------------------------------------------------
   * Main render
   * -------------------------------------------------------------------- */

  function render() {
    const today = todayStr();
    Core.cleanupOld(state, today);
    let route = parseRoute();

    if (route === "practice" && (!state.active || state.active.finished)) {
      const target = state.active && state.active.finished ? "complete" : "home";
      setHashSilently(target);
      route = target;
    }
    if (route === "complete" && (!state.active || !state.active.finished)) {
      setHashSilently("home");
      route = "home";
    }

    if (route !== "practice") ui.selected.clear();

    let body;
    if (route === "practice") body = renderPractice(today);
    else if (route === "complete") body = renderComplete(today);
    else if (route === "mistakes") body = renderMistakes();
    else if (route === "confusions") body = renderConfusions();
    else if (route === "exam") {
      if (!state.exam) body = renderExamSetup();
      else if (state.exam.submitted) body = renderExamResult();
      else body = renderExamRun();
    }
    else body = renderHome(today);

    app.innerHTML = body + renderModal(today);
    app.querySelectorAll("textarea[data-confusion-note]").forEach(growTextarea);
    syncDialog();
    ui.lastRoute = route;
  }

  /* ----------------------------------------------------------------------
   * Actions
   * -------------------------------------------------------------------- */

  function scrollToTop() {
    window.scrollTo({ top: 0, behavior: "auto" });
  }

  function revealFeedback() {
    window.requestAnimationFrame(function () {
      const el = app.querySelector(".feedback");
      if (!el) return;
      const rect = el.getBoundingClientRect();
      if (rect.bottom > window.innerHeight - 24) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  function handlePrimary() {
    const today = todayStr();
    const stats = Core.homeStats(state, BANK, today);
    if (stats.cta === "resume") {
      navigate("practice");
      return;
    }
    if (stats.cta === "complete") {
      navigate("complete");
      return;
    }
    if (stats.cta === "empty") return;
    const session = Core.startDaily(state, BANK, today);
    if (!session) {
      showToast("今天没有更多可练的题了");
      return;
    }
    ui.selected.clear();
    resetHistory();
    saveState();
    navigate("practice");
  }

  function handleStartChapter(chapter) {
    if (state.active && !state.active.finished) state.active = null;
    const session = Core.startChapter(state, BANK, chapter, todayStr());
    if (!session) return;
    ui.modal = null;
    ui.selected.clear();
    resetHistory();
    saveState();
    navigate("practice");
  }

  function toggleOption(key) {
    const a = state.active;
    if (!a || !a.current || a.current.stage !== "answer") return;
    const q = QMAP.get(a.current.qid);
    if (!q || !q.options.some(function (o) { return o.key === key; })) return;
    if (q.type === "multiple") {
      if (ui.selected.has(key)) ui.selected.delete(key);
      else ui.selected.add(key);
    } else {
      ui.selected = new Set([key]);
    }
    render();
  }

  function handleSubmit() {
    const a = state.active;
    if (!a || !a.current || a.current.stage !== "answer") return;
    if (!ui.selected.size) return;
    const q = QMAP.get(a.current.qid);
    Core.submitCurrent(state, todayStr(), Array.from(ui.selected), q);
    ui.selected.clear();
    saveState();
    render();
    revealFeedback();
  }

  function handleDontKnow() {
    const a = state.active;
    if (!a || !a.current || a.current.stage !== "answer") return;
    Core.dontKnowCurrent(state, todayStr());
    ui.selected.clear();
    saveState();
    render();
    revealFeedback();
  }

  function afterAdvance() {
    ui.reviewPos = null;
    ui.selected.clear();
    saveState();
    if (state.active && state.active.finished) {
      ui.modal = null;
      navigate("complete");
      scrollToTop();
    } else {
      render();
      scrollToTop();
    }
  }

  function markMastered() {
    pushHistoryEntry();
    Core.masterCurrent(state, todayStr());
    afterAdvance();
  }

  function markAgain() {
    pushHistoryEntry();
    Core.againCurrent(state, todayStr());
    afterAdvance();
  }

  function continueWrong() {
    pushHistoryEntry();
    Core.continueAfterWrong(state);
    afterAdvance();
  }

  function handlePrevQuestion() {
    if (ui.reviewPos !== null) {
      if (ui.reviewPos > 0) ui.reviewPos -= 1;
      render();
      return;
    }
    if (!ui.history.length) {
      showToast("这是这一组的第一题");
      return;
    }
    ui.reviewPos = ui.history.length - 1;
    render();
    scrollToTop();
  }

  function handleNextQuestion() {
    if (ui.reviewPos === null) return;
    if (ui.reviewPos < ui.history.length - 1) ui.reviewPos += 1;
    else ui.reviewPos = null;
    render();
    scrollToTop();
  }

  /** 「学新题」：不受到期队列限制，直接随机开一组没做过的题 */
  function handleStartFresh() {
    // 允许随时换一组：当前未完成的那组直接放弃（已答的题已经存进进度里）
    if (state.active && !state.active.finished) state.active = null;
    let session = null;
    try {
      session = Core.startFresh(state, BANK, todayStr(), Core.dailyTarget(state));
    } catch (err) {
      session = null;
    }
    if (!session) {
      showToast("没有没做过的新题了，去章节里挑一组复习吧");
      return;
    }
    ui.selected.clear();
    resetHistory();
    saveState();
    navigate("practice");
    scrollToTop();
  }

  function handlePracticeMore() {
    const a = state.active;
    if (!a || !a.finished) return;
    const today = todayStr();
    let session;
    if (a.kind === "chapter") session = Core.startChapter(state, BANK, a.chapter, today);
    else if (a.kind === "mistakes") session = Core.startMistakes(state, BANK, today);
    else if (a.kind === "fresh") session = Core.startFresh(state, BANK, today, Core.dailyTarget(state));
    else session = Core.startDaily(state, BANK, today);
    if (!session) {
      showToast("今天没有更多可练的题了");
      return;
    }
    ui.selected.clear();
    resetHistory();
    saveState();
    navigate("practice");
    scrollToTop();
  }

  function handleStartMistakes() {
    if (state.active && !state.active.finished) {
      navigate("practice");
      return;
    }
    const session = Core.startMistakes(state, BANK, todayStr());
    if (!session) {
      showToast("现在还没有易错题，先去练几题吧");
      return;
    }
    ui.selected.clear();
    resetHistory();
    saveState();
    navigate("practice");
    scrollToTop();
  }

  function handleConfusionToggle(qid) {
    if (!QMAP.has(qid)) return;
    if (ui.confusionSelected.has(qid)) ui.confusionSelected.delete(qid);
    else ui.confusionSelected.add(qid);
    if (ui.modal && ui.modal.type === "confusionAdd") {
      refreshConfusionPickUI();
      return;
    }
    render();
  }

  function refreshConfusionPickUI() {
    const results = document.getElementById("confusion-search-results");
    if (results) results.innerHTML = confusionSearchResultsHTML();
    const picked = ui.confusionSelected.size;
    const countNode = app.querySelector("[data-fc-picked-count]");
    if (countNode) countNode.textContent = String(picked);
    const chips = app.querySelector(".fc-picked-chips");
    if (chips) {
      chips.innerHTML = Array.from(ui.confusionSelected).map(function (id) {
        const item = QMAP.get(id);
        if (!item) return "";
        const text = item.stem.replace(/\s+/g, " ").trim();
        return '<span class="fc-picked-chip">' + esc(text.length > 26 ? text.slice(0, 26) + "…" : text) + "</span>";
      }).join("");
    }
    const btn = app.querySelector('[data-action="confusion-create"]');
    if (btn) {
      btn.disabled = picked === 0;
      btn.innerHTML = "创建我的辨析组" + (picked ? "（" + picked + " 题）" : "") + icon("arrow");
    }
  }

  function openFeedbackConfusion(qid) {
    if (!confusionGroupsForQuestion(qid).length) {
      openConfusionAdd(qid);
      return;
    }
    ui.modal = { type: "confusion", qid: qid };
    render();
  }

  function openConfusionAdd(qid) {
    ui.confusionQuery = "";
    ui.confusionSelected = new Set(qid && QMAP.has(qid) ? [qid] : []);
    ui.modal = { type: "confusionAdd", qid: qid || null };
    render();
  }

  function growTextarea(el) {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.max(52, el.scrollHeight) + "px";
  }

  function handleConfusionCreate() {
    const fromFeedback = ui.modal && ui.modal.type === "confusionAdd" ? ui.modal.qid : null;
    const ids = Array.from(ui.confusionSelected).filter(function (id) { return QMAP.has(id); });
    if (!ids.length) {
      showToast("先在搜索结果里选几道题");
      return;
    }
    const first = QMAP.get(ids[0]);
    let base = first.stem.replace(/[（()）\s]+/g, " ").replace(/[？?。!！]+$/g, "").trim();
    if (base.length > 18) base = base.slice(0, 18) + "…";
    const id = "custom-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    const group = {
      id: id,
      title: ids.length > 1 ? base + " 等 " + ids.length + " 题" : base,
      questionIds: ids,
      createdAt: new Date().toISOString(),
    };
    state.confusions.customGroups.unshift(group);
    ui.confusionFilter = "custom";
    ui.confusionQuery = "";
    ui.confusionSelected.clear();
    saveState();
    const focusQid = fromFeedback && QMAP.has(fromFeedback) ? fromFeedback : ids[0];
    if (fromFeedback) {
      // 从答题反馈打开时，创建完直接展示对比并聚焦备注，不打断当前练习。
      ui.modal = { type: "confusion", qid: focusQid };
    }
    render();
    showToast("已创建我的辨析组，可以写备注了");
    window.requestAnimationFrame(function () {
      const note = app.querySelector('[data-confusion-note="' + id + '"]');
      if (note) {
        note.focus({ preventScroll: true });
        note.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  function handleStartExam() {
    const chapter = ui.examChapter === "all" ? null : Number(ui.examChapter);
    const available = chapter == null
      ? BANK.questions.length
      : BANK.questions.filter(function (q) { return q.chapter === chapter; }).length;
    const preset = EXAM_PRESETS.find(function (p) { return p.count === ui.examCount; }) || EXAM_PRESETS[2];
    if (preset.count > available) {
      showToast("这个范围没有足够的题，请调小题量");
      return;
    }
    const exam = Core.startExam(state, BANK, {
      count: preset.count,
      minutes: preset.minutes,
      chapter: chapter,
    }, Date.now());
    if (!exam) return;
    ui.examResultFilter = "wrong";
    saveState();
    navigate("exam");
    scrollToTop();
  }

  function handleExamSelect(key) {
    const exam = state.exam;
    if (!exam || exam.submitted) return;
    const qid = exam.questions[exam.index];
    Core.toggleExamAnswer(state, BANK, qid, key);
    saveState();
    render();
  }

  function moveExamTo(index) {
    if (!state.exam || state.exam.submitted) return;
    Core.setExamIndex(state, index);
    saveState();
    render();
    scrollToTop();
  }

  function handleExamRetry() {
    Core.abandonExam(state);
    ui.examResultFilter = "wrong";
    saveState();
    render();
    scrollToTop();
  }

  function tickExamClock() {
    const exam = state.exam;
    if (!exam || exam.submitted) return;
    const remaining = Core.examRemainingMs(exam, Date.now());
    if (remaining <= 0) {
      finalizeExamByTimeout();
      return;
    }
    const text = formatClock(remaining);
    const timer = document.getElementById("exam-timer");
    if (timer) {
      timer.textContent = text;
      const box = timer.closest(".exam-clock-box");
      if (box) box.classList.toggle("is-urgent", remaining <= 5 * 60 * 1000);
    }
    const banner = document.querySelector(".exam-banner-time");
    if (banner) banner.textContent = text;
  }

  function finalizeExamByTimeout() {
    if (!state.exam || state.exam.submitted) return;
    Core.submitExam(state, BANK, Date.now());
    ui.examResultFilter = "wrong";
    ui.modal = null;
    saveState();
    if (parseRoute() === "exam") {
      render();
      scrollToTop();
    } else {
      navigate("exam");
      scrollToTop();
    }
    showToast("时间到，已自动交卷");
  }

  function handleEndSession() {
    Core.endActive(state, todayStr());
    ui.selected.clear();
    saveState();
    navigate("home");
    scrollToTop();
  }

  function confirmModalAction() {
    if (ui.modal.type !== "confirm") return;
    const kind = ui.modal.kind;
    if (kind === "reset") {
      state = freshState();
      saveState();
      ui.modal = null;
      ui.selected.clear();
      navigate("home");
      showToast("学习记录已清空");
    } else if (kind === "submit-exam") {
      if (!state.exam || state.exam.submitted) {
        ui.modal = null;
        render();
        return;
      }
      ui.modal = null;
      Core.submitExam(state, BANK, Date.now());
      ui.examResultFilter = "wrong";
      saveState();
      render();
      scrollToTop();
      showToast("已交卷");
    } else if (kind === "abandon-exam") {
      Core.abandonExam(state);
      ui.modal = null;
      ui.examResultFilter = "wrong";
      saveState();
      navigate("exam");
      scrollToTop();
      showToast("已放弃本次模拟考试");
    } else if (kind === "delete-confusion") {
      const id = ui.modal.groupId;
      state.confusions.customGroups = state.confusions.customGroups.filter(function (group) { return group.id !== id; });
      delete state.confusions.notes[id];
      ui.modal = null;
      saveState();
      render();
      showToast("已删除我的辨析组");
    } else if (kind === "import-backup") {
      const incoming = ui.pendingImport;
      ui.pendingImport = null;
      ui.modal = null;
      if (!incoming) {
        render();
        return;
      }
      state = normalizeState(incoming) || freshState();
      ui.selected.clear();
      ui.confusionSelected.clear();
      ui.confusionQuery = "";
      saveState();
      render();
      scrollToTop();
      showToast("备份已导入");
    } else {
      Core.endActive(state, todayStr());
      ui.modal = null;
      ui.selected.clear();
      saveState();
      render();
      scrollToTop();
    }
  }

  function handleAction(target) {
    const action = target.dataset.action;
    switch (action) {
      case "primary-cta": handlePrimary(); break;
      case "open-chapter": ui.modal = { type: "chapter", chapter: Number(target.dataset.chapter) }; render(); break;
      case "open-help": ui.modal = { type: "help" }; render(); break;
      case "sync-now": handleSyncNow(); break;
      case "mistake-filter": ui.mistakeFilter = target.dataset.filter || "all"; render(); break;
      case "start-mistakes": handleStartMistakes(); break;
      case "confusion-filter": ui.confusionFilter = target.dataset.filter || "all"; render(); break;
      case "confusion-toggle-pick": handleConfusionToggle(target.dataset.qid); break;
      case "confusion-clear-picked":
        ui.confusionSelected.clear();
        if (ui.modal && ui.modal.type === "confusionAdd") refreshConfusionPickUI();
        else render();
        break;
      case "confusion-create": handleConfusionCreate(); break;
      case "feedback-confusion-open": openFeedbackConfusion(target.dataset.qid); break;
      case "feedback-confusion-add": openConfusionAdd(target.dataset.qid); break;
      case "confusion-delete": ui.modal = { type: "confirm", kind: "delete-confusion", groupId: target.dataset.group }; render(); break;
      case "exam-preset": ui.examCount = Number(target.dataset.count); render(); break;
      case "start-exam": handleStartExam(); break;
      case "exam-select-option": handleExamSelect(target.dataset.key); break;
      case "exam-prev": moveExamTo((state.exam ? state.exam.index : 0) - 1); break;
      case "exam-next": moveExamTo((state.exam ? state.exam.index : 0) + 1); break;
      case "exam-goto": moveExamTo(Number(target.dataset.index)); break;
      case "exam-submit-request": ui.modal = { type: "confirm", kind: "submit-exam" }; render(); break;
      case "abandon-exam": ui.modal = { type: "confirm", kind: "abandon-exam" }; render(); break;
      case "exam-result-filter": ui.examResultFilter = target.dataset.filter || "wrong"; render(); break;
      case "exam-retry": handleExamRetry(); break;
      case "close-modal": {
        const dialog = target.closest("dialog");
        ui.modal = null;
        if (dialog) dialog.close();
        break;
      }
      case "start-chapter": handleStartChapter(Number(target.dataset.chapter)); break;
      case "resume-current": navigate("practice"); break;
      case "select-option": toggleOption(target.dataset.key); break;
      case "submit-answer": handleSubmit(); break;
      case "dont-know": handleDontKnow(); break;
      case "mark-mastered": markMastered(); break;
      case "mark-again": markAgain(); break;
      case "continue-wrong": continueWrong(); break;
      case "exit-practice": ui.reviewPos = null; navigate("home"); break;
      case "end-active": ui.modal = { type: "confirm", kind: "end-session" }; render(); break;
      case "ask-reset": ui.modal = { type: "confirm", kind: "reset" }; render(); break;
      case "export-backup": handleExportBackup(); break;
      case "export-backup-text": handleExportBackupText(); break;
      case "copy-backup-text": handleCopyBackupText(); break;
      case "backup-chunk-prev": handleBackupChunkStep(-1); break;
      case "backup-chunk-next": handleBackupChunkStep(1); break;
      case "import-backup-text": handleImportBackupText(); break;
      case "import-backup": handleImportPick(); break;
      case "target-dec": handleTargetChange(-5); break;
      case "target-inc": handleTargetChange(5); break;
      case "confirm-modal": confirmModalAction(); break;
      case "end-session": handleEndSession(); break;
      case "practice-more": handlePracticeMore(); break;
      case "start-fresh": handleStartFresh(); break;
      case "prev-question": handlePrevQuestion(); break;
      case "next-question": handleNextQuestion(); break;
      default: break;
    }
  }

  app.addEventListener("click", function (event) {
    const target = event.target.closest("[data-action]");
    if (!target || target.disabled) return;
    event.preventDefault();
    handleAction(target);
  });

  app.addEventListener("change", function (event) {
    if (!event.target) return;
    if (event.target.id === "exam-chapter") {
      ui.examChapter = event.target.value;
      render();
      return;
    }
    if (event.target.id === "backup-file") {
      const file = event.target.files && event.target.files[0];
      handleImportFile(file);
    }
  });

  app.addEventListener("input", function (event) {
    const target = event.target;
    if (!target) return;
    if (target.id === "confusion-search") {
      ui.confusionQuery = target.value;
      const box = document.getElementById("confusion-search-results");
      if (box) box.innerHTML = confusionSearchResultsHTML();
      return;
    }
    if (target.matches && target.matches("[data-confusion-note]")) {
      const id = target.dataset.confusionNote;
      state.confusions.notes[id] = target.value;
      growTextarea(target);
      saveState();
    }
  });

  document.addEventListener("keydown", function (event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (app.querySelector("dialog.modal[open]")) return;
    const tag = event.target && event.target.tagName;
    if (tag === "BUTTON" || tag === "A" || tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    const route = parseRoute();
    if (route === "exam") {
      const exam = state.exam;
      if (!exam || exam.submitted) return;
      const q = QMAP.get(exam.questions[exam.index]);
      if (!q) return;
      const k = String(event.key).toUpperCase();
      let key = null;
      if (/^[A-D]$/.test(k)) key = k;
      else if (/^[1-4]$/.test(k)) key = "ABCD"["1234".indexOf(k)];
      if (key && q.options.some(function (o) { return o.key === key; })) {
        event.preventDefault();
        handleExamSelect(key);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        moveExamTo(exam.index - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        moveExamTo(exam.index + 1);
      }
      return;
    }
    if (route !== "practice" || !state.active || state.active.finished) return;
    if (ui.reviewPos !== null) {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        handlePrevQuestion();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        handleNextQuestion();
      }
      return;
    }
    const cur = state.active.current;
    if (!cur) return;
    const q = QMAP.get(cur.qid);
    if (!q) return;
    if (cur.stage === "answer") {
      let key = null;
      const k = String(event.key).toUpperCase();
      if (/^[A-D]$/.test(k)) key = k;
      else if (/^[1-4]$/.test(k)) key = "ABCD"["1234".indexOf(k)];
      if (key && q.options.some(function (o) { return o.key === key; })) {
        event.preventDefault();
        toggleOption(key);
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        handlePrevQuestion();
        return;
      }
      if (event.key === "Enter" && ui.selected.size) {
        event.preventDefault();
        handleSubmit();
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (cur.correct) markMastered();
      else continueWrong();
    }
  });

  window.addEventListener("hashchange", function () {
    ui.modal = null;
    render();
    scrollToTop();
  });

  window.addEventListener("focus", syncTick);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) syncTick();
  });

  if (!window.location.hash || !/^#\/(home|practice|complete|mistakes|confusions|exam)$/.test(window.location.hash)) {
    setHashSilently("home");
  }
  // 复习间隔规则升级：把旧数据里“已经很会”的题一次性放宽。
  const requeued = Core.migrateIntervals(state, todayStr());
  if (requeued > 0) {
    saveState();
    window.setTimeout(function () {
      showToast("已按新的复习间隔，重新排了 " + requeued + " 道做过的题");
    }, 900);
  }
  render();
  window.setInterval(tickExamClock, 500);
  if (CAN_SYNC) {
    initSync();
    window.setInterval(syncTick, 5000);
  }
})();
