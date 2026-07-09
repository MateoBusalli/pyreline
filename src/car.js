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
const MAX_SPEED = 38;         // asymptote ; pointe réelle ~80 km/h (frein aéro)
const DRAG = 0.4;
const WHEELBASE = 3.7;
const STEER_MAX = 0.52;
const STEER_FALLOFF = 0.09;
const YAW_MAX = 1.6;
const GRAVITY = 16;

const GRIP_TRAIL = 7;
const GRIP_GRASS = 4.5;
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
const SUSP_C = 11;        // amortissement (critique ≈ 19 → léger rebond)
const SUSP_TRAVEL = 0.45; // débattement max de la caisse autour du sol moyen

const WHEEL_R = 0.62;
const WHEEL_X = 1.2;
const WHEEL_Z = 1.95;
const LIFT = 0.35;

// CCF medium-poly : volumes en RoundedBox (coins chanfreinés), tubes 16 segments,
// puits de roue fermés. Repère : +Z avant, +X droite, +Y haut.
function buildTruckMesh() {
  const truck = new THREE.Group();
  const bodyG = new THREE.Group();
  bodyG.position.y = LIFT;
  truck.add(bodyG);

  const M = (color, o = {}) => new THREE.MeshStandardMaterial({ color, flatShading: true, roughness: 0.6, ...o });
  const red = M('#d81f27', { roughness: 0.5 });
  const redDark = M('#a5161d', { roughness: 0.6 });
  const white = M('#eef1f3', { roughness: 0.45 });
  const glass = M('#2b3a46', { roughness: 0.15, metalness: 0.4, emissive: '#39505f', emissiveIntensity: 0.18 });
  const glassLit = M('#9bc0d6', { roughness: 0.1, metalness: 0.5, emissive: '#6f9bb5', emissiveIntensity: 0.3 });
  const black = M('#16171a', { roughness: 0.9 });
  const dark = M('#26282c', { roughness: 0.8 });
  const steel = M('#bfc4ca', { roughness: 0.4, metalness: 0.5 });
  const steelDark = M('#7d828a', { roughness: 0.5, metalness: 0.4 });
  const yellow = M('#f4c40e', { roughness: 0.5 });
  const amber = M('#ffe08a', { emissive: '#ffcf5a', emissiveIntensity: 0.8 });
  const lens = M('#fff6d9', { emissive: '#fff0c0', emissiveIntensity: 0.55 });
  const redLens = M('#e23b2f', { emissive: '#c41f14', emissiveIntensity: 0.35 });
  const whiteLens = M('#f2f5f7', { emissive: '#dfe7ec', emissiveIntensity: 0.4 });
  // Feux de recul : matériau SÉPARÉ des manomètres/optiques statiques, sinon
  // passer la marche arrière allumait aussi les cadrans de la pompe
  const revLens = M('#f2f5f7', { emissive: '#dfe7ec', emissiveIntensity: 0.35 });

  const box = (w, h, d) => new THREE.BoxGeometry(w, h, d);
  const rbox = (w, h, d, r = 0.06) => new RoundedBoxGeometry(w, h, d, 2, r);
  const cylX = (r, h, s = 16) => { const g = new THREE.CylinderGeometry(r, r, h, s); g.rotateZ(Math.PI / 2); return g; };
  const cylY = (r, h, s = 16) => new THREE.CylinderGeometry(r, r, h, s);
  const cylZ = (r, h, s = 16) => { const g = new THREE.CylinderGeometry(r, r, h, s); g.rotateX(Math.PI / 2); return g; };
  const add = (geo, mat, x, y, z, rot, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
    m.castShadow = shadow;
    bodyG.add(m);
    return m;
  };

  // --- Hachures jaune/rouge ---
  const chevCanvas = document.createElement('canvas');
  chevCanvas.width = 256; chevCanvas.height = 128;
  {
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
  }
  const chevronTex = new THREE.CanvasTexture(chevCanvas);
  chevronTex.colorSpace = THREE.SRGBColorSpace;
  const chevronMat = new THREE.MeshStandardMaterial({ map: chevronTex, roughness: 0.5 });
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
  const cream = M('#e8e0cd', { roughness: 0.7 }); // tuyau enroulé écru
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

  // ===== LANCE INCENDIE ARTICULÉE : col de cygne fluide, désormais pilotable.
  // Base fixe (bride boulonnée) → pivot d'azimut (colonne + volant) → pivot
  // d'élévation (boucle + fût + buse). Le jeu oriente les deux pivots vers le
  // point visé, et l'eau part du repère `tip` au bout de la buse. =====
  const cannon = {};
  {
    const monitor = new THREE.Group();
    monitor.position.set(0, 2.75, -0.8);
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
    part(cylX(0.045, 0.024, 10), black, 0.17, 0.01, -0.1, null, pitchG);        // petit volant
    // Bout de buse : d'ici part l'eau, +Z aligné sur le jet
    const tip = new THREE.Object3D();
    tip.position.set(0.1, 0.205, 0.41);
    tip.rotation.x = -0.53;
    pitchG.add(tip);
    cannon.base = monitor;
    cannon.yaw = yawG;
    cannon.pitch = pitchG;
    cannon.tip = tip;
    bodyG.add(monitor);
  }

  add(cylY(0.018, 0.5, 6), dark, 0.85, 2.95, 1.1, null, false); // antenne

  // ===== SIGNALISATION LUMINEUSE =====
  // Lentille de gyro opaque (même plastique givré que la lightbar) -
  // l'animation reste visible : le dôme pulse et un segment balaie l'extérieur
  const domeMat = new THREE.MeshStandardMaterial({
    color: '#2d4a7d', roughness: 0.7, emissive: '#4d8dff', emissiveIntensity: 0.05,
  });
  // Toutes les optiques bleues partagent la teinte givrée de la lightbar
  const rotorMat = new THREE.MeshStandardMaterial({
    color: '#2d4a7d', emissive: '#bcd9ff', emissiveIntensity: 0,
  });
  const ledMatA = new THREE.MeshStandardMaterial({ color: '#2d4a7d', emissive: '#4d8dff', emissiveIntensity: 0 });
  const ledMatB = new THREE.MeshStandardMaterial({ color: '#2d4a7d', emissive: '#4d8dff', emissiveIntensity: 0 });
  // Capots dépolis de la lightbar : plastique givré bleu foncé, opaque -
  // les LEDs sont invisibles, c'est tout le demi-capot qui s'illumine.
  const frosted = (o = {}) => new THREE.MeshStandardMaterial({
    color: '#2d4a7d', roughness: 0.8, emissive: '#4d8dff', emissiveIntensity: 0.04, ...o,
  });
  const barLensA = frosted();
  const barLensB = frosted();
  const beacons = { rotors: [], lights: [], domeMat, rotorMat, ledMatA, ledMatB, barLensA, barLensB };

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
    rotor.visible = false; // le miroir n'existe que gyros allumés
    const mirror = new THREE.Mesh(gyroMirror, rotorMat);
    mirror.position.z = 0.088;
    rotor.add(mirror);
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
  // - deux flashs lateraux bas (gauche/droite), synchronises sur le
  //   double-flash de la lightbar (2 taps a gauche, 2 taps a droite)
  for (const sx of [-1, 1]) {
    const L = new THREE.PointLight('#3f7fff', 0, 18, 1.6);
    L.position.set(sx * 3.0, 1.2, 2.3);
    bodyG.add(L);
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

  return { car: truck, wheels, beacons, cannon, lamps: { lens, redLens, revLens } };
}

export class Car {
  constructor(scene) {
    const { car, wheels, beacons, cannon, lamps } = buildTruckMesh();
    this.mesh = car;
    this.wheels = wheels;
    this.beacons = beacons;
    this.beaconsOn = false;
    this.cannon = cannon;
    this.lamps = lamps;

    // Phares avant : projecteur reel (active la nuit, sur l'unite du joueur
    // seulement - spotEnabled - pour garder le budget lumieres raisonnable)
    // Portee courte et faisceau rabattu vers le sol : la flaque de lumiere
    // demarre au pare-chocs au lieu d'atterrir 15 m devant
    this.spotEnabled = false;
    this._spot = new THREE.SpotLight('#ffedc0', 0, 34, 0.62, 0.65, 1.1);
    this._spot.position.set(0, 1.45, 3.4);
    this._spot.target.position.set(0, -2.2, 14);
    this._spot.visible = false;
    car.add(this._spot, this._spot.target);

    // Phares (touche L pour le joueur ; forces la nuit)
    this.lightsOn = false;
    this.cannonYaw = 0;         // angles lissés de la lance
    this.cannonElev = 0.53;
    this.topSpeedMul = 1;       // >1 pour les renforts IA (rattrapage du convoi)
    this.ghost = false;         // IA : traverse les obstacles (les évite via avoidObstacles, mais ne s'y bloque jamais)
    this._m4 = new THREE.Matrix4();
    this._vt = new THREE.Vector3();
    scene.add(car);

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

    this.reset();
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

  // Force l'état des gyrophares (synchro du convoi sur le camion de tête)
  setBeacons(on) {
    if (this.beaconsOn !== on) this.toggleBeacons();
  }

  // Oriente la lance vers un point du monde (repos vers l'avant si null).
  // L'azimut se calcule en repère camion, l'élévation est fournie par la
  // balistique du jet - le canon tourne donc réellement vers là où l'eau part.
  updateCannon(dt, targetWorld, elevTarget = 0.53) {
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
    for (const r of b.rotors) r.visible = this.beaconsOn; // faisceau caché à l'arrêt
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
    this.steer += (input.steer * steerRange - this.steer) * Math.min(1, dt * 6);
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
    const spin = (vF * dt) / WHEEL_R;
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const planeY = this.pos.y + this._right3.y * w.lx + this._fwd3.y * w.lz;
      // Débattement borné : +haut faible pour ne jamais percer le garde-boue,
      // -bas plus large pour que la roue reste au sol dans les creux
      const delta = Math.max(-0.5, Math.min(0.12, hWheel[i] - planeY));
      w.pivot.position.y = WHEEL_R + delta;
      if (i < 2) w.pivot.rotation.y = this.steer * 1.5;
      w.spin.rotation.x += spin;
    }

    // Signalisation : gyros arrière en rotation horaire, lightbar + LEDs en
    // double-flash alterné gauche/droite
    if (this.beaconsOn) {
      for (const r of this.beacons.rotors) r.rotation.y -= 17 * dt;
      // Effet de balayage : le dôme et le miroir s'embrasent à chaque tour,
      // au passage du faisceau - même halo bloom que les LEDs
      const sweep = Math.pow(Math.max(0, Math.sin(this.beacons.rotors[0].rotation.y)), 6);
      this.beacons.domeMat.emissiveIntensity = 0.5 + sweep * 3.2;
      this.beacons.rotorMat.emissiveIntensity = 3.0 + sweep * 3.5;
      const t = this._time;
      const phase = (t * 2.1) % 1;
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
      // des gyros rotatifs) ne vivent que de nuit/crepuscule : de jour le
      // soleil les noie mais ils couteraient quand meme leur part de shading.
      // visible=false les retire completement du rendu ; les optiques
      // emissives, elles, flashent toujours sur le camion.
      if (this.beacons.lights.length) {
        this.beacons.lights[0].visible = NIGHT;
        this.beacons.lights[1].visible = NIGHT;
        if (NIGHT) {
          this.beacons.lights[0].intensity = 10 * (dbl(phase) ? 1.2 : 0.06);
          this.beacons.lights[1].intensity = 10 * (dbl((phase + 0.5) % 1) ? 1.2 : 0.06);
        }
      }
      for (const s of this.beacons.sweeps) {
        s.visible = NIGHT;
        s.intensity = NIGHT ? 30 : 0;
      }
    } else {
      for (const L of this.beacons.lights) {
        L.visible = false;
        L.intensity = 0;
      }
      for (const s of this.beacons.sweeps) {
        s.visible = false;
        s.intensity = 0;
      }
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
    // Projecteur avant : fondu doux a l'allumage, unite du joueur seulement
    const wantSpot = lightsOn && this.spotEnabled ? 65 : 0;
    this._spot.intensity += (wantSpot - this._spot.intensity) * Math.min(1, dt * 5);
    this._spot.visible = this._spot.intensity > 0.5;
  }
}
