import * as THREE from 'three';

// ===== Champ de feu : la nappe continue =====
// Le problème que ce module résout : des billboards, même nombreux, ne feront
// JAMAIS une nappe de feu. Chacun a un bord, donc un trou entre lui et le
// suivant, et l'œil compte les cartes. La solution est de ne plus demander aux
// flammes de couvrir le sol, mais de peindre le SOL LUI-MÊME : ici on tient une
// carte d'intensité de combustion en espace monde, que le terrain et l'herbe
// échantillonnent pour s'embraser. Continue par construction — il n'y a plus de
// bord à raccorder, la ligne de feu inonde le terrain. Les flammes verticales ne
// sont plus que le relief posé par-dessus.
//
// La carte est une fenêtre GLISSANTE centrée sur le joueur, calée sur la grille
// de l'automate : un texel = une cellule (5 m). L'interpolation bilinéaire fait
// le reste — entre deux cellules qui brûlent, le champ vaut 1 partout, donc la
// bande est pleine ; au bord du foyer il descend à 0 sur 5 m, et le bruit du
// shader déchire cette rampe en une lisière organique (sans quoi la limite du
// feu dessinerait la grille de l'automate).

export const FIELD_N = 128;                 // texels par côté
export const FIELD_CELL = 5;                // m par texel — DOIT valoir CELL (fire.js)
const FIELD_SPAN = FIELD_N * FIELD_CELL;    // 640 m de fenêtre

const data = new Uint8Array(FIELD_N * FIELD_N * 4);
const fireFieldTex = new THREE.DataTexture(data, FIELD_N, FIELD_N);
fireFieldTex.minFilter = fireFieldTex.magFilter = THREE.LinearFilter;
fireFieldTex.wrapS = fireFieldTex.wrapT = THREE.ClampToEdgeWrapping;
fireFieldTex.needsUpdate = true;

// Uniforms PARTAGÉS par tous les matériaux qui s'embrasent : une seule texture,
// une seule origine, une seule horloge. uFireOn coupe tout d'un coup (aucun feu
// à l'écran → aucun coût, et le shader reste le même).
export const fireFieldU = {
  uFireField: { value: fireFieldTex },
  uFireOrigin: { value: new THREE.Vector2(0, 0) }, // monde XZ du coin de la fenêtre
  uFireSpan: { value: FIELD_SPAN },
  uFireTime: { value: 0 },
  uFireWind: { value: new THREE.Vector2(0, 0) },
  uFireOn: { value: 0 },
};

let fx0 = 0, fz0 = 0;   // indice de cellule du coin de la fenêtre
let wrote = 0, prevWrote = 0;

// Recentre la fenêtre sur le joueur et vide la carte. L'origine est calée sur la
// grille de cellules : le centre d'une cellule tombe alors exactement sur un
// centre de texel, donc l'interpolation bilinéaire relie proprement les voisines
// au lieu de baver d'un demi-texel.
export function fireFieldBegin(px, pz) {
  fx0 = Math.floor(px / FIELD_CELL) - (FIELD_N >> 1);
  fz0 = Math.floor(pz / FIELD_CELL) - (FIELD_N >> 1);
  if (prevWrote > 0) data.fill(0); // rien écrit la frame d'avant → déjà propre
  wrote = 0;
  fireFieldU.uFireOrigin.value.set(fx0 * FIELD_CELL, fz0 * FIELD_CELL);
}

// fire : 0..1 combustion vive. glow : 0..1 rougeoiement des braises (cellule qui
// couve). On garde le MAXIMUM par texel : plusieurs cellules ne peuvent pas
// tomber sur le même texel (un texel = une cellule), mais la garde ne coûte
// rien et protège d'un éventuel désaccord FIELD_CELL / CELL.
export function fireFieldPut(ix, iz, fire, glow) {
  const i = ix - fx0, j = iz - fz0;
  if (i < 0 || j < 0 || i >= FIELD_N || j >= FIELD_N) return;
  const o = (j * FIELD_N + i) * 4;
  const f = fire > 0 ? Math.min(255, fire * 255) : 0;
  const g = glow > 0 ? Math.min(255, glow * 255) : 0;
  if (f > data[o]) data[o] = f;
  if (g > data[o + 1]) data[o + 1] = g;
  wrote++;
}

// Pas de feu à l'écran = pas de téléversement. Sans cette garde, on poussait
// 64 ko de zéros au GPU à chaque frame d'une partie sans incendie. On téléverse
// une dernière fois après la frame qui vide la carte, pour ne pas laisser une
// nappe fantôme dans la texture.
export function fireFieldEnd(t, windX, windZ) {
  if (wrote > 0 || prevWrote > 0) fireFieldTex.needsUpdate = true;
  prevWrote = wrote;
  fireFieldU.uFireTime.value = t;
  fireFieldU.uFireWind.value.set(windX, windZ);
  fireFieldU.uFireOn.value = wrote > 0 ? 1 : 0;
}

// --- GLSL commun : lecture du champ et couleur d'incandescence ---------------
// Injecté dans le fragment shader des matériaux qui s'embrasent. Les noms sont
// préfixés `fg` pour ne heurter aucune fonction des shaders d'accueil.
const FIRE_GLOW_GLSL = /* glsl */ `
uniform sampler2D uFireField;
uniform vec2 uFireOrigin;
uniform float uFireSpan;
uniform float uFireTime;
uniform vec2 uFireWind;
uniform float uFireOn;
varying vec2 vFireW;

float fgHash(vec2 p) { return fract(sin(dot(mod(p, 512.0), vec2(41.3, 289.1))) * 7919.0); }
float fgNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(fgHash(i), fgHash(i + vec2(1.0, 0.0)), f.x),
             mix(fgHash(i + vec2(0.0, 1.0)), fgHash(i + vec2(1.0, 1.0)), f.x), f.y);
}

// Renvoie la combustion à cette position monde : rgb = lumière émise (en
// LINÉAIRE, donc avant tone mapping : ça passe au bloom comme une vraie source
// chaude), a = taux de carbonisation. Les deux sont indispensables : ajouter de
// l'orange sur de l'herbe verte donne de l'olive, pas du feu. Il faut d'abord
// éteindre la surface vers le charbon, puis y poser l'incandescence.
vec4 fgFire(vec2 wxz) {
  if (uFireOn < 0.5) return vec4(0.0);
  vec2 fuv = (wxz - uFireOrigin) / uFireSpan;
  if (fuv != clamp(fuv, 0.0, 1.0)) return vec4(0.0);   // hors fenêtre
  vec4 fld = texture2D(uFireField, fuv);
  if (fld.r + fld.g < 0.008) return vec4(0.0);         // sortie rapide : sol froid
  // Le champ (bilinéaire, texels de 5 m) donne la NAPPE ; le bruit ne sert qu'à
  // en déchirer la lisière et à marbrer le cœur. Il dérive sous le vent.
  vec2 dr = uFireWind * uFireTime * 0.55;
  float n = fgNoise(wxz * 0.21 - dr) * 0.55
          + fgNoise(wxz * 0.72 - dr * 2.1) * 0.30
          + fgNoise(wxz * 2.05 - dr * 3.4) * 0.15;
  // Lisière : la rampe de 5 m du champ devient un front ondulé de ±2 m
  float fire = smoothstep(0.34, 0.74, fld.r * (0.55 + 0.95 * n));
  // Cœur marbré : plaques orange vif sur fond rouge sombre. Les valeurs restent
  // volontairement sous ~1.6 : au-delà, ACES désature les hautes lumières vers le
  // blanc et la nappe devient un voile laiteux que le bloom étale sur tout
  // l'écran. Le feu des références est un orange SATURÉ, seul le front tire au
  // jaune-blanc. C'est un contraste FORT entre braise sombre et cœur vif qui
  // fait lire du feu — un aplat orange moyen ne lit que comme du sable.
  float k = smoothstep(0.30, 1.05, fire * (0.42 + 0.95 * fgNoise(wxz * 0.55 - dr * 1.6)));
  vec3 col = mix(vec3(0.62, 0.055, 0.006), vec3(1.5, 0.72, 0.16), k);
  // Grandes plaques (~18 m) : des pans entiers du foyer sont déjà consumés et
  // restent sombres pendant que d'autres flambent. Modulé sur la LUMIÈRE seule,
  // pas sur la couverture : ça n'entame ni la carbonisation ni le liseré.
  vec3 glow = col * fire * (0.42 + 0.85 * fgNoise(wxz * 0.055 - dr * 0.4));
  // LE LISERÉ DU FRONT. Sur un feu courant, la lisière est un trait blanc-jaune
  // éblouissant et l'intérieur, déjà consumé, est nettement plus terne — c'est
  // ce qui donne aux références leur relief. On l'obtient gratuitement : la
  // lisière, c'est là où le champ BRUT n'est ni 0 (intact) ni 1 (plein foyer),
  // donc une couronne d'un texel autour du périmètre. On le prend sur le champ
  // brut et pas sur fire : ce dernier est déjà marbré par le bruit, le liseré
  // se serait allumé par plaques au milieu du foyer.
  float band = smoothstep(0.30, 0.62, fld.r) * (1.0 - smoothstep(0.62, 0.96, fld.r));
  glow += vec3(1.75, 1.02, 0.30) * band * fire * (0.5 + 0.8 * n);
  // Rougeoiement du brûlé qui couve : braises sombres, sans jaune
  float ash = smoothstep(0.12, 0.85, fld.g * (0.35 + 1.05 * n));
  glow += vec3(0.5, 0.08, 0.01) * ash * 0.8;
  // Carbonisation : ce qui brûle est NOIR sous la flamme. Le sol est déjà
  // noirci par terrain.scorch() une fois la cellule embrasée, mais l'herbe et le
  // sol encore verts au bord du front, eux, doivent s'éteindre ici — sinon le
  // liseré de feu est bordé d'un halo olive (orange + vert) au lieu de charbon.
  return vec4(glow, max(fire, ash * 0.85));
}`;

// Fait s'embraser un matériau : le sol, les brins d'herbe, le blé… Tout ce qui
// couvre la surface doit passer ici, sinon la nappe s'arrête net sur un objet
// resté vert au milieu du brasier.
//
// `mat` doit déjà avoir (ou pas) un onBeforeCompile : on l'enchaîne. L'ajout se
// fait sur gl_FragColor AVANT le tone mapping, donc en linéaire : la nappe
// s'expose et bloome comme une vraie source de lumière au lieu d'être un aplat
// orange plaqué sur l'image.
export function addFireGlow(mat) {
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = function (shader, renderer) {
    if (prev) prev.call(this, shader, renderer);
    Object.assign(shader.uniforms, fireFieldU);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vFireW;')
      // Après les déformations de la géométrie (l'herbe couche ses brins dans
      // begin_vertex) et avant la projection : on capte la position monde
      // RÉELLE du sommet.
      .replace('#include <project_vertex>', /* glsl */ `
  #ifdef USE_INSTANCING
    vFireW = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xz;
  #else
    vFireW = (modelMatrix * vec4(transformed, 1.0)).xz;
  #endif
  #include <project_vertex>`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\n' + FIRE_GLOW_GLSL)
      .replace('#include <tonemapping_fragment>', /* glsl */ `
  vec4 fgF = fgFire(vFireW);
  gl_FragColor.rgb = gl_FragColor.rgb * (1.0 - 0.93 * fgF.a) + fgF.rgb;
#include <tonemapping_fragment>`);
  };
  // CLÉ DE CACHE. Piège mortel, déjà rencontré sur les matériaux de végétation
  // (voir makeBladeMat) : par défaut three.js identifie un programme par la
  // SOURCE de onBeforeCompile. On vient de la remplacer par la nôtre, identique
  // pour tous les matériaux qui passent ici — sans précaution, le sol et l'herbe
  // partageraient une seule compilation et le premier rendu imposerait son
  // shader à l'autre. On préserve donc la clé propre du matériau s'il en avait
  // une, sinon on reconstruit le comportement par défaut à partir de l'ANCIEN
  // onBeforeCompile (celui qui, lui, diffère bien d'un matériau à l'autre).
  const ownKey = Object.prototype.hasOwnProperty.call(mat, 'customProgramCacheKey')
    ? mat.customProgramCacheKey : null;
  const base = prev ? prev.toString() : mat.type;
  mat.customProgramCacheKey = ownKey ? () => `${ownKey.call(mat)}|fg` : () => `${base}|fg`;
  mat.needsUpdate = true;
}
