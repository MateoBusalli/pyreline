// Gameplay de secours (ambulance) — PHASE 1 : les VICTIMES et le POSTE MÉDICAL.
// Quand un feu approche à moins de THREAT_R d'un village, ses riverains
// deviennent des victimes à évacuer : des VALIDES (qui marcheront jusqu'à
// l'ambulance) et des BLESSÉS (à transporter sur brancard). Un poste médical
// avancé (une TENTE) apparaît le long de la route principale, un peu plus loin,
// où l'ambulance devra les redéposer. La prise en charge (équipe + embarquement
// + dépôt) arrive aux phases suivantes.
import * as THREE from 'three';
import { heightAt, tentSite, roadCenterX, villagesNear } from './terrain.js';

const THREAT_R = 280;      // feu à moins de X m du village → on évacue (marge d'évac)
const CHECK_EVERY = 1.4;   // cadence de la vérification de menace (s)
const PER_VILLAGE = [3, 6]; // victimes par village menacé (min, max)

// --- Équipe de secours (2 brancardiers + 1 indépendant) ---
const WALK = 3.2;          // vitesse de marche (m/s)
const RUN = 4.2;           // retour à l'ambulance
const STRETCH_LEN = 1.7;   // écart entre les deux brancardiers (longueur du brancard)
const REACH = 1.1;         // distance d'arrivée sur une cible
const LOAD_T = 1.1;        // durée du chargement d'un blessé sur le brancard
const UNLOAD_T = 0.7;      // durée du débarquement dans l'ambulance
const ABANDON = 70;        // au-delà, l'équipe se téléporte à bord (l'ambulance a filé)
const CAPACITY = 4;        // places brancard/assises dans l'ambulance
const DROP_R = 14;         // rayon autour de la tente pour décharger
const DROP_V = 2.5;        // il faut être quasi à l'arrêt (m/s)
const DROP_T = 1.2;        // durée du déchargement au poste médical

// --- Matériaux partagés ---
const M = (color, o = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.75, ...o });
const SKIN = ['#e6b58e', '#caa079', '#a5764f', '#8a5a3c'].map((c) => M(c));
const HAIR = ['#2b2119', '#4a3524', '#6b5334', '#141414', '#8a8a8a'].map((c) => M(c));
const SHIRT = ['#c65b4e', '#4e79c6', '#5aa15a', '#d3a24a', '#7d5aa1', '#c9c2b4', '#4aa3a1'].map((c) => M(c));
const PANTS = ['#3b3f4a', '#5a4a38', '#2f3b2f', '#45403a'].map((c) => M(c));
const SHOE = M('#26262a');
const CANVAS = M('#e9e2d0', { roughness: 0.95 });   // toile de tente
const CANVAS_D = M('#cfc6b0', { roughness: 0.95 });
const CROSS = M('#d81f27');                           // croix de secours
const POLE = M('#8b8f96', { metalness: 0.3, roughness: 0.5 });
const FLOOR = M('#8a7f6a', { roughness: 1.0 });
const TABLE = M('#c9ccce', { roughness: 0.5 });

const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const pick = (arr, rng) => arr[(rng() * arr.length) | 0];

// Un RIVERAIN : bean civil (~1,55 m), poire à chemise colorée, tête avec
// cheveux, jambes et bras articulés (pour la marche des valides, la posture
// des blessés). Pas de casque ni de matériel — c'est un civil.
function buildCivilian(rng) {
  const g = new THREE.Group();
  const shirt = pick(SHIRT, rng);
  const skin = pick(SKIN, rng);
  const hair = pick(HAIR, rng);
  const pants = pick(PANTS, rng);
  const part = (geo, mat, x, y, z, parent = g, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = shadow;
    parent.add(m);
    return m;
  };
  // Corps : poire un peu moins ronde que les sapeurs
  const bodyGeo = new THREE.SphereGeometry(0.32, 12, 9);
  bodyGeo.scale(1, 1.2, 0.9);
  part(bodyGeo, shirt, 0, 0.9, 0);
  // Tête (sphère skin) + calotte de cheveux
  part(new THREE.SphereGeometry(0.19, 12, 9), skin, 0, 1.3, 0);
  const hairGeo = new THREE.SphereGeometry(0.2, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.6);
  part(hairGeo, hair, 0, 1.33, 0, g, false);
  // Nez discret pour l'orientation
  part(box(0.05, 0.05, 0.05), skin, 0, 1.29, 0.18, g, false);
  // Jambes
  const legs = [];
  for (const s of [-1, 1]) {
    const hip = new THREE.Group();
    hip.position.set(s * 0.11, 0.6, 0);
    const geo = box(0.14, 0.56, 0.16);
    geo.translate(0, -0.28, 0);
    const leg = new THREE.Mesh(geo, pants); leg.castShadow = true; hip.add(leg);
    const shoe = new THREE.Mesh(box(0.16, 0.1, 0.24), SHOE);
    shoe.position.set(0, -0.57, 0.03); hip.add(shoe);
    g.add(hip); legs.push(hip);
  }
  // Bras
  const arms = [];
  for (const s of [-1, 1]) {
    const sh = new THREE.Group();
    sh.position.set(s * 0.3, 1.12, 0);
    const geo = box(0.12, 0.44, 0.13);
    geo.translate(s * 0.02, -0.2, 0);
    const arm = new THREE.Mesh(geo, shirt); arm.castShadow = true; sh.add(arm);
    const hand = new THREE.Mesh(box(0.11, 0.11, 0.12), skin);
    hand.position.set(s * 0.02, -0.42, 0); sh.add(hand);
    g.add(sh); arms.push(sh);
  }
  return { g, legs, arms };
}

// POSTE MÉDICAL AVANCÉ : tente de secours à deux pans (A-frame) ouverte à
// l'avant, toile crème, grande croix rouge sur le pan, mât + fanion, plancher
// et une table de tri à l'intérieur. Orientée +z = ouverture (face à la route).
function buildTent() {
  const g = new THREE.Group();
  const W = 5.2, D = 4.4, wallH = 1.5, ridgeH = 2.9;
  const add = (geo, mat, x, y, z, rot) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = true; m.receiveShadow = true;
    g.add(m);
    return m;
  };
  // Plancher
  const floor = add(box(W, 0.06, D), FLOOR, 0, 0.03, 0);
  floor.receiveShadow = true;
  // Deux pans de toit (du faîte 0,ridgeH aux avant-toits ±W/2,wallH), inclinés.
  // L'axe long du panneau (X) est aligné sur la pente : rotation -s·ang autour
  // de Z (pente descendante vers l'extérieur, pas des panneaux verticaux).
  const slope = Math.hypot(W / 2, ridgeH - wallH) + 0.12;
  const ang = Math.atan2(ridgeH - wallH, W / 2);
  for (const s of [-1, 1]) {
    add(box(slope, 0.07, D + 0.3), s < 0 ? CANVAS : CANVAS_D,
      s * (W / 4), (wallH + ridgeH) / 2, 0, [0, 0, -s * ang]).receiveShadow = true;
  }
  // Faîtière + mâts de pignon
  add(box(0.12, 0.12, D + 0.3), CANVAS_D, 0, ridgeH, 0);
  add(new THREE.CylinderGeometry(0.05, 0.05, ridgeH, 8), POLE, 0, ridgeH / 2, -D / 2 + 0.1);
  add(new THREE.CylinderGeometry(0.05, 0.05, ridgeH, 8), POLE, 0, ridgeH / 2, D / 2 - 0.1);
  // Murs bas latéraux (toile qui descend jusqu'au sol sous les avant-toits)
  for (const s of [-1, 1]) add(box(0.06, wallH, D), CANVAS, s * (W / 2), wallH / 2, 0);
  // Pignon arrière plein (triangle + mur), avant OUVERT
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -W / 2, wallH, -D / 2, W / 2, wallH, -D / 2, 0, ridgeH, -D / 2,
  ]), 3));
  geo.computeVertexNormals();
  const gm = new THREE.Mesh(geo, CANVAS_D); gm.castShadow = true; g.add(gm);
  add(box(W, wallH, 0.06), CANVAS, 0, wallH / 2, -D / 2); // mur arrière
  // Croix rouge posée À PLAT sur le pan gauche (même inclinaison que lui)
  const crossGrp = new THREE.Group();
  crossGrp.add(new THREE.Mesh(box(0.95, 0.28, 0.03), CROSS));
  crossGrp.add(new THREE.Mesh(box(0.28, 0.95, 0.03), CROSS));
  crossGrp.position.set(-W / 4 - 0.05, (wallH + ridgeH) / 2 + 0.08, 0.5);
  crossGrp.rotation.z = ang; // pan gauche : incliné de +ang
  crossGrp.traverse((o) => { o.castShadow = false; });
  g.add(crossGrp);
  // Table de tri à l'intérieur + brancard vide
  add(box(1.6, 0.08, 0.7), TABLE, -0.8, 0.85, -0.6);
  for (const [lx, lz] of [[-1.5, -0.9], [-0.1, -0.9], [-1.5, -0.3], [-0.1, -0.3]]) {
    add(new THREE.CylinderGeometry(0.04, 0.04, 0.82, 6), POLE, lx, 0.41, lz);
  }
  add(box(0.7, 0.16, 2.0), TABLE, 1.3, 0.5, 0.2); // brancard sur tréteaux
  for (const [lx, lz] of [[1.05, -0.7], [1.55, -0.7], [1.05, 1.1], [1.55, 1.1]]) {
    add(new THREE.CylinderGeometry(0.035, 0.035, 0.42, 6), POLE, lx, 0.21, lz);
  }
  // Mât + fanion à croix devant la tente
  add(new THREE.CylinderGeometry(0.04, 0.04, 3.2, 8), POLE, W / 2 + 0.5, 1.6, D / 2 - 0.3);
  const flag = new THREE.Group();
  flag.add(new THREE.Mesh(box(0.7, 0.45, 0.02), CANVAS));
  const fc = new THREE.Group();
  fc.add(new THREE.Mesh(box(0.34, 0.1, 0.03), CROSS));
  fc.add(new THREE.Mesh(box(0.1, 0.34, 0.03), CROSS));
  fc.position.z = 0.01; flag.add(fc);
  flag.position.set(W / 2 + 0.5 + 0.37, 3.0, D / 2 - 0.3);
  g.add(flag);
  return g;
}

// --- Secouriste (pompier) : bean à casque rouge + veste, SANS pelle ni
// bonbonne (plus léger que le sapeur du VTP), petite sacoche de secours. ---
const R_NAVY = M('#39496b'); const R_NAVYD = M('#252f45'); const R_YELLOW = M('#f4c40e');
const R_RED = M('#d81f27'); const R_BLACK = M('#16171a');
const R_VISOR = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.18 });
const R_STEEL = M('#7d828a', { metalness: 0.4, roughness: 0.5 });
const R_CANVAS = M('#d9cfb4', { roughness: 0.95 }); // toile du brancard

function buildRescuer() {
  const g = new THREE.Group();
  const part = (geo, mat, x, y, z, parent = g, shadow = true) => {
    const m = new THREE.Mesh(geo, mat); m.position.set(x, y, z); m.castShadow = shadow; parent.add(m); return m;
  };
  const bodyGeo = new THREE.SphereGeometry(0.36, 12, 9); bodyGeo.scale(1, 1.25, 0.95);
  part(bodyGeo, R_NAVY, 0, 0.86, 0);
  part(new THREE.CylinderGeometry(0.372, 0.384, 0.1, 14), R_YELLOW, 0, 0.8, 0, g, false); // ceinture
  const helm = new THREE.SphereGeometry(0.28, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62); helm.scale(1, 0.85, 1);
  part(helm, R_RED, 0, 1.3, 0);
  part(new THREE.CylinderGeometry(0.295, 0.31, 0.05, 14), R_RED, 0, 1.22, 0, g, false);
  part(box(0.32, 0.22, 0.1), R_BLACK, 0, 1.16, 0.18, g, false);
  part(box(0.26, 0.16, 0.05), R_VISOR, 0, 1.18, 0.235, g, false);
  // Sacoche de secours (croix) au flanc gauche
  part(box(0.2, 0.24, 0.14), R_NAVYD, -0.34, 0.86, -0.02, g, false);
  part(box(0.09, 0.03, 0.02), R_RED, -0.44, 0.9, 0.05, g, false);
  part(box(0.03, 0.09, 0.02), R_RED, -0.44, 0.9, 0.05, g, false);
  const legs = [];
  for (const s of [-1, 1]) {
    const hip = new THREE.Group(); hip.position.set(s * 0.12, 0.56, 0);
    const geo = box(0.16, 0.52, 0.18); geo.translate(0, -0.24, 0);
    const leg = new THREE.Mesh(geo, R_NAVYD); leg.castShadow = true; hip.add(leg);
    const boot = new THREE.Mesh(box(0.18, 0.1, 0.26), R_BLACK); boot.position.set(0, -0.51, 0.03); hip.add(boot);
    g.add(hip); legs.push(hip);
  }
  const arms = [];
  for (const s of [-1, 1]) {
    const sh = new THREE.Group(); sh.position.set(s * 0.34, 1.08, 0);
    const geo = box(0.13, 0.42, 0.15); geo.translate(s * 0.03, -0.19, 0);
    const arm = new THREE.Mesh(geo, R_NAVY); arm.castShadow = true; sh.add(arm);
    const cuff = new THREE.Mesh(box(0.145, 0.05, 0.165), R_YELLOW); cuff.position.set(s * 0.03, -0.37, 0); sh.add(cuff);
    const glove = new THREE.Mesh(box(0.15, 0.13, 0.17), R_BLACK); glove.position.set(s * 0.03, -0.45, 0); sh.add(glove);
    g.add(sh); arms.push(sh);
  }
  g.visible = false;
  return { g, legs, arms };
}

// Brancard : deux brancards (barres) + toile tendue, deux pieds. Porté à
// hauteur de hanche entre les deux secouristes (aligné sur l'axe de marche).
function buildStretcher() {
  const g = new THREE.Group();
  for (const s of [-1, 1]) {
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, STRETCH_LEN + 0.5, 8), R_STEEL);
    bar.rotation.x = Math.PI / 2; bar.position.set(s * 0.32, 0, 0); bar.castShadow = true; g.add(bar);
  }
  const bed = new THREE.Mesh(box(0.66, 0.05, STRETCH_LEN), R_CANVAS);
  bed.position.y = 0.02; bed.castShadow = true; g.add(bed);
  for (const s of [-1, 1]) for (const e of [-1, 1]) {
    const foot = new THREE.Mesh(box(0.05, 0.28, 0.05), R_STEEL);
    foot.position.set(s * 0.3, -0.16, e * (STRETCH_LEN / 2 - 0.15)); g.add(foot);
  }
  g.visible = false;
  return g;
}

// Point d'embarquement : juste derrière l'ambulance (portes arrière), au sol
// Point DERRIÈRE l'ambulance (le long de -cap), avec un décalage latéral
// optionnel dans le repère du véhicule (side > 0 = flanc droit). Tout est
// relatif au CAP : les points de repos ne tombent jamais dans la caisse, quel
// que soit l'angle du véhicule (bug : un décalage en x MONDE se retrouvait
// sous l'ambulance selon son orientation).
function ambulanceRear(car, out, back = 3.4, side = 0) {
  const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
  // droite du véhicule = (fz, -fx)
  out.x = car.pos.x - fx * back + fz * side;
  out.z = car.pos.z - fz * back - fx * side;
}

// --- ÉQUIPE DE SECOURS D'UN VÉHICULE : 3 secouristes (0,1 = brancardiers,
// 2 = indépendant) + brancard + les places à bord de CE véhicule. Le MONDE
// (victimes, poste médical, total sauvés) est partagé et vit dans
// RescueSystem : chaque escouade l'interroge via `this.sys`. Le joueur a la
// sienne, chaque escorte en ambulance aussi.
class RescueSquad {
  constructor(scene, sys) {
    this.scene = scene;
    this.sys = sys;
    this.state = 'in';         // 'in' | 'out' | 'recall'
    this.aboard = 0;           // victimes dans CE véhicule
    this.capacity = CAPACITY;
    this.members = [];
    for (let i = 0; i < 3; i++) {
      const r = buildRescuer();
      r.state = 'aboard';
      r.tx = 0; r.tz = 0; r.phase = Math.random() * 6;
      r.delay = 0; r.pop = null; r.hop = null;
      r.target = null;
      scene.add(r.g);
      this.members.push(r);
    }
    this.stretcher = buildStretcher();
    scene.add(this.stretcher);
    this.st = { state: 'idle', x: 0, z: 0, hx: 0, hz: 1, victim: null, work: 0, out: false };
    this._pt = { x: 0, z: 0 };
    this._pt2 = { x: 0, z: 0 };
  }

  get deployed() { return this.state !== 'in'; }
  get full() { return this.aboard >= this.capacity; }
  doorOpen() { return this.state !== 'in'; }

  toggle(car) {
    if (this.state === 'in') this.deploy(car); else this.recall(car);
    return this.state;
  }

  deploy(car) {
    this.state = 'out';
    ambulanceRear(car, this._pt, 3.2);
    this.members.forEach((r, i) => {
      r.state = 'wait';
      r.delay = 0.45 + i * 0.4;
      r.pop = null; r.hop = null; r.target = null;
      const a = car.heading + Math.PI + (i - 1) * 0.5; // en éventail derrière
      r.tx = this._pt.x + Math.sin(a) * (1.4 + i * 0.4);
      r.tz = this._pt.z + Math.cos(a) * (1.4 + i * 0.4);
    });
    this.st.state = 'idle'; this.st.victim = null; this.st.out = false;
  }

  recall(car) {
    this.state = 'recall';
    if (this.st.victim) { this.st.victim.state = 'waiting'; this.st.victim = null; }
    this.st.state = 'idle';
    for (const r of this.members) {
      if (r.state === 'aboard' || r.state === 'board') continue;
      if (r.state === 'wait') { r.state = 'aboard'; continue; }
      if (r.target) { r.target.state = 'waiting'; r.target.follow = null; r.target = null; }
      r.state = 'return';
    }
  }

  instantBoard() {
    this.state = 'in';
    this.st.state = 'idle';
    if (this.st.victim) { this.st.victim.state = 'waiting'; this.st.victim = null; }
    this.stretcher.visible = false;
    for (const r of this.members) {
      r.state = 'aboard'; r.pop = null; r.hop = null; r.target = null;
      r.g.scale.set(1, 1, 1); r.g.visible = false;
    }
  }

  update(dt, car) {
    if (this.state !== 'in') this._updateSquad(dt, car);
  }

  // Fait avancer un secouriste vers (tx,tz), anime la marche, true à l'arrivée
  _walk(r, tx, tz, dt, spd = WALK) {
    const dx = tx - r.g.position.x, dz = tz - r.g.position.z;
    const dist = Math.hypot(dx, dz);
    if (dist <= REACH) {
      r.legs[0].rotation.x = 0; r.legs[1].rotation.x = 0;
      r.arms[0].rotation.x = 0; r.arms[1].rotation.x = 0.15;
      r.g.rotation.z = 0;
      r.g.position.y = heightAt(r.g.position.x, r.g.position.z);
      return true;
    }
    const step = Math.min(dist, spd * dt);
    r.g.position.x += (dx / dist) * step;
    r.g.position.z += (dz / dist) * step;
    r.g.position.y = heightAt(r.g.position.x, r.g.position.z);
    r.g.rotation.y = Math.atan2(dx, dz);
    r.phase += dt * spd * 2.4;
    const sw = Math.sin(r.phase) * 0.55;
    r.legs[0].rotation.x = sw; r.legs[1].rotation.x = -sw;
    r.arms[0].rotation.x = -sw * 0.5; r.arms[1].rotation.x = sw * 0.5;
    r.g.rotation.z = Math.sin(r.phase) * 0.08;
    return false;
  }

  // Embarque une victime dans CE véhicule - refuse s'il est plein
  _boardVictim(v) {
    if (v._boarded) return true;
    if (this.full) return false;
    v._boarded = true; v.state = 'aboard';
    this.scene.remove(v.g);
    this.aboard++;
    if (this.sys.onPoof) this.sys.onPoof(v.g.position.x, v.g.position.z);
    // Annonce du chargement : c'est au moment où quelqu'un monte qu'on veut
    // savoir où on en est, pas en allant relire un coin du talkie.
    if (this.sys.onBoard) this.sys.onBoard(this.aboard, this.capacity, this.sys.waiting);
    return true;
  }

  _hop(r, dt) {
    if (!r.hop) return;
    r.hop.t += dt;
    const k = Math.min(1, r.hop.t / 0.32);
    const lift = (1 - k) * 0.62 + Math.sin(k * Math.PI) * 0.12;
    r.g.position.y = heightAt(r.g.position.x, r.g.position.z) + lift;
    if (k >= 1) { r.hop = null; if (this.sys.onPoof) this.sys.onPoof(r.g.position.x, r.g.position.z); }
  }

  _moveAnchor(tx, tz, dt) {
    const st = this.st;
    const dx = tx - st.x, dz = tz - st.z, dist = Math.hypot(dx, dz);
    if (dist > 1e-3) { st.hx = dx / dist; st.hz = dz / dist; }
    if (dist <= REACH) return true;
    const step = Math.min(dist, WALK * dt);
    st.x += (dx / dist) * step; st.z += (dz / dist) * step;
    return false;
  }

  _placeBearers(dt, moving) {
    const half = STRETCH_LEN / 2 + 0.35;
    const fx = this.st.hx, fz = this.st.hz;
    const spots = [[this.members[0], 1], [this.members[1], -1]];
    for (const [r, e] of spots) {
      const x = this.st.x + fx * half * e, z = this.st.z + fz * half * e;
      r.g.position.set(x, heightAt(x, z), z);
      r.g.rotation.set(0, Math.atan2(fx * e, fz * e), 0);
      if (moving) { r.phase += dt * WALK * 2.4; const sw = Math.sin(r.phase) * 0.4; r.legs[0].rotation.x = sw; r.legs[1].rotation.x = -sw; }
      else { r.legs[0].rotation.x = 0; r.legs[1].rotation.x = 0; }
      r.arms[0].rotation.x = -0.55; r.arms[1].rotation.x = -0.55;
    }
  }

  _stretcherIA(dt, car, rearX, rearZ) {
    const st = this.st;
    let moving = false;
    if (st.state === 'idle') {
      const v = this.full ? null : this.sys._nearestVictim(st.x, st.z, true);
      if (v) { v.state = 'assigned'; st.victim = v; st.state = 'toVictim'; }
      else { ambulanceRear(car, this._pt2, 5, -2.4); moving = !this._moveAnchor(this._pt2.x, this._pt2.z, dt); }
    } else if (st.state === 'toVictim') {
      const v = st.victim;
      if (!v || v.state !== 'assigned') { st.victim = null; st.state = 'idle'; }
      else { moving = !this._moveAnchor(v.x, v.z, dt); if (!moving) { st.state = 'load'; st.work = 0; } }
    } else if (st.state === 'load') {
      st.work += dt;
      const v = st.victim;
      if (v) {
        const kk = Math.min(1, dt * 6);
        v.g.position.x += (st.x - v.g.position.x) * kk;
        v.g.position.z += (st.z - v.g.position.z) * kk;
        v.g.rotation.order = 'YXZ';
        v.g.rotation.set(-Math.PI / 2, Math.atan2(st.hx, st.hz), 0);
        v.g.position.y = heightAt(st.x, st.z) + 0.95;
      }
      if (st.work >= LOAD_T) { if (v) v.state = 'carried'; st.state = 'toAmbu'; }
    } else if (st.state === 'toAmbu') {
      ambulanceRear(car, this._pt2, 3.4);
      moving = !this._moveAnchor(this._pt2.x, this._pt2.z, dt);
      const v = st.victim;
      if (v) {
        v.g.position.set(st.x, heightAt(st.x, st.z) + 0.95, st.z);
        v.g.rotation.set(-Math.PI / 2, Math.atan2(st.hx, st.hz), 0);
      }
      if (!moving) { st.state = 'unload'; st.work = 0; }
    } else if (st.state === 'unload') {
      st.work += dt;
      if (st.work >= UNLOAD_T) {
        if (!st.victim || this._boardVictim(st.victim)) { st.victim = null; st.state = 'idle'; }
        else st.work = UNLOAD_T;
      }
    }
    this._placeBearers(dt, moving);
    this.stretcher.position.set(st.x, heightAt(st.x, st.z) + 0.85, st.z);
    this.stretcher.rotation.y = Math.atan2(st.hx, st.hz);
  }

  _updateSquad(dt, car) {
    ambulanceRear(car, this._pt, 3.4);
    const rearX = this._pt.x, rearZ = this._pt.z;

    // 1) Sortie échelonnée + pop d'apparition/disparition
    for (const r of this.members) {
      if (r.state === 'wait') {
        r.delay -= dt;
        if (r.delay <= 0) {
          r.g.position.set(rearX, heightAt(rearX, rearZ), rearZ);
          r.g.rotation.set(0, Math.atan2(r.tx - rearX, r.tz - rearZ), 0);
          r.g.scale.setScalar(0.05);
          r.pop = { mode: 'in', t: 0 }; r.hop = { t: 0 };
          r.g.visible = true; r.state = 'exit';
        }
        continue;
      }
      if (r.pop) {
        r.pop.t += dt;
        if (r.pop.mode === 'in') {
          const k = Math.min(1, r.pop.t / 0.3);
          const c1 = 1.70158, c3 = c1 + 1;
          const e = 1 + c3 * Math.pow(k - 1, 3) + c1 * Math.pow(k - 1, 2);
          r.g.scale.setScalar(Math.max(0.05, e));
          if (k >= 1) { r.g.scale.set(1, 1, 1); r.pop = null; }
        } else {
          const k = Math.min(1, r.pop.t / 0.16), e = k * k;
          r.g.scale.set(1 + 0.35 * e, Math.max(0.02, 1 - e), 1 + 0.35 * e);
          if (k >= 1) { r.pop = null; r.g.visible = false; r.g.scale.set(1, 1, 1); r.state = 'aboard'; }
        }
      }
    }

    // 2) Indépendant (membre 2) : escorte les VALIDES
    const ind = this.members[2];
    if (ind.state === 'exit') {
      const arr = this._walk(ind, ind.tx, ind.tz, dt); this._hop(ind, dt);
      if (arr && !ind.hop) ind.state = 'idle';
    } else if (ind.state === 'idle') {
      const v = this.full ? null : this.sys._nearestVictim(ind.g.position.x, ind.g.position.z, false);
      if (v) { v.state = 'assigned'; ind.target = v; ind.state = 'toVictim'; }
      else { ambulanceRear(car, this._pt2, 5, 2.4); this._walk(ind, this._pt2.x, this._pt2.z, dt); }
    } else if (ind.state === 'toVictim') {
      const v = ind.target;
      if (!v || v.state !== 'assigned') { ind.target = null; ind.state = 'idle'; }
      else if (this._walk(ind, v.x, v.z, dt)) { v.state = 'following'; v.follow = ind; ind.state = 'escort'; }
    } else if (ind.state === 'escort') {
      const v = ind.target;
      if (!v) ind.state = 'idle';
      else if (this._walk(ind, rearX, rearZ, dt, RUN) && this._boardVictim(v)) {
        v.follow = null; ind.target = null; ind.state = 'idle';
      }
    } else if (ind.state === 'return') {
      const far = Math.hypot(rearX - ind.g.position.x, rearZ - ind.g.position.z) > ABANDON;
      if (this._walk(ind, rearX, rearZ, dt, RUN) || far) {
        ind.pop = { mode: 'out', t: 0 }; ind.state = 'board';
        if (this.sys.onPoof) this.sys.onPoof(ind.g.position.x, ind.g.position.z);
      }
    }

    // 3) Brancardiers (0,1) : sortie puis unité brancard
    const b0 = this.members[0], b1 = this.members[1];
    for (const r of [b0, b1]) {
      if (r.state === 'exit') {
        const arr = this._walk(r, r.tx, r.tz, dt); this._hop(r, dt);
        if (arr && !r.hop) r.state = 'bearer';
      } else if (r.state === 'return') {
        const far = Math.hypot(rearX - r.g.position.x, rearZ - r.g.position.z) > ABANDON;
        if (this._walk(r, rearX, rearZ, dt, RUN) || far) {
          r.pop = { mode: 'out', t: 0 }; r.state = 'board';
          if (this.sys.onPoof) this.sys.onPoof(r.g.position.x, r.g.position.z);
        }
      }
    }
    if (b0.state === 'bearer' && b1.state === 'bearer') {
      if (!this.st.out) {
        this.st.x = (b0.g.position.x + b1.g.position.x) / 2;
        this.st.z = (b0.g.position.z + b1.g.position.z) / 2;
        this.st.out = true; this.stretcher.visible = true;
      }
      this._stretcherIA(dt, car, rearX, rearZ);
    } else {
      this.stretcher.visible = false;
    }

    // 4) Rappel terminé : tout le monde à bord
    if (this.state === 'recall') {
      let n = 0; for (const r of this.members) if (r.state === 'aboard') n++;
      if (n === 3) { this.state = 'in'; this.st.out = false; this.stretcher.visible = false; }
    }
  }
}

export class RescueSystem {
  constructor(scene) {
    this.scene = scene;
    this.victims = [];         // { g, x, z, injured, state, village }
    this.tent = null;          // { g, x, z }
    this.onBoard = null;       // (à bord, capacité, en attente) - branché par main.js
    this._activated = new Set(); // clés de villages déjà évacués (vz arrondi)
    this._check = 0;
    this.saved = 0;            // total déposé au poste médical (monde)
    this._drop = 0;            // avancement du déchargement à la tente
    this.onPoof = null;        // hook pouf (branché par main.js)
    this.onDropped = null;     // hook « victimes déposées » (radio, son)
    this._crowd = [];          // rescapés visibles autour de la tente

    // Escouades : [0] = celle du joueur, les suivantes créées à la demande
    // pour les escortes en ambulance (voir squadFor). Le MONDE ci-dessus est
    // partagé : toutes puisent dans les mêmes victimes et alimentent le même
    // total sauvé.
    this.squads = [new RescueSquad(scene, this)];
  }

  // Escouade d'une escorte (index de renfort), créée au premier besoin
  squadFor(i) {
    const k = i + 1;
    while (this.squads.length <= k) this.squads.push(new RescueSquad(this.scene, this));
    return this.squads[k];
  }

  // --- Délégation vers l'escouade du JOUEUR (API historique inchangée) ---
  get squad() { return this.squads[0]; }
  get deployed() { return this.squad.deployed; }
  get full() { return this.squad.full; }
  get aboard() { return this.squad.aboard; }
  get capacity() { return this.squad.capacity; }
  doorOpen() { return this.squad.doorOpen(); }
  toggle(car) { return this.squad.toggle(car); }
  deploy(car) { return this.squad.deploy(car); }
  recall(car) { return this.squad.recall(car); }
  instantBoard() { return this.squad.instantBoard(); }

  // Compte des victimes encore à évacuer (HUD)
  get waiting() {
    let n = 0;
    for (const v of this.victims) if (v.state === 'waiting') n++;
    return n;
  }

  // Un feu est-il assez proche d'un village pas encore évacué ? Si oui, on
  // peuple le village de victimes et on plante le poste médical plus loin.
  update(dt, fire, car) {
    // Détection de menace (throttlée) : peuple les villages menacés
    this._check -= dt;
    if (this._check <= 0) {
      this._check = CHECK_EVERY;
      if (fire && fire.active.size > 0) {
        const seen = new Set();
        for (const c of fire.active) {
          const key = `${Math.round(c.x / 120)},${Math.round(c.z / 120)}`;
          if (seen.has(key)) continue;
          seen.add(key);
          for (const v of villagesNear(c.x, c.z, THREAT_R)) {
            const vk = Math.round(v.vz);
            if (this._activated.has(vk)) continue;
            this._activated.add(vk);
            this._evacuate(v, car);
          }
        }
      }
    }
    // IA de l'escouade du joueur + suivi des victimes prises en charge
    this.squad.update(dt, car);
    this._updateVictims(dt);
    this._updateDrop(dt, car);
  }

  // Total embarqué dans TOUTE l'unité (joueur + escortes en ambulance)
  get aboardAll() {
    let n = 0;
    for (const s of this.squads) n += s.aboard;
    return n;
  }

  // Déchargement au POSTE MÉDICAL : il suffit d'amener l'ambulance près de la
  // tente et de s'y arrêter. Les escortes en ambulance suivent le joueur, donc
  // elles sont sur place : TOUTE l'unité se décharge d'un coup (une escorte ne
  // se rend jamais au poste toute seule).
  _updateDrop(dt, car) {
    if (!this.tent || this.aboardAll <= 0 || !car || car.model !== 'ambu') { this._drop = 0; return; }
    const d = Math.hypot(car.pos.x - this.tent.x, car.pos.z - this.tent.z);
    if (d > DROP_R || Math.abs(car.speed) > DROP_V) { this._drop = 0; return; }
    this._drop += dt;
    if (this._drop < DROP_T) return;
    this._drop = 0;
    const n = this.aboardAll;
    this.saved += n;
    for (const s of this.squads) s.aboard = 0;
    this._spawnCrowd(n);
    if (this.onDropped) this.onDropped(n, this.saved);
  }

  // Rescapés visibles autour de la tente : récompense visuelle du dépôt
  _spawnCrowd(n) {
    const t = this.tent;
    for (let i = 0; i < n && this._crowd.length < 8; i++) {
      const civ = buildCivilian(Math.random);
      const a = Math.random() * Math.PI * 2;
      const r = 4.5 + Math.random() * 3;
      const x = t.x + Math.cos(a) * r, z = t.z + Math.sin(a) * r;
      civ.g.position.set(x, heightAt(x, z), z);
      civ.g.rotation.y = Math.atan2(t.x - x, t.z - z); // tournés vers la tente
      this.scene.add(civ.g);
      this._crowd.push(civ.g);
    }
  }

  // Victime waiting/injured la plus proche d'un point, non encore assignée
  _nearestVictim(x, z, injured) {
    let best = Infinity, bv = null;
    for (const v of this.victims) {
      if (v.state !== 'waiting' || v.injured !== injured) continue;
      const d = (v.x - x) ** 2 + (v.z - z) ** 2;
      if (d < best) { best = d; bv = v; }
    }
    return bv;
  }

  // Suivi des victimes VALIDES qui marchent derrière leur secouriste
  _updateVictims(dt) {
    for (const v of this.victims) {
      if (v.state !== 'following' || !v.follow) continue;
      const f = v.follow;
      // se placer ~1,4 m derrière le secouriste (dans son dos)
      const bx = f.g.position.x - Math.sin(f.g.rotation.y) * 1.4;
      const bz = f.g.position.z - Math.cos(f.g.rotation.y) * 1.4;
      const dx = bx - v.g.position.x, dz = bz - v.g.position.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.5) {
        const step = Math.min(dist, WALK * dt);
        v.g.position.x += (dx / dist) * step;
        v.g.position.z += (dz / dist) * step;
        v.g.position.y = heightAt(v.g.position.x, v.g.position.z);
        v.g.rotation.y = Math.atan2(dx, dz);
        v._ph = (v._ph || 0) + dt * WALK * 2.4;
        const sw = Math.sin(v._ph) * 0.5;
        v.legs[0].rotation.x = sw; v.legs[1].rotation.x = -sw;
        v.arms[0].rotation.x = -sw * 0.4; v.arms[1].rotation.x = sw * 0.4;
      }
    }
  }

  _evacuate(v, car) {
    const rng = mulberry(0x5e11 ^ (Math.round(v.vz) * 2654435761));
    const n = PER_VILLAGE[0] + ((rng() * (PER_VILLAGE[1] - PER_VILLAGE[0] + 1)) | 0);
    // Victimes réparties sur les pas-de-porte des maisons du village
    for (let i = 0; i < n && v.houses.length; i++) {
      const h = v.houses[(rng() * v.houses.length) | 0];
      const injured = rng() < 0.4;
      const ang = rng() * Math.PI * 2;
      const rad = 2.5 + rng() * 2.5;
      const x = h.x + Math.cos(ang) * rad;
      const z = h.z + Math.sin(ang) * rad;
      const civ = buildCivilian(() => rng());
      const yaw = rng() * Math.PI * 2;
      civ.g.position.set(x, heightAt(x, z), z);
      if (injured) {
        // Blessé : allongé sur le DOS. Ordre YXZ → le cap (yaw) est appliqué
        // AVANT la bascule -90° : la victime est bien à plat, orientée au sol,
        // et non debout de travers. Surélevée du demi-corps couché.
        civ.g.rotation.order = 'YXZ';
        civ.g.rotation.set(-Math.PI / 2, yaw, 0);
        civ.g.position.y = heightAt(x, z) + 0.3;
        civ.arms[0].rotation.x = 0.2; civ.arms[1].rotation.x = 0.2; // bras repliés sur le corps
      } else {
        civ.g.rotation.y = yaw;
      }
      this.scene.add(civ.g);
      this.victims.push({ g: civ.g, legs: civ.legs, arms: civ.arms, x, z, injured, state: 'waiting', v });
    }
    if (!this.tent) this._spawnTent(v);
  }

  // Poste médical : sur le bord de la route principale, plus loin le long de
  // celle-ci (au-delà du village, dans le sens des z croissants)
  _spawnTent(v) {
    // Emplacement DÉTERMINISTE, connu du terrain : celui-ci y a déjà nivelé et
    // dégagé une aire de terre battue, reliée à la chaussée par un chemin.
    // Tiré au hasard, la tente se plantait au milieu du blé.
    const s = tentSite(v);
    const tz = s.z, tx = s.x, side = v.side;
    const g = buildTent();
    g.position.set(tx, heightAt(tx, tz), tz);
    // Ouverture (+z local) tournée vers la route (vers -side en x)
    g.rotation.y = side > 0 ? -Math.PI / 2 : Math.PI / 2;
    this.scene.add(g);
    this.tent = { g, x: tx, z: tz };
  }

  // DEV : force une évacuation immédiate du village le plus proche (test)
  devSpawn(x, z, car) {
    const vs = villagesNear(x, z, 2000);
    if (!vs.length) return false;
    let best = vs[0], bd = Infinity;
    for (const v of vs) { const d = Math.hypot(v.vx - x, v.vz - z); if (d < bd) { bd = d; best = v; } }
    const vk = Math.round(best.vz);
    if (this._activated.has(vk)) return false;
    this._activated.add(vk);
    this._evacuate(best, car);
    return true;
  }
}

// PRNG local (mulberry32) pour un peuplement déterministe par village
function mulberry(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
