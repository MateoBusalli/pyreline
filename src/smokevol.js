import * as THREE from 'three';
import { getNoise3D, NOISE_ROT_GLSL } from './noise3d.js';
import { sceneDepthU, SCENE_DEPTH_GLSL } from './volpass.js';
import { LEAF_SEE, LEAF_SEE_DEPTH } from './terrain.js';
import { FOG_RES } from './stylize.js';

// ===== Fumée volumétrique : imposteurs sphériques raymarchés =====
// Ce qui remplace les lobes polygonaux, et POURQUOI. Une bouffée en polygones a
// forcément une surface, donc une silhouette. On peut la dissoudre dans le
// shader, mais le fondu ne fait alors que SOULIGNER les arêtes : on obtenait des
// coquilles pâles anguleuses empilées autour d'une masse brune sans relief. Le
// problème est structurel — un volume ne se fabrique pas avec une peau.
//
// Ici chaque bouffée est un simple QUAD face caméra, et le fragment shader
// traverse une sphère de bruit 3D pour intégrer la densité le long du rayon. Il
// n'y a plus aucune surface : pas de silhouette, pas de facette, et la bordure
// est un vrai amincissement de matière. Ce n'est pas un sprite plat — la
// traversée donne de la profondeur réelle, correcte vue du dessus comme de côté.
//
// Et surtout, à chaque pas on relance trois sondes VERS LE SOLEIL pour mesurer
// l'épaisseur de fumée au-dessus. C'est cet auto-ombrage qui fait toute la
// différence : le dessus s'éclaire, le ventre reste noir, la bouffée bombe. Un
// aplat de fumée uniformément éclairé lit toujours comme du carton, quelle que
// soit sa géométrie.

// Uniforms partagés. L'éclairage est repris À LA MAIN (soleil, ciel, foyer) :
// on ne passe plus par le pipeline PBR de three.js, qui ne sait rien de la
// densité traversée et qui avait fini par cramer les volutes en blanc.
export const smokeVolU = {
  ...sceneDepthU,         // profondeur du décor : le rayon s'y arrête (volpass.js)
  // CAMÉRA HAUTE. Elle plane à ~30 m au-dessus du sol, en plein dans la hauteur
  // du panache : poussée par le vent, la colonne passait entre elle et le camion
  // et bouchait tout l'écran. Deux allègements, qui ne touchent pas à la fumée
  // vue de loin :
  //   uCamFade : la suie s'efface dans les premiers mètres devant l'objectif
  //              (x → y m) — on ne voit plus « l'intérieur » du panache ;
  //   uSee*    : comme le feuillage (LEAF_SEE, terrain.js), elle s'éclaircit à
  //              l'écran autour du véhicule, pour ce qui est DEVANT lui.
  uCamFade: { value: new THREE.Vector2(0, 0.01) },
  uSeeCar: { value: LEAF_SEE },
  uSeeRes: { value: FOG_RES },
  uSeeCarDepth: LEAF_SEE_DEPTH,
  uNoise3: { value: null },
  uTime: { value: 0 },
  uSunDir: { value: new THREE.Vector3(0.6, 0.7, 0.3) },   // vers le soleil
  uSunCol: { value: new THREE.Color(1, 0.92, 0.78) },
  uSkyCol: { value: new THREE.Color(0.34, 0.38, 0.44) },
  uFirePos: { value: new THREE.Vector3(0, -9999, 0) },
  uFireCol: { value: new THREE.Color(1, 0.42, 0.11) },
  uFireI: { value: 0 },
  // Réglages d'art. uAbsorb = opacité par mètre traversé, uShadow = dureté de
  // l'auto-ombrage, uSteps = qualité/coût (voir MAX_STEPS).
  uAbsorb: { value: 2.2 },
  uShadow: { value: 5.0 },
  uSteps: { value: 10 },
  // --- Turbulence en espace MONDE (voir dens) --------------------------------
  // uWScale : échelle du champ (m⁻¹). La texture cuit trois octaves à 4, 8 et 16
  // cellules par tuile : à 0.028 la tuile fait 36 m, donc des masses de 9 m, du
  // relief à 4,5 m et du grain à 2,2 m. Le calage est CRITIQUE, et dans le mauvais
  // sens de ce qu'on croit : trop grossier (une tuile de 55 m), le bruit est
  // quasi constant à l'échelle d'une bouffée de 10 m — il ne reste alors que le
  // profil radial, et on retombe exactement sur le ballon lisse qu'on cherchait à
  // supprimer. Il faut plusieurs motifs PAR bouffée pour que le bord se déchire.
  // uWDrift : décalage ACCUMULÉ, en unités de texture (tuilable, donc replié
  // modulo 1). Il transporte le champ à la vitesse moyenne de la colonne, sans
  // quoi les bouffées TRAVERSERAIENT un motif figé dans le monde — elles
  // auraient l'air de nager dedans.
  uWScale: { value: 0.028 },
  uWDrift: { value: new THREE.Vector3(0, 0, 0) },
};

const MAX_STEPS = 16;

const VERT = /* glsl */ `
in vec4 aSmoke;
out vec3 vCenter;
out vec3 vWorld;
out vec4 vSmoke;
out float vRadius;
// Coefficients de projection dont le fragment a besoin pour écrire une vraie
// profondeur (voir gl_FragDepth) : projectionMatrix ne lui est pas fournie.
out vec2 vProj;

void main() {
  // Centre et rayon du lobe, lus dans la matrice d'instance (échelle uniforme).
  vec3 c = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  float r = length(instanceMatrix[0].xyz);
  // Quad STRICTEMENT face caméra (et non plus cylindrique) : il ne sert qu'à
  // déclencher le raymarch, il doit couvrir la silhouette de la sphère quel que
  // soit l'angle. Marge de 6 % pour la tangente vue de près.
  vec3 toCam = cameraPosition - c;
  float dcam = length(toCam);

  // TAILLE DU QUAD — LE bug des « carrés transparents » dans le panache. Le plan
  // passe par le centre du lobe, mais la silhouette d'une sphère vue à la
  // distance d ne mesure PAS r sur ce plan : les rayons tangents divergent, et
  // le disque apparent y vaut r·d/√(d²−r²). À d = 3 r cela fait 1.06 r — la
  // valeur qui était codée en dur, et qui n'était donc juste qu'à cette
  // distance-là. À d = 2 r il faut déjà 1.15 r, à d = 1.3 r 1.56 r. Toute
  // bouffée plus proche que trois rayons — c'est-à-dire toutes les grosses, qui
  // font 10 à 25 m — était rognée par son propre quad. Et comme on rogne un
  // QUAD, la coupe est RECTILIGNE : d'où ces découpes droites en plein milieu
  // de la masse, d'autant plus voyantes qu'elles pivotent avec la caméra.
  //
  // CAMÉRA DANS LA BOUFFÉE. Sous ~1.35 r la tangente diverge, et de toute façon
  // le plan passerait derrière le plan proche : la bouffée disparaîtrait d'un
  // bloc alors qu'on devrait s'y retrouver noyé. On ramène donc le plan juste
  // devant l'œil et on l'étend à tout le cadre. Le raymarch, lui, est calculé en
  // MONDE : il ne change pas d'un iota, seule bouge la surface qui le déclenche.
  float qd = dcam;
  float halfE;
  vec3 f;
  if (dcam > r * 1.35) {
    f = toCam / dcam;
    halfE = r * dcam * inversesqrt(dcam * dcam - r * r) * 1.03;
  } else {
    // AXE DE L'ÉCRAN, et non plus direction du lobe — l'autre moitié du bug des
    // découpes droites. Ce plan doit couvrir tout le CADRE ; l'orienter face au
    // centre de la bouffée n'a de sens que tant qu'elle est devant nous. Une
    // bouffée qu'on traverse peut avoir son centre sur le côté, voire derrière :
    // le plan se retrouvait alors vu de biais, et sa trace à l'écran était un
    // simple LISERÉ oblique qui tranchait la masse en deux. On le prend donc
    // perpendiculaire à l'axe de vue, seule orientation qui couvre le cadre quel
    // que soit l'endroit où l'on se trouve dans la volute.
    f = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    qd = max(dcam, 0.5);
    // Diagonale du frustum à cette distance : couvre le cadre quel que soit le
    // roulis du repère rt/up, qui tourne librement autour de l'axe de vue.
    float tx = 1.0 / projectionMatrix[0][0];
    float ty = 1.0 / projectionMatrix[1][1];
    halfE = qd * sqrt(tx * tx + ty * ty) * 1.08;
  }
  vec3 upRef = abs(f.y) > 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 rt = normalize(cross(upRef, f));
  vec3 up = cross(f, rt);
  vec3 qc = cameraPosition - f * qd;
  vec3 wp = qc + (position.x * rt + position.y * up) * (halfE * 2.0);

  vCenter = c;
  vRadius = r;
  vWorld = wp;
  vSmoke = aSmoke;
  vProj = vec2(projectionMatrix[2][2], projectionMatrix[3][2]);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;

const FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;

uniform sampler3D uNoise3;
uniform float uTime;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyCol;
uniform vec3 uFirePos;
uniform vec3 uFireCol;
uniform float uFireI;
uniform float uAbsorb;
uniform float uShadow;
uniform int uSteps;
uniform float uWScale;
uniform vec3 uWDrift;
uniform vec2 uCamFade;
uniform vec4 uSeeCar;
uniform vec2 uSeeRes;
uniform float uSeeCarDepth;
${SCENE_DEPTH_GLSL}

in vec3 vCenter;
in vec3 vWorld;
in vec4 vSmoke;
in float vRadius;
in vec2 vProj;
out vec4 outColor;
${NOISE_ROT_GLSL}

// p : position MONDE. q : la même, ramenée dans la sphère unité du lobe.
//
// LE BRUIT EST LU EN ESPACE MONDE, et c'est tout le sujet des « gros ronds ».
// Tant qu'il était lu dans le repère du lobe (q × 0.55) avec un décalage TIRÉ AU
// SORT par instance, chaque bouffée portait son propre motif : deux voisines
// avaient beau se chevaucher, leurs turbulences étaient étrangères l'une à
// l'autre, et la seule chose qu'elles partageaient était leur enveloppe
// sphérique. L'œil ne voyait donc que ça — des ballons. En lisant un champ
// COMMUN, deux bouffées voisines s'érodent et s'épaississent aux MÊMES endroits
// du monde : elles fusionnent en une masse unique, et les creux du champ
// deviennent le relief du panache au lieu d'être les joints entre des objets.
// C'est le principe qui fait déjà tenir le mur de feu (flamevol.js).
//
// thr : seuil de densité. Il MONTE avec l'âge (vSmoke.z), ce qui érode la
// bouffée de l'intérieur : elle se déchire en filaments avant de s'éteindre, au
// lieu de pâlir uniformément comme un fantôme. C'est ce qui supprime le « pop »
// de fin de vie — au seuil maximal il ne reste rigoureusement rien à afficher,
// la disparition est donc atteinte en douceur et non tranchée par un timer.
float dens(vec3 p, vec3 q, float thr) {
  float rr = dot(q, q);
  if (rr > 1.0) return 0.0;
  // L'enveloppe sphérique ne MULTIPLIE plus la densité — un dégradé radial, si
  // doux soit-il, dessine toujours un ballon. Elle S'ADDITIONNE au bruit, et
  // c'est la SOMME qui est seuillée : la surface d'iso-densité est alors déplacée
  // par le champ au lieu d'être bornée par la sphère.
  //
  // L'équilibre des deux termes est tout le sujet, et il n'a de sens QUE parce
  // que le bruit a été étalé sur toute sa dynamique (voir noise3d.js) : forme et
  // champ pèsent exactement le même poids (1.70), donc le bord de la bouffée se
  // retrouve n'importe où entre 0,53 et 0,96 du rayon SELON LE CHAMP. Comme
  // celui-ci est commun à tout le monde, deux bouffées voisines gonflent et se
  // creusent aux mêmes endroits — la masse est continue, et ce qu'on prenait
  // pour la silhouette d'un ballon n'a plus lieu d'exister. La rampe radiale
  // s'étale d'ailleurs sur les 70 % extérieurs du rayon, et non sur une mince
  // couronne : c'est ce qui laisse au champ la place de la déformer.
  //
  // Le seuil pèse 2.4 : à sa valeur maximale de fin de vie (1.02, voir
  // _updateSmoke) il dépasse le maximum atteignable par la somme, donc il ne
  // reste RIEN à l'instant du recyclage. Aucune bouffée ne peut disparaître en
  // plein corps.
  float shape = smoothstep(1.0, 0.30, sqrt(rr));
  float n = texture(uNoise3, NOISE_ROT * (p * uWScale) + uWDrift).r;
  return clamp((shape + n) * 1.70 - 1.080 - thr * 2.4, 0.0, 1.0);
}

void main() {
  vec3 ro = cameraPosition;
  vec3 rd = normalize(vWorld - ro);
  // Intersection rayon / sphère : bornes exactes du parcours, donc aucun pas
  // gaspillé dans le vide autour du lobe.
  vec3 oc = ro - vCenter;
  float b = dot(oc, rd);
  float cc = dot(oc, oc) - vRadius * vRadius;
  float h = b * b - cc;
  if (h < 0.0) discard;
  h = sqrt(h);
  float t0 = max(-b - h, 0.0);
  float t1 = min(-b + h, pyrSceneT(rd)); // arrêt sur le décor (volpass.js)
  if (t1 <= t0) discard;

  float steps = float(uSteps);
  float dt = (t1 - t0) / steps;
  // Suie : presque noire à la source, grise en vieillissant (vSmoke.w = âge).
  vec3 albedo = mix(vec3(0.055, 0.048, 0.042), vec3(0.46, 0.43, 0.40), vSmoke.w);
  // Érosion de dilution (voir dens), plus un filet de variation par bouffée : le
  // champ étant désormais commun, deux lobes exactement superposés seraient sans
  // cela rigoureusement identiques.
  float thr = 0.30 + vSmoke.z + (vSmoke.y - 0.5) * 0.05;
  // Pas de sondage vers le soleil : un décalage de 22 % de rayon, en mètres.
  vec3 sunStep = uSunDir * vRadius;

  vec4 acc = vec4(0.0);
  // Départ décalé PAR PIXEL et non au demi-pas : à pas fixe, chaque pas est une
  // coquille sphérique centrée sur l'œil, et la bouffée se débite en petites
  // facettes planes à arêtes vives — visibles surtout quand on traverse le
  // panache. Le décalage disperse ce banding en un grain que rien ne fait
  // ressortir.
  float jit = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float t = t0 + dt * jit;
  // Trouée autour du véhicule à l'écran (calculée une fois par pixel)
  float seeK = 1.0;
  if (uSeeCar.z > 0.0 && uSeeRes.y > 0.5) {
    vec2 sd = gl_FragCoord.xy / uSeeRes - uSeeCar.xy;
    sd.x *= uSeeRes.x / uSeeRes.y;
    seeK = mix(0.08, 1.0, smoothstep(uSeeCar.z, uSeeCar.w * 1.6, length(sd)));
  }
  for (int i = 0; i < ${MAX_STEPS}; i++) {
    if (float(i) >= steps) break;
    vec3 p = ro + rd * t;
    vec3 q = (p - vCenter) / vRadius;
    float d = dens(p, q, thr);
    // Le seuil épargne l'auto-ombrage sur tous les pas quasi vides — c'est-à-dire
    // la majorité, sur le pourtour du lobe. C'est LA garde de perf du shader.
    if (d > 0.004) {
      // Trois sondes vers le soleil, de plus en plus loin et de moins en moins
      // pesées : une mesure grossière de l'épaisseur au-dessus, suffisante pour
      // que le panache se sculpte.
      float sh = dens(p + sunStep * 0.22, q + uSunDir * 0.22, thr)
               + dens(p + sunStep * 0.48, q + uSunDir * 0.48, thr) * 0.70
               + dens(p + sunStep * 0.82, q + uSunDir * 0.82, thr) * 0.45;
      float light = exp(-sh * uShadow);
      vec3 col = albedo * (uSkyCol + uSunCol * light);
      // Rougeoiement du foyer par en dessous. Il porte surtout là où le soleil
      // n'arrive PAS : c'est le ventre du panache qui s'embrase, pas son dos.
      float fd2 = dot(p - uFirePos, p - uFirePos);
      col += uFireCol * (uFireI / (1.0 + fd2 * 0.004)) * (0.28 + 0.72 * (1.0 - light));
      float a = clamp(d * dt * uAbsorb, 0.0, 1.0);
      a *= smoothstep(uCamFade.x, uCamFade.y, t);
      if (t < uSeeCarDepth) a *= seeK;
      acc.rgb += (1.0 - acc.a) * col * a;
      acc.a += (1.0 - acc.a) * a;
      if (acc.a > 0.985) break;   // le fond est masqué : inutile de continuer
    }
    t += dt;
  }

  float fade = vSmoke.x;
  // PROFONDEUR RÉELLE DE LA MATIÈRE, et non plus celle du quad. Le quad est un
  // plan posé sur le CENTRE du lobe : c'est cette distance-là que le test de
  // profondeur comparait au décor. Une bouffée basse a donc son plan à demi
  // enfoncé dans le relief, et toute la moitié qui passe sous le sol se faisait
  // rejeter — d'où des morceaux de fumée tranchés au carré juste au-dessus de
  // l'horizon. On écrit la profondeur d'ENTRÉE dans la sphère : tout ce que la
  // bouffée enveloppe est ainsi derrière elle, et seul ce qui la précède
  // vraiment l'occulte. Prendre la première suie rencontrée laissait au
  // contraire les objets pris dans la volute passer devant, et on lisait leur
  // silhouette au travers.
  float vz = (viewMatrix * vec4(ro + rd * t0, 1.0)).z;
  gl_FragDepth = clamp((vProj.x * vz + vProj.y) / -vz * 0.5 + 0.5, 0.0, 1.0);
  // Sortie PRÉMULTIPLIÉE : c'est la forme naturelle d'un raymarch (la couleur
  // est déjà pondérée par l'opacité qu'elle a accumulée), et c'est ce que le
  // blending du matériau attend.
  outColor = vec4(acc.rgb * fade, acc.a * fade);
}`;

export function makeSmokeVolMaterial() {
  if (!smokeVolU.uNoise3.value) smokeVolU.uNoise3.value = getNoise3D();
  return new THREE.ShaderMaterial({
    uniforms: smokeVolU,
    vertexShader: VERT,
    fragmentShader: FRAG,
    glslVersion: THREE.GLSL3,   // sampler3D exige GLSL ES 3.00
    transparent: true,
    depthWrite: false,
    // Alpha PRÉMULTIPLIÉ : src déjà pondéré, on n'ajoute donc pas de facteur
    // SrcAlpha côté source. Le blending standard doublerait la pondération et
    // délaverait la fumée.
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    side: THREE.DoubleSide,
  });
}
