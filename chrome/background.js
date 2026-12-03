(() => {
  // Orchestrates batch (date-range, multi-post) collection. This lives in
  // the background script, not the popup, because the popup closes as soon
  // as it loses focus — a multi-minute scrolling collection run must keep
  // going (and its progress must survive) independently of whether the
  // popup happens to be open. content.js owns the actual scrolling/reading
  // loop (it has the DOM); this script relays each extracted post to the
  // local ResearchWeave API and persists progress in storage so a reopened
  // popup can resynchronise even if this script was restarted meanwhile.
  //
  // Reliability rules (2026-10-27, after a batch froze on a researcher's PC
  // with the panel stuck on "Stop" for ten hours, surviving every restart
  // but a reinstall of the extension). The saved "running" state used to be
  // cleared only by a message from the content script, which dies silently
  // when its tab is closed, reloaded or discarded; Stop never cleared it; and
  // every handler waited behind one lock that a hung request could hold
  // forever. Now:
  //  - every batch has a runId; messages from an older run are ignored;
  //  - Stop always ends the run here, whether or not the tab answers;
  //  - no handler holds the state lock while waiting on the network, and
  //    every request to the app has a time limit;
  //  - a "running" state whose tab is gone, silent or stalled, or that
  //    survived a browser restart, is closed as "interrupted", keeping what
  //    was collected.
  const api = globalThis.browser ?? globalThis.chrome;
  const isFirefox = typeof globalThis.browser !== "undefined";
  const BASE_URL = "http://127.0.0.1:8765";
  const STATE_KEY = "rwBatchState";
  const SESSION_KEY = "rwBatchSessionRun";

  const API_TIMEOUT_MS = 30 * 1000;
  // One post with all its comments (and its media, when the collection
  // downloads it) is imported in one request.
  const IMPORT_TIMEOUT_MS = 3 * 60 * 1000;
  const PING_TIMEOUT_MS = 4 * 1000;
  const STOP_TIMEOUT_MS = 1500;
  // A tab that does not answer a ping is only treated as gone after sending
  // nothing for this long (a busy Facebook page can miss a ping).
  const UNREACHABLE_MS = 60 * 1000;
  // How long a start waits for the tab to confirm it began.
  const START_REPLY_TIMEOUT_MS = 10 * 1000;
  // A live tab that reports nothing for this long is treated as stalled. It
  // must exceed the longest single step content.js allows itself.
  const STALL_MS = 25 * 60 * 1000;
  // Right after a start, the tab may not have begun its loop yet.
  const START_GRACE_MS = 10 * 1000;

  // Automatic return (2026-12-03). In Chrome the tab running a batch can
  // leave the group feed in the middle of a run: a "back" step in the tab's
  // history (Facebook closing a dialog that way), or a click Facebook turns
  // into a page change. The page that ran the loop is then gone. Instead of
  // ending the run, the tab is taken back to the address the run started on
  // and the run goes on there: posts already collected are skipped and the
  // counters carry on. A post that was being collected when the tab left
  // twice is skipped, so one post cannot send the tab away for good. After
  // MAX_AUTO_RETURNS returns the run ends as "interrupted_left_page".
  const MAX_AUTO_RETURNS = 5;
  // Lets Facebook draw the feed before the run resumes on it.
  const RESUME_DELAY_MS = 3000;
  // While the tab is on its way back, the liveness check leaves the run be.
  const RETURN_GRACE_MS = 90 * 1000;
  // A second report of the same departure within this time is ignored.
  const RETURN_DEBOUNCE_MS = 10 * 1000;
  const MAX_DONE_KEYS = 3000;
  // Pages where content.js runs; it reports them itself (RW_BATCH_HELLO).
  const GROUP_PAGE_RE = /^https:\/\/(www\.)?facebook\.com\/groups\//;

  function storageGet(key) {
    if (isFirefox) return api.storage.local.get(key);
    return new Promise((resolve) => api.storage.local.get(key, resolve));
  }

  function storageSet(value) {
    if (isFirefox) return api.storage.local.set(value);
    return new Promise((resolve) => api.storage.local.set(value, resolve));
  }

  // storage.session is cleared whenever the browser closes (it survives the
  // background script being suspended and woken again), so it tells a
  // browser restart apart from a mere wake-up. Absent on very old browsers.
  const hasSession = !!api.storage?.session;

  async function sessionGet(key) {
    if (!hasSession) return null;
    try {
      const stored = isFirefox
        ? await api.storage.session.get(key)
        : await new Promise((resolve) => api.storage.session.get(key, resolve));
      return stored?.[key] ?? null;
    } catch (_) {
      return null;
    }
  }

  async function sessionSet(value) {
    if (!hasSession) return;
    try {
      if (isFirefox) await api.storage.session.set(value);
      else await new Promise((resolve) => api.storage.session.set(value, resolve));
    } catch (_) {}
  }

  // Resolves with the tab's answer, or null if it did not answer in time
  // (closed, reloaded, no content script, or hung). Never rejects, never waits
  // longer than timeoutMs.
  function askTab(tabId, message, timeoutMs = PING_TIMEOUT_MS) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(null), timeoutMs);
      try {
        if (isFirefox) {
          api.tabs.sendMessage(tabId, message).then((reply) => finish(reply ?? null), () => finish(null));
        } else {
          api.tabs.sendMessage(tabId, message, (reply) => {
            void api.runtime.lastError; // no receiver (tab navigated away) — ignore
            finish(reply ?? null);
          });
        }
      } catch (_) {
        finish(null);
      }
    });
  }

  function getTab(tabId) {
    return new Promise((resolve) => {
      try {
        if (isFirefox) {
          api.tabs.get(tabId).then((tab) => resolve(tab || null), () => resolve(null));
        } else {
          api.tabs.get(tabId, (tab) => {
            void api.runtime.lastError;
            resolve(tab || null);
          });
        }
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function getState() {
    const stored = await storageGet(STATE_KEY);
    return (
      stored?.[STATE_KEY] || {
        running: false,
        runId: null,
        tabId: null,
        collectionId: null,
        browser: null,
        extensionVersion: null,
        startedAt: null,
        lastActivityAt: null,
        stats: null
      }
    );
  }

  async function setState(patch) {
    const current = await getState();
    const next = { ...current, ...patch };
    await storageSet({ [STATE_KEY]: next });
    return next;
  }

  // Chrome (MV3 service worker): the worker is stopped after ~30 s without
  // extension events, even with a request still waiting, and an import can
  // take minutes. Calling a cheap extension API every 20 s while a request
  // is pending keeps it alive. Not needed on Firefox (event page).
  let pendingRequests = 0;
  let keepAliveTimer = null;
  function keepAliveStart() {
    pendingRequests += 1;
    if (isFirefox || keepAliveTimer) return;
    keepAliveTimer = setInterval(() => {
      try { api.runtime.getPlatformInfo(() => void api.runtime.lastError); } catch (_) {}
    }, 20 * 1000);
  }
  function keepAliveStop() {
    pendingRequests = Math.max(0, pendingRequests - 1);
    if (pendingRequests === 0 && keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  }

  async function fetchJson(path, options = {}, timeoutMs = API_TIMEOUT_MS) {
    const controller = new AbortController();
    keepAliveStart();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`${BASE_URL}${path}`, {
        ...options,
        signal: controller.signal,
        headers: { "Content-Type": "application/json", ...(options.headers || {}) }
      });
      let body = {};
      try {
        body = await response.json();
      } catch (_) {}
      if (!response.ok) {
        const detail = body.detail || body.error || `${response.status} ${response.statusText}`;
        throw new Error(detail);
      }
      return body;
    } catch (error) {
      if (controller.signal.aborted) throw new Error(`no answer from ResearchWeave after ${Math.round(timeoutMs / 1000)} s`);
      throw error;
    } finally {
      clearTimeout(timer);
      keepAliveStop();
    }
  }

  // Handlers do read-modify-write on the same stored state (getState -> ... ->
  // setState), and messages can arrive faster than one storage round-trip
  // completes. Without serialising them, two handlers could both read the old
  // state before either writes, and one update would silently overwrite the
  // other. This chains every state handler onto the previous one so they
  // always run one at a time, in arrival order. Nothing inside the lock may
  // wait on the network: a request that never answers would hold up Stop and
  // the popup's status query behind it.
  let stateQueue = Promise.resolve();
  function withStateLock(fn) {
    const run = stateQueue.then(fn, fn);
    stateQueue = run.then(
      () => {},
      () => {}
    );
    return run;
  }

  // Imports run one at a time, as they did when the request sat inside the
  // lock, but in their own queue so that a slow import never blocks Stop.
  let importQueue = Promise.resolve();

  function broadcast(message) {
    try {
      const result = api.runtime.sendMessage(message);
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch (_) {
      // No popup listening right now — that is fine, state is persisted.
    }
  }

  // Requested by the user (2026-09-16): the popup closes the moment you
  // switch tabs (see the file-level comment above), so a running batch
  // collection is otherwise invisible unless you keep reopening it. The
  // toolbar badge survives that — it's part of the browser chrome, not the
  // popup — so it stays a running progress counter even while you work in
  // another tab entirely.
  function setBadge(text, color) {
    try {
      api.action.setBadgeText({ text: text || "" });
      if (color) api.action.setBadgeBackgroundColor({ color });
    } catch (_) {}
  }
  const BADGE_RUNNING_COLOR = "#176b5b";
  const BADGE_DONE_COLOR = "#6b7280";
  const BADGE_ERROR_COLOR = "#b91c1c";

  // Closes the current run, keeping its counters. Call inside withStateLock.
  // doneReason "interrupted_*" means the run ended without content.js
  // finishing it (tab closed, browser restarted, stalled...).
  async function endRun(doneReason, statsPatch = {}) {
    const state = await getState();
    const interrupted = String(doneReason).startsWith("interrupted_");
    const stats = {
      ...(state.stats || {}),
      ...statsPatch,
      status: interrupted ? "interrupted" : "done",
      doneReason
    };
    await setState({ running: false, stats });
    setBadge(String(stats.collected_candidates || 0), interrupted || stats.errors ? BADGE_ERROR_COLOR : BADGE_DONE_COLOR);
    broadcast({ type: "RW_BATCH_DONE", stats, reason: doneReason });
    return stats;
  }

  // Decides whether a state that says "running" is really running. The
  // checks ask the tab, so they run outside the lock; the verdict is applied
  // inside it, only if the same run is still the current one.
  async function checkLiveness() {
    const state = await withStateLock(getState);
    if (!state.running) return;
    // On its way back to the feed (automatic return): its new page has not
    // resumed the loop yet, and that is expected.
    if (state.returningSince && Date.now() - state.returningSince < RETURN_GRACE_MS) return;
    const runId = state.runId;
    let verdict = null;

    const tab = state.tabId ? await getTab(state.tabId) : null;
    if (!tab) {
      verdict = "interrupted_tab_closed";
    } else {
      const pong = await askTab(state.tabId, { type: "RW_BATCH_PING" });
      const justStarted = Date.now() - (state.startedAt || 0) < START_GRACE_MS;
      if (!pong || !pong.ok) {
        // A Facebook page busy with its own work can miss a ping. Only a tab
        // that has also sent nothing for UNREACHABLE_MS counts as gone;
        // otherwise the run stays "running" and Stop stays available.
        const silentFor = Date.now() - (state.lastActivityAt || state.startedAt || 0);
        if (silentFor > UNREACHABLE_MS) {
          verdict = "interrupted_tab_unreachable";
          // Delivered whenever the tab wakes up, so a loop that is still alive
          // ends together with the run instead of carrying on unseen.
          askTab(state.tabId, { type: "RW_BATCH_STOP" }, STOP_TIMEOUT_MS);
        }
      } else if ((pong.runId !== runId || !pong.active) && !justStarted) {
        verdict = "interrupted_loop_ended";
      } else if (Date.now() - (state.lastActivityAt || state.startedAt || 0) > STALL_MS) {
        verdict = "interrupted_stalled";
        await askTab(state.tabId, { type: "RW_BATCH_STOP" }, STOP_TIMEOUT_MS);
      }
    }
    if (!verdict) return;
    await withStateLock(async () => {
      const current = await getState();
      if (current.running && current.runId === runId) await endRun(verdict);
    });
  }

  async function importPost(message) {
    const state = await withStateLock(getState);
    if (!message.runId || state.runId !== message.runId) return; // a run that is no longer current
    let result = null;
    let failed = false;
    try {
      // One in-range post extracted by content.js — import it now.
      result = await fetchJson(
        `/api/collections/${state.collectionId}/extension/facebook/import`,
        {
          method: "POST",
          body: JSON.stringify({
            group_url: message.group_url,
            group_name: message.group_name,
            browser: state.browser,
            extension_version: state.extensionVersion,
            post: message.post,
            comments: message.comments || []
          })
        },
        IMPORT_TIMEOUT_MS
      );
    } catch (_) {
      failed = true;
    }
    await withStateLock(async () => {
      const current = await getState();
      if (current.runId !== message.runId) return;
      const stats = { ...(current.stats || {}) };
      if (failed) {
        stats.errors = (stats.errors || 0) + 1;
      } else {
        if (result.status === "imported") stats.imported = (stats.imported || 0) + 1;
        else if (result.status === "updated") stats.updated = (stats.updated || 0) + 1;
        if (result.comment_items) stats.comment_items = (stats.comment_items || 0) + result.comment_items;
        if (message.comments_diagnostics?.partial) stats.partial_posts = (stats.partial_posts || 0) + 1;
      }
      // A post extracted just before Stop is still saved and counted; only a
      // run that is still going shows as running.
      if (current.running) stats.status = "running";
      const next = await setState({ stats, lastActivityAt: Date.now() });
      if (current.running) setBadge(String(next.stats.collected_candidates || 0), BADGE_RUNNING_COLOR);
      broadcast({ type: "RW_BATCH_PROGRESS", stats: next.stats });
    });
  }

  async function handleStart(message) {
    const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const tabId = message.tabId;
    const now = Date.now();
    await setState({
      running: true,
      runId,
      tabId,
      startedAt: now,
      lastActivityAt: now,
      collectionId: message.collectionId,
      browser: message.browser,
      extensionVersion: message.extensionVersion,
      requestedFromDate: message.requestedFromDate || null,
      effectiveFromDate: message.fromDate || null,
      requestedToDate: message.toDate || null,
      overlapMarginDays: message.overlapMarginDays ?? null,
      batchCollectComments: !!message.batchCollectComments,
      startUrl: null,
      doneKeys: [],
      workingKey: null,
      lastLeaveKey: null,
      leftTo: null,
      autoReturns: 0,
      returningSince: null,
      returnAction: null,
      stats: {
        seen: 0,
        collected_candidates: 0,
        imported: 0,
        updated: 0,
        comment_items: 0,
        errors: 0,
        skipped_out_of_range: 0,
        skipped_unparseable_date: 0,
        scroll_steps: 0,
        status: "starting"
      }
    });
    await sessionSet({ [SESSION_KEY]: runId });
    setBadge("0", BADGE_RUNNING_COLOR);
    const reply = await askTab(
      tabId,
      {
        type: "RW_BATCH_RUN",
        runId,
        fromDate: message.fromDate,
        toDate: message.toDate,
        collectComments: !!message.batchCollectComments
      },
      START_REPLY_TIMEOUT_MS
    );
    // A tab that never started the loop (no content script yet, or a loop
    // already running there) must not leave a "running" state behind.
    if (!reply || reply.ok !== true) {
      const reason = !reply
        ? "interrupted_tab_unreachable"
        : reply.error === "not_facebook_group"
          ? "not_facebook_group"
          : "interrupted_busy";
      await endRun(reason);
      return { ok: false, error: reason };
    }
    await setState({ startUrl: reply.startUrl || null });
    return { ok: true };
  }

  function updateTab(tabId, props) {
    return new Promise((resolve) => {
      try {
        if (isFirefox) {
          api.tabs.update(tabId, props).then(() => resolve(true), () => resolve(false));
        } else {
          api.tabs.update(tabId, props, () => resolve(!api.runtime.lastError));
        }
      } catch (_) {
        resolve(false);
      }
    });
  }

  function samePage(a, b) {
    try {
      const x = new URL(a);
      const y = new URL(b);
      return x.origin === y.origin && x.pathname.replace(/\/+$/, "") === y.pathname.replace(/\/+$/, "");
    } catch (_) {
      return false;
    }
  }

  // The batch's tab now shows `url`, in a page where the run's loop is not
  // running (a new page in that tab). Back on the run's start page: resume.
  // Anywhere else: take the tab back to it (it then reports in and resumes).
  async function onBatchTabLeft(tabId, url) {
    const decision = await withStateLock(async () => {
      const state = await getState();
      if (!state.running || state.tabId !== tabId) return null;
      if (!state.startUrl) {
        await endRun("interrupted_left_page");
        return null;
      }
      if ((state.autoReturns || 0) >= MAX_AUTO_RETURNS) {
        await endRun("interrupted_left_page");
        return null;
      }
      if (samePage(url, state.startUrl)) {
        await setState({ returningSince: Date.now(), returnAction: "resume" });
        return { action: "resume", runId: state.runId };
      }
      if (state.returnAction === "return" && state.returningSince && Date.now() - state.returningSince < RETURN_DEBOUNCE_MS) return null;
      let doneKeys = state.doneKeys || [];
      const stats = { ...(state.stats || {}) };
      if (state.workingKey && state.workingKey === state.lastLeaveKey && !doneKeys.includes(state.workingKey)) {
        doneKeys = [...doneKeys, state.workingKey].slice(-MAX_DONE_KEYS);
        stats.skipped_left_page = (stats.skipped_left_page || 0) + 1;
      }
      await setState({
        returningSince: Date.now(),
        returnAction: "return",
        lastLeaveKey: state.workingKey || null,
        leftTo: String(url || "").slice(0, 200),
        doneKeys,
        stats
      });
      return { action: "return", runId: state.runId, target: state.startUrl };
    });
    if (!decision) return;

    if (decision.action === "return") {
      const ok = await updateTab(tabId, { url: decision.target });
      if (!ok) {
        await withStateLock(async () => {
          const current = await getState();
          if (current.running && current.runId === decision.runId) await endRun("interrupted_return_failed");
        });
      }
      return;
    }

    await new Promise((resolve) => setTimeout(resolve, RESUME_DELAY_MS));
    const resumeMessage = await withStateLock(async () => {
      const state = await getState();
      if (!state.running || state.runId !== decision.runId) return null;
      const count = (state.autoReturns || 0) + 1;
      const stats = { ...(state.stats || {}), auto_returns: count };
      await setState({ autoReturns: count, stats });
      return {
        type: "RW_BATCH_RUN",
        runId: state.runId,
        fromDate: state.effectiveFromDate,
        toDate: state.requestedToDate,
        collectComments: !!state.batchCollectComments,
        resume: {
          count,
          max: MAX_AUTO_RETURNS,
          leftTo: state.leftTo || null,
          skipKeys: state.doneKeys || [],
          stats
        }
      };
    });
    if (!resumeMessage) return;
    const reply = await askTab(tabId, resumeMessage, START_REPLY_TIMEOUT_MS);
    await withStateLock(async () => {
      const current = await getState();
      if (!current.running || current.runId !== decision.runId) return;
      if (reply?.ok === true || reply?.error === "busy") {
        const next = await setState({ returningSince: null, returnAction: null, lastActivityAt: Date.now() });
        broadcast({ type: "RW_BATCH_PROGRESS", stats: next.stats });
        return;
      }
      await endRun("interrupted_return_failed");
    });
  }

  async function handleMessage(message, sender) {
    if (message.type === "RW_BATCH_HELLO") {
      // content.js started in a new page; only matters for the batch's tab.
      const tabId = sender?.tab?.id;
      if (tabId != null && message.url) onBatchTabLeft(tabId, message.url).catch(() => {});
      return { ok: true };
    }

    if (message.type === "RW_BATCH_START") {
      return withStateLock(() => handleStart(message));
    }

    if (message.type === "RW_BATCH_STOP") {
      return withStateLock(async () => {
        const state = await getState();
        if (state.running) {
          // Ask the tab to stop, but do not depend on it: the run ends here
          // either way, so Stop works even when the tab is gone or hung.
          if (state.tabId) await askTab(state.tabId, { type: "RW_BATCH_STOP" }, STOP_TIMEOUT_MS);
          await endRun("stopped");
        }
        return { ok: true };
      });
    }

    if (message.type === "RW_BATCH_STATUS_QUERY") {
      await checkLiveness();
      return withStateLock(getState);
    }

    if (message.type === "RW_BATCH_POST") {
      const job = importQueue.then(() => importPost(message));
      importQueue = job.then(
        () => {},
        () => {}
      );
      return { ok: true };
    }

    if (message.type === "RW_BATCH_DIAGNOSTIC") {
      // Best-effort, same disk-log pattern as single-post diagnostics —
      // never blocks or fails the batch run itself.
      const state = await withStateLock(getState);
      fetchJson("/api/extension/diagnostics", {
        method: "POST",
        body: JSON.stringify({
          error: message.error || "batch_scroll_anomaly_after_comments",
          group_url: null,
          extension_version: state.extensionVersion || null,
          diagnostics: message.diagnostics
        })
      }).catch(() => {});
      return { ok: true };
    }

    if (message.type === "RW_BATCH_PROGRESS") {
      // Counters/status from content.js that do not themselves need an
      // API call (skipped-out-of-range, scroll step count, ...).
      return withStateLock(async () => {
        const state = await getState();
        if (!state.running || state.runId !== message.runId) return { ok: true };
        const stats = { ...(state.stats || {}), ...(message.stats || {}) };
        const patch = { stats, lastActivityAt: Date.now() };
        if (message.workingKey) patch.workingKey = message.workingKey;
        if (message.doneKey) {
          const keys = state.doneKeys || [];
          if (!keys.includes(message.doneKey)) patch.doneKeys = [...keys, message.doneKey].slice(-MAX_DONE_KEYS);
          if (state.workingKey === message.doneKey) patch.workingKey = null;
        }
        const next = await setState(patch);
        setBadge(String(next.stats.collected_candidates || 0), BADGE_RUNNING_COLOR);
        broadcast({ type: "RW_BATCH_PROGRESS", stats: next.stats });
        return { ok: true };
      });
    }

    if (message.type === "RW_BATCH_DONE") {
      return withStateLock(async () => {
        const state = await getState();
        if (state.runId !== message.runId) return { ok: true };
        if (state.running) {
          await endRun(message.reason, message.stats || {});
        } else if (message.stats) {
          // Already closed here (Stop, tab closed...): keep that reason and
          // only take the final counters content.js had reached.
          await setState({ stats: { ...(state.stats || {}), ...message.stats } });
        }
        return { ok: true };
      });
    }

    return { ok: false, error: "unknown_message" };
  }

  api.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message?.type?.startsWith("RW_BATCH_")) return false;
    // Every request is answered, even when its handler fails: a popup waiting
    // on a reply that never comes would look frozen.
    handleMessage(message, sender).then(sendResponse, (error) => sendResponse({ ok: false, error: String(error?.message || error) }));
    return true; // keep the message channel open for the async response above
  });

  // The tab running a batch was closed: nothing is left to finish it.
  if (api.tabs?.onRemoved) {
    api.tabs.onRemoved.addListener((tabId) => {
      withStateLock(async () => {
        const state = await getState();
        if (state.running && state.tabId === tabId) await endRun("interrupted_tab_closed");
      }).catch(() => {});
    });
  }

  // The batch's tab finished loading a page where content.js does not run
  // (another site, a Facebook page outside groups): if the run's loop is no
  // longer answering there, take the tab back (see onBatchTabLeft).
  if (api.tabs?.onUpdated) {
    api.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
      if (changeInfo.status !== "complete") return;
      const url = tab?.url || "";
      if (GROUP_PAGE_RE.test(url)) return;
      (async () => {
        const state = await withStateLock(getState);
        if (!state.running || state.tabId !== tabId) return;
        const pong = await askTab(tabId, { type: "RW_BATCH_PING" });
        if (pong?.ok) return;
        await onBatchTabLeft(tabId, url);
      })().catch(() => {});
    });
  }

  // On every background script start (extension reload, browser restart, or
  // the browser waking this script again), re-sync the badge so it never
  // shows a stale number, and close a run that cannot still be going: the
  // browser was restarted since it began (the marker in storage.session is
  // gone), or it predates run ids.
  (async () => {
    const state = await withStateLock(getState);
    if (state.running) {
      const marker = hasSession ? await sessionGet(SESSION_KEY) : null;
      const survivedRestart = hasSession && (!state.runId || marker !== state.runId);
      if (survivedRestart) {
        await withStateLock(async () => {
          const current = await getState();
          if (current.running && current.runId === state.runId) await endRun("interrupted_browser_restarted");
        });
        return;
      }
    }
    const fresh = await withStateLock(getState);
    if (!fresh?.stats) return;
    if (fresh.running) setBadge(String(fresh.stats.collected_candidates || 0), BADGE_RUNNING_COLOR);
    else setBadge(String(fresh.stats.collected_candidates || 0), fresh.stats.errors || String(fresh.stats.doneReason || "").startsWith("interrupted_") ? BADGE_ERROR_COLOR : BADGE_DONE_COLOR);
  })().catch(() => {});
})();
