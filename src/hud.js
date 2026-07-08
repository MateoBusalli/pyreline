// Tableau de bord de camion : compteur analogique (cerclage métallique + reflet
// de verre), odomètre à rouleaux, témoins, un COMPAS dédié (vent + relèvement du
// feu) et le panneau des commandes contextuelles, masquable avec H et animé.
// Tout est en DOM/SVG : aucun coût côté rendu three.js.

const MAX_KMH = 120;
const SWEEP = 240;       // amplitude de l'aiguille (degrés)
const A0 = -SWEEP / 2;   // angle du zéro
const CX = 90, CY = 96, R = 74;

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, parent) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}

// Point sur le cadran du compteur : angle en degrés depuis le zéro
function pt(v, r) {
  const a = ((A0 + (v / MAX_KMH) * SWEEP) * Math.PI) / 180;
  return [CX + r * Math.sin(a), CY - r * Math.cos(a)];
}

// Relèvement caméra-relatif d'un vecteur monde : 0 = vers le haut de l'écran
// (là où l'on regarde), positif = vers la droite. Sert au compas.
function bearingDeg(dx, dz, camYaw) {
  const fwdX = Math.sin(camYaw), fwdZ = Math.cos(camYaw);
  const f = dx * fwdX + dz * fwdZ;
  const rgt = dz * fwdX - dx * fwdZ;
  return (Math.atan2(rgt, f) * 180) / Math.PI;
}

// Compteur « poids-lourd pompier » : cerclage chromé vissé, liseré rouge de
// service, échelle à double zone (ambre puis rouge), aiguille orange à
// contrepoids, afficheur ambre d'ordinateur de bord, cartouche « POMPIERS ».
function buildSpeedo() {
  const svg = svgEl('svg', { viewBox: '0 0 180 184', width: 190, height: 194 });
  const defs = svgEl('defs', {}, svg);
  // Laiton brossé (cerclage), cadran brun profond : instruments 70s
  const bezel = svgEl('linearGradient', { id: 'bezel', x1: 0, y1: 0, x2: 1, y2: 1 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#d4b585' }, bezel);
  svgEl('stop', { offset: 0.45, 'stop-color': '#6b4f37' }, bezel);
  svgEl('stop', { offset: 0.55, 'stop-color': '#7a5c40' }, bezel);
  svgEl('stop', { offset: 1, 'stop-color': '#b8956a' }, bezel);
  const face = svgEl('radialGradient', { id: 'face', cx: 0.5, cy: 0.4, r: 0.75 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#3d2e1f' }, face);
  svgEl('stop', { offset: 0.72, 'stop-color': '#241a10' }, face);
  svgEl('stop', { offset: 1, 'stop-color': '#170f08' }, face);
  const glass = svgEl('linearGradient', { id: 'glass', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#ffffff', 'stop-opacity': 0.18 }, glass);
  svgEl('stop', { offset: 1, 'stop-color': '#ffffff', 'stop-opacity': 0 }, glass);
  const clip = svgEl('clipPath', { id: 'faceClip' }, defs);
  svgEl('circle', { cx: CX, cy: CY, r: R + 4 }, clip);

  // Housing : anneau laiton, liseré rouge « service », lèvre d'ombre, cadran
  svgEl('circle', { cx: CX, cy: CY, r: R + 11, fill: 'url(#bezel)' }, svg);
  svgEl('circle', { cx: CX, cy: CY, r: R + 6.5, fill: 'none', stroke: '#b5432e', 'stroke-width': 1.6 }, svg);
  svgEl('circle', { cx: CX, cy: CY, r: R + 5, fill: '#170f08' }, svg);
  svgEl('circle', { cx: CX, cy: CY, r: R + 3, fill: 'url(#face)' }, svg);
  // Vis de fixation du cerclage (aux 4 diagonales)
  for (const a of [45, 135, 225, 315]) {
    const rad = (a * Math.PI) / 180;
    const sx = CX + Math.cos(rad) * (R + 8), sy = CY + Math.sin(rad) * (R + 8);
    svgEl('circle', { cx: sx, cy: sy, r: 2.6, fill: '#33261a', stroke: '#e4cba0', 'stroke-width': 0.8 }, svg);
    svgEl('line', {
      x1: sx - 1.7, y1: sy, x2: sx + 1.7, y2: sy,
      stroke: '#c9ab7f', 'stroke-width': 0.8, transform: `rotate(${a} ${sx} ${sy})`,
    }, svg);
  }

  // Échelle : fond sombre, secteur ambre (80–100) puis rouge (100–120)
  const [ax, ay] = pt(0, R);
  const [bx, by] = pt(MAX_KMH, R);
  svgEl('path', { d: `M ${ax} ${ay} A ${R} ${R} 0 1 1 ${bx} ${by}`, fill: 'none', stroke: '#4a3826', 'stroke-width': 9 }, svg);
  const [wx, wy] = pt(80, R);
  const [rx, ry] = pt(100, R);
  svgEl('path', { d: `M ${wx} ${wy} A ${R} ${R} 0 0 1 ${rx} ${ry}`, fill: 'none', stroke: '#d99413', 'stroke-width': 9 }, svg);
  svgEl('path', { d: `M ${rx} ${ry} A ${R} ${R} 0 0 1 ${bx} ${by}`, fill: 'none', stroke: '#c0492f', 'stroke-width': 9 }, svg);

  // Graduations : majeures tous les 20 (chiffrées), mineures tous les 10
  for (let v = 0; v <= MAX_KMH; v += 10) {
    const major = v % 20 === 0;
    const [x1, y1] = pt(v, major ? 59 : 65);
    const [x2, y2] = pt(v, 71);
    svgEl('line', { x1, y1, x2, y2, stroke: major ? '#f3e7cd' : '#8a7050', 'stroke-width': major ? 2.6 : 1.3 }, svg);
    if (major) {
      const [tx, ty] = pt(v, 46);
      svgEl('text', {
        x: tx, y: ty + 3.6, fill: '#e8d9b8', 'font-size': 11.5, 'font-weight': 700,
        'text-anchor': 'middle', 'font-family': 'Segoe UI, system-ui, sans-serif',
      }, svg).textContent = v;
    }
  }

  // Afficheur ambre (fenêtre encastrée) + unité
  svgEl('rect', { x: CX - 26, y: 116, width: 52, height: 22, rx: 4, fill: '#1a120b', stroke: '#4a3826', 'stroke-width': 1 }, svg);
  const digital = svgEl('text', {
    x: CX, y: 132, fill: '#ffb340', 'font-size': 17, 'font-weight': 700,
    'text-anchor': 'middle', 'font-family': 'Consolas, monospace',
  }, svg);
  digital.textContent = '0';
  svgEl('text', {
    x: CX, y: 149, fill: '#9b8264', 'font-size': 9, 'letter-spacing': 1,
    'text-anchor': 'middle', 'font-family': 'Segoe UI, system-ui, sans-serif',
  }, svg).textContent = 'km/h';

  // Aiguille orange à contrepoids + moyeu laiton
  const needle = svgEl('g', { transform: `translate(${CX},${CY}) rotate(${A0})` }, svg);
  svgEl('polygon', { points: '0,12 3.4,4 -3.4,4', fill: '#8f2f1c' }, needle);         // contrepoids
  svgEl('polygon', { points: '0,-58 2.8,6 -2.8,6', fill: '#ff7a1a' }, needle);        // aiguille
  svgEl('circle', { cx: 0, cy: 0, r: 6.5, fill: '#241a10', stroke: '#8a7050', 'stroke-width': 1.6 }, needle);
  svgEl('circle', { cx: 0, cy: 0, r: 2.4, fill: '#d9c39d' }, needle);

  // Reflet de verre (au-dessus de tout, clippé sur la face)
  svgEl('ellipse', {
    cx: CX, cy: CY - 26, rx: 60, ry: 38, fill: 'url(#glass)',
    'clip-path': 'url(#faceClip)', 'pointer-events': 'none',
  }, svg);

  return { svg, needle, digital };
}

// Compas : anneau, index caméra en haut, flèche de vent (bleu) au centre,
// marqueur de feu (orange pulsé) sur l'anneau au relèvement du foyer.
function buildCompass() {
  const svg = svgEl('svg', { viewBox: '0 0 120 120', width: 116, height: 116, class: 'compass-svg' });
  const defs = svgEl('defs', {}, svg);
  const face = svgEl('radialGradient', { id: 'compFace', cx: 0.5, cy: 0.4, r: 0.75 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#3d2e1f' }, face);
  svgEl('stop', { offset: 1, 'stop-color': '#1d150e' }, face);

  svgEl('circle', { cx: 60, cy: 60, r: 57, fill: '#6b4f37' }, svg);
  svgEl('circle', { cx: 60, cy: 60, r: 53.5, fill: 'url(#compFace)', stroke: '#55402c', 'stroke-width': 1 }, svg);
  // Graduations (8 rayons, caméra-relatif)
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    const r1 = i % 2 === 0 ? 43 : 47;
    svgEl('line', {
      x1: 60 + Math.sin(a) * r1, y1: 60 - Math.cos(a) * r1,
      x2: 60 + Math.sin(a) * 50, y2: 60 - Math.cos(a) * 50,
      stroke: '#8a7050', 'stroke-width': i % 2 === 0 ? 2 : 1,
    }, svg);
  }
  // Index caméra : petit chevron en haut = direction du regard
  svgEl('polygon', { points: '60,3 55,13 65,13', fill: '#f3e7cd' }, svg);

  // Flèche de vent (pointe vers là où le vent POUSSE), longueur ∝ force
  const windG = svgEl('g', { transform: 'translate(60,60)' }, svg);
  const windRot = svgEl('g', {}, windG);
  svgEl('line', { x1: 0, y1: 10, x2: 0, y2: -28, stroke: '#8fd0b8', 'stroke-width': 3.4, 'stroke-linecap': 'round' }, windRot);
  svgEl('polygon', { points: '0,-40 -7.5,-25 7.5,-25', fill: '#8fd0b8' }, windRot);

  // Marqueur de feu : un SECTEUR arqué qui épouse l'anneau au relèvement du
  // foyer (masqué s'il n'y a pas de feu). fireRot tourne de l'azimut ; l'arc,
  // centré vers le haut, glisse donc le long de l'anneau. La pulsation se fait
  // en OPACITÉ (aucun transform sur l'élément → pas de conflit de position).
  const fireRot = svgEl('g', { transform: 'translate(60,60)' }, svg);
  const fireArm = svgEl('g', { class: 'fire-mark' }, fireRot);
  const AR = 48, span = 27; // rayon sur l'anneau, demi-ouverture (degrés)
  const a0 = ((-90 - span) * Math.PI) / 180, a1 = ((-90 + span) * Math.PI) / 180;
  const p0x = (AR * Math.cos(a0)).toFixed(1), p0y = (AR * Math.sin(a0)).toFixed(1);
  const p1x = (AR * Math.cos(a1)).toFixed(1), p1y = (AR * Math.sin(a1)).toFixed(1);
  const arcD = `M ${p0x} ${p0y} A ${AR} ${AR} 0 0 1 ${p1x} ${p1y}`;
  svgEl('path', { d: arcD, fill: 'none', stroke: '#ff6a2a', 'stroke-width': 7, 'stroke-linecap': 'round' }, fireArm);
  svgEl('path', { d: arcD, fill: 'none', stroke: '#ffd68a', 'stroke-width': 2.6, 'stroke-linecap': 'round' }, fireArm);

  // Moyeu (dessiné en dernier : cache la base de la flèche)
  svgEl('circle', { cx: 60, cy: 60, r: 5, fill: '#2e2216', stroke: '#8a7050', 'stroke-width': 1 }, svg);

  return { svg, windRot, fireRot, fireArm };
}

// Talkie-walkie (bas-gauche) : combiné toujours visible qui « émet » quand on
// appelle des renforts - antenne à ondes animées, LED d'émission, bulle message.
function buildRadio() {
  const svg = svgEl('svg', { viewBox: '0 0 60 124', width: 54, height: 112, class: 'radio-svg' });
  // Antenne + tige + embout
  svgEl('rect', { x: 13, y: 16, width: 6, height: 12, rx: 2, fill: '#2a2f38' }, svg);
  svgEl('line', { x1: 16, y1: 18, x2: 16, y2: 4, stroke: '#5a626d', 'stroke-width': 2.6, 'stroke-linecap': 'round' }, svg);
  svgEl('circle', { cx: 16, cy: 4, r: 2.6, fill: '#8a929c' }, svg);
  // Ondes radio près de l'embout (animées seulement en émission)
  const tipX = 16, tipY = 5;
  const arc = (r, cls) => {
    const a0 = -75 * Math.PI / 180, a1 = 15 * Math.PI / 180;
    const x0 = (tipX + r * Math.cos(a0)).toFixed(1), y0 = (tipY + r * Math.sin(a0)).toFixed(1);
    const x1 = (tipX + r * Math.cos(a1)).toFixed(1), y1 = (tipY + r * Math.sin(a1)).toFixed(1);
    svgEl('path', {
      d: `M ${x0} ${y0} A ${r} ${r} 0 0 1 ${x1} ${y1}`,
      fill: 'none', stroke: '#7fe0ff', 'stroke-width': 2, 'stroke-linecap': 'round', class: cls,
    }, svg);
  };
  arc(7, 'wave w1');
  arc(11, 'wave w2');
  arc(15, 'wave w3');
  // Corps
  svgEl('rect', { x: 8, y: 26, width: 44, height: 92, rx: 8, fill: '#1b1f26', stroke: '#353c46', 'stroke-width': 1.5 }, svg);
  svgEl('rect', { x: 4, y: 46, width: 5, height: 22, rx: 2, fill: '#2a2f38' }, svg); // bouton PTT latéral
  // LED d'émission
  svgEl('circle', { cx: 43, cy: 35, r: 3.2, class: 'txled' }, svg);
  // Haut-parleur (grille de points)
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      svgEl('circle', { cx: 20 + c * 6.5, cy: 40 + r * 6, r: 1.6, fill: '#39404a' }, svg);
    }
  }
  // Écran vert + reflet
  svgEl('rect', { x: 15, y: 66, width: 30, height: 20, rx: 3, fill: '#0f2016', stroke: '#2b3b30', 'stroke-width': 1 }, svg);
  svgEl('rect', { x: 17, y: 68, width: 26, height: 5, rx: 2, fill: '#1f3a29' }, svg);
  // Boutons du bas
  svgEl('circle', { cx: 22, cy: 100, r: 4, fill: '#2a2f38' }, svg);
  svgEl('circle', { cx: 38, cy: 100, r: 4, fill: '#2a2f38' }, svg);
  return svg;
}

const WIND_LABELS = ['faible', 'modéré', 'fort'];

// Icônes outils dessinées à la main (style « tampon » assorti au curseur) -
// fill=currentColor : la couleur suit le CSS du slot
const ICON = {
  truck: `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
    <path d="M2 9 h9 v7 H2 Z M12 11 h4.5 l3 2.5 V16 h-7.5 Z"/>
    <circle cx="6" cy="17.5" r="2"/><circle cx="16" cy="17.5" r="2"/>
    <rect x="4" y="6.6" width="5" height="1.6" rx="0.8"/></svg>`,
  plane: `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
    <path d="M11 3.5 c0.6,-1 1.4,-1 2,0 l0.6 5 L21 12 v2 l-7.2,-1.6 L13.2 17 l2.3 2 v1.6 L12 19.4 8.5 20.6 V19 l2.3,-2 -0.6,-4.6 L3 14 v-2 l7.4,-3.5 Z"/></svg>`,
  heli: `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
    <rect x="4" y="4" width="16" height="1.7" rx="0.85"/>
    <rect x="11.2" y="5.5" width="1.6" height="2.2"/>
    <path d="M6.5 10.5 a5 4.4 0 0 1 10 0 v2.2 a4.4 4.4 0 0 1 -8.8 0 Z"/>
    <path d="M15.5 10.5 h5 l-1.4 2.6 h-3.6 Z"/>
    <rect x="6.5" y="16.2" width="10" height="1.5" rx="0.75"/></svg>`,
  bolt: `<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor">
    <path d="M13.5 2 L5.5 13.5 h4.4 L8.5 22 l8.2 -11.8 h-4.6 L14.8 2 Z"/></svg>`,
};

// Barre d'outils du poste de commandement (vue aérienne) : touches 1-4
const TOOLS = [
  ['1', ICON.truck, 'Sélection'],
  ['2', ICON.plane, 'Canadair'],
  ['3', ICON.heli, 'Hélico'],
  ['4', ICON.bolt, 'Feu'],
];

export class Hud {
  constructor() {
    // --- Combiné de bord : compteur | témoins & odomètre ---
    const dash = document.getElementById('dash');
    this.dash = dash;
    const spd = buildSpeedo();
    this.needle = spd.needle;
    this.digital = spd.digital;
    dash.appendChild(spd.svg);

    const side = document.createElement('div');
    side.id = 'dashSide';
    side.innerHTML = `
      <div id="lamps">
        <div class="lamp beacon" title="Gyrophares"></div>
        <div class="lamp fire" title="Feu actif"></div>
      </div>
      <div id="odo"></div>
      <div id="odoLabel">km</div>`;
    dash.appendChild(side);
    this.lampBeacon = side.querySelector('.lamp.beacon');
    this.lampFire = side.querySelector('.lamp.fire');

    this.odo = side.querySelector('#odo');
    this.odoCells = [];
    for (let i = 0; i < 5; i++) {
      const c = document.createElement('span');
      c.className = i === 4 ? 'odo-cell dec' : 'odo-cell';
      c.textContent = '0';
      this.odo.appendChild(c);
      this.odoCells.push(c);
    }
    this._odoStr = '';

    // --- Compas dédié (vent + feu) ---
    const comp = document.getElementById('compass');
    const cp = buildCompass();
    this.windRot = cp.windRot;
    this.fireRot = cp.fireRot;
    this.fireArm = cp.fireArm;
    comp.appendChild(cp.svg);
    const info = document.createElement('div');
    info.id = 'compInfo';
    info.innerHTML = `
      <div class="cinfo"><span class="ck wind">Vent</span><span id="windTxt">-</span></div>
      <div class="cinfo firel"><span class="ck fire">Feu</span><span id="fireTxt">calme</span></div>`;
    comp.appendChild(info);
    this.windTxt = info.querySelector('#windTxt');
    this.fireTxt = info.querySelector('#fireTxt');
    this.fireLine = info.querySelector('.cinfo.firel');

    // --- Talkie-walkie (bas-gauche) ---
    const radio = document.getElementById('radio');
    radio.appendChild(buildRadio());
    this.radioMsg = document.createElement('div');
    this.radioMsg.className = 'radio-msg';
    radio.appendChild(this.radioMsg);
    this.radio = radio;
    this._radioT = 0;

    // --- Barre d'outils RTS (visible seulement en vue aérienne) ---
    this.toolbar = document.getElementById('toolbar');
    this.toolSlots = TOOLS.map(([num, icon, label]) => {
      const slot = document.createElement('div');
      slot.className = 'tool-slot';
      slot.innerHTML = `<kbd>${num}</kbd><span class="tool-icon">${icon}</span><span class="tool-label">${label}</span>`;
      this.toolbar.appendChild(slot);
      return slot;
    });

    // --- Panneau des commandes ---
    this.controls = document.getElementById('controls');
    this.hint = document.getElementById('controlsHint');
    this.controlsVisible = true;
    this._rowsKey = '';
    this._shown = 0;          // vitesse affichée par l'aiguille (lissée)
    this._fdx = 0;            // direction de feu lissée (vecteur → pas de saut d'angle)
    this._fdz = 1;
    this._wasBurning = false;
  }

  toggleControls() {
    this.controlsVisible = !this.controlsVisible;
    this.controls.classList.toggle('hidden', !this.controlsVisible);
    this.hint.classList.toggle('show', !this.controlsVisible);
  }

  // Message radio : le talkie « émet » (ondes + LED) et affiche le texte
  // quelques secondes - appelé à l'appel/renvoi des renforts
  radioMessage(text) {
    this.radioMsg.textContent = text;
    this.radio.classList.add('tx');
    clearTimeout(this._radioT);
    this._radioT = setTimeout(() => this.radio.classList.remove('tx'), 3500);
  }

  // Liste des commandes selon le contexte : seules celles qui ont un sens à
  // cet instant apparaissent (vue aérienne, renfort tenu, visée…)
  _rows(s) {
    if (s.commandMode) {
      const r = [['1-4', 'choisir un outil']];
      if (s.tool === 1) {
        r.push(
          ['Clic D', 'sélectionner un camion (Maj : plusieurs)'],
          ['Clic D sol', 'y aller - ou arroser si c\'est sur le feu'],
          ['T', 'lance on/off'],
          ['X', 'reprise autonome'],
          ['R', 'rappel'],
          ['Ctrl+clic', 'désélectionner'],
        );
      } else if (s.tool === 2) {
        r.push(['Clic D glissé', 'tracer le largage (2 Canadairs)']);
      } else if (s.tool === 3) {
        r.push(['Clic D glissé', "peindre la zone d'eau"]);
      } else {
        r.push(['Clic D', 'foudre → départ de feu']);
      }
      r.push(
        ['Clic G glissé', 'déplacer la vue'],
        ['Molette', 'zoom'],
        ['Molette clic / Ctrl+clic', 'annuler'],
        ['Échap', 'menu pause'],
        ['V', 'quitter la vue aérienne'],
      );
      return r;
    }
    const r = [
      ['Z Q S D', 'conduire'],
      ['Espace', 'frein à main'],
      ['Clic G glissé', 'orbiter la caméra'],
      ['Molette', 'zoom'],
      ['Clic D (tenir)', 'viser la lance'],
    ];
    if (s.aiming) r.push(['Clic G', 'arroser']);
    r.push(['G', 'gyrophares']);
    r.push(['L', 'phares']);
    r.push(['C', s.convoyActive ? 'renvoyer les renforts' : 'appeler les renforts']);
    if (s.convoyActive && s.escortHeld) {
      r.push(
        ['Clic G', 'y aller'],
        ['Clic D', 'arroser ce point'],
        ['T', 'lance on/off'],
        ['X', 'mode autonome'],
        ['R', 'rappel au convoi'],
      );
    } else if (s.convoyActive) {
      r.push(['A / E (tenir)', 'commander un renfort']);
      r.push(['W (tenir)', 'commander toute l\'unité']);
    }
    r.push(['B', 'renfort global'], ['V', 'vue Canadair']);
    // R fait « rappel » quand on tient A/E : « retour au chemin » ne s'affiche
    // que hors de ce contexte, sinon le même raccourci apparaîtrait deux fois
    if (!(s.convoyActive && s.escortHeld)) r.push(['R', 'retour au chemin']);
    r.push(['F', 'départ de feu (test)'], ['Échap', 'menu pause'], ['H', 'masquer les commandes']);
    return r;
  }

  update(dt, s) {
    // Aiguille lissée (une vraie aiguille a de l'inertie)
    this._shown += (s.kmh - this._shown) * Math.min(1, dt * 8);
    const v = Math.min(MAX_KMH, Math.max(0, this._shown));
    this.needle.setAttribute('transform', `translate(${CX},${CY}) rotate(${(A0 + (v / MAX_KMH) * SWEEP).toFixed(2)})`);
    this.digital.textContent = Math.round(s.kmh);

    // Odomètre : "0012.3" - on ne touche au DOM que si un rouleau tourne
    const str = Math.min(9999.9, s.km).toFixed(1).padStart(6, '0');
    if (str !== this._odoStr) {
      this._odoStr = str;
      const digits = str.replace('.', '');
      for (let i = 0; i < 5; i++) this.odoCells[i].textContent = digits[i];
    }

    this.lampBeacon.classList.toggle('on', !!s.beacons);
    this.lampFire.classList.toggle('on', !!s.fire);

    // Vue aérienne : le combiné s'escamote, la barre d'outils monte
    this.dash.classList.toggle('down', !!s.commandMode);
    this.toolbar.classList.toggle('show', !!s.commandMode);
    if (s.commandMode) {
      for (let i = 0; i < this.toolSlots.length; i++) {
        this.toolSlots[i].classList.toggle('active', s.tool === i + 1);
      }
    }

    // Compas : flèche de vent (force → longueur), marqueur de feu sur l'anneau
    const wb = bearingDeg(s.windX, s.windZ, s.camYaw);
    const wsc = (0.72 + Math.min(1, s.windSpeed) * 0.5).toFixed(2);
    this.windRot.setAttribute('transform', `rotate(${wb.toFixed(1)}) scale(${wsc})`);
    this.windTxt.textContent = WIND_LABELS[s.windSpeed < 0.45 ? 0 : s.windSpeed < 0.7 ? 1 : 2];
    if (s.fireBurning > 0) {
      // Lissage sur le VECTEUR (pas l'angle : pas de saut à ±180°). Au tout
      // premier foyer on colle direct, sinon la flèche balaierait depuis son
      // ancienne orientation.
      if (!this._wasBurning) { this._fdx = s.fireDx; this._fdz = s.fireDz; }
      const k = Math.min(1, dt * 4);
      this._fdx += (s.fireDx - this._fdx) * k;
      this._fdz += (s.fireDz - this._fdz) * k;
      this.fireArm.style.display = '';
      this.fireRot.setAttribute('transform', `translate(60,60) rotate(${bearingDeg(this._fdx, this._fdz, s.camYaw).toFixed(1)})`);
      this.fireTxt.textContent = `${Math.round(s.fireDist)} m`;
      this.fireLine.classList.add('on');
    } else {
      this.fireArm.style.display = 'none';
      this.fireTxt.textContent = 'calme';
      this.fireLine.classList.remove('on');
    }
    this._wasBurning = s.fireBurning > 0;

    // Commandes contextuelles : reconstruites uniquement quand ça change
    if (!this.controlsVisible) return;
    const rows = this._rows(s);
    const key = rows.map((r) => r[0] + r[1]).join('|');
    if (key !== this._rowsKey) {
      this._rowsKey = key;
      this.controls.innerHTML = rows
        .map(([k, label]) => `<div class="crow"><kbd>${k}</kbd><span>${label}</span></div>`)
        .join('');
    }
  }
}
