import * as THREE from 'three';
import { mulberry32 } from './noise.js';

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

// --- Bruit 3D TUILABLE, fbm pré-cuit -----------------------------------------
// Trois octaves sont CUITES dans la texture, pas empilées dans le shader : dans
// une boucle de raymarch, chaque octave supplémentaire est une lecture de plus à
// chaque pas, multipliée par le surdessin. Une seule lecture par échantillon.
const NOISE_N = 48;

function makeNoise3D() {
  const N = NOISE_N;
  const data = new Uint8Array(N * N * N);
  const rnd = mulberry32(20260730);
  const octaves = [[4, 0.54], [8, 0.31], [16, 0.15]];
  const grids = octaves.map(([L]) => {
    const g = new Float32Array(L * L * L);
    for (let i = 0; i < g.length; i++) g[i] = rnd();
    return g;
  });
  const fade = (t) => t * t * (3 - 2 * t);
  const lerp = (a, b, t) => a + (b - a) * t;
  // Lattice repliée modulo L → la texture se raccorde sur ses trois axes, donc
  // le bruit peut défiler indéfiniment sans montrer de couture.
  const lattice = (g, L, x, y, z) => {
    const fx = x * L, fy = y * L, fz = z * L;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz);
    const tx = fade(fx - x0), ty = fade(fy - y0), tz = fade(fz - z0);
    const i0 = ((x0 % L) + L) % L, j0 = ((y0 % L) + L) % L, k0 = ((z0 % L) + L) % L;
    const i1 = (i0 + 1) % L, j1 = (j0 + 1) % L, k1 = (k0 + 1) % L;
    const at = (i, j, k) => g[(k * L + j) * L + i];
    const c00 = lerp(at(i0, j0, k0), at(i1, j0, k0), tx);
    const c10 = lerp(at(i0, j1, k0), at(i1, j1, k0), tx);
    const c01 = lerp(at(i0, j0, k1), at(i1, j0, k1), tx);
    const c11 = lerp(at(i0, j1, k1), at(i1, j1, k1), tx);
    return lerp(lerp(c00, c10, ty), lerp(c01, c11, ty), tz);
  };
  let o = 0;
  for (let z = 0; z < N; z++) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const u = x / N, v = y / N, w = z / N;
        let acc = 0;
        for (let k = 0; k < octaves.length; k++) {
          acc += lattice(grids[k], octaves[k][0], u, v, w) * octaves[k][1];
        }
        data[o++] = Math.max(0, Math.min(255, acc * 255));
      }
    }
  }
  const tex = new THREE.Data3DTexture(data, N, N, N);
  tex.format = THREE.RedFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = tex.wrapR = THREE.RepeatWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

// Uniforms partagés. L'éclairage est repris À LA MAIN (soleil, ciel, foyer) :
// on ne passe plus par le pipeline PBR de three.js, qui ne sait rien de la
// densité traversée et qui avait fini par cramer les volutes en blanc.
export const smokeVolU = {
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
};

const MAX_STEPS = 16;

const VERT = /* glsl */ `
in vec4 aSmoke;
out vec3 vCenter;
out vec3 vWorld;
out vec4 vSmoke;
out float vRadius;

void main() {
  // Centre et rayon du lobe, lus dans la matrice d'instance (échelle uniforme).
  vec3 c = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
  float r = length(instanceMatrix[0].xyz);
  // Quad STRICTEMENT face caméra (et non plus cylindrique) : il ne sert qu'à
  // déclencher le raymarch, il doit couvrir la silhouette de la sphère quel que
  // soit l'angle. Marge de 6 % pour la tangente vue de près.
  vec3 toCam = cameraPosition - c;
  float dcam = length(toCam);
  vec3 f = dcam > 1e-4 ? toCam / dcam : vec3(0.0, 0.0, 1.0);
  vec3 upRef = abs(f.y) > 0.99 ? vec3(0.0, 0.0, 1.0) : vec3(0.0, 1.0, 0.0);
  vec3 rt = normalize(cross(upRef, f));
  vec3 up = cross(f, rt);

  // CAMÉRA DANS LA BOUFFÉE. Le quad est un plan posé sur le centre du lobe :
  // quand on entre dedans, ce plan passe derrière le plan proche et la bouffée
  // disparaît d'un bloc — alors qu'on devrait justement se retrouver noyé
  // dedans. On ramène donc le plan juste devant la caméra et on l'étend à tout
  // le cadre. Le raymarch, lui, est calculé en MONDE : il ne change pas d'un
  // iota, c'est seulement la surface qui le déclenche qui bouge.
  float qd = dcam;
  float halfE = r * 1.06;
  if (dcam < r * 1.15) {
    qd = max(dcam, 0.5);
    // Diagonale du frustum à cette distance : couvre le cadre quel que soit le
    // roulis du repère rt/up, qui tourne librement autour de l'axe de vue.
    float tx = 1.0 / projectionMatrix[0][0];
    float ty = 1.0 / projectionMatrix[1][1];
    halfE = qd * sqrt(tx * tx + ty * ty) * 1.08;
  }
  vec3 qc = cameraPosition - f * qd;
  vec3 wp = qc + (position.x * rt + position.y * up) * (halfE * 2.0);

  vCenter = c;
  vRadius = r;
  vWorld = wp;
  vSmoke = aSmoke;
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

in vec3 vCenter;
in vec3 vWorld;
in vec4 vSmoke;
in float vRadius;
out vec4 outColor;

// q : position dans la sphère unité du lobe. Le fondu radial garantit que la
// densité s'annule AVANT la surface de la sphère : c'est ce qui supprime toute
// silhouette — la bouffée n'a pas de bord, elle s'amincit.
// thr : seuil de densité. Il MONTE avec l'âge (vSmoke.z), ce qui érode la
// bouffée de l'intérieur : elle se déchire en filaments avant de s'éteindre, au
// lieu de pâlir uniformément comme un fantôme. C'est ce qui supprime le « pop »
// de fin de vie — au seuil maximal il ne reste rigoureusement rien à afficher,
// la disparition est donc atteinte en douceur et non tranchée par un timer.
float dens(vec3 q, vec3 drift, float thr) {
  float rr = dot(q, q);
  if (rr > 1.0) return 0.0;
  // Profil PLEIN jusqu'à 72 % du rayon, et qui ne s'amincit que sur la couronne
  // extérieure. Il ne tenait avant que 26 % : chaque bouffée était un petit
  // noyau dense noyé dans un large halo ténu, donc deux voisines ne se
  // rejoignaient que par leurs halos et la somme restait transparente — d'où les
  // TROUS entre les choux alors même que les sphères se chevauchaient largement.
  // Élargir le plein coûte zéro (c'est le même nombre de pas) et multiplie la
  // couverture utile par trois.
  float fall = smoothstep(1.0, 0.72, sqrt(rr));
  float n = texture(uNoise3, q * 0.55 + drift).r;
  return clamp((n - thr) * 3.2, 0.0, 1.0) * fall;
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
  float t1 = -b + h;
  if (t1 <= t0) discard;

  float steps = float(uSteps);
  float dt = (t1 - t0) / steps;
  // Domaine décalé par instance (sinon tous les lobes portent le même motif) et
  // qui dérive lentement : la volute churne au lieu de translater rigide.
  vec3 drift = vec3(vSmoke.y * 5.13, vSmoke.y * 2.71 - uTime * 0.021, vSmoke.y * 8.37);
  // Suie : presque noire à la source, grise en vieillissant (vSmoke.w = âge).
  vec3 albedo = mix(vec3(0.055, 0.048, 0.042), vec3(0.46, 0.43, 0.40), vSmoke.w);
  float thr = 0.30 + vSmoke.z;   // érosion de dilution (voir dens)

  vec4 acc = vec4(0.0);
  float t = t0 + dt * 0.5;
  for (int i = 0; i < ${MAX_STEPS}; i++) {
    if (float(i) >= steps) break;
    vec3 p = ro + rd * t;
    vec3 q = (p - vCenter) / vRadius;
    float d = dens(q, drift, thr);
    // Le seuil épargne l'auto-ombrage sur tous les pas quasi vides — c'est-à-dire
    // la majorité, sur le pourtour du lobe. C'est LA garde de perf du shader.
    if (d > 0.004) {
      // Trois sondes vers le soleil, de plus en plus loin et de moins en moins
      // pesées : une mesure grossière de l'épaisseur au-dessus, suffisante pour
      // que le panache se sculpte.
      float sh = dens(q + uSunDir * 0.22, drift, thr)
               + dens(q + uSunDir * 0.48, drift, thr) * 0.70
               + dens(q + uSunDir * 0.82, drift, thr) * 0.45;
      float light = exp(-sh * uShadow);
      vec3 col = albedo * (uSkyCol + uSunCol * light);
      // Rougeoiement du foyer par en dessous. Il porte surtout là où le soleil
      // n'arrive PAS : c'est le ventre du panache qui s'embrase, pas son dos.
      float fd2 = dot(p - uFirePos, p - uFirePos);
      col += uFireCol * (uFireI / (1.0 + fd2 * 0.004)) * (0.28 + 0.72 * (1.0 - light));
      float a = clamp(d * dt * uAbsorb, 0.0, 1.0);
      acc.rgb += (1.0 - acc.a) * col * a;
      acc.a += (1.0 - acc.a) * a;
      if (acc.a > 0.985) break;   // le fond est masqué : inutile de continuer
    }
    t += dt;
  }

  float fade = vSmoke.x;
  // Sortie PRÉMULTIPLIÉE : c'est la forme naturelle d'un raymarch (la couleur
  // est déjà pondérée par l'opacité qu'elle a accumulée), et c'est ce que le
  // blending du matériau attend.
  outColor = vec4(acc.rgb * fade, acc.a * fade);
}`;

export function makeSmokeVolMaterial() {
  if (!smokeVolU.uNoise3.value) smokeVolU.uNoise3.value = makeNoise3D();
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
