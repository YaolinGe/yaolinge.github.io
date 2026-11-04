// Adaptive sampling with an underwater robot — the MASCOT simulator, in the browser.
//
// A port of the Streamlit demo from github.com/YaolinGe/phd (src/GRF, src/apps). The
// maths is the same; what changed is that it now runs client-side with no Python and
// no model file fetched at startup.
//
// The original computed the bivariate normal CDF by interpolating a lookup table
// shipped as a 100 MB joblib pickle downloaded from Google Drive on first run. That
// table is just Φ₂, so it is computed directly here with Gauss–Legendre quadrature —
// which removes the dependency, the download, and the startup cost.
//
// What the demo is about: an AUV cannot measure the whole fjord, so it has to decide
// where to go next. Sampling where the field is most uncertain sounds right and is
// not: what you actually want is to know which side of a threshold each point falls
// on, and that means sampling near the boundary, where the answer is genuinely in
// doubt. EIBV encodes exactly that, and the strategy selector makes the difference
// measurable against a pre-programmed lawnmower survey.

(() => {
  "use strict";

  const root = document.getElementById("mascot");
  if (!root) return;

  // ------------------------------------------------------------------ numerics

  /**
   * Standard normal CDF — the Hart/West rational approximation, accurate to roughly
   * machine precision across the whole range.
   *
   * Worth stating why this is not a three-line erf approximation: EIBV sums one
   * bivariate CDF per grid cell, so an error of 1e-7 per term becomes a visible bias
   * once several hundred are added up and two candidate locations are compared on the
   * difference. The Φ₂(0,0;ρ) identity test in the harness is what actually pins this
   * down — an earlier hand-transcribed erfc returned Φ(0) = 0.307 and every
   * self-consistency check still passed, because both sides of those checks were
   * wrong in the same direction.
   */
  function normCdf(x) {
    const z = Math.abs(x);
    let c;
    if (z > 37) {
      c = 0;
    } else {
      const e = Math.exp(-z * z / 2);
      if (z < 7.07106781186547) {
        let b = 3.52624965998911e-2 * z + 0.700383064443688;
        b = b * z + 6.37396220353165;
        b = b * z + 33.912866078383;
        b = b * z + 112.079291497871;
        b = b * z + 221.213596169931;
        b = b * z + 220.206867912376;
        let d = 8.83883476483184e-2 * z + 1.75566716318264;
        d = d * z + 16.064177579207;
        d = d * z + 86.7807322029461;
        d = d * z + 296.564248779674;
        d = d * z + 637.333633378831;
        d = d * z + 793.826512519948;
        d = d * z + 440.413735824752;
        c = e * b / d;
      } else {
        let b = z + 0.65;
        b = z + 4 / b;
        b = z + 3 / b;
        b = z + 2 / b;
        b = z + 1 / b;
        c = e / (b * 2.506628274631);
      }
    }
    return x > 0 ? 1 - c : c;
  }

  // 8-node Gauss–Legendre on [-1, 1], applied over one or more panels.
  const GL_X = [-0.9602898564975363, -0.7966664774136267, -0.5255324099163290, -0.1834346424956498,
                 0.1834346424956498, 0.5255324099163290, 0.7966664774136267, 0.9602898564975363];
  const GL_W = [0.1012285362903763, 0.2223810344533745, 0.3137066458778873, 0.3626837833783620,
                0.3626837833783620, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763];

  /**
   * Bivariate standard normal CDF, P(Z1 <= h, Z2 <= k) with correlation rho.
   *
   * Uses Genz's form, integrating over the angle rather than the correlation:
   *   Φ₂(h,k;ρ) = Φ(h)Φ(k) + (1/2π) ∫₀^{asin ρ} exp(-(h² - 2hk sinθ + k²)/(2cos²θ)) dθ
   *
   * The substitution matters. Integrating in ρ directly leaves a (1-t²)^{-1/2}
   * singularity at |ρ| = 1, and |ρ| = 1 is not a corner case here — it is the cell
   * being measured, where the variance reduction accounts for nearly all the variance.
   * Quadrature on that form returned negative "probabilities" for exactly the cell the
   * robot was standing on. Under the substitution the integrand is smooth everywhere
   * and the endpoint behaviour is exp(-∞) = 0.
   */
  function biNormCdf(h, k, rho) {
    const base = normCdf(h) * normCdf(k);
    if (Math.abs(rho) < 1e-12) return base;

    // The integrand sharpens as |ρ| approaches 1, so subdivide only there; most cells
    // are weakly correlated with the measurement and stay on the cheap path.
    const panels = Math.abs(rho) > 0.9 ? 4 : (Math.abs(rho) > 0.5 ? 2 : 1);
    const upper = Math.asin(Math.max(-1, Math.min(1, rho)));
    const width = upper / panels;

    let sum = 0;
    for (let p = 0; p < panels; p++) {
      const lo = p * width;
      const half = width / 2;
      const mid = lo + half;
      for (let i = 0; i < GL_X.length; i++) {
        const theta = mid + half * GL_X[i];
        const s = Math.sin(theta);
        const cos2 = 1 - s * s;
        if (cos2 <= 1e-300) continue;
        sum += GL_W[i] * half * Math.exp(-(h * h - 2 * h * k * s + k * k) / (2 * cos2));
      }
    }
    return base + sum / (2 * Math.PI);
  }

  // --------------------------------------------------------------------- model

  const N = 20;                       // grid is N x N over the unit square
  const CELLS = N * N;

  const params = {
    range: 0.55,                      // lateral correlation range
    nugget: 0.015,                    // measurement noise variance
    threshold: 0.5,                   // the level whose crossing we care about
    sigma: 0.28,                      // marginal standard deviation of the field
    strategy: "eibv",
    reach: 3,                         // how many cells the AUV can move per leg
  };

  const state = {
    xs: new Float64Array(CELLS),
    ys: new Float64Array(CELLS),
    truth: new Float64Array(CELLS),
    mu: new Float64Array(CELLS),      // posterior mean
    Sigma: new Float64Array(CELLS * CELLS),
    priorMu: new Float64Array(CELLS),
    score: new Float64Array(CELLS),   // whatever the third panel shows
    at: 0,                            // AUV cell index
    path: [],
    sampled: [],
    lawnIndex: 0,
    lawnRoute: [],
    running: false,
    seed: 1,
  };

  const ij = (i, j) => j * N + i;
  const iOf = (k) => k % N;
  const jOf = (k) => (k / N) | 0;

  // Deterministic PRNG so "new field" is reproducible within a session and a slider
  // change re-solves the same ocean rather than a different one.
  function rng() {
    state.seed = (state.seed * 1664525 + 1013904223) >>> 0;
    return state.seed / 4294967296;
  }

  function gauss() {
    let u = 0, v = 0;
    while (u === 0) u = rng();
    while (v === 0) v = rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  function buildGrid() {
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        state.xs[ij(i, j)] = i / (N - 1);
        state.ys[ij(i, j)] = j / (N - 1);
      }
    }
  }

  /** Σ_ij = σ²(1 + η d_ij) exp(-η d_ij), the Matérn 3/2 form used in the thesis. */
  function buildKernel() {
    const eta = 4.5 / params.range;
    const s2 = params.sigma * params.sigma;
    for (let a = 0; a < CELLS; a++) {
      for (let b = a; b < CELLS; b++) {
        const dx = state.xs[a] - state.xs[b];
        const dy = state.ys[a] - state.ys[b];
        const d = Math.sqrt(dx * dx + dy * dy);
        const v = s2 * (1 + eta * d) * Math.exp(-eta * d);
        state.Sigma[a * CELLS + b] = v;
        state.Sigma[b * CELLS + a] = v;
      }
    }
  }

  /** In-place Cholesky of a copy of Sigma, used once to draw the ground truth. */
  function choleskyOf(src) {
    const L = new Float64Array(CELLS * CELLS);
    for (let a = 0; a < CELLS; a++) {
      for (let b = 0; b <= a; b++) {
        let sum = src[a * CELLS + b];
        for (let c = 0; c < b; c++) sum -= L[a * CELLS + c] * L[b * CELLS + c];
        if (a === b) {
          L[a * CELLS + a] = Math.sqrt(Math.max(sum, 1e-12));
        } else {
          L[a * CELLS + b] = sum / L[b * CELLS + b];
        }
      }
    }
    return L;
  }

  /** A prior that looks like a river plume: a diagonal front, plus structure. */
  function buildPrior() {
    for (let k = 0; k < CELLS; k++) {
      const x = state.xs[k], y = state.ys[k];
      state.priorMu[k] = 0.30 + 0.55 * x + 0.18 * y;
    }
  }

  function reset(newField) {
    buildGrid();
    buildKernel();
    buildPrior();

    if (newField) {
      // Truth is a draw from the prior: the belief is genuinely a model of it, not a
      // blurred copy, so the classification error means something.
      const jitter = new Float64Array(state.Sigma);
      for (let a = 0; a < CELLS; a++) jitter[a * CELLS + a] += 1e-9;
      const L = choleskyOf(jitter);
      const z = new Float64Array(CELLS);
      for (let a = 0; a < CELLS; a++) z[a] = gauss();
      for (let a = 0; a < CELLS; a++) {
        let s = 0;
        for (let b = 0; b <= a; b++) s += L[a * CELLS + b] * z[b];
        state.truth[a] = state.priorMu[a] + s;
      }
    }

    state.mu.set(state.priorMu);
    state.at = ij(1, 1);
    state.path = [state.at];
    state.sampled = [];
    state.lawnIndex = 0;
    state.lawnRoute = buildLawnRoute();
    observe(state.at);
    recomputeScore();
  }

  /** Boustrophedon survey: the pre-programmed baseline the adaptive run competes with. */
  function buildLawnRoute() {
    const route = [];
    const step = params.reach;
    for (let j = 1, dir = 1; j < N; j += step) {
      if (dir > 0) for (let i = 1; i < N; i += step) route.push(ij(i, j));
      else for (let i = N - 1 - ((N - 2) % step); i >= 1; i -= step) route.push(ij(i, j));
      dir = -dir;
    }
    return route;
  }

  /** Rank-1 GP update. Σ is symmetric, so only the k-th column is needed. */
  function observe(k) {
    const noise = Math.sqrt(params.nugget) * gauss();
    const y = state.truth[k] + noise;

    const col = new Float64Array(CELLS);
    for (let a = 0; a < CELLS; a++) col[a] = state.Sigma[a * CELLS + k];

    const c = col[k] + params.nugget;
    const innov = (y - state.mu[k]) / c;

    for (let a = 0; a < CELLS; a++) state.mu[a] += col[a] * innov;

    for (let a = 0; a < CELLS; a++) {
      const ca = col[a] / c;
      if (ca === 0) continue;
      for (let b = a; b < CELLS; b++) {
        const v = state.Sigma[a * CELLS + b] - ca * col[b];
        state.Sigma[a * CELLS + b] = v;
        state.Sigma[b * CELLS + a] = v;
      }
    }

    state.sampled.push(k);
  }

  /**
   * Expected integrated Bernoulli variance if we were to measure at cell k.
   *
   * For each cell i the posterior-after-measuring variance is sd_i and the variance
   * removed is vr_i; the expected Bernoulli variance of "is cell i above threshold"
   * is then Φ₂(z, -z; ρ) with ρ = -vr/(sd+vr). Two checks worth keeping in mind:
   * with vr = 0 this collapses to p(1-p), the current Bernoulli variance, and as vr
   * grows it tends to 0. Lower is better.
   */
  function eibvAt(k) {
    const kk = state.Sigma[k * CELLS + k];
    const c = kk + params.nugget;
    let total = 0;

    for (let a = 0; a < CELLS; a++) {
      const sak = state.Sigma[a * CELLS + k];
      const vr = (sak * sak) / c;
      const sd = state.Sigma[a * CELLS + a] - vr;
      if (sd <= 1e-12) continue;

      const z = (params.threshold - state.mu[a]) / Math.sqrt(sd);
      const rho = -vr / (sd + vr);
      total += biNormCdf(z, -z, rho);
    }
    return total;
  }

  /** Current integrated Bernoulli variance — the quantity the mission is minimising. */
  function currentIbv() {
    let total = 0;
    for (let a = 0; a < CELLS; a++) {
      const sd = Math.sqrt(Math.max(state.Sigma[a * CELLS + a], 1e-12));
      const p = normCdf((params.threshold - state.mu[a]) / sd);
      total += p * (1 - p);
    }
    return total;
  }

  /** Share of cells placed on the wrong side of the threshold. */
  function classificationError() {
    let wrong = 0;
    for (let a = 0; a < CELLS; a++) {
      if ((state.mu[a] > params.threshold) !== (state.truth[a] > params.threshold)) wrong++;
    }
    return wrong / CELLS;
  }

  function candidates() {
    const out = [];
    const ci = iOf(state.at), cj = jOf(state.at);
    for (let dj = -params.reach; dj <= params.reach; dj++) {
      for (let di = -params.reach; di <= params.reach; di++) {
        if (di === 0 && dj === 0) continue;
        // Legs of a comparable length, so no strategy wins by simply moving further.
        const dist = Math.hypot(di, dj);
        if (dist < params.reach - 0.5 || dist > params.reach + 0.5) continue;
        const ni = ci + di, nj = cj + dj;
        if (ni < 0 || nj < 0 || ni >= N || nj >= N) continue;
        out.push(ij(ni, nj));
      }
    }
    return out;
  }

  function chooseNext() {
    if (params.strategy === "lawnmower") {
      state.lawnIndex = (state.lawnIndex + 1) % state.lawnRoute.length;
      return state.lawnRoute[state.lawnIndex];
    }

    const options = candidates();
    if (options.length === 0) return null;

    let best = options[0], bestScore = Infinity;
    for (const k of options) {
      const score = params.strategy === "eibv"
        ? eibvAt(k)
        // "Most uncertain" baseline: go where the posterior variance is largest.
        // Negated so both strategies minimise.
        : -state.Sigma[k * CELLS + k];
      if (score < bestScore) { bestScore = score; best = k; }
    }
    return best;
  }

  function step() {
    const next = chooseNext();
    if (next === null) return;
    state.at = next;
    state.path.push(next);
    observe(next);
    recomputeScore();
  }

  /** The third panel. EIBV over every cell is O(n²) bivariate CDFs, so it is computed
   *  once per move rather than per frame. */
  function recomputeScore() {
    const mode = root.querySelector("[data-field]").value;
    if (mode === "sd") {
      for (let a = 0; a < CELLS; a++) state.score[a] = Math.sqrt(Math.max(state.Sigma[a * CELLS + a], 0));
    } else if (mode === "p") {
      for (let a = 0; a < CELLS; a++) {
        const sd = Math.sqrt(Math.max(state.Sigma[a * CELLS + a], 1e-12));
        state.score[a] = 1 - normCdf((params.threshold - state.mu[a]) / sd);
      }
    } else {
      for (let a = 0; a < CELLS; a++) state.score[a] = eibvAt(a);
    }
  }

  // ------------------------------------------------------------------ drawing

  const panels = [...root.querySelectorAll("canvas")].map((c) => ({ canvas: c, ctx: c.getContext("2d") }));
  let cell = 14;

  function palette() {
    const s = getComputedStyle(document.documentElement);
    return {
      ink: s.getPropertyValue("--ink").trim() || "#1A1A1A",
      bg: s.getPropertyValue("--bg").trim() || "#FAFAF8",
      rule: s.getPropertyValue("--rule").trim() || "#E2E2DE",
    };
  }

  function rgb(hex) {
    const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex.trim());
    return m ? [1, 2, 3].map((i) => parseInt(m[i], 16)) : [26, 26, 26];
  }

  function layout() {
    const width = root.querySelector(".mascot-panel").clientWidth;
    if (width <= 0) return;
    cell = Math.max(4, Math.floor(width / N));
    const size = cell * N;
    const dpr = window.devicePixelRatio || 1;
    for (const p of panels) {
      p.canvas.width = size * dpr;
      p.canvas.height = size * dpr;
      p.canvas.style.width = `${size}px`;
      p.canvas.style.height = `${size}px`;
      p.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }

  /** Greyscale ramp between the page's own background and ink, so the fields stay
   *  monochrome and work in both themes without a second palette. */
  function shade(t, p) {
    const a = rgb(p.bg), b = rgb(p.ink);
    const u = Math.min(1, Math.max(0, t));
    return `rgb(${Math.round(a[0] + (b[0] - a[0]) * u)},${Math.round(a[1] + (b[1] - a[1]) * u)},${Math.round(a[2] + (b[2] - a[2]) * u)})`;
  }

  function drawField(ctx, values, p, opts = {}) {
    let lo = Infinity, hi = -Infinity;
    for (let a = 0; a < CELLS; a++) {
      if (values[a] < lo) lo = values[a];
      if (values[a] > hi) hi = values[a];
    }
    const span = hi - lo || 1;
    const invert = opts.invert === true;

    for (let a = 0; a < CELLS; a++) {
      let t = (values[a] - lo) / span;
      if (invert) t = 1 - t;
      ctx.fillStyle = shade(0.08 + 0.84 * t, p);
      ctx.fillRect(iOf(a) * cell, (N - 1 - jOf(a)) * cell, cell, cell);
    }
  }

  /** Marching squares on the threshold — the boundary the mission exists to find. */
  function drawContour(ctx, values, p, dashed) {
    ctx.save();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = dashed ? 1.5 : 2;
    if (dashed) ctx.setLineDash([4, 3]);
    ctx.beginPath();

    const at = (i, j) => values[ij(i, j)] - params.threshold;
    const px = (i) => i * cell + cell / 2;
    const py = (j) => (N - 1 - j) * cell + cell / 2;

    for (let j = 0; j < N - 1; j++) {
      for (let i = 0; i < N - 1; i++) {
        const v = [at(i, j), at(i + 1, j), at(i + 1, j + 1), at(i, j + 1)];
        const idx = (v[0] > 0 ? 1 : 0) | (v[1] > 0 ? 2 : 0) | (v[2] > 0 ? 4 : 0) | (v[3] > 0 ? 8 : 0);
        if (idx === 0 || idx === 15) continue;

        const lerp = (a, b, va, vb) => {
          const t = va / (va - vb);
          return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
        };
        const c = [[px(i), py(j)], [px(i + 1), py(j)], [px(i + 1), py(j + 1)], [px(i), py(j + 1)]];
        const e = [
          lerp(c[0], c[1], v[0], v[1]),
          lerp(c[1], c[2], v[1], v[2]),
          lerp(c[2], c[3], v[2], v[3]),
          lerp(c[3], c[0], v[3], v[0]),
        ];
        const seg = {
          1: [3, 0], 2: [0, 1], 3: [3, 1], 4: [1, 2], 5: [3, 0],
          6: [0, 2], 7: [3, 2], 8: [2, 3], 9: [2, 0], 10: [0, 1],
          11: [2, 1], 12: [1, 3], 13: [1, 0], 14: [0, 3],
        }[idx];
        if (!seg) continue;
        ctx.moveTo(e[seg[0]][0], e[seg[0]][1]);
        ctx.lineTo(e[seg[1]][0], e[seg[1]][1]);
        if (idx === 5) { ctx.moveTo(e[1][0], e[1][1]); ctx.lineTo(e[2][0], e[2][1]); }
        if (idx === 10) { ctx.moveTo(e[2][0], e[2][1]); ctx.lineTo(e[3][0], e[3][1]); }
      }
    }
    ctx.stroke();
    ctx.restore();
  }

  function drawPath(ctx, p) {
    if (state.path.length < 2) return;
    ctx.save();
    ctx.strokeStyle = p.bg;
    ctx.lineWidth = 3.5;
    ctx.lineJoin = "round";
    traceRoute(ctx);
    ctx.stroke();
    ctx.strokeStyle = p.ink;
    ctx.lineWidth = 1.75;
    traceRoute(ctx);
    ctx.stroke();
    ctx.restore();

    const head = state.path[state.path.length - 1];
    ctx.fillStyle = p.ink;
    ctx.strokeStyle = p.bg;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(iOf(head) * cell + cell / 2, (N - 1 - jOf(head)) * cell + cell / 2, Math.max(3, cell * 0.32), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  function traceRoute(ctx) {
    ctx.beginPath();
    state.path.forEach((k, n) => {
      const x = iOf(k) * cell + cell / 2, y = (N - 1 - jOf(k)) * cell + cell / 2;
      n === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    });
  }

  function draw() {
    const p = palette();
    const [truth, belief, score] = panels;

    drawField(truth.ctx, state.truth, p);
    drawContour(truth.ctx, state.truth, p, false);

    drawField(belief.ctx, state.mu, p);
    drawContour(belief.ctx, state.truth, p, true);
    drawContour(belief.ctx, state.mu, p, false);
    drawPath(belief.ctx, p);

    // Low EIBV is where the robot wants to go, so it is drawn darkest.
    drawField(score.ctx, state.score, p, { invert: root.querySelector("[data-field]").value === "eibv" });

    updateStats();
  }

  function updateStats() {
    const set = (n, v) => {
      const el = root.querySelector(`[data-stat="${n}"]`);
      if (el) el.textContent = v;
    };
    set("samples", String(state.sampled.length));
    set("error", (classificationError() * 100).toFixed(1) + "%");
    set("ibv", currentIbv().toFixed(1));
  }

  // ------------------------------------------------------------------ the run

  let timer = 0;

  function tick() {
    if (!state.running) return;
    step();
    draw();
    if (state.sampled.length >= 120) { stop(); return; }
    timer = setTimeout(() => requestAnimationFrame(tick), Number(root.querySelector("[data-pace]").value));
  }

  function start() {
    state.running = true;
    root.querySelector("[data-run]").textContent = "Pause";
    tick();
  }

  function stop() {
    state.running = false;
    clearTimeout(timer);
    root.querySelector("[data-run]").textContent = "Run";
  }

  // ------------------------------------------------------------------- wiring

  function rebuild(newField) {
    stop();
    reset(newField);
    layout();
    draw();
  }

  root.querySelector("[data-run]").addEventListener("click", () => (state.running ? stop() : start()));
  root.querySelector("[data-step]").addEventListener("click", () => { stop(); step(); draw(); });
  root.querySelector("[data-reset]").addEventListener("click", () => rebuild(false));
  root.querySelector("[data-new]").addEventListener("click", () => { state.seed = (Math.random() * 4294967296) >>> 0; rebuild(true); });

  root.querySelector("[data-strategy]").addEventListener("change", (e) => {
    params.strategy = e.target.value;
    rebuild(false);
  });

  root.querySelector("[data-field]").addEventListener("change", () => { recomputeScore(); draw(); });

  for (const [attr, key, fixed] of [["data-range", "range", 2], ["data-threshold", "threshold", 2]]) {
    const input = root.querySelector(`[${attr}]`);
    input.addEventListener("input", () => {
      params[key] = Number(input.value);
      root.querySelector(`[${attr}-value]`).textContent = params[key].toFixed(fixed);
      rebuild(key === "range");   // a new correlation range means a different ocean
    });
  }

  // ---------------------------------------------------------------- comparison
  //
  // One run proves nothing: the oceans are random and the strategies are close enough
  // that a reader pressing Reset will sometimes watch the lawnmower win. Rather than
  // assert an average in prose and hope they believe it, the page runs the experiment
  // — same seeds, same budget, all three strategies — and shows the spread.

  const OCEANS = 12;
  const BUDGET = 25;   // tight on purpose: this is where adaptive sampling earns its keep

  function compare() {
    const button = root.querySelector("[data-compare]");
    const table = root.querySelector("[data-compare-results]");
    button.disabled = true;
    table.hidden = false;

    const strategies = ["eibv", "variance", "lawnmower"];
    const acc = Object.fromEntries(strategies.map((s) => [s, []]));
    const jobs = [];
    for (let t = 0; t < OCEANS; t++) for (const s of strategies) jobs.push([1000 + t * 7919, s]);

    let n = 0;
    // Each trial draws its own ocean, so the one on screen has to be put back
    // afterwards — otherwise pressing Compare silently swaps the map underneath you.
    const savedSeed = state.seed;
    const savedTruth = new Float64Array(state.truth);

    // Chunked so the main thread keeps painting; a few seconds of frozen tab reads as
    // a crash, and the progress figure is the reassurance that it has not.
    function chunk() {
      const until = Math.min(n + 3, jobs.length);
      for (; n < until; n++) {
        const [seed, strategy] = jobs[n];
        acc[strategy].push(window.__mascot.trial(seed, strategy, BUDGET).after);
      }
      button.textContent = `Running… ${Math.round((n / jobs.length) * 100)}%`;

      if (n < jobs.length) {
        setTimeout(chunk, 0);
        return;
      }

      const mean = (a, key) => a.reduce((x, r) => x + r[key], 0) / a.length;
      const label = { eibv: "Adaptive (EIBV)", variance: "Myopic (variance)", lawnmower: "Lawnmower" };
      const best = Math.min(...strategies.map((s) => mean(acc[s], "err")));

      table.querySelector("tbody").innerHTML = strategies.map((s) => {
        const err = mean(acc[s], "err") * 100;
        const winner = Math.abs(err / 100 - best) < 1e-12;
        return `<tr${winner ? ' class="is-best"' : ""}>`
          + `<td>${label[s]}</td>`
          + `<td>${err.toFixed(1)}%</td>`
          + `<td>${mean(acc[s], "ibv").toFixed(1)}</td></tr>`;
      }).join("");

      button.disabled = false;
      button.textContent = "Compare again";
      state.seed = savedSeed;
      rebuild(false);
      state.truth.set(savedTruth);
      draw();
    }
    chunk();
  }

  root.querySelector("[data-compare]").addEventListener("click", compare);
  root.querySelector("[data-compare-oceans]").textContent = String(OCEANS);
  root.querySelector("[data-compare-budget]").textContent = String(BUDGET);

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { layout(); draw(); }, 150);
  });

  new MutationObserver(() => draw()).observe(document.documentElement, {
    attributes: true, attributeFilter: ["data-theme"],
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);

  // Exposed so the page can be checked from a browser harness without scraping the
  // DOM. trial() in particular exists so the claim this page makes about adaptive
  // sampling beating a fixed survey can be measured over many oceans rather than
  // asserted from one run.
  window.__mascot = {
    state, params, eibvAt, classificationError, currentIbv, biNormCdf, normCdf, step, N, CELLS,
    trial(seed, strategy, steps) {
      const previous = params.strategy;
      params.strategy = strategy;
      state.seed = seed >>> 0;
      reset(true);
      const before = { ibv: currentIbv(), err: classificationError() };
      for (let i = 0; i < steps; i++) step();
      const after = { ibv: currentIbv(), err: classificationError() };
      params.strategy = previous;
      return { before, after, samples: state.sampled.length };
    },
  };

  rebuild(true);
})();
