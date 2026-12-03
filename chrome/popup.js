(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  const isFirefox = typeof globalThis.browser !== "undefined";
  const BASE_URL = "http://127.0.0.1:8765";
  const EXT_VERSION = "0.3.18";

  const $ = (id) => document.getElementById(id);

  function queryTabs(query) {
    if (isFirefox) return api.tabs.query(query);
    return new Promise((resolve, reject) => {
      api.tabs.query(query, (tabs) => {
        const err = api.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve(tabs);
      });
    });
  }

  function sendMessage(tabId, message) {
    if (isFirefox) return api.tabs.sendMessage(tabId, message);
    return new Promise((resolve, reject) => {
      api.tabs.sendMessage(tabId, message, (response) => {
        const err = api.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve(response);
      });
    });
  }

  // To the background script (batch collection orchestration), not a tab.
  function sendRuntimeMessage(message) {
    if (isFirefox) return api.runtime.sendMessage(message);
    return new Promise((resolve, reject) => {
      api.runtime.sendMessage(message, (response) => {
        const err = api.runtime.lastError;
        if (err) reject(new Error(err.message)); else resolve(response);
      });
    });
  }

  // Same, but never waits longer than timeoutMs: a background script that
  // does not answer must not leave the popup frozen on "Stop" (2026-10-27).
  function askBackground(message, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer from the extension's background script")), timeoutMs);
      sendRuntimeMessage(message).then(
        (reply) => { clearTimeout(timer); resolve(reply); },
        (error) => { clearTimeout(timer); reject(error); }
      );
    });
  }

  function storageGet(key) {
    if (isFirefox) return api.storage.local.get(key);
    return new Promise((resolve) => api.storage.local.get(key, resolve));
  }

  function storageRemove(key) {
    if (isFirefox) return api.storage.local.remove(key);
    return new Promise((resolve) => api.storage.local.remove(key, resolve));
  }

  function storageSet(value) {
    if (isFirefox) return api.storage.local.set(value);
    return new Promise((resolve) => api.storage.local.set(value, resolve));
  }

  function openTab(url) {
    if (isFirefox) return api.tabs.create({ url });
    return new Promise((resolve) => api.tabs.create({ url }, resolve));
  }

  async function fetchJson(path, options = {}) {
    const response = await fetch(`${BASE_URL}${path}`, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
    let body = {};
    try { body = await response.json(); } catch (_) {}
    if (!response.ok) {
      const detail = body.detail || body.error || `${response.status} ${response.statusText}`;
      throw new Error(detail);
    }
    return body;
  }

  function showMessage(text, kind = "info") {
    const box = $("message");
    box.textContent = text;
    box.className = `message ${kind}`;
    box.hidden = false;
  }

  // collectionId -> overlap_margin_days / batch_collect_comments / capture_media
  // / preserve_real_names, populated in load() from /api/extension/collections
  // so batch collection can apply all of them without an extra round trip
  // when the button is clicked, and so the settings summary below can
  // render instantly on selection change.
  const collectionOverlapMargins = {};
  const collectionBatchCollectComments = {};
  const collectionCaptureMedia = {};
  const collectionPreserveRealNames = {};

  function updateBatchModeLabel() {
    const label = $("batchModeLabel");
    if (!label) return;
    const fullAuto = !!collectionBatchCollectComments[$("collectionSelect").value];
    label.textContent = fullAuto
      ? "Batch collection (posts + comments/replies, set per collection)"
      : "Batch collection (posts only, by date range)";
  }

  // Read-only status summary next to the picker (requested by the user,
  // 2026-09-24, after mistaking an unconfigured setting -- comments/replies
  // collection off -- for a collection bug, since none of these three were
  // visible anywhere in the popup before starting a collection). Deliberately
  // not editable here -- just visibility, plus a quick way to jump to the
  // real settings page in the app if something needs changing.
  function updateCollectionSettingsSummary() {
    const summary = $("collectionSettingsSummary");
    if (!summary) return;
    const collectionId = $("collectionSelect").value;
    if (!collectionId) {
      summary.innerHTML = "";
      return;
    }
    const media = !!collectionCaptureMedia[collectionId];
    const overlap = collectionOverlapMargins[collectionId] ?? 3;
    const commentsEnabled = !!collectionBatchCollectComments[collectionId];
    const realNames = !!collectionPreserveRealNames[collectionId];
    summary.innerHTML =
      `<span class="setting-pill ${media ? "on" : "off"}">Media: ${media ? "on" : "off"}</span>` +
      `<span class="setting-pill">Overlap: ${overlap}d</span>` +
      `<span class="setting-pill ${commentsEnabled ? "on" : "off"}">Comments: ${commentsEnabled ? "on" : "off"}</span>` +
      `<span class="setting-pill ${realNames ? "on" : "off"}">Real names: ${realNames ? "on" : "off"}</span>` +
      `<button type="button" class="settings-link-btn" id="editSettingsBtn">Edit settings →</button>`;
    $("editSettingsBtn")?.addEventListener("click", () => openTab(`${BASE_URL}/collections/${collectionId}`));
  }

  // Pure Y-M-D arithmetic (no time-of-day/timezone involved, matching how
  // fromDate/toDate are already parsed as local midnight elsewhere) so
  // shifting across a month/year boundary is always correct.
  function shiftDateStr(dateStr, deltaDays) {
    const [y, m, d] = dateStr.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    date.setDate(date.getDate() + deltaDays);
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  }

  function updateOverlapNote() {
    const note = $("overlapNote");
    if (!note) return;
    const fromDate = $("fromDate").value;
    const marginDays = collectionOverlapMargins[$("collectionSelect").value] ?? 3;
    if (!fromDate || !marginDays) {
      note.textContent = "";
      return;
    }
    note.textContent = `Will actually scroll back to ${shiftDateStr(fromDate, -marginDays)} (${marginDays}-day overlap margin, set per collection on the Collection page) to guard against Facebook reordering posts mid-crawl.`;
  }

  function formatDateShort(iso) {
    if (!iso) return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString();
  }

  function renderBatchStats(stats) {
    if (!stats) {
      $("batchStats").textContent = "";
      return;
    }
    const parts = [];
    if (stats.collected_candidates != null) parts.push(`${stats.collected_candidates} collected`);
    if (stats.imported != null || stats.updated != null) {
      parts.push(`${stats.imported || 0} new, ${stats.updated || 0} updated`);
    }
    if (stats.comment_items) parts.push(`${stats.comment_items} comments/replies`);
    if (stats.partial_posts) parts.push(`${stats.partial_posts} partial collections`);
    if (stats.seen != null) parts.push(`${stats.seen} seen`);
    if (stats.skipped_out_of_range) parts.push(`${stats.skipped_out_of_range} out of range`);
    if (stats.skipped_unparseable_date) parts.push(`${stats.skipped_unparseable_date} unrecognised date`);
    if (stats.errors) parts.push(`${stats.errors} errors`);
    const oldest = formatDateShort(stats.oldest_seen);
    if (oldest) parts.push(`oldest seen: ${oldest}`);
    $("batchStats").textContent = parts.join(" · ");
  }

  const BATCH_DONE_LABELS = {
    reached_from_date: "Reached the requested start date.",
    end_of_feed: "Reached the end of the visible feed.",
    stopped: "Stopped.",
    max_runtime_reached: "Stopped: safety time limit reached.",
    max_scroll_steps_reached: "Stopped: safety scroll limit reached.",
    not_facebook_group: "The active tab isn't on a group page.",
    step_timeout: "Stopped: a step took too long. What was collected is saved; start again to continue.",
    facebook_not_loading: "Stopped: Facebook is not loading comments and replies. What was collected is saved. Wait a while before collecting again.",
    dialog_stuck: "Stopped: a Facebook window opened and could not be closed. Close it, reload the page and start again. What was collected is saved.",
    error: "Stopped: an unexpected error occurred. What was collected is saved; start again to continue.",
    interrupted_tab_closed: "Interrupted: the Facebook tab was closed. What was collected is saved; start again to continue.",
    interrupted_tab_unreachable: "Interrupted: the Facebook tab did not respond. Reload it and start again.",
    interrupted_loop_ended: "Interrupted: the collection stopped working in the Facebook tab. What was collected is saved; start again to continue.",
    interrupted_stalled: "Interrupted: no progress for too long. What was collected is saved; start again to continue.",
    interrupted_browser_restarted: "Interrupted: the browser or the extension restarted. What was collected is saved; start again to continue.",
    interrupted_busy: "This tab is still collecting. Reload the tab and start again.",
    interrupted_left_page: "Interrupted: the Facebook tab kept leaving the group, even after 5 automatic returns. What was collected is saved; start again to continue.",
    interrupted_return_failed: "Interrupted: the Facebook tab left the group and the collection could not be resumed there. What was collected is saved; start again to continue."
  };

  function collectingLabel(stats) {
    return stats?.auto_returns ? `Collecting… (back on the group automatically ${stats.auto_returns}×)` : "Collecting…";
  }

  async function refreshBatchUI() {
    let state;
    try {
      state = await askBackground({ type: "RW_BATCH_STATUS_QUERY" });
    } catch (_) {
      // The background script is not answering: offer the way out, so a
      // stuck collection never needs the extension to be reinstalled.
      $("batchResetButton").hidden = false;
      $("batchStatus").textContent = "The collection state could not be read. Reset it to start again.";
      return;
    }
    $("batchResetButton").hidden = true;
    const running = !!state?.running;
    $("batchStartButton").hidden = running;
    $("batchStopButton").hidden = !running;
    $("fromDate").disabled = running;
    $("toDate").disabled = running;
    renderBatchStats(state?.stats);
    if (running) {
      $("batchStatus").textContent = state?.returningSince
        ? "The tab left the group: going back and resuming…"
        : collectingLabel(state?.stats);
      // A reopened popup is a brand-new page load — its date inputs start
      // empty regardless of what is actually running, since only
      // background.js's stored state (not the DOM) survives the popup
      // closing. Real capture data (2026-09-16): reopening mid-run showed
      // blank date fields even though the overlap note below still
      // correctly named the real range, which read as "the dates
      // disappeared". Restore them here so the fields always match what is
      // actually running.
      if (state?.requestedFromDate && !$("fromDate").value) $("fromDate").value = state.requestedFromDate;
      if (state?.requestedToDate && !$("toDate").value) $("toDate").value = state.requestedToDate;
      if (state?.effectiveFromDate && state?.effectiveFromDate !== state?.requestedFromDate) {
        $("overlapNote").textContent = `Scanning from ${state.effectiveFromDate} (requested: ${state.requestedFromDate}, ${state.overlapMarginDays}-day overlap margin).`;
      }
    } else if (state?.stats?.doneReason) {
      $("batchStatus").textContent = BATCH_DONE_LABELS[state.stats.doneReason] || `Done (${state.stats.doneReason}).`;
      // Same restore as the running branch above, so a run's actual dates
      // stay visible/confirmable after it finishes too, not just while it
      // is still going — real feedback (2026-09-16): "the date field
      // stayed while the search was running, but then disappeared",
      // meaning there was no way to double check what had actually run.
      if (state?.requestedFromDate && !$("fromDate").value) $("fromDate").value = state.requestedFromDate;
      if (state?.requestedToDate && !$("toDate").value) $("toDate").value = state.requestedToDate;
      if (state?.effectiveFromDate && state?.effectiveFromDate !== state?.requestedFromDate) {
        $("overlapNote").textContent = `Last collection from ${state.effectiveFromDate} (requested: ${state.requestedFromDate}, ${state.overlapMarginDays}-day overlap margin).`;
      }
    } else {
      $("batchStatus").textContent = "";
    }
  }

  async function load() {
    $("version").textContent = `v${EXT_VERSION}`;
    let status;
    try {
      status = await fetchJson("/api/extension/status");
      $("appStatus").textContent = `ResearchWeave ${status.version} connected`;
      $("appStatus").className = "status ok";
    } catch (error) {
      $("appStatus").textContent = "ResearchWeave is not running on 127.0.0.1:8765";
      $("appStatus").className = "status bad";
      $("collectButton").disabled = true;
      showMessage(error.message, "error");
      return;
    }

    const collectionsResponse = await fetchJson("/api/extension/collections");
    const select = $("collectionSelect");
    select.innerHTML = "";
    for (const collection of collectionsResponse.collections || []) {
      const option = document.createElement("option");
      option.value = collection.id;
      // Item count shown alongside the name (2026-09-22 extension retarget):
      // a Collection can now be reused across studies, so more than one
      // similarly-named entry is possible — this is the cheapest way for
      // the researcher to tell them apart and catch an accidental wrong
      // pick before it happens, not just cosmetic.
      option.textContent = `${collection.name} (${collection.item_count} items)`;
      select.appendChild(option);
      collectionOverlapMargins[collection.id] = collection.overlap_margin_days ?? 3;
      collectionBatchCollectComments[collection.id] = !!collection.batch_collect_comments;
      collectionCaptureMedia[collection.id] = !!collection.capture_media;
      collectionPreserveRealNames[collection.id] = !!collection.preserve_real_names;
    }
    // Requested by the user (2026-09-16): the picker used to only remember
    // whatever was last picked *in the popup itself*, which could silently
    // drift from whichever study/collection the researcher is actually
    // looking at in the ResearchWeave app tab. Default to the app's own
    // "current collection" (whatever /studies/{id}/... or
    // /collections/{id}/... page was last visited resolves to) instead,
    // while still leaving the dropdown fully overridable for a one-off — a
    // manual pick here just stops being "current" the next time a
    // different study/collection page is visited in the app.
    let currentCollectionIdFromApp = null;
    try {
      const currentResponse = await fetchJson("/api/extension/current-collection");
      currentCollectionIdFromApp = currentResponse?.collection_id || null;
    } catch (_) {}
    const stored = await storageGet("collectionId");
    const syncedFromApp = !!(currentCollectionIdFromApp && [...select.options].some(o => o.value === currentCollectionIdFromApp));
    const initialCollectionId = syncedFromApp
      ? currentCollectionIdFromApp
      : (stored?.collectionId && [...select.options].some(o => o.value === stored.collectionId) ? stored.collectionId : null);
    if (initialCollectionId) {
      select.value = initialCollectionId;
      await storageSet({ collectionId: initialCollectionId });
    }
    $("collectionSyncNote").textContent = syncedFromApp
      ? "Sincronizado com a collection atual na app."
      : "";
    select.addEventListener("change", () => {
      storageSet({ collectionId: select.value });
      $("collectionSyncNote").textContent = "";
      updateOverlapNote();
      updateBatchModeLabel();
      updateCollectionSettingsSummary();
    });
    $("fromDate").addEventListener("change", updateOverlapNote);
    updateOverlapNote();
    updateBatchModeLabel();
    updateCollectionSettingsSummary();

    const [tab] = await queryTabs({ active: true, currentWindow: true });
    if (!tab?.id) {
      $("collectButton").disabled = true;
      showMessage("Could not identify the active tab.", "error");
      return;
    }
    window.__rwActiveTabId = tab.id;

    try {
      const pageInfo = await sendMessage(tab.id, { type: "RW_PAGE_INFO" });
      if (!pageInfo?.is_facebook_group) {
        $("pageStatus").textContent = "Open a Facebook group page";
        $("pageStatus").className = "status bad";
        $("collectButton").disabled = true;
        $("batchStartButton").disabled = true;
        return;
      }
      $("pageStatus").textContent = pageInfo.group_name || "Facebook group detected";
      $("pageStatus").className = "status ok";
      $("groupUrl").textContent = pageInfo.group_url || "";
      $("collectButton").disabled = !select.value;
      $("batchStartButton").disabled = !select.value;
    } catch (error) {
      $("collectButton").disabled = true;
      $("batchStartButton").disabled = true;
      showMessage("Reload the Facebook group tab after installing the extension, then try again.", "error");
      return;
    }

    await refreshBatchUI();
  }

  $("collectButton").addEventListener("click", async () => {
    const button = $("collectButton");
    const collectionId = $("collectionSelect").value;
    const tabId = window.__rwActiveTabId;
    if (!collectionId || !tabId) return;
    await storageSet({ collectionId });
    button.disabled = true;
    button.textContent = "Collecting…";
    try {
      const extracted = await sendMessage(tabId, { type: "RW_EXTRACT_VISIBLE_POST" });
      if (!extracted?.ok) {
        if (extracted?.diagnostics) {
          // Best-effort: let the developer read this from data/diagnostics.log
          // on disk instead of the researcher having to copy/screenshot the
          // browser console.
          fetchJson("/api/extension/diagnostics", {
            method: "POST",
            body: JSON.stringify({
              error: extracted.error,
              group_url: extracted.group_url || null,
              extension_version: EXT_VERSION,
              diagnostics: extracted.diagnostics
            })
          }).catch(() => {});
        }
        throw new Error(extracted?.message || "No visible post could be extracted.");
      }
      if (extracted.comments_diagnostics) {
        // Same best-effort disk log as above — lets a "0 comments found on a
        // post that visibly has comments" case be diagnosed from
        // data/diagnostics.log instead of guessing blind.
        fetchJson("/api/extension/diagnostics", {
          method: "POST",
          body: JSON.stringify({
            error: "comment_extraction_summary",
            group_url: extracted.group_url || null,
            extension_version: EXT_VERSION,
            diagnostics: { ...extracted.comments_diagnostics, comments_found: (extracted.comments || []).length }
          })
        }).catch(() => {});
      }
      const browser = navigator.userAgent.includes("Firefox") ? "firefox" : "chromium";
      const result = await fetchJson(`/api/collections/${collectionId}/extension/facebook/import`, {
        method: "POST",
        body: JSON.stringify({
          group_url: extracted.group_url,
          group_name: extracted.group_name,
          browser,
          extension_version: EXT_VERSION,
          post: extracted.post,
          comments: extracted.comments || []
        })
      });
      let label = "Visible post added to dataset.";
      if (result.status === "updated") label = "Existing post refreshed with the new structural parser.";
      if (result.status === "already_present") label = "Post already present in dataset.";
      const commentsNote = result.comment_items ? ` +${result.comment_items} comments/replies.` : "";
      const partial = extracted.comments_diagnostics?.partial;
      showMessage(`${label} Facebook post ID: ${result.post_external_id}.${commentsNote}${partial ? ' Partial collection: comments could not be fully read. Please retry.' : ''}`, partial ? "error" : "success");
      $("openDataButton").hidden = false;
      $("openDataButton").dataset.url = `${BASE_URL}${result.dataset_url}`;
    } catch (error) {
      showMessage(error.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = "Collect one visible post";
    }
  });

  $("openDataButton").addEventListener("click", () => {
    const url = $("openDataButton").dataset.url;
    if (url) openTab(url);
  });

  $("batchStartButton").addEventListener("click", async () => {
    const collectionId = $("collectionSelect").value;
    const tabId = window.__rwActiveTabId;
    if (!collectionId || !tabId) return;
    await storageSet({ collectionId });
    const requestedFromDate = $("fromDate").value || null;
    const toDate = $("toDate").value || null;
    const marginDays = collectionOverlapMargins[collectionId] ?? 3;
    // Widen the actual scroll boundary backwards by the collection's
    // overlap margin (see updateOverlapNote() above) — safe because import
    // is idempotent per external_id, so re-finding an already-collected
    // post in the overlap zone just reconfirms it rather than duplicating it.
    const fromDate = requestedFromDate ? shiftDateStr(requestedFromDate, -marginDays) : null;
    const browser = navigator.userAgent.includes("Firefox") ? "firefox" : "chromium";
    try {
      await sendRuntimeMessage({
        type: "RW_BATCH_START",
        collectionId,
        tabId,
        fromDate,
        requestedFromDate,
        overlapMarginDays: marginDays,
        toDate,
        batchCollectComments: !!collectionBatchCollectComments[collectionId],
        browser,
        extensionVersion: EXT_VERSION
      });
    } catch (error) {
      showMessage(error.message, "error");
      return;
    }
    await refreshBatchUI();
  });

  $("batchStopButton").addEventListener("click", async () => {
    try {
      await askBackground({ type: "RW_BATCH_STOP" });
    } catch (_) {
      $("batchResetButton").hidden = false;
    }
    await refreshBatchUI();
  });

  // Last resort when the background script does not answer: clear the saved
  // state directly from here, and tell the tab's loop (if it is still alive)
  // to stop. Whatever was already collected is in the app.
  $("batchResetButton").addEventListener("click", async () => {
    let tabId = window.__rwActiveTabId;
    try {
      const stored = await storageGet("rwBatchState");
      tabId = stored?.rwBatchState?.tabId || tabId;
    } catch (_) {}
    if (tabId) {
      try { await sendMessage(tabId, { type: "RW_BATCH_STOP" }); } catch (_) {}
    }
    try { await storageRemove("rwBatchState"); } catch (_) {}
    try { await api.storage.session?.remove("rwBatchSessionRun"); } catch (_) {}
    try { api.action.setBadgeText({ text: "" }); } catch (_) {}
    $("batchResetButton").hidden = true;
    $("batchStartButton").hidden = false;
    $("batchStopButton").hidden = true;
    $("fromDate").disabled = false;
    $("toDate").disabled = false;
    $("batchStats").textContent = "";
    $("batchStatus").textContent = "Collection state reset.";
  });

  // Live progress while the popup is open. If it is closed and reopened
  // mid-run, refreshBatchUI()'s status query (in load()) resynchronises.
  api.runtime.onMessage.addListener((message) => {
    if (message?.type === "RW_BATCH_PROGRESS") {
      renderBatchStats(message.stats);
      $("batchStatus").textContent = collectingLabel(message.stats);
    }
    if (message?.type === "RW_BATCH_DONE") {
      renderBatchStats(message.stats);
      $("batchStartButton").hidden = false;
      $("batchStopButton").hidden = true;
      $("fromDate").disabled = false;
      $("toDate").disabled = false;
      $("batchStatus").textContent = BATCH_DONE_LABELS[message.reason] || `Done (${message.reason}).`;
    }
  });

  load();
})();
