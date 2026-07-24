// Compteur de performances (touche F3) : FPS, temps CPU de la simulation et
// de la soumission du rendu, draw calls et triangles TOUTES passes confondues
// (ombres + AO + rendu + bloom), et budgets particules du jeu. Sert à voir en
// une seconde ce qui domine quand ça rame (brigade ? eau ? draw calls ?).
// Coût quasi nul replié ; l'affichage n'est rafraîchi que 4 fois par seconde.

export class PerfHud {
  constructor(renderer) {
    this.renderer = renderer;
    // On coupe la remise à zéro automatique : le composer fait PLUSIEURS
    // render() par frame et info ne refléterait que la dernière passe. On
    // remet à zéro nous-mêmes à chaque fin de frame (voir frame()).
    renderer.info.autoReset = false;
    this.visible = false;
    this._n = 0;
    this._sim = 0;
    this._render = 0;
    this._winStart = performance.now();
    this._lastShow = 0;
    this.el = document.createElement('div');
    this.el.id = 'perf';
    this.el.style.display = 'none';
    document.body.appendChild(this.el);
  }

  toggle() {
    this.visible = !this.visible;
    this.el.style.display = this.visible ? '' : 'none';
    this._n = 0;
    this._sim = 0;
    this._render = 0;
    this._winStart = performance.now();
  }

  // À appeler chaque frame APRÈS composer.render(). extra : compteurs du jeu
  // (gouttes, flammes, fumée, camions) - fournis seulement quand visible.
  frame(simMs, renderMs, extra) {
    const info = this.renderer.info;
    if (!this.visible) {
      info.reset();
      return;
    }
    this._n++;
    this._sim += simMs;
    this._render += renderMs;
    const now = performance.now();
    if (now - this._lastShow > 250 && this._n > 0) {
      const win = (now - this._winStart) / 1000;
      const fps = this._n / win;
      const frameMs = win * 1000 / this._n;
      const tris = info.render.triangles;
      const lines = [
        `${fps.toFixed(0)} FPS · ${frameMs.toFixed(1)} ms`,
        `sim ${(this._sim / this._n).toFixed(1)} ms · rendu (CPU) ${(this._render / this._n).toFixed(1)} ms`,
        `draws ${info.render.calls} · tris ${tris > 1e6 ? (tris / 1e6).toFixed(2) + ' M' : (tris / 1e3).toFixed(0) + ' k'}`,
      ];
      if (extra) {
        lines.push(`gouttes ${extra.drops} · flammes ${extra.flames} · fumée ${extra.smoke} · feu ${extra.cells} cell.`);
        lines.push(`camions ${extra.trucks}${extra.ghosts ? ` (+${extra.ghosts} fantômes)` : ''}`);
      }
      this.el.textContent = lines.join('\n');
      this._lastShow = now;
      this._n = 0;
      this._sim = 0;
      this._render = 0;
      this._winStart = now;
    }
    info.reset();
  }
}
