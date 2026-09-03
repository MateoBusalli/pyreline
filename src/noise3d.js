import * as THREE from 'three';
import { mulberry32 } from './noise.js';

// ===== Bruit 3D partagé par les volumes raymarchés =====
// Une seule texture pour la fumée ET les flammes : elle pèse 110 ko et sa
// génération coûte quelques dizaines de millisecondes au chargement, il serait
// absurde de la produire deux fois. Elle est créée à la PREMIÈRE demande, pas à
// l'import : une partie sans feu ne la paie jamais.

// --- Bruit 3D TUILABLE, fbm pré-cuit -----------------------------------------
// Trois octaves sont CUITES dans la texture, pas empilées dans le shader : dans
// une boucle de raymarch, chaque octave supplémentaire est une lecture de plus à
// chaque pas, multipliée par le surdessin. Une seule lecture par échantillon.
const NOISE_N = 48;

// Douze gradients, les arêtes du cube — le jeu classique de Perlin. Ils sont de
// même longueur, donc aucune direction n'est privilégiée.
const GRAD = [
  [1, 1, 0], [-1, 1, 0], [1, -1, 0], [-1, -1, 0],
  [1, 0, 1], [-1, 0, 1], [1, 0, -1], [-1, 0, -1],
  [0, 1, 1], [0, -1, 1], [0, 1, -1], [0, -1, -1],
];

function makeNoise3D() {
  const N = NOISE_N;
  const data = new Uint8Array(N * N * N);
  const rnd = mulberry32(20260730);
  const octaves = [[4, 0.54], [8, 0.31], [16, 0.15]];
  // Une graine de gradient par nœud du réseau (et non plus une VALEUR).
  const grids = octaves.map(([L]) => {
    const g = new Uint8Array(L * L * L);
    for (let i = 0; i < g.length; i++) g[i] = (rnd() * GRAD.length) | 0;
    return g;
  });
  // Fondu QUINTIQUE : sa dérivée seconde s'annule aux nœuds, alors que celle du
  // smoothstep cubique y saute. C'est ce saut qui dessinait des plis le long des
  // faces du réseau.
  const fade = (t) => t * t * t * (t * (t * 6 - 15) + 10);
  const lerp = (a, b, t) => a + (b - a) * t;

  // BRUIT DE GRADIENT, et pourquoi il a remplacé le bruit de valeur. L'ancienne
  // version interpolait une VALEUR tirée au sort par nœud. Chaque cellule du
  // réseau y devient alors un petit dôme (ou un petit creux) centré sur elle, et
  // le champ est un empilement de bosses cubiques alignées sur les axes. Tant
  // que le contraste restait écrasé, ça ne se voyait pas. Une fois le champ
  // étalé sur toute sa dynamique — indispensable par ailleurs, voir plus bas —
  // le réseau est ressorti en plein : un GAUFRIER régulier en travers du mur de
  // feu, dont les cellules de 4 m se lisaient comme des carrés flous et
  // transparents, et qu'on prenait pour la maille de l'automate.
  //
  // Le bruit de gradient n'a pas ce défaut : la valeur est nulle À CHAQUE NŒUD,
  // et ce sont les pentes tirées au sort qui portent le motif. Il ne reste
  // aucune bosse par cellule à repérer.
  const lattice = (g, L, x, y, z) => {
    const fx = x * L, fy = y * L, fz = z * L;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz);
    const dx = fx - x0, dy = fy - y0, dz = fz - z0;
    const tx = fade(dx), ty = fade(dy), tz = fade(dz);
    // Indices repliés modulo L → la texture se raccorde sur ses trois axes, donc
    // le bruit peut défiler indéfiniment sans montrer de couture.
    const i0 = ((x0 % L) + L) % L, j0 = ((y0 % L) + L) % L, k0 = ((z0 % L) + L) % L;
    const i1 = (i0 + 1) % L, j1 = (j0 + 1) % L, k1 = (k0 + 1) % L;
    // Produit scalaire du gradient du nœud par le vecteur nœud → point.
    const at = (i, j, k, ux, uy, uz) => {
      const gr = GRAD[g[(k * L + j) * L + i]];
      return gr[0] * ux + gr[1] * uy + gr[2] * uz;
    };
    const c00 = lerp(at(i0, j0, k0, dx, dy, dz), at(i1, j0, k0, dx - 1, dy, dz), tx);
    const c10 = lerp(at(i0, j1, k0, dx, dy - 1, dz), at(i1, j1, k0, dx - 1, dy - 1, dz), tx);
    const c01 = lerp(at(i0, j0, k1, dx, dy, dz - 1), at(i1, j0, k1, dx - 1, dy, dz - 1), tx);
    const c11 = lerp(at(i0, j1, k1, dx, dy - 1, dz - 1), at(i1, j1, k1, dx - 1, dy - 1, dz - 1), tx);
    return lerp(lerp(c00, c10, ty), lerp(c01, c11, ty), tz);
  };
  // --- Passe 1 : le fbm brut ------------------------------------------------
  const raw = new Float32Array(N * N * N);
  let o = 0, sum = 0;
  for (let z = 0; z < N; z++) {
    for (let y = 0; y < N; y++) {
      for (let x = 0; x < N; x++) {
        const u = x / N, v = y / N, w = z / N;
        let acc = 0;
        for (let k = 0; k < octaves.length; k++) {
          acc += lattice(grids[k], octaves[k][0], u, v, w) * octaves[k][1];
        }
        raw[o++] = acc;
        sum += acc;
      }
    }
  }

  // --- Passe 2 : ÉTALEMENT DU CONTRASTE, et pourquoi il est indispensable ----
  // Un fbm se resserre toujours sur sa moyenne : chaque octave interpole huit
  // coins, donc moyenne, donc perd de la variance, et la somme de trois octaves
  // en perd encore. Mesuré sur la version précédente de cette texture :
  // écart-type 0,12, et 80 % des valeurs entre 0,34 et 0,66 sur les 0..1
  // annoncés. Autrement dit le champ n'avait presque pas de dynamique.
  //
  // La conséquence se voyait, sans qu'on sache la nommer : dans la fumée, un
  // bruit qui ne varie que de ±0,12 ne peut pas déplacer une surface
  // d'iso-densité, il ne fait que la teinter. La forme restait donc entièrement
  // dictée par l'enveloppe sphérique — LES GROS RONDS. Aucun réglage dans le
  // shader ne pouvait y remédier : la matière première n'avait pas le contraste.
  //
  // On étale donc sur ±2 σ autour de la moyenne, mesurés sur les données réelles
  // plutôt que supposés. Les 5 % d'extrêmes saturent, ce qui est exactement ce
  // qu'on veut d'un champ de nuage : des cœurs pleins et des vides francs, pas
  // une bouillie autour de la moyenne.
  const n3 = raw.length;
  const mean = sum / n3;
  let varAcc = 0;
  for (let i = 0; i < n3; i++) { const d = raw[i] - mean; varAcc += d * d; }
  const sd = Math.sqrt(varAcc / n3) || 1;
  const lo = mean - 2 * sd, inv = 1 / (4 * sd);
  for (let i = 0; i < n3; i++) {
    data[i] = Math.max(0, Math.min(255, (raw[i] - lo) * inv * 255));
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


let tex = null;
export function getNoise3D() {
  if (!tex) tex = makeNoise3D();
  return tex;
}

// --- Repère d'échantillonnage DÉSALIGNÉ ---------------------------------------
// Même de gradient, un bruit sur réseau garde un biais le long de ses axes. Or
// tout le reste est aligné sur les mêmes axes : la grille de l'automate (5 m),
// les rangées de culture, les chunks du terrain. Ces périodicités entrent en
// résonance et le regard finit par lire « la grille » là où il n'y a que du
// bruit. On échantillonne donc à travers une rotation fixe, choisie hors des
// axes du monde — matrice rationnelle exacte, à un tiers près, donc pas la
// moindre dérive numérique.
//
// Elle DOIT s'appliquer avant le décalage d'advection et pas après : le
// décalage se replie modulo 1 pour suivre le pavage de la texture, ce qui
// n'aurait plus de sens s'il était ensuite tourné. Le CPU tourne donc la
// VITESSE avec rotNoise() et accumule dans le repère tourné.
export const NOISE_ROT_GLSL = /* glsl */ `
const mat3 NOISE_ROT = mat3(2.0 / 3.0, 1.0 / 3.0, -2.0 / 3.0,
                           -2.0 / 3.0, 2.0 / 3.0, -1.0 / 3.0,
                            1.0 / 3.0, 2.0 / 3.0, 2.0 / 3.0);`;

// Même rotation, côté CPU : (x, y, z) → R·(x, y, z).
export function rotNoise(x, y, z, out) {
  out.set((2 * x - 2 * y + z) / 3, (x + 2 * y + 2 * z) / 3, (-2 * x - y + 2 * z) / 3);
  return out;
}
