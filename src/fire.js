import * as THREE from 'three';
import {
  heightAt, roadDist, forestDensity, mountainness, farmness,
  WATER_LEVEL, TRAIL_HALF, setScorchSource, lakeBlocks,
} from './terrain.js';
import { SimplexNoise } from './noise.js';
import { fireFieldBegin, fireFieldPut, fireFieldEnd, FIELD_CELL } from './firefield.js';
import { makeSmokeVolMaterial, smokeVolU } from './smokevol.js';
import { makeFlameVolMaterial, flameVolU } from './flamevol.js';
import { rotNoise } from './noise3d.js';

// Feu de forêt : automate cellulaire CREUX. Le monde étant infini, il n'y a
// pas de grille globale - les cellules (5 m) ne sont créées qu'autour des
// foyers, et seul le front actif (cellules en feu + voisines) est simulé, à
// cadence fixe. Le combustible d'une cellule se lit dans les champs de biome
// existants : la forêt dense flambe, les cultures crépitent, la roche et la
// piste ne prennent pas. La propagation est poussée par le vent et accélérée
// en montée ; l'eau des lances et du Canadair humidifie les cellules, ce qui
// absorbe la chaleur avant la jauge d'ignition - une barrière qui sèche.

export const CELL = 5;        // taille de cellule (16 par bord de chunk)
// Le champ de feu adresse un texel PAR CELLULE : si les deux tailles divergent,
// la nappe se décale de la simulation (feu peint à côté de ce qui brûle).
if (FIELD_CELL !== CELL) throw new Error('firefield: FIELD_CELL doit valoir CELL');
const TICK = 0.3;             // cadence de simulation (s)
const BASE_SPREAD = 0.3;      // chaleur/s poussée à un voisin plein combustible
const DRY_TIME = 40;          // séchage complet d'une cellule trempée (s)
const MAX_ACTIVE = 850;       // grand foyer : tout l'intérieur flambe, pas qu'un front
const FAR_EXTINGUISH = 2000;  // feu abandonné : tout le front à + de 2 km → extinction
const MAX_FLAMES = 2000;
const MAX_SMOKE = 1400;
// Entraînement des motifs par le vent, en multiples du vecteur vent (lui-même
// déjà pondéré par sa force). Les deux sont volontairement modérés : le feu doit
// suivre le vent, pas partir en course.
const WAVE_ADV = 3.2;    // onde de respiration des flammes
const FLAME_ADV = 3.2;   // champ de turbulence volumétrique
// VIVACITÉ DU BRASIER. La turbulence des flammes monte à cette vitesse (m/s),
// et c'est elle qu'on voit churner. Le terme de vent est le plus gros des deux :
// un feu par vent nul respire lentement, un feu poussé s'emballe visiblement.
// C'est le rendu du même phénomène que la propagation accélérée du CA — sauf
// qu'ici il se lit à l'œil, image par image.
const FLAME_RISE = 5.0;       // m/s par vent nul
const FLAME_RISE_WIND = 7.0;  // m/s supplémentaires à pleine force
// Pencher du mur de feu sous le vent, en MÈTRES de décalage à la crête pour un
// vent de force 1. Le pied reste planté.
//
// PLAFONNÉ À UNE DEMI-CELLULE, et ce n'est pas un réglage d'art. La colonne qui
// monte au-dessus d'une cellule vient de plus en plus en amont à mesure qu'elle
// s'élève ; sa hauteur est donc lue dans le champ à un point décalé du pencher.
// Tant que ce décalage reste sous 2,5 m, le point lu ne quitte pas le texel de
// la cellule, et les quatre texels que l'interpolation bilinéaire y mélange sont
// la cellule et ses voisines IMMÉDIATES — précisément celles que _updateFlames
// balaie pour dimensionner la boîte. La borne est alors exacte. Au-delà, on
// pourrait réclamer la hauteur d'une cellule à deux cases, hors de portée du
// balayage, et la boîte trancherait la colonne.
const FLAME_LEAN = 2.5;
const MAX_EMBERS = 320;
const NEAR_FIRE = 45;         // rayon (m) où l'on se compte « dans » l'incendie
// Le monde n'est chargé qu'à ~400 m (VIEW_RADIUS). Au-delà, un feu continue de
// se propager et de carboniser le sol, mais on NE dépense RIEN en flammes/fumée
// (chunks non chargés = invisibles) : les foyers lointains coûtent ~zéro.
const FLAME_DIST = 380;       // flammes rendues seulement dans ce rayon du joueur
const SMOKE_DIST = 400;       // fumée résiduelle émise seulement dans ce rayon
const MAX_WET = 500;
const WET_TILES = 1500; // tuiles du décalque humide (cellules mouillées + couronne)

// 8 voisins : [dx, dz, 1/distance]
const D = Math.SQRT1_2;
const NEIGH = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, D], [1, -1, D], [-1, 1, D], [-1, -1, D],
];

function smoothstep(a, b, x) {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// ===== Rendu du feu et de la fumée : un seul champ, aucun objet =====
// Rien de tout ça n'est peint sur une carte, et rien n'a de forme propre. Le
// champ de feu (firefield.js) tient en espace monde l'intensité de combustion,
// la hauteur du front et l'altitude de son pied ; le SOL y lit sa nappe, et le
// MUR de flammes en est reconstruit entier par raymarch (flamevol.js) — les
// instances n'y sont plus que des boîtes de parcours, sans silhouette. La fumée
// (smokevol.js) suit le même principe : des sphères de densité qui ne sont que
// des fenêtres sur un champ de turbulence commun.
//
// Le fil directeur est toujours le même : dès qu'un élément visuel porte sa
// PROPRE enveloppe, l'œil se met à compter les objets, et aucun réglage de bruit
// n'y change rien. Un champ continu, des volumes qui n'en sont que des fenêtres.
// Ici ne restent que les braises, qui sont bien de simples points.

// Étincelle : simple point rond doux.
function makeEmberTex() {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.5)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  return new THREE.CanvasTexture(c);
}

const emberTex = makeEmberTex();

// Horloge unique de la combustion. Le bruit 2D et l'intensité qui vivaient ici
// servaient aux flammes et à la fumée en cartes peintes : les deux sont passées
// au raymarch volumétrique, qui lit un bruit 3D partagé (noise3d.js).
const fireUniforms = {
  uTime: { value: 0 },
};

// Champ d'onde des flammes (CPU) : hauteur, balancement et largeur sont lus
// dans CE bruit, aux coordonnées MONDE de chaque flamme. Toutes les flammes
// d'un même secteur partagent donc leur respiration → le front monte et
// redescend ensemble, la nappe « roule ». (Avant, chaque flamme vacillait sur
// sa propre graine : de loin ça lisait comme un tas de flammes séparées.)
const flameWave = new SimplexNoise(4242);

// Le quad ne fait que déclencher le parcours de la boîte de la cellule (voir
// flamevol.js) : il n'a, lui non plus, aucune apparence propre.
const flameGeo = new THREE.PlaneGeometry(1, 1);
// Idem pour la fumée : le quad ne fait que déclencher la traversée de la sphère
// de densité (smokevol.js), il n'a aucune apparence propre.
const puffGeo = new THREE.PlaneGeometry(1, 1);


export class FireSystem {
  constructor(scene, terrain) {
    this.terrain = terrain;
    this.cells = new Map();     // "ix,iz" -> cellule (persiste : mémoire du brûlé)
    this.active = new Set();    // cellules en feu (les seules simulées)
    this.wetCells = new Set();  // cellules humides intactes (séchage + visuel)
    this.acc = 0;

    // Vent : direction et force qui dérivent lentement au fil de la partie
    this.windX = 0;
    this.windZ = 1;
    this.windSpeed = 0.6;
    this.windMode = 'auto';   // 'auto' | 'faible' | 'moyen' | 'fort' (paramètres)

    // Départs de feu spontanés autour du joueur (réglables)
    this.outbreakIn = 18;
    this.autoSpawn = true;    // les feux peuvent démarrer seuls
    this.minTravel = 0;       // distance à parcourir avant le 1er départ (m)
    this.travel = 0;          // distance parcourue par le joueur (posée par main)

    // Résumé pour le HUD et les IA (mis en cache à chaque frame)
    this.info = { burning: 0, dist: 0, dx: 0, dz: 1, cx: 0, cz: 0, nearby: 0, nearFuel: 0 };

    // --- Multijoueur (voir net.js). 0 = solo : rien ne change. 1 = host :
    // le CA tourne ici et chaque transition part en événement (onCA). 2 =
    // client : le CA local est COUPÉ (spread, départs, extinctions), les
    // transitions arrivent du host ; tout le visuel reste local, et l'eau
    // du client remonte au host en événements 'dz' (_dzOut). ---
    this.netMode = 0;
    this.onCA = null;         // host : (type 'i'|'o', cellule) → outbox réseau
    this.netSend = null;      // client : (evt, payload) → envoi au host
    this._dzOut = new Map();  // client : "ix,iz" → eau accumulée à transmettre
    this._nw = null;          // client : vent reçu du host (cible de lissage)

    // --- Flammes : UNE boîte de parcours par cellule qui brûle. Elle ne porte
    // aucune forme — le mur de feu est reconstruit en entier depuis le champ
    // continu (voir flamevol.js), la boîte dit seulement au raymarch où
    // chercher. aCell donne la cellule qu'elle possède, ce qui garantit que deux
    // boîtes qui se recouvrent n'intègrent jamais la même matière. ---
    this.flames = [];           // { x, y, z, h, cell, dead }
    const fgeo = flameGeo.clone();
    this._flAttr = new Float32Array(MAX_FLAMES * 2);
    fgeo.setAttribute('aCell', new THREE.InstancedBufferAttribute(this._flAttr, 2).setUsage(THREE.DynamicDrawUsage));
    this.flameMesh = new THREE.InstancedMesh(fgeo, makeFlameVolMaterial(), MAX_FLAMES);
    this.flameMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.flameMesh.frustumCulled = false;
    this.flameMesh.renderOrder = 2;
    this.flameMesh.count = 0;
    scene.add(this.flameMesh);
    this.smokeCarry = 0;
    this._wavX = 0; this._wavZ = 0;  // décalage accumulé de l'onde (voir _flameHeight)
    this._noiseV = new THREE.Vector3(); // tampon d'advection des champs de bruit
    // Couronne de cellules intactes qui bordent le foyer (voir _manageFlames).
    // Deux ensembles échangés d'une frame à l'autre : aucune allocation.
    this._rim = new Set();
    this._rimPrev = new Set();
    this._burnIdx = new Int32Array(MAX_FLAMES); // boîtes qui brûlent (vs couronne)
    this.emberCarry = 0;
    this.smolder = [];        // cellules brûlées qui couvent (fumée résiduelle)
    this.smolderCarry = 0;
    this._px = 0; this._pz = 0; // position joueur (posée chaque frame)

    // --- Fumée volumétrique : amas de lobes low-poly, éclairés par la scène,
    // en ring buffer, poussés/cisaillés par le vent. Chaque bouffée est un
    // imposteur sphérique raymarché (smokevol.js) : le quad n'a pas d'apparence
    // propre, tout se joue dans la traversée de densité. ---
    const sgeo = puffGeo.clone();
    // x = opacité de cycle de vie, y = graine (décorrèle le bruit par lobe),
    // z = densité (les volutes résiduelles sont plus ténues), w = âge (teinte)
    this._sFade = new Float32Array(MAX_SMOKE * 4);
    sgeo.setAttribute('aSmoke', new THREE.InstancedBufferAttribute(this._sFade, 4).setUsage(THREE.DynamicDrawUsage));
    this.smokeMesh = new THREE.InstancedMesh(sgeo, makeSmokeVolMaterial(), MAX_SMOKE);
    this.smokeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.castShadow = false;
    this.smokeMesh.receiveShadow = false;
    // Après les flammes (2) ET après l'eau (2.5, voir WATER_ORDER dans
    // water.js) : le voile de suie passe DEVANT le feu, comme sur un vrai foyer
    // où la fumée sort du brasier et le masque en partie.
    this.smokeMesh.renderOrder = 3;
    this.smokeMesh.count = 0;
    scene.add(this.smokeMesh);
    this.sp = new Float32Array(MAX_SMOKE * 3);
    this.sage = new Float32Array(MAX_SMOKE);
    this.sdur = new Float32Array(MAX_SMOKE);   // 0 = slot mort
    this.ssize = new Float32Array(MAX_SMOKE);
    this.svy = new Float32Array(MAX_SMOKE);
    this.sseed = new Float32Array(MAX_SMOKE);  // graine de bruit + dérive
    this._sOrder = new Int32Array(MAX_SMOKE);  // tri par profondeur (voir _updateSmoke)
    this._sDist = new Float32Array(MAX_SMOKE);
    // Position de la caméra, posée par main.js. Indispensable au tri : en vue
    // aérienne, la profondeur est l'altitude, pas la distance au joueur.
    this.camPos = null;
    this.scursor = 0;

    // --- Braises : points additifs qui montent depuis les flammes, portés par
    // le vent, s'éteignent en refroidissant. ---
    const embGeo = new THREE.BufferGeometry();
    this.ep = new Float32Array(MAX_EMBERS * 3);
    this.elife = new Float32Array(MAX_EMBERS);   // 1 → 0 (fraction restante)
    this.emax = new Float32Array(MAX_EMBERS);    // durée de vie totale
    this.esize = new Float32Array(MAX_EMBERS);
    this.evx = new Float32Array(MAX_EMBERS);
    this.evy = new Float32Array(MAX_EMBERS);
    this.evz = new Float32Array(MAX_EMBERS);
    this._eLifeAttr = new Float32Array(MAX_EMBERS);
    this._eSizeAttr = new Float32Array(MAX_EMBERS);
    embGeo.setAttribute('position', new THREE.BufferAttribute(this.ep, 3).setUsage(THREE.DynamicDrawUsage));
    embGeo.setAttribute('aLife', new THREE.BufferAttribute(this._eLifeAttr, 1).setUsage(THREE.DynamicDrawUsage));
    embGeo.setAttribute('aSize', new THREE.BufferAttribute(this._eSizeAttr, 1).setUsage(THREE.DynamicDrawUsage));
    embGeo.setDrawRange(0, 0);
    const embMat = new THREE.ShaderMaterial({
      uniforms: { uTex: { value: emberTex } },
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: /* glsl */ `
        attribute float aLife;
        attribute float aSize;
        varying float vLife;
        void main() {
          vLife = aLife;
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_PointSize = aSize * (300.0 / -mv.z);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uTex;
        varying float vLife;
        void main() {
          float d = texture2D(uTex, gl_PointCoord).r;
          // jaune vif à la naissance → rouge en refroidissant
          vec3 col = mix(vec3(1.9, 0.4, 0.06), vec3(2.0, 1.5, 0.6), vLife);
          gl_FragColor = vec4(col, d * vLife);
        }`,
    });
    this.emberMesh = new THREE.Points(embGeo, embMat);
    this.emberMesh.frustumCulled = false;
    this.emberMesh.renderOrder = 2;
    scene.add(this.emberMesh);
    this.ecursor = 0;

    // --- Lumière dynamique : un foyer vacillant qui teinte le décor (surtout
    // la nuit). Suivra le feu le plus proche du joueur, intensité ∝ densité. ---
    this.fireLight = new THREE.PointLight(0xff6a1a, 0, 90, 2);
    this.fireLight.castShadow = false;
    scene.add(this.fireLight);
    this._lightFlicker = 0;

    // --- Éclairage de la fumée volumétrique. Le raymarch ne passe PAS par le
    // pipeline d'éclairage de three.js (il intègre lui-même l'absorption le long
    // du rayon), il lui faut donc le soleil et le ciel à la main. On récupère
    // les lumières déjà présentes dans la scène plutôt que d'exiger un câblage
    // depuis main.js : elles y sont ajoutées avant la création du feu, et les
    // lire à la source garantit que la fumée suit automatiquement les changements
    // d'ambiance (aube, crépuscule, nuit) sans qu'on ait à les recopier. ---
    this._sun = scene.children.find((o) => o.isDirectionalLight) || null;
    this._hemi = scene.children.find((o) => o.isHemisphereLight) || null;
    this._sunDirTmp = new THREE.Vector3(0.6, 0.7, 0.3);

    // --- Zones humides : décalque MULTIPLICATIF qui épouse le terrain.
    // Chaque cellule humide = grille 3×3 collée au relief ; l'intensité se
    // fond bilinéairement entre cellules voisines → une nappe continue, pas
    // des disques. Le blending multiplicatif assombrit/refroidit le sol réel
    // (terre, herbe ou brûlé) : ça lit « sol mouillé », pas « rond posé ». ---
    const wetGeo = new THREE.BufferGeometry();
    this._wetPos = new Float32Array(WET_TILES * 9 * 3);
    this._wetA = new Float32Array(WET_TILES * 9);
    this._wetIdx = new Uint16Array(WET_TILES * 24);
    const wetNorm = new Float32Array(WET_TILES * 9 * 3);
    for (let i = 1; i < wetNorm.length; i += 3) wetNorm[i] = 1; // requis par la passe d'AO
    wetGeo.setAttribute('position', new THREE.BufferAttribute(this._wetPos, 3).setUsage(THREE.DynamicDrawUsage));
    wetGeo.setAttribute('aWet', new THREE.BufferAttribute(this._wetA, 1).setUsage(THREE.DynamicDrawUsage));
    wetGeo.setAttribute('normal', new THREE.BufferAttribute(wetNorm, 3));
    wetGeo.setIndex(new THREE.BufferAttribute(this._wetIdx, 1).setUsage(THREE.DynamicDrawUsage));
    wetGeo.setDrawRange(0, 0);
    const wetMat = new THREE.MeshBasicMaterial({
      color: '#87989e', transparent: true, depthWrite: false,
      blending: THREE.MultiplyBlending,
    });
    wetMat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute float aWet;\nvarying float vWet;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vWet = aWet;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying float vWet;')
        // multiplie par blanc (aucun effet) quand sec, par la teinte quand trempé
        .replace('#include <color_fragment>', '#include <color_fragment>\n  diffuseColor.rgb = mix(vec3(1.0), diffuseColor.rgb, vWet);');
    };
    this.wetMesh = new THREE.Mesh(wetGeo, wetMat);
    this.wetMesh.frustumCulled = false;
    // AVANT la mousse (renderOrder 1) : le multiplicatif ne doit assombrir
    // que le sol, jamais l'ecume blanche dessinee par-dessus
    this.wetMesh.renderOrder = 0.5;
    scene.add(this.wetMesh);
    this._wetDirty = false;

    this._dummy = new THREE.Object3D();

    // Les chunks se reconstruisent depuis la seed quand on revient sur une
    // zone : le terrain nous demande l'état de brûlure pour re-carboniser.
    setScorchSource((x, z) => this.scorchAt(x, z));
  }

  // Degré de brûlure en un point - consulté par terrain.js à la reconstruction
  scorchAt(x, z) {
    const c = this.cells.get(`${Math.floor(x / CELL)},${Math.floor(z / CELL)}`);
    if (!c) return 0;
    if (c.dug) return 2; // tranchée : terre retournée (brune), pas cendre
    return c.st === 2 ? 1 : c.st === 1 ? 0.7 : 0;
  }

  // Tranchée coupe-feu (équipe au sol du VTP) : la cellule est mise à NU -
  // plus de combustible, le feu ne peut ni l'enflammer ni la traverser. Le
  // pont diagonal garde la ligne 4-connexe (même règle que la torche : une
  // chaîne en diagonale laisserait le feu 8-voisins se faufiler entre les
  // coins). `last` = cellule creusée précédente du même sapeur.
  dig(x, z, last = null) {
    const ix = Math.floor(x / CELL);
    const iz = Math.floor(z / CELL);
    const dug = [];
    if (last && Math.abs(ix - last.ix) === 1 && Math.abs(iz - last.iz) === 1) {
      dug.push([ix, last.iz]);
      this._digCell(this._cellAt(ix, last.iz));
    }
    dug.push([ix, iz]);
    this._digCell(this._cellAt(ix, iz));
    // En réseau, la tranchée est diffusée telle quelle (liste de cellules,
    // pont diagonal déjà résolu ici) : le host l'applique au CA, les autres
    // clients l'appliquent en visuel
    if (this.netMode !== 0 && this.netSend) this.netSend('dg', dug);
    return { ix, iz };
  }

  // Tranchée reçue du réseau : _digCell est idempotent et sans garde
  netDig(cells) {
    for (const [ix, iz] of cells) this._digCell(this._cellAt(ix, iz));
  }

  _digCell(c) {
    if (c.dug) return;
    if (c.st === 1) { // on creuse une cellule en feu : étouffée net
      this.active.delete(c);
      c.fh = 0;
      if (c.flames) {
        for (const f of c.flames) f.dead = true;
        c.flames = null;
      }
    }
    c.st = 2;
    c.dug = true;
    c.smolder = 0; // la terre nue ne couve pas
    c.fuel = 0;
    c.heat = 0;
    this.wetCells.delete(c);
    this._wetDirty = true;
    this.terrain.dig(c.x, c.z, CELL * 0.75);
  }

  // Noyage des braises (équipe au sol) : coupe la combustion lente autour du
  // point - les cellules sont purgées au prochain _updateSmolder
  snuffAt(x, z, r, fromNet = false) {
    let n = 0;
    for (const c of this.smolder) {
      const dx = c.x - x;
      const dz = c.z - z;
      if (dx * dx + dz * dz <= r * r && c.smolder > 0) {
        c.smolder = 0;
        n++;
      }
    }
    if (!fromNet && this.netMode !== 0 && this.netSend) {
      this.netSend('sn', [+x.toFixed(1), +z.toFixed(1), r]);
    }
    return n;
  }

  _cellAt(ix, iz) {
    const key = `${ix},${iz}`;
    let c = this.cells.get(key);
    if (c === undefined) {
      const x = (ix + 0.5) * CELL;
      const z = (iz + 0.5) * CELL;
      const gy = heightAt(x, z);
      // st : 0 intacte, 1 en feu, 2 brûlée. heat : jauge d'ignition (0..1).
      // wet : humidité, absorbe la chaleur avant la jauge puis sèche.
      c = { ix, iz, x, z, gy, st: 0, fuel: this._fuelAt(x, z, gy), heat: 0, wet: 0, life: 0,
             lit: 0, flames: null };
      this.cells.set(key, c);
    }
    return c;
  }

  // Combustible 0..1, lu dans les biomes : rien à stocker, rien à pré-peindre
  _fuelAt(x, z, h) {
    if (h <= WATER_LEVEL + 0.4) return 0;                 // fonds noyés du monde
    // Lacs : leur plan d'eau a sa PROPRE altitude, souvent bien au-dessus de
    // WATER_LEVEL - le test de hauteur ci-dessus ne les voit pas. La grève
    // mouillée ne brûle pas non plus : un lac est un vrai coupe-feu.
    if (lakeBlocks(x, z, 1.05)) return 0;
    if (roadDist(x, z) < TRAIL_HALF + 1.2) return 0;      // la piste = pare-feu
    const m = mountainness(x, z);
    let fuel = 0.3 + forestDensity(x, z) * 0.7;           // herbe partout, futaie au max
    fuel = Math.max(fuel, farmness(x, z, m) * 0.55);      // cultures sèches
    fuel *= 1 - smoothstep(45, 66, h);                    // pelouse alpine puis roche
    fuel *= 1 - smoothstep(0.55, 0.85, m) * 0.5;          // haute montagne minérale
    return fuel;
  }

  // Allume une cellule si elle peut brûler (foudre, ou braises futures).
  // Client réseau : l'allumage est une DEMANDE au host - l'événement 'i'
  // reviendra par le flux normal si la cellule prend.
  ignite(x, z) {
    if (this.netMode === 2) {
      if (this.netSend) this.netSend('ig', [+x.toFixed(1), +z.toFixed(1)]);
      return;
    }
    const c = this._cellAt(Math.floor(x / CELL), Math.floor(z / CELL));
    if (c.st === 0 && c.fuel > 0.05) this._igniteCell(c);
  }

  // Contre-feu (torche du pick-up) : feu CONTRÔLÉ - flammes basses, vie
  // courte, et AUCUNE propagation : la bande garde exactement la largeur
  // déposée par la torche. Le sol laissé derrière est brûlé (st=2), donc
  // sans combustible : le vrai feu meurt en arrivant dessus. Par vent
  // soutenu, une cellule peut « échapper » et rallumer en sauvage son
  // voisin sous le vent (voir _step).
  igniteControlled(x, z) {
    const ix = Math.floor(x / CELL);
    const iz = Math.floor(z / CELL);
    // Client réseau : la chaîne de torche (et son pont diagonal) se calcule
    // ICI - le host reçoit une liste de cellules explicites à allumer, avec
    // les mêmes gardes st/fuel que le chemin local
    if (this.netMode === 2) {
      const cells = [];
      const lastN = this._lastTorch;
      if (lastN && Math.abs(ix - lastN.ix) === 1 && Math.abs(iz - lastN.iz) === 1) {
        cells.push([ix, lastN.iz]);
      }
      cells.push([ix, iz]);
      if (this.netSend) this.netSend('tc', cells);
      // PRÉDICTION LOCALE : on allume AUSSI chez nous, immédiatement. Sans
      // elle, le client envoyait un message puis attendait que le host
      // applique et lui réexpédie l'état du CA - un aller-retour complet avant
      // de voir sa propre ligne. Le contre-feu en devenait inutilisable en
      // réseau. Le host reste maître : ses transitions écrasent la prédiction.
      this.netTorch(cells);
      this._lastTorch = { ix, iz }; // optimiste : le host confirme via 'i'
      return;
    }
    const c = this._cellAt(ix, iz);
    // Pont diagonal : la ligne doit rester 4-CONNEXE (une ligne 4-connexe
    // bloque toute propagation 8-voisins). Sans lui, deux gouttes en
    // diagonale laisseraient le feu se faufiler entre leurs coins.
    const last = this._lastTorch;
    if (last && Math.abs(ix - last.ix) === 1 && Math.abs(iz - last.iz) === 1) {
      const b = this._cellAt(ix, last.iz);
      if (b.st === 0 && b.fuel > 0.05) this._igniteCell(b, 1);
    }
    if (c.st === 0 && c.fuel > 0.05) this._igniteCell(c, 1);
    if (c.st !== 0) this._lastTorch = { ix, iz }; // maillon valable (en feu ou déjà brûlé)
  }

  // Torche d'un client, appliquée par le host (mêmes gardes que le local)
  netTorch(cells) {
    for (const [ix, iz] of cells) {
      const c = this._cellAt(ix, iz);
      if (c.st === 0 && c.fuel > 0.05) this._igniteCell(c, 1);
    }
  }

  _igniteCell(c, ctrl = 0) {
    if (this.active.size >= MAX_ACTIVE) return; // st reste 0 : retenté au tick suivant
    c.st = 1;
    c.ctrl = ctrl; // 0 = feu sauvage ; >0 = brûlage dirigé (couronnes restantes)
    c.heat = 1;
    // EMBRASEMENT PROGRESSIF. L'automate est discret : il bascule une cellule
    // entière de 5 m d'un coup, tous les TICK. Sans rampe, le feu ne se propage
    // pas, il se TÉLÉPORTE de carré en carré. `lit` monte de 0 à 1 en ~1 s et
    // pilote à la fois la hauteur des flammes et l'intensité de la nappe : la
    // cellule s'allume au lieu d'apparaître.
    c.lit = 0;
    // Temps de résidence des flammes : l'intérieur du foyer reste en feu pendant
    // que le front avance (zone embrasée, pas un anneau). Court dans l'herbe,
    // TRÈS long en pinède/futaie (le combustible lourd brûle des minutes).
    // Le brûlage dirigé, lui, consume vite sa cellule et s'éteint.
    c.life = ctrl
      ? (4 + c.fuel * 9) * (0.85 + Math.random() * 0.3)
      : (10 + c.fuel * 54) * (0.85 + Math.random() * 0.3);
    this.active.add(c);
    this.wetCells.delete(c);
    this._wetDirty = true;
    // Le sol noircit dès l'embrasement : le front laisse sa trace derrière
    // lui. Trace resserrée pour le brûlage dirigé (bande fine, pas une dalle).
    // `false` : on NE RASE PAS l'herbe maintenant. Le sol noircit tout de suite
    // (il est de toute façon masqué par la nappe de feu), mais les lames restent
    // debout et se font consumer par le shader au rythme du champ de feu. Elles
    // sont rasées pour de bon à l'extinction de la cellule, dans _burnOut.
    this.terrain.scorch(c.x, c.z, CELL * (ctrl ? 0.55 : 0.8), false);
    // Les flammes visuelles ne sont PAS créées ici : _manageFlames les alloue aux
    // seules cellules proches du joueur (voir FLAME_DIST) et les libère quand on
    // s'éloigne → un foyer hors de vue ne coûte aucune flamme.
    if (this.onCA) this.onCA('i', c); // host : diffusé aux clients
  }

  // Allumage reçu du host : mêmes effets visuels que _igniteCell, sans les
  // gardes de simulation (le host a déjà tranché) ni la durée de vie (c'est
  // l'événement 'o' qui éteindra la cellule)
  netIgnite(ix, iz, ctrl) {
    const c = this._cellAt(ix, iz);
    if (c.st === 1) return;
    c.st = 1;
    c.ctrl = ctrl;
    c.heat = 1;
    c.lit = 0;      // même rampe d'embrasement que _igniteCell
    c.life = 1e9;
    this.active.add(c);
    this.wetCells.delete(c);
    this._wetDirty = true;
    // `false` : on NE RASE PAS l'herbe maintenant. Le sol noircit tout de suite
    // (il est de toute façon masqué par la nappe de feu), mais les lames restent
    // debout et se font consumer par le shader au rythme du champ de feu. Elles
    // sont rasées pour de bon à l'extinction de la cellule, dans _burnOut.
    this.terrain.scorch(c.x, c.z, CELL * (ctrl ? 0.55 : 0.8), false);
  }

  // Extinction reçue du host (consumée ou noyée, il ne dit pas - `wet` porte
  // l'humidité résiduelle : 0.8 pour une cellule noyée, ~0 pour une consumée)
  netBurnOut(ix, iz, wet) {
    const c = this._cellAt(ix, iz);
    c.wet = wet;
    if (c.st === 1) {
      this._burnOut(c);
    } else if (c.st === 0) {
      // Jamais vue en feu ici (allumée avant notre arrivée) : juste brûlée
      c.st = 2;
      this.terrain.scorch(c.x, c.z, CELL * 0.8);
    }
  }

  // Crée la boîte de parcours d'une cellule (si budget dispo). Appelé par
  // _manageFlames. UNE seule par cellule : il n'y a plus de « flammes » à
  // répartir, seulement un volume à borner. Semer trois à cinq ellipsoïdes par
  // cellule ne servait qu'à masquer les trous entre leurs enveloppes — le champ
  // continu n'en a aucun, et une boîte de 5 m coûte moins que cinq ellipsoïdes.
  // NB : « boîte de couronne » n'est pas un attribut de la boîte, c'est un état
  // de sa CELLULE, lu au moment où on s'en sert (c.st === 1). L'inscrire ici
  // serait un piège : le feu se propage précisément DANS la couronne, et comme
  // on ne réalloue pas une boîte qui existe déjà, l'étiquette resterait collée à
  // vie. Toute cellule nouvellement en feu se serait retrouvée marquée
  // « couronne » — et donc muette : plus une seule bouffée de fumée sur tout le
  // sinistre au bout de quelques secondes.
  _allocFlames(c) {
    if (c.flames || this.flames.length >= MAX_FLAMES - 1) return;
    // c.flames reste un TABLEAU : une demi-douzaine d'endroits libèrent les
    // flammes d'une cellule en le parcourant.
    const f = { x: c.x, y: c.gy, z: c.z, h: 1, cell: c, dead: false };
    c.flames = [f];
    this.flames.push(f);
  }

  // Hauteur du front sur une cellule, en mètres. C'est la SEULE géométrie qui
  // reste décidée côté CPU : elle part dans le champ (canal B) et le shader la
  // relit en bilinéaire, donc la crête passe d'une cellule à l'autre sans
  // marche. Basse dans l'herbe et les cultures (combustible léger), très haute
  // en pinède et futaie (feu de cime, fuel > 0.6) ; le contre-feu, lui, reste
  // toujours un feu courant au ras du sol.
  _flameHeight(c, damp) {
    if (c.ctrl > 0) return 2.4 * damp;
    const base = (0.85 + c.fuel * 1.7) * (1.4 + Math.max(0, c.fuel - 0.6) * 8.5) * 2.3;
    // Respiration PARTAGÉE : hauteur lue dans un champ aux coordonnées MONDE de
    // la cellule, advecté par le vent. Les voisines montent et redescendent
    // ensemble → des vagues traversent le brasier, au lieu du scintillement
    // désordonné qu'on avait avec une phase par flamme.
    const wv = flameWave.noise2D(c.x * 0.05 + this._wavX, c.z * 0.05 + this._wavZ) * 0.62
             + flameWave.noise2D(c.x * 0.15 + this._wavX * 2.1, c.z * 0.15 + this._wavZ * 2.1) * 0.38;
    // Le vent creuse aussi l'AMPLITUDE de la respiration : par vent nul le mur
    // ondule à peine, sous rafale il bat franchement.
    return base * damp * (0.80 + (0.42 + 0.30 * this.windSpeed) * wv);
  }

  // Alloue/libère les boîtes de parcours selon la distance au joueur : seul le
  // feu proche (dans la zone chargée) est matérialisé, le reste ne coûte rien à
  // afficher.
  //
  // LA COURONNE, et pourquoi elle est indispensable. Une boîte n'a le droit
  // d'intégrer que SA cellule (la partition, voir flamevol.js) — sans quoi deux
  // boîtes qui se recouvrent compteraient deux fois la même matière. Mais le
  // champ, lui, est interpolé : la couverture déborde d'un bon mètre sur les
  // cellules intactes voisines, et c'est justement là que se joue la lisière.
  // Faute de boîte pour l'intégrer, cette matière-là n'était jamais dessinée, et
  // le mur se retrouvait tranché par un PLAN VERTICAL exactement sur la grille
  // de l'automate. D'où l'escalier de 5 m sur le pourtour du foyer — et, bien
  // pire, un RECTANGLE TRANSPARENT chaque fois qu'une cellule s'éteignait au
  // milieu du brasier : le trou qu'elle laissait avait quatre murs bien droits.
  //
  // On donne donc une boîte à toute cellule intacte qui touche une cellule en
  // feu. Elle ne coûte presque rien : son propre texel est à zéro, la garde de
  // couverture du shader rejette la moitié de ses pas, et elle ne représente que
  // le périmètre du foyer, pas sa surface.
  _manageFlames(px, pz) {
    const F2 = FLAME_DIST * FLAME_DIST;
    const rim = this._rim, prev = this._rimPrev;
    rim.clear();
    for (const c of this.active) {
      const d2 = (c.x - px) ** 2 + (c.z - pz) ** 2;
      if (d2 < F2) {
        if (!c.flames) this._allocFlames(c);
        for (let d = 0; d < 8; d++) {
          const n = this._cellAt(c.ix + NEIGH[d][0], c.iz + NEIGH[d][1]);
          if (n.st !== 1) rim.add(n);
        }
      } else if (c.flames) {
        for (const f of c.flames) f.dead = true;
        c.flames = null;
      }
    }
    // Les cellules en feu ont servi les premières : si le budget est serré,
    // c'est la couronne qui saute, et son absence se voit bien moins.
    for (const n of rim) if (!n.flames) this._allocFlames(n);
    // Ce qui bordait le foyer la frame d'avant et ne le borde plus est rendu.
    for (const n of prev) {
      if (!rim.has(n) && n.flames && n.st !== 1) {
        for (const f of n.flames) f.dead = true;
        n.flames = null;
      }
    }
    this._rim = prev;       // vidé au début de la prochaine passe
    this._rimPrev = rim;
  }

  _burnOut(c) {
    c.st = 2;
    this.active.delete(c);
    c.fh = 0;   // plus de hauteur de flamme : elle borne les boîtes voisines
    if (c.flames) {
      for (const f of c.flames) f.dead = true;
      c.flames = null;
    }
    // Rasage RÉEL de l'herbe, maintenant seulement. Le shader l'a déjà fait
    // disparaître visuellement pendant la combustion (voir _igniteCell) ; ici on
    // libère les instances et on rend l'état persistant pour les chunks qui se
    // rechargeront. Rien ne bouge à l'écran : il n'y a plus rien à retirer.
    this.terrain.razeGrass(c.x, c.z, CELL * (c.ctrl ? 0.55 : 0.8));
    // La cellule ne s'éteint pas net : elle passe en COMBUSTION LENTE. La cendre
    // et le sous-bois fument longtemps (les grands feux de Gironde/Landes couvent
    // des heures) → le brûlé reste vivant, il n'y a jamais « plus rien ».
    // Le brûlage dirigé couve à peine et ne lâche pas de bouffée d'extinction
    if (c.smolder === undefined || c.smolder <= 0) {
      c.smolder = c.ctrl ? 5 : 25 + c.fuel * 55; // herbe ~40 s, futaie ~80 s
      this.smolder.push(c);
    }
    if (!c.ctrl) this._spawnSmoke(c.x, c.gy + 1, c.z, 1.4);
    if (this.onCA) this.onCA('o', c); // host : diffusé aux clients
  }

  // Impact d'eau : humidifie les cellules du rayon, éteint ce qui brûle.
  // Arroser AVANT le feu crée la barrière humide - c'est le cœur du gameplay.
  // `remote` = eau d'un ÉQUIPIER rejouée localement (net.js) : son effet
  // autoritaire arrive par ailleurs (événements 'dz' émis par SA machine),
  // ici elle ne doit être que cosmétique - jamais comptée deux fois.
  douse(x, z, r, amount, remote = false) {
    if (this.netMode === 1 && remote) return; // host : le 'dz' du client fera foi
    const i0 = Math.floor((x - r) / CELL), i1 = Math.floor((x + r) / CELL);
    const j0 = Math.floor((z - r) / CELL), j1 = Math.floor((z + r) / CELL);
    for (let ix = i0; ix <= i1; ix++) {
      for (let iz = j0; iz <= j1; iz++) {
        const c = this._cellAt(ix, iz);
        if (c.st === 2) continue; // le brûlé ne craint plus rien
        const d = Math.hypot(c.x - x, c.z - z);
        if (d > r + CELL * 0.35) continue;
        const k = amount * (1 - 0.6 * Math.min(1, d / r));
        c.wet = Math.min(1.2, c.wet + k);
        // Client : humidité COSMÉTIQUE (décalque + flammes qui rapetissent),
        // l'extinction reste la décision du host ; notre propre eau part en
        // événements 'dz' agrégés par cellule (flush par net.js)
        if (this.netMode === 2) {
          if (c.st === 0) {
            this.wetCells.add(c);
            this._wetDirty = true;
          }
          if (!remote) {
            const key = `${c.ix},${c.iz}`;
            this._dzOut.set(key, (this._dzOut.get(key) || 0) + k);
          }
          continue;
        }
        c.heat = Math.max(0, c.heat - k * 2);
        // Éteindre demande un arrosage SOUTENU : le seuil est haut et la
        // vapeur (voir _step) évapore ce qu'un passage trop bref a déposé
        if (c.st === 1 && c.wet > 0.55) {
          c.wet = 0.8;        // éteinte : la cellule reste carbonisée et trempée
          this._burnOut(c);   // (wet posé AVANT : l'événement 'o' l'embarque)
        } else if (c.st === 0 && c.wet > 0) {
          this.wetCells.add(c);
          this._wetDirty = true;
        }
      }
    }
  }

  // Eau d'un client appliquée par le host : même arithmétique que douse,
  // mais par cellule (le client a déjà fait le rayon et l'atténuation)
  netDouseCell(ix, iz, q) {
    const c = this._cellAt(ix, iz);
    if (c.st === 2) return;
    c.wet = Math.min(1.2, c.wet + q);
    c.heat = Math.max(0, c.heat - q * 2);
    if (c.st === 1 && c.wet > 0.55) {
      c.wet = 0.8;
      this._burnOut(c);
    } else if (c.st === 0 && c.wet > 0) {
      this.wetCells.add(c);
      this._wetDirty = true;
    }
  }

  // Séchage passif des cellules humides - seule partie du tick qui tourne
  // AUSSI en client réseau (cosmétique, même cadence que le host)
  _dryStep() {
    if (this.wetCells.size > 0) this._wetDirty = true;
    for (const c of this.wetCells) {
      c.wet -= TICK / DRY_TIME;
      if (c.wet <= 0) { c.wet = 0; this.wetCells.delete(c); }
    }
  }

  _step() {
    this._dryStep();
    if (this.active.size === 0) return;

    // Facteur de vent par direction de voisin : le feu court sous le vent (tête
    // d'incendie) et rampe à contre-vent. Coefficient marqué → vraies « langues »
    // qui filent dans l'axe du vent, comme les runs poussés par le foehn/Mistral.
    const wf = NEIGH.map(([ox, oz, inv]) =>
      Math.max(0.22, 1 + (ox * this.windX + oz * this.windZ) * inv * this.windSpeed * 1.9));

    for (const c of [...this.active]) {
      c.life -= TICK;
      if (c.life <= 0) { this._burnOut(c); continue; }
      // Vapeur : une cellule en feu évapore l'eau qu'elle reçoit - un jet
      // qui ne fait que passer ne l'éteindra pas
      if (c.wet > 0) c.wet = Math.max(0, c.wet - TICK * 0.3);
      // Contre-feu : une cellule de brûlage dirigé ne propage RIEN. Seul
      // risque : par vent soutenu, une ÉCHAPPÉE rallume en feu SAUVAGE le
      // voisin le plus sous le vent - rare à vent moyen, probable à fort.
      if (c.ctrl) {
        if (Math.random() < TICK * Math.max(0, this.windSpeed - 0.55) * 0.015) {
          let bi = 0, bd = -Infinity;
          for (let k = 0; k < 8; k++) {
            const d = NEIGH[k][0] * this.windX + NEIGH[k][1] * this.windZ;
            if (d > bd) { bd = d; bi = k; }
          }
          const n = this._cellAt(c.ix + NEIGH[bi][0], c.iz + NEIGH[bi][1]);
          if (n.st === 0 && n.fuel > 0.05) this._igniteCell(n);
        }
        continue;
      }
      const intensity = 0.6 + c.fuel;
      for (let k = 0; k < 8; k++) {
        const [ox, oz, inv] = NEIGH[k];
        const n = this._cellAt(c.ix + ox, c.iz + oz);
        if (n.st !== 0 || n.fuel <= 0.04) continue;
        // Pente : accélération FORTE en montée (le feu préchauffe la pente au-
        // dessus) - c'est le facteur clé des embrasements de l'arrière-pays niçois.
        const sF = Math.min(3.6, Math.max(0.4, Math.exp((n.gy - c.gy) * inv * (1.8 / CELL))));
        let gain = BASE_SPREAD * TICK * intensity * n.fuel * wf[k] * sF * inv;
        if (n.wet > 0) { // l'humidité encaisse la chaleur avant la jauge
          const absorbed = Math.min(n.wet, gain * 1.1);
          n.wet -= absorbed;
          gain -= absorbed / 1.1;
          if (n.wet <= 0) { n.wet = 0; this.wetCells.delete(n); }
        }
        n.heat += gain;
        if (n.heat >= 1) this._igniteCell(n);
      }
    }
  }

  // Départ de feu spontané dans un rayon de 130-260 m : assez loin pour
  // laisser une chance, assez près pour que la colonne de fumée se voie
  _outbreak(pos) {
    for (let i = 0; i < 20; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = 130 + Math.random() * 130;
      const x = pos.x + Math.sin(a) * r;
      const z = pos.z + Math.cos(a) * r;
      const c = this._cellAt(Math.floor(x / CELL), Math.floor(z / CELL));
      if (c.st !== 0 || c.fuel < 0.45) continue;
      this._igniteCell(c);
      // Petit foyer de départ : le temps d'arriver, ça a déjà pris
      for (const [ox, oz] of [[1, 0], [0, 1]]) {
        const n = this._cellAt(c.ix + ox, c.iz + oz);
        if (n.st === 0 && n.fuel > 0.05) this._igniteCell(n);
      }
      return;
    }
  }

  update(dt, t, playerPos) {
    if (this.netMode === 2) {
      // Client : le vent est celui du host (reçu à 1 Hz, lissé ici)
      if (this._nw) {
        const k = Math.min(1, dt * 1.5);
        this.windX += (this._nw.x - this.windX) * k;
        this.windZ += (this._nw.z - this.windZ) * k;
        const wl = Math.hypot(this.windX, this.windZ) || 1;
        this.windX /= wl;
        this.windZ /= wl;
        this.windSpeed += (this._nw.s - this.windSpeed) * k;
      }
    } else {
      // Vent : cap dérive toujours lentement ; la FORCE suit le mode choisi
      const windAngle = Math.sin(t * 0.021) * 0.9 + Math.sin(t * 0.047) * 0.35 + t * 0.006;
      this.windX = Math.sin(windAngle);
      this.windZ = Math.cos(windAngle);
      this.windSpeed = this.windMode === 'faible' ? 0.3
        : this.windMode === 'moyen' ? 0.6
        : this.windMode === 'fort' ? 0.95
        : 0.55 + 0.35 * Math.sin(t * 0.017 + 4); // auto
    }

    this.acc += dt;
    while (this.acc >= TICK) {
      this.acc -= TICK;
      // Client : pas de propagation ni d'extinction locales (le host décide),
      // seul le séchage cosmétique continue
      if (this.netMode === 2) this._dryStep();
      else this._step();
    }

    this.outbreakIn -= dt;
    if (this.outbreakIn <= 0) {
      this.outbreakIn = 45 + Math.random() * 45;
      // Feux spontanés : activables et différés jusqu'à une distance parcourue.
      // Jamais côté client réseau : les départs viennent du host.
      if (this.netMode !== 2 && this.autoSpawn && this.travel >= this.minTravel && this.active.size < 60) {
        this._outbreak(playerPos);
      }
    }

    fireUniforms.uTime.value = t;
    this._px = playerPos.x;
    this._pz = playerPos.z;

    // --- LA NAPPE. On recopie l'état de l'automate dans le champ de feu, que le
    // sol et l'herbe échantillonnent pour s'embraser (voir firefield.js). Toutes
    // les cellules y passent, sans limite de distance : c'est une texture, une
    // cellule de plus ne coûte qu'un octet. C'est CE bloc qui fait que la ligne
    // de feu inonde le terrain au lieu d'être une collection de flammes. ---
    // ONDE DE RESPIRATION, advectée par le vent. Le décalage est ACCUMULÉ frame
    // par frame : la formule précédente valait `vent × temps absolu`, or le cap
    // du vent dérive en permanence — la vitesse apparente de l'onde contenait
    // donc un terme proportionnel à la DURÉE DE LA PARTIE et s'emballait au bout
    // de quelques minutes, même par vent faible. Ici elle vaut toujours
    // exactement WAVE_ADV fois le vent, plus un filet propre pour qu'un vent nul
    // ne fige pas le brasier. Elle est intégrée AVANT l'écriture du champ, qui
    // s'en sert désormais pour la hauteur des flammes.
    this._wavX -= (this.windX * this.windSpeed * WAVE_ADV + 0.45) * 0.085 * dt;
    this._wavZ -= (this.windZ * this.windSpeed * WAVE_ADV + 0.38) * 0.085 * dt;
    // Étendue de relief occupée par le foyer : elle cale l'encodage 8 bits de
    // l'altitude du sol dans le champ (canal A). Recalculée à chaque frame, elle
    // suit le feu au lieu de gaspiller sa dynamique sur tout le monde chargé.
    let gyMin = Infinity, gyMax = -Infinity;
    for (const c of this.active) {
      if (c.gy < gyMin) gyMin = c.gy;
      if (c.gy > gyMax) gyMax = c.gy;
    }
    if (gyMin > gyMax) { gyMin = 0; gyMax = 1; }
    fireFieldBegin(playerPos.x, playerPos.z, gyMin, Math.max(1, gyMax - gyMin));
    // Vitesse de la rampe d'embrasement : ~1 s pour qu'une cellule passe de
    // l'herbe intacte au plein foyer. Plus court, on revoit le carré apparaître ;
    // plus long, le front donne l'impression de traîner derrière la simulation.
    const litRate = dt / 1.0;
    for (const c of this.active) {
      // Même atténuation que les flammes : une cellule arrosée cesse de rayonner
      // → on voit le jet éteindre la nappe, pas seulement rapetisser les flammes.
      const damp = 1 - Math.min(1, c.wet / 0.55) * 0.85;
      const fade = Math.min(1, c.life * 0.4); // s'éteint sur les 2,5 dernières s
      // Montée en puissance de la cellule (voir _igniteCell). La nappe étant
      // interpolée entre texels, une cellule qui monte progressivement fait
      // AVANCER le bord du feu de façon continue au lieu de le faire sauter d'un
      // carré de 5 m à chaque tick de l'automate.
      c.lit = c.lit < 1 ? Math.min(1, c.lit + litRate) : 1;
      // Le brûlage dirigé est une ligne de torche, pas un embrasement : un peu
      // moins intense que le sinistre. Pas la moitié : c'est une ligne d'UNE
      // cellule, que l'interpolation avec ses voisines vides rogne déjà de
      // moitié sur ses bords - à 0,5 il ne restait qu'une lueur, invisible de la
      // caméra haute, et la traînée du pick-up semblait ne rien faire.
      // Les deux derniers arguments sont le RELIEF du front (hauteur de flamme,
      // altitude du pied) : c'est de là, et de nulle part ailleurs, que le mur
      // de feu tire sa forme.
      c.fh = this._flameHeight(c, damp * fade * c.lit);
      fireFieldPut(c.ix, c.iz, damp * fade * c.lit * (c.ctrl ? 0.85 : 1),
        damp * 0.4 * c.lit, c.fh, c.gy);
    }
    // Le brûlé qui couve garde des braises sombres : l'intérieur du foyer reste
    // rougeoyant derrière le front au lieu de redevenir un aplat noir net.
    for (const c of this.smolder) fireFieldPut(c.ix, c.iz, 0, Math.min(1, c.smolder / 18));
    fireFieldEnd(t, this.windX * this.windSpeed, this.windZ * this.windSpeed, dt);

    this._updateSmokeLight(t);
    this._manageFlames(playerPos.x, playerPos.z); // alloue/libère selon distance
    this._updateFlames(dt);
    this._updateSmolder(dt);
    this._updateSmoke(dt);
    this._updateEmbers(dt);
    this._updateWet();

    // Résumé : nombre de cellules en feu, distance au foyer le plus proche,
    // centroïde. La DIRECTION affichée pointe vers le centroïde, pas vers la
    // cellule la plus proche : cette dernière saute d'une frame à l'autre (les
    // cellules s'allument/s'éteignent, les ex æquo changent l'élue) → la
    // flèche partait dans tous les sens. Le centroïde, lui, dérive lentement.
    // Le centroïde sert aussi au déploiement de la brigade et au Canadair IA.
    this.info.burning = this.active.size;
    let best = Infinity, sx = 0, sz = 0, nearCell = null, nearby = 0, nearFuel = 0;
    const NEAR2 = NEAR_FIRE * NEAR_FIRE;
    for (const c of this.active) {
      sx += c.x;
      sz += c.z;
      const d2 = (c.x - playerPos.x) ** 2 + (c.z - playerPos.z) ** 2;
      if (d2 < best) { best = d2; nearCell = c; }
      if (d2 < NEAR2) { nearby++; nearFuel += c.fuel; }
    }
    this._nearCell = nearCell;
    // Cellules en feu à portée (NEAR_FIRE) et leur combustible moyen : pilotent
    // l'immersion atmosphérique (forte en pinède, faible en prairie rase).
    this.info.nearby = nearby;
    this.info.nearFuel = nearby > 0 ? nearFuel / nearby : 0;
    if (best < Infinity) {
      this.info.dist = Math.sqrt(best);
      this.info.cx = sx / this.active.size;
      this.info.cz = sz / this.active.size;
      this.info.dx = this.info.cx - playerPos.x;
      this.info.dz = this.info.cz - playerPos.z;
    }
    this._updateFireLight(dt, playerPos);

    // Incendie abandonné : quand TOUT le front est à plus de FAR_EXTINGUISH
    // du joueur (distance à la cellule la plus proche), on éteint en silence -
    // aucune raison de simuler, d'émettre flammes et fumée et de carboniser
    // des chunks pour un feu hors de vue et hors d'atteinte.
    // En réseau, seul le host tranche (un feu loin de moi peut être SUR un
    // équipier) : à plusieurs, il ne le fait que si le front est loin de TOUS.
    if (this.netMode !== 2 && this.info.burning > 0 && this.info.dist > FAR_EXTINGUISH
        && this._netFarOk()) {
      for (const c of this.active) {
        c.st = 2;
        if (c.flames) {
          for (const f of c.flames) f.dead = true;
          c.flames = null;
        }
        if (this.onCA) this.onCA('o', c); // les clients doivent éteindre aussi
      }
      this.active.clear();
      this.info.burning = 0;
    }
  }

  // Host : le front n'est « abandonné » que s'il est loin de TOUS les
  // équipiers (distance au centroïde - à 2 km près, elle vaut la distance au
  // front). netPeerPos est posé par net.js (positions des joueurs distants).
  _netFarOk() {
    if (this.netMode !== 1 || !this.netPeerPos) return true;
    for (const p of this.netPeerPos()) {
      if (Math.hypot(p.x - this.info.cx, p.z - this.info.cz) < FAR_EXTINGUISH) return false;
    }
    return true;
  }

  // Ligne de largage idéale pour un Canadair IA : traverse la cellule la plus
  // SOUS LE VENT du front (là où le feu court), perpendiculaire au vent, un
  // cran en avant - on mouille là où le feu va arriver. Remplit a et b.
  dropLine(a, b) {
    if (this.active.size === 0) return false;
    const cx = this.info.cx, cz = this.info.cz;
    let best = -Infinity, bx = cx, bz = cz;
    for (const c of this.active) {
      const d = (c.x - cx) * this.windX + (c.z - cz) * this.windZ;
      if (d > best) { best = d; bx = c.x; bz = c.z; }
    }
    const fx = bx + this.windX * CELL * 1.5;
    const fz = bz + this.windZ * CELL * 1.5;
    const px = -this.windZ, pz = this.windX; // perpendiculaire au vent
    a.set(fx - px * 32, 0, fz - pz * 32);
    b.set(fx + px * 32, 0, fz + pz * 32);
    a.y = heightAt(a.x, a.z);
    b.y = heightAt(b.x, b.z);
    return true;
  }

  _updateFlames(dt) {
    const dummy = this._dummy;
    let j = 0;
    for (const f of this.flames) if (!f.dead) this.flames[j++] = f;
    this.flames.length = j;
    // TRI PAR PROFONDEUR. Le composite « over » n'est pas commutatif, à la
    // différence de l'additif qu'on vient de quitter : deux langues qui se
    // croisent ne donnent pas le même résultat selon l'ordre de dessin. Or cet
    // ordre changeait à chaque compactage du tableau, donc le foyer se serait mis
    // à scintiller. On les trie du plus loin au plus près, comme la fumée.
    const cam = this.camPos;
    if (cam) {
      for (let i = 0; i < j; i++) {
        const f = this.flames[i];
        const dx = f.x - cam.x, dy = f.y - cam.y, dz = f.z - cam.z;
        f.d2 = dx * dx + dy * dy + dz * dz;
      }
      this.flames.sort((a, b) => b.d2 - a.d2);
    }
    const count = Math.min(j, MAX_FLAMES);
    // PENCHER DU FRONT, en mètres au sommet de la flamme. Le pied reste planté,
    // la crête part sous le vent : c'est ce qui incline le mur. Le shader
    // « dé-penche » l'échantillon avant de lire le champ, donc rien ne bouge
    // dans le champ lui-même. Les boîtes, elles, gardent la largeur EXACTE de
    // leur cellule : elles possèdent une colonne verticale, pas la colonne
    // penchée (voir la partition dans flamevol.js).
    const lx = this.windX * this.windSpeed * FLAME_LEAN;
    const lz = this.windZ * this.windSpeed * FLAME_LEAN;
    flameVolU.uLean.value.set(lx, lz);
    const half = CELL * 0.5;
    const cells = this.cells;
    // Index compact des boîtes qui BRÛLENT vraiment : la fumée et les braises
    // s'en émettent, jamais de la couronne (qui n'est que de l'herbe intacte
    // servant à recoller la lisière, voir _manageFlames).
    const burn = this._burnIdx;
    let nBurn = 0;
    for (let i = 0; i < count; i++) {
      const f = this.flames[i];
      const c = f.cell;
      if (c.st === 1) burn[nBurn++] = i;
      const h = Math.max(0.4, c.fh || 1);
      f.h = h;
      // BORNES PRISES SUR LE VOISINAGE, et pas sur la seule cellule. Deux
      // raisons qui se cumulent. D'abord le shader lit hauteur et altitude dans
      // le champ, donc en BILINÉAIRE : près du bord d'une cellule elles valent
      // déjà la moyenne avec la voisine. Ensuite la colonne qui monte au-dessus
      // de MA cellule vient, à mesure qu'elle s'élève, de cellules situées de
      // plus en plus en AMONT (c'est le pencher). Dans les deux cas la matière
      // qui traverse ma boîte peut appartenir à une voisine bien plus haute ou
      // bien plus basse — une cellule d'herbe collée à une pinède se voyait
      // ainsi réclamer une colonne de 12 m alors que sa boîte n'en mesurait que
      // 4, et la boîte tranchait le reste au couteau. C'étaient les RECTANGLES
      // qu'on voyait en travers du brasier. Le pencher restant sous les 5 m de
      // la cellule, les huit voisines suffisent à borner le tout.
      let topY = f.y + h * 1.15;
      let baseY = f.y;
      for (let d = 0; d < 8; d++) {
        const n = cells.get(`${c.ix + NEIGH[d][0]},${c.iz + NEIGH[d][1]}`);
        if (n === undefined) continue;
        if (n.gy < baseY) baseY = n.gy;
        if (n.fh > 0) { const t = n.gy + n.fh * 1.15; if (t > topY) topY = t; }
      }
      // La base descend franchement sous le sol : l'altitude étant interpolée,
      // elle peut plonger vers la voisine d'aval, et c'est le PIED de la flamme
      // — le plus dense — qui serait tranché.
      const base = baseY - 1.5;
      const top = topY + 1.0;
      const hy = (top - base) * 0.5;
      // L'instance ne porte qu'une BOÎTE : centre et demi-extensions. Aucune
      // forme — tout le brasier est reconstruit depuis le champ (flamevol.js).
      dummy.position.set(f.x, base + hy, f.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(half, hy, half);
      dummy.updateMatrix();
      this.flameMesh.setMatrixAt(i, dummy.matrix);
      // Cellule possédée : la partition qui interdit à deux boîtes qui se
      // recouvrent d'intégrer deux fois la même matière.
      this._flAttr[i * 2] = f.x;
      this._flAttr[i * 2 + 1] = f.z;
    }
    this.flameMesh.count = count;
    this.flameMesh.instanceMatrix.needsUpdate = true;
    this.flameMesh.geometry.attributes.aCell.needsUpdate = true;

    // Advection des champs de turbulence, en unités de texture. La texture 3D
    // étant tuilable, on replie modulo 1 : aucune perte de précision, même après
    // des heures de jeu. Le déplacement est TOURNÉ dans le repère
    // d'échantillonnage (voir NOISE_ROT dans noise3d.js) : c'est là que vit le
    // décalage, et c'est la seule façon que le repli modulo 1 continue de
    // correspondre au pavage de la texture.
    const v = this._noiseV;
    const wx = this.windX * this.windSpeed, wz = this.windZ * this.windSpeed;
    // Vivacité pilotée par le vent (voir FLAME_RISE) : c'est ce terme qui fait
    // qu'un brasier sous rafale bouge deux fois plus vite qu'un feu couvant.
    flameVolU.uRise.value = FLAME_RISE + this.windSpeed * FLAME_RISE_WIND;
    const sc = flameVolU.uScale.value;
    rotNoise(-wx * FLAME_ADV * sc * dt, -flameVolU.uRise.value * sc * dt,
      -wz * FLAME_ADV * sc * dt, v);
    const fd = flameVolU.uDrift.value;
    fd.x = (fd.x + v.x) % 1;
    fd.y = (fd.y + v.y) % 1;
    fd.z = (fd.z + v.z) % 1;

    // Idem pour la fumée, dont le bruit est lui aussi passé en espace MONDE
    // (voir dens() dans smokevol.js). Le champ est transporté à la vitesse
    // MOYENNE de la colonne — montée, plus le cisaillement du vent à mi-hauteur.
    // Sans ce transport, les bouffées traverseraient un motif planté dans le
    // monde : elles auraient l'air de nager dedans au lieu de churner sur place.
    const ss = smokeVolU.uWScale.value;
    rotNoise(-wx * 3.2 * ss * dt, -8.3 * ss * dt, -wz * 3.2 * ss * dt, v);
    const sd = smokeVolU.uWDrift.value;
    sd.x = (sd.x + v.x) % 1;
    sd.y = (sd.y + v.y) % 1;
    sd.z = (sd.z + v.z) % 1;

    if (nBurn > 0) {
      // La fumée s'échappe des flammes. Le plafond était à 45 bouffées/s : un
      // sinistre de 500 cellules fumait donc exactement autant qu'un feu de
      // broussailles, et le panache n'arrivait plus à couvrir son propre foyer.
      //
      // Il monte à 65, PAS davantage, et c'est délibéré : le coût d'un imposteur
      // est du surdessin, donc il croît avec le nombre de bouffées MULTIPLIÉ par
      // leur surface écran. Doubler le débit pour boucher le ciel quadruplerait
      // presque la facture. Le vrai gain de couverture vient du profil de densité
      // élargi (voir dens() dans smokevol.js), qui est gratuit.
      // Les débits sont exprimés PAR CELLULE : il y avait auparavant trois à cinq
      // instances par cellule, il n'y en a plus qu'une (voir _allocFlames), donc
      // les coefficients sont remontés d'autant. Les plafonds, eux, ne bougent
      // pas — c'est eux qui tiennent la facture d'un grand sinistre.
      this.smokeCarry += dt * Math.min(nBurn * 0.9, 65);
      while (this.smokeCarry >= 1) {
        this.smokeCarry -= 1;
        const f = this.flames[burn[Math.floor(Math.random() * nBurn)]];
        if (f.cell.wet > 0.5) continue; // une cellule noyée fume à peine
        // Brûlage dirigé : quasi pas de fumée, et jamais dense - juste de
        // rares volutes basses et fines (combustible léger, feu propre)
        if (f.cell.ctrl) {
          if (Math.random() < 0.88) continue;
          this._spawnSmoke(f.x, f.y + f.h * 0.7, f.z, 0.5 + Math.random() * 0.3, 0.45, 0.45);
          continue;
        }
        // Grosses bouffées émises à mi-hauteur du front, réparties sur la cellule
        this._spawnSmoke(
          f.x + (Math.random() - 0.5) * CELL * 0.7, f.y + f.h * 0.55,
          f.z + (Math.random() - 0.5) * CELL * 0.7,
          2.0 + Math.random() * 1.1,
        );
      }
      // Braises : quelques étincelles qui montent des flammes les plus vives
      this.emberCarry += dt * Math.min(nBurn * 0.55, 45);
      while (this.emberCarry >= 1) {
        this.emberCarry -= 1;
        const f = this.flames[burn[Math.floor(Math.random() * nBurn)]];
        if (f.cell.wet > 0.3 || (f.cell.ctrl && Math.random() < 0.7)) continue;
        this._spawnEmber(f.x + (Math.random() - 0.5) * CELL * 0.7, f.y + f.h * 0.85,
          f.z + (Math.random() - 0.5) * CELL * 0.7, f.h * 0.32);
      }
    }
  }

  _spawnSmoke(x, y, z, size, riseMul = 1, durMul = 1) {
    // CHOIX DU SLOT. Le ring buffer écrasait aveuglément la case suivante : sur
    // un gros foyer il fait le tour avant la fin de vie des volutes, et une
    // bouffée encore pleine s'évanouissait d'un bloc pour renaître ailleurs.
    // C'était la cause principale du « pop ». On ne prend donc qu'une case libre
    // ou une volute déjà quasi diluée ; si le tampon est saturé, on RENONCE à la
    // bouffée — une bouffée en moins ne se voit pas, une bouffée qui disparaît
    // en pleine masse se voit énormément.
    let i = -1;
    for (let k = 0; k < 12; k++) {
      const c = this.scursor++ % MAX_SMOKE;
      if (this.sdur[c] <= 0 || this.sage[c] / this.sdur[c] > 0.88) { i = c; break; }
    }
    if (i < 0) return;
    this.sp[i * 3] = x;
    this.sp[i * 3 + 1] = y;
    this.sp[i * 3 + 2] = z;
    this.sage[i] = 0;
    // Colonne HAUTE : la fumée d'un feu de végétation monte sur des centaines de
    // mètres avant de s'étaler. Durée de vie et vitesse d'ascension relevées pour
    // que le panache dépasse franchement la cime des arbres au lieu de plafonner.
    this.sdur[i] = (14 + Math.random() * 6) * durMul;
    this.ssize[i] = size;
    // Peu de variance sur la vitesse de montée : les bouffées restent SOLIDAIRES
    // (elles ne se distancent pas les unes des autres → une masse, pas des grains)
    this.svy[i] = (7.4 + Math.random() * 1.8) * riseMul;
    this.sseed[i] = Math.random();
  }

  // Recopie l'éclairage de la scène dans les uniforms du raymarch. Les facteurs
  // ne sont pas des unités physiques mais des réglages d'art : le soleil de la
  // scène monte à 2.75, valeur calibrée pour du PBR sur des surfaces opaques ;
  // appliquée telle quelle à de la suie intégrée sur douze pas, elle repeindrait
  // le panache en blanc — exactement le défaut qu'on vient de corriger.
  _updateSmokeLight(t) {
    smokeVolU.uTime.value = t;
    if (this._sun) {
      // Direction VERS le soleil : la lumière est placée en décalage fixe
      // au-dessus du joueur et vise sa cible, on prend donc le vecteur cible→source.
      this._sunDirTmp.copy(this._sun.position).sub(this._sun.target.position).normalize();
      smokeVolU.uSunDir.value.copy(this._sunDirTmp);
      smokeVolU.uSunCol.value.copy(this._sun.color).multiplyScalar(this._sun.intensity * 0.62);
    }
    if (this._hemi) {
      // Le ciel éclaire la fumée par le dessus et le sol la rattrape faiblement :
      // un simple mélange suffit, la suie ne réclame pas mieux.
      smokeVolU.uSkyCol.value.copy(this._hemi.color).lerp(this._hemi.groundColor, 0.4)
        .multiplyScalar(this._hemi.intensity * 0.5);
    }
    smokeVolU.uFirePos.value.copy(this.fireLight.position);
    smokeVolU.uFireCol.value.copy(this.fireLight.color);
    smokeVolU.uFireI.value = this.fireLight.intensity * 0.014;
  }

  _updateSmoke(dt) {
    const dummy = this._dummy;
    const t = fireUniforms.uTime.value;

    // --- Avancement physique, puis TRI PAR PROFONDEUR. Les bouffées sont
    // translucides et n'écrivent pas la profondeur : leur ordre de dessin est
    // celui du tampon d'instances, donc l'ordre de naissance. Sans tri, une
    // volute lointaine se peint par-dessus une volute proche.
    //
    // Le tri se fait sur la distance à la CAMÉRA, en 3D. Une version antérieure
    // triait sur la distance horizontale au joueur : en vue aérienne, l'axe de
    // profondeur est l'ALTITUDE, deux bouffées à la même verticale avaient donc
    // la même clé et les petites volutes au ras du sol passaient allègrement
    // par-dessus les gros choux qui montaient. ---
    const cam = this.camPos;
    const cx = cam ? cam.x : this._px;
    const cy = cam ? cam.y : 60;
    const cz = cam ? cam.z : this._pz;
    const order = this._sOrder;
    let alive = 0;
    for (let i = 0; i < MAX_SMOKE; i++) {
      if (this.sdur[i] <= 0) continue;
      this.sage[i] += dt;
      if (this.sage[i] >= this.sdur[i]) { this.sdur[i] = 0; continue; }
      const dx = this.sp[i * 3] - cx;
      const dy = this.sp[i * 3 + 1] - cy;
      const dz = this.sp[i * 3 + 2] - cz;
      this._sDist[i] = dx * dx + dy * dy + dz * dz;
      order[alive++] = i;
    }
    const view = order.subarray(0, alive);
    // Décroissant : le plus loin dessiné en premier, le plus proche par-dessus.
    view.sort((a, b) => this._sDist[b] - this._sDist[a]);

    let j = 0;
    for (let k = 0; k < alive; k++) {
      const i = view[k];
      const i3 = i * 3;
      const p = this.sage[i] / this.sdur[i];
      const seed = this.sseed[i];
      // La colonne s'élève longtemps (à peine ralentie) et le vent la couche de
      // plus en plus fort à mesure qu'elle monte (cisaillement) → panache oblique.
      // Le mouvement est COMMUN à toute la colonne (dérive liée à la hauteur, pas
      // à une graine par bouffée) → une masse qui ondule, pas des grains dispersés.
      const rise = this.svy[i] * (1 - p * 0.28) * dt;
      const shear = this.windSpeed * (1.4 + p * 3.6) * dt;
      const yy = this.sp[i3 + 1];
      const turb = 0.16 * dt; // ondulation douce et cohérente (fonction de l'altitude)
      this.sp[i3] += this.windX * shear + Math.sin(yy * 0.05 + t * 0.7) * turb;
      this.sp[i3 + 1] += rise;
      this.sp[i3 + 2] += this.windZ * shear + Math.cos(yy * 0.045 + t * 0.6) * turb;
      // Bouffées GROSSES et peu nombreuses : un imposteur raymarché coûte au
      // pixel, pas au sommet, donc trente gros lobes valent bien mieux que cent
      // petits pour la même masse — et ils se chevauchent assez pour que le
      // panache soit plein.
      const s = Math.max(0.01, this.ssize[i] * (2.4 + p * 5.0));
      // Plus de roulis : le lobe n'a plus de surface à faire tourner. Le churn
      // vient de la dérive du domaine de bruit dans le shader. On garde une
      // orientation figée (matrice = translation + échelle uniforme), dont le
      // vertex shader extrait centre et rayon.
      dummy.position.set(this.sp[i3], this.sp[i3 + 1], this.sp[i3 + 2]);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      this.smokeMesh.setMatrixAt(j, dummy.matrix);
      // Naissance et dilution : la bouffée monte en opacité sur son premier
      // dixième de vie (sinon elle POP en pleine flamme) et se délite sur son
      // dernier tiers.
      const o = j * 4;
      // Dilution tardive : l'érosion ne mord que sur le dernier quart de vie.
      // Plus tôt, elle rongeait le HAUT de la colonne — exactement la partie
      // qu'on veut voir monter.
      const die = smoothstep(0.72, 1, p);
      this._sFade[o] = smoothstep(0, 0.10, p) * (1 - 0.45 * die);
      this._sFade[o + 1] = seed;
      // ÉROSION plutôt qu'un fondu. Ce seuil monte avec l'âge et ronge la
      // bouffée de l'intérieur (voir dens() dans smokevol.js) : elle se déchire
      // en filaments puis s'éteint. À p = 1 il vaut 0.72, soit un seuil total de
      // 1.07 — au-dessus du maximum du bruit, donc il ne reste STRICTEMENT rien
      // à l'instant du recyclage. C'est la garantie qu'aucune volute ne peut
      // disparaître en plein corps.
      this._sFade[o + 2] = 0.10 * smoothstep(0.15, 1, p) + 0.62 * die;
      // Âge : pilote la teinte de suie dans le shader (noir à la source, gris en
      // altitude). La couleur n'est plus dans instanceColor — l'éclairage est
      // repris à la main par le raymarch.
      this._sFade[o + 3] = smoothstep(0.0, 0.85, p);
      j++;
    }
    this.smokeMesh.count = j;
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    this.smokeMesh.geometry.attributes.aSmoke.needsUpdate = true;
  }

  // Combustion lente du brûlé : tout le scar fume doucement (fines volutes
  // basses et grises qui montent peu), et lâche de rares braises. Traité avec un
  // budget borné → coût constant même quand la zone incendiée est immense.
  _updateSmolder(dt) {
    const arr = this.smolder;
    if (arr.length === 0) return;
    let j = 0;
    for (let i = 0; i < arr.length; i++) {
      const c = arr[i];
      c.smolder -= dt;
      if (c.smolder > 0) arr[j++] = c;
    }
    arr.length = j;
    if (j === 0) return;
    const S2 = SMOKE_DIST * SMOKE_DIST;
    this.smolderCarry += dt * Math.min(j * 0.14, 26);
    while (this.smolderCarry >= 1) {
      this.smolderCarry -= 1;
      const c = arr[(Math.random() * j) | 0];
      // Rien à émettre pour un brûlé hors de la zone chargée
      if ((c.x - this._px) ** 2 + (c.z - this._pz) ** 2 > S2) continue;
      // Volute résiduelle : basse, lente, petite (riseMul/durMul réduits)
      this._spawnSmoke(
        c.x + (Math.random() - 0.5) * CELL, c.gy + 0.5, c.z + (Math.random() - 0.5) * CELL,
        0.45 + Math.random() * 0.45, 0.32, 0.6,
      );
    }
    // Braises éparses qui rougeoient encore sous la cendre (surtout la nuit)
    if (Math.random() < dt * Math.min(j * 0.05, 6)) {
      const c = arr[(Math.random() * j) | 0];
      this._spawnEmber(c.x + (Math.random() - 0.5) * CELL, c.gy + 0.3, c.z + (Math.random() - 0.5) * CELL, 0.4);
    }
  }

  _spawnEmber(x, y, z, fs) {
    const i = this.ecursor++ % MAX_EMBERS;
    this.ep[i * 3] = x + (Math.random() - 0.5) * 0.4;
    this.ep[i * 3 + 1] = y;
    this.ep[i * 3 + 2] = z + (Math.random() - 0.5) * 0.4;
    const life = 1.3 + Math.random() * 1.6;
    this.elife[i] = life;
    this.emax[i] = life;
    this.esize[i] = (5 + Math.random() * 8) * (0.7 + fs * 0.3);
    this.evx[i] = (Math.random() - 0.5) * 1.2 + this.windX * this.windSpeed * 2.5;
    this.evy[i] = 3.5 + Math.random() * 3.5;
    this.evz[i] = (Math.random() - 0.5) * 1.2 + this.windZ * this.windSpeed * 2.5;
  }

  _updateEmbers(dt) {
    let any = false;
    for (let i = 0; i < MAX_EMBERS; i++) {
      if (this.elife[i] <= 0) { this._eLifeAttr[i] = 0; continue; }
      any = true;
      this.elife[i] -= dt;
      if (this.elife[i] <= 0) { this.elife[i] = 0; this._eLifeAttr[i] = 0; continue; }
      const i3 = i * 3;
      this.evy[i] -= dt * 1.6;              // la braise refroidit et retombe
      this.ep[i3] += this.evx[i] * dt;
      this.ep[i3 + 1] += this.evy[i] * dt;
      this.ep[i3 + 2] += this.evz[i] * dt;
      this._eLifeAttr[i] = this.elife[i] / this.emax[i];
      this._eSizeAttr[i] = this.esize[i];
    }
    const geo = this.emberMesh.geometry;
    geo.setDrawRange(0, any ? MAX_EMBERS : 0);
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aLife.needsUpdate = true;
    geo.attributes.aSize.needsUpdate = true;
  }

  // Lumière du foyer : suit le feu le plus proche du joueur, intensité liée à
  // la densité locale de flammes, vacillement pseudo-aléatoire. Teinte le
  // décor en orange - discret le jour, spectaculaire la nuit.
  _updateFireLight(dt, playerPos) {
    let target = 0;
    if (this._nearCell) {
      const nc = this._nearCell;
      let near = 0;
      for (const c of this.active) {
        if ((c.x - nc.x) ** 2 + (c.z - nc.z) ** 2 < 26 * 26) near++;
      }
      // Décroissance quadratique : il faut de la marge pour éclairer un foyer
      // de plusieurs mètres la nuit (compressé ensuite par l'ACES)
      target = Math.min(22, 5 + near * 1.8);
      this.fireLight.position.set(nc.x, nc.gy + 3, nc.z);
    }
    this._lightFlicker += dt * 20;
    const flick = 0.75 + 0.25 * (Math.sin(this._lightFlicker) * 0.6 + Math.sin(this._lightFlicker * 2.3) * 0.4);
    const wanted = target * flick;
    // Lissage : l'intensité rejoint sa cible sans à-coups
    this.fireLight.intensity += (wanted - this.fireLight.intensity) * Math.min(1, dt * 8);
  }

  // Reconstruit le décalque humide - seulement quand l'état a changé (arrosage,
  // séchage à cadence de tick, ignition), jamais à chaque frame. Les hauteurs
  // du terrain sont mises en cache par cellule (le relief ne bouge pas).
  // On dessine les cellules humides ET leur couronne de cellules sèches :
  // l'intensité par sommet est la MOYENNE des cellules qui le partagent (les
  // sèches comptent zéro) → le fondu descend jusqu'à zéro hors de la flaque,
  // en taches arrondies - plus de carrés.
  _updateWet() {
    if (!this._wetDirty) return;
    this._wetDirty = false;
    const wetOf = (i, j) => {
      const c = this.cells.get(`${i},${j}`);
      return c && c.st === 0 ? Math.min(1, c.wet * 1.4) : 0;
    };
    const tiles = new Set();
    for (const c of this.wetCells) {
      for (let dj = -1; dj <= 1; dj++) {
        for (let di = -1; di <= 1; di++) {
          tiles.add(this._cellAt(c.ix + di, c.iz + dj));
        }
      }
    }
    let vi = 0;
    let ii = 0;
    const H = CELL / 2;
    for (const c of tiles) {
      if (vi + 9 > WET_TILES * 9) break;
      if (!c._wetHs) {
        c._wetHs = new Float32Array(9);
        for (let b = 0; b < 3; b++) {
          for (let a = 0; a < 3; a++) {
            c._wetHs[b * 3 + a] = heightAt(c.ix * CELL + a * H, c.iz * CELL + b * H) + 0.12;
          }
        }
      }
      const base = vi;
      for (let b = 0; b < 3; b++) {
        // Cellules contribuant à ce sommet (coin partagé / bord / centre)
        const zs = b === 1 ? [c.iz] : b === 0 ? [c.iz - 1, c.iz] : [c.iz, c.iz + 1];
        for (let a = 0; a < 3; a++) {
          const xs = a === 1 ? [c.ix] : a === 0 ? [c.ix - 1, c.ix] : [c.ix, c.ix + 1];
          let w = 0, n = 0;
          for (const i of xs) for (const j of zs) { w += wetOf(i, j); n++; }
          w /= n;
          const p3 = vi * 3;
          this._wetPos[p3] = c.ix * CELL + a * H;
          this._wetPos[p3 + 1] = c._wetHs[b * 3 + a];
          this._wetPos[p3 + 2] = c.iz * CELL + b * H;
          this._wetA[vi] = w * 0.85;
          vi++;
        }
      }
      for (let b = 0; b < 2; b++) {
        for (let a = 0; a < 2; a++) {
          const q = base + b * 3 + a;
          this._wetIdx[ii++] = q;
          this._wetIdx[ii++] = q + 3;
          this._wetIdx[ii++] = q + 1;
          this._wetIdx[ii++] = q + 1;
          this._wetIdx[ii++] = q + 3;
          this._wetIdx[ii++] = q + 4;
        }
      }
    }
    const geo = this.wetMesh.geometry;
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aWet.needsUpdate = true;
    geo.index.needsUpdate = true;
    geo.setDrawRange(0, ii);
  }

  // ===== Multijoueur : snapshot d'état pour un client qui rejoint =====
  // Toutes les cellules non-vierges : [ix, iz, st, flags(ctrl|dug<<1), wet]
  netSnapshot() {
    const out = [];
    for (const c of this.cells.values()) {
      if (c.st === 0 && c.wet <= 0.02) continue;
      out.push([c.ix, c.iz, c.st, (c.ctrl ? 1 : 0) | (c.dug ? 2 : 0), +(c.wet || 0).toFixed(2)]);
    }
    return out;
  }

  // Client : efface l'état local (feux d'avant la connexion) avant d'appliquer
  // le snapshot du host. Les décalques de brûlé déjà peints sur le terrain
  // restent - cicatrice orpheline assumée, les chunks reconstruits l'oublient.
  netReset() {
    for (const c of this.active) {
      if (c.flames) {
        for (const f of c.flames) f.dead = true;
        c.flames = null;
      }
    }
    this.active.clear();
    this.wetCells.clear();
    this.smolder.length = 0;
    this.cells.clear();
    this._dzOut.clear();
    this._lastTorch = null;
    this._wetDirty = true;
  }

  netApplySnapshot(cells) {
    for (const [ix, iz, st, fl, wet] of cells) {
      const c = this._cellAt(ix, iz);
      if (st === 1) {
        this.netIgnite(ix, iz, fl & 1);
      } else if (st === 2) {
        c.st = 2;
        c.ctrl = fl & 1;
        if (fl & 2) {
          c.dug = true;
          c.fuel = 0;
          this.terrain.dig(c.x, c.z, CELL * 0.75);
        } else {
          this.terrain.scorch(c.x, c.z, CELL * 0.8);
        }
      }
      c.wet = wet;
      if (c.st === 0 && wet > 0) this.wetCells.add(c);
    }
    this._wetDirty = true;
  }
}
