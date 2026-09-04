import * as THREE from 'three';
import { heightAt } from './terrain.js';

// ===== Marqueur de SECTEUR DE TIR =====
// Il remplace, pour l'équipe tactique, le ruban de largage du Canadair qui
// servait faute de mieux. Les deux gestes se ressemblent — un clic droit
// glissé au sol — mais ils ne disent pas du tout la même chose : le ruban du
// Canadair est une PISTE, un couloir qu'un avion va suivre, et il se lit comme
// tel avec ses chevrons de direction. Une désignation d'objectif, elle, n'a pas
// de sens de parcours : c'est une LIMITE qu'on montre à des tireurs.
//
// D'où un vocabulaire graphique volontairement opposé : pas de chevrons, pas de
// couloir, mais un ANNEAU SEGMENTÉ posé au sol avec une croix de visée. On lit
// un réticule sur un endroit, pas une piste d'atterrissage.
//
// Tout est fait de segments épais (des quads posés à plat) : le trait fin
// crénèlerait affreusement sur ce terrain à facettes, et les lignes GL n'ont
// pas d'épaisseur réglable.

const QUADS = 16;         // 12 tirets d'anneau + 4 branches de croix
const LIFT = 0.5;         // hauteur au-dessus du sol

export class SectorMarker {
  constructor(scene) {
    const geo = new THREE.BufferGeometry();
    this.pos = new Float32Array(QUADS * 4 * 3);
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    // Normales vers le haut OBLIGATOIRES : la passe d'occlusion ambiante rend
    // la scène avec un matériau de normales, et sans cet attribut elle sort du
    // NaN — le marqueur s'affichait alors en rectangle noir (même piège que le
    // ruban de largage).
    const nrm = new Float32Array(QUADS * 4 * 3);
    for (let i = 1; i < nrm.length; i += 3) nrm[i] = 1;
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    const idx = [];
    for (let q = 0; q < QUADS; q++) {
      const a = q * 4;
      idx.push(a, a + 1, a + 2, a, a + 2, a + 3);
    }
    geo.setIndex(idx);
    this.mat = new THREE.MeshBasicMaterial({
      color: '#ff3b30', transparent: true, opacity: 0.85,
      side: THREE.DoubleSide, depthWrite: false, depthTest: false,
    });
    this.mesh = new THREE.Mesh(geo, this.mat);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 998;   // se lit À TRAVERS flammes et fumée
    this.mesh.visible = false;
    scene.add(this.mesh);
    this._q = 0;
  }

  // Un segment épais entre deux points du sol, posé à plat
  _seg(x0, z0, x1, z1, w) {
    if (this._q >= QUADS) return;
    let dx = x1 - x0, dz = z1 - z0;
    const d = Math.hypot(dx, dz) || 1;
    const px = (-dz / d) * (w / 2), pz = (dx / d) * (w / 2);
    const o = this._q * 12;
    const pts = [[x0 - px, z0 - pz], [x0 + px, z0 + pz], [x1 + px, z1 + pz], [x1 - px, z1 - pz]];
    for (let i = 0; i < 4; i++) {
      const [x, z] = pts[i];
      this.pos[o + i * 3] = x;
      this.pos[o + i * 3 + 1] = heightAt(x, z) + LIFT;
      this.pos[o + i * 3 + 2] = z;
    }
    this._q++;
  }

  // Objectif : un anneau segmenté posé au sol + une croix de visée. Pas de
  // couloir, pas de chevrons — rien qui suggère un parcours. On montre un
  // ENDROIT, et l'anneau ouvert (des tirets, pas un cercle plein) se lit comme
  // un réticule plutôt que comme une cible peinte.
  show(p, r = 4.5) {
    this._q = 0;
    const N = 12;                       // tirets de l'anneau
    for (let i = 0; i < N; i++) {
      const a0 = (i / N) * Math.PI * 2;
      const a1 = a0 + (Math.PI * 2 / N) * 0.55;   // 55 % plein, 45 % de vide
      this._seg(p.x + Math.cos(a0) * r, p.z + Math.sin(a0) * r,
                p.x + Math.cos(a1) * r, p.z + Math.sin(a1) * r, 0.5);
    }
    // Croix de visée : quatre branches qui pointent vers le centre sans le
    // toucher, pour ne pas masquer ce qu'on désigne.
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      this._seg(p.x + dx * r * 0.42, p.z + dz * r * 0.42,
                p.x + dx * r * 0.86, p.z + dz * r * 0.86, 0.4);
    }
    for (let q = this._q; q < QUADS; q++) this.pos.fill(0, q * 12, q * 12 + 12);
    this.mesh.geometry.attributes.position.needsUpdate = true;
    this.mesh.visible = true;
  }

  hide() { this.mesh.visible = false; }
}
