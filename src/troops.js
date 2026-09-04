// Troupes au sol du VTP : une équipe de 4 sapeurs goofy qui débarque par la
// porte coulissante (clic droit). Leur métier : creuser une TRANCHÉE
// COUPE-FEU perpendiculaire à la direction du feu (fire.dig : cellules mises
// à nu que le feu ne peut pas franchir), puis SÉCURISER LES BRAISES du brûlé
// (fire.snuffAt : coupe la combustion lente). Second clic droit : rappel,
// tout le monde rembarque. La porte du VTP suit l'état de l'équipe.
import * as THREE from 'three';
import { heightAt } from './terrain.js';
import { CELL as FIRE_CELL } from './fire.js';

const COUNT = 4;          // effectif de l'équipe
const WALK = 3.3;         // vitesse de marche (m/s) - petites jambes pressées
const RUN = 4.3;          // retour au camion (on ne traîne pas)
const TRENCH_N = 13;      // points de tranchée (13 × 5 m ≈ 60 m de ligne)
const DIG_T = 1.7;        // durée d'une pelletée complète (s)
const SNUFF_T = 1.2;      // noyage d'une braise (s)
const EMBER_R = 80;       // rayon de recherche des braises (m)
const DANGER = 2.4;       // flammes à moins de X m : on lâche tout et on recule
const SPACING = 0.9;      // distance minimale entre sapeurs (anti-empilement)

// Matériaux partagés par toute l'équipe
const M = (color, o = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.7, ...o });
const NAVY = M('#39496b');            // veste d'intervention (assez claire pour lire les volumes)
const NAVY_D = M('#252f45');          // jambes, sangles
const YELLOW = M('#f4c40e');          // bande rétro + bonbonne
const RED = M('#d81f27');             // casque
const BLACK = M('#16171a');           // bottes, gants, masque
const WOOD = M('#8a6b4a');            // manche de la pelle
const STEEL = M('#7d828a', { metalness: 0.4, roughness: 0.5 });
const VISOR = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.18 });
const DIRT = M('#7f5f3e', { roughness: 0.95 }); // tas de terre fraîche
// --- Tenue TACTIQUE (agents d'unité spéciale, van banalisé) -----------------
// Même silhouette que le sapeur — on ne change que l'habillage. Tout en gris
// sombres échelonnés : sans ces trois valeurs distinctes le personnage serait
// une masse noire illisible, alors que le sapeur devait sa lisibilité au
// contraste veste claire / bande jaune.
const TAC_VEST = M('#39414c');         // veste d'intervention
const TAC_DARK = M('#1c1f25');         // jambes, sangles, manchettes
const TAC_RIG = M('#525c6a');          // gilet porte-plaques, ceinturon
const TAC_HELM = M('#262c34');         // casque balistique
// Visière balistique : le même verre sombre que le masque des sapeurs, mais en
// DOUBLE FACE — c'est une coque fine, on en voit l'intérieur quand l'agent se
// détourne, et sans ça elle disparaîtrait de trois quarts arrière.
// OPAQUE, comme tout le vitrage du jeu (pare-brise des véhicules, masque des
// sapeurs) : c'est le parti pris de style, et surtout un translucide posé sur un
// personnage se serait trié au petit bonheur contre la fumée et les flammes.
const TAC_VISOR = M('#22303a', {
  roughness: 0.12, metalness: 0.45, emissive: '#2d4250', emissiveIntensity: 0.24,
  side: THREE.DoubleSide,
});
const GUN = M('#20242a', { roughness: 0.55 });      // fût, boîtier
const GUN_D = M('#14171b', { roughness: 0.7 });     // crosse, poignée, chargeur
// Éclair de bouche : additif, il ne s'assombrit donc jamais et n'a pas besoin
// d'être éclairé — un tir se voit de nuit comme de jour.
const FLASH = new THREE.MeshBasicMaterial({
  color: '#ffd27a', transparent: true, opacity: 0.95,
  blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
});

const MOUND_MAX = 600; // tas de terre en ring buffer (les plus vieux sont recyclés)

// Un sapeur GOOFY : poire sans cou (~1,55 m), perchée sur de VRAIES jambes
// courtes mais visibles, gros casque rouge proportionné, masque à visière
// bulle + bonbonne jaune dans le dos (pas réglementaire en feux de forêt,
// mais on assume le style jouet), PELLE dans la main droite.
// tactical : agents d'unité spéciale du van banalisé. Ils reprennent la
// poire, les jambes et les bras du sapeur — c'est la même équipe, elle fait le
// même travail — mais perdent le casque rouge, la bande jaune et tout l'ARI
// (masque à bulle, tuyau, bonbonne), qui sont de l'équipement feu. À la place :
// casque balistique, lunettes, gilet porte-plaques.
export function buildTrooper(kind = 'shovel', tactical = false) {
  const VEST = tactical ? TAC_VEST : NAVY;
  const VEST_D = tactical ? TAC_DARK : NAVY_D;
  const TRIM = tactical ? TAC_RIG : YELLOW;      // ceinture, manchettes
  const HELM = tactical ? TAC_HELM : RED;
  const g = new THREE.Group();
  const part = (geo, mat, x, y, z, parent = g, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = shadow;
    parent.add(m);
    return m;
  };
  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);

  // Corps POIRE : sphère low-poly ronde, remontée sur les jambes
  const bodyGeo = new THREE.SphereGeometry(0.36, 12, 9);
  bodyGeo.scale(1, 1.25, 0.95);
  part(bodyGeo, VEST, 0, 0.86, 0);
  // Ceinture jaune : anneau qui ENVELOPPE complètement la poire
  part(new THREE.CylinderGeometry(0.372, 0.384, 0.1, 14), TRIM, 0, 0.8, 0, g, false);
  // Casque rouge bombé posé direct sur la poire (pas de cou) + bord
  const helmGeo = new THREE.SphereGeometry(0.28, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.62);
  helmGeo.scale(1, 0.85, 1);
  part(helmGeo, HELM, 0, 1.3, 0);
  // Bord : large casque F1 pour le sapeur, simple liseré collé pour le casque
  // balistique — c'est ce bord qui donne au premier sa silhouette de pompier.
  part(new THREE.CylinderGeometry(tactical ? 0.288 : 0.295, tactical ? 0.292 : 0.31, tactical ? 0.03 : 0.05, 14),
       HELM, 0, tactical ? 1.235 : 1.22, 0, g, false);
  if (tactical) {
    // LUNETTES de protection sanglées sur le casque + cagoule : bande fine,
    // pas la bulle d'un masque ARI. Le bandeau fait le tour de la tête, c'est
    // lui qui donne la lecture « tenue tactique » de trois quarts.
    part(box(0.3, 0.075, 0.1), TAC_DARK, 0, 1.28, 0.17, g, false);       // sangle de casque
    part(box(0.26, 0.12, 0.09), TAC_DARK, 0, 1.09, 0.185, g, false);     // cagoule
    // VISIÈRE BALISTIQUE : coque bombée rabattue devant tout le visage, du
    // bord du casque au menton. On l'obtient avec une calotte de sphère
    // écrasée — une simple plaque plate ne se lirait que de face, alors que la
    // courbure accroche la lumière sous tous les angles.
    {
      const vis = new THREE.SphereGeometry(0.25, 12, 8, 0, Math.PI * 2, Math.PI * 0.32, Math.PI * 0.34);
      vis.scale(1.06, 1.5, 0.72);
      const m = new THREE.Mesh(vis, TAC_VISOR);
      m.position.set(0, 1.26, 0.05);
      g.add(m);
      part(box(0.3, 0.035, 0.06), TAC_DARK, 0, 1.35, 0.15, g, false);    // charnière haute
    }
    // GILET PORTE-PLAQUES : plastron plat + deux poches, posé sur la poire
    part(box(0.42, 0.34, 0.1), TAC_RIG, 0, 1.0, 0.27, g, false);
    for (const s2 of [-1, 1]) part(box(0.13, 0.11, 0.06), TAC_DARK, s2 * 0.11, 0.92, 0.33, g, false);
    part(box(0.09, 0.14, 0.05), TAC_DARK, 0.19, 1.1, 0.31, g, false);    // radio d'épaule
  } else {
    // Masque : coque noire encastrée dans la face + GRANDE visière lisible
    part(box(0.32, 0.22, 0.1), BLACK, 0, 1.16, 0.18, g, false);
    part(box(0.26, 0.16, 0.05), VISOR, 0, 1.18, 0.235, g, false);
    const valve = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.09, 8), STEEL);
    valve.rotation.x = Math.PI / 2;
    valve.position.set(0, 1.04, 0.24);
    g.add(valve);
  }
  // Tuyau du masque vers la bonbonne : il contourne le flanc droit
  if (!tactical) {
    const path = new THREE.CatmullRomCurve3([
      new THREE.Vector3(0.1, 1.03, 0.25),
      new THREE.Vector3(0.35, 0.95, 0.02),
      new THREE.Vector3(0.16, 0.9, -0.34),
    ]);
    const hose = new THREE.Mesh(new THREE.TubeGeometry(path, 10, 0.026, 6, false), BLACK);
    g.add(hose);
  }
  // Bonbonne JAUNE dans le dos (légèrement inclinée) + robinet + sangle. En
  // tenue tactique elle laisse place à un sac de dos plat.
  if (tactical) {
    part(box(0.34, 0.36, 0.14), TAC_DARK, 0, 0.96, -0.33, g, false);
    part(box(0.26, 0.1, 0.06), TAC_RIG, 0, 1.08, -0.4, g, false);
  } else {
    const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.11, 0.42, 10), YELLOW);
    tank.position.set(0, 0.94, -0.37);
    tank.rotation.x = 0.12;
    tank.castShadow = true;
    g.add(tank);
    const cap = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 0.08, 8), STEEL);
    cap.position.set(0, 1.18, -0.4);
    cap.rotation.x = 0.12;
    g.add(cap);
    part(box(0.4, 0.07, 0.12), VEST_D, 0, 1.02, -0.29, g, false); // sangle
  }
  // Jambes courtes mais VISIBLES : pivot ENFOUI dans la poire (le haut de la
  // jambe reste caché dedans au balancement, plus de coins détachés)
  const legs = [];
  for (const s of [-1, 1]) {
    const hip = new THREE.Group();
    hip.position.set(s * 0.12, 0.56, 0);
    const geo = box(0.16, 0.52, 0.18);
    geo.translate(0, -0.24, 0);
    const leg = new THREE.Mesh(geo, VEST_D);
    leg.castShadow = true;
    hip.add(leg);
    const boot = new THREE.Mesh(box(0.18, 0.1, 0.26), BLACK);
    boot.position.set(0, -0.51, 0.03);
    hip.add(boot);
    g.add(hip);
    legs.push(hip);
  }
  // Mini-bras : pivot haut sur les flancs de la poire, manchette jaune au
  // poignet pour détacher le bras de la veste
  const arms = [];
  for (const s of [-1, 1]) {
    const shoulder = new THREE.Group();
    shoulder.position.set(s * 0.34, 1.08, 0);
    const geo = box(0.13, 0.42, 0.15);
    geo.translate(s * 0.03, -0.19, 0);
    const arm = new THREE.Mesh(geo, VEST);
    arm.castShadow = true;
    shoulder.add(arm);
    const cuff = new THREE.Mesh(box(0.145, 0.05, 0.165), TRIM);
    cuff.position.set(s * 0.03, -0.37, 0);
    shoulder.add(cuff);
    const glove = new THREE.Mesh(box(0.15, 0.13, 0.17), BLACK);
    glove.position.set(s * 0.03, -0.45, 0);
    shoulder.add(glove);
    g.add(shoulder);
    arms.push(shoulder);
  }
  // LANCE À MAIN : robinet à levier + jet réglable, tenue à deux mains. Le
  // repère `nozzle` marque le bout de la buse, d'où part l'eau (+Y = axe du
  // jet, comme le manche de la pelle qu'elle remplace).
  let nozzle = null;
  if (kind === 'lance') {
    const lance = new THREE.Group();
    lance.position.set(0.02, -0.34, 0.12);
    lance.rotation.x = -1.15;           // pointée vers l'avant, pas vers le sol
    arms[1].add(lance);
    const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.028, 0.028, 0.44, 8), STEEL);
    tube.position.y = -0.22;
    tube.castShadow = true;
    lance.add(tube);
    const head = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.026, 0.22, 8), RED);
    head.position.y = -0.55;
    head.castShadow = true;
    lance.add(head);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.038, 0.011, 6, 10), STEEL);
    ring.position.y = -0.64;
    ring.rotation.x = Math.PI / 2;
    lance.add(ring);
    const lever = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.16, 0.03), RED);
    lever.position.set(0.045, -0.12, 0);
    lever.rotation.z = -0.3;
    lance.add(lever);
    // Raccord d'où sort le tuyau, derrière le poing
    const coupling = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.07, 8), STEEL);
    coupling.position.y = 0.05;
    lance.add(coupling);
    nozzle = new THREE.Object3D();
    nozzle.position.y = -0.7;
    lance.add(nozzle);
    // Raccord d'attache du tuyau, en repère monde via getWorldPosition
    const hoseEnd = new THREE.Object3D();
    hoseEnd.position.y = 0.09;
    lance.add(hoseEnd);
    g.visible = false;
    return { g, legs, arms, nozzle, hoseEnd };
  }
  // FUSIL D'ASSAUT (agents d'unité spéciale). Il est accroché au CORPS et non
  // au bras : c'est lui qui mène la pose, les bras viennent se placer dessus.
  // Piloté par une seule valeur, `aimT` (voir TroopSquad.update) — 0 = arme
  // basse le long du corps, 1 = épaulée. Canon selon +Z, comme le regard.
  if (tactical) {
    const rifle = new THREE.Group();
    g.add(rifle);
    const pr = (geo, mat, x, y, z, rot) => {
      const m = new THREE.Mesh(geo, mat);
      m.position.set(x, y, z);
      if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
      m.castShadow = true;
      rifle.add(m);
      return m;
    };
    const cyl = (r, h, seg = 7) => { const c = new THREE.CylinderGeometry(r, r, h, seg); c.rotateX(Math.PI / 2); return c; };
    pr(box(0.075, 0.11, 0.34), GUN, 0, 0, 0.02);              // boîtier de culasse
    pr(box(0.06, 0.07, 0.26), GUN, 0, 0.005, 0.29);           // garde-main
    pr(cyl(0.017, 0.3), GUN_D, 0, 0.02, 0.5);                 // canon
    pr(cyl(0.028, 0.06), GUN, 0, 0.02, 0.66);                 // cache-flamme
    pr(box(0.05, 0.16, 0.07), GUN_D, 0, -0.11, -0.02, [0.22, 0, 0]);  // poignée pistolet
    pr(box(0.055, 0.09, 0.2), GUN_D, 0, -0.005, -0.22);       // crosse
    pr(box(0.05, 0.17, 0.09), GUN_D, 0, -0.1, 0.13, [-0.3, 0, 0]);    // chargeur incurvé
    pr(box(0.045, 0.055, 0.12), GUN, 0, 0.085, 0.06);         // lunette
    // Bout de canon : repère d'où part l'éclair (et où viseraient des impacts)
    const muzzle = new THREE.Object3D();
    muzzle.position.set(0, 0.02, 0.71);
    rifle.add(muzzle);
    // ÉCLAIR DE BOUCHE : une étoile courte et trapue, pas une lance. La
    // première version était un long cône qui sortait du canon comme un dard —
    // on lisait une flèche, pas une déflagration. Deux plans croisés très
    // courts + un cœur : ça claque sur place et ça disparaît.
    const flash = new THREE.Group();
    const petale = new THREE.ConeGeometry(0.085, 0.13, 5);
    for (const rz of [0, Math.PI / 2]) {
      const m = new THREE.Mesh(petale, FLASH);
      m.rotation.set(Math.PI / 2, 0, rz);
      m.position.z = 0.05;
      flash.add(m);
    }
    const coeur = new THREE.Mesh(new THREE.SphereGeometry(0.05, 6, 4), FLASH);
    coeur.position.z = 0.02;
    flash.add(coeur);
    flash.visible = false;
    muzzle.add(flash);
    g.visible = false;
    return { g, legs, arms, nozzle: null, hoseEnd: null, rifle, muzzle, flash };
  }

  // PELLE de sapeur dans la main droite : manche bois épais, poignée en D
  // au-dessus du poing, douille conique et LAME DE BÊCHE pointue (profil
  // extrudé) légèrement en cuillère - un vrai outil, pas un bâton à palette
  const toolGeo = new THREE.CylinderGeometry(0.024, 0.024, 0.8, 7);
  toolGeo.translate(0, -0.4, 0); // pivot au poing
  const tool = new THREE.Mesh(toolGeo, WOOD);
  tool.position.set(0.02, -0.38, 0.05);
  tool.rotation.x = 0.5;
  arms[1].add(tool);
  {
    const stub = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.08, 6), WOOD);
    stub.position.y = 0.04;
    tool.add(stub);
    const grip = new THREE.Mesh(new THREE.TorusGeometry(0.05, 0.016, 6, 10), WOOD);
    grip.position.y = 0.12;
    tool.add(grip);
  }
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.024, 0.1, 7), STEEL);
  socket.position.y = -0.78;
  tool.add(socket);
  {
    const s = new THREE.Shape();
    s.moveTo(0, 0.02);
    s.lineTo(0.095, -0.02);
    s.quadraticCurveTo(0.1, -0.16, 0.032, -0.26);
    s.lineTo(0, -0.3);              // pointe de la bêche
    s.lineTo(-0.032, -0.26);
    s.quadraticCurveTo(-0.1, -0.16, -0.095, -0.02);
    s.closePath();
    const bladeGeo = new THREE.ExtrudeGeometry(s, {
      depth: 0.02, bevelEnabled: true, bevelThickness: 0.006, bevelSize: 0.006, bevelSegments: 1,
    });
    const blade = new THREE.Mesh(bladeGeo, STEEL);
    blade.position.set(0, -0.82, 0.015);
    blade.rotation.x = 0.22; // légère cuillère vers l'avant
    blade.castShadow = true;
    tool.add(blade);
  }

  g.visible = false;
  return { g, legs, arms, nozzle, hoseEnd: null };
}

// Position monde de la porte coulissante du VTP (flanc gauche), avec un
// décalage latéral vers l'extérieur (lat > 0 = plus loin du camion)
function doorWorld(car, lat, out) {
  const cs = Math.cos(car.heading);
  const sn = Math.sin(car.heading);
  const lx = -(1.3 + lat);
  const lz = -0.38;
  out.x = car.pos.x + cs * lx + sn * lz;
  out.z = car.pos.z - sn * lx + cs * lz;
}

export class TroopSquad {
  constructor(scene) {
    this.scene = scene;
    this.state = 'in'; // 'in' | 'out' | 'recall'
    // Les sapeurs sont la tenue par défaut de buildTrooper : le déclarer ici
    // évite une reconstruction inutile à la première prise du VTP.
    this.outfit = 'feu';
    this.troopers = [];
    this.plan = null;          // tranchée : { pts: [{x, z, done}] }
    // --- Engagement (équipe tactique seulement) ---------------------------
    // engage : zone désignée par le joueur (clic droit glissé). firing : ordre
    // de tir en cours. Les deux sont indépendants — on met en joue d'abord, on
    // ouvre le feu ensuite, c'est le déroulé qu'on veut lire à l'écran.
    this.engage = null;
    this.firing = false;
    this.onPoof = null;        // hook pouf de poussière (branché par main.js)
    this.onShot = null;        // hook coup de feu (branché par main.js)
    // Fournisseur de couverts : fn(x, z, cb) qui rappelle cb({x,z,r}) pour tout
    // obstacle solide du coin — véhicules et bâtiments. Branché par main.js.
    this.coverProvider = null;
    this._anchor = { x: 0, z: 0 }; // point de dépose (centre de la tranchée)
    this._pt = { x: 0, z: 0 };
    this._pw = new THREE.Vector3(); // position monde du canon, pour le son
    // Tas de terre 3D : la tranchée ne fait pas que teinter le sol, chaque
    // pelletée dresse de vrais monticules low-poly en berme le long de la
    // ligne (côté opposé au feu, là où la terre est jetée)
    const moundGeo = new THREE.IcosahedronGeometry(0.55, 0);
    moundGeo.scale(1, 0.42, 1);
    this.mounds = new THREE.InstancedMesh(moundGeo, DIRT, MOUND_MAX);
    this.mounds.count = 0;
    this.mounds.frustumCulled = false;
    this.mounds.castShadow = true;
    scene.add(this.mounds);
    this._moundCursor = 0;
    this._dummy = new THREE.Object3D();
    for (let i = 0; i < COUNT; i++) {
      const t = buildTrooper();
      // 'wait' | 'exit' | 'toPoint' | 'dig' | 'toEmber' | 'snuff' | 'idle'
      // | 'return' | 'board' | 'aboard'
      t.state = 'aboard';
      t.pop = null;         // squash/rebond d'apparition-disparition
      t.hop = null;         // saut du plancher du fourgon à la sortie
      t.delay = 0;
      t.tx = 0; t.tz = 0;   // point de marche courant
      t.digQueue = [];      // indices de SES points de tranchée
      t.qi = 0;
      t.digIdx = null;      // point en cours (index dans plan.pts)
      t.last = null;        // dernière cellule creusée (pont diagonal)
      t.ember = null;       // braise ciblée
      t.work = 0;           // avancement de la pelletée / du noyage
      t.phase = Math.random() * 6; // phase de marche (désynchronise l'équipe)
      t.retarget = 0;
      this._armCombat(t);
      this.scene.add(t.g);
      this.troopers.push(t);
    }
  }

  // TENUE DE L'ÉQUIPE : 'feu' (sapeurs) ou 'tactique' (agents d'unité spéciale
  // du van banalisé). On reconstruit les quatre personnages — ils sont minuscules
  // et ça n'arrive qu'au changement de véhicule — plutôt que d'échanger des
  // matériaux un par un sur des dizaines de pièces.
  //
  // Deux gardes indispensables : on ne touche à rien si l'équipe est DEHORS
  // (chaque sapeur porte alors un état d'animation, une file de creusement et
  // une braise ciblée qu'un mesh neuf perdrait), et on libère les géométries de
  // l'ancienne tenue — sinon chaque aller-retour entre véhicules en laisserait
  // un jeu complet derrière lui.
  setOutfit(outfit) {
    if (outfit === this.outfit || this.state !== 'in') return;
    this.outfit = outfit;
    for (let i = 0; i < this.troopers.length; i++) {
      const old = this.troopers[i];
      this.scene.remove(old.g);
      old.g.traverse((o) => { if (o.isMesh) o.geometry.dispose(); });
      const t = buildTrooper('shovel', outfit === 'tactique');
      t.state = 'aboard';
      t.pop = null; t.hop = null; t.delay = 0;
      t.tx = 0; t.tz = 0;
      t.digQueue = []; t.qi = 0; t.digIdx = null; t.last = null;
      t.ember = null; t.work = 0;
      t.phase = Math.random() * 6; t.retarget = 0;
      this._armCombat(t);
      this.scene.add(t.g);
      this.troopers[i] = t;
    }
  }

  // POSE DE L'ARME, interpolée par aimT. Deux positions clés seulement — arme
  // basse le long du corps, arme épaulée — et les bras suivent : c'est le
  // mouvement qui doit se lire, pas une mécanique d'articulations.
  _poseRifle(t) {
    const a = t.aimT * t.aimT * (3 - 2 * t.aimT);   // adoucissement
    const r = t.rifle;
    // Les DEUX mains restent sur l'arme dans les deux poses : au repos on la
    // tient basse en travers du corps, pas ballante au bout d'un bras. Le
    // rifle est donc ramené vers l'axe pour que le bras gauche puisse
    // l'atteindre, et l'épaule gauche vient en travers (rotation.z).
    r.position.set(0.10 - 0.04 * a, 0.72 + 0.31 * a, 0.20 + 0.08 * a);
    r.rotation.set(0.80 - 0.80 * a + t.kick, -0.12 + 0.12 * a, 0);
    t.arms[1].rotation.x = -0.55 - 0.75 * a;
    t.arms[0].rotation.x = -0.62 - 0.53 * a;
    t.arms[0].rotation.z = 0.42 - 0.07 * a;
  }

  // Champs de combat d'un agent. Chacun a SES propres compteurs : c'est ce qui
  // rend la salve irrégulière — quatre rafales indépendantes se recouvrent au
  // lieu de partir comme un seul robot.
  _armCombat(t) {
    t.aimPt = null;      // point visé sur la zone désignée
    t.aimT = 0;          // 0 = arme basse, 1 = épaulée
    t.burst = 0;         // cartouches restantes dans la rafale en cours
    t.shotT = Math.random() * 0.6;  // décompte avant le prochain coup
    t.flashT = 0;        // reste d'éclair de bouche
    t.kick = 0;          // recul, retombe tout seul
  }

  // Nombre d'agents réellement au sol (les autres ne comptent dans aucune
  // formation — ni pour la place qu'ils y prennent, ni pour le centre).
  deployedCount() {
    let n = 0;
    for (const t of this.troopers) if (this._afoot(t)) n++;
    return n;
  }

  _afoot(t) {
    return t.state !== 'aboard' && t.state !== 'board' && t.state !== 'wait' && t.state !== 'exit';
  }

  // Centre de gravité de l'équipe au sol (sert aux ordres de déplacement et de
  // mise en position). Les agents encore à bord n'y comptent pas.
  _centroid(out) {
    let n = 0; out.x = 0; out.z = 0;
    for (const t of this.troopers) {
      if (t.state === 'aboard' || t.state === 'board') continue;
      out.x += t.g.position.x; out.z += t.g.position.z; n++;
    }
    if (n) { out.x /= n; out.z /= n; }
    return n;
  }

  // ORDRE DE DÉPLACEMENT (touche + clic). L'équipe se met en COLONNE d'assaut :
  // file indienne alignée sur l'axe de marche, tête sur le point désigné. C'est
  // la formation de progression — on s'étale seulement pour tirer.
  // ctx (facultatif) : place de CETTE équipe dans une formation d'UNITÉ —
  // { cx, cz, slot0, total }. Sans lui, l'équipe forme sa propre colonne autour
  // de son propre centre ; avec lui, les trois équipes du convoi s'enfilent dans
  // UNE SEULE colonne, chacune occupant sa tranche de places. C'est toute la
  // différence entre trois patrouilles et une unité constituée.
  moveTo(x, z, ctx = null) {
    if (this.state !== 'out') return false;
    const c = this._pt;
    if (ctx) { c.x = ctx.cx; c.z = ctx.cz; } else if (!this._centroid(c)) return false;
    let ux = x - c.x, uz = z - c.z;
    const d = Math.hypot(ux, uz) || 1;
    ux /= d; uz /= d;
    let k = ctx ? ctx.slot0 : 0;
    this.troopers.forEach((t) => {
      if (!this._afoot(t)) return;
      // Tête sur le point, les suivants en file derrière, légèrement décalés
      // en quinconce : une file rigoureuse se lit comme un train de wagons.
      const back = k * 1.35;
      const side = (k % 2 ? 0.35 : -0.35);
      k++;
      t.tx = x - ux * back - uz * side;
      t.tz = z - uz * back + ux * side;
      t.digIdx = null; t.ember = null; t.work = 0;
      t.state = 'toPoint';
      t.retarget = 0.4;
    });
    return true;
  }

  // Zone désignée au clic droit glissé. Chaque agent reçoit SON point le long
  // de la ligne : l'équipe couvre le front au lieu de converger sur un point.
  //
  // Et surtout elle QUITTE la colonne : on s'étale perpendiculairement à l'axe
  // de tir, à distance régulière. Une file indienne qui ouvre le feu, ce sont
  // trois agents qui tirent dans le dos du premier.
  // OBJECTIF DÉSIGNÉ : un POINT, pas une ligne. La première version traçait un
  // segment parce qu'elle héritait du geste du VTP — qui, lui, trace vraiment
  // quelque chose : une coupure à creuser, avec un début et une fin. Désigner
  // un objectif à des tireurs n'a pas cette nature-là : on montre un endroit,
  // et c'est la formation qui s'occupe de le couvrir.
  //
  // Chaque agent vise donc le MÊME point, avec un léger décalage latéral pour
  // que quatre canons ne convergent pas sur le même pixel, et l'unité s'étale
  // perpendiculairement à l'axe de tir — une file indienne qui ouvre le feu,
  // ce sont trois agents qui tirent dans le dos du premier.
  setEngagePoint(x, z, ctx = null) {
    if (this.state !== 'out') return false;
    this.engage = { x, z };
    const c = this._pt;
    if (ctx) { c.x = ctx.cx; c.z = ctx.cz; } else if (!this._centroid(c)) return false;
    let fx = x - c.x, fz = z - c.z;
    const d = Math.hypot(fx, fz) || 1;
    if (d < 3) return false;               // trop près : rien à désigner
    fx /= d; fz /= d;
    const px = -fz, pz = fx;               // perpendiculaire à l'axe de tir
    const total = ctx ? ctx.total : this.deployedCount();
    // RECENTRAGE DU COIN. Le dispositif s'échelonne vers l'arrière, donc si on
    // le pose tel quel sur le centre de gravité, TOUT LE MONDE recule — et
    // l'équipe reculait à chaque désignation, même vers un objectif situé
    // derrière elle. On retranche donc le recul MOYEN : la formation se
    // réarrange autour de sa position, elle ne se déplace pas.
    let meanBack = 0;
    for (let i = 0; i < total; i++) meanBack += Math.floor(i / 2) * 0.72;
    meanBack /= Math.max(1, total);

    // Couverts utilisables : véhicules, maisons, gros troncs. On ne retient que
    // ce qui est DEVANT (côté objectif) et à portée du dispositif — se mettre à
    // l'abri derrière quelque chose qu'on a déjà dépassé n'a aucun sens.
    const covers = [];
    if (this.coverProvider) {
      this.coverProvider(c.x, c.z, (o) => {
        if (!o || !(o.r >= 0.45)) return;
        const dx = o.x - c.x, dz = o.z - c.z;
        const along = dx * fx + dz * fz;
        const side = dx * px + dz * pz;
        if (along < -1.5 || along > 15 || Math.abs(side) > 12) return;
        covers.push({ x: o.x, z: o.z, r: o.r, taken: false });
      });
    }

    let k = ctx ? ctx.slot0 : 0;
    this.troopers.forEach((t) => {
      t.burst = 0;
      t.shotT = Math.random() * 0.5;
      if (!this._afoot(t)) { t.aimPt = null; return; }
      // FORMATION EN COIN, serrée. La première version alignait tout le monde
      // de front à 2,2 m d'écart : douze agents, ça faisait vingt-quatre mètres
      // de ligne d'escarmouche — une tactique d'infanterie du siècle dernier,
      // pas une équipe d'intervention. Un groupe d'assaut reste GROUPÉ : il
      // engage en coin, chacun échelonné derrière et sur le côté du précédent,
      // à portée de voix, et le champ de tir du suivant reste dégagé.
      const rank = Math.floor(k / 2);          // 0 = pointe, puis par paires
      const side = (k % 2) ? 1 : -1;
      k++;
      const lat = side * (0.55 + rank * 0.85);
      const back = rank * 0.72 - meanBack;     // recentré : pas de recul net
      let tx = c.x + px * lat - fx * back;
      let tz = c.z + pz * lat - fz * back;
      // COUVERT. Si un obstacle solide traîne près de la place prévue, on s'y
      // colle — du bon côté, celui opposé à l'objectif. Un couvert pris est
      // retiré du lot : deux agents derrière le même capot, ça ne couvre qu'un.
      let best = null, bestD = 7 * 7;
      for (const cv of covers) {
        if (cv.taken) continue;
        const d2 = (cv.x - tx) ** 2 + (cv.z - tz) ** 2;
        if (d2 < bestD) { bestD = d2; best = cv; }
      }
      if (best) {
        best.taken = true;
        tx = best.x - fx * (best.r + 0.75);
        tz = best.z - fz * (best.r + 0.75);
      }
      t.tx = tx;
      t.tz = tz;
      // Tous sur le même objectif, à peine éventé pour que les canons ne se
      // superposent pas exactement.
      t.aimPt = { x: x + px * side * (0.4 + rank * 0.25), z: z + pz * side * (0.4 + rank * 0.25) };
      t.state = 'toPoint';
      t.retarget = 0.4;
    });
    return true;
  }

  // Ordre de tir. Sans zone désignée il ne se passe rien : on ne tire pas dans
  // le vide, il faut d'abord avoir mis en joue.
  toggleFire() {
    if (!this.engage || this.state !== 'out') return null;
    this.firing = !this.firing;
    if (!this.firing) for (const t of this.troopers) t.burst = 0;
    return this.firing;
  }

  // Fin d'engagement : arme au repos, tir coupé.
  standDown() {
    this.engage = null;
    this.firing = false;
    for (const t of this.troopers) { t.aimPt = null; t.burst = 0; }
  }

  get deployed() {
    return this.state !== 'in';
  }

  // La porte du VTP doit-elle être ouverte ? (équipe dehors ou en transit)
  doorOpen() {
    return this.state !== 'in';
  }

  // Clic droit : débarque, ou rappelle si l'équipe est dehors
  // Rappel / débarquement. Le rappel met fin à tout engagement : on ne remonte
  // pas dans le van l'arme en joue.
  toggle(car) {
    if (this.state === 'in') this.deploy(car);
    else { this.standDown(); this.recall(car); }
    return this.state;
  }

  deploy(car) {
    this.state = 'out';
    this.plan = null; // la tranchée est planifiée au premier update (il faut le feu)
    doorWorld(car, 2.8, this._pt);
    this._anchor.x = this._pt.x;
    this._anchor.z = this._pt.z;
    this.troopers.forEach((t, i) => {
      t.state = 'wait';
      t.delay = 0.5 + i * 0.55; // sortie échelonnée (le temps que la porte s'ouvre)
      t.pop = null;
      t.hop = null;
      t.digIdx = null;
      t.last = null;
      t.ember = null;
      t.work = 0;
      // Point de dispersion : en éventail autour du point de dépose
      const a = car.heading + (i - (COUNT - 1) / 2) * 0.55;
      t.tx = this._pt.x + Math.sin(a) * (1.2 + i * 0.6);
      t.tz = this._pt.z + Math.cos(a) * (1.2 + i * 0.6);
    });
  }

  recall(car) {
    this.state = 'recall';
    doorWorld(car, 0.4, this._pt);
    for (const t of this.troopers) {
      if (t.state === 'aboard' || t.state === 'board') continue;
      if (t.state === 'wait') { t.state = 'aboard'; continue; } // pas encore sorti
      t.digIdx = null;
      t.ember = null;
      // Le VTP est reparti trop loin : pas de marathon, le sapeur rembarque
      // sur place (squash + pouf), comme s'il était « récupéré » directement
      const far = Math.hypot(t.g.position.x - this._pt.x, t.g.position.z - this._pt.z) > 40;
      if (far) {
        t.state = 'board';
        t.pop = { mode: 'out', t: 0 };
        if (this.onPoof) this.onPoof(t.g.position.x, t.g.position.z);
      } else {
        t.state = 'return';
      }
    }
  }

  // Rappel immédiat sans animation (changement de véhicule pendant le déploiement)
  instantBoard() {
    this.state = 'in';
    for (const t of this.troopers) {
      t.state = 'aboard';
      t.pop = null;
      t.hop = null;
      t.digIdx = null;
      t.ember = null;
      t.g.scale.set(1, 1, 1);
      t.g.visible = false;
    }
  }

  // Tranchée : ligne de TRENCH_N points perpendiculaire à la direction du
  // feu, centrée sur le point de dépose. Segments contigus par sapeur
  // (extrémités partagées → les ponts diagonaux de fire.dig fonctionnent),
  // creusés du CENTRE vers l'extérieur.
  _buildPlan(fire) {
    const pts = [];
    if (fire.active.size > 0) {
      const ax = this._anchor.x;
      const az = this._anchor.z;
      const fx = fire.info.cx - ax;
      const fz = fire.info.cz - az;
      const fl = Math.hypot(fx, fz) || 1;
      const px = -fz / fl;
      const pz = fx / fl;
      for (let k = 0; k < TRENCH_N; k++) {
        const off = (k - (TRENCH_N - 1) / 2) * FIRE_CELL;
        pts.push({ x: ax + px * off, z: az + pz * off, done: false });
      }
      // Axe de la ligne + côté de la berme (la terre est jetée À L'OPPOSÉ du feu)
      this.plan = { pts, lx: px, lz: pz, bx: -fx / fl, bz: -fz / fl };
      this.troopers.forEach((t, i) => {
        t.digQueue = [[6, 5, 4, 3], [3, 2, 1, 0], [6, 7, 8, 9], [9, 10, 11, 12]][i];
        t.qi = 0;
      });
      return;
    }
    this.plan = { pts, lx: 1, lz: 0, bx: 0, bz: 1 };
    this.troopers.forEach((t) => {
      t.digQueue = [];
      t.qi = 0;
    });
  }

  // Tranchée TRACÉE PAR LE JOUEUR (outil coupe-feu de la vue tactique) : une
  // ligne droite a→b, longueur bornée, dont les points sont espacés d'une
  // cellule de feu. Remplace la tranchée auto-calculée ; l'équipe (déjà au
  // sol) se réassigne aussitôt. La berme se dresse du côté opposé au feu.
  setPlanLine(ax, az, bx, bz, fire) {
    if (this.state !== 'out') return false;
    let dx = bx - ax, dz = bz - az;
    let len = Math.hypot(dx, dz);
    if (len < FIRE_CELL) return false;
    const MAXLEN = 80; // ligne limitée, comme le largage Canadair
    if (len > MAXLEN) { const s = MAXLEN / len; dx *= s; dz *= s; len = MAXLEN; }
    const ux = dx / len, uz = dz / len;
    const n = Math.max(2, Math.round(len / FIRE_CELL) + 1);
    const pts = [];
    for (let k = 0; k < n; k++) {
      const t = k / (n - 1);
      pts.push({ x: ax + dx * t, z: az + dz * t, done: false });
    }
    // Berme : normale à la ligne, retournée si elle pointe vers le feu
    let nx = -uz, nz = ux;
    const mx = ax + dx / 2, mz = az + dz / 2;
    if (fire && fire.active.size > 0) {
      if (nx * (fire.info.cx - mx) + nz * (fire.info.cz - mz) > 0) { nx = -nx; nz = -nz; }
    }
    this.plan = { pts, lx: ux, lz: uz, bx: nx, bz: nz };
    this._anchor.x = mx;
    this._anchor.z = mz;
    // Répartition : 4 tronçons contigus qui se CHEVAUCHENT d'un point (les
    // ponts diagonaux de fire.dig referment les jonctions entre sapeurs)
    this.troopers.forEach((t, i) => {
      const lo = Math.floor((i * (n - 1)) / 4);
      const hi = Math.floor(((i + 1) * (n - 1)) / 4);
      const q = [];
      for (let k = lo; k <= hi; k++) q.push(k);
      t.digQueue = q;
      t.qi = 0;
      // Réassignation immédiate (sauf ceux encore dans le fourgon / en transit)
      if (t.state !== 'aboard' && t.state !== 'board' && t.state !== 'wait' && t.state !== 'exit') {
        t.digIdx = null;
        t.ember = null;
        t.work = 0;
        t.state = 'idle';
        t.retarget = 0;
      }
    });
    return true;
  }

  // Dresse un monticule de terre ALLONGÉ dans l'axe de la ligne (yaw) - les
  // tas se chevauchent pour former un cordon continu, pas des crottes éparses
  _addMound(x, z, yaw) {
    const i = this._moundCursor++ % MOUND_MAX;
    this._dummy.position.set(x, heightAt(x, z) - 0.1, z);
    this._dummy.rotation.set(0, yaw + (Math.random() - 0.5) * 0.25, 0);
    const s = 0.75 + Math.random() * 0.35;
    this._dummy.scale.set(s * 0.8, s * 0.5, s * 2.1); // étiré le long de la ligne (+z local)
    this._dummy.updateMatrix();
    this.mounds.setMatrixAt(i, this._dummy.matrix);
    this.mounds.count = Math.max(this.mounds.count, i + 1);
    this.mounds.instanceMatrix.needsUpdate = true;
  }

  // Point creusable : pas de flammes dessus ni juste à côté
  _pointFree(fire, p) {
    const rr = (FIRE_CELL * 1.15) ** 2;
    for (const c of fire.active) {
      const dx = c.x - p.x;
      const dz = c.z - p.z;
      if (dx * dx + dz * dz < rr) return false;
    }
    return true;
  }

  // Cellule en feu la plus proche (pour le repli d'urgence)
  _nearestDanger(fire, x, z) {
    let best = Infinity;
    let bc = null;
    for (const c of fire.active) {
      const d2 = (c.x - x) * (c.x - x) + (c.z - z) * (c.z - z);
      if (d2 < best) { best = d2; bc = c; }
    }
    return { c: bc, d2: best };
  }

  // Braise la plus proche qui vaut le coup (combustion lente > 3 s restantes)
  _nearestEmber(fire, x, z, claimed) {
    let best = EMBER_R * EMBER_R;
    let bc = null;
    for (const c of fire.smolder) {
      if (c.smolder <= 3 || claimed.has(c)) continue;
      const d2 = (c.x - x) * (c.x - x) + (c.z - z) * (c.z - z);
      if (d2 < best) { best = d2; bc = c; }
    }
    return bc;
  }

  // Choix de la prochaine tâche : 1) son segment de tranchée, 2) aider sur le
  // reste de la ligne, 3) noyer les braises, 4) repos près de la dépose
  _pickTask(fire, t, px, pz, claimed) {
    if (this.plan && t.digQueue.length) {
      for (let n = 0; n < t.digQueue.length; n++) {
        const idx = t.digQueue[(t.qi + n) % t.digQueue.length];
        const p = this.plan.pts[idx];
        if (p.done || !this._pointFree(fire, p)) continue; // bloqué : retenté plus tard
        t.qi = (t.qi + n) % t.digQueue.length;
        t.digIdx = idx;
        t.tx = p.x;
        t.tz = p.z;
        t.state = 'toPoint';
        return;
      }
      for (let idx = 0; idx < this.plan.pts.length; idx++) {
        const p = this.plan.pts[idx];
        if (p.done || !this._pointFree(fire, p)) continue;
        t.digIdx = idx;
        t.tx = p.x;
        t.tz = p.z;
        t.state = 'toPoint';
        return;
      }
    }
    const e = this._nearestEmber(fire, px, pz, claimed);
    if (e) {
      t.ember = e;
      claimed.add(e);
      t.tx = e.x;
      t.tz = e.z;
      t.state = 'toEmber';
      return;
    }
    // Rien à faire : on se regroupe près du point de dépose
    if (Math.hypot(this._anchor.x - px, this._anchor.z - pz) > 5) {
      t.tx = this._anchor.x + (Math.random() - 0.5) * 3;
      t.tz = this._anchor.z + (Math.random() - 0.5) * 3;
    }
    t.state = 'idle';
  }

  update(dt, fire, car) {
    if (this.state === 'in') return;
    // Plan de tranchée : posé au premier update, ou dès qu'un feu apparaît.
    // L'équipe TACTIQUE n'en a pas — elle n'a pas de pelle. Sa mission tient
    // dans la zone que le joueur lui désigne, elle tient sa position en
    // attendant. Sans cette garde, les agents partiraient creuser au fusil.
    if (this.state === 'out' && this.outfit !== 'tactique'
        && (!this.plan || (!this.plan.pts.length && fire.active.size > 0))) {
      this._buildPlan(fire);
    }
    let aboardCount = 0;

    // Braises déjà prises en charge (répartition des cibles)
    const claimed = new Set();
    for (const t of this.troopers) {
      if (t.ember && t.ember.smolder > 0) claimed.add(t.ember);
    }

    for (const t of this.troopers) {
      if (t.state === 'aboard') { aboardCount++; continue; }

      // --- Sortie échelonnée : le sapeur apparaît DANS l'ouverture (devant
      // le fond sombre, à hauteur du plancher) et saute au sol - il sort du
      // noir, il ne pousse pas depuis le sol ---
      if (t.state === 'wait') {
        t.delay -= dt;
        if (t.delay <= 0) {
          doorWorld(car, 0.35, this._pt);
          t.g.position.set(this._pt.x, heightAt(this._pt.x, this._pt.z), this._pt.z);
          t.g.rotation.y = Math.atan2(t.tx - this._pt.x, t.tz - this._pt.z);
          t.g.scale.setScalar(0.05);        // il émerge du noir de la porte…
          t.pop = { mode: 'in', t: 0 };     // …en grossissant avec un rebond
          t.hop = { t: 0 };                 // …tout en sautant du plancher
          t.g.visible = true;
          t.state = 'exit';
        }
        continue;
      }

      // --- Pop d'apparition (zoom élastique depuis la porte) et squash de
      // disparition (embarquement) ---
      if (t.pop) {
        t.pop.t += dt;
        if (t.pop.mode === 'in') {
          const k = Math.min(1, t.pop.t / 0.3);
          const c1 = 1.70158, c3 = c1 + 1;
          const e = 1 + c3 * Math.pow(k - 1, 3) + c1 * Math.pow(k - 1, 2);
          t.g.scale.setScalar(Math.max(0.05, e));
          if (k >= 1) {
            t.g.scale.set(1, 1, 1);
            t.pop = null;
          }
        } else {
          const k = Math.min(1, t.pop.t / 0.16);
          const e = k * k;
          t.g.scale.set(1 + 0.35 * e, Math.max(0.02, 1 - e), 1 + 0.35 * e);
          if (k >= 1) {
            t.pop = null;
            t.g.visible = false;
            t.g.scale.set(1, 1, 1);
            t.state = 'aboard';
          }
        }
      }
      if (t.state === 'board') continue;

      const px = t.g.position.x;
      const pz = t.g.position.z;

      // --- ENGAGEMENT (équipe tactique) : tout le reste s'arrête ------------
      // Un agent en joue ne creuse pas et ne court pas après une braise. On
      // traite le cas AVANT les décisions de tâche et on sort de la boucle :
      // le déplacement, l'animation de marche et la pelle ne le concernent plus.
      // 'toPoint' est volontairement ABSENT : un agent en route vers sa
      // position de tir marche d'abord, il ne se met en joue qu'arrivé.
      const posted = t.state === 'idle' || t.state === 'dig'
        || t.state === 'toEmber' || t.state === 'snuff' || t.state === 'engage';
      if (t.rifle && this.engage && t.aimPt && posted) {
        t.digIdx = null; t.ember = null; t.work = 0;
        t.state = 'engage';
        t.g.rotation.y = Math.atan2(t.aimPt.x - px, t.aimPt.z - pz);
        t.g.rotation.z = 0;
        t.aimT = Math.min(1, t.aimT + dt * 2.8);
        // TIR : chaque agent enchaîne rafale / pause avec ses propres tirages.
        // C'est la seule façon d'obtenir une salve qui respire — un intervalle
        // fixe partagé donnerait une mitraillette de dessin animé.
        if (this.firing && t.aimT > 0.85) {
          t.shotT -= dt;
          if (t.shotT <= 0) {
            if (t.burst > 0) {
              t.burst -= 1;
              t.flashT = 0.035;
              t.kick = 0.16;
              if (this.onShot) {
                const m = t.muzzle;
                m.getWorldPosition(this._pw);
                this.onShot(this._pw.x, this._pw.y, this._pw.z);
              }
              t.shotT = 0.055 + Math.random() * 0.045;   // cadence dans la rafale
            } else {
              t.burst = 2 + Math.floor(Math.random() * 4); // rafales de 2 à 5
              t.shotT = 0.4 + Math.random() * 1.5;         // souffle entre deux
            }
          }
        } else {
          t.burst = 0;
        }
        t.flashT = Math.max(0, t.flashT - dt);
        t.kick = Math.max(0, t.kick - dt * 2.2);
        if (t.flash) {
          t.flash.visible = t.flashT > 0;
          // Taille tirée au sort à chaque coup : deux éclairs identiques
          // trahiraient la boucle.
          if (t.flashT > 0) {
            t.flash.scale.setScalar(0.75 + Math.random() * 0.6);
            t.flash.rotation.z = Math.random() * Math.PI;  // jamais deux fois le même
          }
        }
        t.legs[0].rotation.x = 0;
        t.legs[1].rotation.x = 0;
        this._poseRifle(t);
        continue;
      }
      if (t.rifle) {
        // Hors engagement : l'arme redescend et l'éclair s'éteint.
        t.aimT = Math.max(0, t.aimT - dt * 2.4);
        t.kick = 0;
        if (t.flash) t.flash.visible = false;
        this._poseRifle(t);
      }

      // --- Décisions périodiques : danger d'abord, puis choix de tâche ---
      t.retarget -= dt;
      const thinking = t.state === 'toPoint' || t.state === 'toEmber'
        || t.state === 'dig' || t.state === 'snuff' || t.state === 'idle';
      if (thinking && t.retarget <= 0) {
        t.retarget = 0.4;
        const dan = this._nearestDanger(fire, px, pz);
        if (dan.c && dan.d2 < DANGER * DANGER) {
          // Flammes trop proches : on lâche tout et on s'écarte
          const d = Math.sqrt(dan.d2) || 1;
          t.tx = px + ((px - dan.c.x) / d) * 4;
          t.tz = pz + ((pz - dan.c.z) / d) * 4;
          t.digIdx = null;
          t.ember = null;
          t.work = 0;
          t.state = 'toPoint';
        } else if (t.state === 'idle' && !t.rifle) {
          this._pickTask(fire, t, px, pz, claimed);
        }
      }

      // --- Retour : la porte suit le camion (il a pu bouger). S'il file et
      // creuse l'écart au-delà de 60 m, on abandonne la course-poursuite :
      // rembarquement sur place ---
      if (t.state === 'return') {
        doorWorld(car, 0.4, this._pt);
        t.tx = this._pt.x;
        t.tz = this._pt.z;
        if (Math.hypot(t.tx - px, t.tz - pz) > 60) {
          t.state = 'board';
          t.pop = { mode: 'out', t: 0 };
          if (this.onPoof) this.onPoof(px, pz);
          continue;
        }
      }

      // --- Pelletée en cours ---
      if (t.state === 'dig') {
        const p = t.digIdx !== null ? this.plan.pts[t.digIdx] : null;
        if (!p || p.done) { t.digIdx = null; t.state = 'idle'; t.retarget = 0; continue; }
        t.g.rotation.y = Math.atan2(p.x - px, p.z - pz);
        t.g.rotation.z = 0;
        t.work += dt;
        // Deux plongées de pelle par pelletée, le corps accompagne
        const k = (t.work % 0.85) / 0.85;
        const dip = Math.max(0, Math.sin(k * Math.PI));
        t.arms[1].rotation.x = -0.4 - 1.15 * dip;
        t.arms[0].rotation.x = -0.2 - 0.55 * dip;
        t.legs[0].rotation.x = -0.18;
        t.legs[1].rotation.x = 0.22;
        if (t.work >= DIG_T) {
          t.last = fire.dig(p.x, p.z, t.last);
          p.done = true;
          if (this.onPoof) this.onPoof(p.x, p.z); // jet de terre
          // Berme CONTINUE : monticules allongés dans l'axe de la ligne,
          // régulièrement espacés pour se chevaucher - un cordon de terre,
          // pas des tas épars - côté opposé au feu
          const yaw = Math.atan2(this.plan.lx, this.plan.lz);
          for (let m = 0; m < 4; m++) {
            const along = (m / 3 - 0.5) * FIRE_CELL + (Math.random() - 0.5) * 0.3;
            const out = 1.7 + (Math.random() - 0.5) * 0.3;
            this._addMound(
              p.x + this.plan.lx * along + this.plan.bx * out,
              p.z + this.plan.lz * along + this.plan.bz * out,
              yaw,
            );
          }
          t.digIdx = null;
          t.work = 0;
          t.state = 'idle';
          t.retarget = 0;
        }
        continue;
      }

      // --- Noyage d'une braise ---
      if (t.state === 'snuff') {
        if (!t.ember || t.ember.smolder <= 0) {
          t.ember = null;
          t.state = 'idle';
          t.retarget = 0;
          continue;
        }
        t.g.rotation.y = Math.atan2(t.ember.x - px, t.ember.z - pz);
        t.g.rotation.z = 0;
        t.work += dt;
        // Tassement à la pelle, à deux bras, cadence plus posée
        const k = (t.work % 0.6) / 0.6;
        t.arms[1].rotation.x = -0.7 - 0.5 * Math.max(0, Math.sin(k * Math.PI));
        t.arms[0].rotation.x = -0.5 - 0.3 * Math.max(0, Math.sin(k * Math.PI));
        if (t.work >= SNUFF_T) {
          fire.snuffAt(t.ember.x, t.ember.z, 2.6);
          if (this.onPoof) this.onPoof(t.ember.x, t.ember.z);
          t.ember = null;
          t.work = 0;
          t.state = 'idle';
          t.retarget = 0;
        }
        continue;
      }

      // --- Marche (exit / toPoint / toEmber / return) ---
      const dx = t.tx - px;
      const dz = t.tz - pz;
      const dist = Math.hypot(dx, dz);
      const arriveR = t.state === 'toEmber' ? 1.3 : 0.45;
      if (dist > arriveR) {
        const spd = t.state === 'return' ? RUN : WALK;
        const step = Math.min(dist, spd * dt);
        t.g.position.x += (dx / dist) * step;
        t.g.position.z += (dz / dist) * step;
        t.g.rotation.y = Math.atan2(dx, dz);
        t.phase += dt * spd * 2.4;
        const sw = Math.sin(t.phase) * 0.55;
        t.legs[0].rotation.x = sw;
        t.legs[1].rotation.x = -sw;
        t.arms[0].rotation.x = -sw * 0.5;
        t.arms[1].rotation.x = sw * 0.5;
        t.g.rotation.z = Math.sin(t.phase) * 0.09; // dandinement de poire
      } else {
        if (t.state === 'toPoint' && t.digIdx !== null) {
          t.state = 'dig';
          t.work = 0;
        } else if (t.state === 'toEmber' && t.ember) {
          t.state = 'snuff';
          t.work = 0;
        } else if (t.state === 'return') {
          t.state = 'board'; // écrasement de disparition, puis à bord
          t.pop = { mode: 'out', t: 0 };
          if (this.onPoof) this.onPoof(t.g.position.x, t.g.position.z);
        } else if (t.state === 'exit') {
          t.state = 'idle';
          t.retarget = 0;
        } else {
          // Repos : posture neutre, la pelle au sol
          t.g.rotation.z = 0;
          t.legs[0].rotation.x = 0;
          t.legs[1].rotation.x = 0;
          t.arms[0].rotation.x = 0;
          t.arms[1].rotation.x = 0.25;
          if (t.state === 'toPoint') { t.state = 'idle'; }
        }
      }
      t.g.position.y = heightAt(t.g.position.x, t.g.position.z);

      // --- Saut de sortie : du plancher du fourgon (le noir de la porte)
      // jusqu'au sol, petit arc - le pouf part à l'ATTERRISSAGE ---
      if (t.hop) {
        t.hop.t += dt;
        const k = Math.min(1, t.hop.t / 0.32);
        t.g.position.y += (1 - k) * 0.62 + Math.sin(k * Math.PI) * 0.12;
        if (k >= 1) {
          t.hop = null;
          if (this.onPoof) this.onPoof(t.g.position.x, t.g.position.z);
        }
      }
    }

    // --- Séparation : les sapeurs ne se marchent pas dessus. Ceux qui
    // travaillent (pelletée, noyage) ne sont PAS déplacés - les autres
    // s'écartent d'eux ---
    const busy = (s) => s === 'dig' || s === 'snuff';
    for (let i = 0; i < this.troopers.length; i++) {
      const a = this.troopers[i];
      if (!a.g.visible) continue;
      for (let j = i + 1; j < this.troopers.length; j++) {
        const b = this.troopers[j];
        if (!b.g.visible) continue;
        const dx = b.g.position.x - a.g.position.x;
        const dz = b.g.position.z - a.g.position.z;
        const d = Math.hypot(dx, dz);
        if (d >= SPACING || d < 1e-4) continue;
        const aBusy = busy(a.state);
        const bBusy = busy(b.state);
        if (aBusy && bBusy) continue;
        const total = SPACING - d;
        const pa = aBusy ? 0 : (bBusy ? total : total / 2);
        const pb = bBusy ? 0 : (aBusy ? total : total / 2);
        const nx = dx / d;
        const nz = dz / d;
        if (pa) {
          a.g.position.x -= nx * pa;
          a.g.position.z -= nz * pa;
          a.g.position.y = heightAt(a.g.position.x, a.g.position.z);
        }
        if (pb) {
          b.g.position.x += nx * pb;
          b.g.position.z += nz * pb;
          b.g.position.y = heightAt(b.g.position.x, b.g.position.z);
        }
      }
    }

    // Tout le monde est remonté : porte refermée par main.js
    if (this.state === 'recall' && aboardCount === COUNT) this.state = 'in';
  }
}
