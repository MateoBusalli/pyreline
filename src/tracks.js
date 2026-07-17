import * as THREE from 'three';
import { heightAt, roadDist, TRAIL_HALF } from './terrain.js';

// Traces de pneus : chaque roue dépose des tampons (quads) qui suivent sa
// trajectoire réelle au sol. Ring buffer partagé entre tous les véhicules -
// les plus vieilles traces s'effacent en fondu puis sont recyclées.
// L'alpha monte avec la glisse latérale : un drift marque plus fort qu'un
// roulage tranquille.

const MAX_QUADS = 4000;
const TTL = 11;        // durée de vie d'un tampon (s)
const STEP = 1.0;      // distance parcourue entre deux tampons
const HALF_W = 0.2;    // demi-largeur d'une trace de pneu

export class TrackSystem {
  constructor(scene) {
    const geo = new THREE.BufferGeometry();
    this.positions = new Float32Array(MAX_QUADS * 4 * 3);
    this.colors = new Float32Array(MAX_QUADS * 4 * 4); // RGBA : alpha par sommet
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('color', new THREE.BufferAttribute(this.colors, 4).setUsage(THREE.DynamicDrawUsage));
    // Normales vers le haut : obligatoires pour la passe GTAO (cf. DropMarker)
    const normals = new Float32Array(MAX_QUADS * 4 * 3);
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    const idx = new Uint32Array(MAX_QUADS * 6);
    for (let i = 0; i < MAX_QUADS; i++) {
      const v = i * 4;
      idx.set([v, v + 1, v + 2, v + 2, v + 1, v + 3], i * 6);
    }
    geo.setIndex(new THREE.BufferAttribute(idx, 1));

    const mat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, depthWrite: false,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 0; // sous la mousse et l'eau
    scene.add(this.mesh);

    this.age = new Float32Array(MAX_QUADS);
    this.alpha0 = new Float32Array(MAX_QUADS); // 0 = slot mort
    this.cursor = 0;
    // Teinte terre sombre : assombrit la piste comme l'herbe
    this.tint = new THREE.Color('#463625');
  }

  _addQuad(x0, z0, x1, z1, alpha) {
    const i = this.cursor++ % MAX_QUADS;
    const dx = x1 - x0, dz = z1 - z0;
    const d = Math.hypot(dx, dz) || 1;
    const px = (-dz / d) * HALF_W;
    const pz = (dx / d) * HALF_W;
    const P = this.positions;
    const v = i * 12;
    const corners = [
      [x0 - px, z0 - pz], [x0 + px, z0 + pz],
      [x1 - px, z1 - pz], [x1 + px, z1 + pz],
    ];
    for (let c = 0; c < 4; c++) {
      P[v + c * 3] = corners[c][0];
      P[v + c * 3 + 1] = heightAt(corners[c][0], corners[c][1]) + 0.07;
      P[v + c * 3 + 2] = corners[c][1];
    }
    const C = this.colors;
    const k = i * 16;
    for (let c = 0; c < 4; c++) {
      C[k + c * 4] = this.tint.r;
      C[k + c * 4 + 1] = this.tint.g;
      C[k + c * 4 + 2] = this.tint.b;
      C[k + c * 4 + 3] = alpha;
    }
    this.age[i] = 0;
    this.alpha0[i] = alpha;
    this.mesh.geometry.attributes.position.needsUpdate = true;
  }

  // Dépose des tampons sous chaque roue du véhicule (joueur ou renfort)
  emitVehicle(veh) {
    if (!veh._trk) veh._trk = veh.wheels.map(() => ({ x: 0, z: 0, has: false }));
    if (veh.speed < 0.8) return;
    // Glisse latérale → traces plus marquées en dérive / frein à main
    const h = veh.heading;
    const cs = Math.cos(h), sn = Math.sin(h);
    const vR = veh.vel.x * cs - veh.vel.y * sn;
    const alpha = Math.min(0.55, 0.2 + Math.abs(vR) * 0.06);
    for (let i = 0; i < veh.wheels.length; i++) {
      const w = veh.wheels[i];
      const wx = veh.pos.x + cs * w.lx + sn * w.lz;
      const wz = veh.pos.z - sn * w.lx + cs * w.lz;
      const st = veh._trk[i];
      const dx = wx - st.x, dz = wz - st.z;
      const d2 = dx * dx + dz * dz;
      if (!st.has || d2 > 36) {
        // Premier passage ou téléportation : on repart d'ici sans tirer de trait
        st.x = wx; st.z = wz; st.has = true;
        continue;
      }
      if (d2 >= STEP * STEP) {
        this._addQuad(st.x, st.z, wx, wz, alpha);
        st.x = wx;
        st.z = wz;
      }
    }
  }

  update(dt) {
    const C = this.colors;
    let touched = false;
    for (let i = 0; i < MAX_QUADS; i++) {
      if (this.alpha0[i] <= 0) continue;
      this.age[i] += dt;
      const f = 1 - this.age[i] / TTL;
      const a = f <= 0 ? 0 : this.alpha0[i] * f;
      if (f <= 0) this.alpha0[i] = 0;
      const k = i * 16;
      C[k + 3] = a; C[k + 7] = a; C[k + 11] = a; C[k + 15] = a;
      touched = true;
    }
    if (touched) this.mesh.geometry.attributes.color.needsUpdate = true;
  }
}

// --- Poussière : volutes couleur du sol soulevées derrière les roues ---
// Petits polyèdres qui gonflent en s'élevant, dérivent dans le sillage du
// camion puis se résorbent. Teinte terre sur la piste, gris-herbe ailleurs.

const DUST_MAX = 700;
const DUST_DIRT = [new THREE.Color('#cdab74'), new THREE.Color('#c19e67')];
const DUST_GRASS = [new THREE.Color('#aeab8b'), new THREE.Color('#a0a687')];

export class DustSystem {
  constructor(scene) {
    const geo = new THREE.IcosahedronGeometry(0.32, 0);
    const mat = new THREE.MeshBasicMaterial({
      color: '#ffffff', transparent: true, opacity: 0.48, depthWrite: false,
    });
    this.im = new THREE.InstancedMesh(geo, mat, DUST_MAX);
    this.im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.im.frustumCulled = false;
    this.im.renderOrder = 1;
    this.im.count = 0;
    scene.add(this.im);
    this.p = new Float32Array(DUST_MAX * 3);
    this.v = new Float32Array(DUST_MAX * 3);
    this.age = new Float32Array(DUST_MAX);
    this.dur = new Float32Array(DUST_MAX);  // 0 = slot mort
    this.size = new Float32Array(DUST_MAX);
    this.tint = new Uint8Array(DUST_MAX);   // index dans DIRT+GRASS
    this.cursor = 0;
    this._dummy = new THREE.Object3D();
    this._colors = [...DUST_DIRT, ...DUST_GRASS];
  }

  emit(veh, dt) {
    if (veh.speed < 4) return;
    const h = veh.heading;
    const cs = Math.cos(h), sn = Math.sin(h);
    const vR = veh.vel.x * cs - veh.vel.y * sn; // glisse latérale → gros nuages
    veh._dustCarry = (veh._dustCarry || 0) + (veh.speed * 0.4 + Math.abs(vR) * 3) * dt;
    while (veh._dustCarry >= 1) {
      veh._dustCarry -= 1;
      // Surtout les roues arrière, parfois les avant
      const w = veh.wheels[Math.random() < 0.75 ? 2 + Math.floor(Math.random() * 2) : Math.floor(Math.random() * 2)];
      const wx = veh.pos.x + cs * w.lx + sn * w.lz + (Math.random() - 0.5) * 0.5;
      const wz = veh.pos.z - sn * w.lx + cs * w.lz + (Math.random() - 0.5) * 0.5;
      const i = this.cursor++ % DUST_MAX;
      this.p[i * 3] = wx;
      this.p[i * 3 + 1] = heightAt(wx, wz) + 0.15;
      this.p[i * 3 + 2] = wz;
      // Dérive dans le sillage + ascension molle
      this.v[i * 3] = -veh.vel.x * 0.13 + (Math.random() - 0.5) * 0.8;
      this.v[i * 3 + 1] = 0.7 + Math.random() * 0.9;
      this.v[i * 3 + 2] = -veh.vel.y * 0.13 + (Math.random() - 0.5) * 0.8;
      this.age[i] = 0;
      this.dur[i] = 0.8 + Math.random() * 0.8;
      this.size[i] = (0.5 + Math.random() * 0.6) * (1 + Math.min(1, Math.abs(vR) * 0.12));
      const dirt = roadDist(wx, wz) < TRAIL_HALF + 1.5;
      this.tint[i] = (dirt ? 0 : 2) + Math.floor(Math.random() * 2);
    }
  }

  // Bouffée ponctuelle (transformation de véhicule) : anneau de volutes qui
  // s'échappent radialement autour du point, comme un « pouf » cartoon
  burst(x, z, radius = 2.2, count = 26, sizeMul = 1) {
    for (let n = 0; n < count; n++) {
      const a = (n / count) * Math.PI * 2 + Math.random() * 0.5;
      const d = radius * (0.5 + Math.random() * 0.7);
      const px = x + Math.cos(a) * d;
      const pz = z + Math.sin(a) * d;
      const i = this.cursor++ % DUST_MAX;
      this.p[i * 3] = px;
      this.p[i * 3 + 1] = heightAt(px, pz) + 0.2;
      this.p[i * 3 + 2] = pz;
      this.v[i * 3] = Math.cos(a) * (2.5 + Math.random() * 2) * sizeMul;
      this.v[i * 3 + 1] = (1.2 + Math.random() * 1.4) * sizeMul;
      this.v[i * 3 + 2] = Math.sin(a) * (2.5 + Math.random() * 2) * sizeMul;
      this.age[i] = 0;
      this.dur[i] = 0.7 + Math.random() * 0.6;
      this.size[i] = (0.9 + Math.random() * 0.9) * sizeMul;
      const dirt = roadDist(px, pz) < TRAIL_HALF + 1.5;
      this.tint[i] = (dirt ? 0 : 2) + Math.floor(Math.random() * 2);
    }
  }

  update(dt) {
    const dummy = this._dummy;
    let j = 0;
    for (let i = 0; i < DUST_MAX; i++) {
      if (this.dur[i] <= 0) continue;
      this.age[i] += dt;
      if (this.age[i] >= this.dur[i]) { this.dur[i] = 0; continue; }
      const i3 = i * 3;
      this.p[i3] += this.v[i3] * dt;
      this.p[i3 + 1] += this.v[i3 + 1] * dt;
      this.p[i3 + 2] += this.v[i3 + 2] * dt;
      // La volute gonfle, culmine, puis se résorbe
      const t = this.age[i] / this.dur[i];
      const s = this.size[i] * (0.4 + 1.9 * t) * (t > 0.72 ? (1 - t) / 0.28 : 1);
      dummy.position.set(this.p[i3], this.p[i3 + 1], this.p[i3 + 2]);
      dummy.rotation.set(0, i * 2.4, 0);
      dummy.scale.setScalar(Math.max(0.01, s));
      dummy.updateMatrix();
      this.im.setMatrixAt(j, dummy.matrix);
      this.im.setColorAt(j, this._colors[this.tint[i]]);
      j++;
    }
    this.im.count = j;
    this.im.instanceMatrix.needsUpdate = true;
    if (this.im.instanceColor) this.im.instanceColor.needsUpdate = true;
  }
}
