// Timeline helpers for the Drama studio renderer.
// The renderer used to hardcode 3.5 s per scene; the selected clip length must win.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.DramaTimeline = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_CLIP_SECONDS = 15;
  const MIN_SCENE_MS = 2000;

  function sceneDurationMs(clipSeconds) {
    const seconds = Number(clipSeconds);
    const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_CLIP_SECONDS;
    return Math.max(MIN_SCENE_MS, Math.round(safe * 1000));
  }

  function totalDurationMs(clipCount, clipSeconds) {
    return sceneDurationMs(clipSeconds) * Math.max(0, Number(clipCount) || 0);
  }

  function retryDelayMs(retryAfterSeconds, maxSeconds = 60) {
    const seconds = Number(retryAfterSeconds);
    const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 30;
    return Math.min(maxSeconds, Math.max(5, Math.round(safe))) * 1000;
  }

  return { sceneDurationMs, totalDurationMs, retryDelayMs, DEFAULT_CLIP_SECONDS };
});
