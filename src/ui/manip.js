// In-view feature handles: arrows you drag along an axis (extrude depth, plane offset,
// shell thickness, pattern spacing) and value labels you double-click to type a new value.
import * as THREE from 'three';
import { LabelLayer } from './dims.js';

const V = (a) => new THREE.Vector3(a[0], a[1], a[2]);
const COLOR = 0x2f6fd2, HOT = 0xff7a00;

// items: [{ id, origin, dir, length, text, value, onDrag(t), onCommit(v), labelAt? }]
//   origin/dir/length draw an arrow (omit dir for a label only); t is the signed distance along
//   `dir` from `origin` to the point under the mouse while dragging.
export class Manipulators {
  constructor(viewer, host) {
    this.viewer = viewer; this.host = host;
    this.group = new THREE.Group();
    this.group.renderOrder = 40;
    viewer.scene.add(this.group);
    this.labels = new LabelLayer(viewer, host);
    this.items = [];
    this.drag = null; this.hot = null;
    viewer.on('beforeframe', () => { const px = viewer.pixelSize(); if (this.items.length && this.drawnPx && Math.abs(px - this.drawnPx) / px > 0.12) this.draw(); });
    // capture phase so a grab never turns into a selection click or a view rotation
    host.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const it = this.hit(e);
      if (!it) return;
      e.stopPropagation(); e.preventDefault();
      this.drag = { id: it.id, origin: V(it.origin), dir: V(it.dir).normalize(), pointerId: e.pointerId };
      host.setPointerCapture(e.pointerId);
      host.style.cursor = 'grabbing';
    }, true);
    host.addEventListener('pointermove', (e) => {
      if (this.drag) {
        e.stopPropagation();
        const it = this.items.find((x) => x.id === this.drag.id);
        const t = this.axisParam(e, this.drag.origin, this.drag.dir);
        if (it && t != null) { this.drag.t = t; it.onDrag(t); }
        return;
      }
      const it = this.items.length ? this.hit(e) : null;
      const id = it ? it.id : null;
      if (id !== this.hot) { this.hot = id; this.host.style.cursor = id ? 'grab' : ''; this.draw(); }
    }, true);
    const end = (e) => {
      if (!this.drag) return;
      e.stopPropagation();
      const d = this.drag; this.drag = null;
      try { host.releasePointerCapture(d.pointerId); } catch (_) { /* already released */ }
      host.style.cursor = '';
      const it = this.items.find((x) => x.id === d.id);
      if (it && it.onDragEnd) it.onDragEnd(d.t);
    };
    host.addEventListener('pointerup', end, true);
    host.addEventListener('pointercancel', end, true);
  }
  local(e) { const r = this.viewer.renderer.domElement.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
  // arrow under the mouse (screen space: near the shaft or the head)
  hit(e) {
    const [sx, sy] = this.local(e);
    let best = null, bd = 12;
    for (const it of this.items) {
      if (!it.dir) continue;
      const a = this.viewer.worldToScreen(V(it.origin)), tip = this.viewer.worldToScreen(this.tip(it));
      const dx = tip[0] - a[0], dy = tip[1] - a[1], L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, ((sx - a[0]) * dx + (sy - a[1]) * dy) / L)) : 1;
      const d = Math.min(Math.hypot(sx - a[0] - dx * t, sy - a[1] - dy * t), Math.hypot(sx - tip[0], sy - tip[1]) - 3);
      if (d < bd) { bd = d; best = it; }
    }
    return best;
  }
  tip(it) { return V(it.origin).addScaledVector(V(it.dir).normalize(), it.length); }
  // signed distance along the axis to the point nearest the mouse ray
  axisParam(e, o, d) {
    const [sx, sy] = this.local(e);
    const ray = this.viewer.screenToRay(sx, sy).ray;
    const w0 = o.clone().sub(ray.origin);
    const b = d.dot(ray.direction), dd = d.dot(w0), ee = ray.direction.dot(w0);
    const den = 1 - b * b;
    if (den < 1e-6) return null; // looking straight down the axis
    return (b * ee - dd) / den;
  }
  set(items) {
    this.items = items;
    if (this.drag && !items.some((x) => x.id === this.drag.id)) this.drag = null;
    this.draw();
  }
  clear() { this.set([]); }
  draw() {
    for (const c of [...this.group.children]) { this.group.remove(c); c.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); }); }
    const px = this.viewer.pixelSize();
    this.drawnPx = px;
    const labels = [];
    for (const it of this.items) {
      const hot = this.hot === it.id || (this.drag && this.drag.id === it.id);
      const color = hot ? HOT : COLOR;
      let at = it.labelAt ? V(it.labelAt) : V(it.origin);
      if (it.dir) {
        const o = V(it.origin), dir = V(it.dir).normalize(), tip = this.tip(it);
        const mat = new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true });
        const shaft = new THREE.Line(new THREE.BufferGeometry().setFromPoints([o, tip]), mat);
        shaft.renderOrder = 40; this.group.add(shaft);
        // head points the way the value grows; flipped when the length is negative
        const sgn = it.length < 0 ? -1 : 1;
        const h = px * 18, r = px * 6;
        const cone = new THREE.Mesh(new THREE.ConeGeometry(r, h, 18), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }));
        cone.position.copy(tip).addScaledVector(dir, sgn * h / 2);
        cone.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().multiplyScalar(sgn));
        cone.renderOrder = 41; this.group.add(cone);
        const dot = new THREE.Mesh(new THREE.SphereGeometry(px * 3.5, 12, 8), new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }));
        dot.position.copy(o); dot.renderOrder = 41; this.group.add(dot);
        if (!it.labelAt) at = tip.clone().addScaledVector(dir, sgn * (h + px * 6));
      }
      if (it.text != null) {
        labels.push({
          id: 'm_' + it.id, world: [at.x, at.y, at.z], dx: it.dir ? 0 : 0, dy: it.dir ? 0 : -16,
          text: it.text, cls: 'manip', title: it.title || 'Double-click to type a value' + (it.dir ? '; drag the arrow to change it' : ''),
          edit: it.onCommit ? { value: it.value, onCommit: (v) => it.onCommit(v) } : null,
          onClick: () => this.labels.edit('m_' + it.id),
        });
      }
    }
    this.labels.set(labels);
    this.viewer.render();
  }
}
