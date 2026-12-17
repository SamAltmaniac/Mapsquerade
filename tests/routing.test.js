// Run: node --test "tests/*.test.js"
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const R = require("../routing.js");

// Deterministic pseudo-random numbers so failures reproduce.
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function randomMatrix(n, rand, symmetric) {
  const m = Array.from({ length: n }, () => Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      m[i][j] = symmetric && j < i ? m[j][i] : 1 + Math.floor(rand() * 100);
    }
  }
  return m;
}

function* permutations(items) {
  if (items.length <= 1) { yield items; return; }
  for (let i = 0; i < items.length; i++) {
    for (const rest of permutations(items.slice(0, i).concat(items.slice(i + 1)))) yield [items[i], ...rest];
  }
}

function bruteForce(matrix, { roundTrip = false, fixedEnd = false } = {}) {
  const n = matrix.length;
  const middle = [];
  for (let i = 1; i < (fixedEnd ? n - 1 : n); i++) middle.push(i);
  let best = Infinity;
  for (const p of permutations(middle)) {
    const order = [0, ...p, ...(fixedEnd ? [n - 1] : [])];
    best = Math.min(best, R.pathCost(matrix, order, roundTrip));
  }
  return best;
}

function assertValidOrder(order, n, fixedEnd) {
  assert.equal(order.length, n);
  assert.deepEqual([...order].sort((a, b) => a - b), Array.from({ length: n }, (_, i) => i));
  assert.equal(order[0], 0, "start must stay first");
  if (fixedEnd) assert.equal(order[n - 1], n - 1, "fixed end must stay last");
}

const MODES = [
  { name: "one way, free end", options: {} },
  { name: "round trip", options: { roundTrip: true } },
  { name: "one way, fixed end", options: { fixedEnd: true } },
];

for (const mode of MODES) {
  test(`exact solver matches brute force: ${mode.name}`, () => {
    const rand = rng(42);
    for (let trial = 0; trial < 60; trial++) {
      const n = 3 + (trial % 6);                       // 3..8 stops
      const matrix = randomMatrix(n, rand, trial % 2 === 0);   // symmetric and one-way-street cases
      const order = R.solveOrder(matrix, mode.options);
      assertValidOrder(order, n, mode.options.fixedEnd);
      assert.equal(R.pathCost(matrix, order, mode.options.roundTrip), bruteForce(matrix, mode.options),
        `n=${n} trial=${trial}`);
    }
  });

  test(`heuristic gives valid, improved orders beyond the exact limit: ${mode.name}`, () => {
    const rand = rng(7);
    for (const n of [R.EXACT_LIMIT + 1, 18, 25]) {
      const points = Array.from({ length: n }, () => ({ lat: -35.3 + rand() * 0.2, lng: 149 + rand() * 0.3 }));
      const matrix = R.haversineMatrix(points);
      const order = R.solveOrder(matrix, mode.options);
      assertValidOrder(order, n, mode.options.fixedEnd);
      const asGiven = R.pathCost(matrix, matrix.map((_, i) => i), mode.options.roundTrip);
      assert.ok(R.pathCost(matrix, order, mode.options.roundTrip) < asGiven, `n=${n}`);
    }
  });
}

test("heuristic is close to optimal where the exact answer is known", () => {
  // 13 stops on a circle, shuffled: the best round trip is the circle itself.
  const n = 13;
  const circle = Array.from({ length: n }, (_, i) => ({
    lat: 0.1 * Math.sin((2 * Math.PI * i) / n), lng: 0.1 * Math.cos((2 * Math.PI * i) / n),
  }));
  const shuffled = [0, 7, 3, 11, 1, 9, 5, 12, 2, 8, 4, 10, 6].map(i => circle[i]);
  const matrix = R.haversineMatrix(shuffled);
  const order = R.solveOrder(matrix, { roundTrip: true });
  const optimum = R.pathCost(R.haversineMatrix(circle), circle.map((_, i) => i), true);
  assert.ok(Math.abs(R.pathCost(matrix, order, true) - optimum) < 1e-6 * optimum);
});

test("solver edge cases", () => {
  assert.deepEqual(R.solveOrder([]), []);
  assert.deepEqual(R.solveOrder([[0]]), [0]);
  assert.deepEqual(R.solveOrder([[0, 5], [5, 0]], { roundTrip: true }), [0, 1]);
  assert.deepEqual(R.solveOrder([[0, 1, 9], [1, 0, 1], [9, 1, 0]], { fixedEnd: true }), [0, 1, 2]);
  // An obvious reordering: 0 -> 2 -> 1 is far shorter than 0 -> 1 -> 2.
  assert.deepEqual(R.solveOrder([[0, 10, 1], [10, 0, 1], [1, 1, 0]]), [0, 2, 1]);
  // fixedEnd is ignored for round trips rather than producing a contradiction.
  assertValidOrder(R.solveOrder(randomMatrix(6, rng(1), true), { roundTrip: true, fixedEnd: true }), 6, false);
});

test("unroutable pairs (null from the router) are avoided, not crashed on", () => {
  const matrix = [
    [0, null, 1, 1],
    [1, 0, 1, 1],
    [1, 1, 0, null],
    [1, 1, 1, 0],
  ];
  const order = R.solveOrder(matrix);
  assertValidOrder(order, 4, false);
  for (let i = 0; i + 1 < order.length; i++) assert.notEqual(matrix[order[i]][order[i + 1]], null);
});

test("haversine", () => {
  const canberra = { lat: -35.2809, lng: 149.13 };
  const sydney = { lat: -33.8688, lng: 151.2093 };
  const km = R.haversine(canberra, sydney) / 1000;
  assert.ok(km > 245 && km < 250, `Canberra-Sydney was ${km} km`);
  assert.equal(R.haversine(canberra, canberra), 0);
  const m = R.haversineMatrix([canberra, sydney]);
  assert.equal(m[0][1], m[1][0]);
});

test("OSRM URLs", () => {
  const pts = [{ lat: -35.28091234, lng: 149.13 }, { lat: -35.3, lng: 149.2 }];
  assert.equal(R.routeUrl("https://routing.example/routed-bike/", pts),
    "https://routing.example/routed-bike/route/v1/driving/149.130000,-35.280912;149.200000,-35.300000" +
    "?overview=full&geometries=geojson&steps=true");
  assert.equal(R.tableUrl("http://localhost:5000", pts),
    "http://localhost:5000/table/v1/driving/149.130000,-35.280912;149.200000,-35.300000?annotations=duration%2Cdistance");
});

test("parseTable", () => {
  const ok = { code: "Ok", durations: [[0, 1], [2, 0]], distances: [[0, 10], [20, 0]] };
  assert.deepEqual(R.parseTable(ok, 2), { durations: ok.durations, distances: ok.distances });
  assert.equal(R.parseTable({ code: "Ok", durations: ok.durations }, 2).distances, null);
  assert.throws(() => R.parseTable({ code: "TooBig", message: "Too many table coordinates" }, 2), /Too many/);
  assert.throws(() => R.parseTable({ code: "Ok", durations: [[0]] }, 2), /no travel-time table/);
});

test("parseRoute", () => {
  const json = {
    code: "Ok",
    routes: [{
      distance: 1500.4, duration: 300,
      geometry: { type: "LineString", coordinates: [[149.1, -35.3], [149.2, -35.2]] },
      legs: [{
        distance: 1500.4, duration: 300,
        steps: [
          { name: "Northbourne Avenue", distance: 800, maneuver: { type: "depart" } },
          { name: "", distance: 0, maneuver: { type: "exit roundabout" } },
          { name: "Barry Drive", distance: 700.4, maneuver: { type: "turn", modifier: "left" } },
          { name: "", distance: 0, maneuver: { type: "arrive" } },
        ],
      }],
    }],
  };
  const route = R.parseRoute(json);
  assert.deepEqual(route.line, [[-35.3, 149.1], [-35.2, 149.2]]);    // flipped to [lat, lng] for Leaflet
  assert.equal(route.distance, 1500.4);
  assert.deepEqual(route.legs[0].steps.map(s => s.text), ["Start on Northbourne Avenue", "Turn left onto Barry Drive"]);
  assert.throws(() => R.parseRoute({ code: "NoRoute", message: "Impossible route between points" }), /Impossible route/);
  assert.throws(() => R.parseRoute({ code: "Ok", routes: [] }), /no route/);
});

test("instructions", () => {
  const say = (type, modifier, name, extra) => R.instruction({ name, maneuver: { type, modifier, ...extra } });
  assert.equal(say("turn", "slight right", "Limestone Avenue"), "Turn slightly right onto Limestone Avenue");
  assert.equal(say("turn", "uturn", ""), "Make a U-turn");
  assert.equal(say("turn", "straight", "Anzac Parade"), "Continue on Anzac Parade");
  assert.equal(say("continue", "straight", ""), "Continue straight");
  assert.equal(say("new name", "straight", "Kings Avenue"), "Continue onto Kings Avenue");
  assert.equal(say("roundabout", "right", "State Circle", { exit: 3 }), "At the roundabout take the 3rd exit onto State Circle");
  assert.equal(say("rotary", undefined, ""), "At the roundabout take the exit");
  assert.equal(say("fork", "slight left", "Tuggeranong Parkway"), "Keep left onto Tuggeranong Parkway");
  assert.equal(say("off ramp", "slight left", ""), "Take the exit on the left");
  assert.equal(say("end of road", "right", "Mugga Way"), "At the end of the road turn right onto Mugga Way");
  assert.equal(say("merge", "slight right", "Monaro Highway"), "Merge slightly right onto Monaro Highway");
  assert.equal(say("arrive", "left", "x"), "");
  assert.equal(R.instruction({ ref: "A23", maneuver: { type: "depart" } }), "Start on A23");
  assert.equal(R.instruction({}), "Continue straight");
});

test("straightLineRoute", () => {
  const pts = [{ lat: 0, lng: 0 }, { lat: 0, lng: 1 }, { lat: 1, lng: 1 }];
  const route = R.straightLineRoute(pts);
  assert.equal(route.legs.length, 2);
  assert.equal(route.duration, null);
  assert.ok(Math.abs(route.distance - (R.haversine(pts[0], pts[1]) + R.haversine(pts[1], pts[2]))) < 1e-6);
  assert.deepEqual(route.line[2], [1, 1]);
  assert.equal(R.straightLineRoute([pts[0]]).distance, 0);
  const timed = R.straightLineRoute(pts, 2);
  assert.ok(Math.abs(timed.duration - timed.distance / 2) < 1e-6);
  assert.ok(Math.abs(timed.legs[0].duration - timed.legs[0].distance / 2) < 1e-6);
});

test("formatting", () => {
  assert.equal(R.formatDistance(4), "10 m");
  assert.equal(R.formatDistance(847), "850 m");
  assert.equal(R.formatDistance(996), "1.0 km");
  assert.equal(R.formatDistance(12345), "12.3 km");
  assert.equal(R.formatDistance(245600), "246 km");
  assert.equal(R.formatDistance(null), "");
  assert.equal(R.formatDuration(20), "under 1 min");
  assert.equal(R.formatDuration(45 * 60), "45 min");
  assert.equal(R.formatDuration(3900), "1 h 05 min");
  assert.equal(R.formatDuration(null), "");
});

// ---------------------------------------------------------------- crawl

// Travel times are shortest paths, so going via a third place is never quicker
// than going direct. Random matrices need closing under that rule to be realistic.
function shortestPaths(matrix) {
  const d = matrix.map(row => row.slice());
  const n = d.length;
  for (let k = 0; k < n; k++) for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    if (d[i][k] + d[k][j] < d[i][j]) d[i][j] = d[i][k] + d[k][j];
  }
  return d;
}

function* subsets(items) {
  for (let mask = 0; mask < 1 << items.length; mask++) yield items.filter((_, i) => mask & (1 << i));
}

// Most stops that fit, and the quickest total among plans with that many.
function bruteCrawl(matrix, start, end, candidates, budget, dwell) {
  let best = { count: -1, total: Infinity };
  for (const chosen of subsets(candidates)) {
    for (const order of permutations(chosen)) {
      let travel = 0, at = start;
      for (const stop of order) { travel += matrix[at][stop]; at = stop; }
      const total = travel + matrix[at][end] + dwell * order.length;
      if (total > budget) continue;
      if (order.length > best.count || (order.length === best.count && total < best.total)) best = { count: order.length, total };
    }
  }
  return best;
}

function assertValidCrawl(plan, matrix, { start, end, candidates, budget, dwell }) {
  assert.equal(new Set(plan.order).size, plan.order.length, "no stop twice");
  for (const stop of plan.order) assert.ok(candidates.includes(stop) && stop !== start && stop !== end);
  let travel = 0, at = start;
  for (const stop of plan.order) { travel += matrix[at][stop]; at = stop; }
  travel += matrix[at][end];
  assert.ok(Math.abs(plan.travel - travel) < 1e-6, "reported travel matches the order");
  assert.ok(Math.abs(plan.total - (travel + dwell * plan.order.length)) < 1e-6);
  assert.ok(plan.total <= budget + 1e-6, "within the budget");
}

for (const loop of [false, true]) {
  test(`crawl: exact planner matches brute force (${loop ? "loop" : "start to destination"})`, () => {
    const rand = rng(99);
    for (let trial = 0; trial < 80; trial++) {
      const m = 1 + (trial % 6);                                // 1..6 candidates
      const n = m + (loop ? 1 : 2);
      const matrix = shortestPaths(randomMatrix(n, rand, trial % 2 === 0));   // two-way and one-way-street cases
      const start = 0, end = loop ? 0 : n - 1;
      const candidates = Array.from({ length: m }, (_, i) => i + 1);
      const options = { start, end, candidates, budget: 20 + Math.floor(rand() * 200), dwell: Math.floor(rand() * 30) };
      const plan = R.solveCrawl(matrix, options);
      const best = bruteCrawl(matrix, start, end, candidates, options.budget, options.dwell);
      if (best.count < 0) { assert.equal(plan.feasible, false); continue; }
      assert.equal(plan.feasible, true);
      assertValidCrawl(plan, matrix, options);
      assert.equal(plan.order.length, best.count, `trial ${trial}: stop count`);
      assert.ok(Math.abs(plan.total - best.total) < 1e-6, `trial ${trial}: quickest among the largest`);
    }
  });

  test(`crawl: approximate planner is valid and near the optimum (${loop ? "loop" : "start to destination"})`, () => {
    const rand = rng(5);
    let optimal = 0, trials = 0;
    for (let trial = 0; trial < 60; trial++) {
      const m = 5 + (trial % 5);                                // 5..9 candidates: still brute-forceable
      const points = Array.from({ length: m + 2 }, () => ({ lat: -35.3 + rand() * 0.04, lng: 149.1 + rand() * 0.05 }));
      const metres = R.haversineMatrix(loop ? points.slice(0, m + 1) : points);
      const matrix = metres.map(row => row.map(v => v / 1.3));  // seconds at walking pace
      const start = 0, end = loop ? 0 : m + 1;
      const candidates = Array.from({ length: m }, (_, i) => i + 1);
      const options = { start, end, candidates, budget: 3600 + Math.floor(rand() * 7200), dwell: 900 };
      const plan = R.solveCrawl(matrix, { ...options, exactLimit: 0 });      // force the heuristic
      const exact = R.solveCrawl(matrix, options);
      assert.equal(exact.exact, true);
      if (!exact.feasible) { assert.equal(plan.feasible, false); continue; }
      assertValidCrawl(plan, matrix, options);
      assert.ok(plan.order.length >= exact.order.length - 1, `trial ${trial}: at most one stop short`);
      trials++;
      if (plan.order.length === exact.order.length) optimal++;
    }
    assert.ok(optimal / trials >= 0.9, `matched the optimum in only ${optimal}/${trials}`);
  });
}

test("crawl: larger sets stay valid and use the time available", () => {
  const rand = rng(11);
  const points = Array.from({ length: 62 }, () => ({ lat: -35.3 + rand() * 0.05, lng: 149.1 + rand() * 0.06 }));
  const matrix = R.haversineMatrix(points).map(row => row.map(v => v / 1.3));
  const options = { start: 0, end: 61, candidates: Array.from({ length: 60 }, (_, i) => i + 1), budget: 4 * 3600, dwell: 20 * 60 };
  const plan = R.solveCrawl(matrix, options);
  assertValidCrawl(plan, matrix, options);
  assert.equal(plan.exact, false);
  assert.ok(plan.order.length >= 5, `only ${plan.order.length} stops`);
  // No unchosen stop could still be squeezed in anywhere.
  const chosen = new Set(plan.order);
  const path = [0, ...plan.order, 61];
  for (const u of options.candidates) {
    if (chosen.has(u)) continue;
    for (let i = 0; i + 1 < path.length; i++) {
      const extra = matrix[path[i]][u] + matrix[u][path[i + 1]] - matrix[path[i]][path[i + 1]];
      assert.ok(plan.total + extra + options.dwell > options.budget, `stop ${u} would still fit`);
    }
  }
});

test("crawl: edge cases", () => {
  // Four places 10 minutes apart along one road: 0 - 1 - 2 - 3.
  const m = [0, 10, 20, 30].map(a => [0, 10, 20, 30].map(b => Math.abs(a - b)));
  const base = { start: 0, end: 3, candidates: [1, 2] };
  // Not even the direct trip fits.
  assert.deepEqual(R.solveCrawl(m, { ...base, budget: 29 }), { order: [], travel: 30, total: 30, feasible: false, exact: true });
  // Stops on the way cost no extra travel, so only the stop time limits them.
  assert.deepEqual(R.solveCrawl(m, { ...base, budget: 30, dwell: 0 }).order, [1, 2]);
  assert.deepEqual(R.solveCrawl(m, { ...base, budget: 30, dwell: 5 }).order, []);
  assert.equal(R.solveCrawl(m, { ...base, budget: 40, dwell: 10 }).order.length, 1);
  assert.deepEqual(R.solveCrawl(m, { ...base, budget: 50, dwell: 10 }), { order: [1, 2], travel: 30, total: 50, feasible: true, exact: true });
  assert.deepEqual(R.solveCrawl(m, { ...base, budget: 1000, dwell: 2000 }).order, []);
  // Endpoints and duplicates among the candidates are ignored; no candidates is fine.
  assert.deepEqual(R.solveCrawl(m, { start: 0, end: 3, candidates: [0, 3, 1, 1, 2], budget: 30 }).order, [1, 2]);
  assert.deepEqual(R.solveCrawl(m, { start: 0, end: 3, candidates: [], budget: 100 }).order, []);
  // A loop: out and back, visiting what fits.
  assert.deepEqual(R.solveCrawl(m, { start: 0, end: 0, candidates: [1, 2, 3], budget: 5 }), { order: [], travel: 0, total: 0, feasible: true, exact: true });
  assert.deepEqual(R.solveCrawl(m, { start: 0, end: 0, candidates: [1, 2, 3], budget: 45, dwell: 2 }).order.slice().sort(), [1, 2]);
  assert.equal(R.solveCrawl(m, { start: 0, end: 0, candidates: [1, 2, 3], budget: 66, dwell: 2 }).total, 66);
  // Unreachable stops (null from the router) are never chosen.
  const broken = [[0, null, 5], [null, 0, null], [5, null, 0]];
  assert.deepEqual(R.solveCrawl(broken, { start: 0, end: 2, candidates: [1], budget: 1e6 }).order, []);
});
