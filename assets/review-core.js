/* Pure state and scheduling logic for 知新 · 期末刷题.
 * Works in the browser (window.ReviewCore) and in Node (module.exports) for tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.ReviewCore = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const VERSION = 1;
  /** 每日题量可调：默认 15，范围 5–60，步进 5。 */
  const DAILY_TARGET = 15;
  const DAILY_TARGET_MIN = 5;
  const DAILY_TARGET_MAX = 60;

  function clampTarget(value) {
    const raw = Number(value);
    if (!Number.isFinite(raw)) return DAILY_TARGET;
    const rounded = Math.round(raw / 5) * 5;
    return Math.max(DAILY_TARGET_MIN, Math.min(DAILY_TARGET_MAX, rounded));
  }

  function dailyTarget(state) {
    if (!state || !state.settings) return DAILY_TARGET;
    return clampTarget(state.settings.dailyTarget);
  }

  function setDailyTarget(state, value) {
    if (!state.settings) state.settings = {};
    state.settings.dailyTarget = clampTarget(value);
    return state.settings.dailyTarget;
  }

  const SECONDS_PER_QUESTION = 40;
  // 连续答对越多次，间隔拉得越长；到 60 天基本只做期末前最后一次回顾。
  const INTERVALS = [1, 3, 7, 15, 30, 60];
  const MAX_STREAK = INTERVALS.length;
  // 旧版最长只有 14 天，升级后要按「连续答对次数」把所有做过的题重新排一遍。
  // v3：已经做过的题也重算，既把过长的间隔收回，也把该拉长的拉长。
  const INTERVAL_VERSION = 3;

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  /** Local calendar date, deliberately NOT toISOString() (which is UTC). */
  function dateStr(value) {
    const d = value instanceof Date ? value : new Date();
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
  }

  function parseDate(s) {
    const bits = String(s).split("-").map(Number);
    return new Date(bits[0], (bits[1] || 1) - 1, bits[2] || 1, 12, 0, 0, 0);
  }

  function addDays(s, days) {
    const d = parseDate(s);
    d.setDate(d.getDate() + days);
    return dateStr(d);
  }

  function startOfWeek(s) {
    const d = parseDate(s);
    const day = d.getDay(); // Sunday = 0
    const delta = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + delta);
    return dateStr(d);
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function createState() {
    return {
      version: VERSION,
      createdAt: nowIso(),
      progress: {},
      active: null,
      days: {},
      settings: { dailyTarget: DAILY_TARGET },
      exam: null,
      examHistory: [],
      confusions: { customGroups: [], notes: {} },
    };
  }

  function ensureDay(state, today) {
    if (!state.days[today]) {
      state.days[today] = {
        primary: 0,
        correctPrimary: 0,
        retries: 0,
        answers: 0,
        correctAnswers: 0,
      };
    }
    return state.days[today];
  }

  function ensureProgress(state, qid) {
    let p = state.progress[qid];
    if (!p) {
      p = {
        seen: false,
        attempts: 0,
        totalReviews: 0,
        correctCount: 0,
        streak: 0,
        intervalDays: 0,
        due: null,
        lastReviewedAt: null,
        lastResult: null,
        needsReview: false,
        lapses: 0,
        wrongPicks: {},
        missedPicks: {},
        dontKnowCount: 0,
        againCount: 0,
      };
      state.progress[qid] = p;
    } else {
      if (!p.wrongPicks || typeof p.wrongPicks !== "object") p.wrongPicks = {};
      if (!p.missedPicks || typeof p.missedPicks !== "object") p.missedPicks = {};
      if (!Number.isFinite(p.dontKnowCount)) p.dontKnowCount = 0;
      if (!Number.isFinite(p.againCount)) p.againCount = 0;
    }
    return p;
  }

  function isUnseen(progress) {
    return !progress || !progress.seen;
  }

  function isDue(progress, today) {
    return !!(progress && progress.seen && progress.due && progress.due <= today);
  }

  function countDue(state, bank, today) {
    let n = 0;
    for (const q of bank.questions) {
      if (isDue(state.progress[q.id], today)) n += 1;
    }
    return n;
  }

  function countUnseen(state, bank) {
    let n = 0;
    for (const q of bank.questions) {
      if (isUnseen(state.progress[q.id])) n += 1;
    }
    return n;
  }

  /** 连续答对这么多次就算「已经很熟」，不该天天占位 */
  const FAMILIAR_STREAK = 4;
  /** 熟题在每日队列里最多占 1/4，其余位置留给该认真看的题和新题 */
  const FAMILIAR_SHARE = 4;

  /**
   * 每日队列：需要认真复习的到期题优先 → 新题补足 → 已经很熟的题只留极少数。
   * 熟题排在队列末尾，随时可以结束这一组，不必等它出现。
   */
  function buildDailyQueue(state, bank, today) {
    const day = ensureDay(state, today);
    const target = dailyTarget(state);
    const need = day.primary < target ? target - day.primary : target;
    const weakDue = [];
    const familiarDue = [];
    const fresh = [];
    bank.questions.forEach(function (q, index) {
      const p = state.progress[q.id];
      if (isUnseen(p)) {
        fresh.push({ id: q.id, index: index });
        return;
      }
      if (!isDue(p, today)) return;
      const item = {
        id: q.id,
        index: index,
        due: p.due,
        weak: p.needsReview ? 0 : 1,
        interval: p.intervalDays || 0,
        streak: p.streak || 0,
      };
      if (item.streak >= FAMILIAR_STREAK) familiarDue.push(item);
      else weakDue.push(item);
    });
    function byDue(a, b) {
      return (
        String(a.due).localeCompare(String(b.due)) ||
        a.weak - b.weak ||
        a.interval - b.interval ||
        a.index - b.index
      );
    }
    weakDue.sort(byDue);
    familiarDue.sort(byDue);
    const familiarQuota = Math.max(1, Math.ceil(need / FAMILIAR_SHARE));
    const result = weakDue.slice(0, need).map(function (x) { return x.id; });
    const freshTake = fresh.slice(0, Math.max(0, need - result.length));
    result.push.apply(result, freshTake.map(function (x) { return x.id; }));
    if (result.length < need) {
      const familiarTake = familiarDue.slice(0, Math.min(familiarDue.length, familiarQuota));
      result.push.apply(result, familiarTake.map(function (x) { return x.id; }));
    }
    if (result.length < need && familiarQuota > 0) {
      const extra = familiarDue.slice(familiarQuota, familiarQuota + (need - result.length));
      result.push.apply(result, extra.map(function (x) { return x.id; }));
    }
    return result;
  }

  /** 随机挑还没做过的新题，尽量跨章节摊开 */
  function pickFresh(state, bank, size) {
    const byChapter = new Map();
    bank.questions.forEach(function (q) {
      if (!isUnseen(state.progress[q.id])) return;
      if (!byChapter.has(q.chapter)) byChapter.set(q.chapter, []);
      byChapter.get(q.chapter).push(q.id);
    });
    const chapterIds = Array.from(byChapter.keys()).sort();
    const picked = [];
    let guard = 0;
    while (picked.length < size && guard < 10000) {
      let added = false;
      for (let i = 0; i < chapterIds.length; i += 1) {
        const list = byChapter.get(chapterIds[i]);
        if (!list.length) continue;
        const at = Math.floor(Math.random() * list.length);
        picked.push(list.splice(at, 1)[0]);
        added = true;
        if (picked.length >= size) break;
      }
      if (!added) break;
      guard += 1;
    }
    return picked;
  }

  function newActive(kind, today, ids, extra) {
    const base = {
      kind: kind,
      date: today,
      queue: ids.slice(),
      cursor: 0,
      retryQueue: [],
      current: null,
      primaryDone: 0,
      primaryCorrect: 0,
      retryDone: 0,
      lapsed: [],
      startedAt: nowIso(),
      finished: false,
      finishedAt: null,
      summary: null,
    };
    if (extra) Object.assign(base, extra);
    return base;
  }

  function startDaily(state, bank, today) {
    if (state.active && !state.active.finished) {
      throw new Error("已有一组练习尚未结束");
    }
    const ids = buildDailyQueue(state, bank, today);
    if (!ids.length) return null;
    ensureDay(state, today);
    state.active = newActive("daily", today, ids);
    loadNextPrimary(state);
    return state.active;
  }

  function startChapter(state, bank, chapter, today) {
    if (state.active && !state.active.finished) {
      throw new Error("已有一组练习尚未结束");
    }
    const ids = bank.questions.filter(function (q) { return q.chapter === chapter; })
      .sort(function (a, b) { return a.order - b.order; })
      .map(function (q) { return q.id; });
    if (!ids.length) return null;
    ensureDay(state, today);
    const info = bank.chapters.find(function (c) { return c.id === chapter; });
    state.active = newActive("chapter", today, ids, {
      chapter: chapter,
      chapterTitle: info ? info.fullTitle : "第" + chapter + "章",
    });
    loadNextPrimary(state);
    return state.active;
  }

  /** 主动学新题：随机挑一组还没做过的题，不管今天到期什么 */
  function startFresh(state, bank, today, size) {
    if (state.active && !state.active.finished) {
      throw new Error("已有一组练习尚未结束");
    }
    const limit = Math.max(DAILY_TARGET_MIN, Math.min(DAILY_TARGET_MAX, Math.round(size || dailyTarget(state))));
    const ids = pickFresh(state, bank, limit);
    if (!ids.length) return null;
    ensureDay(state, today);
    state.active = newActive("fresh", today, ids);
    loadNextPrimary(state);
    return state.active;
  }

  function loadNextPrimary(state) {
    const a = state.active;
    if (!a) return;
    if (a.cursor < a.queue.length) {
      a.current = {
        qid: a.queue[a.cursor],
        isRetry: false,
        stage: "answer",
        submitted: [],
        correct: null,
        scheduled: false,
        dontKnow: false,
      };
      a.cursor += 1;
    }
  }

  function loadNext(state) {
    const a = state.active;
    a.current = null;
    if (a.cursor < a.queue.length) {
      a.current = {
        qid: a.queue[a.cursor],
        isRetry: false,
        stage: "answer",
        submitted: [],
        correct: null,
        scheduled: false,
        dontKnow: false,
      };
      a.cursor += 1;
    } else if (a.retryQueue.length) {
      a.current = {
        qid: a.retryQueue.shift(),
        isRetry: true,
        stage: "answer",
        submitted: [],
        correct: null,
        scheduled: false,
        dontKnow: false,
      };
    } else {
      finishActive(state);
    }
  }

  function finishActive(state) {
    const a = state.active;
    a.current = null;
    a.finished = true;
    a.finishedAt = nowIso();
    a.summary = {
      completed: a.primaryDone,
      correct: a.primaryCorrect,
      wrong: a.primaryDone - a.primaryCorrect,
      retries: a.retryDone,
      lapsed: a.lapsed.length,
      queueLength: a.queue.length,
    };
  }

  function sameSet(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
    return true;
  }

  function uniqueSorted(arr) {
    return Array.from(new Set(arr)).sort();
  }

  function scheduleCorrect(progress, today) {
    progress.seen = true;
    progress.streak = Math.min((progress.streak || 0) + 1, MAX_STREAK);
    progress.intervalDays = INTERVALS[progress.streak - 1];
    progress.due = addDays(today, progress.intervalDays);
    progress.needsReview = false;
  }

  function scheduleLapse(progress, today) {
    progress.seen = true;
    progress.streak = 0;
    progress.intervalDays = 1;
    progress.due = addDays(today, 1);
    progress.needsReview = true;
    progress.lapses = (progress.lapses || 0) + 1;
  }

  /**
   * 一次性迁移：旧版最长间隔只有 14 天，连续答对 4 次以上的题会反复出现。
   * 升级后把这些题直接放宽到 30 天起，其余题按新表重算。
   */
  function migrateIntervals(state, today) {
    if (!state.settings) state.settings = {};
    if (state.settings.intervalVersion >= INTERVAL_VERSION) return 0;
    let changed = 0;
    Object.keys(state.progress || {}).forEach(function (qid) {
      const p = state.progress[qid];
      if (!p || !p.seen) return;
      const streak = Math.max(1, Math.min(p.streak || 0, MAX_STREAK));
      const target = INTERVALS[streak - 1];
      let base = today;
      if (p.lastReviewedAt) {
        const reviewed = new Date(p.lastReviewedAt);
        if (!Number.isNaN(reviewed.getTime())) base = dateStr(reviewed);
      }
      // 只在间隔确实变了（或原来没排期）时重排 due，避免无谓地挪动正常的排期。
      if (p.intervalDays !== target || !p.due) {
        p.intervalDays = target;
        p.due = addDays(base, target);
        changed += 1;
      }
    });
    state.settings.intervalVersion = INTERVAL_VERSION;
    return changed;
  }

  function addLapsed(a, qid) {
    if (a.lapsed.indexOf(qid) === -1) a.lapsed.push(qid);
  }

  /**
   * Submit the currently displayed question. The answer is saved immediately:
   * a correct answer advances the interval (and can still be sent back with
   * "再复习"), while a wrong answer is lapsed to tomorrow and appended to the
   * end-of-session retry queue.
   */
  function submitCurrent(state, today, selected, q) {
    const a = state.active;
    if (!a || !a.current || a.current.stage !== "answer") throw new Error("当前没有可提交的题目");
    const cur = a.current;
    if (!q) throw new Error("missing question for submit");
    const picked = uniqueSorted((selected || []).map(String));
    const correct = sameSet(picked, q.answer.slice().sort());
    const p = ensureProgress(state, cur.qid);
    const day = ensureDay(state, today);
    p.seen = true;
    p.attempts += 1;
    p.totalReviews = (p.totalReviews || 0) + 1;
    p.lastReviewedAt = nowIso();
    p.lastResult = correct ? "correct" : "wrong";
    if (correct) p.correctCount += 1;
    day.answers += 1;
    if (correct) day.correctAnswers += 1;
    if (!cur.isRetry) {
      a.primaryDone += 1;
      day.primary += 1;
      if (correct) {
        a.primaryCorrect += 1;
        day.correctPrimary += 1;
      }
    } else {
      a.retryDone += 1;
      day.retries += 1;
    }
    cur.stage = "feedback";
    cur.submitted = picked;
    cur.correct = correct;
    cur.scheduled = true;
    cur.dontKnow = false;
    if (correct) {
      scheduleCorrect(p, today);
    } else {
      const correctSet = new Set(q.answer);
      const pickedSet = new Set(picked);
      for (const key of picked) {
        if (!correctSet.has(key)) p.wrongPicks[key] = (p.wrongPicks[key] || 0) + 1;
      }
      for (const key of q.answer) {
        if (!pickedSet.has(key)) p.missedPicks[key] = (p.missedPicks[key] || 0) + 1;
      }
      scheduleLapse(p, today);
      addLapsed(a, cur.qid);
      a.retryQueue.push(cur.qid);
    }
    return cur;
  }

  /**
   * "不会": reveal the answer without choosing an option. It is treated like a
   * lapse for scheduling: tomorrow's review is booked and the question is added
   * to the end of this round, but it is recorded as "unknown" rather than an
   * incorrectly selected answer.
   */
  function dontKnowCurrent(state, today) {
    const a = state.active;
    if (!a || !a.current || a.current.stage !== "answer") throw new Error("当前没有可作答的题目");
    const cur = a.current;
    const p = ensureProgress(state, cur.qid);
    const day = ensureDay(state, today);
    p.seen = true;
    p.attempts += 1;
    p.totalReviews = (p.totalReviews || 0) + 1;
    p.lastReviewedAt = nowIso();
    p.lastResult = "unknown";
    p.dontKnowCount = (p.dontKnowCount || 0) + 1;
    day.answers += 1;
    if (!cur.isRetry) {
      a.primaryDone += 1;
      day.primary += 1;
    } else {
      a.retryDone += 1;
      day.retries += 1;
    }
    cur.stage = "feedback";
    cur.submitted = [];
    cur.correct = false;
    cur.dontKnow = true;
    cur.scheduled = true;
    scheduleLapse(p, today);
    addLapsed(a, cur.qid);
    a.retryQueue.push(cur.qid);
    return cur;
  }

  /** "会了": only available after a correct submission. */
  function masterCurrent(state, today) {
    const a = state.active;
    const cur = a && a.current;
    if (!cur || cur.stage !== "feedback" || !cur.correct) throw new Error("只有答对的题才能标记为会了");
    loadNext(state);
  }

  /** "再复习": a correct answer can still be deliberately sent back to review. */
  function againCurrent(state, today) {
    const a = state.active;
    const cur = a && a.current;
    if (!cur || cur.stage !== "feedback" || !cur.correct) throw new Error("当前没有可标记为再复习的正确反馈");
    // The correct interval was written on submit; choosing "再复习" overrides
    // it immediately and sends the question to the end of this session.
    const p = ensureProgress(state, cur.qid);
    p.againCount = (p.againCount || 0) + 1;
    scheduleLapse(p, today);
    addLapsed(a, cur.qid);
    a.retryQueue.push(cur.qid);
    loadNext(state);
  }

  /** Continue after a wrong answer or "不会"; it is already scheduled and re-queued. */
  function continueAfterWrong(state) {
    const a = state.active;
    const cur = a && a.current;
    if (!cur || cur.stage !== "feedback" || cur.correct) {
      throw new Error("只有答错反馈可以走自动继续");
    }
    loadNext(state);
  }

  /**
   * End/abandon the active session. Already answered questions keep their
   * progress (the answer and its next due date are written immediately on
   * submit, so closing on a feedback card cannot strand a question).
   */
  function endActive(state, today) {
    const a = state.active;
    if (!a) return;
    void today;
    state.active = null;
  }

  function cleanupOld(state, today) {
    if (state.active && state.active.finished && state.active.date !== today) {
      state.active = null;
    }
  }

  function weekDays(state, today) {
    const start = startOfWeek(today);
    const end = addDays(start, 6);
    let n = 0;
    Object.keys(state.days).forEach(function (d) {
      if (d >= start && d <= end && state.days[d].primary > 0) n += 1;
    });
    return n;
  }

  function homeStats(state, bank, today) {
    const day = ensureDay(state, today);
    const target = dailyTarget(state);
    let dueWeak = 0;
    let dueFamiliar = 0;
    bank.questions.forEach(function (q) {
      const p = state.progress[q.id];
      if (!isDue(p, today)) return;
      if ((p.streak || 0) >= FAMILIAR_STREAK) dueFamiliar += 1;
      else dueWeak += 1;
    });
    const due = dueWeak + dueFamiliar;
    const unseen = countUnseen(state, bank);
    const available = dueWeak + unseen;
    const remainingGoal = Math.max(0, target - day.primary);
    const need = remainingGoal > 0 ? remainingGoal : target;
    const batchSize = Math.min(need, available);
    const estimatedMinutes = batchSize ? Math.max(1, Math.round((batchSize * SECONDS_PER_QUESTION) / 60)) : 0;
    const a = state.active;
    let cta = "start";
    if (a && !a.finished) cta = "resume";
    else if (a && a.finished && a.date === today) cta = "complete";
    else if (available === 0) cta = "empty";
    else if (day.primary >= target) cta = "extra";
    else if (day.primary > 0) cta = "continue";
    return {
      today: today,
      primary: day.primary,
      target: target,
      due: due,
      dueWeak: dueWeak,
      dueFamiliar: dueFamiliar,
      unseen: unseen,
      available: available,
      batchSize: batchSize,
      estimatedMinutes: estimatedMinutes,
      goalReached: day.primary >= target,
      progressPercent: Math.min(100, Math.round((day.primary / Math.max(1, target)) * 100)),
      weekDays: weekDays(state, today),
      cta: cta,
    };
  }

  function answerText(q) {
    if (q.type === "judge") return q.answer[0] === "A" ? "正确" : "错误";
    return q.answer.map(function (key) {
      const opt = q.options.find(function (o) { return o.key === key; });
      return key + (opt ? " · " + opt.text : "");
    }).join("；");
  }

  function chapterStats(state, chapter, questions) {
    let seen = 0;
    let mastered = 0;
    for (const q of questions) {
      if (q.chapter !== chapter) continue;
      const p = state.progress[q.id];
      if (p && p.seen) seen += 1;
      if (p && p.seen && !p.needsReview && (p.streak || 0) >= 1) mastered += 1;
    }
    const total = questions.filter(function (q) { return q.chapter === chapter; }).length;
    return { total: total, seen: seen, mastered: mastered };
  }

  /** Questions that have ever been missed, answered "不会", or marked "再复习". */
  function mistakeEntries(state, bank) {
    const entries = [];
    bank.questions.forEach(function (q, index) {
      const p = state.progress[q.id];
      if (p && ((p.lapses || 0) > 0 || p.needsReview)) {
        entries.push({ id: q.id, index: index, progress: p });
      }
    });
    entries.sort(function (a, b) {
      const aOpen = a.progress.needsReview ? 0 : 1;
      const bOpen = b.progress.needsReview ? 0 : 1;
      return (
        aOpen - bOpen ||
        (b.progress.lapses || 0) - (a.progress.lapses || 0) ||
        String(a.progress.due || "9999-12-31").localeCompare(String(b.progress.due || "9999-12-31")) ||
        a.index - b.index
      );
    });
    return entries;
  }

  /**
   * A short mistake-focused review round: open (needsReview) items first, then
   * by lapse count. The list itself always keeps every mistake.
   */
  function startMistakes(state, bank, today, limit) {
    if (state.active && !state.active.finished) throw new Error("已有一组练习尚未结束");
    const entries = mistakeEntries(state, bank);
    if (!entries.length) return null;
    const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 15;
    const ids = entries.slice(0, max).map(function (entry) { return entry.id; });
    ensureDay(state, today);
    state.active = newActive("mistakes", today, ids);
    loadNextPrimary(state);
    return state.active;
  }

  /* --------------------------------------------------------------------
   * Mock exam: random paper, countdown, all-or-nothing multi-select scoring.
   * Exams are intentionally isolated from the spaced-repetition schedule.
   * ------------------------------------------------------------------ */

  function shuffledCopy(items, random) {
    const arr = items.slice();
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(random() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  function startExam(state, bank, options, nowMs, rng) {
    const opts = options || {};
    const random = typeof rng === "function" ? rng : Math.random;
    const count = Math.max(1, Math.floor(opts.count || 50));
    const minutes = Math.max(1, Math.floor(opts.minutes || 45));
    const chapter = opts.chapter == null || opts.chapter === "" ? null : Number(opts.chapter);
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const pool = bank.questions.filter(function (q) {
      return chapter == null || q.chapter === chapter;
    });
    if (!pool.length) return null;
    const picked = shuffledCopy(pool, random).slice(0, Math.min(count, pool.length));
    const exam = {
      id: "exam-" + now + "-" + Math.floor(random() * 1000000),
      createdAt: new Date(now).toISOString(),
      startedAt: now,
      endsAt: now + minutes * 60 * 1000,
      durationMinutes: minutes,
      requestedCount: count,
      scope: chapter == null ? "all" : "chapter",
      chapter: chapter,
      questions: picked.map(function (q) { return q.id; }),
      answers: {},
      index: 0,
      submitted: false,
      submittedAt: null,
      autoSubmitted: false,
      result: null,
    };
    state.exam = exam;
    return exam;
  }

  function toggleExamAnswer(state, bank, qid, key) {
    const exam = state.exam;
    if (!exam || exam.submitted) return;
    const q = bank.questions.find(function (item) { return item.id === qid; });
    if (!q || !q.options.some(function (opt) { return opt.key === key; })) return;
    let picked = (exam.answers[qid] || []).slice();
    if (q.type === "multiple") {
      picked = picked.indexOf(key) === -1
        ? picked.concat(key)
        : picked.filter(function (item) { return item !== key; });
      picked.sort();
    } else {
      picked = [key];
    }
    if (picked.length) exam.answers[qid] = picked;
    else delete exam.answers[qid];
  }

  function setExamIndex(state, index) {
    const exam = state.exam;
    if (!exam || exam.submitted) return 0;
    const next = Math.max(0, Math.min(exam.questions.length - 1, Math.floor(Number(index) || 0)));
    exam.index = next;
    return next;
  }

  function examRemainingMs(exam, nowMs) {
    if (!exam) return 0;
    return Math.max(0, exam.endsAt - (Number.isFinite(nowMs) ? nowMs : Date.now()));
  }

  function submitExam(state, bank, nowMs) {
    const exam = state.exam;
    if (!exam) return null;
    if (exam.submitted) return exam.result;
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const byType = {
      single: { correct: 0, total: 0 },
      multiple: { correct: 0, total: 0 },
      judge: { correct: 0, total: 0 },
    };
    let score = 0;
    let answered = 0;
    for (const qid of exam.questions) {
      const q = bank.questions.find(function (item) { return item.id === qid; });
      if (!q) continue;
      const picked = uniqueSorted((exam.answers[qid] || []).map(String));
      const correct = picked.length > 0 && sameSet(picked, q.answer.slice().sort());
      const bucket = byType[q.type] || (byType[q.type] = { correct: 0, total: 0 });
      bucket.total += 1;
      if (picked.length) answered += 1;
      if (correct) {
        score += 1;
        bucket.correct += 1;
      }
    }
    const total = exam.questions.length;
    const autoSubmitted = now >= exam.endsAt;
    const result = {
      score: score,
      total: total,
      answered: answered,
      unanswered: total - answered,
      byType: byType,
      durationSeconds: Math.max(0, Math.round((Math.min(now, exam.endsAt) - exam.startedAt) / 1000)),
      autoSubmitted: autoSubmitted,
      submittedAt: new Date(now).toISOString(),
    };
    exam.submitted = true;
    exam.submittedAt = result.submittedAt;
    exam.autoSubmitted = autoSubmitted;
    exam.result = result;
    if (!Array.isArray(state.examHistory)) state.examHistory = [];
    state.examHistory.unshift({
      id: exam.id,
      submittedAt: result.submittedAt,
      scope: exam.scope,
      chapter: exam.chapter,
      score: result.score,
      total: result.total,
      answered: result.answered,
      durationMinutes: exam.durationMinutes,
      durationSeconds: result.durationSeconds,
      autoSubmitted: autoSubmitted,
    });
    if (state.examHistory.length > 20) state.examHistory.length = 20;
    return result;
  }

  function abandonExam(state) {
    state.exam = null;
  }

  return {
    VERSION: VERSION,
    DAILY_TARGET: DAILY_TARGET,
    DAILY_TARGET_MIN: DAILY_TARGET_MIN,
    DAILY_TARGET_MAX: DAILY_TARGET_MAX,
    dailyTarget: dailyTarget,
    setDailyTarget: setDailyTarget,
    clampTarget: clampTarget,
    SECONDS_PER_QUESTION: SECONDS_PER_QUESTION,
    INTERVALS: INTERVALS,
    dateStr: dateStr,
    addDays: addDays,
    startOfWeek: startOfWeek,
    createState: createState,
    ensureDay: ensureDay,
    ensureProgress: ensureProgress,
    migrateIntervals: migrateIntervals,
    INTERVAL_VERSION: INTERVAL_VERSION,
    isUnseen: isUnseen,
    isDue: isDue,
    countDue: countDue,
    countUnseen: countUnseen,
    buildDailyQueue: buildDailyQueue,
    startDaily: startDaily,
    startChapter: startChapter,
    startFresh: startFresh,
    submitCurrent: submitCurrent,
    dontKnowCurrent: dontKnowCurrent,
    masterCurrent: masterCurrent,
    againCurrent: againCurrent,
    continueAfterWrong: continueAfterWrong,
    endActive: endActive,
    cleanupOld: cleanupOld,
    weekDays: weekDays,
    homeStats: homeStats,
    answerText: answerText,
    chapterStats: chapterStats,
    mistakeEntries: mistakeEntries,
    startMistakes: startMistakes,
    startExam: startExam,
    toggleExamAnswer: toggleExamAnswer,
    setExamIndex: setExamIndex,
    examRemainingMs: examRemainingMs,
    submitExam: submitExam,
    abandonExam: abandonExam,
  };
});
