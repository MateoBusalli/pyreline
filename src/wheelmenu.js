// Roue de sélection du véhicule (à la GTA) : MAINTENIR Tab l'affiche, on
// survole un secteur à la souris, on RELÂCHE Tab pour valider. Le secteur du
// véhicule courant est présélectionné : relâcher sans bouger ne change rien.

const NS = 'http://www.w3.org/2000/svg';

// Un secteur par véhicule : angle du centre du secteur (degrés, 0 = droite,
// sens horaire écran) + silhouette side-view stylisée (boîte 40×20 centrée)
const SECTORS = [
  {
    id: 'ccf', name: 'CCF', desc: 'Lance à eau', angle: -90,
    icon: [
      ['path', 'M-17 8 V-2 L-14 -6 H-6 V8 Z'],       // cabine
      ['path', 'M-5 8 V-7 H17 V8 Z'],                // citerne
      ['wheel', -11, 8], ['wheel', 7, 8], ['wheel', 13, 8],
    ],
  },
  {
    id: 'pickup', name: 'Pick-up', desc: 'Contre-feu', angle: 30,
    icon: [
      ['path', 'M-17 8 V-1 L-13 -6 H-4 V8 Z'],       // cabine
      ['path', 'M-3 8 V0 H17 V8 Z'],                 // benne basse
      ['wheel', -11, 8], ['wheel', 10, 8],
    ],
  },
  {
    id: 'vtp', name: 'VTP', desc: 'Personnel', angle: 150,
    icon: [
      ['path', 'M-17 8 V0 L-12 -7 H14 Q17 -7 17 -4 V8 Z'], // fourgon
      ['wheel', -10, 8], ['wheel', 10, 8],
    ],
  },
];

const C = 180;        // centre du SVG (viewBox 360×360)
const R0 = 62;        // rayon intérieur (trou central)
const R1 = 158;       // rayon extérieur
const HALF = 56;      // demi-ouverture d'un secteur (120° - marge)
const DEAD = 40;      // zone morte souris autour du centre (px écran)

const rad = (d) => (d * Math.PI) / 180;
const pt = (r, a) => [C + r * Math.cos(rad(a)), C + r * Math.sin(rad(a))];

// Anneau de secteur entre les angles a0 → a1 (degrés)
function sectorPath(a0, a1) {
  const [x0, y0] = pt(R1, a0);
  const [x1, y1] = pt(R1, a1);
  const [x2, y2] = pt(R0, a1);
  const [x3, y3] = pt(R0, a0);
  return `M${x0} ${y0} A${R1} ${R1} 0 0 1 ${x1} ${y1} L${x2} ${y2} A${R0} ${R0} 0 0 0 ${x3} ${y3} Z`;
}

export class VehicleWheel {
  constructor(onPick) {
    this.onPick = onPick;
    this.open = false;
    this.hovered = null;
    this._groups = {};

    const el = document.createElement('div');
    el.id = 'vehicleWheel';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 360 360');
    el.appendChild(svg);

    for (const s of SECTORS) {
      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'vw-sector');
      const bg = document.createElementNS(NS, 'path');
      bg.setAttribute('class', 'vw-bg');
      bg.setAttribute('d', sectorPath(s.angle - HALF, s.angle + HALF));
      g.appendChild(bg);
      // Icône + libellés posés au milieu de l'anneau
      const [ix, iy] = pt(112, s.angle);
      const icon = document.createElementNS(NS, 'g');
      icon.setAttribute('class', 'vw-icon');
      icon.setAttribute('transform', `translate(${ix} ${iy - 12})`);
      for (const [kind, a, b] of s.icon) {
        if (kind === 'wheel') {
          const w = document.createElementNS(NS, 'circle');
          w.setAttribute('class', 'vw-wh');
          w.setAttribute('cx', a); w.setAttribute('cy', b); w.setAttribute('r', 3.2);
          icon.appendChild(w);
        } else {
          const p = document.createElementNS(NS, 'path');
          p.setAttribute('d', a);
          icon.appendChild(p);
        }
      }
      g.appendChild(icon);
      const name = document.createElementNS(NS, 'text');
      name.setAttribute('class', 'vw-name');
      name.setAttribute('x', ix); name.setAttribute('y', iy + 16);
      name.textContent = s.name;
      const desc = document.createElementNS(NS, 'text');
      desc.setAttribute('class', 'vw-desc');
      desc.setAttribute('x', ix); desc.setAttribute('y', iy + 30);
      desc.textContent = s.desc;
      g.appendChild(name);
      g.appendChild(desc);
      svg.appendChild(g);
      this._groups[s.id] = g;
    }

    // Pastille centrale : nom du secteur survolé + rappel de la touche
    const hub = document.createElementNS(NS, 'circle');
    hub.setAttribute('class', 'vw-hub');
    hub.setAttribute('cx', C); hub.setAttribute('cy', C); hub.setAttribute('r', R0 - 6);
    svg.appendChild(hub);
    this._hubName = document.createElementNS(NS, 'text');
    this._hubName.setAttribute('class', 'vw-hub-name');
    this._hubName.setAttribute('x', C); this._hubName.setAttribute('y', C + 2);
    svg.appendChild(this._hubName);
    const hint = document.createElementNS(NS, 'text');
    hint.setAttribute('class', 'vw-hub-hint');
    hint.setAttribute('x', C); hint.setAttribute('y', C + 22);
    hint.textContent = 'relâcher TAB';
    svg.appendChild(hint);

    document.body.appendChild(el);
    this.el = el;
    this._move = (e) => this._onMove(e);
  }

  // Ouvre la roue, secteur courant présélectionné
  show(current) {
    if (this.open) return;
    this.open = true;
    this.hovered = current in this._groups ? current : SECTORS[0].id;
    this._paint();
    this.el.classList.add('show');
    window.addEventListener('mousemove', this._move);
  }

  // Relâchement de Tab : valide le secteur survolé
  release() {
    if (!this.open) return;
    const pick = this.hovered;
    this._close();
    if (pick) this.onPick(pick);
  }

  // Fermeture sans valider (perte de focus fenêtre…)
  cancel() {
    if (this.open) this._close();
  }

  _close() {
    this.open = false;
    this.el.classList.remove('show');
    window.removeEventListener('mousemove', this._move);
  }

  _onMove(e) {
    const dx = e.clientX - window.innerWidth / 2;
    const dy = e.clientY - window.innerHeight / 2;
    if (Math.hypot(dx, dy) < DEAD) return; // zone morte : on garde la sélection
    const a = (Math.atan2(dy, dx) * 180) / Math.PI;
    for (const s of SECTORS) {
      const d = ((a - s.angle + 540) % 360) - 180;
      if (Math.abs(d) <= 60) {
        if (this.hovered !== s.id) {
          this.hovered = s.id;
          this._paint();
        }
        return;
      }
    }
  }

  _paint() {
    for (const s of SECTORS) {
      this._groups[s.id].classList.toggle('hot', s.id === this.hovered);
    }
    const cur = SECTORS.find((s) => s.id === this.hovered);
    this._hubName.textContent = cur ? cur.name : '';
  }
}
