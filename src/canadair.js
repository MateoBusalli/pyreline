import * as THREE from 'three';
import { heightAt } from './terrain.js';
import { BOMB_CARRY } from './water.js';

// Canadair CL-415 stylisé : coque d'hydravion à redan, aile haute sur pylône,
// deux turbopropulseurs à hélices tournantes, empennage cruciforme, flotteurs
// d'extrémité d'aile, livrée jaune/rouge. Même facture que le camion :
// volumes chanfreinés, flat shading. Repère : +Z avant, +Y haut.

function buildCanadair() {
  const g = new THREE.Group();
  const M = (color, o = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.55, ...o });
  const yellow = M('#f4c216', { roughness: 0.45 });
  const red = M('#d8262c', { roughness: 0.5 });
  const dark = M('#23262b', { roughness: 0.8 });
  const glass = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.15 });
  const steel = M('#9aa0a8', { roughness: 0.4, metalness: 0.5 });

  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const rbox = (w, h, d, r = 0.08) => {
    const geo = new THREE.BoxGeometry(w, h, d, 2, 2, 2);
    return geo; // volumes nets : le chanfrein visuel vient du flat shading
  };
  const cylZ = (r, h, s = 12) => { const c = new THREE.CylinderGeometry(r, r, h, s); c.rotateX(Math.PI / 2); return c; };
  const cylY = (r, h, s = 10) => new THREE.CylinderGeometry(r, r, h, s);
  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    g.add(m);
    return m;
  };

  // ===== FUSELAGE-COQUE =====
  add(rbox(1.7, 1.9, 6.4), yellow, 0, 0, 0.6);                    // caisse principale
  add(rbox(1.5, 1.5, 1.8), yellow, 0, -0.1, 4.5);                 // nez
  add(rbox(1.15, 1.15, 2.8), yellow, 0, 0.35, -3.9, [-0.12, 0, 0]); // arrière effilé qui remonte
  // Coque marine rouge : fond plat + quille avant + redan arrière
  add(box(1.6, 0.35, 6.2), red, 0, -0.95, 0.7, null, false);
  add(box(1.6, 0.3, 2.6), red, 0, -1.06, 2.9, [0.08, 0, 0], false);
  add(box(1.6, 0.3, 3.4), red, 0, -0.92, -1.6, [-0.14, 0, 0], false);
  // Cheatline rouge le long des flancs
  for (const sx of [-1, 1]) {
    add(box(0.03, 0.3, 5.6), red, sx * 0.87, 0.28, 0.9, null, false);
    // Hublots
    for (let i = 0; i < 4; i++) add(box(0.03, 0.24, 0.24), dark, sx * 0.88, 0.62, 2.0 - i * 0.9, null, false);
  }

  // ===== COCKPIT =====
  add(box(1.3, 0.52, 0.08), glass, 0, 0.74, 4.28, [-0.48, 0, 0], false); // pare-brise incliné
  add(box(0.07, 0.5, 0.1), yellow, 0, 0.74, 4.3, [-0.48, 0, 0], false); // montant central
  for (const sx of [-1, 1]) {
    add(box(0.05, 0.34, 0.7), glass, sx * 0.74, 0.62, 3.85, null, false); // vitres latérales
  }
  add(cylZ(0.02, 0.5, 6), steel, 0.4, 0.3, 5.4, null, false); // pitot

  // ===== AILE HAUTE SUR PYLÔNE =====
  add(rbox(1.0, 0.55, 1.8), yellow, 0, 1.12, 0.5);
  add(rbox(14.6, 0.26, 2.1), yellow, 0, 1.48, 0.5);
  for (const sx of [-1, 1]) {
    add(box(1.4, 0.28, 2.12), red, sx * 6.6, 1.48, 0.5);           // saumons rouges
    // Flotteurs d'extrémité d'aile
    add(box(0.4, 0.55, 1.5), red, sx * 6.9, 0.6, 0.5);
    add(cylY(0.05, 0.75, 6), steel, sx * 6.9, 1.05, 0.5, null, false);
  }

  // ===== MOTEURS : nacelles + cônes + hélices tripales =====
  const props = [];
  for (const sx of [-1, 1]) {
    add(cylZ(0.44, 2.0, 12), yellow, sx * 2.5, 1.86, 1.2);
    add(cylZ(0.46, 0.25, 12), dark, sx * 2.5, 1.86, 2.15, null, false); // capot avant
    const spinner = new THREE.Mesh(new THREE.ConeGeometry(0.2, 0.5, 10), red);
    spinner.rotation.x = Math.PI / 2;
    spinner.position.set(sx * 2.5, 1.86, 2.5);
    g.add(spinner);
    const prop = new THREE.Group();
    prop.position.set(sx * 2.5, 1.86, 2.32);
    for (let b = 0; b < 3; b++) {
      const blade = new THREE.Mesh(box(0.11, 1.15, 0.05), dark);
      blade.position.y = 0.62;
      const holder = new THREE.Group();
      holder.rotation.z = (b / 3) * Math.PI * 2;
      holder.add(blade);
      prop.add(holder);
    }
    // Disque de flou d'hélice
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(1.25, 20),
      new THREE.MeshBasicMaterial({ color: '#c8ccd2', transparent: true, opacity: 0.14, side: THREE.DoubleSide, depthWrite: false })
    );
    prop.add(disc);
    g.add(prop);
    props.push(prop);
  }

  // ===== EMPENNAGE CRUCIFORME =====
  add(box(0.18, 2.4, 1.4), yellow, 0, 2.1, -4.7, [0.3, 0, 0]);     // dérive en flèche
  add(box(0.2, 0.55, 1.45), red, 0, 3.15, -5.03, [0.3, 0, 0]);     // tête de dérive rouge
  add(rbox(4.8, 0.15, 1.2), yellow, 0, 3.32, -5.15);               // plan horizontal haut
  for (const sx of [-1, 1]) add(box(0.7, 0.17, 1.22), red, sx * 2.1, 3.32, -5.15); // bouts rouges

  // ===== SPONSONS + PORTES DE LARGAGE =====
  for (const sx of [-1, 1]) add(rbox(0.8, 0.45, 2.3), yellow, sx * 1.15, -0.62, 0.6);
  const hatches = [];
  for (const sx of [-1, 1]) {
    add(box(0.8, 0.06, 1.7), dark, sx * 0.45, -1.24, 0.4, null, false); // portes ventrales
    const h = new THREE.Object3D();
    h.position.set(sx * 0.45, -1.3, 0.4);
    g.add(h);
    hatches.push(h);
  }

  return { mesh: g, props, hatches };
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
    // toute la scène avec un matériau de normales — sans cet attribut elle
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
      side: THREE.DoubleSide, depthWrite: false,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 1;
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
// tombe pendant ~1,5 s (vitesse verticale initiale comprise) — on largue donc
// EN AMONT pour qu'elle atterrisse exactement sur la ligne tracée.
const BOMB_VY0 = 4.25; // vitesse verticale initiale moyenne des paquets d'eau
const FALL_T = (Math.sqrt(BOMB_VY0 * BOMB_VY0 + 2 * 16 * (DROP_ALT - 1)) - BOMB_VY0) / 16;
const LEAD = BOMB_CARRY * SPEED * FALL_T;

export class Canadair {
  constructor(scene) {
    const { mesh, props, hatches } = buildCanadair();
    this.mesh = mesh;
    this.mesh.visible = false;
    scene.add(mesh);
    this.props = props;
    this.hatches = hatches;
    this.state = 'idle';
    this.stateTime = 0;
    this.cooldown = 0;      // temps avant de pouvoir commander une nouvelle frappe
    this.cooldownTime = 25; // durée du rechargement (réglable dans les paramètres)
    this.pos = new THREE.Vector3();
    this.dir = new THREE.Vector3();
    this.start = new THREE.Vector3();
    this.lineLen = 0;
    this.s = 0; // abscisse le long de l'axe de largage (0 = début de ligne)
    this._targetY = 0; // consigne d'altitude FILTRÉE (vol sans à-coups)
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
    for (const p of this.props) p.rotation.z += 46 * dt;

    // Avance le long de l'axe
    this.s += SPEED * dt;
    this.pos.x = this.start.x + this.dir.x * this.s;
    this.pos.z = this.start.z + this.dir.z * this.s;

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
    // l'autre — suivis tels quels, ils secouaient l'avion. Le filtre (τ ≈ 0,7 s)
    // gomme ces tressautements sans rater les vraies crêtes, bien plus larges.
    const rawY = Math.max(g0, g1, g2) + (onRun ? DROP_ALT : CRUISE_ALT);
    this._targetY += (rawY - this._targetY) * Math.min(1, dt * 1.5);
    const dy = this._targetY - this.pos.y;
    this.pos.y += Math.max(-11 * dt, Math.min(22 * dt, dy));

    // Assiette : pique/cabre selon la variation d'altitude
    this.mesh.position.copy(this.pos);
    const pitch = Math.atan2(Math.max(-11, Math.min(22, dy)), SPEED);
    this.mesh.rotation.x += (-pitch * 0.8 - this.mesh.rotation.x) * Math.min(1, dt * 3);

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
