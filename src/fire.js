import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  heightAt, roadDist, forestDensity, mountainness, farmness,
  WATER_LEVEL, TRAIL_HALF, setScorchSource,
} from './terrain.js';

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
const BASE_SPREAD = 0.28;     // chaleur/s poussée à un voisin plein combustible
const DRY_TIME = 40;          // séchage complet d'une cellule trempée (s)
const MAX_ACTIVE = 320;       // garde-fou : au-delà, le front marque une pause
const FAR_EXTINGUISH = 2000;  // feu abandonné : tout le front à + de 2 km → extinction
const MAX_FLAMES = 900;
const MAX_SMOKE = 700;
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

// Flamme low-poly : cône orange + cœur jaune, couleurs par sommet. La teinte
// du matériau est > 1 pour que les flammes passent le seuil du bloom.
function makeFlameGeo() {
  const paint = (geo, r, g, b) => {
    const n = geo.attributes.position.count;
    const col = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { col[i * 3] = r; col[i * 3 + 1] = g; col[i * 3 + 2] = b; }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    return geo;
  };
  const outer = paint(new THREE.ConeGeometry(0.55, 1.7, 6), 1, 0.3, 0.08);
  outer.translate(0, 0.85, 0);
  const inner = paint(new THREE.ConeGeometry(0.28, 1.05, 5), 1, 0.78, 0.25);
  inner.translate(0, 0.5, 0);
  return mergeGeometries([outer, inner]);
}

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
    this.info = { burning: 0, dist: 0, dx: 0, dz: 1, cx: 0, cz: 0 };

    // --- Flammes instanciées, flicker par instance ---
    this.flames = [];           // { x, y, z, s, ph, dead }
    const flameMat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0.95, depthWrite: false,
    });
    flameMat.color.setRGB(2.2, 2.2, 2.2); // HDR : les flammes rayonnent (bloom)
    this.flameMesh = new THREE.InstancedMesh(makeFlameGeo(), flameMat, MAX_FLAMES);
    this.flameMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.flameMesh.frustumCulled = false;
    this.flameMesh.renderOrder = 2;
    this.flameMesh.count = 0;
    scene.add(this.flameMesh);
    this.smokeCarry = 0;

    // --- Fumée : bouffées grises en ring buffer, poussées par le vent ---
    this.smokeMesh = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(1, 0),
      new THREE.MeshBasicMaterial({ color: '#8b8580', transparent: true, opacity: 0.3, depthWrite: false }),
      MAX_SMOKE
    );
    this.smokeMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.smokeMesh.frustumCulled = false;
    this.smokeMesh.renderOrder = 1;
    this.smokeMesh.count = 0;
    scene.add(this.smokeMesh);
    this.sp = new Float32Array(MAX_SMOKE * 3);
    this.sage = new Float32Array(MAX_SMOKE);
    this.sdur = new Float32Array(MAX_SMOKE);   // 0 = slot mort
    this.ssize = new Float32Array(MAX_SMOKE);
    this.svy = new Float32Array(MAX_SMOKE);
    this.scursor = 0;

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
    return c.st === 2 ? 1 : c.st === 1 ? 0.7 : 0;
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
    if (h <= WATER_LEVEL + 0.4) return 0;                 // lacs et rivières
    if (roadDist(x, z) < TRAIL_HALF + 1.2) return 0;      // la piste = pare-feu
    const m = mountainness(x, z);
    let fuel = 0.3 + forestDensity(x, z) * 0.7;           // herbe partout, futaie au max
    fuel = Math.max(fuel, farmness(x, z, m) * 0.55);      // cultures sèches
    fuel *= 1 - smoothstep(45, 66, h);                    // pelouse alpine puis roche
    fuel *= 1 - smoothstep(0.55, 0.85, m) * 0.5;          // haute montagne minérale
    return fuel;
  }

  // Allume une cellule si elle peut brûler (touche F, ou braises futures)
  ignite(x, z) {
    const c = this._cellAt(Math.floor(x / CELL), Math.floor(z / CELL));
    if (c.st === 0 && c.fuel > 0.05) this._igniteCell(c);
  }

  _igniteCell(c) {
    if (this.active.size >= MAX_ACTIVE) return; // st reste 0 : retenté au tick suivant
    c.st = 1;
    c.heat = 1;
    c.life = (6 + c.fuel * 14) * (0.8 + Math.random() * 0.4);
    this.active.add(c);
    this.wetCells.delete(c);
    this._wetDirty = true;
    // Le sol noircit dès l'embrasement : le front laisse sa trace derrière lui
    this.terrain.scorch(c.x, c.z, CELL * 0.8);
    if (this.flames.length < MAX_FLAMES - 3) {
      c.flames = [];
      const n = 2 + (c.fuel > 0.55 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const fx = c.x + (Math.random() - 0.5) * CELL * 0.8;
        const fz = c.z + (Math.random() - 0.5) * CELL * 0.8;
        // En forêt dense, une partie des flammes monte dans les houppiers
        const up = c.fuel > 0.6 && Math.random() < 0.5 ? 2 + Math.random() * 3 : 0;
        const f = {
          x: fx, y: heightAt(fx, fz) + up, z: fz,
          s: (0.8 + c.fuel * 1.6) * (0.7 + Math.random() * 0.6),
          ph: Math.random() * Math.PI * 2,
          cell: c, // pour lire l'humidité : les flammes rapetissent sous le jet
          dead: false,
        };
        c.flames.push(f);
        this.flames.push(f);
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
    // Dernières volutes au-dessus des braises
    this._spawnSmoke(c.x, c.gy + 1, c.z, 1.6);
    this._spawnSmoke(c.x, c.gy + 2.2, c.z, 1.1);
  }

  // Impact d'eau : humidifie les cellules du rayon, éteint ce qui brûle.
  // Arroser AVANT le feu crée la barrière humide - c'est le cœur du gameplay.
  douse(x, z, r, amount) {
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
        c.heat = Math.max(0, c.heat - k * 2);
        // Éteindre demande un arrosage SOUTENU : le seuil est haut et la
        // vapeur (voir _step) évapore ce qu'un passage trop bref a déposé
        if (c.st === 1 && c.wet > 0.55) {
          this._burnOut(c);   // éteinte : la cellule reste carbonisée…
          c.wet = 0.8;        // …et trempée
        } else if (c.st === 0 && c.wet > 0) {
          this.wetCells.add(c);
          this._wetDirty = true;
        }
      }
    }
  }

  _step() {
    // Séchage passif des cellules humides
    if (this.wetCells.size > 0) this._wetDirty = true;
    for (const c of this.wetCells) {
      c.wet -= TICK / DRY_TIME;
      if (c.wet <= 0) { c.wet = 0; this.wetCells.delete(c); }
    }
    if (this.active.size === 0) return;

    // Facteur de vent par direction de voisin, précalculé une fois par tick
    const wf = NEIGH.map(([ox, oz, inv]) =>
      Math.max(0.25, 1 + (ox * this.windX + oz * this.windZ) * inv * this.windSpeed * 1.6));

    for (const c of [...this.active]) {
      c.life -= TICK;
      if (c.life <= 0) { this._burnOut(c); continue; }
      // Vapeur : une cellule en feu évapore l'eau qu'elle reçoit - un jet
      // qui ne fait que passer ne l'éteindra pas
      if (c.wet > 0) c.wet = Math.max(0, c.wet - TICK * 0.3);
      const intensity = 0.5 + c.fuel;
      for (let k = 0; k < 8; k++) {
        const [ox, oz, inv] = NEIGH[k];
        const n = this._cellAt(c.ix + ox, c.iz + oz);
        if (n.st !== 0 || n.fuel <= 0.04) continue;
        // Pente : le feu accélère en montant, ralentit en descendant
        const sF = Math.min(3, Math.max(0.45, Math.exp((n.gy - c.gy) * inv * (1.4 / CELL))));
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
    // Vent : cap dérive toujours lentement ; la FORCE suit le mode choisi
    const windAngle = Math.sin(t * 0.021) * 0.9 + Math.sin(t * 0.047) * 0.35 + t * 0.006;
    this.windX = Math.sin(windAngle);
    this.windZ = Math.cos(windAngle);
    this.windSpeed = this.windMode === 'faible' ? 0.3
      : this.windMode === 'moyen' ? 0.6
      : this.windMode === 'fort' ? 0.95
      : 0.55 + 0.35 * Math.sin(t * 0.017 + 4); // auto

    this.acc += dt;
    while (this.acc >= TICK) {
      this.acc -= TICK;
      this._step();
    }

    this.outbreakIn -= dt;
    if (this.outbreakIn <= 0) {
      this.outbreakIn = 45 + Math.random() * 45;
      // Feux spontanés : activables et différés jusqu'à une distance parcourue
      if (this.autoSpawn && this.travel >= this.minTravel && this.active.size < 60) {
        this._outbreak(playerPos);
      }
    }

    this._updateFlames(t, dt);
    this._updateSmoke(dt);
    this._updateWet();

    // Résumé : nombre de cellules en feu, distance au foyer le plus proche,
    // centroïde. La DIRECTION affichée pointe vers le centroïde, pas vers la
    // cellule la plus proche : cette dernière saute d'une frame à l'autre (les
    // cellules s'allument/s'éteignent, les ex æquo changent l'élue) → la
    // flèche partait dans tous les sens. Le centroïde, lui, dérive lentement.
    // Le centroïde sert aussi au déploiement de la brigade et au Canadair IA.
    this.info.burning = this.active.size;
    let best = Infinity, sx = 0, sz = 0;
    for (const c of this.active) {
      sx += c.x;
      sz += c.z;
      const d2 = (c.x - playerPos.x) ** 2 + (c.z - playerPos.z) ** 2;
      if (d2 < best) best = d2;
    }
    if (best < Infinity) {
      this.info.dist = Math.sqrt(best);
      this.info.cx = sx / this.active.size;
      this.info.cz = sz / this.active.size;
      this.info.dx = this.info.cx - playerPos.x;
      this.info.dz = this.info.cz - playerPos.z;
    }

    // Incendie abandonné : quand TOUT le front est à plus de FAR_EXTINGUISH
    // du joueur (distance à la cellule la plus proche), on éteint en silence -
    // aucune raison de simuler, d'émettre flammes et fumée et de carboniser
    // des chunks pour un feu hors de vue et hors d'atteinte.
    if (this.info.burning > 0 && this.info.dist > FAR_EXTINGUISH) {
      for (const c of this.active) {
        c.st = 2;
        if (c.flames) {
          for (const f of c.flames) f.dead = true;
          c.flames = null;
        }
      }
      this.active.clear();
      this.info.burning = 0;
    }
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
      // Feedback d'arrosage : la flamme rapetisse à mesure que l'humidité de
      // sa cellule approche du seuil d'extinction (0.55) - on VOIT le jet gagner
      const damp = 1 - Math.min(1, f.cell.wet / 0.55) * 0.8;
      const sy = f.s * damp * (0.8 + 0.28 * Math.sin(t * 11 + f.ph) + 0.14 * Math.sin(t * 23 + f.ph * 1.7));
      const sx = f.s * (0.7 + 0.3 * damp) * (0.85 + 0.15 * Math.sin(t * 17 + f.ph * 2.3));
      dummy.position.set(f.x + Math.sin(t * 9 + f.ph) * 0.08, f.y, f.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(sx, Math.max(0.1, sy), sx);
      dummy.updateMatrix();
      this.flameMesh.setMatrixAt(i, dummy.matrix);
    }
    this.flameMesh.count = count;
    this.flameMesh.instanceMatrix.needsUpdate = true;

    // La fumée s'échappe des flammes (débit borné, ring buffer derrière)
    if (count > 0) {
      this.smokeCarry += dt * Math.min(count * 0.35, 110);
      while (this.smokeCarry >= 1) {
        this.smokeCarry -= 1;
        const f = this.flames[Math.floor(Math.random() * count)];
        this._spawnSmoke(f.x, f.y + f.s * 1.4, f.z, 0.8 + Math.random() * 0.8);
      }
    }
  }

  _spawnSmoke(x, y, z, size) {
    const i = this.scursor++ % MAX_SMOKE;
    this.sp[i * 3] = x;
    this.sp[i * 3 + 1] = y;
    this.sp[i * 3 + 2] = z;
    this.sage[i] = 0;
    this.sdur[i] = 3.5 + Math.random() * 3;
    this.ssize[i] = size;
    this.svy[i] = 1.6 + Math.random() * 1.4;
  }

  _updateSmoke(dt) {
    const dummy = this._dummy;
    const push = this.windSpeed * 2.4 * dt;
    let j = 0;
    for (let i = 0; i < MAX_SMOKE; i++) {
      if (this.sdur[i] <= 0) continue;
      this.sage[i] += dt;
      if (this.sage[i] >= this.sdur[i]) { this.sdur[i] = 0; continue; }
      const i3 = i * 3;
      this.sp[i3] += this.windX * push;
      this.sp[i3 + 1] += this.svy[i] * dt;
      this.sp[i3 + 2] += this.windZ * push;
      const p = this.sage[i] / this.sdur[i];
      let s = this.ssize[i] * (0.5 + p * 3.2);
      if (p > 0.75) s *= (1 - p) / 0.25; // se dissipe en fin de vie
      dummy.position.set(this.sp[i3], this.sp[i3 + 1], this.sp[i3 + 2]);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.setScalar(Math.max(0.01, s));
      dummy.updateMatrix();
      this.smokeMesh.setMatrixAt(j, dummy.matrix);
      // Gris sombre à la naissance, gris pâle en se dissipant
      const l = 0.42 + 0.45 * p;
      this._smokeTint.setRGB(l, l * 0.98, l * 0.96);
      this.smokeMesh.setColorAt(j, this._smokeTint);
      j++;
    }
    this.smokeMesh.count = j;
    this.smokeMesh.instanceMatrix.needsUpdate = true;
    if (this.smokeMesh.instanceColor) this.smokeMesh.instanceColor.needsUpdate = true;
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
}
