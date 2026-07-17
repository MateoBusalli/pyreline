import * as THREE from 'three';
import { Car } from './car.js';
import { wrapAngle, seekInput, avoidObstacles, firefightStep, unstick } from './ai.js';

// Convoi de renfort : deux camions identiques au joueur. Par défaut ils
// suivent un RAIL invisible (la trajectoire réellement parcourue par le
// leader, en miettes de pain). Chacun peut aussi recevoir des ordres
// individuels (maintenir A/E) : aller quelque part, arroser un point en
// continu, revenir au convoi.

const GAP = 13.5;          // espacement le long du rail (m)
const CRUMB_STEP = 0.75;   // une miette tous les 75 cm parcourus
const TRAIL_LEN = 100;     // longueur de rail conservée (m)

class Trail {
  constructor() {
    this.pts = []; // du plus vieux au plus récent
  }

  // Rail rectiligne initial derrière le leader (spawn / reformation)
  seed(leader) {
    this.pts.length = 0;
    const fx = Math.sin(leader.heading);
    const fz = Math.cos(leader.heading);
    for (let s = TRAIL_LEN; s > 0; s -= CRUMB_STEP) {
      this.pts.push({ x: leader.pos.x - fx * s, z: leader.pos.z - fz * s });
    }
  }

  record(leader) {
    const last = this.pts[this.pts.length - 1];
    const dx = leader.pos.x - last.x;
    const dz = leader.pos.z - last.z;
    if (dx * dx + dz * dz >= CRUMB_STEP * CRUMB_STEP) {
      this.pts.push({ x: leader.pos.x, z: leader.pos.z });
      if (this.pts.length > Math.ceil(TRAIL_LEN / CRUMB_STEP) + 4) this.pts.shift();
    }
  }

  // Point à `back` mètres en arrière le long du rail, en partant du leader
  pointBehind(leader, back, out) {
    let px = leader.pos.x;
    let pz = leader.pos.z;
    let remaining = back;
    for (let i = this.pts.length - 1; i >= 0; i--) {
      const q = this.pts[i];
      const d = Math.hypot(px - q.x, pz - q.z);
      if (d >= remaining && d > 1e-6) {
        const t = remaining / d;
        out.x = px + (q.x - px) * t;
        out.z = pz + (q.z - pz) * t;
        return out;
      }
      remaining -= d;
      px = q.x;
      pz = q.z;
    }
    out.x = px;
    out.z = pz;
    return out;
  }
}

export class Convoy {
  constructor(scene) {
    this.scene = scene;
    this.pool = [];           // tous les camions créés (réutilisés)
    this.trucks = [];         // renforts actifs (sous-ensemble du pool)
    this.active = false;
    this.desiredCount = 2;    // l'unité du joueur est FIXE : lui + 2 renforts
    this.trail = new Trail();
    this.fire = null; // branché par main.js : nécessaire au mode autonome (X)
    this._target = { x: 0, z: 0 };
    this._look = { x: 0, z: 0 };
  }

  _makeTruck() {
    const t = new Car(this.scene);
    t.topSpeedMul = 1.12;
    t.spotEnabled = true; // les escortes du joueur ont de vrais phares la nuit
    t.ghost = true; // traverse les obstacles (les évite via avoidObstacles, sans jamais se coincer)
    t.aiMode = 'follow';                 // 'follow' | 'goto'
    t.aiGoto = new THREE.Vector3();      // destination ordonnée
    t.aiWater = new THREE.Vector3();     // cible d'arrosage
    t.aiHasWater = false;
    t.aiLance = false;                   // lance ouverte sur sa cible
    t.aiAuto = false;                    // mode pompier autonome (A/E + X)
    this.pool.push(t);
    return t;
  }

  // Appelle/renvoie les renforts (touche C). Le nombre suit desiredCount.
  // Camions inactifs MASQUÉS : leurs lumières sortent du compte du renderer,
  // qui garde ainsi un shader léger quand l'unité n'est pas là (12 lumières
  // évaluées par fragment en moins). Le re-hash des matériaux au toggle est
  // devenu bon marché (matériaux partagés) et les programmes des deux
  // configurations sont précompilés au chargement.
  toggle(leader) {
    const n = Math.max(1, this.desiredCount);
    while (this.pool.length < n) this._makeTruck();
    this.trucks = this.pool.slice(0, n);
    this.active = !this.active;
    for (const t of this.pool) {
      const on = this.active && this.trucks.includes(t);
      t.mesh.visible = on;
      t.parked = !on;
    }
    if (this.active) this.reform(leader);
  }

  // Replace les renforts en file sur un rail tout neuf, ordres annulés
  // (spawn et touche R globale)
  reform(leader) {
    this.trail.seed(leader);
    this.trucks.forEach((t, i) => {
      this.trail.pointBehind(leader, GAP * (i + 1), this._target);
      t.placeAt(this._target.x, this._target.z, leader.heading);
      t.setBeacons(leader.beaconsOn);
      t.aiMode = 'follow';
      t.aiHasWater = false;
      t.aiLance = false;
      t.aiAuto = false;
      this._releaseTarget(t);
    });
  }

  _releaseTarget(t) {
    if (t.fireTarget && t.fireTarget.claim === t) t.fireTarget.claim = null;
    t.fireTarget = null;
  }

  // A/E + X : bascule le renfort en pompier autonome - il éteint de lui-même
  // les cellules en feu proches du joueur, et reprend la file sinon
  toggleAuto(i) {
    const t = this.trucks[i];
    if (!t || !this.active) return;
    t.aiAuto = !t.aiAuto;
    if (!t.aiAuto) {
      t.aiMode = 'follow';
      t.aiHasWater = false;
      t.aiLance = false;
      this._releaseTarget(t);
    }
  }

  // --- Ordres individuels (maintenir A/E + souris ou touche) ---
  orderGoto(i, p) {
    const t = this.trucks[i];
    if (!t || !this.active) return;
    t.aiMode = 'goto';
    t.aiGoto.copy(p);
    t.aiArrived = false; // le marqueur bleu s'affiche jusqu'à l'arrivée
  }

  orderWater(i, p) {
    const t = this.trucks[i];
    if (!t || !this.active) return;
    t.aiWater.copy(p);
    t.aiHasWater = true;
    t.aiLance = true;
  }

  orderReturn(i) {
    const t = this.trucks[i];
    if (!t || !this.active) return;
    t.aiMode = 'follow';
  }

  toggleLance(i) {
    const t = this.trucks[i];
    if (!t || !this.active || !t.aiHasWater) return;
    t.aiLance = !t.aiLance;
  }

  setBeacons(on) {
    for (const t of this.trucks) t.setBeacons(on);
  }

  // Phares synchronises sur le camion de tete (touche L)
  setLights(on) {
    for (const t of this.pool) t.lightsOn = on;
  }

  forEach(cb) {
    if (this.active) for (const t of this.trucks) cb(t);
  }

  update(dt, leader, terrain) {
    if (!this.active) return;
    this.trail.record(leader);
    for (let i = 0; i < this.trucks.length; i++) {
      const t = this.trucks[i];
      let input = null;
      // Mode autonome : intervient sur le feu dans un rayon de 70 m autour du
      // joueur (il reste proche), sinon retombe dans le suivi normal
      if (t.aiAuto && this.fire) {
        input = firefightStep(t, this.fire, leader.pos, 70);
      }
      if (input) {
        // rien : la mise en station est déjà pilotée par le cerveau pompier
      } else if (t.aiMode === 'goto') {
        // En mission de placement : AUCUN anti-carambolage - les camions se
        // traversent au besoin (pas de collision physique entre eux), sinon
        // ils se bloquaient mutuellement en essayant de se croiser
        input = seekInput(t, t.aiGoto, 0, true);
        // Arrivé (même tolérance que le pilote) : le marqueur peut s'éteindre
        if (!t.aiArrived && Math.hypot(t.aiGoto.x - t.pos.x, t.aiGoto.z - t.pos.z) < 5) {
          t.aiArrived = true;
        }
      } else {
        // La DISTANCE se règle sur le vrai point de station (gaz/frein)…
        const back = GAP * (i + 1);
        this.trail.pointBehind(leader, back, this._target);
        input = seekInput(t, this._target, leader.speed, false);
        // …mais le BRAQUAGE vise un point un peu en avant sur le rail
        // (anticipation anti-zigzag) sans jamais raccourcir l'écart de suivi
        const look = Math.min(8, 2 + t.speed * 0.4);
        this.trail.pointBehind(leader, Math.max(2, back - look), this._look);
        const dhL = wrapAngle(Math.atan2(this._look.x - t.pos.x, this._look.z - t.pos.z) - t.heading);
        const gain = 2.2 / (1 + t.speed * 0.09);
        input.steer = Math.max(-1, Math.min(1, dhL * gain));
        // Virage serré (lacets, chemins étroits) : on lève le pied - les
        // sorties de route venaient surtout de la vitesse en courbe
        if (Math.abs(input.steer) > 0.55 && t.speed > 11) {
          input.throttle = Math.min(input.throttle, 0.3);
        }
        // Anti-carambolage vs le leader et les autres renforts en convoi
        for (let j = -1; j < this.trucks.length; j++) {
          const o = j < 0 ? leader : this.trucks[j];
          if (!o || o === t) continue;
          if (o !== leader && o.aiMode === 'goto') continue; // il nous traverse, tant pis
          const dxo = o.pos.x - t.pos.x;
          const dzo = o.pos.z - t.pos.z;
          const d = Math.hypot(dxo, dzo);
          if (d < 8) {
            const aheadO = dxo * Math.sin(t.heading) + dzo * Math.cos(t.heading);
            if (d < 6.2) {
              // Au contact : on s'écarte activement (recule si l'autre est
              // devant, avance sinon) au lieu de rester figé pare-choc contre
              // pare-choc
              input.throttle = aheadO > 0 ? -0.55 : 0.55;
              input.steer *= 0.3;
            } else {
              input.throttle = t.speed > 0.5 ? -1 : Math.min(input.throttle, 0);
            }
            break;
          }
        }
      }
      avoidObstacles(t, terrain, input); // contourne les arbres au lieu de taper
      unstick(t, input, dt);             // dégagement si coincé (arbre / autre camion)
      t.update(dt, input, terrain);
    }

    // Séparation physique : un renfort ne chevauche jamais un autre camion
    // (ni le joueur) - poussée douce hors du gabarit. Exception : renfort en
    // déplacement commandé, qui a le droit de traverser pour passer.
    const MIN_SEP = 7;
    for (let i = 0; i < this.trucks.length; i++) {
      const t = this.trucks[i];
      if (t.aiMode === 'goto' && t.speed > 1.5) continue;
      for (let j = -1; j < this.trucks.length; j++) {
        const o = j < 0 ? leader : this.trucks[j];
        if (!o || o === t) continue;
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
