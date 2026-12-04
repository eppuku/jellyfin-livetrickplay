(function () {
  'use strict';

  if (window.__jfLiveTrickplayLoaded) return;
  window.__jfLiveTrickplayLoaded = true;

  const POLL_FAST_MS = 1500;
  const POLL_IDLE_MS = 5000;
  const MISS_RETRY_MS = 1500;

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
        transform: translateX(-50%);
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
      .jf-trickplay-img {
        display: block;
        width: 300px;
        max-width: 45vw;
        height: auto;
        background: #0d0d0f;
      }
      .jf-trickplay-time {
        position: absolute;
        left: 14px;
        bottom: 11px;
        z-index: 1;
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
  let currentItemId = null;
  let intervalSec = 10;
  let durationSec = 0;
  let bubbleEl = null;
  let imgEl = null;
  let timeEl = null;
  let lastFrameIdx = -1;
  let requestSeq = 0;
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

  function getActiveSlider() {
    const slider = document.querySelector('.videoOsdBottom .osdPositionSlider')
      || document.querySelector('.osdPositionSlider');
    if (!slider) return null;
    const osd = slider.closest('.videoOsdBottom');
    if (osd && (osd.classList.contains('hide') || osd.classList.contains('videoOsdBottom-hidden'))) {
      return null;
    }
    return slider;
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
    const time = document.createElement('div');
    time.className = 'jf-trickplay-time';
    bubble.append(img, time);
    document.body.appendChild(bubble);

    bubbleEl = bubble;
    imgEl = img;
    timeEl = time;
    return bubble;
  }

  function hideBubble() {
    if (bubbleEl) bubbleEl.classList.remove('is-visible');
    document.body.classList.remove('jf-trickplay-showing');
    lastFrameIdx = -1;
  }

  function resetState() {
    hideBubble();
    if (bubbleEl && bubbleEl.parentElement) bubbleEl.remove();
    bubbleEl = null;
    imgEl = null;
    timeEl = null;
    currentItemId = null;
    durationSec = 0;
    lastFrameIdx = -1;
    missCache.clear();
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
    if (!api) return null;

    const deviceId = typeof api.deviceId === 'function' ? api.deviceId() : api._deviceId;
    const userId = typeof api.getCurrentUserId === 'function' ? api.getCurrentUserId() : null;

    let sessions = deviceId ? await querySessions(api, { deviceId }) : null;
    if (!Array.isArray(sessions) || !sessions.some((s) => s && s.NowPlayingItem)) {
      const fallback = await querySessions(api, userId ? { controllableByUserId: userId } : {});
      if (Array.isArray(fallback) && fallback.length) {
        sessions = fallback;
      }
    }

    if (!Array.isArray(sessions) || !sessions.length) return null;

    if (deviceId) {
      const devLower = String(deviceId).toLowerCase();
      const exact = sessions.find((s) => s && s.DeviceId && String(s.DeviceId).toLowerCase() === devLower && s.NowPlayingItem);
      if (exact) return exact;
    }
    if (userId) {
      const byUser = sessions.find((s) => s && s.UserId === userId && s.NowPlayingItem);
      if (byUser) return byUser;
    }
    return sessions.find((s) => s && s.NowPlayingItem) || null;
  }

  async function refreshSession() {
    if (fetchInFlight || !isPlayerOpen()) return;
    fetchInFlight = true;
    try {
      const api = window.ApiClient;
      const session = await fetchActiveSession();
      const item = session && session.NowPlayingItem;
      if (!api || !item || !item.Id) return;

      if (item.RunTimeTicks) {
        durationSec = item.RunTimeTicks / 10000000;
      }

      if (currentItemId === item.Id) return;

      currentItemId = item.Id;
      intervalSec = 10;
      lastFrameIdx = -1;
      missCache.clear();
      console.log('[LiveTrickplay] Attached to item', item.Id, item.Name || '');

      const mediaSourceId = session.PlayState && session.PlayState.MediaSourceId;
      const posTicks = session.PlayState && session.PlayState.PositionTicks;
      const posSec = posTicks ? Math.floor(posTicks / 10000000) : 0;

      try {
        const startUrl = api.getUrl(`LiveTrickplay/${item.Id}/Start`, {
          ...(mediaSourceId ? { mediaSourceId } : {}),
          positionSeconds: posSec
        });
        const res = await api.ajax({ type: 'POST', url: startUrl, dataType: 'json' });
        if (res && res.IntervalSeconds) {
          intervalSec = Math.max(2, res.IntervalSeconds);
        }
      } catch (e) {
        // Fallback: try GET Info so we still know the interval
        try {
          const info = await api.getJSON(api.getUrl(`LiveTrickplay/${item.Id}/Info`));
          if (info && info.IntervalSeconds) {
            intervalSec = Math.max(2, info.IntervalSeconds);
          }
        } catch (_) {}
      }
    } finally {
      fetchInFlight = false;
      scheduleNextPoll();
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

  function onPointerMove(e) {
    const slider = getActiveSlider();
    if (!slider) {
      if (bubbleEl && bubbleEl.classList.contains('is-visible')) hideBubble();
      return;
    }

    const rect = slider.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      hideBubble();
      return;
    }

    const padY = 26;
    const inBounds = e.clientX >= rect.left - 8 &&
      e.clientX <= rect.right + 8 &&
      e.clientY >= rect.top - padY &&
      e.clientY <= rect.bottom + padY;

    if (!inBounds) {
      if (bubbleEl && bubbleEl.classList.contains('is-visible')) hideBubble();
      return;
    }

    const api = window.ApiClient;
    if (!api) return;

    if (!currentItemId) {
      refreshSession();
      return;
    }

    const duration = getDurationSeconds();
    if (!duration || duration <= 0) {
      hideBubble();
      return;
    }

    const fraction = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const hoverSec = fraction * duration;
    const frameIndex = Math.max(0, Math.floor(hoverSec / intervalSec));

    const bubble = ensureBubble();
    timeEl.textContent = formatTime(hoverSec);

    const bubbleW = bubble.offsetWidth || 300;
    const halfW = bubbleW / 2;
    const clampedX = Math.min(window.innerWidth - halfW - 12, Math.max(halfW + 12, e.clientX));
    bubble.style.left = `${clampedX}px`;
    bubble.style.bottom = `${Math.max(24, window.innerHeight - rect.top + 28)}px`;

    if (frameIndex === lastFrameIdx && bubble.classList.contains('is-visible')) {
      return;
    }

    const missedAt = missCache.get(frameIndex);
    if (missedAt && (Date.now() - missedAt) < MISS_RETRY_MS) {
      hideBubble();
      return;
    }

    lastFrameIdx = frameIndex;
    const seq = ++requestSeq;
    const frameUrl = api.getUrl(`LiveTrickplay/${currentItemId}/Frame/${frameIndex}.jpg`);

    const probe = new Image();
    probe.onload = () => {
      if (seq !== requestSeq || !bubbleEl || !imgEl) return;
      missCache.delete(frameIndex);
      imgEl.src = frameUrl;
      bubbleEl.classList.add('is-visible');
      document.body.classList.add('jf-trickplay-showing');
    };
    probe.onerror = () => {
      if (seq !== requestSeq) return;
      missCache.set(frameIndex, Date.now());
      hideBubble();
    };
    probe.src = frameUrl;
  }

  function syncPlayerLifecycle() {
    if (!isPlayerOpen()) {
      clearTimeout(pollTimer);
      pollTimer = null;
      resetState();
      return;
    }
    if (!pollTimer) {
      refreshSession();
    }
  }

  document.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  document.addEventListener('mousemove', onPointerMove, { capture: true, passive: true });
  document.addEventListener('pointerleave', hideBubble);
  window.addEventListener('blur', hideBubble);

  let debounceTimer = null;
  function scheduleSync() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(syncPlayerLifecycle, 150);
  }

  new MutationObserver(scheduleSync).observe(document.body, { childList: true, subtree: true });
  document.addEventListener('viewshow', scheduleSync);
  window.addEventListener('popstate', scheduleSync);
  syncPlayerLifecycle();
})();
