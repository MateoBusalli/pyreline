// Menu Paramètres (bouton ⚙) : met le jeu en pause tant qu'il est ouvert.
// Chaque contrôle écrit dans `settings` et prévient main.js via onChange pour
// appliquer le réglage à chaud (ou déclencher un respawn / un rebuild).

export const settings = {
  vehicle: 'ccf',       // ccf | pickup | vtp : choisi via la roue Tab (les renforts restent en CCF)
  spawnBiome: 'auto',   // auto | plaine | foret | montagne
  ambiance: 'jour',     // jour | doree | crepuscule
  wind: 'auto',         // auto | faible | moyen | fort
  autoFire: true,       // les feux démarrent seuls
  fireDist: 300,        // distance à parcourir avant les premiers feux (m)
  autoCanadair: true,   // largages Canadair automatiques (sécurité civile)
  canadairCd: 25,       // rechargement des Canadairs (s)
  heliCd: 18,           // rechargement de l'hélico (s)
  brigadeCount: 6,      // camions du renfort global (B), max 15
  grass: true,          // afficher les brins d'herbe
  wheat: true,          // afficher les épis de blé
  volMaster: 80,        // volume général (%)
  volSfx: 100,          // volume des effets : feu, eau, moteurs, sirènes (%)
  volAmb: 60,           // volume de l'ambiance : vent, oiseaux, grillons (%)
  renderScale: 100,     // échelle de rendu interne (% de la fenêtre)
  ao: true,             // occlusion ambiante (GTAO, la passe la plus chère)
  shadowHigh: true,     // ombres 2048² (sinon 1024²)
  msaa: true,           // anticrénelage MSAA 4× (sinon aucun)
};

// Réglages persistés en cache navigateur : rechargés au boot, écrits à chaque
// changement. Seules les clés connues sont reprises (un vieux cache n'injecte
// jamais de clé morte).
const STORE_KEY = 'pyreline-settings';
try {
  const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}');
  for (const k in saved) {
    if (k in settings) settings[k] = saved[k];
  }
} catch { /* cache illisible : on repart des défauts */ }

// Exportée : la roue de véhicule (Tab) persiste aussi son choix
export function persist() {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(settings));
  } catch { /* stockage indisponible (navigation privée…) : tant pis */ }
}

const BIOMES = [['auto', 'Aléatoire'], ['plaine', 'Plaine'], ['foret', 'Forêt'], ['montagne', 'Montagne']];
const WINDS = [['auto', 'Auto'], ['faible', 'Faible'], ['moyen', 'Moyen'], ['fort', 'Fort']];
const AMBIANCES = [['jour', 'Journée'], ['doree', 'Heure dorée'], ['crepuscule', 'Crépuscule'], ['nuit', 'Nuit']];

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
    panel.appendChild(this._select('Biome au départ', BIOMES, 'spawnBiome'));
    panel.appendChild(this._select('Ambiance', AMBIANCES, 'ambiance'));
    panel.appendChild(this._select('Force du vent', WINDS, 'wind'));
    panel.appendChild(this._toggle('Feux spontanés', 'autoFire'));
    this._distRow = this._range('Distance avant les feux', 'fireDist', 0, 2000, 100, (v) => `${v} m`);
    panel.appendChild(this._distRow);
    panel.appendChild(this._toggle('Largages Canadair auto', 'autoCanadair'));
    panel.appendChild(this._range('Rechargement Canadair', 'canadairCd', 5, 90, 5, (v) => `${v} s`));
    panel.appendChild(this._range('Rechargement hélico', 'heliCd', 5, 60, 1, (v) => `${v} s`));
    panel.appendChild(this._range('Camions du renfort global (B)', 'brigadeCount', 1, 15, 1, (v) => `${v}`));
    panel.appendChild(this._sep('Audio'));
    panel.appendChild(this._range('Volume général', 'volMaster', 0, 100, 5, (v) => `${v} %`));
    panel.appendChild(this._range('Effets', 'volSfx', 0, 100, 5, (v) => `${v} %`));
    panel.appendChild(this._range('Ambiance', 'volAmb', 0, 100, 5, (v) => `${v} %`));
    panel.appendChild(this._sep('Graphismes'));
    panel.appendChild(this._range('Échelle de rendu', 'renderScale', 50, 100, 5, (v) => `${v} %`));
    panel.appendChild(this._toggle('Occlusion ambiante', 'ao'));
    panel.appendChild(this._toggle('Ombres nettes', 'shadowHigh'));
    panel.appendChild(this._toggle('Anticrénelage (MSAA)', 'msaa'));
    panel.appendChild(this._toggle("Afficher l'herbe", 'grass'));
    panel.appendChild(this._toggle('Afficher le blé', 'wheat'));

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
    const paint = () => {
      btn.classList.toggle('on', !!settings[key]);
      btn.textContent = settings[key] ? 'ON' : 'OFF';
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

  // Grise la distance quand les feux spontanés sont coupés
  _syncEnabled() {
    if (this._distRow) this._distRow.classList.toggle('disabled', !settings.autoFire);
  }
}
