import * as THREE from 'three';
import { getNoise3D, NOISE_ROT_GLSL } from './noise3d.js';
import { fireFieldU, FIELD_CELL, FIELD_N } from './firefield.js';
import { sceneDepthU, SCENE_DEPTH_GLSL } from './volpass.js';

// ===== Le MUR de feu : un seul volume continu, découpé en fenêtres =====
//
// Ce qui remplace les ellipsoïdes par flamme, et POURQUOI. Tant que chaque
// flamme est un objet — une carte, puis une ellipsoïde — le brasier reste une
// COLLECTION. On peut souder les turbulences en lisant le bruit en espace monde
// (c'était déjà le cas), ça ne change rien au fond : l'ENVELOPPE, elle, reste
// par instance. Chaque langue garde donc son propre contour, sa propre hauteur,
// son propre pincement, et l'œil recompte les objets. C'est structurel : aucun
// réglage de bruit ne fera un mur avec des bosses juxtaposées.
//
// Ici il n'y a plus qu'UNE SEULE fonction de densité, définie partout dans le
// monde :
//
//     feu(x, y, z) = couverture(champ2D(x, z))     ← où ça brûle, et à quel point
//                  × profil((y - sol) / hauteur)   ← la forme verticale de la nappe
//                  × érosion(bruit3D(x, y, z))     ← les langues qui se détachent
//
// Tout vient du champ de feu (firefield.js) : couverture, hauteur de flamme et
// altitude du pied sont trois canaux d'une texture INTERPOLÉE. Deux cellules
// voisines pleines donnent donc une couverture qui vaut 1 sur toute leur
// frontière — la matière est continue par construction, il n'y a plus de bord à
// raccorder. C'est exactement le principe qui avait réglé la nappe au sol,
// étendu à la troisième dimension.
//
// Les instances ne sont plus alors que des BOÎTES DE PARCOURS : elles disent au
// raymarch où il vaut la peine de chercher de la matière (au-dessus des cellules
// qui brûlent, et nulle part ailleurs). Elles n'ont aucune apparence propre — on
// pourrait les remplacer par n'importe quel découpage, le brasier serait
// pixel pour pixel le même. C'est l'accélérateur, pas le modèle.
//
// PARTITION EXACTE. Chaque boîte n'intègre que les échantillons tombant dans SA
// colonne verticale — les boîtes pavent donc le plan sans trou ni recouvrement,
// et la somme de toutes vaut rigoureusement le raymarch du volume global. C'est
// indispensable parce que « over » n'est ni idempotent ni commutatif : intégrer
// deux fois le même segment le rendrait deux fois plus opaque, et deux boîtes
// qui se partagent un rayon doivent être dessinées dans le bon ordre — ce qu'un
// tri par objet ne sait pas garantir.
//
// Pas d'auto-ombrage : une flamme ÉMET. Une lecture de champ et une de bruit par
// pas, rien d'autre.

export const flameVolU = {
  ...fireFieldU,          // champ de feu partagé (couverture, hauteur, sol)
  ...sceneDepthU,         // profondeur du décor : le rayon s'y arrête (volpass.js)
  uNoise3: { value: null },
  uTime: { value: 0 },
  // Échelle du champ de turbulence (m⁻¹). 1/0.062 ≈ 16 m de tuile, donc des
  // motifs de 4, 2 et 1 m. C'est calé sur le PAS du raymarch, pas sur le goût :
  // à 0.085 les motifs les plus fins mesuraient 0,7 m pour un pas de 1,2 m, soit
  // deux fois trop fins pour être échantillonnés. Le décalage par pixel
  // transformait alors fidèlement cet aliasing en NEIGE colorée sur tout le
  // front. Une turbulence qu'on ne sait pas échantillonner ne donne pas du
  // détail, elle donne du bruit.
  uScale: { value: 0.062 },
  // Vitesse de montée des langues (m/s). POSÉE À CHAQUE FRAME PAR LE CPU en
  // fonction du vent (voir FLAME_RISE dans fire.js) : c'est le principal levier
  // de vivacité du brasier, et un feu poussé doit visiblement s'emballer.
  uRise: { value: 5.0 },
  // Décalage ACCUMULÉ du champ, en unités de texture (elle est tuilable, donc on
  // le replie modulo 1 : aucune dérive numérique, même après des heures). Surtout
  // pas `vent × temps absolu` : le cap du vent dérivant sans cesse, la vitesse
  // apparente du motif se mettait à croître avec la durée de la partie.
  uDrift: { value: new THREE.Vector3(0, 0, 0) },
  // Pencher du front sous le vent, en MÈTRES au sommet de la flamme. Le pied
  // reste planté, la crête part sous le vent : c'est ce qui donne au mur son
  // inclinaison. Il ne vit que dans la LECTURE du champ — les boîtes, elles,
  // restent verticales et de la taille exacte de leur cellule.
  uLean: { value: new THREE.Vector2(0, 0) },
  // uAbsorb : opacité par mètre traversé — c'est elle qui décide si le feu
  // OCCULTE le décor. uGlow : surbrillance de l'émission au-delà de la
  // couverture, ce qui garde l'éclat et le bloom.
  // 4.5 : une flamme est OPAQUE. À 3.0 on distinguait encore les touffes de blé
  // et les troncs au travers du front, ce qui trahissait immédiatement le
  // volume et le faisait lire comme un voile coloré plutôt que comme du feu.
  // C'est l'opacité par mètre, donc elle joue surtout sur les parties minces —
  // le cœur du brasier saturait déjà.
  uAbsorb: { value: 4.5 },
  // La surbrillance est bornée par ce que le tone mapping sait encore TEINTER.
  // Le mur est un volume profond : vu de flanc, un rayon traverse des dizaines
  // de mètres de matière et sature son alpha, si bien que chaque pixel finit à
  // la couleur maximale du dégradé. À 1.55 × 1.25 = 1.94 en linéaire, ACES
  // désature ces hautes lumières vers le blanc et le bloom achève d'étaler la
  // bouillie : on obtenait un mur BLANC, sans dégradé ni langues lisibles. Sous
  // ~1.5 la teinte tient, et seul le cœur part au blanc — ce qu'on veut.
  uGlow: { value: 1.05 },
  // PAS DU RAYMARCH, en mètres — et non plus un NOMBRE de pas. La différence
  // n'est pas cosmétique : un nombre de pas fixe par boîte donne à chacune sa
  // propre grille d'échantillonnage, calée sur ses propres bornes d'entrée et de
  // sortie. Deux cellules voisines intégraient donc la même matière en des
  // points différents, et leurs erreurs de quadrature ne se ressemblaient pas :
  // on lisait un DAMIER de 5 m en travers du brasier, exactement la maille de
  // l'automate. Avec un pas fixe en mètres, calé sur une grille globale le long
  // du rayon (voir tStart), toutes les boîtes échantillonnent aux MÊMES points —
  // leur somme est rigoureusement l'intégrale qu'aurait donnée un unique
  // raymarch traversant tout le brasier.
  uStepM: { value: 0.85 },
};

const MAX_STEPS = 28;

const VERT = /* glsl */ `
in vec2 aCell;           // centre XZ de la cellule possédée par cette boîte
out vec3 vCenter;
out vec3 vRad;
out vec3 vWorld;
out vec2 vCell;
// Les deux seuls coefficients de la projection dont le fragment a besoin pour
// convertir une profondeur de vue en profondeur de tampon (voir gl_FragDepth).
// On les passe en varying parce que projectionMatrix n'est pas fournie au
// fragment shader ; ils sont constants, l'interpolation est donc exacte.
out vec2 vProj;

void main() {
  // Centre et DEMI-EXTENSIONS de la boîte, lus dans la matrice d'instance.
  vec3 c = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  vec3 rad = vec3(length(instanceMatrix[0].xyz),
                  length(instanceMatrix[1].xyz),
                  length(instanceMatrix[2].xyz));

  // Quad face caméra taillé sur la SILHOUETTE EXACTE de la boîte.
  //
  // Il couvrait la sphère englobante, et c'était le premier poste de coût du
  // brasier. Une boîte de 5 × 9,5 × 5 m a une sphère de 11,8 m de diamètre :
  // le carré qui l'enferme fait 139 m² là où la silhouette réelle en couvre 47
  // de flanc et 25 vue du dessus. Trois à cinq fois trop de fragments, chacun
  // payant l'intersection rayon/boîte avant d'être rejeté — et comme le shader
  // fait des discard et écrit gl_FragDepth, aucun rejet précoce ne vient les
  // rattraper. Multiplié par le millier de boîtes d'un grand foyer, c'est
  // l'essentiel du surdessin.
  //
  // On projette donc les HUIT COINS sur le plan du quad et on prend l'étendue
  // max selon chaque axe. C'est exact, ça tient en huit produits scalaires au
  // sommet, et le quad devient RECTANGULAIRE : une boîte deux fois plus haute
  // que large ne paie plus le carré qui la circonscrit.
  float r = length(rad);
  vec3 toCam = cameraPosition - c;
  float dcam = length(toCam);

  float qd = dcam;
  vec3 f;
  bool tight;
  if (dcam > r * 1.35) {
    f = toCam / dcam;
    tight = true;
  } else {
    // Trop près (ou dedans) : des coins passent derrière le plan et la
    // projection diverge. On ramène le plan devant l'œil et on l'étend à tout
    // le cadre — le raymarch, lui, est calculé en MONDE, il ne change pas d'un
    // iota. Le plan est pris perpendiculaire à l'AXE DE VUE et non face au
    // centre de la boîte : celle-ci peut être sur le côté quand on la traverse,
    // et un plan vu de biais ne couvre plus le cadre mais y laisse une simple
    // trace oblique.
    f = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    qd = max(dcam, 0.5);
    tight = false;
  }
  vec3 upRef = abs(f.y) > 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 rt = normalize(cross(upRef, f));
  vec3 up = cross(f, rt);
  vec3 qc = cameraPosition - f * qd;

  vec2 half2;
  if (tight) {
    vec3 fwd = -f;               // de l'œil vers la boîte
    half2 = vec2(0.0);
    for (int i = 0; i < 8; i++) {
      vec3 sgn = vec3(float((i & 1) * 2 - 1), float(((i >> 1) & 1) * 2 - 1), float(((i >> 2) & 1) * 2 - 1));
      vec3 d = c + rad * sgn - cameraPosition;
      // Facteur de perspective du coin ramené sur le plan du quad. Les termes
      // en fwd s'annulent (rt et up lui sont orthogonaux), il ne reste que la
      // projection latérale mise à l'échelle.
      float k = qd / max(dot(d, fwd), 1e-3);
      half2 = max(half2, abs(vec2(dot(d, rt), dot(d, up))) * k);
    }
    half2 *= 1.02;               // marge de sécurité contre l'arrondi
  } else {
    float tx = 1.0 / projectionMatrix[0][0];
    float ty = 1.0 / projectionMatrix[1][1];
    half2 = vec2(qd * sqrt(tx * tx + ty * ty) * 1.08);
  }
  vec3 wp = qc + position.x * rt * (half2.x * 2.0) + position.y * up * (half2.y * 2.0);

  vCenter = c;
  vRad = rad;
  vWorld = wp;
  vCell = aCell;
  vProj = vec2(projectionMatrix[2][2], projectionMatrix[3][2]);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;

const FRAG = /* glsl */ `
precision highp float;
precision highp sampler3D;

uniform sampler3D uNoise3;
uniform sampler2D uFireField;
uniform vec2 uFireOrigin;
uniform float uFireSpan;
uniform float uFireY0;
uniform float uFireYSpan;
uniform float uFlameHMax;
uniform float uScale;
uniform vec3 uDrift;
uniform vec2 uLean;
uniform float uAbsorb;
uniform float uGlow;
uniform float uStepM;
${SCENE_DEPTH_GLSL}

in vec3 vCenter;
in vec3 vRad;
in vec3 vWorld;
in vec2 vCell;
in vec2 vProj;
out vec4 outColor;

const float HALF_CELL = ${(FIELD_CELL * 0.5).toFixed(4)};
const float FIELD_N = ${FIELD_N.toFixed(1)};
${NOISE_ROT_GLSL}

// LECTURE LISSÉE DU CHAMP — et c'est elle qui a fait tomber le GAUFRIER.
//
// L'interpolation bilinéaire du matériel est continue, mais sa PENTE saute à
// chaque frontière de texel : la surface reconstruite est un patchwork de
// paraboloïdes recollés, avec un pli sur chaque arête de la grille. Tant qu'on
// affiche la valeur telle quelle, ça ne se voit pas. Mais tout ce que le mur en
// tire — la couverture, la hauteur, l'altitude du pied — passe ensuite par des
// fonctions RAIDES (un seuil d'érosion multiplié par cinq), et une fonction
// raide transforme un pli de pente en arête franche. On lisait donc un gaufrier
// parfait à la maille de l'automate : des tuiles de 5 m séparées de crêtes
// claires, sur tout le brasier vu de haut.
//
// La parade est classique et gratuite : on adoucit la FRACTION de texel avec un
// smoothstep avant de laisser le matériel interpoler. La reconstruction devient
// C1 — plus aucune arête — pour quelques opérations arithmétiques et pas une
// seule lecture de texture de plus. (Un vrai bicubique coûterait seize lectures
// pour un gain invisible ici.)
vec4 fieldAt(vec2 wxz) {
  vec2 t = (wxz - uFireOrigin) / uFireSpan * FIELD_N - 0.5;
  vec2 i = floor(t), f = fract(t);
  f = f * f * (3.0 - 2.0 * f);
  return texture(uFireField, (i + 0.5 + f) / FIELD_N);
}

void main() {
  vec3 ro = cameraPosition;
  vec3 rd = normalize(vWorld - ro);
  // Intersection rayon / boîte alignée (méthode des dalles) : bornes exactes du
  // parcours, donc aucun pas gaspillé au-dessus ou à côté de la cellule.
  // Le rayon peut être rigoureusement parallèle à une dalle : on plancher la
  // pente en gardant son signe, ce qui donne un t hors de portée plutôt qu'un
  // inf ou un NaN. Le tri min/max qui suit fait le reste.
  vec3 mag = max(abs(rd), vec3(1e-6));
  vec3 inv = vec3(rd.x < 0.0 ? -1.0 : 1.0, rd.y < 0.0 ? -1.0 : 1.0, rd.z < 0.0 ? -1.0 : 1.0) / mag;
  vec3 ta = (vCenter - vRad - ro) * inv;
  vec3 tb = (vCenter + vRad - ro) * inv;
  vec3 tmin = min(ta, tb), tmax = max(ta, tb);
  float t0 = max(max(tmin.x, tmin.y), max(tmin.z, 0.0));
  float t1 = min(tmax.x, min(tmax.y, tmax.z));
  // Le rayon s'arrête sur le décor : un camion plongé dans le brasier n'est
  // plus recouvert par les flammes qui brûlent DERRIÈRE lui. SAUF au ras du
  // sol : l'herbe, le blé, les buissons bas sont ce qui BRÛLE, ils sont dans le
  // feu et non devant. S'arrêter sur leurs lames effaçait presque toute la
  // nappe, et entièrement les flammes basses d'un contre-feu - la traînée du
  // pick-up n'était plus qu'une lueur. Sous 1,3 m du pied du feu, le rayon
  // continue donc jusqu'au sol.
  {
    float tSc = pyrSceneT(rd);
    if (tSc < t1) {
      vec3 ps = ro + rd * tSc;
      float gy = uFireY0 + fieldAt(ps.xz).a * uFireYSpan;
      if (ps.y < gy + 1.3 && rd.y < -0.05) tSc = max(tSc, (gy - ro.y) / rd.y);
    }
    t1 = min(t1, tSc);
  }
  if (t1 <= t0) discard;

  // Grille d'échantillonnage GLOBALE : les t sont des multiples du pas, comptés
  // depuis la caméra. Comme le rayon est le même pour toutes les boîtes de ce
  // pixel, elles tombent toutes sur les mêmes points du monde (voir uStepM).
  //
  // DÉCALAGE PAR PIXEL. Une grille identique sur tout l'écran fait de chaque pas
  // une coquille sphérique centrée sur l'œil : le mur se débitait en PLAQUES
  // planes à arêtes vives, l'artefact classique du raymarch à pas fixe. On
  // décale la grille d'une fraction tirée du pixel — donc constante le long du
  // rayon, ce qui préserve intégralement l'accord entre boîtes voisines — et le
  // banding se disperse en un grain fin que le bloom absorbe.
  //
  // Le pas s'élargit plutôt que de TRONQUER : une traversée plus longue que
  // MAX_STEPS × uStepM s'arrêtait au milieu du volume, et comme la longueur de
  // traversée est propre à chaque boîte, la coupure dessinait un rectangle à la
  // maille de l'automate. Le cas ne se présente que sur les boîtes de feu de
  // cime prises en enfilade, et l'élargissement y reste marginal (~3 %).
  float dt = max(uStepM, (t1 - t0) / float(${MAX_STEPS}));
  float jit = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float t = (ceil(t0 / dt - jit) + jit) * dt;

  vec4 acc = vec4(0.0);
  for (int i = 0; i < ${MAX_STEPS}; i++) {
    if (t >= t1) break;
    vec3 p = ro + rd * t;
    // DÉ-PENCHEMENT. La colonne de feu de la cellule (x,z) occupe, à la hauteur
    // relative k, la position (x,z) + vent·k. On remonte donc à la colonne
    // d'origine avant de lire la couverture : le mur se penche sans que rien ne
    // bouge dans le champ.
    //
    // k est lu à la VERTICALE de p, dans le champ, et surtout PAS déduit des
    // bornes de la boîte : deux boîtes voisines n'ont ni la même base ni la même
    // hauteur, elles auraient donc dé-penché le même point du monde
    // différemment. Leurs partitions ne se seraient plus recollées, et on aurait
    // eu des coutures — de la matière comptée deux fois d'un côté, oubliée de
    // l'autre. Ici k ne dépend QUE de p : toutes les boîtes s'accordent, et
    // c'est la seule chose qui compte. Que le pencher soit approximatif à
    // l'aplomb du sol intact (le champ n'y porte pas de hauteur, k y sature à 1)
    // n'a aucune conséquence : c'est deux mètres au-delà de la lisière.
    vec4 f0 = fieldAt(p.xz);
    float k = clamp((p.y - (uFireY0 + f0.a * uFireYSpan)) / max(f0.b * uFlameHMax, 0.4), 0.0, 1.0);
    vec2 s = p.xz - uLean * k;
    // PARTITION SUR LA COLONNE DU MONDE, et surtout pas sur la colonne SOURCE.
    // La nuance a l'air infime et c'est pourtant elle qui dessinait un
    // quadrillage en travers du brasier.
    //
    // En partitionnant sur la position dé-penchée, une cellule possédait sa
    // colonne PENCHÉE : les
    // boîtes se recouvraient alors sur une bande large du pencher, et dans cette
    // bande deux boîtes se partageaient le même rayon — l'amont en haut, l'aval
    // en bas. Or « over » n'est pas commutatif : il aurait fallu les dessiner de
    // la plus lointaine à la plus proche, ce que le tri par centre de cellule ne
    // pouvait pas garantir (en vue plongeante, deux cellules voisines sont à la
    // même distance, l'ordre était donc tiré au sort). D'où une couture claire
    // sur chaque frontière perpendiculaire au vent, tous les 5 m.
    //
    // En partitionnant sur la position du monde, chaque cellule possède sa
    // colonne VERTICALE :
    // les boîtes pavent le plan exactement, sans le moindre recouvrement, et un
    // rayon plongeant n'en traverse qu'une. Le pencher, lui, ne vit plus que
    // dans la lecture du champ — c'est-à-dire là où il n'a aucun effet de bord.
    // Bonus : les boîtes retrouvent la largeur exacte de leur cellule, donc
    // moins de surdessin qu'avant.
    // PLUS DE TEST DE PARTITION ICI : il faisait double emploi.
    //
    // Depuis que les boîtes font EXACTEMENT la taille de leur cellule,
    // l'intersection rayon/boîte calculée plus haut garantit déjà que p.xz est
    // dans la cellule. Le test explicite exprimait la MÊME frontière par un
    // calcul différent — la méthode des dalles d'un côté, une distance au centre
    // de l'autre — et deux évaluations flottantes du même plan ne s'accordent
    // pas au dernier bit : un échantillon tombant pile sur une arête pouvait
    // être rejeté par les DEUX boîtes voisines à la fois. C'est un vrai risque
    // de fente, et le test ne servait plus à rien : on le retire.
    //
    // NB : ça n'a PAS suffi à supprimer le gaufrier de 5 m visible en vue
    // plongeante — voir le journal d'élimination en tête de fichier.
    {
      vec4 fld = fieldAt(s);
      // Sortie rapide sur les colonnes froides : c'est la garde de perf du
      // shader, elle épargne la lecture de bruit sur la majorité des pas. Le
      // seuil est calé sur le pied de la rampe de couverture ci-dessous, donc
      // il ne rejette rigoureusement rien qui aurait été visible.
      if (fld.r > 0.07) {
        // Le pied ne descend jamais sous le plancher de la boîte : l'altitude
        // est interpolée elle aussi, elle peut donc plonger vers une voisine
        // d'aval. Mieux vaut une colonne remontée de quelques décimètres qu'un
        // pied tranché — et c'est le pied qui porte toute la matière.
        float ground = max(uFireY0 + fld.a * uFireYSpan, vCenter.y - vRad.y);
        // La hauteur est en outre BRIDÉE par le plafond de la boîte. Le CPU la
        // dimensionne déjà sur le voisinage, donc la bride ne mord presque
        // jamais ; quand elle mord, la colonne se raccourcit et s'éteint en
        // pointe sur le plafond, au lieu d'y être tranchée net. Une pente douce
        // plutôt qu'une arête : c'est tout ce qu'on lui demande.
        float H = clamp(fld.b * uFlameHMax, 0.4, max(vCenter.y + vRad.y - ground, 0.4));
        float hy = (p.y - ground) / H;
        if (hy > 0.0 && hy < 1.0) {
          float n = texture(uNoise3, NOISE_ROT * (p * uScale) + uDrift).r;
          // COUVERTURE : toute la forme horizontale du mur, et rien d'autre. Le
          // champ vaut 1 partout entre deux cellules pleines (interpolation
          // bilinéaire) → la nappe est PLEINE, sans couture ; il ne redescend
          // qu'au périmètre du foyer, sur un texel, ce qui donne la lisière.
          // Elle est DÉCHIRÉE par le bruit, exactement comme celle de la nappe
          // au sol (voir fgFire dans firefield.js) : sans ça, la rampe de 5 m du
          // champ dessine le contour des cellules en feu, et le périmètre du
          // foyer devient un escalier à la maille de l'automate.
          float cov = smoothstep(0.16, 0.58, fld.r * (0.62 + 0.80 * n));
          // Profil vertical : plein au pied, qui s'amincit vers la crête.
          float prof = smoothstep(0.0, 0.07, hy) * (1.0 - 0.55 * hy * hy);
          // Seuil qui MONTE avec la hauteur : le pied est plein, le sommet ne
          // survit que là où le bruit est fort — ce sont les langues qui se
          // détachent du mur. C'est une érosion de MATIÈRE, pas une découpe
          // d'alpha : de près on voit l'épaisseur du front, pas un contour.
          //
          // La rampe part SOUS zéro et monte plus fort : le tiers inférieur du
          // mur ne subit plus d'érosion du tout (il est plein), et tout le
          // déchirement est reporté sur la moitié haute, là où il fait des
          // langues. L'ancienne rampe mordait dès le pied — c'est de là que
          // venait la transparence du front, pas de l'absorption.
          float dens = cov * prof * clamp((n - (hy * 1.02 - 0.06)) * 5.0, 0.0, 1.0);
          if (dens > 0.004) {
            // Rampe de température : cœur blanc-jaune au pied, orange à
            // mi-hauteur, rouge sombre à la crête qui s'éteint. C'est l'ÉCART
            // entre les deux qui donne du relief — un mur uniformément brillant
            // se noie dans le fond, aussi vif soit-il.
            vec3 col = mix(vec3(1.38, 0.86, 0.28), vec3(0.98, 0.24, 0.03), smoothstep(0.0, 0.38, hy));
            col = mix(col, vec3(0.58, 0.07, 0.01), smoothstep(0.42, 1.0, hy));
            float av = clamp(dens * dt * uAbsorb, 0.0, 1.0);
            // Sortie PRÉMULTIPLIÉE avec surbrillance : l'émission dépasse la
            // couverture, donc le feu éclate et bloome tout en OCCULTANT le
            // décor — ce que l'additif ne savait pas faire.
            acc.rgb += (1.0 - acc.a) * col * av * uGlow;
            acc.a += (1.0 - acc.a) * av;
            if (acc.a > 0.985) break;
          }
        }
      }
    }
    t += dt;
  }
  if (acc.a < 0.002) discard;
  // PROFONDEUR RÉELLE DE LA MATIÈRE, et non plus celle du quad.
  //
  // C'est le défaut qui restait, et il expliquait à lui seul deux symptômes
  // qu'on croyait distincts. Le quad est un plan posé sur le CENTRE de la boîte :
  // c'est cette distance-là que le test de profondeur comparait au décor. Le
  // camion garé au milieu du brasier, les touffes de blé, un tronc — tout ce qui
  // se trouvait devant ce plan rejetait le fragment, et le feu qui aurait dû
  // passer DEVANT eux disparaissait. On voyait donc « à travers les flammes ».
  // Et comme le plan est un rectangle et le décor une surface continue, la
  // frontière du rejet suivait des arêtes droites : les fameux CARRÉS.
  //
  // On écrit donc la profondeur d'ENTRÉE DANS LA BOÎTE. Un volume n'a qu'une
  // profondeur par pixel là où il en faudrait une par échantillon ; reste à
  // choisir laquelle, et c'est un arbitrage, pas une vérité.
  //
  // J'avais d'abord pris le premier échantillon PORTEUR DE MATIÈRE. C'était le
  // choix le plus « juste » et pourtant le mauvais : le champ est troué, donc
  // cette première matière peut se trouver plusieurs mètres après l'entrée. Tout
  // ce qui occupait ces quelques mètres — une lame de blé, un tronc, une aile de
  // camion, alors même qu'ils sont ENVELOPPÉS par les flammes — passait devant
  // et rejetait le fragment. Entre deux lames le feu s'affichait, sur les lames
  // non : on lisait la SILHOUETTE des objets en transparence dans le brasier,
  // avec cette allure de bug de shader.
  //
  // À l'entrée de la boîte, tout ce qui se trouve dans la cellule en feu est
  // derrière le fragment, donc recouvert ; tout ce qui se trouve devant la
  // cellule l'occulte toujours correctement. C'est la bonne convention : ce qui
  // brûle est DANS le feu, pas devant.
  //
  // vProj porte les deux coefficients de la projection ; viewMatrix, elle, est
  // fournie d'office au fragment shader.
  float vz = (viewMatrix * vec4(ro + rd * t0, 1.0)).z;
  gl_FragDepth = clamp((vProj.x * vz + vProj.y) / -vz * 0.5 + 0.5, 0.0, 1.0);
  outColor = acc;
}`;

export function makeFlameVolMaterial() {
  if (!flameVolU.uNoise3.value) flameVolU.uNoise3.value = getNoise3D();
  return new THREE.ShaderMaterial({
    uniforms: flameVolU,
    vertexShader: VERT,
    fragmentShader: FRAG,
    glslVersion: THREE.GLSL3,
    transparent: true,
    depthWrite: false,
    blending: THREE.CustomBlending,
    blendSrc: THREE.OneFactor,
    blendDst: THREE.OneMinusSrcAlphaFactor,
    blendSrcAlpha: THREE.OneFactor,
    blendDstAlpha: THREE.OneMinusSrcAlphaFactor,
    side: THREE.DoubleSide,
  });
}
