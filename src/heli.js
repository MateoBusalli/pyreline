import * as THREE from 'three';
import { heightAt } from './terrain.js';

// Hélicoptère bombardier d'eau (HBE) : arrive du brouillard, vient en vol
// stationnaire au-dessus de la zone peinte, largue son eau vers le bas en
// nappe serrée (zone plus petite que le Canadair), puis dégage. Piloté à
// l'outil 3 du poste de commandement.

const SPEED = 42;
const DROP_SPEED = 9;    // vitesse de balayage le long du tracé peint
const CRUISE_ALT = 55;
const HOVER_ALT = 24;
const APPROACH = 360;
const EXIT = 380;

function buildHeli() {
  const g = new THREE.Group();
  const M = (c, o = {}) => new THREE.MeshStandardMaterial({ color: c, flatShading: true, roughness: 0.55, ...o });
  const red = M('#d8262c', { roughness: 0.5 });
  const white = M('#eef1f3', { roughness: 0.5 });
  const dark = M('#23262b', { roughness: 0.8 });
  const glass = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.15 });
  const steel = M('#9aa0a8', { roughness: 0.4, metalness: 0.5 });
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    g.add(m);
    return m;
  };

  // Cabine ovoïde (deux volumes) + nez vitré
  add(box(2.2, 2.0, 3.6), red, 0, 0, 0.3);
  add(box(2.0, 1.7, 1.6), white, 0, 0.1, 2.1);
  add(box(1.7, 1.1, 0.3), glass, 0, 0.25, 2.95, [-0.25, 0, 0], false);
  for (const sx of [-1, 1]) add(box(0.3, 0.9, 1.2), glass, sx * 1.02, 0.2, 2.0, null, false);
  // Bande rouge de flanc
  for (const sx of [-1, 1]) add(box(0.04, 0.4, 3.4), red, sx * 1.03, -0.2, 0.4, null, false);

  // ===== BAMBI BUCKET hélitreuillé : câbles convergents + sceau souple =====
  // Le groupe bucketG pivote (balancement pendulaire) ; l'eau sort du fond du
  // sceau via le repère dropPoint.
  const orange = M('#e8641f', { roughness: 0.7 });
  const bucketG = new THREE.Group();
  bucketG.position.set(0, -1.2, 0.3); // accroche sous le ventre
  g.add(bucketG);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.5;
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 5.4, 4), dark);
    cab.position.set(Math.sin(a) * 0.55, -2.7, Math.cos(a) * 0.55);
    cab.rotation.z = -Math.sin(a) * 0.13; // léger évasement vers l'anneau
    cab.rotation.x = Math.cos(a) * 0.13;
    bucketG.add(cab);
  }
  const bucket = new THREE.Group();
  bucket.position.y = -6.1;
  bucketG.add(bucket);
  const tub = new THREE.Mesh(new THREE.CylinderGeometry(1.15, 0.78, 1.7, 10), orange);
  tub.castShadow = true;
  bucket.add(tub);
  const rim = new THREE.Mesh(new THREE.CylinderGeometry(1.2, 1.2, 0.2, 10), dark);
  rim.position.y = 0.85;
  bucket.add(rim);
  const valve = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.24, 0.35, 8), dark);
  valve.position.y = -0.95;
  bucket.add(valve);
  // Sangles verticales du sceau
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    const strap = new THREE.Mesh(box(0.08, 1.7, 0.04), dark);
    strap.position.set(Math.sin(a) * 0.98, 0, Math.cos(a) * 0.98);
    strap.rotation.y = a;
    bucket.add(strap);
  }
  const dropPoint = new THREE.Object3D();
  dropPoint.position.y = -1.15;
  bucket.add(dropPoint);

  // Poutre de queue + dérive + stab
  add(box(0.55, 0.55, 3.4), red, 0, 0.35, -3.2);
  add(box(0.35, 1.3, 0.7), red, 0, 0.9, -4.7);
  add(box(1.8, 0.16, 0.5), white, 0, 0.4, -4.6);

  // Patins
  for (const sx of [-1, 1]) {
    add(box(0.14, 0.14, 3.4), steel, sx * 0.85, -1.7, 0.4, null, false);
    add(box(0.1, 0.5, 0.1), steel, sx * 0.85, -1.45, 1.5, [0.3, 0, 0], false);
    add(box(0.1, 0.5, 0.1), steel, sx * 0.85, -1.45, -0.7, [-0.2, 0, 0], false);
  }

  // Mât + rotor principal
  add(box(0.3, 0.5, 0.3), dark, 0, 1.2, 0.3, null, false);
  const rotor = new THREE.Group();
  rotor.position.set(0, 1.5, 0.3);
  for (let b = 0; b < 4; b++) {
    const blade = new THREE.Mesh(box(0.5, 0.06, 9.2), dark);
    blade.rotation.y = (b / 4) * Math.PI * 2;
    rotor.add(blade);
  }
  add(box(0.4, 0.2, 0.4), steel, 0, 1.5, 0.3, null, false);
  g.add(rotor);
  // Rotor de queue
  const tail = new THREE.Group();
  tail.position.set(0.35, 0.9, -4.7);
  for (let b = 0; b < 2; b++) {
    const blade = new THREE.Mesh(box(0.08, 1.7, 0.18), dark);
    blade.rotation.z = (b / 2) * Math.PI;
    tail.add(blade);
  }
  g.add(tail);

  return { mesh: g, rotor, tail, bucketG, dropPoint };
}

export class Helicopter {
  constructor(scene) {
    const { mesh, rotor, tail, bucketG, dropPoint } = buildHeli();
    this.mesh = mesh;
    this.mesh.visible = false;
    this.mesh.scale.setScalar(0.85);
    scene.add(mesh);
    this.rotor = rotor;
    this.tail = tail;
    this.bucketG = bucketG;       // pivot du sceau (balancement pendulaire)
    this.dropPoint = dropPoint;   // fond du sceau : l'eau sort d'ici
    this.state = 'idle';
    this.stateTime = 0;
    this.cooldown = 0;
    this.cooldownTime = 18;       // réglable dans les paramètres
    this._swing = 0;              // inclinaison lissée du sceau
    this._prevX = 0;
    this._prevZ = 0;
    this.pos = new THREE.Vector3();
    this.target = new THREE.Vector3();
    this.dir = new THREE.Vector3(0, 0, 1);
    this.path = [];      // tracé peint à arroser
    this.pathI = 0;
    this.dwell = 0;
    this._v = new THREE.Vector3();
    this._v2 = new THREE.Vector3();
    this._drop = new THREE.Vector3();
  }

  get busy() { return this.state !== 'idle'; }
  get ready() { return this.state === 'idle' && this.cooldown <= 0; }

  // Largage le long du tracé peint (liste de points {x, z}) : l'hélico arrive
  // d'un cap aléatoire, se met en stationnaire sur le premier point, puis
  // balaie le tracé en vidant sa nappe.
  requestDrop(points) {
    if (!this.ready || !points || points.length === 0) return false;
    this.path = points.map((p) => ({ x: p.x, z: p.z }));
    this.pathI = 0;
    this.dwell = 0;
    const p0 = this.path[0];
    this.target.set(p0.x, heightAt(p0.x, p0.z), p0.z);
    const a = Math.random() * Math.PI * 2;
    this.dir.set(Math.sin(a), 0, Math.cos(a));
    this.pos.set(
      p0.x - this.dir.x * APPROACH,
      this.target.y + CRUISE_ALT,
      p0.z - this.dir.z * APPROACH
    );
    this.mesh.visible = true;
    this._prevX = this.pos.x;
    this._prevZ = this.pos.z;
    this._swing = 0;
    this._setState('inbound');
    return true;
  }

  _setState(s) { this.state = s; this.stateTime = 0; }

  update(dt, water) {
    if (this.cooldown > 0) this.cooldown -= dt;
    if (this.state === 'idle') return;
    this.stateTime += dt;
    this.rotor.rotation.y += 26 * dt;
    this.tail.rotation.x += 40 * dt;

    if (this.state === 'inbound') {
      // Vol vers la zone, descente progressive vers l'altitude de stationnaire
      this._v.set(this.target.x - this.pos.x, 0, this.target.z - this.pos.z);
      const d = this._v.length();
      this._v.normalize();
      this.dir.lerp(this._v, Math.min(1, dt * 2)).normalize();
      this.pos.x += this._v.x * SPEED * dt;
      this.pos.z += this._v.z * SPEED * dt;
      const wantAlt = this.target.y + (d < 60 ? HOVER_ALT : CRUISE_ALT);
      this.pos.y += Math.max(-14 * dt, Math.min(14 * dt, wantAlt - this.pos.y));
      if (d < 4) this._setState('dropping');
    } else if (this.state === 'dropping') {
      // Balaie le tracé peint en vidant la nappe (stationnaire si point unique)
      const cur = this.path[this.pathI];
      const d = Math.hypot(cur.x - this.pos.x, cur.z - this.pos.z);
      if (d > 0.5) {
        const step = Math.min(d, DROP_SPEED * dt);
        this.pos.x += ((cur.x - this.pos.x) / d) * step;
        this.pos.z += ((cur.z - this.pos.z) / d) * step;
      }
      const wantY = heightAt(this.pos.x, this.pos.z) + HOVER_ALT;
      this.pos.y += (wantY - this.pos.y) * Math.min(1, dt * 2.5);
      // La vanne ne s'ouvre qu'une fois l'hélico stabilisé à la bonne hauteur
      this._dump = Math.abs(this.pos.y - wantY) < 3;
      const next = this.path[this.pathI + 1];
      if (next) {
        // Le nez suit la progression le long du tracé
        this._v2.set(next.x - this.pos.x, 0, next.z - this.pos.z).normalize();
        this.dir.lerp(this._v2, Math.min(1, dt * 2)).normalize();
      }
      // On n'avance sur le tracé qu'en larguant : pas de course à vide
      if (d < 1.5 && this._dump) {
        if (next) this.pathI++;
        else {
          this.dwell += dt;
          if (this.dwell > (this.path.length === 1 ? 2.2 : 0.6)) this._setState('outbound');
        }
      }
    } else if (this.state === 'outbound') {
      this.pos.x += this.dir.x * SPEED * dt;
      this.pos.z += this.dir.z * SPEED * dt;
      const wantAlt = this.target.y + CRUISE_ALT;
      this.pos.y += Math.max(-10 * dt, Math.min(16 * dt, wantAlt - this.pos.y));
      if (Math.hypot(this.pos.x - this.target.x, this.pos.z - this.target.z) > EXIT) {
        this.mesh.visible = false;
        this._setState('idle');
        this.cooldown = this.cooldownTime;
      }
    }

    this.mesh.position.copy(this.pos);
    this.mesh.rotation.y = Math.atan2(this.dir.x, this.dir.z);
    // Léger tangage piqué en translation, à plat en stationnaire
    const pitch = this.state === 'dropping' ? 0 : 0.12;
    this.mesh.rotation.x = pitch;

    // Balancement pendulaire du sceau : il traîne derrière le mouvement puis
    // se pose à la verticale en stationnaire, avec une petite oscillation
    const vx = (this.pos.x - this._prevX) / Math.max(dt, 1e-4);
    const vz = (this.pos.z - this._prevZ) / Math.max(dt, 1e-4);
    this._prevX = this.pos.x;
    this._prevZ = this.pos.z;
    const fwdV = vx * this.dir.x + vz * this.dir.z;
    const swingTarget = Math.max(-0.4, Math.min(0.4, fwdV * 0.012));
    this._swing += (swingTarget - this._swing) * Math.min(1, dt * 3);
    this.bucketG.rotation.x = this._swing + Math.sin(this.stateTime * 1.6) * 0.015;

    // L'eau sort du FOND DU SCEAU (repère dropPoint), pas du fuselage
    if (this.state === 'dropping' && this._dump) {
      this.dropPoint.getWorldPosition(this._drop);
      this._v.set(0, 0, 0);
      water.emitBomb(this._drop, this._v, dt * 0.42);
    }
  }
}
