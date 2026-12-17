/*
 * Routing helpers for viewer.html: stop-order optimisation (travelling
 * salesman), crawl planning (most stops within a time budget), OSRM
 * request/response handling, and formatting.
 *
 * No DOM access and no dependencies, so it also loads in Node for tests:
 *     node --test "tests/*.test.js"
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Routing = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EXACT_LIMIT = 12;        // up to this many stops the optimal order is found exactly
  const UNREACHABLE = 1e12;      // cost used where the router found no path

  // ---------------------------------------------------------------- distances

  function haversine(a, b) {
    const rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad;
    const dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function haversineMatrix(points) {
    return points.map(a => points.map(b => haversine(a, b)));
  }

  // ---------------------------------------------------------------- stop order

  function cleanMatrix(matrix) {
    return matrix.map(row => row.map(v => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : UNREACHABLE)));
  }

  function pathCost(matrix, order, roundTrip) {
    let total = 0;
    for (let i = 0; i + 1 < order.length; i++) total += matrix[order[i]][order[i + 1]];
    if (roundTrip && order.length > 1) total += matrix[order[order.length - 1]][order[0]];
    return total;
  }

  // Exact dynamic programme (Held-Karp). Stop 0 is always the start.
  function exactOrder(d, roundTrip, fixedEnd) {
    const n = d.length;
    const m = n - 1;                       // stops other than the start; stop k is bit k-1
    const size = 1 << m;
    const cost = new Float64Array(size * m).fill(Infinity);
    const prev = new Int8Array(size * m).fill(-1);
    for (let j = 0; j < m; j++) cost[(1 << j) * m + j] = d[0][j + 1];

    for (let mask = 1; mask < size; mask++) {
      for (let j = 0; j < m; j++) {
        if (!(mask & (1 << j))) continue;
        const here = cost[mask * m + j];
        if (here === Infinity) continue;
        for (let k = 0; k < m; k++) {
          if (mask & (1 << k)) continue;
          const next = mask | (1 << k);
          const candidate = here + d[j + 1][k + 1];
          if (candidate < cost[next * m + k]) {
            cost[next * m + k] = candidate;
            prev[next * m + k] = j;
          }
        }
      }
    }

    const full = size - 1;
    let last = -1;
    let best = Infinity;
    for (let j = 0; j < m; j++) {
      if (fixedEnd && j !== m - 1) continue;
      const total = cost[full * m + j] + (roundTrip ? d[j + 1][0] : 0);
      if (total < best) { best = total; last = j; }
    }

    const order = [];
    for (let mask = full, j = last; j !== -1;) {
      order.push(j + 1);
      const before = prev[mask * m + j];
      mask &= ~(1 << j);
      j = before;
    }
    order.push(0);
    return order.reverse();
  }

  // Nearest neighbour, then improve by reversing runs and moving single stops
  // until nothing helps. Costs are recomputed in full, so one-way streets
  // (asymmetric matrices) are handled correctly.
  function heuristicOrder(d, roundTrip, fixedEnd) {
    const n = d.length;
    const end = fixedEnd ? n - 1 : -1;
    let order = [0];
    const left = new Set();
    for (let i = 1; i < n; i++) if (i !== end) left.add(i);
    while (left.size) {
      const from = order[order.length - 1];
      let pick = -1;
      for (const candidate of left) if (pick === -1 || d[from][candidate] < d[from][pick]) pick = candidate;
      order.push(pick);
      left.delete(pick);
    }
    if (fixedEnd) order.push(end);

    const lo = 1;                                  // the start never moves
    const hi = fixedEnd ? n - 2 : n - 1;           // nor does a fixed end
    let best = pathCost(d, order, roundTrip);
    for (let improved = true, rounds = 0; improved && rounds < 200; rounds++) {
      improved = false;
      for (let i = lo; i <= hi; i++) {
        for (let j = i + 1; j <= hi; j++) {
          const trial = order.slice(0, i).concat(order.slice(i, j + 1).reverse(), order.slice(j + 1));
          const c = pathCost(d, trial, roundTrip);
          if (c < best - 1e-9) { order = trial; best = c; improved = true; }
        }
      }
      for (let i = lo; i <= hi; i++) {
        for (let j = lo; j <= hi; j++) {
          if (i === j) continue;
          const trial = order.slice();
          const [moved] = trial.splice(i, 1);
          trial.splice(j, 0, moved);
          const c = pathCost(d, trial, roundTrip);
          if (c < best - 1e-9) { order = trial; best = c; improved = true; }
        }
      }
    }
    return order;
  }

  /*
   * Best visiting order for a cost matrix (matrix[i][j] = cost from stop i to j).
   * Stop 0 is always first. Options:
   *   roundTrip  return to the start afterwards
   *   fixedEnd   the last stop stays last (ignored for round trips)
   * Returns indices into the matrix, e.g. [0, 3, 1, 2]. Exact up to
   * EXACT_LIMIT stops, a good approximation beyond that.
   */
  function solveOrder(matrix, options = {}) {
    const roundTrip = Boolean(options.roundTrip);
    const fixedEnd = Boolean(options.fixedEnd) && !roundTrip;
    const d = cleanMatrix(matrix);
    const n = d.length;
    if (n <= 2 || (fixedEnd && n === 3)) return d.map((_, i) => i);
    return n <= EXACT_LIMIT ? exactOrder(d, roundTrip, fixedEnd) : heuristicOrder(d, roundTrip, fixedEnd);
  }

  // ---------------------------------------------------------------- crawl

  // Travel time of start -> order[0] -> ... -> end (start and end may be the same place).
  function crawlTravel(d, start, end, order) {
    let total = 0;
    let at = start;
    for (const stop of order) { total += d[at][stop]; at = stop; }
    return total + d[at][end];
  }

  // Exact: best travel time for every subset of stops and last stop, then take
  // the largest subset that fits (the quickest one among equals).
  function crawlExact(d, start, end, usable, budget, dwell) {
    const m = usable.length;
    if (m === 0) return [];
    const size = 1 << m;
    const cost = new Float64Array(size * m).fill(Infinity);
    const prev = new Int8Array(size * m).fill(-1);
    const count = new Uint8Array(size);
    for (let mask = 1; mask < size; mask++) count[mask] = count[mask >> 1] + (mask & 1);
    for (let j = 0; j < m; j++) cost[(1 << j) * m + j] = d[start][usable[j]];

    let best = { mask: 0, last: -1, count: 0, total: Infinity };
    for (let mask = 1; mask < size; mask++) {
      for (let j = 0; j < m; j++) {
        const here = cost[mask * m + j];
        if (here === Infinity || !(mask & (1 << j))) continue;
        const spent = here + dwell * count[mask];
        if (spent > budget) continue;                    // already over; adding stops cannot help
        const total = spent + d[usable[j]][end];
        if (total <= budget && (count[mask] > best.count || (count[mask] === best.count && total < best.total))) {
          best = { mask, last: j, count: count[mask], total };
        }
        for (let k = 0; k < m; k++) {
          if (mask & (1 << k)) continue;
          const next = mask | (1 << k);
          const candidate = here + d[usable[j]][usable[k]];
          if (candidate < cost[next * m + k]) {
            cost[next * m + k] = candidate;
            prev[next * m + k] = j;
          }
        }
      }
    }

    const order = [];
    for (let mask = best.mask, j = best.last; j !== -1;) {
      order.push(usable[j]);
      const before = prev[mask * m + j];
      mask &= ~(1 << j);
      j = before;
    }
    return order.reverse();
  }

  // Approximate, for larger sets: keep adding whichever stop costs the least
  // extra travel, tidy the visiting order, and trade a chosen stop for a
  // cheaper unchosen one, until none of those makes progress.
  function crawlHeuristic(d, start, end, usable, budget, dwell) {
    let order = [];
    let travel = crawlTravel(d, start, end, order);
    const left = new Set(usable);

    for (let round = 0; round < 100; round++) {
      let changed = false;

      for (;;) {
        let best = null;
        for (const u of left) {
          for (let pos = 0; pos <= order.length; pos++) {
            const a = pos === 0 ? start : order[pos - 1];
            const b = pos === order.length ? end : order[pos];
            const delta = d[a][u] + d[u][b] - d[a][b];
            if (!best || delta < best.delta) best = { u, pos, delta };
          }
        }
        if (!best || travel + best.delta + dwell * (order.length + 1) > budget + 1e-9) break;
        order.splice(best.pos, 0, best.u);
        left.delete(best.u);
        travel += best.delta;
        changed = true;
      }

      if (order.length > 1) {
        const loop = start === end;
        const nodes = loop ? [start, ...order] : [start, ...order, end];
        const sub = nodes.map(a => nodes.map(b => d[a][b]));
        const visit = solveOrder(sub, loop ? { roundTrip: true } : { fixedEnd: true });
        const tidy = (loop ? visit.slice(1) : visit.slice(1, -1)).map(i => nodes[i]);
        const t = crawlTravel(d, start, end, tidy);
        if (t < travel - 1e-9) { order = tidy; travel = t; changed = true; }
      }

      trade: for (let i = 0; i < order.length; i++) {
        for (const u of left) {
          const trial = order.slice();
          trial[i] = u;
          const t = crawlTravel(d, start, end, trial);
          if (t < travel - 1e-9) {
            left.add(order[i]);
            left.delete(u);
            order = trial;
            travel = t;
            changed = true;
            break trade;
          }
        }
      }

      if (!changed) break;
    }
    return order;
  }

  /*
   * Visit as many candidate stops as fit in a time budget.
   *   matrix      travel times, matrix[i][j] from i to j, with a zero diagonal
   *   start, end  indices of the fixed endpoints (the same index for a loop)
   *   candidates  indices that may be visited
   *   budget      total time available, in the matrix's unit
   *   dwell       time spent at each visited stop (not at the endpoints)
   * Returns { order, travel, total, feasible, exact }. order lists the chosen
   * candidates in visiting order; total = travel + dwell per stop. feasible is
   * false when the direct trip alone exceeds the budget. Among plans with the
   * most stops the quickest wins. The answer is exact while at most EXACT_LIMIT
   * candidates could fit at all, and a close approximation beyond that.
   *
   * Assumes real travel times, where going via a third place is never quicker
   * than going direct.
   */
  function solveCrawl(matrix, { start, end, candidates, budget, dwell = 0, exactLimit = EXACT_LIMIT }) {
    const d = cleanMatrix(matrix);
    const direct = d[start][end];
    if (direct > budget) return { order: [], travel: direct, total: direct, feasible: false, exact: true };
    const usable = [...new Set(candidates)]
      .filter(c => c !== start && c !== end && d[start][c] + d[c][end] + dwell <= budget);
    const exact = usable.length <= exactLimit;
    const order = exact
      ? crawlExact(d, start, end, usable, budget, dwell)
      : crawlHeuristic(d, start, end, usable, budget, dwell);
    const travel = crawlTravel(d, start, end, order);
    return { order, travel, total: travel + dwell * order.length, feasible: true, exact };
  }

  // ---------------------------------------------------------------- OSRM

  function osrmUrl(base, service, points, query) {
    const coords = points.map(p => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`).join(";");
    return `${base.replace(/\/+$/, "")}/${service}/v1/driving/${coords}?${new URLSearchParams(query)}`;
  }

  const routeUrl = (base, points) =>
    osrmUrl(base, "route", points, { overview: "full", geometries: "geojson", steps: "true" });
  const tableUrl = (base, points) =>
    osrmUrl(base, "table", points, { annotations: "duration,distance" });

  function checkOk(json) {
    if (!json || json.code !== "Ok") throw new Error((json && (json.message || json.code)) || "Unexpected response from the routing server");
  }

  // -> { durations, distances } (distances is null if the server does not provide them)
  function parseTable(json, n) {
    checkOk(json);
    const square = t => Array.isArray(t) && t.length === n && t.every(row => Array.isArray(row) && row.length === n);
    if (!square(json.durations)) throw new Error("Routing server returned no travel-time table");
    return { durations: json.durations, distances: square(json.distances) ? json.distances : null };
  }

  const TURNS = {
    "left": "left", "right": "right", "slight left": "slightly left", "slight right": "slightly right",
    "sharp left": "sharp left", "sharp right": "sharp right",
  };

  function ordinal(n) {
    const tail = n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th";
    return `${n}${tail}`;
  }

  // Plain-English instruction for one OSRM step, or "" for steps not worth showing.
  function instruction(step) {
    const m = step.maneuver || {};
    const road = step.name || step.ref || "";
    const onto = road ? ` onto ${road}` : "";
    const on = road ? ` on ${road}` : "";
    const turn = TURNS[m.modifier];
    switch (m.type) {
      case "depart": return `Start${on}`;
      case "arrive": return "";
      case "roundabout":
      case "rotary": return `At the roundabout take the ${m.exit ? ordinal(m.exit) + " " : ""}exit${onto}`;
      case "roundabout turn": return `At the roundabout turn ${turn || "through"}${onto}`;
      case "exit roundabout":
      case "exit rotary": return "";
      case "new name": return road ? `Continue onto ${road}` : "";
      case "merge": return `Merge${turn ? " " + turn : ""}${onto}`;
      case "on ramp": return `Take the ramp${turn ? " on the " + m.modifier.replace("slight ", "").replace("sharp ", "") : ""}${onto}`;
      case "off ramp": return `Take the exit${turn ? " on the " + m.modifier.replace("slight ", "").replace("sharp ", "") : ""}${onto}`;
      case "fork": return `Keep ${/left/.test(m.modifier || "") ? "left" : "right"}${onto}`;
      case "end of road": return `At the end of the road turn ${turn || "onto the next road"}${turn ? onto : ""}`;
      default:
        if (m.modifier === "uturn") return `Make a U-turn${onto}`;
        if (m.modifier === "straight" || !turn) return road ? `Continue${on}` : "Continue straight";
        return `Turn ${turn}${onto}`;
    }
  }

  // -> { line: [[lat, lng], ...], distance (m), duration (s), legs: [{ distance, duration, steps: [{ text, distance }] }] }
  function parseRoute(json) {
    checkOk(json);
    const route = json.routes && json.routes[0];
    if (!route || !route.geometry) throw new Error("Routing server returned no route");
    return {
      line: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
      distance: route.distance,
      duration: route.duration,
      legs: (route.legs || []).map(leg => ({
        distance: leg.distance,
        duration: leg.duration,
        steps: (leg.steps || [])
          .map(step => ({ text: instruction(step), distance: step.distance }))
          .filter(step => step.text),
      })),
    };
  }

  // Same shape as parseRoute, for when no routing server is available. With a
  // speed (metres per second along the straight line) durations are estimated.
  function straightLineRoute(points, speed) {
    const time = metres => (speed > 0 ? metres / speed : null);
    const legs = [];
    for (let i = 0; i + 1 < points.length; i++) {
      const distance = haversine(points[i], points[i + 1]);
      legs.push({ distance, duration: time(distance), steps: [] });
    }
    const distance = legs.reduce((sum, leg) => sum + leg.distance, 0);
    return { line: points.map(p => [p.lat, p.lng]), distance, duration: time(distance), legs };
  }

  // ---------------------------------------------------------------- formatting

  function formatDistance(metres) {
    if (metres == null || !Number.isFinite(metres)) return "";
    if (metres < 995) return `${Math.max(Math.round(metres / 10) * 10, 10)} m`;
    const km = metres / 1000;
    return km < 100 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
  }

  function formatDuration(seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return "";
    const minutes = Math.round(seconds / 60);
    if (minutes < 1) return "under 1 min";
    if (minutes < 60) return `${minutes} min`;
    return `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, "0")} min`;
  }

  return {
    EXACT_LIMIT, haversine, haversineMatrix, pathCost, solveOrder, solveCrawl,
    routeUrl, tableUrl, parseTable, parseRoute, straightLineRoute, instruction,
    formatDistance, formatDuration,
  };
});
