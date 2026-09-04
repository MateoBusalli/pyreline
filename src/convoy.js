import * as THREE from 'three';
import { Car } from './car.js';
import { wrapAngle, seekInput, avoidObstacles, firefightStep, aiTorchStep, aiTrenchStep, unstick } from './ai.js';

// Convoi de renfort : deux camions identiques au joueur. Par défaut ils
// suivent un RAIL invisible (la trajectoire réellement parcourue par le
// leader, en miettes de pain). Chacun peut aussi recevoir des ordres
// individuels (maintenir A/E) : aller quelque part, arroser un point en
// continu, revenir au convoi.

const GAP = 13.5;          // espacement le long du rail (m)
const CRUMB_STEP = 0.75;   // une miette tous les 75 cm parcourus
const TRAIL_LEN = 100;     // longueur de rail conservée (m)
// Au-delà, le renfort est considéré comme décroché et remis en station : le
// rail ne fait que TRAIL_LEN mètres, un camion plus loin que ça n'a
// PHYSIQUEMENT plus de trace à suivre.
const RECALL_DIST = TRAIL_LEN * 0.85;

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

  // Point du rail le PLUS PROCHE de (x, z). Sert à ramener un renfort qui a
  // dérivé : viser un point d'avance suffit en ligne droite, mais en lacet ça
  // coupe le virage et le camion finit sur le bas-côté puis dans le talus.
  nearest(x, z, out) {
    let bd = Infinity;
    out.x = x; out.z = z;
    for (let i = 0; i < this.pts.length - 1; i++) {
      const a = this.pts[i], b = this.pts[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const l2 = dx * dx + dz * dz;
      if (l2 < 1e-9) continue;
      let u = ((x - a.x) * dx + (z - a.z) * dz) / l2;
      u = u < 0 ? 0 : u > 1 ? 1 : u;
      const px = a.x + dx * u, pz = a.z + dz * u;
      const d = (x - px) * (x - px) + (z - pz) * (z - pz);
      if (d < bd) { bd = d; out.x = px; out.z = pz; }
    }
    return out;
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
    // Modèle de CHAQUE escorte (roue Tab en tenant A/E/W, persisté convoyComp).
    // ccf = lance · pickup = contre-feu · vtp = tranchée · ambu = suit sans agir
    this.models = ['ccf', 'ccf'];
    this.trail = new Trail();
    this.fire = null;  // branché par main.js : nécessaire au mode autonome (X)
    this.onPoof = null; // branché par main.js : pouf de poussière (DustSystem)
    this._target = { x: 0, z: 0 };
    this._look = { x: 0, z: 0 };
    this._look2 = { x: 0, z: 0 }; // second point d'avance : mesure la courbure
    this._near = { x: 0, z: 0 };  // point du rail le plus proche : écart latéral
  }

  _makeTruck(model = 'ccf') {
    const t = new Car(this.scene, model);
    // Pouf de poussière à l'arrivée, au départ et au changement de modèle.
    // Branché ICI et pas dans main.js : les camions du convoi sont créés à la
    // demande, un branchement fait une fois pour toutes en raterait la moitié.
    t.onTransform = () => { if (this.onPoof) this.onPoof(t.pos.x, t.pos.z); };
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

  // Composition des escortes (2 modèles). Appliquée à chaud si le convoi est
  // déployé. Persistée par main.js (settings.convoyComp).
  setComposition(list) {
    // 'van' reste admis ici : c'est main.js qui décide de sa disponibilité
    // (œuf de Pâques, voir applyVanUnlocked) et qui rapatrie les escortes.
    const valid = ['ccf', 'pickup', 'vtp', 'van', 'ambu'];
    for (let i = 0; i < this.desiredCount; i++) {
      const m = list && valid.includes(list[i]) ? list[i] : 'ccf';
      this.models[i] = m;
      if (this.trucks[i] && this.trucks[i].model !== m) {
        this.trucks[i].setModel(m);
        this._resetAI(this.trucks[i]);
      }
    }
  }

  // Change le modèle d'UNE escorte (idx) ou des DEUX ('all'), avec la même
  // transformation animée que la roue du joueur. Renvoie la liste des modèles.
  setTruckModel(idx, model) {
    const idxs = idx === 'all' ? this.trucks.map((_, i) => i) : [idx];
    for (const i of idxs) {
      if (i < 0 || i >= this.desiredCount) continue;
      this.models[i] = model;
      const t = this.trucks[i];
      if (t) {
        if (this.active) t.swapTo(model); // pouf + rebond en jeu
        else t.setModel(model);
        this._resetAI(t);
      }
    }
    return this.models.slice();
  }

  // Un changement de modèle repart d'une IA propre (torche/tranchée neuves)
  _resetAI(t) {
    t.aiHasWater = false;
    t.aiLance = false;
    t._fireLatch = false;
    t.setTorch(false);
    t._torchAI = null;
    t._trenchAI = null;
    t.fireTarget = null;
  }

  // Appelle/renvoie les renforts (touche C). Le nombre suit desiredCount.
  // Camions inactifs MASQUÉS : leurs lumières sortent du compte du renderer,
  // qui garde ainsi un shader léger quand l'unité n'est pas là (12 lumières
  // évaluées par fragment en moins). Le re-hash des matériaux au toggle est
  // devenu bon marché (matériaux partagés) et les programmes des deux
  // configurations sont précompilés au chargement.
  toggle(leader) {
    const n = Math.max(1, this.desiredCount);
    while (this.pool.length < n) this._makeTruck(this.models[this.pool.length] || 'ccf');
    this.trucks = this.pool.slice(0, n);
    this.active = !this.active;
    // Composition choisie (roue Tab en tenant A/E/W) appliquée à l'appel
    if (this.active) {
      this.trucks.forEach((t, i) => {
        const m = this.models[i] || 'ccf';
        if (t.model !== m) { t.setModel(m); this._resetAI(t); }
      });
    }
    for (const t of this.pool) {
      const on = this.active && this.trucks.includes(t);
      t.parked = !on;
      // Départ ANIMÉ : au lieu de s'effacer d'un coup, le camion s'écrase au
      // sol dans un pouf de poussière (exactement l'inverse de son arrivée).
      // reform() rallume et fait rebondir ceux qui restent.
      if (!on && t.mesh.visible) t.popOut();
      else if (!on) t.mesh.visible = false;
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
      t.popIn(); // même rebond que le changement de véhicule : ils JAILLISSENT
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
    // Les camions qui S'EFFACENT sont déjà hors convoi : plus personne ne les
    // met à jour, donc leur écrasement se figerait au premier tour. On fait
    // avancer leur seule animation, convoi éteint ou non.
    for (const t of this.pool) {
      if (t._swap && (!this.active || !this.trucks.includes(t))) t.stepSwap(dt);
    }
    if (!this.active) return;
    this.trail.record(leader);
    for (let i = 0; i < this.trucks.length; i++) {
      const t = this.trucks[i];
      // DÉCROCHAGE : un renfort qui a perdu le rail (talus, sortie de route,
      // joueur qui file) ne rattrape jamais - le rail ne fait que TRAIL_LEN
      // mètres, au-delà il n'a plus rien à suivre et part en roue libre. On le
      // remet en station, avec le même rebond qu'à l'arrivée. Les renforts en
      // mission commandée ou en pompier autonome sont exemptés : eux SONT
      // censés s'éloigner.
      if (t.aiMode === 'follow' && !t.aiAuto
          && Math.hypot(leader.pos.x - t.pos.x, leader.pos.z - t.pos.z) > RECALL_DIST) {
        this.trail.pointBehind(leader, GAP * (i + 1), this._target);
        t.placeAt(this._target.x, this._target.z, leader.heading);
        t.popIn();
        t.setBeacons(leader.beaconsOn);
      }
      let input = null;
      // Mode autonome : intervient sur le feu dans un rayon de 70 m autour du
      // joueur (il reste proche), sinon retombe dans le suivi normal. Le métier
      // dépend du MODÈLE de l'escorte, comme pour la brigade : CCF à la lance,
      // VLHR au contre-feu, VTP à la tranchée. (L'ambulance n'a aucun rôle de
      // lutte : elle se contente de suivre.)
      if (t.aiAuto && this.fire) {
        if (t.model === 'pickup') input = aiTorchStep(t, this.fire, dt);
        else if (t.model === 'vtp' || t.model === 'van') input = aiTrenchStep(t, this.fire, dt);
        else if (t.cannon) input = firefightStep(t, this.fire, leader.pos, 70);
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
        // (anticipation anti-zigzag) sans jamais raccourcir l'écart de suivi.
        // COURBURE DU RAIL : on mesure l'angle entre les deux tronçons qui
        // encadrent le point d'avance et on RACCOURCIT l'avance dans les
        // lacets. Une avance longue tenue en épingle fait couper le virage :
        // le camion part à l'intérieur, mord le bas-côté et grimpe le talus -
        // c'est là qu'on le retrouvait à rouler hors route en montagne.
        const look0 = Math.min(8, 2 + t.speed * 0.4);
        this.trail.pointBehind(leader, Math.max(2, back - look0), this._look);
        this.trail.pointBehind(leader, Math.max(1, back - look0 * 2), this._look2);
        const h1 = Math.atan2(this._look.x - this._target.x, this._look.z - this._target.z);
        const h2 = Math.atan2(this._look2.x - this._look.x, this._look2.z - this._look.z);
        const bend = Math.abs(wrapAngle(h2 - h1));
        const look = look0 * (1 - Math.min(0.65, bend * 0.9));
        this.trail.pointBehind(leader, Math.max(2, back - look), this._look);
        // ÉCART LATÉRAL : plus le camion s'est éloigné du rail, plus la cible
        // est ramenée vers le point le plus proche de la trace. Il revient donc
        // SUR la trajectoire du leader au lieu de la rejoindre en diagonale.
        this.trail.nearest(t.pos.x, t.pos.z, this._near);
        const off = Math.hypot(t.pos.x - this._near.x, t.pos.z - this._near.z);
        const w = Math.min(0.85, off / 6.5);
        const aimX = this._look.x + (this._near.x - this._look.x) * w;
        const aimZ = this._look.z + (this._near.z - this._look.z) * w;
        const dhL = wrapAngle(Math.atan2(aimX - t.pos.x, aimZ - t.pos.z) - t.heading);
        const gain = 2.2 / (1 + t.speed * 0.09);
        input.steer = Math.max(-1, Math.min(1, dhL * gain));
        // Virage serré (lacets, chemins étroits) : on lève le pied - les
        // sorties de route venaient surtout de la vitesse en courbe. On se fie
        // aussi à la courbure du rail, connue AVANT que le braquage n'arrive.
        if ((Math.abs(input.steer) > 0.55 || bend > 0.22) && t.speed > 10) {
          input.throttle = Math.min(input.throttle, 0.28);
        }
        // Tenue d'écart avec le véhicule DEVANT (leader pour le 1er, renfort
        // i-1 sinon) : on se contente de LEVER LE PIED puis de freiner en
        // douceur - JAMAIS de marche arrière. C'est la marche arrière + unstick
        // qui faisaient « paniquer » les camions (recul brutal / blocage). La
        // séparation positionnelle plus bas règle les chevauchements résiduels.
        const ahead = i === 0 ? leader : this.trucks[i - 1];
        if (ahead && !(ahead.aiMode === 'goto')) {
          const d = Math.hypot(ahead.pos.x - t.pos.x, ahead.pos.z - t.pos.z);
          const keep = GAP * 0.72; // distance mini de confort derrière le devant
          if (d < keep) {
            const k = Math.min(1, (keep - d) / (GAP * 0.5)); // 0 → 1 quand on se colle
            // On LÈVE LE PIED (plafond de gaz qui tombe à 0 au contact) mais on
            // ne force JAMAIS de throttle négatif : passer négatif à basse
            // vitesse déclenche la marche arrière dans car.update - c'est CE
            // recul qui donnait l'air de « paniquer ». Le freinage d'approche
            // reste géré par seekInput (station sur le rail), et la séparation
            // positionnelle plus bas écarte les chevauchements résiduels.
            const cap = 0.25 * (1 - k);
            if (input.throttle > cap) input.throttle = cap;
            input.steer *= 0.6; // on ne braque pas dans le pare-choc de devant
          }
        }
      }
      avoidObstacles(t, terrain, input); // contourne les arbres au lieu de taper
      // Renforts = camions « ghost » : ils traversent les obstacles, donc ne
      // se coincent jamais → PAS de manœuvre de dégagement (unstick), qui les
      // faisait reculer sans raison au moindre contact.
      if (!t.ghost) unstick(t, input, dt);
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
        if (d < MIN_SEP) {
          // Direction d'écartement ; si les deux sont quasi confondus (cas
          // dégénéré), on écarte latéralement pour ne pas rester collés
          let nx, nz;
          if (d > 1e-3) { nx = dx / d; nz = dz / d; }
          else { nx = Math.cos(t.heading); nz = -Math.sin(t.heading); }
          const push = (MIN_SEP - d) * Math.min(1, dt * 4);
          t.pos.x += nx * push;
          t.pos.z += nz * push;
          t.mesh.position.x = t.pos.x;
          t.mesh.position.z = t.pos.z;
        }
      }
    }
  }
}
