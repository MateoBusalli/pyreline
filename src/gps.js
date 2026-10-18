// Mini-carte GPS (coin haut-gauche, dans l'emplacement du compas) : plan
// tactique local orienté CAP-EN-HAUT (sur l'angle CAMÉRA, comme l'ancien
// compas - ce que le joueur voit devant lui est en haut de la carte). Montre
// les routes alentour (piste principale + rues et accès des bourgs), le FEU
// (foyers en orange + repère de relèvement sur l'anneau si le front est hors
// de portée), les camions de l'unité, et le joueur au centre. Le VENT n'est
// PAS sur la carte : il a sa propre petite boussole, posée juste à côté.

import { roadCenterX, villagesNear, accessZ } from './terrain.js';

// Palette des interfaces (voir style.css) : carte papier, encre violet-noir
const INK = '#2a1f3d', MAP = '#f3e3b8', PAPER = '#fff6e3', RED = '#e5372a';
const LABEL_FONT = '"Barlow Condensed", "Arial Narrow", sans-serif';

const SIZE = 116;
const RADIUS = SIZE / 2 - 3;
const RANGE = 210;         // rayon couvert par la carte (m)
const WSIZE = 54;          // boussole de vent (px)

export class Gps {
  constructor() {
    // Carte : canvas rond inséré dans le conteneur #compass (hud.js garde les
    // lignes Vent/Feu/Secours dessous et le badge « V vue tactique »)
    const host = document.getElementById('compass');
    const canvas = document.createElement('canvas');
    canvas.width = SIZE;
    canvas.height = SIZE;
    canvas.className = 'gps-map';
    if (host) host.prepend(canvas);
    else document.body.appendChild(canvas);
    this.ctx = canvas.getContext('2d');

    // Petite boussole de vent, à DROITE de la carte (position fixe)
    const wind = document.createElement('canvas');
    wind.width = WSIZE;
    wind.height = WSIZE;
    wind.id = 'windRose';
    document.body.appendChild(wind);
    this.wctx = wind.getContext('2d');

    this._pulse = 0;
  }

  update(dt, car, fire, convoy, yaw, rescue) {
    this._pulse += dt;
    const px = car.pos.x;
    const pz = car.pos.z;
    const ctx = this.ctx;
    const C = SIZE / 2;
    const sc = RADIUS / RANGE;
    const cy = Math.cos(yaw);
    const sy = Math.sin(yaw);
    // Cap-en-haut, convention de l'ancien compas : composante DROITE (dz·sinY −
    // dx·cosY) → x écran ; composante AVANT (dx·sinY + dz·cosY) → haut d'écran.
    const sx = (wx, wz) => C + ((wz - pz) * sy - (wx - px) * cy) * sc;
    const sYf = (wx, wz) => C - ((wx - px) * sy + (wz - pz) * cy) * sc;

    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.save();
    ctx.beginPath();
    ctx.arc(C, C, RADIUS, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = MAP;
    ctx.fillRect(0, 0, SIZE, SIZE);

    const stroke = (pts, color, width, edge = 0) => {
      if (pts.length < 2) return;
      if (edge > 0) stroke(pts, INK, width + edge);
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(sx(pts[0].x, pts[0].z), sYf(pts[0].x, pts[0].z));
      for (let i = 1; i < pts.length; i++) ctx.lineTo(sx(pts[i].x, pts[i].z), sYf(pts[i].x, pts[i].z));
      ctx.stroke();
    };

    // Piste principale
    const main = [];
    for (let z = pz - RANGE - 20; z <= pz + RANGE + 20; z += 12) main.push({ x: roadCenterX(z), z });
    stroke(main, '#f0a254', 4, 2.5);
    // Bourgs : route d'accès + rues
    for (const v of villagesNear(px, pz, RANGE + 220)) {
      const acc = [];
      for (let i = 0; i <= 8; i++) {
        const x = v.jx + (v.ax - v.jx) * (i / 8);
        acc.push({ x, z: accessZ(v, x) });
      }
      stroke(acc, '#f0a254', 2.6, 2.2);
      for (const st of v.streets) {
        const pts = [];
        for (let i = 0; i < st.pts.length; i += 3) pts.push(st.pts[i]);
        stroke(pts, '#b79a6a', 2);
      }
    }

    // Feu : chaque foyer un point orange (échantillonné si gros)
    let anyOnMap = false;
    if (fire.info.burning > 0) {
      ctx.fillStyle = RED;
      let i = 0;
      for (const c of fire.active) {
        if ((i++ & 1) && fire.active.size > 40) continue;
        const x = sx(c.x, c.z);
        const y = sYf(c.x, c.z);
        if ((x - C) ** 2 + (y - C) ** 2 > RADIUS * RADIUS) continue;
        anyOnMap = true;
        ctx.beginPath();
        ctx.arc(x, y, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Camions de l'unité (convoi C) : petits points crème
    if (convoy && convoy.active) {
      ctx.fillStyle = INK;
      convoy.forEach((t) => {
        if (!t.mesh.visible) return;
        const x = sx(t.pos.x, t.pos.z);
        const y = sYf(t.pos.x, t.pos.z);
        if ((x - C) ** 2 + (y - C) ** 2 > RADIUS * RADIUS) return;
        ctx.beginPath();
        ctx.arc(x, y, 2.4, 0, Math.PI * 2);
        ctx.fill();
      });
    }

    // POSTE MÉDICAL : croix rouge sur fond crème, et - dès qu'on transporte
    // des victimes - un fil pointillé qui indique par où y aller. Hors carte,
    // le repère est plaqué au bord avec une flèche : on sait toujours où c'est.
    if (rescue && rescue.tent) {
      const t = rescue.tent;
      let x = sx(t.x, t.z), y = sYf(t.x, t.z);
      const dx = x - C, dy = y - C;
      const d = Math.hypot(dx, dy);
      const off = d > RADIUS - 9;
      if (off) { const k = (RADIUS - 9) / (d || 1); x = C + dx * k; y = C + dy * k; }
      if (rescue.aboardAll > 0) {
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = 'rgba(229,55,42,0.8)';
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(C, C);
        ctx.lineTo(x, y);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.fillStyle = PAPER;
      ctx.strokeStyle = INK;
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(x, y, off ? 5 : 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = RED;
      const a = off ? 1.5 : 1.9, b = off ? 4.2 : 5;
      ctx.fillRect(x - a, y - b, a * 2, b * 2);
      ctx.fillRect(x - b, y - a, b * 2, a * 2);
    }

    // Joueur : chevron bleu au centre, orienté selon le CAP DU VÉHICULE (et
    // non la caméra). La carte est cap-caméra-en-haut, donc le chevron tourne
    // de l'écart entre le cap caméra et le cap réel du camion.
    ctx.save();
    ctx.translate(C, C);
    ctx.rotate(yaw - car.heading);
    ctx.fillStyle = RED;
    ctx.strokeStyle = INK;
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(0, -7);
    ctx.lineTo(5.5, 6);
    ctx.lineTo(0, 3);
    ctx.lineTo(-5.5, 6);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    ctx.restore();

    // Anneau + repère de feu hors carte (secteur orange pulsé au relèvement)
    ctx.strokeStyle = INK;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(C, C, RADIUS + 1, 0, Math.PI * 2);
    ctx.stroke();
    if (fire.info.burning > 0 && !anyOnMap) {
      const r = (fire.info.dz) * sy - (fire.info.dx) * cy;
      const f = fire.info.dx * sy + fire.info.dz * cy;
      const a = Math.atan2(-f, r);
      const puls = 0.5 + 0.5 * Math.sin(this._pulse * 6);
      ctx.strokeStyle = `rgba(229, 55, 42, ${0.55 + puls * 0.45})`;
      ctx.lineWidth = 5;
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.arc(C, C, RADIUS - 2, a - 0.32, a + 0.32);
      ctx.stroke();
    }
    // Nord (monde : +z). Direction écran = (sinY, -cosY)
    const nx = C + sy * (RADIUS - 9);
    const ny = C - cy * (RADIUS - 9);
    ctx.fillStyle = INK;
    ctx.font = `800 12px ${LABEL_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', nx, ny);

    this._drawWind(fire, cy, sy);
  }

  // Petite boussole de vent (à côté de la carte) : flèche turquoise vers là où
  // le vent POUSSE, longueur ∝ force ; anneau + N, même cap-en-haut que la carte.
  _drawWind(fire, cy, sy) {
    const ctx = this.wctx;
    const C = WSIZE / 2;
    const R = WSIZE / 2 - 3;
    ctx.clearRect(0, 0, WSIZE, WSIZE);
    // Fond + anneau
    ctx.fillStyle = PAPER;
    ctx.beginPath();
    ctx.arc(C, C, R + 3, 0, Math.PI * 2);
    ctx.fill();
    // Nord
    ctx.fillStyle = INK;
    ctx.font = `800 10px ${LABEL_FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('N', C + sy * (R - 6), C - cy * (R - 6));
    // Flèche de vent : direction écran = (dz·sinY − dx·cosY, −(dx·sinY + dz·cosY))
    const r = fire.windZ * sy - fire.windX * cy;
    const f = fire.windX * sy + fire.windZ * cy;
    let dx = r;
    let dy = -f;
    const dl = Math.hypot(dx, dy) || 1;
    dx /= dl; dy /= dl;
    const len = 8 + Math.min(1, fire.windSpeed) * (R - 11);
    ctx.strokeStyle = '#2f6bff';
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(C - dx * 5, C - dy * 5);
    ctx.lineTo(C + dx * len, C + dy * len);
    ctx.stroke();
    const ax = C + dx * len;
    const ay = C + dy * len;
    ctx.fillStyle = '#2f6bff';
    ctx.beginPath();
    ctx.moveTo(ax + dx * 5, ay + dy * 5);
    ctx.lineTo(ax - dy * 4 - dx * 2, ay + dx * 4 - dy * 2);
    ctx.lineTo(ax + dy * 4 - dx * 2, ay - dx * 4 - dy * 2);
    ctx.closePath();
    ctx.fill();
  }
}
