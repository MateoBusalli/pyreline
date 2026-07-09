// Conduite IA partagée : rejoindre un point sans paniquer (seekInput), éviter
// les obstacles durs (avoidObstacles) et le « cerveau pompier » (firefightStep)
// utilisé par les renforts du convoi en mode autonome ET par les unités de la
// brigade - choix de cible sur le front de feu, mise en station, arrosage.

export function wrapAngle(a) {
  a = ((a + Math.PI) % (Math.PI * 2)) - Math.PI;
  return a < -Math.PI ? a + Math.PI * 2 : a;
}

// Entrée clavier synthétique : rejoindre `target` sans paniquer.
// ff = vitesse du leader en avance de phase (suivi de convoi) ;
// arrive = vrai pour un ordre de position (freinage d'approche + créneau).
export function seekInput(me, target, ff, arrive) {
  const dx = target.x - me.pos.x;
  const dz = target.z - me.pos.z;
  const dist = Math.hypot(dx, dz);
  const fwdX = Math.sin(me.heading);
  const fwdZ = Math.cos(me.heading);
  const aheadDot = dx * fwdX + dz * fwdZ; // cible devant (>0) ou derrière (<0)
  const dh = wrapAngle(Math.atan2(dx, dz) - me.heading);

  // Gain de braquage adouci avec la vitesse : les corrections restent des
  // corrections, plus des embardées → fini le zigzag à pleine allure
  const gain = 2.2 / (1 + me.speed * 0.09);
  let steer = Math.max(-1, Math.min(1, dh * gain));
  let throttle;

  // « Proche c'est bon » : un ordre de position n'exige pas d'être pile dessus
  const arriveR = arrive ? 4.5 : 1.2;
  if (dist < arriveR) {
    throttle = me.speed > 0.6 ? -0.5 : 0;
    steer *= 0.25;
  } else if (arrive && aheadDot < 0 && dist < 22) {
    // Destination derrière : on y va en MARCHE ARRIÈRE au lieu de tourner en rond
    const dhRev = wrapAngle(Math.atan2(-dx, -dz) - me.heading);
    steer = Math.max(-1, Math.min(1, -dhRev * 1.6));
    throttle = -0.75;
  } else if (aheadDot < 0 && dist < 10) {
    // Le leader a pilé : on s'arrête sagement sur le rail
    throttle = me.speed > 0.5 ? -0.6 : 0;
    steer = 0;
  } else {
    // Anticipation : gaz calés sur la vitesse du leader, l'écart ne sert
    // qu'à corriger - combiné au surplus moteur, ils tiennent le plein gaz
    throttle = Math.min(1, ff * 0.028 + 0.15 + dist * (arrive ? 0.08 : 0.12));
    if (arrive && dist < 14 && me.speed > dist * 0.9) throttle = -0.4; // approche freinée
  }

  return { throttle, steer, handbrake: false };
}

// Évitement d'obstacles : regarde les colliders (les arbres - les petits
// props ne collisionnent plus du tout) dans un cône devant le camion, pousse
// le braquage du côté libre et freine si l'impact est imminent.
export function avoidObstacles(t, terrain, input) {
  const fx = Math.sin(t.heading), fz = Math.cos(t.heading);
  const look = 6 + t.speed * 0.9;          // portée de détection selon la vitesse
  let steerPush = 0;
  let brake = 0;
  terrain.forEachColliderNear(t.pos.x, t.pos.z, (c) => {
    const dx = c.x - t.pos.x, dz = c.z - t.pos.z;
    const ahead = dx * fx + dz * fz;
    if (ahead < 0.5 || ahead > look) return;
    const side = dx * fz - dz * fx;        // > 0 : obstacle à gauche du cap
    const rr = c.r + 2.2;                  // gabarit du camion + marge
    if (Math.abs(side) > rr) return;
    const urgency = 1 - ahead / look;
    steerPush += (side >= 0 ? -1 : 1) * urgency * 1.4; // braque du côté opposé
    if (urgency > 0.55 && Math.abs(side) < rr * 0.7) brake = Math.max(brake, urgency);
  });
  if (steerPush !== 0) input.steer = Math.max(-1, Math.min(1, input.steer + steerPush));
  if (brake > 0) {
    // Un camion « ghost » (IA) peut traverser les obstacles : on ne le freine
    // donc jamais jusqu'à l'arrêt devant un arbre (il se figeait, à lutter
    // entre le seek qui pousse dedans et l'évitement qui freine). Il garde de
    // l'élan → il contourne, ou traverse en dernier recours. Le joueur, lui,
    // freine pour de vrai.
    if (t.ghost) input.throttle = Math.min(input.throttle, 0.9 - brake * 0.4);
    else input.throttle = Math.min(input.throttle, 0.6 - brake);
  }
  return input;
}

// Anti-blocage générique : un camion IA qui VEUT avancer mais reste quasi à
// l'arrêt trop longtemps (coincé contre un arbre ou un autre camion) déclenche
// une courte manœuvre de dégagement - marche arrière + braquage franc, dont le
// sens ALTERNE à chaque tentative pour ne pas se re-coincer à l'identique.
// À appeler après avoidObstacles, avant t.update. Ne se déclenche jamais quand
// le camion s'arrête volontairement (mise en station sur le feu : throttle ≤ 0).
export function unstick(t, input, dt) {
  if (t._escapeT > 0) {
    t._escapeT -= dt;
    input.throttle = -0.7;
    input.steer = t._escapeDir;
    input.handbrake = false;
    return input;
  }
  if (input.throttle > 0.05 && t.speed < 1) {
    t._stuckT = (t._stuckT || 0) + dt;
    if (t._stuckT > 0.5) {
      t._escapeSign = -(t._escapeSign || 1); // alterne -1 / +1
      t._escapeDir = t._escapeSign;
      t._escapeT = 0.6;
      t._stuckT = 0;
    }
  } else {
    t._stuckT = 0;
  }
  return input;
}

const STAND = { x: 0, z: 0 }; // point de station réutilisé (zéro alloc)

// Cerveau pompier : choisit une cellule en feu (réservée via cell.claim pour
// que deux camions n'arrosent pas la même), se met en station à ~26 m et ouvre
// la lance via aiWater/aiHasWater/aiLance - la visée balistique est faite par
// l'appelant. anchor/anchorR bornent la zone d'intervention (escorte qui reste
// près du joueur) ; null = tout le front. sector (azimut en rad, optionnel) :
// le camion privilégie les cellules situées de CE côté-là du foyer - c'est ce
// qui disperse la brigade tout autour du feu au lieu de l'agglutiner.
// Renvoie l'input de conduite, ou null si plus rien à éteindre dans le périmètre.
export function firefightStep(t, fire, anchor, anchorR, sector = null) {
  let tgt = t.fireTarget || null;
  // Cible invalide : éteinte, volée, ou sortie du périmètre d'intervention
  if (tgt && (tgt.st !== 1 || tgt.claim !== t
      || (anchor && Math.hypot(tgt.x - anchor.x, tgt.z - anchor.z) > anchorR))) {
    if (tgt.claim === t) tgt.claim = null;
    tgt = null;
  }
  // Sécurité AVANT tout : trop près du front (voire dedans) → on s'écarte à
  // l'opposé de la flamme la plus proche, sans jamais rester figé au milieu
  let nearD2 = Infinity, nx = 0, nz = 0;
  for (const c of fire.active) {
    const dd = (c.x - t.pos.x) ** 2 + (c.z - t.pos.z) ** 2;
    if (dd < nearD2) { nearD2 = dd; nx = c.x; nz = c.z; }
  }
  if (nearD2 < 14 * 14) {
    const ax = t.pos.x - nx, az = t.pos.z - nz;
    const al = Math.hypot(ax, az) || 1;
    STAND.x = t.pos.x + (ax / al) * 22;
    STAND.z = t.pos.z + (az / al) * 22;
    t.aiHasWater = false;
    t.aiLance = false;
    return seekInput(t, STAND, 0, false);
  }
  if (!tgt) {
    let best = Infinity;
    for (const c of fire.active) {
      if (c.claim && c.claim !== t) continue;
      if (anchor && Math.hypot(c.x - anchor.x, c.z - anchor.z) > anchorR) continue;
      const d = Math.hypot(c.x - t.pos.x, c.z - t.pos.z);
      let score = d;
      // Discipline de secteur : une cellule à l'opposé de mon azimut « coûte »
      // jusqu'à ~140 m de plus - je la laisse à une autre unité
      if (sector !== null && fire.info.burning > 3) {
        const ca = Math.atan2(c.x - fire.info.cx, c.z - fire.info.cz);
        score = d + Math.abs(wrapAngle(ca - sector)) * 45;
      }
      if (score < best) { best = score; tgt = c; }
    }
    if (tgt) tgt.claim = t;
  }
  t.fireTarget = tgt;
  if (!tgt) {
    t.aiHasWater = false;
    t.aiLance = false;
    return null;
  }
  t.aiWater.set(tgt.x, tgt.gy, tgt.z);
  const dx = t.pos.x - tgt.x, dz = t.pos.z - tgt.z;
  const d = Math.hypot(dx, dz) || 1;
  const inRange = d < 38;                  // portée de lance ≈ 45 m, marge de visée
  t.aiHasWater = inRange;
  t.aiLance = inRange;
  if (d > 34) {
    // Mise en station à 26 m de la cible, du côté où on se trouve déjà -
    // bonne distance de sécurité, la lance porte largement
    STAND.x = tgt.x + (dx / d) * 26;
    STAND.z = tgt.z + (dz / d) * 26;
    return seekInput(t, STAND, 0, true);
  }
  // En position : on s'immobilise et on laisse la lance travailler
  return { throttle: t.speed > 0.6 ? -0.5 : 0, steer: 0, handbrake: false };
}
