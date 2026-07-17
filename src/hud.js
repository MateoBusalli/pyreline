// Tableau de bord de camion : compteur analogique (cerclage métallique + reflet
// de verre), odomètre à rouleaux, témoins, un COMPAS dédié (vent + relèvement du
// feu) et le panneau des commandes contextuelles, masquable avec H et animé.
// Tout est en DOM/SVG : aucun coût côté rendu three.js.

const SWEEP = 240;       // amplitude de l'aiguille (degrés)
const A0 = -SWEEP / 2;   // angle du zéro
const CX = 90, CY = 96, R = 74;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, parent) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const k in attrs) e.setAttribute(k, attrs[k]);
  if (parent) parent.appendChild(e);
  return e;
}

// Angle (deg) de l'aiguille pour une valeur v sur un cadran [0..max]
function needleAngle(v, max) {
  return A0 + (clamp(v, 0, max) / max) * SWEEP;
}
// Point sur le cadran (tracé des arcs et graduations)
function ptOn(v, max, r) {
  const a = (needleAngle(v, max) * Math.PI) / 180;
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

// Cadran analogique réaliste de poids-lourd : cerclage graphite, cadran noir
// rétroéclairé, zone rouge, graduations blanches, aiguille orange, afficheur
// central. Générique (compteur de vitesse ET compte-tours) - `id` unique pour
// que les dégradés SVG des deux jauges ne se marchent pas dessus.
function buildGauge({ id, max, major, minor, redFrom, sub }) {
  const svg = svgEl('svg', { viewBox: '0 0 180 184', class: 'gauge-svg' });
  const defs = svgEl('defs', {}, svg);
  // Cerclage graphite (métal sombre), reflet en haut
  const bez = svgEl('linearGradient', { id: id + 'Bez', x1: 0, y1: 0, x2: 0.5, y2: 1 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#6e757c' }, bez);
  svgEl('stop', { offset: 0.5, 'stop-color': '#31363c' }, bez);
  svgEl('stop', { offset: 1, 'stop-color': '#14171a' }, bez);
  // Cadran noir profond
  const face = svgEl('radialGradient', { id: id + 'Face', cx: 0.5, cy: 0.4, r: 0.85 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#2a2f35' }, face);
  svgEl('stop', { offset: 0.7, 'stop-color': '#14171b' }, face);
  svgEl('stop', { offset: 1, 'stop-color': '#0a0c0e' }, face);
  // Rétroéclairage chaud diffus près de l'échelle
  const glow = svgEl('radialGradient', { id: id + 'Glow', cx: 0.5, cy: 0.5, r: 0.5 }, defs);
  svgEl('stop', { offset: 0.62, 'stop-color': 'rgba(255,190,110,0)' }, glow);
  svgEl('stop', { offset: 0.92, 'stop-color': 'rgba(255,190,110,0.16)' }, glow);
  svgEl('stop', { offset: 1, 'stop-color': 'rgba(255,190,110,0)' }, glow);
  const glass = svgEl('linearGradient', { id: id + 'Glass', x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  svgEl('stop', { offset: 0, 'stop-color': '#ffffff', 'stop-opacity': 0.16 }, glass);
  svgEl('stop', { offset: 1, 'stop-color': '#ffffff', 'stop-opacity': 0 }, glass);
  const clip = svgEl('clipPath', { id: id + 'Clip' }, defs);
  svgEl('circle', { cx: CX, cy: CY, r: R + 4 }, clip);

  // Boîtier
  svgEl('circle', { cx: CX, cy: CY, r: R + 12, fill: `url(#${id}Bez)` }, svg);
  svgEl('circle', { cx: CX, cy: CY, r: R + 5.5, fill: 'none', stroke: '#0b0d0f', 'stroke-width': 2 }, svg);
  svgEl('circle', { cx: CX, cy: CY, r: R + 4, fill: `url(#${id}Face)` }, svg);
  svgEl('circle', { cx: CX, cy: CY, r: R + 4, fill: `url(#${id}Glow)` }, svg);

  // Zone rouge (redFrom → max)
  if (redFrom != null) {
    const [rx, ry] = ptOn(redFrom, max, R);
    const [bx, by] = ptOn(max, max, R);
    const large = ((max - redFrom) / max) * SWEEP > 180 ? 1 : 0;
    svgEl('path', { d: `M ${rx} ${ry} A ${R} ${R} 0 ${large} 1 ${bx} ${by}`, fill: 'none', stroke: '#c2352a', 'stroke-width': 5 }, svg);
  }

  // Graduations mineures + majeures chiffrées
  for (let v = 0; v <= max + 1e-6; v += minor) {
    const isMajor = Math.abs(v / major - Math.round(v / major)) < 1e-6;
    const inRed = redFrom != null && v >= redFrom - 1e-6;
    const [x1, y1] = ptOn(v, max, isMajor ? 60 : 65);
    const [x2, y2] = ptOn(v, max, 71);
    svgEl('line', {
      x1, y1, x2, y2,
      stroke: inRed ? '#ff6a52' : isMajor ? '#eef2f5' : '#8b949c',
      'stroke-width': isMajor ? 2.6 : 1.2,
    }, svg);
    if (isMajor) {
      const [tx, ty] = ptOn(v, max, 47);
      svgEl('text', {
        x: tx, y: ty + 3.6, fill: inRed ? '#ff8b76' : '#dfe6ec', 'font-size': 11, 'font-weight': 700,
        'text-anchor': 'middle', 'font-family': 'Segoe UI, system-ui, sans-serif',
      }, svg).textContent = Math.round(v);
    }
  }

  // Afficheur central (vitesse chiffrée ou rapport engagé) + sous-titre
  const digital = svgEl('text', {
    x: CX, y: 128, fill: '#ffce7a', 'font-size': 18, 'font-weight': 700,
    'text-anchor': 'middle', 'font-family': 'Consolas, monospace',
  }, svg);
  svgEl('text', {
    x: CX, y: 145, fill: '#93a0a8', 'font-size': 8.5, 'letter-spacing': 1,
    'text-anchor': 'middle', 'font-family': 'Segoe UI, system-ui, sans-serif',
  }, svg).textContent = sub;

  // Aiguille orange + moyeu chromé
  const needle = svgEl('g', { transform: `translate(${CX},${CY}) rotate(${A0})` }, svg);
  svgEl('polygon', { points: '0,12 3.2,4 -3.2,4', fill: '#7a1e12' }, needle);
  svgEl('polygon', { points: '0,-58 2.7,6 -2.7,6', fill: '#ff5a2a' }, needle);
  svgEl('circle', { cx: 0, cy: 0, r: 6.5, fill: '#1b1e22', stroke: '#5a636b', 'stroke-width': 1.5 }, needle);
  svgEl('circle', { cx: 0, cy: 0, r: 2.2, fill: '#c7ced4' }, needle);

  // Reflet de verre
  svgEl('ellipse', {
    cx: CX, cy: CY - 26, rx: 60, ry: 38, fill: `url(#${id}Glass)`,
    'clip-path': `url(#${id}Clip)`, 'pointer-events': 'none',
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

// Talkie-walkie (bas-gauche), en HTML : combiné PORTATIF vertical - antenne
// coudée sur le dessus, LED d'émission, haut-parleur rond, écran phosphore qui
// affiche les commandes de l'unité (les lignes clignotent à l'appui), et un
// clavier factice sous l'écran. Renvoie { root, screenRows, screenMsg }.
function buildRadio() {
  const root = document.createElement('div');
  root.className = 'radio';
  // Boutons factices du clavier (3×2) : purement décoratifs
  const pad = Array.from({ length: 6 }, () => '<span class="pad-btn"></span>').join('');
  root.innerHTML = `
    <div class="radio-antenna"></div>
    <div class="radio-body">
      <div class="radio-top">
        <span class="radio-speaker"></span>
        <span class="radio-led" title="Émission"></span>
      </div>
      <div class="radio-screen">
        <div class="rs-head"><span>UNITÉ</span><span class="rs-ch">CH18</span></div>
        <div class="rs-rows"></div>
        <div class="rs-msg"></div>
        <div class="rs-scan"></div>
      </div>
      <div class="radio-pad">${pad}</div>
    </div>`;
  return {
    root,
    screenRows: root.querySelector('.rs-rows'),
    screenMsg: root.querySelector('.rs-msg'),
  };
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
  // Gyrophare : dôme sur socle + éclats latéraux
  gyro: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
    <rect x="5" y="17" width="14" height="3" rx="1.2"/>
    <path d="M8 17 v-1.5 a4 4 0 0 1 8 0 V17 Z"/>
    <rect x="11" y="6" width="2" height="4" rx="1"/>
    <path d="M4.5 10 l2.6 1.1 M19.5 10 l-2.6 1.1 M12 3.2 v1.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
  // Sirène : pavillon de haut-parleur + ondes sonores
  siren: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
    <path d="M3 9.5 h3.5 L11 5.5 v13 L6.5 14.5 H3 Z"/>
    <path d="M14 8.5 a5 5 0 0 1 0 7 M16.6 6 a8.5 8.5 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  // Phares : optique + faisceau
  lights: `<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
    <path d="M4 5.5 a6.5 6.5 0 0 1 0 13 h2.5 a6.5 6.5 0 0 0 0 -13 Z"/>
    <path d="M13 8 h5 M13 12 h6.2 M13 16 h5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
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
    // --- Tableau de bord CCF : compteur de vitesse (gauche) · console centrale
    // (odomètre + interrupteurs enclenchables + témoin feu) · compte-tours
    // (droite). Look de vraie planche de bord : cadrans noirs rétroéclairés. ---
    const dash = document.getElementById('dash');
    this.dash = dash;

    // Compteur de vitesse
    const spd = buildGauge({ id: 'spd', max: 120, major: 20, minor: 10, redFrom: 100, sub: 'km/h' });
    this.speedNeedle = spd.needle;
    this.speedDigital = spd.digital;
    const spdWrap = document.createElement('div');
    spdWrap.className = 'gauge';
    spdWrap.appendChild(spd.svg);
    dash.appendChild(spdWrap);

    // Console centrale
    const center = document.createElement('div');
    center.id = 'dashCenter';
    dash.appendChild(center);

    // Odomètre à rouleaux (distance totale)
    const odoWrap = document.createElement('div');
    odoWrap.id = 'odoWrap';
    odoWrap.innerHTML = '<div id="odo"></div><div id="odoLabel">km · total</div>';
    center.appendChild(odoWrap);
    this.odo = odoWrap.querySelector('#odo');
    this.odoCells = [];
    for (let i = 0; i < 5; i++) {
      const c = document.createElement('span');
      c.className = i === 4 ? 'odo-cell dec' : 'odo-cell';
      c.textContent = '0';
      this.odo.appendChild(c);
      this.odoCells.push(c);
    }
    this._odoStr = '';

    // Interrupteurs enclenchables : gyro (G), sirène (N), phares (L). Ils
    // s'illuminent quand actifs ; la sirène se grise sans les gyros.
    const switches = document.createElement('div');
    switches.id = 'dashSwitches';
    const mkSwitch = (cls, key, icon, title) => {
      const el = document.createElement('div');
      el.className = `sw ${cls}`;
      el.title = title;
      el.innerHTML = `<span class="sw-icon">${icon}</span><span class="sw-key">${key}</span>`;
      switches.appendChild(el);
      return el;
    };
    this.swGyro = mkSwitch('gyro', 'G', ICON.gyro, 'Gyrophares');
    this.swSiren = mkSwitch('siren', 'N', ICON.siren, 'Sirène deux-tons (gyros requis)');
    this.swLights = mkSwitch('lights', 'L', ICON.lights, 'Phares');
    center.appendChild(switches);

    // Témoin feu de la planche de bord
    const warn = document.createElement('div');
    warn.id = 'dashWarn';
    warn.innerHTML = '<span class="lamp fire" title="Feu actif"></span><span class="warn-lbl">FEU</span>';
    center.appendChild(warn);
    this.lampFire = warn.querySelector('.lamp.fire');

    // Compte-tours (rapport engagé au centre)
    const tac = buildGauge({ id: 'tac', max: 4, major: 1, minor: 0.5, redFrom: 3, sub: 'tr/min ×1000' });
    this.tachNeedle = tac.needle;
    this.tachDigital = tac.digital;
    const tacWrap = document.createElement('div');
    tacWrap.className = 'gauge';
    tacWrap.appendChild(tac.svg);
    dash.appendChild(tacWrap);
    this._tachShown = 0;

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

    // Badge « vue carte » (touche V) posé sous le compas
    this.mapKey = document.createElement('div');
    this.mapKey.id = 'mapKey';
    this.mapKey.innerHTML = `<kbd>V</kbd><span>vue tactique</span>`;
    comp.appendChild(this.mapKey);
    this.mapKeySpan = this.mapKey.querySelector('span'); // pas de querySelector par frame

    // --- Talkie-walkie (bas-gauche) : combiné agrandi dont l'ÉCRAN affiche les
    // commandes de l'unité (appel/renvoi, déplacement des renforts, renfort
    // global). Chaque ligne clignote quand on presse sa touche. ---
    const radio = document.getElementById('radio');
    const rb = buildRadio();
    radio.appendChild(rb.root);
    this.radioRows = rb.screenRows;   // lignes de commande sur l'écran
    this.radioMsg = rb.screenMsg;     // ligne de message transitoire
    this.radio = radio;
    this._radioT = 0;
    this._radioKeysKey = '';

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

  // Panneau de droite : les actions de PILOTAGE (conduite, caméra, lance). Les
  // bascules du véhicule sont sur le tableau de bord, les ordres à l'unité sur
  // le talkie, la vue carte sur le compas, le menu sur l'engrenage.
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
      );
      return r;
    }
    const r = [
      ['Z Q S D', 'conduire'],
      ['Espace', 'frein à main'],
      ['Clic G glissé', 'orbiter la caméra'],
      ['Molette', 'zoom'],
    ];
    // Pick-up : pas de lance - le clic droit tient la torche de contre-feu.
    // VTP : ni lance ni torche, mais la porte coulissante (O).
    if (s.vehicle === 'pickup') {
      r.push(['Clic D (tenir)', 'torche : contre-feu']);
    } else if (s.vehicle === 'vtp') {
      r.push(['Clic D', s.troopsOut ? "rappeler l'équipe au sol" : 'déployer l’équipe (tranchée coupe-feu)']);
    } else {
      r.push(['Clic D (tenir)', 'viser la lance']);
    }
    if (s.aiming && s.vehicle !== 'pickup' && s.vehicle !== 'vtp') r.push(['Clic G', 'arroser']);
    // R fait « rappel » quand on tient A/E (montré sur le talkie) ; sinon il
    // remet le camion sur le chemin
    if (!(s.convoyActive && s.escortHeld)) r.push(['R', 'retour au chemin']);
    r.push(['Tab (tenir)', 'changer de véhicule']);
    r.push(['H', 'masquer les commandes']);
    return r;
  }

  // Écran du talkie : commandes de l'UNITÉ (contextuelles). Chaque ligne porte
  // son ou ses code(s) physique(s) pour clignoter à l'appui. C appelle/renvoie ;
  // renfort tenu (A/E/W) → ses ordres ; sinon comment tenir un renfort.
  _unitRows(s) {
    const r = [{ k: 'C', l: s.convoyActive ? "renvoyer l'unité" : "appeler l'unité", c: ['KeyC'] }];
    if (s.convoyActive && s.escortHeld) {
      r.push(
        { k: 'clic G', l: 'y aller', c: [] },
        { k: 'clic D', l: 'arroser', c: [] },
        { k: 'T', l: 'lance', c: ['KeyT'] },
        { k: 'X', l: 'autonome', c: ['KeyX'] },
        { k: 'R', l: 'rappel', c: ['KeyR'] },
      );
    } else if (s.convoyActive) {
      r.push(
        { k: 'A / E', l: 'tenir : 1 renfort', c: ['KeyQ', 'KeyE'] },
        { k: 'W', l: "tenir : toute l'unité", c: ['KeyZ'] },
      );
    }
    r.push({ k: 'B', l: s.brigadeActive ? 'renforts déployés' : 'renfort global', c: ['KeyB'] });
    return r;
  }

  // Fait clignoter la (les) ligne(s) du talkie correspondant à un code touche
  // physique - appelé par main.js à chaque appui utile.
  flashUnitKey(code) {
    if (!this.radioRows) return;
    const rows = this.radioRows.querySelectorAll(`.rk-row[data-codes~="${code}"]`);
    rows.forEach((row) => {
      row.classList.remove('flash');
      void row.offsetWidth; // relance l'animation même sur appuis rapprochés
      row.classList.add('flash');
    });
  }

  update(dt, s) {
    // Le DOM n'est touché QUE si la valeur affichée change : écrire le même
    // textContent/transform 60 fois par seconde a un coût réel (style +
    // layout), et à l'arrêt rien ne bouge sur le combiné.
    const W = (key, el, val, attr) => {
      if (this[key] === val) return;
      this[key] = val;
      if (attr) el.setAttribute(attr, val);
      else el.textContent = val;
    };

    // Compteur de vitesse : aiguille lissée (inertie) + rappel chiffré
    this._shown += (s.kmh - this._shown) * Math.min(1, dt * 8);
    W('_wSpN', this.speedNeedle,
      `translate(${CX},${CY}) rotate(${needleAngle(this._shown, 120).toFixed(2)})`, 'transform');
    W('_wSpD', this.speedDigital, String(Math.round(s.kmh)));

    // Compte-tours : régime (0..~1,1) et rapport viennent de la boîte
    // AUTOMATIQUE du camion - source unique, partagée avec le son moteur.
    // Cadran 0..4 (×1000 tr/min) : régime normalisé × 4.
    const rpm = s.rpm != null ? s.rpm : 0;
    this._tachShown += (rpm - this._tachShown) * Math.min(1, dt * 8);
    W('_wTaN', this.tachNeedle,
      `translate(${CX},${CY}) rotate(${needleAngle(this._tachShown * 4, 4).toFixed(2)})`, 'transform');
    W('_wTaD', this.tachDigital, s.kmh < 2 ? 'N' : String((s.gear || 0) + 1));

    // Odomètre : "0012.3" - on ne touche au DOM que si un rouleau tourne
    const str = Math.min(9999.9, s.km).toFixed(1).padStart(6, '0');
    if (str !== this._odoStr) {
      this._odoStr = str;
      const digits = str.replace('.', '');
      for (let i = 0; i < 5; i++) this.odoCells[i].textContent = digits[i];
    }

    // Interrupteurs de bord (état allumé) : gyro, sirène (grisée sans gyros),
    // phares. Le témoin de feu reste dans le bandeau latéral.
    this.swGyro.classList.toggle('on', !!s.beacons);
    this.swSiren.classList.toggle('on', !!s.siren);
    this.swSiren.classList.toggle('disabled', !s.beacons);
    this.swLights.classList.toggle('on', !!s.lights);
    this.lampFire.classList.toggle('on', !!s.fire);

    // Vue aérienne : le combiné s'escamote, la barre d'outils monte
    this.dash.classList.toggle('down', !!s.commandMode);
    this.toolbar.classList.toggle('show', !!s.commandMode);
    if (s.commandMode) {
      for (let i = 0; i < this.toolSlots.length; i++) {
        this.toolSlots[i].classList.toggle('active', s.tool === i + 1);
      }
    }

    // Badge « vue tactique » : bascule le libellé selon l'état
    this.mapKey.classList.toggle('active', !!s.commandMode);
    this.mapKey.querySelector('span').textContent = s.commandMode ? 'quitter la vue' : 'vue tactique';

    // Écran du talkie : lignes de commande de l'unité (reconstruites au besoin).
    // On ne les régénère que si le contenu change, pour ne pas casser un
    // clignotement en cours.
    const urows = this._unitRows(s);
    const ukey = urows.map((r) => r.k + r.l).join('|');
    if (ukey !== this._radioKeysKey) {
      this._radioKeysKey = ukey;
      this.radioRows.innerHTML = urows
        .map((o) => `<div class="rk-row" data-codes="${o.c.join(' ')}"><span class="rk-key">${o.k}</span><span class="rk-lbl">${o.l}</span></div>`)
        .join('');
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
