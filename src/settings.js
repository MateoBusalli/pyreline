// Menu Paramètres (bouton ⚙) : met le jeu en pause tant qu'il est ouvert.
// Chaque contrôle écrit dans `settings` et prévient main.js via onChange pour
// appliquer le réglage à chaud (ou déclencher un respawn / un rebuild).

export const settings = {
  vehicle: 'ccf',       // ccf | pickup | vtp | ambu : choisi via la roue Tab (les renforts restent en CCF)
  spawnBiome: 'auto',   // auto | plaine | foret | montagne
  ambiance: 'jour',     // jour | doree | crepuscule
  wind: 'auto',         // auto | faible | moyen | fort
  autoFire: true,       // les feux démarrent seuls
  fireDist: 300,        // distance à parcourir avant les premiers feux (m)
  autoCanadair: true,   // largages Canadair automatiques (sécurité civile)
  canadairCd: 25,       // rechargement des Canadairs (s)
  heliCd: 18,           // rechargement de l'hélico (s)
  // Composition du renfort global (B) : liste ORDONNÉE de modèles
  // ('ccf' | 'pickup' | 'vtp'), l'ordre = l'ordre de la colonne. 9 max
  // (BRIGADE_MAX) - éditée dans l'onglet Brigade (glisser-déposer).
  brigadeComp: ['ccf', 'ccf', 'ccf', 'ccf', 'ccf', 'ccf'],
  // Modèle des 2 escortes de l'unité (touche C) : changé en jeu avec la roue
  // Tab en maintenant A / E / W (voir main.js), et mémorisé ici
  convoyComp: ['ccf', 'ccf'],
  grass: true,          // afficher les brins d'herbe
  wheat: true,          // afficher les épis de blé
  volMaster: 80,        // volume général (%)
  volSfx: 100,          // volume des effets : feu, eau, moteurs, sirènes (%)
  volAmb: 60,           // volume de l'ambiance : vent, oiseaux, grillons (%)
  renderScale: 100,     // échelle de rendu interne (% de la fenêtre)
  autoRes: true,        // baisse l'échelle d'elle-même quand le jeu passe sous ~40 FPS
  ao: false,            // occlusion ambiante (GTAO, la passe la plus chère)
  dof: true,            // flou tilt-shift haut/bas de l'écran (effet maquette)
  chromatic: false,     // aberration chromatique (frange de lentille aux bords)
  camStyle: 'iso',      // iso : caméra haute à angle fixe | chase : poursuite derrière le véhicule
  styleV: 1,            // version de la direction artistique (migrations ci-dessous)
  shadowHigh: true,     // ombres 2048² (sinon 1024²)
  msaa: true,           // anticrénelage MSAA 4× (sinon aucun)
  // Finesse du pas des VOLUMES raymarchés (feu, fumée). C'est le poste le
  // plus cher de la scène dès qu'un grand foyer remplit l'écran : le coût y
  // est en pas × surface écran, donc baisser ce curseur se sent tout de
  // suite. À 60 % le grain du front se voit un peu plus, rien d'autre.
  fireQuality: 100,     // qualité des volumes de feu et de fumée (%)
};

// Véhicules jouables (roue Tab, escortes). Un vieux cache qui en nommerait un
// autre retombe sur le CCF (voir les gardes-fous plus bas).
const VEHICLES = ['ccf', 'pickup', 'vtp', 'ambu'];

// Réglages persistés en cache navigateur : rechargés au boot, écrits à chaque
// changement. Seules les clés connues sont reprises (un vieux cache n'injecte
// jamais de clé morte).
const STORE_KEY = 'pyreline-settings';
try {
  const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
  for (const k in saved) {
    if (k in settings) settings[k] = saved[k];
  }
  // Migrations : les anciens réglages (« brigadeCount » puis compteurs
  // brigadeCcf/Pickup/Vtp) se convertissent en liste de composition
  if (!Array.isArray(saved.brigadeComp)) {
    const nC = typeof saved.brigadeCcf === 'number' ? saved.brigadeCcf
      : typeof saved.brigadeCount === 'number' ? saved.brigadeCount : -1;
    if (nC >= 0) {
      const comp = [];
      for (let i = 0; i < nC; i++) comp.push('ccf');
      for (let i = 0; i < (saved.brigadePickup || 0); i++) comp.push('pickup');
      for (let i = 0; i < (saved.brigadeVtp || 0); i++) comp.push('vtp');
      settings.brigadeComp = comp;
    }
  }
  // Direction artistique « folio » (styleV 1) : l'AO et l'aberration
  // chromatique n'en font plus partie - un vieux cache les rallumerait.
  if (!saved.styleV) { settings.ao = false; settings.chromatic = false; settings.styleV = 1; }
} catch { /* cache illisible : on repart des défauts */ }
// Assainissement (vieux cache, valeurs inconnues) : types valides, 9 max
settings.brigadeComp = settings.brigadeComp
  .filter((m) => m === 'ccf' || m === 'pickup' || m === 'vtp')
  .slice(0, 9);
if (settings.brigadeComp.length === 0) settings.brigadeComp = ['ccf'];
// Escortes de l'unité : exactement 2 modèles valides
{
  const c = Array.isArray(settings.convoyComp) ? settings.convoyComp : [];
  settings.convoyComp = [0, 1].map((i) => (VEHICLES.includes(c[i]) ? c[i] : 'ccf'));
}
// Garde-fou : un vieux cache ne peut pas injecter un modèle de véhicule inconnu
if (!VEHICLES.includes(settings.vehicle)) settings.vehicle = 'ccf';

// Exportée : la roue de véhicule (Tab) persiste aussi son choix
export function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  } catch { /* stockage indisponible (navigation privée…) : tant pis */ }
}

const CHECK_SVG = `<svg viewBox="0 0 28 28" width="34" height="34" style="margin:-9px 0 0 -2px;overflow:visible" aria-hidden="true">
  <path d="M3 15 C6 17, 8 20, 10 24 C14 14, 19 7, 29 -1" fill="none" stroke="#2f6bff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

const BIOMES = [['auto', 'Aléatoire'], ['plaine', 'Plaine'], ['foret', 'Forêt'], ['montagne', 'Montagne']];
const WINDS = [['auto', 'Auto'], ['faible', 'Faible'], ['moyen', 'Moyen'], ['fort', 'Fort']];
const AMBIANCES = [['jour', 'Journée'], ['doree', 'Heure dorée'], ['crepuscule', 'Crépuscule'], ['nuit', 'Nuit']];

const MAX_UNITS = 9; // = BRIGADE_MAX (brigade.js) - pas d'import pour rester léger

// Mini-silhouettes de profil des véhicules (style papier du jeu), roulant
// vers la droite : cabine à droite, roues à arches, gyrophare bleu, liseré
// sombre de bas de caisse. Chaque type a une silhouette VRAIMENT distincte :
// citerne haute (CCF), benne basse découverte (VLHR), fourgon vitré (VTP).
const svgIco = (inner) => `<svg viewBox="0 0 52 28" class="bg-ico">
  <g stroke="#5d4530" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round">${inner}</g></svg>`;
const WHEEL = (cx) => `
  <path d="M${cx - 5.6} 20.6 a5.6 5.6 0 0 1 11.2 0 z" fill="#8d1d20" stroke="none"/>
  <circle cx="${cx}" cy="21" r="4" fill="#22242a"/>
  <circle cx="${cx}" cy="21" r="1.7" fill="#9aa0a8" stroke-width="0.9"/>`;
const ICON_CCF = svgIco(`
  <rect x="1.5" y="7.5" width="31" height="12" rx="2" fill="#d8262c"/>
  <rect x="4" y="9.6" width="21" height="6" rx="3" fill="#f3e7cd"/>
  <circle cx="20.5" cy="12.6" r="1.5" fill="#e6d3ae" stroke-width="0.9"/>
  <path d="M32.5 7.5 h7.8 c0.9 0 1.7 0.35 2.3 1 l4.9 5.2 v5.8 h-15 z" fill="#d8262c"/>
  <path d="M38.6 9.3 h1.5 c0.5 0 0.9 0.2 1.2 0.55 l2.9 3.15 h-5.6 z" fill="#a8d8f0"/>
  <rect x="1.5" y="16.6" width="46" height="2.9" rx="1.2" fill="#8d1d20" stroke-width="0.9"/>
  <rect x="26" y="4.6" width="5" height="3" rx="1.2" fill="#2b62c6"/>
  <path d="M2.5 7.5 v-1.6" stroke-width="1.1"/>
  ${WHEEL(10.5)}${WHEEL(38.5)}`);
const ICON_VLHR = svgIco(`
  <path d="M2 10.6 h2.5 v-1.8 h2 v1.8 h19 v6.6 h-23.5 z" fill="#d8262c"/>
  <rect x="6.5" y="11.8" width="15" height="4" rx="2" fill="#f3e7cd"/>
  <path d="M25.5 17.2 v-9 c0-1 0.7-1.7 1.7-1.7 h6.6 c0.9 0 1.7 0.35 2.3 1 l4.9 5.1 v4.6 z" fill="#d8262c"/>
  <path d="M28.3 8 h4.6 c0.5 0 0.9 0.2 1.2 0.55 l3.4 3.65 h-9.2 z" fill="#a8d8f0"/>
  <path d="M41 12.4 h5 v4.8 h-4.5 z" fill="#d8262c"/>
  <path d="M43.8 11.4 v6 M46 12.6 v4.4" stroke="#fff3dd" stroke-width="1.5"/>
  <rect x="2" y="15.6" width="44" height="1.9" rx="0.9" fill="#8d1d20" stroke-width="0.9"/>
  <rect x="29.5" y="3.2" width="4.4" height="2.8" rx="1.1" fill="#2b62c6"/>
  ${WHEEL(11)}${WHEEL(36.5)}`);
const ICON_VTP = svgIco(`
  <path d="M2.5 6.5 h35.5 c1 0 1.9 0.4 2.6 1.1 l5.9 5.6 v6 h-46 z" fill="#d8262c"/>
  <path d="M39.8 8.3 h1.2 c0.5 0 1 0.2 1.3 0.55 l3.6 3.55 h-6.1 z" fill="#a8d8f0"/>
  <rect x="6" y="8.8" width="10" height="4.6" rx="1.4" fill="#a8d8f0"/>
  <rect x="19" y="8.8" width="10" height="4.6" rx="1.4" fill="#a8d8f0"/>
  <path d="M33.5 6.8 v9.4" stroke-width="0.9"/>
  <rect x="2.5" y="16.2" width="44" height="2.9" rx="1.2" fill="#8d1d20" stroke-width="0.9"/>
  <rect x="17" y="3.6" width="5" height="3" rx="1.2" fill="#2b62c6"/>
  ${WHEEL(11.5)}${WHEEL(38)}`);

export class SettingsUI {
  constructor(onChange, onPause) {
    // Chaque changement est persisté en cache avant d'être appliqué
    this.onChange = (key) => {
      persist();
      onChange(key);
    };
    this.onPause = onPause;

    // Bouton engrenage (coin haut-droit)
    const gear = document.createElement('button');
    gear.id = 'gear';
    gear.innerHTML = '<span>⚙</span>'; // seule l'icône tourne au survol, pas le bouton
    gear.title = 'Paramètres';
    document.body.appendChild(gear);

    // Rappel de raccourci sous l'engrenage : Échap ouvre/ferme ce menu
    const gearHint = document.createElement('div');
    gearHint.id = 'gearHint';
    gearHint.innerHTML = '<kbd>ÉCHAP</kbd>';
    document.body.appendChild(gearHint);

    // Voile + panneau modal
    const overlay = document.createElement('div');
    overlay.id = 'settingsOverlay';
    overlay.innerHTML = `<div id="settingsPanel"></div>`;
    document.body.appendChild(overlay);
    this.overlay = overlay;
    const panel = overlay.querySelector('#settingsPanel');

    panel.appendChild(this._title('Paramètres'));

    // --- Onglets : Partie / Brigade / Graphismes / Audio ---
    const tabBar = document.createElement('div');
    tabBar.className = 'settings-tabs';
    panel.appendChild(tabBar);
    // Tous les onglets vivent EMPILÉS dans cette grille : le panneau prend la
    // hauteur du plus grand, et ne bouge donc jamais en naviguant
    const panesWrap = document.createElement('div');
    panesWrap.className = 'settings-panes';
    panel.appendChild(panesWrap);
    this._panes = {};
    this._tabBtns = {};
    const addTab = (id, label) => {
      const b = document.createElement('button');
      b.className = 'settings-tab';
      b.textContent = label;
      b.addEventListener('click', () => this._showTab(id));
      tabBar.appendChild(b);
      const pane = document.createElement('div');
      pane.className = 'settings-pane';
      panesWrap.appendChild(pane);
      this._tabBtns[id] = b;
      this._panes[id] = pane;
      return pane;
    };
    const tGame = addTab('partie', 'Partie');
    const tBrigade = addTab('brigade', 'Brigade');
    const tGfx = addTab('gfx', 'Graphismes');
    const tAudio = addTab('audio', 'Audio');

    tGame.appendChild(this._select('Biome au départ', BIOMES, 'spawnBiome'));
    tGame.appendChild(this._select('Ambiance', AMBIANCES, 'ambiance'));
    tGame.appendChild(this._select('Force du vent', WINDS, 'wind'));
    tGame.appendChild(this._toggle('Feux spontanés', 'autoFire'));
    this._distRow = this._range('Distance avant les feux', 'fireDist', 0, 2000, 100, (v) => `${v} m`);
    tGame.appendChild(this._distRow);
    tGame.appendChild(this._toggle('Largages Canadair auto', 'autoCanadair'));
    tGame.appendChild(this._range('Rechargement Canadair', 'canadairCd', 5, 90, 5, (v) => `${v} s`));
    tGame.appendChild(this._range('Rechargement hélico', 'heliCd', 5, 60, 1, (v) => `${v} s`));

    this._buildBrigade(tBrigade);

    this._gpu = document.createElement('div');
    this._gpu.className = 'settings-gpu';
    tGfx.appendChild(this._gpu);
    tGfx.appendChild(this._select('Caméra', [['iso', 'Haute, angle fixe'], ['chase', 'Poursuite']], 'camStyle'));
    tGfx.appendChild(this._range('Échelle de rendu', 'renderScale', 50, 100, 5, (v) => `${v} %`));
    tGfx.appendChild(this._toggle('Résolution auto', 'autoRes'));
    tGfx.appendChild(this._toggle('Occlusion ambiante', 'ao'));
    tGfx.appendChild(this._toggle('Flou de maquette', 'dof'));
    tGfx.appendChild(this._toggle('Aberration chromatique', 'chromatic'));
    tGfx.appendChild(this._toggle('Ombres nettes', 'shadowHigh'));
    tGfx.appendChild(this._toggle('Anticrénelage (MSAA)', 'msaa'));
    tGfx.appendChild(this._range('Qualité du feu', 'fireQuality', 40, 100, 10, (v) => `${v} %`));
    tGfx.appendChild(this._toggle("Afficher l'herbe", 'grass'));
    tGfx.appendChild(this._toggle('Afficher le blé', 'wheat'));

    tAudio.appendChild(this._range('Volume général', 'volMaster', 0, 100, 5, (v) => `${v} %`));
    tAudio.appendChild(this._range('Effets', 'volSfx', 0, 100, 5, (v) => `${v} %`));
    tAudio.appendChild(this._range('Ambiance', 'volAmb', 0, 100, 5, (v) => `${v} %`));

    this._showTab('partie');

    const close = document.createElement('button');
    close.id = 'settingsClose';
    close.textContent = 'Reprendre';
    panel.appendChild(close);

    gear.addEventListener('click', () => this.open());
    close.addEventListener('click', () => this.close());
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) this.close(); });
    this._syncEnabled();
  }

  open() {
    this.overlay.classList.add('show');
    this.onPause(true);
  }

  close() {
    this.overlay.classList.remove('show');
    this.onPause(false);
  }

  // Échap : ouvre/ferme le menu pause
  toggle() {
    if (this.overlay.classList.contains('show')) this.close();
    else this.open();
  }

  // Bascule d'onglet avec un fondu-glissé DIRECTIONNEL : le contenu arrive
  // du côté vers lequel on navigue (droite si l'onglet est plus loin dans la
  // barre, gauche sinon) - petit repère spatial, transition ~200 ms.
  _showTab(id) {
    const order = Object.keys(this._panes);
    const from = order.indexOf(this._activeTab);
    const to = order.indexOf(id);
    for (const k in this._panes) {
      const pane = this._panes[k];
      this._tabBtns[k].classList.toggle('active', k === id);
      pane.classList.remove('show', 'from-left', 'from-right');
      if (k !== id) continue; // inactif : caché par visibility (garde sa place dans la grille)
      if (from >= 0 && from !== to) pane.classList.add(to > from ? 'from-right' : 'from-left');
      void pane.offsetWidth; // reflow : la transition repart bien de l'état initial
      pane.classList.add('show');
    }
    this._activeTab = id;
  }

  // --- Onglet Brigade : composition visuelle du renfort (B). Palette de
  // véhicules à GLISSER dans les emplacements (ou clic : ajout à la suite),
  // clic sur un emplacement : retirer, glisser un emplacement sur un autre :
  // réordonner - l'ordre des emplacements est l'ordre de la colonne. ---
  _buildBrigade(pane) {
    const TYPES = {
      ccf: { name: 'CCF', role: 'lance à eau', icon: ICON_CCF },
      pickup: { name: 'VLHR', role: 'contre-feu', icon: ICON_VLHR },
      vtp: { name: 'VTP', role: 'braises', icon: ICON_VTP },
    };
    const head = document.createElement('div');
    head.className = 'bg-head';
    const pal = document.createElement('div');
    pal.className = 'bg-pal';
    const grid = document.createElement('div');
    grid.className = 'bg-grid';
    const hint = document.createElement('div');
    hint.className = 'bg-hint';
    hint.textContent = 'Glisse (ou clique) un véhicule vers les emplacements · clic sur un emplacement : retirer · glisse entre emplacements : réordonner';
    pane.appendChild(head);
    pane.appendChild(pal);
    pane.appendChild(grid);
    pane.appendChild(hint);

    const comp = () => settings.brigadeComp;
    const commit = () => {
      this.onChange('brigadeComp');
      render();
    };

    for (const [type, d] of Object.entries(TYPES)) {
      const card = document.createElement('div');
      card.className = 'bg-card';
      card.draggable = true;
      card.title = `Ajouter un ${d.name}`;
      card.innerHTML = `${d.icon}<b>${d.name}</b><span>${d.role}</span>`;
      card.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', `add:${type}`));
      card.addEventListener('click', () => {
        if (comp().length < MAX_UNITS) {
          comp().push(type);
          commit();
        }
      });
      pal.appendChild(card);
    }

    const slots = [];
    for (let i = 0; i < MAX_UNITS; i++) {
      const s = document.createElement('div');
      s.className = 'bg-slot';
      s.addEventListener('click', () => {
        if (i < comp().length) {
          comp().splice(i, 1);
          commit();
        }
      });
      s.addEventListener('dragover', (e) => {
        e.preventDefault();
        s.classList.add('over');
      });
      s.addEventListener('dragleave', () => s.classList.remove('over'));
      s.addEventListener('drop', (e) => {
        e.preventDefault();
        s.classList.remove('over');
        const data = e.dataTransfer.getData('text/plain');
        const c = comp();
        if (data.startsWith('add:')) {
          const type = data.slice(4);
          if (!TYPES[type]) return;
          if (i < c.length) c[i] = type;              // remplace l'occupant
          else if (c.length < MAX_UNITS) c.push(type); // sinon : à la suite
          else return;
        } else if (data.startsWith('move:')) {
          const j = +data.slice(5);
          if (!(j >= 0 && j < c.length) || j === i) return;
          const [m] = c.splice(j, 1);
          c.splice(Math.min(i, c.length), 0, m);
        } else {
          return;
        }
        commit();
      });
      s.addEventListener('dragstart', (e) => {
        if (i < comp().length) e.dataTransfer.setData('text/plain', `move:${i}`);
        else e.preventDefault();
      });
      slots.push(s);
      grid.appendChild(s);
    }

    let lastComp = [];
    const render = () => {
      const c = comp();
      head.innerHTML = `<b>Composition du renfort (B)</b><span>${c.length} / ${MAX_UNITS} unités</span>`;
      for (let i = 0; i < MAX_UNITS; i++) {
        const s = slots[i];
        const type = c[i];
        const changed = lastComp[i] !== type;
        s.classList.toggle('filled', !!type);
        s.classList.remove('pop');
        s.draggable = !!type;
        s.title = type ? `${TYPES[type].name} · clic : retirer` : '';
        s.innerHTML = type ? TYPES[type].icon : `<span class="bg-n">${i + 1}</span>`;
        // Petit « pop » uniquement sur les emplacements qui viennent de
        // changer (reflow pour relancer l'animation si elle tournait déjà)
        if (changed && type) {
          void s.offsetWidth;
          s.classList.add('pop');
        }
      }
      lastComp = c.slice();
    };
    render();
  }

  _title(text) {
    const h = document.createElement('div');
    h.className = 'settings-title';
    h.textContent = text;
    return h;
  }

  _sep(text) {
    const s = document.createElement('div');
    s.className = 'settings-sep';
    s.textContent = text;
    return s;
  }

  _row(label) {
    const row = document.createElement('div');
    row.className = 'settings-row';
    const l = document.createElement('span');
    l.className = 'settings-label';
    l.textContent = label;
    row.appendChild(l);
    return row;
  }

  _select(label, options, key) {
    const row = this._row(label);
    const sel = document.createElement('select');
    for (const [val, txt] of options) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = txt;
      if (settings[key] === val) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => { settings[key] = sel.value; this.onChange(key); });
    row.appendChild(sel);
    return row;
  }

  _toggle(label, key) {
    const row = this._row(label);
    const btn = document.createElement('button');
    btn.className = 'settings-toggle';
    // Case de formulaire : la coche est tracée au stylo, et déborde un peu
    // de la case comme une vraie coche griffonnée
    const paint = () => {
      btn.classList.toggle('on', !!settings[key]);
      btn.setAttribute('aria-pressed', settings[key] ? 'true' : 'false');
      btn.innerHTML = settings[key] ? CHECK_SVG : '';
    };
    paint();
    btn.addEventListener('click', () => {
      settings[key] = !settings[key];
      paint();
      this.onChange(key);
      this._syncEnabled();
    });
    row.appendChild(btn);
    return row;
  }

  _range(label, key, min, max, step, fmt) {
    const row = this._row(label);
    const wrap = document.createElement('div');
    wrap.className = 'settings-range';
    const input = document.createElement('input');
    input.type = 'range';
    input.min = min; input.max = max; input.step = step;
    input.value = settings[key];
    const val = document.createElement('span');
    val.className = 'settings-val';
    val.textContent = fmt(settings[key]);
    input.addEventListener('input', () => {
      settings[key] = Number(input.value);
      val.textContent = fmt(settings[key]);
      this.onChange(key);
    });
    wrap.appendChild(input);
    wrap.appendChild(val);
    row.appendChild(wrap);
    return row;
  }

  // Carte graphique utilisée, et la marche à suivre si c'est la puce intégrée.
  // Le jeu ne peut pas changer de GPU lui-même : c'est un réglage Windows.
  setGpuInfo(name, integrated, software) {
    // « ANGLE (NVIDIA, NVIDIA GeForce RTX … (0x…) Direct3D11 …) » → le nom seul
    const m = name.match(/ANGLE \([^,]*, (.*?)\s*(\(0x|Direct3D|$)/);
    const short = (m ? m[1] : name).trim() || 'inconnue';
    this._gpu.classList.toggle('warn', integrated);
    this._gpu.innerHTML = '';
    const head = document.createElement('div');
    head.className = 'settings-gpu-name';
    head.textContent = `Carte graphique : ${short}`;
    this._gpu.appendChild(head);
    if (!integrated) return;
    const p = document.createElement('div');
    p.className = 'settings-gpu-help';
    p.textContent = software
      ? "Le navigateur dessine sans carte graphique : activez « Utiliser l'accélération graphique » dans ses paramètres, puis relancez-le."
      : 'Le navigateur utilise la puce intégrée. Si ce PC a une carte dédiée : Paramètres Windows › Système › Écran › Graphiques › votre navigateur › Hautes performances, puis relancez complètement le navigateur.';
    this._gpu.appendChild(p);
  }

  // Grise la distance quand les feux spontanés sont coupés
  _syncEnabled() {
    if (this._distRow) this._distRow.classList.toggle('disabled', !settings.autoFire);
  }
}
