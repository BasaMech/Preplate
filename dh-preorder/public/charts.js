/* charts.js — tiny inline-SVG chart helpers. No libraries, no network. */
(function (global) {
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const nice = (min, max, ticks = 4) => {
    if (min === max) { min -= 1; max += 1; }
    const span = max - min;
    const step0 = span / ticks;
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const norm = step0 / mag;
    const step = (norm >= 5 ? 10 : norm >= 2 ? 5 : norm >= 1 ? 2 : 1) * mag;
    const lo = Math.floor(min / step) * step, hi = Math.ceil(max / step) * step;
    const out = [];
    for (let v = lo; v <= hi + step * 0.001; v += step) out.push(+v.toFixed(6));
    return { lo, hi, ticks: out };
  };
  const fmt = (v) => Math.abs(v) >= 1000 ? (v / 1000).toFixed(v % 1000 === 0 ? 0 : 1) + 'k'
    : Math.abs(v) < 1 && v !== 0 ? v.toFixed(2) : String(Math.round(v * 10) / 10);

  /**
   * line({labels, series:[{name,values,color,axis,area,dash}], height, yLabel, y2Label, yPct})
   */
  function line(cfg) {
    const W = 780, H = cfg.height || 260;
    const hasRight = cfg.series.some((s) => s.axis === 'right');
    const P = { l: 48, r: hasRight ? 48 : 16, t: 14, b: 30 };
    const labels = cfg.labels || [];
    const n = labels.length;
    const left = cfg.series.filter((s) => s.axis !== 'right');
    const right = cfg.series.filter((s) => s.axis === 'right');
    const vals = (arr) => arr.flatMap((s) => s.values).filter((v) => v != null && isFinite(v));
    const L = nice(Math.min(0, ...vals(left)), Math.max(...vals(left), 1));
    const R = hasRight ? nice(Math.min(0, ...vals(right)), Math.max(...vals(right), 0.01)) : null;
    const x = (i) => P.l + (n <= 1 ? 0 : (i / (n - 1)) * (W - P.l - P.r));
    const yL = (v) => H - P.b - ((v - L.lo) / (L.hi - L.lo)) * (H - P.t - P.b);
    const yR = (v) => H - P.b - ((v - R.lo) / (R.hi - R.lo)) * (H - P.t - P.b);
    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img">`;
    for (const t of L.ticks) {
      s += `<line x1="${P.l}" x2="${W - P.r}" y1="${yL(t).toFixed(1)}" y2="${yL(t).toFixed(1)}" stroke="#e6ecea"/>`;
      s += `<text x="${P.l - 7}" y="${(yL(t) + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#5b6f6b">${cfg.yPct ? Math.round(t * 100) + '%' : fmt(t)}</text>`;
    }
    if (R) for (const t of R.ticks) {
      s += `<text x="${W - P.r + 7}" y="${(yR(t) + 3.5).toFixed(1)}" font-size="10" fill="#5b6f6b">${cfg.y2Pct ? Math.round(t * 100) + '%' : fmt(t)}</text>`;
    }
    const every = Math.max(1, Math.ceil(n / 8));
    labels.forEach((lb, i) => {
      if (i % every && i !== n - 1) return;
      s += `<text x="${x(i).toFixed(1)}" y="${H - 9}" text-anchor="middle" font-size="10" fill="#5b6f6b">${esc(lb)}</text>`;
    });
    for (const ser of cfg.series) {
      const y = ser.axis === 'right' ? yR : yL;
      const pts = ser.values.map((v, i) => (v == null ? null : [x(i), y(v)])).filter(Boolean);
      if (!pts.length) continue;
      const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join('');
      if (ser.area) {
        s += `<path d="${d}L${pts[pts.length - 1][0].toFixed(1)} ${H - P.b}L${pts[0][0].toFixed(1)} ${H - P.b}Z" fill="${ser.color}" opacity=".12"/>`;
      }
      s += `<path d="${d}" fill="none" stroke="${ser.color}" stroke-width="${ser.width || 2}" ${ser.dash ? 'stroke-dasharray="5 4"' : ''} stroke-linejoin="round"/>`;
      if (pts.length <= 70) pts.forEach((p, i) => {
        s += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="3" fill="${ser.color}"><title>${esc(labels[i] || '')} · ${esc(ser.name)}: ${ser.values[i]}</title></circle>`;
      });
    }
    if (cfg.marker != null && cfg.marker >= 0 && cfg.marker < n) {
      s += `<line x1="${x(cfg.marker).toFixed(1)}" x2="${x(cfg.marker).toFixed(1)}" y1="${P.t}" y2="${H - P.b}" stroke="#b45309" stroke-dasharray="4 3"/>`;
      s += `<text x="${(x(cfg.marker) + 5).toFixed(1)}" y="${P.t + 10}" font-size="10" fill="#b45309">${esc(cfg.markerLabel || '')}</text>`;
    }
    s += `</svg>`;
    s += `<div class="legend">${cfg.series.map((x2) => `<span><i style="background:${x2.color}"></i>${esc(x2.name)}${x2.axis === 'right' ? ' (right axis)' : ''}</span>`).join('')}</div>`;
    return s;
  }

  /** grouped bars: {labels, series:[{name,values,color}], height} */
  function bars(cfg) {
    const W = 780, H = cfg.height || 240;
    const P = { l: 48, r: 16, t: 14, b: 32 };
    const labels = cfg.labels, n = labels.length, m = cfg.series.length;
    const all = cfg.series.flatMap((s) => s.values);
    const Y = nice(0, Math.max(...all, 1));
    const bandW = (W - P.l - P.r) / n;
    const bw = Math.max(3, (bandW * 0.72) / m);
    const y = (v) => H - P.b - ((v - Y.lo) / (Y.hi - Y.lo)) * (H - P.t - P.b);
    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img">`;
    for (const t of Y.ticks) {
      s += `<line x1="${P.l}" x2="${W - P.r}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="#e6ecea"/>`;
      s += `<text x="${P.l - 7}" y="${(y(t) + 3.5).toFixed(1)}" text-anchor="end" font-size="10" fill="#5b6f6b">${fmt(t)}</text>`;
    }
    labels.forEach((lb, i) => {
      const cx = P.l + bandW * (i + 0.5);
      s += `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" font-size="10" fill="#5b6f6b">${esc(lb)}</text>`;
      cfg.series.forEach((ser, j) => {
        const v = ser.values[i] || 0;
        const bx = cx - (bw * m) / 2 + j * bw;
        const h = Math.max(0, H - P.b - y(v));
        s += `<rect x="${bx.toFixed(1)}" y="${y(v).toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${ser.color}"><title>${esc(lb)} · ${esc(ser.name)}: ${v}</title></rect>`;
      });
    });
    s += `</svg><div class="legend">${cfg.series.map((x2) => `<span><i style="background:${x2.color}"></i>${esc(x2.name)}</span>`).join('')}</div>`;
    return s;
  }

  /** scatter with y=x reference: {points:[{x,y,label}], xLabel, yLabel} */
  function scatter(cfg) {
    const W = 420, H = 300, P = { l: 46, r: 14, t: 14, b: 34 };
    const all = cfg.points.flatMap((p) => [p.x, p.y]);
    const N = nice(Math.min(...all) * 0.95, Math.max(...all) * 1.05);
    const x = (v) => P.l + ((v - N.lo) / (N.hi - N.lo)) * (W - P.l - P.r);
    const y = (v) => H - P.b - ((v - N.lo) / (N.hi - N.lo)) * (H - P.t - P.b);
    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img">`;
    for (const t of N.ticks) {
      s += `<line x1="${P.l}" x2="${W - P.r}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" stroke="#e6ecea"/>`;
      s += `<text x="${P.l - 6}" y="${(y(t) + 3).toFixed(1)}" text-anchor="end" font-size="9" fill="#5b6f6b">${fmt(t)}</text>`;
      s += `<text x="${x(t).toFixed(1)}" y="${H - 16}" text-anchor="middle" font-size="9" fill="#5b6f6b">${fmt(t)}</text>`;
    }
    s += `<line x1="${x(N.lo)}" y1="${y(N.lo)}" x2="${x(N.hi)}" y2="${y(N.hi)}" stroke="#b45309" stroke-dasharray="4 3"/>`;
    for (const p of cfg.points) {
      s += `<circle cx="${x(p.x).toFixed(1)}" cy="${y(p.y).toFixed(1)}" r="4" fill="${p.color || '#0f766e'}" opacity=".78"><title>${esc(p.label || '')}\nactual ${p.x} · predicted ${p.y}</title></circle>`;
    }
    s += `<text x="${W / 2}" y="${H - 2}" text-anchor="middle" font-size="10" fill="#5b6f6b">${esc(cfg.xLabel || 'actual')}</text>`;
    s += `<text x="12" y="${H / 2}" transform="rotate(-90 12 ${H / 2})" text-anchor="middle" font-size="10" fill="#5b6f6b">${esc(cfg.yLabel || 'predicted')}</text>`;
    s += `</svg>`;
    return s;
  }

  global.Charts = { line, bars, scatter, nice };
})(window);
