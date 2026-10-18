import * as THREE from 'three';
import { heightAt } from './terrain.js';
import { buildTrooper } from './troops.js';
import { toVolumeLayer } from './volpass.js';

// ============================ POMPIER À PIED ================================
// Le joueur descend du CCF, va décrocher la lance à l'arrière et attaque au
// tuyau. Le tuyau n'est pas un décor : c'est une CORDE SIMULÉE, plaquée au sol,
// reliée d'un bout au dévidoir du camion et de l'autre au raccord de la lance.
// Et c'est surtout une LAISSE - passé sa longueur, il se tend et retient le
// porteur. C'est ce qui donne son poids à la question « où je me gare ».

const WALK = 3.2;          // vitesse de marche (m/s)
const RUN = 5.0;           // en courant (Maj)
const EYE = 1.42;          // hauteur des yeux du bonhomme (il fait ~1,55 m)
const BODY_R = 0.42;       // rayon du gabarit, pour les collisions de décor

// --- Tuyau -----------------------------------------------------------------
export const HOSE_LEN = 32;    // longueur déroulée (m) = rayon d'action
const NODES = 44;              // nœuds de la corde
const SEG_MAX = HOSE_LEN / (NODES - 1);
const HOSE_MIN = 3.5;   // longueur minimale hors du dévidoir
const HOSE_SLACK = 1.14; // mou : le tuyau ne tire jamais à la corde
const GRAV = 14;               // gravité de la corde (un peu molle : c'est lourd et mou)
const DAMP = 0.86;             // amortissement Verlet (le tuyau ne rebondit pas)
const RELAX = 6;               // passes de relaxation des contraintes par image
const TUBE_R = 0.055;          // rayon du tuyau
const TUBE_SIDES = 6;

// Corde de Verlet : intégration en positions (pas de vitesses stockées), puis
// relaxation des contraintes de distance. C'est stable, ça ne diverge pas, et
// on peut épingler les deux bouts sans précaution particulière.
class Hose {
  constructor(scene, mat) {
    this.p = [];      // positions courantes
    this.o = [];      // positions précédentes (la vitesse en est déduite)
    for (let i = 0; i < NODES; i++) {
      this.p.push(new THREE.Vector3());
      this.o.push(new THREE.Vector3());
    }
    // Tube à topologie FIXE : seules les positions sont réécrites chaque
    // image. Reconstruire une TubeGeometry par image allouerait sans fin.
    const verts = NODES * TUBE_SIDES;
    this.geo = new THREE.BufferGeometry();
    this.pos = new Float32Array(verts * 3);
    this.nrm = new Float32Array(verts * 3);
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setAttribute('normal', new THREE.BufferAttribute(this.nrm, 3));
    const idx = [];
    for (let i = 0; i < NODES - 1; i++) {
      for (let s = 0; s < TUBE_SIDES; s++) {
        const a = i * TUBE_SIDES + s, b = i * TUBE_SIDES + ((s + 1) % TUBE_SIDES);
        idx.push(a, b, a + TUBE_SIDES, b, b + TUBE_SIDES, a + TUBE_SIDES);
      }
    }
    this.geo.setIndex(idx);
    this.mesh = new THREE.Mesh(this.geo, mat);
    this.mesh.castShadow = true;
    this.mesh.frustumCulled = false;
    this.mesh.visible = false;
    scene.add(this.mesh);
    this.len = HOSE_MIN;   // longueur DÉVIDÉE (elle grandit quand on s'éloigne)
    this.seg = HOSE_MIN / (NODES - 1);
    this._t = new THREE.Vector3();
    this._n = new THREE.Vector3();
    this._b = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
  }

  // Déroulement : la corde sort DROIT du raccord sur un tronçon (dir = axe de
  // la vanne), puis file vers la lance. Sans ça, si le porteur est juste
  // devant la face arrière, les deux ancres se confondent et le tuyau se
  // tasse en épingle verticale contre la carrosserie.
  // Longueur à dévider pour un écart donné : de quoi rejoindre le porteur
  // avec du mou, jamais plus que la longueur totale du tuyau.
  _want(span) {
    return Math.min(HOSE_LEN, Math.max(HOSE_MIN, span * HOSE_SLACK + 1.4));
  }

  reset(a, b, dir) {
    this.len = this._want(a.distanceTo(b));
    this.seg = this.len / (NODES - 1);
    const stub = a.clone().addScaledVector(dir, this.seg);
    for (let i = 0; i < NODES; i++) {
      if (i === 0) this.p[i].copy(a);
      else {
        const t = (i - 1) / (NODES - 2);
        this.p[i].lerpVectors(stub, b, t);
        this.p[i].y = Math.max(this.p[i].y, heightAt(this.p[i].x, this.p[i].z) + TUBE_R);
      }
      this.o[i].copy(this.p[i]);
    }
  }

  // a = raccord du camion, b = raccord de la lance : les deux bouts sont
  // ÉPINGLÉS, tout le reste pend et traîne.
  update(dt, a, b, dir) {
    const h = Math.min(dt, 1 / 30);
    // Le tuyau SE DÉVIDE : sa longueur sortie suit l'écart au porteur. Garder
    // 32 m dehors en permanence entassait les 44 nœuds sur deux mètres et la
    // corde se repliait en angles droits - un tube rigide, pas un tuyau.
    const want = this._want(a.distanceTo(b));
    this.len += (want - this.len) * Math.min(1, dt * 2.2);
    this.seg = this.len / (NODES - 1); // pas borné : un gros lag ne fait pas exploser la corde
    for (let i = 0; i < NODES; i++) {
      const p = this.p[i], o = this.o[i];
      const vx = (p.x - o.x) * DAMP, vy = (p.y - o.y) * DAMP, vz = (p.z - o.z) * DAMP;
      o.copy(p);
      p.x += vx; p.z += vz;
      p.y += vy - GRAV * h * h;
    }
    // Nœud 0 sur la vanne, nœud 1 dans son AXE : le tuyau sort perpendiculaire
    // à la face arrière, comme un vrai raccord, au lieu de repartir n'importe
    // comment dès le premier centimètre.
    this.p[0].copy(a);
    this.p[1].copy(a).addScaledVector(dir, this.seg);
    this.p[NODES - 1].copy(b);
    for (let k = 0; k < RELAX; k++) {
      // Plaquage au sol D'ABORD, contraintes ENSUITE : dans l'autre ordre, le
      // relèvement des nœuds enfoncés défaisait la dernière passe de
      // contraintes et le tuyau s'allongeait de près de 10 % en traction.
      for (let i = 2; i < NODES - 1; i++) {
        const g = heightAt(this.p[i].x, this.p[i].z) + TUBE_R;
        if (this.p[i].y < g) this.p[i].y = g;
      }
      for (let i = 0; i < NODES - 1; i++) {
        const p = this.p[i], q = this.p[i + 1];
        const dx = q.x - p.x, dy = q.y - p.y, dz = q.z - p.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
        // Corde INEXTENSIBLE mais pas rigide : elle peut se tasser (mou au
        // sol), jamais s'allonger. D'où la correction à sens unique.
        if (d <= this.seg) continue;
        const c = (d - this.seg) / d * 0.5;
        const ox = dx * c, oy = dy * c, oz = dz * c;
        if (i > 1) { p.x += ox; p.y += oy; p.z += oz; }
        if (i + 1 < NODES - 1) { q.x -= ox; q.y -= oy; q.z -= oz; }
      }
      // RIGIDITÉ DE FLEXION : on impose un écartement minimal entre les nœuds
      // i-1 et i+1, ce qui borne l'angle de pliure. Sans elle, la corde se
      // repliait complètement sur elle-même (jusqu'à 174°) et se lisait comme
      // un tube cassé, pas comme un tuyau. 1,6 × la maille ≈ 73° au plus.
      const minSpan = this.seg * 1.6;
      for (let i = 1; i < NODES - 1; i++) {
        const p = this.p[i - 1], q = this.p[i + 1];
        const dx = q.x - p.x, dy = q.y - p.y, dz = q.z - p.z;
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-6;
        if (d >= minSpan) continue;
        const c = (minSpan - d) / d * 0.25; // doux : la corde reste souple
        const ox = dx * c, oy = dy * c, oz = dz * c;
        if (i - 1 > 1) { p.x -= ox; p.y -= oy; p.z -= oz; }
        if (i + 1 < NODES - 1) { q.x += ox; q.y += oy; q.z += oz; }
      }
      this.p[0].copy(a);
      this.p[1].copy(a).addScaledVector(dir, this.seg);
      this.p[NODES - 1].copy(b);
    }
    this._skin();
  }

  // Habillage : anneau de sommets autour de chaque nœud. Le repère transversal
  // est propagé de proche en proche (pas recalculé depuis la verticale) -
  // sinon le tube se vrille d'un quart de tour quand la corde passe à la
  // verticale et que la normale bascule.
  _skin() {
    const t = this._t, n = this._n, b = this._b;
    n.set(1, 0, 0);
    for (let i = 0; i < NODES; i++) {
      const cur = this.p[i];
      const nxt = this.p[Math.min(NODES - 1, i + 1)];
      const prv = this.p[Math.max(0, i - 1)];
      t.subVectors(nxt, prv);
      if (t.lengthSq() < 1e-9) t.set(0, 0, 1);
      t.normalize();
      // ré-orthogonalisation du repère transporté
      n.addScaledVector(t, -n.dot(t));
      if (n.lengthSq() < 1e-6) n.set(t.z, 0, -t.x);
      n.normalize();
      b.crossVectors(t, n);
      for (let s = 0; s < TUBE_SIDES; s++) {
        const a = (s / TUBE_SIDES) * Math.PI * 2;
        const ca = Math.cos(a) * TUBE_R, sa = Math.sin(a) * TUBE_R;
        const o = (i * TUBE_SIDES + s) * 3;
        this.pos[o] = cur.x + n.x * ca + b.x * sa;
        this.pos[o + 1] = cur.y + n.y * ca + b.y * sa;
        this.pos[o + 2] = cur.z + n.z * ca + b.z * sa;
        const nx = n.x * ca + b.x * sa, ny = n.y * ca + b.y * sa, nz = n.z * ca + b.z * sa;
        const l = Math.hypot(nx, ny, nz) || 1;
        this.nrm[o] = nx / l; this.nrm[o + 1] = ny / l; this.nrm[o + 2] = nz / l;
      }
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.normal.needsUpdate = true;
  }
}

// Pastille « F » flottant au-dessus du dévidoir : elle apparaît quand on
// approche de l'arrière du camion et REBONDIT de plus en plus fort à mesure
// qu'on entre dans la zone de prise. Texture peinte au canvas, comme les
// chevrons des véhicules, et toujours tournée vers la caméra.
function buildPrompt() {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 128, 128);
  g.fillStyle = '#f3ead6';
  g.strokeStyle = '#6b4a2f';
  g.lineWidth = 7;
  const r = 26, x = 16, y = 16, w = 96, h = 96;
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.closePath();
  g.fill();
  g.stroke();
  g.fillStyle = '#5a3a22';
  g.font = 'bold 68px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText('F', 64, 68);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 4;
  tex.colorSpace = THREE.SRGBColorSpace; // sinon la pastille sort délavée
  const m = new THREE.Mesh(
    new THREE.PlaneGeometry(0.55, 0.55),
    new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false, depthTest: false,
      side: THREE.DoubleSide,
    })
  );
  m.renderOrder = 900; // par-dessus la carrosserie : c'est un repère, pas un objet
  toVolumeLayer(m);    // et à travers flammes et fumée (volpass.js)
  m.visible = false;
  return m;
}

// --- Le pompier ------------------------------------------------------------
export class Firefighter {
  constructor(scene) {
    const t = buildTrooper('lance');
    this.g = t.g;
    this.legs = t.legs;
    this.arms = t.arms;
    this.nozzle = t.nozzle;     // bout de buse : origine du jet
    this.hoseEnd = t.hoseEnd;   // raccord arrière de la lance
    // VIEWMODEL : la lance est DÉTACHÉE du bras et tenue devant la caméra.
    // Accrochée au personnage, elle héritait de la pose du bras et ne pouvait
    // pas viser exactement dans l'axe du regard - d'où le décalage entre le
    // modèle et le jet.
    this.lance = t.nozzle ? t.nozzle.parent : null;
    if (this.lance) {
      this.lance.scale.setScalar(0.85);
      scene.add(this.lance);        // sort de la hiérarchie du bonhomme
      this.lance.visible = false;
    }
    this.g.visible = false;
    scene.add(this.g);

    this.out = false;      // le joueur est-il descendu ?
    this.armed = false;    // lance en main (donc tuyau déroulé) ?
    this.pos = new THREE.Vector3();
    this.heading = 0;
    this.phase = 0;
    this.speed = 0;

    const hoseMat = new THREE.MeshStandardMaterial({
      color: '#c8443a', roughness: 0.85, flatShading: true,
    });
    this.hose = new Hose(scene, hoseMat);
    // Deux repères : l'un au dévidoir (prendre la lance), l'autre à la
    // portière (remonter). Chacun ne s'affiche que si l'on est PRÈS et DU BON
    // CÔTÉ du camion - un repère visible depuis n'importe où n'indique rien.
    this.promptReel = buildPrompt();
    this.promptDoor = buildPrompt();
    this.promptSquad = buildPrompt();
    scene.add(this.promptReel);
    scene.add(this.promptDoor);
    scene.add(this.promptSquad);
    this._a = new THREE.Vector3();
    this._b = new THREE.Vector3();
    this._v = new THREE.Vector3();
  }

  // Raccord du dévidoir, à l'arrière du camion
  truckOutlet(car, out) {
    // Le tuyau sort d'une VANNE du collecteur de pompe (les ronds rouges de
    // la face arrière), pas d'un point flottant derrière le camion. Coordonnées
    // relevées SUR LE MAILLAGE (et non sur le code qui le construit : la
    // caisse est surélevée, le y du source vaut 1,05 mais le volant est en
    // réalité à 1,40). Volants à x ∈ {-0,55 ; -0,18 ; 0,18}, y = 1,40,
    // z = -3,28 : on prend celui de droite.
    const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
    const OX = 0.18, OY = 1.40, OZ = -3.34; // au ras du volant
    return out.set(
      car.pos.x - fz * OX + fx * OZ,
      car.pos.y + OY,
      car.pos.z + fx * OX + fz * OZ
    );
  }

  // Le joueur descend : il apparaît au flanc gauche de la cabine
  exit(car) {
    const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
    // (fz, -fx) est la GAUCHE du véhicule : on descend côté conducteur. Le
    // signe était inversé, on sortait systématiquement côté droit.
    const lx = fz, lz = -fx;
    const x = car.pos.x + lx * 2.5 + fx * 0.6;
    const z = car.pos.z + lz * 2.5 + fz * 0.6;
    this.pos.set(x, heightAt(x, z), z);
    this.heading = car.heading;
    this.out = true;
    this.armed = false;
    // On ne rend PAS le corps : en vue subjective, la caméra est dans la tête
    // et on ne voyait que son propre torse, énorme et déformé par la
    // perspective. Seule la lance reste visible, tenue devant l'objectif.
    this.g.visible = false;
    this.hose.mesh.visible = false;

  }

  board() {
    this.out = false;
    this.armed = false;
    this.g.visible = false;
    if (this.lance) this.lance.visible = false;
    this.hose.mesh.visible = false;
    this.promptReel.visible = false;
    this.promptDoor.visible = false;
    this.promptSquad.visible = false;
  }

  // Décroche la lance : le tuyau se déroule du dévidoir jusqu'à la main
  takeLance(car) {
    this.armed = true;
    this.truckOutlet(car, this._a);
    // Point de déroulement côté porteur : sa POITRINE, pas le raccord de la
    // lance. Celle-ci est un viewmodel positionné APRÈS la caméra : à cet
    // instant elle porte encore sa transformation précédente - l'origine du
    // monde au tout premier usage - et le tuyau partait se dérouler à
    // l'autre bout de la carte. D'où un défaut qui n'apparaissait qu'une
    // fois sur deux, selon qu'on avait déjà tenu la lance ou non.
    this._b.set(this.pos.x, this.pos.y + 1.2, this.pos.z);
    this.outletDir(car, this._v);
    this.hose.reset(this._a, this._b, this._v);
    this.hose.mesh.visible = true;
  }

  dropLance() {
    this.armed = false;

    this.hose.mesh.visible = false;
  }

  // Distance au camion (au raccord arrière, pas au centre)
  distToTruck(car) {
    return Math.hypot(car.pos.x - this.pos.x, car.pos.z - this.pos.z);
  }

  // Zones d'action, généreuses à dessein : on ne chasse pas le pixel, on
  // s'approche de l'arrière du camion ou de sa portière et ça marche.
  nearOutlet(car) {
    if (!car.cannon) return false; // pas de dévidoir sans lance
    this.truckOutlet(car, this._a);
    const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
    const behind = (this.pos.x - car.pos.x) * fx + (this.pos.z - car.pos.z) * fz < -0.5;
    return behind && Math.hypot(this._a.x - this.pos.x, this._a.z - this.pos.z) < 3.6;
  }

  // Axe de la vanne : elle regarde vers l'ARRIÈRE du véhicule
  outletDir(car, out) {
    return out.set(-Math.sin(car.heading), 0, -Math.cos(car.heading));
  }

  // De quel côté du camion se tient-on ? +1 = gauche, -1 = droite.
  // (Pour un cap h, l'avant est (sin h, cos h) et la GAUCHE (cos h, -sin h) :
  // c'est f × up qui donne la droite, donc son opposé la gauche.)
  cabSide(car) {
    const lx = Math.cos(car.heading), lz = -Math.sin(car.heading);
    return (this.pos.x - car.pos.x) * lx + (this.pos.z - car.pos.z) * lz >= 0 ? 1 : -1;
  }

  // Portière de cabine, du côté où l'on se trouve : on entre et on sort DES
  // DEUX CÔTÉS. Seule la descente est imposée à gauche (côté conducteur).
  cabDoor(car, out, side) {
    const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
    const lx = fz, lz = -fx;
    const s = side === undefined ? this.cabSide(car) : side;
    return out.set(car.pos.x + fx * 1.0 + lx * 1.35 * s,
                   car.pos.y + 1.5,
                   car.pos.z + fz * 1.0 + lz * 1.35 * s);
  }

  // Porte d'équipe : coulissante au flanc gauche du VTP, battants arrière de
  // l'ambulance. Dans ce moteur elle n'est pas un interrupteur : son état
  // SUIT celui de l'équipe (car.doorOpen = troops.doorOpen()). Interagir ici
  // revient donc à débarquer ou rembarquer l'équipe.
  squadDoor(car, out) {
    const fx = Math.sin(car.heading), fz = Math.cos(car.heading);
    if (car.model === 'ambu') {
      return out.set(car.pos.x - fx * 3.3, car.pos.y + 1.3, car.pos.z - fz * 3.3);
    }
    // Reculée de 1,2 m : collée à la cabine, elle se disputait le repère avec
    // la portière du conducteur et gagnait ou perdait au hasard des distances.
    const rx = fz, rz = -fx;
    return out.set(car.pos.x - rx * 1.8 - fx * 1.2,
                   car.pos.y + 1.3,
                   car.pos.z - rz * 1.8 - fz * 1.2);
  }

  nearSquadDoor(car) {
    if (car.model !== 'vtp' && car.model !== 'ambu') return false;
    this.squadDoor(car, this._v);
    return Math.hypot(this._v.x - this.pos.x, this._v.z - this.pos.z) < 3.6;
  }

  nearCab(car) {
    this.cabDoor(car, this._b);
    return Math.hypot(this._b.x - this.pos.x, this._b.z - this.pos.z) < 3.6;
  }

  // Téléportation au flanc du camion (touche R quand on a décroché trop loin)
  recall(car) {
    const wasArmed = this.armed;
    this.exit(car);
    if (wasArmed) this.takeLance(car);
  }

  // input : { fwd, side, run } dans le repère CAMÉRA (yaw)
  update(dt, input, camYaw, camPitch, car, terrain) {
    if (!this.out) return;
    const spd = input.run ? RUN : WALK;
    // Déplacement relatif à la caméra. Le vecteur DROITE d'un regard porté vers
    // (sin y, cos y) est (-cos y, sin y) : au cap 0 on regarde vers +Z et la
    // droite est donc -X. Le signe était inversé, D emmenait à gauche.
    let mx = Math.sin(camYaw) * input.fwd - Math.cos(camYaw) * input.side;
    let mz = Math.cos(camYaw) * input.fwd + Math.sin(camYaw) * input.side;
    const ml = Math.hypot(mx, mz);
    if (ml > 1e-4) {
      mx /= ml; mz /= ml;
      let nx = this.pos.x + mx * spd * dt;
      let nz = this.pos.z + mz * spd * dt;

      // LAISSE : le tuyau ne s'allonge pas. Au-delà de sa longueur utile, on
      // est retenu - c'est la contrainte qui donne son sens au stationnement
      // du camion. Sans lance en main, on circule librement.
      if (this.armed && car) {
        this.truckOutlet(car, this._a);
        const dx = nx - this._a.x, dz = nz - this._a.z;
        const d = Math.hypot(dx, dz);
        const max = HOSE_LEN - 2.2; // marge : le mou du tuyau au sol
        if (d > max) { nx = this._a.x + dx / d * max; nz = this._a.z + dz / d * max; }
      }

      // LE CAMION est un obstacle, pas un décor traversable. Boîte ORIENTÉE :
      // un cercle de 3,6 m de rayon aurait bloqué bien au large des flancs.
      if (car) {
        const c = Math.cos(car.heading), s = Math.sin(car.heading);
        const dx = nx - car.pos.x, dz = nz - car.pos.z;
        let lz = dx * s + dz * c;        // le long du camion (avant = +)
        let lx = -dx * c + dz * s;       // en travers
        const HX = 1.51 + BODY_R, HZ = 3.6 + BODY_R;
        if (Math.abs(lx) < HX && Math.abs(lz) < HZ) {
          // on ressort par la face la plus proche
          if (HX - Math.abs(lx) < HZ - Math.abs(lz)) lx = (lx < 0 ? -1 : 1) * HX;
          else lz = (lz < 0 ? -1 : 1) * HZ;
          nx = car.pos.x + lz * s - lx * c;
          nz = car.pos.z + lz * c + lx * s;
        }
      }

      // Décor : on ne traverse ni les troncs ni les murs
      if (terrain) {
        terrain.forEachColliderNear(nx, nz, (c) => {
          const dx = nx - c.x, dz = nz - c.z;
          const rr = c.r + BODY_R;
          const d2 = dx * dx + dz * dz;
          if (d2 < rr * rr && d2 > 1e-6) {
            const d = Math.sqrt(d2);
            nx = c.x + dx / d * rr;
            nz = c.z + dz / d * rr;
          }
        });
      }
      this.pos.x = nx; this.pos.z = nz;
      this.speed = spd;
      this.phase += dt * spd * 2.4;
    } else {
      this.speed = 0;
    }
    this.pos.y = heightAt(this.pos.x, this.pos.z);

    // Le corps fait FACE AU REGARD (et non à la direction de marche) : c'est
    // ce qu'on attend en vue subjective, et la lance - portée par le bras -
    // suit alors latéralement sans traitement particulier.
    this.heading = camYaw;
    this.g.position.copy(this.pos);
    this.g.rotation.y = this.heading;
    if (this.speed > 0) {
      const sw = Math.sin(this.phase) * 0.55;
      this.legs[0].rotation.x = sw;
      this.legs[1].rotation.x = -sw;
      this.g.rotation.z = Math.sin(this.phase) * 0.09;
    } else {
      this.legs[0].rotation.x *= 0.85;
      this.legs[1].rotation.x *= 0.85;
      this.g.rotation.z *= 0.85;
    }
    // Bras : la lance se tient à deux mains devant soi, sinon ils balancent
    if (this.armed) {
      const p = Math.max(-0.75, Math.min(0.8, camPitch));
      this.arms[0].rotation.x = -1.05 - p * 0.6;
      this.arms[1].rotation.x = -1.15 - p * 0.6;
    } else {
      const sw = Math.sin(this.phase) * 0.55 * (this.speed > 0 ? 1 : 0);
      this.arms[0].rotation.x = -sw * 0.5;
      this.arms[1].rotation.x = sw * 0.5;
    }

    if (this.armed && car) {
      this.g.updateMatrixWorld(true);
      this.truckOutlet(car, this._a);
      this.hoseEnd.getWorldPosition(this._b);
      this.outletDir(car, this._v);
      this.hose.update(dt, this._a, this._b, this._v);
    }
    this._prompt(dt, car);
  }

  // Pastille « F » : elle RESPIRE doucement - un pop in / pop out léger et
  // lent - au lieu de sautiller. Elle grossit et s'affirme à mesure qu'on
  // approche du dévidoir. Orientée vers la caméra dans placeViewmodel(), donc
  // APRÈS que celle-ci ait bougé (sinon elle traîne d'une image).
  // Action que F déclenchera ICI, et son ancre. SOURCE UNIQUE, partagée par le
  // repère et par la touche : deux listes de priorités séparées finissaient
  // toujours par diverger - la pastille annonçait une chose, la touche en
  // faisait une autre. On retient l'interaction la PLUS PROCHE, et non un
  // ordre figé : sur le VTP, la porte coulissante jouxte la portière de
  // cabine et un ordre fixe donnait systématiquement raison à la même.
  action(car, out) {
    if (!this.out || !car || !car.pos) return null;
    let kind = null, bd = 5.0;
    const test = (k, fn, ok) => {
      if (!ok) return;
      fn.call(this, car, this._v);
      const d = Math.hypot(this._v.x - this.pos.x, this._v.z - this.pos.z);
      if (d < bd) { bd = d; kind = k; if (out) out.copy(this._v); }
    };
    test('board', this.cabDoor, true);
    test('take', this.truckOutlet, !this.armed && this.nearOutlet(car));
    test('squad', this.squadDoor, this.nearSquadDoor(car));
    // Reposer la lance n'a pas d'ancre : c'est le repli quand rien n'est à portée
    if (!kind && this.armed) return 'drop';
    return kind;
  }

  _prompt(dt, car) {
    this._promptT = (this._promptT || 0) + dt;
    const breath = Math.sin(this._promptT * 1.7) * 0.5 + 0.5; // ~0,27 Hz
    this.promptReel.visible = false;
    this.promptDoor.visible = false;
    this.promptSquad.visible = false;
    const kind = this.action(car, this._b);
    const mesh = kind === 'board' ? this.promptDoor
               : kind === 'take' ? this.promptReel
               : kind === 'squad' ? this.promptSquad : null;
    if (!mesh) return;
    const d = Math.hypot(this._b.x - this.pos.x, this._b.z - this.pos.z);
    const near = Math.max(0, Math.min(1, (5.0 - d) / 3.5));
    mesh.visible = true;
    mesh.position.copy(this._b);
    mesh.scale.setScalar((0.62 + near * 0.45) * (0.94 + breath * 0.12));
    mesh.material.opacity = (0.45 + near * 0.55) * (0.82 + breath * 0.18);
  }

  // `hidden` : vue tactique. La lance est tenue DEVANT L'OBJECTIF ; vue de
  // 200 m d'altitude, elle barrait toute la carte. Le repère « F » est une
  // affordance de vue subjective, il n'a rien à y faire non plus.
  placeViewmodel(cam, hidden) {
    if (hidden) {
      if (this.lance) this.lance.visible = false;
      this.promptReel.visible = false;
      this.promptDoor.visible = false;
      this.promptSquad.visible = false;
      return;
    }
    // Les repères se tournent vers la caméra AVANT tout retour anticipé : ils
    // s'affichent justement quand on n'a pas la lance, et ils restaient de
    // profil - donc invisibles - quand l'orientation venait après la sortie.
    if (this.promptReel.visible) this.promptReel.quaternion.copy(cam.quaternion);
    if (this.promptDoor.visible) this.promptDoor.quaternion.copy(cam.quaternion);
    if (this.promptSquad.visible) this.promptSquad.quaternion.copy(cam.quaternion);
    if (!this.lance) return;
    this.lance.visible = this.out && this.armed;
    if (!this.lance.visible) return;
    cam.updateMatrixWorld();
    const m = cam.matrixWorld.elements;
    const rx = m[0], ry = m[1], rz = m[2];      // droite
    const ux = m[4], uy = m[5], uz = m[6];      // haut
    const fx = -m[8], fy = -m[9], fz = -m[10];  // avant
    this.lance.position.set(
      cam.position.x + rx * 0.24 + ux * -0.20 + fx * 0.34,
      cam.position.y + ry * 0.24 + uy * -0.20 + fy * 0.34,
      cam.position.z + rz * 0.24 + uz * -0.20 + fz * 0.34
    );
    this.lance.quaternion.copy(cam.quaternion);
    // En repère CAMÉRA l'avant est -Z (pas +Z) : une rotation de -π/2 envoyait
    // l'axe -Y du modèle exactement à l'opposé du regard. La lance pointait
    // derrière le joueur.
    this.lance.rotateX(Math.PI / 2); // -Y du modèle → -Z de la caméra = le regard
  }

  // Position des yeux (caméra embarquée à pied)
  eye(out) {
    return out.set(this.pos.x, this.pos.y + EYE, this.pos.z);
  }

  // Origine et axe du jet - la lance est orientée par le REGARD, pas par le
  // corps : on vise où on regarde, comme la lunette du canon de toit.
  jet(outPos, outDir, camDir) {
    this.nozzle.getWorldPosition(outPos);
    outDir.copy(camDir).normalize();
    return true;
  }
}
