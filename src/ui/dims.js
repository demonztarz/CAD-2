// Dimension annotations drawn in 3D on the sketch plane, plus the floating value labels
// (shared with the feature manipulators) that can be edited in place.
import * as THREE from 'three';
import { toWorld } from '../kernel/sketch2d.js';
import { refPoint, measure } from '../kernel/constraints.js';

const sub = (a, b) => [a[0] - b[0], a[1] - b[1]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1]];
const mul = (a, k) => [a[0] * k, a[1] * k];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1];
const unit = (a) => { const l = Math.hypot(a[0], a[1]); return l > 1e-12 ? [a[0] / l, a[1] / l] : [1, 0]; };
const perp = (a) => [-a[1], a[0]];

export const fmtNum = (v, d = 3) => (Math.round(v * 10 ** d) / 10 ** d).toLocaleString(undefined, { maximumFractionDigits: d });
export function dimText(c, value = c.value) {
  if (c.type === 'angle') return `${fmtNum(value, 2)}°`;
  if (c.type === 'diameter') return `Ø${fmtNum(value)}`;
  if (c.type === 'radius') return `R${fmtNum(value)}`;
  return fmtNum(value);
}

function foot(p, a, b) { const d = unit(sub(b, a)); return add(a, mul(d, dot(sub(p, a), d))); }
// extension of a segment a-b out to point f (if f lies beyond it)
function extendTo(f, a, b, out) {
  const d = sub(b, a), L = dot(d, d) || 1, t = dot(sub(f, a), d) / L;
  if (t < 0) out.push([a, f]); else if (t > 1) out.push([b, f]);
}

// 2D layout of a dimension: lines, arrow heads (tip + direction) and the label position
export function dimLayout(entities, c) {
  const lines = [], arrows = [];
  const line = (id) => { const e = entities.find((x) => x.id === id); return e && e.type === 'line' ? e : null; };
  let label = c.pos ? c.pos.slice() : null;
  switch (c.type) {
    case 'distance': {
      const p = refPoint(entities, c.p1), q = refPoint(entities, c.p2);
      if (!p || !q) return null;
      label = label || add(mul(add(p, q), 0.5), [0, 5]);
      let A, B;
      if (c.dir === 'h' || c.dir === 'v') {
        const k = c.dir === 'h' ? 1 : 0; // the coordinate the dimension line sits at
        A = p.slice(); B = q.slice(); A[k] = label[k]; B[k] = label[k];
      } else {
        const u = unit(sub(q, p)), n = perp(u), d = dot(sub(label, p), n);
        A = add(p, mul(n, d)); B = add(q, mul(n, d));
      }
      lines.push([p, A], [q, B]);
      const u = unit(sub(B, A)), s = dot(sub(label, A), u), L = Math.hypot(B[0] - A[0], B[1] - A[1]);
      lines.push([A, B]);
      if (s < 0) lines.push([A, add(A, mul(u, s))]); else if (s > L) lines.push([B, add(A, mul(u, s))]);
      label = add(A, mul(u, s)); // the label sits on the dimension line
      arrows.push({ tip: A, dir: mul(u, -1) }, { tip: B, dir: u });
      break;
    }
    case 'ptline': case 'linedist': {
      const e = line(c.type === 'ptline' ? c.e : c.e1);
      if (!e) return null;
      let p;
      if (c.type === 'ptline') p = refPoint(entities, c.p);
      else { const e2 = line(c.e2); if (!e2) return null; p = foot(label || e2.a, e2.a, e2.b); extendTo(p, e2.a, e2.b, lines); }
      if (!p) return null;
      const f = foot(p, e.a, e.b);
      extendTo(f, e.a, e.b, lines);
      label = label || add(mul(add(p, f), 0.5), [3, 3]);
      const u = unit(sub(p, f)), n = perp(u), d = dot(sub(label, f), n);
      const A = add(f, mul(n, d)), B = add(p, mul(n, d));
      if (Math.abs(d) > 1e-9) lines.push([f, A], [p, B]);
      lines.push([A, B]);
      const s = dot(sub(label, A), u), L = Math.hypot(B[0] - A[0], B[1] - A[1]);
      if (s < 0) lines.push([A, add(A, mul(u, s))]); else if (s > L) lines.push([B, add(A, mul(u, s))]);
      label = add(A, mul(u, s));
      arrows.push({ tip: A, dir: mul(u, -1) }, { tip: B, dir: u });
      break;
    }
    case 'radius': case 'diameter': {
      const e = entities.find((x) => x.id === c.e);
      if (!e || (e.type !== 'circle' && e.type !== 'arc')) return null;
      label = label || add(e.c, [e.r * 0.7, e.r * 0.7]);
      const u = unit(sub(label, e.c)), tip = add(e.c, mul(u, e.r));
      const reach = Math.max(e.r, Math.hypot(label[0] - e.c[0], label[1] - e.c[1]));
      if (c.type === 'radius') { lines.push([e.c, add(e.c, mul(u, reach))]); arrows.push({ tip, dir: u }); }
      else { const tip2 = add(e.c, mul(u, -e.r)); lines.push([tip2, add(e.c, mul(u, reach))]); arrows.push({ tip, dir: u }, { tip: tip2, dir: mul(u, -1) }); }
      break;
    }
    case 'angle': {
      const e1 = line(c.e1), e2 = line(c.e2);
      if (!e1 || !e2) return null;
      const d1 = c.k1 === 'a' ? sub(e1.a, e1.b) : sub(e1.b, e1.a), d2 = c.k2 === 'a' ? sub(e2.a, e2.b) : sub(e2.b, e2.a);
      const den = d1[0] * d2[1] - d1[1] * d2[0];
      if (Math.abs(den) < 1e-12) return null;
      const s0 = c.k1 === 'a' ? e1.b : e1.a, s1 = c.k2 === 'a' ? e2.b : e2.a;
      const t = ((s1[0] - s0[0]) * d2[1] - (s1[1] - s0[1]) * d2[0]) / den;
      const X = add(s0, mul(d1, t));
      const rho = label ? Math.hypot(label[0] - X[0], label[1] - X[1]) : Math.min(Math.hypot(...d1), Math.hypot(...d2)) * 0.6;
      let a1 = Math.atan2(d1[1], d1[0]), a2 = Math.atan2(d2[1], d2[0]);
      let sw = a2 - a1; while (sw > Math.PI) sw -= 2 * Math.PI; while (sw < -Math.PI) sw += 2 * Math.PI;
      const N = 32, pts = [];
      for (let i = 0; i <= N; i++) { const a = a1 + sw * i / N; pts.push(add(X, [rho * Math.cos(a), rho * Math.sin(a)])); }
      for (let i = 0; i < N; i++) lines.push([pts[i], pts[i + 1]]);
      // rays out to the arc when it is beyond the lines
      for (const [e, dd, k] of [[e1, d1, c.k1], [e2, d2, c.k2]]) { const end = k === 'a' ? e.a : e.b; if (Math.hypot(end[0] - X[0], end[1] - X[1]) < rho) lines.push([end, add(X, mul(unit(dd), rho))]); }
      const sg = Math.sign(sw) || 1;
      arrows.push({ tip: pts[0], dir: mul(perp(unit(d1)), -sg) }, { tip: pts[N], dir: mul(perp(unit(d2)), sg) });
      label = label || pts[N / 2];
      break;
    }
    default: return null;
  }
  return { lines, arrows, label };
}

// three.js object for a set of dimensions; px = world size of one screen pixel
export function dimsObject(entities, constraints, plane, px, state = {}) {
  const g = new THREE.Group();
  for (const c of constraints) {
    const lay = dimLayout(entities, c);
    if (!lay) continue;
    const sel = state.selected && state.selected.has(c.id), hov = state.hover === c.id;
    const color = sel ? 0xff7a00 : hov ? 0x5aa0ff : c.conflict ? 0xd23b3b : 0x4b5561;
    const pos = [];
    for (const [a, b] of lay.lines) pos.push(...toWorld(plane, a), ...toWorld(plane, b));
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const ln = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, depthTest: false }));
    ln.renderOrder = 25; g.add(ln);
    const tri = [], L = px * 11, W = px * 3.2;
    for (const { tip, dir } of lay.arrows) {
      const u = unit(dir), n = perp(u), base = sub(tip, mul(u, L));
      tri.push(...toWorld(plane, tip), ...toWorld(plane, add(base, mul(n, W))), ...toWorld(plane, sub(base, mul(n, W))));
    }
    if (tri.length) {
      const tg = new THREE.BufferGeometry(); tg.setAttribute('position', new THREE.Float32BufferAttribute(tri, 3));
      const m = new THREE.Mesh(tg, new THREE.MeshBasicMaterial({ color, depthTest: false, side: THREE.DoubleSide }));
      m.renderOrder = 25; g.add(m);
    }
  }
  return g;
}

// --------------------------------------------------------------------------- labels
// Numbers may be simple arithmetic: 20*2, 100/3+5, (40-2)/2
export function evalExpr(s) {
  const t = String(s).trim().replace(/\s*(mm|deg|°)\s*$/i, '');
  if (!/^[\d\s+\-*/().eE]+$/.test(t)) return null;
  const tok = t.match(/\d*\.?\d+(?:e[+-]?\d+)?|[+\-*/()]/gi) || [];
  let i = 0;
  const atom = () => {
    const k = tok[i++];
    if (k === '-') return -atom();
    if (k === '+') return atom();
    if (k === '(') { const v = sum(); if (tok[i++] !== ')') throw 0; return v; }
    const v = parseFloat(k); if (!Number.isFinite(v)) throw 0; return v;
  };
  const prod = () => { let v = atom(); while (tok[i] === '*' || tok[i] === '/') v = tok[i++] === '*' ? v * atom() : v / atom(); return v; };
  const sum = () => { let v = prod(); while (tok[i] === '+' || tok[i] === '-') v = tok[i++] === '+' ? v + prod() : v - prod(); return v; };
  try { const v = sum(); return i === tok.length && Number.isFinite(v) ? v : null; } catch (_) { return null; }
}

// HTML labels pinned to 3D points. items: [{ id, world:[x,y,z], text, cls, title, edit: { value, onCommit(v) }, onClick(ev) }]
export class LabelLayer {
  constructor(viewer, host) {
    this.viewer = viewer;
    this.el = document.createElement('div');
    this.el.className = 'labellayer';
    host.appendChild(this.el);
    this.items = new Map(); // id -> { item, div }
    viewer.on('frame', () => this.place());
  }
  set(list) {
    const keep = new Set();
    for (const it of list) {
      keep.add(it.id);
      let rec = this.items.get(it.id);
      if (!rec) {
        const div = document.createElement('div');
        rec = { div, item: it };
        div.addEventListener('pointerdown', (e) => e.stopPropagation());
        div.addEventListener('click', (e) => { e.stopPropagation(); const cur = rec.item; if (cur.onClick) cur.onClick(e); });
        div.addEventListener('dblclick', (e) => { e.stopPropagation(); e.preventDefault(); if (rec.item.edit) this.edit(rec.item.id); });
        div.addEventListener('wheel', (e) => { this.viewer.renderer.domElement.dispatchEvent(new WheelEvent('wheel', e)); e.preventDefault(); }, { passive: false });
        this.el.appendChild(div);
        this.items.set(it.id, rec);
      }
      rec.item = it;
      if (rec.editing) continue;
      rec.div.className = 'dimlabel ' + (it.cls || '');
      rec.div.textContent = it.text;
      rec.div.title = it.title || (it.edit ? 'Double-click to change' : '');
    }
    for (const [id, rec] of this.items) if (!keep.has(id)) { rec.div.remove(); this.items.delete(id); }
    this.place();
  }
  clear() { this.set([]); }
  place() {
    const v = this.viewer;
    for (const { item, div } of this.items.values()) {
      const [x, y] = v.worldToScreen(new THREE.Vector3(...item.world));
      div.style.transform = `translate(${Math.round(x + (item.dx || 0))}px, ${Math.round(y + (item.dy || 0))}px) translate(-50%, -50%)`;
    }
  }
  // open the in-place editor on a label
  edit(id) {
    const rec = this.items.get(id);
    if (!rec || !rec.item.edit || rec.editing) return false;
    rec.editing = true;
    const { div } = rec;
    const inp = document.createElement('input');
    inp.className = 'diminput';
    inp.spellcheck = false;
    inp.value = fmtNum(rec.item.edit.value, 6).replace(/,/g, '');
    div.textContent = ''; div.classList.add('editing'); div.appendChild(inp);
    const done = (commit) => {
      if (!rec.editing) return;
      rec.editing = false;
      const v = evalExpr(inp.value);
      inp.remove(); div.classList.remove('editing');
      div.textContent = rec.item.text;
      if (commit && v != null) rec.item.edit.onCommit(v);
      else if (rec.item.edit.onCancel) rec.item.edit.onCancel();
    };
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); done(true); }
      if (e.key === 'Escape') { e.preventDefault(); done(false); }
    });
    inp.addEventListener('blur', () => done(true));
    inp.focus(); inp.select();
    setTimeout(() => { if (rec.editing && document.activeElement !== inp) { inp.focus(); inp.select(); } }, 0);
    return true;
  }
  get editing() { for (const r of this.items.values()) if (r.editing) return true; return false; }
}

export { measure };
