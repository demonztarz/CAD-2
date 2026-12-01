// Sketch constraint solver tests. Run with: node test/constraints.test.mjs
import assert from 'assert';
import { solve, measure, definedEntities, liveConstraints } from '../src/kernel/constraints.js';
import { findRegions } from '../src/kernel/sketch2d.js';

let passed = 0;
const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${b}, got ${a}`);
function test(name, fn) { try { fn(); passed++; } catch (e) { console.error('FAIL', name, '\n ', e.stack); process.exitCode = 1; } }
const rect = (x0, y0, x1, y1) => {
  const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  return c.map((p, i) => ({ id: 'l' + i, type: 'line', a: p, b: c[(i + 1) % 4] }));
};
const hv = [{ type: 'horizontal', e: 'l0' }, { type: 'vertical', e: 'l1' }, { type: 'horizontal', e: 'l2' }, { type: 'vertical', e: 'l3' }];

test('changing a rectangle width keeps it a closed rectangle anchored at the origin', () => {
  const ents = rect(0, 0, 60, 40);
  const cons = [...hv, { type: 'distance', p1: { e: 'l0', k: 'a' }, p2: { e: 'l0', k: 'b' }, dir: 'h', value: 80 }];
  const r = solve(ents, cons);
  assert.ok(r.ok, r.error);
  const e = r.entities;
  assert.deepEqual(e[0].a, [0, 0]);
  near(e[0].b[0], 80); near(e[0].b[1], 0);
  near(e[1].b[0], 80); near(e[1].b[1], 40);
  near(e[2].b[0], 0); near(e[2].b[1], 40);
  assert.equal(findRegions(e).regions.length, 1);
  near(findRegions(e).regions[0].area, 3200, 1e-4);
});

test('height dimension drives the other side', () => {
  const cons = [...hv, { type: 'distance', p1: { e: 'l1', k: 'a' }, p2: { e: 'l1', k: 'b' }, dir: 'v', value: 15 }];
  const r = solve(rect(0, 0, 60, 40), cons);
  assert.ok(r.ok);
  near(measure(r.entities, cons[4]), 15);
  near(r.entities[3].a[1], 15);
});

test('circle diameter and centre distance', () => {
  const ents = [...rect(0, 0, 60, 40), { id: 'c', type: 'circle', c: [30, 20], r: 8 }];
  const cons = [...hv, { type: 'diameter', e: 'c', value: 10 }, { type: 'distance', p1: { o: 1 }, p2: { e: 'c', k: 'c' }, dir: 'h', value: 12 }];
  const r = solve(ents, cons);
  assert.ok(r.ok, r.error);
  const c = r.entities[4];
  near(c.r, 5); near(c.c[0], 12); near(c.c[1], 20);
});

test('point to line and parallel line distances', () => {
  const ents = [{ id: 'a', type: 'line', a: [0, 0], b: [50, 0] }, { id: 'b', type: 'line', a: [0, 10], b: [50, 12] }, { id: 'p', type: 'point', p: [20, -7] }];
  const cons = [{ type: 'horizontal', e: 'a' }, { type: 'linedist', e1: 'a', e2: 'b', value: 25 }, { type: 'ptline', p: { e: 'p', k: 'p' }, e: 'a', value: 4 }];
  const r = solve(ents, cons);
  assert.ok(r.ok, r.error);
  const [a, b, p] = r.entities;
  near(b.a[1] - a.a[1], 25); near(b.b[1] - a.a[1], 25);
  near(p.p[1], -4); // stays on the side it was on
});

test('angle between lines', () => {
  const ents = [{ id: 'a', type: 'line', a: [0, 0], b: [40, 0] }, { id: 'b', type: 'line', a: [0, 0], b: [30, 30] }];
  const cons = [{ type: 'horizontal', e: 'a' }, { type: 'angle', e1: 'a', k1: 'b', e2: 'b', k2: 'b', value: 30 }];
  const r = solve(ents, cons);
  assert.ok(r.ok, r.error);
  const b = r.entities[1];
  near(Math.atan2(b.b[1], b.b[0]) * 180 / Math.PI, 30, 1e-5);
  assert.deepEqual(b.a, [0, 0]);
});

test('dragging a corner keeps the rectangle square', () => {
  const r = solve(rect(10, 10, 60, 40), hv, { pin: [{ ref: { e: 'l1', k: 'b' }, at: [70, 55] }] });
  assert.ok(r.ok, r.error);
  const e = r.entities;
  near(e[1].b[0], 70); near(e[1].b[1], 55);
  near(e[0].b[0], 70); near(e[2].b[1], 55);
  near(e[0].a[1], e[0].b[1]); near(e[3].a[0], e[3].b[0]);
});

test('arcs stay joined to lines when a radius changes', () => {
  // slot: two lines joined by a semicircle at the right end
  const ents = [
    { id: 'l', type: 'line', a: [0, 0], b: [40, 0] },
    { id: 'r', type: 'arc', c: [40, 10], r: 10, a1: -Math.PI / 2, a2: Math.PI / 2 },
    { id: 'u', type: 'line', a: [40, 20], b: [0, 20] },
    { id: 'k', type: 'line', a: [0, 20], b: [0, 0] },
  ];
  const cons = [{ type: 'horizontal', e: 'l' }, { type: 'horizontal', e: 'u' }, { type: 'vertical', e: 'k' }, { type: 'radius', e: 'r', value: 15 }];
  const r = solve(ents, cons);
  assert.ok(r.ok, r.error);
  assert.equal(findRegions(r.entities).openEnds, 0);
  near(r.entities[1].r, 15);
});

test('conflicting dimensions are refused and leave the sketch alone', () => {
  const ents = [{ id: 'a', type: 'line', a: [0, 0], b: [40, 0] }];
  const cons = [{ type: 'distance', p1: { e: 'a', k: 'a' }, p2: { e: 'a', k: 'b' }, dir: 'aligned', value: 10 }, { type: 'distance', p1: { e: 'a', k: 'a' }, p2: { e: 'a', k: 'b' }, dir: 'aligned', value: 20 }];
  const r = solve(ents, cons);
  assert.equal(r.ok, false);
  assert.deepEqual(r.entities, ents);
});

test('fully defined geometry is detected', () => {
  const ents = rect(0, 0, 60, 40);
  assert.equal(definedEntities(ents, hv).size, 0);
  const cons = [...hv, { type: 'distance', p1: { e: 'l0', k: 'a' }, p2: { e: 'l0', k: 'b' }, dir: 'h', value: 60 }, { type: 'distance', p1: { e: 'l1', k: 'a' }, p2: { e: 'l1', k: 'b' }, dir: 'v', value: 40 }];
  assert.equal(definedEntities(ents, cons).size, 4);
  // without the height only the bottom edge is fixed
  assert.deepEqual([...definedEntities(ents, cons.slice(0, 5))], ['l0']);
});

test('constraints on deleted entities are dropped', () => {
  const ents = rect(0, 0, 10, 10).slice(0, 3);
  assert.equal(liveConstraints(ents, hv).length, 3);
});

console.log(`${passed} constraint tests passed${process.exitCode ? ' (with failures)' : ''}`);
