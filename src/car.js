import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { heightAt, slopeAt, roadDist, roadCenterX, TRAIL_HALF } from './terrain.js';

// Mode nuit global (pose par l'ambiance) : phares allumes, feux de position
// plus vifs, halos de gyros bien visibles au sol
let NIGHT = false;
export function setNightLights(v) { NIGHT = v; }


// Physique arcade : vitesse 2D avant/latéral, braquage modèle bicyclette.
const ACCEL = 22;
const BRAKE = 34;
const MAX_SPEED = 60;         // asymptote ; pointe réelle ~80 km/h (frein aéro)
const DRAG = 0.4;
const WHEELBASE = 3.7;
const STEER_MAX = 0.64;       // lock un peu plus franc → rayon de braquage plus court à basse vitesse
const STEER_FALLOFF = 0.085;  // le lock se referme un chouïa moins vite avec la vitesse
const YAW_MAX = 1.7;
const GRAVITY = 16;

const GRIP_TRAIL = 7.5;       // piste : plus d'accroche latérale → placement net
const GRIP_GRASS = 5.6;       // hors-piste : moins de glisse molle (précision) sans tuer le dérapage
const GRIP_HANDBRAKE = 2;

// Boîte de vitesses AUTOMATIQUE : vitesse (m/s) atteinte au régime max de
// chaque rapport. On passe au supérieur près de la zone rouge, on rétrograde
// quand le régime retombe. Le dernier rapport dépasse un peu MAX_SPEED pour ne
// pas taper la butée en pointe.
const GEAR_VMAX = [7, 12.5, 19, 26, 34];
const GEAR_IDLE = 0;      // régime affiché à l'arrêt : aiguille au repos (0)

// Suspension de caisse : ressort sous-amorti (ça tangue un peu puis se pose),
// les roues suivent le sol exactement et absorbent le petit relief
const SUSP_K = 90;        // raideur
const SUSP_C = 13;        // amortissement (critique ≈ 19 → léger rebond)
// Débattement max de la caisse autour du sol moyen : calé sous le débattement
// visuel des roues (0.28) - au-delà elles pendaient dans le vide ou
// s'enterraient dans la piste
const SUSP_TRAVEL = 0.22;

const WHEEL_R = 0.62;
const WHEEL_X = 1.2;
const WHEEL_Z = 1.95;
const LIFT = 0.35;

// --- Aides géométrie partagées par les constructeurs de véhicules ---
const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const rbox = (w, h, d, r = 0.06) => new RoundedBoxGeometry(w, h, d, 2, r);
const cylX = (r, h, s = 16) => { const g = new THREE.CylinderGeometry(r, r, h, s); g.rotateZ(Math.PI / 2); return g; };
const cylY = (r, h, s = 16) => new THREE.CylinderGeometry(r, r, h, s);
const cylZ = (r, h, s = 16) => { const g = new THREE.CylinderGeometry(r, r, h, s); g.rotateX(Math.PI / 2); return g; };

// Hachures jaune/rouge réglementaires (texture générée) - une par véhicule,
// pour pouvoir libérer la texture quand le mesh est remplacé
function makeChevronMat() {
  const chevCanvas = document.createElement('canvas');
  chevCanvas.width = 256; chevCanvas.height = 128;
  const ctx = chevCanvas.getContext('2d');
  ctx.fillStyle = '#d81f27';
  ctx.fillRect(0, 0, 256, 128);
  ctx.save();
  ctx.translate(128, 64);
  ctx.rotate(-Math.PI / 4);
  ctx.fillStyle = '#f4c40e';
  const span = Math.hypot(256, 128);
  for (let x = -span; x < span; x += 154) ctx.fillRect(x, -span, 77, span * 2);
  ctx.restore();
  const chevronTex = new THREE.CanvasTexture(chevCanvas);
  chevronTex.colorSpace = THREE.SRGBColorSpace;
  return new THREE.MeshStandardMaterial({ map: chevronTex, roughness: 0.5 });
}

// --- Matériaux PARTAGÉS par toute la flotte (créés UNE fois au chargement du
// module). Quand le renderer re-hash les matériaux (changement du nombre de
// lumières), il n'en traverse plus qu'une vingtaine au lieu de centaines
// (chaque camion créait son propre jeu) : mini-freezes en moins, mémoire en
// moins. SEULS les matériaux animés PAR UNITÉ restent créés par véhicule :
// optiques (makeLampMats) et signalisation (makeBeaconMats).
const M_SHARED = (color, o = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.6, ...o });
const SHARED = {
  red: M_SHARED('#d81f27', { roughness: 0.5 }),
  redDark: M_SHARED('#a5161d', { roughness: 0.6 }),
  white: M_SHARED('#eef1f3', { roughness: 0.45 }),
  glass: M_SHARED('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.18 }),
  glassLit: M_SHARED('#9bc0d6', { roughness: 0.1, metalness: 0.5, emissive: '#6f9bb5', emissiveIntensity: 0.3 }),
  black: M_SHARED('#16171a', { roughness: 0.9 }),
  dark: M_SHARED('#26282c', { roughness: 0.8 }),
  cabin: M_SHARED('#0e0f12', { roughness: 0.95 }), // creux d'habitacle (VTP)
  steel: M_SHARED('#bfc4ca', { roughness: 0.4, metalness: 0.5 }),
  steelDark: M_SHARED('#7d828a', { roughness: 0.5, metalness: 0.4 }),
  yellow: M_SHARED('#f4c40e', { roughness: 0.5 }),
  amber: M_SHARED('#ffe08a', { emissive: '#ffcf5a', emissiveIntensity: 0.8 }),
  whiteLens: M_SHARED('#f2f5f7', { emissive: '#dfe7ec', emissiveIntensity: 0.4 }),
  cream: M_SHARED('#e8e0cd', { roughness: 0.7 }), // tuyau enroulé écru
  // Van banalise : tole NOIRE, sans marquage. Un peu moins rugueuse que le
  // reste pour qu'elle accroche la lumiere - un noir mat absorbe tout et la
  // caisse se lit alors comme une silhouette plate.
  // GRAPHITE, pas noir. Un vrai noir se confond avec les garnitures d'arches et
  // de pneus — qui couvrent une bonne part de la silhouette — et la caisse ne se
  // lit plus que comme une découpe. Le van reste sombre et discret, mais ses
  // volumes ressortent.
  vanBody: M_SHARED('#454b55', { roughness: 0.42 }),
  vanBodyDark: M_SHARED('#2a2e35', { roughness: 0.5 }),
  blackDS: M_SHARED('#16171a', { roughness: 0.9, side: THREE.DoubleSide }),
  glassDS: M_SHARED('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.18, side: THREE.DoubleSide }),
};

// Optiques animées PAR UNITÉ (phares/stop/recul pilotés par Car.update -
// partagées, freiner allumerait les feux de toute la flotte). Le feu de
// recul reste SÉPARÉ des manomètres/optiques statiques (whiteLens), sinon
// la marche arrière allumait aussi les cadrans de la pompe.
function makeLampMats() {
  return {
    lens: M_SHARED('#fff6d9', { emissive: '#fff0c0', emissiveIntensity: 0.55 }),
    redLens: M_SHARED('#e23b2f', { emissive: '#c41f14', emissiveIntensity: 0.35 }),
    revLens: M_SHARED('#f2f5f7', { emissive: '#dfe7ec', emissiveIntensity: 0.35 }),
  };
}

// Hachures réglementaires : une seule texture pour toute la flotte
let _chevronShared = null;
function sharedChevronMat() {
  if (!_chevronShared) _chevronShared = makeChevronMat();
  return _chevronShared;
}

// HORLOGE DE SIGNALISATION, partagée par TOUS les véhicules. Elle était prise
// sur le `_time` de chaque camion : or les renforts ne sont pas mis à jour tant
// que le convoi est rangé, leur horloge prenait donc du retard et ne le
// rattrapait jamais - gyros et rampes flashaient chacun dans son coin. Avec une
// horloge unique, l'unité clignote comme un seul homme. Avancée une fois par
// image depuis main.js.
let beaconT = 0;
export function updateBeaconClock(dt) { beaconT += dt; }

// Matériaux de signalisation (gyros, lightbar, LEDs) : créés PAR véhicule,
// chaque unité anime ses propres intensités. Lentilles opaques givrées -
// l'animation vient du capot entier qui s'illumine, pas de LEDs visibles.
function makeBeaconMats() {
  const frosted = () => new THREE.MeshStandardMaterial({
    color: '#2d4a7d', roughness: 0.8, emissive: '#4d8dff', emissiveIntensity: 0.04,
  });
  return {
    domeMat: new THREE.MeshStandardMaterial({
      color: '#2d4a7d', roughness: 0.7, emissive: '#4d8dff', emissiveIntensity: 0.05,
    }),
    rotorMat: new THREE.MeshStandardMaterial({
      color: '#2d4a7d', emissive: '#bcd9ff', emissiveIntensity: 0,
    }),
    ledMatA: new THREE.MeshStandardMaterial({ color: '#2d4a7d', emissive: '#4d8dff', emissiveIntensity: 0 }),
    ledMatB: new THREE.MeshStandardMaterial({ color: '#2d4a7d', emissive: '#4d8dff', emissiveIntensity: 0 }),
    barLensA: frosted(),
    barLensB: frosted(),
  };
}

// --- PARITÉ D'ÉCLAIRAGE. three.js recompile TOUS les matériaux dès que le
// nombre de lumières visibles change - et le compte est suivi PAR TYPE
// (NUM_SPOT_LIGHTS / NUM_POINT_LIGHTS sont des defines de shader). Un modèle
// avec moins de projecteurs qu'un autre provoquait donc un gros freeze à
// chaque changement de véhicule (l'ambulance en a 6, les autres 4).
// On complète ici chaque modèle jusqu'au budget commun avec des lumières
// INERTES (intensité 0) rangées dans beacons.pads - update() n'y touche
// jamais, et stripRealLights les retire comme les autres.
const SPOT_BUDGET = 6;  // projecteurs par carrosserie (hors phares _spot)
const POINT_BUDGET = 1; // le pick-up porte en plus la lampe de sa torche
function addLightParity(parent, beacons) {
  beacons.pads = [];
  // Ce qui est DÉJÀ posé sur la carrosserie (torche du pick-up comprise)
  let ns = 0;
  let np = 0;
  parent.traverse((o) => {
    if (o.isSpotLight) ns++;
    else if (o.isPointLight) np++;
  });
  for (; np < POINT_BUDGET; np++) {
    const p = new THREE.PointLight('#000000', 0, 0.1);
    parent.add(p);
    beacons.pads.push(p);
  }
  for (; ns < SPOT_BUDGET; ns++) {
    const s = new THREE.SpotLight('#000000', 0, 0.1, 0.1, 1, 1);
    s.target.position.set(0, -1, 0);
    parent.add(s, s.target);
    beacons.pads.push(s);
  }
}

// Lance incendie articulée partagée par tous les véhicules : col de cygne
// fluide. Base fixe (bride boulonnée) → pivot d'azimut (colonne + volant) →
// pivot d'élévation (boucle + fût + buse). Le jeu oriente les deux pivots vers
// le point visé, et l'eau part du repère `tip` au bout de la buse.
function buildMonitor({ red, yellow, black, dark }) {
  const monitor = new THREE.Group();
  const part = (geo, mat, x, y, z, rot, parent = monitor) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    parent.add(m);
    return m;
  };
  // Base fixe : bride ronde + embase + boulons
  part(cylY(0.15, 0.03, 16), red, 0, 0.015, 0);
  part(cylY(0.09, 0.06, 12), red, 0, 0.05, 0);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    part(cylY(0.016, 0.045, 6), dark, Math.cos(a) * 0.115, 0.02, Math.sin(a) * 0.115);
  }
  // Pivot d'azimut : colonne, bague laiton, grand volant
  const yawG = new THREE.Group();
  monitor.add(yawG);
  part(cylY(0.05, 0.2, 10), red, 0, 0.16, 0, null, yawG);
  part(cylY(0.062, 0.04, 12), yellow, 0, 0.25, 0, null, yawG);
  part(cylX(0.065, 0.026, 12), black, -0.08, 0.15, 0, null, yawG);
  part(cylX(0.018, 0.05, 8), black, -0.065, 0.15, 0, null, yawG);
  // Pivot d'élévation en tête de colonne : boucle du monitor + fût + buse
  const pitchG = new THREE.Group();
  pitchG.position.y = 0.27;
  yawG.add(pitchG);
  const pts = [];
  for (let d = 0; d <= 300; d += 25) {
    const a = (d * Math.PI) / 180;
    const ox = Math.min(0.1, (d / 50) * 0.1); // décalage latéral progressif
    pts.push(new THREE.Vector3(ox, 0.01 + 0.1 * Math.sin(a), -0.1 + 0.1 * Math.cos(a)));
  }
  pts.push(new THREE.Vector3(0.1, 0.06, 0.16)); // fût court vers l'avant-haut
  pts.push(new THREE.Vector3(0.1, 0.14, 0.3));
  const path = new THREE.CatmullRomCurve3(pts);
  const tube = new THREE.Mesh(new THREE.TubeGeometry(path, 48, 0.05, 10, false), red);
  tube.castShadow = true;
  pitchG.add(tube);
  part(cylZ(0.065, 0.05, 12), black, 0.1, 0.11, 0.25, [-0.53, 0, 0], pitchG); // bague déflecteur
  part(cylZ(0.052, 0.14, 12), black, 0.1, 0.17, 0.35, [-0.53, 0, 0], pitchG); // buse noire
  // Volant d'élévation, calé contre le fût comme celui d'azimut l'est contre
  // la colonne. Il était posé à x = 0,17 : soit AU CENTRE de la boucle, hors
  // d'atteinte du tube (dont le rayon extérieur plafonne à 0,15) - un disque
  // noir qui flottait tout seul à côté de la lance.
  part(cylX(0.014, 0.05, 8), black, 0.055, 0.01, 0, null, pitchG);            // moyeu
  part(cylX(0.045, 0.024, 10), black, 0.075, 0.01, 0, null, pitchG);          // petit volant
  // Bout de buse : d'ici part l'eau, +Z aligné sur le jet
  const tip = new THREE.Object3D();
  tip.position.set(0.1, 0.205, 0.41);
  tip.rotation.x = -0.53;
  pitchG.add(tip);
  return { base: monitor, yaw: yawG, pitch: pitchG, tip };
}

// Libère géométries, matériaux et textures d'un mesh retiré de la scène
// (changement de modèle de véhicule à chaud)
function disposeTree(root) {
  const mats = new Set();
  root.traverse((o) => {
    if (o.isMesh) {
      o.geometry.dispose();
      mats.add(o.material);
    }
  });
  for (const m of mats) {
    if (m.map) m.map.dispose();
    m.dispose();
  }
}

// CCF medium-poly : volumes en RoundedBox (coins chanfreinés), tubes 16 segments,
// puits de roue fermés. Repère : +Z avant, +X droite, +Y haut.
function buildTruckMesh() {
  const truck = new THREE.Group();
  const bodyG = new THREE.Group();
  bodyG.position.y = LIFT;
  truck.add(bodyG);

  const { red, redDark, white, glass, glassLit, black, dark, steel, steelDark, yellow, amber, whiteLens, cream } = SHARED;
  const { lens, redLens, revLens } = makeLampMats();

  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    bodyG.add(m);
    return m;
  };

  // --- Hachures jaune/rouge ---
  const chevronMat = sharedChevronMat();
  const addChevron = (w, h, x, y, z, rotY = 0) => {
    const p = new THREE.Mesh(new THREE.PlaneGeometry(w, h), chevronMat);
    p.position.set(x, y, z);
    p.rotation.y = rotY;
    bodyG.add(p);
  };

  // ===== CHÂSSIS & DESSOUS PLEIN =====
  add(rbox(2.06, 0.44, 6.3, 0.05), dark, 0, 0.55, 0.05);
  const axle = cylX(0.13, 2.3, 12);
  for (const az of [WHEEL_Z, -WHEEL_Z]) {
    add(axle, steelDark, 0, WHEEL_R - LIFT, az);
    add(cylY(0.24, 0.36, 10), steelDark, 0, WHEEL_R - LIFT, az);
  }
  add(cylZ(0.08, 3.6, 10), steelDark, 0, WHEEL_R - LIFT, 0);
  // Puits de roue fermés : parois larges, jointives avec la voûte des ailes
  for (const wz of [WHEEL_Z, -WHEEL_Z]) {
    add(box(0.5, 0.95, 1.9), black, -0.72, 0.75, wz, null, false);
    add(box(0.5, 0.95, 1.9), black, 0.72, 0.75, wz, null, false);
  }
  // Coffres d'équipement pleine hauteur entre les essieux
  add(rbox(0.55, 0.75, 2.0, 0.05), dark, -0.78, 0.75, 0.0);
  add(rbox(0.55, 0.75, 2.0, 0.05), dark, 0.78, 0.75, 0.0);
  // Jupes sous cabine et sous citerne : rouges à l'extérieur (carrosserie),
  // l'intérieur des puits de roue reste noir
  add(rbox(2.26, 0.45, 0.3, 0.04), red, 0, 0.92, 3.0, null, false);
  add(rbox(2.26, 0.45, 0.42, 0.04), red, 0, 0.92, 0.86, null, false);
  add(rbox(2.26, 0.4, 1.22, 0.05), red, 0, 0.95, -0.46, null, false);
  add(rbox(2.26, 0.4, 0.34, 0.05), red, 0, 0.95, -3.0, null, false);
  // Bas de caisse continu : raccords rouges entre les jupes et les arches -
  // la ligne rouge court sous les portes, seule l'ouverture de roue reste noire
  for (const s of [-1, 1]) {
    for (const cz of [1.0, 2.88, -1.0, -2.88]) {
      add(rbox(0.07, 0.45, 0.32, 0.02), red, s * 1.12, 0.92, cz, null, false);
    }
  }
  // Bloc technique cabine/citerne + échappement fixé dessus
  add(rbox(1.9, 1.1, 0.48, 0.05), dark, 0, 1.6, 0.4);
  // Échappement vertical : sorti sur le flanc du bloc technique (plus enterré
  // dedans), tube droit + garde-chaleur, embout sombre, brides de fixation
  add(cylY(0.06, 1.3, 12), steelDark, 1.03, 1.55, 0.4);
  add(cylY(0.095, 1.05, 12), steel, 1.03, 1.45, 0.4);
  add(cylY(0.065, 0.08, 12), dark, 1.03, 2.18, 0.4, null, false); // embout
  add(box(0.12, 0.08, 0.1), dark, 0.98, 1.85, 0.4, null, false);  // brides vers le bloc
  add(box(0.12, 0.08, 0.1), dark, 0.98, 1.1, 0.4, null, false);

  // ===== CABINE DOUBLE : un seul volume arrondi (pas d'effet « couvercle ») =====
  add(rbox(2.3, 1.66, 2.5, 0.1), red, 0, 1.93, 1.9);
  // Avant monobloc : nez + pente de pare-brise extrudés d'une seule pièce
  // avec chanfrein - le pare-brise est une facette du corps, pas un ajout.
  {
    const prof = new THREE.Shape();
    // shapeX = -z (le rotateY(π/2) qui suit inverse l'axe)
    prof.moveTo(-3.02, 0.75);   // arrière-bas, noyé dans la cabine
    prof.lineTo(-3.29, 0.75);   // bas du nez
    prof.lineTo(-3.29, 1.72);   // haut du nez
    prof.lineTo(-3.12, 2.7);    // sommet de la pente (sous la ligne de toit)
    prof.lineTo(-3.02, 2.7);    // retour dans la cabine
    prof.closePath();
    const frontGeo = new THREE.ExtrudeGeometry(prof, {
      depth: 2.22, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 2,
    });
    frontGeo.rotateY(Math.PI / 2);
    frontGeo.translate(-1.11, 0, 0);
    const front = new THREE.Mesh(frontGeo, red);
    front.castShadow = true;
    bodyG.add(front);
  }
  // Vitrage encastré affleurant dans la facette inclinée (pente ≈ 0.16 rad)
  add(box(2.02, 0.72, 0.06), glass, 0, 2.24, 3.27, [-0.159, 0, 0]);
  add(box(2.0, 0.14, 0.05), glassLit, 0, 2.48, 3.23, [-0.159, 0, 0]);
  add(box(0.09, 0.74, 0.08), red, 0, 2.24, 3.29, [-0.159, 0, 0]); // montant central
  add(box(0.5, 0.03, 0.05), black, -0.5, 1.92, 3.32, [-0.159, 0, 0], false); // essuie-glaces
  add(box(0.5, 0.03, 0.05), black, 0.5, 1.92, 3.32, [-0.159, 0, 0], false);
  for (const mx of [-0.5, 0, 0.5]) add(box(0.14, 0.07, 0.08), amber, mx, 2.7, 3.19, [-0.159, 0, 0], false);

  // Calandre type Renault sur le nez (lamelles + losange)
  add(rbox(1.6, 0.44, 0.08, 0.03), dark, 0, 1.0, 3.33, null, false);
  for (let i = 0; i < 3; i++) add(box(1.52, 0.055, 0.05), steelDark, 0, 0.86 + i * 0.14, 3.37, null, false);
  add(box(0.18, 0.18, 0.04), steel, 0, 1.04, 3.39, [0, 0, Math.PI / 4], false);
  addChevron(0.24, 0.7, -1.02, 1.25, 3.34);
  addChevron(0.24, 0.7, 1.02, 1.25, 3.34);

  // ===== PARE-CHOCS SOMBRE + OPTIQUES BASSES AUX ANGLES (comme le Midlum) =====
  add(rbox(2.34, 0.4, 0.3, 0.06), dark, 0, 0.58, 3.22);
  for (const sx of [-1, 1]) {
    add(rbox(0.56, 0.28, 0.08, 0.025), black, sx * 0.8, 0.6, 3.36);
    add(box(0.26, 0.18, 0.05), lens, sx * 0.72, 0.6, 3.41, null, false);   // phare
    add(box(0.12, 0.18, 0.05), amber, sx * 0.97, 0.6, 3.41, null, false);  // clignotant
  }
  add(box(0.4, 0.14, 0.03), white, 0, 0.6, 3.39, null, false);             // plaque avant

  // ===== PORTES : rainure de contour sombre + panneau fin qui affleure,
  // vitrage encastré à cadre fin - intégrées au flanc, plus « collées » dessus
  for (const sx of [-1, 1]) {
    for (const dz of [2.52, 1.38]) {
      add(box(0.04, 1.46, 1.02), redDark, sx * 1.16, 1.8, dz, null, false);   // rainure de contour
      add(rbox(0.06, 1.38, 0.94, 0.02), red, sx * 1.18, 1.8, dz);             // panneau de porte
      add(box(0.05, 0.54, 0.78), black, sx * 1.205, 2.18, dz, null, false);   // cadre de vitre
      add(box(0.05, 0.46, 0.7), glass, sx * 1.215, 2.18, dz, null, false);    // vitre affleurante
      add(box(0.04, 0.12, 0.3), redDark, sx * 1.21, 1.6, dz - 0.24, null, false); // platine
      add(rbox(0.06, 0.05, 0.22, 0.01), steel, sx * 1.225, 1.6, dz - 0.24, null, false); // poignée
    }
    add(box(0.36, 0.06, 0.55), steel, sx * 1.02, 0.62, 0.86, null, false);
    // Rétroviseur rapproché de la caisse
    add(box(0.2, 0.03, 0.04), dark, sx * 1.26, 2.4, 3.0, null, false);
    add(rbox(0.12, 0.4, 0.1, 0.03), dark, sx * 1.4, 2.32, 3.02);
    add(box(0.09, 0.34, 0.02), glassLit, sx * 1.43, 2.32, 3.03, null, false);
  }

  // ===== CAGE ÉPURÉE (angles droits, raccords cubiques, collée au corps) =====
  const JB = box(0.1, 0.1, 0.1);
  const J = (x, y, z) => add(JB, white, x, y, z, null, false);
  for (const s of [-1, 1]) {
    // Montant bas vertical (pare-chocs → coude au bas du pare-brise)
    add(cylY(0.055, 1.26), white, s * 1.06, 1.13, 3.44);
    // Montant incliné : même pente que le pare-brise (0.172 rad), du coude au rail
    add(cylY(0.055, 1.17), white, s * 1.06, 2.275, 3.34, [-0.172, 0, 0]);
    // Rails de toit posés sur pieds, jusqu'à la jonction oblique
    add(cylZ(0.05, 2.64), white, s * 1.06, 2.85, 1.92);         // rail 0.6 → 3.24
    for (const pz of [3.0, 1.9, 0.72]) add(cylY(0.05, 0.14), white, s * 1.06, 2.78, pz, null, false);
    J(s * 1.06, 1.72, 3.44);   // coude bas pare-brise (les deux montants s'y rejoignent)
    J(s * 1.06, 2.85, 3.24);   // jonction oblique montant → rail
    J(s * 1.06, 2.85, 0.62);
    // Ancrage bas dans le pare-chocs
    add(cylZ(0.045, 0.2), white, s * 1.06, 0.6, 3.34, null, false);
  }
  // Barre de capot au niveau du coude (jonction nez / pare-brise)
  add(cylX(0.05, 2.12), white, 0, 1.72, 3.44);
  // Crossbar au sommet du pare-brise, dans l'alignement des rails
  add(cylX(0.055, 2.12), white, 0, 2.85, 3.24);
  // Crossbar arrière du rack de toit
  add(cylX(0.05, 2.12), white, 0, 2.85, 0.62, null, false);

  // ===== PARE-BUFFLE CCF (structure basse enveloppante, type Midlum) =====
  // Deux barres qui font le tour du nez et reviennent vers les ailes,
  // barreaux devant les phares, arceau central sur la calandre, treuil.
  for (const wy of [0.62, 1.08]) {
    add(cylX(0.05, 2.36), white, 0, wy, 3.56);                            // barre frontale large
    for (const s of [-1, 1]) {
      add(cylZ(0.05, 0.52), white, s * 1.25, wy, 3.33, [0, -s * 0.3, 0]); // retour d'angle vers l'aile
      J(s * 1.18, wy, 3.56);
    }
  }
  // Barreaux verticaux devant les phares
  for (const gx of [-0.94, -0.66, 0.66, 0.94]) add(cylY(0.03, 0.5), white, gx, 0.85, 3.58);
  // Arceau central : deux montants encadrant la calandre + traverse
  for (const s of [-1, 1]) {
    add(cylY(0.045, 1.18), white, s * 0.38, 1.19, 3.5);
    add(cylZ(0.04, 0.18), white, s * 0.38, 1.75, 3.44, null, false); // liaison à la barre de capot
    J(s * 0.38, 1.08, 3.52);
  }
  add(cylX(0.045, 0.8), white, 0, 1.48, 3.5);                        // traverse de l'arceau
  // Struts de fixation au pare-chocs
  add(cylZ(0.045, 0.26), white, -0.6, 0.62, 3.44, null, false);
  add(cylZ(0.045, 0.26), white, 0.6, 0.62, 3.44, null, false);
  // Treuil monté entre les barres
  add(rbox(0.52, 0.26, 0.18, 0.03), dark, 0, 0.86, 3.44);
  add(cylX(0.08, 0.32, 10), steel, 0, 0.86, 3.5);
  add(box(0.07, 0.12, 0.05), steelDark, 0, 0.7, 3.52, null, false); // crochet

  // ===== CITERNE : le sommet blanc plonge dans le corps rouge (jointure invisible) =====
  add(rbox(2.3, 1.2, 3.3, 0.09), red, 0, 1.75, -1.5);
  add(rbox(2.16, 0.46, 3.16, 0.05), white, 0, 2.5, -1.5);
  for (const sx of [-1, 1]) {
    add(cylZ(0.03, 3.0, 10), steel, sx * 1.0, 2.85, -1.5, null, false);
    add(cylY(0.03, 0.14, 8), steel, sx * 1.0, 2.79, -0.15, null, false);
    add(cylY(0.03, 0.14, 8), steel, sx * 1.0, 2.79, -2.85, null, false);
  }
  // Relief du sommet blanc : trappes de remplissage, trappe d'accès,
  // passerelles antidérapantes et évent - fini la dalle plate
  for (const hz of [-1.4, -2.3]) {
    add(cylY(0.16, 0.02, 16), steelDark, 0.62, 2.74, hz, null, false);   // collerette
    add(cylY(0.15, 0.05, 16), red, 0.62, 2.75, hz);                      // trappe ronde
    add(box(0.16, 0.03, 0.05), steel, 0.62, 2.79, hz, null, false);      // poignée
  }
  add(rbox(0.38, 0.07, 0.6, 0.02), white, -0.5, 2.74, -0.9);             // trappe d'accès
  add(box(0.05, 0.03, 0.34), steel, -0.36, 2.79, -0.9, null, false);     // charnière
  add(box(0.1, 0.03, 0.06), steelDark, -0.62, 2.79, -0.9, null, false);  // loquet
  add(box(0.2, 0.025, 1.9), steelDark, 0.2, 2.745, -1.9, null, false);   // passerelles antidérapantes
  add(box(0.2, 0.025, 1.9), steelDark, -0.2, 2.745, -1.9, null, false);
  add(cylY(0.045, 0.09, 10), steelDark, 0.55, 2.77, -0.55, null, false); // évent
  add(cylY(0.06, 0.02, 10), steel, 0.55, 2.81, -0.55, null, false);      // chapeau d'évent
  // Casiers à volets roulants : caisson sombre, lamelles pleines rouges,
  // cadre acier sur les quatre côtés, barre de tirage centrale
  for (const sx of [-1, 1]) {
    for (const cz of [-0.72, -2.28]) { // les deux volets presque jointifs au centre
      add(box(0.04, 0.94, 1.44), redDark, sx * 1.14, 1.78, cz, null, false);  // fond du caisson
      for (let r = 0; r < 7; r++) {
        add(box(0.03, 0.1, 1.3), red, sx * 1.155, 1.41 + r * 0.125, cz, null, false); // lamelles
      }
      add(box(0.04, 0.08, 1.5), steel, sx * 1.16, 2.28, cz, null, false);     // cadre haut
      add(box(0.04, 0.08, 1.5), steel, sx * 1.16, 1.29, cz, null, false);     // cadre bas
      add(box(0.04, 1.08, 0.08), steel, sx * 1.16, 1.78, cz + 0.72, null, false); // montants
      add(box(0.04, 1.08, 0.08), steel, sx * 1.16, 1.78, cz - 0.72, null, false);
      add(rbox(0.05, 0.07, 0.5, 0.015), steel, sx * 1.175, 1.43, cz, null, false); // barre de tirage
    }
    add(box(0.02, 0.1, 3.24), yellow, sx * 1.16, 1.16, -1.5, null, false);
  }
  // Échelle repliée sur le sommet gauche
  add(box(0.05, 0.05, 2.4), steel, -0.98, 2.78, -1.6, null, false);
  add(box(0.05, 0.05, 2.4), steel, -0.72, 2.78, -1.6, null, false);
  for (let r = 0; r < 6; r++) add(box(0.26, 0.04, 0.04), steel, -0.85, 2.78, -2.5 + r * 0.38, null, false);

  // ===== FACE ARRIÈRE type Sides : double dévidoir + collecteur de pompe =====
  // Châssis support des dévidoirs
  add(cylX(0.03, 2.0, 10), steel, 0, 2.2, -3.2, null, false);
  for (const px of [-1.0, 0, 1.0]) add(cylY(0.03, 1.0, 8), steel, px, 1.7, -3.2, null, false);
  // Deux grands dévidoirs côte à côte, tuyau écru
  for (const rx of [-0.52, 0.52]) {
    add(cylX(0.34, 0.05, 16), dark, rx - 0.28, 1.8, -3.2, null, false); // flasques
    add(cylX(0.34, 0.05, 16), dark, rx + 0.28, 1.8, -3.2, null, false);
    add(cylX(0.15, 0.52, 12), steelDark, rx, 1.8, -3.2);                // tambour
    add(cylX(0.28, 0.44, 14), cream, rx, 1.8, -3.2, null, false);       // tuyau enroulé
    add(box(0.05, 0.16, 0.05), red, rx + 0.3, 2.02, -3.26, null, false); // manivelle
  }
  // Collecteur de pompe : caisson, vannes rouges, manomètres, tuyauterie
  add(rbox(1.7, 0.38, 0.26, 0.04), dark, 0, 1.02, -3.12, null, false);
  add(cylX(0.045, 1.5, 10), steel, 0, 0.88, -3.22, null, false);        // rampe inférieure
  for (const vx of [-0.55, -0.18, 0.18]) {
    add(cylZ(0.09, 0.06, 10), red, vx, 1.05, -3.28, null, false);       // volants de vanne
    add(cylZ(0.035, 0.1, 8), steelDark, vx, 0.88, -3.28, null, false);  // sorties
  }
  add(cylZ(0.055, 0.05, 10), whiteLens, 0.5, 1.1, -3.27, null, false);  // manomètres
  add(cylZ(0.055, 0.05, 10), whiteLens, 0.68, 1.1, -3.27, null, false);
  // Tours de feux aux coins
  for (const sx of [-1, 1]) {
    add(rbox(0.24, 0.7, 0.1, 0.03), black, sx * 1.02, 1.5, -3.17);
    add(box(0.17, 0.17, 0.05), redLens, sx * 1.02, 1.72, -3.23, null, false);
    add(box(0.17, 0.17, 0.05), amber, sx * 1.02, 1.5, -3.23, null, false);
    add(box(0.17, 0.17, 0.05), revLens, sx * 1.02, 1.28, -3.23, null, false);
    // Poignée de montoir : entièrement sur la face arrière du sommet blanc,
    // les deux pattes traversent jusqu'à la paroi
    add(cylY(0.025, 0.42, 8), steel, sx * 0.95, 2.5, -3.15, null, false);
    add(box(0.04, 0.04, 0.1), steel, sx * 0.95, 2.66, -3.11, null, false);
    add(box(0.04, 0.04, 0.1), steel, sx * 0.95, 2.34, -3.11, null, false);
  }
  // Pare-chocs : chevrons rouge/jaune sur toute la largeur + marche + plaque
  add(rbox(2.34, 0.34, 0.3, 0.06), steelDark, 0, 0.6, -3.24);
  addChevron(2.28, 0.3, 0, 0.6, -3.4, Math.PI);
  add(box(1.7, 0.05, 0.3), steel, 0, 0.8, -3.28, null, false);
  add(box(0.44, 0.16, 0.04), white, 0, 0.58, -3.42, null, false);

  // ===== LANCE INCENDIE ARTICULÉE (buildMonitor) : posée sur la citerne =====
  const cannon = buildMonitor({ red, yellow, black, dark });
  cannon.base.position.set(0, 2.75, -0.8);
  bodyG.add(cannon.base);

  add(cylY(0.018, 0.5, 6), dark, 0.85, 2.95, 1.1, null, false); // antenne

  // ===== SIGNALISATION LUMINEUSE (matériaux partagés, voir makeBeaconMats) =====
  const bm = makeBeaconMats();
  const { domeMat, rotorMat, ledMatA, ledMatB, barLensA, barLensB } = bm;
  const beacons = { rotors: [], lights: [], mirrors: [], ...bm };

  // -- Lightbar fine et carrée, monture blanche assortie à la cage --
  {
    add(box(0.14, 0.05, 0.24), white, -0.7, 2.785, 2.6, null, false); // pieds
    add(box(0.14, 0.05, 0.24), white, 0.7, 2.785, 2.6, null, false);
    add(rbox(2.0, 0.06, 0.3, 0.02), white, 0, 2.83, 2.6);             // socle plat
    add(rbox(0.92, 0.09, 0.26, 0.008), barLensA, -0.53, 2.9, 2.6, null, false); // capot gauche (angles carrés)
    add(rbox(0.92, 0.09, 0.26, 0.008), barLensB, 0.53, 2.9, 2.6, null, false);  // capot droit
    add(box(0.14, 0.1, 0.28), white, 0, 2.9, 2.6, null, false);       // séparateur central, seul élément blanc
  }

  // -- Gyros rotatifs arrière : dôme opaque, segment lumineux qui balaie
  // l'extérieur de la lentille (l'animation reste bien visible) --
  const gyroPlate = cylY(0.14, 0.02, 16);
  const gyroBase = cylY(0.12, 0.035, 16);
  const gyroLens = cylY(0.105, 0.085, 16);
  // Miroir rotatif : petit bloc qui affleure la surface du dôme (dépassement minimal)
  const gyroMirror = box(0.05, 0.075, 0.04);

  function addGyro(x, y, z) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.add(new THREE.Mesh(gyroPlate, steelDark));
    const base = new THREE.Mesh(gyroBase, black);
    base.position.y = 0.028;
    const dome = new THREE.Mesh(gyroLens, domeMat);
    dome.position.y = 0.085;
    const rotor = new THREE.Group();
    rotor.position.y = 0.085;
    // Le rotor reste TOUJOURS visible : il porte le SpotLight balayant, et
    // masquer une lumière recompile tous les shaders. Seul le MIROIR (mesh)
    // est masqué gyros éteints.
    const mirror = new THREE.Mesh(gyroMirror, rotorMat);
    mirror.position.z = 0.088;
    mirror.visible = false;
    rotor.add(mirror);
    beacons.mirrors.push(mirror);
    g.add(base, dome, rotor);
    bodyG.add(g);
    beacons.rotors.push(rotor);
  }
  addGyro(-0.85, 2.73, -2.9);
  addGyro(0.85, 2.73, -2.9);

  // -- LEDs avant : modules encastrés en haut du nez, au-dessus de la calandre --
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.42, 0.16, 0.07), black, sx * 0.58, 1.5, 3.31, null, false);
    add(box(0.34, 0.09, 0.04), mat, sx * 0.58, 1.5, 3.36, null, false);
    add(box(0.44, 0.03, 0.08), steel, sx * 0.58, 1.6, 3.31, null, false);
  }
  // -- LEDs arrière : montées sur les tours de feux, symétriques et alignées --
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.26, 0.1, 0.14), black, sx * 1.02, 1.92, -3.19, null, false);
    add(box(0.2, 0.06, 0.05), mat, sx * 1.02, 1.92, -3.26, null, false);
  }

  // Reflets au sol des gyros, cales sur les VRAIS elements lumineux :
  // - deux flashs au sol devant la calandre, en SPOT dirige vers la piste
  //   (une PointLight arrosait aussi le nez du camion en bleu)
  for (const sx of [-1, 1]) {
    const L = new THREE.SpotLight('#3f7fff', 0, 18, 0.55, 0.9, 1.6);
    L.position.set(sx * 0.58, 1.4, 3.45);
    L.target.position.set(sx * 0.95, -1.2, 7.5);
    bodyG.add(L, L.target);
    beacons.lights.push(L);
  }
  // - un CONE balayant par gyro rotatif, enfant de son rotor : chaque faisceau
  //   part de sa lentille, vise le sol en oblique et tourne avec le miroir -
  //   la nappe s'etire du camion vers l'exterieur, pas de tache detachee
  beacons.sweeps = [];
  for (const rotor of beacons.rotors) {
    const sweep = new THREE.SpotLight('#4d8dff', 0, 22, 0.5, 0.85, 1.2);
    sweep.position.set(0, 0.1, 0.2);
    sweep.target.position.set(0, -3.2, 9);
    rotor.add(sweep, sweep.target);
    beacons.sweeps.push(sweep);
  }
  beacons.rotors[1].rotation.y = Math.PI; // les deux faisceaux en opposition

  // Lumière de parité INERTE : le pick-up porte une lampe de torche en plus -
  // tous les modèles exposent le même compte de lumières pour que changer de
  // véhicule ne change jamais le nombre de lumières (sinon three.js
  // recompile tous les shaders → freeze).
  addLightParity(bodyG, beacons);

  // ===== GARDE-BOUE : arc lisse noir, voûte jointive avec les parois du puits =====
  const archGeo = box(0.52, 0.1, 0.36);
  const fenderEnd = box(0.52, 0.24, 0.1);
  const flapGeo = box(0.45, 0.38, 0.04);
  const FR = 0.87;
  for (const [wx, wz] of [[-WHEEL_X, WHEEL_Z], [WHEEL_X, WHEEL_Z], [-WHEEL_X, -WHEEL_Z], [WHEEL_X, -WHEEL_Z]]) {
    const s = Math.sign(wx);
    for (let i = 0; i <= 10; i++) {
      const th = ((15 + i * 15) * Math.PI) / 180;
      const seg = new THREE.Mesh(archGeo, black);
      seg.position.set(s * 1.08, WHEEL_R + FR * Math.sin(th), wz + FR * Math.cos(th));
      seg.rotation.x = Math.PI / 2 - th;
      seg.castShadow = true;
      truck.add(seg);
    }
    // Retombées verticales fermant l'arc
    for (const e of [1, -1]) {
      const end = new THREE.Mesh(fenderEnd, black);
      end.position.set(s * 1.08, WHEEL_R + FR * 0.22, wz + e * (FR * 0.97));
      truck.add(end);
    }
    const flap = new THREE.Mesh(flapGeo, black);
    flap.position.set(s * 1.08, 0.56, wz - FR * 0.97);
    truck.add(flap);
  }

  // ===== ROUES =====
  const tireGeo = cylX(WHEEL_R, 0.5, 18);
  const sidewallGeo = cylX(WHEEL_R * 0.8, 0.52, 16);
  const hubGeo = cylX(0.28, 0.54, 10);
  const capGeo = cylX(0.12, 0.56, 8);
  const lugGeo = box(0.52, 0.15, 0.15);
  const boltGeo = box(0.05, 0.07, 0.07);

  function makeWheel() {
    const spin = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, black); tire.castShadow = true; spin.add(tire);
    spin.add(new THREE.Mesh(sidewallGeo, dark));
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      const lug = new THREE.Mesh(lugGeo, black);
      lug.position.set(0, Math.sin(a) * WHEEL_R, Math.cos(a) * WHEEL_R);
      lug.rotation.x = a;
      spin.add(lug);
    }
    spin.add(new THREE.Mesh(hubGeo, steel));
    spin.add(new THREE.Mesh(capGeo, steelDark));
    for (const face of [0.28, -0.28]) {
      for (let i = 0; i < 6; i++) {
        const a = (i / 6) * Math.PI * 2;
        const bolt = new THREE.Mesh(boltGeo, steelDark);
        bolt.position.set(face, Math.sin(a) * 0.17, Math.cos(a) * 0.17);
        spin.add(bolt);
      }
    }
    return spin;
  }

  const wheels = [];
  for (const [x, z] of [[-WHEEL_X, WHEEL_Z], [WHEEL_X, WHEEL_Z], [-WHEEL_X, -WHEEL_Z], [WHEEL_X, -WHEEL_Z]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, WHEEL_R, z);
    const spin = makeWheel();
    pivot.add(spin);
    truck.add(pivot);
    wheels.push({ pivot, spin, lx: x, lz: z });
  }

  return { car: truck, wheels, beacons, cannon, lamps: { lens, redLens, revLens }, wheelR: WHEEL_R };
}

// Pick-up feux de forêts (CCF léger type VLHR) : cabine double, benne avec
// réservoir amovible + dévidoir + motopompe, lance sur mât, arceau à gyros,
// pare-buffle. Même repère et même interface que le CCF.
const P_WHEEL_R = 0.46;
const P_WHEEL_X = 0.92;
const P_WHEEL_Z = 1.72;

// Entrée neutre des camions pilotés par le réseau (netDrive) : seuls les feux
// stop/recul la lisent, et le recul est déduit de la vitesse interpolée
const NET_INPUT = { throttle: 0, steer: 0, handbrake: false };

function buildPickupMesh() {
  const truck = new THREE.Group();
  const bodyG = new THREE.Group(); // pas de rehausse : dessiné au ras des roues
  truck.add(bodyG);

  const { red, redDark, white, glass, glassLit, black, dark, steel, steelDark, yellow, amber, whiteLens, cream } = SHARED;
  const { lens, redLens, revLens } = makeLampMats();

  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    bodyG.add(m);
    return m;
  };
  const chevronMat = sharedChevronMat();
  const addChevron = (w, h, x, y, z, rotY = 0) => {
    const p = new THREE.Mesh(new THREE.PlaneGeometry(w, h), chevronMat);
    p.position.set(x, y, z);
    p.rotation.y = rotY;
    bodyG.add(p);
  };

  // ===== CHÂSSIS & DESSOUS =====
  add(rbox(1.55, 0.28, 4.7, 0.05), dark, 0, 0.62, 0.05);
  for (const az of [P_WHEEL_Z, -P_WHEEL_Z]) {
    add(cylX(0.09, 1.8, 10), steelDark, 0, P_WHEEL_R, az);
    add(cylY(0.18, 0.3, 10), steelDark, 0, P_WHEEL_R, az);
  }
  add(cylZ(0.06, 3.2, 8), steelDark, 0, P_WHEEL_R, 0);
  // Puits de roue fermés : caissons DÉCOUPÉS à la hauteur de l'arche (ils ne
  // pendent plus sous la caisse), face externe 1 cm DERRIÈRE le flanc
  // (0.95 < 0.96 : coplanaire avec le capot, ça scintillait en z-fighting).
  // À l'arrière le caisson s'arrête sous le plancher de benne.
  for (const s of [-1, 1]) {
    add(box(0.5, 0.55, 1.3), black, s * 0.7, 0.9, P_WHEEL_Z, null, false);
    add(box(0.5, 0.42, 1.3), black, s * 0.7, 0.83, -P_WHEEL_Z, null, false);
  }
  // Marchepieds sous les portes + bas de caisse noirs (relief du rocker).
  // Le rocker déborde de 1 cm du flanc (0.98 > 0.97) : coplanaire avec la
  // caisse il scintillait en z-fighting sous les portes.
  for (const s of [-1, 1]) {
    add(box(0.28, 0.05, 1.6), steel, s * 1.0, 0.72, 0.1, null, false);
    add(box(0.06, 0.16, 1.8), black, s * 0.95, 0.85, 0.02, null, false);
  }

  // ===== AVANT MONOBLOC : capot plongeant + pente de pare-brise extrudés =====
  {
    const prof = new THREE.Shape();
    // shapeX = -z (le rotateY(π/2) qui suit inverse l'axe)
    // L'arrière du profil plonge FRANCHEMENT dans la cabine (z 0.85 < face
    // avant 1.01) et le HAUT du pare-brise finit À L'INTÉRIEUR du congé
    // avant du pavillon : la pente visible meurt exactement sur l'arrondi du
    // toit, sans replat qui dépasse ni encoche en creux.
    prof.moveTo(-0.85, 0.85);  // arrière-bas, noyé dans la cabine
    prof.lineTo(-2.55, 0.85);  // bas du nez
    prof.lineTo(-2.55, 1.3);   // haut de calandre
    prof.lineTo(-1.55, 1.48);  // sommet du capot (léger plongeant)
    prof.lineTo(-0.94, 2.24);  // haut du pare-brise, DANS le congé du toit
    prof.lineTo(-0.85, 2.0);   // retour plongeant à l'intérieur du volume
    prof.closePath();
    // Un poil plus étroit que la cabine (0.96 < 0.97) : des flancs
    // exactement coplanaires z-fightaient là où les volumes se recouvrent
    const frontGeo = new THREE.ExtrudeGeometry(prof, {
      depth: 1.84, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 2,
    });
    frontGeo.rotateY(Math.PI / 2);
    frontGeo.translate(-0.92, 0, 0);
    const front = new THREE.Mesh(frontGeo, red);
    front.castShadow = true;
    bodyG.add(front);
  }
  // Vitrage encastré affleurant dans la facette inclinée (pente ≈ 0.68 rad)
  add(box(1.6, 0.56, 0.06), glass, 0, 1.85, 1.32, [-0.68, 0, 0]);
  add(box(1.58, 0.1, 0.05), glassLit, 0, 2.01, 1.14, [-0.68, 0, 0]);
  add(box(0.4, 0.03, 0.05), black, -0.4, 1.56, 1.51, [-0.68, 0, 0], false); // essuie-glaces
  add(box(0.4, 0.03, 0.05), black, 0.4, 1.56, 1.51, [-0.68, 0, 0], false);
  // Bossage de capot : léger relief central posé sur la pente du capot
  add(rbox(0.8, 0.09, 0.95, 0.03), red, 0, 1.46, 2.05, [0.178, 0, 0]);
  // Répétiteurs latéraux ambre sur les flancs d'aile avant
  add(box(0.04, 0.06, 0.14), amber, -0.98, 1.15, 2.3, null, false);
  add(box(0.04, 0.06, 0.14), amber, 0.98, 1.15, 2.3, null, false);
  // Fenêtres triangulaires de custode : triangle vitré à la base de chaque
  // montant de pare-brise, cadre noir + vitre en retrait (bord avant incliné
  // comme le pare-brise)
  {
    const { blackDS, glassDS } = SHARED;
    const tri = (m, p1, p2, p3) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([...p1, ...p2, ...p3], 3));
      g.computeVertexNormals();
      bodyG.add(new THREE.Mesh(g, m));
    };
    // Petit triangle de custode ALIGNÉ sur la vitre de porte (bas à ~1.68,
    // haut à ~2.05) : bord avant parallèle à la pente du pare-brise, il ne
    // mange plus tout le montant
    for (const s of [-1, 1]) {
      tri(blackDS, [s * 0.978, 1.62, 1.2], [s * 0.978, 1.62, 0.84], [s * 0.978, 2.1, 0.88]);
      tri(glassDS, [s * 0.985, 1.68, 1.1], [s * 0.985, 1.68, 0.9], [s * 0.985, 2.0, 0.93]);
    }
  }
  // Prise d'air (snorkel) le long du montant droit : tube incliné suivant la
  // pente du pare-brise, colliers de fixation, coude et tête d'admission
  // tournée vers l'avant avec lamelles et capuchon
  add(cylY(0.055, 0.95, 10), dark, 1.0, 1.82, 1.3, [-0.68, 0, 0]);
  add(cylY(0.07, 0.06, 10), steelDark, 1.0, 1.63, 1.46, [-0.68, 0, 0]);  // colliers
  add(cylY(0.07, 0.06, 10), steelDark, 1.0, 2.01, 1.14, [-0.68, 0, 0]);
  add(cylY(0.06, 0.14, 10), dark, 1.0, 2.26, 0.97);                      // coude vertical
  add(rbox(0.14, 0.24, 0.18, 0.03), dark, 1.0, 2.4, 0.97);               // tête d'admission
  add(box(0.1, 0.15, 0.03), black, 1.0, 2.41, 1.07, null, false);        // bouche avant
  for (let i = 0; i < 3; i++) {
    add(box(0.08, 0.02, 0.03), steelDark, 1.0, 2.36 + i * 0.05, 1.075, null, false); // lamelles
  }
  add(rbox(0.12, 0.04, 0.16, 0.01), steelDark, 1.0, 2.54, 0.97, null, false); // capuchon

  // ===== CABINE DOUBLE =====
  add(rbox(1.94, 1.5, 1.98, 0.09), red, 0, 1.56, 0.02);
  // Nervures longitudinales du pavillon (le toit n'est plus une dalle plate),
  // arrêtées avant le gyro et avant les congés du toit
  for (const rx of [-0.45, 0, 0.45]) {
    add(rbox(0.14, 0.025, 1.3, 0.01), red, rx, 2.315, -0.2, null, false);
  }
  // Portes (2 par flanc) : rainure + panneau affleurant + vitre encadrée.
  // Reculées pour ne pas mordre sur le porte-pare-brise, et vitres contenues
  // DANS le panneau de porte (elles ne débordent plus sur le pavillon).
  for (const sx of [-1, 1]) {
    for (const dz of [0.42, -0.5]) {
      add(box(0.04, 1.3, 0.86), redDark, sx * 0.955, 1.56, dz, null, false);  // rainure de contour
      add(rbox(0.06, 1.22, 0.78, 0.02), red, sx * 0.975, 1.56, dz);           // panneau de porte
      add(box(0.05, 0.46, 0.6), black, sx * 0.985, 1.92, dz, null, false);    // cadre de vitre
      add(box(0.05, 0.38, 0.52), glass, sx * 0.995, 1.92, dz, null, false);   // vitre affleurante
      add(rbox(0.05, 0.04, 0.18, 0.01), steel, sx * 1.005, 1.36, dz - 0.18, null, false); // poignée
    }
    // Rétroviseurs (bras enfoncé dans le montant de pare-brise)
    add(box(0.2, 0.03, 0.04), dark, sx * 1.04, 2.05, 1.05, null, false);
    add(rbox(0.1, 0.3, 0.08, 0.02), dark, sx * 1.17, 2.0, 1.06);
    add(box(0.07, 0.24, 0.02), glassLit, sx * 1.2, 2.0, 1.07, null, false);
  }

  // ===== CALANDRE, OPTIQUES, PARE-CHOCS =====
  add(rbox(1.3, 0.38, 0.08, 0.03), dark, 0, 1.05, 2.62, null, false);
  for (let i = 0; i < 3; i++) add(box(1.22, 0.05, 0.05), steelDark, 0, 0.93 + i * 0.12, 2.66, null, false);
  add(box(0.14, 0.14, 0.04), steel, 0, 1.08, 2.68, [0, 0, Math.PI / 4], false); // losange
  for (const sx of [-1, 1]) {
    add(rbox(0.42, 0.26, 0.08, 0.02), black, sx * 0.72, 1.08, 2.6);
    add(box(0.2, 0.16, 0.05), lens, sx * 0.66, 1.08, 2.65, null, false);   // phare
    add(box(0.1, 0.16, 0.05), amber, sx * 0.86, 1.08, 2.65, null, false);  // clignotant
  }
  add(rbox(1.98, 0.3, 0.3, 0.05), dark, 0, 0.62, 2.5);                     // pare-chocs
  addChevron(0.44, 0.26, -0.72, 0.62, 2.66);                               // coins hachurés
  addChevron(0.44, 0.26, 0.72, 0.62, 2.66);
  add(box(0.36, 0.12, 0.03), white, 0, 0.62, 2.66, null, false);           // plaque avant
  add(box(0.06, 0.1, 0.08), red, -0.35, 0.55, 2.66, null, false);          // crochets de remorquage
  add(box(0.06, 0.1, 0.08), red, 0.35, 0.55, 2.66, null, false);

  // ===== PARE-BUFFLE : deux barres frontales, retours d'angle, treuil =====
  const JB = box(0.09, 0.09, 0.09);
  // Retours d'angle DÉPORTÉS à x 0.99 : le boîtier de phare monte à x 0.93
  // (z 2.56-2.64), des retours à 0.88 traversaient les optiques
  for (const wy of [0.7, 1.1]) {
    add(cylX(0.045, 1.9), white, 0, wy, 2.78);
    for (const s of [-1, 1]) {
      add(cylZ(0.045, 0.36), white, s * 0.99, wy, 2.63, [0, -s * 0.3, 0]);
      add(JB, white, s * 0.92, wy, 2.78, null, false);
    }
  }
  for (const gx of [-0.5, 0.5]) add(cylY(0.04, 0.62), white, gx, 0.9, 2.8);
  add(cylZ(0.04, 0.24), white, -0.45, 0.62, 2.62, null, false); // struts au pare-chocs
  add(cylZ(0.04, 0.24), white, 0.45, 0.62, 2.62, null, false);
  add(rbox(0.44, 0.22, 0.16, 0.03), dark, 0, 0.88, 2.66);       // treuil
  add(cylX(0.07, 0.26, 10), steel, 0, 0.88, 2.72);

  // ===== BENNE : parois rouges, ridelle arrière hachurée =====
  add(box(1.86, 0.1, 1.62), dark, 0, 0.99, -1.76);                        // plancher
  add(rbox(0.07, 0.55, 1.66, 0.03), red, -0.935, 1.28, -1.76);            // parois latérales
  add(rbox(0.07, 0.55, 1.66, 0.03), red, 0.935, 1.28, -1.76);
  add(cylZ(0.03, 1.6, 8), steel, -0.935, 1.57, -1.76, null, false);       // rails supérieurs
  add(cylZ(0.03, 1.6, 8), steel, 0.935, 1.57, -1.76, null, false);
  add(rbox(1.86, 0.55, 0.07, 0.03), red, 0, 1.28, -0.98);                 // paroi avant
  add(rbox(1.8, 0.52, 0.07, 0.03), red, 0, 1.27, -2.55);                  // ridelle
  addChevron(1.7, 0.42, 0, 1.27, -2.6, Math.PI);
  add(box(0.02, 0.09, 1.6), yellow, -0.94, 1.12, -1.76, null, false);     // liseré jaune
  add(box(0.02, 0.09, 1.6), yellow, 0.94, 1.12, -1.76, null, false);
  // Relief des flancs de benne : nervures verticales + trappe à carburant
  for (const s of [-1, 1]) {
    for (const rz of [-1.25, -1.76, -2.27]) {
      add(box(0.03, 0.4, 0.06), redDark, s * 0.98, 1.28, rz, null, false);
    }
  }
  add(cylX(0.065, 0.03, 10), steelDark, -0.985, 1.32, -1.5, null, false); // trappe carburant

  // ===== UNITÉ D'EXTINCTION SUR LA BENNE =====
  // Réservoir blanc sanglé + trappe, dévidoir posé dessus, motopompe à l'avant
  add(rbox(1.4, 0.62, 1.1, 0.06), white, 0, 1.38, -1.95);
  add(box(1.44, 0.04, 0.06), steelDark, 0, 1.7, -1.6, null, false);       // sangles
  add(box(1.44, 0.04, 0.06), steelDark, 0, 1.7, -2.3, null, false);
  add(cylY(0.1, 0.02, 14), steelDark, 0.4, 1.7, -1.75, null, false);      // collerette
  add(cylY(0.09, 0.05, 14), red, 0.4, 1.71, -1.75);                       // trappe de remplissage
  // Motopompe : caisson sombre, volants de vanne rouges, manomètre
  add(rbox(0.55, 0.4, 0.35, 0.04), dark, 0.42, 1.26, -1.2);
  add(cylZ(0.07, 0.05, 10), red, 0.3, 1.32, -1.4, null, false);
  add(cylZ(0.07, 0.05, 10), red, 0.55, 1.32, -1.4, null, false);
  add(cylZ(0.045, 0.04, 10), whiteLens, 0.42, 1.44, -1.38, null, false);

  // ===== PAS DE LANCE : matériel de BRÛLAGE DIRIGÉ à l'avant de benne =====
  // Torches d'allumage goutte-à-goutte (bidon rouge, bec verseur incliné,
  // poignée) + jerrican de mélange - c'est l'outil contre-feu du pick-up.
  for (const tx of [-0.3, 0.0]) {
    add(cylY(0.09, 0.38, 10), red, tx, 1.28, -1.15);                        // bidon
    add(cylY(0.095, 0.03, 10), redDark, tx, 1.47, -1.15, null, false);      // col
    add(cylY(0.02, 0.32, 6), steelDark, tx + 0.1, 1.58, -1.15, [0, 0, -0.5]); // bec verseur
    add(box(0.12, 0.03, 0.03), steelDark, tx, 1.51, -1.15, null, false);    // poignée
  }
  add(rbox(0.34, 0.36, 0.24, 0.03), yellow, 0.55, 1.26, -1.16);             // jerrican
  add(box(0.2, 0.04, 0.06), steelDark, 0.55, 1.46, -1.16, null, false);

  // ===== ARCEAU derrière la cabine (support gyros + LEDs arrière) =====
  for (const s of [-1, 1]) {
    add(cylY(0.05, 1.0), white, s * 0.82, 1.55, -1.06);
    add(JB, white, s * 0.82, 2.06, -1.06, null, false);
  }
  add(cylX(0.05, 1.7), white, 0, 2.06, -1.06);

  add(cylY(0.015, 0.45, 6), dark, 0.78, 2.5, -0.2, null, false); // antenne

  // ===== SIGNALISATION LUMINEUSE (mêmes matériaux/animations que le CCF) =====
  const bm = makeBeaconMats();
  const { domeMat, rotorMat, ledMatA, ledMatB, barLensA, barLensB } = bm;
  const beacons = { rotors: [], lights: [], mirrors: [], ...bm };

  // -- Gyro rotatif UNIQUE au centre-avant du toit : dôme opaque + segment
  // balayant (pas de lightbar sur le pick-up) - taille intermédiaire --
  const gyroPlate = cylY(0.12, 0.02, 16);
  const gyroBase = cylY(0.103, 0.032, 16);
  const gyroLens = cylY(0.09, 0.072, 16);
  const gyroMirror = box(0.045, 0.064, 0.036);
  function addGyro(x, y, z) {
    const g = new THREE.Group();
    g.position.set(x, y, z);
    g.add(new THREE.Mesh(gyroPlate, steelDark));
    const base = new THREE.Mesh(gyroBase, black);
    base.position.y = 0.026;
    const dome = new THREE.Mesh(gyroLens, domeMat);
    dome.position.y = 0.075;
    const rotor = new THREE.Group();
    rotor.position.y = 0.075;
    // Rotor toujours visible (il porte le SpotLight) - seul le miroir bascule
    const mirror = new THREE.Mesh(gyroMirror, rotorMat);
    mirror.position.z = 0.074;
    mirror.visible = false;
    rotor.add(mirror);
    beacons.mirrors.push(mirror);
    g.add(base, dome, rotor);
    bodyG.add(g);
    beacons.rotors.push(rotor);
  }
  addGyro(0, 2.31, 0.6);

  // -- LEDs avant : un module de chaque CÔTÉ du treuil, entre les deux
  // barres du pare-buffle --
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.16, 0.14, 0.1), black, sx * 0.4, 0.88, 2.68, null, false);
    add(box(0.12, 0.09, 0.04), mat, sx * 0.4, 0.88, 2.74, null, false);
  }
  // -- LEDs arrière aux extrémités de l'arceau --
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.22, 0.09, 0.12), black, sx * 0.72, 2.06, -1.12, null, false);
    add(box(0.16, 0.05, 0.05), mat, sx * 0.72, 2.06, -1.2, null, false);
  }

  // Reflets au sol : flashs devant la calandre en SPOT dirige vers la piste
  // (pas de retour de lumiere sur la carrosserie) + cônes balayants
  for (const sx of [-1, 1]) {
    const L = new THREE.SpotLight('#3f7fff', 0, 16, 0.55, 0.9, 1.6);
    L.position.set(sx * 0.4, 0.95, 2.8);
    L.target.position.set(sx * 0.75, -1.1, 6.2);
    bodyG.add(L, L.target);
    beacons.lights.push(L);
  }
  beacons.sweeps = [];
  for (const rotor of beacons.rotors) {
    const sweep = new THREE.SpotLight('#4d8dff', 0, 20, 0.5, 0.85, 1.2);
    sweep.position.set(0, 0.1, 0.2);
    sweep.target.position.set(0, -2.4, 8);
    rotor.add(sweep, sweep.target);
    beacons.sweeps.push(sweep);
  }
  // (parité d'éclairage appliquée plus bas, APRÈS la lampe du chalumeau)

  // ===== FEUX ARRIÈRE + PARE-CHOCS =====
  for (const sx of [-1, 1]) {
    add(rbox(0.2, 0.5, 0.08, 0.02), black, sx * 0.82, 1.32, -2.6);
    add(box(0.14, 0.13, 0.04), redLens, sx * 0.82, 1.47, -2.65, null, false);
    add(box(0.14, 0.13, 0.04), amber, sx * 0.82, 1.31, -2.65, null, false);
    add(box(0.14, 0.13, 0.04), revLens, sx * 0.82, 1.15, -2.65, null, false);
  }
  add(rbox(1.98, 0.3, 0.28, 0.05), steelDark, 0, 0.6, -2.72);
  addChevron(1.92, 0.26, 0, 0.6, -2.87, Math.PI);
  add(box(0.4, 0.14, 0.03), white, 0, 0.6, -2.875, null, false);
  // Sortie d'échappement + attelage sous le pare-chocs
  add(cylZ(0.04, 0.55, 8), steelDark, 0.58, 0.42, -2.5, null, false);
  add(box(0.14, 0.1, 0.14), steelDark, 0, 0.38, -2.78, null, false);
  add(cylY(0.035, 0.09, 8), steel, 0, 0.44, -2.78, null, false);

  // ===== CHALUMEAU DE CONTRE-FEU : potence sortie du flanc arrière gauche
  // (platine, bras, tube plongeant, brûleur) et flamme LOW-POLY opaque dans
  // le style du jeu - deux cônes facettés qui montent du sol vers le brûleur.
  // N'apparaît que torche active - voir Car.setTorch / update =====
  const torchFx = (() => {
    add(box(0.08, 0.06, 0.1), dark, -0.88, 0.88, -2.3, null, false);   // platine
    add(cylX(0.028, 0.42, 8), steelDark, -1.06, 0.88, -2.3);           // bras
    add(box(0.06, 0.06, 0.06), dark, -1.26, 0.88, -2.3, null, false);  // coude
    add(cylY(0.028, 0.46, 8), steelDark, -1.26, 0.66, -2.3);           // tube plongeant
    add(cylY(0.042, 0.09, 8), dark, -1.26, 0.42, -2.3, null, false);   // brûleur
    const g = new THREE.Group();
    g.position.set(-1.26, 0.05, -2.3);
    const flame = (r, h, color, y) => {
      const m = new THREE.Mesh(new THREE.ConeGeometry(r, h, 7), new THREE.MeshBasicMaterial({ color }));
      m.position.y = y;
      g.add(m);
      return m;
    };
    const outer = flame(0.13, 0.46, '#ff7b1f', 0.23);
    const inner = flame(0.075, 0.3, '#ffd76a', 0.17);
    // La lampe vit HORS du groupe togglé : une lumière qui apparaît/disparaît
    // force la recompilation de tous les shaders (freeze). Elle reste visible
    // en permanence, éteinte = intensité 0.
    const light = new THREE.PointLight('#ff7a26', 0, 8, 1.8);
    light.position.set(-1.26, 0.3, -2.3);
    bodyG.add(light);
    g.visible = false;
    bodyG.add(g);
    return { group: g, inner, outer, light };
  })();
  // Parité : un seul gyro ici contre deux sur le CCF/VTP, mais une lampe de
  // chalumeau en plus - appelée APRÈS elle pour qu'elle soit comptée
  addLightParity(bodyG, beacons);

  // ===== ÉLARGISSEURS D'AILE + BAVETTES =====
  // Arc plus large que la caisse (il masque la jonction pneu/carrosserie),
  // descendu plus bas aux extrémités et FERMÉ par des retombées verticales.
  const flareGeo = box(0.5, 0.09, 0.3);
  const flareEnd = box(0.5, 0.2, 0.08);
  const flapGeo = box(0.34, 0.3, 0.04);
  // Garnissage intérieur d'arche : bande épaisse sous l'arc qui BOUCHE le
  // tunnel au-dessus du pneu (on voyait à travers l'arche de part en part).
  // Entièrement DANS le flanc (0.945 < 0.96) : plus large, elle ressortait
  // de la carrosserie au-dessus de l'arche. Plus basse à l'arrière pour ne
  // pas percer le plancher de benne.
  const linerFront = box(0.39, 0.42, 0.3);
  const linerRear = box(0.39, 0.3, 0.3);
  const FR = 0.64;
  for (const [wx, wz] of [[-P_WHEEL_X, P_WHEEL_Z], [P_WHEEL_X, P_WHEEL_Z], [-P_WHEEL_X, -P_WHEEL_Z], [P_WHEEL_X, -P_WHEEL_Z]]) {
    const s = Math.sign(wx);
    const linerGeo = wz > 0 ? linerFront : linerRear;
    const linerR = wz > 0 ? 0.44 : 0.4;
    for (let i = 0; i <= 9; i++) {
      const th = ((12 + i * 17.3) * Math.PI) / 180;
      const seg = new THREE.Mesh(flareGeo, black);
      seg.position.set(s * 0.88, P_WHEEL_R + FR * Math.sin(th), wz + FR * Math.cos(th));
      seg.rotation.x = Math.PI / 2 - th;
      seg.castShadow = true;
      truck.add(seg);
      // En retrait du pneu (face externe 1.02 < flanc de pneu 1.09) : la
      // garniture bouche le tunnel SANS masquer la roue vue de profil.
      // Seule la couronne haute est garnie - les segments bas pendaient
      // sous la caisse en gros blocs noirs.
      if (i >= 1 && i <= 8) {
        const lin = new THREE.Mesh(linerGeo, black);
        lin.position.set(s * 0.755, P_WHEEL_R + linerR * Math.sin(th), wz + linerR * Math.cos(th));
        lin.rotation.x = Math.PI / 2 - th;
        truck.add(lin);
      }
    }
    for (const e of [1, -1]) {
      const end = new THREE.Mesh(flareEnd, black);
      end.position.set(s * 0.88, P_WHEEL_R + FR * 0.16, wz + e * (FR * 0.96));
      truck.add(end);
    }
    const flap = new THREE.Mesh(flapGeo, black);
    flap.position.set(s * 0.88, 0.44, wz - FR * 0.95);
    truck.add(flap);
  }

  // ===== ROUES =====
  const tireGeo = cylX(P_WHEEL_R, 0.34, 16);
  const sidewallGeo = cylX(P_WHEEL_R * 0.78, 0.36, 14);
  const hubGeo = cylX(0.2, 0.38, 10);
  const capGeo = cylX(0.09, 0.4, 8);
  const lugGeo = box(0.36, 0.12, 0.12);
  const boltGeo = box(0.04, 0.05, 0.05);

  function makeWheel() {
    const spin = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, black); tire.castShadow = true; spin.add(tire);
    spin.add(new THREE.Mesh(sidewallGeo, dark));
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      const lug = new THREE.Mesh(lugGeo, black);
      lug.position.set(0, Math.sin(a) * P_WHEEL_R, Math.cos(a) * P_WHEEL_R);
      lug.rotation.x = a;
      spin.add(lug);
    }
    spin.add(new THREE.Mesh(hubGeo, steel));
    spin.add(new THREE.Mesh(capGeo, steelDark));
    for (const face of [0.2, -0.2]) {
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        const bolt = new THREE.Mesh(boltGeo, steelDark);
        bolt.position.set(face, Math.sin(a) * 0.13, Math.cos(a) * 0.13);
        spin.add(bolt);
      }
    }
    return spin;
  }

  const wheels = [];
  for (const [x, z] of [[-P_WHEEL_X, P_WHEEL_Z], [P_WHEEL_X, P_WHEEL_Z], [-P_WHEEL_X, -P_WHEEL_Z], [P_WHEEL_X, -P_WHEEL_Z]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, P_WHEEL_R, z);
    const spin = makeWheel();
    pivot.add(spin);
    truck.add(pivot);
    wheels.push({ pivot, spin, lx: x, lz: z });
  }

  // cannon: null - le pick-up n'a pas de lance, son outil est le contre-feu
  return {
    car: truck, wheels, beacons, cannon: null, torch: torchFx,
    lamps: { lens, redLens, revLens }, wheelR: P_WHEEL_R,
  };
}

// VTP - Véhicule de Transport de Personnel (silhouette Renault Master
// pompiers) : GRAND fourgon rouge à toit blanc, liseré jaune de pavillon,
// chevrons capot et portes arrière, gyros bleus CENTRÉS sur le toit. Portes
// avant DÉCOUPÉES autour du passage de roue avant, et PORTE COULISSANTE à
// GAUCHE fonctionnelle (touche O) : jointive à la portière avant fermée, elle
// se déboîte puis glisse sur son rail en découvrant l'habitacle (Car.update).
const V_WHEEL_R = 0.46;
const V_WHEEL_X = 0.98;
const V_WHEEL_Z = 1.72;

// FOURGON : caisse commune au VTP pompiers et au VAN BANALISE. Les deux
// partagent tout — silhouette, portes avant decoupees, porte coulissante
// gauche fonctionnelle, arriere a deux battants — et ne different que par deux
// axes, passes en options :
//
//   plain   : livree unie. Plus de rouge, de pavillon blanc, de liseres jaunes
//             ni de chevrons ; les gyrophares de toit disparaissent, seules
//             restent les LED noyees dans la calandre et les coins arriere.
//             C'est exactement ce qui distingue un vehicule banalise.
//   compact : caisse RACCOURCIE. On ne reecrit pas les 400 cotes de la caisse :
//             on comprime le groupe de carrosserie en Z. Les roues, les arches
//             et les passages de roue vivent sur `truck` (pas sur bodyG), donc
//             ils restent parfaitement ronds — on se contente de rapprocher
//             l'empattement du meme facteur. La course de la porte coulissante
//             suit toute seule : elle est exprimee dans le repere LOCAL de la
//             caisse, donc deja mise a l'echelle.
function buildVanBody(opts = {}) {
  const plain = !!opts.plain;
  const zSc = opts.compact ? 0.87 : 1;
  const wheelZ = V_WHEEL_Z * zSc;
  const truck = new THREE.Group();
  const bodyG = new THREE.Group();
  truck.add(bodyG);

  const { yellow, black, dark, cabin, glass, glassLit, steel, steelDark, white, amber } = SHARED;
  const body = plain ? SHARED.vanBody : SHARED.red;
  const bodyDark = plain ? SHARED.vanBodyDark : SHARED.redDark;
  const { lens, redLens, revLens } = makeLampMats();

  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    bodyG.add(m);
    return m;
  };

  // ===== CHÂSSIS & PUITS DE ROUE =====
  add(rbox(1.5, 0.26, 4.9, 0.05), dark, 0, 0.46, 0);
  for (const az of [V_WHEEL_Z, -V_WHEEL_Z]) add(cylX(0.08, 1.72, 10), steelDark, 0, V_WHEEL_R, az);
  add(cylZ(0.055, 3.3, 8), steelDark, 0, V_WHEEL_R, 0);
  for (const s of [-1, 1]) {
    add(box(0.44, 0.5, 1.3), black, s * 0.72, 0.74, V_WHEEL_Z, null, false);
    add(box(0.44, 0.5, 1.3), black, s * 0.72, 0.74, -V_WHEEL_Z, null, false);
  }

  // ===== CORPS MONOBLOC (profil extrudé : nez court + pare-brise + toit) =====
  {
    const prof = new THREE.Shape();
    // shapeX = -z (le rotateY(π/2) qui suit inverse l'axe)
    prof.moveTo(2.7, 0.6);     // arrière-bas
    prof.lineTo(-2.62, 0.6);   // bas du nez
    prof.lineTo(-2.62, 1.26);  // haut de calandre
    prof.lineTo(-2.16, 1.46);  // capot court
    prof.lineTo(-1.4, 2.54);   // haut du pare-brise (caisse HAUTE)
    prof.lineTo(2.7, 2.54);    // toit filant jusqu'à l'arrière
    prof.closePath();
    const geo = new THREE.ExtrudeGeometry(prof, {
      depth: 2.0, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 2,
    });
    geo.rotateY(Math.PI / 2);
    geo.translate(-1.0, 0, 0);
    const m = new THREE.Mesh(geo, body);
    m.castShadow = true;
    bodyG.add(m);
  }

  // ===== PARE-BRISE : facette vitrée encadrée, nettement EN SAILLIE (elle
  // ne s'enfonce plus dans la tôle - bandeau rouge d'auvent au-dessus) =====
  const wsR = -0.613;
  add(box(1.66, 0.82, 0.03), black, 0, 1.96, 1.84, [wsR, 0, 0], false);   // cadre / joint
  add(box(1.56, 0.74, 0.05), glass, 0, 1.96, 1.87, [wsR, 0, 0]);          // vitre (bien en saillie)
  add(box(1.54, 0.09, 0.04), glassLit, 0, 2.19, 1.68, [wsR, 0, 0], false); // bandeau pare-soleil
  add(box(0.46, 0.03, 0.05), black, -0.38, 1.66, 2.05, [wsR, 0, 0], false); // essuie-glaces
  add(box(0.46, 0.03, 0.05), black, 0.38, 1.66, 2.05, [wsR, 0, 0], false);

  // ===== PORTES AVANT : panneau DÉCOUPÉ qui épouse le passage de roue avant
  // (plus un simple rectangle) - profil extrudé avec l'arc de l'aile =====
  const frontDoor = (sx) => {
    const s = new THREE.Shape();
    // Panneau RECTANGULAIRE net, arrêté juste avant le passage de roue -
    // c'est la custode triangulaire au-dessus qui fait la transition vers le
    // montant incliné (l'ancienne découpe en arc faisait une bosse étrange)
    s.moveTo(-1.15, 2.24);            // avant-haut
    s.lineTo(-0.34, 2.24);            // arrière-haut
    s.lineTo(-0.34, 0.72);            // arrière-bas
    s.lineTo(-1.15, 0.72);            // avant-bas (au ras de l'arche)
    s.closePath();
    const g = new THREE.ExtrudeGeometry(s, {
      depth: 0.06, bevelEnabled: true, bevelThickness: 0.015, bevelSize: 0.015, bevelSegments: 1,
    });
    g.rotateY(Math.PI / 2);
    // Face externe FRANCHEMENT devant le flanc (caisse à ±1.04 avec biseau)
    g.translate(sx < 0 ? -1.06 : 1.0, 0, 0);
    const m = new THREE.Mesh(g, body);
    m.castShadow = true;
    bodyG.add(m);
  };
  for (const sx of [-1, 1]) {
    frontDoor(sx);
    // Vitre montée avec la porte ; cadre DEVANT le panneau (fini le z-fight)
    add(box(0.06, 0.7, 0.56), black, sx * 1.08, 1.84, 0.74, null, false);    // cadre de vitre (haute)
    add(box(0.05, 0.62, 0.48), glass, sx * 1.095, 1.84, 0.74, null, false);  // vitre
    add(rbox(0.05, 0.04, 0.18, 0.01), steel, sx * 1.1, 1.3, 0.48, null, false); // poignée
    // Segment de bande jaune CONTENU dans la porte (z 0.34 → 1.15)
    if (!plain) add(box(0.02, 0.1, 0.74), yellow, sx * 1.082, 0.98, 0.74, null, false);
    // Rétroviseurs
    add(box(0.16, 0.03, 0.04), dark, sx * 1.08, 2.04, 1.5, null, false);
    add(rbox(0.1, 0.3, 0.08, 0.02), dark, sx * 1.18, 2.0, 1.52);
    add(box(0.07, 0.24, 0.02), glassLit, sx * 1.22, 2.0, 1.53, null, false);
  }
  // Custode TRIANGULAIRE à la base du montant (comme le pick-up) : cadre noir
  // + vitre en retrait, bord avant parallèle à la pente du pare-brise
  {
    const { blackDS, glassDS } = SHARED;
    const tri = (m, p1, p2, p3) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([...p1, ...p2, ...p3], 3));
      g.computeVertexNormals();
      bodyG.add(new THREE.Mesh(g, m));
    };
    // Élargie jusqu'au bord avant de la porte (z 1.15) : elle comble tout
    // l'espace entre la portière et le montant incliné
    for (const s of [-1, 1]) {
      tri(blackDS, [s * 1.048, 1.66, 1.68], [s * 1.048, 1.66, 1.22], [s * 1.048, 2.2, 1.26]);
      tri(glassDS, [s * 1.055, 1.72, 1.58], [s * 1.055, 1.72, 1.3], [s * 1.055, 2.08, 1.33]);
    }
  }

  // ===== PORTE COULISSANTE à GAUCHE (jointive à la portière avant) =====
  // Bord avant collé à la portière (z ≈ 0.30), bord arrière ARRÊTÉ avant le
  // passage de roue arrière (z ≈ -1.06). Poignée côté AVANT. Animée par update.
  const door = (() => {
    const g = new THREE.Group();
    const baseX = -1.05, baseZ = -0.38;
    g.position.set(baseX, 0, baseZ);
    const p = (geo, mat, x, y, z, shadow = true) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.castShadow = shadow;
      g.add(m);
      return m;
    };
    p(rbox(0.06, 1.52, 1.36, 0.03), body, 0, 1.48, 0);           // panneau (monte près du toit)
    p(box(0.06, 0.7, 1.02), black, -0.04, 1.84, 0, false);       // cadre de vitre (haute)
    p(box(0.05, 0.62, 0.94), glass, -0.055, 1.84, 0, false);     // vitre
    p(rbox(0.05, 0.04, 0.2, 0.01), steel, -0.06, 1.3, 0.5, false); // poignée CÔTÉ AVANT
    if (!plain) p(box(0.02, 0.1, 1.3), yellow, -0.045, 0.98, 0, false); // segment de bande jaune (suit la porte)
    p(box(0.05, 0.1, 0.16), dark, -0.012, 0.74, 0.5, false);     // galets bas
    p(box(0.05, 0.1, 0.16), dark, -0.012, 0.74, -0.5, false);
    bodyG.add(g);
    return { type: 'slide', group: g, baseX, baseZ, pop: 0.18 };
  })();
  // Renfoncement d'entrée : fond d'habitacle SOMBRE plaqué sur le flanc
  // (couvre le rouge), banquette suggérée, seuil, jambages - porte ouverte on
  // lit un intérieur, pas la tôle de la caisse
  add(box(0.02, 1.5, 1.42), cabin, -1.048, 1.46, -0.38, null, false);  // fond sombre de l'entrée
  add(box(0.02, 0.5, 1.1), dark, -1.056, 1.06, -0.42, null, false);    // assise de banquette
  add(box(0.02, 0.55, 1.1), dark, -1.052, 1.62, -0.52, null, false);   // dossier
  // Seuil RENTRÉ derrière la porte fermée (il ne dépassait dessous en gris),
  // visible seulement porte ouverte
  add(box(0.09, 0.1, 1.42), steelDark, -1.0, 0.74, -0.38, null, false);
  add(box(0.04, 1.52, 0.07), body, -1.05, 1.46, 0.34, null, false);    // pilier B (jambage avant)
  add(box(0.04, 1.52, 0.07), body, -1.05, 1.46, -1.1, null, false);    // jambage arrière
  add(box(0.04, 0.08, 1.5), body, -1.05, 2.22, -0.38, null, false);    // linteau haut
  // Rails de coulissement : le rail bas ne dépasse PLUS devant la porte
  // fermée (il couvre l'ouverture + la course vers l'arrière seulement)
  add(cylZ(0.028, 2.6, 8), steelDark, -1.07, 0.68, -1.12, null, false); // rail bas
  add(cylZ(0.022, 1.6, 8), steel, -1.065, 1.46, -1.7, null, false);    // rail médian (passe SOUS la custode)
  add(box(0.06, 0.08, 0.08), steelDark, -1.075, 1.46, -2.45, null, false); // support arrière du rail
  // ===== FLANC ARRIÈRE GAUCHE : custode vitrée haute + panneau de relief =====
  add(box(0.05, 0.64, 1.28), black, -1.05, 1.9, -1.86, null, false);   // custode (jusqu'au ras du jambage arrière)
  add(box(0.05, 0.56, 1.2), glass, -1.062, 1.9, -1.86, null, false);
  // Flanc DROIT : baies d'équipage hautes + ligne de porte gravée
  // Vitrage : une baie CARRÉE à l'avant + une baie RECTANGULAIRE longue à
  // l'arrière, séparées par un montant net - mêmes bornes que le flanc
  // gauche (vitre de porte 0.09..-0.85, custode jusqu'à -2.5)
  add(box(0.05, 0.7, 0.72), black, 1.05, 1.84, -0.5, null, false);
  add(box(0.05, 0.62, 0.64), glass, 1.062, 1.84, -0.5, null, false);
  add(box(0.05, 0.7, 1.4), black, 1.05, 1.84, -1.8, null, false);
  add(box(0.05, 0.62, 1.32), glass, 1.062, 1.84, -1.8, null, false);

  // ===== LIVRÉE & RELIEF DE PAVILLON : toit blanc SURÉLEVÉ, nervures,
  // gouttières, casquette de pare-brise, liseré jaune, feu stop =====
  const chevronMat = plain ? null : sharedChevronMat();
  // Gouttières : elles font partie de la CAISSE, pas de la livrée — le van
  // banalisé les garde. Tout le reste (pavillon blanc, nervures, liseré jaune,
  // casquette, hachures de capot) est du marquage pompier et saute.
  for (const s of [-1, 1]) {
    add(cylZ(0.028, 3.8, 8), steelDark, s * 1.05, 2.46, -0.72, null, false); // gouttière
  }
  if (!plain) {
    add(rbox(2.0, 0.1, 3.9, 0.05), white, 0, 2.57, -0.72);   // pavillon blanc en relief (coiffe la caisse)
    for (const rx of [-0.66, -0.22, 0.22, 0.66]) {           // nervures embouties du toit
      add(rbox(0.09, 0.05, 3.4, 0.02), white, rx, 2.64, -0.78, null, false);
    }
    for (const s of [-1, 1]) {
      add(box(0.02, 0.07, 3.8), yellow, s * 1.05, 2.32, -0.68, null, false); // liseré jaune de pavillon
    }
    // (plus de liseré jaune arrière continu : chaque battant porte sa propre bande)
    add(rbox(1.86, 0.08, 0.24, 0.03), white, 0, 2.51, 1.46);       // casquette au-dessus du pare-brise
    // Hachures sur la pente du capot (comme sur les Master SDIS)
    const p = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.36), chevronMat);
    p.position.set(0, 1.42, 2.38);
    p.rotation.x = -Math.PI / 2 + 0.42;
    bodyG.add(p);
  }

  // ===== RELIEF DE FLANC (caisse à ±1.04 : tout est posé au-delà de ±1.05)
  // Bande jaune rétroréfléchissante pleine longueur (les portes portent leur
  // propre segment), moulure haute, répétiteurs, réflecteurs, trappe =====
  if (!plain) {
    add(box(0.02, 0.1, 4.2), yellow, 1.052, 0.98, -0.42, null, false);        // bande jaune basse (flanc droit, continue)
    // À gauche la bande SAUTE l'ouverture de la porte coulissante (sinon un
    // tronçon flotte devant le renfoncement quand la porte est ouverte)
    add(box(0.02, 0.1, 1.3), yellow, -1.052, 0.98, 1.02, null, false);        // segment avant (sous la portière)
    add(box(0.02, 0.1, 1.4), yellow, -1.052, 0.98, -1.82, null, false);       // segment arrière
  }
  for (const s of [-1, 1]) {
    add(box(0.02, 0.05, 4.0), bodyDark, s * 1.048, 2.28, -0.6, null, false);  // moulure haute (sous le liseré)
    add(box(0.03, 0.06, 0.14), amber, s * 1.055, 1.24, 2.0, null, false);     // répétiteur d'aile avant
  }
  // Trappe de carburant : bas de caisse, juste derrière la portière avant
  // droite, sous la bande jaune
  add(cylX(0.085, 0.03, 12), steelDark, 1.055, 0.84, -0.52, null, false);
  add(cylX(0.055, 0.05, 12), steel, 1.062, 0.84, -0.52, null, false);

  // ===== ARRIÈRE : deux battants IDENTIQUES à ceux de l'ambulance, mais FIXES
  // (le VTP embarque son équipe par la porte coulissante, pas par l'arrière).
  // Face fixe : tours de feux d'angle, feu stop, jointure centrale, seuil,
  // pare-chocs. Les LED de gyro des coins sont ajoutées en SIGNALISATION. =====
  // Fond sombre + cadre noir de l'ouverture (identiques à l'ambulance) : les
  // vitres des battants montrent un intérieur sombre, le contour est encadré
  add(box(1.6, 1.66, 0.02), cabin, 0, 1.62, -2.74, null, false);            // fond noir
  add(box(1.66, 0.05, 0.03), black, 0, 2.43, -2.745, null, false);          // traverse haute
  add(box(1.66, 0.05, 0.03), black, 0, 0.81, -2.745, null, false);          // traverse basse
  add(box(0.05, 1.66, 0.03), black, 0.81, 1.62, -2.745, null, false);       // montant droit
  add(box(0.05, 1.66, 0.03), black, -0.81, 1.62, -2.745, null, false);      // montant gauche
  add(box(0.05, 1.58, 0.04), bodyDark, 0, 1.62, -2.745, null, false);       // joint central
  for (const s of [-1, 1]) {
    add(rbox(0.2, 0.64, 0.1, 0.02), black, s * 0.9, 1.22, -2.78);
    add(box(0.14, 0.18, 0.05), redLens, s * 0.9, 1.42, -2.84, null, false);
    add(box(0.14, 0.15, 0.05), amber, s * 0.9, 1.22, -2.84, null, false);
    add(box(0.14, 0.15, 0.05), revLens, s * 0.9, 1.03, -2.84, null, false);
  }
  add(box(0.54, 0.05, 0.06), black, 0, 2.46, -2.74, null, false);           // boîtier du feu stop
  add(box(0.46, 0.032, 0.03), redLens, 0, 2.46, -2.78, null, false);        // feu stop surélevé
  add(box(1.5, 0.14, 0.14), steelDark, 0, 0.76, -2.66, null, false);        // seuil de coffre
  add(rbox(1.96, 0.3, 0.3, 0.04), black, 0, 0.56, -2.76);                   // pare-chocs
  add(box(0.8, 0.06, 0.24), steelDark, 0, 0.72, -2.9, null, false);         // marchepied
  for (const s of [-1, 1]) add(box(0.34, 0.34, 0.03), black, s * 0.88, 0.36, -2.52, null, false); // bavettes
  // Les deux battants (mêmes cotes que l'ambulance), posés EN DUR (non ouvrants)
  for (const s of [-1, 1]) {
    const cx = s * 0.39;
    add(rbox(0.74, 1.58, 0.06, 0.03), body, cx, 1.62, -2.75);                // panneau (bas relevé au-dessus du pare-chocs)
    add(box(0.6, 0.44, 0.04), black, cx, 1.98, -2.78, null, false);          // cadre de vitre
    add(box(0.52, 0.36, 0.04), glass, cx, 1.98, -2.80, null, false);         // vitre
    if (!plain) {
      add(box(0.66, 0.09, 0.02), yellow, cx, 1.5, -2.78, null, false);       // bande jaune propre au battant
      add(new THREE.BoxGeometry(0.62, 0.4, 0.04), chevronMat, cx, 1.24, -2.79, null, false); // hachures
    }
    add(rbox(0.05, 0.05, 0.14, 0.01), steel, s * 0.10, 1.66, -2.81, null, false); // poignée courte au joint
    for (const hy of [2.16, 1.04]) add(box(0.06, 0.16, 0.07), steelDark, s * 0.81, hy, -2.73, null, false); // charnières
  }
  add(box(0.4, 0.13, 0.03), white, -0.39, 0.92, -2.79, null, false);        // plaque sur le battant gauche

  // ===== AVANT : calandre chromée type Renault + losange, optiques =====
  add(rbox(1.34, 0.34, 0.06, 0.02), dark, 0, 1.04, 2.66, null, false);
  for (let i = 0; i < 3; i++) add(box(1.26, 0.04, 0.04), steel, 0, 0.93 + i * 0.11, 2.69, null, false);
  add(box(0.16, 0.16, 0.04), steel, 0, 1.05, 2.71, [0, 0, Math.PI / 4], false); // losange
  for (const s of [-1, 1]) {
    add(rbox(0.44, 0.24, 0.07, 0.02), black, s * 0.7, 1.06, 2.66);
    add(box(0.22, 0.14, 0.04), lens, s * 0.63, 1.06, 2.7, null, false);
    add(box(0.1, 0.14, 0.04), amber, s * 0.85, 1.06, 2.7, null, false);
  }
  add(rbox(1.96, 0.3, 0.28, 0.04), black, 0, 0.56, 2.62);
  add(box(0.4, 0.13, 0.03), white, 0, 0.56, 2.77, null, false);
  // Détails avant : antibrouillards, crochets de remorquage, marchepied
  for (const s of [-1, 1]) {
    add(cylZ(0.06, 0.05, 10), lens, s * 0.5, 0.5, 2.76, null, false);        // antibrouillard
    add(box(0.08, 0.07, 0.1), steelDark, s * 0.74, 0.46, 2.74, null, false); // crochet de remorquage
  }
  add(box(0.9, 0.05, 0.16), dark, 0, 0.44, 2.72, null, false);              // marchepied de calandre
  // UNE seule antenne fouet, sur le pavillon blanc. Le van banalise n'en a
  // pas : une antenne de service sur un toit nu, c'est le detail qui trahit.
  if (!plain) add(cylY(0.012, 0.42, 6), dark, 0.6, 2.78, -1.3, null, false);

  // ===== SIGNALISATION : gyros bleus CENTRÉS sur le pavillon + LEDs =====
  const bm = makeBeaconMats();
  const { domeMat, rotorMat, ledMatA, ledMatB } = bm;
  const beacons = { rotors: [], lights: [], mirrors: [], ...bm };
  // Gyros à mi-chemin entre l'ancien (minuscule) et le gabarit CCF. Le VTP en
  // porte deux, centrés sur son pavillon blanc ; le van banalisé n'en a qu'UN,
  // posé à l'avant droit du toit nu — le gyro rapporté qu'on pose sur le pavillon
  // quand il faut bien signaler qu'on intervient.
  for (const [gx, gy, gz] of (plain ? [[0.78, 2.56, 1.0]] : [[0, 2.62, 0.95], [0, 2.62, -2.3]])) {
    const g = new THREE.Group();
    g.position.set(gx, gy, gz);
    // La caisse est comprimée en Z sur le van (voir zSc) : sans compensation le
    // dôme du gyro sortirait ovale.
    if (zSc !== 1) g.scale.z = 1 / zSc;
    g.add(new THREE.Mesh(cylY(0.12, 0.02, 16), steelDark));
    const base = new THREE.Mesh(cylY(0.103, 0.032, 16), black);
    base.position.y = 0.026;
    const dome = new THREE.Mesh(cylY(0.09, 0.072, 16), domeMat);
    dome.position.y = 0.075;
    const rotor = new THREE.Group();
    rotor.position.y = 0.075;
    // Rotor toujours visible (il porte le SpotLight) - seul le miroir bascule
    const mirror = new THREE.Mesh(box(0.045, 0.064, 0.036), rotorMat);
    mirror.position.z = 0.074;
    mirror.visible = false;
    rotor.add(mirror);
    beacons.mirrors.push(mirror);
    g.add(base, dome, rotor);
    bodyG.add(g);
    beacons.rotors.push(rotor);
  }
  if (beacons.rotors[1]) beacons.rotors[1].rotation.y = Math.PI; // faisceaux en opposition
  // LEDs cachées dans la calandre (flash alterné)
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.2, 0.05, 0.03), mat, sx * 0.34, 1.08, 2.7, null, false);
  }
  // RAMPE DE TABLEAU DE BORD (van banalisé) : deux LED accolées posées au bas
  // du pare-brise, derrière la vitre, exactement comme le boîtier qu'on plaque
  // sur la planche de bord d'un véhicule non sérigraphié. Elles reprennent les
  // deux matériaux de flash alterné, donc elles battent avec le reste.
  if (plain) {
    // Le vitrage du jeu est OPAQUE (pas de matériau transparent, c'est un parti
    // pris de style) : une rampe posée derrière la vitre serait purement et
    // simplement invisible. On la plaque donc au ras de la face externe, sur le
    // bord BAS du pare-brise et suivant son inclinaison — à l'écran elle se lit
    // exactement comme le boîtier posé sur la planche de bord qu'elle figure.
    add(box(0.3, 0.055, 0.05), black, 0, 1.70, 2.10, [wsR, 0, 0], false);   // boîtier
    for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
      add(box(0.125, 0.038, 0.03), mat, sx * 0.07, 1.705, 2.115, [wsR, 0, 0], false);
    }
  }
  // LEDs de gyro dans les COINS SUPÉRIEURS arrière (remplacent les anciens feux
  // de gabarit rouges) : clignotent en alterné avec la calandre
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.16, 0.06, 0.06), black, sx * 0.92, 2.46, -2.74, null, false);
    add(box(0.12, 0.04, 0.04), mat, sx * 0.92, 2.46, -2.79, null, false);
  }
  // Reflets au sol devant la calandre en SPOT dirige vers la piste (flash
  // alterné, sans retour de lumiere sur la carrosserie)
  for (const sx of [-1, 1]) {
    const L = new THREE.SpotLight('#3f7fff', 0, 14, 0.55, 0.9, 1.6);
    L.position.set(sx * 0.34, 1.05, 2.72);
    L.target.position.set(sx * 0.65, -1.1, 6.0);
    bodyG.add(L, L.target);
    beacons.lights.push(L);
  }
  beacons.sweeps = [];
  for (const rotor of beacons.rotors) {
    const sweep = new THREE.SpotLight('#4d8dff', 0, 18, 0.5, 0.85, 1.2);
    sweep.position.set(0, 0.08, 0.15);
    sweep.target.position.set(0, -2.1, 7);
    rotor.add(sweep, sweep.target);
    beacons.sweeps.push(sweep);
  }
  // Lumière de parité INERTE (torche du pick-up) - voir CCF
  addLightParity(bodyG, beacons);

  // ===== PASSAGES DE ROUE : vraie ARCHE ouverte comme sur les autres
  // véhicules - arc noir par-dessus le flanc + garniture en retrait qui
  // tapisse le tunnel (le trou de roue se lit, la caisse ne le traverse pas)
  const flareGeo = box(0.4, 0.09, 0.24);
  const flareEnd = box(0.4, 0.18, 0.08);
  const linerGeo = box(0.32, 0.3, 0.24);
  for (const [wx, wz] of [[-V_WHEEL_X, wheelZ], [V_WHEEL_X, wheelZ], [-V_WHEEL_X, -wheelZ], [V_WHEEL_X, -wheelZ]]) {
    const s = Math.sign(wx);
    for (let i = 0; i <= 8; i++) {
      const th = ((14 + i * 19) * Math.PI) / 180;
      const seg = new THREE.Mesh(flareGeo, black);
      seg.position.set(s * 0.98, V_WHEEL_R + 0.6 * Math.sin(th), wz + 0.6 * Math.cos(th));
      seg.rotation.x = Math.PI / 2 - th;
      seg.castShadow = true;
      truck.add(seg);
      if (i >= 1 && i <= 7) {
        const lin = new THREE.Mesh(linerGeo, black);
        lin.position.set(s * 0.84, V_WHEEL_R + 0.46 * Math.sin(th), wz + 0.46 * Math.cos(th));
        lin.rotation.x = Math.PI / 2 - th;
        truck.add(lin);
      }
    }
    for (const e of [1, -1]) {
      const end = new THREE.Mesh(flareEnd, black);
      end.position.set(s * 0.98, V_WHEEL_R + 0.09, wz + e * 0.59);
      truck.add(end);
    }
  }

  // ===== ROUES : pneu utilitaire + jante tôle (relief : bande de roulement
  // FINE, voile de jante ajouré, écrous - plus le look à crampons saillants) =====
  const tireGeo = cylX(V_WHEEL_R, 0.28, 20);
  const treadGeo = box(0.26, 0.06, 0.09);            // pavé de bande de roulement (discret)
  const sidewallGeo = cylX(V_WHEEL_R * 0.86, 0.3, 18);
  const rimGeo = cylX(V_WHEEL_R * 0.62, 0.32, 14);   // voile de jante tôle
  const hubGeo = cylX(0.14, 0.34, 12);
  const capGeo = cylX(0.06, 0.36, 10);
  const boltGeo = box(0.04, 0.06, 0.06);
  const makeWheel = () => {
    const spin = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, black); tire.castShadow = true; spin.add(tire);
    spin.add(new THREE.Mesh(sidewallGeo, dark));
    // Bande de roulement : petits pavés affleurants (plus des crampons saillants)
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2;
      const t = new THREE.Mesh(treadGeo, dark);
      t.position.set(0, Math.sin(a) * V_WHEEL_R, Math.cos(a) * V_WHEEL_R);
      t.rotation.x = a;
      spin.add(t);
    }
    spin.add(new THREE.Mesh(rimGeo, steelDark));
    spin.add(new THREE.Mesh(hubGeo, steel));
    spin.add(new THREE.Mesh(capGeo, steelDark));
    // Écrous de roue (jante tôle pleine, sans ajours)
    for (const face of [0.18, -0.18]) {
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        const bolt = new THREE.Mesh(boltGeo, steel);
        bolt.position.set(face, Math.sin(a) * 0.11, Math.cos(a) * 0.11);
        spin.add(bolt);
      }
    }
    return spin;
  };
  const wheels = [];
  for (const [x, z] of [[-V_WHEEL_X, wheelZ], [V_WHEEL_X, wheelZ], [-V_WHEEL_X, -wheelZ], [V_WHEEL_X, -wheelZ]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, V_WHEEL_R, z);
    const spin = makeWheel();
    pivot.add(spin);
    truck.add(pivot);
    wheels.push({ pivot, spin, lx: x, lz: z });
  }

  // COMPRESSION DE LA CAISSE (van banalisé). Elle arrive tout à la fin, quand
  // bodyG a reçu toutes ses pièces : un seul facteur suffit alors à raccourcir
  // l'ensemble — profil, portes, rails, arrière — sans toucher une seule cote.
  // Les roues et les arches sont sur `truck`, elles gardent donc leur rondeur ;
  // seul l'empattement les a rapprochées d'autant (voir wheelZ). La course de
  // la porte coulissante, exprimée dans le repère local de bodyG, se raccourcit
  // toute seule dans la même proportion.
  if (zSc !== 1) bodyG.scale.z = zSc;

  return {
    car: truck, wheels, beacons, cannon: null, torch: null, door,
    lamps: { lens, redLens, revLens }, wheelR: V_WHEEL_R,
  };
}

// VTP pompiers : la caisse dans sa livrée de service, pleine longueur.
function buildVtpMesh() { return buildVanBody(); }

// VAN BANALISÉ : même caisse, même porte coulissante (touche O), mais tôle nue
// sans le moindre marquage, pas de gyrophare sur le toit, et 13 % plus court.
function buildVanMesh() { return buildVanBody({ plain: true, compact: true }); }

// AMBULANCE (VSAV) : reprend la caisse du VTP, mais SANS porte coulissante
// (flancs symétriques vitrés), avec DEUX RAMPES LUMINEUSES sur le pavillon
// (une à l'avant, une à l'arrière) au lieu des gyrophares rotatifs, et les
// DEUX BATTANTS ARRIÈRE qui s'ouvrent réellement (charnières extérieures).
function buildAmbulanceMesh() {
  const truck = new THREE.Group();
  const bodyG = new THREE.Group();
  truck.add(bodyG);

  const { red: body, redDark: bodyDark, yellow, black, dark, cabin, glass, glassLit, steel, steelDark, white, amber } = SHARED;
  const { lens, redLens, revLens } = makeLampMats();

  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    bodyG.add(m);
    return m;
  };

  // ===== CHÂSSIS & PUITS DE ROUE (identiques au VTP) =====
  add(rbox(1.5, 0.26, 4.9, 0.05), dark, 0, 0.46, 0);
  for (const az of [V_WHEEL_Z, -V_WHEEL_Z]) add(cylX(0.08, 1.72, 10), steelDark, 0, V_WHEEL_R, az);
  add(cylZ(0.055, 3.3, 8), steelDark, 0, V_WHEEL_R, 0);
  for (const s of [-1, 1]) {
    add(box(0.44, 0.5, 1.3), black, s * 0.72, 0.74, V_WHEEL_Z, null, false);
    add(box(0.44, 0.5, 1.3), black, s * 0.72, 0.74, -V_WHEEL_Z, null, false);
  }

  // ===== CORPS MONOBLOC (profil extrudé, identique au VTP) =====
  {
    const prof = new THREE.Shape();
    prof.moveTo(2.7, 0.6);
    prof.lineTo(-2.62, 0.6);
    prof.lineTo(-2.62, 1.26);
    prof.lineTo(-2.16, 1.46);
    prof.lineTo(-1.4, 2.54);
    prof.lineTo(2.7, 2.54);
    prof.closePath();
    const geo = new THREE.ExtrudeGeometry(prof, {
      depth: 2.0, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.04, bevelSegments: 2,
    });
    geo.rotateY(Math.PI / 2);
    geo.translate(-1.0, 0, 0);
    const m = new THREE.Mesh(geo, body);
    m.castShadow = true;
    bodyG.add(m);
  }

  // ===== PARE-BRISE (identique au VTP) =====
  const wsR = -0.613;
  add(box(1.66, 0.82, 0.03), black, 0, 1.96, 1.84, [wsR, 0, 0], false);
  add(box(1.56, 0.74, 0.05), glass, 0, 1.96, 1.87, [wsR, 0, 0]);
  add(box(1.54, 0.09, 0.04), glassLit, 0, 2.19, 1.68, [wsR, 0, 0], false);
  add(box(0.46, 0.03, 0.05), black, -0.38, 1.66, 2.05, [wsR, 0, 0], false);
  add(box(0.46, 0.03, 0.05), black, 0.38, 1.66, 2.05, [wsR, 0, 0], false);

  // ===== PORTES AVANT (identiques au VTP) =====
  const frontDoor = (sx) => {
    const s = new THREE.Shape();
    s.moveTo(-1.15, 2.24);
    s.lineTo(-0.34, 2.24);
    s.lineTo(-0.34, 0.72);
    s.lineTo(-1.15, 0.72);
    s.closePath();
    const g = new THREE.ExtrudeGeometry(s, {
      depth: 0.06, bevelEnabled: true, bevelThickness: 0.015, bevelSize: 0.015, bevelSegments: 1,
    });
    g.rotateY(Math.PI / 2);
    g.translate(sx < 0 ? -1.06 : 1.0, 0, 0);
    const m = new THREE.Mesh(g, body);
    m.castShadow = true;
    bodyG.add(m);
  };
  for (const sx of [-1, 1]) {
    frontDoor(sx);
    add(box(0.06, 0.7, 0.56), black, sx * 1.08, 1.84, 0.74, null, false);
    add(box(0.05, 0.62, 0.48), glass, sx * 1.095, 1.84, 0.74, null, false);
    add(rbox(0.05, 0.04, 0.18, 0.01), steel, sx * 1.1, 1.3, 0.48, null, false);
    add(box(0.02, 0.1, 0.74), yellow, sx * 1.082, 0.98, 0.74, null, false);
    add(box(0.16, 0.03, 0.04), dark, sx * 1.08, 2.04, 1.5, null, false);
    add(rbox(0.1, 0.3, 0.08, 0.02), dark, sx * 1.18, 2.0, 1.52);
    add(box(0.07, 0.24, 0.02), glassLit, sx * 1.22, 2.0, 1.53, null, false);
  }
  // Custodes triangulaires (identiques au VTP)
  {
    const { blackDS, glassDS } = SHARED;
    const tri = (m, p1, p2, p3) => {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute([...p1, ...p2, ...p3], 3));
      g.computeVertexNormals();
      bodyG.add(new THREE.Mesh(g, m));
    };
    for (const s of [-1, 1]) {
      tri(blackDS, [s * 1.048, 1.66, 1.68], [s * 1.048, 1.66, 1.22], [s * 1.048, 2.2, 1.26]);
      tri(glassDS, [s * 1.055, 1.72, 1.58], [s * 1.055, 1.72, 1.3], [s * 1.055, 2.08, 1.33]);
    }
  }

  // ===== FLANCS SYMÉTRIQUES : caisse pleine + deux baies vitrées par côté
  // (pas de porte coulissante - l'accès se fait par l'arrière) =====
  for (const sx of [-1, 1]) {
    add(box(0.05, 0.7, 0.72), black, sx * 1.05, 1.84, -0.5, null, false);
    add(box(0.05, 0.62, 0.64), glass, sx * 1.062, 1.84, -0.5, null, false);
    add(box(0.05, 0.7, 1.4), black, sx * 1.05, 1.84, -1.8, null, false);
    add(box(0.05, 0.62, 1.32), glass, sx * 1.062, 1.84, -1.8, null, false);
  }

  // ===== LIVRÉE & PAVILLON (identiques au VTP) =====
  const chevronMat = sharedChevronMat();
  add(rbox(2.0, 0.1, 3.9, 0.05), white, 0, 2.57, -0.72);
  for (const rx of [-0.66, -0.22, 0.22, 0.66]) {
    add(rbox(0.09, 0.05, 3.4, 0.02), white, rx, 2.64, -0.78, null, false);
  }
  for (const s of [-1, 1]) {
    add(cylZ(0.028, 3.8, 8), steelDark, s * 1.05, 2.46, -0.72, null, false);
    add(box(0.02, 0.07, 3.8), yellow, s * 1.05, 2.32, -0.68, null, false);
  }
  add(rbox(1.86, 0.08, 0.24, 0.03), white, 0, 2.51, 1.46);
  {
    const p = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.36), chevronMat);
    p.position.set(0, 1.42, 2.38);
    p.rotation.x = -Math.PI / 2 + 0.42;
    bodyG.add(p);
  }

  // ===== RELIEF DE FLANC : bande jaune CONTINUE des deux côtés (aucune porte
  // coulissante à contourner), moulure haute, répétiteurs, trappe =====
  for (const s of [-1, 1]) {
    add(box(0.02, 0.1, 4.2), yellow, s * 1.052, 0.98, -0.42, null, false);
    add(box(0.02, 0.05, 4.0), bodyDark, s * 1.048, 2.28, -0.6, null, false);
    add(box(0.03, 0.06, 0.14), amber, s * 1.055, 1.24, 2.0, null, false);
  }
  add(cylX(0.085, 0.03, 12), steelDark, 1.055, 0.84, -0.52, null, false);
  add(cylX(0.055, 0.05, 12), steel, 1.062, 0.84, -0.52, null, false);

  // ===== ARRIÈRE : DEUX BATTANTS OUVRANTS sur charnières extérieures =====
  // Éléments FIXES de la face arrière : montants d'angle avec feux, jointure
  // centrale, feu stop, pare-chocs. Les BATTANTS (panneau + vitre + hachures +
  // poignée) pivotent, portés par deux groupes charnières.
  // RENFONCEMENT SOMBRE de l'ouverture : le corps monobloc a une paroi arrière
  // rouge pleine ; on la MASQUE par un fond sombre + un cadre de parois peu
  // profondes, tout en sombre → battants ouverts, on lit un vrai compartiment
  // noir (comme le renfoncement que la porte coulissante du VTP découvre).
  // Fond sombre glissé dans le volume des battants (z ∈ [-2.78,-2.72]), BIEN en
  // avant de la tôle rouge du corps (z≈-2.70) qu'il masque - écart franc pour
  // éviter le z-fighting → carré noir net vu portes ouvertes
  add(box(1.6, 1.66, 0.02), cabin, 0, 1.62, -2.74, null, false);     // fond noir
  // Cadre noir du contour de l'ouverture (le joint périphérique)
  add(box(1.66, 0.05, 0.03), black, 0, 2.43, -2.745, null, false);   // traverse haute
  add(box(1.66, 0.05, 0.03), black, 0, 0.81, -2.745, null, false);   // traverse basse
  add(box(0.05, 1.66, 0.03), black, 0.81, 1.62, -2.745, null, false);// montant droit
  add(box(0.05, 1.66, 0.03), black, -0.81, 1.62, -2.745, null, false);// montant gauche
  add(box(0.05, 1.58, 0.04), cabin, 0, 1.62, -2.745, null, false);   // joint central
  // Feux arrière en tours d'angle (fixes, hors des battants)
  for (const s of [-1, 1]) {
    add(rbox(0.2, 0.64, 0.1, 0.02), black, s * 0.9, 1.22, -2.78);
    add(box(0.14, 0.18, 0.05), redLens, s * 0.9, 1.42, -2.84, null, false);
    add(box(0.14, 0.15, 0.05), amber, s * 0.9, 1.22, -2.84, null, false);
    add(box(0.14, 0.15, 0.05), revLens, s * 0.9, 1.03, -2.84, null, false);
    // (coins supérieurs : LED de gyro ajoutées dans la section SIGNALISATION)
  }
  add(box(0.54, 0.05, 0.06), black, 0, 2.46, -2.74, null, false);
  add(box(0.46, 0.032, 0.03), redLens, 0, 2.46, -2.78, null, false);
  // Seuil de coffre : comble l'espace entre le haut du pare-chocs et le bas
  // des battants relevés (caché battants fermés, visible à l'ouverture)
  add(box(1.5, 0.14, 0.14), steelDark, 0, 0.76, -2.66, null, false);
  add(rbox(1.96, 0.3, 0.3, 0.04), black, 0, 0.56, -2.76);            // pare-chocs
  add(box(0.8, 0.06, 0.24), steelDark, 0, 0.72, -2.9, null, false);  // marchepied
  for (const s of [-1, 1]) add(box(0.34, 0.34, 0.03), black, s * 0.88, 0.36, -2.52, null, false);

  // Un battant : panneau + vitre + hachures + poignée, monté dans un groupe
  // dont l'origine est la CHARNIÈRE (bord extérieur). f = +1 gauche, -1 droite.
  const makeRearDoor = (f) => {
    const g = new THREE.Group();
    const hingeX = f * 0.78;           // charnière au bord extérieur
    g.position.set(hingeX, 0, -2.73);  // au ras de la face arrière
    const cx = -f * 0.39;              // centre du panneau (vers l'axe)
    const p = (geo, mat, x, y, z, shadow = true) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      m.castShadow = shadow;
      g.add(m);
      return m;
    };
    // panneau : bas RELEVÉ au-dessus du pare-chocs (haut du pare-chocs ~0.71,
    // le battant démarre à ~0.82) - il ne le traverse plus
    p(rbox(0.74, 1.58, 0.06, 0.03), body, cx, 1.62, -0.02);          // panneau
    p(box(0.6, 0.44, 0.04), black, cx, 1.98, -0.05, false);          // cadre de vitre
    p(box(0.52, 0.36, 0.04), glass, cx, 1.98, -0.07, false);         // vitre
    // bande jaune rétroréfléchissante PROPRE À CE BATTANT (elle s'ouvre avec
    // lui - plus de bande unique qui traverse les deux vantaux)
    p(box(0.66, 0.09, 0.02), yellow, cx, 1.5, -0.05, false);
    p(new THREE.BoxGeometry(0.62, 0.4, 0.04), chevronMat, cx, 1.24, -0.06, false); // hachures
    // poignée verticale COURTE, au bord LIBRE du battant (côté joint central)
    p(rbox(0.05, 0.05, 0.14, 0.01), steel, cx - f * 0.29, 1.66, -0.08, false);
    // charnières visibles sur le bord extérieur
    for (const hy of [2.16, 1.04]) p(box(0.06, 0.16, 0.07), steelDark, f * 0.03, hy, 0.0, false);
    bodyG.add(g);
    return g;
  };
  const rearLeft = makeRearDoor(1);
  const rearRight = makeRearDoor(-1);
  // Plaque sur le battant gauche
  rearLeft.add((() => {
    const m = new THREE.Mesh(box(0.4, 0.13, 0.03), white);
    m.position.set(-0.39, 0.92, -0.06);
    return m;
  })());
  const door = { type: 'rear', left: rearLeft, right: rearRight, maxAngle: 1.95 };

  // ===== AVANT : calandre + optiques (identiques au VTP) =====
  add(rbox(1.34, 0.34, 0.06, 0.02), dark, 0, 1.04, 2.66, null, false);
  for (let i = 0; i < 3; i++) add(box(1.26, 0.04, 0.04), steel, 0, 0.93 + i * 0.11, 2.69, null, false);
  add(box(0.16, 0.16, 0.04), steel, 0, 1.05, 2.71, [0, 0, Math.PI / 4], false);
  for (const s of [-1, 1]) {
    add(rbox(0.44, 0.24, 0.07, 0.02), black, s * 0.7, 1.06, 2.66);
    add(box(0.22, 0.14, 0.04), lens, s * 0.63, 1.06, 2.7, null, false);
    add(box(0.1, 0.14, 0.04), amber, s * 0.85, 1.06, 2.7, null, false);
  }
  add(rbox(1.96, 0.3, 0.28, 0.04), black, 0, 0.56, 2.62);
  add(box(0.4, 0.13, 0.03), white, 0, 0.56, 2.77, null, false);
  for (const s of [-1, 1]) {
    add(cylZ(0.06, 0.05, 10), lens, s * 0.5, 0.5, 2.76, null, false);
    add(box(0.08, 0.07, 0.1), steelDark, s * 0.74, 0.46, 2.74, null, false);
  }
  add(box(0.9, 0.05, 0.16), dark, 0, 0.44, 2.72, null, false);
  add(cylY(0.012, 0.42, 6), dark, 0.6, 2.78, -1.3, null, false);

  // ===== SIGNALISATION : DEUX RAMPES LUMINEUSES sur le pavillon (avant +
  // arrière), capots givrés qui flashent en alterné G/D + LEDs de calandre =====
  const bm = makeBeaconMats();
  const { ledMatA, ledMatB, barLensA, barLensB } = bm;
  // rotors/mirrors/sweeps vides : pas de gyrophare rotatif sur l'ambulance -
  // update() sait animer les seules rampes (voir la garde sur rotors).
  const beacons = { rotors: [], lights: [], mirrors: [], sweeps: [], ...bm };

  // Une rampe : pieds + socle + deux capots givrés (A gauche / B droite) +
  // séparateur central blanc. barLensA/B partagés → les deux rampes flashent
  // ensemble, côté gauche puis côté droit.
  const addLightBar = (z) => {
    add(box(0.16, 0.085, 0.26), white, -0.62, 2.652, z, null, false);      // pieds (légère surélévation)
    add(box(0.16, 0.085, 0.26), white, 0.62, 2.652, z, null, false);
    add(rbox(1.7, 0.05, 0.32, 0.02), white, 0, 2.695, z);                  // socle large et plat
    add(rbox(0.76, 0.06, 0.28, 0.006), barLensA, -0.43, 2.74, z, null, false); // capot gauche (large, plat)
    add(rbox(0.76, 0.06, 0.28, 0.006), barLensB, 0.43, 2.74, z, null, false);  // capot droit
    add(box(0.12, 0.07, 0.3), white, 0, 2.74, z, null, false);             // séparateur central
  };
  addLightBar(1.0);    // rampe avant
  addLightBar(-2.25);  // rampe arrière

  // LEDs de calandre (flash alterné, mêmes matériaux que les rampes) : posées
  // juste au-dessus des optiques, dans le bandeau de calandre
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.2, 0.05, 0.03), mat, sx * 0.34, 1.16, 2.71, null, false);
  }
  // LEDs de gyro dans les COINS SUPÉRIEURS arrière (remplacent les anciens feux
  // de gabarit rouges) : clignotent en alterné avec les rampes et la calandre
  for (const [sx, mat] of [[-1, ledMatA], [1, ledMatB]]) {
    add(box(0.16, 0.06, 0.06), black, sx * 0.92, 2.46, -2.74, null, false);
    add(box(0.12, 0.04, 0.04), mat, sx * 0.92, 2.46, -2.79, null, false);
  }
  // Reflets au sol : DEUX nappes bleues par flanc (une sous chaque rampe :
  // avant en z≈1.0, arrière en z≈-2.25) + DEUX devant la calandre. Chaque
  // lumière porte un `_side` (0 = flash avec les capots gauches/A, 1 = droits/
  // B) → l'update fait clignoter tout le côté ensemble.
  const addRefl = (px, pz, tx, tz, side) => {
    const L = new THREE.SpotLight('#3f7fff', 0, 15, 0.7, 0.85, 1.5);
    L.position.set(px, 2.6, pz);
    L.target.position.set(tx, -1.5, tz);
    L._side = side;
    bodyG.add(L, L.target);
    beacons.lights.push(L);
  };
  // flanc gauche (side 0) : sous rampe avant puis arrière
  addRefl(-0.7, 1.0, -3.4, 1.0, 0);
  addRefl(-0.7, -2.25, -3.4, -2.25, 0);
  // flanc droit (side 1)
  addRefl(0.7, 1.0, 3.4, 1.0, 1);
  addRefl(0.7, -2.25, 3.4, -2.25, 1);
  // devant la calandre (une par côté)
  addRefl(-0.5, 2.5, -1.1, 5.0, 0);
  addRefl(0.5, 2.5, 1.1, 5.0, 1);
  // Lumière de parité INERTE (garde le compte de lumières stable au swap)
  addLightParity(bodyG, beacons);

  // ===== PASSAGES DE ROUE (identiques au VTP) =====
  const flareGeo = box(0.4, 0.09, 0.24);
  const flareEnd = box(0.4, 0.18, 0.08);
  const linerGeo = box(0.32, 0.3, 0.24);
  for (const [wx, wz] of [[-V_WHEEL_X, V_WHEEL_Z], [V_WHEEL_X, V_WHEEL_Z], [-V_WHEEL_X, -V_WHEEL_Z], [V_WHEEL_X, -V_WHEEL_Z]]) {
    const s = Math.sign(wx);
    for (let i = 0; i <= 8; i++) {
      const th = ((14 + i * 19) * Math.PI) / 180;
      const seg = new THREE.Mesh(flareGeo, black);
      seg.position.set(s * 0.98, V_WHEEL_R + 0.6 * Math.sin(th), wz + 0.6 * Math.cos(th));
      seg.rotation.x = Math.PI / 2 - th;
      seg.castShadow = true;
      truck.add(seg);
      if (i >= 1 && i <= 7) {
        const lin = new THREE.Mesh(linerGeo, black);
        lin.position.set(s * 0.84, V_WHEEL_R + 0.46 * Math.sin(th), wz + 0.46 * Math.cos(th));
        lin.rotation.x = Math.PI / 2 - th;
        truck.add(lin);
      }
    }
    for (const e of [1, -1]) {
      const end = new THREE.Mesh(flareEnd, black);
      end.position.set(s * 0.98, V_WHEEL_R + 0.09, wz + e * 0.59);
      truck.add(end);
    }
  }

  // ===== ROUES (identiques au VTP) =====
  const tireGeo = cylX(V_WHEEL_R, 0.28, 20);
  const treadGeo = box(0.26, 0.06, 0.09);
  const sidewallGeo = cylX(V_WHEEL_R * 0.86, 0.3, 18);
  const rimGeo = cylX(V_WHEEL_R * 0.62, 0.32, 14);
  const hubGeo = cylX(0.14, 0.34, 12);
  const capGeo = cylX(0.06, 0.36, 10);
  const boltGeo = box(0.04, 0.06, 0.06);
  const makeWheel = () => {
    const spin = new THREE.Group();
    const tire = new THREE.Mesh(tireGeo, black); tire.castShadow = true; spin.add(tire);
    spin.add(new THREE.Mesh(sidewallGeo, dark));
    for (let i = 0; i < 18; i++) {
      const a = (i / 18) * Math.PI * 2;
      const t = new THREE.Mesh(treadGeo, dark);
      t.position.set(0, Math.sin(a) * V_WHEEL_R, Math.cos(a) * V_WHEEL_R);
      t.rotation.x = a;
      spin.add(t);
    }
    spin.add(new THREE.Mesh(rimGeo, steelDark));
    spin.add(new THREE.Mesh(hubGeo, steel));
    spin.add(new THREE.Mesh(capGeo, steelDark));
    for (const face of [0.18, -0.18]) {
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * Math.PI * 2;
        const bolt = new THREE.Mesh(boltGeo, steel);
        bolt.position.set(face, Math.sin(a) * 0.11, Math.cos(a) * 0.11);
        spin.add(bolt);
      }
    }
    return spin;
  };
  const wheels = [];
  for (const [x, z] of [[-V_WHEEL_X, V_WHEEL_Z], [V_WHEEL_X, V_WHEEL_Z], [-V_WHEEL_X, -V_WHEEL_Z], [V_WHEEL_X, -V_WHEEL_Z]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, V_WHEEL_R, z);
    const spin = makeWheel();
    pivot.add(spin);
    truck.add(pivot);
    wheels.push({ pivot, spin, lx: x, lz: z });
  }

  return {
    car: truck, wheels, beacons, cannon: null, torch: null, door,
    lamps: { lens, redLens, revLens }, wheelR: V_WHEEL_R,
  };
}

// Retire toutes les VRAIES lumières d'un camion IA ou fantôme réseau (gyros
// émissifs seulement) : le compte de lumières visibles ne doit JAMAIS bouger
// en partie - three.js recompilerait tous les shaders (gros freeze). À
// rappeler après CHAQUE setModel : il ré-attache le projecteur de phares, et
// chaque build en cache a ses propres tableaux de lumières.
export function stripRealLights(t) {
  for (const L of t.beacons.lights) {
    if (L.target) L.target.removeFromParent();
    L.removeFromParent();
  }
  t.beacons.lights.length = 0;
  for (const s of t.beacons.sweeps) {
    s.target.removeFromParent();
    s.removeFromParent();
  }
  t.beacons.sweeps.length = 0;
  for (const p of t.beacons.pads || []) {
    if (p.target) p.target.removeFromParent();
    p.removeFromParent();
  }
  if (t.beacons.pads) t.beacons.pads.length = 0;
  t._spot.target.removeFromParent();
  t._spot.removeFromParent();
}

export class Car {
  constructor(scene, model = 'ccf') {
    this.scene = scene;
    this.model = '';
    this.beaconsOn = false;

    // Phares avant : projecteur reel (active la nuit, sur l'unite du joueur
    // seulement - spotEnabled - pour garder le budget lumieres raisonnable)
    // Portee courte et faisceau rabattu vers le sol : la flaque de lumiere
    // demarre au pare-chocs au lieu d'atterrir 15 m devant
    this.spotEnabled = false;
    this._spot = new THREE.SpotLight('#ffedc0', 0, 34, 0.62, 0.65, 1.1);
    this._spot.target.position.set(0, -2.2, 14);
    this._spot.visible = false;

    // Phares (touche L pour le joueur ; forces la nuit)
    this.lightsOn = false;
    this.cannonYaw = 0;         // angles lissés de la lance
    this.cannonElev = 0.53;
    this.topSpeedMul = 1;       // >1 pour les renforts IA (rattrapage du convoi)
    this.ghost = false;         // IA : traverse les obstacles (les évite via avoidObstacles, mais ne s'y bloque jamais)
    this._m4 = new THREE.Matrix4();
    this._vt = new THREE.Vector3();

    this.pos = new THREE.Vector3();
    this.vel = new THREE.Vector2();
    this.heading = 0;
    this.steer = 0;
    this.speed = 0;
    this.onTrail = true;

    // Boîte automatique (source unique lue par le compte-tours et le son)
    this.gear = 0;          // rapport engagé
    this.rpm = GEAR_IDLE;   // régime normalisé (0..~1.1)
    this._shiftT = 0;       // creux de couple pendant un passage de rapport

    this._swap = null;        // animation de transformation en cours (roue Tab)
    this.onTransform = null;  // hook au moment du swap (pouf de poussière)

    this._n = new THREE.Vector3();
    this._slope = new THREE.Vector2();
    this._fwd3 = new THREE.Vector3();
    this._right3 = new THREE.Vector3();
    this._mat = new THREE.Matrix4();
    this._time = 0;
    this._suspY = 0;  // hauteur de caisse (ressort)
    this._suspV = 0;
    this._pitch = 0;  // assiette lissée
    this._roll = 0;

    this.setModel(model);
    this.reset();
  }

  // Change le modèle de véhicule à chaud (roue Tab). Chaque modèle n'est
  // CONSTRUIT QU'UNE FOIS puis mis en cache : re-swapper réutilise le mesh
  // déjà uploadé au GPU (géométries, textures) - aucun hitch en partie.
  // Position, cap, phares et gyros sont conservés.
  setModel(model) {
    if (this.model === model) return;
    const wasBeacons = this.beaconsOn;
    const oldMesh = this.mesh;
    if (oldMesh) {
      oldMesh.remove(this._spot, this._spot.target); // le projecteur survit au swap
      this.scene.remove(oldMesh); // pas de dispose : le build reste en cache
    }
    this._builds = this._builds || {};
    let b = this._builds[model];
    if (!b) {
      const build = model === 'pickup' ? buildPickupMesh
        : model === 'van' ? buildVanMesh
        : model === 'vtp' ? buildVtpMesh
        : model === 'ambu' ? buildAmbulanceMesh
        : buildTruckMesh;
      b = build();
      this._builds[model] = b;
    }
    const { car, wheels, beacons, cannon, lamps, wheelR, torch, door } = b;
    this.model = model;
    this.mesh = car;
    this.wheels = wheels;
    this.beacons = beacons;
    this.cannon = cannon;
    this.lamps = lamps;
    this.wheelR = wheelR;
    this.torchFx = torch || null; // chalumeau de contre-feu (pick-up seulement)
    this.torchOn = false;
    this.doorFx = door || null;   // porte coulissante (VTP) ou battants arrière (ambulance)
    this.doorOpen = false;
    this._doorT = 0;
    // Mesh sorti du cache : on referme la porte (elle a pu rester ouverte au
    // swap précédent) - coulissante remise en position, battants remis à plat
    if (this.doorFx) {
      if (this.doorFx.type === 'rear') {
        this.doorFx.left.rotation.y = 0;
        this.doorFx.right.rotation.y = 0;
      } else {
        this.doorFx.group.position.set(this.doorFx.baseX, 0, this.doorFx.baseZ);
      }
    }
    if (this.torchFx) this.torchFx.group.visible = false;
    // Projecteur avant rattaché au nouveau mesh, à la hauteur de SES phares
    if (model === 'pickup') this._spot.position.set(0, 1.1, 2.65);
    else if (model === 'vtp' || model === 'van' || model === 'ambu') this._spot.position.set(0, 1.06, 2.62);
    else this._spot.position.set(0, 1.45, 3.4);
    car.add(this._spot, this._spot.target);
    if (oldMesh) {
      car.position.copy(oldMesh.position);
      car.quaternion.copy(oldMesh.quaternion);
      car.visible = oldMesh.visible;
    }
    car.scale.set(1, 1, 1); // le cache a pu garder l'échelle du squash
    this._trk = null; // les traces de roues repartent d'ici (voir tracks.js)
    // Force l'état ÉTEINT sur le mesh sorti du cache (il a pu être rangé
    // gyros allumés), puis ré-allume si le véhicule précédent les avait
    this.beaconsOn = true;
    this.toggleBeacons();
    if (wasBeacons) this.toggleBeacons();
    this.scene.add(car);
  }

  reset() {
    const z = this.pos.z;
    const dx = (roadCenterX(z + 2) - roadCenterX(z - 2)) / 4;
    this.placeAt(roadCenterX(z), z, Math.atan2(dx, 1));
  }

  // Téléporte le camion à l'arrêt en (x, z), cap donné
  placeAt(x, z, heading) {
    this.pos.set(x, heightAt(x, z), z);
    this.heading = heading;
    this.vel.set(0, 0);
    this.steer = 0;
    this.speed = 0;
    this.gear = 0;
    this.rpm = GEAR_IDLE;
    this._shiftT = 0;
    this._suspY = this.pos.y;
    this._suspV = 0;
    this._pitch = 0;
    this._roll = 0;
    this.mesh.position.copy(this.pos);
  }

  // Transformation animée (roue Tab) : le camion s'écrase au sol (squash),
  // le nouveau modèle rejaillit avec un rebond cartoon. Le swap réel du mesh
  // a lieu au fond de l'écrasement - voir la fin de update().
  swapTo(model) {
    if (this._swap) { this._swap.target = model; return; } // en cours : on met à jour la cible
    if (model === this.model) return;
    this._swap = { phase: 'out', t: 0, target: model };
  }

  // Apparition : SECONDE moitié seulement de l'animation de transformation -
  // le camion jaillit du sol avec le même rebond élastique, sans l'écrasement
  // préalable (il n'y avait rien à écraser). Sert aux renforts qui arrivent et
  // à ceux qu'on rappelle quand ils ont décroché.
  popIn() {
    this._swap = { phase: 'in', t: 0, target: this.model };
    this.mesh.scale.set(1.35, 0.02, 1.35);
    this.mesh.visible = true;
    if (this.onTransform) this.onTransform(); // pouf de poussière à l'arrivée
  }

  // Disparition : l'inverse exact - le camion s'écrase au sol dans un pouf de
  // poussière qui couvre l'effacement du mesh. `done` est appelé au bout.
  popOut(done) {
    if (!this.mesh.visible) { if (done) done(); return; }
    this._swap = { phase: 'out', t: 0, target: this.model, vanish: true, done };
  }

  // Force l'état des gyrophares (synchro du convoi sur le camion de tête)
  setBeacons(on) {
    if (this.beaconsOn !== on) this.toggleBeacons();
  }

  // Torche de contre-feu (pick-up) : allume/éteint le chalumeau arrière
  setTorch(on) {
    this.torchOn = on && !!this.torchFx;
  }

  // Porte coulissante (VTP, touche O) : l'animation vit dans update
  toggleDoor() {
    if (this.doorFx) this.doorOpen = !this.doorOpen;
  }

  // Oriente la lance vers un point du monde (repos vers l'avant si null).
  // L'azimut se calcule en repère camion, l'élévation est fournie par la
  // balistique du jet - le canon tourne donc réellement vers là où l'eau part.
  updateCannon(dt, targetWorld, elevTarget = 0.53) {
    if (!this.cannon) { this.cannonAligned = false; return; } // pick-up : pas de lance
    let wantYaw = 0;
    let wantElev = 0.53;
    if (targetWorld) {
      const base = this.cannon.base;
      base.updateWorldMatrix(true, false);
      this._vt.copy(targetWorld).applyMatrix4(this._m4.copy(base.matrixWorld).invert());
      wantYaw = Math.atan2(this._vt.x, this._vt.z);
      wantElev = elevTarget;
    }
    const k = 1 - Math.exp(-8 * dt);
    let dy = ((wantYaw - this.cannonYaw + Math.PI) % (Math.PI * 2)) - Math.PI;
    if (dy < -Math.PI) dy += Math.PI * 2;
    const elevGoal = Math.min(1.25, Math.max(0.1, wantElev));
    this.cannonYaw += dy * k;
    this.cannonElev += (elevGoal - this.cannonElev) * k;
    this.cannon.yaw.rotation.y = this.cannonYaw;
    this.cannon.pitch.rotation.x = -(this.cannonElev - 0.53);
    // Lance « en position » : erreurs résiduelles faibles → les IA n'ouvrent
    // le feu qu'une fois pointées, au lieu d'arroser pendant la rotation
    this.cannonAligned = !!targetWorld
      && Math.abs(dy) * (1 - k) < 0.07
      && Math.abs(elevGoal - this.cannonElev) < 0.06;
  }

  toggleBeacons() {
    this.beaconsOn = !this.beaconsOn;
    const b = this.beacons;
    b.domeMat.emissiveIntensity = this.beaconsOn ? 0.5 : 0.05;
    b.rotorMat.emissiveIntensity = this.beaconsOn ? 3.5 : 0;
    // Seuls les MIROIRS (meshes) basculent - les rotors restent visibles car
    // ils portent les SpotLights (masquer une lumière = recompilation shaders)
    for (const m of b.mirrors) m.visible = this.beaconsOn;
    if (!this.beaconsOn) {
      b.ledMatA.emissiveIntensity = 0;
      b.ledMatB.emissiveIntensity = 0;
      b.barLensA.emissiveIntensity = 0.04;
      b.barLensB.emissiveIntensity = 0.04;
    }
  }

  update(dt, input, terrain) {
    this._time += dt;

    const fx = Math.sin(this.heading);
    const fz = Math.cos(this.heading);
    const rx = fz;
    const rz = -fx;

    let vF = this.vel.x * fx + this.vel.y * fz;
    let vR = this.vel.x * rx + this.vel.y * rz;

    this.onTrail = roadDist(this.pos.x, this.pos.z) < TRAIL_HALF + 0.8;

    let surfAccel, roll;
    if (this.onTrail) {
      surfAccel = 1;
      roll = 0.9;
    } else {
      surfAccel = 0.8;
      roll = 2.2;
    }

    // --- Boîte AUTOMATIQUE : le régime suit la vitesse dans le rapport engagé ;
    // montée près de la zone rouge, rétrogradage quand le régime retombe. Un
    // bref creux de couple simule l'à-coup du passage. Le couple est faible au
    // ralenti et en zone rouge, plein au milieu → l'accélération surge puis
    // « lâche » à chaque rapport. this.rpm / this.gear pilotent le compte-tours
    // et le son : une seule et même transmission. ---
    const fwd = Math.max(0, vF);
    let rev = fwd / GEAR_VMAX[this.gear];
    if (input.throttle > 0 && this.gear < GEAR_VMAX.length - 1 && rev > 0.96) {
      this.gear++;
      this._shiftT = 0.22;
      rev = fwd / GEAR_VMAX[this.gear];
    } else if (this.gear > 0 && fwd / GEAR_VMAX[this.gear - 1] < 0.52) {
      this.gear--;
      rev = fwd / GEAR_VMAX[this.gear];
    }
    this._shiftT = Math.max(0, this._shiftT - dt);
    rev = Math.min(1.1, rev);
    this.rpm = Math.max(GEAR_IDLE, rev);
    // Couple ≈ 1 en croisière (ne bride PAS la vitesse de pointe), léger creux
    // au ralenti et en zone rouge, franchement coupé pendant le passage de
    // rapport (c'est lui qui donne l'à-coup ressenti).
    let torque = 0.92 + 0.5 * rev - 0.42 * rev * rev;
    torque = Math.max(0.7, Math.min(1.12, torque));
    if (this._shiftT > 0) torque *= 0.35;

    if (input.throttle > 0) {
      vF += input.throttle * ACCEL * surfAccel * torque * dt * (1 - Math.max(0, vF) / (MAX_SPEED * this.topSpeedMul));
    } else if (input.throttle < 0) {
      if (vF > 1) vF -= BRAKE * dt;
      else vF += input.throttle * ACCEL * 0.5 * dt;
    }

    vF -= vF * DRAG * dt;
    vF -= Math.sign(vF) * Math.min(Math.abs(vF), roll * dt);

    const steerRange = STEER_MAX / (1 + Math.abs(vF) * STEER_FALLOFF);
    // Réponse de direction plus vive (le volant rejoint la consigne en ~0,1 s
    // au lieu de ~0,17 s) : conduite plus précise, sans à-coup
    this.steer += (input.steer * steerRange - this.steer) * Math.min(1, dt * 10);
    let yawRate = (vF / WHEELBASE) * Math.tan(this.steer);
    if (input.handbrake) yawRate *= 1.3;
    yawRate = Math.max(-YAW_MAX, Math.min(YAW_MAX, yawRate));
    this.heading += yawRate * dt;

    const grip = input.handbrake ? GRIP_HANDBRAKE : (this.onTrail ? GRIP_TRAIL : GRIP_GRASS);
    vR *= Math.exp(-grip * dt);
    if (input.handbrake) vF -= Math.sign(vF) * Math.min(Math.abs(vF), 4 * dt);

    const nfx = Math.sin(this.heading);
    const nfz = Math.cos(this.heading);
    this.vel.set(nfx * vF + nfz * vR, nfz * vF - nfx * vR);

    // Adhérence statique : à l'arrêt sans gaz, les roues tiennent la pente
    // (sinon la gravité fait « fondre » le camion vers l'aval en continu)
    const parked = input.throttle === 0 && this.speed < 1.2;
    if (parked) {
      this.vel.multiplyScalar(Math.exp(-10 * dt));
      if (this.vel.lengthSq() < 0.01) this.vel.set(0, 0);
    } else {
      slopeAt(this.pos.x, this.pos.z, this._slope);
      this.vel.x -= this._slope.x * GRAVITY * dt;
      this.vel.y -= this._slope.y * GRAVITY * dt;
    }

    this.pos.x += this.vel.x * dt;
    this.pos.z += this.vel.y * dt;

    if (!this.ghost) terrain.forEachColliderNear(this.pos.x, this.pos.z, (c) => {
      const dx = this.pos.x - c.x;
      const dz = this.pos.z - c.z;
      const rr = c.r + 1.5;
      const d2 = dx * dx + dz * dz;
      if (d2 >= rr * rr || d2 < 1e-6) return;
      const d = Math.sqrt(d2);
      const nx = dx / d;
      const nz = dz / d;
      this.pos.x = c.x + nx * rr;
      this.pos.z = c.z + nz * rr;
      const vn = this.vel.x * nx + this.vel.y * nz;
      if (vn < 0) {
        this.vel.x -= vn * nx * 1.5;
        this.vel.y -= vn * nz * 1.5;
        this.vel.multiplyScalar(0.75);
      }
    });

    this.speed = Math.hypot(this.vel.x, this.vel.y);
    this._applyVisuals(dt, input, vF);
  }

  // Multijoueur : pose le camion là où l'interpolation réseau le veut
  // (position/cap/vitesse déjà calculés par net.js depuis les snapshots de
  // l'équipier) et rejoue TOUT le pipeline visuel - suspension, assiette,
  // roues, feux, porte, torche, squash - sans aucune physique locale.
  netDrive(dt, x, z, heading, vF, steer) {
    this._time += dt;
    this.pos.x = x;
    this.pos.z = z;
    this.heading = heading;
    this.steer = steer;
    this.speed = Math.abs(vF);
    const nfx = Math.sin(heading);
    const nfz = Math.cos(heading);
    this.vel.set(nfx * vF, nfz * vF); // cohérent pour la poussière/les traces
    this.onTrail = roadDist(x, z) < TRAIL_HALF + 0.8;
    this._applyVisuals(dt, NET_INPUT, vF);
  }

  // Habillage commun à update (physique locale) et netDrive (équipier réseau) :
  // suspension, assiette, roues, signalisation, feux, porte, torche, squash.
  _applyVisuals(dt, input, vF) {
    const nfx = Math.sin(this.heading);
    const nfz = Math.cos(this.heading);

    // --- Suspension : la caisse flotte, les roues avalent le détail ---
    // Sol échantillonné aux 4 points de contact : les bosses plus courtes
    // que l'empattement ne basculent plus le camion entier
    const rgx = nfz, rgz = -nfx; // vecteur droite à plat
    const hFL = heightAt(this.pos.x - rgx * WHEEL_X + nfx * WHEEL_Z, this.pos.z - rgz * WHEEL_X + nfz * WHEEL_Z);
    const hFR = heightAt(this.pos.x + rgx * WHEEL_X + nfx * WHEEL_Z, this.pos.z + rgz * WHEEL_X + nfz * WHEEL_Z);
    const hRL = heightAt(this.pos.x - rgx * WHEEL_X - nfx * WHEEL_Z, this.pos.z - rgz * WHEEL_X - nfz * WHEEL_Z);
    const hRR = heightAt(this.pos.x + rgx * WHEEL_X - nfx * WHEEL_Z, this.pos.z + rgz * WHEEL_X - nfz * WHEEL_Z);
    const groundY = (hFL + hFR + hRL + hRR) / 4;

    // Hauteur de caisse : ressort amorti vers le sol moyen, débattement borné
    this._suspV += ((groundY - this._suspY) * SUSP_K - this._suspV * SUSP_C) * dt;
    this._suspY += this._suspV * dt;
    if (this._suspY > groundY + SUSP_TRAVEL) { this._suspY = groundY + SUSP_TRAVEL; this._suspV = Math.min(this._suspV, 0); }
    if (this._suspY < groundY - SUSP_TRAVEL) { this._suspY = groundY - SUSP_TRAVEL; this._suspV = Math.max(this._suspV, 0); }
    this.pos.y = this._suspY;

    // Assiette : pentes moyennes sur l'empattement/la voie, lissées dans le temps
    const kT = 1 - Math.exp(-7 * dt);
    this._pitch += ((hFL + hFR - hRL - hRR) / (4 * WHEEL_Z) - this._pitch) * kT;
    this._roll += ((hFR + hRR - hFL - hRL) / (4 * WHEEL_X) - this._roll) * kT;

    this._fwd3.set(nfx, this._pitch, nfz).normalize();
    this._right3.set(rgx, this._roll, rgz).normalize();
    this._n.crossVectors(this._fwd3, this._right3).normalize();
    this._right3.crossVectors(this._n, this._fwd3).normalize();
    this._mat.makeBasis(this._right3, this._n, this._fwd3);
    this.mesh.quaternion.setFromRotationMatrix(this._mat);
    this.mesh.position.copy(this.pos);

    // Chaque roue colle au sol de son côté : c'est elle qui encaisse les cahots
    const hWheel = [hFL, hFR, hRL, hRR];
    const spin = (vF * dt) / this.wheelR;
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const planeY = this.pos.y + this._right3.y * w.lx + this._fwd3.y * w.lz;
      // Débattement borné : +haut faible pour ne jamais percer le garde-boue,
      // -bas limité à 0.28 (à -0.5 la roue pendait un demi-mètre sous l'aile,
      // l'air arrachée du camion)
      const delta = Math.max(-0.28, Math.min(0.12, hWheel[i] - planeY));
      // Lissage rapide : la roue avale le cahot sans se téléporter dessus -
      // collée au relief image par image, elle avait l'air soudée au sol
      if (w._dy === undefined) w._dy = delta;
      w._dy += (delta - w._dy) * (1 - Math.exp(-22 * dt));
      w.pivot.position.y = this.wheelR + w._dy;
      if (i < 2) w.pivot.rotation.y = this.steer * 1.5;
      w.spin.rotation.x += spin;
    }

    // Signalisation : gyros arrière en rotation horaire, lightbar + LEDs en
    // double-flash alterné gauche/droite
    if (this.beaconsOn) {
      // Angle ABSOLU (et non incrémental) : deux véhicules réveillés à des
      // moments différents restent malgré tout en phase. Le décalage d'origine
      // de chaque rotor (faisceaux en opposition) est mémorisé au premier tour.
      const rot = -17 * beaconT;
      for (const r of this.beacons.rotors) {
        if (r._phase === undefined) r._phase = r.rotation.y;
        r.rotation.y = r._phase + rot;
      }
      // Effet de balayage des gyros rotatifs (CCF/pick-up/VTP) : le dôme et le
      // miroir s'embrasent au passage du faisceau. L'ambulance n'a pas de gyro
      // (rampes seulement) → tableau rotors vide, on saute ce bloc.
      if (this.beacons.rotors.length) {
        const sweep = Math.pow(Math.max(0, Math.sin(this.beacons.rotors[0].rotation.y)), 6);
        this.beacons.domeMat.emissiveIntensity = 0.5 + sweep * 3.2;
        this.beacons.rotorMat.emissiveIntensity = 3.0 + sweep * 3.5;
      }
      const phase = (beaconT * 2.1) % 1;
      // Chaque côté remplit sa demi-période : 2 flashs collés, puis l'autre
      // côté enchaîne immédiatement - aucun temps mort dans le cycle.
      const dbl = (p) => (p < 0.21 || (p >= 0.27 && p < 0.5)) ? 5 : 0;
      this.beacons.ledMatA.emissiveIntensity = dbl(phase);
      this.beacons.ledMatB.emissiveIntensity = dbl((phase + 0.5) % 1);
      // Les demi-capots givrés flashent en alterné (LEDs invisibles dedans)
      this.beacons.barLensA.emissiveIntensity = 0.06 + (dbl(phase) ? 4.5 : 0);
      this.beacons.barLensB.emissiveIntensity = 0.06 + (dbl((phase + 0.5) % 1) ? 4.5 : 0);
      // La brigade IA roule sans PointLights (perf) : le tableau peut être vide.
      // TOUS les reflets au sol (flashs lateraux de la lightbar/LED + cones
      // des gyros rotatifs) vivent jour ET nuit - de jour en plus discret,
      // le soleil fait le reste.
      // IMPORTANT : on ne touche JAMAIS à .visible sur une lumière - changer
      // le nombre de lumières visibles force three.js à recompiler tous les
      // shaders (gros freeze). Éteint = intensité 0, la lumière reste comptée.
      const refBoost = NIGHT ? 1 : 0.65;
      // Chaque reflet flashe avec SON côté : `_side` 0 = capots gauches (phase),
      // 1 = droits (phase+0.5). Par défaut on alterne par index → CCF/pick-up/
      // VTP (2 reflets) restent identiques ; l'ambulance en a 6 (2/flanc + 2 av).
      for (let i = 0; i < this.beacons.lights.length; i++) {
        const L = this.beacons.lights[i];
        const side = L._side ?? (i % 2);
        const on = side ? dbl((phase + 0.5) % 1) : dbl(phase);
        L.intensity = 24 * refBoost * (on ? 1.2 : 0.06);
      }
      for (const s of this.beacons.sweeps) s.intensity = 30 * refBoost;
    } else {
      for (const L of this.beacons.lights) L.intensity = 0;
      for (const s of this.beacons.sweeps) s.intensity = 0;
    }

    // --- Feux fonctionnels ---
    // Phares : L garde TOUJOURS la main - l'ambiance ne fait que poser le
    // defaut (allumes a la tombee de la nuit, eteints le jour, voir main.js).
    // Stop : freinage en roulant ou frein a main lance, PAR-DESSUS le reste.
    // Recul : marche arriere.
    const lightsOn = this.lightsOn;
    const braking = (input.throttle < 0 && vF > 0.5) || (input.handbrake && Math.abs(vF) > 1);
    // Position discrete (1.1) pour que le STOP (8.0) claque meme phares allumes
    this.lamps.redLens.emissiveIntensity = braking ? 8.0 : (lightsOn ? 1.1 : 0.35);
    this.lamps.revLens.emissiveIntensity = vF < -0.3 ? 3.0 : 0.35;
    this.lamps.lens.emissiveIntensity = lightsOn ? 3.4 : 0.55;
    // Projecteur avant : fondu doux a l'allumage. Visible = spotEnabled (fixe
    // par vehicule) et JAMAIS bascule a chaud : un changement du nombre de
    // lumieres visibles recompilerait tous les shaders (freeze). Eteint,
    // l'intensite retombe a 0 mais la lumiere reste comptee.
    const wantSpot = lightsOn && this.spotEnabled ? 65 : 0;
    this._spot.intensity += (wantSpot - this._spot.intensity) * Math.min(1, dt * 5);
    this._spot.visible = !!this.spotEnabled;

    // Porte coulissante du VTP : déboîtement latéral rapide, puis glissement
    // vers l'arrière avec un amorti doux (et l'inverse à la fermeture)
    if (this.doorFx) {
      const want = this.doorOpen ? 1 : 0;
      if (this._doorT !== want) {
        this._doorT = Math.min(1, Math.max(0, this._doorT + Math.sign(want - this._doorT) * dt * 1.4));
        const t = this._doorT;
        if (this.doorFx.type === 'rear') {
          // Battants arrière : ouverture douce en cloche, un peu déphasée entre
          // les deux vantaux (le gauche prend l'avance), jusqu'à ~112°. Ils
          // s'écartent vers l'ARRIÈRE (le vantail à +x tourne en -y, l'autre +y)
          const e = t * t * (3 - 2 * t);
          const e2 = Math.max(0, Math.min(1, (t - 0.12) / 0.88));
          const eR = e2 * e2 * (3 - 2 * e2);
          this.doorFx.left.rotation.y = -e * this.doorFx.maxAngle;
          this.doorFx.right.rotation.y = eR * this.doorFx.maxAngle;
        } else {
          const pop = Math.min(1, t * 3.5);
          const s = Math.max(0, (t - 0.28) / 0.72);
          const slide = s * s * (3 - 2 * s);
          // Le déboîtement suit le côté de la porte (gauche → -x)
          this.doorFx.group.position.x = this.doorFx.baseX
            + Math.sign(this.doorFx.baseX) * pop * (this.doorFx.pop || 0.1);
          this.doorFx.group.position.z = this.doorFx.baseZ - slide * 1.15;
        }
      }
    }

    // Chalumeau de contre-feu : flamme qui lèche, vacille et tournoie
    // légèrement, avec une lueur orange au sol
    if (this.torchFx) {
      const fx = this.torchFx;
      fx.group.visible = this.torchOn;
      if (this.torchOn) {
        const t = this._time;
        fx.light.intensity = 5 + Math.sin(t * 31) * 1.6 + Math.sin(t * 57) * 1.2;
        const w = 1 + 0.18 * Math.sin(t * 26) + 0.1 * Math.sin(t * 47);
        fx.outer.scale.set(w, 1 + 0.3 * Math.sin(t * 33 + 1), w);
        fx.inner.scale.setScalar(1 + 0.22 * Math.sin(t * 41 + 2));
        fx.group.rotation.y = t * 2.3;
      } else {
        fx.light.intensity = 0;
      }
    }

    this.stepSwap(dt);
  }

  // --- Transformation de véhicule (roue Tab) : squash → swap → rebond ---
  // La caisse s'aplatit au sol en s'élargissant (cartoon), le mesh est
  // remplacé au fond de l'écrasement (masqué par le pouf de poussière),
  // puis le nouveau modèle repousse avec un léger dépassement élastique.
  // MÉTHODE À PART, appelable hors du cycle de mise à jour : un camion qui
  // DISPARAÎT est aussitôt sorti du convoi et n'est donc plus mis à jour -
  // son animation se figerait au premier tour.
  stepSwap(dt) {
    if (!this._swap) return;
    const sw = this._swap;
    sw.t += dt;
    const OUT = 0.16, IN = 0.34;
    if (sw.phase === 'out') {
      const k = Math.min(1, sw.t / OUT);
      const e = k * k; // ease-in : ça tombe de plus en plus vite
      this.mesh.scale.set(1 + 0.35 * e, Math.max(0.02, 1 - e), 1 + 0.35 * e);
      if (k >= 1) {
        if (this.onTransform) this.onTransform();
        if (sw.vanish) {
          // Disparition : on s'arrête au fond de l'écrasement, le pouf de
          // poussière couvre l'effacement du mesh.
          this.mesh.visible = false;
          this.mesh.scale.set(1, 1, 1);
          this._swap = null;
          if (sw.done) sw.done();
          return;
        }
        const squashed = this.mesh.scale.clone();
        this.setModel(sw.target);     // peut être un no-op si cible = modèle courant
        this.mesh.scale.copy(squashed);
        this.mesh.position.copy(this.pos);
        sw.phase = 'in';
        sw.t = 0;
      }
    } else {
      const k = Math.min(1, sw.t / IN);
      // easeOutBack : dépasse un peu la taille finale puis se pose
      const c1 = 1.70158, c3 = c1 + 1;
      const e = 1 + c3 * Math.pow(k - 1, 3) + c1 * Math.pow(k - 1, 2);
      this.mesh.scale.set(1 + 0.35 * (1 - e), Math.max(0.02, e), 1 + 0.35 * (1 - e));
      if (k >= 1) {
        this.mesh.scale.set(1, 1, 1);
        this._swap = null;
      }
    }
  }
}
