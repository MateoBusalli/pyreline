import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { heightAt } from './terrain.js';
import { BOMB_CARRY } from './water.js';

// Canadair CL-415 medium-poly : coque d'hydravion à redan et rails anti-embruns,
// aile haute sur pylône, deux turbopropulseurs sur l'extrados à hélices
// quadripales, empennage cruciforme à finlets, flotteurs d'extrémité d'aile,
// feux de navigation et beacon clignotant, livrée jaune/rouge. Même facture
// que le camion : RoundedBox chanfreinés, flat shading. Repère : +Z avant, +Y haut.

function buildCanadair() {
  const g = new THREE.Group();
  const M = (color, o = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.55, ...o });
  const yellow = M('#f4c216', { roughness: 0.45 });
  const red = M('#d8262c', { roughness: 0.5 });
  const dark = M('#23262b', { roughness: 0.8 });
  const glass = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.15 });
  const steel = M('#9aa0a8', { roughness: 0.4, metalness: 0.5 });
  const white = M('#eef1f3', { roughness: 0.45 });
  const beaconMat = M('#ff3b30', { emissive: '#ff2015', emissiveIntensity: 1.6, roughness: 0.3 });
  const navL = M('#e23b2f', { emissive: '#c41f14', emissiveIntensity: 0.9 });
  const navR = M('#38c95e', { emissive: '#1da844', emissiveIntensity: 0.9 });
  const lens = M('#fff6d9', { emissive: '#fff0c0', emissiveIntensity: 0.55 });
  const whiteLens = M('#f2f5f7', { emissive: '#dfe7ec', emissiveIntensity: 0.6 });
  const blurMat = new THREE.MeshBasicMaterial({
    color: '#c8ccd2', transparent: true, opacity: 0.13,
    side: THREE.DoubleSide, depthWrite: false,
  });

  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const rbox = (w, h, d, r = 0.1) => new RoundedBoxGeometry(w, h, d, 2, r);
  // Cylindre le long de Z : r0 = rayon côté avant (+Z), r1 = côté arrière
  const cylZ = (r0, r1, h, s = 12) => { const c = new THREE.CylinderGeometry(r0, r1, h, s); c.rotateX(Math.PI / 2); return c; };
  const cylY = (r, h, s = 10) => new THREE.CylinderGeometry(r, r, h, s);
  const cylX = (r, h, s = 8) => { const c = new THREE.CylinderGeometry(r, r, h, s); c.rotateZ(Math.PI / 2); return c; };
  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    g.add(m);
    return m;
  };

  // ===== FUSELAGE-COQUE =====
  add(rbox(1.75, 2.0, 6.8, 0.28), yellow, 0, 0, 0.6);               // caisse principale
  add(rbox(1.5, 1.6, 1.8, 0.32), yellow, 0, -0.1, 4.7);             // nez
  add(rbox(1.0, 1.05, 0.6, 0.28), yellow, 0, -0.2, 5.7);            // pointe avant
  add(rbox(1.15, 1.3, 3.4, 0.26), yellow, 0, 0.42, -4.3, [-0.13, 0, 0]); // arrière effilé qui remonte
  // Coque marine rouge : fond + quille avant + REDAN (marche) + remontée arrière
  add(rbox(1.6, 0.42, 6.4, 0.1), red, 0, -0.98, 0.8, null, false);
  add(box(1.5, 0.3, 2.4), red, 0, -1.06, 3.2, [0.09, 0, 0], false);
  add(box(1.55, 0.24, 0.6), red, 0, -1.1, -0.35, null, false);      // redan
  add(box(1.5, 0.3, 3.4), red, 0, -0.9, -1.9, [-0.15, 0, 0], false);
  // Rails anti-embruns le long des bouchains
  for (const sx of [-1, 1]) add(box(0.06, 0.1, 4.0), red, sx * 0.82, -0.75, 2.0, null, false);
  // Cheatline rouge + hublots ronds
  for (const sx of [-1, 1]) {
    add(box(0.03, 0.36, 6.2), red, sx * 0.89, 0.26, 0.9, null, false);
    for (let i = 0; i < 5; i++) add(cylX(0.13, 0.06), dark, sx * 0.89, 0.72, 2.2 - i * 0.85, null, false);
  }

  // ===== COCKPIT =====
  add(box(1.35, 0.62, 0.08), glass, 0, 0.68, 4.75, [-0.5, 0, 0], false); // pare-brise incliné
  add(box(0.07, 0.6, 0.12), yellow, 0, 0.68, 4.77, [-0.5, 0, 0], false); // montant central
  for (const sx of [-1, 1]) {
    add(box(0.06, 0.42, 0.9), glass, sx * 0.73, 0.55, 4.15, null, false); // vitres latérales
    add(cylZ(0.02, 0.02, 0.6, 6), steel, sx * 0.5, 0.15, 5.9, null, false); // pitots
  }
  for (const sx of [-1, 1]) add(box(0.18, 0.14, 0.06), lens, sx * 0.32, -0.15, 6.0, null, false); // phares
  // Antennes de spine
  add(box(0.05, 0.32, 0.4), white, 0, 1.15, 3.4, [0.3, 0, 0], false);
  add(box(0.05, 0.28, 0.35), white, 0, 1.12, -1.8, [-0.3, 0, 0], false);

  // ===== AILE HAUTE SUR PYLÔNE =====
  add(rbox(1.05, 0.6, 2.1, 0.15), yellow, 0, 1.2, 0.4);
  add(rbox(15.2, 0.28, 2.35, 0.1), yellow, 0, 1.58, 0.4);
  for (const sx of [-1, 1]) {
    add(box(1.35, 0.3, 2.37), red, sx * 6.95, 1.58, 0.4);            // saumons rouges
    add(box(0.14, 0.12, 0.3), sx < 0 ? navL : navR, sx * 7.55, 1.58, 1.0, null, false); // feux de nav
    // Carénages de vérins de volets sous le bord de fuite
    for (let i = 0; i < 3; i++) add(box(0.16, 0.22, 0.85), yellow, sx * (1.8 + i * 1.6), 1.42, -0.5, null, false);
    // Flotteurs d'extrémité d'aile sur contrefiches en V
    add(rbox(0.44, 0.55, 1.9, 0.15), red, sx * 6.7, 0.75, 0.4);
    add(cylY(0.045, 0.6, 6), steel, sx * 6.85, 1.15, 0.4, [0, 0, sx * 0.28], false);
    add(cylY(0.045, 0.6, 6), steel, sx * 6.55, 1.15, 0.4, [0, 0, -sx * 0.28], false);
  }

  // ===== MOTEURS sur l'extrados : nacelles, échappements, hélices quadripales =====
  const props = [];
  for (const sx of [-1, 1]) {
    add(cylZ(0.46, 0.4, 2.7, 12), yellow, sx * 2.6, 2.1, 1.5);
    add(cylZ(0.47, 0.47, 0.25, 12), dark, sx * 2.6, 2.1, 2.9, null, false); // anneau de capot
    add(cylZ(0.08, 0.08, 0.5, 6), steel, sx * 3.02, 2.25, 0.8, null, false); // échappement
    const spinner = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.55, 10), red);
    spinner.rotation.x = Math.PI / 2;
    spinner.position.set(sx * 2.6, 2.1, 3.25);
    spinner.castShadow = true;
    g.add(spinner);
    const prop = new THREE.Group();
    prop.position.set(sx * 2.6, 2.1, 3.0);
    for (let b = 0; b < 4; b++) {
      const blade = new THREE.Mesh(box(0.13, 1.3, 0.055), dark);
      blade.position.y = 0.7;
      blade.rotation.y = 0.32; // calage des pales
      blade.castShadow = true;
      const holder = new THREE.Group();
      holder.rotation.z = (b / 4) * Math.PI * 2;
      holder.add(blade);
      prop.add(holder);
    }
    // Disque de flou d'hélice
    const disc = new THREE.Mesh(new THREE.CircleGeometry(1.45, 22), blurMat);
    prop.add(disc);
    g.add(prop);
    props.push(prop);
  }

  // ===== EMPENNAGE CRUCIFORME : dérive en flèche, gouvernail rouge, finlets =====
  add(box(0.2, 2.8, 1.5), yellow, 0, 2.3, -5.3, [0.32, 0, 0]);      // dérive
  add(box(0.13, 2.4, 0.55), red, 0, 2.35, -6.05, [0.32, 0, 0]);     // gouvernail
  add(box(0.24, 0.55, 1.5), red, 0, 3.55, -5.75, [0.32, 0, 0]);     // tête de dérive
  add(rbox(5.4, 0.16, 1.35, 0.06), yellow, 0, 3.75, -5.85);         // plan horizontal haut
  add(cylZ(0.15, 0.09, 1.1, 8), yellow, 0, 3.75, -5.1, null, false); // carénage de jonction
  for (const sx of [-1, 1]) {
    add(box(0.75, 0.18, 1.37), red, sx * 2.35, 3.75, -5.85);        // bouts rouges
    add(box(0.08, 0.7, 1.0), yellow, sx * 2.6, 3.75, -5.85);        // finlets
  }
  add(cylY(0.09, 0.2, 6), beaconMat, 0, 3.95, -5.6, null, false); // beacon
  add(box(0.1, 0.1, 0.16), whiteLens, 0, 3.6, -6.45, null, false);  // feu blanc de queue

  // ===== SPONSONS + PORTES DE LARGAGE (2×2 panneaux) =====
  for (const sx of [-1, 1]) add(rbox(0.85, 0.5, 2.5, 0.15), yellow, sx * 1.2, -0.55, 0.7);
  const hatches = [];
  for (const sx of [-1, 1]) {
    add(box(0.5, 0.06, 0.85), dark, sx * 0.45, -1.24, 1.15, null, false);
    add(box(0.5, 0.06, 0.85), dark, sx * 0.45, -1.24, 0.15, null, false);
    const h = new THREE.Object3D();
    h.position.set(sx * 0.45, -1.3, 0.6);
    g.add(h);
    hatches.push(h);
  }

  return { mesh: g, props, hatches, beaconMat };
}

// --- Bande de largage : couloir translucide crème aux bords fondus, chevrons
// orange qui défilent dans le sens du passage. Grille fine (5 colonnes ×
// 60 rangées) qui épouse le relief : plus de terrain qui perce la bande ---
const MARK_SEGS = 60;
const MARK_COLS = 4; // 5 sommets en travers
const MARK_W = 6.5;

function makeStripeTexture() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const ctx = c.getContext('2d');
  // Bande crème translucide, fondue sur les bords (v = travers de la bande)
  const g = ctx.createLinearGradient(0, 0, 0, 64);
  g.addColorStop(0, 'rgba(255, 240, 214, 0)');
  g.addColorStop(0.22, 'rgba(255, 240, 214, 0.55)');
  g.addColorStop(0.5, 'rgba(255, 240, 214, 0.6)');
  g.addColorStop(0.78, 'rgba(255, 240, 214, 0.55)');
  g.addColorStop(1, 'rgba(255, 240, 214, 0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 128, 64);
  // Chevron orange pointant vers +u (le sens où l'avion passera)
  ctx.strokeStyle = 'rgba(232, 100, 31, 0.95)';
  ctx.lineWidth = 11;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.beginPath();
  ctx.moveTo(42, 13);
  ctx.lineTo(82, 32);
  ctx.lineTo(42, 51);
  ctx.stroke();
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class DropMarker {
  constructor(scene) {
    const vpr = MARK_COLS + 1; // sommets par rangée
    const count = (MARK_SEGS + 1) * vpr;
    const geo = new THREE.BufferGeometry();
    this.positions = new Float32Array(count * 3);
    this.uvs = new Float32Array(count * 2);
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('uv', new THREE.BufferAttribute(this.uvs, 2).setUsage(THREE.DynamicDrawUsage));
    // Normales vers le haut OBLIGATOIRES : la passe d'occlusion ambiante rend
    // toute la scène avec un matériau de normales - sans cet attribut elle
    // produit du NaN et le ruban s'affichait en rectangle noir.
    const normals = new Float32Array(count * 3);
    for (let i = 1; i < normals.length; i += 3) normals[i] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    const idx = [];
    for (let i = 0; i < MARK_SEGS; i++) {
      for (let c = 0; c < MARK_COLS; c++) {
        const a = i * vpr + c;
        const b = a + vpr;
        idx.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    geo.setIndex(idx);
    this.mat = new THREE.MeshBasicMaterial({
      map: makeStripeTexture(), transparent: true,
      side: THREE.DoubleSide, depthWrite: false, depthTest: false,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    // Toujours visible : la ligne de largage se lit À TRAVERS flammes et fumée
    this.mesh.renderOrder = 998;
    this.mesh.visible = false;
    scene.add(this.mesh);
  }

  show(a, b, time, width = MARK_W) {
    const vpr = MARK_COLS + 1;
    const dx = b.x - a.x, dz = b.z - a.z;
    const len = Math.hypot(dx, dz) || 1;
    const px = (-dz / len) * (width / 2);
    const pz = (dx / len) * (width / 2);
    for (let i = 0; i <= MARK_SEGS; i++) {
      const t = i / MARK_SEGS;
      const x = a.x + dx * t;
      const z = a.z + dz * t;
      const u = (t * len) / 9; // un chevron ≈ 9 m au sol
      for (let c = 0; c <= MARK_COLS; c++) {
        const f = (c / MARK_COLS) * 2 - 1; // -1 (gauche) .. +1 (droite)
        const vx = x + px * f;
        const vz = z + pz * f;
        const v = (i * vpr + c) * 3;
        this.positions[v] = vx;
        this.positions[v + 1] = heightAt(vx, vz) + 0.55;
        this.positions[v + 2] = vz;
        const uvI = (i * vpr + c) * 2;
        this.uvs[uvI] = u;
        this.uvs[uvI + 1] = c / MARK_COLS;
      }
    }
    this.mesh.geometry.attributes.position.needsUpdate = true;
    this.mesh.geometry.attributes.uv.needsUpdate = true;
    // Les chevrons défilent vers la fin de ligne + légère pulsation
    this.mat.map.offset.x = -time * 0.5;
    this.mat.opacity = 0.9 + Math.sin(time * 4) * 0.1;
    this.mesh.visible = true;
  }

  hide() {
    this.mesh.visible = false;
  }
}

// --- L'avion lui-même : approche depuis le brouillard, largage, dégagement ---
const SPEED = 55;        // vitesse de vol (m/s)
const CRUISE_ALT = 60;   // garde-sol en croisière
const DROP_ALT = 26;     // garde-sol pendant le largage
const APPROACH = 520;    // distance de spawn avant la ligne (au-delà du brouillard)
const EXIT = 560;        // distance de dégagement après la ligne
// Avance balistique : l'eau conserve une part de la vitesse de l'avion et
// tombe pendant ~1,5 s (vitesse verticale initiale comprise) - on largue donc
// EN AMONT pour qu'elle atterrisse exactement sur la ligne tracée.
const BOMB_VY0 = 4.25; // vitesse verticale initiale moyenne des paquets d'eau
const FALL_T = (Math.sqrt(BOMB_VY0 * BOMB_VY0 + 2 * 16 * (DROP_ALT - 1)) - BOMB_VY0) / 16;
const LEAD = BOMB_CARRY * SPEED * FALL_T;

// Fantôme réseau : le Canadair d'un ÉQUIPIER, posé par interpolation (voir
// net.js) - hélices, beacon et assiette rejoués localement, l'assiette étant
// déduite du mouvement (tangage sur la vitesse verticale, roulis sur le taux
// de virage). L'eau du largage est émise en COSMÉTIQUE (remote) : l'effet
// sur le feu est porté par la machine de l'équipier.
export class CanadairGhost {
  constructor(scene) {
    const { mesh, props, hatches, beaconMat } = buildCanadair();
    this.mesh = mesh;
    this.mesh.visible = false;
    this.mesh.rotation.order = 'YXZ';
    scene.add(mesh);
    this.props = props;
    this.hatches = hatches;
    this.beaconMat = beaconMat;
    this.time = Math.random() * 10;
    this._roll = 0;
    this._lastYaw = null;
    this._v = new THREE.Vector3();
    this._hp = new THREE.Vector3();
  }

  // p : {x, y, z, h, vx, vy, vz, drop} - position/cap interpolés, vitesses
  // déduites de la pente entre snapshots (pour l'assiette et l'élan de l'eau)
  pose(dt, p, water) {
    this.time += dt;
    this.mesh.visible = true;
    for (const pr of this.props) pr.rotation.z += 46 * dt;
    this.beaconMat.emissiveIntensity = Math.sin(this.time * 6.5) > 0.25 ? 2.4 : 0.2;
    const yawRate = this._lastYaw === null || dt <= 0 ? 0
      : Math.max(-0.4, Math.min(0.4, ((p.h - this._lastYaw + Math.PI * 3) % (Math.PI * 2) - Math.PI) / dt));
    this._lastYaw = p.h;
    this.mesh.position.set(p.x, p.y, p.z);
    this.mesh.rotation.y = p.h;
    const pitch = Math.atan2(p.vy, SPEED);
    this.mesh.rotation.x += (-pitch * 0.85 - this.mesh.rotation.x) * Math.min(1, dt * 3);
    this._roll += (-yawRate * 1.9 - this._roll) * Math.min(1, dt * 1.8);
    this.mesh.rotation.z = this._roll;
    if (p.drop && water) {
      this._v.set(p.vx, 0, p.vz);
      for (const h of this.hatches) {
        h.getWorldPosition(this._hp);
        water.emitBomb(this._hp, this._v, dt * 0.5, true);
      }
    }
  }

  hide() {
    this.mesh.visible = false;
    this._lastYaw = null;
    this._roll = 0;
  }
}

export class Canadair {
  constructor(scene) {
    const { mesh, props, hatches, beaconMat } = buildCanadair();
    this.mesh = mesh;
    this.mesh.visible = false;
    scene.add(mesh);
    this.props = props;
    this.hatches = hatches;
    this.beaconMat = beaconMat; // feu anticollision clignotant
    this.state = 'idle';
    this.stateTime = 0;
    this.time = 0;
    this.cooldown = 0;      // temps avant de pouvoir commander une nouvelle frappe
    this.cooldownTime = 25; // durée du rechargement (réglable dans les paramètres)
    this.pos = new THREE.Vector3();
    this.dir = new THREE.Vector3();
    this.start = new THREE.Vector3();
    this.lineLen = 0;
    this.s = 0; // distance parcourue le long de la trajectoire (0 = début de ligne)
    this._targetY = 0; // consigne d'altitude FILTRÉE (vol sans à-coups)
    this._vy = 0;      // vitesse verticale amortie (montées/descentes en S)
    this._roll = 0;    // roulis lissé
    this._exitSide = 1; // côté du virage de dégagement
    this._v = new THREE.Vector3();
    this._hp = new THREE.Vector3();
  }

  get busy() {
    return this.state !== 'idle';
  }

  get ready() {
    return this.state === 'idle' && this.cooldown <= 0;
  }

  // Temps estimé avant que la première eau touche le sol (s)
  get strikeEta() {
    if (this.state === 'inbound') return (-LEAD - this.s) / SPEED + FALL_T;
    if (this.state === 'dropping') return Math.max(0, FALL_T - this.stateTime);
    return 0;
  }

  // Commande un largage le long de la ligne a → b. Refuse si déjà en vol ou
  // en rechargement. extraApproach recule le point de départ : sert au 2e
  // avion d'un passage double pour arriver quelques secondes après le 1er.
  requestDrop(a, b, extraApproach = 0) {
    if (!this.ready) return false;
    this.dir.set(b.x - a.x, 0, b.z - a.z);
    this.lineLen = this.dir.length();
    if (this.lineLen < 1) return false;
    this.dir.divideScalar(this.lineLen);
    this.start.copy(a);
    this.s = -APPROACH - extraApproach;
    this.pos.set(
      a.x + this.dir.x * this.s,
      heightAt(a.x + this.dir.x * this.s, a.z + this.dir.z * this.s) + CRUISE_ALT,
      a.z + this.dir.z * this.s
    );
    this._targetY = this.pos.y;
    this._vy = 0;
    this._roll = 0;
    this._exitSide = Math.random() < 0.5 ? -1 : 1;
    this.time = Math.random() * 10; // désynchronise beacon et flottement
    this.mesh.rotation.order = 'YXZ';
    this.mesh.rotation.set(0, Math.atan2(this.dir.x, this.dir.z), 0);
    this.mesh.visible = true;
    this._setState('inbound');
    return true;
  }

  _setState(s) {
    this.state = s;
    this.stateTime = 0;
  }

  update(dt, water) {
    if (this.cooldown > 0) this.cooldown -= dt;
    if (this.state === 'idle') return;
    this.stateTime += dt;
    this.time += dt;
    for (const p of this.props) p.rotation.z += 46 * dt;
    // Feu anticollision : éclats rouges brefs
    this.beaconMat.emissiveIntensity = Math.sin(this.time * 6.5) > 0.25 ? 2.4 : 0.2;

    // Virage de dégagement : une fois la ligne larguée, l'avion s'incline et
    // s'écarte de l'axe en montée (taux de virage qui s'installe en douceur)
    let yawRate = 0;
    if (this.state === 'outbound' && this.stateTime > 0.8) {
      yawRate = this._exitSide * Math.min(0.28, (this.stateTime - 0.8) * 0.14);
      const a = yawRate * dt;
      const ca = Math.cos(a), sa = Math.sin(a);
      const dx = this.dir.x * ca + this.dir.z * sa;
      this.dir.z = -this.dir.x * sa + this.dir.z * ca;
      this.dir.x = dx;
    }

    // Avance le long de la trajectoire (rectiligne pendant la passe)
    this.s += SPEED * dt;
    this.pos.x += this.dir.x * SPEED * dt;
    this.pos.z += this.dir.z * SPEED * dt;

    // Garde-sol : on regarde le terrain devant pour monter avant les crêtes
    const g0 = heightAt(this.pos.x, this.pos.z);
    const g1 = heightAt(this.pos.x + this.dir.x * 70, this.pos.z + this.dir.z * 70);
    const g2 = heightAt(this.pos.x + this.dir.x * 160, this.pos.z + this.dir.z * 160);
    // Descente entamée bien avant la fenêtre de largage : l'avion doit être
    // DÉJÀ à l'altitude de largage quand elle s'ouvre (sinon l'eau, lâchée de
    // plus haut, porte plus loin et rate la ligne)
    const onRun = this.s > -LEAD - 220 && this.s < this.lineLen - LEAD + 20;
    // Consigne FILTRÉE : les échantillons bruts de heightAt embarquent le
    // micro-relief (±1 m tous les ~25 m) et le max() saute d'un échantillon à
    // l'autre - suivis tels quels, ils secouaient l'avion. Le filtre (τ ≈ 0,7 s)
    // gomme ces tressautements sans rater les vraies crêtes, bien plus larges.
    const rawY = Math.max(g0, g1, g2) + (onRun ? DROP_ALT : CRUISE_ALT);
    this._targetY += (rawY - this._targetY) * Math.min(1, dt * 1.5);
    // Vitesse verticale AMORTIE : montées/descentes en S, sans cassures aux
    // changements de consigne (l'ancien limiteur de pente créait des coudes)
    const vyWant = Math.max(-12, Math.min(22, (this._targetY - this.pos.y) * 1.1));
    this._vy += (vyWant - this._vy) * Math.min(1, dt * 2.0);
    this.pos.y += this._vy * dt;

    // Assiette : cabre/pique sur la vitesse verticale réelle, roulis dans le
    // virage de dégagement + infime flottement d'air
    this.mesh.position.copy(this.pos);
    this.mesh.rotation.y = Math.atan2(this.dir.x, this.dir.z);
    const pitch = Math.atan2(this._vy, SPEED);
    this.mesh.rotation.x += (-pitch * 0.85 - this.mesh.rotation.x) * Math.min(1, dt * 3);
    const rollT = -yawRate * 1.9 + Math.sin(this.time * 0.9) * 0.02;
    this._roll += (rollT - this._roll) * Math.min(1, dt * 1.8);
    this.mesh.rotation.z = this._roll;

    // Transitions et largage (fenêtre décalée de LEAD en amont de la ligne)
    if (this.state === 'inbound' && this.s >= -LEAD) this._setState('dropping');
    if (this.state === 'dropping') {
      if (this.s >= this.lineLen - LEAD) this._setState('outbound');
      else {
        this._v.copy(this.dir).multiplyScalar(SPEED);
        for (const h of this.hatches) {
          h.getWorldPosition(this._hp);
          water.emitBomb(this._hp, this._v, dt * 0.5); // débit partagé entre les 2 portes
        }
      }
    }
    if (this.state === 'outbound' && this.s > this.lineLen + EXIT) {
      this.mesh.visible = false;
      this._setState('idle');
      this.cooldown = this.cooldownTime; // rechargement avant la prochaine frappe
    }
  }
}
