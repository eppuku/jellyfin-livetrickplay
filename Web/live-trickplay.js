(function () {
  'use strict';

  if (window.__jfLiveTrickplayLoaded) return;
  window.__jfLiveTrickplayLoaded = true;

  const POLL_FAST_MS = 1000;
  const POLL_IDLE_MS = 5000;
  const MISS_RETRY_MS = 1500;
  const MAX_IN_FLIGHT = 2;
  const MAX_CACHED_FRAMES = 250;
  const PREFETCH_DELAY_MS = 120;

  if (!document.getElementById('jf-live-trickplay-styles')) {
    const style = document.createElement('style');
    style.id = 'jf-live-trickplay-styles';
    style.textContent = `
      .jf-trickplay-bubble {
        position: fixed;
        z-index: 2147483640;
        pointer-events: none;
        display: none;
        background: #0d0d0f;
        border: none;
        border-radius: 12px;
        overflow: hidden;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.68);
        transform: translate3d(-50%, 0, 0);
        will-change: left, bottom;
      }
      .jf-trickplay-bubble.is-visible {
        display: block;
      }
      .jf-trickplay-bubble::after {
        content: '';
        position: absolute;
        left: 0;
        right: 0;
        bottom: 0;
        height: 44%;
        background: linear-gradient(to top, rgba(0, 0, 0, 0.72) 0%, rgba(0, 0, 0, 0.24) 55%, transparent 100%);
        pointer-events: none;
      }
      .jf-trickplay-bubble.has-chapter::after {
        height: 54%;
        background: linear-gradient(to top, rgba(0, 0, 0, 0.82) 0%, rgba(0, 0, 0, 0.36) 55%, transparent 100%);
      }
      .jf-trickplay-img {
        display: block;
        width: 300px;
        max-width: 45vw;
        height: auto;
        background: #0d0d0f;
      }
      .jf-trickplay-meta {
        position: absolute;
        left: 14px;
        right: 14px;
        bottom: 10px;
        z-index: 1;
        display: flex;
        flex-direction: column;
        gap: 2px;
        pointer-events: none;
      }
      .jf-trickplay-chapter {
        display: none;
        font-size: 0.82rem;
        font-weight: 600;
        line-height: 1.2;
        color: rgba(255, 255, 255, 0.88);
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.85);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .jf-trickplay-bubble.has-chapter .jf-trickplay-chapter {
        display: block;
      }
      .jf-trickplay-time {
        font-size: 0.98rem;
        font-weight: 700;
        line-height: 1.1;
        letter-spacing: 0.01em;
        color: #ffffff;
        text-shadow: 0 1px 4px rgba(0, 0, 0, 0.75);
        font-variant-numeric: tabular-nums;
      }
      body.jf-trickplay-showing .sliderBubble {
        opacity: 0 !important;
      }
    `;
    document.head.appendChild(style);
  }

  let pollTimer = null;
  let fetchInFlight = false;
  let refreshPending = false;
  let currentItemId = null;
  let lastVideoSrc = '';
  let intervalSec = 10;
  let durationSec = 0;

  let bubbleEl = null;
  let imgEl = null;
  let chapterEl = null;
  let timeEl = null;
  let currentChapters = [];
  let cachedBubbleWidth = 300;
  let lastLeftPx = -1;
  let lastBottomPx = -1;

  let isHoveringSlider = false;
  let isDraggingSlider = false;
  let pointerActive = false;
  let lastPointerX = 0;
  let lastPointerY = 0;

  let targetFrameIdx = -1;
  let displayedFrameIdx = -1;
  let missRetryTimer = null;
  let prefetchTimer = null;
  let osdWatchTimer = null;

  // Per-item LRU cache: frameIndex -> objectUrl
  const frameCache = new Map();
  // Active frame fetches: frameIndex -> AbortController
  const inFlight = new Map();
  // Recent 404 misses: frameIndex -> timestamp
  const missCache = new Map();

  function formatTime(totalSeconds) {
    const s = Math.max(0, Math.floor(totalSeconds));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
  }

  function parseClockText(text) {
    if (!text) return 0;
    const cleaned = text.trim().replace(/^-/, '');
    const parts = cleaned.split(':').map((p) => parseInt(p, 10));
    if (parts.some((n) => Number.isNaN(n))) return 0;
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    return 0;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest('.hide, .videoOsdBottom-hidden')) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) <= 0.05) {
      return false;
    }
    const osd = el.closest('.videoOsdBottom');
    if (osd) {
      const osdStyle = window.getComputedStyle(osd);
      if (osdStyle.display === 'none' || osdStyle.visibility === 'hidden' || parseFloat(osdStyle.opacity) <= 0.05) {
        return false;
      }
    }
    return true;
  }

  function getActiveSlider() {
    const candidates = document.querySelectorAll('.videoOsdBottom .osdPositionSlider, .osdPositionSlider');
    for (let i = 0; i < candidates.length; i++) {
      if (isElementVisible(candidates[i])) {
        return candidates[i];
      }
    }
    return null;
  }

  function getSliderHitRect(slider, sliderRect) {
    const container = slider.closest('.osdPositionSliderContainer, .mdl-slider-container, .sliderContainer');
    let left = sliderRect.left;
    let right = sliderRect.right;
    let top = sliderRect.top;
    let bottom = sliderRect.bottom;

    if (container) {
      const cRect = container.getBoundingClientRect();
      if (cRect.width > 0 && cRect.height > 0) {
        left = Math.min(left, cRect.left);
        right = Math.max(right, cRect.right);
        top = Math.min(top, cRect.top);
        bottom = Math.max(bottom, cRect.bottom);
      }
    }

    return {
      left: left - 12,
      right: right + 12,
      top: top - 28,
      bottom: bottom + 28
    };
  }

  function isPlayerOpen() {
    return Boolean(document.querySelector('.osdPositionSlider, .videoOsdBottom, #videoOsdPage'));
  }

  function ensureBubble() {
    if (bubbleEl && document.body.contains(bubbleEl)) return bubbleEl;
    const bubble = document.createElement('div');
    bubble.className = 'jf-trickplay-bubble';
    const img = document.createElement('img');
    img.className = 'jf-trickplay-img';
    img.alt = '';
    img.decoding = 'async';
    const meta = document.createElement('div');
    meta.className = 'jf-trickplay-meta';
    const chapter = document.createElement('div');
    chapter.className = 'jf-trickplay-chapter';
    const time = document.createElement('div');
    time.className = 'jf-trickplay-time';
    meta.append(chapter, time);
    bubble.append(img, meta);
    document.body.appendChild(bubble);

    bubbleEl = bubble;
    imgEl = img;
    chapterEl = chapter;
    timeEl = time;
    cachedBubbleWidth = Math.min(300, Math.round(window.innerWidth * 0.45));
    lastLeftPx = -1;
    lastBottomPx = -1;
    return bubble;
  }

  function clearTimers() {
    if (missRetryTimer) {
      clearTimeout(missRetryTimer);
      missRetryTimer = null;
    }
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    if (osdWatchTimer) {
      clearInterval(osdWatchTimer);
      osdWatchTimer = null;
    }
  }

  function ensureOsdWatch() {
    if (osdWatchTimer) return;
    osdWatchTimer = setInterval(() => {
      if (!isHoveringSlider && (!bubbleEl || !bubbleEl.classList.contains('is-visible'))) {
        clearInterval(osdWatchTimer);
        osdWatchTimer = null;
        return;
      }
      if (!getActiveSlider()) {
        hideBubble(false);
      }
    }, 300);
  }

  function abortInFlight() {
    for (const controller of inFlight.values()) {
      try {
        controller.abort();
      } catch (_) {}
    }
    inFlight.clear();
  }

  function clearFrameCache() {
    for (const url of frameCache.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch (_) {}
    }
    frameCache.clear();
  }

  function cacheFrame(frameIndex, objectUrl) {
    if (frameCache.has(frameIndex)) {
      const existing = frameCache.get(frameIndex);
      if (existing !== objectUrl) {
        try { URL.revokeObjectURL(existing); } catch (_) {}
      }
      frameCache.delete(frameIndex);
    }
    frameCache.set(frameIndex, objectUrl);

    while (frameCache.size > MAX_CACHED_FRAMES) {
      const oldestKey = frameCache.keys().next().value;
      const oldestUrl = frameCache.get(oldestKey);
      frameCache.delete(oldestKey);
      if (oldestUrl) {
        try { URL.revokeObjectURL(oldestUrl); } catch (_) {}
      }
    }
  }

  function getCachedFrame(frameIndex) {
    const url = frameCache.get(frameIndex);
    if (!url) return null;
    // Refresh LRU order
    frameCache.delete(frameIndex);
    frameCache.set(frameIndex, url);
    return url;
  }

  function hideBubble(keepHoverState) {
    if (!keepHoverState) {
      isHoveringSlider = false;
      targetFrameIdx = -1;
      abortInFlight();
    }
    clearTimers();
    if (bubbleEl) bubbleEl.classList.remove('is-visible');
    document.body.classList.remove('jf-trickplay-showing');
    displayedFrameIdx = -1;
  }

  function resetItemCaches() {
    abortInFlight();
    clearTimers();
    clearFrameCache();
    missCache.clear();
    targetFrameIdx = -1;
    displayedFrameIdx = -1;
  }

  function clearActiveItem() {
    hideBubble(false);
    resetItemCaches();
    if (imgEl) {
      imgEl.removeAttribute('src');
    }
    if (chapterEl) {
      chapterEl.textContent = '';
    }
    if (bubbleEl) {
      bubbleEl.classList.remove('has-chapter');
    }
    currentItemId = null;
    currentChapters = [];
    durationSec = 0;
  }

  function resetState() {
    clearActiveItem();
    if (bubbleEl && bubbleEl.parentElement) bubbleEl.remove();
    bubbleEl = null;
    imgEl = null;
    chapterEl = null;
    timeEl = null;
    lastVideoSrc = '';
    refreshPending = false;
    isDraggingSlider = false;
  }

  async function querySessions(api, params) {
    try {
      if (typeof api.getSessions === 'function') {
        return await api.getSessions(params);
      }
      if (typeof api.getJSON === 'function' && typeof api.getUrl === 'function') {
        return await api.getJSON(api.getUrl('Sessions', params));
      }
    } catch (e) {
      return null;
    }
    return null;
  }

  async function fetchActiveSession() {
    const api = window.ApiClient;
    if (!api) return { ok: false, session: null };

    const deviceId = typeof api.deviceId === 'function' ? api.deviceId() : api._deviceId;
    const userId = typeof api.getCurrentUserId === 'function' ? api.getCurrentUserId() : null;

    let anyOk = false;
    let sessions = deviceId ? await querySessions(api, { deviceId }) : null;
    if (Array.isArray(sessions)) anyOk = true;
    if (!Array.isArray(sessions) || !sessions.some((s) => s && s.NowPlayingItem)) {
      const fallback = await querySessions(api, userId ? { controllableByUserId: userId } : {});
      if (Array.isArray(fallback)) {
        anyOk = true;
        if (fallback.length) {
          sessions = fallback;
        }
      }
    }

    if (!Array.isArray(sessions) || !sessions.length) {
      return { ok: anyOk, session: null };
    }

    if (deviceId) {
      const devLower = String(deviceId).toLowerCase();
      const exact = sessions.find((s) => s && s.DeviceId && String(s.DeviceId).toLowerCase() === devLower && s.NowPlayingItem);
      if (exact) return { ok: true, session: exact };
    }
    if (userId) {
      const byUser = sessions.find((s) => s && s.UserId === userId && s.NowPlayingItem);
      if (byUser) return { ok: true, session: byUser };
    }
    return { ok: true, session: sessions.find((s) => s && s.NowPlayingItem) || null };
  }

  function normalizeChapters(chapters) {
    if (!Array.isArray(chapters) || !chapters.length) return [];
    const list = [];
    for (let i = 0; i < chapters.length; i++) {
      const c = chapters[i];
      if (!c || typeof c.StartPositionTicks !== 'number' || !isFinite(c.StartPositionTicks)) continue;
      const name = typeof c.Name === 'string' ? c.Name.trim() : '';
      list.push({ startSec: c.StartPositionTicks / 10000000, name });
    }
    list.sort((a, b) => a.startSec - b.startSec);
    return list;
  }

  async function loadItemChapters(api, item) {
    const fromSession = normalizeChapters(item && item.Chapters);
    if (fromSession.length) {
      currentChapters = fromSession;
      return;
    }
    if (!api || !item || !item.Id || typeof api.getItem !== 'function') return;
    const itemId = item.Id;
    try {
      const userId = typeof api.getCurrentUserId === 'function' ? api.getCurrentUserId() : null;
      if (!userId) return;
      const fullItem = await api.getItem(userId, itemId);
      if (currentItemId !== itemId) return;
      currentChapters = normalizeChapters(fullItem && fullItem.Chapters);
    } catch (_) {}
  }

  function getChapterTitle(slider, clampedFrac, hoverSec) {
    if (slider && typeof slider.getMarkerInfo === 'function') {
      try {
        const markers = slider.getMarkerInfo();
        if (Array.isArray(markers) && markers.length) {
          let hasFinite = false;
          let matched = '';
          for (let i = 0; i < markers.length; i++) {
            const m = markers[i];
            if (!m || typeof m.progress !== 'number' || !isFinite(m.progress)) continue;
            hasFinite = true;
            if (clampedFrac + 1e-6 >= m.progress) {
              matched = typeof m.name === 'string' ? m.name.trim() : '';
            }
          }
          if (hasFinite) return matched;
        }
      } catch (_) {}
    }

    if (currentChapters.length) {
      let matched = '';
      for (let i = 0; i < currentChapters.length; i++) {
        const c = currentChapters[i];
        if (hoverSec + 1e-3 >= c.startSec) {
          matched = c.name;
        }
      }
      return matched;
    }

    return '';
  }

  function requestSessionRefresh() {
    if (!isPlayerOpen()) return;
    if (fetchInFlight) {
      refreshPending = true;
      return;
    }
    refreshSession();
  }

  async function refreshSession() {
    if (!isPlayerOpen()) return;
    if (fetchInFlight) {
      refreshPending = true;
      return;
    }
    fetchInFlight = true;
    refreshPending = false;
    let attachedNewItem = false;
    try {
      const api = window.ApiClient;
      const res = await fetchActiveSession();
      const session = res && res.session;
      const item = session && session.NowPlayingItem;
      if (!api || !item || !item.Id) {
        if (res && res.ok && currentItemId) {
          clearActiveItem();
        }
        return;
      }

      if (currentItemId === item.Id) {
        if (item.RunTimeTicks) {
          durationSec = item.RunTimeTicks / 10000000;
        }
        return;
      }

      clearActiveItem();
      currentItemId = item.Id;
      if (item.RunTimeTicks) {
        durationSec = item.RunTimeTicks / 10000000;
      }
      intervalSec = 10;
      attachedNewItem = true;
      loadItemChapters(api, item);
      console.log('[LiveTrickplay] Attached to item', item.Id, item.Name || '');

      const mediaSourceId = session.PlayState && session.PlayState.MediaSourceId;
      const posTicks = session.PlayState && session.PlayState.PositionTicks;
      const posSec = posTicks ? Math.floor(posTicks / 10000000) : 0;

      try {
        const startUrl = api.getUrl(`LiveTrickplay/${item.Id}/Start`, {
          ...(mediaSourceId ? { mediaSourceId } : {}),
          positionSeconds: posSec
        });
        const startRes = await api.ajax({ type: 'POST', url: startUrl, dataType: 'json' });
        if (startRes && startRes.IntervalSeconds) {
          intervalSec = Math.max(2, startRes.IntervalSeconds);
        }
      } catch (e) {
        try {
          const info = await api.getJSON(api.getUrl(`LiveTrickplay/${item.Id}/Info`));
          if (info && info.IntervalSeconds) {
            intervalSec = Math.max(2, info.IntervalSeconds);
          }
        } catch (_) {}
      }
    } finally {
      fetchInFlight = false;
      if (refreshPending && isPlayerOpen()) {
        refreshPending = false;
        refreshSession();
      } else {
        scheduleNextPoll();
      }
      if (attachedNewItem && pointerActive) {
        updateHoverAt(lastPointerX, lastPointerY, null);
      }
    }
  }

  function scheduleNextPoll() {
    clearTimeout(pollTimer);
    if (!isPlayerOpen()) return;
    pollTimer = setTimeout(refreshSession, currentItemId ? POLL_IDLE_MS : POLL_FAST_MS);
  }

  function getDurationSeconds() {
    if (durationSec > 0) return durationSec;
    const video = document.querySelector('video');
    if (video && isFinite(video.duration) && video.duration > 0) return video.duration;
    const durEl = document.querySelector('.osdDurationText');
    if (durEl) {
      const parsed = parseClockText(durEl.textContent);
      if (parsed > 0) return parsed;
    }
    return 0;
  }

  function getMaxFrameIndex(duration) {
    if (!duration || duration <= 0) return 0;
    return Math.max(0, Math.ceil(duration / intervalSec) - 1);
  }

  function isRecentlyMissed(frameIndex) {
    const missedAt = missCache.get(frameIndex);
    if (!missedAt) return false;
    if ((Date.now() - missedAt) < MISS_RETRY_MS) return true;
    missCache.delete(frameIndex);
    return false;
  }

  function decodeObjectUrl(objectUrl) {
    return new Promise((resolve) => {
      const probe = new Image();
      probe.decoding = 'async';
      probe.src = objectUrl;
      if (typeof probe.decode === 'function') {
        probe.decode().then(() => resolve(true)).catch(() => resolve(true));
      } else {
        probe.onload = () => resolve(true);
        probe.onerror = () => resolve(false);
      }
    });
  }

  function showFrame(frameIndex, objectUrl) {
    if (!bubbleEl || !imgEl) return;
    if (imgEl.src !== objectUrl) {
      imgEl.src = objectUrl;
    }
    displayedFrameIdx = frameIndex;
    if (!bubbleEl.classList.contains('is-visible')) {
      bubbleEl.classList.add('is-visible');
    }
    if (!document.body.classList.contains('jf-trickplay-showing')) {
      document.body.classList.add('jf-trickplay-showing');
    }
    if (bubbleEl.offsetWidth > 0) {
      cachedBubbleWidth = bubbleEl.offsetWidth;
    }
  }

  function scheduleMissRetry(frameIndex) {
    if (missRetryTimer) clearTimeout(missRetryTimer);
    const missedAt = missCache.get(frameIndex) || Date.now();
    const delay = Math.max(200, MISS_RETRY_MS - (Date.now() - missedAt) + 50);
    missRetryTimer = setTimeout(() => {
      missRetryTimer = null;
      if (!isHoveringSlider || targetFrameIdx !== frameIndex || !currentItemId) return;
      missCache.delete(frameIndex);
      requestFrame(frameIndex);
    }, delay);
  }

  function scheduleNeighborPrefetch(centerIdx) {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      if (!isHoveringSlider || !currentItemId || inFlight.size > 0) return;
      if (targetFrameIdx !== centerIdx) return;

      const maxIdx = getMaxFrameIndex(getDurationSeconds());
      const neighbors = [centerIdx + 1, centerIdx - 1];
      for (let i = 0; i < neighbors.length; i++) {
        const idx = neighbors[i];
        if (idx < 0 || idx > maxIdx) continue;
        if (frameCache.has(idx) || inFlight.has(idx) || isRecentlyMissed(idx)) continue;
        fetchFrame(idx, true);
        break; // Prefetch at most 1 neighbor at a time to stay gentle on disk
      }
    }, PREFETCH_DELAY_MS);
  }

  function drainPending() {
    if (!isHoveringSlider || targetFrameIdx < 0 || !currentItemId) return;

    const cached = getCachedFrame(targetFrameIdx);
    if (cached) {
      if (displayedFrameIdx !== targetFrameIdx || !bubbleEl || !bubbleEl.classList.contains('is-visible')) {
        showFrame(targetFrameIdx, cached);
      }
      if (inFlight.size === 0) {
        scheduleNeighborPrefetch(targetFrameIdx);
      }
      return;
    }

    if (inFlight.size >= MAX_IN_FLIGHT) return;
    if (inFlight.has(targetFrameIdx)) return;
    if (isRecentlyMissed(targetFrameIdx)) return;

    fetchFrame(targetFrameIdx, false);
  }

  async function fetchFrame(frameIndex, isPrefetch) {
    const api = window.ApiClient;
    const itemId = currentItemId;
    if (!api || !itemId || inFlight.has(frameIndex)) return;

    const controller = new AbortController();
    inFlight.set(frameIndex, controller);

    const frameUrl = api.getUrl(`LiveTrickplay/${itemId}/Frame/${frameIndex}.jpg`);
    let objectUrl = null;

    try {
      const res = await fetch(frameUrl, {
        signal: controller.signal,
        credentials: 'same-origin',
        cache: 'force-cache'
      });

      if (itemId !== currentItemId) return;

      if (!res.ok) {
        if (res.status === 404) {
          missCache.set(frameIndex, Date.now());
          if (!isPrefetch && isHoveringSlider && targetFrameIdx === frameIndex) {
            hideBubble(true);
            scheduleMissRetry(frameIndex);
          }
        }
        return;
      }

      const blob = await res.blob();
      if (itemId !== currentItemId || controller.signal.aborted) return;

      objectUrl = URL.createObjectURL(blob);
      const ok = await decodeObjectUrl(objectUrl);
      if (!ok || itemId !== currentItemId) {
        try { URL.revokeObjectURL(objectUrl); } catch (_) {}
        return;
      }

      cacheFrame(frameIndex, objectUrl);
      objectUrl = null; // Ownership transferred to frameCache
      missCache.delete(frameIndex);

      if (isHoveringSlider && targetFrameIdx >= 0 && bubbleEl && imgEl) {
        const isVisible = bubbleEl.classList.contains('is-visible');
        const isExact = frameIndex === targetFrameIdx;
        const isCloser = displayedFrameIdx < 0 ||
          Math.abs(frameIndex - targetFrameIdx) < Math.abs(displayedFrameIdx - targetFrameIdx);

        if (isExact || !isVisible || isCloser) {
          showFrame(frameIndex, frameCache.get(frameIndex));
        }
      }
    } catch (err) {
      if (objectUrl) {
        try { URL.revokeObjectURL(objectUrl); } catch (_) {}
      }
      if (err && err.name === 'AbortError') return;
      // Transient network error: short miss backoff only for foreground requests
      if (!isPrefetch && itemId === currentItemId) {
        missCache.set(frameIndex, Date.now());
        if (isHoveringSlider && targetFrameIdx === frameIndex) {
          hideBubble(true);
          scheduleMissRetry(frameIndex);
        }
      }
    } finally {
      if (inFlight.get(frameIndex) === controller) {
        inFlight.delete(frameIndex);
      }
      if (itemId === currentItemId) {
        drainPending();
      }
    }
  }

  function requestFrame(frameIndex) {
    targetFrameIdx = frameIndex;

    const cached = getCachedFrame(frameIndex);
    if (cached) {
      if (missRetryTimer) {
        clearTimeout(missRetryTimer);
        missRetryTimer = null;
      }
      if (displayedFrameIdx !== frameIndex || !bubbleEl || !bubbleEl.classList.contains('is-visible')) {
        showFrame(frameIndex, cached);
      }
      if (inFlight.size === 0) {
        scheduleNeighborPrefetch(frameIndex);
      }
      return;
    }

    if (isRecentlyMissed(frameIndex)) {
      hideBubble(true);
      scheduleMissRetry(frameIndex);
      return;
    }

    if (inFlight.has(frameIndex)) return;
    if (inFlight.size < MAX_IN_FLIGHT) {
      fetchFrame(frameIndex, false);
    }
    // Otherwise let the 1-2 in-flight fetches finish and drainPending() will pick up targetFrameIdx
  }

  function positionBubble(sliderRect, clientX) {
    const bubble = ensureBubble();
    const bubbleW = cachedBubbleWidth || 300;
    const halfW = bubbleW / 2;
    const clampedX = Math.round(Math.min(window.innerWidth - halfW - 12, Math.max(halfW + 12, clientX)));
    const bottomPx = Math.round(Math.max(24, window.innerHeight - sliderRect.top + 28));

    if (clampedX !== lastLeftPx) {
      bubble.style.left = `${clampedX}px`;
      lastLeftPx = clampedX;
    }
    if (bottomPx !== lastBottomPx) {
      bubble.style.bottom = `${bottomPx}px`;
      lastBottomPx = bottomPx;
    }
  }

  function updatePreviewForFraction(slider, sliderRect, fraction, clientX) {
    const api = window.ApiClient;
    if (!api) return;

    if (!currentItemId) {
      refreshSession();
      return;
    }

    const duration = getDurationSeconds();
    if (!duration || duration <= 0) {
      hideBubble(false);
      return;
    }

    const clampedFrac = Math.min(1, Math.max(0, fraction));
    const hoverSec = clampedFrac * duration;
    const maxIdx = getMaxFrameIndex(duration);
    const frameIndex = Math.min(maxIdx, Math.max(0, Math.floor(hoverSec / intervalSec)));

    isHoveringSlider = true;
    ensureOsdWatch();
    ensureBubble();
    const chapterTitle = getChapterTitle(slider, clampedFrac, hoverSec);
    if (chapterTitle) {
      if (chapterEl.textContent !== chapterTitle) {
        chapterEl.textContent = chapterTitle;
      }
      bubbleEl.classList.add('has-chapter');
    } else {
      if (chapterEl.textContent) {
        chapterEl.textContent = '';
      }
      bubbleEl.classList.remove('has-chapter');
    }
    timeEl.textContent = formatTime(hoverSec);
    positionBubble(sliderRect, clientX);
    requestFrame(frameIndex);
  }

  function updateHoverAt(clientX, clientY, target) {
    const slider = getActiveSlider();
    if (!slider) {
      if (isHoveringSlider || (bubbleEl && bubbleEl.classList.contains('is-visible'))) {
        hideBubble(false);
      }
      return;
    }

    const sliderRect = slider.getBoundingClientRect();
    if (!sliderRect.width || !sliderRect.height) {
      hideBubble(false);
      return;
    }

    const hitRect = getSliderHitRect(slider, sliderRect);
    const directTargetHit = Boolean(
      target &&
      typeof target.closest === 'function' &&
      target.closest('.osdPositionSlider, .osdPositionSliderContainer, .mdl-slider-container') &&
      (target === slider || target.closest('.osdPositionSliderContainer, .mdl-slider-container')?.contains(slider))
    );

    const inBounds = isDraggingSlider || directTargetHit || (
      clientX >= hitRect.left &&
      clientX <= hitRect.right &&
      clientY >= hitRect.top &&
      clientY <= hitRect.bottom
    );

    if (!inBounds) {
      if (isHoveringSlider || (bubbleEl && bubbleEl.classList.contains('is-visible'))) {
        hideBubble(false);
      }
      return;
    }

    const fraction = (clientX - sliderRect.left) / sliderRect.width;
    updatePreviewForFraction(slider, sliderRect, fraction, clientX);
  }

  function onPointerMove(e) {
    pointerActive = true;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    updateHoverAt(e.clientX, e.clientY, e.target);
  }

  function onPointerDown(e) {
    pointerActive = true;
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
    const slider = getActiveSlider();
    if (slider && e.target === slider) {
      isDraggingSlider = true;
    }
    updateHoverAt(e.clientX, e.clientY, e.target);
  }

  function onPointerUp() {
    if (isDraggingSlider) {
      isDraggingSlider = false;
      if (pointerActive) {
        updateHoverAt(lastPointerX, lastPointerY, null);
      } else {
        hideBubble(false);
      }
    }
  }

  function onSliderInput(e) {
    const target = e.target;
    if (!target || !target.classList || !target.classList.contains('osdPositionSlider')) return;
    if (!isElementVisible(target)) return;

    isDraggingSlider = true;
    const min = parseFloat(target.min) || 0;
    const max = parseFloat(target.max) || 100;
    const val = parseFloat(target.value);
    if (!isFinite(val) || max <= min) return;

    const fraction = Math.min(1, Math.max(0, (val - min) / (max - min)));
    const rect = target.getBoundingClientRect();
    if (!rect.width) return;

    const clientX = rect.left + fraction * rect.width;
    updatePreviewForFraction(target, rect, fraction, clientX);
  }

  function onSliderChange(e) {
    const target = e.target;
    if (!target || !target.classList || !target.classList.contains('osdPositionSlider')) return;
    isDraggingSlider = false;
  }

  function onDocumentLeave() {
    pointerActive = false;
    if (!isDraggingSlider) {
      hideBubble(false);
    }
  }

  function onVideoEvent(e) {
    if (!e.target || e.target.tagName !== 'VIDEO' || !isPlayerOpen()) return;
    const src = e.target.currentSrc || e.target.src || '';
    if (src && lastVideoSrc && src !== lastVideoSrc) {
      clearActiveItem();
    }
    if (src) {
      lastVideoSrc = src;
    }
    requestSessionRefresh();
  }

  function onVideoTransition(e) {
    if (!e.target || e.target.tagName !== 'VIDEO' || !isPlayerOpen()) return;
    if (e.type === 'loadstart') {
      const src = e.target.currentSrc || e.target.src || '';
      if (src && src === lastVideoSrc) return;
      lastVideoSrc = src;
    } else {
      lastVideoSrc = '';
    }
    clearActiveItem();
    requestSessionRefresh();
  }

  function onTrackButtonClick(e) {
    if (!isPlayerOpen() || !e.target || typeof e.target.closest !== 'function') return;
    if (e.target.closest('.btnNextTrack, .btnPreviousTrack')) {
      lastVideoSrc = '';
      clearActiveItem();
      requestSessionRefresh();
    }
  }

  function syncPlayerLifecycle() {
    if (!isPlayerOpen()) {
      clearTimeout(pollTimer);
      pollTimer = null;
      resetState();
      return;
    }
    if (isHoveringSlider && !getActiveSlider()) {
      hideBubble(false);
    }
    if (!pollTimer) {
      refreshSession();
    }
  }

  const moveEvent = window.PointerEvent ? 'pointermove' : 'mousemove';
  const downEvent = window.PointerEvent ? 'pointerdown' : 'mousedown';
  const upEvent = window.PointerEvent ? 'pointerup' : 'mouseup';

  document.addEventListener(moveEvent, onPointerMove, { capture: true, passive: true });
  document.addEventListener(downEvent, onPointerDown, { capture: true, passive: true });
  document.addEventListener(upEvent, onPointerUp, { capture: true, passive: true });
  if (window.PointerEvent) {
    document.addEventListener('pointercancel', onPointerUp, { capture: true, passive: true });
  }
  document.addEventListener('input', onSliderInput, { capture: true, passive: true });
  document.addEventListener('change', onSliderChange, { capture: true, passive: true });
  document.addEventListener('emptied', onVideoTransition, { capture: true, passive: true });
  document.addEventListener('ended', onVideoTransition, { capture: true, passive: true });
  document.addEventListener('loadstart', onVideoTransition, { capture: true, passive: true });
  document.addEventListener('loadedmetadata', onVideoEvent, { capture: true, passive: true });
  document.addEventListener('play', onVideoEvent, { capture: true, passive: true });
  document.addEventListener('playing', onVideoEvent, { capture: true, passive: true });
  document.addEventListener('click', onTrackButtonClick, { capture: true, passive: true });

  document.documentElement.addEventListener('mouseleave', onDocumentLeave);
  window.addEventListener('blur', onDocumentLeave);
  window.addEventListener('resize', () => {
    cachedBubbleWidth = Math.min(300, Math.round(window.innerWidth * 0.45));
  }, { passive: true });

  let debounceTimer = null;
  function scheduleSync() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(syncPlayerLifecycle, 150);
  }

  new MutationObserver(scheduleSync).observe(document.body, {
    childList: true,
    subtree: true
  });
  document.addEventListener('viewshow', scheduleSync);
  window.addEventListener('popstate', scheduleSync);
  syncPlayerLifecycle();
})();
