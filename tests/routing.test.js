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
