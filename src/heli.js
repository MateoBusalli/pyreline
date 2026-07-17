import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { heightAt } from './terrain.js';

// Hélicoptère bombardier d'eau (HBE) : arrive du brouillard, vient en vol
// stationnaire au-dessus de la zone peinte, largue son eau vers le bas en
// nappe serrée (zone plus petite que le Canadair), puis dégage. Piloté à
// l'outil 3 du poste de commandement.

const SPEED = 54;
const DROP_SPEED = 13;   // vitesse de balayage le long du tracé peint
const CRUISE_ALT = 55;
const HOVER_ALT = 24;
const APPROACH = 360;
const EXIT = 380;
const ACCEL = 11;        // accélération horizontale max (m/s²) : borne le pilotage

// Medium-poly, même facture que le camion : RoundedBox chanfreinés, flat
// shading, feux émissifs. Repère : +Z avant, +Y haut.
function buildHeli() {
  const g = new THREE.Group();
  const M = (c, o = {}) => new THREE.MeshStandardMaterial({ color: c, flatShading: true, roughness: 0.55, ...o });
  const red = M('#d8262c', { roughness: 0.45 });
  const redDark = M('#a5161d', { roughness: 0.6 });
  const white = M('#eef1f3', { roughness: 0.45 });
  const dark = M('#23262b', { roughness: 0.8 });
  const glass = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.15 });
  const steel = M('#9aa0a8', { roughness: 0.4, metalness: 0.5 });
  const orange = M('#e8641f', { roughness: 0.7 });
  const beaconMat = M('#ff3b30', { emissive: '#ff2015', emissiveIntensity: 1.6, roughness: 0.3 });
  const navL = M('#e23b2f', { emissive: '#c41f14', emissiveIntensity: 0.9 });
  const navR = M('#38c95e', { emissive: '#1da844', emissiveIntensity: 0.9 });
  const lens = M('#fff6d9', { emissive: '#fff0c0', emissiveIntensity: 0.55 });
  const whiteLens = M('#f2f5f7', { emissive: '#dfe7ec', emissiveIntensity: 0.6 });
  const blurMat = new THREE.MeshBasicMaterial({
    color: '#c8ccd2', transparent: true, opacity: 0.11,
    side: THREE.DoubleSide, depthWrite: false,
  });

  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const rbox = (w, h, d, r = 0.12) => new RoundedBoxGeometry(w, h, d, 2, r);
  const cylY = (r0, r1, h, s = 10) => new THREE.CylinderGeometry(r0, r1, h, s);
  // Cylindre le long de Z : r0 = rayon côté avant (+Z), r1 = côté arrière
  const cylZ = (r0, r1, h, s = 10) => { const c = new THREE.CylinderGeometry(r0, r1, h, s); c.rotateX(Math.PI / 2); return c; };
  const cylX = (r, h, s = 8) => { const c = new THREE.CylinderGeometry(r, r, h, s); c.rotateZ(Math.PI / 2); return c; };
  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    g.add(m);
    return m;
  };

  // ===== FUSELAGE : cabine chanfreinée + nez + bande blanche de flanc =====
  add(rbox(2.15, 1.9, 4.5, 0.3), red, 0, 0, 0.4);
  add(rbox(1.75, 1.5, 1.7, 0.32), red, 0, -0.12, 2.9);
  add(rbox(2.24, 0.55, 3.9, 0.12), white, 0, -0.5, 0.3, null, false);   // bande de livrée
  add(rbox(1.7, 0.5, 4.0, 0.15), dark, 0, -1.0, 0.4, null, false);      // carène ventrale

  // ===== VERRIÈRE : pare-brise incliné, vitres de portes, vitres basses =====
  add(box(1.7, 1.3, 0.07), glass, 0, 0.62, 3.1, [-0.55, 0, 0], false);
  add(box(0.07, 1.3, 0.1), red, 0, 0.62, 3.12, [-0.55, 0, 0], false);   // montant central
  for (const sx of [-1, 1]) {
    add(box(0.6, 0.5, 0.06), glass, sx * 0.42, -0.5, 3.72, [0.4, 0, 0], false); // vitres basses du nez
    add(box(0.06, 0.7, 0.95), glass, sx * 1.06, 0.45, 2.35, null, false);       // vitres pilotes
    add(box(0.03, 1.3, 1.5), redDark, sx * 1.09, -0.1, 0.75, null, false);      // porte coulissante
    add(box(0.05, 0.55, 0.85), glass, sx * 1.11, 0.35, 0.7, null, false);       // vitre de porte
    add(box(0.04, 0.07, 2.4), steel, sx * 1.1, 0.82, 0.4, null, false);         // rail de porte
  }
  add(box(0.28, 0.12, 0.08), lens, 0, -0.85, 3.72, null, false);               // phare d'atterrissage
  add(box(0.1, 0.09, 0.22), navL, -1.08, -0.2, 2.3, null, false);              // feu rouge gauche
  add(box(0.1, 0.09, 0.22), navR, 1.08, -0.2, 2.3, null, false);               // feu vert droit

  // ===== CAPOT MOTEUR : entrées d'air, échappements, beacon =====
  add(rbox(1.5, 0.75, 3.0, 0.22), white, 0, 1.25, 0.3);
  for (const sx of [-1, 1]) {
    add(cylZ(0.17, 0.17, 0.35, 8), dark, sx * 0.45, 1.3, 1.85, null, false);   // entrées d'air
    add(cylX(0.12, 0.45), steel, sx * 0.82, 1.2, -0.9, null, false);           // échappements
  }
  add(cylY(0.08, 0.08, 0.18, 6), beaconMat, 0, 1.68, -0.9, null, false); // beacon

  // ===== ROTOR PRINCIPAL : mât, tête, 5 pales coniques + disque de flou =====
  add(cylY(0.16, 0.22, 0.45, 8), dark, 0, 1.75, 0.3, null, false);
  const rotor = new THREE.Group();
  rotor.position.set(0, 2.0, 0.3);
  const hub = new THREE.Mesh(cylY(0.26, 0.32, 0.28, 8), steel);
  hub.castShadow = true;
  rotor.add(hub);
  for (let b = 0; b < 5; b++) {
    const holder = new THREE.Group();
    holder.rotation.y = (b / 5) * Math.PI * 2;
    const blade = new THREE.Mesh(box(0.32, 0.055, 4.3), dark);
    blade.position.z = 2.3;
    blade.rotation.x = -0.035; // léger cône vers le haut
    blade.castShadow = true;
    holder.add(blade);
    rotor.add(holder);
  }
  const rotorDisc = new THREE.Mesh(new THREE.RingGeometry(1.3, 4.5, 28), blurMat);
  rotorDisc.rotation.x = -Math.PI / 2;
  rotorDisc.position.y = 0.1;
  rotor.add(rotorDisc);
  g.add(rotor);

  // ===== POUTRE DE QUEUE effilée + empennage =====
  add(cylZ(0.46, 0.18, 4.2, 10), red, 0, 0.45, -3.9);
  add(box(0.14, 1.6, 0.7), red, 0, 1.3, -5.7, [0.3, 0, 0]);              // dérive
  add(box(0.16, 0.45, 0.72), white, 0, 1.95, -5.9, [0.3, 0, 0]);         // tête de dérive
  add(box(0.1, 0.55, 0.45), redDark, 0, -0.25, -5.6, [-0.2, 0, 0]);      // quille ventrale
  for (const sx of [-1, 1]) {
    add(box(1.1, 0.09, 0.55), white, sx * 0.65, 0.8, -5.0);              // stabilisateurs
    add(box(0.07, 0.32, 0.57), red, sx * 1.2, 0.8, -5.0);                // plaques d'extrémité
  }
  add(box(0.09, 0.07, 0.16), whiteLens, 0, 2.2, -6.05, null, false);     // feu blanc de queue

  // ===== ROTOR DE QUEUE (flanc droit) : 3 pales + disque de flou =====
  add(cylX(0.08, 0.4, 6), steel, 0.2, 1.4, -5.75, null, false);
  const tail = new THREE.Group();
  tail.position.set(0.42, 1.4, -5.75);
  const tailHub = new THREE.Mesh(cylX(0.11, 0.14, 6), steel);
  tail.add(tailHub);
  for (let b = 0; b < 3; b++) {
    const holder = new THREE.Group();
    holder.rotation.x = (b / 3) * Math.PI * 2;
    const blade = new THREE.Mesh(box(0.05, 0.8, 0.15), dark);
    blade.position.y = 0.45;
    holder.add(blade);
    tail.add(holder);
  }
  const tailDisc = new THREE.Mesh(new THREE.CircleGeometry(0.9, 16), blurMat);
  tailDisc.rotation.y = Math.PI / 2;
  tail.add(tailDisc);
  g.add(tail);

  // ===== PATINS : tubes + jambes inclinées, spatules avant relevées =====
  for (const sx of [-1, 1]) {
    add(cylZ(0.065, 0.065, 3.9, 8), steel, sx * 0.98, -1.62, 0.3);
    add(cylZ(0.055, 0.055, 0.6, 8), steel, sx * 0.98, -1.5, 2.4, [-0.6, 0, 0]);
    add(cylY(0.05, 0.05, 0.8, 6), steel, sx * 0.9, -1.28, 1.35, [0, 0, sx * 0.22], false);
    add(cylY(0.05, 0.05, 0.8, 6), steel, sx * 0.9, -1.28, -0.75, [0, 0, sx * 0.22], false);
  }

  // ===== BAMBI BUCKET hélitreuillé : crochet, câbles convergents, sceau =====
  // Le groupe bucketG pivote (balancement pendulaire) ; l'eau sort du fond du
  // sceau via le repère dropPoint.
  const bucketG = new THREE.Group();
  bucketG.position.set(0, -1.3, 0.35);
  g.add(bucketG);
  const hook = new THREE.Mesh(cylY(0.09, 0.09, 0.25, 6), steel);
  hook.position.y = 0;
  bucketG.add(hook);
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + 0.5;
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 5.4, 4), dark);
    cab.position.set(Math.sin(a) * 0.55, -2.7, Math.cos(a) * 0.55);
    cab.rotation.z = -Math.sin(a) * 0.13; // léger évasement vers l'anneau
    cab.rotation.x = Math.cos(a) * 0.13;
    bucketG.add(cab);
  }
  const bucket = new THREE.Group();
  bucket.position.y = -6.1;
  bucketG.add(bucket);
  const tub = new THREE.Mesh(cylY(1.12, 0.72, 1.7, 12), orange);
  tub.castShadow = true;
  bucket.add(tub);
  const rim = new THREE.Mesh(new THREE.TorusGeometry(1.13, 0.075, 6, 14), dark);
  rim.rotation.x = Math.PI / 2;
  rim.position.y = 0.85;
  bucket.add(rim);
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    const strap = new THREE.Mesh(box(0.08, 1.7, 0.04), dark);
    strap.position.set(Math.sin(a) * 0.94, 0, Math.cos(a) * 0.94);
    strap.rotation.y = a;
    bucket.add(strap);
  }
  const valve = new THREE.Mesh(cylY(0.28, 0.22, 0.4, 8), dark);
  valve.position.y = -1.0;
  bucket.add(valve);
  const dropPoint = new THREE.Object3D();
  dropPoint.position.y = -1.2;
  bucket.add(dropPoint);

  return { mesh: g, rotor, tail, bucketG, dropPoint, beaconMat };
}

// Fantôme réseau : l'hélico d'un ÉQUIPIER, posé par interpolation (net.js).
// Rotors, beacon, assiette et balancement du sceau rejoués localement depuis
// le mouvement ; l'eau du largage est émise en COSMÉTIQUE (remote).
export class HeliGhost {
  constructor(scene) {
    const { mesh, rotor, tail, bucketG, dropPoint, beaconMat } = buildHeli();
    this.mesh = mesh;
    this.mesh.visible = false;
    this.mesh.scale.setScalar(0.85);
    this.mesh.rotation.order = 'YXZ';
    scene.add(mesh);
    this.rotor = rotor;
    this.tail = tail;
    this.bucketG = bucketG;
    this.dropPoint = dropPoint;
    this.beaconMat = beaconMat;
    this.time = Math.random() * 10;
    this._pitch = 0;
    this._roll = 0;
    this._swing = 0;
    this._lastYaw = null;
    this._v = new THREE.Vector3();
    this._drop = new THREE.Vector3();
  }

  // p : {x, y, z, h, vx, vy, vz, drop}
  pose(dt, p, water) {
    this.time += dt;
    this.mesh.visible = true;
    this.rotor.rotation.y += 28 * dt;
    this.tail.rotation.x += 44 * dt;
    this.beaconMat.emissiveIntensity = Math.sin(this.time * 7) > 0.25 ? 2.4 : 0.2;
    const spd = Math.hypot(p.vx, p.vz);
    const fwdV = p.vx * Math.sin(p.h) + p.vz * Math.cos(p.h);
    const yawRate = this._lastYaw === null || dt <= 0 ? 0
      : Math.max(-0.6, Math.min(0.6, ((p.h - this._lastYaw + Math.PI * 3) % (Math.PI * 2) - Math.PI) / dt));
    this._lastYaw = p.h;
    const hover = Math.max(0, 1 - spd / 8);
    this.mesh.position.set(p.x, p.y + Math.sin(this.time * 2.1) * 0.16 * hover, p.z);
    this.mesh.rotation.y = p.h;
    // Assiette approchée : le nez pique avec la vitesse, roulis dans le virage
    const pitchT = Math.max(-0.14, Math.min(0.3, fwdV * 0.0055));
    this._pitch += (pitchT - this._pitch) * Math.min(1, dt * 3.5);
    this._roll += (Math.max(-0.38, Math.min(0.38, -yawRate * 0.6)) - this._roll) * Math.min(1, dt * 3.5);
    this.mesh.rotation.x = this._pitch + Math.sin(this.time * 1.3) * 0.008 * hover;
    this.mesh.rotation.z = this._roll;
    // Sceau pendulaire : traîne derrière le mouvement, vertical en stationnaire
    const swingT = Math.max(-0.4, Math.min(0.4, fwdV * 0.012));
    this._swing += (swingT - this._swing) * Math.min(1, dt * 3);
    this.bucketG.rotation.x = this._swing - this._pitch + Math.sin(this.time * 1.6) * 0.015;
    this.bucketG.rotation.z = -this._roll * 0.7;
    if (p.drop && water) {
      this.dropPoint.getWorldPosition(this._drop);
      this._v.set(p.vx, 0, p.vz);
      water.emitBomb(this._drop, this._v, dt * 0.42, true);
    }
  }

  hide() {
    this.mesh.visible = false;
    this._lastYaw = null;
    this._pitch = 0;
    this._roll = 0;
    this._swing = 0;
  }
}

export class Helicopter {
  constructor(scene) {
    const { mesh, rotor, tail, bucketG, dropPoint, beaconMat } = buildHeli();
    this.mesh = mesh;
    this.mesh.visible = false;
    this.mesh.scale.setScalar(0.85);
    this.mesh.rotation.order = 'YXZ';
    scene.add(mesh);
    this.rotor = rotor;
    this.tail = tail;
    this.bucketG = bucketG;       // pivot du sceau (balancement pendulaire)
    this.dropPoint = dropPoint;   // fond du sceau : l'eau sort d'ici
    this.beaconMat = beaconMat;   // feu anticollision clignotant
    this.state = 'idle';
    this.stateTime = 0;
    this.time = 0;
    this.cooldown = 0;
    this.cooldownTime = 18;       // réglable dans les paramètres
    this._swing = 0;              // inclinaison lissée du sceau
    this.pos = new THREE.Vector3();
    this.vel = new THREE.Vector3(); // vitesse horizontale intégrée (pilotage souple)
    this.target = new THREE.Vector3();
    this.dir = new THREE.Vector3(0, 0, 1);
    this.path = [];      // tracé peint à arroser
    this.pathI = 0;
    this.dwell = 0;
    this._vy = 0;        // vitesse verticale amortie
    this._targetY = 0;   // consigne d'altitude filtrée
    this._roll = 0;
    this._pitch = 0;
    this._out = new THREE.Vector3(0, 0, 1); // cap de dégagement
    this._v = new THREE.Vector3();
    this._acc = new THREE.Vector3();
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
    this.vel.copy(this.dir).multiplyScalar(SPEED * 0.9);
    this._targetY = this.pos.y;
    this._vy = 0;
    this._roll = 0;
    this._pitch = 0.12;
    this._swing = 0;
    this.time = Math.random() * 10; // désynchronise beacon et flottement
    this.mesh.visible = true;
    this._setState('inbound');
    return true;
  }

  _setState(s) { this.state = s; this.stateTime = 0; }

  update(dt, water) {
    if (this.cooldown > 0) this.cooldown -= dt;
    if (this.state === 'idle') return;
    this.stateTime += dt;
    this.time += dt;
    this.rotor.rotation.y += 28 * dt;
    this.tail.rotation.x += 44 * dt;
    // Feu anticollision : éclats rouges brefs
    this.beaconMat.emissiveIntensity = Math.sin(this.time * 7) > 0.25 ? 2.4 : 0.2;

    // --- Vitesse désirée selon l'état : le pilotage borne l'accélération, les
    // trajectoires deviennent des courbes continues (plus de cassures) ---
    const des = this._v.set(0, 0, 0);
    let wantAlt = CRUISE_ALT;

    if (this.state === 'inbound') {
      const dx = this.target.x - this.pos.x;
      const dz = this.target.z - this.pos.z;
      const d = Math.hypot(dx, dz);
      // Profil d'arrivée : décélération en racine, on se pose en douceur
      const v = Math.min(SPEED, 4 + Math.sqrt(9 * Math.max(0, d - 3)));
      if (d > 0.1) des.set((dx / d) * v, 0, (dz / d) * v);
      // Descente amorcée progressivement sur les 130 derniers mètres
      wantAlt = HOVER_ALT + (CRUISE_ALT - HOVER_ALT) * Math.min(1, Math.max(0, (d - 50) / 130));
      if (d < 6) this._setState('dropping');
    } else if (this.state === 'dropping') {
      wantAlt = HOVER_ALT;
      const cur = this.path[this.pathI];
      const dx = cur.x - this.pos.x;
      const dz = cur.z - this.pos.z;
      const d = Math.hypot(dx, dz);
      // La vanne ne s'ouvre qu'une fois l'hélico stabilisé à la bonne hauteur
      this._dump = Math.abs(this.pos.y - (heightAt(this.pos.x, this.pos.z) + HOVER_ALT)) < 3;
      if (d > 0.3) {
        const v = Math.min(DROP_SPEED, 1.5 + d * 1.6);
        des.set((dx / d) * v, 0, (dz / d) * v);
      }
      // On n'avance sur le tracé qu'en larguant : pas de course à vide
      if (d < 2.5 && this._dump) {
        if (this.pathI + 1 < this.path.length) this.pathI++;
        else {
          this.dwell += dt;
          if (this.dwell > (this.path.length === 1 ? 2.2 : 0.6)) {
            this._out.copy(this.dir);
            this._setState('outbound');
          }
        }
      }
    } else if (this.state === 'outbound') {
      des.copy(this._out).multiplyScalar(SPEED);
      if (Math.hypot(this.pos.x - this.target.x, this.pos.z - this.target.z) > EXIT) {
        this.mesh.visible = false;
        this._setState('idle');
        this.cooldown = this.cooldownTime;
        return;
      }
    }

    // --- Pilotage : on rejoint la vitesse désirée avec une accélération bornée ---
    this._acc.subVectors(des, this.vel).multiplyScalar(2.0);
    if (this._acc.length() > ACCEL) this._acc.setLength(ACCEL);
    const ax = this._acc.x, az = this._acc.z;
    this.vel.addScaledVector(this._acc, dt);
    this.pos.x += this.vel.x * dt;
    this.pos.z += this.vel.z * dt;

    // Le nez suit la vitesse dès qu'on avance vraiment (figé en stationnaire)
    const spd = this.vel.length();
    if (spd > 1.5) {
      this._acc.copy(this.vel).divideScalar(spd);
      this.dir.lerp(this._acc, Math.min(1, dt * (1 + spd * 0.06))).normalize();
    }

    // --- Altitude : consigne filtrée puis vitesse verticale amortie ---
    const wantY = heightAt(this.pos.x, this.pos.z) + wantAlt;
    this._targetY += (wantY - this._targetY) * Math.min(1, dt * 1.8);
    const vyWant = Math.max(-14, Math.min(15, (this._targetY - this.pos.y) * 1.4));
    this._vy += (vyWant - this._vy) * Math.min(1, dt * 2.8);
    this.pos.y += this._vy * dt;

    // --- Assiette : tangage sur l'accélération longitudinale, roulis dans les
    // virages, léger flottement en stationnaire ---
    const fwdA = ax * this.dir.x + az * this.dir.z;
    const latA = ax * this.dir.z - az * this.dir.x; // composante vers la droite
    const pitchT = Math.max(-0.14, Math.min(0.3, fwdA * 0.04 + spd * 0.0035));
    const rollT = Math.max(-0.38, Math.min(0.38, -latA * 0.05));
    this._pitch += (pitchT - this._pitch) * Math.min(1, dt * 3.5);
    this._roll += (rollT - this._roll) * Math.min(1, dt * 3.5);

    const hover = Math.max(0, 1 - spd / 8);
    this.mesh.position.copy(this.pos);
    this.mesh.position.y += Math.sin(this.time * 2.1) * 0.16 * hover;
    this.mesh.rotation.y = Math.atan2(this.dir.x, this.dir.z);
    this.mesh.rotation.x = this._pitch + Math.sin(this.time * 1.3) * 0.008 * hover;
    this.mesh.rotation.z = this._roll;

    // Balancement pendulaire du sceau : il traîne derrière le mouvement puis
    // se pose à la verticale en stationnaire, avec une petite oscillation ;
    // il reste vertical quand l'hélico s'incline en virage
    const fwdV = this.vel.x * this.dir.x + this.vel.z * this.dir.z;
    const swingT = Math.max(-0.4, Math.min(0.4, fwdV * 0.012));
    this._swing += (swingT - this._swing) * Math.min(1, dt * 3);
    this.bucketG.rotation.x = this._swing - this._pitch + Math.sin(this.stateTime * 1.6) * 0.015;
    this.bucketG.rotation.z = -this._roll * 0.7;

    // L'eau sort du FOND DU SCEAU (repère dropPoint), pas du fuselage
    if (this.state === 'dropping' && this._dump) {
      this.dropPoint.getWorldPosition(this._drop);
      water.emitBomb(this._drop, this.vel, dt * 0.42);
    }
  }
}
