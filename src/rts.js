import * as THREE from 'three';
import { heightAt } from './terrain.js';

// Effets du poste de commandement RTS : l'éclair de l'outil « départ de feu »
// et la zone peinte de l'outil hélicoptère.

// --- Éclair : polyline en zigzag du ciel au sol + une branche latérale,
// blanc-bleu HDR (passe dans le bloom), scintille ~0,45 s puis disparaît ---
export class LightningSystem {
  constructor(scene) {
    this.scene = scene;
    this.bolts = []; // { group, mat, age, dur }
  }

  strike(x, z) {
    const gy = heightAt(x, z);
    const segs = 9;
    const pts = [];
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const amp = 7 * (1 - t) + 0.4; // resserré vers le point d'impact
      pts.push(new THREE.Vector3(
        i === 0 || i === segs ? x : x + (Math.random() - 0.5) * amp * 2,
        gy + (1 - t) * 130,
        i === 0 || i === segs ? z : z + (Math.random() - 0.5) * amp * 2
      ));
    }
    const mat = new THREE.LineBasicMaterial({ transparent: true, opacity: 1 });
    mat.color.setRGB(2.2, 2.5, 3.4); // HDR : l'éclair rayonne
    // Normales requises par la passe d'occlusion ambiante (voir PaintZone)
    const lineGeo = (points) => {
      const g = new THREE.BufferGeometry().setFromPoints(points);
      const n = new Float32Array(points.length * 3);
      for (let i = 1; i < n.length; i += 3) n[i] = 1;
      g.setAttribute('normal', new THREE.BufferAttribute(n, 3));
      return g;
    };
    const group = new THREE.Group();
    group.add(new THREE.Line(lineGeo(pts), mat));
    // Branche : part d'un coude à mi-hauteur et meurt en l'air
    const forkAt = pts[3 + Math.floor(Math.random() * 3)];
    const fork = [forkAt.clone()];
    let fx = forkAt.x, fy = forkAt.y, fz = forkAt.z;
    for (let i = 0; i < 4; i++) {
      fx += (Math.random() - 0.5) * 14;
      fy -= 12 + Math.random() * 10;
      fz += (Math.random() - 0.5) * 14;
      fork.push(new THREE.Vector3(fx, Math.max(fy, gy + 6), fz));
    }
    group.add(new THREE.Line(lineGeo(fork), mat));
    this.scene.add(group);
    this.bolts.push({ group, mat, age: 0, dur: 0.45 });
  }

  update(dt) {
    for (let i = this.bolts.length - 1; i >= 0; i--) {
      const b = this.bolts[i];
      b.age += dt;
      if (b.age >= b.dur) {
        this.scene.remove(b.group);
        b.group.traverse((o) => { if (o.isLine) o.geometry.dispose(); });
        b.mat.dispose();
        this.bolts.splice(i, 1);
        continue;
      }
      // Scintillement : deux coupures franches, comme un vrai éclair
      const p = b.age / b.dur;
      b.mat.opacity = (p < 0.16 || (p > 0.28 && p < 0.55) || p > 0.68) ? 1 - p * 0.55 : 0.12;
    }
  }
}

// --- Zone peinte de l'hélico : UN SEUL ruban translucide continu qui suit le
// coup de pinceau et épouse le terrain, avec bouts arrondis - fini
// l'empilement de disques qui fonçait aux recouvrements. La trace reste
// affichée pendant la mission puis s'efface. ---
const MAX_PAINT = 40;
const BRUSH_R = 4.5;      // demi-largeur du pinceau (m)
const MIN_GAP = 2;        // espacement minimal entre deux points peints (m) - tracé réactif

export class PaintZone {
  constructor(scene) {
    this.geo = new THREE.BufferGeometry();
    this.mat = new THREE.MeshBasicMaterial({
      color: '#7fc4e8', transparent: true, opacity: 0.32,
      depthWrite: false, depthTest: false, side: THREE.DoubleSide,
    });
    this.mesh = new THREE.Mesh(this.geo, this.mat);
    this.mesh.frustumCulled = false;
    // Toujours visible : la zone peinte se lit À TRAVERS flammes et fumée
    this.mesh.renderOrder = 998;
    this.mesh.visible = false;
    scene.add(this.mesh);
    this.points = []; // { x, z }
  }

  clear() {
    this.points.length = 0;
    this.mesh.visible = false;
  }

  // Respiration douce de la zone (appelé chaque frame)
  update(t) {
    this.mat.opacity = 0.28 + Math.sin(t * 2.6) * 0.07;
  }

  // Ajoute un coup de pinceau s'il est assez loin du précédent (zone bornée)
  add(x, z) {
    if (this.points.length >= MAX_PAINT) return;
    const last = this.points[this.points.length - 1];
    if (last && Math.hypot(x - last.x, z - last.z) < MIN_GAP) return;
    this.points.push({ x, z });
    this._rebuild();
  }

  // Reconstruit le ruban : 3 colonnes qui suivent le tracé + bouts en
  // demi-cercle. ≤ 40 points, reconstruit seulement à l'ajout : négligeable.
  _rebuild() {
    const P = this.points;
    const pos = [];
    const idx = [];
    const H = (x, z) => heightAt(x, z) + 0.3;

    if (P.length === 1) {
      // Pastille ronde (premier coup de pinceau)
      const { x, z } = P[0];
      pos.push(x, H(x, z), z);
      const K = 14;
      for (let i = 0; i <= K; i++) {
        const a = (i / K) * Math.PI * 2;
        const px = x + Math.cos(a) * BRUSH_R;
        const pz = z + Math.sin(a) * BRUSH_R;
        pos.push(px, H(px, pz), pz);
        if (i > 0) idx.push(0, i, i + 1);
      }
    } else {
      // Direction lissée en chaque point (moyenne des segments voisins)
      const dirs = P.map((p, i) => {
        const a = P[Math.max(0, i - 1)];
        const b = P[Math.min(P.length - 1, i + 1)];
        const dx = b.x - a.x, dz = b.z - a.z;
        const l = Math.hypot(dx, dz) || 1;
        return { x: dx / l, z: dz / l };
      });
      for (let i = 0; i < P.length; i++) {
        const p = P[i], d = dirs[i];
        const px = -d.z, pz = d.x;
        const lx = p.x + px * BRUSH_R, lz = p.z + pz * BRUSH_R;
        const rx = p.x - px * BRUSH_R, rz = p.z - pz * BRUSH_R;
        pos.push(lx, H(lx, lz), lz, p.x, H(p.x, p.z), p.z, rx, H(rx, rz), rz);
        if (i > 0) {
          const a = (i - 1) * 3, b = i * 3;
          idx.push(a, b, a + 1, a + 1, b, b + 1, a + 1, b + 1, a + 2, a + 2, b + 1, b + 2);
        }
      }
      // Bouts arrondis : demi-éventail autour du premier et du dernier point
      const cap = (i, s) => {
        const p = P[i], d = dirs[i];
        const px = -d.z, pz = d.x;
        const center = i * 3 + 1;
        const first = pos.length / 3;
        const K = 7;
        for (let k = 0; k <= K; k++) {
          const t = (k / K) * Math.PI;
          const ux = Math.cos(t) * px + Math.sin(t) * d.x * s;
          const uz = Math.cos(t) * pz + Math.sin(t) * d.z * s;
          const vx = p.x + ux * BRUSH_R, vz = p.z + uz * BRUSH_R;
          pos.push(vx, H(vx, vz), vz);
          if (k > 0) idx.push(center, first + k - 1, first + k);
        }
      };
      cap(0, -1);
      cap(P.length - 1, 1);
    }

    this.geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    // Normales vers le haut : sans elles, la passe d'occlusion ambiante (qui
    // re-rend la scène en matériau de normales) produit du NaN → mesh noir
    const normals = new Float32Array(pos.length);
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
    this.geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    this.geo.setIndex(idx);
    this.mesh.visible = true;
  }
}
