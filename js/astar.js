// A* pathfinding, visualised.
//
// The point of the page is one idea: A* is Dijkstra plus a guess about how far is
// left to go. The heuristic-weight slider is what makes that visible — at w=0 the
// guess is ignored and the search fans out in every direction; at w=1 it is trusted
// exactly as much as the distance already travelled, which is the most it can be
// trusted while still guaranteeing a shortest path; above that the search lunges at
// the goal and starts returning paths that are quick to find but not the shortest.
//
// Everything runs client-side on a canvas. No framework, no server round-trip — an
// animation stepping a few hundred times a second cannot afford one.

(() => {
  "use strict";

  const root = document.getElementById("astar");
  if (!root) return;

  // ---------------------------------------------------------------- constants

  const CELL_MIN = 14;          // px; grid density adapts to the container width
  const DIAG_COST = Math.SQRT2;

  const EMPTY = 0;
  const WALL = 1;

  // --------------------------------------------------------------- the model

  /** Cheapest-first queue. A real binary heap, because sorting an array each pop
   *  would make the "nodes expanded" counter measure the wrong thing. */
  class MinHeap {
    #items = [];

    get size() { return this.#items.length; }

    push(node, priority) {
      const items = this.#items;
      items.push({ node, priority });
      let i = items.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (items[parent].priority <= items[i].priority) break;
        [items[parent], items[i]] = [items[i], items[parent]];
        i = parent;
      }
    }

    pop() {
      const items = this.#items;
      if (items.length === 0) return undefined;
      const top = items[0];
      const last = items.pop();
      if (items.length > 0) {
        items[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let small = i;
          if (l < items.length && items[l].priority < items[small].priority) small = l;
          if (r < items.length && items[r].priority < items[small].priority) small = r;
          if (small === i) break;
          [items[small], items[i]] = [items[i], items[small]];
          i = small;
        }
      }
      return top.node;
    }

    clear() { this.#items.length = 0; }
  }

  const state = {
    cols: 0,
    rows: 0,
    grid: null,          // Uint8Array of EMPTY | WALL
    start: 0,
    goal: 0,

    // search state, indexed by cell
    g: null,             // cost from start
    h: null,             // heuristic estimate to goal
    cameFrom: null,      // predecessor index, -1 for none
    status: null,        // 0 unseen, 1 open, 2 closed
    open: new MinHeap(),

    path: [],
    running: false,
    done: false,
    expanded: 0,
    current: -1,
  };

  const options = {
    weight: 1,
    diagonal: false,
    speed: 24,           // expansions per animation frame
  };

  const idx = (x, y) => y * state.cols + x;
  const xOf = (i) => i % state.cols;
  const yOf = (i) => (i / state.cols) | 0;

  /** Octile when diagonals are allowed, Manhattan otherwise. Both are admissible —
   *  they never overestimate — which is the precondition for A* returning a
   *  shortest path at w=1. */
  function heuristic(i) {
    const dx = Math.abs(xOf(i) - xOf(state.goal));
    const dy = Math.abs(yOf(i) - yOf(state.goal));
    return options.diagonal
      ? (dx + dy) + (DIAG_COST - 2) * Math.min(dx, dy)
      : dx + dy;
  }

  function* neighbours(i) {
    const x = xOf(i), y = yOf(i);
    const steps = options.diagonal
      ? [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
         [1, 1, DIAG_COST], [1, -1, DIAG_COST], [-1, 1, DIAG_COST], [-1, -1, DIAG_COST]]
      : [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1]];

    for (const [dx, dy, cost] of steps) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= state.cols || ny >= state.rows) continue;
      const n = idx(nx, ny);
      if (state.grid[n] === WALL) continue;
      // No cutting a diagonal through the corner between two walls.
      if (dx !== 0 && dy !== 0) {
        if (state.grid[idx(x + dx, y)] === WALL && state.grid[idx(x, y + dy)] === WALL) continue;
      }
      yield [n, cost];
    }
  }

  function resetSearch() {
    const n = state.cols * state.rows;
    state.g = new Float64Array(n).fill(Infinity);
    state.h = new Float64Array(n);
    state.cameFrom = new Int32Array(n).fill(-1);
    state.status = new Uint8Array(n);
    state.open.clear();
    state.path = [];
    state.expanded = 0;
    state.current = -1;
    state.done = false;

    state.g[state.start] = 0;
    state.h[state.start] = heuristic(state.start);
    state.status[state.start] = 1;
    state.open.push(state.start, state.h[state.start] * options.weight);
  }

  /** One expansion. Returns false when the search has finished. */
  function step() {
    if (state.done) return false;

    const current = state.open.pop();
    if (current === undefined) {           // frontier exhausted: no route exists
      state.done = true;
      state.current = -1;
      return false;
    }

    // Stale entry: this cell was already expanded via a cheaper route.
    if (state.status[current] === 2) return true;

    state.status[current] = 2;
    state.current = current;
    state.expanded++;

    if (current === state.goal) {
      state.done = true;
      const path = [];
      for (let i = current; i !== -1; i = state.cameFrom[i]) path.push(i);
      state.path = path.reverse();
      return false;
    }

    for (const [n, cost] of neighbours(current)) {
      if (state.status[n] === 2) continue;
      const tentative = state.g[current] + cost;
      if (tentative < state.g[n]) {
        state.g[n] = tentative;
        state.h[n] = heuristic(n);
        state.cameFrom[n] = current;
        state.status[n] = 1;
        // f = g + w·h. w scales how much the guess is trusted.
        state.open.push(n, tentative + options.weight * state.h[n]);
      }
    }
    return true;
  }

  // -------------------------------------------------------------- the drawing

  const canvas = root.querySelector("canvas");
  const ctx = canvas.getContext("2d");
  let cell = CELL_MIN;

  /** Theme colours come from the stylesheet, read fresh on each paint so the
   *  light/dark toggle needs no wiring here. */
  function palette() {
    const s = getComputedStyle(document.documentElement);
    const ink = s.getPropertyValue("--ink").trim() || "#1A1A1A";
    const bg = s.getPropertyValue("--bg").trim() || "#FAFAF8";
    const rule = s.getPropertyValue("--rule").trim() || "#E2E2DE";
    return { ink, bg, rule, inkA: (a) => withAlpha(ink, a) };
  }

  function withAlpha(hex, alpha) {
    const m = /^#?([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(hex.trim());
    if (!m) return hex;
    const [r, g, b] = [1, 2, 3].map((i) => parseInt(m[i], 16));
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function layout() {
    const width = root.querySelector(".astar-board").clientWidth;
    if (width <= 0) return;

    state.cols = Math.max(12, Math.floor(width / CELL_MIN));
    cell = Math.floor(width / state.cols);
    state.rows = Math.max(10, Math.round(state.cols * 0.52));

    const dpr = window.devicePixelRatio || 1;
    const w = state.cols * cell, h = state.rows * cell;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function draw() {
    const p = palette();
    const w = state.cols * cell, h = state.rows * cell;

    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, w, h);

    // Visited and frontier cells, as two weights of the same ink. Monochrome is a
    // constraint of the site, and it happens to suit this: the darker a cell, the
    // more the search committed to it.
    for (let i = 0; i < state.status.length; i++) {
      if (state.grid[i] === WALL) continue;
      const s = state.status[i];
      if (s === 0) continue;
      ctx.fillStyle = s === 2 ? p.inkA(0.16) : p.inkA(0.07);
      ctx.fillRect(xOf(i) * cell, yOf(i) * cell, cell, cell);
    }

    // Frontier outline: the set A* is choosing from next.
    ctx.strokeStyle = p.inkA(0.38);
    ctx.lineWidth = 1;
    for (let i = 0; i < state.status.length; i++) {
      if (state.status[i] !== 1) continue;
      ctx.strokeRect(xOf(i) * cell + 0.5, yOf(i) * cell + 0.5, cell - 1, cell - 1);
    }

    ctx.fillStyle = p.ink;
    for (let i = 0; i < state.grid.length; i++) {
      if (state.grid[i] === WALL) ctx.fillRect(xOf(i) * cell, yOf(i) * cell, cell, cell);
    }

    // Grid rules, hairline, under everything else conceptually but drawn last so
    // they stay crisp over the fills.
    ctx.strokeStyle = p.rule;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = 0; x <= state.cols; x++) { ctx.moveTo(x * cell + 0.5, 0); ctx.lineTo(x * cell + 0.5, h); }
    for (let y = 0; y <= state.rows; y++) { ctx.moveTo(0, y * cell + 0.5); ctx.lineTo(w, y * cell + 0.5); }
    ctx.stroke();

    if (state.path.length > 1) {
      ctx.strokeStyle = p.ink;
      ctx.lineWidth = Math.max(2, cell * 0.22);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.beginPath();
      state.path.forEach((i, k) => {
        const cx = xOf(i) * cell + cell / 2, cy = yOf(i) * cell + cell / 2;
        k === 0 ? ctx.moveTo(cx, cy) : ctx.lineTo(cx, cy);
      });
      ctx.stroke();
    }

    if (state.current >= 0 && !state.done) marker(state.current, p.ink, false);
    marker(state.start, p.ink, true);
    marker(state.goal, p.ink, false);
  }

  function marker(i, color, filled) {
    const cx = xOf(i) * cell + cell / 2, cy = yOf(i) * cell + cell / 2;
    const r = Math.max(3, cell * 0.3);
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    if (filled) {
      ctx.fillStyle = color;
      ctx.fill();
    } else {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  // ------------------------------------------------------------------ the run

  let raf = 0;

  function frame() {
    if (!state.running) return;
    for (let k = 0; k < options.speed; k++) {
      if (!step()) { stop(); break; }
    }
    draw();
    updateStats();
    if (state.running) raf = requestAnimationFrame(frame);
  }

  function start() {
    if (state.done) restart();
    state.running = true;
    root.querySelector("[data-run]").textContent = "Pause";
    raf = requestAnimationFrame(frame);
  }

  /** Halts the loop without painting. Separate from stop() because restart() has to
   *  reset the search arrays before anything reads them — painting in between is what
   *  made the first frame dereference a null status array. */
  function halt() {
    state.running = false;
    cancelAnimationFrame(raf);
    root.querySelector("[data-run]").textContent = state.done ? "Run again" : "Run";
  }

  function stop() {
    halt();
    draw();
    updateStats();
  }

  function restart() {
    halt();
    resetSearch();
    root.querySelector("[data-run]").textContent = "Run";
    draw();
    updateStats();
  }

  function updateStats() {
    const set = (name, value) => {
      const el = root.querySelector(`[data-stat="${name}"]`);
      if (el) el.textContent = value;
    };
    set("expanded", state.expanded.toLocaleString());
    set("frontier", state.open.size.toLocaleString());

    const reachable = state.path.length > 0;
    set("length", reachable ? String(state.path.length - 1) : state.done ? "no route" : "—");
    set("cost", reachable ? state.g[state.goal].toFixed(1) : "—");
  }

  // --------------------------------------------------------------- the inputs

  function cellAt(event) {
    const rect = canvas.getBoundingClientRect();
    const point = event.touches ? event.touches[0] : event;
    const x = Math.floor((point.clientX - rect.left) / cell);
    const y = Math.floor((point.clientY - rect.top) / cell);
    if (x < 0 || y < 0 || x >= state.cols || y >= state.rows) return -1;
    return idx(x, y);
  }

  let painting = null;   // "wall" | "erase" | "start" | "goal"

  function onDown(event) {
    const i = cellAt(event);
    if (i < 0) return;
    event.preventDefault();

    if (i === state.start) painting = "start";
    else if (i === state.goal) painting = "goal";
    else {
      painting = state.grid[i] === WALL ? "erase" : "wall";
      state.grid[i] = painting === "wall" ? WALL : EMPTY;
    }
    restart();
  }

  function onMove(event) {
    if (!painting) return;
    const i = cellAt(event);
    if (i < 0) return;
    event.preventDefault();

    if (painting === "start") {
      if (i === state.goal || state.grid[i] === WALL) return;
      state.start = i;
    } else if (painting === "goal") {
      if (i === state.start || state.grid[i] === WALL) return;
      state.goal = i;
    } else {
      if (i === state.start || i === state.goal) return;
      state.grid[i] = painting === "wall" ? WALL : EMPTY;
    }
    restart();
  }

  const onUp = () => { painting = null; };

  canvas.addEventListener("mousedown", onDown);
  canvas.addEventListener("mousemove", onMove);
  window.addEventListener("mouseup", onUp);
  canvas.addEventListener("touchstart", onDown, { passive: false });
  canvas.addEventListener("touchmove", onMove, { passive: false });
  window.addEventListener("touchend", onUp);

  // ------------------------------------------------------------------- mazes

  function clearWalls() {
    state.grid.fill(EMPTY);
    restart();
  }

  /** Corridors and dead ends, which is what makes the difference between heuristic
   *  weights visible — an open field is solved identically by every setting.
   *
   *  Randomised depth-first carving over a lattice of odd-coordinate rooms. The result
   *  is a spanning tree, so every room is reachable from every other by construction.
   *  (Recursive division was tried first and is subtly wrong at this resolution: a wall
   *  drawn inside a child region can land exactly on the doorway its parent left open,
   *  sealing off whole quadrants. Twenty out of twenty generated mazes had no route.)
   *
   *  A pure spanning tree has exactly one path between any two cells, which would make
   *  every heuristic weight return the same route and hide half the point. So a few
   *  walls are then removed to braid in loops and give the search real choices. */
  function maze() {
    state.grid.fill(WALL);

    const odd = (v, limit) => {
      const o = v % 2 === 0 ? v + 1 : v;
      return Math.min(o, limit % 2 === 0 ? limit - 1 : limit - 2);
    };

    const from = idx(odd(1, state.cols), odd(1, state.rows));
    state.grid[from] = EMPTY;

    // Iterative, because a full-width maze is deeper than the call stack likes.
    const stack = [from];
    while (stack.length > 0) {
      const current = stack[stack.length - 1];
      const x = xOf(current), y = yOf(current);

      const candidates = [[2, 0], [-2, 0], [0, 2], [0, -2]]
        .map(([dx, dy]) => [x + dx, y + dy])
        .filter(([nx, ny]) =>
          nx >= 1 && ny >= 1 && nx < state.cols && ny < state.rows
          && state.grid[idx(nx, ny)] === WALL);

      if (candidates.length === 0) {
        stack.pop();
        continue;
      }

      const [nx, ny] = candidates[(Math.random() * candidates.length) | 0];
      state.grid[idx((x + nx) / 2, (y + ny) / 2)] = EMPTY;  // knock through the wall
      state.grid[idx(nx, ny)] = EMPTY;
      stack.push(idx(nx, ny));
    }

    // Braid: open a share of the interior walls so more than one route exists.
    for (let y = 1; y < state.rows - 1; y++) {
      for (let x = 1; x < state.cols - 1; x++) {
        if (state.grid[idx(x, y)] === WALL && Math.random() < 0.12) {
          state.grid[idx(x, y)] = EMPTY;
        }
      }
    }

    // Put the endpoints on rooms rather than carving holes in whatever wall they
    // happened to land on.
    state.start = idx(odd(Math.floor(state.cols * 0.08), state.cols), odd(Math.floor(state.rows / 2), state.rows));
    state.goal = idx(odd(Math.floor(state.cols * 0.92), state.cols), odd(Math.floor(state.rows / 2), state.rows));
    state.grid[state.start] = EMPTY;
    state.grid[state.goal] = EMPTY;

    restart();
  }

  // ------------------------------------------------------------------- wiring

  function weightLabel(w) {
    if (w === 0) return "Dijkstra — the guess is ignored";
    if (w < 1) return "between Dijkstra and A*";
    if (w === 1) return "A* — shortest path guaranteed";
    return "greedy — fast, but no longer shortest";
  }

  root.querySelector("[data-run]").addEventListener("click", () => {
    state.running ? stop() : start();
  });
  root.querySelector("[data-step]").addEventListener("click", () => {
    stop();
    step();
    draw();
    updateStats();
  });
  root.querySelector("[data-reset]").addEventListener("click", restart);
  root.querySelector("[data-clear]").addEventListener("click", clearWalls);
  root.querySelector("[data-maze]").addEventListener("click", maze);

  const weightInput = root.querySelector("[data-weight]");
  weightInput.addEventListener("input", () => {
    options.weight = Number(weightInput.value);
    root.querySelector("[data-weight-value]").textContent = options.weight.toFixed(1);
    root.querySelector("[data-weight-label]").textContent = weightLabel(options.weight);
    restart();
  });

  const speedInput = root.querySelector("[data-speed]");
  speedInput.addEventListener("input", () => { options.speed = Number(speedInput.value); });

  const diagInput = root.querySelector("[data-diagonal]");
  diagInput.addEventListener("change", () => {
    options.diagonal = diagInput.checked;
    restart();
  });

  // ---------------------------------------------------------------- lifecycle

  function build(preserveWalls) {
    const previous = preserveWalls && state.grid
      ? { grid: state.grid, cols: state.cols, rows: state.rows }
      : null;

    layout();
    if (state.cols === 0 || state.rows === 0) return;   // laid out while hidden
    state.grid = new Uint8Array(state.cols * state.rows);

    if (previous) {
      // Carry walls across a resize by position, so a maze survives a rotation.
      const cols = Math.min(previous.cols, state.cols);
      const rows = Math.min(previous.rows, state.rows);
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          state.grid[idx(x, y)] = previous.grid[y * previous.cols + x];
        }
      }
    }

    state.start = idx(Math.floor(state.cols * 0.08), Math.floor(state.rows / 2));
    state.goal = idx(Math.floor(state.cols * 0.92), Math.floor(state.rows / 2));
    state.grid[state.start] = EMPTY;
    state.grid[state.goal] = EMPTY;

    restart();
  }

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => build(true), 150);
  });

  // Repaint on a theme change so the canvas follows the toggle.
  new MutationObserver(draw).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", draw);

  build(false);
  maze();
})();
