import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SimplexNoise, mulberry32 } from './noise.js';
import { addFireGlow } from './firefield.js';
import { FOG_RES } from './stylize.js';

const CHUNK_SIZE = 80;
const SEGMENTS = 48;
const VIEW_RADIUS = 5;

export const TRAIL_HALF = 3.2; // demi-largeur du chemin de terre
const SHOULDER = 10;
const RIBBON_HALF = TRAIL_HALF + 3.4; // le ruban de piste s'étend jusque dans l'herbe
const ROAD_SINK = 0.5;                // la piste est affaissée sous le niveau de l'herbe
export const WATER_LEVEL = -5;

const noise = new SimplexNoise(20260705);

let showGrass = true;
let showWheat = true;
export function setVegVisible(grass, wheat) { showGrass = grass; showWheat = wheat; }

let scorchAt = null;
export function setScorchSource(fn) { scorchAt = fn; }

function smoothstep(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}


export function mountainness(x, z) {
  return smoothstep(0.1, 0.58, noise.noise2D(x * 0.00022 + 40, z * 0.00022));
}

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
// Répartition des cultures. ATTENTION au piège corrigé ici : découper le bruit
// en CINQ TRANCHES ÉGALES ne donne pas cinq cultures également fréquentes. Un
// bruit se concentre autour de sa moyenne, donc la tranche CENTRALE rafle
// l'essentiel — et c'était la prairie, qui occupait 41 % des terres. Les champs
// de céréales, rejetés aux extrémités de la distribution, étaient minoritaires :
// d'où des campagnes vertes au lieu de dorées.
// Les seuils ci-dessous sont donc posés sur la distribution RÉELLE, avec le blé
// au centre. Ordre : 0 blé, 1 semis, 2 prairie, 3 labour, 4 avoine.
// UNE SEULE bande contiguë par culture. Une culture répartie en deux bandes de
// part et d'autre du blé cerclait chaque champ d'un anneau de la même culture :
// labour -> semis -> prairie -> avoine -> BLÉ -> avoine -> prairie. Les
// parcelles bavaient les unes dans les autres au lieu d'être des blocs nets.
// Le blé occupe le CENTRE de la distribution, là où le bruit passe le plus de
// temps : c'est ce qui lui donne la part dominante.
// Seuils posés sur les QUANTILES MESURÉS de v (échantillonnage de 12 km de côté),
// pas au jugé. Les précédents donnaient blé 29,5 % contre 14,1 % à la prairie :
// le blé pesait deux fois une culture ordinaire, et comme il est doré, haut et
// ondulant, il pesait encore plus à l'œil que sur le papier. Il garde le CENTRE
// de la distribution — c'est ce qui lui donne des parcelles d'un seul tenant
// plutôt que des rubans — mais sa bande est resserrée pour le ramener au rang
// des autres. La surface récupérée va surtout à la prairie, la plus sacrifiée.
// Parts visées : labour 20, semis 19, blé 18, avoine 19, prairie 24.
const FIELD_BANDS = [
  [0.269, 3],  // labour
  [0.413, 1],  // jeunes semis
  [0.550, 0],  // blé
  [0.703, 4],  // avoine
  [1.01, 2],   // prairie
];
export function fieldPatch(x, z) {
  const p = noise.noise2D(x * 0.0026 + 21, z * 0.0026)
          + noise.noise2D(x * 0.011 + 3, z * 0.011) * 0.22; // bords de parcelle irréguliers
  const v = Math.min(1, Math.max(0, p * 0.5 + 0.5));
  for (const [lim, q] of FIELD_BANDS) if (v < lim) return q;
  return 2;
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

// ================================ LACS ======================================
// Lacs procéduraux, et RARES. Le monde est pavé de cellules de 1,1 km ; une
// cellule sur deux environ tire un lac, qui doit encore passer les vetos
// (jamais en montagne, jamais sur un versant, jamais à cheval sur la piste).
// On en croise donc un tous les deux kilomètres et quelque, pas à tous les
// coins de champ.
//
// Astuce qui rend tout ça abordable : le centre est tiré dans les 25-75 % de
// sa cellule et l'emprise totale (berge comprise) plafonne à 220 m, donc un
// lac ne DÉBORDE JAMAIS de sa cellule. Une requête ne consulte qu'une seule
// cellule - c'est ce qui permet d'appeler lakeQuery() depuis heightAt(), qui
// est lui-même appelé pour chaque sommet de sol, chaque brin d'herbe et chaque
// contact de roue.

const LCELL = 950;
const INV_LCELL = 1 / LCELL;
const LAKE_RMIN = 52, LAKE_RMAX = 104;   // rayon moyen du plan d'eau
const LAKE_LOBES = 1.41;                 // max de la somme des harmoniques
const LAKE_SHORE = 1.45;                 // emprise de la berge, en rayons

// Rayon du rivage dans la direction `ang` : trois harmoniques → un contour
// organique qui n'est jamais un cercle. Phases tirées à la création du lac.
export function lakeRadius(l, ang) {
  return l.r * (1 + 0.20 * Math.sin(3 * ang + l.p1)
                  + 0.13 * Math.sin(5 * ang + l.p2)
                  + 0.08 * Math.sin(7 * ang + l.p3));
}

function buildLake(iz, rng) {
  const cz = (iz + 0.25 + rng() * 0.5) * LCELL;
  const r = LAKE_RMIN + rng() * (LAKE_RMAX - LAKE_RMIN);
  const reach = r * LAKE_LOBES * LAKE_SHORE;
  // Un lac naît TOUJOURS au bord de la piste : sa rive se retrouve à 70-140 m
  // de la chaussée, bien dans le champ de vision. Un décor qu'on ne croise
  // jamais n'existe pas - et les lacs occupent de toute façon les fonds de
  // vallée, là même où la route passe. Le veto plus bas garde la route au sec.
  const cx = roadCenterX(cz) + (rng() < 0.5 ? -1 : 1) * (reach + 45 + rng() * 70);
  // Plaine et contreforts. On ne bannit pas la montagne d'office : un lac de
  // barrage dans une combe plate y est superbe - c'est le veto de versant, plus
  // bas, qui écarte les emplacements réellement penchés.
  if (mountainness(cx, cz) > 0.3) return null;
  // Veto piste : un lac à cheval sur la route lui couperait la chaussée. On
  // teste plusieurs z, l'axe de la piste serpentant sur la longueur du lac.
  for (let k = -2; k <= 2; k++) {
    if (Math.abs(roadCenterX(cz + (k / 2) * reach) - cx) < reach + 25) return null;
  }
  const l = { cx, cz, r, y: 0, depth: 3.2 + rng() * 2.4,
              p1: rng() * 6.283, p2: rng() * 6.283, p3: rng() * 6.283 };
  // Altitude du plan d'eau : sous le point le PLUS BAS de la ceinture qui
  // entoure le lac, mesurée sur le vrai relief (pas sa composante lisse). Un
  // niveau calé sur la moyenne laissait un quart des berges SOUS l'eau : le
  // lac se retrouvait perché sur une lèvre, prêt à se vider dans le champ.
  // Veto VERSANT sur la composante LISSE du relief : mesuré sur le terrain
  // bruité, l'écart intégrait ±1 m de micro-relief sur une couronne de 200 m
  // de large et dépassait le seuil presque partout - il rejetait les sites
  // plats aussi sûrement que les pentes.
  let clo = Infinity, chi = -Infinity;
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2, rr = lakeRadius(l, a) * 1.3;
    const e = terrainCoarse(cx + Math.cos(a) * rr, cz + Math.sin(a) * rr);
    if (e < clo) clo = e;
    if (e > chi) chi = e;
  }
  if (chi - clo > 9) return null;
  // Altitude du plan d'eau, elle, se cale sur le relief RÉEL : sous le point
  // le plus bas de la ceinture, pour que la rive soit partout hors de l'eau.
  let lo = Infinity;
  for (let k = 0; k < 20; k++) {
    const a = (k / 20) * Math.PI * 2;
    for (const uu of [1.12, 1.3, 1.5]) { // plusieurs couronnes : un creux entre
      const rr = lakeRadius(l, a) * uu;  // deux échantillons noierait la berge
      const e = terrainHeight(cx + Math.cos(a) * rr, cz + Math.sin(a) * rr);
      if (e < lo) lo = e;
    }
  }
  l.y = lo - 0.7;
  // Plancher très bas : WATER_LEVEL (-5) est le niveau des fonds noyés du
  // monde, et le relief de plaine descend couramment sous -5. Exiger un plan
  // d'eau au-dessus de WATER_LEVEL + 1 rejetait donc la plupart des sites de
  // plaine - c'est-à-dire précisément les bons.
  if (l.y < WATER_LEVEL - 8) return null;
  return l;
}

// Cellule → lac (ou null). Comme les bourgs, les lacs sont indexés en Z SEUL,
// le long de la route : ils naissent tous à son bord, et un couloir 1D se
// pave en z, pas en damier. (Une grille 2D rejetait 70 % des candidats parce
// que la route, quasi rectiligne, ne traverse jamais que deux colonnes.)
const lakeMemo = new Map();
let lkIz = NaN, lkVal = null;
function lakeForCell(iz) {
  if (iz === lkIz) return lkVal;
  let l = lakeMemo.get(iz);
  if (l === undefined) {
    const rng = mulberry32((Math.imul(iz, 2246822519) ^ 0x9e3779b9) >>> 0);
    l = rng() < 0.85 ? buildLake(iz, rng) : null;
    lakeMemo.set(iz, l);
  }
  lkIz = iz; lkVal = l;
  return l;
}

// Requête lac partagée (aucune allocation) : `l` non nul si le point est sous
// l'influence d'un lac, `u` = distance normalisée au rivage (< 1 : dans l'eau,
// < LAKE_SHORE : sur la berge remodelée).
const lq = { l: null, u: Infinity };
function lakeQuery(x, z) {
  lq.l = null; lq.u = Infinity;
  // Une seule cellule à consulter : le centre est tiré dans les 25-75 % de sa
  // cellule (237 m de marge) et l'emprise plafonne à 220 m, donc un lac ne
  // franchit jamais une frontière de cellule en z.
  const l = lakeForCell(Math.floor(z * INV_LCELL));
  if (l === null) return lq;
  const dx = x - l.cx, dz = z - l.cz;
  const d = Math.sqrt(dx * dx + dz * dz);
  if (d > l.r * LAKE_LOBES * LAKE_SHORE) return lq;
  const u = d / lakeRadius(l, Math.atan2(dz, dx));
  if (u >= LAKE_SHORE) return lq;
  lq.l = l; lq.u = u;
  return lq;
}

// Le point est-il DANS l'eau ? Renvoie le lac (pour son altitude de surface)
// ou null. Utilisé par le feu, l'herbe, les props et les Canadairs.
export function lakeAt(x, z) {
  lakeQuery(x, z);
  return lq.l !== null && lq.u < 1 ? lq.l : null;
}

// Rien ne pousse dans l'eau ni sur la grève. Point de vérité UNIQUE pour
// l'herbe, les arbres, les cultures et les props : u < 1 = sous l'eau,
// jusqu'à 1,08 = frange humide et nue du rivage.
// Aire du poste médical et son chemin : sol nu, rien n'y pousse.
export function tentBlocks(x, z) {
  const t = tentQuery(x, z);
  return t.d < TENT_R + 1 || t.path < TENT_PATH_HALF + 1;
}

export function lakeBlocks(x, z, u = 1.08) {
  lakeQuery(x, z);
  return lq.l !== null && lq.u < u;
}

// Lac le plus proche d'un point, dans un rayon donné - sert aux Canadairs
// d'ambiance pour choisir où venir écrémer.
export function nearestLake(x, z, maxDist) {
  const d0 = Math.floor((z - maxDist) * INV_LCELL), d1 = Math.floor((z + maxDist) * INV_LCELL);
  let best = null, bd = maxDist;
  for (let iz = d0; iz <= d1; iz++) {
    const l = lakeForCell(iz);
    if (!l) continue;
    const d = Math.hypot(l.cx - x, l.cz - z);
    if (d < bd) { bd = d; best = l; }
  }
  return best;
}

// Empreinte d'un lac sur le relief : cuvette sous le plan d'eau, puis berge
// qui remonte et rejoint le terrain naturel.
function lakeHeight(x, z, h) {
  lakeQuery(x, z);
  const l = lq.l;
  if (l === null) return h;
  const u = lq.u;
  if (u < 1) {
    // Fond en cuvette parabolique : pente nulle au centre, douce au rivage
    // (une calotte sphérique ferait un mur juste sous la berge).
    return l.y - l.depth * (1 - u * u);
  }
  const t = smoothstep(1, LAKE_SHORE, u);
  const bank = l.y + (u - 1) * l.r * 0.09; // la berge monte doucement
  return bank * (1 - t) + h * t;
}

// ======================== POSTE MÉDICAL AVANCÉ ==============================
// Chaque bourg a SON emplacement de poste médical, au bord de la piste : une
// aire de terre battue reliée à la chaussée par un court chemin. Déterministe
// et connu du terrain, donc l'aire est nivelée, dégagée de toute végétation et
// peinte AVANT même que la tente n'apparaisse - sinon la tente se plantait au
// milieu du blé, à moitié dans les épis.
export const TENT_R = 11;        // rayon de l'aire de terre battue
const TENT_PATH_HALF = 1.9;      // demi-largeur du chemin d'accès

// Site du poste d'un bourg : sur la piste, en aval du village.
export function tentSite(v) {
  const z = v.vz + 250;
  const rx = roadCenterX(z);
  return { x: rx + v.side * (TRAIL_HALF + 3 + TENT_R), z, rx };
}

// Distance normalisée à l'aire (0 au centre, 1 au bord) et au chemin.
// `d` : distance au centre de l'aire ; `path` : distance à l'axe du chemin.
const tq = { d: Infinity, path: Infinity };
function tentQuery(x, z) {
  tq.d = Infinity; tq.path = Infinity;
  const ci = Math.floor(z * INV_VCELL);
  for (let c = ci - 1; c <= ci + 1; c++) {
    const v = villageForCell(c);
    if (v === null) continue;
    const s = tentSite(v);
    if (Math.abs(z - s.z) > TENT_R + 26) continue;
    const d = Math.hypot(x - s.x, z - s.z);
    if (d < tq.d) tq.d = d;
    // Chemin : segment droit de la chaussée jusqu'au bord de l'aire
    const a = s.rx + v.side * TRAIL_HALF, b = s.x - v.side * TENT_R;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    if (x >= lo - 1 && x <= hi + 1) {
      const p = Math.abs(z - s.z);
      if (p < tq.path) tq.path = p;
    }
  }
  return tq;
}

// ============================== VILLAGES ====================================
// Bourgs procéduraux : le monde est découpé en cellules de 900 m le long de
// la route, chacune tire à pile ou face son village (jamais en montagne,
// jamais les pieds dans l'eau). Un bourg = un plateau nivelé + un RÉSEAU de
// rues en BOUCLE (anneau irrégulier + rue traversante, aucune rue ne meurt en
// cul-de-sac) + une place centrale. Le cœur ancien aligne des maisons
// MITOYENNES sur la rue ; la périphérie éparpille des villas détachées sur
// leur parcelle clôturée. Le tout est relié à la piste par une route d'accès
// GOUDRONNÉE qui carve son corridor dans le relief. Tout est déterministe :
// n'importe quel chunk, sur n'importe quel client, retrouve le même bourg.

export const AROAD_HALF = 2.6;           // demi-largeur du bitume de la route d'accès
const SROAD_HALF = 2.4;                  // demi-largeur des rues du bourg
// Débords du disque de la place : amplitude du contour bruité + largeur de la
// jante fondue. Le disque était dessiné jusqu'à r + 1,6 + 1,8 alors que le
// reste du moteur le croyait large de r : dans cette couronne de 3,4 m,
// l'herbe poussait AU TRAVERS du bitume (brins de 46 cm sur une chaussée
// posée 11 cm au-dessus du sol) et les platanes de la place se plantaient sur
// la chaussée - d'où les éclats verts anguleux éparpillés sur le goudron.
const DISC_BITE = 0.8;                   // morsure du contour (était 1,6)
const DISC_RIM = 1.2;                    // jante en fondu (était 1,8)
const DEV_SPAWN_VILLAGE = true;          // DEV : force un bourg juste devant le spawn

export const VCELL = 900;
const INV_VCELL = 1 / VCELL;

// Villages dont le CENTRE est à moins de `r` du point (x, z) - sert au gameplay
// de secours (villages menacés par un feu proche). Balaye les cellules de z
// couvertes par le rayon (les villages sont indexés par cellule de z).
export function villagesNear(x, z, r) {
  const out = [];
  const c0 = Math.floor((z - r) * INV_VCELL);
  const c1 = Math.floor((z + r) * INV_VCELL);
  for (let c = c0; c <= c1; c++) {
    const v = villageForCell(c);
    if (v && Math.hypot(v.vx - x, v.vz - z) < r) out.push(v);
  }
  return out;
}

// Distance d'un point au segment [a → a + u·len]
function ptSegDist(ax, az, ux, uz, len, x, z) {
  let t = (x - ax) * ux + (z - az) * uz;
  t = t < 0 ? 0 : t > len ? len : t;
  const dx = x - (ax + ux * t), dz = z - (az + uz * t);
  return Math.sqrt(dx * dx + dz * dz);
}

const villageMemo = new Map();
export function villageForCell(ci) {
  let v = villageMemo.get(ci);
  if (v !== undefined) return v;
  const rng = mulberry32((Math.imul(ci, 668265263) ^ 0x9e3779b9) >>> 0);
  v = null;
  const forced = DEV_SPAWN_VILLAGE && ci === 0;
  if (forced || rng() < 0.42) {
    // Plusieurs emplacements candidats : le premier qui passe les vetos gagne
    for (let a = 0; a < (forced ? 8 : 3) && !v; a++) {
      v = buildVillage(ci, rng, forced && a === 0);
    }
  }
  villageMemo.set(ci, v);
  return v;
}

function buildVillage(ci, rng, nearSpawn) {
  const vz = nearSpawn ? 170 + rng() * 60 : (ci + 0.12 + rng() * 0.76) * VCELL;
  const nDense = 26 + Math.floor(rng() * 16); // maisons mitoyennes du cœur ancien
  const nVilla = 7 + Math.floor(rng() * 7);   // villas de la périphérie
  const vRad = 44 + (nDense + nVilla) * 0.6;  // rayon du plateau bâti (compact)
  const side = rng() < 0.5 ? -1 : 1;
  const L = vRad + 45 + rng() * 120;         // recul par rapport à la piste
  const jx = roadCenterX(vz);
  const vx = jx + side * L;
  // Vetos : les bourgs vivent en plaine et dans les contreforts
  if (mountainness(vx, vz) > 0.22 || mountainness(jx, vz) > 0.3) return null;
  const tc = terrainCoarse(vx, vz);
  if (tc < WATER_LEVEL + 2.5) return null;
  // Veto lac : ni le bourg ni sa route d'accès ne se bâtissent dans l'eau.
  // (Sens unique : les lacs, eux, ignorent les bourgs - sinon les deux
  // générateurs s'appelleraient en boucle.)
  for (let k = 0; k <= 8; k++) {
    const t2 = k / 8;
    if (lakeAt(jx + (vx - jx) * t2, vz)) return null;
  }
  for (let k = 0; k < 6; k++) {
    const a2 = (k / 6) * Math.PI * 2;
    if (lakeAt(vx + Math.cos(a2) * vRad * 0.8, vz + Math.sin(a2) * vRad * 0.8)) return null;
  }
  const e0 = roadElev(vz);
  const elev = Math.max(tc, WATER_LEVEL + 2) + 0.2;
  if (Math.abs(elev - e0) / L > 0.085) return null; // rampe d'accès intenable
  const bendA = (rng() - 0.5) * 12;
  const midBump = Math.max(-2, Math.min(5,
    terrainCoarse((jx + vx) / 2, vz) - (e0 + elev) / 2)) * 0.5;

  // --- Réseau de rues ORGANIQUE : une rue principale qui serpente à travers
  // le bourg, une rue en BOUCLE qui s'en détache et la rejoint (îlot bâti) et
  // une ou deux venelles qui s'éloignent puis s'effacent en chemin. Chaque
  // embranchement part TANGENT à sa rue mère : les raccords sont fluides par
  // construction, et le champ de distance arrondit les congés partout.
  const A = { x: vx - side * vRad * 0.85, z: vz + (rng() - 0.5) * 10 }; // entrée
  const E = { x: vx + side * vRad * (0.78 + rng() * 0.15),
              z: vz + (rng() - 0.5) * vRad * 0.5 };                    // sortie en chemin
  const CM = { x: vx + (rng() - 0.5) * 10, z: vz + (rng() - 0.5) * vRad * 0.6 };
  const sampleQuad = (P0, C, P1, step) => {
    const pts = [];
    const n = Math.max(8, Math.round(Math.hypot(P1.x - P0.x, P1.z - P0.z) * 1.15 / step));
    for (let i = 0; i <= n; i++) {
      const t = i / n, u = 1 - t;
      pts.push({ x: u * u * P0.x + 2 * u * t * C.x + t * t * P1.x,
                 z: u * u * P0.z + 2 * u * t * C.z + t * t * P1.z });
    }
    return pts;
  };
  const sampleCubic = (P0, Ca, Cb, P1, step) => {
    const pts = [];
    const n = Math.max(10, Math.round(Math.hypot(P1.x - P0.x, P1.z - P0.z) * 1.4 / step));
    for (let i = 0; i <= n; i++) {
      const t = i / n, u = 1 - t;
      pts.push({
        x: u * u * u * P0.x + 3 * u * u * t * Ca.x + 3 * u * t * t * Cb.x + t * t * t * P1.x,
        z: u * u * u * P0.z + 3 * u * u * t * Ca.z + 3 * u * t * t * Cb.z + t * t * t * P1.z,
      });
    }
    return pts;
  };
  const tangentAt = (pts, i) => {
    const a = pts[Math.max(0, i - 1)], b2 = pts[Math.min(pts.length - 1, i + 1)];
    const dx = b2.x - a.x, dz = b2.z - a.z;
    const l = Math.hypot(dx, dz) || 1;
    return { x: dx / l, z: dz / l };
  };
  const streets = [];
  const main = sampleQuad(A, CM, E, 2);
  streets.push({ pts: main, fades: true, dense: true }); // rue principale bâtie

  // ÉCART MINIMAL entre deux axes de rue. C'EST la règle qui fait un bourg :
  // deux chaussées de 4,8 m dont les axes passent à moins de ~24 m ne laissent
  // plus d'îlot constructible entre elles - leurs rubans se touchent, les
  // maisons se retrouvent cernées de bitume et le village devient une DALLE
  // grise informe. Toute rue candidate est donc mesurée AVANT d'être acceptée,
  // et simplement ABANDONNÉE si elle ne tient pas : mieux vaut un hameau d'une
  // seule rue qu'un lacis de rues collées.
  const MIN_GAP = 24;   // écart qui laisse un îlot bâti entre deux rues
  const HARD_GAP = 13;  // en deçà, les deux rubans de bitume se rejoignent
  const JOIN_R = 18;    // rayon des carrefours, où la convergence est normale
  // Mesure l'espacement d'une candidate vis-à-vis des rues déjà retenues :
  //  - hardMin : sa plus courte distance HORS carrefours (les rubans ne doivent
  //    jamais fusionner) ;
  //  - wideFrac : la part de sa longueur qui dégage au moins MIN_GAP, donc
  //    réellement bordée d'îlots constructibles. Un simple minimum ne suffirait
  //    pas : entre deux rues qui se séparent puis se rejoignent, l'îlot est une
  //    lentille dont les pointes se referment - c'est normal. Ce qu'il faut
  //    proscrire, c'est la rue COLLÉE à sa mère sur la moitié de son parcours.
  // `freeEnd` : la candidate finit en chemin, son bout libre n'est pas un
  // carrefour et doit respecter l'écart comme le reste.
  const spacing = (pts, freeEnd = false) => {
    const A2 = pts[0], B2 = pts[pts.length - 1];
    let total = 0, wide = 0, hardMin = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      let d = Infinity;
      for (const st of streets) {
        for (const b2 of st.pts) {
          const dd = Math.hypot(p.x - b2.x, p.z - b2.z);
          if (dd < d) d = dd;
        }
      }
      const seg = i > 0 ? Math.hypot(p.x - pts[i - 1].x, p.z - pts[i - 1].z) : 0;
      total += seg;
      if (d >= MIN_GAP) wide += seg;
      const dJ = Math.min(Math.hypot(p.x - A2.x, p.z - A2.z),
                          freeEnd ? Infinity : Math.hypot(p.x - B2.x, p.z - B2.z));
      if (dJ > JOIN_R && d < hardMin) hardMin = d;
    }
    return { hardMin, wideFrac: total > 0 ? wide / total : 0 };
  };
  // Boucle : quitte la principale, gonfle FRANCHEMENT d'un côté (le ventre doit
  // dégager un îlot entier) et la rejoint plus loin. Un Bézier cubique dont les
  // deux contrôles sont décalés de b s'écarte d'environ 0,75·b : pour tenir
  // MIN_GAP sur la moitié du parcours, il faut viser BEAUCOUP plus large que
  // MIN_GAP. On retente en gonflant tant que ça ne passe pas.
  let loopPts = null;
  const fL = rng() < 0.5 ? 1 : -1;
  const g = 16;
  const tryLoop = (f2, a0, a1, span) => {
    for (let att = 0; att < 6; att++) {
      const i1 = Math.floor(main.length * (a0 + rng() * 0.06));
      const i2 = Math.floor(main.length * (a1 + rng() * 0.1));
      const t1 = tangentAt(main, i1), t2 = tangentAt(main, i2);
      const b = Math.min(vRad * 0.95, MIN_GAP * (2.0 + att * 0.22) + rng() * span);
      const Ca = { x: main[i1].x + t1.x * g + t1.z * f2 * b,
                   z: main[i1].z + t1.z * g - t1.x * f2 * b };
      const Cb = { x: main[i2].x - t2.x * g + t2.z * f2 * b,
                   z: main[i2].z - t2.z * g - t2.x * f2 * b };
      const cand = sampleCubic(main[i1], Ca, Cb, main[i2], 2);
      const sp = spacing(cand);
      if (sp.hardMin >= HARD_GAP && sp.wideFrac >= 0.4) {
        streets.push({ pts: cand, fades: false, dense: true });
        return cand;
      }
    }
    return null;
  };
  loopPts = tryLoop(fL, 0.16, 0.60, 12);
  // Gros bourg : une SECONDE boucle, de l'autre côté de la principale
  if (loopPts && nDense + nVilla > 24) tryLoop(-fL, 0.30, 0.72, 8);
  {
    // Ruelle de traverse : relie la principale à la boucle par le SOMMET du
    // gonflement, là où elles sont le plus écartées → une vraie rue
    // transversale qui referme deux îlots, au lieu du moignon d'autrefois
    // collé le long de la principale.
    if (loopPts) {
      let li = -1, ld = 0, mi = 0;
      for (let i = 0; i < loopPts.length; i++) {
        let bd = Infinity, bi = 0;
        for (let j = 0; j < main.length; j++) {
          const d = (main[j].x - loopPts[i].x) ** 2 + (main[j].z - loopPts[i].z) ** 2;
          if (d < bd) { bd = d; bi = j; }
        }
        if (bd > ld) { ld = bd; li = i; mi = bi; }
      }
      const lp = loopPts[li], mp = main[mi];
      if (Math.sqrt(ld) > MIN_GAP * 1.1) {
        const tm = tangentAt(main, mi);
        const midx = (mp.x + lp.x) / 2 + tm.x * (rng() - 0.5) * 8;
        const midz = (mp.z + lp.z) / 2 + tm.z * (rng() - 0.5) * 8;
        const cand = sampleQuad(mp, { x: midx, z: midz }, lp, 2);
        if (spacing(cand).hardMin >= HARD_GAP) {
          streets.push({ pts: cand, fades: false, dense: true });
        }
      }
    }
    // Venelles de lotissement : RAYONNENT vers l'extérieur depuis la boucle
    // (ou depuis la principale si le bourg n'en a pas), là où la périphérie est
    // dégagée → ce sont elles qui portent les villas sur parcelle. Elles
    // partent tangentes, s'incurvent dans le sens radial et finissent en chemin
    // de terre : la couronne pavillonnaire du bourg. Leur PIED est espacé le
    // long de sa rue mère, sinon elles sortent en éventail serré.
    const base = loopPts || main;
    const feet = [];
    const nLanes = 2 + (rng() < 0.6 ? 1 : 0);
    for (let li = 0; li < nLanes; li++) {
      for (let att = 0; att < 7; att++) {
        const i0 = Math.floor(base.length * (0.12 + rng() * 0.76));
        const lp = base[i0];
        if (feet.some((p) => Math.hypot(p.x - lp.x, p.z - lp.z) < MIN_GAP * 1.3)) continue;
        let rx2 = lp.x - vx, rz2 = lp.z - vz;         // direction radiale sortante
        const rl = Math.hypot(rx2, rz2);
        if (rl < 6) continue;                          // pied trop près du centre
        rx2 /= rl; rz2 /= rl;
        const tv = tangentAt(base, i0);
        // la venelle reste sur le plateau nivelé : au-delà, elle grimperait le
        // talus en bitume au lieu de s'effacer en chemin dans les champs
        const maxL = vRad + 8 - rl;
        if (maxL < 18) continue;
        const L2 = Math.min(30 + rng() * 24, maxL);
        const Cc = { x: lp.x + tv.x * 8 + rx2 * L2 * 0.4,
                     z: lp.z + tv.z * 8 + rz2 * L2 * 0.4 };
        const P3 = { x: lp.x + rx2 * L2 + tv.x * (rng() - 0.5) * 14,
                     z: lp.z + rz2 * L2 + tv.z * (rng() - 0.5) * 14 };
        const cand = sampleQuad(lp, Cc, P3, 2);
        // bout libre : il doit s'écarter comme le reste (pas de carrefour là)
        const sp = spacing(cand, true);
        if (sp.hardMin < HARD_GAP || sp.wideFrac < 0.5) continue;
        streets.push({ pts: cand, fades: true, dense: false });
        feet.push(lp);
        break;
      }
    }
  }
  // La place : sur la principale, au plus près du centre du bourg
  let pi = 0, pd = Infinity;
  for (let i = 0; i < main.length; i++) {
    const d = (main[i].x - vx) ** 2 + (main[i].z - vz) ** 2;
    if (d < pd) { pd = d; pi = i; }
  }
  const px = main[pi].x, pz = main[pi].z;
  // Rayon de la place. Il grossissait avec le bourg jusqu'à ~11 m : avec le
  // bruit de contour et la jante fondue, cela faisait un rond de bitume de
  // près de 30 m au milieu du village - la grosse tache grise centrale. Une
  // vraie place de bourg fait 15-18 m de bord à bord, jante comprise.
  const placeR = 6.2 + (nDense + nVilla) * 0.035;
  // rOut = rayon RÉELLEMENT DESSINÉ (contour bruité + jante fondue). Herbe,
  // arbres, clôtures et teinte du sol s'appuient dessus : c'est la seule façon
  // que l'emprise connue du moteur colle au bitume affiché (voir DISC_BITE).
  const discs = [{ x: px, z: pz, r: placeR, rOut: placeR + DISC_BITE + DISC_RIM }];

  // Champ de distance au réseau : précalculé une fois par bourg, interrogé
  // partout en O(1) (bilinéaire). La distance min de deux rues qui se croisent
  // dessine d'elle-même des raccords arrondis.
  const FB = vRad + 25, FRES = 2.5;
  const FN = Math.ceil((FB * 2) / FRES) + 1;
  const field = new Float32Array(FN * FN);
  {
    const segsF = [];
    for (const st of streets) {
      // Les rues qui s'effacent en chemin sortent du champ AVANT leur bout :
      // bombé, teinte et exclusions s'arrêtent, seule la traîne du ruban
      // (alpha + poudrage) continue sur l'herbe - fin organique. Le retrait
      // était de 5 points (~8,7 m) alors que le ruban y est encore opaque à
      // plus de 90 % : l'herbe poussait AU TRAVERS du bitume sur tout ce bout.
      // 2 points (~3,5 m) : le champ ne lâche que la pointe déjà fantomatique.
      const iMax = st.pts.length - 1 - (st.fades ? 2 : 0);
      for (let i = 0; i < iMax; i++) {
        const a = st.pts[i], b2 = st.pts[i + 1];
        const dx = b2.x - a.x, dz = b2.z - a.z;
        const l = Math.hypot(dx, dz) || 1;
        segsF.push(a.x, a.z, dx / l, dz / l, l);
      }
    }
    for (let iz = 0; iz < FN; iz++) {
      for (let ix = 0; ix < FN; ix++) {
        const wx = vx - FB + ix * FRES, wz = vz - FB + iz * FRES;
        let best = Infinity;
        for (let k = 0; k < segsF.length; k += 5) {
          const d = ptSegDist(segsF[k], segsF[k + 1], segsF[k + 2], segsF[k + 3], segsF[k + 4], wx, wz);
          if (d < best) best = d;
        }
        field[iz * FN + ix] = best;
      }
    }
  }

  const v = { vz, vx, jx, side, vRad, elev, e0, bendA, midBump,
              ax: A.x, az: A.z, zBand: vRad + 45, streets, discs,
              field, FN, FB, FRES,
              houses: [], fences: [], trees: [] };

  // --- Maisons. Cœur ancien (traversante + abords de l'entrée) : mitoyennes,
  // alignées, serrées. Périphérie de l'anneau : villas sur parcelle clôturée.
  let cDense = 0, cVilla = 0;
  // Quotas courants : voir la répartition au prorata, plus bas
  let denseQuota = nDense, villaQuota = nVilla;
  // Pose une maison sur l'axe (sx,sz) de tangente (tx2,tz2), côté f
  const tryHouse = (sx, sz, tx2, tz2, f, dense2, variant, s) => {
    if (dense2 ? cDense >= denseQuota : cVilla >= villaQuota) return;
    const nxO = tz2, nzO = -tx2; // normale de la rue
    const HV = HOUSE_VARIANTS[variant];
    const hw = HV.W * s, hd = HV.D * s;
    const setback = dense2 ? SROAD_HALF + 1.0 + hd / 2
                           : SROAD_HALF + 2.8 + rng() * 1.5 + hd / 2;
    const hx = sx + nxO * setback * f, hz = sz + nzO * setback * f;
    // reste sur le plateau (les villas de la couronne peuvent aller plus loin)
    if (Math.hypot(hx - vx, hz - vz) > vRad * (dense2 ? 0.86 : 1.0)) return;
    // façade (+z locale) tournée vers la rue
    const rot = Math.atan2(-nxO * f, -nzO * f) + (rng() - 0.5) * (dense2 ? 0.04 : 0.1);
    const ca = Math.cos(rot), sa = Math.sin(rot);
    if (!netClear(v, hx, hz, SROAD_HALF + hd / 2 + 0.4)) return;
    // chevauchement : test en boîte dans le repère de la maison
    const bad = v.houses.some((o) => {
      const HO = HOUSE_VARIANTS[o.variant];
      const dxh = o.x - hx, dzh = o.z - hz;
      const lx = dxh * ca - dzh * sa;
      const lz = dxh * sa + dzh * ca;
      return Math.abs(lx) < (hw + HO.W * o.s) / 2 + (dense2 ? 0.15 : 2)
          && Math.abs(lz) < (hd + HO.D * o.s) / 2 + (dense2 ? 0.8 : 2);
    });
    if (bad) return;
    const fc = FACADE_COLORS[(rng() * FACADE_COLORS.length) | 0].clone();
    fc.offsetHSL((rng() - 0.5) * 0.02, (rng() - 0.5) * 0.1, (rng() - 0.5) * 0.05);
    const rc = HROOF_COLORS[(rng() * HROOF_COLORS.length) | 0].clone();
    rc.offsetHSL((rng() - 0.5) * 0.02, (rng() - 0.5) * 0.1, (rng() - 0.5) * 0.04);
    const sc = SHUTTER_COLORS[(rng() * SHUTTER_COLORS.length) | 0];
    const hh = { x: hx, z: hz, rot, variant, s,
                 r: Math.hypot(hw, hd) / 2 + 1.2, fc, rc, sc, plot: null };
    if (dense2) cDense++;
    else {
      cVilla++;
      // Parcelle : rectangle aligné sur la maison, façade côté rue
      const plotW = hw + 4 + rng() * 3;
      const plotD = hd + 9 + rng() * 5;
      const off2 = plotD / 2 - hd / 2 - 1.2; // la maison est au bord avant
      hh.plot = { x: hx - sa * off2, z: hz - ca * off2, w: plotW, d: plotD, ca, sa };
      addFences(v, hh, rng);
      if (rng() < 0.55) { // arbre de jardin, derrière la maison
        const l = (rng() - 0.5) * (plotW - 5);
        const b2 = plotD * (0.12 + rng() * 0.25);
        const tx3 = hh.plot.x + ca * l - sa * b2;
        const tz3 = hh.plot.z - sa * l - ca * b2;
        // seul arbre du bourg qui ne passait aucun test de dégagement : sur
        // une parcelle d'angle, il poussait au milieu de la chaussée voisine
        if (netClear(v, tx3, tz3, SROAD_HALF + 1.3)) {
          v.trees.push({ x: tx3, z: tz3, s: 0.75 + rng() * 0.5 });
        }
      }
    }
    v.houses.push(hh);
  };
  // On longe chaque rue en posant des maisons : mitoyennes des DEUX côtés
  // dans le cœur (près de la place), villas éparses au-delà
  const polyLen = (pts) => {
    let l = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      l += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    }
    return l;
  };
  const polyAt = (pts, s) => {
    let acc = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const dx = pts[i + 1].x - pts[i].x, dz = pts[i + 1].z - pts[i].z;
      const l = Math.hypot(dx, dz);
      if (acc + l >= s) {
        const t = (s - acc) / l;
        return { x: pts[i].x + dx * t, z: pts[i].z + dz * t, tx: dx / l, tz: dz / l };
      }
      acc += l;
    }
    return null;
  };
  const walkStreet = (pts, dense0, m0, m1) => {
    const total = polyLen(pts);
    let f = rng() < 0.5 ? 1 : -1;
    let s = m0 + rng() * 4;
    while (s < total - m1) {
      const P = polyAt(pts, s);
      if (!P) break;
      const dense2 = dense0;
      const mk = (ff) => {
        const variant = dense2 ? (rng() < 0.55 ? 2 : 0) : (rng() < 0.55 ? 0 : 1);
        const sc2 = dense2 ? 0.88 + rng() * 0.16 : 0.95 + rng() * 0.2;
        tryHouse(P.x, P.z, P.tx, P.tz, ff, dense2, variant, sc2);
        return HOUSE_VARIANTS[variant].W * sc2;
      };
      let hw = mk(f);
      if (dense2) {
        if (rng() < 0.9) hw = Math.max(hw, mk(-f)); // le cœur bâtit des deux côtés
      } else {
        if (rng() < 0.55) mk(-f); // les villas aussi se font face, parfois
        f = rng() < 0.6 ? -f : f;
      }
      s += dense2 ? hw + 0.35 + rng() * 0.5 : hw + 5.5 + rng() * 3.5;
    }
  };
  // Le budget de maisons est réparti entre les rues AU PRORATA de leur
  // longueur. Sans quota, la principale - parcourue en premier - épuisait à
  // elle seule les mitoyennes et les autres rues restaient des rubans de
  // bitume déserts (invisible tant que les rues se chevauchaient, criant dès
  // qu'elles sont correctement espacées).
  const denseSts = streets.filter((s2) => s2.dense);
  const laneSts = streets.filter((s2) => !s2.dense);
  const denseLen = denseSts.reduce((a2, s2) => a2 + polyLen(s2.pts), 0) || 1;
  const laneLen = laneSts.reduce((a2, s2) => a2 + polyLen(s2.pts), 0) || 1;
  for (const st2 of denseSts) {
    denseQuota = Math.min(nDense, cDense + Math.max(4, Math.round(nDense * polyLen(st2.pts) / denseLen)));
    walkStreet(st2.pts, true, st2.pts === main ? 10 : 7, st2.fades ? 12 : 7);
  }
  for (const st2 of laneSts) {
    villaQuota = Math.min(nVilla, cVilla + Math.max(2, Math.round(nVilla * polyLen(st2.pts) / laneLen)));
    walkStreet(st2.pts, false, 7, st2.fades ? 12 : 7);
  }
  // seconde passe sur les rues denses si le budget mitoyennes n'est pas rempli
  if (cDense < nDense) {
    denseQuota = nDense;
    for (const st2 of denseSts) walkStreet(st2.pts, true, 8, st2.fades ? 12 : 6);
  }
  // — Entrée de bourg : des villas le long de la route d'accès, si le pays
  // y est assez plat (sinon on laisse la campagne reprendre tout de suite)
  {
    const strip = [];
    for (let i = 16; i >= 0; i--) {
      const x2 = A.x - side * i * 2.8;
      strip.push({ x: x2, z: accessZ(v, x2) });
    }
    let flat = true;
    for (const q2 of [strip[0], strip[8], strip[16]]) {
      if (Math.abs(terrainCoarse(q2.x, q2.z) - accessElev(v, q2.x)) > 3) { flat = false; break; }
    }
    villaQuota = nVilla; // le reliquat de villas peut border l'entrée
    if (flat) walkStreet(strip, false, 4, 10);
  }
  if (v.houses.length < 12) return null; // emplacement trop contraint, on retente

  // — Platanes de la place, en couronne AUTOUR du bitume dessiné (ils étaient
  // calés sur placeR : deux sur cinq poussaient donc au milieu de la chaussée)
  const nT = 4 + (rng() * 3 | 0);
  for (let i = 0; i < nT; i++) {
    const a2 = (i / nT) * Math.PI * 2 + rng() * 0.5;
    const rr = discs[0].rOut + 1.6 + rng() * 1.5;
    const tx = px + Math.cos(a2) * rr, tz = pz + Math.sin(a2) * rr;
    if (!netClear(v, tx, tz, SROAD_HALF + 1.2)) continue;
    if (v.houses.some((o) => (o.x - tx) ** 2 + (o.z - tz) ** 2 < (o.r + 2) ** 2)) continue;
    v.trees.push({ x: tx, z: tz, s: 1.05 + rng() * 0.5 });
  }
  return v;
}

// Distance au réseau de rues du bourg : lecture bilinéaire du champ précalculé
function fieldDist(v, x, z) {
  const gx = (x - (v.vx - v.FB)) / v.FRES;
  const gz = (z - (v.vz - v.FB)) / v.FRES;
  const n = v.FN;
  const ix = Math.max(0, Math.min(n - 2, Math.floor(gx)));
  const iz = Math.max(0, Math.min(n - 2, Math.floor(gz)));
  const fx = Math.min(1, Math.max(0, gx - ix));
  const fz = Math.min(1, Math.max(0, gz - iz));
  const a = v.field[iz * n + ix], b = v.field[iz * n + ix + 1];
  const c = v.field[(iz + 1) * n + ix], d = v.field[(iz + 1) * n + ix + 1];
  return (a * (1 - fx) + b * fx) * (1 - fz) + (c * (1 - fx) + d * fx) * fz;
}

// Un point est-il assez loin de TOUT le réseau du bourg (rues, places, accès) ?
function netClear(v, x, z, need) {
  if (fieldDist(v, x, z) < need) return false;
  for (const c of v.discs) if (Math.hypot(x - c.x, z - c.z) < c.rOut + need - SROAD_HALF) return false;
  // corridor de la route d'accès (distance exacte à la courbe), évasement de
  // la trompette compris - sinon on plante des arbres dans la bouche du raccord
  if ((x - v.jx) * v.side > -6 && (x - v.ax) * v.side < 2) {
    const half = AROAD_HALF * accessWiden(v, x);
    if (Math.abs(z - accessZ(v, x)) < need + (half - SROAD_HALF)) return false;
  }
  return true;
}

// Clôture d'une parcelle de villa : panneaux instanciés sur le périmètre,
// avec un portail (trou) devant la façade. Les panneaux qui tomberaient sur
// une rue, une place ou l'accès sont simplement omis (la cour s'ouvre dessus).
function addFences(v, hh, rng) {
  const p = hh.plot;
  const ux2 = p.ca, uz2 = -p.sa;   // axe largeur de la parcelle
  const bx2 = -p.sa, bz2 = -p.ca;  // axe profondeur (vers l'arrière)
  const fCol = FENCE_COLORS[(rng() * FENCE_COLORS.length) | 0];
  const run = (x0, z0, dx2, dz2, len) => {
    if (len < 1.2) return;
    const n = Math.max(1, Math.round(len / 2.2));
    const st = len / n;
    const rotF = Math.atan2(-dz2, dx2);
    for (let i = 0; i < n; i++) {
      const fx = x0 + dx2 * (i + 0.5) * st, fz = z0 + dz2 * (i + 0.5) * st;
      // marge alignée sur l'emprise « voirie » (roadHalf + 1,2) : à 1,0 un
      // panneau pouvait tomber juste dans la bande encore comptée comme rue
      if (!netClear(v, fx, fz, SROAD_HALF + 1.3)) continue;
      v.fences.push({ x: fx, z: fz, rot: rotF, sx: st / 2.2, c: fCol });
    }
  };
  const hw2 = p.w / 2, hd2 = p.d / 2;
  const flx = p.x - bx2 * hd2 - ux2 * hw2, flz = p.z - bz2 * hd2 - uz2 * hw2; // coin avant gauche
  const frx = p.x - bx2 * hd2 + ux2 * hw2, frz = p.z - bz2 * hd2 + uz2 * hw2;
  const blx = flx + bx2 * p.d, blz = flz + bz2 * p.d;
  run(flx, flz, bx2, bz2, p.d);  // côté gauche
  run(frx, frz, bx2, bz2, p.d);  // côté droit
  run(blx, blz, ux2, uz2, p.w);  // fond
  // avant : deux tronçons de part et d'autre du portail/de la maison
  const lf = hw2 - (HOUSE_VARIANTS[hh.variant].W * hh.s) / 2 - 1.2;
  run(flx, flz, ux2, uz2, lf);
  run(frx - ux2 * lf, frz - uz2 * lf, ux2, uz2, lf);
}

// z de l'axe de la route d'accès à l'abscisse x (rejoint l'entrée A du bourg).
// Exportée : la mini-carte GPS (gps.js) échantillonne cette courbe pour tracer
// la route d'accès de chaque bourg.
export function accessZ(v, x) {
  let t = (x - v.jx) / (v.ax - v.jx);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const s = t * t * (3 - 2 * t);
  return v.vz + (v.az - v.vz) * s + Math.sin(Math.PI * t) * v.bendA;
}

// Évasement de la chaussée d'accès à l'abscisse x : la trompette du raccord
// avec la piste. PARTAGÉ entre le ruban dessiné et les requêtes d'emprise -
// quand seul le ruban le connaissait, herbe et arbres poussaient dans la
// bouche élargie du carrefour.
function accessWiden(v, x) {
  const g = ((x - v.jx) * v.side) / 6.5;
  return 1 + 0.55 * Math.exp(-g * g);
}

// Profil en long de l'accès : de la piste (e0) au plateau (elev), bosse
// médiane amortie pour suivre mollement le terrain traversé
function accessElev(v, x) {
  let t = (x - v.jx) / (v.ax - v.jx);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const s = t * t * (3 - 2 * t);
  const e = v.e0 * (1 - s) + v.elev * s + v.midBump * 4 * t * (1 - t);
  return e < WATER_LEVEL + 1 ? WATER_LEVEL + 1 : e;
}

// Distance « à l'axe » du réseau du bourg + demi-largeur associée. Les places
// comptent comme des rues épaisses : au bord du disque, rd = SROAD_HALF.
// Remplit le couple (rd, halfW) minimal au sens (rd - halfW).
// netEdge : distance à laquelle le bitume DESSINÉ s'arrête vraiment (fin du
// fondu d'alpha), exprimée dans la même mesure que netRd. L'herbe s'arrêtait
// à netHalf + 1,2 alors que le ruban meurt à netHalf + 0,5 : il restait un
// anneau de 70 cm de terre nue le long de chaque rue, non teinté sur ses 20
// derniers centimètres. Sur la grille de sol (1,67 m, flat shading) cet anneau
// se découpait en coins d'herbe vive le long des bords - le « glitch ».
const RIBBON_FRINGE = 0.5;
let netRd = Infinity, netHalf = SROAD_HALF, netEdge = SROAD_HALF + RIBBON_FRINGE;
function networkDist(v, x, z, withAccess) {
  netRd = Infinity;
  netHalf = SROAD_HALF;
  netEdge = SROAD_HALF + RIBBON_FRINGE;
  if (withAccess && (x - v.jx) * v.side > -6 && (x - v.ax) * v.side < 2) {
    const dza = Math.abs(z - accessZ(v, x));
    const ws = accessWiden(v, x);                // trompette du raccord comprise
    const half = AROAD_HALF * ws;
    if (dza - half < netRd - netHalf) {
      netRd = dza; netHalf = half; netEdge = half + RIBBON_FRINGE * ws;
    }
  }
  const dF = fieldDist(v, x, z);
  if (dF - SROAD_HALF < netRd - netHalf) {
    netRd = dF; netHalf = SROAD_HALF; netEdge = SROAD_HALF + RIBBON_FRINGE;
  }
  for (const c of v.discs) {
    // rOut, pas r : c'est le bord DESSINÉ du disque qui fait autorité
    const d = Math.max(0, Math.hypot(x - c.x, z - c.z) - c.rOut + SROAD_HALF);
    if (d - SROAD_HALF < netRd - netHalf) {
      netRd = d; netHalf = SROAD_HALF; netEdge = SROAD_HALF; // jante déjà dans rOut
    }
  }
}

// Empreinte d'un village sur le relief : plateau bâti + rampe d'accès +
// bombé/accotements de toutes les rues
function villageHeight(v, x, z, h) {
  const dx = x - v.vx, dzv = z - v.vz;
  const dc = Math.sqrt(dx * dx + dzv * dzv);
  const w = 14 + Math.abs(h - v.elev) * 1.3;
  if (dc < v.vRad + w) {
    const t = smoothstep(v.vRad * 0.55, v.vRad + w, dc);
    // micro-bosselage des jardins : le bourg n'est pas un billard
    h = (v.elev + noise.noise2D(x * 0.05 + 9, z * 0.05) * 0.14) * (1 - t) + h * t;
  }
  // Rampe de la route d'accès : corridor taillé jusqu'à l'entrée du bourg.
  // Le corridor s'arrêtait NET 2 m après l'entrée (point A) : d'un côté le sol
  // était forcé à l'altitude de la rampe, deux mètres plus loin il retombait
  // sur le mélange plateau/terrain naturel, qui à 0,85·vRad ne vaut encore
  // qu'à moitié le plateau. D'où une MARCHE de plus d'un demi-mètre pile à
  // l'entrée du bourg : le terrain crevait le ruban d'asphalte et ressortait
  // en langue verte au milieu de la chaussée. La rampe se dissout maintenant
  // dans le plateau sur une quinzaine de mètres - même altitude visée des deux
  // côtés, plus de discontinuité.
  const past = (x - v.ax) * v.side; // > 0 : au-delà de l'entrée, dans le bourg
  if ((x - v.jx) * v.side > -6 && past < 16) {
    const dza = Math.abs(z - accessZ(v, x));
    if (dza < 40) {
      const aE = accessElev(v, x);
      const w2 = 4.5 + Math.abs(h - aE) * 1.05;
      if (dza < AROAD_HALF + w2) {
        const t = smoothstep(AROAD_HALF, AROAD_HALF + w2, dza);
        const k = 1 - smoothstep(2, 16, past); // fondu de la rampe dans le bourg
        h += (aE - h) * (1 - t) * k;
      }
    }
  }
  // Bombé du bitume, léger. PAS d'accotement creusé : à la maille du sol
  // (1,7 m), le sillon de -12 cm devenait des ondulations éclairées qui
  // dessinaient un halo flou autour de chaque rue.
  networkDist(v, x, z, true);
  if (netRd < netHalf) h += 0.055 * (1 - (netRd / netHalf) ** 2);
  return h;
}

// Requête « emprise village » partagée par l'herbe, la végétation et les
// couleurs du sol. Zone : 0 libre, 1 rue/route (bitume + accotement),
// 2 plateau du bourg, 3 emprise d'une maison ; `garden` = dans une parcelle
// de villa. Résultat réutilisé (chemin très chaud : aucune allocation).
// `roadEdge` : distance à laquelle le bitume dessiné s'arrête pour de bon -
// c'est là que l'herbe doit reprendre, pas 70 cm plus loin.
const vq = { zone: 0, road: Infinity, roadHalf: SROAD_HALF,
             roadEdge: SROAD_HALF + RIBBON_FRINGE, dcN: Infinity, garden: false, v: null };
export function villageQuery(x, z) {
  vq.zone = 0; vq.road = Infinity; vq.roadHalf = SROAD_HALF;
  vq.roadEdge = SROAD_HALF + RIBBON_FRINGE;
  vq.dcN = Infinity; vq.garden = false; vq.v = null;
  const ci = Math.floor(z * INV_VCELL);
  for (let c = ci - 1; c <= ci + 1; c++) {
    const v = villageForCell(c);
    if (v === null) continue;
    const adz = z - v.vz;
    if (adz > v.zBand || adz < -v.zBand) continue;
    vq.v = v;
    networkDist(v, x, z, true);
    if (netRd - netHalf < vq.road - vq.roadHalf) {
      vq.road = netRd; vq.roadHalf = netHalf; vq.roadEdge = netEdge;
    }
    const dx = x - v.vx;
    const dcN = Math.sqrt(dx * dx + adz * adz) / v.vRad;
    if (dcN < vq.dcN) vq.dcN = dcN;
    if (dcN < 1.5) { // large : couvre aussi les villas de l'entrée de bourg
      if (dcN < 1.05 && vq.zone === 0) vq.zone = 2;
      for (const hh of v.houses) {
        const hdx = x - hh.x, hdz = z - hh.z;
        if (hdx * hdx + hdz * hdz < hh.r * hh.r) { vq.zone = 3; break; }
        if (hh.plot) {
          const p = hh.plot;
          const lx = (x - p.x) * p.ca - (z - p.z) * p.sa;
          const lz = (x - p.x) * p.sa + (z - p.z) * p.ca;
          if (Math.abs(lx) < p.w / 2 && Math.abs(lz) < p.d / 2) vq.garden = true;
        }
      }
    }
  }
  // Emprise « voirie » SERRÉE (bord de chaussée + accotement) : au-delà,
  // l'herbe repousse. Trop large, elle dénudait une bande de ~11 m et les
  // rues n'étaient plus que de larges halos flous au milieu d'un pré rasé.
  if (vq.zone !== 3 && vq.road < vq.roadHalf + 1.2) vq.zone = 1;
  return vq;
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
  // Empreinte des villages : plateau bâti + rue goudronnée (par-dessus le
  // micro-relief, que le blend écrase naturellement sur la chaussée)
  const ci = Math.floor(z * INV_VCELL);
  for (let c = ci - 1; c <= ci + 1; c++) {
    const v = villageForCell(c);
    if (v === null) continue;
    const dzv = z - v.vz;
    if (dzv > v.zBand || dzv < -v.zBand) continue;
    h = villageHeight(v, x, z, h);
  }
  // Poste médical : l'aire est NIVELÉE (une tente sur un dos d'âne, non) et le
  // chemin d'accès aplani jusqu'à la chaussée.
  {
    const t = tentQuery(x, z);
    if (t.d < TENT_R + 8) {
      const k = 1 - smoothstep(TENT_R - 2, TENT_R + 8, t.d);
      if (k > 0) {
        const ci2 = Math.floor(z * INV_VCELL);
        for (let c = ci2 - 1; c <= ci2 + 1; c++) {
          const v = villageForCell(c);
          if (!v) continue;
          const s = tentSite(v);
          if (Math.abs(z - s.z) > TENT_R + 26) continue;
          h = h * (1 - k) + (terrainCoarse(s.x, s.z) + 0.15) * k;
          break;
        }
      }
    }
    if (t.path < TENT_PATH_HALF + 2.5) {
      const k = 1 - smoothstep(TENT_PATH_HALF, TENT_PATH_HALF + 2.5, t.path);
      h -= 0.06 * k; // léger creux de chemin roulé
    }
  }
  // Lacs en DERNIER : la cuvette et sa berge écrasent le micro-relief, sinon
  // le fond du lac ondulerait et la ligne de rivage serait dentelée. Les
  // bourgs, eux, ne peuvent pas tomber sur un lac (veto dans buildVillage).
  return lakeHeight(x, z, h);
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
// Sol accordé aux brins : l'écart A/B était surtout un écart de JAUNE, si bien
// que les brins verts se détachaient sur un fond olive - l'effet « poil sur la
// peau ». Resserrés vers le vert, sol et herbe se lisent comme une seule masse.
const cGrassA = new THREE.Color('#aeac2f');
const cGrassB = new THREE.Color('#b8b62e');
const cGrassDark = new THREE.Color('#9c9b2a'); // creux d'herbe plus sombres
const cLitter = new THREE.Color('#b7a03e');    // tapis de feuilles sous les arbres
const cDry = new THREE.Color('#c9bd6a');
const cRock = new THREE.Color('#9a9187');
const cAlpine = new THREE.Color('#c2b545');    // pelouse alpine jaunie
const cChar = new THREE.Color('#3f3833');      // sol cendré après incendie
const cCharVeg = new THREE.Color('#2f2823');   // feuillage carbonisé
const cCharTrunk = new THREE.Color('#231d18'); // troncs calcinés
const tmpColor = new THREE.Color();
const fieldTmp = new THREE.Color();

// Cultures : blé mûr, jeunes pousses, prairie de fauche, labour, avoine
// Sols de culture ASSOMBRIS pour le blé et l'avoine : à '#d3bd60' le sol avait
// exactement la teinte des épis, qui disparaissaient dedans.
const CROP_COLORS = ['#b3a152', '#a8c85e', '#6fae4b', '#9c7a4e', '#abb15a']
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
  // Villages : bitume sous les rubans de voirie, pelouses entretenues dans
  // les parcelles des villas, sol tassé au cœur du bourg
  const q = villageQuery(wx, wz);
  // Le RUBAN d'asphalte (haute résolution) porte la route et son arête : le
  // sol ne fait plus que s'assombrir DISCRÈTEMENT juste dessous, pour que la
  // frange semi-transparente ne laisse pas voir du vert vif. Une teinte large
  // ici serait forcément baveuse (maille de sol : 1,7 m).
  if (q.road < q.roadHalf + 1.0) {
    const jFade = smoothstep(TRAIL_HALF + 0.6, TRAIL_HALF + 4, roadDist(wx, wz));
    tmpColor.lerp(cAsphaltDark, 0.55 * jFade * (1 - smoothstep(q.roadHalf - 1.2, q.roadHalf + 1.0, q.road)));
  } else if (q.garden) {
    tmpColor.lerp(cGarden, 0.45);
  } else if (q.dcN < 1) {
    // voile de sol tassé TRÈS léger : sinon tout le bourg vire au beige
    tmpColor.lerp(cVillageGround, 0.2 * (1 - smoothstep(0.35, 1, q.dcN)));
  }
  // Poste médical : aire de terre battue et chemin d'accès, pour que la tente
  // ne se plante pas au milieu du blé.
  {
    const t = tentQuery(wx, wz);
    const pad = 1 - smoothstep(TENT_R - 2.5, TENT_R + 1.5, t.d);
    const path = 1 - smoothstep(TENT_PATH_HALF, TENT_PATH_HALF + 1.2, t.path);
    const k = Math.max(pad, path);
    if (k > 0) tmpColor.lerp(cVillageGround, k * 0.9);
  }
  // Lacs : vasière sombre sous l'eau, grève claire sur la frange découverte.
  // La transition est calée sur u (distance normalisée au rivage), donc elle
  // épouse exactement le contour lobé au lieu de baver en cercle.
  lakeQuery(wx, wz);
  if (lq.l !== null) {
    if (lq.u < 1) {
      tmpColor.lerp(cLakeBed, 0.55 + 0.4 * (1 - lq.u)); // fond vaseux
    } else {
      const shore = 1 - smoothstep(1, 1.16, lq.u);
      if (shore > 0) tmpColor.lerp(cShore, shore * 0.85); // grève humide
    }
  }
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

// Hauteur normalisée DANS le houppier (0 au plus bas du feuillage, 1 à la
// cime), estampée par géométrie. C'est ce qui manquait au feuillage : le
// dégradé ne reposait que sur la NORMALE (vUpN), qui sculpte la forme mais ne
// distingue pas le haut du bas de l'arbre. La référence, elle, a des cimes
// très claires et des dessous franchement à l'ombre.
function stampCanopyHeight(g) {
  g.computeBoundingBox();
  const y0 = g.boundingBox.min.y, y1 = g.boundingBox.max.y;
  const p = g.attributes.position;
  const a = new Float32Array(p.count);
  const inv = 1 / Math.max(1e-4, y1 - y0);
  for (let i = 0; i < p.count; i++) a[i] = (p.getY(i) - y0) * inv;
  g.setAttribute('aCanopy', new THREE.BufferAttribute(a, 1));

  // Teinte propre à CHAQUE FACETTE. C'est ce qui sépare un feuillage stylisé
  // d'une boule polygonale : sans ça, toutes les faces partagent le vert de
  // l'instance et le houppier se lit comme un volume froissé. Teintées une à
  // une, les facettes deviennent des paquets de feuilles. Les géométries sont
  // NON INDEXÉES (icosphères fusionnées), donc 3 sommets consécutifs = 1 face.
  const f = new Float32Array(p.count);
  let seed = 0x2545f491;
  for (let i = 0; i < p.count; i += 3) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const t = seed / 4294967296;
    f[i] = f[i + 1] = f[i + 2] = t;
  }
  g.setAttribute('aFacet', new THREE.BufferAttribute(f, 1));
  return g;
}

// --- FEUILLAGE « DUVETEUX » (technique du folio 2025 de Bruno Simon) --------
// Une boule de feuillage n'est plus une sphère polygonale mais un NUAGE de
// petits plans découpés en alpha (des grappes de feuilles), toujours tournés
// vers la caméra. Leurs normales sont celles de la SPHÈRE porteuse : la
// lumière glisse sur l'ensemble comme sur un volume lisse, tandis que la
// découpe donne la silhouette ébouriffée. Aucune facette ne se lit plus.
//
// Texture : une vingtaine de feuilles en fuseau, dégradé clair au centre ;
// le seuil d'alpha (shader) les découpe. Générée ici, rien à charger.
const LEAF_TEX = (() => {
  const S = 128;
  const cv = document.createElement('canvas');
  cv.width = cv.height = S;
  const ctx = cv.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, S, S);
  ctx.globalCompositeOperation = 'lighten';
  const rnd = mulberry32(0x1eaf);
  for (let i = 0; i < 24; i++) {
    // dans un disque (pas de bord de quad visible), un peu plus dense au centre
    const a = rnd() * Math.PI * 2, d = Math.sqrt(rnd()) * S * 0.33;
    const len = S * (0.09 + rnd() * 0.05);
    ctx.save();
    ctx.translate(S / 2 + Math.cos(a) * d, S / 2 + Math.sin(a) * d);
    ctx.rotate(rnd() * Math.PI);
    ctx.scale(1, 0.55);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, len);
    g.addColorStop(0, '#fff');
    g.addColorStop(1, '#000');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, len, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.NoColorSpace;
  return t;
})();
const LEAF_CUT = 0.35; // seuil de découpe de la texture
// VOIR À TRAVERS (folio) : autour du véhicule À L'ÉCRAN, le seuil de découpe
// monte jusqu'à tout effacer - les houppiers placés DEVANT lui s'ouvrent au
// lieu de le cacher. Seuls les fragments plus proches de la caméra que le
// véhicule sont concernés : la forêt derrière lui reste pleine.
//   xy : position du véhicule en uv écran, z/w : rayons intérieur/extérieur
//   (en hauteurs d'écran), z = 0 coupe l'effet ; depth : sa distance caméra
export const LEAF_SEE = new THREE.Vector4(0.5, 0.5, 0, 0);
export const LEAF_SEE_DEPTH = { value: 0 };
// Ombres portées découpées elles aussi : sans ça, chaque plan projetterait un
// carré plein et l'ombre d'un arbre serait une mosaïque de tuiles.
const LEAF_DEPTH_MAT = new THREE.MeshDepthMaterial({
  depthPacking: THREE.RGBADepthPacking, alphaMap: LEAF_TEX, alphaTest: LEAF_CUT,
});

// blobs : sphères porteuses { r, x, y, z, sx, sy, sz }. Par plan :
//   position : quad TANGENT à la sphère (c'est lui que voit la passe d'ombre)
//   aLeafOff : sommet - centre du quad (le shader recentre puis...)
//   aCorner  : ...décale dans le plan de l'écran (billboard)
function fluffyCanopy(blobs, seed = 1) {
  const rnd = mulberry32(seed * 7919 + 13);
  const pos = [], nor = [], uv = [], off = [], cor = [], fac = [], idx = [];
  const n0 = new THREE.Vector3(), t1 = new THREE.Vector3(), t2 = new THREE.Vector3();
  const c = new THREE.Vector3(), v = new THREE.Vector3(), nn = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0), X = new THREE.Vector3(1, 0, 0);
  const CORNERS = [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
  for (const { r, x = 0, y, z = 0, sx = 1, sy = 1, sz = 1 } of blobs) {
    const count = Math.max(18, Math.round(18 * r * r * (sx + sy + sz) / 3));
    for (let k = 0; k < count; k++) {
      // Direction uniforme, rayon tiré vers la surface (1 - u³)
      const cz = rnd() * 2 - 1, ph = rnd() * Math.PI * 2, sxy = Math.sqrt(1 - cz * cz);
      n0.set(sxy * Math.cos(ph), cz, sxy * Math.sin(ph));
      const rad = r * (1 - Math.pow(rnd(), 3));
      c.set(x + n0.x * rad * sx, y + n0.y * rad * sy, z + n0.z * rad * sz);
      t1.crossVectors(Math.abs(n0.y) > 0.9 ? X : UP, n0).normalize();
      t2.crossVectors(n0, t1);
      const size = r * 0.95 * (0.8 + rnd() * 0.4);
      const rot = rnd() * Math.PI * 2, cr = Math.cos(rot), sr = Math.sin(rot);
      const f = rnd();
      const base = pos.length / 3;
      for (const [u0, v0] of CORNERS) {
        const ox = (u0 * cr - v0 * sr) * size, oy = (u0 * sr + v0 * cr) * size;
        v.copy(c).addScaledVector(t1, ox).addScaledVector(t2, oy);
        pos.push(v.x, v.y, v.z);
        off.push(v.x - c.x, v.y - c.y, v.z - c.z);
        cor.push(ox, oy);
        uv.push(u0 + 0.5, v0 + 0.5);
        // Normale de la sphère, à peine inclinée vers le coin (relief doux)
        nn.copy(n0).multiplyScalar(0.85).addScaledVector(t1, ox / size * 0.3).addScaledVector(t2, oy / size * 0.3).normalize();
        nor.push(nn.x, nn.y, nn.z);
        fac.push(f);
      }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('aLeafOff', new THREE.Float32BufferAttribute(off, 3));
  g.setAttribute('aCorner', new THREE.Float32BufferAttribute(cor, 2));
  g.setIndex(idx);
  // Hauteur dans le houppier (même dégradé qu'avant) ; teinte PAR PLAN
  // (stampCanopyHeight la tirerait par triangle : chaque quad serait coupé
  // en deux teintes)
  stampCanopyHeight(g);
  g.setAttribute('aFacet', new THREE.Float32BufferAttribute(fac, 1));
  g.userData.leafDepth = true;
  return g;
}
// Géométries sans feuilles (jeunes pousses) passant par le même shader : les
// attributs du billboard à zéro le désactivent proprement.
function noLeafAttrs(g) {
  const n = g.attributes.position.count;
  g.setAttribute('aLeafOff', new THREE.Float32BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('aCorner', new THREE.Float32BufferAttribute(new Float32Array(n * 2), 2));
  return g;
}

// Conifère : boules empilées et décroissantes → cône doux et touffu
const pineGeo = fluffyCanopy([
  { r: 2.4, y: 3.3, sy: 0.85 },
  { r: 2.0, y: 4.9, sy: 0.9 },
  { r: 1.5, y: 6.3 },
  { r: 0.95, y: 7.5 },
]);
// Feuillu : grappe de boules décalées → houppier rond et billowy
const blobGeo = fluffyCanopy([
  { r: 2.0, x: 0, y: 4.1 },
  { r: 1.6, x: 1.2, y: 4.7 },
  { r: 1.55, x: -1.1, y: 4.5 },
  { r: 1.5, x: 0.3, y: 5.5, z: -0.2 },
  { r: 1.4, x: -0.3, y: 3.5, z: 0.6 },
], 2);
const bushGeo = fluffyCanopy([
  { r: 0.9, x: 0, y: 0.55, sy: 0.8 },
  { r: 0.7, x: 0.55, y: 0.5 },
  { r: 0.65, x: -0.5, y: 0.6 },
], 3);
const rockGeo = new THREE.IcosahedronGeometry(1, 0);
// Botte de foin : cylindre couché dans les chaumes
const baleGeo = new THREE.CylinderGeometry(0.75, 0.75, 1.3, 12);
baleGeo.rotateZ(Math.PI / 2);
baleGeo.translate(0, 0.75, 0);
// Touffe de céréales : cinq tiges inclinées coiffées d'un épi - instanciée en
// rangs alignés sur les bandes peintes au sol, les champs poussent en 3D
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
  // Même attribut que les houppiers : sans lui, l'attribut manquant vaudrait 0
  // côté GPU et les jeunes pousses sortiraient uniformément à la teinte d'ombre.
  return noLeafAttrs(stampCanopyHeight(mergeGeometries(parts)));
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
// --- Maisons de village : corps + pignons (façade), toit à deux pans débordant
// avec faîtière et cheminée (terre cuite), vitres sombres, porte et volets
// colorés par instance. Quatre InstancedMesh par variante, posés d'un bloc.
function makeHouse(W, D, wallH, roofH, floors) {
  const ov = 0.35; // débord de toit
  // Corps : boîte + pignons triangulaires (même teinte de façade)
  const box = new THREE.BoxGeometry(W, wallH, D).toNonIndexed();
  box.translate(0, wallH / 2, 0);
  const gable = new THREE.BufferGeometry();
  gable.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    W / 2, wallH, D / 2,    W / 2, wallH, -D / 2,    W / 2, wallH + roofH, 0,
    -W / 2, wallH, -D / 2,  -W / 2, wallH, D / 2,    -W / 2, wallH + roofH, 0,
  ]), 3));
  gable.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(12), 2));
  gable.computeVertexNormals();
  const body = mergeGeometries([box, gable]);
  // Toit : deux pans qui débordent, faîtière, cheminée
  const slope = Math.hypot(D / 2 + ov, roofH) + 0.25;
  const ang = Math.atan2(roofH, D / 2 + ov);
  const panN = new THREE.BoxGeometry(W + ov * 2, 0.13, slope);
  panN.rotateX(ang);
  panN.translate(0, wallH + roofH / 2 + 0.04, (D / 2 + ov) / 2);
  const panS = new THREE.BoxGeometry(W + ov * 2, 0.13, slope);
  panS.rotateX(-ang);
  panS.translate(0, wallH + roofH / 2 + 0.04, -(D / 2 + ov) / 2);
  const ridge = new THREE.BoxGeometry(W + ov * 2 + 0.1, 0.14, 0.34);
  ridge.translate(0, wallH + roofH + 0.06, 0);
  const chimney = new THREE.BoxGeometry(0.55, 1.15, 0.55);
  chimney.translate(W * 0.28, wallH + roofH * 0.5 + 0.4, -D * 0.18);
  const roof = mergeGeometries([panN, panS, ridge, chimney]);
  // Menuiseries : vitre sombre encadrée d'une paire de volets
  const glassParts = [], woodParts = [];
  const winW = 0.95, winH = 1.15;
  const addWin = (wx, wy, sgn) => {
    const g = new THREE.BoxGeometry(winW, winH, 0.16);
    g.translate(wx, wy, sgn * (D / 2 + 0.03));
    glassParts.push(g);
    for (const ss of [-1, 1]) {
      const sh = new THREE.BoxGeometry(0.3, winH + 0.06, 0.09);
      sh.translate(wx + ss * (winW / 2 + 0.19), wy, sgn * (D / 2 + 0.05));
      woodParts.push(sh);
    }
  };
  const door = new THREE.BoxGeometry(1.05, 2.05, 0.14);
  door.translate(-W * 0.22, 1.03, D / 2 + 0.03);
  woodParts.push(door);
  addWin(W * 0.14, 1.62, 1);
  if (W > 8) addWin(W * 0.37, 1.62, 1);
  addWin(W * 0.05, 1.62, -1);
  if (floors === 2) { addWin(-W * 0.22, wallH - 1.15, 1); addWin(W * 0.14, wallH - 1.15, 1); }
  return { body, roof, glass: mergeGeometries(glassParts), wood: mergeGeometries(woodParts), W, D };
}
const HOUSE_VARIANTS = [
  makeHouse(7.5, 5.4, 3.0, 1.9, 1),    // mas
  makeHouse(10.5, 5.8, 3.2, 2.05, 1),  // longère
  makeHouse(6.2, 5.2, 5.2, 1.8, 2),    // maison de village R+1
];

// Panneau de clôture (2,2 m) : deux poteaux + trois lisses - instancié sur le
// périmètre des parcelles de villas, étiré via l'échelle x
const fenceGeo = (() => {
  const parts = [];
  for (const px of [-0.95, 0.95]) {
    const post = new THREE.BoxGeometry(0.14, 1.15, 0.14);
    post.translate(px, 0.575, 0);
    parts.push(post);
  }
  for (const py of [0.32, 0.68, 1.02]) {
    const rail = new THREE.BoxGeometry(2.2, 0.15, 0.05);
    rail.translate(0, py, 0);
    parts.push(rail);
  }
  return mergeGeometries(parts);
})();

const SHARED_GEOS = new Set([trunkGeo, pineGeo, blobGeo, bushGeo, rockGeo, baleGeo, sproutGeo, stumpGeo, logGeo]);
for (const hv of HOUSE_VARIANTS) {
  SHARED_GEOS.add(hv.body); SHARED_GEOS.add(hv.roof);
  SHARED_GEOS.add(hv.glass); SHARED_GEOS.add(hv.wood);
}
SHARED_GEOS.add(fenceGeo);

const trunkMat = new THREE.MeshStandardMaterial({ color: '#7a5230', flatShading: true });
// Bois mort : blanc + couleur d'instance (gris délavé, ou charbon après le feu)
const deadMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.9 });
// Feuillage lissé + dégradé fondé sur l'orientation : faces vers le haut
// éclaircies, dessous assombri → fausse GI douce, look moelleux.
// La recette est nommée : la basse végétation en dérive pour recevoir SA propre
// consommation par le feu (voir makeLeafMat plus bas). Sans matériaux distincts,
// donner une hauteur de fauche aux buissons la donnerait aussi aux houppiers,
// qui sont dix fois plus hauts et perchés — leurs cimes s'écraseraient en
// galettes dès que le sol s'embraserait sous eux.
const LEAF_ON_COMPILE = (shader) => {
  shader.uniforms.uLeafTex = { value: LEAF_TEX };
  shader.uniforms.uSee = { value: LEAF_SEE };
  shader.uniforms.uSeeRes = { value: FOG_RES };
  shader.uniforms.uSeeDepth = LEAF_SEE_DEPTH;
  shader.vertexShader = shader.vertexShader
    // BILLBOARD : chaque plan de feuilles est recentré, projeté, puis déplié
    // dans le plan de l'écran. Les patchs chaînés ensuite (fondu de lisière,
    // feu) s'insèrent juste avant project_vertex et voient donc le CENTRE du
    // plan - c'est lui qui porte la position monde, l'ombre reçue, la brûlure.
    .replace('#include <project_vertex>', /* glsl */ `vLeafUv = uv;
      vLeaf = step(1e-6, dot(aCorner, aCorner));
      transformed -= aLeafOff;
      #include <project_vertex>
      {
        float lsc = length(modelMatrix[0].xyz);
        #ifdef USE_INSTANCING
          lsc *= length(instanceMatrix[0].xyz);
        #endif
        mvPosition.xy += aCorner * lsc;
        gl_Position = projectionMatrix * mvPosition;
      }`)
    .replace('#include <common>', /* glsl */ `#include <common>
      attribute float aCanopy;
      attribute float aFacet;
      attribute vec3 aLeafOff;
      attribute vec2 aCorner;
      varying vec2 vLeafUv; varying float vLeaf;
      varying float vUpN; varying float vCan; varying float vTint; varying float vFacet;
      float lhash(vec2 p) { return fract(sin(dot(mod(p, 256.0), vec2(41.3, 289.1))) * 7919.0); }
      float lnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(lhash(i), lhash(i + vec2(1.0, 0.0)), f.x),
                   mix(lhash(i + vec2(0.0, 1.0)), lhash(i + vec2(1.0, 1.0)), f.x), f.y);
      }`)
    .replace('#include <beginnormal_vertex>', /* glsl */ `#include <beginnormal_vertex>
      vUpN = normalize(objectNormal).y;
      vCan = aCanopy;
      vFacet = aFacet;
      // Position MONDE de l'arbre : instanceMatrix seule est relative au chunk,
      // le bruit se répéterait alors à l'identique dans chaque chunk (coutures).
      vec4 wOrigin = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
      vTint = lnoise(wOrigin.xz * 0.018);`);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying float vUpN;\nvarying float vCan;\nvarying float vTint;\nvarying float vFacet;\nvarying vec2 vLeafUv;\nvarying float vLeaf;\nuniform sampler2D uLeafTex;\nuniform vec4 uSee;\nuniform vec2 uSeeRes;\nuniform float uSeeDepth;')
    .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
      if (vLeaf > 0.5) {
        float cut = ${LEAF_CUT.toFixed(3)};
        if (uSee.z > 0.0 && uSeeRes.y > 0.5 && vViewPosition.z < uSeeDepth) {
          vec2 sd = gl_FragCoord.xy / uSeeRes - uSee.xy;
          sd.x *= uSeeRes.x / uSeeRes.y;
          cut = mix(1.01, cut, smoothstep(uSee.z, uSee.w, length(sd)));
        }
        if (texture2D(uLeafTex, vLeafUv).r < cut) discard;
      }`)
    .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
      // 1. DÉGRADÉ VERTICAL : cime éclairée, dessous à l'ombre. C'est le terme
      //    dominant, et celui qui manquait — la normale seule ne le donne pas.
      float can = smoothstep(0.05, 0.78, vCan);
      diffuseColor.rgb *= mix(0.84, 1.08, can);
      // 2. Cimes plus CHAUDES : la référence tire au vert-jaune en haut.
      diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.14, 1.05, 0.70), can * 0.34);
      // 3. Bruit SPATIAL large : les arbres voisins partagent leur teinte, au
      //    lieu du confetti que produit un tirage indépendant par arbre.
      diffuseColor.rgb *= mix(0.93, 1.07, vTint);
      // 4. Normale, conservée mais adoucie : elle sculpte, elle ne tranche plus.
      diffuseColor.rgb *= mix(0.89, 1.10, clamp(vUpN * 0.5 + 0.5, 0.0, 1.0));
      // 5. TEINTE PAR FACETTE : chaque triangle devient un paquet de feuilles.
      //    Sans ce terme, le houppier est un volume uniforme — « que des
      //    polygones ». Les facettes du dessus virent aussi plus clair/chaud,
      //    celles du dessous restent sourdes : la cime accroche la lumière.
      float fv = vFacet;
      diffuseColor.rgb *= mix(0.86, 1.06, fv);
      diffuseColor.rgb = mix(diffuseColor.rgb,
                             diffuseColor.rgb * vec3(1.10, 1.04, 0.78),
                             fv * can * 0.30);`);
};

// tag : clé de cache de programme. Elle DOIT distinguer les variantes, sinon
// three.js leur ferait partager une seule compilation (elles ont la même source
// d'onBeforeCompile) et la première rendue imposerait sa hauteur de fauche aux
// autres — c'est le piège déjà rencontré sur les matériaux de lames.
function makeLeafMat(tag) {
  const m = new THREE.MeshStandardMaterial({ color: '#ffffff', roughness: 0.9 });
  m.onBeforeCompile = LEAF_ON_COMPILE;
  m.customProgramCacheKey = () => tag;
  return m;
}

const leafMat = makeLeafMat('leaf');          // houppiers et pins : pas de fauche
const bushMat = makeLeafMat('leaf|bush');     // buissons : ils brûlent, eux
const sproutMat = makeLeafMat('leaf|sprout'); // jeunes pousses : idem
const rockMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true });
const baleMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.9 });
// Maisons : murs crépis mats, tuiles, menuiseries - teintés par instance
const houseWallMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.95 });
const houseRoofMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.9 });
const houseWoodMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.85 });
const houseGlassMat = new THREE.MeshStandardMaterial({ color: '#ffffff', flatShading: true, roughness: 0.4, metalness: 0.1 });
// Blé et avoine : le champ ONDULE. Des vagues de vent longues traversent la
// parcelle, les épis se couchent puis se redressent (bend ∝ hauteur²), avec un
// léger frisson par touffe. C'était le grand absent : le blé était figé.
// Sol LISSE : avec l'éclairage peint (stylize.js), chaque facette prenait sa
// propre part de teinte d'ombre et le relief se lisait en bandes violettes.
const terrainMat = new THREE.MeshStandardMaterial({ vertexColors: true });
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

// --- FONDU DE LISIÈRE ------------------------------------------------------
// Sur les derniers mètres de terrain chargé, le sol vire à la couleur du ciel
// d'horizon. C'est ce qui fait disparaître l'ARÊTE elle-même : des nuages
// posés à côté d'une découpe nette ne la masquent pas, ils la soulignent. Ici
// la silhouette se dissout dans le fond, coins comme arêtes.
// Appliqué APRÈS l'éclairage (sinon l'ombre rassombrit le fondu) et piloté
// par main.js, uniquement en vue tactique.
// Profil de lisière passé au shader dans une texture 1D (un texel par
// direction) : un rayon unique donnerait soit une bande de fondu de 240 m de
// large - l'amplitude de l'escalier - soit un voile qui rate les crans courts.
// Le rayon est encodé sur un octet dans l'intervalle [0, EDGE_RANGE].
const EDGE_DIRS_TEX = 128;
const EDGE_RANGE = 1024;
const edgeData = new Uint8Array(EDGE_DIRS_TEX * 4);
const edgeTex = new THREE.DataTexture(edgeData, EDGE_DIRS_TEX, 1);
edgeTex.wrapS = THREE.RepeatWrapping;
edgeTex.minFilter = edgeTex.magFilter = THREE.LinearFilter;
edgeTex.needsUpdate = true;
const edgeFade = {
  uEdgeC: { value: new THREE.Vector2(0, 0) },
  uEdgeOn: { value: 0 },
  uEdgeCol: { value: new THREE.Color('#e6ebd9') },
  uEdgeProf: { value: edgeTex },
};

// prof : rayons de lisière (n valeurs, sens trigo depuis +x), color : teinte
// du fond. on = 0 coupe le fondu (vue normale).
export function setEdgeFade(x, z, prof, color, on = 1) {
  edgeFade.uEdgeC.value.set(x, z);
  edgeFade.uEdgeOn.value = on;
  if (color) edgeFade.uEdgeCol.value.copy(color);
  if (prof && prof.length) {
    for (let i = 0; i < EDGE_DIRS_TEX; i++) {
      const v = prof[Math.floor((i / EDGE_DIRS_TEX) * prof.length)];
      edgeData[i * 4] = Math.max(0, Math.min(255, Math.round((v / EDGE_RANGE) * 255)));
    }
    edgeTex.needsUpdate = true;
  }
}

function addEdgeFade(shader) {
  Object.assign(shader.uniforms, edgeFade);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', /* glsl */ `#include <common>
uniform vec2 uEdgeC;
uniform float uEdgeOn;
uniform vec3 uEdgeCol;
uniform sampler2D uEdgeProf;`)
    .replace('#include <dithering_fragment>', /* glsl */ `#include <dithering_fragment>
  if (uEdgeOn > 0.5) {
    vec2 eD = vWxz - uEdgeC;
    float eA = atan(eD.y, eD.x) / 6.2831853 + 0.5;
    float eR = texture2D(uEdgeProf, vec2(eA, 0.5)).r * ${EDGE_RANGE}.0;
    // Fondu serré JUSTE avant la découpe : au-delà, le sol a exactement la
    // couleur du fond et l'escalier n'existe plus visuellement.
    float edF = smoothstep(eR - 115.0, eR - 32.0, length(eD));
    gl_FragColor.rgb = mix(gl_FragColor.rgb, uEdgeCol, edF);
  }`);
}

// Applique le fondu à un objet POSÉ sur le terrain (arbres, buissons, rochers,
// maisons, blé...). C'est indispensable : une fois le sol dissous, ce sont eux
// qui trahissent la découpe, en silhouettes nettes suspendues dans la brume.
// Gère l'instanciation - la position monde d'une instance passe par
// instanceMatrix - et chaîne un éventuel onBeforeCompile existant.
function fadeAtEdge(mat) {
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = function (shader, renderer) {
    if (prev) prev.call(this, shader, renderer);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', /* glsl */ `#include <common>
varying vec2 vWxz;`)
      .replace('#include <project_vertex>', /* glsl */ `
  #ifdef USE_INSTANCING
    vWxz = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xz;
  #else
    vWxz = (modelMatrix * vec4(transformed, 1.0)).xz;
  #endif
  #include <project_vertex>`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */ `#include <common>
varying vec2 vWxz;`);
    addEdgeFade(shader);
  };
}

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
  diffuseColor.rgb *= 0.96 + (g1 - 0.5) * 0.10 + (g2 - 0.5) * 0.14;
  // SOL VÉGÉTAL : au-delà de la portée des lames, c'est le sol qui doit lire
  // « herbe » ou « champ ». Un aplat en facettes trahissait la limite d'un
  // trait net. Deux motifs fins s'ajoutent, dont un ÉTIRÉ qui évoque le sens
  // des brins. Le masque compare le vert au rouge en RATIO, pas en écart : il
  // retient ainsi l'herbe (vert >> rouge) ET les chaumes dorés (vert ~ rouge),
  // tout en écartant la terre, le sol tassé des bourgs et le bitume, qui tirent
  // nettement plus au rouge ou au gris.
  // Deux conditions. Le vert domine le rouge -> écarte la terre, le sol tassé
  // des bourgs et la piste. Le vert domine aussi le bleu -> écarte les GRIS
  // (bitume, roche), que le seul ratio laissait passer à pleine puissance.
  float grassy = smoothstep(0.74, 0.90, diffuseColor.g / max(diffuseColor.r, 0.001))
               * smoothstep(0.10, 0.26, diffuseColor.g - diffuseColor.b);
  if (grassy > 0.0) {
    float m1 = texture2D(uGrain, vWxz * 1.30).r;                       // moucheté serré
    float m2 = texture2D(uGrain, vec2(vWxz.x * 2.7, vWxz.y * 0.55)).r; // stries
    diffuseColor.rgb *= 1.0 + ((m1 - 0.5) * 0.20 + (m2 - 0.5) * 0.15) * grassy;
  }`);
    addEdgeFade(shader);
  };
}
addGroundGrain(terrainMat);
// LE SOL S'EMBRASE. C'est lui qui porte la nappe de feu : les billboards de
// fire.js ne sont que le relief posé dessus. Voir firefield.js — sans ce
// branchement, la ligne de feu reste une collection de flammes séparées avec du
// terrain vert entre elles.
addFireGlow(terrainMat);

// Tout ce qui est POSÉ sur le sol se fond comme lui à la lisière. Sans ça, une
// fois le terrain dissous, arbres et buissons restaient en découpes nettes
// suspendues dans la brume - ils redessinaient exactement la bordure qu'on
// venait d'effacer. (L'herbe est masquée en vue tactique, elle n'y passe pas.)
// (les clôtures partagent houseWoodMat ; lakeMat est traité à sa déclaration,
// plus bas dans le fichier)
for (const m of [trunkMat, deadMat, leafMat, bushMat, sproutMat, rockMat, baleMat,
                 houseWallMat, houseRoofMat, houseWoodMat, houseGlassMat]) {
  fadeAtEdge(m);
}

// --- LA VÉGÉTATION BASSE BRÛLE AVEC LE RESTE -------------------------------
// Elle ne passait pas du tout par le champ de feu : ni incandescence, ni
// carbonisation, ni fauche. Un buisson restait donc VERT au milieu du brasier
// jusqu'à ce que son chunk soit rechargé — le noircissement par charify() ne
// s'applique qu'à la construction. C'est le même défaut de famille que le blé
// debout dans les flammes, sur des objets simplement plus petits.
//
// consumeH est pris sur la boîte englobante RÉELLE de la géométrie : la fauche
// écrête `transformed.y`, donc en unités locales, avant la mise à l'échelle par
// instance. Une valeur devinée raterait la touffe (rien ne se passe) ou
// l'enterrerait d'un coup.
const bbH = (geo) => { geo.computeBoundingBox(); return geo.boundingBox.max.y; };
addFireGlow(bushMat, { consumeH: bbH(bushGeo) });
addFireGlow(sproutMat, { consumeH: bbH(sproutGeo) });
addFireGlow(baleMat, { consumeH: bbH(baleGeo) });   // de la paille sèche, rien de plus
// Les houppiers, eux, reçoivent l'incandescence mais PAS la fauche : un arbre
// qui torche s'embrase de haut en bas, il ne s'aplatit pas au sol. Sa cime
// disparaît quand même — le chunk la retire à la reconstruction (voir cut()).
addFireGlow(leafMat);

// La piste, elle, reçoit le grain + un FONDU D'ALPHA vers ses bords : au lieu
// d'imiter la couleur du terrain (toujours à côté - herbe, champs, brûlé…),
// le ruban devient transparent et laisse voir le vrai sol dessous. L'accord
// est parfait par construction - fini l'effet « scotch posé sur le terrain ».
trailMat.transparent = true;
// DÉCALQUE AU SOL : comme les traces de pneus (tracks.js), la mousse et l'eau,
// il ne doit PAS écrire dans le tampon de profondeur. C'était le seul matériau
// transparent du projet à le faire, et ça cassait tout : chaque rue, chaque
// chunk de piste et le disque de la place sont des mesh SÉPARÉS ; three.js
// trie les transparents par distance, donc l'ordre de dessin dépend de
// l'ORIENTATION DE LA CAMÉRA. Le premier dessiné écrivait de la profondeur sur
// toute son emprise - franges à alpha 0 comprises - et faisait recaler celui
// d'après : morceaux de chaussée avalés, terrain vert qui ressort en coins
// anguleux, et traînées de véhicules qui disparaissent. Le tout changeant au
// moindre mouvement de caméra. Sans écriture de profondeur, les décalques se
// contentent de se peindre les uns sur les autres, dans l'ordre voulu
// (renderOrder), et le relief opaque les masque toujours correctement.
trailMat.depthWrite = false;
// Ordre de peinture des décalques au sol, du dessous vers le dessus :
// chaussées (-2) → place, qui coiffe les rues (-1) → traces de pneus (0,
// tracks.js) → mousse et eau (0,5 et plus). Sans écriture de profondeur, c'est
// CE nombre qui décide du dessus/dessous, plus le hasard du tri par distance.
const ROAD_ORDER = -2;
const PLACE_ORDER = -1;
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
  addEdgeFade(shader);
};

// Palettes RESSERRÉES en clarté : la variation d'un arbre à l'autre vient
// désormais du bruit spatial du shader, qui la fait partager aux voisins. Des
// clartés très écartées par instance redonnaient l'effet confetti.
const PINE_COLORS = ['#8f9e34', '#9aa636', '#86972f', '#a3ab3a'].map((c) => new THREE.Color(c));
// Palette du folio : chênes olive-jaune, et un arbre sur douze roux comme ses bouleaux
const BLOB_COLORS = ['#b4b536', '#c6c238', '#a9ad33', '#d8cf3b', '#bdb834', '#cfc83a',
  '#b0b234', '#c9c43a', '#b8b636', '#d2ca3a', '#aaa931', '#ff7a3a'].map((c) => new THREE.Color(c));
const BUSH_COLORS = ['#b4b536', '#c2be38', '#a9ad33'].map((c) => new THREE.Color(c));
const ROCK_COLORS = ['#a99f93', '#948b80', '#b5aca0'].map((c) => new THREE.Color(c));
const STRAW_COLORS = ['#dcbd72', '#cfa95c', '#e3c987'].map((c) => new THREE.Color(c));
const SPROUT_COLORS = ['#bdbb3a', '#c9c540', '#b0b034'].map((c) => new THREE.Color(c));
const DEADWOOD_COLORS = ['#8a7a5f', '#7b6a52', '#96856a'].map((c) => new THREE.Color(c));
// Villages : façades crème/ocre, toits terre cuite, volets pastel du Midi
const FACADE_COLORS = ['#e9dcc3', '#f0e7d8', '#e3cba4', '#ddc9b3', '#e8d2ae'].map((c) => new THREE.Color(c));
const HROOF_COLORS = ['#b06a4c', '#a75f45', '#bd7a58', '#96604a'].map((c) => new THREE.Color(c));
const SHUTTER_COLORS = ['#7c8aa0', '#7f9c7a', '#a0764f', '#5f7a86', '#8a7f9a'].map((c) => new THREE.Color(c));
const FENCE_COLORS = ['#cfc4ae', '#d8cfbb', '#b9ac93'].map((c) => new THREE.Color(c));
const cGlassDark = new THREE.Color('#3a372e');

// Teinte par instance : chaque arbre dévie un peu de sa couleur de palette -
// casse la répétition des 4-5 teintes quand une forêt entière est à l'écran
function vary(rng, base) {
  const c = base.clone();
  c.offsetHSL((rng() - 0.5) * 0.03, (rng() - 0.5) * 0.10, (rng() - 0.5) * 0.035);
  return c;
}

// Terre fraîchement RETOURNÉE (tranchée coupe-feu) : plus sombre que la piste
const cDug = new THREE.Color('#8f6b45');

// --- Piste de terre : ruban détaillé qui épouse le relief creusé ---
const cDirt = new THREE.Color('#f0a254'); // terre claire : la piste tranche sur le vert
const cDirtDark = new THREE.Color('#d48844');
const cRut = new THREE.Color('#c27a3c');
const cGravel = new THREE.Color('#9d968b');  // piste plus caillouteuse en montagne
const cMossy = new THREE.Color('#b0ad30');   // bande centrale herbeuse entre les traces
// Routes de village : bitume GRIS FROID et assez sombre pour trancher avec la
// terre de la piste sous le soleil ambré (un gris chaud virait au taupe et les
// deux revêtements devenaient indistinguables)
const cAsphalt = new THREE.Color('#75797a');
const cAsphaltDark = new THREE.Color('#5e6263');
const cAsphaltRut = new THREE.Color('#54585a');
const cVillageGround = new THREE.Color('#c4aa7e'); // sol tassé des places de bourg
const cLakeBed = new THREE.Color('#54614a');       // vase du fond, vue au travers de l'eau
const cShore = new THREE.Color('#c2b489');         // grève humide au bord du lac
const cGarden = new THREE.Color('#bfbd38');        // pelouses entretenues des parcelles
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
  mesh.renderOrder = ROAD_ORDER; // sous les traces de pneus (tracks.js : 0)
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

// --- Rubans goudronnés des villages : route d'accès (paramétrée en x), rues
// du bourg (paramétrées le long de leur segment) et disques des carrefours et
// de la place. Chaque rangée n'est émise QUE par le chunk qui contient son
// centre (aucun doublon entre chunks voisins), la rangée suivante est ajoutée
// en fin de course pour des coutures invisibles.
// Éventails transversaux : la chaussée est PLEINE jusqu'à *_HALF, puis une
// frange COURTE (~0,9 m) fond dans le sol. Franges longues = bords baveux.
const ACROSS = (() => {
  const half = [0, 0.55, 1.1, 1.6, 2.0, 2.35, AROAD_HALF, 2.9, 3.5];
  return [...half.slice(1).reverse().map((n) => -n), ...half];
})();
const SCROSS = (() => {
  const half = [0, 0.5, 1.0, 1.5, 1.9, 2.15, SROAD_HALF, 2.7, 3.3];
  return [...half.slice(1).reverse().map((n) => -n), ...half];
})();

function asphaltColor(rel, wx, wz, target) {
  target.copy(cAsphalt);
  // plaques d'usure et rapiéçages
  const patch = noise.noise2D(wx * 0.02 + 91, wz * 0.02) * 0.5 + 0.5;
  target.lerp(cAsphaltDark, patch * 0.55);
  // bandes de roulement légèrement plus sombres
  const g = (Math.abs(rel) - 0.55) / 0.18;
  target.lerp(cAsphaltRut, Math.exp(-g * g) * 0.2);
  // Rive poussiéreuse : SEULEMENT sur l'extrême frange, et légère. Un virage
  // large vers la terre sèche (réglage hérité de la piste) faisait ressembler
  // le bitume à un chemin beige au lieu d'une chaussée grise.
  const edge = smoothstep(1.0, 1.35, Math.abs(rel));
  if (edge > 0) target.lerp(cDry, edge * 0.18);
  target.offsetHSL(0, 0, noise.noise2D(wx * 0.15, wz * 0.15) * 0.008);
  return target;
}

// Émet un ruban d'asphalte : rows = [{x, z, nx, nz, fade, ws?}] (centre de
// rangée, normale transversale, fondu, évasement), cross = éventail
// transversal. fx optionnel : { fade(wx,wz), tint(wx,wz,color) } par sommet -
// utilisé pour fondre la route d'accès dans la piste à la jonction.
function emitAsphaltRibbon(group, rows, cross, halfW, fx, yOff = 0.09) {
  if (rows.length < 2) return;
  const vpr = cross.length;
  const positions = new Float32Array(rows.length * vpr * 3);
  const colors = new Float32Array(rows.length * vpr * 3);
  const fades = new Float32Array(rows.length * vpr);
  const indices = [];
  const edge = cross[vpr - 1];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const ws = r.ws || 1;
    for (let s = 0; s < vpr; s++) {
      const off = cross[s] * ws;
      const wx = r.x + r.nx * off, wz = r.z + r.nz * off;
      const o = (i * vpr + s) * 3;
      positions[o] = wx;
      positions[o + 1] = heightAt(wx, wz) + yOff;
      positions[o + 2] = wz;
      asphaltColor(cross[s] / halfW, wx, wz, rowColor);
      if (fx) fx.tint(wx, wz, rowColor);
      colors[o] = rowColor.r;
      colors[o + 1] = rowColor.g;
      colors[o + 2] = rowColor.b;
      // Opaque jusqu'au bord de chaussée, puis frange TRÈS courte → ARÊTE NETTE
      let f = (1 - smoothstep(halfW * ws, (halfW + 0.5) * ws, Math.abs(off))) * r.fade;
      if (fx) f *= fx.fade(wx, wz);
      fades[i * vpr + s] = f;
    }
  }
  for (let i = 0; i < rows.length - 1; i++) {
    const a = i * vpr, b = a + vpr;
    for (let s = 0; s < vpr - 1; s++) {
      indices.push(a + s, a + s + 1, b + s, a + s + 1, b + s + 1, b + s);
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
  mesh.renderOrder = ROAD_ORDER;
  group.add(mesh);
}

// Disque d'asphalte de la place : posé au-dessus des rubans de rues, jante en
// fondu d'alpha au rayon BRUITÉ - un contour organique, pas un cercle parfait
function emitAsphaltDisc(group, cx, cz, r) {
  const rings = [0, 0.55, 1, 1]; // facteurs de rayon (le dernier = jante fondue)
  const ringFade = [1, 1, 1, 0];
  const N = 26;
  const positions = new Float32Array(rings.length * N * 3);
  const colors = new Float32Array(rings.length * N * 3);
  const fades = new Float32Array(rings.length * N);
  const indices = [];
  for (let j = 0; j < rings.length; j++) {
    for (let k = 0; k < N; k++) {
      const a = (k / N) * Math.PI * 2;
      const ca2 = Math.cos(a), sa2 = Math.sin(a);
      // rayon local bruité : la place mord irrégulièrement sur ses abords.
      // Borné par DISC_BITE / DISC_RIM : au-delà, le disque déborderait de
      // l'emprise (rOut) que connaissent l'herbe, les arbres et la teinte du sol.
      const bite = noise.noise2D(cx * 0.05 + ca2 * 1.7, cz * 0.05 + sa2 * 1.7) * DISC_BITE;
      const rr = rings[j] * (r + bite) + (j === 3 ? DISC_RIM : 0);
      const wx = cx + ca2 * rr, wz = cz + sa2 * rr;
      const o = (j * N + k) * 3;
      positions[o] = wx;
      positions[o + 1] = heightAt(wx, wz) + 0.11; // la place coiffe les rubans de rue
      positions[o + 2] = wz;
      asphaltColor((rr / r) * 0.8, wx, wz, rowColor);
      colors[o] = rowColor.r;
      colors[o + 1] = rowColor.g;
      colors[o + 2] = rowColor.b;
      fades[j * N + k] = ringFade[j];
    }
  }
  for (let j = 0; j < rings.length - 1; j++) {
    for (let k = 0; k < N; k++) {
      const a = j * N + k, a2 = j * N + ((k + 1) % N);
      const b = a + N, b2 = a2 + N;
      indices.push(a, a2, b, a2, b2, b);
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
  mesh.renderOrder = PLACE_ORDER; // la place coiffe les rubans de rue
  group.add(mesh);
}

// Toute la voirie du village v qui appartient au chunk (originX, originZ)
function buildVillageRoads(v, originX, originZ, group) {
  const half = CHUNK_SIZE / 2;
  const x0 = originX - half, x1 = originX + half;
  const z0 = originZ - half, z1 = originZ + half;
  const inChunk = (x, z) => x >= x0 && x < x1 && z >= z0 && z < z1;
  const STEP = 1.6;

  // — Route d'accès : de la jonction avec la piste à l'entrée A du bourg.
  // À l'approche de la piste, la chaussée S'ÉVASE en trompette, se poudre de
  // terre et son bord meurt en frange irrégulière : le raccord se fond dans
  // la piste au lieu de s'arrêter en ligne droite.
  {
    const junctionFx = {
      fade: (wx, wz) => {
        const bite = noise.noise2D(wz * 0.16, wx * 0.16) * 1.2;
        return smoothstep(TRAIL_HALF - 1.6 + bite, TRAIL_HALF + 2.8 + bite, roadDist(wx, wz));
      },
      tint: (wx, wz, c) => {
        // poudrage de terre SERRÉ autour de la piste : étalé sur 14 m, il
        // délavait la chaussée en un grand halo beige au lieu d'un raccord
        const dust = 1 - smoothstep(TRAIL_HALF + 1.2, TRAIL_HALF + 7, roadDist(wx, wz));
        if (dust > 0) c.lerp(cDirt, dust * 0.55);
      },
    };
    const xa = Math.min(v.jx, v.ax), xb = Math.max(v.jx, v.ax);
    let run = [];
    const flush = () => {
      if (run.length > 1) emitAsphaltRibbon(group, run, ACROSS, AROAD_HALF, junctionFx);
      run = [];
    };
    const xs = [xa];
    for (let i = Math.ceil(xa / STEP); i <= Math.floor(xb / STEP); i++) xs.push(i * STEP);
    xs.push(xb);
    for (const x of xs) {
      const az = accessZ(v, x);
      // Évasement près de la jonction (accessWiden, partagé avec les requêtes
      // d'emprise). Il montait à 2,15× : la bouche faisait 13 m de large pour
      // une chaussée de 5 m - un delta de bitume flou, pas un carrefour.
      const r = { x, z: az, nx: 0, nz: 1, fade: 1, ws: accessWiden(v, x) };
      if (inChunk(x, az)) run.push(r);
      else if (run.length) { run.push(r); flush(); }
    }
    flush();
  }

  // — Rues du bourg : un ruban par polyligne. Les embranchements partent
  // tangents à leur rue mère et les rubans se recouvrent aux jonctions
  // (hauteurs décalées de quelques mm contre le z-fighting, couleurs en
  // espace monde → raccords fluides et invisibles). Les rues marquées
  // `fades` finissent en chemin : alpha qui s'efface + poudrage de terre.
  for (let si = 0; si < v.streets.length; si++) {
    const st = v.streets[si];
    const pts = st.pts;
    const last = pts[pts.length - 1];
    const fx = st.fades ? {
      fade: (wx, wz) => smoothstep(2.5, 9, Math.hypot(wx - last.x, wz - last.z)),
      tint: (wx, wz, c2) => {
        const d = 1 - smoothstep(4, 18, Math.hypot(wx - last.x, wz - last.z));
        if (d > 0) c2.lerp(cDirt, d * 0.6);
      },
    } : null;
    const yOff = 0.09 + (si % 4) * 0.004; // posé plus haut : plus de jupe creusée sous les rues
    let run = [];
    const flush = () => {
      if (run.length > 1) emitAsphaltRibbon(group, run, SCROSS, SROAD_HALF, fx, yOff);
      run = [];
    };
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const p0 = pts[Math.max(0, i - 1)];
      const p1 = pts[Math.min(pts.length - 1, i + 1)];
      let tx2 = p1.x - p0.x, tz2 = p1.z - p0.z;
      const tl = Math.hypot(tx2, tz2) || 1;
      tx2 /= tl; tz2 /= tl;
      const r = { x: p.x, z: p.z, nx: -tz2, nz: tx2, fade: 1 };
      if (inChunk(p.x, p.z)) run.push(r);
      else if (run.length) { run.push(r); flush(); }
    }
    flush();
  }

  // — La place
  for (const c of v.discs) {
    if (inChunk(c.x, c.z)) emitAsphaltDisc(group, c.x, c.z, c.r);
  }
}

// --- Herbe : brins courbes instanciés qui ondulent au vent, dégradé racine
// sombre → pointe dorée, variation par brin. Vent animé dans le vertex shader.
// PELOUSE RASE. La hauteur est ce qui sépare une pelouse d'une prairie : à
// 46 cm avec une dispersion de 0,22 m à 1,41 m, la masse se lisait en poils
// épars. Le registre « végétation haute » reste tenu par le blé, ce qui rend
// enfin le contraste pelouse / champ lisible.
const GRASS_H = 0.42;
const TUFT_N = 8;     // lames par touffe : des PAQUETS de lames larges (caméra haute : une lame fine scintille)
const TUFT_R = 0.20;  // rayon du paquet au sol

// Une LAME : quad LARGE à pointe ARRONDIE. La référence n'est pas faite de
// brins effilés en volume mais de sprites 2D — d'où la largeur et le sommet
// rond. 6 paliers, dont deux resserrés en haut pour arrondir la pointe.
function makeBladeGeo(h, w, curve = 1) {
  // 4 paliers seulement : à cette densité le nombre de sommets par lame décide
  // de tout. Le sommet reste arrondi (dernière largeur non nulle, jamais une
  // pointe), ce qui est LA signature de la référence.
  const t  = [0, 0.42, 0.78, 1.0];       // paliers, en fraction de hauteur
  const rw = [0.78, 1.00, 0.94, 0.46];   // large, puis sommet arrondi
  // Cambrure, en fraction de la hauteur. À 0.80 la pointe partait à 80 % de la
  // hauteur vers l'avant : brins couchés, touffe plus large que haute, lue en
  // étoile depuis la caméra de poursuite. L'originale valait 0,24/0,46 ≈ 0.52.
  // `curve` module la cambrure : elle vaut une fraction de la HAUTEUR, donc une
  // lame haute part d'autant plus loin. Un épi de blé doit rester droit.
  const rc = [0, 0.06 * curve, 0.20 * curve, 0.34 * curve];
  const pos = [];
  for (let i = 0; i < t.length; i++) {
    const y = t[i] * h, z = rc[i] * h, x = rw[i] * w;
    pos.push(-x, y, z, x, y, z);
  }
  const idx = [];
  for (let i = 0; i < t.length - 1; i++) {
    const a = i * 2;
    idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

// TOUFFE en CROIX : TUFT_N lames qui se TRAVERSENT, réparties sur 180° (elles
// sont DoubleSide, donc 180° couvrent tout le tour). C'est la parade classique
// aux sprites 2D : une lame plate s'efface vue par la tranche, des lames
// croisées gardent une silhouette pleine sous tout angle - et sans les faire
// pivoter vers la caméra, ce qui se verrait puisque la caméra orbite.
// L'éventail précédent, lui, étalait les lames au sol : vu d'en haut, des étoiles.
// height : hauteur de référence des lames. lean : inclinaison maximale — le blé
// se tient plus droit que l'herbe. wide : largeur des lames.
function makeTuftGeo(height = GRASS_H, n = TUFT_N, radius = TUFT_R, lean = 0.34, wide = 0.075, curve = 1) {
  const pos = [], idx = [];
  let seed = 1337;                                  // paquet FIGÉ : même touffe partout,
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296; // variété par l'instance
  for (let b = 0; b < n; b++) {
    const h = height * (0.58 + 0.52 * rnd());       // hauteurs mêlées dans le paquet
    const g = makeBladeGeo(h, wide + wide * 0.4 * rnd(), curve);
    g.rotateX(0.05 + lean * rnd());                 // inclinaisons variées, sans coucher
    g.rotateY(rnd() * Math.PI * 2);                 // orientations tous azimuts : le paquet
                                                    // garde une silhouette pleine sous tout
                                                    // angle, sans pivoter vers la caméra
    const a = rnd() * Math.PI * 2;
    const r = radius * Math.sqrt(rnd());            // √ : répartition uniforme sur le disque
    g.translate(Math.cos(a) * r, 0, Math.sin(a) * r);
    const p = g.getAttribute('position');
    const base = pos.length / 3;
    for (let i = 0; i < p.count; i++) pos.push(p.getX(i), Math.max(0, p.getY(i)), p.getZ(i));
    for (const k of g.getIndex().array) idx.push(base + k);
    g.dispose();
  }
  const t = new THREE.BufferGeometry();
  t.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  t.setIndex(idx);
  t.computeVertexNormals();
  return t;
}
const bladeGeo = makeTuftGeo();
// Hauteur RÉELLE de la touffe : les brins sont inclinés, elle culmine donc bien
// en dessous de GRASS_H. Le shader normalise vH là-dessus, sinon le dégradé et
// le rétroéclairage se calent sur une hauteur que la géométrie n'atteint jamais.
bladeGeo.computeBoundingBox();
const TUFT_H = bladeGeo.boundingBox.max.y;

// Émissif chaud, modulé aux seules pointes dans le shader : fausse la lumière
// qui traverse le brin (rétroéclairage), la prairie « respire » au soleil.
// Palette écrite en sRGB (comme toutes les couleurs du projet) puis convertie
// en LINÉAIRE pour le GLSL. Le shader multiplie un albédo déjà linéaire : des
// constantes choisies à l'œil en sRGB en ressortaient ~2x trop claires, alors
// que le sol, lui, passe par THREE.Color et EST converti. D'où des brins qui
// tranchaient sur le sol au lieu de s'y fondre.
const glslCol = (hex) => {
  const c = new THREE.Color(hex);
  return `vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)})`;
};
// Empreintes qui couchent l'herbe. Chaque emplacement est une CAPSULE : un
// segment AB muni d'un rayon, et non plus un disque. C'est ce qui change tout
// pour la traînée. Avec des disques, il fallait en déposer un tous les mètres
// pour que la trace ne perle pas, donc 24 emplacements ne couvraient qu'une
// dizaine de mètres derrière le véhicule. Une capsule couvre TOUT son segment
// sans discontinuité : le même budget porte une traînée plusieurs fois plus
// longue, et la tête de la traînée SUIT la roue au lieu d'être redéposée par
// à-coups. Coût : une boucle bornée par sommet, sautée d'un bloc pour les
// touffes hors du cercle englobant (uPushArea).
export const GRASS_PUSHERS = 32;
// Les emplacements sont testés par GROUPES, chacun muni de son cercle englobant.
// Un cercle unique pour les 32 ne suffit plus : un largage de Canadair pose des
// empreintes à 100 m du joueur, et le cercle qui les contient TOUTES engloberait
// alors tout le paysage - chaque touffe visible parcourrait les 32 emplacements.
// Les empreintes étant rangées par distance, un groupe couvre une portion
// COMPACTE : une touffe n'examine que le groupe qui la concerne.
const PUSH_GROUPS = 4;
const PUSH_PER_GROUP = GRASS_PUSHERS / PUSH_GROUPS;
// Uniformes PARTAGÉS par l'herbe et le blé : même horloge de vent, mêmes
// empreintes de roues. Un véhicule couche donc les deux sans code en double.
const uTimeU = { value: 0 };
const uPushU = { value: Array.from({ length: GRASS_PUSHERS }, () => new THREE.Vector4(0, 0, 0, 0)) };
const uPushRFU = { value: Array.from({ length: GRASS_PUSHERS }, () => new THREE.Vector2(0, 0)) };
const uPushAreaU = { value: Array.from({ length: PUSH_GROUPS }, () => new THREE.Vector3(0, 0, 0)) };
// Repère du LOD de densité : le point d'où le ChunkManager mesure la distance
// des tuiles. Le shader DOIT partir du même point que lui, pas de la caméra -
// celle-ci est 15 m en arrière du véhicule, et les deux mesures ne tomberaient
// jamais d'accord sur la densité d'une tuile.
const uLodCU = { value: new THREE.Vector2(0, 0) };
// Vent : xy = direction (unitaire), z = force 0,3 (faible) à 0,95 (fort). Même
// vent que celui qui pousse le feu, pour que le champ et les flammes racontent
// la même chose.
const uWindU = { value: new THREE.Vector3(0, 1, 0.6) };

// Vent courant, appelé chaque frame par la boucle de jeu.
export function setGrassWind(dx, dz, speed) {
  const l = Math.hypot(dx, dz) || 1;
  uWindU.value.set(dx / l, dz / l, speed);
}
// Largeur de la croissance, exprimée en FRACTION DE DENSITÉ. Une touffe sort de
// terre pendant que la densité de sa tuile progresse de ce montant : vers 30 m
// la densité gagne 2,5 points par mètre, donc 0,10 correspond à ~4 m parcourus.
const GROW_W = 0.10;

// Déclare ce qui couche l'herbe cette frame : [{ x, z, x2, z2, r, force }], au
// plus GRASS_PUSHERS. Une empreinte est une CAPSULE : le segment (x,z)-(x2,z2)
// muni d'un rayon. x2/z2 omis = empreinte ponctuelle (pompier à pied). Un
// segment couvre tout son parcours sans discontinuité, là où des disques
// devaient être redéposés tous les mètres pour ne pas perler - c'est ce qui
// permet une traînée LONGUE sans multiplier les emplacements.
// Les emplacements non fournis sont neutralisés (rayon 0), et le cercle
// englobant est recalculé pour que le shader saute la boucle ailleurs.
export function setGrassPushers(list) {
  const v = uPushU.value, rf = uPushRFU.value;
  for (let i = 0; i < GRASS_PUSHERS; i++) {
    const p = list && list[i];
    if (p && p.r > 0) {
      const bx = p.x2 === undefined ? p.x : p.x2;
      const bz = p.z2 === undefined ? p.z : p.z2;
      v[i].set(p.x, p.z, bx, bz);
      rf[i].set(p.r, p.force === undefined ? 1 : p.force);
    } else { v[i].set(0, 0, 0, 0); rf[i].set(0, 0); }
  }
  // Un cercle par GROUPE d'emplacements consécutifs. Il doit contenir les DEUX
  // bouts de chaque capsule, pas son milieu.
  for (let g = 0; g < PUSH_GROUPS; g++) {
    const a = g * PUSH_PER_GROUP, b = a + PUSH_PER_GROUP;
    let gx = 0, gz = 0, n = 0;
    for (let i = a; i < b; i++) {
      if (rf[i].x <= 0) continue;
      gx += (v[i].x + v[i].z) * 0.5; gz += (v[i].y + v[i].w) * 0.5; n++;
    }
    if (!n) { uPushAreaU.value[g].set(0, 0, 0); continue; }
    gx /= n; gz /= n;
    let rad = 0;
    for (let i = a; i < b; i++) {
      if (rf[i].x <= 0) continue;
      const q = v[i];
      rad = Math.max(rad, Math.hypot(q.x - gx, q.y - gz) + rf[i].x,
                          Math.hypot(q.z - gx, q.w - gz) + rf[i].x);
    }
    uPushAreaU.value[g].set(gx, gz, rad);
  }
}

// Fabrique de matériau de végétation en lames. L'herbe et le blé ne diffèrent
// que par la hauteur de référence, les deux couleurs du dégradé et l'amplitude
// du vent : tout le reste (bruit spatial, écrasement, fondu) est commun.
// Trois leviers de teinte, laissés à leur valeur d'origine par défaut :
// `dry`    : part de doré prise par les plaques sèches (registre des céréales) ;
// `noiseLo`: plancher des plaques sombres ;
// `upBias` : redresse la normale d'éclairage vers le CIEL. Une lame est un quad
//   vertical : sa normale est horizontale, elle n'accroche donc presque pas le
//   soleil (N·L ≈ 0) et reçoit la moitié de la couleur de SOL de la lumière
//   hémisphérique, un olive-jaune (#9ab86a). Monter ce réglage éclaircit et
//   verdit la masse d'un bloc, sans toucher à l'albédo.
function makeBladeMat({ tuftH, bot, top, sway, emissive, gradOff = 0.04, gradSpan = 0.48,
                        dry = 0.30, noiseLo = 0.74, upBias = 0 }) {
  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff', roughness: 0.78, side: THREE.DoubleSide,
    emissive: new THREE.Color(emissive[0], emissive[1], emissive[2]),
  });
  mat.userData.uTime = uTimeU;
  // INDISPENSABLE. Par défaut, Material.customProgramCacheKey() renvoie
  // `this.onBeforeCompile.toString()` - la SOURCE de la fonction. Nos quatre
  // matériaux de végétation sortent tous de cette fabrique, donc de la même
  // fonction littérale : leur clé était identique au caractère près, et
  // three.js ne compilait le shader QU'UNE FOIS pour les quatre. Le premier
  // rendu imposait ses constantes (couleurs, hauteur de référence, dégradé) aux
  // trois autres. Concrètement, l'herbe dessinait avec le shader du BLÉ : sa
  // hauteur était normalisée sur une touffe de 1,10 m alors qu'elle culmine à
  // 0,45 m, donc vH ne dépassait jamais 0,41 et les brins restaient collés à la
  // base sombre du dégradé du blé - des poils bruns sur un sol vert, insensibles
  // à toute retouche de la palette de l'herbe.
  mat.customProgramCacheKey = () =>
    `blade|${bot}|${top}|${tuftH.toFixed(4)}|${sway}|${gradOff}|${gradSpan}|${dry}|${noiseLo}|${upBias}`;
  mat.onBeforeCompile = (shader) => {
  shader.uniforms.uTime = uTimeU;
  shader.uniforms.uPush = uPushU;
  shader.uniforms.uPushRF = uPushRFU;
  shader.uniforms.uPushArea = uPushAreaU;
  shader.uniforms.uLodC = uLodCU;
  shader.uniforms.uWind = uWindU;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', /* glsl */ `#include <common>
      uniform float uTime;
      // Véhicules qui écrasent l'herbe. uPush : xy = bout A, zw = bout B de la
      // capsule, en monde. uPushRF : x = rayon, y = force (rayon 0 =
      // emplacement inutilisé). Tableaux de taille FIXE : GLSL ES 1.00 exige
      // une borne de boucle constante.
      uniform vec4 uPush[${GRASS_PUSHERS}];
      uniform vec2 uPushRF[${GRASS_PUSHERS}];
      // Cercle contenant TOUTES les empreintes actives. Sans ce test, chaque
      // sommet d'herbe parcourrait les 24 emplacements, y compris à 40 m de
      // toute roue. Avec, des tuiles entières sautent la boucle d'un bloc.
      uniform vec3 uPushArea[${PUSH_GROUPS}];
      uniform vec2 uLodC;
      uniform vec3 uWind;
      varying float vH; varying float vRnd; varying float vDry; varying float vNoise;
      // Copie EXACTE de grassFrac() du CPU. Les deux doivent donner le même
      // nombre : le CPU s'en sert pour tronquer count, le shader pour décider
      // quelle touffe est sortie de terre. Un écart et l'un afficherait ce que
      // l'autre croit caché.
      float gFrac(float d) {
        float t = clamp((d - ${GRASS_FLOOD}.0) / ${(GRASS_HORIZON - GRASS_FLOOD).toFixed(1)}, 0.0, 1.0);
        return 1.0 - ${(1 - GRASS_THIN).toFixed(3)} * t * t * (3.0 - 2.0 * t);
      }
      float hash21(vec2 p) { return fract(sin(dot(mod(p, 256.0), vec2(41.3, 289.1))) * 7919.0); }
      float vnoise(vec2 p) {
        vec2 i = floor(p), f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
                   mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
      }`)
    .replace('#include <begin_vertex>', /* glsl */ `#include <begin_vertex>
      vH = clamp(position.y / ${tuftH.toFixed(4)}, 0.0, 1.0);
      vec3 iPos = vec3(instanceMatrix[3][0], instanceMatrix[3][1], instanceMatrix[3][2]);
      vRnd = fract(sin(iPos.x * 12.9898 + iPos.z * 78.233) * 43758.5453);
      // BRUIT SPATIAL à grande échelle (le « Colour Noise » de la référence).
      // C'est LE point : une variation tirée par brin individualise chaque lame
      // et la masse se lit en poils. Un bruit continu en espace monde fait au
      // contraire partager la teinte aux touffes voisines -> plaques douces.
      // Les cellules sont repliées (mod 256) : sans ça, fract(sin(...)) perd
      // toute précision passé quelques milliers de mètres.
      vNoise = vnoise(iPos.xz * 0.075);
      // Sécheresse par plaques (grande échelle) : des zones plus dorées
      vDry = fract(sin(dot(mod(floor(iPos.xz * 0.035), 256.0), vec2(41.3, 289.1))) * 7919.0);
      // VAGUES DE VENT. La phase se mesure LE LONG du vent - dot(position,
      // direction) - donc les crêtes sont perpendiculaires au vent et défilent
      // dans son axe, comme sur un vrai champ. L'ancienne formule ajoutait
      // vRnd * 6.283 DANS le sinus : chaque touffe recevait une phase tirée au
      // hasard, ses voisines ne partageaient donc rien et aucune vague ne
      // pouvait se former - le champ frissonnait uniformément, sans houle. Le
      // hasard par brin ne survit que dans le frisson de pointe, où il a sa
      // place.
      float wsp = uWind.z;                        // 0,30 faible .. 0,95 fort
      float wclk = uTime * (0.45 + wsp * 1.55);   // le vent fort presse le train
      float wp = dot(iPos.xz, uWind.xy);          // abscisse le long du vent
      // RAFALE : enveloppe très longue (140 m) qui court dans l'axe du vent.
      // C'est elle qu'on voit passer sur un champ, cette bande qui file et
      // couche l'herbe devant elle. Mise au carré : des bandes creusées, pas
      // une ondulation molle et continue.
      float gust = 0.5 + 0.5 * sin(wp * 0.045 - wclk * 0.45);
      gust *= gust;
      // Train de houle : deux longueurs d'onde (18 m et 48 m) qui glissent
      float wave = sin(wp * 0.35 - wclk * 1.6)
                 + 0.55 * sin(wp * 0.13 - wclk * 1.05 + 1.7);
      float amp = (0.30 + 1.05 * gust) * (0.45 + wsp);
      float flutter = sin(uTime * 7.0 + vRnd * 30.0) * 0.22 * (0.4 + wsp);
      // Flexion proportionnée à la taille : 20 cm de débattement sur une touffe
      // de 22 cm la couchait à plat à chaque rafale. Une pelouse frémit, elle
      // n'ondule pas — c'est le blé qui garde la grande houle. Le terme constant
      // est le couchage PERMANENT sous vent soutenu : l'herbe ne revient pas à
      // la verticale entre deux vagues, elle reste penchée sous le vent.
      float bend = ((0.55 + wave * 0.75) * amp + flutter) * ${sway.toFixed(3)} * vH * vH;
      transformed.xz += uWind.xy * bend;
      transformed.y -= abs(bend) * 0.4;
      // FONDU DE DISTANCE. La touffe s'ENFONCE dans le sol ; elle ne rapetisse
      // pas. Un facteur d'échelle sur la position amincissait aussi les lames,
      // et une touffe amincie laisse voir le sol ENTRE ses brins : la bande de
      // fondu se lisait comme du blé « transparent », bordée d'une limite nette
      // là où la géométrie finissait de se dissoudre. En descendant la touffe,
      // les lames gardent leur largeur et leur opacité, et c'est la HAUTEUR
      // visible qui décroît - le champ se fait tondre progressivement, ce qui ne
      // dessine aucune frontière. Le sol, opaque, masque la part enterrée.
      // vH est calculé sur position.y d'origine : le dégradé reste accroché au
      // brin, donc ce qui dépasse est bien la POINTE, la partie claire.
      float dCam = distance(iPos.xz, cameraPosition.xz);
      float sink = smoothstep(${(GRASS_VIEW - GRASS_FADE).toFixed(1)}, ${GRASS_VIEW.toFixed(1)}, dCam);

      // CROISSANCE. Le LOD de densité tronque le nombre d'instances dessinées
      // par tuile : sans rien de plus, une touffe qui entre dans le compte
      // APPARAÎT, à taille pleine, d'une frame à l'autre - le popping. Chaque
      // touffe porte donc son rang dans instanceColor.r, et sort de terre quand
      // la densité de sa tuile franchit ce rang. Même mécanique que le fondu de
      // distance : elle monte du sol, elle ne grossit pas.
      // Densité prise à la position de LA TOUFFE, pas de sa tuile. Une densité
      // par tuile faisait des marches tous les 20 m : avec la caméra haute, qui
      // embrasse bien plus que le disque plein autour du camion, ces marches
      // dessinaient une grille dans toute la prairie. Ici elle décroît
      // continûment ; le CPU, lui, garde pour chaque tuile la densité de son
      // point le PLUS PROCHE (le maximum), donc aucune touffe utile n'est
      // tronquée - les surnuméraires restent simplement enterrées.
      float dens = gFrac(distance(iPos.xz, uLodC));
      // La fenêtre de croissance se REFERME quand la densité approche de 1.
      // Sinon les rangs supérieurs à 1 - GROW_W ne poussaient JAMAIS : en zone
      // inondée la densité vaut exactement 1, donc le rang 0,95 restait bloqué à
      // mi-hauteur, à demeure. Soit 10 % des touffes du disque plein en
      // permanence rabougries, et rien ne pouvait les redresser. Le resserrement
      // ne concerne que les tout derniers rangs, ceux qui n'apparaissent qu'à
      // densité quasi pleine - là où la courbe évolue de toute façon très
      // lentement, donc la croissance reste étalée sur plusieurs mètres.
      float gw = min(${GROW_W.toFixed(3)}, max(1.0 - dens, 0.002));
      float grow = clamp((dens - instanceColor.r) / gw, 0.0, 1.0);
      float bury = max(sink, 1.0 - grow);

      // ÉCRASEMENT par les véhicules. Les lames se couchent en s'écartant du
      // point de passage, et se relèvent dès qu'il s'éloigne. Le déplacement se
      // calcule en MONDE puis se ramène dans le repère de la touffe : celle-ci
      // porte une rotation Y propre, un décalage appliqué tel quel partirait
      // dans une direction différente pour chaque touffe.
      vec3 bX = normalize(instanceMatrix[0].xyz);
      vec3 bZ = normalize(instanceMatrix[2].xyz);
      for (int pg = 0; pg < ${PUSH_GROUPS}; pg++) {
      if (uPushArea[pg].z <= 0.0 || distance(iPos.xz, uPushArea[pg].xy) > uPushArea[pg].z) continue;
      for (int pj = 0; pj < ${PUSH_PER_GROUP}; pj++) {
        int pi = pg * ${PUSH_PER_GROUP} + pj;
        float pr = uPushRF[pi].x;
        if (pr <= 0.0) continue;
        // Distance au SEGMENT AB, pas à un point : l'empreinte est une capsule.
        vec2 pa = iPos.xz - uPush[pi].xy;
        vec2 ab = uPush[pi].zw - uPush[pi].xy;
        float ah = clamp(dot(pa, ab) / max(dot(ab, ab), 0.0001), 0.0, 1.0);
        vec2 away = pa - ab * ah;
        float pd = length(away);
        if (pd >= pr) continue;
        // Profil ADOUCI : plein écrasement au cœur, extinction progressive au
        // bord. La rampe linéaire d'avant marquait un cercle net dans l'herbe.
        float k = uPushRF[pi].y * (1.0 - smoothstep(0.30, 1.0, pd / pr));
        vec2 dirW = pd > 0.001 ? away / pd : vec2(1.0, 0.0);
        vec2 dirO = vec2(dot(dirW, bX.xz), dot(dirW, bZ.xz));
        transformed.xz += dirO * k * 0.42 * vH;   // couchées vers l'extérieur
        transformed.y *= 1.0 - 0.78 * k;          // et aplaties
      }
      }

      // ENFOUISSEMENT EN DERNIER, après l'écrasement. L'ordre inverse était un
      // piège : l'écrasement MULTIPLIE transformed.y, or une touffe enfouie a un
      // y NÉGATIF - la multiplier par 0,14 la ramenait vers zéro, c'est-à-dire
      // qu'elle SORTAIT DE TERRE en passant sous une roue. Un renfort roulant à
      // 40 m du joueur, en pleine zone de croissance, faisait ainsi jaillir
      // l'herbe devant lui au lieu de la coucher.
      transformed.y -= bury * ${tuftH.toFixed(4)};`);
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying float vH;\nvarying float vRnd;\nvarying float vDry;\nvarying float vNoise;')
    .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
      // Étage couleur calqué sur le panneau « Colour Shading » de la référence :
      // un DÉGRADÉ vertical (décalage + contraste), puis un BRUIT SPATIAL large
      // qui module la teinte par plaques. Le second point est le décisif : tirer
      // la variation par BRIN (vRnd) fait que chaque lame se détache de sa
      // voisine — la masse se lit alors en poils, puis en fleurs dès qu'elle
      // s'éclaircit. Un bruit continu en espace monde fait au contraire partager
      // la teinte aux touffes voisines, et l'ensemble redevient une masse.
      vec3 bot = ${glslCol(bot)};
      vec3 top = ${glslCol(top)};
      float grad = clamp((vH - ${gradOff.toFixed(3)}) / ${gradSpan.toFixed(3)}, 0.0, 1.0);
      vec3 gcol = mix(bot, top, grad);
      gcol *= mix(${noiseLo.toFixed(3)}, 1.12, vNoise);         // plaques claires / sombres
      gcol = mix(gcol, gcol * ${glslCol('#cbb45e')} * 1.9, vDry * ${dry.toFixed(3)}); // zones sèches
      gcol *= 0.97 + 0.06 * vRnd;                              // grain résiduel, très discret
      // AFFECTATION, pas multiplication : instanceColor nous sert de canal de
      // données (rang + centre de tuile), et le préfixe fragment de three.js
      // définit USE_COLOR dès qu'un instanceColor existe - color_fragment vient
      // donc de multiplier l'albédo par des coordonnées de tuile. On écrase.
      // Sans map ni couleurs de sommets, diffuseColor valait 1 : rien d'autre
      // n'est perdu.
      diffuseColor.rgb = gcol;
      // Pied du brin dans la couleur d'ombre (stylize.js) : la prairie prend
      // sa texture, pointes claires sur fond sombre, comme dans le folio
      pyrExtraShade = (1.0 - smoothstep(0.0, 0.75, vH)) * 0.85;`)
    // Normale redressée vers le ciel — APRÈS le chunk, donc après le
    // retournement DoubleSide (faceDirection) : sinon une lame sur deux, vue de
    // dos, se retrouverait éclairée par le DESSOUS et virerait au noir.
    // Le redressement se fait en fragment et non sur la géométrie pour cette
    // raison exacte.
    // ATTENTION : `normal` est ici en espace VUE, pas en espace monde. Un
    // vec3(0,1,0) écrit tel quel désigne « le haut de l'ÉCRAN » - avec une
    // caméra plongeante il pointe presque à l'horizontale, donc il ne redresse
    // rien, et l'éclairage se mettrait à bouger quand la caméra tourne. Le ciel
    // doit être transporté dans l'espace vue par viewMatrix (fournie d'office
    // par three.js dans le fragment shader).
    .replace('#include <normal_fragment_begin>', /* glsl */ `#include <normal_fragment_begin>
      vec3 skyN = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
      normal = normalize(mix(normal, skyN, ${upBias.toFixed(3)}));`)
    // Le rétroéclairage ne concerne que le haut du brin (les pointes rayonnent)
    .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n  totalEmissiveRadiance *= vH * vH * (0.25 + 0.35 * vNoise);');
  };
  // LES BRINS S'EMBRASENT AVEC LE SOL. Sans ça la nappe de feu s'arrêtait à la
  // surface et la végétation restait verte au milieu du brasier — c'est ce qui
  // trahissait le plus la « collection de flammes ». L'herbe du front devient
  // incandescente, et celle qui est juste devant chauffe avant d'être atteinte
  // (le champ déborde d'environ 3 m sur les cellules encore intactes).
  // consumeH : les lames sont MANGÉES par le feu (fauchées puis enfouies) au
  // rythme du champ, au lieu d'être rasées d'un bloc à l'embrasement de la
  // cellule. Le rasage réel n'intervient qu'à l'extinction, quand il n'y a plus
  // rien à voir disparaître.
  addFireGlow(mat, { consumeH: tuftH });
  return mat;
}

const grassMat = makeBladeMat({
  tuftH: TUFT_H, bot: '#6e6c1f', top: '#c8c53c', sway: 0.075, emissive: [0.03, 0.03, 0.0],
  upBias: 0.92,   // pelouse éclairée comme le sol : plus de moitié d'écran sombre
});

// BLÉ : même touffe dense, mais bien plus HAUTE, plus droite et plus fine — un
// épi ne s'évase pas comme un brin d'herbe. Il pousse dans les mêmes tuiles et
// partage les mêmes empreintes de roues : rouler dans un champ le couche aussi.
// Les épis proprement dits restent portés par la couche des chunks ; cette
// couche-ci fournit la MASSE, qui manquait totalement (des tiges éparses sur un
// aplat jaune).
const WHEAT_H = 1.15;
const wheatTuftGeo = makeTuftGeo(WHEAT_H, 9, 0.15, 0.13, 0.042, 0.32);
wheatTuftGeo.computeBoundingBox();
const WHEAT_TUFT_H = wheatTuftGeo.boundingBox.max.y;
const wheatFieldMat = makeBladeMat({
  tuftH: WHEAT_TUFT_H, bot: '#4f4a1c', top: '#efdd7c', sway: 0.20,
  gradOff: 0.12, gradSpan: 0.72,   // base sombre haute : la masse d'épis prend du volume
  emissive: [0.14, 0.13, 0.04],
  upBias: 0.75,   // moins que la pelouse : un épi dressé garde un peu de modelé
});

// AVOINE : jusqu'ici elle partageait touffe ET matériau avec le blé, donc les
// deux étaient indiscernables — la moitié des terres se lisait comme un seul
// immense champ de blé. Elle est plus BASSE et tire au vert-jaune.
// JEUNES POUSSES : ni pelouse, ni blé mûr. Sur la couche herbe elles sortaient
// vert pelouse et, plantées en rangs, un champ de semis se lisait comme du blé
// vert ; passées sur la couche avoine elles viraient au jaune et ajoutaient
// encore du doré à une campagne qui en avait déjà trop. Elles ont donc leur
// propre teinte, un vert tendre légèrement jaune, sur la géométrie de l'herbe.
const sproutFieldMat = makeBladeMat({
  tuftH: TUFT_H, bot: '#33481a', top: '#93c247', sway: 0.09,
  gradOff: 0.05, gradSpan: 0.52,
  emissive: [0.10, 0.15, 0.04],
  upBias: 0.92,
});

const OAT_H = 0.86;
const oatTuftGeo = makeTuftGeo(OAT_H, 8, 0.17, 0.20, 0.04, 0.42);
oatTuftGeo.computeBoundingBox();
const oatFieldMat = makeBladeMat({
  tuftH: oatTuftGeo.boundingBox.max.y, bot: '#4a5520', top: '#d3dc84', sway: 0.26,
  gradOff: 0.10, gradSpan: 0.66,
  emissive: [0.12, 0.14, 0.04],
  upBias: 0.75,
});

// Fait avancer l'animation de vent de l'herbe ET des céréales (boucle de jeu)
export function updateGrass(t) {
  grassMat.userData.uTime.value = t;
  lakeMat.userData.uTime.value = t;
}

// --- Surface des lacs ---------------------------------------------------
// Nappe translucide en FLAT SHADING dont les sommets ondulent dans le vertex
// shader : les facettes basculent, accrochent le soleil et l'eau scintille -
// même facture low-poly que le reste du jeu, sans texture ni réflexion.
// depthWrite FALSE, comme tous les autres transparents du projet (voir la
// mésaventure de trailMat) : sinon la nappe d'un lac masquerait la gerbe du
// Canadair ou celle du lac d'à côté selon l'orientation de la caméra.
const lakeMat = new THREE.MeshStandardMaterial({
  color: '#4a8ba4', transparent: true, opacity: 0.84,
  roughness: 0.14, metalness: 0.22, flatShading: true,
  side: THREE.DoubleSide, depthWrite: false,
});
fadeAtEdge(lakeMat); // la nappe des lacs se fond elle aussi à la lisière
lakeMat.userData.uTime = { value: 0 };
lakeMat.onBeforeCompile = (shader) => {
  shader.uniforms.uTime = lakeMat.userData.uTime;
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nuniform float uTime;')
    .replace('#include <begin_vertex>', /* glsl */ `#include <begin_vertex>
      vec3 wp = (modelMatrix * vec4(transformed, 1.0)).xyz;
      // Trois trains de vagues d'orientations et de périodes différentes :
      // aucun motif ne se répète visiblement sur la nappe.
      transformed.y += 0.105 * sin(wp.x * 0.25 + uTime * 1.55)
                     + 0.075 * sin(wp.z * 0.31 - uTime * 1.15)
                     + 0.050 * sin((wp.x + wp.z) * 0.17 + uTime * 2.05);`);
};

// Nappe d'un lac : quelques anneaux concentriques suivant le rivage lobé.
// Émise par le chunk qui contient le CENTRE du lac - donc d'un seul tenant,
// jamais recousue entre chunks (le lac tient dans sa cellule par construction).
const LAKE_RINGS = [0, 0.3, 0.55, 0.75, 0.9, 1];
const LAKE_SEG = 64;
function buildLakeSurface(l) {
  const nR = LAKE_RINGS.length;
  const positions = new Float32Array(nR * LAKE_SEG * 3);
  const indices = [];
  for (let j = 0; j < nR; j++) {
    for (let k = 0; k < LAKE_SEG; k++) {
      const a = (k / LAKE_SEG) * Math.PI * 2;
      const rr = lakeRadius(l, a) * LAKE_RINGS[j];
      const o = (j * LAKE_SEG + k) * 3;
      positions[o] = l.cx + Math.cos(a) * rr;
      positions[o + 1] = l.y;
      positions[o + 2] = l.cz + Math.sin(a) * rr;
    }
  }
  for (let j = 0; j < nR - 1; j++) {
    for (let k = 0; k < LAKE_SEG; k++) {
      const a = j * LAKE_SEG + k, a2 = j * LAKE_SEG + ((k + 1) % LAKE_SEG);
      const b = a + LAKE_SEG, b2 = a2 + LAKE_SEG;
      if (j === 0) indices.push(a, b, b2);          // anneau central dégénéré
      else indices.push(a, a2, b, a2, b2, b);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, lakeMat);
  mesh.receiveShadow = true;
  return mesh;
}

// Herbe d'une TUILE de 20 m : mesh instancié autonome, seedé sur (tx,tz) →
// l'herbe repousse identique quand on revient sur une zone déchargée.
function buildGrassTile(tx, tz) {
  if (!showGrass) return [null, null, null, null]; // herbe désactivée dans les paramètres
  const originX = tx * GRASS_TILE;
  const originZ = tz * GRASS_TILE;
  const rng = mulberry32((tx * 73856093) ^ (tz * 19349663) ^ 0x9e3779b9);
  const im = new THREE.InstancedMesh(bladeGeo, grassMat, GRASS_MAX);
  const dummy = new THREE.Object3D();
  const mats = [];   // matrices brutes (16 floats), mélangées avant écriture
  const wmats = [];  // couche blé
  const omats = [];  // couche avoine
  const smats = [];  // couche jeunes pousses
  let gi = 0;
  const n = Math.floor(GRASS_TILE / GRASS_STEP);
  const x0 = originX - GRASS_TILE / 2;
  const z0 = originZ - GRASS_TILE / 2;
  for (let ix = 0; ix < n && gi < GRASS_MAX; ix++) {
    for (let iz = 0; iz < n && gi < GRASS_MAX; iz++) {
      const wx = x0 + (ix + rng()) * GRASS_STEP;
      const wz = z0 + (iz + rng()) * GRASS_STEP;
      if (roadDist(wx, wz) < TRAIL_HALF + 0.5) continue;   // pas sur la piste
      const q = villageQuery(wx, wz);
      // L'herbe repousse dès le BORD DESSINÉ de la chaussée (roadEdge), pas à
      // l'ancienne limite « voirie » qui laissait 70 cm de terre nue au bord de
      // chaque rue - la frange non teintée de cet anneau se découpait en coins
      // d'herbe vive sur la grille du sol.
      if (q.zone === 3 || q.road < q.roadEdge) continue;    // ni bitume, ni maisons
      if (lakeBlocks(wx, wz)) continue;                    // ni dans l'eau, ni sur la grève
      // L'herbe pousse NORMALEMENT dans le bourg (sauf voirie/maisons) : la
      // raréfier sur tout le plateau effaçait la frontière herbe/chaussée et
      // les rues se noyaient dans une zone pâle sans arête lisible.
      if (scorchAt && scorchAt(wx, wz) > 0.5) continue;    // l'herbe brûlée ne repousse pas
      const m = mountainness(wx, wz);
      const farm = farmness(wx, wz, m);
      // Densité forestière ANNULÉE sur les parcelles cultivées. Une parcelle est
      // DÉFRICHÉE : la pose des props y écrase déjà la probabilité d'arbre
      // (pTree = 0.015 au-delà de farm 0.4), mais la végétation basse, elle,
      // continuait de se raréfier sur la carte forestière. Là où un massif
      // recouvrait un champ, on obtenait donc de grands trous lobés en plein blé
      // - une clairière sans le moindre arbre pour la justifier.
      const density = forestDensity(wx, wz) * (1 - smoothstep(0.1, 0.45, farm));
      if (density > 0.55) continue;                        // pas sous la futaie dense
      if (density > 0.2 && rng() < (density - 0.2) * 2.2) continue; // se raréfie en lisière
      // Chaque parcelle doit se LIRE, comme son sol la distingue déjà. Les
      // céréales ont leur propre couche ; les trois variantes d'herbe passent
      // par un simple facteur de taille sur la MÊME couche, donc sans un appel
      // de dessin de plus.
      //
      // SEMIS EN RANGS, repris des modèles d'origine — mais RECALIBRÉS. Les
      // règles d'origine (période 4,2 m, entre-rang entièrement vidé) valaient
      // pour un blé épars, une tige au mètre, où le rang restait une texture.
      // Appliquées à 104 touffes/m² elles creusaient des corridors nus de 2 m :
      // du velours côtelé, pas un champ. Ici les rangs sont quatre fois plus
      // serrés et l'entre-rang est ÉCLAIRCI, jamais vidé.
      //
      // Le seuil de 0.10 suit le SOL, qui vire au champ bien avant 0.35. Mesuré
      // sur 185 798 touffes, farmness est de fait BINAIRE : aucune valeur entre
      // 0.1 et 0.9, inutile d'y mettre une frange progressive.
      let crop = 0;   // 0 = herbe, 1 = blé, 2 = avoine
      let hMul = 1;   // 1 = pelouse hors culture
      let px = wx, pz = wz;
      if (farm > 0.10) {
        const patch = fieldPatch(wx, wz);
        if (patch === 3) continue;             // labour : terre nue
        if (patch === 0 || patch === 4) {      // céréales sur pied
          const a = patch * 0.9 + 0.35;        // chaque culture a son orientation
          const ca = Math.cos(a), sa = Math.sin(a);
          const row = Math.sin((wx * ca + wz * sa) * 6.0);            // rangs de ~1 m
          if (row < -0.15 && rng() < 0.5) continue;                   // entre-rang éclairci
          if (rng() < 0.06) continue;                                 // trous dans les rangs
          const jr = (rng() - 0.5) * 0.9;                             // glissement le long du rang
          px = wx - sa * jr; pz = wz + ca * jr;
          // Le glissement peut faire franchir une limite de parcelle : on
          // reverifie a la position FINALE, sinon du ble se retrouve sur du
          // labour. Le test de rang, lui, est invariant par ce glissement
          // (il se fait LE LONG du rang), pas besoin de le rejouer.
          if (fieldPatch(px, pz) !== patch) continue;
          crop = patch === 0 ? 1 : 2;
        } else if (patch === 1) {              // jeunes semis : rangs plus serrés
          const ca = Math.cos(1.25), sa = Math.sin(1.25);
          const row = Math.sin((wx * ca + wz * sa) * 6.4);
          if (row < -0.15 && rng() < 0.30) continue;   // rangs à peine creusés :
          if (rng() < 0.03) continue;                  // un semis est un tapis
          const jr = (rng() - 0.5) * 0.9;
          px = wx - sa * jr; pz = wz + ca * jr;
          if (fieldPatch(px, pz) !== patch) continue;
          // Jeunes pousses : c'est une CULTURE, pas de l'herbe. Sur la couche
          // herbe elles sortaient vert pelouse, et comme elles sont plantées en
          // rangs, un champ de semis se lisait comme du blé vert. La couche
          // avoine, jaune-vert, leur convient : il suffit de les rapetisser.
          crop = 3;                            // couche « jeunes pousses »
          hMul = 0.78;                         // les plus BASSES de toutes, mais
                                               // denses et d'un vert distinct :
                                               // à 0,24 m et en jaune elles
                                               // laissaient un trou dans le blé
        } else {
          hMul = 1.50;                         // prairie de fauche : herbe HAUTE, sans rangs
        }
      }
      const h = heightAt(px, pz);
      // Plancher calé sur le PLAN D'EAU, pas sur -1 m. La plaine ondule entre
      // -4,6 m et +11 m pour une médiane de +0,3 m : couper à -1 m privait de
      // végétation 24 % du terrain - tous les creux naturels - et découpait de
      // grandes zones nues aux contours lobés, qui suivaient les courbes de
      // niveau et traversaient les parcelles sans rien respecter. L'eau, elle,
      // est déjà tenue par lakeBlocks() plus haut.
      if (h > 54 || h < WATER_LEVEL + 0.4) continue;       // pas d'herbe en altitude ni dans l'eau
      if (Math.abs(heightAt(px + 0.9, pz) - h) > 0.85) continue; // ni sur les talus/parois
      dummy.position.set(px, h - 0.03, pz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      // Hauteur régulière : la dispersion d'origine (facteur 6) donnait des
      // brins épars de tailles hétéroclites, pas un tapis.
      // La hauteur porte la différence, pas la largeur : une touffe grossie
      // uniformément deviendrait un buisson au lieu d'une herbe haute.
      const s = 0.92 + rng() * 0.22;
      const sxz = s * (1 + (hMul - 1) * 0.30);
      dummy.scale.set(sxz, s * (0.92 + rng() * 0.20) * hMul, sxz);
      dummy.updateMatrix();
      if (crop && !showWheat) continue;      // réglage « blé » désactivé
      [mats, wmats, omats, smats][crop].push(dummy.matrix.elements.slice());
      gi++;
    }
  }
  im.dispose();   // l'enveloppe provisoire ne sert plus : une par couche ci-dessous
  if (gi === 0) return [null, null];

  // Ordre MÉLANGÉ, indispensable au LOD : celui-ci ne fait que tronquer `count`.
  // Sans mélange il amputerait une bande rectangulaire de la tuile, puisque les
  // touffes sont posées en balayant une grille. Mélangées, tronquer éclaircit
  // uniformément toute la tuile.
  const layer = (list, geo, mat) => {
    if (!list.length) return null;
    for (let i = list.length - 1; i > 0; i--) {
      const j = (rng() * (i + 1)) | 0;
      const tmp = list[i]; list[i] = list[j]; list[j] = tmp;
    }
    const m = new THREE.InstancedMesh(geo, mat, list.length);
    const arr = m.instanceMatrix.array;
    // instanceColor sert ici de CANAL DE DONNÉES, pas de couleur : le chunk
    // color_fragment de three.js ne multiplie vColor que sous USE_COLOR
    // (couleurs de sommets), jamais sous USE_INSTANCING_COLOR - le rendu est
    // donc rigoureusement inchangé. On y range :
    //   r = rang de l'instance, (i + 0.5) / n. Le LOD tronque `count`, donc une
    //       instance est dessinée exactement quand ce rang passe sous la densité
    //       de la tuile : c'est le seuil auquel elle doit sortir de terre.
    //   gb = centre de la tuile, pour que le shader retrouve cette densité sans
    //       qu'on ait à lui envoyer un uniforme par tuile (les matériaux sont
    //       partagés entre toutes les tuiles, un uniforme serait écrasé).
    const col = new Float32Array(list.length * 3);
    for (let i = 0; i < list.length; i++) {
      arr.set(list[i], i * 16);
      col[i * 3] = (i + 0.5) / list.length;
      col[i * 3 + 1] = originX;
      col[i * 3 + 2] = originZ;
    }
    m.instanceColor = new THREE.InstancedBufferAttribute(col, 3);
    m.instanceMatrix.needsUpdate = true;
    m.userData.full = list.length;
    m.count = list.length;
    m.castShadow = false;
    m.receiveShadow = true; // les ombres des arbres doivent tomber SUR l'herbe, qui couvre tout le sol
    m.frustumCulled = true;
    return m;
  };
  return [layer(mats, bladeGeo, grassMat),
          layer(wmats, wheatTuftGeo, wheatFieldMat),
          layer(omats, oatTuftGeo, oatFieldMat),
          layer(smats, bladeGeo, sproutFieldMat)];
}
// L'herbe n'est PLUS découpée comme le relief. Un chunk fait 80 m : à la
// densité qu'exige « on ne voit plus le sol », un seul chunk plein pèserait des
// millions de sommets alors que sa moitié lointaine est invisible. Des tuiles
// de 20 m permettent de ne garder qu'un disque serré autour du joueur, dense.
const GRASS_TILE = 20;
const GRASS_STEP = 0.34;  // écartement des touffes -> ~104 lames au m² (inondation)
const GRASS_MAX = 3600;   // une tuile pleine : (20 / 0.34)² = 3460
// Densité selon la distance, plutôt qu'un fondu qui escamote l'herbe. Toutes
// les tuiles sont construites à densité d'INONDATION ; les lointaines n'en
// affichent qu'une fraction, en tronquant `count` sur des instances mélangées.
// L'herbe garde donc sa forme partout, il y en a simplement moins au loin.
const GRASS_FLOOD = 12;   // rayon d'inondation : on ne voit plus le sol du tout
const GRASS_VIEW = 128;   // portée totale de l'herbe, en mètres
// Distance à laquelle la densité atteint son plancher. C'EST ELLE qui pilote le
// coût, pas la portée. Étirer la courbe de densité jusqu'à la portée diluerait
// la densité PARTOUT : mesuré, doubler la portée de cette façon triplait le
// nombre de touffes affichées (46 k -> 163 k). En laissant l'horizon là où il
// était, le terrain gagné est parcouru à la densité de bord et le doublement ne
// coûte que +29 % (46 k -> 59 k). Le vrai prix de la portée est ailleurs : les
// tuiles chargées, elles, suivent le CARRÉ du rayon (32 -> 129).
const GRASS_HORIZON = 64;
// Densité de bord quasi NULLE. À 0.20 il restait un cinquième des touffes au
// bord, escamotées d'un coup sur les 3 m de fondu : cette marche dessinait un
// ANNEAU net autour du joueur, entre l'herbe en volume et la texture du sol.
const GRASS_THIN = 0.04;
// Profondeur du fondu, en mètres avant la portée maximale. Une bande ÉTROITE
// était le mauvais réflexe : à 56 m et sous un angle rasant, 8 m de profondeur
// ne couvrent que quelques pixels de haut, donc le dégradé se lit comme un TRAIT
// net - la limite qu'on voyait dans le champ. La bande large ne pose plus le
// problème d'avant (des touffes à demi-hauteur lues comme transparentes) parce
// que le fondu ne rapetisse plus les touffes : il les enfonce (voir le shader).
// Élargi avec la portée : l'enfouissement court sur les 45 derniers mètres.
const GRASS_FADE = 45;
// Courbe en S, et surtout DÉRIVÉE NULLE au bord du disque inondé. L'exposant
// 0.58 d'avant économisait des touffes (35 % du disque plein contre 41 %), mais
// un exposant < 1 a une dérivée INFINIE en t = 0 : la densité perdait 10 points
// dans le premier mètre après le rayon d'inondation, soit une pente de 52 points
// par mètre contre 3 ici. L'œil ne lisait pas un dégradé mais une marche, et
// cette marche dessinait un ANNEAU net autour du joueur. Le rayon d'inondation
// est descendu de 16 à 12 m pour rendre au budget la moitié de ce que la courbe
// douce lui coûte.
const grassFrac = (d) => {
  const t = Math.min(1, Math.max(0, (d - GRASS_FLOOD) / (GRASS_HORIZON - GRASS_FLOOD)));
  return 1 - (1 - GRASS_THIN) * t * t * (3 - 2 * t);
};
const scorchCol = new THREE.Color(); // tampon du fondu vers la cendre
const TRUNKY_GEOS = new Set([trunkGeo, stumpGeo, logGeo]); // carbonisés en « bois », pas en « feuillage »
// Ce qui DISPARAÎT en brûlant (ne noircit pas) : le feuillage des arbres (les
// troncs restent, calcinés → forêt de piquets noirs), les buissons, et les
// cultures rases (blé, jeunes pousses). Il ne reste que le sol cendré + les fûts.
const VANISH_GEOS = new Set([pineGeo, blobGeo, bushGeo, sproutGeo]);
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
  if (geo.userData.leafDepth) im.customDepthMaterial = LEAF_DEPTH_MAT;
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
    // PAS de jupe sous les rues du village : le plateau du bourg est déjà
    // nivelé, et creuser 30 cm sur une grille de 1,7 m dessinait une tranchée
    // en escalier aux bords hachés (l'effet « glitché » des routes goudronnées).
    // Les rubans sont simplement posés un peu plus haut (voir emitAsphaltRibbon).
    pos.setY(i, y);
  }
  geo.computeVertexNormals();
  // Normales prises sur le relief CONTINU (normalAt) et non sur la seule
  // maille du chunk : sinon les sommets de bordure, calculés d'un seul côté,
  // dessinaient la grille des chunks en ombrage lisse. La jupe sous la piste
  // garde ses normales locales (c'est elle qui creuse).
  {
    const nrm = geo.attributes.normal, nv = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
      const wx = originX + pos.getX(i), wz = originZ + pos.getZ(i);
      if (roadDist(wx, wz) < RIBBON_HALF + 0.5) continue;
      normalAt(wx, wz, nv);
      nrm.setXYZ(i, nv.x, nv.y, nv.z);
    }
  }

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
  const sprouts = [], stumps = [], logs = [];
  const dummy = new THREE.Object3D();

  for (let i = 0; i < 300; i++) {
    const wx = originX + (rng() - 0.5) * CHUNK_SIZE;
    const wz = originZ + (rng() - 0.5) * CHUNK_SIZE;
    const d = roadDist(wx, wz);
    if (d < TRAIL_HALF + 2.4) continue; // les arbres frôlent le bord de piste, pas la piste
    if (villageQuery(wx, wz).zone !== 0) continue; // l'emprise du village reste dégagée
    if (lakeBlocks(wx, wz)) continue;              // pas d'arbre les pieds dans l'eau
    if (tentBlocks(wx, wz)) continue;              // ni sur l'aire du poste médical
    const m = mountainness(wx, wz);
    const farm = farmness(wx, wz, m);
    const density = forestDensity(wx, wz);
    const h = heightAt(wx, wz);
    if (h < WATER_LEVEL + 0.4) continue;  // même plancher que l'herbe : un creux
                                          // à -2 m est un pré, pas un étang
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

    // Sous-bois et rochers épars. Pas de caillou dans une parcelle CULTIVÉE :
    // un champ est épierré, et sur un labour la pierre saute aux yeux.
    const r = rng();
    if (r < 0.05 + m * 0.12 && farm <= 0.35) {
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
        if (villageQuery(wx, wz).zone !== 0) continue; // pas de cultures ni haies au bourg
        if (lakeBlocks(wx, wz)) continue;              // ni dans le lac
        if (tentBlocks(wx, wz)) continue;              // ni sur l'aire du poste médical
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
        // Céréales sur pied (blé, avoine) : plus rien ici. Elles sont désormais
        // produites par la couche « blé » des TUILES d'herbe, en touffes denses
        // — les anciennes tiges à épis, éparses sur un aplat jaune, ne tenaient
        // pas la comparaison et se superposaient mal aux nouvelles.
        if (q === 0 || q === 4) continue;
        if (q === 1) { // jeunes pousses : rangs serrés = tapis tendre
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
    if (villageQuery(wx, wz).zone !== 0) continue;
    if (lakeBlocks(wx, wz)) continue;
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
      if (villageQuery(wx, wz).zone === 1) continue; // pas sur le bitume de la jonction
      if (farmness(wx, wz) > 0.35) continue;         // ni dans une parcelle cultivée
      const s = 0.07 + rng() * 0.17;
      dummy.position.set(wx, heightAt(wx, wz) + s * 0.25, wz);
      dummy.rotation.set(rng() * Math.PI, rng() * Math.PI, 0);
      dummy.scale.set(s * (1 + rng() * 0.6), s * 0.7, s * (1 + rng() * 0.4));
      dummy.updateMatrix();
      rocks.push({ m: dummy.matrix.clone(), c: ROCK_COLORS[Math.floor(rng() * ROCK_COLORS.length)] });
    } else { // touffe d'herbe qui mord sur le bord
      const wx = rx + side * (TRAIL_HALF + 0.2 + rng() * 1.8);
      if (villageQuery(wx, wz).zone === 1) continue;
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
    if (villageQuery(wx, wz).zone !== 0) continue;
    if (lakeBlocks(wx, wz)) continue;
    if (forestDensity(wx, wz) > 0.25) continue;
    const farm = farmness(wx, wz);
    if (farm > 0.35 && rng() < farm * 1.2) continue;
    const h = heightAt(wx, wz);
    if (h > 50 || h < WATER_LEVEL + 0.4) continue;
    if (normalAt(wx, wz).y < 0.85) continue;
    const r = rng();
    if (r < 0.62) { // touffe d'herbe / petit buisson rond
      const s = 0.4 + rng() * 0.8;
      dummy.position.set(wx, h - 0.05, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s, s * (0.7 + rng() * 0.6), s);
      dummy.updateMatrix();
      bushes.push({ m: dummy.matrix.clone(), c: BUSH_COLORS[Math.floor(rng() * BUSH_COLORS.length)] });
    } else if (r >= 0.9 && farm <= 0.35) { // petit rocher moussu, hors culture
      const s = 0.3 + rng() * 0.6;
      dummy.position.set(wx, h + 0.1 * s, wz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.set(s * (1 + rng() * 0.4), s * 0.7, s);
      dummy.updateMatrix();
      rocks.push({ m: dummy.matrix.clone(), c: ROCK_COLORS[Math.floor(rng() * ROCK_COLORS.length)] });
    }
  }

  // --- Lac : la nappe est émise ENTIÈRE par le chunk qui contient son centre.
  // Un lac tenant toujours dans sa cellule de 950 m, si son centre est dans ce
  // chunk de 80 m, il partage forcément la cellule du centre du chunk.
  {
    const l = lakeForCell(Math.floor(originZ * INV_LCELL));
    const halfL = CHUNK_SIZE / 2;
    if (l && l.cx >= originX - halfL && l.cx < originX + halfL
          && l.cz >= originZ - halfL && l.cz < originZ + halfL) {
      group.add(buildLakeSurface(l));
    }
  }

  // --- Villages : voirie, maisons, clôtures des parcelles et arbres du bourg ---
  const hByVar = HOUSE_VARIANTS.map(() => null);
  const fencePanels = [];
  {
    const halfC = CHUNK_SIZE / 2;
    const ci = Math.floor(originZ * INV_VCELL);
    for (let c = ci - 1; c <= ci + 1; c++) {
      const v = villageForCell(c);
      if (!v) continue;
      buildVillageRoads(v, originX, originZ, group);
      for (const fp of v.fences) {
        if (fp.x < originX - halfC || fp.x >= originX + halfC) continue;
        if (fp.z < originZ - halfC || fp.z >= originZ + halfC) continue;
        dummy.position.set(fp.x, heightAt(fp.x, fp.z) - 0.06, fp.z);
        dummy.rotation.set(0, fp.rot, 0);
        dummy.scale.set(fp.sx, 1, 1);
        dummy.updateMatrix();
        fencePanels.push({ m: dummy.matrix.clone(), c: fp.c });
      }
      for (const hh of v.houses) {
        if (hh.x < originX - halfC || hh.x >= originX + halfC) continue;
        if (hh.z < originZ - halfC || hh.z >= originZ + halfC) continue;
        dummy.position.set(hh.x, heightAt(hh.x, hh.z) - 0.08, hh.z);
        dummy.rotation.set(0, hh.rot, 0);
        dummy.scale.setScalar(hh.s);
        dummy.updateMatrix();
        const m = dummy.matrix.clone();
        const slot = hByVar[hh.variant]
          || (hByVar[hh.variant] = { body: [], roof: [], glass: [], wood: [] });
        slot.body.push({ m, c: hh.fc });
        slot.roof.push({ m, c: hh.rc });
        slot.glass.push({ m, c: cGlassDark });
        slot.wood.push({ m, c: hh.sc });
        // Collision : deux disques le long de la façade
        const HV = HOUSE_VARIANTS[hh.variant];
        const ca = Math.cos(hh.rot), sa = Math.sin(hh.rot);
        const span = HV.W * hh.s * 0.25;
        const rr = (HV.D / 2) * hh.s + 0.4;
        colliders.push({ x: hh.x + ca * span, z: hh.z - sa * span, r: rr });
        colliders.push({ x: hh.x - ca * span, z: hh.z + sa * span, r: rr });
      }
      for (const tt of v.trees) {
        if (tt.x < originX - halfC || tt.x >= originX + halfC) continue;
        if (tt.z < originZ - halfC || tt.z >= originZ + halfC) continue;
        dummy.position.set(tt.x, heightAt(tt.x, tt.z) - 0.1, tt.z);
        dummy.rotation.set(0, rng() * Math.PI * 2, 0);
        dummy.scale.set(tt.s, tt.s * 1.05, tt.s);
        dummy.updateMatrix();
        trunks.push({ m: dummy.matrix.clone() });
        blobs.push({ m: dummy.matrix.clone(), c: vary(rng, BLOB_COLORS[Math.floor(rng() * BLOB_COLORS.length)]) });
        colliders.push({ x: tt.x, z: tt.z, r: 0.45 * tt.s });
      }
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
    // Maisons incendiées : murs noircis, charpente et menuiseries calcinées
    for (const slot of hByVar) {
      if (!slot) continue;
      charify(slot.body, cCharVeg);
      charify(slot.roof, cCharTrunk);
      charify(slot.wood, cCharTrunk);
      charify(slot.glass, cCharTrunk);
    }
    charify(fencePanels, cCharTrunk);
  }
  // Feuillage / buissons / cultures : là où ça a brûlé, ils ne repoussent pas →
  // il ne reste que les fûts noirs dressés sur un sol cendré (forêt calcinée).
  const burned = (it) => scorchAt(it.m.elements[12], it.m.elements[14]) > 0.5;
  const cut = (arr) => (scorchAt ? arr.filter((it) => !burned(it)) : arr);
  const pinesLive = cut(pines), blobsLive = cut(blobs), bushesLive = cut(bushes);
  const sproutsLive = cut(sprouts);

  const veg = []; // végétation noircissable par le feu (les rochers, non)
  addInstances(group, trunkGeo, trunkMat, trunks, true, veg);
  addInstances(group, pineGeo, leafMat, pinesLive, true, veg);
  addInstances(group, blobGeo, leafMat, blobsLive, true, veg);
  addInstances(group, bushGeo, bushMat, bushesLive, false, veg);
  addInstances(group, rockGeo, rockMat, rocks, true);
  addInstances(group, baleGeo, baleMat, bales, true, veg);
  addInstances(group, sproutGeo, sproutMat, sproutsLive, false, veg);
  addInstances(group, stumpGeo, deadMat, stumps, true, veg);
  addInstances(group, logGeo, deadMat, logs, true, veg);
  for (let vi = 0; vi < hByVar.length; vi++) {
    const slot = hByVar[vi];
    if (!slot) continue;
    const HV = HOUSE_VARIANTS[vi];
    addInstances(group, HV.body, houseWallMat, slot.body, true, veg);
    addInstances(group, HV.roof, houseRoofMat, slot.roof, true, veg);
    addInstances(group, HV.glass, houseGlassMat, slot.glass, false, veg);
    addInstances(group, HV.wood, houseWoodMat, slot.wood, false, veg);
  }
  addInstances(group, fenceGeo, houseWoodMat, fencePanels, false, veg);

  return { group, colliders, ground: mesh, veg, ox: originX, oz: originZ };
}

// Rayon d'herbe autour du joueur (en chunks) - bien plus court que la vue :
// l'herbe ne vit que dans un disque proche, le frustum culling fait le reste.

export class ChunkManager {
  constructor(scene) {
    this.scene = scene;
    this.chunks = new Map();
    this.pending = [];
    this.grass = new Map();       // key -> [herbe, blé, avoine, semis], couches possiblement null
    this.grassPending = [];
    this.grassShown = true;
  }

  // Masque/affiche l'herbe déjà construite (vue aérienne : les brins
  // subpixels scintillaient comme des flashs avec le sharpen + bloom -
  // et de 215 m on ne les voit de toute façon pas)
  setGrassShown(v) {
    if (this.grassShown === v) return;
    this.grassShown = v;
    for (const pair of this.grass.values()) for (const m of pair) {
      if (m) m.visible = v;
    }
  }

  // Carbonise une zone chargée : sol fondu vers la cendre, végétation
  // noircie, herbe rasée. Les chunks non chargés récupéreront le même état à
  // la reconstruction via la source scorchAt - appelé par le feu à chaque
  // embrasement de cellule, le front laisse sa trace en temps réel.
  // `raze` : rasage immédiat de l'herbe. Le feu le met à FALSE à l'embrasement
  // et ne rase qu'à l'extinction de la cellule — entre les deux, les lames sont
  // consumées progressivement par le shader (voir addFireGlow dans firefield.js).
  // Rasées dès l'allumage, elles s'évanouissaient d'un bloc sous les flammes.
  scorch(x, z, r, raze = true) {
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
      }
    }
    if (raze) this.razeGrass(x, z, r);
  }

  // Herbe rasée dans un rayon (feu ou tranchée) : matrice d'instance mise à
  // zéro. Boucle sur les TUILES d'herbe, qui ne suivent plus le découpage du
  // relief — c'est pour ça que ce code ne vit plus dans la boucle de chunks.
  razeGrass(x, z, r) {
    const r2 = r * r;
    const t0x = Math.round((x - r) / GRASS_TILE), t1x = Math.round((x + r) / GRASS_TILE);
    const t0z = Math.round((z - r) / GRASS_TILE), t1z = Math.round((z + r) / GRASS_TILE);
    for (let tx = t0x; tx <= t1x; tx++) {
      for (let tz = t0z; tz <= t1z; tz++) {
        const pair = this.grass.get(`${tx},${tz}`);
        if (!pair) continue;
        for (const gm of pair) {
          if (!gm) continue;
          const arr = gm.instanceMatrix.array;
          let gt = false;
          // `full`, pas `count` : le LOD réduit count, mais une touffe masquée
          // par la distance doit rester rasée quand on s'en rapproche.
          for (let i = 0; i < gm.userData.full; i++) {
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
      }
    }
    this.razeGrass(x, z, r);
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
    for (const [, pair] of this.grass) for (const m of pair) if (m) { this.scene.remove(m); m.dispose(); }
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

  // Centre et rayon de la zone RÉELLEMENT chargée, en mètres. Le banc de
  // nuages du bord de carte s'y cale : centré sur la caméra, il glissait au
  // milieu du paysage dès qu'on faisait glisser la vue tactique, alors que le
  // terrain, lui, reste chargé autour du camion.
  loadedArea(out) {
    out.x = Math.round(this._cx || 0) * CHUNK_SIZE;
    out.z = Math.round(this._cz || 0) * CHUNK_SIZE;
    // Disque de chunks de rayon VIEW_RADIUS + 0,5, plus le demi-chunk que
    // couvre le dernier anneau : c'est là que le relief s'arrête net.
    out.r = (VIEW_RADIUS + 0.5) * CHUNK_SIZE + CHUNK_SIZE * 0.5;
    return out;
  }

  // Rayon de la LISIÈRE dans n directions. La zone chargée est un escalier de
  // chunks, pas un disque : un rideau de nuages posé sur un cercle mord sur le
  // terrain dans les rentrants et découvre la découpe dans les saillants.
  // On marche donc vers l'extérieur, direction par direction, jusqu'au dernier
  // chunk présent.
  edgeProfile(out, n) {
    const ox = (this._cx || 0) * CHUNK_SIZE, oz = (this._cz || 0) * CHUNK_SIZE;
    const step = CHUNK_SIZE * 0.5;
    const maxT = (VIEW_RADIUS + 1.5) * CHUNK_SIZE;
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const dx = Math.cos(a), dz = Math.sin(a);
      let r = CHUNK_SIZE;
      for (let t = 0; t <= maxT; t += step) {
        const cx = Math.round((ox + dx * t) / CHUNK_SIZE);
        const cz = Math.round((oz + dz * t) / CHUNK_SIZE);
        if (this.chunks.has(`${cx},${cz}`)) r = t;
      }
      out[i] = r + CHUNK_SIZE * 0.5; // jusqu'au bord extérieur du dernier chunk
    }
    return out;
  }

  update(x, z, budget = 2) {
    const budgetStart = budget;
    const ccx = Math.round(x / CHUNK_SIZE);
    const ccz = Math.round(z / CHUNK_SIZE);
    this._cx = ccx; this._cz = ccz; // mémorisé pour loadedArea()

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

    // --- Herbe : TUILES de 20 m, disque serré autour du joueur ---
    // Découplé du relief exprès. À la densité voulue (~40 lames au m²), un
    // chunk de 80 m coûterait des millions de sommets dont l'essentiel tombe
    // hors de la portée de l'herbe. Avec des tuiles de 20 m on ne construit
    // QUE ce qui est réellement visible, et à pleine densité.
    const tpx = Math.round(x / GRASS_TILE), tpz = Math.round(z / GRASS_TILE);
    const tr = Math.ceil(GRASS_VIEW / GRASS_TILE);
    const grassWanted = new Set();
    for (let dx = -tr; dx <= tr; dx++) {
      for (let dz = -tr; dz <= tr; dz++) {
        const tx = tpx + dx, tz = tpz + dz;
        // Distance au COIN le plus proche : une tuile n'est utile que si une
        // partie d'elle tombe dans la portée, pas seulement son centre.
        const ddx = Math.max(0, Math.abs(tx * GRASS_TILE - x) - GRASS_TILE / 2);
        const ddz = Math.max(0, Math.abs(tz * GRASS_TILE - z) - GRASS_TILE / 2);
        if (Math.hypot(ddx, ddz) > GRASS_VIEW) continue;
        const key = `${tx},${tz}`;
        grassWanted.add(key);
        if (!this.grass.has(key) && !this.grassPending.includes(key)) this.grassPending.push(key);
      }
    }
    this.grassPending.sort((a, b) => {
      const [ax, az] = a.split(',').map(Number);
      const [bx, bz] = b.split(',').map(Number);
      return ((ax - tpx) ** 2 + (az - tpz) ** 2) - ((bx - tpx) ** 2 + (bz - tpz) ** 2);
    });
    // Une tuile est ~16x plus légère qu'un chunk : on peut en poser plusieurs
    // par frame sans à-coup, ce qui évite que l'herbe « rattrape » le véhicule.
    let gbudget = budgetStart * 4;
    while (gbudget-- > 0 && this.grassPending.length > 0) {
      const key = this.grassPending.shift();
      if (this.grass.has(key) || !grassWanted.has(key)) continue;
      const [tx, tz] = key.split(',').map(Number);
      const pair = buildGrassTile(tx, tz);
      this.grass.set(key, pair); // couches à null possibles : pas de reconstruction
      for (const mesh of pair) {
        if (!mesh) continue;
        mesh.visible = this.grassShown;
        this.scene.add(mesh);
        mesh.updateWorldMatrix(false, false); // statique, comme les chunks
        mesh.matrixAutoUpdate = false;
      }
    }

    for (const [key, pair] of this.grass) {
      if (!grassWanted.has(key)) {
        for (const m of pair) if (m) { this.scene.remove(m); m.dispose(); }
        this.grass.delete(key);
      }
    }
    this.grassPending = this.grassPending.filter((k) => grassWanted.has(k) && !this.grass.has(k));

    // --- Densité selon la distance. Rien n'est reconstruit ni réalloué : on ne
    // touche qu'à `count`, et comme les instances sont mélangées, tronquer
    // éclaircit toute la tuile au lieu d'en amputer un bord. La distance est
    // prise au point le PLUS PROCHE de la tuile, pas à son centre : sinon la
    // tuile où se tient le joueur changerait de densité selon l'endroit où il
    // s'y trouve, et le pourtour de la zone inondée serait carré.
    // Le shader recalcule cette même densité pour faire pousser les touffes : il
    // lui faut le point exact d'où on la mesure.
    uLodCU.value.set(x, z);
    for (const [key, pair] of this.grass) {
      if (!pair.some(Boolean)) continue;
      const [gx, gz] = key.split(',').map(Number);
      const cdx = gx * GRASS_TILE - x, cdz = gz * GRASS_TILE - z;
      const ddx = Math.max(0, Math.abs(cdx) - GRASS_TILE / 2);
      const ddz = Math.max(0, Math.abs(cdz) - GRASS_TILE / 2);
      // Densité du point le plus PROCHE = le maximum atteint dans la tuile :
      // le shader enterre chaque touffe selon sa propre distance (densité
      // continue, sans marche aux bords de tuile), le compte ne doit donc
      // jamais couper une touffe que le shader voudrait montrer.
      const frac = grassFrac(Math.hypot(ddx, ddz));
      for (const m of pair) {
        if (!m) continue;
        const c = Math.max(1, Math.round(m.userData.full * frac));
        if (m.count !== c) m.count = c;
      }
    }
  }
}
