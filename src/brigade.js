import * as THREE from 'three';
import { Car, stripRealLights } from './car.js';
import { jetElevation } from './water.js';
import { roadCenterX } from './terrain.js';
import { firefightStep, aiTorchStep, aiTrenchStep, avoidObstacles, seekInput, unstick } from './ai.js';

// Renfort global (touche B) : d'autres camions de pompiers, entièrement
// autonomes - chacun choisit une cellule du front (réservation via cell.claim,
// partagée avec les escortes en mode auto), se met en station et arrose
// jusqu'à extinction. Effectif réglable dans les paramètres (max 15). Si la
// route passe près du feu, ils ARRIVENT PAR LA ROUTE depuis le brouillard, en
// colonne, et se déploient en roulant ; sinon ils apparaissent en périmètre.
// Lances à débit réduit et gyros sans PointLights : ça reste léger.

export const BRIGADE_MAX = 9;

export class Brigade {
  constructor(scene) {
    this.scene = scene;
    this.trucks = [];       // pool (réutilisé) - seuls les n premiers servent
    this.n = 0;             // effectif actif
    // Composition (onglet Brigade) : liste ordonnée de modèles - l'ordre de
    // la liste est l'ordre de la colonne
    this.compList = ['ccf', 'ccf', 'ccf', 'ccf', 'ccf', 'ccf'];
    this.desiredCount = 6;  // total de la composition
    this.defaultLights = false; // phares par défaut (posé par l'ambiance)
    this.active = false;
    this._base = new THREE.Vector3();
    this._tip = new THREE.Vector3();
    this._dir = new THREE.Vector3();
  }

  // Composition du renfort (onglet Brigade) : CCF à la lance, VLHR au
  // contre-feu, VTP à la sécurisation des braises. Liste ordonnée, filtrée
  // et plafonnée à BRIGADE_MAX - jamais vide.
  setComposition(list) {
    const clean = (Array.isArray(list) ? list : [])
      .filter((m) => m === 'ccf' || m === 'pickup' || m === 'vtp')
      .slice(0, BRIGADE_MAX);
    if (clean.length === 0) clean.push('ccf');
    this.compList = clean;
    this.desiredCount = clean.length;
  }

  // Pose le bon modèle sur un camion du pool et re-strip ses lumières :
  // setModel ré-attache le projecteur et chaque build a ses propres tableaux
  _applyModel(t, model) {
    if (t.model !== model) t.setModel(model);
    if (t._stripModel !== t.model) {
      stripRealLights(t);
      t._stripModel = t.model;
    }
    t.lightsOn = this.defaultLights;
    // Le VLHR (contre-feu) et le VTP (tranchée) font un travail de LIGNE : plus
    // lents et posés que le CCF qui, lui, fonce prendre position sur le front.
    t.topSpeedMul = (model === 'pickup' || model === 'vtp') ? 0.92 : 1.12;
  }

  _makeTruck() {
    const t = new Car(this.scene);
    t.topSpeedMul = 1.12;
    t.ghost = true; // traverse les obstacles (anti-blocage IA)
    // Pas de PointLights sur la brigade : les gyros restent émissifs
    this._applyModel(t, 'ccf');
    t.aiWater = new THREE.Vector3();
    t.aiHasWater = false;
    t.aiLance = false;
    t.aiMode = 'auto';                // 'auto' | 'goto' | 'water' (ordres RTS)
    t.aiGoto = new THREE.Vector3();
    t.aiSector = 0;                   // azimut d'attaque autour du feu (rad)
    t.lightsOn = this.defaultLights;
    this.trucks.push(t);
    return t;
  }

  // Phares par défaut selon l'ambiance (la brigade suit, pas de touche dédiée)
  setLights(on) {
    this.defaultLights = on;
    for (const t of this.trucks) t.lightsOn = on;
  }

  toggle(fire, playerPos) {
    this.n = Math.min(BRIGADE_MAX, Math.max(1, this.desiredCount));
    while (this.trucks.length < this.n) this._makeTruck();
    this.active = !this.active;
    if (this.active) {
      // Composition → modèle par slot, dans l'ordre choisi dans l'onglet
      // Brigade : le 1er emplacement ouvre la colonne, le dernier la ferme
      for (let i = 0; i < this.n; i++) this._applyModel(this.trucks[i], this.compList[i] || 'ccf');
    }
    this.trucks.forEach((t, i) => {
      t.mesh.visible = this.active && i < this.n;
    });
    if (this.active) {
      this._deploy(fire, playerPos);
    } else {
      for (const t of this.trucks) {
        this._release(t);
        t.aiMode = 'auto';
        t._fireLatch = false;
        t.setTorch(false);   // le VLHR remballe son chalumeau
        t._torchAI = null;   // et repartira d'un plan neuf au prochain appel
        t._snuffAI = null;
      }
    }
  }

  _release(t) {
    if (t.fireTarget && t.fireTarget.claim === t) t.fireTarget.claim = null;
    t.fireTarget = null;
  }

  // --- Ordres RTS individuels (poste de commandement, outil sélection) ---
  orderGoto(t, p) {
    this._release(t);
    t.aiMode = 'goto';
    t.aiGoto.copy(p);
    t.aiHasWater = false;
    t.aiLance = false;
  }

  orderWater(t, p) {
    if (!t.cannon) { // VLHR/VTP : pas de lance - l'ordre devient un déplacement
      this.orderGoto(t, p);
      return;
    }
    this._release(t);
    t.aiMode = 'water';
    t.aiWater.copy(p);
    t.aiHasWater = true;
    t.aiLance = true;
  }

  toggleLance(t) {
    if (t.aiMode === 'water') t.aiLance = !t.aiLance;
  }

  // X / R : le camion reprend sa lutte autonome contre le feu
  resume(t) {
    this._release(t);
    t.aiMode = 'auto';
  }

  // Déploiement : si la route passe près du feu, la colonne arrive PAR LA
  // ROUTE depuis le brouillard et se déploie en roulant (l'IA les mène au
  // front d'elle-même). Sinon, apparition en périmètre par groupes de trois.
  _deploy(fire, playerPos) {
    let cx = playerPos.x, cz = playerPos.z;
    if (fire.info.burning > 0) { cx = fire.info.cx; cz = fire.info.cz; }

    // Secteurs d'attaque : la brigade se répartit AUTOUR du feu par unités de
    // 2-3 camions, chacune sur son propre azimut - le choix de cible de
    // firefightStep privilégie ce secteur, donc ils encerclent le foyer au
    // lieu de s'agglutiner tous au même point
    const unitSize = this.n >= 9 ? 3 : 2;
    const units = Math.ceil(this.n / unitSize);
    const sectorBase = Math.random() * Math.PI * 2;
    for (let k = 0; k < this.n; k++) {
      const u = Math.floor(k / unitSize);
      this.trucks[k].aiSector = sectorBase + (u / units) * Math.PI * 2
        + ((k % unitSize) - (unitSize - 1) / 2) * 0.3; // petit écart dans l'unité
    }

    // Point de la route le plus proche du centre d'intervention
    let bestZ = cz, bestD = Infinity;
    for (let dz = -400; dz <= 400; dz += 10) {
      const z = cz + dz;
      const d = Math.hypot(roadCenterX(z) - cx, z - cz);
      if (d < bestD) { bestD = d; bestZ = z; }
    }

    if (bestD < 160) {
      // Colonne sur la route, au-delà du rideau de brume, cap vers le feu
      const dir = Math.random() < 0.5 ? 1 : -1;
      for (let k = 0; k < this.n; k++) {
        const t = this.trucks[k];
        const z = bestZ + dir * (300 + k * 15);
        const x = roadCenterX(z);
        const zAhead = z - dir * 6; // regarde vers le point d'intervention
        const heading = Math.atan2(roadCenterX(zAhead) - x, zAhead - z);
        t.placeAt(x, z, heading);
        t.setBeacons(true);
        t.fireTarget = null;
        t._fireLatch = false;
      }
      return;
    }

    // Route trop loin : périmètre autour du feu, chaque unité apparaît DANS
    // son secteur d'attaque (cohérent avec la cible qu'elle choisira)
    for (let k = 0; k < this.n; k += unitSize) {
      const a = this.trucks[k].aiSector;
      const r = 90 + Math.random() * 25;
      const ux = cx + Math.sin(a) * r;
      const uz = cz + Math.cos(a) * r;
      const heading = Math.atan2(cx - ux, cz - uz);
      for (let j = 0; j < unitSize && k + j < this.n; j++) {
        const t = this.trucks[k + j];
        t.placeAt(ux - Math.sin(heading) * 14 * j, uz - Math.cos(heading) * 14 * j, heading);
        t.setBeacons(true);
        t.fireTarget = null;
        t._fireLatch = false;
      }
    }
  }

  forEach(cb) {
    if (this.active) for (let i = 0; i < this.n; i++) cb(this.trucks[i]);
  }

  update(dt, fire, water, terrain, player) {
    if (!this.active) return;
    for (let ti = 0; ti < this.n; ti++) {
      const t = this.trucks[ti];
      let input;
      if (t.aiMode === 'goto') {
        // Ordre de position : y aller puis rester stationné
        input = seekInput(t, t.aiGoto, 0, true);
      } else if (t.aiMode === 'water') {
        // Ordre d'arrosage : stationner et tenir le jet sur la cible
        input = { throttle: t.speed > 0.6 ? -0.5 : 0, steer: 0, handbrake: false };
      } else if (t.model === 'pickup') {
        // VLHR : lignes de contre-feu en avant du front (voir aiTorchStep)
        input = aiTorchStep(t, fire, dt)
          || { throttle: t.speed > 0.5 ? -0.5 : 0, steer: 0, handbrake: false };
      } else if (t.model === 'vtp') {
        // VTP : creuse une tranchée coupe-feu en avant du front, et sécurise
        // les braises quand il n'y a plus de ligne à couper (voir aiTrenchStep)
        input = aiTrenchStep(t, fire, dt)
          || { throttle: t.speed > 0.5 ? -0.5 : 0, steer: 0, handbrake: false };
      } else {
        // CCF autonome : tout le front est à eux, chacun dans son secteur ;
        // sans feu, ils restent postés
        input = firefightStep(t, fire, null, Infinity, t.aiSector)
          || { throttle: t.speed > 0.5 ? -0.5 : 0, steer: 0, handbrake: false };
      }
      avoidObstacles(t, terrain, input);
      unstick(t, input, dt); // dégagement si coincé (arbre / autre camion)
      t.update(dt, input, terrain);

      // Lance : visée balistique, tir une fois pointée (puis maintenu - le jet
      // ne s'interrompt pas pendant les balayages entre deux cellules).
      // Garde t.cannon : le VLHR et le VTP de la composition n'en ont pas.
      if (t.aiHasWater && t.cannon) {
        t.cannon.base.getWorldPosition(this._base);
        const R = Math.hypot(t.aiWater.x - this._base.x, t.aiWater.z - this._base.z);
        t.updateCannon(dt, t.aiWater, jetElevation(R, t.aiWater.y - this._base.y));
        if (t.aiLance && (t.cannonAligned || t._fireLatch)) {
          t.cannon.tip.getWorldPosition(this._tip);
          t.cannon.tip.getWorldDirection(this._dir);
          water.emit(this._tip, this._dir, dt, 140);
          t._fireLatch = true;
        } else if (!t.aiLance) {
          t._fireLatch = false;
        }
      } else {
        t.updateCannon(dt, null);
        t._fireLatch = false;
      }
    }

    // Séparation douce : entre eux, et avec le camion du joueur
    const MIN_SEP = 7;
    for (let ti = 0; ti < this.n; ti++) {
      const t = this.trucks[ti];
      for (let oi = -1; oi < this.n; oi++) {
        const o = oi < 0 ? player : this.trucks[oi];
        if (o === t) continue;
        const dx = t.pos.x - o.pos.x;
        const dz = t.pos.z - o.pos.z;
        const d = Math.hypot(dx, dz);
        if (d < MIN_SEP && d > 1e-3) {
          const push = (MIN_SEP - d) * Math.min(1, dt * 4);
          t.pos.x += (dx / d) * push;
          t.pos.z += (dz / d) * push;
          t.mesh.position.x = t.pos.x;
          t.mesh.position.z = t.pos.z;
        }
      }
    }
  }
}
