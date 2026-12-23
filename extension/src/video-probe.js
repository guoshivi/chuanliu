// Qianchuan Video Compliance Prober (9:16 / 16:9, short>=720, long<=2560, 4.2-299.5s, <=450MB, >=700kbps)
(() => {
  if (window.__doubaoRustProbe) return;
  const MIN_SHORT = 720, MAX_LONG = 2560, RATIO = 9 / 16, TOL = RATIO * 0.01;
  const MIN_SEC = 4.2, MAX_SEC = 299.5, MAX_BYTES = 450 * 1024 * 1024, MIN_KBPS = 700;
  function classify(w, h, durRaw, sizeBytes) {
    const d = durRaw > 1000 ? durRaw / 1000 : Number(durRaw || 0);
    if (d < 0) return { ok: false, reason: '作品不可用' };
    if (d > 0 && (d < MIN_SEC || d > MAX_SEC)) return { ok: false, reason: `时长不合规 ${d.toFixed(1)}s` };
    if (sizeBytes > MAX_BYTES) return { ok: false, reason: '超过 450MB 限制' };
    if (sizeBytes > 0 && d > 0 && (sizeBytes * 8 / d / 1000) < MIN_KBPS) return { ok: false, reason: '码率低于 700kbps' };
    if (w && h) {
      const s = Math.min(w, h), l = Math.max(w, h);
      if (s < MIN_SHORT || l > MAX_LONG) return { ok: false, reason: `分辨率 ${w}x${h} 超出范围` };
      if (Math.abs(s / l - RATIO) > TOL) return { ok: false, reason: `非 9:16 或 16:9 比例 (${w}x${h})` };
    }
    return { ok: true, reason: '' };
  }
  window.__doubaoRustProbe = { classify };
})();
