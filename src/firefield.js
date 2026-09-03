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

// 160 texels = 800 m de fenêtre, soit 400 m de demi-portée. Ce n'est pas un
// réglage de confort : les flammes volumétriques LISENT ce champ (flamevol.js),
// donc tout ce qui dépasse la fenêtre n'a plus de feu vertical du tout. La
// demi-portée doit donc rester supérieure à FLAME_DIST (380 m). En 128 texels
// elle valait 320 m et le brasier se serait décapité à mi-distance.
export const FIELD_N = 160;                 // texels par côté
export const FIELD_CELL = 5;                // m par texel — DOIT valoir CELL (fire.js)
const FIELD_SPAN = FIELD_N * FIELD_CELL;    // 800 m de fenêtre

// Hauteur de flamme maximale encodable dans le canal B (m). Au-delà la valeur
// sature : 30 m couvre le feu de cime le plus violent, avec ~0,12 m de pas.
export const FLAME_H_MAX = 30;

const data = new Uint8Array(FIELD_N * FIELD_N * 4);
// Marque les texels dont les canaux B/A (hauteur de flamme, altitude du sol)
// sont VRAIS, par opposition à ceux qu'on a seulement recopiés depuis un voisin
// (voir le halo dans fireFieldPut). Sans ce drapeau l'ordre de parcours des
// cellules déciderait qui écrase qui.
const own = new Uint8Array(FIELD_N * FIELD_N);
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
  // Décalage ACCUMULÉ du motif, en mètres. Surtout pas `vent × temps absolu` :
  // le cap du vent dérive en permanence, donc la vitesse apparente du motif
  // valait vent + temps × (dérive du cap) — un terme qui CROÎT linéairement avec
  // la durée de la partie. Au bout de quelques minutes la braise filait sur le
  // sol à toute allure, y compris par vent faible. En intégrant le déplacement
  // frame par frame, la vitesse apparente est exactement celle du vent, pour
  // toujours.
  uFireDrift: { value: new THREE.Vector2(0, 0) },
  uFireOn: { value: 0 },
  // --- Décodage des canaux B/A, lus uniquement par les flammes volumétriques ---
  // B = hauteur de flamme / FLAME_H_MAX. A = altitude du sol, ramenée dans
  // [0,1] sur l'étendue de relief RÉELLEMENT occupée par le foyer : l'échelle est
  // recalculée à chaque frame, donc les 8 bits servent toujours à plein et la
  // base des flammes ne quantifie pas visiblement, même sur un feu de montagne.
  uFireY0: { value: 0 },
  uFireYSpan: { value: 1 },
  uFlameHMax: { value: FLAME_H_MAX },
};

// Vitesse d'entraînement du motif de braise, en multiples du vecteur vent. Le
// vent du jeu vaut 0,3 à 0,95 : à 2,2 le motif file donc entre 0,7 et 2,1 m/s,
// ce qui se lit comme un souffle sans partir en course.
const DRIFT_SPEED = 2.2;

let fx0 = 0, fz0 = 0;   // indice de cellule du coin de la fenêtre
let wrote = 0, prevWrote = 0;

// Recentre la fenêtre sur le joueur et vide la carte. L'origine est calée sur la
// grille de cellules : le centre d'une cellule tombe alors exactement sur un
// centre de texel, donc l'interpolation bilinéaire relie proprement les voisines
// au lieu de baver d'un demi-texel.
// y0/ySpan : bornes d'altitude du sol sous le foyer, pour l'encodage du canal A.
export function fireFieldBegin(px, pz, y0 = 0, ySpan = 1) {
  fx0 = Math.floor(px / FIELD_CELL) - (FIELD_N >> 1);
  fz0 = Math.floor(pz / FIELD_CELL) - (FIELD_N >> 1);
  if (prevWrote > 0) { data.fill(0); own.fill(0); } // rien écrit avant → déjà propre
  wrote = 0;
  fireFieldU.uFireOrigin.value.set(fx0 * FIELD_CELL, fz0 * FIELD_CELL);
  fireFieldU.uFireY0.value = y0;
  fireFieldU.uFireYSpan.value = ySpan;
}

// fire : 0..1 combustion vive. glow : 0..1 rougeoiement des braises (cellule qui
// couve). On garde le MAXIMUM par texel : plusieurs cellules ne peuvent pas
// tomber sur le même texel (un texel = une cellule), mais la garde ne coûte
// rien et protège d'un éventuel désaccord FIELD_CELL / CELL.
//
// flameH / groundY (facultatifs) décrivent le RELIEF du front : hauteur de la
// langue et altitude de son pied. Ils ne servent qu'aux flammes volumétriques,
// qui reconstruisent tout le brasier à partir de ce seul champ.
//
// LE HALO, et pourquoi il ne porte QUE l'altitude. Les canaux sont lus en
// bilinéaire. Entre une cellule qui brûle (r = 1) et sa voisine intacte (r = 0),
// le champ descend sur 5 m : c'est la lisière, et elle est RENDUE. Si
// l'altitude du sol y tombait à zéro, le pied du front plongerait de tout
// l'intervalle de relief sur ces mêmes 5 m — le feu s'enfoncerait dans le sol.
// On la recopie donc dans les 8 voisins vides : la rampe de r se joue alors sur
// une altitude CONSTANTE, et la lisière reste posée.
//
// La HAUTEUR, elle, ne se recopie surtout pas — on l'a essayé, c'est ce qui
// creusait des carrés transparents en travers du brasier. Le raisonnement :
// chaque cellule ne dispose que d'une boîte de parcours taillée sur SA hauteur
// et celle de ses 8 voisines. Or un texel de halo porte la hauteur de la
// cellule qui l'a marqué, qui peut être à deux cases — une pinède de 20 m
// derrière une lisière d'herbe. L'interpolation réclamait alors chez la cellule
// d'herbe une colonne quatre fois plus haute que sa boîte, qui la tranchait
// net : un trou rectangulaire, à la maille exacte de l'automate. En laissant la
// hauteur retomber à zéro hors des cellules en feu, le maximum atteignable dans
// une cellule est exactement celui de son voisinage immédiat — donc toujours
// contenu — et le front s'abaisse en pointe sur ses derniers mètres, ce qui est
// par ailleurs ce que fait un vrai feu à sa lisière.
export function fireFieldPut(ix, iz, fire, glow, flameH, groundY) {
  const i = ix - fx0, j = iz - fz0;
  if (i < 0 || j < 0 || i >= FIELD_N || j >= FIELD_N) return;
  const t = j * FIELD_N + i;
  const o = t * 4;
  const f = fire > 0 ? Math.min(255, fire * 255) : 0;
  const g = glow > 0 ? Math.min(255, glow * 255) : 0;
  if (f > data[o]) data[o] = f;
  if (g > data[o + 1]) data[o + 1] = g;
  wrote++;
  if (flameH === undefined) return;
  const y0 = fireFieldU.uFireY0.value, ySpan = fireFieldU.uFireYSpan.value;
  const hb = Math.max(0, Math.min(255, (flameH / FLAME_H_MAX) * 255));
  const ha = Math.max(0, Math.min(255, ((groundY - y0) / ySpan) * 255));
  data[o + 2] = hb;
  data[o + 3] = ha;
  own[t] = 1;
  for (let dj = -1; dj <= 1; dj++) {
    const jj = j + dj;
    if (jj < 0 || jj >= FIELD_N) continue;
    for (let di = -1; di <= 1; di++) {
      const ii = i + di;
      if (ii < 0 || ii >= FIELD_N || (di === 0 && dj === 0)) continue;
      const tt = jj * FIELD_N + ii;
      if (own[tt]) continue;              // texel réel : il a ses propres valeurs
      data[tt * 4 + 3] = ha;              // altitude seulement — jamais la hauteur
    }
  }
}

// Pas de feu à l'écran = pas de téléversement. Sans cette garde, on poussait
// 64 ko de zéros au GPU à chaque frame d'une partie sans incendie. On téléverse
// une dernière fois après la frame qui vide la carte, pour ne pas laisser une
// nappe fantôme dans la texture.
// windX/windZ : vecteur vent DÉJÀ multiplié par sa force. dt sert à intégrer le
// déplacement du motif — voir uFireDrift.
export function fireFieldEnd(t, windX, windZ, dt) {
  if (wrote > 0 || prevWrote > 0) fireFieldTex.needsUpdate = true;
  prevWrote = wrote;
  fireFieldU.uFireTime.value = t;
  const d = fireFieldU.uFireDrift.value;
  d.x += windX * dt * DRIFT_SPEED;
  d.y += windZ * dt * DRIFT_SPEED;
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
uniform vec2 uFireDrift;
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
  // ADVECTION : le décalage s'applique en MÈTRES, avant la mise à l'échelle de
  // chaque octave. Il était appliqué APRÈS, avec un facteur différent par
  // octave : les trois échelles filaient donc à des vitesses différentes et le
  // motif se cisaillait au lieu d'être emporté. Ici tout le champ est transporté
  // d'un bloc, exactement comme une vraie braise poussée par le vent.
  vec2 w = wxz - uFireDrift;
  float n = fgNoise(w * 0.21) * 0.55
          + fgNoise(w * 0.72) * 0.30
          + fgNoise(w * 2.05) * 0.15;
  // Lisière : la rampe de 5 m du champ devient un front ondulé de ±2 m
  float fire = smoothstep(0.34, 0.74, fld.r * (0.55 + 0.95 * n));
  // Cœur marbré : plaques orange vif sur fond rouge sombre. Les valeurs restent
  // volontairement sous ~1.6 : au-delà, ACES désature les hautes lumières vers le
  // blanc et la nappe devient un voile laiteux que le bloom étale sur tout
  // l'écran. Le feu des références est un orange SATURÉ, seul le front tire au
  // jaune-blanc. C'est un contraste FORT entre braise sombre et cœur vif qui
  // fait lire du feu — un aplat orange moyen ne lit que comme du sable.
  float k = smoothstep(0.30, 1.05, fire * (0.42 + 0.95 * fgNoise(w * 0.55)));
  vec3 col = mix(vec3(0.62, 0.055, 0.006), vec3(1.5, 0.72, 0.16), k);
  // Grandes plaques (~18 m) : des pans entiers du foyer sont déjà consumés et
  // restent sombres pendant que d'autres flambent. Modulé sur la LUMIÈRE seule,
  // pas sur la couverture : ça n'entame ni la carbonisation ni le liseré.
  vec3 glow = col * fire * (0.42 + 0.85 * fgNoise(w * 0.055));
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
// `consumeH` (hauteur de touffe, en m) active en plus la CONSOMPTION : les
// lames se font manger par le feu au lieu d'être rasées d'un bloc. Réservé à la
// végétation en lames — le sol, lui, n'a rien à consumer.
export function addFireGlow(mat, { consumeH = 0 } = {}) {
  const prev = mat.onBeforeCompile;
  mat.onBeforeCompile = function (shader, renderer) {
    if (prev) prev.call(this, shader, renderer);
    Object.assign(shader.uniforms, fireFieldU);
    // La consommation lit le champ dans le VERTEX shader : il faut donc y
    // déclarer le sampler et l'origine de la fenêtre. Sans mipmap ni filtrage
    // anisotrope, une lecture de texture au sommet est bon marché.
    const consume = consumeH > 0 ? /* glsl */ `
    // CONSOMPTION PAR LE FEU. On échantillonne au PIED de la touffe (origine de
    // l'instance) et non au sommet courant : toute la touffe se consume d'un
    // même mouvement, sinon les brins se tordraient chacun de leur côté.
    #ifdef USE_INSTANCING
      vec2 fgIw = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xz;
    #else
      vec2 fgIw = (modelMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xz;
    #endif
    vec2 fgUv = (fgIw - uFireOrigin) / uFireSpan;
    float fgBurn = 0.0;
    if (uFireOn > 0.5 && fgUv == clamp(fgUv, 0.0, 1.0)) {
      vec4 fgFld = texture2D(uFireField, fgUv);
      // Le canal cendre entretient la consommation APRÈS le passage du front :
      // sans lui, les lames repousseraient derrière les flammes en attendant
      // que la cellule finisse de brûler.
      // Rampe AVANCÉE : la touffe commence à être fauchée dès que la cellule
      // s'allume et elle est enfouie à mi-embrasement, au lieu d'attendre que la
      // cellule soit à pleine puissance. Le volume de flamme d'une cellule qui
      // démarre est encore mince (couverture et hauteur montent avec c.lit), si
      // bien que les lames restaient debout et bien lisibles PENDANT que le feu
      // les traversait — on lisait des épis dressés au milieu du brasier.
      fgBurn = smoothstep(0.10, 0.45, max(fgFld.r, fgFld.g));
    }
    // Plafond de hauteur qui DESCEND : la touffe est fauchée puis enfouie. On
    // écrête au lieu de multiplier, parce que les touffes hors de portée sont
    // déjà enterrées avec un y NÉGATIF — les mettre à l'échelle les ferait
    // remonter, c'est-à-dire jaillir du sol au passage du feu.
    //
    // Le plafond part JUSTE au-dessus de la touffe, et non plus à quatre fois sa
    // hauteur. Avec 4×, les trois premiers quarts de la rampe ne coupaient
    // rigoureusement rien : la touffe restait à pleine taille jusqu'à ce que la
    // cellule atteigne 73 % d'embrasement, puis disparaissait d'un coup. Une
    // cellule en fin de vie, dont l'intensité redescend, repassait même sous le
    // seuil — et les épis se REDRESSAIENT au milieu du brasier. C'est ce qu'on
    // voyait : du blé debout, à pleine hauteur, dans les flammes.
    float fgCeil = mix(${(consumeH * 1.05).toFixed(4)}, ${(-consumeH * 0.12).toFixed(4)}, fgBurn);
    transformed.y = min(transformed.y, fgCeil);` : '';
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nvarying vec2 vFireW;${consumeH > 0
        ? '\nuniform sampler2D uFireField;\nuniform vec2 uFireOrigin;\nuniform float uFireSpan;\nuniform float uFireOn;' : ''}`)
      // Après les déformations de la géométrie (l'herbe couche ses brins dans
      // begin_vertex) et avant la projection : on capte la position monde
      // RÉELLE du sommet.
      .replace('#include <project_vertex>', /* glsl */ `${consume}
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
