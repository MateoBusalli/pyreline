import * as THREE from 'three';
import { heightAt, slopeAt } from './terrain.js';

// Jet d'eau de la lance : gouttes balistiques instanciées qui suivent une
// vraie parabole, puis mousse blanche qui s'étale au point d'impact et glisse
// doucement vers l'aval. Tout est piloté par la même gravité que le jeu.

const G = 16;                 // même gravité que la physique du camion
export const JET_SPEED = 27;  // vitesse de sortie de buse (portée max ≈ 45 m)

// Élévation balistique (tir tendu) pour atteindre un point à distance
// horizontale R et hauteur relative dy - 45° quand la cible est hors de portée
export function jetElevation(R, dy) {
  const v2 = JET_SPEED * JET_SPEED;
  const disc = v2 * v2 - G * (G * R * R + 2 * dy * v2);
  if (disc <= 0 || R < 0.5) return Math.PI / 4;
  return Math.atan((v2 - Math.sqrt(disc)) / (G * R));
}

const MAX_DROPS = 4000; // trois lances + la bruine du largage
const MAX_CHUNKS = 560; // gros blocs d'eau du Canadair
const MAX_FOAM = 900;

// Part de vitesse horizontale de l'avion conservée par l'eau larguée -
// le Canadair s'en sert pour larguer EN AMONT de la ligne visée
export const BOMB_CARRY = 0.42;
const Z_AXIS = new THREE.Vector3(0, 0, 1);

// ===== Ordre de dessin de l'eau =====
// Rien de tout ça n'écrit dans le tampon de profondeur (ce sont des
// translucides), donc l'ordre entre l'eau et le feu ne se décide QUE par
// renderOrder. Or les gouttes et les flammes étaient toutes les deux à 2 : à
// rang égal, three.js départage sur la distance de l'OBJET, et ces deux
// maillages sont des InstancedMesh posés à l'origine de la scène — leur clé de
// tri vaut donc exactement la même chose pour les deux, et c'est l'ordre
// d'insertion dans la scène qui tranchait. En pratique le feu gagnait : le jet
// de la lance et le largage du Canadair DISPARAISSAIENT derrière les flammes,
// c'est-à-dire précisément au moment où le joueur a besoin de les voir.
//
// L'eau passe donc en 2.5 : après les flammes, avant la fumée. Le panache
// continue de la masquer, ce qui est juste — il est immense et se dresse entre
// l'œil et le foyer — mais plus aucune flamme ne peut recouvrir le jet.
// Approximation assumée : le bout du jet qui retombe DERRIÈRE le front est lui
// aussi dessiné par-dessus. Un jet est mince et il éteint ce qu'il touche ; le
// voir en entier vaut mieux que de le perdre.
const WATER_ORDER = 2.5;

// ===== Efficacité d'une goutte de lance (rayon mouillé en m, eau déposée) =====
// Mesuré en jeu, en suivant le front comme un joueur : à 1,4 m / 0,02, une
// lance éteignait ~0,5 cellule par seconde pendant que le feu d'herbe en
// gagnait 15 — arroser ne servait à rien. Une cellule en feu évapore 0,3/s et
// ne s'éteint qu'au-delà de 0,55 (fire.douse) : le jet doit mouiller LARGE (le
// jet éclate en pluie à l'impact) et beaucoup, sinon il ne bat pas la vapeur.
const HOSE_R = 2.8;
const HOSE_Q = 0.08;

export class WaterSystem {
  constructor(scene) {
    // --- Gouttes : boules étirées le long de leur vitesse ---
    const dropGeo = new THREE.IcosahedronGeometry(0.085, 0);
    // Couleur portée par instance : bleu clair pour les lances, BLANC laiteux
    // pour le largage du Canadair (eau brassée d'air = écume qui tombe)
    const dropMat = new THREE.MeshBasicMaterial({
      color: '#ffffff', transparent: true, opacity: 0.88, depthWrite: false,
    });
    this._dropColors = [
      new THREE.Color('#9fd6f5'), // 0 : jet de lance
      new THREE.Color('#dceefb'), // 1 : rejaillissement
      new THREE.Color('#f4fafe'), // 2 : largage Canadair
    ];
    this.drops = new THREE.InstancedMesh(dropGeo, dropMat, MAX_DROPS);
    this.drops.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.drops.frustumCulled = false;
    this.drops.renderOrder = WATER_ORDER;
    this.drops.count = 0;
    scene.add(this.drops);
    this.dp = new Float32Array(MAX_DROPS * 3); // position
    this.dv = new Float32Array(MAX_DROPS * 3); // vitesse
    this.dl = new Float32Array(MAX_DROPS);     // vie restante
    this.dsz = new Float32Array(MAX_DROPS);    // échelle
    this.dType = new Uint8Array(MAX_DROPS);    // 0 = lance, 1 = rejaillissement, 2 = largage Canadair
    this.nDrops = 0;

    // --- Mousse : galettes blanches en ring buffer (les vieilles se recyclent) ---
    const foamGeo = new THREE.IcosahedronGeometry(1, 1);
    const foamMat = new THREE.MeshBasicMaterial({
      color: '#ffffff', transparent: true, opacity: 0.88, depthWrite: false,
    });
    this.foam = new THREE.InstancedMesh(foamGeo, foamMat, MAX_FOAM);
    this.foam.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.foam.frustumCulled = false;
    this.foam.renderOrder = 1;
    this.foam.count = 0;
    scene.add(this.foam);
    this.fp = new Float32Array(MAX_FOAM * 3);
    this.fage = new Float32Array(MAX_FOAM);
    this.fdur = new Float32Array(MAX_FOAM);    // 0 = slot mort
    this.fsize = new Float32Array(MAX_FOAM);
    this.frot = new Float32Array(MAX_FOAM);
    this.fsl = new Float32Array(MAX_FOAM * 2); // glissement vers l'aval
    this.ftint = new Uint8Array(MAX_FOAM);
    this.fcursor = 0;

    // --- Blocs de largage : gros polyèdres froissés qui culbutent en tombant.
    // Ce sont eux qui portent la masse du mur d'eau du Canadair.
    const chunkGeo = new THREE.IcosahedronGeometry(0.5, 1);
    {
      const p = chunkGeo.attributes.position;
      for (let i = 0; i < p.count; i++) {
        const f = 0.75 + Math.random() * 0.5; // froissage irrégulier
        p.setXYZ(i, p.getX(i) * f, p.getY(i) * (0.7 + Math.random() * 0.5), p.getZ(i) * f);
      }
      chunkGeo.computeVertexNormals();
    }
    const chunkMat = new THREE.MeshBasicMaterial({
      color: '#f2f9fe', transparent: true, opacity: 0.9, depthWrite: false,
    });
    this.chunks = new THREE.InstancedMesh(chunkGeo, chunkMat, MAX_CHUNKS);
    this.chunks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.chunks.frustumCulled = false;
    this.chunks.renderOrder = WATER_ORDER;
    this.chunks.count = 0;
    scene.add(this.chunks);
    this.cp = new Float32Array(MAX_CHUNKS * 3);  // position
    this.cv = new Float32Array(MAX_CHUNKS * 3);  // vitesse
    this.ca = new Float32Array(MAX_CHUNKS * 3);  // angles de culbute
    this.cw = new Float32Array(MAX_CHUNKS * 3);  // vitesses angulaires
    this.csz = new Float32Array(MAX_CHUNKS * 3); // échelle xyz (blocs difformes)
    this.cl = new Float32Array(MAX_CHUNKS);      // vie restante
    this.cRem = new Uint8Array(MAX_CHUNKS);      // 1 = largage d'équipier (cosmétique)
    this.nChunks = 0;

    this.emitCarry = 0;
    this.scoopCarry = 0; // reliquat de débit de la gerbe d'écrémage
    this.bombCarry = 0;
    this.chunkCarry = 0;
    // Caches de hauteur de terrain, rafraîchis en ALTERNANCE (une goutte sur
    // deux par frame, une mousse sur quatre) : heightAt est un bruit
    // multi-octaves, et 4000 gouttes + 900 mousses l'appelaient CHACUNE à
    // chaque frame - c'était le premier poste CPU dès que la brigade arrosait.
    // Le retard maxi d'un test d'impact est d'une frame : invisible.
    this.dgy = new Float32Array(MAX_DROPS);
    this.fgy = new Float32Array(MAX_FOAM);
    this.cgy = new Float32Array(MAX_CHUNKS);
    this._tick = 0;
    this.fire = null; // branché par main.js : les impacts humidifient les cellules
    this._dummy = new THREE.Object3D();
    this._v = new THREE.Vector3();
    this._slope = new THREE.Vector2();
    this._splashPend = [];
    // Blanc-bleu sous le seuil du bloom (~0.82 de luminance) : la mousse lit
    // « écume » sans rayonner comme une source lumineuse.
    this._foamColors = [new THREE.Color('#bcc9d3'), new THREE.Color('#b4c4d1'), new THREE.Color('#c6d2da')];
  }

  _spawnDrop(px, py, pz, vx, vy, vz, life, scale, type) {
    if (this.nDrops >= MAX_DROPS) return;
    const i = this.nDrops++;
    this.dp[i * 3] = px; this.dp[i * 3 + 1] = py; this.dp[i * 3 + 2] = pz;
    this.dv[i * 3] = vx; this.dv[i * 3 + 1] = vy; this.dv[i * 3 + 2] = vz;
    this.dl[i] = life;
    this.dsz[i] = scale;
    this.dType[i] = type;
    this.dgy[i] = -1e9; // sol inconnu : échantillonné au premier tour de cache
  }

  // Gerbe d'écrémage : le sillon blanc qu'un Canadair arrache au plan d'eau
  // quand il écope, écharpes d'embruns projetées vers l'arrière et sur les
  // côtés. Gouttes de TYPE 1 (rejaillissement) : purement visuelles, elles
  // n'humidifient rien et ne relancent pas d'impact - c'est de l'eau qui
  // retombe dans son lac, pas de l'eau larguée sur un feu.
  emitScoop(x, wy, z, dx, dz, speed, dt) {
    this.scoopCarry += dt * 240;
    const nx = -dz, nz = dx; // normale horizontale à la trajectoire
    while (this.scoopCarry >= 1) {
      this.scoopCarry -= 1;
      const side = (Math.random() - 0.5) * 3.4;
      const back = 0.2 + Math.random() * 0.35;
      this._spawnDrop(
        x + nx * side, wy + 0.1, z + nz * side,
        -dx * speed * back + nx * side * 1.6,
        3.0 + Math.random() * 5.5,
        -dz * speed * back + nz * side * 1.6,
        0.45 + Math.random() * 0.45, 0.5 + Math.random() * 0.55, 1
      );
    }
  }

  // Émission continue depuis le bout de buse, dans la direction du canon.
  // Cœur de jet serré + auréole de bruine plus lente autour.
  // rate : débit en gouttes/s - réduit pour les lances de la brigade IA (perf)
  // remote : lance d'un ÉQUIPIER réseau rejouée ici - ses impacts sont marqués
  // (type 3) pour que fire.douse les traite en cosmétique (jamais deux fois)
  emit(tip, dir, dt, rate = 300, remote = false) {
    this.emitCarry += dt * rate;
    while (this.emitCarry >= 1) {
      this.emitCarry -= 1;
      const spray = Math.random() < 0.18;
      const jj = spray ? 1.3 : 0.3;
      const speed = JET_SPEED * (0.95 + Math.random() * 0.1) * (spray ? 0.88 : 1);
      // Étalées le long du jet → flux continu, pas de paquets
      const lead = Math.random() * speed * 0.016;
      this._spawnDrop(
        tip.x + dir.x * lead, tip.y + dir.y * lead, tip.z + dir.z * lead,
        dir.x * speed + (Math.random() - 0.5) * jj,
        dir.y * speed + (Math.random() - 0.5) * jj,
        dir.z * speed + (Math.random() - 0.5) * jj,
        4, spray ? 0.55 : 0.85 + Math.random() * 0.5, remote ? 3 : 0
      );
    }
  }

  // Largage du Canadair : MUR d'eau - débit énorme, gros paquets qui plongent
  // en rideau continu depuis les portes ventrales. L'eau perd vite l'élan de
  // l'avion (BOMB_CARRY) et s'abat presque à la verticale : vraie cascade.
  // remote : largage d'un aéronef d'ÉQUIPIER rejoué ici - impacts cosmétiques
  // (l'effet autoritaire arrive par les événements 'dz' de sa machine)
  emitBomb(pos, planeVel, dt, remote = false) {
    // Gros blocs d'eau qui culbutent : la masse du largage
    this.chunkCarry += dt * 330;
    while (this.chunkCarry >= 1) {
      this.chunkCarry -= 1;
      if (this.nChunks >= MAX_CHUNKS) break;
      const i = this.nChunks++;
      const i3 = i * 3;
      const keep = BOMB_CARRY + (Math.random() - 0.5) * 0.14;
      this.cp[i3] = pos.x + (Math.random() - 0.5) * 2.6;
      this.cp[i3 + 1] = pos.y + (Math.random() - 0.5) * 1.2;
      this.cp[i3 + 2] = pos.z + (Math.random() - 0.5) * 2.6;
      this.cv[i3] = planeVel.x * keep + (Math.random() - 0.5) * 3.5;
      this.cv[i3 + 1] = -2 - Math.random() * 4.5;
      this.cv[i3 + 2] = planeVel.z * keep + (Math.random() - 0.5) * 3.5;
      this.ca[i3] = Math.random() * Math.PI;
      this.ca[i3 + 1] = Math.random() * Math.PI;
      this.ca[i3 + 2] = 0;
      this.cw[i3] = (Math.random() - 0.5) * 7;   // culbute
      this.cw[i3 + 1] = (Math.random() - 0.5) * 5;
      this.cw[i3 + 2] = (Math.random() - 0.5) * 7;
      this.csz[i3] = 1.6 + Math.random() * 2.4;
      this.csz[i3 + 1] = 1.3 + Math.random() * 1.8;
      this.csz[i3 + 2] = 1.6 + Math.random() * 2.4;
      this.cl[i] = 5;
      this.cRem[i] = remote ? 1 : 0;
      this.cgy[i] = -1e9; // sol inconnu : échantillonné au premier tour de cache
    }
    // Bruine fine autour des blocs : le voile blanc qui accompagne la chute
    this.bombCarry += dt * 500;
    while (this.bombCarry >= 1) {
      this.bombCarry -= 1;
      const keep = BOMB_CARRY + (Math.random() - 0.5) * 0.18;
      this._spawnDrop(
        pos.x + (Math.random() - 0.5) * 3.4,
        pos.y + (Math.random() - 0.5) * 1.6,
        pos.z + (Math.random() - 0.5) * 3.4,
        planeVel.x * keep + (Math.random() - 0.5) * 4.5,
        -1.5 - Math.random() * 4,
        planeVel.z * keep + (Math.random() - 0.5) * 4.5,
        5, 1.6 + Math.random() * 1.2, remote ? 4 : 2
      );
    }
  }

  _spawnFoam(x, y, z, mul = 1) {
    const i = this.fcursor++ % MAX_FOAM;
    this.fp[i * 3] = x; this.fp[i * 3 + 1] = y; this.fp[i * 3 + 2] = z;
    this.fgy[i] = y - 0.05; // sol approché (affiné par le cache, 1 frame sur 4)
    this.fage[i] = 0;
    this.fdur[i] = (1.5 + Math.random() * 1.2) * (mul > 1 ? 1.5 : 1);
    this.fsize[i] = (0.45 + Math.random() * 0.65) * mul;
    this.frot[i] = Math.random() * Math.PI;
    slopeAt(x, z, this._slope);
    this.fsl[i * 2] = Math.max(-1.2, Math.min(1.2, -this._slope.x * 0.9));
    this.fsl[i * 2 + 1] = Math.max(-1.2, Math.min(1.2, -this._slope.y * 0.9));
    this.ftint[i] = Math.floor(Math.random() * this._foamColors.length);
  }

  update(dt) {
    const dummy = this._dummy;
    const v = this._v;
    const tick = this._tick = (this._tick + 1) & 3;

    // --- Gouttes : parabole, impact au sol → mousse + rejaillissement ---
    let n = this.nDrops;
    this._splashPend.length = 0;
    for (let i = 0; i < n; i++) {
      const i3 = i * 3;
      this.dv[i3 + 1] -= G * dt;
      this.dp[i3] += this.dv[i3] * dt;
      this.dp[i3 + 1] += this.dv[i3 + 1] * dt;
      this.dp[i3 + 2] += this.dv[i3 + 2] * dt;
      this.dl[i] -= dt;
      // Sol échantillonné une frame sur deux (cache dgy, voir constructeur)
      if (((i + tick) & 1) === 0 || this.dgy[i] === -1e9) {
        this.dgy[i] = heightAt(this.dp[i3], this.dp[i3 + 2]);
      }
      const gy = this.dgy[i];
      const hit = this.dp[i3 + 1] < gy + 0.06;
      if (hit || this.dl[i] <= 0) {
        if (hit && this.dType[i] !== 1) {
          this._splashPend.push(this.dp[i3], gy, this.dp[i3 + 2], this.dType[i]);
        }
        // kill : échange avec la dernière goutte vivante
        n--;
        const l3 = n * 3;
        this.dp[i3] = this.dp[l3]; this.dp[i3 + 1] = this.dp[l3 + 1]; this.dp[i3 + 2] = this.dp[l3 + 2];
        this.dv[i3] = this.dv[l3]; this.dv[i3 + 1] = this.dv[l3 + 1]; this.dv[i3 + 2] = this.dv[l3 + 2];
        this.dl[i] = this.dl[n];
        this.dsz[i] = this.dsz[n];
        this.dType[i] = this.dType[n];
        this.dgy[i] = this.dgy[n];
        i--;
      }
    }
    this.nDrops = n;
    // Point d'impact de la lance du JOUEUR, moyenné sur la frame : c'est le
    // centre de la gerbe, là où l'eau martèle réellement le sol. Publié pour que
    // la végétation s'y couche (main.js) - une lance à 500 l/min plaque l'herbe
    // bien plus qu'une roue. Les types cosmétiques (équipiers) et les largages
    // en sont exclus : eux ne pilotent rien de local.
    this.jetHits = 0; this.dropHits = 0;
    let jx = 0, jz = 0, bx = 0, bz = 0;
    // Impacts : mousse (XXL pour le largage) + gouttelettes qui rejaillissent
    for (let k = 0; k < this._splashPend.length; k += 4) {
      const x = this._splashPend[k], y = this._splashPend[k + 1], z = this._splashPend[k + 2];
      // Types : 0 lance · 1 rejaillissement (pas d'impact) · 2 largage ·
      // 3 lance d'équipier (cosmétique) · 4 largage d'équipier (cosmétique)
      const ty = this._splashPend[k + 3];
      const bomb = ty === 2 || ty === 4;
      const remote = ty === 3 || ty === 4;
      if (ty === 0) { jx += x; jz += z; this.jetHits++; }
      else if (ty === 2) { bx += x; bz += z; this.dropHits++; }
      if (this.fire) this.fire.douse(x, z, bomb ? 2.2 : HOSE_R, bomb ? 0.1 : HOSE_Q, remote);
      this._spawnFoam(x, y + 0.04, z, bomb ? 2.2 : 1);
      if (Math.random() < (bomb ? 0.7 : 0.5)) {
        for (let s = 0; s < 2; s++) {
          this._spawnDrop(
            x, y + 0.15, z,
            (Math.random() - 0.5) * (bomb ? 6 : 3), 2.5 + Math.random() * (bomb ? 4.5 : 2.5), (Math.random() - 0.5) * (bomb ? 6 : 3),
            0.3 + Math.random() * 0.15, bomb ? 0.9 : 0.5, 1
          );
        }
      }
    }
    if (this.jetHits) { this.jetX = jx / this.jetHits; this.jetZ = jz / this.jetHits; }
    if (this.dropHits) { this.dropX = bx / this.dropHits; this.dropZ = bz / this.dropHits; }
    // Matrices des gouttes : orientées et étirées le long de la vitesse.
    // Les paquets de largage restent RONDS et gros (jus qui tombe en masse),
    // les gouttes de lance filent en traits fins.
    for (let i = 0; i < this.nDrops; i++) {
      const i3 = i * 3;
      dummy.position.set(this.dp[i3], this.dp[i3 + 1], this.dp[i3 + 2]);
      v.set(this.dv[i3], this.dv[i3 + 1], this.dv[i3 + 2]);
      const len = v.length();
      if (len > 0.01) dummy.quaternion.setFromUnitVectors(Z_AXIS, v.divideScalar(len));
      const s = this.dsz[i];
      if (this.dType[i] === 2) dummy.scale.set(s * 0.85, s * 0.85, s * (1 + len * 0.018));
      else dummy.scale.set(s * 0.55, s * 0.55, s * (1 + len * 0.045));
      dummy.updateMatrix();
      this.drops.setMatrixAt(i, dummy.matrix);
      this.drops.setColorAt(i, this._dropColors[this.dType[i]]);
    }
    this.drops.count = this.nDrops;
    this.drops.instanceMatrix.needsUpdate = true;
    if (this.drops.instanceColor) this.drops.instanceColor.needsUpdate = true;

    // --- Blocs de largage : chute, culbute, impact spectaculaire ---
    let nc = this.nChunks;
    for (let i = 0; i < nc; i++) {
      const i3 = i * 3;
      this.cv[i3 + 1] -= G * dt;
      this.cp[i3] += this.cv[i3] * dt;
      this.cp[i3 + 1] += this.cv[i3 + 1] * dt;
      this.cp[i3 + 2] += this.cv[i3 + 2] * dt;
      this.ca[i3] += this.cw[i3] * dt;
      this.ca[i3 + 1] += this.cw[i3 + 1] * dt;
      this.ca[i3 + 2] += this.cw[i3 + 2] * dt;
      this.cl[i] -= dt;
      // Sol échantillonné une frame sur deux (même cache que les gouttes)
      if (((i + tick) & 1) === 0 || this.cgy[i] === -1e9) {
        this.cgy[i] = heightAt(this.cp[i3], this.cp[i3 + 2]);
      }
      const gy = this.cgy[i];
      if (this.cp[i3 + 1] < gy + 0.5 || this.cl[i] <= 0) {
        // Un bloc qui s'écrase = grosse nappe de mousse + gerbe d'éclats
        const x = this.cp[i3], z = this.cp[i3 + 2];
        if (this.fire) this.fire.douse(x, z, 4.2, 0.5, this.cRem[i] === 1); // le mur d'eau trempe large
        this._spawnFoam(x, gy + 0.05, z, 2.6);
        this._spawnFoam(x + (Math.random() - 0.5) * 3, gy + 0.05, z + (Math.random() - 0.5) * 3, 1.8);
        for (let s = 0; s < 3; s++) {
          this._spawnDrop(
            x, gy + 0.4, z,
            (Math.random() - 0.5) * 6, 3.5 + Math.random() * 4, (Math.random() - 0.5) * 6,
            0.4 + Math.random() * 0.2, 0.9, 1
          );
        }
        nc--;
        const l3 = nc * 3;
        for (let k = 0; k < 3; k++) {
          this.cp[i3 + k] = this.cp[l3 + k];
          this.cv[i3 + k] = this.cv[l3 + k];
          this.ca[i3 + k] = this.ca[l3 + k];
          this.cw[i3 + k] = this.cw[l3 + k];
          this.csz[i3 + k] = this.csz[l3 + k];
        }
        this.cl[i] = this.cl[nc];
        this.cRem[i] = this.cRem[nc];
        this.cgy[i] = this.cgy[nc];
        i--;
      }
    }
    this.nChunks = nc;
    for (let i = 0; i < nc; i++) {
      const i3 = i * 3;
      dummy.position.set(this.cp[i3], this.cp[i3 + 1], this.cp[i3 + 2]);
      dummy.rotation.set(this.ca[i3], this.ca[i3 + 1], this.ca[i3 + 2]);
      dummy.scale.set(this.csz[i3], this.csz[i3 + 1], this.csz[i3 + 2]);
      dummy.updateMatrix();
      this.chunks.setMatrixAt(i, dummy.matrix);
    }
    this.chunks.count = nc;
    this.chunks.instanceMatrix.needsUpdate = true;
    dummy.rotation.set(0, 0, 0);

    // --- Mousse : gonfle vite, s'étale, glisse vers l'aval puis s'éteint ---
    let fj = 0;
    dummy.quaternion.identity();
    for (let i = 0; i < MAX_FOAM; i++) {
      if (this.fdur[i] <= 0) continue;
      this.fage[i] += dt;
      if (this.fage[i] >= this.fdur[i]) { this.fdur[i] = 0; continue; }
      const i3 = i * 3;
      this.fp[i3] += this.fsl[i * 2] * dt;
      this.fp[i3 + 2] += this.fsl[i * 2 + 1] * dt;
      // La mousse glisse à ≤ 1,2 m/s : le sol suffit 1 frame sur 4 (cache)
      if (((i + tick) & 3) === 0) this.fgy[i] = heightAt(this.fp[i3], this.fp[i3 + 2]);
      this.fp[i3 + 1] = this.fgy[i] + 0.05;
      const age = this.fage[i], dur = this.fdur[i];
      const grow = 0.45 + 0.75 * Math.min(1, age / 0.35);
      const fade = Math.min(1, (dur - age) / (dur * 0.3));
      const r = this.fsize[i] * grow * (0.35 + 0.65 * fade);
      dummy.position.set(this.fp[i3], this.fp[i3 + 1], this.fp[i3 + 2]);
      dummy.rotation.set(0, this.frot[i], 0);
      dummy.scale.set(r, r * 0.32, r);
      dummy.updateMatrix();
      this.foam.setMatrixAt(fj, dummy.matrix);
      this.foam.setColorAt(fj, this._foamColors[this.ftint[i]]);
      fj++;
    }
    this.foam.count = fj;
    this.foam.instanceMatrix.needsUpdate = true;
    if (this.foam.instanceColor) this.foam.instanceColor.needsUpdate = true;
  }
}
