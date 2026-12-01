// Sketch mode: drawing tools, snapping and inference on a sketch plane.
import * as THREE from 'three';
import { toWorld, toPlane, sample, arcFrom3, arcEnds, arcMid, dist, sweep, polar } from '../kernel/sketch2d.js';
import { sketchObject, updateDashes } from './scenery.js';
import { solve, measure, definedEntities, liveConstraints, pointRefs, refPoint, sameRef, DIMENSION_TYPES } from '../kernel/constraints.js';
import { dimsObject, dimLayout, dimText, LabelLayer, fmtNum } from './dims.js';

let uid = 0;
export const newId = (p = 'e') => `${p}${Date.now().toString(36)}${(uid++).toString(36)}`;

export class Sketcher {
  constructor(viewer, ui) {
    this.viewer = viewer; this.ui = ui;
    this.active = false;
    this.group = new THREE.Group();
    viewer.scene.add(this.group);
    this.labels = new LabelLayer(viewer, ui.host);
    // arrow heads are sized in pixels: refresh them when the zoom changes a lot
    viewer.on('beforeframe', () => {
      if (!this.active) return;
      const px = viewer.pixelSize();
      if (this.drawnPx && Math.abs(px - this.drawnPx) / px > 0.12) this.redraw();
    });
  }

  start(feature, plane) {
    this.active = true;
    this.feature = feature;
    this.entities = JSON.parse(JSON.stringify(feature.entities || []));
    this.constraints = JSON.parse(JSON.stringify(feature.constraints || []));
    this.plane = plane;
    this.tool = 'line';
    this.construction = false;
    this.selected = new Set();
    this.selectedDims = new Set();
    this.hover = null; this.hoverDim = null;
    this.reset();
    this.history = [this.snapshot()];
    this.analyse();
    this.redraw();
  }
  stop() {
    this.active = false;
    clearGroup(this.group);
    this.labels.clear();
    this.viewer.render();
  }
  reset() { this.pts = []; this.cursor = null; this.snap = null; this.typed = ''; this.chainStart = null; this.moving = null; this.dim = null; this.hoverPoint = null; }
  setTool(t) { this.tool = t; this.reset(); this.ui.sketchStatus(); this.redraw(); }
  snapshot() { return JSON.stringify({ entities: this.entities, constraints: this.constraints }); }
  restore(snap) { const d = JSON.parse(snap); this.entities = d.entities; this.constraints = d.constraints || []; }
  record() {
    this.constraints = liveConstraints(this.entities, this.constraints);
    this.history.push(this.snapshot()); if (this.history.length > 100) this.history.shift();
    this.analyse();
    this.ui.sketchChanged();
  }
  undo() {
    if (this.history.length < 2) return;
    this.history.pop();
    this.restore(this.history[this.history.length - 1]);
    this.selected.clear(); this.selectedDims.clear(); this.reset(); this.analyse(); this.redraw(); this.ui.sketchChanged();
  }
  drivingConstraints() { return this.constraints.filter((c) => !c.driven); }
  // which geometry is fully defined (drawn black) and the reference dimensions' values
  analyse() {
    try { this.defined = definedEntities(this.entities, this.drivingConstraints()); } catch (_) { this.defined = new Set(); }
    for (const c of this.constraints) if (c.driven) { const v = measure(this.entities, c); if (v != null) c.value = v; }
  }
  // re-solve after a direct edit; returns false (and leaves things alone) when it cannot be satisfied
  resolveAll() {
    const r = solve(this.entities, this.drivingConstraints());
    if (r.ok) this.entities = r.entities;
    return r.ok;
  }

  // ------------------------------------------------------------ geometry helpers
  toSketch(sx, sy) {
    const ray = this.viewer.screenToRay(sx, sy).ray;
    const n = new THREE.Vector3(...this.plane.normal), o = new THREE.Vector3(...this.plane.origin);
    const denom = ray.direction.dot(n);
    if (Math.abs(denom) < 1e-9) return null;
    const t = o.clone().sub(ray.origin).dot(n) / denom;
    const w = ray.origin.clone().addScaledVector(ray.direction, t);
    return toPlane(this.plane, [w.x, w.y, w.z]);
  }
  tol() { return this.viewer.pixelSize() * 9; }
  snapPoints() {
    const out = [{ p: [0, 0], kind: 'origin', ref: { o: 1 } }];
    for (const e of this.entities) {
      if (e.type === 'line') out.push({ p: e.a, kind: 'end', ref: { e: e.id, k: 'a' } }, { p: e.b, kind: 'end', ref: { e: e.id, k: 'b' } }, { p: [(e.a[0] + e.b[0]) / 2, (e.a[1] + e.b[1]) / 2], kind: 'mid' });
      else if (e.type === 'arc') { const [s, t] = arcEnds(e); out.push({ p: s, kind: 'end', ref: { e: e.id, k: 's' } }, { p: t, kind: 'end', ref: { e: e.id, k: 't' } }, { p: e.c, kind: 'center', ref: { e: e.id, k: 'c' } }, { p: arcMid(e), kind: 'mid' }); }
      else if (e.type === 'circle') { out.push({ p: e.c, kind: 'center', ref: { e: e.id, k: 'c' } }); for (let q = 0; q < 4; q++) out.push({ p: polar(e.c, q * Math.PI / 2, e.r), kind: 'quadrant' }); }
      else if (e.type === 'point') out.push({ p: e.p, kind: 'point', ref: { e: e.id, k: 'p' } });
    }
    return out;
  }
  // snapped cursor point with inference hints
  resolve(raw) {
    const tol = this.tol();
    let best = null, bd = tol;
    for (const s of this.snapPoints()) { const d = dist(s.p, raw); if (d < bd) { bd = d; best = s; } }
    if (best) return { p: best.p.slice(), hint: best.kind };
    let p = raw.slice(), hint = null;
    const base = this.pts[this.pts.length - 1];
    if (base && (this.tool === 'line')) {
      const dx = p[0] - base[0], dy = p[1] - base[1];
      if (Math.abs(dy) < tol * 0.8 && Math.abs(dx) > tol) { p[1] = base[1]; hint = 'horizontal'; }
      else if (Math.abs(dx) < tol * 0.8 && Math.abs(dy) > tol) { p[0] = base[0]; hint = 'vertical'; }
    }
    // align with existing points horizontally / vertically
    if (!hint) {
      for (const s of this.snapPoints()) {
        if (Math.abs(s.p[0] - p[0]) < tol * 0.6) { p[0] = s.p[0]; hint = 'aligned'; break; }
      }
      for (const s of this.snapPoints()) {
        if (Math.abs(s.p[1] - p[1]) < tol * 0.6) { p[1] = s.p[1]; hint = hint ? 'aligned' : 'aligned'; break; }
      }
    }
    return { p, hint };
  }
  pickEntity(raw) {
    const tol = this.tol();
    let best = null, bd = tol;
    for (const e of this.entities) {
      let d;
      if (e.type === 'point') d = dist(e.p, raw);
      else { const pts = sample(e, 64); d = Infinity; for (let i = 0; i + 1 < pts.length; i++) d = Math.min(d, segDist(raw, pts[i], pts[i + 1])); }
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }

  // a point (end, centre, origin) or an entity under the cursor, for dimensioning
  pickTarget(raw) {
    const tol = this.tol();
    let best = null, bd = tol;
    for (const s of this.snapPoints()) { if (!s.ref) continue; const d = dist(s.p, raw); if (d < bd) { bd = d; best = { kind: 'point', ref: s.ref, p: s.p }; } }
    if (best) return best;
    const e = this.pickEntity(raw);
    return e ? { kind: 'entity', e } : null;
  }

  // ------------------------------------------------------------ events
  move(sx, sy) {
    const raw = this.toSketch(sx, sy);
    if (!raw) return;
    this.raw = raw;
    if (this.tool === 'dimension') { this.dimMove(raw); return; }
    if (this.tool === 'select' && !this.moving) {
      const e = this.pickEntity(raw);
      const id = e ? e.id : null;
      if (id !== this.hover) { this.hover = id; this.redraw(); }
      return;
    }
    const r = this.resolve(raw);
    this.cursor = r.p; this.snap = r.hint;
    if (this.moving) this.applyMove(r.p);
    this.redraw();
    this.ui.sketchStatus();
  }
  click(sx, sy, ev) {
    const raw = this.toSketch(sx, sy);
    if (!raw) return;
    if (this.tool === 'dimension') { this.dimClick(raw); return; }
    if (this.tool === 'select') {
      if (this.moving) { this.moving = null; this.record(); this.redraw(); return; }
      // clicking an end point picks it up to move
      const grab = this.grabPoint(raw);
      if (grab) { this.moving = grab; this.ui.toast('Click to place the point. Dimensions and constraints are kept.'); return; }
      const e = this.pickEntity(raw);
      if (!ev.shiftKey && !ev.ctrlKey) { this.selected.clear(); this.selectedDims.clear(); }
      if (e) { if (this.selected.has(e.id) && (ev.shiftKey || ev.ctrlKey)) this.selected.delete(e.id); else this.selected.add(e.id); }
      this.redraw(); this.ui.sketchSelection();
      return;
    }
    const p = this.resolve(raw).p;
    this.addPoint(p);
  }
  // point input from a click or typed coordinates; typed: { length } etc. adds a dimension
  addPoint(p, typed) {
    const C = this.construction || undefined;
    const pts = this.pts;
    switch (this.tool) {
      case 'line': {
        if (!pts.length) { pts.push(p); this.chainStart = p; break; }
        if (dist(pts[pts.length - 1], p) < 1e-9) break;
        const ln = { id: newId(), type: 'line', a: pts[pts.length - 1].slice(), b: p.slice(), construction: C };
        this.entities.push(ln);
        this.autoHV(ln);
        if (typed && typed.length) this.addDim({ type: 'distance', p1: { e: ln.id, k: 'a' }, p2: { e: ln.id, k: 'b' }, dir: 'aligned' }, this.offsetPos(ln.a, ln.b, 26));
        this.record();
        if (this.chainStart && dist(p, this.chainStart) < 1e-9) { this.reset(); break; } // closed the loop
        pts.push(p);
        break;
      }
      case 'rect': case 'crect':
        if (!pts.length) { pts.push(p); break; }
        this.addRect(pts[0], p, this.tool === 'crect', typed);
        this.reset();
        break;
      case 'circle':
        if (!pts.length) { pts.push(p); break; }
        if (dist(pts[0], p) > 1e-9) {
          const ci = { id: newId(), type: 'circle', c: pts[0].slice(), r: dist(pts[0], p), construction: C };
          this.entities.push(ci);
          if (typed) this.addDim({ type: 'diameter', e: ci.id }, [ci.c[0] + ci.r * 0.9, ci.c[1] + ci.r * 0.9]);
          this.record();
        }
        this.reset();
        break;
      case 'arc':
        if (pts.length < 2) { pts.push(p); break; }
        { const a = arcFrom3(pts[0], p, pts[1]); if (a) { this.entities.push({ id: newId(), type: 'arc', ...a, construction: C }); this.record(); } }
        this.reset();
        break;
      case 'point':
        this.entities.push({ id: newId(), type: 'point', p: p.slice() }); this.record();
        break;
    }
    this.redraw(); this.ui.sketchStatus();
  }
  // lines drawn exactly horizontal or vertical (inference snapped them) keep that as a constraint
  autoHV(ln) {
    const dx = ln.b[0] - ln.a[0], dy = ln.b[1] - ln.a[1], L = Math.hypot(dx, dy), eps = 1e-9 * Math.max(1, L);
    if (Math.abs(dy) <= eps && Math.abs(dx) > eps) this.constraints.push({ id: newId('k'), type: 'horizontal', e: ln.id });
    else if (Math.abs(dx) <= eps && Math.abs(dy) > eps) this.constraints.push({ id: newId('k'), type: 'vertical', e: ln.id });
  }
  // a label position beside segment a-b, `px` screen pixels away (to the left of a->b)
  offsetPos(a, b, px) {
    const d = [b[0] - a[0], b[1] - a[1]], L = Math.hypot(d[0], d[1]) || 1, k = px * this.viewer.pixelSize();
    return [(a[0] + b[0]) / 2 - d[1] / L * k, (a[1] + b[1]) / 2 + d[0] / L * k];
  }
  addRect(a, b, centered, typed) {
    let x0, y0, x1, y1;
    if (centered) { const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]); x0 = a[0] - dx; x1 = a[0] + dx; y0 = a[1] - dy; y1 = a[1] + dy; }
    else { x0 = Math.min(a[0], b[0]); x1 = Math.max(a[0], b[0]); y0 = Math.min(a[1], b[1]); y1 = Math.max(a[1], b[1]); }
    if (x1 - x0 < 1e-9 || y1 - y0 < 1e-9) return;
    const C = this.construction || undefined;
    const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    const ids = [];
    for (let i = 0; i < 4; i++) { const id = newId(); ids.push(id); this.entities.push({ id, type: 'line', a: c[i], b: c[(i + 1) % 4], construction: C }); }
    for (let i = 0; i < 4; i++) this.constraints.push({ id: newId('k'), type: i % 2 ? 'vertical' : 'horizontal', e: ids[i] });
    if (typed) {
      const k = 26 * this.viewer.pixelSize();
      this.addDim({ type: 'distance', p1: { e: ids[0], k: 'a' }, p2: { e: ids[0], k: 'b' }, dir: 'h' }, [(x0 + x1) / 2, y0 - k]);
      this.addDim({ type: 'distance', p1: { e: ids[1], k: 'a' }, p2: { e: ids[1], k: 'b' }, dir: 'v' }, [x1 + k, (y0 + y1) / 2]);
    }
    this.record();
  }
  // typed value: length/size/radius or absolute "x,y" for the first point
  submitTyped(text) {
    const t = text.trim();
    if (!t) return false;
    const xy = t.match(/^(-?\d*\.?\d+)\s*[, ]\s*(-?\d*\.?\d+)$/);
    const pts = this.pts, cur = this.cursor || this.raw || [1, 0];
    const num = parseFloat(t);
    if (xy && (!pts.length || this.tool === 'rect' || this.tool === 'crect')) {
      const a = +xy[1], b = +xy[2];
      if (!pts.length) { this.addPoint([a, b]); return true; }
      // rectangle: width,height in the direction of the cursor
      const o = pts[0], sx = cur[0] >= o[0] ? 1 : -1, sy = cur[1] >= o[1] ? 1 : -1;
      this.addPoint(this.tool === 'crect' ? [o[0] + a / 2 * sx, o[1] + b / 2 * sy] : [o[0] + a * sx, o[1] + b * sy], { size: true });
      return true;
    }
    if (!isFinite(num) || !pts.length) return false;
    const o = pts[pts.length - 1];
    if (this.tool === 'line') {
      let dx = cur[0] - o[0], dy = cur[1] - o[1]; const L = Math.hypot(dx, dy) || 1;
      if (Math.hypot(dx, dy) < 1e-12) { dx = 1; dy = 0; }
      this.addPoint([o[0] + dx / L * num, o[1] + dy / L * num], { length: true });
      return true;
    }
    if (this.tool === 'circle') { this.addPoint([pts[0][0] + Math.abs(num), pts[0][1]], { radius: true }); return true; }
    if (this.tool === 'rect' || this.tool === 'crect') { const sx = cur[0] >= o[0] ? 1 : -1, sy = cur[1] >= o[1] ? 1 : -1; this.addPoint([o[0] + (this.tool === 'crect' ? num / 2 : num) * sx, o[1] + (this.tool === 'crect' ? num / 2 : num) * sy], { size: true }); return true; }
    return false;
  }

  // ------------------------------------------------------------ dimensions
  // Add a dimension at the geometry's current size. One that would over-define the sketch
  // becomes a reference (driven) dimension, shown in brackets, as in other parametric modellers.
  addDim(c, pos) {
    c.id = c.id || newId('d');
    c.pos = pos;
    const v = measure(this.entities, c);
    if (v == null) return null;
    c.value = v;
    const test = { ...c, value: v * 1.01 + (c.type === 'angle' ? 0.5 : 0.01 * Math.max(1, v)) };
    if (!solve(this.entities, [...this.drivingConstraints(), test]).ok) c.driven = true;
    this.constraints.push(c);
    return c;
  }
  // change a dimension's value and re-solve the sketch
  setDimValue(id, v) {
    const c = this.constraints.find((x) => x.id === id);
    if (!c || c.driven) return false;
    if (c.type === 'angle' ? !(v > 0 && v < 180) : c.type === 'distance' && c.dir !== 'aligned' ? !(v >= 0) : !(v > 0)) { this.ui.toast(c.type === 'angle' ? 'An angle must be between 0 and 180 degrees.' : 'Enter a size greater than zero.'); return false; }
    const old = c.value;
    c.value = v;
    const r = solve(this.entities, this.drivingConstraints());
    if (!r.ok) { c.value = old; this.ui.toast(`${dimText(c, v)} cannot be reached with the other dimensions and constraints.`); this.redraw(); return false; }
    this.entities = r.entities;
    this.record(); this.redraw();
    return true;
  }
  // build the dimension that fits what was picked: a, b are targets, pos the label position
  makeDim(a, b, pos) {
    const isLine = (t) => t && t.kind === 'entity' && t.e.type === 'line';
    const isRound = (t) => t && t.kind === 'entity' && (t.e.type === 'circle' || t.e.type === 'arc');
    const ptOf = (t) => (t.kind === 'point' ? t.ref : isRound(t) ? { e: t.e.id, k: 'c' } : t.e.type === 'point' ? { e: t.e.id, k: 'p' } : null);
    const dirFor = (p, q) => {
      const dx = Math.abs(q[0] - p[0]), dy = Math.abs(q[1] - p[1]), s = 1e-9 * Math.max(1, dx + dy);
      if (dy <= s) return 'h';
      if (dx <= s) return 'v';
      const inX = pos[0] >= Math.min(p[0], q[0]) && pos[0] <= Math.max(p[0], q[0]), inY = pos[1] >= Math.min(p[1], q[1]) && pos[1] <= Math.max(p[1], q[1]);
      if (!inX && inY) return 'v';
      if (inX && !inY) return 'h';
      return 'aligned';
    };
    if (!b) {
      if (isLine(a)) return { type: 'distance', p1: { e: a.e.id, k: 'a' }, p2: { e: a.e.id, k: 'b' }, dir: dirFor(a.e.a, a.e.b) };
      if (isRound(a)) return { type: a.e.type === 'circle' ? 'diameter' : 'radius', e: a.e.id };
      return null;
    }
    if (isLine(a) && isLine(b)) {
      const d1 = [a.e.b[0] - a.e.a[0], a.e.b[1] - a.e.a[1]], d2 = [b.e.b[0] - b.e.a[0], b.e.b[1] - b.e.a[1]];
      const cr = (d1[0] * d2[1] - d1[1] * d2[0]) / ((Math.hypot(...d1) * Math.hypot(...d2)) || 1);
      if (Math.abs(cr) < 1e-6) return { type: 'linedist', e1: a.e.id, e2: b.e.id };
      // measure between the halves of each line that point away from where they meet
      const far = (e, other) => {
        const X = lineX(e, other);
        return dist(e.a, X) > dist(e.b, X) ? 'a' : 'b';
      };
      return { type: 'angle', e1: a.e.id, k1: far(a.e, b.e), e2: b.e.id, k2: far(b.e, a.e) };
    }
    if (isLine(a) || isLine(b)) {
      const [ln, other] = isLine(a) ? [a, b] : [b, a];
      const p = ptOf(other);
      return p ? { type: 'ptline', p, e: ln.e.id } : null;
    }
    const p = ptOf(a), q = ptOf(b);
    if (!p || !q || sameRef(p, q)) return null;
    return { type: 'distance', p1: p, p2: q, dir: dirFor(refPoint(this.entities, p), refPoint(this.entities, q)) };
  }
  sameTarget(a, b) { return a && b && (a.kind === 'point' ? b.kind === 'point' && sameRef(a.ref, b.ref) : b.kind === 'entity' && a.e.id === b.e.id); }
  dimMove(raw) {
    const t = this.pickTarget(raw);
    const d = this.dim;
    this.hover = t && t.kind === 'entity' ? t.e.id : null;
    this.hoverPoint = t && t.kind === 'point' ? t.p : null;
    this.cursor = raw;
    if (d) {
      const placing = d.stage === 'place' || (d.stage === 'second' && !t);
      d.preview = placing ? this.makeDim(d.first, d.second, raw) : null;
      if (d.preview) d.preview.pos = raw;
    }
    this.redraw(); this.ui.sketchStatus();
  }
  dimClick(raw) {
    const t = this.pickTarget(raw);
    const d = this.dim;
    if (!d) {
      if (!t) return;
      const round = t.kind === 'entity' && (t.e.type === 'circle' || t.e.type === 'arc');
      this.dim = { first: t, stage: round ? 'place' : 'second' };
      this.dimMove(raw);
      return;
    }
    if (d.stage === 'second' && t && !this.sameTarget(t, d.first)) {
      if (!this.makeDim(d.first, t, raw)) { this.ui.toast('Those two cannot be dimensioned together.'); return; }
      d.second = t; d.stage = 'place'; this.dimMove(raw);
      return;
    }
    const c = this.makeDim(d.first, d.second, raw);
    if (!c) { this.ui.toast('Pick a second point or line to dimension to.'); return; }
    const made = this.addDim(c, raw);
    this.dim = null;
    this.record(); this.redraw(); this.ui.sketchStatus();
    if (made && !made.driven) this.labels.edit(made.id);
    else if (made) this.ui.toast('That dimension would over-define the sketch, so it was added as a reference dimension (in brackets).');
  }

  escape() {
    if (this.dim) { this.dim = null; this.redraw(); this.ui.sketchStatus(); return true; }
    if (this.moving) { this.restore(this.history[this.history.length - 1]); this.moving = null; this.redraw(); return true; }
    if (this.pts.length) { this.reset(); this.redraw(); this.ui.sketchStatus(); return true; }
    if (this.selected.size || this.selectedDims.size) { this.selected.clear(); this.selectedDims.clear(); this.redraw(); this.ui.sketchSelection(); return true; }
    if (this.tool !== 'select') { this.setTool('select'); return true; }
    return false;
  }
  deleteSelected() {
    if (!this.selected.size && !this.selectedDims.size) return;
    this.entities = this.entities.filter((e) => !this.selected.has(e.id));
    this.constraints = this.constraints.filter((c) => !this.selectedDims.has(c.id));
    this.selected.clear(); this.selectedDims.clear(); this.record(); this.redraw(); this.ui.sketchSelection();
  }
  toggleConstruction() {
    if (this.selected.size) {
      for (const e of this.entities) if (this.selected.has(e.id) && e.type !== 'point') e.construction = !e.construction || undefined;
      this.record(); this.redraw();
    } else { this.construction = !this.construction; this.ui.sketchStatus(); }
  }
  // grab an end point / centre to move it (and anything connected to it)
  grabPoint(raw) {
    const tol = this.tol();
    for (const s of this.snapPoints()) if (s.ref && !s.ref.o && (s.kind === 'end' || s.kind === 'center' || s.kind === 'point') && dist(s.p, raw) < tol) return { from: s.p.slice(), ref: s.ref, base: JSON.parse(JSON.stringify(this.entities)) };
    return null;
  }
  applyMove(p) {
    const { from, base, ref } = this.moving;
    // the solver keeps every dimension and constraint while the point follows the cursor
    const r = solve(base, this.drivingConstraints(), { pin: [{ ref, at: p }] });
    if (r.ok) { this.entities = r.entities; return; }
    if (this.drivingConstraints().some((c) => c.type !== 'horizontal' && c.type !== 'vertical')) return; // held by dimensions
    const same = (q) => dist(q, from) < 1e-9;
    this.entities = base.map((e) => {
      const n = JSON.parse(JSON.stringify(e));
      if (n.type === 'line') { if (same(n.a)) n.a = p.slice(); if (same(n.b)) n.b = p.slice(); }
      else if (n.type === 'circle') { if (same(n.c)) n.c = p.slice(); }
      else if (n.type === 'point') { if (same(n.p)) n.p = p.slice(); }
      else if (n.type === 'arc') {
        const [s, t] = arcEnds(n), m = arcMid(n);
        if (same(n.c)) { n.c = p.slice(); }
        else if (same(s) || same(t)) { const a = arcFrom3(same(s) ? p : s, m, same(t) ? p : t); if (a) Object.assign(n, a); }
      }
      return n;
    });
  }

  // ------------------------------------------------------------ display
  preview() {
    const p = this.cursor, pts = this.pts, out = [];
    if (!p || !pts.length) return out;
    const C = this.construction || undefined;
    if (this.tool === 'line') out.push({ id: '_p', type: 'line', a: pts[pts.length - 1], b: p, construction: C });
    if (this.tool === 'rect' || this.tool === 'crect') {
      const a = pts[0];
      let x0, x1, y0, y1;
      if (this.tool === 'crect') { const dx = Math.abs(p[0] - a[0]), dy = Math.abs(p[1] - a[1]); x0 = a[0] - dx; x1 = a[0] + dx; y0 = a[1] - dy; y1 = a[1] + dy; }
      else { x0 = a[0]; x1 = p[0]; y0 = a[1]; y1 = p[1]; }
      const c = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      for (let i = 0; i < 4; i++) out.push({ id: '_p' + i, type: 'line', a: c[i], b: c[(i + 1) % 4], construction: C });
    }
    if (this.tool === 'circle') out.push({ id: '_p', type: 'circle', c: pts[0], r: dist(pts[0], p), construction: C });
    if (this.tool === 'arc') {
      if (pts.length === 1) out.push({ id: '_p', type: 'line', a: pts[0], b: p, construction: true });
      else { const a = arcFrom3(pts[0], p, pts[1]); if (a) out.push({ id: '_p', type: 'arc', ...a, construction: C }); }
    }
    return out;
  }
  // grey live dimensions on the shape being drawn
  liveDims(prev) {
    const px = this.viewer.pixelSize(), out = [];
    if (!prev.length) return out;
    if (this.tool === 'line' && prev[0].type === 'line') { const l = prev[0]; if (dist(l.a, l.b) > px * 4) out.push({ id: '_l', type: 'distance', p1: { e: '_p', k: 'a' }, p2: { e: '_p', k: 'b' }, dir: 'aligned', pos: this.offsetPos(l.a, l.b, 26), live: true }); }
    if ((this.tool === 'rect' || this.tool === 'crect') && prev.length === 4) {
      const xs = prev.map((l) => l.a[0]), ys = prev.map((l) => l.a[1]), k = 26 * px;
      out.push({ id: '_w', type: 'distance', p1: { e: '_p0', k: 'a' }, p2: { e: '_p0', k: 'b' }, dir: 'h', pos: [(Math.min(...xs) + Math.max(...xs)) / 2, Math.min(...ys) - k], live: true });
      out.push({ id: '_h', type: 'distance', p1: { e: '_p1', k: 'a' }, p2: { e: '_p1', k: 'b' }, dir: 'v', pos: [Math.max(...xs) + k, (Math.min(...ys) + Math.max(...ys)) / 2], live: true });
    }
    if (this.tool === 'circle' && prev[0].type === 'circle' && prev[0].r > px * 4) { const c = prev[0]; out.push({ id: '_d', type: 'diameter', e: '_p', pos: this.cursor.slice(), live: true }); }
    return out;
  }
  redraw() {
    clearGroup(this.group);
    if (!this.active) return;
    const px = this.viewer.pixelSize();
    this.drawnPx = px;
    const prev = this.preview();
    const shown = { ...this.feature, entities: [...this.entities, ...prev] };
    const obj = sketchObject(shown, this.plane, { active: true, selected: this.selected, hover: this.hover, defined: this.defined });
    updateDashes(obj, px);
    this.group.add(obj);
    // dimensions: placed ones, the one being placed, and live ones while drawing
    const dims = this.constraints.filter((c) => DIMENSION_TYPES.has(c.type));
    const extra = [...this.liveDims(prev)];
    if (this.dim && this.dim.preview) extra.push({ ...this.dim.preview, id: '_new', live: true, value: measure(this.entities, this.dim.preview) });
    const all = shown.entities;
    for (const c of extra) if (c.value == null) c.value = measure(all, c);
    this.group.add(dimsObject(all, [...dims, ...extra], this.plane, px, { selected: this.selectedDims, hover: this.hoverDim }));
    const labels = [];
    for (const c of [...dims, ...extra]) {
      const lay = dimLayout(all, c);
      if (!lay || c.value == null) continue;
      labels.push({
        id: c.id, world: toWorld(this.plane, lay.label),
        text: c.driven ? `(${dimText(c)})` : dimText(c),
        cls: (c.live ? 'live' : '') + (c.driven ? ' driven' : '') + (this.selectedDims.has(c.id) ? ' sel' : ''),
        title: c.live ? '' : c.driven ? 'Reference dimension (measured, does not drive the sketch). Select and press Delete to remove.' : 'Double-click to change. Click to select, Delete to remove.',
        edit: c.live || c.driven ? null : { value: c.value, onCommit: (v) => this.setDimValue(c.id, v) },
        onClick: c.live ? null : (ev) => this.toggleDim(c.id, ev),
      });
    }
    // horizontal / vertical constraint badges
    for (const c of this.constraints) {
      if (c.type !== 'horizontal' && c.type !== 'vertical') continue;
      const e = this.entities.find((x) => x.id === c.e);
      if (!e) continue;
      const m = [e.a[0] + (e.b[0] - e.a[0]) * 0.25, e.a[1] + (e.b[1] - e.a[1]) * 0.25]; // clear of the dimension at the middle
      labels.push({ id: c.id, world: toWorld(this.plane, m), dx: c.type === 'vertical' ? -11 : 0, dy: c.type === 'horizontal' ? 11 : 0, text: c.type === 'horizontal' ? 'H' : 'V', cls: 'glyph' + (this.selectedDims.has(c.id) ? ' sel' : ''), title: `${c.type === 'horizontal' ? 'Horizontal' : 'Vertical'} constraint. Click to select, Delete to remove.`, onClick: (ev) => this.toggleDim(c.id, ev) });
    }
    this.labels.set(labels);
    // cursor marker
    const mark = this.tool === 'dimension' ? this.hoverPoint : this.cursor && this.tool !== 'select' ? this.cursor : null;
    if (mark) {
      const w = toWorld(this.plane, mark);
      const big = this.tool === 'dimension' || (this.snap && this.snap !== 'aligned' && this.snap !== 'horizontal' && this.snap !== 'vertical');
      const s = px * (big ? 6 : 3);
      const mk = new THREE.Mesh(new THREE.RingGeometry(s * 0.6, s, 20), new THREE.MeshBasicMaterial({ color: this.snap || this.tool === 'dimension' ? 0xff7a00 : 0x2462d9, depthTest: false, side: THREE.DoubleSide }));
      mk.position.set(w[0], w[1], w[2]);
      mk.lookAt(mk.position.clone().add(new THREE.Vector3(...this.plane.normal)));
      mk.renderOrder = 30;
      this.group.add(mk);
    }
    this.viewer.render();
  }
  toggleDim(id, ev) {
    if (!(ev && (ev.shiftKey || ev.ctrlKey))) { this.selected.clear(); if (!this.selectedDims.has(id)) this.selectedDims.clear(); }
    if (this.selectedDims.has(id)) this.selectedDims.delete(id); else this.selectedDims.add(id);
    this.redraw(); this.ui.sketchSelection();
  }
  // measurement text for the status bar while drawing
  liveInfo() {
    const p = this.cursor, pts = this.pts;
    if (this.tool === 'dimension') {
      const d = this.dim;
      if (!d) return '';
      return d.stage === 'place' ? 'click to place the dimension' : 'pick a second point or line, or click empty space to place';
    }
    if (!p) return '';
    const f = (v) => fmtNum(v);
    if (!pts.length) return `${f(p[0])}, ${f(p[1])}`;
    const o = pts[pts.length - 1];
    if (this.tool === 'line') return `length ${f(dist(o, p))}   angle ${f(((Math.atan2(p[1] - o[1], p[0] - o[0]) * 180 / Math.PI) + 360) % 360)}°${this.snap ? '   ' + this.snap : ''}`;
    if (this.tool === 'rect') return `${f(Math.abs(p[0] - o[0]))} x ${f(Math.abs(p[1] - o[1]))}`;
    if (this.tool === 'crect') return `${f(2 * Math.abs(p[0] - o[0]))} x ${f(2 * Math.abs(p[1] - o[1]))}`;
    if (this.tool === 'circle') return `radius ${f(dist(pts[0], p))}   diameter ${f(2 * dist(pts[0], p))}`;
    return '';
  }
}

// where two (infinite) lines cross
function lineX(e, o) {
  const d1 = [e.b[0] - e.a[0], e.b[1] - e.a[1]], d2 = [o.b[0] - o.a[0], o.b[1] - o.a[1]];
  const den = d1[0] * d2[1] - d1[1] * d2[0];
  if (Math.abs(den) < 1e-12) return e.a;
  const t = ((o.a[0] - e.a[0]) * d2[1] - (o.a[1] - e.a[1]) * d2[0]) / den;
  return [e.a[0] + d1[0] * t, e.a[1] + d1[1] * t];
}
function segDist(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L)) : 0;
  return Math.hypot(p[0] - a[0] - dx * t, p[1] - a[1] - dy * t);
}
export function clearGroup(g) {
  for (const c of [...g.children]) {
    g.remove(c);
    c.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) { if (o.material.map) o.material.map.dispose(); o.material.dispose(); } });
  }
}
export { sweep };
