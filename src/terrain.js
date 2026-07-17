import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SimplexNoise, mulberry32 } from './noise.js';

const CHUNK_SIZE = 80;
const SEGMENTS = 48;
const VIEW_RADIUS = 5;

export const TRAIL_HALF = 3.2; // demi-largeur du chemin de terre
const SHOULDER = 10;
const RIBBON_HALF = TRAIL_HALF + 3.4; // le ruban de piste s'étend jusque dans l'herbe
const ROAD_SINK = 0.5;                // la piste est affaissée sous le niveau de l'herbe
export const WATER_LEVEL = -5;

const noise = new SimplexNoise(20260705);

// ===== Options graphiques (menu Paramètres) : affichage herbe / blé =====
let showGrass = true;
let showWheat = true;
export function setVegVisible(grass, wheat) { showGrass = grass; showWheat = wheat; }

// ============================== FEU =========================================
// Le système de feu (fire.js) enregistre ici sa source d'état : degré de
// brûlure 0..1 en un point. Les chunks se reconstruisant à l'identique depuis
// la seed, cette source est consultée au (re)build pour re-carboniser sol,
// arbres et herbe des zones déjà touchées - l'incendie survit au streaming.
let scorchAt = null;
export function setScorchSource(fn) { scorchAt = fn; }

function smoothstep(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// ============================== BIOMES ======================================
// Champs de bruit à TRÈS basse fréquence : un biome s'étend sur des kilomètres
// et se traverse en minutes. On passe des champs aux forêts denses, puis aux
// contreforts et aux montagnes - jamais de patchwork qui change tous les 50 m.

// 0 = plaine, 1 = pleine montagne (massifs de ~4 km)
export function mountainness(x, z) {
  return smoothstep(0.1, 0.58, noise.noise2D(x * 0.00022 + 40, z * 0.00022));
}

// Biome dominant en un point (pour le choix du point de spawn)
export function biomeAt(x, z) {
  if (mountainness(x, z) > 0.4) return 'montagne';
  if (forestDensity(x, z) > 0.4) return 'foret';
  return 'plaine';
}

// > 0 : pays boisé, < 0 : pays ouvert (bocage, cultures) - ~2,5 km
function woodland(x, z) {
  return noise.noise2D(x * 0.00042 + 17, z * 0.00042);
}

// 0..1 : terres agricoles = pays ouvert ET plat (jamais en montagne)
export function farmness(x, z, m = mountainness(x, z)) {
  const open = smoothstep(0.12, -0.22, woodland(x, z));
  return open * (1 - smoothstep(0.08, 0.35, m));
}

// Densité d'arbres 0..1 : massifs forestiers continus, troués de clairières
// aux lisières irrégulières. C'est LA carte qui pilote arbres, sol et herbe.
export function forestDensity(x, z) {
  const wood = smoothstep(-0.02, 0.32, woodland(x, z));
  if (wood <= 0) return 0;
  const clearing = smoothstep(0.35, 0.7, noise.noise2D(x * 0.0035 + 61, z * 0.0035));
  const grain = 0.75 + 0.25 * noise.noise2D(x * 0.004 + 17, z * 0.004);
  return wood * (1 - clearing) * grain;
}

// Parcellaire agricole : cellules irrégulières, chacune une culture différente
function fieldPatch(x, z) {
  const p = noise.noise2D(x * 0.0026 + 21, z * 0.0026)
          + noise.noise2D(x * 0.011 + 3, z * 0.011) * 0.22; // bords de parcelle irréguliers
  const q = Math.floor((p * 0.5 + 0.5) * 5);
  return Math.min(4, Math.max(0, q));
}

// Limite des arbres en montagne (ondule un peu, comme une vraie treeline)
function treelineAt(x, z) {
  return 62 + noise.noise2D(x * 0.005 + 33, z * 0.005) * 9;
}

// ============================== RELIEF ======================================

// Composantes lentes uniquement : sert au profil en long de la route et au
// biais de vallée du tracé. Doit rester bon marché (≤ 3 échantillons).
function terrainCoarse(x, z) {
  const m = mountainness(x, z);
  let h = noise.noise2D(x * 0.0016, z * 0.0016) * 7;
  if (m > 0.001) {
    const r1 = 1 - Math.abs(noise.noise2D(x * 0.0008 + 100, z * 0.0008));
    h += m * m * r1 * r1 * 150;
  }
  return h;
}

function terrainHeight(x, z) {
  const m = mountainness(x, z);
  const farm = farmness(x, z, m);
  // Plaines : ondulations douces - et les champs sont encore plus plats
  let h = (noise.noise2D(x * 0.0016, z * 0.0016) * 7
         + noise.noise2D(x * 0.005, z * 0.005) * 2.4
         + noise.noise2D(x * 0.02, z * 0.02) * 0.6) * (1 - farm * 0.55);
  // Collines un peu plus marquées sous la forêt
  const wood = smoothstep(0, 0.35, woodland(x, z));
  if (wood > 0) h += wood * (1 - m) * noise.noise2D(x * 0.0045 + 8, z * 0.0045) * 5;
  // Montagnes : grandes crêtes « ridged », sous-crêtes, rugosité rocheuse.
  // Jusqu'à ~200 m de haut : on les voit venir de loin, on les longe, on les
  // monte - on ne les traverse pas d'un coup de bosse.
  if (m > 0.001) {
    const r1 = 1 - Math.abs(noise.noise2D(x * 0.0008 + 100, z * 0.0008));
    let r = r1 * r1;
    const r2 = 1 - Math.abs(noise.noise2D(x * 0.0026 + 7, z * 0.0026));
    r += r2 * r2 * r * 0.35;
    h += m * m * (r * 150 + noise.noise2D(x * 0.009, z * 0.009) * 3 * r);
  }
  return h;
}

// ============================== ROUTE =======================================
// Tracé « d'ingénieur » : la route suit les fonds de vallée (biais de
// gradient), prend de grandes courbes tranquilles en plaine et se met à
// serpenter en lacets quand le pays monte. Le profil en long est NIVELÉ :
// moyenne glissante du terrain le long du tracé → la route grimpe les cols en
// pente tenue, taillée dans le versant (déblai côté amont, remblai côté aval).

function roadCenterXRaw(z) {
  // Grandes dérives lentes (la route va quelque part)
  let rx = noise.noise2D(z * 0.00032, 3.1) * 240
         + noise.noise2D(z * 0.0011, 7.3) * 70;
  // Biais de vallée : le tracé glisse vers le point bas local, comme une
  // vraie route qui suit la rivière plutôt que la ligne de crête
  const hL = terrainCoarse(rx - 45, z);
  const hR = terrainCoarse(rx + 45, z);
  rx += Math.max(-34, Math.min(34, (hL - hR) * 0.9));
  const m = mountainness(rx, z);
  // Lacets de montagne : sinuosité serrée qui rallonge la montée
  rx += (noise.noise2D(z * 0.0042, 12.9) * 55 + noise.noise2D(z * 0.011, 4.4) * 14) * m;
  // Grandes courbes de plaine, jamais de zigzag nerveux
  rx += noise.noise2D(z * 0.0021, 9.7) * 26 * (1 - m);
  return rx;
}

// roadCenterX est appelé partout (physique, herbe, couleurs) : mémoïsé sur une
// grille de 25 cm - le tracé varie de quelques mm à cette échelle.
const rxMemo = new Map();
export function roadCenterX(z) {
  const k = Math.round(z * 4);
  let v = rxMemo.get(k);
  if (v === undefined) {
    if (rxMemo.size > 80000) rxMemo.clear();
    v = roadCenterXRaw(k / 4);
    rxMemo.set(k, v);
  }
  return v;
}

export function roadDist(x, z) {
  return Math.abs(x - roadCenterX(z));
}

// Profil en long NIVELÉ à pente bornée. On échantillonne le terrain grossier
// le long du tracé (profRaw), puis on applique une érosion conique : la route
// en un point ne peut jamais être plus haute que « n'importe quel point du
// profil + pente max × distance ». Résultat : elle monte les cols en rampe
// tenue, les entaille au sommet (déblai), remblaie les creux - exactement le
// travail d'un tracé routier réel. Et comme les lacets rallongent le chemin
// parcouru pour le même Δz, la pente RESSENTIE est encore plus douce.
const PROF_STEP = 20;         // grille du profil brut
const PROF_WIN = 50;          // fenêtre d'érosion : ±1000 m

const rawMemo = new Map();
function profRaw(k) {
  let v = rawMemo.get(k);
  if (v === undefined) {
    if (rawMemo.size > 40000) rawMemo.clear();
    const z = k * PROF_STEP;
    v = (terrainCoarse(roadCenterX(z - 40), z - 40)
       + terrainCoarse(roadCenterX(z), z) * 2
       + terrainCoarse(roadCenterX(z + 40), z + 40)) / 4;
    v = Math.max(v, WATER_LEVEL + 1.2);
    rawMemo.set(k, v);
  }
  return v;
}

function roadElevRaw(z) {
  const k0 = Math.round(z / PROF_STEP);
  // Pente max locale : quasi plat en plaine (la Gironde), vraies rampes
  // uniquement quand le pays monte (les Alpes-Maritimes). Fini le yo-yo.
  const grade = 0.025 + mountainness(roadCenterX(z), z) * 0.085;
  let e = Infinity;
  for (let i = -PROF_WIN; i <= PROF_WIN; i++) {
    const k = k0 + i;
    const cand = profRaw(k) + Math.abs(z - k * PROF_STEP) * grade;
    if (cand < e) e = cand;
  }
  // Très légère ondulation longitudinale : une piste n'est jamais un billard
  return e + noise.noise2D(z * 0.008, 91.3) * 0.22;
}

// Mémoïsé sur une grille de 2 m + interpolation linéaire (continuité parfaite
// pour la suspension et le ruban de piste).
const elevMemo = new Map();
function roadElevGrid(k) {
  let v = elevMemo.get(k);
  if (v === undefined) {
    if (elevMemo.size > 40000) elevMemo.clear();
    v = roadElevRaw(k * 2);
    elevMemo.set(k, v);
  }
  return v;
}
function roadElev(z) {
  const g = z / 2;
  const k = Math.floor(g);
  const t = g - k;
  return roadElevGrid(k) * (1 - t) + roadElevGrid(k + 1) * t;
}

// Relief propre à la piste : cuvette affaissée, ornières des roues, bombé
// central, nids-de-poule, cahots et bourrelet de terre repoussée sur les
// bords. Tout passe par heightAt : la physique suit ce que l'œil voit.
function roadRelief(off, z) {
  const d = Math.abs(off);
  if (d >= RIBBON_HALF) return 0;
  const inside = 1 - smoothstep(TRAIL_HALF - 0.6, TRAIL_HALF + 2.4, d);
  let r = -ROAD_SINK * inside; // cuvette : la piste est en contrebas
  if (inside > 0.01) {
    // Ornières jumelles creusées par les roues, qui serpentent légèrement
    const rutX = 1.25 + noise.noise2D(z * 0.02, 31.7) * 0.15;
    const rutDepth = 0.055 + (noise.noise2D(z * 0.045, 55.1) * 0.5 + 0.5) * 0.04;
    const g = (d - rutX) / 0.6;
    r -= Math.exp(-g * g) * rutDepth * inside;
    // Bombé central entre les ornières
    const c = off / 0.6;
    r += Math.exp(-c * c) * 0.08 * inside;
    // Nids-de-poule : rares et discrets (pas de grosses taches d'ombre)
    const hole = noise.noise2D(off * 0.3 + 7.7, z * 0.11);
    if (hole > 0.72) r -= (hole - 0.72) * 0.3 * inside;
    // Petits cahots dans la longueur (piste tassée, jamais lisse)
    r += noise.noise2D(off * 0.45, z * 0.5) * 0.022 * inside;
  }
  // Bourrelet de terre repoussée en bord de piste
  const b = (d - (TRAIL_HALF + 1.2)) / 0.9;
  r += Math.exp(-b * b) * 0.13;
  return r;
}

export function heightAt(x, z) {
  const rx = roadCenterX(z);
  const off = x - rx;
  const d = Math.abs(off);
  let h = terrainHeight(x, z);
  // Corridor de la route : plateforme à roadElev, talus de déblai/remblai qui
  // rejoint le terrain à ~100 % de pente max. Sur les grandes entailles, la
  // pente passe le seuil « roche » de vertexColor → parois grises taillées
  // dans le versant, exactement comme une route de montagne.
  if (d < 200) {
    const rE = roadElev(z);
    const w = 6.5 + Math.abs(h - rE) * 1.05;
    if (d < TRAIL_HALF + w) {
      const t = smoothstep(TRAIL_HALF, TRAIL_HALF + w, d);
      h = rE * (1 - t) + h * t;
    }
  }
  // Micro-relief : fort dans l'herbe, presque nul sur la piste roulée
  // (une surface propre → plus de facettes d'ombre « taches » sur la route)
  const offTrail = smoothstep(TRAIL_HALF - 0.5, TRAIL_HALF + 2, d);
  h += noise.noise2D(x * 0.05, z * 0.05) * 0.25 * (0.2 + 0.8 * offTrail);
  h += noise.noise2D(x * 0.035, z * 0.035) * 1.1 * smoothstep(TRAIL_HALF + 1, SHOULDER, d);
  if (d < RIBBON_HALF) h += roadRelief(off, z);
  return h;
}

const EPS = 0.6;
export function normalAt(x, z, target = new THREE.Vector3()) {
  const hx = heightAt(x + EPS, z) - heightAt(x - EPS, z);
  const hz = heightAt(x, z + EPS) - heightAt(x, z - EPS);
  return target.set(-hx / (2 * EPS), 1, -hz / (2 * EPS)).normalize();
}

export function slopeAt(x, z, target = new THREE.Vector2()) {
  const hx = heightAt(x + EPS, z) - heightAt(x - EPS, z);
  const hz = heightAt(x, z + EPS) - heightAt(x, z - EPS);
  return target.set(hx / (2 * EPS), hz / (2 * EPS));
}

// ============================ COULEURS DU SOL ===============================
// Palette « Firewatch » : verts olive/sauge réchauffés, moins saturés que le
// vert jouet d'origine - le monde tire vers l'affiche de parc national
const cGrassA = new THREE.Color('#7cab49');
const cGrassB = new THREE.Color('#9dbe5e');
const cGrassDark = new THREE.Color('#5d8a3c'); // creux d'herbe plus sombres
const cLitter = new THREE.Color('#8a6f45');    // tapis de feuilles sous les arbres
const cDry = new THREE.Color('#c9bd6a');
const cRock = new THREE.Color('#9a9187');
const cAlpine = new THREE.Color('#a3b35c');    // pelouse alpine jaunie
const cChar = new THREE.Color('#3f3833');      // sol cendré après incendie
const cCharVeg = new THREE.Color('#2f2823');   // feuillage carbonisé
const cCharTrunk = new THREE.Color('#231d18'); // troncs calcinés
const tmpColor = new THREE.Color();
const fieldTmp = new THREE.Color();

// Cultures : blé mûr, jeunes pousses, prairie de fauche, labour, avoine
const CROP_COLORS = ['#d3bd60', '#a8c85e', '#6fae4b', '#9c7a4e', '#c9d06a']
  .map((c) => new THREE.Color(c));

function fieldColor(wx, wz, target) {
  const q = fieldPatch(wx, wz);
  target.copy(CROP_COLORS[q]);
  // Rangs de semis/labour, orientés différemment selon la culture - bien
  // marqués sur le labour nu (sinon la parcelle est une nappe unie)
  const a = q * 0.9 + 0.35;
  const row = Math.sin((wx * Math.cos(a) + wz * Math.sin(a)) * 0.8);
  target.offsetHSL(0, 0, row * (q === 3 ? 0.055 : 0.028));
  return target;
}

// Herbe du terrain en un point donné - partagé avec le fondu des bords de piste
function grassColor(wx, wz, target) {
  const patch = noise.noise2D(wx * 0.02, wz * 0.02) * 0.5 + 0.5;
  target.copy(cGrassA).lerp(cGrassB, patch);
  // Creux d'herbe plus sombres à moyenne échelle → relief, moins « aplat »
  const shade = noise.noise2D(wx * 0.045 + 3.7, wz * 0.045);
  if (shade < -0.15) target.lerp(cGrassDark, Math.min(0.5, (-0.15 - shade) * 1.3));
  // Sol brun sous la forêt dense, herbe dans les clairières
  const density = forestDensity(wx, wz);
  if (density > 0.3) target.lerp(cLitter, Math.min(0.6, (density - 0.3) * 1.3));
  // Terres agricoles : le parcellaire prend le dessus
  const farm = farmness(wx, wz);
  if (farm > 0.03) {
    target.lerp(fieldColor(wx, wz, fieldTmp), Math.min(1, farm * 1.2) * 0.92);
  } else {
    const dry = noise.noise2D(wx * 0.004 + 50, wz * 0.004) * 0.5 + 0.5;
    if (dry > 0.7) target.lerp(cDry, (dry - 0.7) * 1.4);
  }
  return target;
}

function vertexColor(wx, wz, h, ny, jitter) {
  grassColor(wx, wz, tmpColor);
  // Pelouse alpine : l'herbe jaunit en montant, bien avant la roche
  const alp = smoothstep(42, 68, h);
  if (alp > 0) tmpColor.lerp(cAlpine, alp * 0.9);
  // Roche : pentes raides (falaises, talus de déblai) ou haute altitude
  const rocky = Math.max(smoothstep(0.8, 0.62, ny), smoothstep(66, 92, h));
  if (rocky > 0) tmpColor.lerp(cRock, Math.min(1, rocky));
  // Bande de terre sous le ruban : même teinte claire que la piste, pour que
  // rien ne détonne au bord (ni vert ni brun sombre)
  const t = 1 - smoothstep(RIBBON_HALF - 1.2, RIBBON_HALF + 0.4, roadDist(wx, wz));
  if (t > 0) tmpColor.lerp(cDirt, t * 0.9);
  // Zones incendiées : le sol vire à la cendre, par-dessus tout le reste.
  // sc >= 2 : tranchée coupe-feu → terre retournée brune, pas cendre
  if (scorchAt) {
    const sc = scorchAt(wx, wz);
    if (sc >= 2) tmpColor.lerp(cDug, 0.85);
    else if (sc > 0) tmpColor.lerp(cChar, Math.min(1, sc) * 0.85);
  }
  tmpColor.offsetHSL(0, 0, (jitter - 0.5) * 0.035);
  return tmpColor;
}

// --- Géométries partagées ---
const trunkGeo = new THREE.CylinderGeometry(0.3, 0.46, 2.4, 6);
trunkGeo.translate(0, 1.2, 0);

// Canopée moelleuse : amas de sphères bosselées fusionnées, shading lissé.
function softCanopy(blobs) {
  const parts = blobs.map(({ r, x = 0, y, z = 0, sx = 1, sy = 1, sz = 1, detail = 1 }) => {
    const g = new THREE.IcosahedronGeometry(r, detail);
    const p = g.attributes.position;
    for (let i = 0; i < p.count; i++) {
      const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
      const bump = 1 + noise.noise2D(px * 1.6 + y * 3.1, pz * 1.6 - x) * 0.16;
      p.setXYZ(i, px * bump * sx, py * bump * sy, pz * bump * sz);
    }
    g.translate(x, y, z);
    return g;
  });
  const merged = mergeGeometries(parts);
  merged.computeVertexNormals();
  return merged;
}

// Conifère : boules empilées et décroissantes → cône doux et touffu
const pineGeo = softCanopy([
  { r: 2.4, y: 3.3, sy: 0.85 },
  { r: 2.0, y: 4.9, sy: 0.9 },
  { r: 1.5, y: 6.3 },
  { r: 0.95, y: 7.5 },
]);
// Feuillu : grappe de boules décalées → houppier rond et billowy
const blobGeo = softCanopy([
  { r: 2.0, x: 0, y: 4.1 },
  { r: 1.6, x: 1.2, y: 4.7 },
  { r: 1.55, x: -1.1, y: 4.5 },
  { r: 1.5, x: 0.3, y: 5.5, z: -0.2 },
  { r: 1.4, x: -0.3, y: 3.5, z: 0.6 },
]);
const bushGeo = softCanopy([
  { r: 0.9, x: 0, y: 0.55, sy: 0.8 },
  { r: 0.7, x: 0.55, y: 0.5 },
  { r: 0.65, x: -0.5, y: 0.6 },
]);
const rockGeo = new THREE.IcosahedronGeometry(1, 0);
// Botte de foin : cylindre couché dans les chaumes
const baleGeo = new THREE.CylinderGeometry(0.75, 0.75, 1.3, 12);
baleGeo.rotateZ(Math.PI / 2);
baleGeo.translate(0, 0.75, 0);
// Touffe de céréales : cinq tiges inclinées coiffées d'un épi - instanciée en
// rangs alignés sur les bandes peintes au sol, les champs poussent en 3D
function makeWheatGeo() {
  const parts = [];
  const N = 6; // touffe plus fournie (compromis densité champ / coût par touffe)
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + 0.7;
    const rr = i === 0 ? 0 : 0.10 + (i % 3) * 0.06;
    const h = 0.80 + ((i * 37) % 10) * 0.03;
    const stem = new THREE.CylinderGeometry(0.014, 0.024, h, 3, 1, true).toNonIndexed();
    stem.translate(0, h / 2, 0);
    // Épi plein qui penche vers l'avant (le grain pèse) : deux octaèdres empilés
    const ear1 = new THREE.OctahedronGeometry(0.06, 0);
    ear1.scale(1.0, 2.6, 1.0);
    ear1.translate(0, h + 0.14, 0);
    const ear2 = new THREE.OctahedronGeometry(0.05, 0);
    ear2.scale(0.85, 1.8, 0.85);
    ear2.translate(0, h + 0.30, 0);
    const head = mergeGeometries([ear1, ear2]);
    head.rotateX(0.5);                    // l'épi retombe
    head.translate(0, 0, 0.05);
    const stalk = mergeGeometries([stem, head]);
    stalk.rotateZ(0.12 + ((i * 53) % 10) * 0.016);
    stalk.rotateY(a);
    stalk.translate(Math.cos(a) * rr, 0, Math.sin(a) * rr);
    parts.push(stalk);
  }
  return mergeGeometries(parts);
}
const wheatGeo = makeWheatGeo();
// Jeune semis : petite motte verte aplatie, en lignes bien nettes
// Jeune pousse : petite touffe de 3 feuilles dressées et écartées (plus un
// semis crédible qu'un caillou vert). Bas-poly, plantée dense en rangs.
const sproutGeo = (() => {
  const parts = [];
  for (let i = 0; i < 3; i++) {
    const leaf = new THREE.ConeGeometry(0.035, 0.24, 4, 1, true).toNonIndexed();
    leaf.translate(0, 0.12, 0);
    leaf.rotateZ((i - 1) * 0.5);
    leaf.rotateY(i * 2.2);
    parts.push(leaf);
  }
  return mergeGeometries(parts);
})();
// Souche : petit fût évasé coupé net
const stumpGeo = new THREE.CylinderGeometry(0.34, 0.5, 0.55, 7);
stumpGeo.translate(0, 0.27, 0);
// Tronc mort couché : fût effilé + moignon de branche dressé
const logGeo = (() => {
  const trunk = new THREE.CylinderGeometry(0.24, 0.34, 4.6, 7);
  trunk.rotateZ(Math.PI / 2);
  trunk.translate(0, 0.3, 0);
  const branch = new THREE.CylinderGeometry(0.09, 0.13, 1.1, 5);
  branch.rotateX(-0.5);
  branch.translate(0.9, 0.75, 0.2);
  return mergeGeometries([trunk, branch]);
})();
const SHARED_GEOS = new Set([trunkGeo, pineGeo, blobGeo, bushGeo, rockGeo, baleGeo, wheatGeo, sproutGeo, stumpGeo, logGeo]);

const trunkMat = new THREE.MeshStandardMaterial({ color: '#7a5230', flatShading: true });
// Bois mort : blanc + couleur d'instance (gris délavé, ou charbon après le feu)
const deadMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.9 });
// Feuillage lissé + dégradé fondé sur l'orientation : faces vers le haut
// éclaircies, dessous assombri → fausse GI douce, look moelleux.
const leafMat = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9 });
leafMat.onBeforeCompile = (shader) => {
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying float vUpN;')
    .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nvUpN = normalize(objectNormal).y;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying float vUpN;')
    .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb *= mix(0.66, 1.14, clamp(vUpN * 0.5 + 0.5, 0.0, 1.0));');
};
const rockMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true });
const baleMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.9 });
// Blé et avoine : le champ ONDULE. Des vagues de vent longues traversent la
// parcelle, les épis se couchent puis se redressent (bend ∝ hauteur²), avec un
// léger frisson par touffe. C'était le grand absent : le blé était figé.
const wheatMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.9 });
wheatMat.userData.uTime = { value: 0 };
wheatMat.onBeforeCompile = (shader) => {
  shader.uniforms.uTime = wheatMat.userData.uTime;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nuniform float uTime;')
    .replace('#include <begin_vertex>', /* glsl */ `#include <begin_vertex>
      vec3 iWpos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      float wRnd = fract(sin(iWpos.x * 12.9898 + iWpos.z * 78.233) * 43758.5453);
      float wph = iWpos.x * 0.09 + iWpos.z * 0.07 + uTime * 1.15;
      // Grande houle + houle secondaire décalée → le champ roule, pas de pulsation nette
      float wave = sin(wph) + 0.45 * sin(wph * 1.7 + 2.1);
      float frisson = sin(uTime * 5.0 + wRnd * 25.0) * 0.15;
      float hh = clamp(position.y / 1.0, 0.0, 1.0);
      float wbend = (wave * 0.22 + frisson * 0.06) * hh * hh;
      transformed.x += wbend;
      transformed.z += 0.55 * wbend;
      transformed.y -= abs(wbend) * 0.25;`);
};
const terrainMat = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true });
// Piste en ombrage LISSÉ : en flat shading, chaque facette inclinée par une
// ornière devenait une tache sombre polygonale - lissée, l'ornière redevient
// un sillon doux et continu qui suit la route.
const trailMat = new THREE.MeshStandardMaterial({ vertexColors: true });

// --- Grain de matière : LE remède au rendu « plastique ». Un bruit tuilable
// échantillonné en espace monde à deux échelles - granulation fine (~6 m de
// tuile) + taches larges (~75 m) - module la couleur du sol. Aucune grande
// surface ne reste parfaitement unie, comme sur une affiche sérigraphiée. ---
function makeGrainTexture() {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 256;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(256, 256);
  for (let i = 0; i < img.data.length; i += 4) {
    const v = 128 + (Math.random() - 0.5) * 110;
    img.data[i] = img.data[i + 1] = img.data[i + 2] = v;
    img.data[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  return tex;
}
const grainTex = makeGrainTexture();

function addGroundGrain(mat) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGrain = { value: grainTex };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vWxz;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vWxz = (modelMatrix * vec4(transformed, 1.0)).xz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform sampler2D uGrain;\nvarying vec2 vWxz;')
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
  float g1 = texture2D(uGrain, vWxz * 0.16).r;   // granulation fine
  float g2 = texture2D(uGrain, vWxz * 0.013).r;  // taches larges (magnifiées = douces)
  diffuseColor.rgb *= 0.96 + (g1 - 0.5) * 0.10 + (g2 - 0.5) * 0.14;`);
  };
}
addGroundGrain(terrainMat);

// La piste, elle, reçoit le grain + un FONDU D'ALPHA vers ses bords : au lieu
// d'imiter la couleur du terrain (toujours à côté - herbe, champs, brûlé…),
// le ruban devient transparent et laisse voir le vrai sol dessous. L'accord
// est parfait par construction - fini l'effet « scotch posé sur le terrain ».
trailMat.transparent = true;
trailMat.onBeforeCompile = (shader) => {
  shader.uniforms.uGrain = { value: grainTex };
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec2 vWxz;\nattribute float aFade;\nvarying float vFade;')
    .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vWxz = (modelMatrix * vec4(transformed, 1.0)).xz;\n  vFade = aFade;');
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nuniform sampler2D uGrain;\nvarying vec2 vWxz;\nvarying float vFade;')
    .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
  float g1 = texture2D(uGrain, vWxz * 0.16).r;
  float g2 = texture2D(uGrain, vWxz * 0.013).r;
  diffuseColor.rgb *= 0.96 + (g1 - 0.5) * 0.10 + (g2 - 0.5) * 0.14;
  diffuseColor.a *= vFade;`);
};

const PINE_COLORS = ['#3a7350', '#49824a', '#2f6247', '#578b46', '#3f7053'].map((c) => new THREE.Color(c));
const BLOB_COLORS = ['#6aa64f', '#82b558', '#98bf63', '#5f9a52'].map((c) => new THREE.Color(c));
const BUSH_COLORS = ['#5c9448', '#71a550', '#4d854b'].map((c) => new THREE.Color(c));
const ROCK_COLORS = ['#a99f93', '#948b80', '#b5aca0'].map((c) => new THREE.Color(c));
const STRAW_COLORS = ['#dcbd72', '#cfa95c', '#e3c987'].map((c) => new THREE.Color(c));
const OAT_COLORS = ['#c4ca6c', '#b8c161', '#cdd37a'].map((c) => new THREE.Color(c));
const SPROUT_COLORS = ['#7cbf4e', '#8fca5a', '#6cb047'].map((c) => new THREE.Color(c));
const DEADWOOD_COLORS = ['#8a7a5f', '#7b6a52', '#96856a'].map((c) => new THREE.Color(c));

// Teinte par instance : chaque arbre dévie un peu de sa couleur de palette -
// casse la répétition des 4-5 teintes quand une forêt entière est à l'écran
function vary(rng, base) {
  const c = base.clone();
  c.offsetHSL((rng() - 0.5) * 0.03, (rng() - 0.5) * 0.12, (rng() - 0.5) * 0.07);
  return c;
}

// Terre fraîchement RETOURNÉE (tranchée coupe-feu) : plus sombre que la piste
const cDug = new THREE.Color('#8f6b45');

// --- Piste de terre : ruban détaillé qui épouse le relief creusé ---
const cDirt = new THREE.Color('#b8925c'); // terre claire : la piste tranche sur le vert
const cDirtDark = new THREE.Color('#886640');
const cRut = new THREE.Color('#795b39');
const cGravel = new THREE.Color('#9d968b');  // piste plus caillouteuse en montagne
const cMossy = new THREE.Color('#6f9a49');   // bande centrale herbeuse entre les traces
const rowColor = new THREE.Color();
const grassTmp = new THREE.Color();

// Échantillonnage transversal : serré au centre (ornières, bombé), lâche au bord
const CROSS = (() => {
  const half = [0, 0.4, 0.8, 1.1, 1.4, 1.8, 2.3, 2.8, 3.2, 3.8, 4.6, 5.5, RIBBON_HALF];
  return [...half.slice(1).reverse().map((v) => -v), ...half];
})();

function trailColor(off, wx, wz, target) {
  const d = Math.abs(off);
  const m = mountainness(wx, wz);
  // Terre battue en plaine, gravier clair quand la route est taillée en montagne
  target.copy(cDirt).lerp(cGravel, m * 0.6);
  // Deux ornières longitudinales douces (traces de roues lisibles)
  const g = (d - 1.3) / 0.5;
  target.lerp(cRut, Math.exp(-g * g) * 0.16);
  // Bande centrale herbeuse entre les traces (chemin peu roulé), sauf en montagne
  const c = off / 0.55;
  target.lerp(cMossy, Math.exp(-c * c) * 0.3 * (1 - m));
  // Grain de clarté très léger et large
  target.offsetHSL(0, 0, noise.noise2D(wx * 0.1, wz * 0.1) * 0.006);
  // Léger voile de poussière sèche vers l'accotement - la transition vers le
  // terrain est faite par le fondu d'ALPHA du ruban (voir trailMat), plus
  // par une imitation de couleur
  const bite = noise.noise2D(wz * 0.07, 5.5) * 0.35;
  const edge = smoothstep(TRAIL_HALF - 0.4 + bite, TRAIL_HALF + 2.2 + bite, d);
  if (edge > 0) target.lerp(cDry, edge * 0.25);
  return target;
}

function buildRibbon(rows) {
  const vpr = CROSS.length;
  const positions = new Float32Array(rows.length * vpr * 3);
  const colors = new Float32Array(rows.length * vpr * 3);
  const fades = new Float32Array(rows.length * vpr);
  const indices = [];

  for (let i = 0; i < rows.length; i++) {
    const { z, rx } = rows[i];
    // Bord irrégulier : le fondu d'alpha mord plus ou moins selon z
    const bite = noise.noise2D(z * 0.07, 5.5) * 0.35;
    for (let s = 0; s < vpr; s++) {
      const x = rx + CROSS[s];
      const v = (i * vpr + s) * 3;
      positions[v] = x;
      positions[v + 1] = heightAt(x, z) + 0.04; // léger décalage anti z-fighting
      positions[v + 2] = z;
      trailColor(CROSS[s], x, z, rowColor);
      colors[v] = rowColor.r;
      colors[v + 1] = rowColor.g;
      colors[v + 2] = rowColor.b;
      // Opaque sur la bande roulée, transparent au bord : le terrain (avec sa
      // bande de terre, son grain, son éventuel brûlé) prend le relais
      fades[i * vpr + s] = 1 - smoothstep(TRAIL_HALF + 0.9 + bite, RIBBON_HALF - 0.2, Math.abs(CROSS[s]));
    }
  }
  for (let i = 0; i < rows.length - 1; i++) {
    const a = i * vpr;
    const b = a + vpr;
    for (let s = 0; s < vpr - 1; s++) {
      indices.push(a + s, b + s, a + s + 1, a + s + 1, b + s, b + s + 1);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aFade', new THREE.BufferAttribute(fades, 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mesh = new THREE.Mesh(geo, trailMat);
  mesh.receiveShadow = true;
  return mesh;
}

function buildTrail(originX, originZ, group) {
  const half = CHUNK_SIZE / 2;
  const STEP = 1.25; // rangées fines : les nids-de-poule et cahots se lisent
  const rows = [];
  for (let i = 0; i <= CHUNK_SIZE / STEP; i++) {
    const z = originZ - half + i * STEP;
    const rx = roadCenterX(z);
    rows.push({ z, rx, in: rx >= originX - half && rx < originX + half });
  }
  let run = [];
  for (const r of rows) {
    if (r.in) run.push(r);
    else {
      if (run.length) {
        run.push(r);
        if (run.length > 1) group.add(buildRibbon(run));
      }
      run = [];
    }
  }
  if (run.length > 1) group.add(buildRibbon(run));
}

// --- Herbe : brins courbes instanciés qui ondulent au vent, dégradé racine
// sombre → pointe dorée, variation par brin. Vent animé dans le vertex shader.
const GRASS_H = 0.46;
// Brin en lame courbée sur 5 paliers : large à la base, effilée en pointe, bien
// arquée vers l'avant - lisible isolé, veloutée en masse.
function makeBladeGeo() {
  const ys = [0, 0.12, 0.24, 0.36, GRASS_H];
  const hw = [0.070, 0.058, 0.044, 0.024, 0.0]; // largeur qui s'affine vers la pointe
  const cz = [0, 0.03, 0.08, 0.15, 0.24];       // courbe qui s'accentue en montant
  const pos = [];
  for (let i = 0; i < ys.length; i++) pos.push(-hw[i], ys[i], cz[i], hw[i], ys[i], cz[i]);
  const idx = [];
  for (let i = 0; i < ys.length - 1; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}
const bladeGeo = makeBladeGeo();

// Émissif chaud, modulé aux seules pointes dans le shader : fausse la lumière
// qui traverse le brin (rétroéclairage), la prairie « respire » au soleil.
const grassMat = new THREE.MeshStandardMaterial({
  color: '#ffffff', roughness: 0.78, side: THREE.DoubleSide,
  emissive: new THREE.Color(0.10, 0.16, 0.05),
});
grassMat.userData.uTime = { value: 0 };
grassMat.onBeforeCompile = (shader) => {
  shader.uniforms.uTime = grassMat.userData.uTime;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying float vH;\nvarying float vRnd;\nvarying float vDry;')
    .replace('#include <begin_vertex>', /* glsl */ `#include <begin_vertex>
      vH = clamp(position.y / ${GRASS_H.toFixed(3)}, 0.0, 1.0);
      vec3 iPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      vRnd = fract(sin(iPos.x * 12.9898 + iPos.z * 78.233) * 43758.5453);
      // Sécheresse par plaques (grande échelle) : des zones plus dorées
      vDry = fract(sin(dot(floor(iPos.xz * 0.035), vec2(41.3, 289.1))) * 7919.0);
      // Rafales cohérentes qui balaient le champ en diagonale + frisson de pointe
      float wind = uTime * 1.4;
      float wave = sin(iPos.x * 0.13 + iPos.z * 0.10 + wind + vRnd * 6.283)
                 + 0.5 * sin(iPos.x * 0.05 - iPos.z * 0.08 + wind * 0.6);
      float flutter = sin(uTime * 7.0 + vRnd * 30.0) * 0.25;
      float bend = (wave * 0.20 + flutter * 0.06) * vH * vH;    // la base reste plantée
      transformed.x += bend;
      transformed.z += 0.6 * bend;
      transformed.y -= abs(bend) * 0.4;`);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying float vH;\nvarying float vRnd;\nvarying float vDry;')
    .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
      // Prairie multi-teintes : chaque brin tire vers le vert vif, l'olive ou
      // la paille dorée - la masse chatoie au lieu d'être un aplat vert.
      vec3 root  = vec3(0.15, 0.29, 0.08);
      vec3 lush  = vec3(0.50, 0.73, 0.24);
      vec3 olive = vec3(0.67, 0.71, 0.24);
      vec3 straw = vec3(0.85, 0.68, 0.28);
      float tSel = fract(vRnd * 2.7 + vDry * 1.3);
      vec3 tip = tSel < 0.42 ? lush : (tSel < 0.72 ? olive : straw);
      tip = mix(tip, straw, vDry * 0.6);                       // plaques sèches marquées
      vec3 gcol = mix(root, tip, vH * vH);
      gcol *= 0.68 + 0.55 * vRnd;                              // fort contraste clair / sombre
      diffuseColor.rgb *= gcol;`)
    // Le rétroéclairage ne concerne que le haut du brin (les pointes rayonnent)
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance *= vH * vH * (0.5 + 0.8 * vRnd);');
};

// Fait avancer l'animation de vent de l'herbe ET des céréales (boucle de jeu)
export function updateGrass(t) {
  grassMat.userData.uTime.value = t;
  wheatMat.userData.uTime.value = t;
}

// Herbe d'un chunk : mesh instancié autonome, seedé sur (cx,cz) → l'herbe
// repousse identique quand on revient sur une zone dépop.
function buildGrassChunk(cx, cz) {
  if (!showGrass) return null; // herbe désactivée dans les paramètres
  const originX = cx * CHUNK_SIZE;
  const originZ = cz * CHUNK_SIZE;
  const rng = mulberry32((cx * 73856093) ^ (cz * 19349663) ^ 0x9e3779b9);
  const im = new THREE.InstancedMesh(bladeGeo, grassMat, GRASS_MAX);
  const dummy = new THREE.Object3D();
  let gi = 0;
  const n = Math.floor(CHUNK_SIZE / GRASS_STEP);
  const x0 = originX - CHUNK_SIZE / 2;
  const z0 = originZ - CHUNK_SIZE / 2;
  for (let ix = 0; ix < n && gi < GRASS_MAX; ix++) {
    for (let iz = 0; iz < n && gi < GRASS_MAX; iz++) {
      const wx = x0 + (ix + rng()) * GRASS_STEP;
      const wz = z0 + (iz + rng()) * GRASS_STEP;
      if (roadDist(wx, wz) < TRAIL_HALF + 0.5) continue;   // pas sur la piste
      if (scorchAt && scorchAt(wx, wz) > 0.5) continue;    // l'herbe brûlée ne repousse pas
      const density = forestDensity(wx, wz);
      if (density > 0.55) continue;                        // pas sous la futaie dense
      if (density > 0.2 && rng() < (density - 0.2) * 2.2) continue; // se raréfie en lisière
      const m = mountainness(wx, wz);
      const farm = farmness(wx, wz, m);
      // Cultures : seules les prairies de fauche gardent un tapis d'herbe
      if (farm > 0.35 && fieldPatch(wx, wz) !== 2) continue;
      const h = heightAt(wx, wz);
      if (h > 54 || h < -1) continue;                      // pas d'herbe en altitude
      if (Math.abs(heightAt(wx + 0.9, wz) - h) > 0.85) continue; // ni sur les talus/parois
      dummy.position.set(wx, h - 0.03, wz);
      dummy.rotation.set(0, rng() * Math.PI, 0);
      const s = 0.8 + rng() * 1.0;
      dummy.scale.set(s, s * (0.6 + rng() * 1.1), s); // forte variation de hauteur
      dummy.updateMatrix();
      im.setMatrixAt(gi++, dummy.matrix);
    }
  }
  if (gi === 0) { im.dispose(); return null; }
  im.count = gi;
  im.castShadow = false;
  im.receiveShadow = false;
  im.frustumCulled = true;
  return im;
}
const GRASS_STEP = 0.37;
const GRASS_MAX = 47000; // couvre un chunk entièrement herbeux sans rognage
const scorchCol = new THREE.Color(); // tampon du fondu vers la cendre
const TRUNKY_GEOS = new Set([trunkGeo, stumpGeo, logGeo]); // carbonisés en « bois », pas en « feuillage »
// Ce qui DISPARAÎT en brûlant (ne noircit pas) : le feuillage des arbres (les
// troncs restent, calcinés → forêt de piquets noirs), les buissons, et les
// cultures rases (blé, jeunes pousses). Il ne reste que le sol cendré + les fûts.
const VANISH_GEOS = new Set([pineGeo, blobGeo, bushGeo, wheatGeo, sproutGeo]);
const ZERO_MAT = new THREE.Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

const cWhite = new THREE.Color('#ffffff');

// vegOut : si fourni, enregistre mesh + positions des instances pour que le
// feu puisse noircir la végétation d'un chunk déjà chargé (voir scorch()).
// La couleur est TOUJOURS posée : un setColorAt tardif sur un buffer créé à
// la volée laisserait les autres instances à noir.
function addInstances(group, geo, mat, items, shadow, vegOut) {
  if (items.length === 0) return;
  const im = new THREE.InstancedMesh(geo, mat, items.length);
  for (let i = 0; i < items.length; i++) {
    im.setMatrixAt(i, items[i].m);
    im.setColorAt(i, items[i].c || cWhite);
  }
  im.castShadow = shadow;
  group.add(im);
  if (vegOut) {
    const xs = new Float32Array(items.length);
    const zs = new Float32Array(items.length);
    for (let i = 0; i < items.length; i++) {
      xs[i] = items[i].m.elements[12];
      zs[i] = items[i].m.elements[14];
    }
    vegOut.push({ im, xs, zs });
  }
}

function buildChunk(cx, cz) {
  const group = new THREE.Group();
  const colliders = [];
  const originX = cx * CHUNK_SIZE;
  const originZ = cz * CHUNK_SIZE;

  const geo = new THREE.PlaneGeometry(CHUNK_SIZE, CHUNK_SIZE, SEGMENTS, SEGMENTS);
  geo.rotateX(-Math.PI / 2);

  const pos = geo.attributes.position;
  const rng = mulberry32((cx * 73856093) ^ (cz * 19349663) ^ 0x5f3759df);

  for (let i = 0; i < pos.count; i++) {
    const wx = originX + pos.getX(i);
    const wz = originZ + pos.getZ(i);
    let y = heightAt(wx, wz);
    // Jupe sous le ruban de piste : la grille du sol (~1,7 m) ne résout pas
    // les ornières/bourrelets fins - sans ça, ses gros triangles percent le
    // ruban par endroits et font des taches sombres sur la route.
    const dRoad = roadDist(wx, wz);
    if (dRoad < RIBBON_HALF + 0.5) {
      y -= 0.3 * (1 - smoothstep(RIBBON_HALF - 1.5, RIBBON_HALF + 0.5, dRoad));
    }
    pos.setY(i, y);
  }
  geo.computeVertexNormals();

  const normals = geo.attributes.normal;
  const colors = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const c = vertexColor(
      originX + pos.getX(i), originZ + pos.getZ(i),
      pos.getY(i), normals.getY(i), rng()
    );
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const mesh = new THREE.Mesh(geo, terrainMat);
  mesh.position.set(originX, 0, originZ);
  mesh.receiveShadow = true;
  group.add(mesh);

  buildTrail(originX, originZ, group);

  // --- Végétation et props, pilotés par le biome local ---
  const trunks = [], pines = [], blobs = [], bushes = [], rocks = [], bales = [];
  const wheats = [], sprouts = [], stumps = [], logs = [];
  const dummy = new THREE.Object3D();

  for (let i = 0; i < 300; i++) {
    const wx = originX + (rng() - 0.5) * CHUNK_SIZE;
    const wz = originZ + (rng() - 0.5) * CHUNK_SIZE;
    const d = roadDist(wx, wz);
    if (d < TRAIL_HALF + 2.4) continue; // les arbres frôlent le bord de piste, pas la piste
    const m = mountainness(wx, wz);
    const farm = farmness(wx, wz, m);
    const density = forestDensity(wx, wz);
    const h = heightAt(wx, wz);
    if (h < -1) continue;
    const treeline = treelineAt(wx, wz);
    const n = normalAt(wx, wz);

    // Haute montagne : plus d'arbres - éboulis et gros blocs seulement
    if (h > treeline) {
      if (rng() < 0.2 + m * 0.2 && n.y > 0.55) {
        const s = 0.6 + rng() * 1.8;
        dummy.position.set(wx, h + 0.1 * s, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(s * (1 + rng() * 0.5), s * 0.7, s);
        dummy.updateMatrix();
        rocks.push({ m: dummy.matrix.clone(), c: ROCK_COLORS[Math.floor(rng() * ROCK_COLORS.length)] });
      }
      continue;
    }

    // Probabilité d'arbre selon le pays : forêt dense continue, bosquets épars
    // en campagne ouverte, arbres isolés rarissimes au milieu des cultures
    let pTree = density * 0.92;
    pTree = Math.max(pTree, 0.05 * (1 - farm));
    if (farm > 0.4) pTree = 0.015;
    pTree *= smoothstep(treeline, treeline - 14, h); // la forêt s'éclaircit vers la treeline

    if (rng() < pTree) {
      if (n.y < 0.8) continue; // pas d'arbres sur les parois ni les talus raides
      dummy.position.set(wx, h - 0.1, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      // Conifères en montagne et en altitude, feuillus en plaine
      const pineFrac = Math.min(0.95, 0.3 + m * 0.55 + Math.max(0, h / treeline) * 0.35);
      if (rng() < pineFrac) {
        const s = 0.85 + rng() * 0.9;
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        trunks.push({ m: dummy.matrix.clone() });
        pines.push({ m: dummy.matrix.clone(), c: vary(rng, PINE_COLORS[Math.floor(rng() * PINE_COLORS.length)]) });
        colliders.push({ x: wx, z: wz, r: 0.5 * s });
      } else {
        const s = 0.7 + rng() * 1.0;
        dummy.scale.set(s, s * (0.85 + rng() * 0.4), s);
        dummy.updateMatrix();
        trunks.push({ m: dummy.matrix.clone() });
        blobs.push({ m: dummy.matrix.clone(), c: vary(rng, BLOB_COLORS[Math.floor(rng() * BLOB_COLORS.length)]) });
        colliders.push({ x: wx, z: wz, r: 0.4 * s });
      }
      continue;
    }

    // Sous-bois et rochers épars
    const r = rng();
    if (r < 0.05 + m * 0.12) {
      const s = 0.4 + rng() * 0.9;
      dummy.position.set(wx, h + 0.15 * s, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s * (1 + rng() * 0.5), s * 0.7, s);
      dummy.updateMatrix();
      rocks.push({ m: dummy.matrix.clone(), c: ROCK_COLORS[Math.floor(rng() * ROCK_COLORS.length)] });
    } else if (r < 0.12 && density > 0.15 && n.y > 0.8) {
      const s = 0.6 + rng() * 1.0;
      dummy.position.set(wx, h - 0.05, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      bushes.push({ m: dummy.matrix.clone(), c: BUSH_COLORS[Math.floor(rng() * BUSH_COLORS.length)] });
    } else if (r < 0.155 && density > 0.2 && n.y > 0.85) {
      // Bois mort du sous-bois : souches de coupe et troncs tombés
      const c = DEADWOOD_COLORS[Math.floor(rng() * DEADWOOD_COLORS.length)];
      if (rng() < 0.6) {
        const s = 0.7 + rng() * 0.8;
        dummy.position.set(wx, h - 0.05, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(s, s * (0.8 + rng() * 0.5), s);
        dummy.updateMatrix();
        stumps.push({ m: dummy.matrix.clone(), c });
      } else {
        const s = 0.8 + rng() * 0.6;
        dummy.position.set(wx, h + 0.05, wz);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        logs.push({ m: dummy.matrix.clone(), c });
      }
    }
  }

  // --- Cultures en 3D : rangs de céréales, lignes de semis, haies bocagères ---
  // Grille fine sur le chunk : les épis s'alignent sur les rangs peints au sol
  // (même formule que fieldColor) et les haies suivent les limites réelles du
  // parcellaire, détectées en comparant la parcelle de deux points voisins.
  {
    const fn = 69;
    const FSTEP = CHUNK_SIZE / fn;
    const x0 = originX - CHUNK_SIZE / 2;
    const z0 = originZ - CHUNK_SIZE / 2;
    const qAt = (wx, wz) => (farmness(wx, wz) > 0.42 ? fieldPatch(wx, wz) : -1);
    // Colonne fantôme à l'ouest du chunk : les haies ne s'arrêtent pas aux seams
    const qPrevCol = new Int8Array(fn);
    for (let iz = 0; iz < fn; iz++) qPrevCol[iz] = qAt(x0 - 0.5 * FSTEP, z0 + (iz + 0.5) * FSTEP);
    for (let ix = 0; ix < fn; ix++) {
      const wx = x0 + (ix + 0.5) * FSTEP;
      let qPrev = qAt(wx, z0 - 0.5 * FSTEP); // voisin fantôme au sud
      for (let iz = 0; iz < fn; iz++) {
        const wz = z0 + (iz + 0.5) * FSTEP;
        const q = qAt(wx, wz);
        const qW = qPrevCol[iz], qS = qPrev;
        qPrevCol[iz] = q;
        qPrev = q;
        if (q < 0) continue;
        if (roadDist(wx, wz) < TRAIL_HALF + 2) continue;
        // Limite de parcelle → haie (buissons serrés, arbre de haie parfois)
        if ((qW >= 0 && qW !== q) || (qS >= 0 && qS !== q)) {
          if (rng() < 0.55) {
            const h = heightAt(wx, wz);
            if (rng() < 0.07) { // arbre de haie
              dummy.position.set(wx, h - 0.1, wz);
              dummy.rotation.set(0, rng() * Math.PI * 2, 0);
              const s = 0.8 + rng() * 0.7;
              dummy.scale.set(s, s * (0.9 + rng() * 0.3), s);
              dummy.updateMatrix();
              trunks.push({ m: dummy.matrix.clone() });
              blobs.push({ m: dummy.matrix.clone(), c: vary(rng, BLOB_COLORS[Math.floor(rng() * BLOB_COLORS.length)]) });
              colliders.push({ x: wx, z: wz, r: 0.4 * s });
            } else {
              dummy.position.set(wx + (rng() - 0.5) * 0.5, h - 0.12, wz + (rng() - 0.5) * 0.5);
              dummy.rotation.set(0, rng() * Math.PI * 2, 0);
              const s = 0.9 + rng() * 0.8;
              dummy.scale.set(s * 1.15, s * (0.75 + rng() * 0.35), s * 1.15);
              dummy.updateMatrix();
              bushes.push({ m: dummy.matrix.clone(), c: BUSH_COLORS[Math.floor(rng() * BUSH_COLORS.length)] });
            }
          }
          continue;
        }
        // Intérieur de parcelle : cultures plantées sur la crête des rangs
        if (q === 0 || q === 4) { // céréales sur pied (blé, avoine)
          const a = q * 0.9 + 0.35;
          const ca = Math.cos(a), sa = Math.sin(a);
          // Rangs serrés et larges : un vrai champ plein, pas des épis épars
          if (Math.sin((wx * ca + wz * sa) * 1.5) < -0.25) continue;
          if (rng() < 0.08) continue; // rares trous dans les rangs
          const jr = (rng() - 0.5) * 0.9; // glissement le long du rang
          const px = wx - sa * jr, pz = wz + ca * jr;
          dummy.position.set(px, heightAt(px, pz) - 0.03, pz);
          dummy.rotation.set(0, rng() * Math.PI * 2, 0);
          const s = 0.95 + rng() * 0.45;
          dummy.scale.set(s, s * (0.95 + rng() * 0.35), s);
          dummy.updateMatrix();
          const pal = q === 0 ? STRAW_COLORS : OAT_COLORS;
          wheats.push({ m: dummy.matrix.clone(), c: pal[Math.floor(rng() * pal.length)] });
        } else if (q === 1) { // jeunes pousses : rangs serrés = tapis tendre
          const ca = Math.cos(1.25), sa = Math.sin(1.25);
          if (Math.sin((wx * ca + wz * sa) * 1.6) < -0.35) continue;
          if (rng() < 0.06) continue;
          const jr = (rng() - 0.5) * 0.9;
          const px = wx - sa * jr, pz = wz + ca * jr;
          dummy.position.set(px, heightAt(px, pz) - 0.02, pz);
          dummy.rotation.set(0, rng() * Math.PI * 2, 0);
          const s = 0.55 + rng() * 0.45;
          dummy.scale.set(s, s * (0.8 + rng() * 0.4), s);
          dummy.updateMatrix();
          sprouts.push({ m: dummy.matrix.clone(), c: SPROUT_COLORS[Math.floor(rng() * SPROUT_COLORS.length)] });
        }
        // q === 2 (prairie) : tapis d'herbe animé ; q === 3 (labour) : bottes
      }
    }
  }

  // Bottes de foin et de paille sur les parcelles moissonnées/labourées
  for (let i = 0; i < 10; i++) {
    const wx = originX + (rng() - 0.5) * CHUNK_SIZE;
    const wz = originZ + (rng() - 0.5) * CHUNK_SIZE;
    if (farmness(wx, wz) < 0.55) continue;
    if (fieldPatch(wx, wz) !== 3) continue;
    if (roadDist(wx, wz) < TRAIL_HALF + 3) continue;
    const h = heightAt(wx, wz);
    if (normalAt(wx, wz).y < 0.92) continue;
    dummy.position.set(wx, h - 0.05, wz);
    dummy.rotation.set(0, rng() * Math.PI, 0);
    const s = 0.85 + rng() * 0.3;
    dummy.scale.setScalar(s);
    dummy.updateMatrix();
    bales.push({ m: dummy.matrix.clone(), c: STRAW_COLORS[Math.floor(rng() * STRAW_COLORS.length)] });
  }

  // Cailloux et touffes d'herbe le long de la piste : elle vit avec le paysage
  for (let i = 0; i < 50; i++) {
    const wz = originZ + (rng() - 0.5) * CHUNK_SIZE;
    const rx = roadCenterX(wz);
    if (rx < originX - CHUNK_SIZE / 2 - 4 || rx > originX + CHUNK_SIZE / 2 + 4) continue;
    const side = rng() < 0.5 ? -1 : 1;
    if (rng() < 0.55) { // caillou en bord (parfois sur le bord même) de piste
      const wx = rx + side * (TRAIL_HALF - 0.6 + rng() * 3.2);
      const s = 0.07 + rng() * 0.17;
      dummy.position.set(wx, heightAt(wx, wz) + s * 0.25, wz);
      dummy.rotation.set(rng() * Math.PI, rng() * Math.PI, 0);
      dummy.scale.set(s * (1 + rng() * 0.6), s * 0.7, s * (1 + rng() * 0.4));
      dummy.updateMatrix();
      rocks.push({ m: dummy.matrix.clone(), c: ROCK_COLORS[Math.floor(rng() * ROCK_COLORS.length)] });
    } else { // touffe d'herbe qui mord sur le bord
      const wx = rx + side * (TRAIL_HALF + 0.2 + rng() * 1.8);
      const s = 0.16 + rng() * 0.2;
      dummy.position.set(wx, heightAt(wx, wz) - 0.04, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s, s * (0.7 + rng() * 0.5), s);
      dummy.updateMatrix();
      bushes.push({ m: dummy.matrix.clone(), c: BUSH_COLORS[Math.floor(rng() * BUSH_COLORS.length)] });
    }
  }

  // Décoration de prairie : remplit les prés ouverts à toute distance -
  // mais pas les cultures (un champ semé reste net) ni la haute montagne.
  for (let i = 0; i < 150; i++) {
    const wx = originX + (rng() - 0.5) * CHUNK_SIZE;
    const wz = originZ + (rng() - 0.5) * CHUNK_SIZE;
    if (roadDist(wx, wz) < TRAIL_HALF + 1.6) continue;
    if (forestDensity(wx, wz) > 0.25) continue;
    const farm = farmness(wx, wz);
    if (farm > 0.35 && rng() < farm * 1.2) continue;
    const h = heightAt(wx, wz);
    if (h > 50 || h < -1) continue;
    if (normalAt(wx, wz).y < 0.85) continue;
    const r = rng();
    if (r < 0.62) { // touffe d'herbe / petit buisson rond
      const s = 0.4 + rng() * 0.8;
      dummy.position.set(wx, h - 0.05, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s, s * (0.7 + rng() * 0.6), s);
      dummy.updateMatrix();
      bushes.push({ m: dummy.matrix.clone(), c: BUSH_COLORS[Math.floor(rng() * BUSH_COLORS.length)] });
    } else if (r >= 0.9) { // petit rocher moussu
      const s = 0.3 + rng() * 0.6;
      dummy.position.set(wx, h + 0.1 * s, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s * (1 + rng() * 0.4), s * 0.7, s);
      dummy.updateMatrix();
      rocks.push({ m: dummy.matrix.clone(), c: ROCK_COLORS[Math.floor(rng() * ROCK_COLORS.length)] });
    }
  }

  // Zones incendiées : au rebuild, la végétation repousse… carbonisée. Passe
  // APRÈS toutes les plantations pour ne pas décaler la consommation du rng
  // (les positions restent identiques, seule la couleur change).
  if (scorchAt) {
    const charify = (arr, col) => {
      for (const it of arr) {
        if (scorchAt(it.m.elements[12], it.m.elements[14]) > 0.5) it.c = col;
      }
    };
    // Seul le bois calciné reste (troncs, souches, chablis, bottes) ; le
    // feuillage et les buissons, eux, ne repoussent pas là où ça a brûlé.
    charify(trunks, cCharTrunk);
    charify(stumps, cCharTrunk);
    charify(logs, cCharTrunk);
    charify(bales, cCharVeg);
  }
  // Feuillage / buissons / cultures : là où ça a brûlé, ils ne repoussent pas →
  // il ne reste que les fûts noirs dressés sur un sol cendré (forêt calcinée).
  const burned = (it) => scorchAt(it.m.elements[12], it.m.elements[14]) > 0.5;
  const cut = (arr) => (scorchAt ? arr.filter((it) => !burned(it)) : arr);
  const pinesLive = cut(pines), blobsLive = cut(blobs), bushesLive = cut(bushes);
  const wheatsLive = cut(wheats), sproutsLive = cut(sprouts);

  const veg = []; // végétation noircissable par le feu (les rochers, non)
  addInstances(group, trunkGeo, trunkMat, trunks, true, veg);
  addInstances(group, pineGeo, leafMat, pinesLive, true, veg);
  addInstances(group, blobGeo, leafMat, blobsLive, true, veg);
  addInstances(group, bushGeo, leafMat, bushesLive, false, veg);
  addInstances(group, rockGeo, rockMat, rocks, true);
  addInstances(group, baleGeo, baleMat, bales, true, veg);
  if (showWheat) addInstances(group, wheatGeo, wheatMat, wheatsLive, false, veg);
  addInstances(group, sproutGeo, leafMat, sproutsLive, false, veg);
  addInstances(group, stumpGeo, deadMat, stumps, true, veg);
  addInstances(group, logGeo, deadMat, logs, true, veg);

  return { group, colliders, ground: mesh, veg, ox: originX, oz: originZ };
}

// Rayon d'herbe autour du joueur (en chunks) - bien plus court que la vue :
// l'herbe ne vit que dans un disque proche, le frustum culling fait le reste.
const GRASS_RADIUS = 2;

export class ChunkManager {
  constructor(scene) {
    this.scene = scene;
    this.chunks = new Map();
    this.pending = [];
    this.grass = new Map();       // key -> InstancedMesh | null (null = zone sans herbe)
    this.grassPending = [];
    this.grassShown = true;
  }

  // Masque/affiche l'herbe déjà construite (vue aérienne : les brins
  // subpixels scintillaient comme des flashs avec le sharpen + bloom -
  // et de 215 m on ne les voit de toute façon pas)
  setGrassShown(v) {
    if (this.grassShown === v) return;
    this.grassShown = v;
    for (const m of this.grass.values()) {
      if (m) m.visible = v;
    }
  }

  // Carbonise une zone chargée : sol fondu vers la cendre, végétation
  // noircie, herbe rasée. Les chunks non chargés récupéreront le même état à
  // la reconstruction via la source scorchAt - appelé par le feu à chaque
  // embrasement de cellule, le front laisse sa trace en temps réel.
  scorch(x, z, r) {
    const r2 = r * r;
    const cx0 = Math.round((x - r) / CHUNK_SIZE), cx1 = Math.round((x + r) / CHUNK_SIZE);
    const cz0 = Math.round((z - r) / CHUNK_SIZE), cz1 = Math.round((z + r) / CHUNK_SIZE);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = `${cx},${cz}`;
        const entry = this.chunks.get(key);
        if (entry) {
          // Sol : fondu vers la cendre avec un bord adouci qui déborde un peu
          const pos = entry.ground.geometry.attributes.position;
          const col = entry.ground.geometry.attributes.color;
          let touched = false;
          for (let i = 0; i < pos.count; i++) {
            const dx = entry.ox + pos.getX(i) - x;
            const dz = entry.oz + pos.getZ(i) - z;
            const d2 = dx * dx + dz * dz;
            if (d2 > r2 * 1.8) continue;
            const f = 0.85 * (1 - smoothstep(r2 * 0.5, r2 * 1.8, d2));
            if (f <= 0.02) continue;
            scorchCol.setRGB(col.getX(i), col.getY(i), col.getZ(i)).lerp(cChar, f);
            col.setXYZ(i, scorchCol.r, scorchCol.g, scorchCol.b);
            touched = true;
          }
          if (touched) col.needsUpdate = true;
          // Végétation instanciée : les troncs/souches/bottes noircissent, mais
          // le FEUILLAGE, les buissons et les cultures DISPARAISSENT (matrice à
          // zéro) → il ne reste que les fûts calcinés dressés.
          for (const v of entry.veg) {
            const vanish = VANISH_GEOS.has(v.im.geometry);
            let vt = false, mt = false;
            for (let i = 0; i < v.xs.length; i++) {
              const dx = v.xs[i] - x, dz = v.zs[i] - z;
              if (dx * dx + dz * dz > r2) continue;
              if (vanish) {
                v.im.setMatrixAt(i, ZERO_MAT);
                mt = true;
              } else {
                v.im.setColorAt(i, TRUNKY_GEOS.has(v.im.geometry) ? cCharTrunk : cCharVeg);
                vt = true;
              }
            }
            if (vt) v.im.instanceColor.needsUpdate = true;
            if (mt) v.im.instanceMatrix.needsUpdate = true;
          }
        }
        // Herbe : les brins dans le rayon sont écrasés (base de matrice à zéro)
        const gm = this.grass.get(key);
        if (gm) {
          const arr = gm.instanceMatrix.array;
          let gt = false;
          for (let i = 0; i < gm.count; i++) {
            const o = i * 16;
            const dx = arr[o + 12] - x, dz = arr[o + 14] - z;
            if (dx * dx + dz * dz > r2) continue;
            if (arr[o] === 0 && arr[o + 5] === 0) continue; // déjà rasé
            arr[o] = arr[o + 1] = arr[o + 2] = 0;
            arr[o + 4] = arr[o + 5] = arr[o + 6] = 0;
            arr[o + 8] = arr[o + 9] = arr[o + 10] = 0;
            gt = true;
          }
          if (gt) gm.instanceMatrix.needsUpdate = true;
        }
      }
    }
  }

  // Tranchée coupe-feu (équipe au sol) : bande de terre RETOURNÉE brune,
  // herbe/buissons/cultures arrachés - même mécanique que scorch() mais vers
  // la terre fraîche, et les troncs ne sont PAS touchés (on creuse, on ne
  // brûle pas). Les chunks rechargés retrouvent l'état via scorchAt (>= 2).
  dig(x, z, r) {
    const r2 = r * r;
    const cx0 = Math.round((x - r) / CHUNK_SIZE), cx1 = Math.round((x + r) / CHUNK_SIZE);
    const cz0 = Math.round((z - r) / CHUNK_SIZE), cz1 = Math.round((z + r) / CHUNK_SIZE);
    for (let cx = cx0; cx <= cx1; cx++) {
      for (let cz = cz0; cz <= cz1; cz++) {
        const key = `${cx},${cz}`;
        const entry = this.chunks.get(key);
        if (entry) {
          // Sol : fondu vers la terre retournée, bord un peu adouci
          const pos = entry.ground.geometry.attributes.position;
          const col = entry.ground.geometry.attributes.color;
          let touched = false;
          for (let i = 0; i < pos.count; i++) {
            const dx = entry.ox + pos.getX(i) - x;
            const dz = entry.oz + pos.getZ(i) - z;
            const d2 = dx * dx + dz * dz;
            if (d2 > r2 * 1.6) continue;
            const f = 0.9 * (1 - smoothstep(r2 * 0.4, r2 * 1.6, d2));
            if (f <= 0.02) continue;
            scorchCol.setRGB(col.getX(i), col.getY(i), col.getZ(i)).lerp(cDug, f);
            col.setXYZ(i, scorchCol.r, scorchCol.g, scorchCol.b);
            touched = true;
          }
          if (touched) col.needsUpdate = true;
          // Végétation LÉGÈRE arrachée (feuillage, buissons, cultures) -
          // les fûts restent debout
          for (const v of entry.veg) {
            if (!VANISH_GEOS.has(v.im.geometry)) continue;
            let mt = false;
            for (let i = 0; i < v.xs.length; i++) {
              const dx = v.xs[i] - x, dz = v.zs[i] - z;
              if (dx * dx + dz * dz > r2) continue;
              v.im.setMatrixAt(i, ZERO_MAT);
              mt = true;
            }
            if (mt) v.im.instanceMatrix.needsUpdate = true;
          }
        }
        // Herbe rasée (mêmes règles que scorch)
        const gm = this.grass.get(key);
        if (gm) {
          const arr = gm.instanceMatrix.array;
          let gt = false;
          for (let i = 0; i < gm.count; i++) {
            const o = i * 16;
            const dx = arr[o + 12] - x, dz = arr[o + 14] - z;
            if (dx * dx + dz * dz > r2) continue;
            if (arr[o] === 0 && arr[o + 5] === 0) continue;
            arr[o] = arr[o + 1] = arr[o + 2] = 0;
            arr[o + 4] = arr[o + 5] = arr[o + 6] = 0;
            arr[o + 8] = arr[o + 9] = arr[o + 10] = 0;
            gt = true;
          }
          if (gt) gm.instanceMatrix.needsUpdate = true;
        }
      }
    }
  }

  // Vide tout le terrain chargé : les chunks et l'herbe se reconstruiront au
  // prochain update() avec les nouveaux réglages (bascule herbe/blé, respawn)
  refresh() {
    for (const [, entry] of this.chunks) {
      this.scene.remove(entry.group);
      entry.group.traverse((obj) => {
        if (obj.isInstancedMesh) obj.dispose();
        else if (obj.isMesh && !SHARED_GEOS.has(obj.geometry)) obj.geometry.dispose();
      });
    }
    this.chunks.clear();
    this.pending.length = 0;
    for (const [, mesh] of this.grass) if (mesh) { this.scene.remove(mesh); mesh.dispose(); }
    this.grass.clear();
    this.grassPending.length = 0;
  }

  // Appelle cb(collider) pour tous les obstacles proches de (x, z)
  forEachColliderNear(x, z, cb) {
    const ccx = Math.round(x / CHUNK_SIZE);
    const ccz = Math.round(z / CHUNK_SIZE);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        const entry = this.chunks.get(`${ccx + dx},${ccz + dz}`);
        if (!entry) continue;
        for (const c of entry.colliders) cb(c);
      }
    }
  }

  update(x, z, budget = 2) {
    const budgetStart = budget;
    const ccx = Math.round(x / CHUNK_SIZE);
    const ccz = Math.round(z / CHUNK_SIZE);

    const wanted = new Set();
    for (let dx = -VIEW_RADIUS; dx <= VIEW_RADIUS; dx++) {
      for (let dz = -VIEW_RADIUS; dz <= VIEW_RADIUS; dz++) {
        if (dx * dx + dz * dz > (VIEW_RADIUS + 0.5) ** 2) continue;
        const key = `${ccx + dx},${ccz + dz}`;
        wanted.add(key);
        if (!this.chunks.has(key) && !this.pending.includes(key)) {
          this.pending.push(key);
        }
      }
    }

    this.pending.sort((a, b) => {
      const [ax, az] = a.split(',').map(Number);
      const [bx, bz] = b.split(',').map(Number);
      return ((ax - ccx) ** 2 + (az - ccz) ** 2) - ((bx - ccx) ** 2 + (bz - ccz) ** 2);
    });
    while (budget-- > 0 && this.pending.length > 0) {
      const key = this.pending.shift();
      if (this.chunks.has(key) || !wanted.has(key)) continue;
      const [cx, cz] = key.split(',').map(Number);
      const entry = buildChunk(cx, cz);
      this.chunks.set(key, entry);
      this.scene.add(entry.group);
      // Chunk 100 % statique : matrices composées UNE fois puis figées.
      // Sans ça, updateMatrixWorld recompose ~10 meshes × 121 chunks à
      // CHAQUE frame pour des objets qui ne bougent jamais (le feu ne touche
      // que les attributs d'instance et la géométrie, pas les transforms).
      entry.group.updateWorldMatrix(false, true);
      entry.group.traverse((o) => { o.matrixAutoUpdate = false; });
    }

    for (const [key, entry] of this.chunks) {
      if (!wanted.has(key)) {
        this.scene.remove(entry.group);
        entry.group.traverse((obj) => {
          if (obj.isInstancedMesh) obj.dispose();
          else if (obj.isMesh && !SHARED_GEOS.has(obj.geometry)) obj.geometry.dispose();
        });
        this.chunks.delete(key);
      }
    }
    this.pending = this.pending.filter((k) => wanted.has(k));

    // --- Herbe : disque serré autour du joueur, sur les chunks déjà chargés ---
    const grassWanted = new Set();
    for (let dx = -GRASS_RADIUS; dx <= GRASS_RADIUS; dx++) {
      for (let dz = -GRASS_RADIUS; dz <= GRASS_RADIUS; dz++) {
        if (dx * dx + dz * dz > (GRASS_RADIUS + 0.5) ** 2) continue;
        const key = `${ccx + dx},${ccz + dz}`;
        if (this.chunks.has(key) && !this.grass.has(key) && !this.grassPending.includes(key)) {
          this.grassPending.push(key);
        }
        grassWanted.add(key);
      }
    }
    this.grassPending.sort((a, b) => {
      const [ax, az] = a.split(',').map(Number);
      const [bx, bz] = b.split(',').map(Number);
      return ((ax - ccx) ** 2 + (az - ccz) ** 2) - ((bx - ccx) ** 2 + (bz - ccz) ** 2);
    });
    let gbudget = budgetStart;
    while (gbudget-- > 0 && this.grassPending.length > 0) {
      const key = this.grassPending.shift();
      if (this.grass.has(key) || !grassWanted.has(key) || !this.chunks.has(key)) continue;
      const [cx, cz] = key.split(',').map(Number);
      const mesh = buildGrassChunk(cx, cz);
      this.grass.set(key, mesh); // peut être null (zone sans herbe : pas de rebuild)
      if (mesh) {
        mesh.visible = this.grassShown;
        this.scene.add(mesh);
        mesh.updateWorldMatrix(false, false); // statique, comme les chunks
        mesh.matrixAutoUpdate = false;
      }
    }

    for (const [key, mesh] of this.grass) {
      if (!grassWanted.has(key)) {
        if (mesh) { this.scene.remove(mesh); mesh.dispose(); }
        this.grass.delete(key);
      }
    }
    this.grassPending = this.grassPending.filter((k) => grassWanted.has(k) && !this.grass.has(k));
  }
}
