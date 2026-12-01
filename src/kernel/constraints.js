// 2D sketch constraint solver.
//
// Every entity contributes variables (line: ax ay bx by, circle: cx cy r, arc: cx cy r a1 a2,
// point: x y). Constraints are residual functions of those variables. Points that coincide
// when solving starts are kept together, and points sitting on the origin stay there, so the
// user's snaps behave as coincident constraints without being stored.
//
// The solver takes minimum-norm Newton steps: it satisfies the constraints while moving the
// geometry as little as possible, which is what you expect when you change one dimension.
//
// Stored constraints (sketch.constraints):
//   { id, type: 'horizontal' | 'vertical', e }
//   { id, type: 'distance', p1, p2, dir: 'aligned' | 'h' | 'v', value, pos }
//   { id, type: 'ptline', p, e, value, pos }            point to (infinite) line
//   { id, type: 'linedist', e1, e2, value, pos }        parallel lines
//   { id, type: 'radius' | 'diameter', e, value, pos }
//   { id, type: 'angle', e1, k1, e2, k2, value, pos }   degrees between the rays towards k1, k2
// A point reference is { e, k } with k one of a, b (line ends), c (centre), s, t (arc ends),
// p (point entity), or { o: 1 } for the sketch origin.

const LAYOUT = { line: ['ax', 'ay', 'bx', 'by'], circle: ['cx', 'cy', 'r'], arc: ['cx', 'cy', 'r', 'a1', 'a2'], point: ['x', 'y'] };
export const DIMENSION_TYPES = new Set(['distance', 'ptline', 'linedist', 'radius', 'diameter', 'angle']);

function pack(entities) {
  const x = [], slot = new Map();
  for (const e of entities) {
    const base = x.length;
    slot.set(e.id, { base, e });
    if (e.type === 'line') x.push(e.a[0], e.a[1], e.b[0], e.b[1]);
    else if (e.type === 'circle') x.push(e.c[0], e.c[1], e.r);
    else if (e.type === 'arc') x.push(e.c[0], e.c[1], e.r, e.a1, e.a2);
    else if (e.type === 'point') x.push(e.p[0], e.p[1]);
  }
  return { x, slot };
}
function unpack(entities, slot, x) {
  return entities.map((e) => {
    const s = slot.get(e.id), b = s.base, n = { ...e };
    if (e.type === 'line') { n.a = [x[b], x[b + 1]]; n.b = [x[b + 2], x[b + 3]]; }
    else if (e.type === 'circle') { n.c = [x[b], x[b + 1]]; n.r = Math.abs(x[b + 2]); }
    else if (e.type === 'arc') { n.c = [x[b], x[b + 1]]; n.r = Math.abs(x[b + 2]); n.a1 = x[b + 3]; n.a2 = x[b + 4]; }
    else if (e.type === 'point') n.p = [x[b], x[b + 1]];
    return n;
  });
}

// variable indices a point reference depends on, and its value
function pointVars(slot, ref) {
  if (!ref || ref.o) return [];
  const s = slot.get(ref.e);
  if (!s) return null;
  const b = s.base, t = s.e.type;
  if (t === 'line') return ref.k === 'b' ? [b + 2, b + 3] : [b, b + 1];
  if (t === 'point') return [b, b + 1];
  if (t === 'circle') return [b, b + 1];
  if (t === 'arc') return ref.k === 'c' ? [b, b + 1] : [b, b + 1, b + 2, ref.k === 't' ? b + 4 : b + 3];
  return null;
}
function pointAt(slot, ref, x) {
  if (!ref || ref.o) return [0, 0];
  const s = slot.get(ref.e), b = s.base, t = s.e.type;
  if (t === 'line') return ref.k === 'b' ? [x[b + 2], x[b + 3]] : [x[b], x[b + 1]];
  if (t === 'arc' && ref.k !== 'c') { const a = x[ref.k === 't' ? b + 4 : b + 3]; return [x[b] + x[b + 2] * Math.cos(a), x[b + 1] + x[b + 2] * Math.sin(a)]; }
  return [x[b], x[b + 1]];
}
// every point reference an entity offers
export function pointRefs(e) {
  if (e.type === 'line') return [{ e: e.id, k: 'a' }, { e: e.id, k: 'b' }];
  if (e.type === 'arc') return [{ e: e.id, k: 's' }, { e: e.id, k: 't' }, { e: e.id, k: 'c' }];
  if (e.type === 'circle') return [{ e: e.id, k: 'c' }];
  if (e.type === 'point') return [{ e: e.id, k: 'p' }];
  return [];
}
export function refPoint(entities, ref) {
  if (!ref || ref.o) return [0, 0];
  const e = entities.find((x) => x.id === ref.e);
  if (!e) return null;
  if (e.type === 'line') return (ref.k === 'b' ? e.b : e.a).slice();
  if (e.type === 'point') return e.p.slice();
  if (e.type === 'arc' && ref.k !== 'c') { const a = ref.k === 't' ? e.a2 : e.a1; return [e.c[0] + e.r * Math.cos(a), e.c[1] + e.r * Math.sin(a)]; }
  return e.c.slice();
}
const refKey = (r) => (r.o ? 'o' : `${r.e}.${r.k}`);
export const sameRef = (a, b) => !!a && !!b && refKey(a) === refKey(b);

const lineVars = (slot, id) => { const s = slot.get(id); return s && s.e.type === 'line' ? [s.base, s.base + 1, s.base + 2, s.base + 3] : null; };
const lineAt = (slot, id, x) => { const b = slot.get(id).base; return [[x[b], x[b + 1]], [x[b + 2], x[b + 3]]]; };
const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const cross = (a, b) => a[0] * b[1] - a[1] * b[0];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const len = (a) => Math.hypot(a[0], a[1]);
const DEG = Math.PI / 180;

// signed distance of p from the line through a, b
function lineDist(p, a, b) { const d = sub(b, a), L = len(d) || 1e-12; return cross(d, sub(p, a)) / L; }
function rayAngle(e1, k1, e2, k2) {
  const d1 = k1 === 'a' ? sub(e1[0], e1[1]) : sub(e1[1], e1[0]);
  const d2 = k2 === 'a' ? sub(e2[0], e2[1]) : sub(e2[1], e2[0]);
  return Math.atan2(Math.abs(cross(d1, d2)), dot(d1, d2));
}

// the current measured value of a constraint, in its own units (mm or degrees)
export function measure(entities, c) {
  const { x, slot } = pack(entities);
  const r = measureX(slot, x, c);
  return r == null ? null : Math.abs(r);
}
function measureX(slot, x, c) {
  switch (c.type) {
    case 'distance': {
      if (!pointVars(slot, c.p1) || !pointVars(slot, c.p2)) return null;
      const p = pointAt(slot, c.p1, x), q = pointAt(slot, c.p2, x);
      return c.dir === 'h' ? q[0] - p[0] : c.dir === 'v' ? q[1] - p[1] : len(sub(q, p));
    }
    case 'ptline': {
      if (!pointVars(slot, c.p) || !lineVars(slot, c.e)) return null;
      const [a, b] = lineAt(slot, c.e, x);
      return lineDist(pointAt(slot, c.p, x), a, b);
    }
    case 'linedist': {
      if (!lineVars(slot, c.e1) || !lineVars(slot, c.e2)) return null;
      const [a, b] = lineAt(slot, c.e1, x), [p, q] = lineAt(slot, c.e2, x);
      return lineDist([(p[0] + q[0]) / 2, (p[1] + q[1]) / 2], a, b);
    }
    case 'radius': case 'diameter': {
      const s = slot.get(c.e);
      if (!s || (s.e.type !== 'circle' && s.e.type !== 'arc')) return null;
      return x[s.base + 2] * (c.type === 'diameter' ? 2 : 1);
    }
    case 'angle': {
      if (!lineVars(slot, c.e1) || !lineVars(slot, c.e2)) return null;
      return rayAngle(lineAt(slot, c.e1, x), c.k1, lineAt(slot, c.e2, x), c.k2) / DEG;
    }
  }
  return null;
}

// constraint -> list of residual terms { vars, f(x) }
function residuals(slot, x0, c) {
  const out = [];
  const add = (vars, f) => { if (vars && vars.every((v) => v != null)) out.push({ vars, f }); };
  switch (c.type) {
    case 'horizontal': { const v = lineVars(slot, c.e); if (v) add([v[1], v[3]], (x) => x[v[3]] - x[v[1]]); break; }
    case 'vertical': { const v = lineVars(slot, c.e); if (v) add([v[0], v[2]], (x) => x[v[2]] - x[v[0]]); break; }
    case 'coincident': {
      const va = pointVars(slot, c.p1), vb = pointVars(slot, c.p2);
      if (!va || !vb) break;
      const vars = [...va, ...vb];
      add(vars, (x) => pointAt(slot, c.p1, x)[0] - pointAt(slot, c.p2, x)[0]);
      add(vars, (x) => pointAt(slot, c.p1, x)[1] - pointAt(slot, c.p2, x)[1]);
      break;
    }
    case 'fix': {
      const v = pointVars(slot, c.p);
      if (!v) break;
      add(v, (x) => pointAt(slot, c.p, x)[0] - c.at[0]);
      add(v, (x) => pointAt(slot, c.p, x)[1] - c.at[1]);
      break;
    }
    case 'distance': case 'ptline': case 'linedist': case 'radius': case 'diameter': case 'angle': {
      // the sign the geometry has now is kept, so a dimension never flips the sketch over
      const m0 = measureX(slot, x0, c);
      if (m0 == null) break;
      const sign = c.type === 'distance' && c.dir === 'aligned' ? 1 : c.type === 'angle' ? 1 : m0 < 0 ? -1 : 1;
      let vars;
      if (c.type === 'distance') vars = [...pointVars(slot, c.p1), ...pointVars(slot, c.p2)];
      else if (c.type === 'ptline') vars = [...pointVars(slot, c.p), ...lineVars(slot, c.e)];
      else if (c.type === 'linedist') vars = [...lineVars(slot, c.e1), ...lineVars(slot, c.e2)];
      else if (c.type === 'angle') vars = [...lineVars(slot, c.e1), ...lineVars(slot, c.e2)];
      else vars = [slot.get(c.e).base + 2];
      const target = +c.value;
      if (c.type === 'linedist') {
        // both ends of the second line at the distance: keeps the lines parallel
        const v1 = lineVars(slot, c.e1), v2 = lineVars(slot, c.e2);
        add([...v1, v2[0], v2[1]], (x) => { const [a, b] = lineAt(slot, c.e1, x); return lineDist([x[v2[0]], x[v2[1]]], a, b) * sign - target; });
        add([...v1, v2[2], v2[3]], (x) => { const [a, b] = lineAt(slot, c.e1, x); return lineDist([x[v2[2]], x[v2[3]]], a, b) * sign - target; });
      } else if (c.type === 'angle') {
        add(vars, (x) => (measureX(slot, x, c) - target) * DEG * 50); // scaled so a degree weighs like a length
      } else add(vars, (x) => measureX(slot, x, c) * sign - target);
      break;
    }
  }
  return out;
}

// points that coincide now, grouped; and which of the groups sit on the origin
function clusters(entities, slot, x, tol) {
  const refs = [];
  for (const e of entities) for (const r of pointRefs(e)) if (pointVars(slot, r)) refs.push({ r, p: pointAt(slot, r, x) });
  const groups = [];
  for (const it of refs) {
    const g = groups.find((gr) => Math.hypot(gr.p[0] - it.p[0], gr.p[1] - it.p[1]) <= tol);
    if (g) g.refs.push(it.r); else groups.push({ p: it.p, refs: [it.r] });
  }
  return groups;
}

function scaleOf(x) { let s = 1; for (const v of x) if (Math.abs(v) > s && isFinite(v)) s = Math.abs(v); return s; }

// Solve the sketch. Options:
//   pin: [{ ref, at }]  point(s) dragged by the user: placed there and held still
// Returns { ok, entities, error }. On failure the input entities are returned unchanged.
export function solve(entities, constraints = [], opts = {}) {
  const { x: x0, slot } = pack(entities);
  if (!x0.length) return { ok: true, entities };
  const scale = scaleOf(x0);
  const tol = 1e-6 * scale;
  const groups = clusters(entities, slot, x0, tol);
  const pinned = new Set();
  const x = x0.slice();
  const all = [];
  // pins: move the dragged point (and what is coincident with it) and hold it there
  for (const pin of opts.pin || []) {
    const g = groups.find((gr) => gr.refs.some((r) => sameRef(r, pin.ref)));
    for (const r of g ? g.refs : [pin.ref]) {
      all.push({ type: 'fix', p: r, at: pin.at });
      if (r.e && (slot.get(r.e).e.type !== 'arc' || r.k === 'c')) for (const v of pointVars(slot, r).slice(0, 2)) pinned.add(v);
    }
  }
  const pinnedGroup = (g) => (opts.pin || []).some((pin) => g.refs.some((r) => sameRef(r, pin.ref)));
  for (const g of groups) {
    for (let i = 1; i < g.refs.length; i++) all.push({ type: 'coincident', p1: g.refs[0], p2: g.refs[i] });
    if (Math.hypot(g.p[0], g.p[1]) <= tol && !pinnedGroup(g)) all.push({ type: 'fix', p: g.refs[0], at: [0, 0] });
  }
  all.push(...constraints);
  // place pinned points first so the solver starts close
  for (const pin of opts.pin || []) {
    const g = groups.find((gr) => gr.refs.some((r) => sameRef(r, pin.ref)));
    for (const r of g ? g.refs : [pin.ref]) {
      const s = slot.get(r.e);
      if (!s || (s.e.type === 'arc' && r.k !== 'c')) continue;
      const v = pointVars(slot, r);
      x[v[0]] = pin.at[0]; x[v[1]] = pin.at[1];
    }
  }
  const terms = [];
  for (const c of all) terms.push(...residuals(slot, x0, c));
  if (!terms.length) return { ok: true, entities: unpack(entities, slot, x) };

  const n = x.length, m = terms.length;
  const F = (xv) => terms.map((t) => t.f(xv));
  const norm = (v) => Math.sqrt(v.reduce((s, a) => s + a * a, 0));
  let f = F(x), fn = norm(f);
  const goal = 1e-12 * scale;
  for (let it = 0; it < 80 && fn > goal; it++) {
    // Jacobian rows, perturbing only the variables each term uses
    const J = terms.map((t, i) => {
      const row = new Map();
      for (const v of t.vars) {
        if (pinned.has(v) || row.has(v)) continue;
        const h = 1e-7 * Math.max(1, Math.abs(x[v]));
        const keep = x[v]; x[v] = keep + h; const fp = t.f(x); x[v] = keep - h; const fm = t.f(x); x[v] = keep;
        const d = (fp - fm) / (2 * h);
        if (d !== 0) row.set(v, d);
      }
      return row;
    });
    // minimum-norm step: dx = -J^T (J J^T + mu I)^-1 f
    const A = Array.from({ length: m }, () => new Float64Array(m));
    for (let i = 0; i < m; i++) for (let j = i; j < m; j++) {
      let s = 0; const ri = J[i], rj = J[j];
      const [small, big] = ri.size < rj.size ? [ri, rj] : [rj, ri];
      for (const [v, a] of small) { const b = big.get(v); if (b !== undefined) s += a * b; }
      A[i][j] = s; A[j][i] = s;
    }
    const mu = 1e-14 * (1 + Math.max(...A.map((r, i) => r[i])));
    for (let i = 0; i < m; i++) A[i][i] += mu;
    const y = solveLinear(A, f.slice());
    if (!y) break;
    const dx = new Float64Array(n);
    for (let i = 0; i < m; i++) for (const [v, a] of J[i]) dx[v] -= a * y[i];
    // backtracking: never accept a step that makes things worse
    let step = 1, accepted = false;
    for (let k = 0; k < 12; k++) {
      const xt = x.map((v, i) => v + dx[i] * step);
      const ft = F(xt), ftn = norm(ft);
      if (ftn < fn || ftn <= goal) { for (let i = 0; i < n; i++) x[i] = xt[i]; f = ft; fn = ftn; accepted = true; break; }
      step /= 2;
    }
    if (!accepted) break;
  }
  if (!(fn <= 1e-7 * scale)) return { ok: false, entities, error: 'The dimensions and constraints conflict.' };
  // snap coincident points exactly together so profiles stay closed
  const out = unpack(entities, slot, x);
  return { ok: true, entities: tidy(out, groups.filter((g) => !pinnedGroup(g)).map((g) => ({ refs: g.refs, origin: Math.hypot(g.p[0], g.p[1]) <= tol })).concat((opts.pin || []).map((pin) => ({ refs: (groups.find((gr) => gr.refs.some((r) => sameRef(r, pin.ref))) || { refs: [pin.ref] }).refs, at: pin.at })))) };
}

function tidy(entities, groups) {
  const byId = new Map(entities.map((e) => [e.id, e]));
  for (const { refs, origin, at } of groups) {
    if (refs.length < 2 && !origin && !at) continue;
    // arcs define their ends through angles: snap the lines to the arc end, otherwise average
    const arcRef = refs.find((r) => byId.get(r.e) && byId.get(r.e).type === 'arc' && r.k !== 'c');
    const pts = refs.map((r) => refPoint(entities, r)).filter(Boolean);
    const p = origin ? [0, 0] : at ? at.slice() : arcRef ? refPoint(entities, arcRef) : [pts.reduce((s, q) => s + q[0], 0) / pts.length, pts.reduce((s, q) => s + q[1], 0) / pts.length];
    for (const r of refs) {
      const e = byId.get(r.e);
      if (!e) continue;
      if (e.type === 'line') e[r.k === 'b' ? 'b' : 'a'] = p.slice();
      else if (e.type === 'point') e.p = p.slice();
      else if (e.type === 'circle' || (e.type === 'arc' && r.k === 'c')) e.c = p.slice();
    }
  }
  return entities;
}

// Gaussian elimination with partial pivoting; returns null when singular
function solveLinear(A, b) {
  const n = b.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-300) return null;
    if (p !== c) { [A[p], A[c]] = [A[c], A[p]]; [b[p], b[c]] = [b[c], b[p]]; }
    for (let r = c + 1; r < n; r++) {
      const k = A[r][c] / A[c][c];
      if (!k) continue;
      for (let j = c; j < n; j++) A[r][j] -= k * A[c][j];
      b[r] -= k * b[c];
    }
  }
  for (let c = n - 1; c >= 0; c--) {
    let s = b[c];
    for (let j = c + 1; j < n; j++) s -= A[c][j] * b[j];
    b[c] = s / A[c][c];
  }
  return b;
}

// Which entities are fully defined (no free motion left), for black / blue display.
export function definedEntities(entities, constraints = []) {
  const { x, slot } = pack(entities);
  const n = x.length;
  if (!n) return new Set();
  const scale = scaleOf(x), tol = 1e-6 * scale;
  const all = [];
  for (const g of clusters(entities, slot, x, tol)) {
    for (let i = 1; i < g.refs.length; i++) all.push({ type: 'coincident', p1: g.refs[0], p2: g.refs[i] });
    if (Math.hypot(g.p[0], g.p[1]) <= tol) all.push({ type: 'fix', p: g.refs[0], at: [0, 0] });
  }
  all.push(...constraints);
  const rows = [];
  for (const c of all) for (const t of residuals(slot, x, c)) {
    const row = new Float64Array(n);
    for (const v of new Set(t.vars)) {
      const h = 1e-7 * Math.max(1, Math.abs(x[v]));
      const keep = x[v]; x[v] = keep + h; const fp = t.f(x); x[v] = keep - h; const fm = t.f(x); x[v] = keep;
      row[v] = (fp - fm) / (2 * h);
    }
    rows.push(row);
  }
  // reduced row echelon form; free columns span the remaining motion
  const pivots = [];
  let r = 0;
  for (let c = 0; c < n && r < rows.length; c++) {
    let p = r, best = 0;
    for (let i = r; i < rows.length; i++) if (Math.abs(rows[i][c]) > best) { best = Math.abs(rows[i][c]); p = i; }
    if (best < 1e-8) continue;
    [rows[p], rows[r]] = [rows[r], rows[p]];
    const piv = rows[r][c];
    for (let j = 0; j < n; j++) rows[r][j] /= piv;
    for (let i = 0; i < rows.length; i++) if (i !== r && rows[i][c]) { const k = rows[i][c]; for (let j = 0; j < n; j++) rows[i][j] -= k * rows[r][j]; }
    pivots.push(c); r++;
  }
  const pivotRow = new Map(pivots.map((c, i) => [c, i]));
  const free = [];
  for (let c = 0; c < n; c++) if (!pivotRow.has(c)) free.push(c);
  const movable = new Uint8Array(n);
  for (const f of free) {
    movable[f] = 1;
    for (const [c, i] of pivotRow) if (Math.abs(rows[i][f]) > 1e-8) movable[c] = 1;
  }
  const out = new Set();
  for (const e of entities) {
    const s = slot.get(e.id), k = LAYOUT[e.type] ? LAYOUT[e.type].length : 0;
    let fixed = true;
    for (let i = 0; i < k; i++) if (movable[s.base + i]) fixed = false;
    if (fixed) out.add(e.id);
  }
  return out;
}

// constraints that still refer to existing entities
export function liveConstraints(entities, constraints = []) {
  const ids = new Set(entities.map((e) => e.id));
  const okRef = (r) => !r || r.o || ids.has(r.e);
  return constraints.filter((c) => ['e', 'e1', 'e2'].every((k) => !c[k] || ids.has(c[k])) && okRef(c.p) && okRef(c.p1) && okRef(c.p2));
}
