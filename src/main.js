// EN PREMIER : réécrit les chunks d'éclairage/brouillard avant toute compilation
import { FOG_B, FOG_RES, FOG_GRADIENT_GLSL, setFogB, setFogRes } from './stylize.js';
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { LEAF_SEE, LEAF_SEE_DEPTH, ChunkManager, heightAt, updateGrass, setVegVisible, biomeAt, roadCenterX, setEdgeFade, setGrassPushers, setGrassWind, GRASS_PUSHERS } from './terrain.js';
import { Car, setNightLights, updateBeaconClock } from './car.js';
import { Convoy } from './convoy.js';
import { WaterSystem, jetElevation } from './water.js';
import { Firefighter, HOSE_LEN } from './onfoot.js';
import { Canadair, DropMarker, LakeScooper } from './canadair.js';
import { TrackSystem, DustSystem } from './tracks.js';
import { FireSystem } from './fire.js';
import { flameVolU } from './flamevol.js';
import { smokeVolU } from './smokevol.js';
import { Brigade } from './brigade.js';
import { Hud } from './hud.js';
import { settings, SettingsUI, persist } from './settings.js';
import { VehicleWheel } from './wheelmenu.js';
import { Gps } from './gps.js';
import { TroopSquad } from './troops.js';
import { RescueSystem } from './rescue.js';
import { Helicopter } from './heli.js';
import { LightningSystem, PaintZone } from './rts.js';
import { AudioSystem } from './audio.js';
import { Multiplayer } from './net.js';
import { PerfHud } from './perf.js';
import { VolumePass, toVolumeLayer } from './volpass.js';

// --- Rendu ---
// powerPreference : demande le GPU dédié sur les portables à double GPU. Chrome,
// Edge et Brave l'IGNORENT sous Windows (c'est Windows qui attribue le GPU par
// application) mais Firefox et macOS en tiennent compte - aucun coût.
const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
// Aucun tone mapping : les couleurs peintes doivent sortir telles quelles (ACES
// les désaturait et virait les jaunes à l'orange)
renderer.toneMapping = THREE.NoToneMapping;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
document.body.appendChild(renderer.domElement);

// GPU RÉELLEMENT UTILISÉ. Une page web ne peut pas choisir la carte graphique :
// sur un portable à double GPU, Windows met les navigateurs sur la puce
// intégrée tant qu'on ne les a pas réglés en « Hautes performances ». On le
// détecte pour prévenir le joueur (talkie + ⚙ Graphismes) au lieu de le
// laisser croire que le jeu rame tout seul.
const GPU_NAME = (() => {
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    return String(ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
  } catch { return ''; }
})();
// Puces intégrées courantes (les Apple M ne sont pas visées : pas de GPU
// dédié à leur préférer) et rendus logiciels, pires encore
const GPU_SOFTWARE = /SwiftShader|llvmpipe|Basic Render|Software/i.test(GPU_NAME);
const GPU_INTEGRATED = GPU_SOFTWARE ||
  /Intel|Radeon\(TM\) Graphics|Radeon Graphics|Vega \d+ Graphics|Mali|Adreno/i.test(GPU_NAME);

const scene = new THREE.Scene();
const horizonColor = new THREE.Color('#eaf1ea');
scene.fog = new THREE.Fog(horizonColor, 70, 355); // brume plus dense : la distance recule (perspective aérienne) au lieu de délaver

// FOV réduit : moins « grand angle jouet », les arbres paraissent plus imposants.
// far assez grand pour englober le dôme de ciel (rayon 800), sinon il est coupé → écran noir.
const camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.1, 1400);

// Taille de rendu = fenêtre × échelle interne (réglage Qualité). Le canvas
// reste étiré sur toute la fenêtre en CSS : à 75 % on rend ~45 % de pixels en
// moins (AO/bloom compris) pour une perte visuelle minime en low-poly.
// RÉSOLUTION AUTOMATIQUE : échelle plafonnée par le réglage, que la boucle
// baisse quand on passe sous ~40 FPS et remonte quand ça repasse au-dessus
// de ~50 (voir updateAutoRes).
let dynScale = 100;
function applyRenderSize() {
  const s = Math.min(settings.renderScale, settings.autoRes ? dynScale : 100) / 100;
  const w = Math.max(320, Math.round(window.innerWidth * s));
  const h = Math.max(180, Math.round(window.innerHeight * s));
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = '100%';
  composer.setSize(w, h);
  const db = renderer.getDrawingBufferSize(new THREE.Vector2());
  setFogRes(db.x, db.y); // le dégradé du fond se calcule en pixels de rendu
  gradePass.uniforms.texel.value.set(1 / w, 1 / h);
  if (typeof dofPass !== 'undefined') {
    dofPass.uniforms.texel.value.set(1 / w, 1 / h);
    // rayon du flou proportionnel à la hauteur de rendu → même intensité perçue
    // quelle que soit la résolution (calé sur 900 px de haut)
    dofPass.uniforms.maxBlur.value = 5.5 * h / 900;
  }
}
window.addEventListener('resize', applyRenderSize);

// --- Ciel : dôme en dégradé zénith → horizon ---
const sky = new THREE.Mesh(
  new THREE.SphereGeometry(1, 24, 12),
  new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    // Le fond EST le brouillard (même dégradé écran, voir stylize.js) : le
    // décor s'y fond sans horizon. top/bottom restent pour l'immersion feu.
    uniforms: {
      top: { value: new THREE.Color('#8fc6ef') },
      bottom: { value: horizonColor },
      fogColor: { value: horizonColor },
      fogColorB: { value: FOG_B },
      fogRes: { value: FOG_RES },
    },
    vertexShader: /* glsl */ `
      void main() {
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      ${FOG_GRADIENT_GLSL}
      void main() {
        gl_FragColor = vec4(pyrFogColor(), 1.0);
      }
    `,
  })
);
sky.scale.setScalar(800);
sky.frustumCulled = false;
scene.add(sky);

// --- Lumières ---
const sun = new THREE.DirectionalLight('#ffe7bd', 2.1); // soleil doré, chaud
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -90;
sun.shadow.camera.right = 90;
sun.shadow.camera.top = 90;
sun.shadow.camera.bottom = -90;
sun.shadow.camera.near = 10;
sun.shadow.camera.far = 350;
sun.shadow.radius = 3;          // bords d'ombre doux (PCFSoft) - 4 bavait sur les caisses
sun.shadow.bias = -0.0004;
// normalBias relevé : les petites pièces des véhicules (rampes, rails de toit,
// casquettes) posaient des taches d'ombre floues sur leurs propres flancs
sun.shadow.normalBias = 1.35;
scene.add(sun, sun.target);

// Remplissage d'ambiance généreux : ciel bleu doux dessus, rebond vert tendre
// dessous → les ombres restent claires et colorées, jamais noires (look Tiny Glade)
const hemi = new THREE.HemisphereLight('#dcefff', '#9ab86a', 1.7);
scene.add(hemi);

// --- Nuages cartoon : des patates blanches qui se répètent autour du joueur ---
const CLOUD_TILE = 700;
const cloudRng = (() => { let s = 42; return () => (s = (s * 16807) % 2147483647) / 2147483647; })();
const cloudDefs = [];
for (let i = 0; i < 14; i++) {
  const lx = (cloudRng() - 0.5) * CLOUD_TILE;
  const lz = (cloudRng() - 0.5) * CLOUD_TILE;
  const y = 65 + cloudRng() * 45;
  for (let b = 0; b < 3; b++) {
    cloudDefs.push({
      lx: lx + (cloudRng() - 0.5) * 16,
      lz: lz + (cloudRng() - 0.5) * 8,
      y: y + (cloudRng() - 0.5) * 3,
      sx: 6 + cloudRng() * 9,
      sy: 2.2 + cloudRng() * 1.8,
      sz: 4 + cloudRng() * 5,
    });
  }
}
const clouds = new THREE.InstancedMesh(
  new THREE.IcosahedronGeometry(1, 0),
  new THREE.MeshStandardMaterial({
    color: '#ffffff',
    flatShading: true,
    emissive: '#dfeef7',
    emissiveIntensity: 0.55,
  }),
  cloudDefs.length
);
scene.add(clouds);
const cloudDummy = new THREE.Object3D();

// --- Banc de nuages du bord de carte (vue tactique) -------------------------
// Dézoomé, le terrain chargé s'arrête net sur un escalier de chunks posé
// contre le vide. On le NOIE sous une mer de nuages, calée sur la LISIÈRE DES
// CHUNKS (pas sur la caméra : celle-ci se déplace au panoramique alors que le
// terrain reste chargé autour du camion, et le banc partait au milieu du
// paysage). Les blobs CHEVAUCHENT la lisière - ils mordent sur les derniers
// chunks et débordent au-delà : c'est la seule façon de masquer la découpe.
// Posés dessous, ils laissaient l'escalier de chunks parfaitement net et se
// contentaient de meubler le vide derrière.
//
// Même facture que les nuages du ciel juste au-dessus : des blobs INSTANCIÉS
// OPAQUES. Une nappe translucide à shader maison ne se dessinait pas du tout
// ici, et de toute façon des volumes rendent mieux « la mer de nuages » qu'un
// anneau plat.
const EDGE_PUFFS = 420;
const edgeDefs = [];
for (let i = 0; i < EDGE_PUFFS; i++) {
  // Angle tiré par BANDE et non sur l'index global : avec `band = i % 4`, les
  // blobs de rideau sortaient par paires serrées séparées d'un intervalle
  // régulier, et cet intervalle laissait passer la découpe. Les deux bandes du
  // rideau sont décalées d'un demi-cran l'une par rapport à l'autre : leur
  // union est parfaitement régulière.
  const perBand = EDGE_PUFFS / 4;
  const slot = Math.floor(i / 4);
  const a = ((slot + (i % 2) * 0.5) / perBand) * Math.PI * 2 + (cloudRng() - 0.5) * 0.02;
  // Trois couronnes de profondeur : le banc a une épaisseur, pas un bord net
  // DEUX bandes sur quatre forment le RIDEAU, calées juste en deçà et juste
  // au-delà de la découpe, avec un jitter serré : c'est ce qui garantit qu'il
  // n'y a pas de trou. Les deux autres descendent vers l'horizon et donnent
  // la mer. Réparties sur cinq bandes larges, trop peu de blobs chevauchaient
  // réellement la coupure et l'escalier ressortait par endroits.
  const band = i % 4;
  const curtain = band < 2;
  const f = [0.99, 1.055, 1.35, 1.80][band] + (cloudRng() - 0.5) * (curtain ? 0.03 : 0.10);
  edgeDefs.push({
    a, f,
    dy: [7, 4, -3, -11][band] + (cloudRng() - 0.5) * (curtain ? 3 : 7),
    // Beaucoup de PETITS blobs plutôt que quelques gros : un icosaèdre de
    // 50 m se lit comme un hexagone plat, pas comme un nuage.
    sx: 12 + cloudRng() * 16,
    sy: (curtain ? 9 : 7) + cloudRng() * 7,
    sz: 12 + cloudRng() * 16,
    spin: (cloudRng() - 0.5) * 0.05,
  });
}
const edgeClouds = new THREE.InstancedMesh(
  new THREE.IcosahedronGeometry(1, 0),
  new THREE.MeshStandardMaterial({
    color: '#ffffff', flatShading: true,
    emissive: '#e3eef6', emissiveIntensity: 0.5,
  }),
  EDGE_PUFFS
);
edgeClouds.frustumCulled = false;
edgeClouds.visible = false;
scene.add(edgeClouds);

const cloudArea = { x: 0, z: 0, r: 1 };

// Le panoramique de la vue tactique reste DANS la zone chargée : au-delà, on
// ne regarde plus que du vide bordé de nuages. La marge se resserre à mesure
// qu'on dézoome, puisque le champ visible s'élargit - plein dézoom, on voit
// déjà tout, il n'y a plus rien à aller chercher.
function clampCmdPan() {
  const r = cloudArea.r || 480;
  const max = Math.max(120, r * 1.05 - cmdAlt * 0.75);
  const d = Math.hypot(cmdPanX, cmdPanZ);
  if (d > max) { cmdPanX = cmdPanX / d * max; cmdPanZ = cmdPanZ / d * max; }
}

const EDGE_DIRS = EDGE_PUFFS / 4;          // une direction par cran du rideau
const edgeR = new Float32Array(EDGE_DIRS);
let edgeAge = 1e9;

function updateCloudBank(dt, t) {
  edgeClouds.visible = commandMode;
  if (!commandMode) return;
  terrain.loadedArea(cloudArea);
  // Profil de lisière rafraîchi 3 fois par seconde : il ne change qu'au
  // franchissement d'un chunk, inutile d'y passer chaque image.
  edgeAge += dt;
  if (edgeAge > 0.33) {
    terrain.edgeProfile(edgeR, EDGE_DIRS);
    edgeAge = 0;
    // FONDU DU SOL : le terrain se dissout dans la couleur d'horizon sur ses
    // derniers mètres. Sans lui, les nuages ne font que SOULIGNER une arête
    // nette au lieu de la masquer. Bornes prises sur le profil réel : on
    // commence à voiler un peu avant le cran le plus court, et c'est fondu à
    // blanc au-delà du plus long - donc coins ET arêtes, sans exception.
    setEdgeFade(cloudArea.x, cloudArea.z, edgeR, horizonColor, 1);
  }
  for (let i = 0; i < edgeDefs.length; i++) {
    const d = edgeDefs[i];
    const a = d.a + t * d.spin * 0.06;   // dérive très lente : ça respire
    // Rayon pris sur la LISIÈRE RÉELLE dans cette direction, pas sur un cercle
    const slot = ((a / (Math.PI * 2)) % 1 + 1) % 1;
    const k = slot * EDGE_DIRS;
    const k0 = Math.floor(k) % EDGE_DIRS, k1 = (k0 + 1) % EDGE_DIRS;
    const base = edgeR[k0] + (edgeR[k1] - edgeR[k0]) * (k - Math.floor(k));
    const r = base * d.f;
    const x = cloudArea.x + Math.cos(a) * r;
    const z = cloudArea.z + Math.sin(a) * r;
    // Hauteur prise SOUS CHAQUE BLOB : un niveau unique laissait les uns
    // enterrés et les autres flottant au-dessus du champ.
    cloudDummy.position.set(x, heightAt(x, z) + d.dy + Math.sin(t * 0.25 + i) * 1.2, z);
    cloudDummy.rotation.set(0, a, 0);
    cloudDummy.scale.set(d.sx, d.sy, d.sz);
    cloudDummy.updateMatrix();
    edgeClouds.setMatrixAt(i, cloudDummy.matrix);
  }
  edgeClouds.instanceMatrix.needsUpdate = true;
}

function updateClouds(cx, cz) {
  for (let i = 0; i < cloudDefs.length; i++) {
    const d = cloudDefs[i];
    cloudDummy.position.set(
      d.lx + Math.round((cx - d.lx) / CLOUD_TILE) * CLOUD_TILE,
      d.y,
      d.lz + Math.round((cz - d.lz) / CLOUD_TILE) * CLOUD_TILE
    );
    cloudDummy.scale.set(d.sx, d.sy, d.sz);
    cloudDummy.updateMatrix();
    clouds.setMatrixAt(i, cloudDummy.matrix);
  }
  clouds.instanceMatrix.needsUpdate = true;
}

// --- Post-processing : AO (GTAO) + bloom doux + étalonnage + vignette ---
// Cible multi-échantillonnée (MSAA 4×) + HDR demi-flottant : bords nets et
// dégradés de bloom sans banding.
const rtSize = renderer.getDrawingBufferSize(new THREE.Vector2());
// La texture de profondeur sert aux volumes de feu (voir volpass.js) : ils
// arrêtent leurs rayons sur le décor.
const composerTarget = new THREE.WebGLRenderTarget(rtSize.x, rtSize.y, {
  samples: 4,
  type: THREE.HalfFloatType,
  depthTexture: new THREE.DepthTexture(rtSize.x, rtSize.y),
});
const composer = new EffectComposer(renderer, composerTarget);
composer.addPass(new RenderPass(scene, camera));
// Feu, fumée, eau et repères « à travers le feu » : dessinés APRÈS le décor,
// rayons bornés par sa profondeur
composer.addPass(new VolumePass(scene, camera,
  () => (fire.flameMesh.visible && fire.flameMesh.count > 0) || (fire.smokeMesh.visible && fire.smokeMesh.count > 0)));

// Occlusion ambiante : contact d'ombre au pied des arbres, dans l'herbe et les
// ornières → ancre les objets au sol, donne du volume (touche Tiny Glade).
const gtao = new GTAOPass(scene, camera, rtSize.x, rtSize.y);
gtao.output = GTAOPass.OUTPUT.Default;
// Rayon élargi : l'ombrage de contact englobe le pied des arbres, les rochers
// et les camions - les objets s'ancrent au sol au lieu de flotter dessus
// 10 échantillons (au lieu de 16) : en low-poly flat-shadé, la différence est
// invisible et la passe AO est la plus chère de la chaîne de rendu
gtao.updateGtaoMaterial({ radius: 1.0, distanceExponent: 1.0, thickness: 1.0, scale: 1.0, samples: 10 });
// LES VOLUMES SONT TENUS HORS DE L'AO, et ce n'est pas un détail de réglage.
// La passe redessine toute la scène dans son propre tampon profondeur/normales
// avec un matériau de SUBSTITUTION : elle ignore donc les shaders des volumes et
// n'y voit que leur géométrie porteuse — de grands quads plats face caméra. Le
// tampon se remplissait de rectangles flottants, et l'AO calculée dessus les
// replaquait sur l'image : c'étaient les CARRÉS flous qu'on voyait apparaître
// et disparaître selon l'angle, avec en prime des trous là où la profondeur
// fantôme passait devant le décor. Un volume raymarché n'a de toute façon
// aucune surface à occulter — sa place dans une AP d'espace écran est nulle.
// La profondeur de champ, qui se sert du même tampon, y gagne autant.
//
// LA VÉGÉTATION EN SORT AUSSI, et c'est le plus gros poste de la scène. Mesuré :
// la passe DOUBLE la géométrie de la frame — 894 draws et 2,40 M triangles pour
// le rendu, 1775 et 4,81 M une fois l'AO comptée. Elle redessine tout une
// seconde fois juste pour remplir un tampon profondeur/normales. Or des brins
// d'herbe n'occultent rien de significatif : ils sont fins, ils bougent, et
// l'ombrage de contact qu'on veut vient du SOL et des objets posés dessus. Les
// retirer de la passe fait tomber la frame à 3,54 M de triangles, soit 26 % de
// moins, sans changer l'image.
const gtaoRender = gtao.render.bind(gtao);
const gtaoHidden = [];   // tampon réutilisé : zéro allocation par frame
gtao.render = (r, write, read, dt, mask) => {
  gtaoHidden.length = 0;
  // On ne masque que ce qui était VISIBLE, et on ne restaure que ça : en vue
  // tactique l'herbe est déjà cachée, la remettre visible la ferait réapparaître.
  const stash = (m) => { if (m && m.visible) { m.visible = false; gtaoHidden.push(m); } };
  stash(fire.flameMesh);
  stash(fire.smokeMesh);
  stash(fire.emberMesh);
  for (const pair of terrain.grass.values()) for (const m of pair) stash(m);
  // Les feuillages aussi : la passe ignore leur découpe et leur billboard, elle
  // n'y verrait que des carrés en vrac (l'AO n'est plus active par défaut).
  scene.traverse((o) => { if (o.isInstancedMesh && o.geometry.userData.leafDepth) stash(o); });
  gtaoRender(r, write, read, dt, mask);
  for (const m of gtaoHidden) m.visible = true;
};
// DEMI-RÉSOLUTION. Mesuré sur iGPU (1600×900) : l'AO pesait 13,5 ms sur 40 -
// la passe la plus chère de loin. L'occlusion est un terme basse fréquence,
// déjà lissée par le débruitage de Poisson : rendue sur 4× moins de pixels puis
// étirée en filtrage linéaire, elle ne se distingue pas. Le composer appelle
// setSize avec la taille pleine : on la divise ici, une fois pour toutes.
const gtaoSetSize = gtao.setSize.bind(gtao);
gtao.setSize = (w, h) => gtaoSetSize(Math.max(1, Math.round(w / 2)), Math.max(1, Math.round(h / 2)));
gtao.setSize(rtSize.x, rtSize.y);
composer.addPass(gtao);

const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  0.35, // intensité
  0.7,  // rayon
  1.0   // seuil : seul ce qui dépasse le blanc (flammes, gyros, phares) rayonne
);
composer.addPass(bloom);

const gradeShader = {
  uniforms: {
    tDiffuse: { value: null },
    texel: { value: new THREE.Vector2(1 / window.innerWidth, 1 / window.innerHeight) },
    saturation: { value: 1.0 },
    contrast: { value: 1.0 },
    sharpen: { value: 0.0 },  // look peint : ni accentuation,
    vignette: { value: 0.0 }, // ni vignette, ni grain (folio)
    grain: { value: 0.0 },
    ca: { value: 1.0 },      // aberration chromatique (0 = coupée, réglage)
    time: { value: 0 },
    warm: { value: new THREE.Color('#ffffff') },
    cool: { value: new THREE.Color('#ffffff') },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 texel;
    uniform float saturation, contrast, sharpen, vignette, ca, time, grain;
    uniform vec3 warm, cool;
    varying vec2 vUv;
    void main() {
      // Aberration chromatique : R et B décalés radialement (∝ distance² au
      // centre) → légère frange de lentille aux bords, absente au centre net.
      vec2 dir = vUv - 0.5;
      float amt = ca * 0.0022 * dot(dir, dir) * 4.0;
      vec3 c = vec3(
        texture2D(tDiffuse, vUv + dir * amt).r,
        texture2D(tDiffuse, vUv).g,
        texture2D(tDiffuse, vUv - dir * amt).b);
      // Netteté (unsharp mask) : contre le flou d'interpolation, pique le détail
      vec3 blur = (
        texture2D(tDiffuse, vUv + vec2(texel.x, 0.0)).rgb +
        texture2D(tDiffuse, vUv - vec2(texel.x, 0.0)).rgb +
        texture2D(tDiffuse, vUv + vec2(0.0, texel.y)).rgb +
        texture2D(tDiffuse, vUv - vec2(0.0, texel.y)).rgb) * 0.25;
      c += (c - blur) * sharpen;
      float l = dot(c, vec3(0.299, 0.587, 0.114));
      c = mix(vec3(l), c, saturation);                   // punch de saturation
      c = (c - 0.5) * contrast + 0.5;                    // contraste doux
      c *= mix(cool, warm, smoothstep(0.15, 0.85, l));   // split-tone : ombres froides, lumières chaudes
      float d = distance(vUv, vec2(0.5));
      c *= mix(1.0, smoothstep(0.95, 0.25, d), vignette);
      // Grain de pellicule discret : casse le banding des dégradés (ciel,
      // brume, champs) et donne le côté « imprimé » - anti-rendu-de-synthèse
      float fg = fract(sin(dot(vUv * 917.31 + fract(time * 0.37) * 41.7, vec2(12.9898, 78.233))) * 43758.5453);
      c += (fg - 0.5) * grain;
      gl_FragColor = vec4(clamp(c, 0.0, 1.0), 1.0);
    }
  `,
};
const gradePass = new ShaderPass(gradeShader);
composer.addPass(gradePass);

// --- Flou de maquette (option) : « cheap DOF » du folio de Bruno Simon. Le
// flou ne dépend PAS de la profondeur mais de la hauteur à l'écran : net sur la
// bande centrale, flou montant vers le haut et le bas du cadre. Avec une caméra
// plongeante c'est exactement un tilt-shift, pour une seule passe plein écran
// sans tampon de profondeur (le GTAO n'a plus à tourner pour elle). 12 taps en
// spirale de Vogel, sautés là où l'image est nette. Coupé en vue tactique.
const dofShader = {
  uniforms: {
    tDiffuse: { value: null },
    texel: { value: new THREE.Vector2(1 / rtSize.x, 1 / rtSize.y) },
    start: { value: 0.2 },        // demi-hauteur nette (0..0,5 de l'écran)
    end: { value: 0.5 },          // flou maximal atteint au bord
    maxBlur: { value: 5.5 },      // rayon max du flou (px) - réétalonné selon la résolution (applyRenderSize)
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse; uniform vec2 texel;
    uniform float start, end, maxBlur; varying vec2 vUv;
    void main(){
      vec3 c = texture2D(tDiffuse, vUv).rgb;
      float r = smoothstep(start, end, abs(vUv.y - 0.5)) * maxBlur;
      if (r > 0.3) {
        vec3 sum = c;
        for (int i = 0; i < 12; i++) {
          float a = float(i) * 2.3999632;
          float rr = sqrt((float(i) + 0.5) / 12.0) * r;
          sum += texture2D(tDiffuse, vUv + vec2(cos(a), sin(a)) * rr * texel).rgb;
        }
        c = sum / 13.0;
      }
      gl_FragColor = vec4(c, 1.0);
    }
  `,
};
const dofPass = new ShaderPass(dofShader);
dofPass.enabled = false; // piloté par le réglage + la vue (voir updateGtaoMode / boucle)
composer.insertPass(dofPass, composer.passes.indexOf(bloom) + 1); // après le bloom, avant l'étalonnage

// QUALITÉ DES VOLUMES. Le feu et la fumée sont raymarchés : leur coût vaut le
// nombre de pas MULTIPLIÉ par la surface qu'ils couvrent à l'écran, et un grand
// foyer en couvre beaucoup. C'est donc le premier levier quand la carte peine —
// bien avant les ombres ou l'AO. On n'y touche qu'à deux nombres : la longueur
// du pas du mur de feu (en mètres) et le nombre de pas d'une bouffée.
function applyFireQuality() {
  const q = Math.max(0.4, Math.min(1, (settings.fireQuality || 100) / 100));
  flameVolU.uStepM.value = 1.7 - 0.85 * q;      // 0,85 m à fond, 1,36 m au plus bas
  smokeVolU.uSteps.value = Math.round(6 + 4 * q); // 10 pas à fond, 8 au plus bas
}
applyFireQuality();

// L'AO est une option à part entière : plus rien d'autre ne dépend du GTAO.
function updateGtaoMode() {
  gtao.enabled = settings.ao;
  // l'activation réelle (avec exclusion de la vue tactique) est faite en boucle
}

// OutputPass : tone mapping ACES + conversion sRGB en fin de chaîne.
// Sans lui, la sortie du composer reste en linéaire → image sombre et délavée.
composer.addPass(new OutputPass());

// --- Monde ---
const terrain = new ChunkManager(scene);
const car = new Car(scene, settings.vehicle); // modèle choisi dans les réglages
car.spotEnabled = true; // le camion du joueur a de vrais phares la nuit
car.sirenOn = false;    // deux-tons (touche N) - séparé des gyros, coupé avec eux
setVegVisible(settings.grass, settings.wheat); // réglages restaurés du cache
terrain.update(car.pos.x, car.pos.z, 100); // pré-génère tout autour du spawn
const water = new WaterSystem(scene);
const fire = new FireSystem(scene, terrain);
water.fire = fire; // chaque impact d'eau humidifie/éteint les cellules du feu
const convoy = new Convoy(scene);
convoy.fire = fire; // nécessaire au mode pompier autonome (A/E + X)
const brigade = new Brigade(scene);
const canadair = new Canadair(scene);
const canadair2 = new Canadair(scene); // 2e appareil : passages doubles
const canadairAI = new Canadair(scene); // appareil de la sécurité civile (IA)
// Trafic d'ambiance : de loin en loin, un appareil vient écoper sur un lac des
// environs. Décor vivant uniquement - il ne largue rien et n'entre pas dans le
// rechargement des deux Canadairs du joueur.
const lakeScooper = new LakeScooper(scene);
// Pompier à pied : on descend du CCF, on décroche la lance à l'arrière et on
// attaque au tuyau. Le tuyau est une corde simulée ET une laisse.
const foot = new Firefighter(scene);
const peerAudioBuf = []; // équipiers audibles (sirènes), rempli chaque image
const heli = new Helicopter(scene);     // hélico bombardier d'eau (outil 3)
const lightning = new LightningSystem(scene); // foudre de l'outil 4
const paint = new PaintZone(scene);     // zone peinte de l'outil 3
const dropMarker = new DropMarker(scene);
// Calque des volumes (volpass.js) : tout ce qui se trie AVEC le feu - les
// flammes, la fumée, les braises, l'eau qui doit rester visible devant elles -
// et les repères faits pour se lire à travers.
for (const o of [fire.flameMesh, fire.smokeMesh, fire.emberMesh, water.drops, water.chunks, paint.mesh, dropMarker.mesh]) {
  toVolumeLayer(o);
}
const tracks = new TrackSystem(scene);
const dust = new DustSystem(scene);
// Sound design procédural : tout est synthétisé (aucun fichier audio). Le
// moteur suit l'état du jeu chaque frame ; il enveloppe WaterSystem pour
// entendre TOUTES les lances (joueur, escortes, brigade) sans rien brancher.
const audio = new AudioSystem(camera);
audio.attachWater(water);
// Équipe au sol du VTP : débarque/rembarque au clic droit (voir troops.js)
const troops = new TroopSquad(scene);
troops.onPoof = (x, z) => dust.burst(x, z, 0.6, 7, 0.45); // petit pouf à leur échelle
// Équipes au sol des ESCORTES : une par renfort, utilisée quand ce renfort est
// un VTP. Le clic droit du joueur débarque/rembarque toute l'unité d'un coup
// (voir escortTroopsToggle), et chaque équipe creuse sa propre tranchée.
const escortTroops = [new TroopSquad(scene), new TroopSquad(scene)];
for (const sq of escortTroops) sq.onPoof = troops.onPoof;

// Débarque / rembarque les équipes des escortes d'un MODÈLE donné, calées sur
// l'état voulu. `squadOf(i)` renvoie l'escouade du renfort i.
function escortSquadsToggle(model, squadOf, out) {
  convoy.trucks.forEach((t, i) => {
    if (t.model !== model) return;
    const sq = squadOf(i);
    if (!sq) return;
    if (out && !sq.deployed) sq.deploy(t);
    else if (!out && sq.deployed) sq.recall(t);
  });
}
// Toute l'unité descend avec le chef : trois VTP creusent la même coupure
const escortTroopsToggle = (out) => escortSquadsToggle('vtp', (i) => escortTroops[i], out);

// --- ORDRES D'UNITÉ ---------------------------------------------------------
// Les trois équipes (celle du joueur + celles des deux renforts du même modèle)
// n'en font qu'UNE sur le terrain : une seule colonne à la marche, une seule
// ligne au tir. Pour ça il leur faut un centre commun et des PLACES numérotées
// d'un bout à l'autre de l'unité — chaque équipe reçoit sa tranche (slot0) et
// l'effectif total, sinon chacune reformerait sa propre petite colonne dans son
// coin.
function unitSquads() {
  const list = [];
  if (troops.deployed) list.push(troops);
  if (convoy.active) {
    convoy.trucks.forEach((t, i) => {
      const sq = escortTroops[i];
      if (sq && sq.deployed && t.model === car.model) list.push(sq);
    });
  }
  return list;
}

const unitC = new THREE.Vector3();
function unitOrder(fn) {
  const sq = unitSquads();
  if (!sq.length) return false;
  let total = 0, sx = 0, sz = 0, n = 0;
  for (const s of sq) {
    total += s.deployedCount();
    for (const t of s.troopers) {
      if (!s._afoot(t)) continue;
      sx += t.g.position.x; sz += t.g.position.z; n++;
    }
  }
  if (!n) return false;
  unitC.set(sx / n, 0, sz / n);
  let slot = 0, ok = false;
  for (const s of sq) {
    if (fn(s, { cx: unitC.x, cz: unitC.z, slot0: slot, total })) ok = true;
    slot += s.deployedCount();
  }
  return ok;
}
const escortRescueToggle = (out) => escortSquadsToggle('ambu', (i) => rescue.squadFor(i), out);

// Secours (ambulance) : victimes dans les villages menacés par le feu + poste
// médical (tente) le long de la route + équipe brancardiers - voir rescue.js
const rescue = new RescueSystem(scene);
rescue.onPoof = (x, z) => dust.burst(x, z, 0.6, 7, 0.45);
// Chargement d'une victime : on annonce l'état de l'ambulance et ce qu'il reste
rescue.onBoard = (aboard, cap, waiting) => {
  hud.radioMessage(aboard >= cap
    ? `Ambulance PLEINE (${aboard}/${cap}) - ${waiting} encore à évacuer`
    : `${aboard}/${cap} à bord - ${waiting} encore à évacuer`);
};
// Escouades des 2 escortes créées DÈS LE LANCEMENT : les bâtir en pleine
// partie (au moment où un renfort passe en ambulance) provoquerait un à-coup
rescue.squadFor(0);
rescue.squadFor(1);
// Dépôt au poste médical : accusé radio + total sauvés
rescue.onDropped = (n, total) => {
  audio.radio();
  hud.radioMessage(`${n} victime${n > 1 ? 's' : ''} prise${n > 1 ? 's' : ''} en charge — ${total} au total`);
};
// Mini-carte GPS : plan tactique local en haut à gauche - routes, feu (avec
// direction/force du vent) et objectifs, orienté cap-en-haut (voir gps.js)
const gps = new Gps();

// Multijoueur coop : salons privés relayés par le Worker (bouton 👥, voir
// net.js). Les équipiers apparaissent comme des camions supplémentaires, le
// feu est synchronisé (host-autoritaire, désigné par le relais), et leurs
// unités de soutien (convoi, brigade, Canadairs, hélico) sont rendues en
// fantômes interpolés - leur eau compte via les événements réseau.
const mp = new Multiplayer(scene, terrain, water, fire, {
  convoy, brigade, canadairs: [canadair, canadair2, canadairAI], heli,
});
// Regroupement : spawn à côté du host en rejoignant un salon, et bouton
// « Rejoindre l'équipier » du panneau multijoueur
mp.onTeleport = (x, z, heading) => {
  car.placeAt(x, z, heading);
  if (convoy.active) convoy.reform(car);
  terrain.refresh();
  terrain.update(car.pos.x, car.pos.z, 100);
};

// --- Entrées clavier (e.code = position physique → AZERTY et QWERTY) ---
const keys = new Set();
// Renfort sélectionné pendant qu'on maintient A (KeyQ, clavier AZERTY) ou E.
// W (KeyZ en physique, lettre W sur AZERTY) : TOUS les renforts à la fois.
function heldEscort() {
  if (!convoy.active) return null;
  if (keys.has('KeyZ')) return 'all';
  if (keys.has('KeyQ')) return 0;
  if (keys.has('KeyE')) return 1;
  return null;
}

// Indices des renforts visés par la sélection ('all' → toute l'unité)
function escortIndices(sel) {
  if (sel === 'all') return convoy.trucks.map((_, i) => i);
  return [sel];
}

// Roue de sélection du véhicule (maintenir Tab) : le choix est appliqué à
// chaud et persisté comme un réglage. La roue vise SOIT le camion du joueur,
// SOIT une escorte de l'unité si A / E / W est maintenu à l'ouverture -
// wheelTarget est figé à ce moment-là (relâcher A avant Tab ne change rien).
let wheelTarget = null; // null = joueur · 0 / 1 / 'all' = escorte(s) du convoi
const VEHICLE_NAMES = { ccf: 'CCF', pickup: 'pick-up', vtp: 'VTP', ambu: 'ambulance' };
const vehicleWheel = new VehicleWheel((id) => {
  if (wheelTarget !== null) {
    // Escorte(s) : modèle changé à chaud, mémorisé dans les réglages
    settings.convoyComp = convoy.setTruckModel(wheelTarget, id);
    persist();
    audio.uiConfirm();
    const who = wheelTarget === 'all' ? 'Unité' : `Renfort ${wheelTarget + 1}`;
    hud.radioMessage(`${who} : passage en ${VEHICLE_NAMES[id] || id}`);
    return;
  }
  if (id === car.model) return;
  // On quitte le VTP avec l'équipe dehors : tout le monde rembarque d'office
  if (troops.deployed) troops.instantBoard();
  if (rescue.deployed) rescue.instantBoard();
  settings.vehicle = id;
  persist();
  car.swapTo(id); // transformation animée (squash → pouf → rebond)
});
// Pouf de poussière pile au moment où le mesh est remplacé
car.onTransform = () => dust.burst(car.pos.x, car.pos.z, 2.4, 28);

// --- Herbe couchée : un RUBAN continu qui se relève avec l'âge -----------
// UNE seule mécanique. Le code d'origine en superposait deux : un « contact vif »
// recalculé chaque frame sous les roues, parfaitement fluide, et par-dessus une
// traînée de disques figés déposés tous les mètres, éteinte par min(âge, RANG).
// Le rang est l'index dans la liste, donc un ENTIER : il sautait d'un cran à
// chaque dépôt, et la force du disque sautait avec lui - d'où un relevé fluide
// à un endroit et forcé à côté, dans la même image.
//
// Ici la traînée EST le contact vif, prolongé vers l'arrière : chaque voie porte
// un ruban de capsules dont la tête suit la roue en continu. Plus de dépôts
// discrets, plus de rang, plus de raccord entre deux systèmes. Seul l'âge
// relève l'herbe, et il varie continuûment.
const TRACK_LIFE = 4.5;    // secondes avant redressement complet
const TRACK_SEG = 5.5;     // longueur d'un tronçon. Une capsule couvre TOUT son
                           // segment sans trou, là où des disques devaient être
                           // redeposés tous les mètres pour ne pas perler : 24
                           // emplacements portent désormais 60 m de traînée par
                           // voie au lieu de 11.
const TRACK_SLOTS = GRASS_PUSHERS;   // importé : pas de constante à resynchroniser
const TRACK_HALF = 0.95;   // demi-voie
const ss01 = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

const JET_R = 2.1;              // rayon plaqué par l'impact de lance
const JET_LIFE = 9;             // herbe MOUILLÉE : elle reste couchée deux fois
                                // plus longtemps qu'une herbe simplement roulée
const DROP_R = 7;               // nappe de largage : large et détrempée
const DROP_LIFE = 14;
const jetHead = [null];         // tête du ruban de la lance
const dropHead = [null];        // tête du ruban de largage
const grassTracks = [];         // capsules { x, z, x2, z2, r, born }, récentes en tête
const pushBuf = [];

// Prolonge les deux tronçons de tête jusqu'aux roues, et en ouvre un neuf quand
// le précédent a fait sa longueur. Les trains avant et arrière suivent quasiment
// la même trace : une capsule par CÔTÉ, d'un rayon couvrant les deux essieux.
// Prolonge UN ruban jusqu'au point (px, pz), ou en ouvre un neuf. `holder[s]`
// porte la tête courante. Partagé par les roues, la lance et le largage : même
// mécanique, donc même relevé.
//
// `jump` est la garde qui manquait : la distance MAXIMALE dont le point peut se
// déplacer en une frame tout en restant le même tracé. Une roue avance de
// quelques dizaines de centimètres par frame, mais un point d'impact de lance
// SAUTE - on balaie, ou des gouttes parties d'une visée précédente atterrissent
// encore ailleurs. Sans cette garde, le tronçon reliait les deux visées par une
// capsule et couchait une grande ligne d'herbe qui n'avait jamais été arrosée.
// Au-delà de `jump`, on ne relie plus : on repart d'un point neuf.
function layRibbon(holder, s, px, pz, r, now, segLen, life, jump) {
  const head = holder[s];
  // `now - head.born > 0.5` : rien n'a été posé la frame précédente (convoi
  // désactivé, respawn, lance relâchée). Le tronçon a pu être évacué de la
  // liste entre-temps ; on en ouvre un neuf plutôt que d'allonger un fantôme.
  const live = head && now - head.born <= 0.5;
  const near = live && (px - head.x2) ** 2 + (pz - head.z2) ** 2 <= jump * jump;
  if (near && (px - head.x) ** 2 + (pz - head.z) ** 2 <= segLen * segLen) {
    head.x2 = px; head.z2 = pz;
    // Tant qu'un tronçon est la tête, il est NEUF : son âge ne court qu'à partir
    // du moment où on le quitte. C'est ce qui remplace le « contact vif » :
    // sous la roue comme sous le jet, la force vaut toujours 1.
    head.born = now;
  } else {
    // Le nouveau tronçon part du bout du précédent - le ruban reste continu -
    // SAUF si le point a sauté : il part alors de lui-même.
    const ax = near ? head.x2 : px, az = near ? head.z2 : pz;
    const seg = { x: ax, z: az, x2: px, z2: pz, r, born: now, life };
    holder[s] = seg;
    grassTracks.unshift(seg);
  }
}

function layTracks(v, now, r) {
  const sx = Math.cos(v.heading), sz = -Math.sin(v.heading);   // latéral
  if (!v._trkHead) v._trkHead = [null, null];
  for (let s = 0; s < 2; s++) {
    const h = s ? -TRACK_HALF : TRACK_HALF;
    layRibbon(v._trkHead, s, v.pos.x + sx * h, v.pos.z + sz * h,
              r, now, TRACK_SEG, TRACK_LIFE, 2.5);
  }
}

function updateGrassPushers() {
  const now = worldTime;
  if (convoy.active) for (const t of convoy.trucks) layTracks(t, now, 1.3);
  layTracks(car, now, 1.5);
  // LANCE : l'eau martèle le sol bien plus fort qu'un pneu, et l'herbe MOUILLÉE
  // reste plaquée bien plus longtemps qu'une herbe simplement roulée - d'où une
  // durée de vie propre. Tronçons courts et garde de saut serrée : une lance se
  // balaie vite et par à-coups.
  if (water.jetHits) {
    layRibbon(jetHead, 0, water.jetX, water.jetZ, JET_R, now, 5, JET_LIFE, 1.2);
  }
  // LARGAGE : une nappe de plusieurs tonnes, lâchée à 60 m/s. Elle couche tout
  // sur son passage et le terrain reste détrempé. Tronçons LONGS (l'avion file,
  // et un ruban fin mangerait la moitié des emplacements) et garde de saut large
  // à proportion.
  if (water.dropHits) {
    layRibbon(dropHead, 0, water.dropX, water.dropZ, DROP_R, now, 16, DROP_LIFE, 14);
  }

  pushBuf.length = 0;
  // Le pompier à pied passe devant : c'est lui qu'on regarde de près. Empreinte
  // ponctuelle - pas de x2/z2.
  if (foot.out) pushBuf.push({ x: foot.pos.x, z: foot.pos.z, r: 0.75, force: 0.8 });

  // L'ÂGE, et rien d'autre. Courbe en S sur la durée de vie du tronçon : l'herbe
  // est à plat dessous, puis se redresse continuûment, y compris à l'arrêt.
  // La liste est COMPACTÉE dans la même passe. Purger par la queue ne suffisait
  // pas : un tronçon de tête garde born = now tant qu'un véhicule est dessus,
  // donc un camion à l'arrêt bloquait la purge et tout ce qui était déposé
  // ensuite s'accumulait sans fin.
  const cand = [];
  let w = 0;
  for (let i = 0; i < grassTracks.length; i++) {
    const t = grassTracks[i];
    const force = 1 - ss01(0, t.life, now - t.born);
    if (force <= 0.02) continue;
    grassTracks[w++] = t;
    cand.push({ t, force });
  }
  grassTracks.length = w;

  // Si les emplacements manquent (convoi entier en train de rouler, largage en
  // cours), ce sont les tronçons les plus FAIBLES qui sautent - ceux dont la
  // disparition ne se voit pas.
  const room = TRACK_SLOTS - pushBuf.length;
  if (cand.length > room) {
    cand.sort((a, b) => b.force - a.force);
    cand.length = room;
  }
  // Remise en ordre SPATIAL : les cercles englobants du shader sont calculés par
  // groupes d'emplacements consécutifs, ils ne sont serrés que si les
  // emplacements voisins portent des empreintes voisines.
  const cx = car.pos.x, cz = car.pos.z;
  const d2 = (c) => ((c.t.x + c.t.x2) * 0.5 - cx) ** 2 + ((c.t.z + c.t.z2) * 0.5 - cz) ** 2;
  cand.sort((a, b) => d2(a) - d2(b));
  for (const c of cand) {
    pushBuf.push({ x: c.t.x, z: c.t.z, x2: c.t.x2, z2: c.t.z2, r: c.t.r, force: c.force });
  }
  setGrassPushers(pushBuf);
}
// Mêmes poufs pour les renforts : arrivée, départ et changement de modèle
convoy.onPoof = (x, z) => dust.burst(x, z, 2.4, 28);

window.addEventListener('keydown', (e) => {
  keys.add(e.code);
  if (!e.repeat) hud.flashUnitKey(e.code); // clignotement de la ligne talkie
  const sel = heldEscort();
  // Échap : menu pause (partout)
  if (e.code === 'Escape' && !e.repeat) {
    settingsUI.toggle();
    return;
  }
  // F3 : compteur de performances (et on bloque la recherche du navigateur)
  if (e.code === 'F3') {
    e.preventDefault();
    if (!e.repeat) perf.toggle();
    return;
  }
  // Tab (maintenir) : roue de sélection du véhicule - jamais pendant la pause.
  // A / E / W maintenu en même temps : la roue vise l'ESCORTE au lieu du joueur.
  if (e.code === 'Tab') {
    e.preventDefault(); // le navigateur ne vole pas le focus
    // Descendu du camion : on ne transforme pas un véhicule dans lequel on
    // n'est pas. La roue reste accessible pour les RENFORTS (A/E maintenu).
    if (!e.repeat && !paused && !(foot.out && sel === null)) {
      wheelTarget = sel !== null && convoy.active ? sel : null;
      const cur = wheelTarget === null ? car.model
        : convoy.models[wheelTarget === 'all' ? 0 : wheelTarget];
      vehicleWheel.show(cur);
    }
    return;
  }
  // Vue aérienne : choix d'outil (1-4), désélection, ordres sur la sélection
  if (commandMode) {
    if (e.code === 'Digit1') cmdTool = 1;
    if (e.code === 'Digit2') cmdTool = 2;
    if (e.code === 'Digit3') cmdTool = 3;
    if (e.code === 'Digit4') cmdTool = 4;
    if (e.code === 'KeyF' && !e.repeat) toggleSmoke(); // masquer/afficher la fumée
    if (!e.repeat && rtsSelection.length
        && (e.code === 'KeyT' || e.code === 'KeyX' || e.code === 'KeyR')) {
      rtsCommand(e.code);
      return;
    }
  }
  if (e.code === 'KeyR') {
    if (sel !== null) {
      for (const i of escortIndices(sel)) convoy.orderReturn(i); // rappel au convoi
    } else if (!commandMode) {
      // À pied : R ramène AU CAMION (on a pu lâcher la lance et s'éloigner),
      // au lieu de remettre le camion sur le chemin.
      if (foot.out) { foot.recall(car); fpsYaw = car.heading; fpsPitch = 0; }
      else {
        car.reset();
        if (convoy.active) convoy.reform(car); // les renforts se remettent en file
      }
    }
  }
  if (e.code === 'KeyT' && !e.repeat && sel !== null) for (const i of escortIndices(sel)) convoy.toggleLance(i);
  if (e.code === 'KeyX' && !e.repeat && sel !== null) for (const i of escortIndices(sel)) convoy.toggleAuto(i);
  if (e.code === 'KeyB' && !e.repeat) {
    if (!mp.canBrigade) {
      // En salon, le renfort global est la prérogative du chef (host)
      audio.radio();
      hud.radioMessage('Négatif, le renfort secteur est engagé par le chef de salon');
    } else {
      brigade.toggle(fire, car.pos); // renfort global
      audio.radio();
      hud.radioMessage(brigade.active
        ? 'Toutes unités secteur, convergence sur foyer'
        : 'Renforts secteur désengagés');
    }
  }
  // ============================ TOUCHE F =====================================
  // Touche d'INTERACTION universelle, contextuelle selon où l'on se trouve.
  // Au volant : descendre. À pied : remonter, prendre ou reposer la lance,
  // débarquer l'équipe. (En vue tactique, F reste le masquage de la fumée -
  // les deux modes ne coexistent jamais.)
  if (e.code === 'KeyF' && !e.repeat && !commandMode) {
    if (!foot.out) {
      if (car.speed > 1.5) {
        audio.radio();
        hud.radioMessage('Arrêtez le véhicule avant de descendre');
      } else {
        foot.exit(car);
        // À pied, fpsYaw est un cap MONDE : on descend dans l'axe du véhicule.
        fpsMode = true; fpsYaw = car.heading; fpsPitch = 0;
        aiming = false; firing = false; dragging = false;
        lockPointer();
        audio.radio();
        hud.radioMessage('Au sol');
      }
    } else {
      // Même décision que le repère affiché : foot.action() est la source unique
      switch (foot.action(car)) {
        case 'board':
          foot.board();
          fpsMode = false;
          unlockPointer();
          audio.radio();
          hud.radioMessage('À bord');
          break;
        case 'take':
          foot.takeLance(car);
          audio.radio();
          hud.radioMessage('Lance en main, tuyau déroulé - clic gauche pour arroser');
          break;
        case 'squad':
          if (car.model === 'vtp') {
            const st = troops.toggle(car);
            escortTroopsToggle(st === 'out');
            audio.radio();
            hud.radioMessage(st === 'out' ? 'Équipe au sol, engagez !' : 'Repli, tout le monde à bord');
          } else {
            const st = rescue.toggle(car);
            escortRescueToggle(st === 'out');
            audio.radio();
            hud.radioMessage(st === 'out' ? 'Équipe de secours, en action !' : 'On remballe');
          }
          break;
        case 'drop':
          foot.dropLance();
          audio.radio();
          hud.radioMessage('Lance reposée');
          break;
        default:
          break;
      }
    }
  }
  // P : vue embarquée (première personne au poste de conduite)
  if (e.code === 'KeyP' && !e.repeat && !commandMode && !foot.out) {
    fpsMode = !fpsMode;
    if (fpsMode) { dragging = false; idleTime = 0; fpsYaw = 0; fpsPitch = 0; }
  }
  if (e.code === 'KeyH' && !e.repeat) hud.toggleControls(); // masquer/afficher les commandes
  if (e.code === 'KeyG' && !e.repeat) {
    car.toggleBeacons();
    convoy.setBeacons(car.beaconsOn); // gyros synchronisés sur le leader
    if (!car.beaconsOn) car.sirenOn = false; // pas de deux-tons sans gyros
  }
  // Sirène deux-tons de l'unité : activable seulement gyros allumés
  if (e.code === 'KeyN' && !e.repeat && car.beaconsOn) {
    car.sirenOn = !car.sirenOn;
  }
  if (e.code === 'KeyL' && !e.repeat) {
    car.lightsOn = !car.lightsOn; // phares avant + feux de position arrière
    convoy.setLights(car.lightsOn);
  }
  if (e.code === 'KeyC' && !e.repeat) {
    convoy.toggle(car); // appeler/renvoyer les renforts
    audio.radio();
    hud.radioMessage(convoy.active ? 'Renfort demandé, on arrive' : 'Bien reçu, retour à la base');
  }
  if (e.code === 'KeyV' && !e.repeat) {
    // Vue de commandement Canadair : dézoom aérien, on trace la ligne au clic
    if (commandMode) exitCommandMode();
    else {
      commandMode = true;
      aiming = false;
      firing = false;
      dragging = false;
      cmdPanX = 0;
      cmdPanZ = 0;
      cmdAlt = CMD_ALT_MIN; // zoom à 100 % par défaut (vue au plus près)
      cmdTool = 1;
      unlockPointer(); // la carte se pilote au curseur, pas au regard
      // Ombres éteintes en vue tactique : la carte d'ombre ne couvre que ±90 m
      // autour du camion, dézoomé on voyait le carré net où elles s'arrêtent.
      // On passe par shadow.intensity et NON par castShadow : basculer
      // castShadow change un #define de shader (NUM_DIR_LIGHT_SHADOWS) et fait
      // RECOMPILER TOUS LES MATÉRIAUX - c'était le gel au passage en tactique.
      // autoUpdate coupe en plus le rendu de la carte d'ombre, sans toucher
      // aux defines.
      sun.shadow.intensity = 0;
      sun.shadow.autoUpdate = false;
      edgeAge = 1e9; // profil + fondu recalculés dès la première image
      // Bloom bridé en vue tactique : de haut, les flammes additives d'un grand
      // feu se superposent et blanchissent tout - on calme la floraison.
      bloom.strength = 0.18;
    }
  }
  if (['ArrowUp', 'ArrowDown', 'Space'].includes(e.code)) e.preventDefault();
});
window.addEventListener('keyup', (e) => {
  keys.delete(e.code);
  if (e.code === 'Tab') vehicleWheel.release(); // valide le secteur survolé
});
// Alt-Tab / perte de focus pendant la roue : on referme sans changer
window.addEventListener('blur', () => vehicleWheel.cancel());

function readInput() {
  // Descendu du camion : le volant ne répond plus (ZQSD fait marcher le
  // bonhomme). Sans ça le CCF partait tout seul pendant qu'on arrose.
  if (foot.out) return { throttle: 0, steer: 0, handbrake: true };
  let throttle = 0;
  let steer = 0;
  if (keys.has('KeyW') || keys.has('ArrowUp')) throttle += 1;
  if (keys.has('KeyS') || keys.has('ArrowDown')) throttle -= 1;
  if (keys.has('KeyA') || keys.has('ArrowLeft')) steer += 1;
  if (keys.has('KeyD') || keys.has('ArrowRight')) steer -= 1;
  return { throttle, steer, handbrake: keys.has('Space') };
}

// --- Caméra orbitale : clic gauche = tourner autour, molette = zoom (borné) ---
const camPos = new THREE.Vector3();
const camLook = new THREE.Vector3();
const tmp = new THREE.Vector3();

const CAM_MIN_DIST = 5;
const CAM_MAX_DIST = 26;
let camDist = 10;
let camYaw = car.heading;   // direction regardée, en coordonnées monde
let camPitch = 0.42;        // élévation au-dessus de l'horizon (rad)
// CAMÉRA HAUTE (réglage « iso », par défaut) : celle du folio de Bruno Simon.
// Longue focale (25°), plongée fixe de ~34°, et surtout AUCUN recentrage
// derrière le véhicule - le monde garde son orientation, c'est le camion qui
// tourne dans le cadre. Le clic glissé la fait toujours pivoter, la molette
// règle la distance. Le brouillard s'y cale (isoFog) : le haut du cadre se
// fond dans le fond en dégradé, comme chez lui.
const ISO_FOV = 25, CHASE_FOV = 52;
const ISO_PITCH = 0.6;
const ISO_MIN_DIST = 26, ISO_MAX_DIST = 110;
let isoDist = 48;
const isoCam = () => settings.camStyle === 'iso';
// Brume relative à la distance caméra : commence vers le point visé, opaque
// un peu au-delà du haut du cadre (mêmes proportions que le folio)
function isoFog() { return [isoDist * 1.35, isoDist * 2.6]; }
let dragging = false;
let idleTime = 0;           // temps écoulé depuis la dernière action souris

const canvas = renderer.domElement;

// --- Lance à eau : clic droit maintenu = viser (le canon suit le curseur),
// clic gauche pendant la visée = arroser. Clic gauche seul reste la caméra. ---
const mouseNdc = new THREE.Vector2();
const raycaster = new THREE.Raycaster();
let aiming = false;
let firing = false;
let aimValid = false;
const aimPoint = new THREE.Vector3();
const tipPos = new THREE.Vector3();
const tipDir = new THREE.Vector3();
const basePos = new THREE.Vector3();

// Réticule posé sur le terrain au point visé
function makeRing(color, rIn, rOut) {
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(rIn, rOut, 24),
    new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0.85,
      side: THREE.DoubleSide, depthWrite: false,
    })
  );
  ring.rotation.x = -Math.PI / 2;
  ring.visible = false;
  scene.add(ring);
  return ring;
}
const aimRing = makeRing('#cfeaff', 0.55, 0.8);
// Balise de visée : un halo qui flotte AU-DESSUS du point visé et se dessine
// par-dessus tout (depthTest désactivé) → on repère toujours sa cible, même
// cachée sous un buisson, la mousse ou les flammes. Halo billboardé + tige.
const aimBeacon = (() => {
  const grp = new THREE.Group();
  const mat = new THREE.MeshBasicMaterial({
    color: '#bfe6ff', transparent: true, opacity: 0.92,
    side: THREE.DoubleSide, depthTest: false, depthWrite: false,
  });
  const halo = new THREE.Mesh(new THREE.RingGeometry(0.5, 0.82, 28), mat);
  const chevron = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.7, 4), mat);
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 1, 6), mat);
  for (const m of [halo, chevron, stem]) m.renderOrder = 999;
  grp.add(halo, chevron, stem);
  grp.visible = false;
  toVolumeLayer(grp); // lisible à travers flammes et fumée (volpass.js)
  scene.add(grp);
  return { grp, mat, halo, chevron, stem };
})();
const _beaconQuat = new THREE.Quaternion();
// Marqueurs d'ordres des renforts : sélection (blanc), destination (bleu),
// cible d'arrosage (orange) - un jeu de rings par renfort
const selRing = makeRing('#ffffff', 1.9, 2.3);
const gotoRings = [makeRing('#7ec8ff', 0.7, 1.05), makeRing('#7ec8ff', 0.7, 1.05)];
const waterRings = [makeRing('#ffb35c', 0.7, 1.05), makeRing('#ffb35c', 0.7, 1.05)];
const cursorRing = makeRing('#ffffff', 0.35, 0.55);   // suit le curseur pendant A/E
const confirmRing = makeRing('#ffffff', 0.5, 0.72);   // pulse de confirmation d'ordre
const orderPt = new THREE.Vector3();
const cursorPt = new THREE.Vector3();
let escortAim = null;    // renfort(s) dont on pilote la lance au clic droit maintenu (index ou 'all')
let confirmT = 1e9;      // âge de l'animation de confirmation

function confirmAt(p, color) {
  confirmRing.material.color.set(color);
  confirmRing.position.set(p.x, heightAt(p.x, p.z) + 0.2, p.z);
  confirmT = 0;
  audio.uiConfirm();
}

// --- Mode commandement Canadair (touche V) : vue aérienne, clic droit glissé
// pour tracer la ligne de largage, clic gauche pour déplacer la vue, molette
// pour zoomer ; l'avion arrive du brouillard ---
let commandMode = false;
let drawingDrop = false;
let dropOrdered = false;
let panning = false;         // clic droit glissé : déplacer la vue aérienne
let panMoved = 0;            // distingue tap (ordre) et drag (pan) au clic droit
let cmdPanX = 0, cmdPanZ = 0; // décalage de la caméra de commandement
let cmdAlt = 215;            // altitude de la vue aérienne (zoom molette)
const CMD_ALT_MIN = 95, CMD_ALT_MAX = 360;
let cmdTool = 1;             // outil actif : 1 sélection · 2 Canadair · 3 hélico · 4 feu
const rtsSelection = [];     // camions sélectionnés (outil 1)
let painting = false;        // zone hélico en cours de peinture
let vtpRightDown = false;    // clic droit maintenu au volant du VTP (vue normale)
// Bouton droit maintenu, TOUS véhicules : en vue embarquée c'est lui qui
// promène le regard (convention des jeux de tir : viser et regarder d'une
// seule main). `aiming` ne suffisait pas - il ne vaut que pour les véhicules
// porteurs d'une lance ou d'une torche.
let rightDown = false;
let leftDown = false;  // à pied, c'est LUI qui ouvre la lance
let vtpDragged = false;      // ce clic droit est un GLISSÉ (tracé), pas un tap
let hideSmoke = false;       // vue tactique : fumée masquée (lecture du sol)
let dropWidth = 6.5;
let mouseCX = 0, mouseCY = 0; // position écran du curseur (badge cooldown)
const dropA = new THREE.Vector3();
const dropB = new THREE.Vector3();
const trenchA = new THREE.Vector3();
const trenchB = new THREE.Vector3();
const commandFocus = new THREE.Vector3();
const strikeA = new THREE.Vector3(), strikeB = new THREE.Vector3();

function strikeReady() {
  return canadair.ready && canadair2.ready;
}

// --- Canadair IA (sécurité civile) : n'intervient que si l'incendie est
// vraiment gros, et pas trop souvent - le gros du travail reste au joueur ---
const AI_STRIKE_MIN_CELLS = 90;
let aiStrikeCooldown = 60; // délai avant la toute première intervention
const aiDropA = new THREE.Vector3();
const aiDropB = new THREE.Vector3();

function updateAICanadair(dt) {
  canadairAI.update(dt, water);
  lakeScooper.update(dt, water, car.pos.x, car.pos.z);
  aiStrikeCooldown = Math.max(0, aiStrikeCooldown - dt);
  if (aiStrikeCooldown === 0 && aiCanadairEnabled && canadairAI.ready
      && fire.info.burning > AI_STRIKE_MIN_CELLS
      && fire.dropLine(aiDropA, aiDropB)) {
    canadairAI.requestDrop(aiDropA, aiDropB);
    aiStrikeCooldown = 150 + Math.random() * 90; // au mieux toutes les 2,5 à 4 min
  }
}

// Lance la frappe : simple = un avion sur la ligne ; double = deux avions sur
// deux lignes parallèles, le second décalé de ~85 m derrière (il passe
// quelques secondes après le premier, comme en vrai)
function orderStrike(a, b, dbl) {
  if (!strikeReady()) return false;
  if (!dbl) return canadair.requestDrop(a, b);
  const dx = b.x - a.x, dz = b.z - a.z;
  const len = Math.hypot(dx, dz) || 1;
  const px = (-dz / len) * 3.6, pz = (dx / len) * 3.6;
  strikeA.set(a.x - px, a.y, a.z - pz);
  strikeB.set(b.x - px, b.y, b.z - pz);
  if (!canadair.requestDrop(strikeA, strikeB)) return false;
  strikeA.set(a.x + px, a.y, a.z + pz);
  strikeB.set(b.x + px, b.y, b.z + pz);
  canadair2.requestDrop(strikeA, strikeB, 85);
  return true;
}

// --- Sélection RTS (outil 1) : n'importe quel camion IA, Maj = plusieurs ---
const rtsRings = []; // anneaux sous les camions sélectionnés (pool extensible)
const rtsOrderPt = new THREE.Vector3();

function rtsRing(i) {
  while (rtsRings.length <= i) rtsRings.push(makeRing('#9fe0ff', 1.7, 2.05));
  return rtsRings[i];
}

function hideRtsRings() {
  for (const r of rtsRings) r.visible = false;
}

function clearSelection() {
  rtsSelection.length = 0;
  hideRtsRings();
}

// Camion IA le plus proche du point cliqué. Tolérance PROPORTIONNELLE au zoom
// aérien : serrés derrière le joueur, les camions du convoi (C) étaient
// impossibles à viser une fois dézoomé - la tolérance suit désormais l'altitude
// de la vue. Le convoi (unité du joueur) ET la brigade (renfort B) sont
// sélectionnables.
function pickTruckAt(p) {
  let best = null;
  let bd = 7 * (cmdAlt / CMD_ALT_MIN); // ~7 m plein zoom → ~26 m dézoomé
  const check = (t) => {
    const d = Math.hypot(t.pos.x - p.x, t.pos.z - p.z);
    if (d < bd) { bd = d; best = t; }
  };
  convoy.forEach(check);
  brigade.forEach(check);
  return best;
}

// Dispatch d'un ordre vers le bon système (escorte du convoi ou brigade)
function rtsOrderGoto(p) {
  rtsSelection.forEach((t, i) => {
    // Éventail : à plusieurs, chacun vise un point décalé (pas d'empilement)
    const a = (i / rtsSelection.length) * Math.PI * 2;
    const off = rtsSelection.length > 1 ? 7 : 0;
    rtsOrderPt.set(p.x + Math.sin(a) * off, p.y, p.z + Math.cos(a) * off);
    const ci = convoy.trucks.indexOf(t);
    if (ci >= 0) convoy.orderGoto(ci, rtsOrderPt);
    else brigade.orderGoto(t, rtsOrderPt);
  });
  confirmAt(p, '#7ec8ff');
}

function rtsOrderWater(p) {
  for (const t of rtsSelection) {
    const ci = convoy.trucks.indexOf(t);
    if (ci >= 0) convoy.orderWater(ci, p);
    else brigade.orderWater(t, p);
  }
  confirmAt(p, '#ffb35c');
}

// Ordre contextuel au clic droit : sur le feu = arroser, ailleurs = y aller
function rtsOrderSmart(p) {
  for (const c of fire.active) {
    if ((c.x - p.x) ** 2 + (c.z - p.z) ** 2 < 12 * 12) {
      rtsOrderWater(p);
      return;
    }
  }
  rtsOrderGoto(p);
}

// Annule l'action gauche en cours (tracé Canadair / peinture hélico)
function cancelCmdAction() {
  if (drawingDrop) { drawingDrop = false; dropMarker.hide(); }
  if (painting) { painting = false; paint.clear(); }
}

// T / X / R sur la sélection (mêmes touches que le mode A/E)
function rtsCommand(code) {
  for (const t of rtsSelection) {
    const ci = convoy.trucks.indexOf(t);
    if (code === 'KeyT') { if (ci >= 0) convoy.toggleLance(ci); else brigade.toggleLance(t); }
    else if (code === 'KeyX') { if (ci >= 0) convoy.toggleAuto(ci); else brigade.resume(t); }
    else if (code === 'KeyR') { if (ci >= 0) convoy.orderReturn(ci); else brigade.resume(t); }
  }
}

// Cherche le point du terrain sous le curseur : marche le long du rayon
// caméra jusqu'à passer sous le sol, puis raffine par bissection.
function raymarchCursor(out, maxT = 160) {
  raycaster.setFromCamera(mouseNdc, camera);
  return raymarchRay(raycaster.ray.origin, raycaster.ray.direction, out, maxT);
}

// Même marche, mais le long d'un rayon donné : en vue embarquée du CCF, on
// vise dans l'AXE DU REGARD (centre de l'écran) et non au curseur.
const _viewDir = new THREE.Vector3();
function raymarchView(out, maxT = 160) {
  camera.getWorldDirection(_viewDir);
  return raymarchRay(camera.position, _viewDir, out, maxT);
}

function raymarchRay(o, dir, out, maxT) {
  let prevT = 0;
  for (let t = 2; t <= maxT; t += 2) {
    if (o.y + dir.y * t < heightAt(o.x + dir.x * t, o.z + dir.z * t)) {
      let a = prevT, b = t;
      for (let k = 0; k < 6; k++) {
        const mid = (a + b) / 2;
        if (o.y + dir.y * mid < heightAt(o.x + dir.x * mid, o.z + dir.z * mid)) b = mid;
        else a = mid;
      }
      out.copy(dir).multiplyScalar((a + b) / 2).add(o);
      return true;
    }
    prevT = t;
  }
  return false;
}

function exitCommandMode() {
  commandMode = false;
  drawingDrop = false;
  dropOrdered = false;
  panning = false;
  painting = false;
  cmdPanX = 0;
  cmdPanZ = 0;
  paint.clear();
  clearSelection();
  dropMarker.hide();
  sun.shadow.intensity = 1; // rendues au retour en vue normale
  sun.shadow.autoUpdate = true;
  sun.shadow.needsUpdate = true;
  if (foot.out) lockPointer(); // à pied, on récupère le regard libre
  setEdgeFade(0, 0, null, null, 0); // le fondu de lisière n'a de sens qu'en vue tactique
  bloom.strength = (AMBIANCES[settings.ambiance] || AMBIANCES.jour).bloom; // restaure
}

// --- Curseurs personnalisés « cosy » : SVG inline (formes rondes, crème sur
// liseré brun chaud, ombre douce), assortis au look du jeu ---
function svgCursor(svg, x, y) {
  const s = `<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32' viewBox='0 0 32 32'>${svg}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(s)}") ${x} ${y}, auto`;
}
// Flèche arrondie légèrement penchée
const ARROW_PATH = 'M8 5 L8 24 L13 19.6 L16.2 26.5 L20.4 24.5 L17.2 17.8 L24 17 Z';
const CUR_ARROW = svgCursor(
  `<g stroke-linejoin='round' stroke-linecap='round'>` +
  `<path d='${ARROW_PATH}' fill='rgba(76,36,196,0.4)' stroke='rgba(76,36,196,0.4)' stroke-width='2.2' transform='translate(1.6,2)'/>` +
  `<path d='${ARROW_PATH}' fill='#fff6e3' stroke='#2a1f3d' stroke-width='2.2'/></g>`,
  8, 5
);
// Réticule doux de la vue aérienne : anneau + point
const CUR_AIM = svgCursor(
  `<circle cx='16' cy='16' r='9' fill='none' stroke='rgba(76,36,196,0.4)' stroke-width='5' transform='translate(1,1.4)'/>` +
  `<circle cx='16' cy='16' r='9' fill='none' stroke='#2a1f3d' stroke-width='4.6'/>` +
  `<circle cx='16' cy='16' r='9' fill='none' stroke='#fff6e3' stroke-width='2'/>` +
  `<circle cx='16' cy='16' r='2.4' fill='#fff6e3' stroke='#2a1f3d' stroke-width='1.6'/>`,
  16, 16
);
// Pan : petite patte (coussinet + trois doigts)
const paw = (cx, cy, r) =>
  `<circle cx='${cx}' cy='${cy}' r='${r}' fill='#fff6e3' stroke='#2a1f3d' stroke-width='2'/>`;
const CUR_GRAB = svgCursor(
  `<g transform='translate(1,1.4)' opacity='0.3'>${paw(16, 18.5, 7).replace(/#fff6e3|#2a1f3d/g, 'rgb(76,36,196)')}</g>` +
  paw(10.2, 10.6, 2.7) + paw(16, 9, 2.7) + paw(21.8, 10.6, 2.7) + paw(16, 18.5, 7),
  16, 16
);

// Curseur système géré au même endroit chaque frame : MASQUÉ pendant la visée
// de la lance et les ordres A/E/W (le réticule en jeu suffit), patte qui
// agrippe pendant le pan aérien, réticule en vue aérienne, flèche sinon.
function updateCursor() {
  let want = CUR_ARROW;
  if (commandMode) want = panning ? CUR_GRAB : CUR_AIM;
  else if (aiming || heldEscort() !== null) want = 'none';
  if (canvas.style.cursor !== want) canvas.style.cursor = want;
}
// La flèche cosy vaut aussi hors du canvas (HUD, menus)
document.body.style.cursor = CUR_ARROW;

canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('mousedown', (e) => {
  if (commandMode) {
    // Ctrl+clic ou clic MOLETTE : annule l'action en cours, sinon désélectionne
    // (Échap ouvre désormais le menu pause, il ne sert plus à annuler)
    if (e.ctrlKey || e.button === 1) {
      e.preventDefault();
      if (drawingDrop || painting) cancelCmdAction();
      else clearSelection();
      return;
    }
    // Clic GAUCHE maintenu : déplacer la vue
    if (e.button === 0) {
      panning = true;
      panMoved = 0;
      return;
    }
    if (e.button !== 2) return;
    // Clic DROIT : action de l'outil actif
    if (cmdTool === 1) {
      if (!raymarchCursor(orderPt, 600)) return;
      const hit = pickTruckAt(orderPt);
      if (hit) {
        audio.uiSelect();
        if (e.shiftKey) {
          const i = rtsSelection.indexOf(hit);
          if (i >= 0) rtsSelection.splice(i, 1);
          else rtsSelection.push(hit);
        } else {
          rtsSelection.length = 0;
          rtsSelection.push(hit);
        }
      } else if (rtsSelection.length) {
        // Ordre contextuel : sur le feu = arroser, ailleurs = y aller
        rtsOrderSmart(orderPt);
      }
    } else if (cmdTool === 2) {
      // Tracé du largage Canadair - toujours un passage DOUBLE
      if (strikeReady() && raymarchCursor(dropA, 600)) {
        drawingDrop = true;
        dropWidth = 12.5;
        dropB.copy(dropA);
      }
    } else if (cmdTool === 3) {
      // Peinture de la zone hélico
      if (heli.ready && raymarchCursor(orderPt, 600)) {
        painting = true;
        paint.clear();
        paint.add(orderPt.x, orderPt.z);
      }
    } else if (cmdTool === 4) {
      // Foudre : éclair + départ de feu
      if (raymarchCursor(orderPt, 600)) {
        lightning.strike(orderPt.x, orderPt.z);
        audio.thunder(orderPt);
        fire.ignite(orderPt.x, orderPt.z);
      }
    }
    return;
  }
  // Ordres aux renforts (A/E maintenu, ou W = toute l'unité) :
  // clic gauche = y aller, clic droit = arroser ce point en continu
  const sel = heldEscort();
  if (sel !== null) {
    const idx = escortIndices(sel);
    if (e.button === 0 && raymarchCursor(orderPt)) {
      idx.forEach((i, k) => {
        // En groupe : chacun vise un point en éventail (pas d'empilement)
        const a = (k / idx.length) * Math.PI * 2;
        const off = idx.length > 1 ? 7 : 0;
        rtsOrderPt.set(orderPt.x + Math.sin(a) * off, orderPt.y, orderPt.z + Math.cos(a) * off);
        convoy.orderGoto(i, rtsOrderPt);
      });
      confirmAt(orderPt, '#7ec8ff');
    }
    if (e.button === 2 && raymarchCursor(orderPt)) {
      for (const i of idx) convoy.orderWater(i, orderPt);
      confirmAt(orderPt, '#ffb35c');
      escortAim = sel; // clic droit MAINTENU : la lance suit le curseur
    }
    return;
  }
  // À pied, le clic droit ne sert QU'À REGARDER : on n'est plus au volant, il
  // n'a aucune raison de commander les portes du VTP, l'équipe de secours de
  // l'ambulance ou la torche du pick-up. Ces actions passent par F, à la porte.
  if (e.button === 2 && !foot.out) {
    // VTP : clic droit BREF = débarque/rappelle l'équipe ; clic droit GLISSÉ
    // (équipe déjà au sol) = trace la ligne de coupe-feu à creuser. On arme
    // ici, la distinction tap/glissé se fait au relâchement (voir mouseup).
    if (car.model === 'vtp') {
      vtpRightDown = true;
      vtpDragged = false;
      if (troops.deployed && raymarchCursor(trenchA)) trenchB.copy(trenchA);
    } else if (car.model === 'ambu') {
      // Ambulance : le clic droit déploie/rappelle l'équipe de secours (les
      // battants arrière suivent l'état de l'équipe, voir la boucle principale)
      const st = rescue.toggle(car);
      // Les escortes en ambulance débarquent aussi leur équipe de secours
      escortRescueToggle(st === 'out');
      audio.radio();
      hud.radioMessage(st === 'out' ? 'Équipe de secours, en action !' : 'On remballe, tout le monde à bord');
    } else if (car.cannon || car.model === 'pickup') {
      // Visée de lance (ou torche du pick-up) : sans lance ni torche, le clic
      // droit ne fait rien
      aiming = true;
      idleTime = 0;
    }
  } else if (e.button === 0 && !foot.out) {
    // MAJ + clic gauche : ordre de déplacement à l'équipe au sol. Le modificateur
    // est indispensable — le clic gauche nu fait tourner la caméra, et toutes
    // les touches de la main gauche sont déjà prises par la conduite et la radio.
    if (e.shiftKey && troops.deployed && car.model === 'vtp' && raymarchCursor(orderPt)) {
      if (unitOrder((s, ctx) => s.moveTo(orderPt.x, orderPt.z, ctx))) {
        audio.radio();
        hud.radioMessage('On se déplace là-bas');
      }
    } else if (aiming) firing = true;
    else { dragging = true; idleTime = 0; }
  }
});
window.addEventListener('mousedown', (e) => {
  if (e.button === 2) rightDown = true;
  if (e.button === 0) leftDown = true;
  // Le navigateur RELÂCHE le verrou du pointeur dès que la page perd le focus,
  // et il ne peut être repris que sur un geste utilisateur : on le réarme donc
  // au premier clic. Sans ça, on revenait sur l'onglet avec un regard mort.
  if (foot.out && !commandMode) lockPointer();
});
window.addEventListener('mouseup', (e) => { if (e.button === 2) rightDown = false; if (e.button === 0) leftDown = false; });
window.addEventListener('blur', () => { rightDown = false; leftDown = false; });
window.addEventListener('mouseup', (e) => {
  if (commandMode) {
    // Fin de pan (clic gauche relâché)
    if (e.button === 0) {
      panning = false;
      return;
    }
    if (e.button === 2) {
      // Fin de tracé Canadair : lance le passage double si assez long
      if (drawingDrop) {
        drawingDrop = false;
        const len = Math.hypot(dropB.x - dropA.x, dropB.z - dropA.z);
        if (len >= 18 && orderStrike(dropA, dropB, true)) dropOrdered = true;
        else dropMarker.hide(); // ligne trop courte : annulé
      }
      // Fin de peinture : l'hélico part arroser le tracé
      if (painting) {
        painting = false;
        if (!paint.points.length || !heli.requestDrop(paint.points)) paint.clear();
      }
    }
    return;
  }
  if (e.button === 2) {
    // Relâchement du clic droit VTP : glissé → on creuse la ligne, tap → équipe
    if (vtpRightDown) {
      vtpRightDown = false;
      dropMarker.hide();
      if (vtpDragged && troops.deployed) {
        const len = Math.hypot(trenchB.x - trenchA.x, trenchB.z - trenchA.z);
        if (len >= 10 && troops.setPlanLine(trenchA.x, trenchA.z, trenchB.x, trenchB.z, fire)) {
          audio.radio();
          hud.radioMessage('Reçu, on creuse la coupure sur cette ligne');
        }
      } else {
        const st = troops.toggle(car);
        escortTroopsToggle(st === 'out');
        audio.radio();
        hud.radioMessage(st === 'out' ? 'Équipe au sol, engagez !' : 'Repli, tout le monde à bord');
      }
    }
    aiming = false; firing = false; escortAim = null;
  }
  if (e.button === 0) { dragging = false; firing = false; panning = false; }
});
window.addEventListener('mousemove', (e) => {
  mouseCX = e.clientX;
  mouseCY = e.clientY;
  mouseNdc.set((e.clientX / window.innerWidth) * 2 - 1, -(e.clientY / window.innerHeight) * 2 + 1);
  if (commandMode && drawingDrop) raymarchCursor(dropB, 600);
  if (commandMode && painting && raymarchCursor(orderPt, 600)) paint.add(orderPt.x, orderPt.z);
  // Clic droit glissé au volant du VTP (vue normale) : trace la coupe-feu.
  // En vue embarquée, le clic droit sert à promener le regard : on ne trace
  // pas de tranchée en même temps (F pour repasser en vue normale).
  if (vtpRightDown && !fpsMode && troops.deployed && raymarchCursor(trenchB)) {
    const dx = trenchB.x - trenchA.x, dz = trenchB.z - trenchA.z;
    const len = Math.hypot(dx, dz);
    if (len > 3) vtpDragged = true; // au-delà de 3 m : c'est un tracé, pas un tap
    if (len > 80) { trenchB.x = trenchA.x + dx / len * 80; trenchB.z = trenchA.z + dz / len * 80; }
    if (vtpDragged) dropMarker.show(trenchA, trenchB, worldTime, 3);
  }
  if (panning) {
    // « Attrape le monde » : le terrain suit le curseur, à l'échelle du zoom
    // (écran-droite = -x monde, écran-haut = +z monde)
    const ps = 0.32 * (cmdAlt / 215);
    panMoved += Math.abs(e.movementX) + Math.abs(e.movementY);
    cmdPanX += e.movementX * ps;
    cmdPanZ += e.movementY * ps;
    clampCmdPan();
    return;
  }
  // Vue embarquée : le glissé fait TOURNER LA TÊTE au lieu d'orbiter, au clic
  // DROIT (on vise et on regarde du même geste) comme au clic gauche. Tangage
  // borné pour ne pas se retrouver à regarder ses roues ou le zénith.
  if (fpsMode && (pointerLocked() || rightDown || (dragging && !foot.out))) {
    fpsYaw -= e.movementX * 0.005;
    fpsPitch = Math.min(0.8, Math.max(-0.75, fpsPitch - e.movementY * 0.004));
    idleTime = 0;
    return;
  }
  if (!dragging) return;
  idleTime = 0;
  camYaw -= e.movementX * 0.006;
  // Pitch autorisé SOUS l'horizon : la caméra vient alors buter au sol et la
  // visée se lève vers le ciel (contre-plongée) - voir updateCamera
  if (!isoCam()) camPitch = Math.min(1.25, Math.max(-0.55, camPitch + e.movementY * 0.005)); // Y inversé
});

// Fait vivre le mode commandement : outils, marqueurs, focus caméra, HUD
function updateCommand(dt) {
  canadair.update(dt, water);
  canadair2.update(dt, water);
  heli.update(dt, water);
  lightning.update(dt);

  // La zone peinte s'efface quand l'hélico a fini son passage
  if (heli.state === 'outbound' && !painting && paint.points.length) paint.clear();

  // HUD : compte à rebours avant impact / rechargement
  if (canadair.state === 'inbound' || canadair.state === 'dropping') {
    elCanadair.textContent = canadair.strikeEta > 0.4
      ? `Canadair : impact dans ${Math.ceil(canadair.strikeEta)} s`
      : 'Canadair : largage !';
  } else if (canadair.busy || canadair2.busy) {
    elCanadair.textContent = 'Canadair : dégagement';
  } else {
    const cd = Math.max(canadair.cooldown, canadair2.cooldown);
    elCanadair.textContent = cd > 0 ? `Canadair : prêt dans ${Math.ceil(cd)} s` : '';
  }

  // Badge collé au curseur : état de l'OUTIL actif
  if (commandMode) {
    dropBadge.style.display = 'block';
    dropBadge.style.left = `${mouseCX + 18}px`;
    dropBadge.style.top = `${mouseCY + 18}px`;
    // Tons encre sur papier crème (cohérents avec la palette du HUD)
    if (cmdTool === 1) {
      dropBadge.textContent = rtsSelection.length
        ? `${rtsSelection.length} sélectionné(s) - clic D : aller / arroser (sur le feu)`
        : 'Clic D : sélectionner (Maj : plusieurs)';
      dropBadge.style.color = '#2a1f3d';
    } else if (cmdTool === 2) {
      if (canadair.busy || canadair2.busy) {
        dropBadge.textContent = 'Canadairs en mission';
        dropBadge.style.color = '#5a4b73';
      } else {
        const cd = Math.max(canadair.cooldown, canadair2.cooldown);
        dropBadge.textContent = cd > 0 ? `Rechargement ${Math.ceil(cd)} s` : 'Prêts · clic D : tracer le largage';
        dropBadge.style.color = cd > 0 ? '#c4520f' : '#3d7a2a';
      }
    } else if (cmdTool === 3) {
      if (heli.busy) {
        dropBadge.textContent = 'Hélico en mission';
        dropBadge.style.color = '#5a4b73';
      } else {
        dropBadge.textContent = heli.cooldown > 0
          ? `Rechargement ${Math.ceil(heli.cooldown)} s`
          : 'Prêt · clic D : peindre la zone';
        dropBadge.style.color = heli.cooldown > 0 ? '#c4520f' : '#3d7a2a';
      }
    } else if (cmdTool === 4) {
      dropBadge.textContent = 'Clic D : foudre';
      dropBadge.style.color = '#c4520f';
    }
  } else {
    dropBadge.style.display = 'none';
  }

  // Anneaux sous les camions sélectionnés (retirés s'ils ont été renvoyés)
  if (commandMode) {
    for (let i = rtsSelection.length - 1; i >= 0; i--) {
      if (!rtsSelection[i].mesh.visible || rtsSelection[i].parked) rtsSelection.splice(i, 1);
    }
    hideRtsRings();
    rtsSelection.forEach((t, i) => {
      const ring = rtsRing(i);
      ring.visible = true;
      ring.position.set(t.pos.x, t.pos.y + 0.3, t.pos.z);
      ring.scale.setScalar(1 + Math.sin(worldTime * 6 + i) * 0.06);
    });
  }

  if (!commandMode) return;
  // La caméra suit UNIQUEMENT le pan libre (clic droit) : tracer la ligne de
  // largage ou lancer une frappe ne la déplace jamais. On garde juste le
  // marqueur affiché pendant le tracé et le vol.
  if (drawingDrop || dropOrdered) {
    dropMarker.show(dropA, dropB, worldTime, dropWidth);
  }
  commandFocus.set(car.pos.x + cmdPanX, car.pos.y, car.pos.z + cmdPanZ);
  // Largage terminé (les deux appareils) : on efface le marqueur et on rend la
  // main, en RESTANT en vue aérienne - seul V quitte le mode.
  const doneA = !canadair.busy || (canadair.state === 'outbound' && canadair.stateTime > 2);
  const doneB = !canadair2.busy || (canadair2.state === 'outbound' && canadair2.stateTime > 1);
  if (dropOrdered && doneA && doneB) {
    dropOrdered = false;
    dropMarker.hide();
  }
}

function updateAim(dt) {
  aimValid = false;
  // Pick-up (cannon null) : pas de visée du tout - le clic droit y sert de
  // torche de contre-feu (voir updateTorch), sans réticule ni balise
  // En vue embarquée du CCF, la caméra est SOLIDAIRE de la tourelle : viser au
  // curseur se refermerait en boucle (le curseur pointe un lieu → la lance
  // tourne → la caméra tourne d'autant → le même curseur pointe plus loin).
  // On vise donc dans l'axe du regard, qui ne dépend QUE de la souris.
  const aimHere = fpsMode && car.cannon ? raymarchView : raymarchCursor;
  // En vue embarquée du CCF, la lance est asservie au regard EN PERMANENCE,
  // pas seulement clic droit tenu : c'est une LUNETTE. Si elle ne suivait que
  // pendant la visée, la caméra regardait d'un côté et le canon pointait
  // ailleurs le reste du temps - exactement la sensation de truc cassé.
  const scope = fpsMode && !commandMode && car.cannon && !foot.out;
  if ((aiming || scope) && !commandMode && car.cannon && !foot.out && aimHere(aimPoint)) aimValid = true;
  // Chaque lance vise avec sa propre élévation balistique. Un renfort avec un
  // ordre d'arrosage individuel gère sa cible ; sinon il copie le joueur.
  const aimTruck = (t, target) => {
    t.cannon.base.getWorldPosition(basePos);
    const R = Math.hypot(target.x - basePos.x, target.z - basePos.z);
    t.updateCannon(dt, target, jetElevation(R, target.y - basePos.y));
  };
  const fireTruck = (t) => {
    t.cannon.tip.getWorldPosition(tipPos);
    t.cannon.tip.getWorldDirection(tipDir);
    water.emit(tipPos, tipDir, dt);
  };
  // Réticule au sol : masqué en lunette hors visée (la lance suit le regard en
  // permanence, mais on ne va pas baliser le paysage pour autant)
  aimRing.visible = aimValid && (aiming || !scope);
  aimBeacon.grp.visible = aimRing.visible;
  if (aimValid) {
    const bgy = heightAt(aimPoint.x, aimPoint.z);
    aimRing.position.set(aimPoint.x, bgy + 0.12, aimPoint.z);
    aimRing.scale.setScalar(1 + Math.sin(worldTime * 6) * 0.07);
    // Balise flottante toujours visible : halo billboardé + chevron + tige
    aimBeacon.grp.position.set(aimPoint.x, bgy, aimPoint.z);
    const hover = 2.7 + Math.sin(worldTime * 3.5) * 0.18;
    aimBeacon.halo.position.y = hover;
    aimBeacon.halo.quaternion.copy(camera.quaternion);
    aimBeacon.halo.scale.setScalar(1 + Math.sin(worldTime * 6) * 0.12);
    aimBeacon.chevron.rotation.set(Math.PI, 0, 0);
    aimBeacon.chevron.position.y = hover - 0.78;
    aimBeacon.stem.position.y = hover * 0.5;
    aimBeacon.stem.scale.y = hover;
    // Le pick-up n'a pas de lance (cannon null) : la visée ne sert alors
    // qu'à diriger les lances des renforts (boucle convoy ci-dessous)
    if (car.cannon) {
      aimTruck(car, aimPoint);
      if (firing) fireTruck(car);
    }
  } else {
    car.updateCannon(dt, null); // retour au repos, buse vers l'avant (no-op sans lance)
  }
  // Lance à MAIN : même émetteur que celle de toit, mais l'origine est la buse
  // du bonhomme et l'axe est celui du regard.
  if (foot.out && foot.armed && leftDown && !commandMode) {
    camera.getWorldDirection(footDir);
    foot.jet(footPos, footAim, footDir);
    water.emit(footPos, footAim, dt, 260);
  }
  convoy.forEach((t) => {
    // Escorte SANS lance (pick-up, VTP, ambulance) : rien à pointer ni à
    // arroser - elle se contente de suivre (son métier est ailleurs : torche,
    // tranchée). Garde indispensable, aimTruck déréférence t.cannon.
    if (!t.cannon) {
      t._fireLatch = false;
      return;
    }
    // L'alignement n'est exigé que pour OUVRIR le feu (acquisition) ; ensuite
    // le jet reste continu pendant les balayages et les cahots (_fireLatch),
    // jusqu'à ce que le tir s'arrête.
    if (t.aiHasWater && t.aiLance) {
      aimTruck(t, t.aiWater); // ordre individuel : arrose sa cible en continu
      const manual = escortAim !== null
        && (escortAim === 'all' || convoy.trucks[escortAim] === t);
      if (manual || t.cannonAligned || t._fireLatch) {
        fireTruck(t);
        t._fireLatch = true;
      }
    } else if (aimValid) {
      aimTruck(t, aimPoint); // sinon : miroir du joueur
      if (firing && (t.cannonAligned || t._fireLatch)) {
        fireTruck(t);
        t._fireLatch = true;
      } else if (!firing) {
        t._fireLatch = false;
      }
    } else {
      t.updateCannon(dt, null);
      t._fireLatch = false;
    }
  });
  updateOrderMarkers(dt);
  water.update(dt);
}

// --- Contre-feu : torche du pick-up (CLIC DROIT MAINTENU - la visée lance
// n'existe pas sur ce véhicule). Dépose un feu CONTRÔLÉ derrière le
// véhicule tous les ~4 m parcourus (ou toutes les 0,6 s à l'arrêt) : la
// bande pré-brûlée qui reste est sans combustible, le vrai feu s'y arrête.
// Par vent soutenu, un allumage peut échapper (voir fire.igniteControlled)
// - à utiliser au bon moment, du bon côté. ---
let torchActive = false;    // chalumeau en cours (pour amorcer le fil)
const torchLast = { x: 0, z: 0 }; // dernière goutte posée
let torchTime = 0.6;
function updateTorch(dt) {
  const active = car.model === 'pickup' && !commandMode && aiming;
  car.setTorch(active); // flamme du chalumeau arrière
  const bx = car.pos.x - Math.sin(car.heading) * 3.4;
  const bz = car.pos.z - Math.cos(car.heading) * 3.4;
  if (!active) { torchActive = false; torchTime = 0.6; return; }
  if (!torchActive) {
    // Amorce : première goutte sous le véhicule
    torchActive = true;
    torchLast.x = bx;
    torchLast.z = bz;
    fire.igniteControlled(bx, bz);
    torchTime = 0;
    return;
  }
  // Dépôt CONTINU tous les 4 m entre la dernière goutte et le point courant :
  // à bas framerate (lag), on REMPLIT le segment au lieu de laisser un trou
  // que le vrai feu traverserait. L'étanchéité diagonale reste garantie par le
  // pont 4-connexe de fire.igniteControlled.
  let dx = bx - torchLast.x;
  let dz = bz - torchLast.z;
  let d = Math.hypot(dx, dz);
  let guard = 0;
  while (d >= 4 && guard++ < 64) {
    const f = 4 / d;
    torchLast.x += dx * f;
    torchLast.z += dz * f;
    fire.igniteControlled(torchLast.x, torchLast.z);
    dx = bx - torchLast.x;
    dz = bz - torchLast.z;
    d = Math.hypot(dx, dz);
  }
  // À l'arrêt : une goutte toutes les 0,6 s pour tenir le fil sur place
  torchTime += dt;
  if (torchTime >= 0.6) {
    torchTime = 0;
    if (d > 0.5) { torchLast.x = bx; torchLast.z = bz; }
    fire.igniteControlled(bx, bz);
  }
}

// Marqueurs au sol : anneau blanc sous le renfort sélectionné, bleu sur sa
// destination, orange sur sa cible d'arrosage, petit cercle sous le curseur
// pendant la sélection, et pulse de confirmation à chaque ordre
function updateOrderMarkers(dt) {
  const sel = heldEscort();
  selRing.visible = false;
  // Lance pilotée en continu : la cible suit le curseur tant que le clic
  // droit est maintenu
  if (escortAim !== null && raymarchCursor(orderPt)) {
    for (const i of escortIndices(escortAim)) convoy.orderWater(i, orderPt);
  }
  // Petit cercle sous le curseur pendant qu'on tient A/E
  cursorRing.visible = sel !== null && raymarchCursor(cursorPt);
  if (cursorRing.visible) {
    cursorRing.position.set(cursorPt.x, heightAt(cursorPt.x, cursorPt.z) + 0.15, cursorPt.z);
    cursorRing.scale.setScalar(1 + Math.sin(worldTime * 8) * 0.1);
  }
  // Confirmation : anneau qui s'étend et s'efface au point cliqué
  confirmT += dt;
  confirmRing.visible = confirmT < 0.45;
  if (confirmRing.visible) {
    confirmRing.scale.setScalar(1 + confirmT * 5);
    confirmRing.material.opacity = 0.9 * (1 - confirmT / 0.45);
  }
  for (let i = 0; i < 2; i++) {
    const t = convoy.active ? convoy.trucks[i] : null;
    gotoRings[i].visible = !!(t && t.aiMode === 'goto' && !t.aiArrived);
    waterRings[i].visible = !!(t && t.aiHasWater && t.aiLance);
    if (!t) continue;
    if (gotoRings[i].visible) {
      gotoRings[i].position.set(t.aiGoto.x, heightAt(t.aiGoto.x, t.aiGoto.z) + 0.15, t.aiGoto.z);
      gotoRings[i].scale.setScalar(1 + Math.sin(worldTime * 5) * 0.08);
    }
    if (waterRings[i].visible) {
      waterRings[i].position.set(t.aiWater.x, heightAt(t.aiWater.x, t.aiWater.z) + 0.15, t.aiWater.z);
    }
    if (sel === i) {
      selRing.visible = true;
      selRing.position.set(t.pos.x, t.pos.y + 0.25, t.pos.z);
      selRing.scale.setScalar(1 + Math.sin(worldTime * 7) * 0.05);
    }
  }
  // W maintenu : anneau blanc sous TOUTE l'unité (pool d'anneaux RTS réutilisé)
  if (!commandMode) {
    if (sel === 'all') {
      convoy.trucks.forEach((t, i) => {
        const r = rtsRing(i);
        r.visible = true;
        r.position.set(t.pos.x, t.pos.y + 0.25, t.pos.z);
        r.scale.setScalar(1 + Math.sin(worldTime * 7) * 0.05);
      });
    } else {
      hideRtsRings();
    }
  }
}
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (commandMode) {
    // Zoom de la vue aérienne : monte/descend l'altitude, entre deux bornes
    cmdAlt = Math.min(CMD_ALT_MAX, Math.max(CMD_ALT_MIN, cmdAlt + e.deltaY * 0.14));
    clampCmdPan(); // dézoomer élargit le champ : la marge de panoramique se réduit
  } else {
    if (isoCam()) isoDist = Math.min(ISO_MAX_DIST, Math.max(ISO_MIN_DIST, isoDist * Math.exp(e.deltaY * 0.0012)));
    else camDist = Math.min(CAM_MAX_DIST, Math.max(CAM_MIN_DIST, camDist + e.deltaY * 0.013));
  }
}, { passive: false });

function lerpAngle(a, b, t) {
  let d = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

function desiredCamPos(target) {
  const d = isoCam() ? isoDist : camDist;
  const p = isoCam() ? ISO_PITCH : camPitch;
  const hd = d * Math.cos(p);
  const h = d * Math.sin(p);
  return target.set(
    car.pos.x - Math.sin(camYaw) * hd,
    car.pos.y + h + 1.0,
    car.pos.z - Math.cos(camYaw) * hd
  );
}

camPos.copy(desiredCamPos(tmp));
camLook.set(car.pos.x, car.pos.y + 1.4, car.pos.z);

// --- Vue embarquée (touche F hors vue tactique) ----------------------------
// CCF : à hauteur du canon à eau, le regard SUIT la lance quand on vise.
// Autres véhicules : juste derrière la rampe / le gyro avant - on les voit
// clignoter en haut du cadre sans perdre la route de vue.
// Repère VÉHICULE : la caméra hérite donc du roulis et du tangage de la
// suspension, ce qui donne tout son relief à la conduite.
let fpsMode = false;
// Regard libre : décalages de lacet/tangage appliqués PAR-DESSUS le repère du
// véhicule (clic gauche glissé, comme l'orbite en vue normale).
let fpsYaw = 0, fpsPitch = 0;
// Le CCF culmine à y = 3,23 sur presque toute sa longueur (toit de cabine et
// coffres) et son monitor pointe à 3,62 : toute ancre sous 3,3 se retrouve
// DANS la carrosserie. D'où la vue bouchée. Le poste d'opérateur est donc en
// surplomb, en retrait du monitor - qui reste bien dans le cadre, en bas.
const CANNON_BASE_Z = -0.8; // embase du monitor du CCF : pivot de la caméra
const FPS_ANCHOR = {
  ccf:    { x: 0.34, y: 3.72, z: -1.55 }, // lunette : 0,75 m derrière la buse,
                                          // 0,5 m au-dessus (le toit de cabine
                                          // culmine à 3,30 et bloque plus bas)
  pickup: { x: 0,    y: 2.62, z: -0.35 }, // gyro à (0 ; 2,31 ; 0,6)
  vtp:    { x: 0,    y: 2.93, z: 0.0   }, // gyro avant à z = 0,95
  ambu:   { x: 0,    y: 3.00, z: 0.05  }, // rampe avant à z = 1,0
};
// À pied, fpsYaw est un cap MONDE (pas un décalage relatif au véhicule) : la
// marche s'y rapporte directement, on avance là où on regarde.
function footYaw() { return fpsYaw; }

// VERROUILLAGE DU POINTEUR. À pied, on tourne la tête à la souris sans tenir
// de bouton - il faut donc que le curseur ne sorte jamais de la fenêtre, et
// que l'on reçoive des mouvements relatifs illimités. La demande doit partir
// d'un geste utilisateur : l'appui sur P en est un.
function lockPointer() {
  const el = renderer.domElement;
  if (document.pointerLockElement !== el && el.requestPointerLock) {
    const r = el.requestPointerLock();
    if (r && r.catch) r.catch(() => {}); // refus du navigateur : on garde le glissé
  }
}
function unlockPointer() {
  if (document.pointerLockElement && document.exitPointerLock) document.exitPointerLock();
}
const pointerLocked = () => document.pointerLockElement === renderer.domElement;
const fpsPos = new THREE.Vector3();
const fpsDir = new THREE.Vector3();
const footPos = new THREE.Vector3();
const footAim = new THREE.Vector3();
const footDir = new THREE.Vector3();

// Focale et plan lointain. En caméra haute, au-delà de la brume tout a la
// couleur exacte du fond (même dégradé écran) : on y coupe donc le plan
// lointain, et le frustum culling écarte les chunks qu'on ne verrait pas.
// Le ciel suit (sa sphère doit rester DANS le frustum).
const FAR_DEFAULT = 1400;
// Feuillage ouvert autour du véhicule à l'écran (voir LEAF_SEE, terrain.js).
// Rayons en hauteurs d'écran, inversement proportionnels à la distance caméra :
// la trouée garde la même taille AUTOUR DU CAMION à tous les zooms.
const _see = new THREE.Vector3();
function updateSeeThrough() {
  // Fumée effacée près de l'objectif en caméra haute (voir smokevol.js)
  if (isoCam() && !commandMode && !foot.out && !fpsMode) smokeVolU.uCamFade.value.set(isoDist * 0.15, isoDist * 0.8);
  else smokeVolU.uCamFade.value.set(0, 0.01);
  if (commandMode || foot.out || fpsMode) { LEAF_SEE.z = 0; return; }
  _see.set(car.pos.x, car.pos.y + 1.8, car.pos.z);
  LEAF_SEE_DEPTH.value = _see.distanceTo(camera.position);
  _see.project(camera);
  const d = isoCam() ? isoDist : camDist * 4;
  LEAF_SEE.set(_see.x * 0.5 + 0.5, _see.y * 0.5 + 0.5, 5 / d, 15 / d);
}

function setLens(fov, far = FAR_DEFAULT) {
  if (camera.fov !== fov || Math.abs(camera.far - far) > 1) {
    camera.fov = fov;
    camera.far = far;
    camera.updateProjectionMatrix();
    sky.scale.setScalar(Math.min(800, far * 0.9));
  }
}

function updateCamera(dt) {
  idleTime += dt;
  // Vues embarquée, à pied et tactique : focale normale
  if (commandMode || foot.out || fpsMode) setLens(CHASE_FOV);
  // Vue de commandement : montée rapide à la verticale du point d'intérêt
  // (camion, puis ligne de largage), légèrement inclinée pour garder du relief
  if (commandMode) {
    const gy = heightAt(commandFocus.x, commandFocus.z);
    // L'altitude suit le zoom molette ; le recul est proportionnel pour
    // garder le même angle de plongée à tous les niveaux de zoom
    const zk = cmdAlt / 215;
    tmp.set(commandFocus.x, Math.max(gy, commandFocus.y) + cmdAlt, commandFocus.z - 60 * zk);
    const k = 1 - Math.exp(-3.4 * dt);
    camPos.lerp(tmp, k);
    camera.position.copy(camPos);
    camLook.lerp(tmp.set(commandFocus.x, gy, commandFocus.z + 8), k);
    camera.lookAt(camLook);
    return;
  }
  // À PIED : la caméra est aux yeux du bonhomme. Ici fpsYaw/fpsPitch sont des
  // angles MONDE (il n'y a plus de repère véhicule auquel les rapporter), et
  // aucun recentrage automatique - à pied, on regarde où on veut.
  if (foot.out) {
    foot.eye(fpsPos);
    const cp = Math.cos(fpsPitch);
    fpsDir.set(Math.sin(fpsYaw) * cp, Math.sin(fpsPitch), Math.cos(fpsYaw) * cp);
    camPos.copy(fpsPos);
    camera.position.copy(camPos);
    camLook.copy(camPos).addScaledVector(fpsDir, 30);
    camera.lookAt(camLook);
    return;
  }
  // Vue embarquée : la caméra est SOLIDAIRE du véhicule (aucun lissage propre,
  // sinon elle flotte par rapport à la carrosserie qui, elle, ne flotte pas).
  if (fpsMode) {
    const a = FPS_ANCHOR[car.model] || FPS_ANCHOR.ccf;
    // Recentrage doux du regard quand on roule sans toucher à la souris - même
    // esprit que la caméra d'épaule, on retrouve la route de lui-même.
    if (!dragging && !aiming && idleTime > 1.2 && car.speed > 3) {
      const k = 1 - Math.exp(-1.1 * dt);
      fpsYaw -= fpsYaw * k;
      fpsPitch -= fpsPitch * k;
    }
    car.mesh.updateMatrixWorld();
    if (car.cannon) {
      // CCF : LUNETTE de la lance. Le décalage pivote sur le lacet du REGARD
      // (et non sur celui, lissé, de la lance) : rigide, donc rien ne glisse
      // sous le réticule - c'est la lance qui rattrape visiblement, avec
      // l'inertie du monitor. Pivot = l'embase (0 ; 2,75 ; -0,8).
      const cs = Math.sin(fpsYaw), cc = Math.cos(fpsYaw);
      const ox = a.x, oz = a.z - CANNON_BASE_Z; // décalage depuis l'embase
      fpsPos.set(ox * cc + oz * cs, a.y, CANNON_BASE_Z - ox * cs + oz * cc);
    } else {
      fpsPos.set(a.x, a.y, a.z);
    }
    fpsPos.applyMatrix4(car.mesh.matrixWorld);
    // Regard dans le repère VÉHICULE : la caméra hérite du roulis et du
    // tangage de la suspension, et le regard libre s'y ajoute.
    const cp = Math.cos(fpsPitch);
    fpsDir.set(Math.sin(fpsYaw) * cp, Math.sin(fpsPitch), Math.cos(fpsYaw) * cp);
    fpsDir.transformDirection(car.mesh.matrixWorld);
    const fl = heightAt(fpsPos.x, fpsPos.z) + 0.4; // jamais sous le relief
    if (fpsPos.y < fl) fpsPos.y = fl;
    camPos.copy(fpsPos);
    camera.position.copy(camPos);
    camLook.copy(camPos).addScaledVector(fpsDir, 30);
    camera.lookAt(camLook);
    return;
  }
  if (isoCam()) setLens(ISO_FOV, isoFog()[1] * 1.2);
  else setLens(CHASE_FOV);
  // Recentrage doux derrière le camion quand on roule sans tenir le clic
  // (désactivé pendant la visée : la caméra ne bouge pas sous le curseur).
  // Jamais en caméra haute : son angle fixe est tout l'intérêt.
  if (!isoCam() && !dragging && !aiming && idleTime > 0.7 && car.speed > 3) {
    camYaw = lerpAngle(camYaw, car.heading, 1 - Math.exp(-1.6 * dt));
  }
  desiredCamPos(tmp);
  // Contre-plongée : quand la position voulue passe sous le relief, la caméra
  // reste posée au sol et l'excédent bascule la visée vers le CIEL - plus on
  // « descend », plus on regarde haut, au lieu de rester bloqué
  const wantFloor = heightAt(tmp.x, tmp.z) + 1.2;
  const skyTilt = Math.max(0, wantFloor - tmp.y);
  if (skyTilt > 0) tmp.y = wantFloor;
  const k = 1 - Math.exp(-10 * dt);
  camPos.lerp(tmp, k);
  // Ne jamais passer sous le relief (sécurité pendant les transitions)
  const floor = heightAt(camPos.x, camPos.z) + 1.2;
  if (camPos.y < floor) camPos.y = floor;
  camera.position.copy(camPos);
  camLook.lerp(tmp.set(car.pos.x, car.pos.y + 1.4 + skyTilt * 1.6, car.pos.z), k);
  camera.lookAt(camLook);
}

// --- HUD ---
const elCanadair = document.getElementById('canadair');
const elFire = document.getElementById('fire');
const dropBadge = document.getElementById('dropBadge');
const hud = new Hud();
// Bouton « masquer la fumée » (vue tactique) : la fumée opaque cache le sol
// quand on trace une zone d'hélico/Canadair. Affiché seulement en vue aérienne.
const smokeToggle = document.createElement('button');
smokeToggle.id = 'smokeToggle';
smokeToggle.innerHTML = '<kbd>F</kbd><span>fumée</span>';
document.body.appendChild(smokeToggle);
function toggleSmoke() {
  hideSmoke = !hideSmoke;
  smokeToggle.classList.toggle('off', hideSmoke);
}
smokeToggle.addEventListener('click', toggleSmoke);
// Arrivées/départs d'équipiers : annoncés à la radio comme les renforts
mp.onEvent = (msg) => { audio.radio(); hud.radioMessage(msg); };
// Compteur de performances (F3) : FPS, ms sim/rendu, draw calls, particules
const perf = new PerfHud(renderer);
let distance = 0;
const hudState = {}; // réutilisé chaque frame (zéro alloc)

function updateHUD(dt) {
  distance += car.speed * dt;
  // Bandeau haut : statut des renforts (direction/distance passent au compas)
  let txt = '';
  if (brigade.active) txt += 'Renforts sur zone';
  if (canadairAI.busy) txt += (txt ? ' · ' : '') + 'Sécurité civile en approche';
  elFire.textContent = txt;

  // Combiné de bord + compas + commandes contextuelles
  hudState.kmh = car.speed * 3.6;
  hudState.km = distance / 1000;
  hudState.beacons = car.beaconsOn;
  hudState.siren = car.sirenOn;
  hudState.lights = car.lightsOn;
  hudState.rpm = car.rpm;
  hudState.gear = car.gear;
  hudState.brigadeActive = brigade.active;
  hudState.canBrigade = mp.canBrigade; // renfort global : réservé au chef de salon
  hudState.fire = fire.info.burning > 0;
  hudState.commandMode = commandMode;
  hudState.tool = cmdTool;
  hudState.fps = fpsMode;
  hudState.onFoot = foot.out;
  hudState.footArmed = foot.armed;
  // Libellé de l'action contextuelle : le joueur lit ce que F fera ICI
  const fAct = foot.out ? foot.action(car) : null;
  hudState.footAction = !foot.out ? null
    : fAct === 'board' ? 'monter à bord'
    : fAct === 'take' ? 'décrocher la lance'
    : fAct === 'squad' ? "ouvrir / débarquer l'équipe"
    : fAct === 'drop' ? 'reposer la lance'
    : 'approchez du véhicule';
  hudState.aiming = aiming;
  hudState.vehicle = car.model; // le pick-up affiche torche au lieu de lance
  hudState.troopsOut = troops.deployed; // libellé du clic droit du VTP
  hudState.rescueOut = rescue.deployed; // libellé du clic droit de l'ambulance
  hudState.aboard = rescue.aboard;      // victimes à bord (ligne Secours)
  hudState.capacity = rescue.capacity;
  hudState.saved = rescue.saved;
  hudState.waiting = rescue.waiting;    // victimes encore à évacuer
  hudState.convoyActive = convoy.active;
  hudState.escortHeld = heldEscort() !== null;
  hudState.camYaw = camYaw;
  hudState.windX = fire.windX;
  hudState.windZ = fire.windZ;
  hudState.windSpeed = fire.windSpeed;
  hudState.fireBurning = fire.info.burning;
  hudState.fireDist = fire.info.dist;
  hudState.fireDx = fire.info.dx;
  hudState.fireDz = fire.info.dz;
  hud.update(dt, hudState);
}

// --- Ambiances « Firewatch » : tout le rendu bascule d'un coup - ciel, brume
// (accordée à l'horizon pour l'effet « couches de sérigraphie »), soleil,
// rebond d'ambiance, étalonnage (saturation + split-tone) et bloom. Le look
// vient de la direction artistique, pas du GPU : ce sont juste des couleurs. ---
// Préréglages repris du cycle jour/nuit du folio 2025 de Bruno Simon.
//   sun/sunI  : couleur et intensité de la lumière (éclairé = couleur × sun)
//   shadow    : couleur d'ombre (ombré = couleur × shadow) - portée par le
//               ciel de l'HemisphereLight, voir stylize.js
//   bounce    : rebond du sol sous les objets (sol de l'HemisphereLight)
//   fog/fogB  : dégradé du fond, coin haut-gauche → coin bas-droit
//   sunOff    : soleil relatif au camion - toujours HAUT (≥ ~38°) : avec le
//               terminateur large de l'éclairage peint, un soleil rasant met
//               déjà le sol plat dans l'ombre propre et tout vire au violet
// skyTop/skyBottom ne servent plus qu'à l'immersion dans la fumée.
const AMBIANCES = {
  jour: {
    sun: '#ffd2c2', sunI: 1.2, shadow: '#6d3fff', bounce: '#b8b62e',
    fog: '#00ffff', fogB: '#9b89ff', skyTop: '#00ffff', skyBottom: '#9b89ff',
    sunOff: [55, 115, 63], bloom: 0.25,
  },
  doree: { // aube du folio : lumière saumon, ombres framboise
    sun: '#ffa882', sunI: 1.2, shadow: '#db004f', bounce: '#b8962e',
    fog: '#f885ff', fogB: '#ff7d24', skyTop: '#f885ff', skyBottom: '#ff7d24',
    sunOff: [90, 95, 45], bloom: 0.3,
  },
  crepuscule: {
    sun: '#ff8181', sunI: 1.2, shadow: '#4e009c', bounce: '#7a5a3a',
    fog: '#3e53ff', fogB: '#ff4ce4', skyTop: '#3e53ff', skyBottom: '#ff4ce4',
    sunOff: [105, 85, 40], night: true, bloom: 0.35,
  },
  nuit: {
    sun: '#3240ff', sunI: 3.8, shadow: '#2f00db', bounce: '#1e2440',
    fog: '#10266f', fogB: '#490a42', skyTop: '#10266f', skyBottom: '#490a42',
    sunOff: [45, 120, 40], night: true, bloom: 0.45,
  },
};

// Position du soleil relative au camion : plus il est bas (Y faible), plus
// les ombres s'allongent et structurent l'image - réglé par l'ambiance
const sunOff = new THREE.Vector3(90, 85, 40);
// Repère de la lumière, pour caler la carte d'ombres sur ses texels (boucle)
const _shX = new THREE.Vector3(), _shY = new THREE.Vector3(), _shZ = new THREE.Vector3();
const _UP = new THREE.Vector3(0, 1, 0);

// --- Immersion « dans l'incendie » : superposée à l'ambiance de base. Quand le
// joueur est cerné par un grand feu (beaucoup de cellules en flamme à portée),
// la brume se referme (on voit beaucoup moins loin), le ciel devient un dôme
// sombre à l'horizon orange, l'image s'assombrit et vire au roux - comme
// étouffé par la fumée. On garde une copie des valeurs de base posées par
// applyAmbiance puis on lerp vers ce look selon la densité de feu. ---
const atmoBase = {
  fog: new THREE.Color(), fogB: new THREE.Color(), skyTop: new THREE.Color(), skyBottom: new THREE.Color(),
  warm: new THREE.Color(1, 1, 1), cool: new THREE.Color(1, 1, 1), sat: 1, contrast: 1, // étalonnage neutre
};
const SMOKE_ATMO = {
  fog: new THREE.Color('#93745a'), skyTop: new THREE.Color('#6a5240'),
  skyBottom: new THREE.Color('#b87344'), warm: new THREE.Color('#cd7a34'),
  cool: new THREE.Color('#66503a'),
};
const BASE_EXPOSURE = 1.3;
let atmoImm = 0;                 // immersion lissée 0..1
let immLightsSaved = null;       // état des phares avant immersion (pour restaurer)
const _atmoTmp = new THREE.Color();
function setAllLights(on) {
  car.lightsOn = on;
  convoy.setLights(on);
  brigade.setLights(on);
}

function applyAmbiance(name) {
  const a = AMBIANCES[name] || AMBIANCES.jour;
  sunOff.set(a.sunOff[0], a.sunOff[1], a.sunOff[2]);
  setNightLights(!!a.night); // reflets de gyros au sol (nuit/crépuscule)
  // Défaut des phares selon l'ambiance — L reprend la main ensuite
  car.lightsOn = !!a.night;
  convoy.setLights(car.lightsOn);
  brigade.setLights(car.lightsOn);
  sky.material.uniforms.top.value.set(a.skyTop);
  sky.material.uniforms.bottom.value.set(a.skyBottom);
  scene.fog.color.set(a.fog); // = horizonColor (même objet)
  setFogB(_atmoTmp.set(a.fogB));
  sun.color.set(a.sun);
  sun.intensity = a.sunI;
  hemi.color.set(a.shadow);
  hemi.groundColor.set(a.bounce);
  hemi.intensity = 1;
  bloom.strength = a.bloom;
  // Mémorise le look de base : l'immersion incendie s'y superpose chaque frame
  atmoBase.fog.set(a.fog);
  atmoBase.fogB.set(a.fogB);
  atmoBase.skyTop.set(a.skyTop);
  atmoBase.skyBottom.set(a.skyBottom);
}

// Portée de brume hors immersion : calée sur la caméra haute, sinon lointaine
function baseFog() {
  return isoCam() && !fpsMode && !foot.out ? isoFog() : [70, 355];
}

// Rétablit l'ambiance de base (aucune immersion) - vue tactique et hors-feu.
function restoreBaseAtmo(wideFog) {
  const [fn, ff] = baseFog();
  scene.fog.near = wideFog ? 600 : fn;
  scene.fog.far = wideFog ? Math.max(2600, cmdAlt * 12) : ff;
  scene.fog.color.copy(atmoBase.fog);
  setFogB(atmoBase.fogB);
  gradePass.uniforms.warm.value.copy(atmoBase.warm);
  gradePass.uniforms.cool.value.copy(atmoBase.cool);
  gradePass.uniforms.saturation.value = atmoBase.sat;
  gradePass.uniforms.contrast.value = atmoBase.contrast;
}

// Bascule progressivement l'atmosphère vers le « dedans du feu ».
function updateFireAtmosphere(dt) {
  // Vue tactique : PAS d'immersion, et brume repoussée loin (sinon tout blanchit
  // au dézoom). Les phares éventuellement forcés sont rendus.
  if (commandMode) {
    atmoImm = 0;
    if (immLightsSaved !== null) { setAllLights(immLightsSaved); immLightsSaved = null; }
    restoreBaseAtmo(true);
    return;
  }
  // Déclenchement de PROXIMITÉ : il faut être à ~10-15 m des flammes (plein effet
  // ≤ 12 m, nul au-delà de ~28 m), pondéré par un vrai brasier autour de soi et
  // par le COMBUSTIBLE (plein en pinède, quasi nul sur un feu d'herbe).
  let target = 0;
  if (fire.info.burning > 0) {
    const prox = 1 - THREE.MathUtils.smoothstep(fire.info.dist, 12, 28);
    const size = THREE.MathUtils.smoothstep(fire.info.nearby, 3, 14);
    const forest = THREE.MathUtils.smoothstep(fire.info.nearFuel, 0.45, 0.8);
    target = prox * size * forest;
  }
  atmoImm += (target - atmoImm) * Math.min(1, dt * 1.6); // réactif : on entre/sort vite
  const k = atmoImm;
  // Phares allumés pour percer la fumée (aide au déplacement), état restauré à la
  // sortie. Le joueur peut toujours corriger avec L.
  if (k > 0.4 && immLightsSaved === null) { immLightsSaved = car.lightsOn; setAllLights(true); }
  else if (k < 0.15 && immLightsSaved !== null) { setAllLights(immLightsSaved); immLightsSaved = null; }
  if (k < 0.003) { restoreBaseAtmo(false); return; }
  // Visibilité réduite mais pas étouffante quand on est dans la fumée
  const [fn, ff] = baseFog();
  if (isoCam() && !fpsMode && !foot.out) {
    // Caméra haute : elle est à ~50 m du camion. Resserrer la brume à 20 m
    // comme au ras du sol noyait TOUT l'écran dans le brun - on ne fait que
    // rapprocher un peu le voile, la teinte roussie porte l'ambiance.
    scene.fog.near = fn * (1 - 0.3 * k);
    scene.fog.far = ff * (1 - 0.12 * k);
  } else {
    scene.fog.near = fn + (Math.min(fn, 20) - fn) * k;
    scene.fog.far = ff + (Math.min(ff, 150) - ff) * k;
  }
  scene.fog.color.copy(atmoBase.fog).lerp(SMOKE_ATMO.fog, k * 0.85);
  setFogB(_atmoTmp.copy(atmoBase.fogB).lerp(SMOKE_ATMO.skyBottom, k * 0.85));
  // Ciel : horizon embrasé, à peine assombri
  sky.material.uniforms.top.value.copy(atmoBase.skyTop).lerp(SMOKE_ATMO.skyTop, k);
  sky.material.uniforms.bottom.value.copy(atmoBase.skyBottom).lerp(SMOKE_ATMO.skyBottom, k);
  // Étalonnage roux, assombrissement TRÈS léger (la fumée teinte, elle n'éteint pas)
  renderer.toneMappingExposure = BASE_EXPOSURE * (1 - 0.07 * k);
  gradePass.uniforms.warm.value.copy(atmoBase.warm).lerp(SMOKE_ATMO.warm, k);
  gradePass.uniforms.cool.value.copy(atmoBase.cool).lerp(SMOKE_ATMO.cool, k);
  gradePass.uniforms.saturation.value = atmoBase.sat * (1 - 0.08 * k);
}

// --- Paramètres (menu ⚙) : appliqués à chaud, pause quand le menu est ouvert ---
let paused = false;
let aiCanadairEnabled = true;

function applySetting(key) {
  switch (key) {
    case 'vehicle': car.setModel(settings.vehicle); break;
    case 'ambiance': applyAmbiance(settings.ambiance); break;
    case 'wind': fire.windMode = settings.wind; break;
    case 'autoFire': fire.autoSpawn = settings.autoFire; break;
    case 'fireDist': fire.minTravel = settings.fireDist; break;
    case 'autoCanadair': aiCanadairEnabled = settings.autoCanadair; break;
    case 'canadairCd':
      canadair.cooldownTime = settings.canadairCd;
      canadair2.cooldownTime = settings.canadairCd;
      canadairAI.cooldownTime = settings.canadairCd;
      break;
    case 'heliCd': heli.cooldownTime = settings.heliCd; break;
    case 'brigadeComp': brigade.setComposition(settings.brigadeComp); break;
    case 'convoyComp': convoy.setComposition(settings.convoyComp); break;
    case 'grass':
    case 'wheat':
      setVegVisible(settings.grass, settings.wheat);
      terrain.refresh();
      terrain.update(car.pos.x, car.pos.z, 100);
      break;
    case 'renderScale': applyRenderSize(); break;
    case 'autoRes': dynScale = 100; applyRenderSize(); break;
    case 'ao': updateGtaoMode(); break;
    case 'dof': updateGtaoMode(); break;
    case 'chromatic': gradePass.uniforms.ca.value = settings.chromatic ? 1 : 0; break;
    case 'shadowHigh': {
      const size = settings.shadowHigh ? 2048 : 1024;
      sun.shadow.mapSize.set(size, size);
      if (sun.shadow.map) {
        sun.shadow.map.dispose();
        sun.shadow.map = null; // réalloué à la bonne taille au prochain rendu
      }
      break;
    }
    case 'msaa':
      composerTarget.samples = settings.msaa ? 4 : 0;
      composerTarget.dispose(); // le framebuffer se recrée avec le bon échantillonnage
      break;
    case 'fireQuality': applyFireQuality(); break;
    case 'spawnBiome': respawnBiome(settings.spawnBiome); break;
    case 'volMaster':
    case 'volSfx':
    case 'volAmb':
      audio.setVolumes(settings.volMaster, settings.volSfx, settings.volAmb);
      break;
  }
}

// Replace le camion au premier point du biome choisi le long de la route
function respawnBiome(b) {
  if (b === 'auto') return;
  let found = car.pos.z;
  for (let z = 0; z < 6000; z += 25) {
    if (biomeAt(roadCenterX(z), z) === b) { found = z; break; }
  }
  car.pos.z = found;
  car.reset();
  if (convoy.active) convoy.reform(car);
  terrain.refresh();
  terrain.update(car.pos.x, car.pos.z, 100);
  distance = 0;
  fire.travel = 0;
}

const settingsUI = new SettingsUI(applySetting, (p) => { paused = p; audio.setPaused(p); });
settingsUI.setGpuInfo(GPU_NAME, GPU_INTEGRATED, GPU_SOFTWARE);
if (GPU_INTEGRATED) {
  setTimeout(() => hud.radioMessage(GPU_SOFTWARE
    ? 'Aucune accélération graphique - voir ⚙ Graphismes'
    : 'Puce graphique intégrée - voir ⚙ Graphismes'), 4000);
}
for (const k of ['ambiance', 'wind', 'autoFire', 'fireDist', 'autoCanadair', 'canadairCd', 'heliCd', 'brigadeComp', 'convoyComp', 'renderScale', 'ao', 'dof', 'chromatic', 'shadowHigh', 'msaa', 'volMaster']) applySetting(k);

// --- Chauffe complète au lancement (anti-freeze, comme l'écran
// « compilation des shaders » des vrais jeux) ---
// Deux sources de hitch en partie : (1) three.js recompile TOUS les
// matériaux quand le nombre de lumières visibles change, (2) le premier
// rendu d'un objet uploade ses géométries/textures au GPU et compile son
// matériau d'ombre. On rend donc ICI de vraies frames de chaque
// configuration : les trois véhicules du joueur (gyros allumés pour uploader
// leurs rotors), puis l'unité de renfort visible. Tout est prêt avant la
// première frame de jeu ; les meshes des véhicules sont ensuite mis en cache
// (setModel) donc plus jamais reconstruits.
{
  // Le projecteur de phares reste visible en permanence sur le joueur et ses
  // escortes (update() ne module que l'intensité) : on reflète cet état
  // AVANT de chauffer pour que les comptes de lumières collent au jeu réel.
  car._spot.visible = true;
  while (convoy.pool.length < Math.max(1, convoy.desiredCount)) convoy._makeTruck();
  // Renforts DANS le champ de la caméra le temps de la chauffe : leurs
  // géométries montent au GPU (un mesh cullé n'est jamais uploadé) et la
  // configuration d'éclairage « unité déployée » est compilée. Ils sont
  // ensuite masqués (dernière frame = configuration de base).
  for (const t of convoy.pool) {
    t._spot.visible = true;
    t.mesh.visible = true;
    t.placeAt(car.pos.x, car.pos.z + 6, 0);
  }
  const bootModel = car.model;
  const wasBeacons = car.beaconsOn;
  if (!wasBeacons) car.toggleBeacons(); // miroirs visibles → buffers uploadés
  // Le cache de meshes (_builds) est PAR VÉHICULE : chauffer le camion du
  // joueur ne prépare rien pour les escortes. Comme leur modèle est désormais
  // changeable en jeu (A/E/W + Tab), on chauffe le joueur ET les escortes sur
  // TOUS les modèles - sinon le premier changement d'une escorte reconstruit
  // un camion entier en pleine partie (gros freeze). Les escortes passent
  // toutes au même modèle à chaque étape : une seule frame les uploade toutes.
  for (const m of ['ccf', 'pickup', 'vtp', 'ambu']) {
    car.setModel(m);
    for (const t of convoy.pool) t.setModel(m);
    if (car.torchFx) car.torchFx.group.visible = true; // flamme uploadée aussi
    composer.render(); // vraie frame : programmes + ombres + uploads GPU
    if (car.torchFx) car.torchFx.group.visible = false;
  }
  car.setModel(bootModel);
  // Escortes remises sur la composition choisie (réglages persistés)
  convoy.pool.forEach((t, i) => t.setModel(convoy.models[i] || 'ccf'));
  if (!wasBeacons) car.toggleBeacons();
  for (const t of convoy.pool) { t.mesh.visible = false; t.parked = true; }
  composer.render(); // configuration de base (sans renforts)
}

// Tout est généré et chauffé : l'écran de chargement s'efface en fondu
{
  const boot = document.getElementById('boot');
  if (boot) {
    boot.classList.add('done');
    setTimeout(() => boot.remove(), 500);
  }
}

// Sonde de dev (console navigateur) : accès rapide aux systèmes pour tester
// EMPREINTE DE BUILD. Deux rechargements qui donnent deux versions du jeu, ça
// ne se discute pas : ça se lit. `import.meta.url` porte le nom du module
// RÉELLEMENT exécuté — `main.js` en dev, `index-<hash>.js` une fois construit —
// donc cette seule ligne dit sans ambiguïté quel code tourne dans l'onglet.
// Affichée au démarrage et gardée sur la sonde : plus besoin de fouiller
// l'onglet Réseau pour savoir si la page est périmée.
const BUILD_ID = `${import.meta.env.MODE} · ${import.meta.url.split('/').pop().split('?')[0]}`;
console.info('%c[pyreline] build : ' + BUILD_ID, 'color:#d81f27;font-weight:bold');

window.__pyr = { fire, water, car, convoy, troops, escortTroops, brigade, rescue, camera, renderer, composer, settings, applySetting, vehicleWheel, build: BUILD_ID,
  igniteFront(d = 45) { const z = car.pos.z + d; for (let i = 0; i < 22; i++) fire.ignite(car.pos.x + (Math.random() - 0.5) * 30, z + (Math.random() - 0.5) * 30); },
  get command() { return commandMode; } };

// --- Boucle principale ---
const clock = new THREE.Clock();

let worldTime = 0;

// Moyenne glissante du temps de frame ; un palier de 10 % au plus toutes les
// 3 s (redimensionner les cibles de rendu coûte une image). L'hystérésis
// 25 ms / 19 ms évite le pompage, et laisse remonter même à 60 Hz synchro.
let frameEma = 1 / 60, autoResWait = 4;
function updateAutoRes(rawDt) {
  frameEma += (rawDt - frameEma) * 0.05;
  autoResWait -= rawDt;
  if (!settings.autoRes || paused || autoResWait > 0) return;
  let next = dynScale;
  if (frameEma > 0.025 && dynScale > 50) next = dynScale - 10;
  else if (frameEma < 0.019 && dynScale < settings.renderScale) next = dynScale + 10;
  if (next !== dynScale) {
    dynScale = next;
    applyRenderSize();
    autoResWait = 3;
  }
}

function loop() {
  requestAnimationFrame(loop);
  const rawDt = clock.getDelta();
  const dt = Math.min(rawDt, 1 / 30);
  updateAutoRes(Math.min(rawDt, 0.25));
  const tSim = performance.now();

  // Multijoueur : tourne MÊME en pause - les équipiers continuent de jouer
  // pendant que notre menu est ouvert, leurs camions doivent vivre
  mp.update(dt, { car, aimValid, aimPoint, firing, paused,
    squadOut: troops.deployed || rescue.deployed });

  // Menu Paramètres ouvert : on fige la simulation mais on continue de rendre
  if (!paused) {
    worldTime += dt;
    updateBeaconClock(dt); // gyros de TOUTE l'unité en phase (une seule horloge)
    car.update(dt, readInput(), terrain);
    if (foot.out) {
      foot.update(dt, {
        fwd: (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0)
           - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0),
        side: (keys.has('KeyA') || keys.has('ArrowLeft') ? -1 : 0)
            + (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0),
        run: keys.has('ShiftLeft') || keys.has('ShiftRight'),
      }, fpsYaw, fpsPitch, car, terrain);
    }
    convoy.update(dt, car, terrain);
    brigade.update(dt, fire, water, terrain, car);
    tracks.emitVehicle(car);
    dust.emit(car, dt);
    convoy.forEach((t) => { tracks.emitVehicle(t); dust.emit(t, dt); });
    brigade.forEach((t) => { tracks.emitVehicle(t); dust.emit(t, dt); });
    mp.forEach((t) => { tracks.emitVehicle(t); dust.emit(t, dt); });
    tracks.update(dt);
    dust.update(dt);
    terrain.update(car.pos.x, car.pos.z);
    updateCommand(dt);
    updateAICanadair(dt);
    updateAim(dt);
    updateTorch(dt);
    troops.update(dt, fire, car);
    rescue.update(dt, fire, car);
    // Équipes des ESCORTES : chacune vit sur SON camion (le VTP creuse sa
    // propre tranchée, l'ambulance ramasse ses propres victimes dans ses
    // propres places). Une escorte qui change de modèle rembarque la sienne.
    for (let i = 0; i < escortTroops.length; i++) {
      const t = convoy.trucks[i];
      const vtpSq = escortTroops[i];
      const ambuSq = rescue.squads[i + 1];
      const onVtp = !!t && t.model === 'vtp' && convoy.active;
      const onAmbu = !!t && t.model === 'ambu' && convoy.active;
      if (onVtp) {
        vtpSq.update(dt, fire, t);
        t.doorOpen = vtpSq.doorOpen();
      } else if (vtpSq.deployed) {
        vtpSq.instantBoard();
      }
      if (ambuSq) {
        if (onAmbu) {
          ambuSq.update(dt, t);
          t.doorOpen = ambuSq.doorOpen();
        } else if (ambuSq.deployed) {
          ambuSq.instantBoard();
        }
      }
    }
    // Porte coulissante asservie à l'équipe : ouverte dès qu'elle est dehors
    if (car.model === 'vtp') car.doorOpen = troops.doorOpen();
    // Battants arrière de l'ambulance asservis à l'équipe de secours
    if (car.model === 'ambu') car.doorOpen = rescue.doorOpen();
    fire.travel = distance;
    // La fumée volumétrique trie ses bouffées par profondeur : il lui faut la
    // vraie caméra, pas le joueur. En vue aérienne les deux n'ont rien à voir.
    fire.camPos = camera.position;
    fire.update(dt, worldTime, car.pos);
    updateFireAtmosphere(dt);
    // Fumée masquée à la demande en vue tactique (lecture du sol pour tracer
    // les zones d'hélico/Canadair) - visible partout ailleurs
    fire.smokeMesh.visible = !(commandMode && hideSmoke);
    smokeToggle.style.display = commandMode ? 'flex' : 'none';
    paint.update(worldTime);
    // Vue aérienne : herbe masquée - les brins subpixels scintillaient
    // (flashs au sol) une fois passés dans le sharpen et le bloom
    terrain.setGrassShown(!commandMode);
    updateGrass(worldTime);
    setGrassWind(fire.windX, fire.windZ, fire.windSpeed);
    updateGrassPushers();
    updateCloudBank(dt, worldTime);
    updateCamera(dt);
    updateSeeThrough();
    // APRÈS la caméra : la lance se tient devant l'objectif et le repère « F »
    // se tourne vers lui. Avant, ils traînaient d'une image.
    foot.placeViewmodel(camera, commandMode);
    updateCursor();
    updateHUD(dt);
    gps.update(dt, car, fire, convoy, camYaw, rescue);
    audio.update(dt, {
      car, fire, convoy, brigade, heli, peers: mp.peerAudio(peerAudioBuf),
      canadairs: [canadair, canadair2, canadairAI],
      ambiance: settings.ambiance,
    });

    // Le soleil et le ciel suivent la voiture pour des ombres toujours nettes.
    // Caméra haute : la carte d'ombres ne couvre que ce que montre le cadre
    // (il s'étend d'environ 1,2 × la distance caméra autour du camion) - même
    // résolution sur deux à trois fois moins de surface, ombres plus nettes.
    // Taille arrondie par paliers de 6 m : la faire varier en continu au zoom
    // changerait la taille du texel à chaque image (bords d'ombre qui grouillent).
    {
      const half = isoCam() && !commandMode && !fpsMode && !foot.out
        ? Math.min(90, Math.max(36, Math.ceil(isoDist * 1.25 / 6) * 6)) : 90;
      const sc = sun.shadow.camera;
      if (sc.right !== half) {
        sc.left = sc.bottom = -half;
        sc.right = sc.top = half;
        sc.updateProjectionMatrix();
      }
      // CALAGE SUR LA GRILLE DE TEXELS. En suivant le camion au centimètre, la
      // carte d'ombres glissait d'une fraction de texel à chaque image : chaque
      // bord d'ombre se ré-échantillonnait autrement, et les milliers de brins
      // d'herbe qui reçoivent ces ombres scintillaient en petits flashs. On
      // n'avance donc le cadre de l'ombre que par texels entiers, dans le plan
      // de la lumière ; la profondeur (axe du soleil) reste libre.
      const texel = (2 * half) / sun.shadow.mapSize.x;
      _shZ.copy(sunOff).normalize();
      _shX.crossVectors(_UP, _shZ).normalize();
      _shY.crossVectors(_shZ, _shX);
      const px = Math.round(car.pos.dot(_shX) / texel) * texel;
      const py = Math.round(car.pos.dot(_shY) / texel) * texel;
      sun.target.position.copy(_shX).multiplyScalar(px)
        .addScaledVector(_shY, py).addScaledVector(_shZ, car.pos.dot(_shZ));
      sun.position.copy(sun.target.position).add(sunOff);
    }
    sky.position.copy(camera.position);
    updateClouds(car.pos.x, car.pos.z);
    gradePass.uniforms.time.value = worldTime;
  }

  // Profondeur de champ : active seulement hors vue tactique (le flou du
  // lointain gênerait la lecture de la carte). Bascule d'un booléen : gratuit.
  dofPass.enabled = settings.dof && !commandMode;

  const tRender = performance.now();
  composer.render();

  // Compteur F3 : le comptage des camions (boucles) n'est fait que s'il est
  // affiché ; frame() doit être appelé même replié (remise à zéro de info)
  let perfExtra = null;
  if (perf.visible) {
    let trucks = 1;
    let ghosts = 0;
    convoy.forEach(() => trucks++);
    brigade.forEach(() => trucks++);
    mp.forEach(() => ghosts++);
    perfExtra = {
      drops: water.nDrops,
      flames: fire.flames.length,
      smoke: fire.smokeMesh.count,
      cells: fire.active.size,
      trucks,
      ghosts,
    };
  }
  perf.frame(tRender - tSim, performance.now() - tRender, perfExtra);
}

loop();
