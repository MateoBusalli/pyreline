import * as THREE from 'three';
import {
  heightAt, roadDist, forestDensity, mountainness, farmness,
  WATER_LEVEL, TRAIL_HALF, setScorchSource, lakeBlocks,
} from './terrain.js';
import { SimplexNoise } from './noise.js';

// Feu de forêt : automate cellulaire CREUX. Le monde étant infini, il n'y a
// pas de grille globale - les cellules (5 m) ne sont créées qu'autour des
// foyers, et seul le front actif (cellules en feu + voisines) est simulé, à
// cadence fixe. Le combustible d'une cellule se lit dans les champs de biome
// existants : la forêt dense flambe, les cultures crépitent, la roche et la
// piste ne prennent pas. La propagation est poussée par le vent et accélérée
// en montée ; l'eau des lances et du Canadair humidifie les cellules, ce qui
// absorbe la chaleur avant la jauge d'ignition - une barrière qui sèche.

export const CELL = 5;        // taille de cellule (16 par bord de chunk)
const TICK = 0.3;             // cadence de simulation (s)
const BASE_SPREAD = 0.3;      // chaleur/s poussée à un voisin plein combustible
const DRY_TIME = 40;          // séchage complet d'une cellule trempée (s)
const MAX_ACTIVE = 850;       // grand foyer : tout l'intérieur flambe, pas qu'un front
const FAR_EXTINGUISH = 2000;  // feu abandonné : tout le front à + de 2 km → extinction
const MAX_FLAMES = 1800;
const MAX_SMOKE = 1500;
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

// ===== Rendu du feu et de la fumée : billboards procéduraux =====
// Les flammes et volutes sont des quads qui font face à la caméra (billboard
// fait dans le vertex shader), pas des cônes/icosaèdres. Une flamme est
// entièrement peinte par le fragment shader : forme, turbulence, dégradé de
// température et dissolution des pointes. La fumée échantillonne une texture
// douce (bords flous) et roule sur elle-même. Un jeu de textures est généré
// une seule fois au chargement.

// Bruit fbm tuilable (mélange des 4 coins) : turbulence des flammes qui défile
// sans couture visible quand on scrolle la texture.
function makeFlameNoiseTex() {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(S, S);
  const sn = new SimplexNoise(9871);
  const fbm = (x, y) => {
    let v = 0, amp = 0.6, f = 1;
    for (let o = 0; o < 4; o++) { v += sn.noise2D(x * f, y * f) * amp; amp *= 0.5; f *= 2; }
    return v;
  };
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const u = x / S, w = y / S;
      // mélange bilinéaire des 4 répliques → tuilable en x et y
      const v =
        (fbm(x * 0.06, y * 0.06) * (1 - u) * (1 - w) +
         fbm((x - S) * 0.06, y * 0.06) * u * (1 - w) +
         fbm(x * 0.06, (y - S) * 0.06) * (1 - u) * w +
         fbm((x - S) * 0.06, (y - S) * 0.06) * u * w);
      const g = Math.max(0, Math.min(255, (v * 0.5 + 0.5) * 255));
      const i = (y * S + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = g;
      img.data[i + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

// Bouffée de fumée VOLUMÉTRIQUE en polygones : un amas de lobes icosaédriques
// facettés (low-poly) qui forme un chou de fumée. Éclairé par le soleil et par
// la lumière du foyer → le dessus s'éclaire, le dessous s'embrase en orange :
// la volute a du volume, elle n'est plus un rond flou qui « bokeh » au bloom.
function makePuffGeo() {
  // UNE seule surface fermée (icosphère détail 2) bosselée en chou-fleur. Pas
  // de lobes qui s'interpénètrent → plus d'arêtes sombres ni de trous ; le
  // volume du panache vient de la SUPERPOSITION des instances, pas d'un amas
  // intérieur. Ombrage lissé = silhouette douce.
  const g = new THREE.IcosahedronGeometry(1, 1);
  const p = g.attributes.position;
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    const bump = 1
      + 0.24 * Math.sin(v.x * 2.1 + v.y * 1.3)
      + 0.18 * Math.sin(v.y * 2.7 - v.z * 1.9)
      + 0.14 * Math.sin(v.z * 2.3 + v.x * 2.5)
      + 0.10 * Math.sin((v.x + v.y + v.z) * 3.3);
    p.setXYZ(i, v.x * bump, v.y * bump * 0.86, v.z * bump); // un peu aplati
  }
  g.computeVertexNormals();
  return g;
}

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

const flameNoiseTex = makeFlameNoiseTex();
const emberTex = makeEmberTex();
const puffGeo = makePuffGeo();

// Fumée lit par la scène : gris foncé, mate, facettée. Le blanc de base est
// piloté par instanceColor (jeune = quasi noir, vieille = gris moyen), et
// l'éclairage (soleil + foyer) sculpte le volume. Reste < 1 → ne bloome pas.
const smokeMat = new THREE.MeshStandardMaterial({
  color: '#ffffff', roughness: 1, metalness: 0, // ombrage lissé → arêtes douces
});

// Uniforms partagés (une horloge pour toute la combustion)
const fireUniforms = {
  uTime: { value: 0 },
  uNoise: { value: flameNoiseTex },
  uIntensity: { value: 1.15 },
};

// Flamme = quad à BILLBOARD CYLINDRIQUE : elle pivote autour de l'axe vertical
// pour faire face à la caméra, mais reste DEBOUT (jamais couchée, jamais vue de
// tranche) → aucun angle mort « PNG plat ». Peinte par un shader procédural de
// langues qui lèchent ; larges et additives, les flammes voisines fusionnent en
// une masse de feu continue. aFuv porte le repère (pas de `map` → pas de `uv`).
function makeFlameGeo() {
  const g = new THREE.PlaneGeometry(1, 1);
  g.translate(0, 0.5, 0); // pied à l'origine, pointe vers le haut
  g.setAttribute('aFuv', new THREE.Float32BufferAttribute(g.attributes.uv.array.slice(), 2));
  return g;
}

// Billboard cylindrique dans le vertex shader : centre en espace vue, étalé sur
// l'axe caméra-droite (horizontal) et l'axe monde-haut → toujours face à nous,
// toujours vertical.
const CYL_BILLBOARD = /* glsl */ `
  vec2 iScale = vec2(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz));
  vec4 centerView = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
  vec3 upV = normalize((modelViewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
  vec3 toCam = normalize(-centerView.xyz);
  vec3 rightV = normalize(cross(upV, toCam));
  vec3 posV = centerView.xyz + position.x * iScale.x * rightV + position.y * iScale.y * upV;
  vec4 mvPosition = vec4(posV, 1.0);
  gl_Position = projectionMatrix * mvPosition;`;

function makeFlameMaterial() {
  const m = new THREE.MeshBasicMaterial({
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide, // cartes fixes : visibles des deux faces
  });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = fireUniforms.uTime;
    sh.uniforms.uNoise = fireUniforms.uNoise;
    sh.uniforms.uIntensity = fireUniforms.uIntensity;
    // Vertex : billboard cylindrique (face caméra, toujours vertical)
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aFuv;\nattribute float aDamp;\nattribute float aSeed;\nvarying vec2 vFuv;\nvarying float vDamp;\nvarying float vSeed;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vFuv = aFuv;\n  vDamp = aDamp;\n  vSeed = aSeed;')
      .replace('#include <project_vertex>', CYL_BILLBOARD);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform sampler2D uNoise;\nuniform float uIntensity;\nvarying vec2 vFuv;\nvarying float vDamp;\nvarying float vSeed;')
      .replace('#include <color_fragment>', /* glsl */ `#include <color_fragment>
        float fy = vFuv.y;
        float fcx = vFuv.x - 0.5;
        // Deux octaves de bruit qui remontent → la flamme lèche et ondule
        float s1 = texture2D(uNoise, vec2(vFuv.x * 1.2 + vSeed, vFuv.y * 0.85 - uTime * 1.5 + vSeed)).r;
        float s2 = texture2D(uNoise, vec2(vFuv.x * 2.6 - vSeed * 1.7, vFuv.y * 1.7 - uTime * 2.9)).r;
        float n = s1 * 0.62 + s2 * 0.38;
        // Profil horizontal : large au pied, pincé en haut, bords ondulés
        float edge = (0.5 - 0.4 * fy) * (0.5 + 0.95 * n);
        float body = smoothstep(edge, edge * 0.04, abs(fcx));
        // Front supérieur mangé par le bruit → des LANGUES qui se détachent
        float front = 0.28 + n * 0.95;
        body *= 1.0 - smoothstep(front - 0.14, front + 0.14, fy);
        body *= smoothstep(0.0, 0.06, fy);                     // fondu au pied
        // Rampe de température : cœur blanc-jaune → orange → pointe rouge sombre
        vec3 col = mix(vec3(1.5, 1.28, 0.55), vec3(1.45, 0.5, 0.1), smoothstep(0.0, 0.5, fy));
        col = mix(col, vec3(0.85, 0.12, 0.02), smoothstep(0.5, 1.0, fy));
        col += vec3(0.5, 0.4, 0.16) * smoothstep(0.3, 0.0, abs(fcx)) * (1.0 - fy); // cœur chaud
        diffuseColor.rgb = col * uIntensity;
        diffuseColor.a = body * vDamp * 0.55;`);
  };
  return m;
}


const flameGeo = makeFlameGeo();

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

    // --- Flammes : billboards procéduraux (voir makeFlameMaterial). aDamp
    // fait fondre la flamme sous l'arrosage, aSeed décorrèle la turbulence. ---
    this.flames = [];           // { x, y, z, s, seed, cell, dead }
    const fgeo = flameGeo.clone();
    this._flDamp = new Float32Array(MAX_FLAMES).fill(1);
    this._flSeed = new Float32Array(MAX_FLAMES);
    fgeo.setAttribute('aDamp', new THREE.InstancedBufferAttribute(this._flDamp, 1).setUsage(THREE.DynamicDrawUsage));
    fgeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(this._flSeed, 1).setUsage(THREE.DynamicDrawUsage));
    this.flameMesh = new THREE.InstancedMesh(fgeo, makeFlameMaterial(), MAX_FLAMES);
    this.flameMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.flameMesh.frustumCulled = false;
    this.flameMesh.renderOrder = 2;
    this.flameMesh.count = 0;
    scene.add(this.flameMesh);
    this.smokeCarry = 0;
    this.emberCarry = 0;
    this.smolder = [];        // cellules brûlées qui couvent (fumée résiduelle)
    this.smolderCarry = 0;
    this._px = 0; this._pz = 0; // position joueur (posée chaque frame)

    // --- Fumée volumétrique : amas de lobes low-poly, éclairés par la scène,
    // en ring buffer, poussés/cisaillés par le vent. Opaques → ils MASQUENT le
    // feu et se churent en 3D (pas de sprite rond qui bokeh au bloom). ---
    this.smokeMesh = new THREE.InstancedMesh(puffGeo, smokeMat, MAX_SMOKE);
    this.smokeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.castShadow = false;
    this.smokeMesh.receiveShadow = false;
    this.smokeMesh.count = 0;
    scene.add(this.smokeMesh);
    this.sp = new Float32Array(MAX_SMOKE * 3);
    this.sage = new Float32Array(MAX_SMOKE);
    this.sdur = new Float32Array(MAX_SMOKE);   // 0 = slot mort
    this.ssize = new Float32Array(MAX_SMOKE);
    this.svy = new Float32Array(MAX_SMOKE);
    this.sseed = new Float32Array(MAX_SMOKE);  // graine de roulis + dérive
    this.srot = new Float32Array(MAX_SMOKE * 3); // axe/vitesse de roulis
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
    this._smokeTint = new THREE.Color();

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
      c = { ix, iz, x, z, gy, st: 0, fuel: this._fuelAt(x, z, gy), heat: 0, wet: 0, life: 0, flames: null };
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
    this.terrain.scorch(c.x, c.z, CELL * (ctrl ? 0.55 : 0.8));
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
    c.life = 1e9;
    this.active.add(c);
    this.wetCells.delete(c);
    this._wetDirty = true;
    this.terrain.scorch(c.x, c.z, CELL * (ctrl ? 0.55 : 0.8));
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

  // Crée les flammes d'une cellule (si budget dispo). Appelé par _manageFlames.
  _allocFlames(c) {
    if (c.flames || this.flames.length >= MAX_FLAMES - 6) return;
    c.flames = [];
    const ctrl = c.ctrl > 0; // brûlage dirigé : flammes basses et modestes
    const n = ctrl ? 2 : 2 + (c.fuel > 0.6 ? 1 : 0);
    const sc = ctrl ? 0.45 : 0.85; // flammes resserrées sur la ligne de torche
    for (let i = 0; i < n; i++) {
      const fx = c.x + (Math.random() - 0.5) * CELL * sc;
      const fz = c.z + (Math.random() - 0.5) * CELL * sc;
      const f = {
        x: fx, y: heightAt(fx, fz), z: fz,
        s: (0.85 + c.fuel * 1.7) * (0.7 + Math.random() * 0.6) * (ctrl ? 0.55 : 1),
        // Hauteur : basse dans l'herbe ET les cultures (combustible léger), TRÈS
        // haute seulement en pinède/futaie (feu de cime, fuel > 0.6). Le
        // contre-feu, lui, reste toujours un feu courant au ras du sol.
        hMul: ctrl
          ? 1.1 + Math.random() * 0.35
          : (1.4 + Math.max(0, c.fuel - 0.6) * 8.5) * (0.8 + Math.random() * 0.5),
        seed: Math.random(),
        cell: c, // pour lire l'humidité : les flammes rapetissent sous le jet
        dead: false,
      };
      c.flames.push(f);
      this.flames.push(f);
    }
  }

  // Alloue/libère les flammes selon la distance au joueur : seul le feu proche
  // (dans la zone chargée) est matérialisé, le reste ne coûte rien à afficher.
  _manageFlames(px, pz) {
    const F2 = FLAME_DIST * FLAME_DIST;
    for (const c of this.active) {
      const d2 = (c.x - px) ** 2 + (c.z - pz) ** 2;
      if (d2 < F2) {
        if (!c.flames) this._allocFlames(c);
      } else if (c.flames) {
        for (const f of c.flames) f.dead = true;
        c.flames = null;
      }
    }
  }

  _burnOut(c) {
    c.st = 2;
    this.active.delete(c);
    if (c.flames) {
      for (const f of c.flames) f.dead = true;
      c.flames = null;
    }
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
    this._manageFlames(playerPos.x, playerPos.z); // alloue/libère selon distance
    this._updateFlames(t, dt);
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

  _updateFlames(t, dt) {
    const dummy = this._dummy;
    let j = 0;
    for (const f of this.flames) if (!f.dead) this.flames[j++] = f;
    this.flames.length = j;
    const count = Math.min(j, MAX_FLAMES);
    for (let i = 0; i < count; i++) {
      const f = this.flames[i];
      const ph = f.seed * 6.283;
      // Feedback d'arrosage : la flamme rapetisse à mesure que l'humidité de
      // sa cellule approche du seuil d'extinction (0.55) - on VOIT le jet gagner
      const damp = 1 - Math.min(1, f.cell.wet / 0.55) * 0.85;
      // Vacillement de la hauteur (respiration) et léger balancement latéral
      const flick = 0.82 + 0.24 * Math.sin(t * 9 + ph) + 0.12 * Math.sin(t * 19 + ph * 1.7);
      const h = f.s * f.hMul * damp * flick;
      // Large : les flammes voisines se recouvrent → une masse, pas des tongues isolées
      const w = f.s * 1.35 * (0.6 + 0.4 * damp) * (0.9 + 0.12 * Math.sin(t * 13 + ph * 2.1));
      const sway = Math.sin(t * 4 + ph) * 0.12 + this.windX * this.windSpeed * 0.15;
      dummy.position.set(f.x + sway, f.y, f.z + this.windZ * this.windSpeed * 0.15);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(Math.max(0.05, w), Math.max(0.2, h), Math.max(0.05, w));
      dummy.updateMatrix();
      this.flameMesh.setMatrixAt(i, dummy.matrix);
      this._flDamp[i] = Math.max(0, damp);
      this._flSeed[i] = f.seed;
    }
    this.flameMesh.count = count;
    this.flameMesh.instanceMatrix.needsUpdate = true;
    this.flameMesh.geometry.attributes.aDamp.needsUpdate = true;
    this.flameMesh.geometry.attributes.aSeed.needsUpdate = true;

    if (count > 0) {
      // La fumée s'échappe des flammes. Débit modéré : les choux sont gros et
      // opaques, peu suffisent à bâtir une colonne dense (et le ring buffer de
      // MAX_SMOKE reste en deçà du nombre vivant, pas d'écrasement brutal).
      this.smokeCarry += dt * Math.min(count * 0.5, 105);
      while (this.smokeCarry >= 1) {
        this.smokeCarry -= 1;
        const f = this.flames[Math.floor(Math.random() * count)];
        if (f.cell.wet > 0.5) continue; // une cellule noyée fume à peine
        // Brûlage dirigé : quasi pas de fumée, et jamais dense - juste de
        // rares volutes basses et fines (combustible léger, feu propre)
        if (f.cell.ctrl) {
          if (Math.random() < 0.88) continue;
          this._spawnSmoke(f.x, f.y + f.s * 1.2, f.z, 0.5 + Math.random() * 0.3, 0.45, 0.45);
          continue;
        }
        // Grosses bouffées émises près de l'axe du foyer → colonne dense et unie
        this._spawnSmoke(
          f.x + (Math.random() - 0.5) * 1.5, f.y + f.s * 1.4, f.z + (Math.random() - 0.5) * 1.5,
          2.0 + Math.random() * 1.1,
        );
      }
      // Braises : quelques étincelles qui montent des flammes les plus vives
      this.emberCarry += dt * Math.min(count * 0.14, 45);
      while (this.emberCarry >= 1) {
        this.emberCarry -= 1;
        const f = this.flames[Math.floor(Math.random() * count)];
        if (f.cell.wet > 0.3 || (f.cell.ctrl && Math.random() < 0.7)) continue;
        this._spawnEmber(f.x, f.y + f.s * 1.8, f.z, f.s);
      }
    }
  }

  _spawnSmoke(x, y, z, size, riseMul = 1, durMul = 1) {
    const i = this.scursor++ % MAX_SMOKE;
    this.sp[i * 3] = x;
    this.sp[i * 3 + 1] = y;
    this.sp[i * 3 + 2] = z;
    this.sage[i] = 0;
    this.sdur[i] = (10 + Math.random() * 5) * durMul;     // vit longtemps → colonne haute
    this.ssize[i] = size;
    // Peu de variance sur la vitesse de montée : les bouffées restent SOLIDAIRES
    // (elles ne se distancent pas les unes des autres → une masse, pas des grains)
    this.svy[i] = (4.4 + Math.random() * 1.4) * riseMul;
    this.sseed[i] = Math.random();
    // Roulis : orientation de départ + deux vitesses angulaires (lentes)
    this.srot[i * 3] = Math.random() * 6.28;
    this.srot[i * 3 + 1] = (Math.random() - 0.5) * 0.5;
    this.srot[i * 3 + 2] = (Math.random() - 0.5) * 0.5;
  }

  _updateSmoke(dt) {
    const dummy = this._dummy;
    const t = fireUniforms.uTime.value;
    let j = 0;
    for (let i = 0; i < MAX_SMOKE; i++) {
      if (this.sdur[i] <= 0) continue;
      this.sage[i] += dt;
      if (this.sage[i] >= this.sdur[i]) { this.sdur[i] = 0; continue; }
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
      // Grosses bouffées dès la naissance → elles se CHEVAUCHENT largement et
      // fusionnent en une masse pleine (pas de ciel entre elles). Rétrécissement
      // tardif et doux pour ne pas rouvrir de trous en fin de vie.
      const grow = this.ssize[i] * (1.15 + p * 2.1);
      const shrink = 1 - smoothstep(0.9, 1.0, p);
      const s = Math.max(0.01, grow * shrink);
      // Roulis 3D : chaque lobe churne sur son axe propre
      dummy.position.set(this.sp[i3], this.sp[i3 + 1], this.sp[i3 + 2]);
      dummy.rotation.set(
        this.srot[i3] + t * this.srot[i3 + 1],
        seed * 6.28 + t * this.srot[i3 + 2],
        this.srot[i3] * 0.5 - t * this.srot[i3 + 1] * 0.6,
      );
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      this.smokeMesh.setMatrixAt(j, dummy.matrix);
      // Suie sombre à la source → gris moyen en s'élevant (piloté par la lumière)
      const l = 0.08 + 0.42 * smoothstep(0.0, 0.85, p);
      this._smokeTint.setRGB(l * 1.05, l, l * 0.96);
      this.smokeMesh.setColorAt(j, this._smokeTint);
      j++;
    }
    this.smokeMesh.count = j;
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    if (this.smokeMesh.instanceColor) this.smokeMesh.instanceColor.needsUpdate = true;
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
