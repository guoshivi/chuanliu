// Qianchuan Break-Even ROI Helper (Formula: 1 / (commission * 0.9 * (1 - returnRate)) * multiplier)
(() => {
  if (window.__doubaoRustRoi) return;
  window.__doubaoRustRoi = {
    calculateBaseROI(ratePct, returnRatePct = 15) {
      const r = ratePct > 1 ? ratePct / 100 : ratePct;
      const ret = returnRatePct / 100;
      if (!(r > 0) || ret < 0 || ret >= 1) return null;
      return 1 / (r * 0.9 * (1 - ret));
    },
    formatPlanName(ratePct, baseRoi) {
      const d = new Date();
      const mmdd = `${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
      return `${mmdd}(佣${Number(ratePct.toFixed(2))}%--保本${baseRoi.toFixed(2)})`;
    }
  };
})();
