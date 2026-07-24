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

// Garde de sécurité commune aux IA : trop près des flammes → on s'écarte à
// l'opposé de la plus proche. Renvoie l'input de fuite, ou null si ça va.
function fleeInput(t, fire, r) {
  let nearD2 = Infinity;
  let nx = 0;
  let nz = 0;
  for (const c of fire.active) {
    const dd = (c.x - t.pos.x) ** 2 + (c.z - t.pos.z) ** 2;
    if (dd < nearD2) { nearD2 = dd; nx = c.x; nz = c.z; }
  }
  if (nearD2 >= r * r) return null;
  const ax = t.pos.x - nx;
  const az = t.pos.z - nz;
  const al = Math.hypot(ax, az) || 1;
  STAND.x = t.pos.x + (ax / al) * 22;
  STAND.z = t.pos.z + (az / al) * 22;
  return seekInput(t, STAND, 0, false);
}

const TORCH_LEAD = 42; // la ligne de contre-feu se pose ~40 m sous le vent du front
const TORCH_HALF = 36; // demi-longueur de la ligne
const BURN_SPEED = 6;  // allure BRIDÉE pendant le dépôt : sinon la ligne est trouée

// Dépose des points RÉGULIÈREMENT espacés (step m) entre le dernier point posé
// (st.lx, st.lz) et le point courant. Robuste au lag : à bas framerate, le
// véhicule saute plusieurs mètres en une frame - on REMPLIT le segment au lieu
// de ne poser qu'un seul point et de laisser un trou que le feu traverse.
// `place(x, z)` fait l'action (allumage contrôlé, ou creusement). Ne pose
// jamais deux fois trop près.
function layAlong(st, curX, curZ, step, place) {
  let dx = curX - st.lx;
  let dz = curZ - st.lz;
  let d = Math.hypot(dx, dz);
  let guard = 0;
  while (d >= step && guard++ < 64) {
    const f = step / d;
    st.lx += dx * f;
    st.lz += dz * f;
    place(st.lx, st.lz);
    dx = curX - st.lx;
    dz = curZ - st.lz;
    d = Math.hypot(dx, dz);
  }
}

// Contre-feu autonome du VLHR de la brigade : repère le point du front le
// plus SOUS LE VENT (là où le feu court), va poser une ligne de brûlage
// dirigé perpendiculaire au vent ~40 m en avant (fire.igniteControlled tous
// les ~4 m, comme la torche du joueur), puis se replie et laisse le front
// mourir dessus avant d'en planifier une autre. État par camion (t._torchAI).
export function aiTorchStep(t, fire, dt) {
  const st = t._torchAI || (t._torchAI = {
    phase: 'idle', ax: 0, az: 0, bx: 0, bz: 0, rx: 0, rz: 0, lx: 0, lz: 0, cool: 0,
  });
  st.cool = Math.max(0, st.cool - dt);
  t.setTorch(st.phase === 'burn');
  if (fire.info.burning === 0) {
    st.phase = 'idle';
    return null;
  }
  const flee = fleeInput(t, fire, 13);
  if (flee) return flee; // la sécurité prime, la ligne attendra

  if (st.phase === 'idle') {
    if (st.cool > 0) return null; // stationné : le front digère la dernière ligne
    let best = -Infinity;
    let bx = fire.info.cx;
    let bz = fire.info.cz;
    for (const c of fire.active) {
      const d = (c.x - fire.info.cx) * fire.windX + (c.z - fire.info.cz) * fire.windZ;
      if (d > best) { best = d; bx = c.x; bz = c.z; }
    }
    const fx = bx + fire.windX * TORCH_LEAD;
    const fz = bz + fire.windZ * TORCH_LEAD;
    const px = -fire.windZ;
    const pz = fire.windX;
    // Il attaque la ligne par le bout le plus proche de lui
    const s = (t.pos.x - fx) * px + (t.pos.z - fz) * pz >= 0 ? 1 : -1;
    st.ax = fx + px * TORCH_HALF * s;
    st.az = fz + pz * TORCH_HALF * s;
    st.bx = fx - px * TORCH_HALF * s;
    st.bz = fz - pz * TORCH_HALF * s;
    st.phase = 'toA';
  }
  if (st.phase === 'toA') {
    if (Math.hypot(st.ax - t.pos.x, st.az - t.pos.z) < 6) {
      st.phase = 'burn';
      // Première goutte tout de suite, sous le véhicule : le fil part d'ici
      st.lx = t.pos.x - Math.sin(t.heading) * 3.4;
      st.lz = t.pos.z - Math.cos(t.heading) * 3.4;
      fire.igniteControlled(st.lx, st.lz);
    } else {
      STAND.x = st.ax;
      STAND.z = st.az;
      return seekInput(t, STAND, 0, true);
    }
  }
  if (st.phase === 'burn') {
    // Dépôt CONTINU tous les 4 m entre la dernière goutte et le point courant
    // (derrière le véhicule). Robuste au lag : le fil ne se troue plus.
    layAlong(st, t.pos.x - Math.sin(t.heading) * 3.4, t.pos.z - Math.cos(t.heading) * 3.4,
      4, (x, z) => fire.igniteControlled(x, z));
    if (Math.hypot(st.bx - t.pos.x, st.bz - t.pos.z) < 5) {
      // Ligne posée : repli à l'opposé du foyer, long répit
      const ax = t.pos.x - fire.info.cx;
      const az = t.pos.z - fire.info.cz;
      const al = Math.hypot(ax, az) || 1;
      st.rx = t.pos.x + (ax / al) * 28;
      st.rz = t.pos.z + (az / al) * 28;
      st.cool = 50;
      st.phase = 'retreat';
    } else {
      STAND.x = st.bx;
      STAND.z = st.bz;
      // Allure bridée : une ligne de brûlage se pose au pas, pas au galop
      const input = seekInput(t, STAND, 0, false);
      if (t.speed > BURN_SPEED) input.throttle = Math.min(input.throttle, -0.1);
      return input;
    }
  }
  if (st.phase === 'retreat') {
    if (Math.hypot(st.rx - t.pos.x, st.rz - t.pos.z) < 6) {
      st.phase = 'idle';
      return null;
    }
    STAND.x = st.rx;
    STAND.z = st.rz;
    return seekInput(t, STAND, 0, true);
  }
  return null;
}

const TRENCH_LEAD = 26;  // la tranchée se pose ~26 m devant le front qui court
const TRENCH_HALF = 30;  // demi-longueur de la ligne creusée
const TRENCH_STEP = 5;   // un coup de lame par cellule de feu (CELL = 5 m)

// Tranchée coupe-feu autonome du VTP de la brigade : creuse (fire.dig) une
// ligne perpendiculaire au vent, en avant du front le plus sous le vent, pour
// couper la propagation - puis se replie et laisse le feu buter dessus.
// C'est l'équivalent « pelle mécanique » de l'aiTorchStep du VLHR. Sans front
// à couper, il retombe sur la sécurisation des braises (aiSnuffStep).
export function aiTrenchStep(t, fire, dt) {
  const st = t._trenchAI || (t._trenchAI = {
    phase: 'idle', ax: 0, az: 0, bx: 0, bz: 0, rx: 0, rz: 0, lx: 0, lz: 0, last: null, cool: 0,
  });
  st.cool = Math.max(0, st.cool - dt);
  if (fire.info.burning === 0) { st.phase = 'idle'; return aiSnuffStep(t, fire, dt); }
  const flee = fleeInput(t, fire, 13);
  if (flee) { st.last = null; return flee; }

  if (st.phase === 'idle') {
    // Répit fini ? sinon on va sécuriser les braises en attendant
    if (st.cool > 0) return aiSnuffStep(t, fire, dt);
    let best = -Infinity;
    let bx = fire.info.cx;
    let bz = fire.info.cz;
    for (const c of fire.active) {
      const d = (c.x - fire.info.cx) * fire.windX + (c.z - fire.info.cz) * fire.windZ;
      if (d > best) { best = d; bx = c.x; bz = c.z; }
    }
    const fx = bx + fire.windX * TRENCH_LEAD;
    const fz = bz + fire.windZ * TRENCH_LEAD;
    const px = -fire.windZ;
    const pz = fire.windX;
    const s = (t.pos.x - fx) * px + (t.pos.z - fz) * pz >= 0 ? 1 : -1;
    st.ax = fx + px * TRENCH_HALF * s;
    st.az = fz + pz * TRENCH_HALF * s;
    st.bx = fx - px * TRENCH_HALF * s;
    st.bz = fz - pz * TRENCH_HALF * s;
    st.phase = 'toA';
  }
  if (st.phase === 'toA') {
    if (Math.hypot(st.ax - t.pos.x, st.az - t.pos.z) < 6) {
      st.phase = 'dig';
      st.lx = t.pos.x;
      st.lz = t.pos.z;
      st.last = fire.dig(st.lx, st.lz, null);
    } else {
      STAND.x = st.ax;
      STAND.z = st.az;
      return seekInput(t, STAND, 0, true);
    }
  }
  if (st.phase === 'dig') {
    // Creusement CONTINU tous les 5 m (robuste au lag) - le pont diagonal de
    // fire.dig est maintenu de cellule en cellule via st.last
    layAlong(st, t.pos.x, t.pos.z, TRENCH_STEP, (x, z) => { st.last = fire.dig(x, z, st.last); });
    if (Math.hypot(st.bx - t.pos.x, st.bz - t.pos.z) < 5) {
      const ax = t.pos.x - fire.info.cx;
      const az = t.pos.z - fire.info.cz;
      const al = Math.hypot(ax, az) || 1;
      st.rx = t.pos.x + (ax / al) * 28;
      st.rz = t.pos.z + (az / al) * 28;
      st.cool = 45;
      st.last = null;
      st.phase = 'retreat';
    } else {
      STAND.x = st.bx;
      STAND.z = st.bz;
      const input = seekInput(t, STAND, 0, false);
      if (t.speed > BURN_SPEED) input.throttle = Math.min(input.throttle, -0.1);
      return input;
    }
  }
  if (st.phase === 'retreat') {
    if (Math.hypot(st.rx - t.pos.x, st.rz - t.pos.z) < 6) { st.phase = 'idle'; return null; }
    STAND.x = st.rx;
    STAND.z = st.rz;
    return seekInput(t, STAND, 0, true);
  }
  return null;
}

// Sécurisation des braises par le VTP de la brigade : rejoint la cellule
// brûlée qui couve le plus près et la noie par à-coups (fire.snuffAt, comme
// l'équipe au sol). Sans braises à traiter, il reste posté.
export function aiSnuffStep(t, fire, dt) {
  const st = t._snuffAI || (t._snuffAI = { cool: 0 });
  st.cool = Math.max(0, st.cool - dt);
  const flee = fleeInput(t, fire, 14);
  if (flee) return flee;
  let best = Infinity;
  let cx = 0;
  let cz = 0;
  let found = false;
  for (const c of fire.smolder) {
    if (c.smolder < 4) continue; // presque éteinte : pas la peine de rouler
    const d2 = (c.x - t.pos.x) ** 2 + (c.z - t.pos.z) ** 2;
    if (d2 < best) { best = d2; cx = c.x; cz = c.z; found = true; }
  }
  if (!found) return null;
  if (best > 8 * 8) {
    STAND.x = cx;
    STAND.z = cz;
    return seekInput(t, STAND, 0, true);
  }
  if (st.cool === 0) {
    st.cool = 1.4;
    fire.snuffAt(cx, cz, 7);
  }
  return { throttle: t.speed > 0.6 ? -0.5 : 0, steer: 0, handbrake: false };
}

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
