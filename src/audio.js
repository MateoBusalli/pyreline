// Sound design 100 % procédural (Web Audio API) : aucun fichier audio. Chaque
// son est synthétisé en direct - bruit blanc filtré, oscillateurs, enveloppes -
// et suit l'état du jeu frame par frame : le feu gronde et crépite selon la
// taille du front et sa distance, les lances chuintent au débit réellement
// émis (WaterSystem est enveloppé, rien à brancher dans les IA), le deux-tons
// suit les gyros, l'hélico fait « wop-wop » à la vraie cadence de ses pales et
// l'ambiance (vent, oiseaux, grillons, chouette) suit l'heure choisie.
// Règle navigateur : le contexte audio ne démarre qu'après un geste
// utilisateur - tout se construit au premier clic ou appui de touche.

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

export class AudioSystem {
  constructor(camera) {
    this.camera = camera;
    this.ctx = null;                 // créé au premier geste utilisateur
    this.vol = { master: 0.8, sfx: 1, amb: 0.6 };
    this.paused = false;
    this._t = 0;                     // horloge interne (temps de jeu)

    // Accumulateurs remplis par l'enveloppe posée sur WaterSystem : débit des
    // lances et du largage émis CE frame + position la plus proche de la
    // caméra (pour le panoramique). Remis à zéro à chaque update.
    this._jetRate = 0;
    this._jetPos = { x: 0, y: 0, z: 0 };
    this._jetD2 = Infinity;
    this._bombRate = 0;
    this._bombPos = { x: 0, y: 0, z: 0 };
    this._bombD2 = Infinity;

    // Planification des ambiances ponctuelles
    this._birdIn = 2;
    this._cricketIn = 1;
    this._owlIn = 15;
    this._crackAcc = 0;              // crépitements fractionnaires du feu
    this._brigActive = false;        // détection du déclenchement du renfort B
    this._brigSirenT = 0;            // sirènes de la colonne qui arrive

    // Pas de Doppler : toutes les variantes essayées (distance caméra, vitesse
    // source, vitesse relative au camion) créaient des dérives de pitch dès
    // que la caméra ou le camion bougeait. À la place, la DISTANCE porte tout :
    // atténuation marquée (courbe en puissance dans _spatial) et absorption
    // d'air sur les aéronefs (étouffés au loin, brillants au passage).

    // Vie du moteur : accélération lissée (charge), errance du ralenti
    this._prevV = 0;
    this._engAccel = 0;
    this._wob = 0;
    this._engT = 0;      // horloge de planification des impulsions de combustion
    this._engDet = 0;    // dérive organique de hauteur (detune lent)

    // Le contexte ne peut être créé/repris qu'après un geste utilisateur
    const unlock = () => {
      if (!this.ctx) this._build();
      if (this.ctx.state === 'suspended') this.ctx.resume();
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
    };
    window.addEventListener('pointerdown', unlock);
    window.addEventListener('keydown', unlock);
  }

  // --- Construction du graphe : bus master → compresseur → sortie, avec des
  // sous-bus effets (spatialisés) et ambiance (enveloppante) ---
  _build() {
    const ctx = new AudioContext();
    this.ctx = ctx;

    // Compresseur en bout de chaîne : « colle » les sources et évite qu'un
    // largage + sirène + tonnerre simultanés saturent la sortie
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 18;
    comp.ratio.value = 5;
    comp.connect(ctx.destination);

    this.master = ctx.createGain();
    this.master.connect(comp);
    this.busSfx = ctx.createGain();
    this.busSfx.connect(this.master);
    this.busAmb = ctx.createGain();
    this.busAmb.connect(this.master);
    this.busUi = ctx.createGain();
    this.busUi.gain.value = 0.9;
    this.busUi.connect(this.master);
    this._applyVolumes();

    // Bruit blanc partagé (2 s en boucle) : matière première de presque tout -
    // feu, eau, vent, tonnerre, crépitements
    const len = ctx.sampleRate * 2;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;

    const noise = (dest) => {
      const s = ctx.createBufferSource();
      s.buffer = this.noiseBuf;
      s.loop = true;
      s.connect(dest);
      s.start();
      return s;
    };
    const filt = (type, freq, q = 1) => {
      const f = ctx.createBiquadFilter();
      f.type = type;
      f.frequency.value = freq;
      f.Q.value = q;
      return f;
    };
    const gain = (v = 0) => {
      const g = ctx.createGain();
      g.gain.value = v;
      return g;
    };
    const pan = () => ctx.createStereoPanner();
    const osc = (type, freq) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = freq;
      o.start();
      return o;
    };
    // LFO branché sur un AudioParam (modulation d'amplitude ou de fréquence)
    const lfo = (type, freq, depth, param) => {
      const o = osc(type, freq);
      const g = gain(depth);
      o.connect(g).connect(param);
      return o;
    };

    // --- RÉVERBÉRATION : convolution avec une réponse impulsionnelle
    // SYNTHÉTISÉE (bruit décroissant qui s'assombrit) - c'est l'« air » qui
    // donne une âme à tout : la sirène porte, le tonnerre roule, le moteur
    // existe dans un espace. Chaque source y envoie un peu de signal. ---
    this.verbIn = gain(1);
    const verb = ctx.createConvolver();
    const irLen = Math.floor(ctx.sampleRate * 1.2);
    const ir = ctx.createBuffer(2, irLen, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = ir.getChannelData(ch);
      let lp = 0;
      for (let i = 0; i < irLen; i++) {
        lp += (Math.random() * 2 - 1 - lp) * 0.22; // la queue s'assombrit
        d[i] = lp * Math.exp(-i / (ctx.sampleRate * 0.26));
      }
    }
    verb.buffer = ir;
    // Dosage « plein air » : de l'espace, pas une cathédrale
    const verbWet = gain(0.6);
    this.verbIn.connect(verb).connect(verbWet).connect(this.busSfx);
    const send = (node, amt) => {
      const sg = gain(amt);
      node.connect(sg).connect(this.verbIn);
    };
    this._sendVerb = send;

    // --- FEU : grondement grave (bruit passe-bas) qui enfle avec le front.
    // PAS de LFO périodique : une pulsation régulière sur du bruit grave fait
    // un « tchou-tchou » de train. Le halètement du brasier est une turbulence
    // IRRÉGULIÈRE - marche aléatoire lissée sur le gain ET le cutoff, pilotée
    // par update. L'étage fireAM est modulé AVANT le gain pilote fireG (qui
    // gate à zéro quand le feu est éteint).
    this.fireLP = filt('lowpass', 380, 0.6);
    this.fireAM = gain(1);
    this.fireG = gain(0);
    this.firePan = pan();
    noise(this.fireLP);
    this.fireLP.connect(this.fireAM).connect(this.fireG).connect(this.firePan).connect(this.busSfx);
    send(this.firePan, 0.15);
    this._fireSurge = 0;   // marche aléatoire du souffle (gain)
    this._fireCut = 0;     // marche aléatoire du timbre (cutoff)

    // --- LANCES : chuintement médium (bruit passe-bande) au débit émis ---
    this.jetBP = filt('bandpass', 1500, 0.8);
    this.jetG = gain(0);
    this.jetPan = pan();
    noise(this.jetBP);
    this.jetBP.connect(this.jetG).connect(this.jetPan).connect(this.busSfx);

    // --- LARGAGE (Canadair/hélico) : cascade grave, plus massive ---
    this.bombLP = filt('lowpass', 550, 0.7);
    this.bombG = gain(0);
    this.bombPan = pan();
    noise(this.bombLP);
    this.bombLP.connect(this.bombG).connect(this.bombPan).connect(this.busSfx);
    send(this.bombPan, 0.3);

    // --- MOTEUR diesel, modèle GRANULAIRE. Le son est fait d'IMPULSIONS de
    // combustion discrètes (une par allumage), planifiées sur l'horloge audio
    // avec une légère irrégularité de timing et de niveau - c'est ce qui sonne
    // « moteur » et non « oscillateur/gargarisme ». À bas régime on distingue
    // les coups (le « brap »), à haut régime ils fusionnent en grondement.
    // Une fine couche tonale (scie + sous-octave) tient le grave en continu ;
    // un formant résonant balaie avec le régime (le « vroaam » vivant).
    this.engSaw1 = osc('sawtooth', 40);
    const engSaw1G = gain(0.32);
    this.engSub = osc('square', 20);    // sous-octave : du corps
    const engSubG = gain(0.3);
    this.engLP = filt('lowpass', 500, 1.0);
    this.engGrowl = filt('peaking', 200, 2.4); // formant de régime (freq en update)
    this.engGrowl.gain.value = 8;
    this.engG = gain(0);
    this.engPan = pan();
    this.engSaw1.connect(engSaw1G).connect(this.engLP);
    this.engSub.connect(engSubG).connect(this.engLP);
    // Bus d'entrée des impulsions de combustion (planifiées par update)
    this.engPulseIn = gain(1);
    this.engPulseIn.connect(this.engLP);
    this.engLP.connect(this.engGrowl).connect(this.engG).connect(this.engPan).connect(this.busSfx);
    send(this.engPan, 0.18);
    // Roulement : souffle d'air/pneus qui monte avec la vitesse
    this.rollBP = filt('bandpass', 520, 0.5);
    this.rollG = gain(0);
    noise(this.rollBP);
    this.rollBP.connect(this.rollG).connect(this.engPan);

    // --- SIRÈNES deux-tons POMPIERS FRANÇAIS, au standard réglementaire
    // (décrets d'oct.-nov. 1987) : 435 Hz (la) et 488 Hz (si) ± 2 %, cadence
    // LENTE de 25-30 cycles/min → ~1,05 s par ton - le « pin-pon » traînant.
    // (Police 435/580, SAMU 435/651 : même premier ton, cadence double.)
    // Timbre cuivré de trompes : DEUX scies légèrement désaccordées (double
    // trompe réelle, battement lent) + formant de pavillon vers 1,1 kHz,
    // passe-bas à 2,8 kHz - brillant sans fizz, charnu sans orgue.
    // 4 voix : joueur · escorte 1 · escorte 2 · colonne du renfort B.
    // Saturation douce de la chaîne sirène : le pavillon compresse - c'est ce
    // qui rend le son acoustique plutôt que « scie de synthé propre »
    const shaperCurve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) {
      const v = (i / 511.5) - 1;
      shaperCurve[i] = Math.tanh(v * 2.6) / Math.tanh(2.6);
    }
    this.sirens = [];
    for (let i = 0; i < 4; i++) {
      // UNE seule trompe par voix : la paire désaccordée battait comme un
      // unisson de synthé (deux notes) - une note franche à la fois
      const o = osc('sawtooth', 435); // démarre sur le ton grave
      const drive = gain(0.9);
      const shaper = ctx.createWaveShaper();
      shaper.curve = shaperCurve;
      // Deux résonances de pavillon : corps vers 800 Hz, mordant vers 1,6 kHz
      const horn1 = filt('peaking', 800, 1.6);
      horn1.gain.value = 5;
      const horn2 = filt('peaking', 1600, 2.2);
      horn2.gain.value = 4;
      const lp = filt('lowpass', 3000, 0.5);
      const toneG = gain(1); // niveau DU TON (fort/faible), commuté net
      const g = gain(0);     // niveau spatial (distance), lissé lui
      const p = pan();
      o.connect(drive);
      drive.connect(shaper).connect(horn1).connect(horn2).connect(lp).connect(toneG);
      // Souffle d'air dans le pavillon : une vraie trompe respire
      const breathBP = filt('bandpass', 1400, 1.8);
      const breathG = gain(0.045);
      noise(breathBP);
      breathBP.connect(breathG).connect(toneG);
      toneG.connect(g).connect(p).connect(this.busSfx);
      // Micro-instabilité de hauteur (±4 cents, lente) : rien n'est
      // parfaitement stable dans un instrument physique
      lfo('sine', 0.7 + i * 0.13, 4, o.detune);
      send(p, 0.22); // de l'air, sans noyer l'attaque
      this.sirens.push({
        o, toneG, g, p,
        nextT: 0,                         // 0 = cycle à (re)démarrer
        hi: true,
        off: [0, 0.11, 0.23, 0.05][i],    // jamais à l'unisson entre camions
        det: [1, 1.008, 0.994, 1.013][i], // vraies sirènes : jamais accordées
      });
    }

    // --- HÉLICO : « wop-wop » = bruit + basse, hachés à la fréquence de
    // passage des pales (rotor 28 rad/s × 5 pales ≈ 22 Hz) ---
    this.heliAM = gain(0.5);
    this.heliG = gain(0);
    this.heliPan = pan();
    const heliBP = filt('bandpass', 260, 1.1);
    noise(heliBP);
    heliBP.connect(this.heliAM);
    this.heliSub = osc('sawtooth', 98);
    const heliSubG = gain(0.4);
    this.heliSub.connect(heliSubG).connect(this.heliAM);
    this.heliAM.connect(this.heliG).connect(this.heliPan).connect(this.busSfx);
    this.heliLFO = lfo('triangle', 22, 0.45, this.heliAM.gain);
    send(this.heliPan, 0.28);

    // --- CANADAIR : GROS turbopropulseur, pas un bourdon d'orgue - pile de
    // scies graves qui battent (66/66,8 Hz + octave désaccordée), sous-basse
    // carrée, souffle d'hélice (bruit médium), le tout haché franchement à la
    // cadence de passage des pales (~27 Hz) : rugueux, massif, ça vibre ---
    this.droneAM = gain(0.8);
    this.droneG = gain(0);
    this.dronePan = pan();
    // Passe-bas piloté par la distance (absorption d'air) - voir update
    this.droneLP = filt('lowpass', 800, 0.7);
    const droneLP = this.droneLP;
    this.droneOscs = [];
    for (const [type, f, lv] of [
      ['sawtooth', 66, 1], ['sawtooth', 66.8, 1],
      ['sawtooth', 132.5, 0.5], ['square', 33, 0.55],
    ]) {
      const o = osc(type, f);
      const og = gain(lv);
      o.connect(og).connect(droneLP);
      this.droneOscs.push(o);
    }
    const washBP = filt('bandpass', 450, 0.8);
    const washG = gain(0.4);
    noise(washBP);
    washBP.connect(washG).connect(droneLP);
    droneLP.connect(this.droneAM);
    this.droneAM.connect(this.droneG).connect(this.dronePan).connect(this.busSfx);
    this.droneLFO = lfo('triangle', 27, 0.32, this.droneAM.gain);
    send(this.dronePan, 0.28);

    // --- VENT : souffle permanent, cutoff et volume qui respirent lentement ;
    // la force suit le vent de la simulation du feu ---
    this.windLP = filt('lowpass', 380, 0.4);
    this.windG = gain(0.03);
    noise(this.windLP);
    this.windLP.connect(this.windG).connect(this.busAmb);
    lfo('sine', 0.07, 140, this.windLP.frequency);
    lfo('sine', 0.11, 0.012, this.windG.gain);
  }

  // Enveloppe WaterSystem : chaque appel d'émission crédite nos accumulateurs
  // avant de faire le vrai travail. Aucun code à toucher dans les IA - toutes
  // les lances (joueur, escortes, brigade) passent forcément par ici.
  attachWater(water) {
    const emit = water.emit.bind(water);
    water.emit = (tip, dir, dt, rate = 300) => {
      this._jetRate += rate;
      const d2 = this._dist2(tip.x, tip.y, tip.z);
      if (d2 < this._jetD2) {
        this._jetD2 = d2;
        this._jetPos.x = tip.x; this._jetPos.y = tip.y; this._jetPos.z = tip.z;
      }
      emit(tip, dir, dt, rate);
    };
    const emitBomb = water.emitBomb.bind(water);
    water.emitBomb = (pos, planeVel, dt) => {
      this._bombRate += 1;
      const d2 = this._dist2(pos.x, pos.y, pos.z);
      if (d2 < this._bombD2) {
        this._bombD2 = d2;
        this._bombPos.x = pos.x; this._bombPos.y = pos.y; this._bombPos.z = pos.z;
      }
      emitBomb(pos, planeVel, dt);
    };
  }

  // Volumes du menu Paramètres (0-100) - courbe quadratique, plus naturelle
  setVolumes(master, sfx, amb) {
    this.vol.master = (master / 100) ** 2;
    this.vol.sfx = (sfx / 100) ** 2;
    this.vol.amb = (amb / 100) ** 2;
    if (this.ctx) this._applyVolumes();
  }

  _applyVolumes() {
    const t = this.ctx.currentTime;
    this.master.gain.setTargetAtTime(this.paused ? 0 : this.vol.master * 0.9, t, 0.1);
    this.busSfx.gain.setTargetAtTime(this.vol.sfx, t, 0.1);
    this.busAmb.gain.setTargetAtTime(this.vol.amb, t, 0.1);
  }

  // Menu pause ouvert : fondu du master vers le silence (et retour)
  setPaused(p) {
    this.paused = p;
    if (this.ctx) this._applyVolumes();
  }

  // Distance² caméra → point (sert au tri « source la plus proche »)
  _dist2(x, y, z) {
    const e = this.camera.matrixWorld.elements;
    const dx = x - e[12], dy = y - e[13], dz = z - e[14];
    return dx * dx + dy * dy + dz * dz;
  }

  // Spatialisation simple : atténuation en (ref/(ref+d))^1.35 - courbe en
  // puissance assez raide pour que l'approche/l'éloignement d'une source
  // S'ENTENDE nettement (c'est elle qui remplace le Doppler) - et panoramique
  // sur la composante droite de la caméra.
  _spatial(x, y, z, ref) {
    const e = this.camera.matrixWorld.elements;
    const dx = x - e[12], dy = y - e[13], dz = z - e[14];
    const d = Math.hypot(dx, dy, dz);
    return {
      g: Math.pow(ref / (ref + d), 1.35),
      pan: d > 1 ? clamp(((dx * e[0] + dy * e[1] + dz * e[2]) / d) * 0.8, -1, 1) : 0,
      d,
    };
  }

  // Réglage lissé d'un couple gain/pan (jamais de saut sec = jamais de clic)
  _set(g, p, gv, pv, tc = 0.09) {
    const t = this.ctx.currentTime;
    g.gain.setTargetAtTime(gv, t, tc);
    if (p) p.pan.setTargetAtTime(pv, t, tc + 0.03);
  }

  // Une impulsion de combustion (un allumage) : court thud de bruit filtré,
  // planifié à l'instant audio `when`. Traverse engPulseIn → engLP → engGrowl
  // → engG, donc hérite du timbre et du gain spatial du moteur.
  _enginePuff(when, peak, cut, decay) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    src.playbackRate.value = 0.5 + Math.random() * 0.5;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.frequency.value = cut;
    f.Q.value = 2.5;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), when + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.002 + decay);
    src.connect(f).connect(g).connect(this.engPulseIn);
    src.start(when, Math.random() * 1.5);
    src.stop(when + 0.002 + decay + 0.02);
  }

  // Bouffée de bruit filtré à usage unique (crépitement, splash, squelch…)
  // verb : part du signal envoyée à la réverb (0 = aucune). Le tonnerre le
  // faisait déjà à la main ; c'est ce qui donne à une détonation sa queue dans
  // le paysage, alors qu'un bruit sec seul reste collé à l'oreille.
  _burst(bus, { when = 0, type = 'bandpass', freq = 2000, q = 1, peak = 0.05, attack = 0.004, decay = 0.06, pan = 0, rate = 1, verb = 0 }) {
    const ctx = this.ctx;
    const t = ctx.currentTime + when;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    src.playbackRate.value = rate;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, peak), t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    src.connect(f).connect(g).connect(p).connect(bus);
    if (verb > 0 && this.verbIn) {
      const vg = ctx.createGain();
      vg.gain.value = verb;
      p.connect(vg).connect(this.verbIn);
    }
    src.start(t, Math.random() * 1.5);
    src.stop(t + attack + decay + 0.05);
  }

  // Bip d'oscillateur à usage unique (UI, radio, oiseaux…)
  _beep(bus, { when = 0, type = 'sine', freq = 880, to = 0, peak = 0.04, attack = 0.006, decay = 0.06, pan = 0 }) {
    const ctx = this.ctx;
    const t = ctx.currentTime + when;
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(freq, t);
    if (to > 0) o.frequency.exponentialRampToValueAtTime(to, t + attack + decay * 0.7);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    const p = ctx.createStereoPanner();
    p.pan.value = pan;
    o.connect(g).connect(p).connect(bus);
    o.start(t);
    o.stop(t + attack + decay + 0.05);
  }

  // --- Sons ponctuels appelés par main.js ---

  // Parasites radio + bip : accompagne les messages « radio » du HUD (B, C)
  radio() {
    if (!this.ctx) return;
    this._burst(this.busUi, { type: 'bandpass', freq: 2100, q: 2.5, peak: 0.035, decay: 0.1 });
    this._beep(this.busUi, { when: 0.1, type: 'square', freq: 940, peak: 0.022, decay: 0.05 });
    this._burst(this.busUi, { when: 0.16, type: 'bandpass', freq: 1800, q: 3, peak: 0.02, decay: 0.14 });
  }

  // COUP DE FEU. La première version sonnait comme une raquette à moustiques :
  // trop de bruit filtré haut, pas de corps, pas de queue. Une détonation, ce
  // n'est pas un sifflement — c'est une DÉTENTE (impulsion très courte), un
  // CORPS grave qui donne le calibre, et une TRAÎNE qui s'en va dans le
  // paysage. Les trois couches sont ici dans cet ordre, et c'est la deuxième
  // qui manquait totalement.
  gunshot(pos) {
    if (!this.ctx) return;
    const s = this._spatial(pos.x, pos.y, pos.z, 130);
    if (s.g < 0.01) return;                    // trop loin : rien à jouer
    // Variation de timbre à chaque coup, sinon la rafale sonne comme un
    // échantillon collé bout à bout.
    const v = 0.9 + Math.random() * 0.2;
    // 1. Le COUP : sinus qui plonge de 190 à 45 Hz en 90 ms. C'est lui qui
    //    donne la poussée dans la poitrine ; sans lui il ne reste qu'un chuintement.
    this._beep(this.busSfx, {
      type: 'sine', freq: 190 * v, to: 45, peak: 0.42 * s.g,
      attack: 0.001, decay: 0.09, pan: s.pan,
    });
    // 2. La DÉTENTE : bruit large passé en lowpass, très bref. Lowpass et non
    //    highpass — c'est tout le sujet, un highpass ne laisse que la sifflante.
    this._burst(this.busSfx, {
      type: 'lowpass', freq: 2600 * v, q: 0.7,
      peak: 0.5 * s.g, attack: 0.001, decay: 0.045, pan: s.pan,
    });
    // 3. La TRAÎNE : elle part généreusement en réverb, c'est elle qui place le
    //    tir dans le décor au lieu de le coller à l'oreille.
    this._burst(this.busSfx, {
      when: 0.02, type: 'bandpass', freq: 780, q: 0.9,
      peak: 0.17 * s.g, attack: 0.004, decay: 0.26, pan: s.pan, verb: 0.65,
    });
  }

  // Tonnerre de l'outil foudre : claquement puis roulement grave, retardés
  // par la distance (340 m/s) - l'éclair lointain gronde après coup
  thunder(pos) {
    if (!this.ctx) return;
    const s = this._spatial(pos.x, pos.y, pos.z, 220);
    const delay = Math.min(2.2, s.d / 340);
    if (s.d < 260) { // claquement sec, seulement de près
      this._burst(this.busSfx, {
        when: delay, type: 'highpass', freq: 900, q: 0.7,
        peak: 0.5 * s.g, attack: 0.002, decay: 0.28, pan: s.pan,
      });
    }
    // Roulement : bruit grave dont le filtre descend en fermant (le grondement
    // qui « roule » au loin), longue traîne
    const ctx = this.ctx;
    const t = ctx.currentTime + delay + 0.04;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    const f = ctx.createBiquadFilter();
    f.type = 'lowpass';
    f.Q.value = 0.6;
    f.frequency.setValueAtTime(240, t);
    f.frequency.exponentialRampToValueAtTime(55, t + 2.8);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.28 * s.g + 0.05, t + 0.09);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 3.2);
    const p = ctx.createStereoPanner();
    p.pan.value = s.pan;
    src.connect(f).connect(g).connect(p).connect(this.busSfx);
    // Le roulement nourrit généreusement la réverb : c'est elle qui « roule »
    const vg = ctx.createGain();
    vg.gain.value = 0.55;
    p.connect(vg).connect(this.verbIn);
    src.start(t, Math.random() * 1.5);
    src.stop(t + 3.4);
  }

  // Clic de sélection RTS
  uiSelect() {
    if (!this.ctx) return;
    this._beep(this.busUi, { type: 'triangle', freq: 620, to: 880, peak: 0.035, decay: 0.05 });
  }

  // Confirmation d'ordre (anneau qui pulse au sol)
  uiConfirm() {
    if (!this.ctx) return;
    this._beep(this.busUi, { type: 'triangle', freq: 520, peak: 0.03, decay: 0.045 });
    this._beep(this.busUi, { when: 0.07, type: 'triangle', freq: 780, peak: 0.03, decay: 0.06 });
  }

  // --- Ambiances ponctuelles (planifiées par update) ---

  _bird() {
    // Petit chant : 2 à 4 syllabes sifflées qui glissent, pan aléatoire
    const n = 2 + Math.floor(Math.random() * 3);
    const base = 2300 + Math.random() * 1500;
    const pan = (Math.random() - 0.5) * 1.6;
    let when = 0;
    for (let i = 0; i < n; i++) {
      const f = base * (0.9 + Math.random() * 0.25);
      const up = Math.random() < 0.6;
      this._beep(this.busAmb, {
        when, type: 'sine', freq: f, to: f * (up ? 1.25 : 0.8),
        peak: 0.016 + Math.random() * 0.012, attack: 0.012, decay: 0.05 + Math.random() * 0.05, pan,
      });
      when += 0.07 + Math.random() * 0.09;
    }
  }

  _cricket() {
    // Stridulation : train de 8-14 impulsions aiguës à ~28 Hz
    const ctx = this.ctx;
    const t = ctx.currentTime;
    const f = 3700 + Math.random() * 900;
    const o = ctx.createOscillator();
    o.type = 'triangle';
    o.frequency.value = f;
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.frequency.value = f;
    bp.Q.value = 5;
    const g = ctx.createGain();
    g.gain.value = 0;
    const p = ctx.createStereoPanner();
    p.pan.value = (Math.random() - 0.5) * 1.5;
    o.connect(bp).connect(g).connect(p).connect(this.busAmb);
    const pulses = 8 + Math.floor(Math.random() * 7);
    const period = 1 / (26 + Math.random() * 6);
    const peak = 0.008 + Math.random() * 0.006;
    for (let i = 0; i < pulses; i++) {
      const pt = t + i * period;
      g.gain.setValueAtTime(0.0001, pt);
      g.gain.linearRampToValueAtTime(peak, pt + 0.006);
      g.gain.linearRampToValueAtTime(0.0001, pt + period * 0.5);
    }
    o.start(t);
    o.stop(t + pulses * period + 0.1);
  }

  _owl() {
    // Hululement : « hou… hou-hou », sinus grave très doux
    const pan = (Math.random() - 0.5) * 1.2;
    for (const [when, dur] of [[0, 0.32], [0.55, 0.2], [0.82, 0.34]]) {
      this._beep(this.busAmb, {
        when, type: 'sine', freq: 345, to: 310,
        peak: 0.018, attack: 0.06, decay: dur, pan,
      });
    }
  }

  // --- Mise à jour continue : appelée chaque frame (hors pause) ---
  update(dt, s) {
    // Les accumulateurs d'eau doivent être consommés même sans contexte
    const jetRate = this._jetRate, bombRate = this._bombRate;
    this._jetRate = 0;
    this._bombRate = 0;
    this._jetD2 = Infinity;
    this._bombD2 = Infinity;
    if (!this.ctx || this.ctx.state !== 'running' || this.paused) return;
    this._t += dt;

    // --- Feu : volume selon taille du front × proximité, pan vers le centroïde
    const burning = s.fire.info.burning;
    if (burning > 0) {
      const size = Math.min(1, burning / 90);
      const sp = this._spatial(s.fire.info.cx, 0, s.fire.info.cz, 30 + size * 60);
      // La distance de référence est celle au foyer le plus PROCHE du joueur
      // (le centroïde peut être loin derrière le front)
      const prox = 1 / (1 + s.fire.info.dist / (40 + size * 50));
      const g = (0.06 + 0.5 * size) * Math.max(prox, sp.g * 0.6);
      this._set(this.fireG, this.firePan, g, sp.pan, 0.25);
      // Souffle turbulent IRRÉGULIER (pas de rythme) : marches aléatoires
      // lissées sur le gain (±18 %) et le timbre (cutoff qui ondule)
      this._fireSurge += ((Math.random() - 0.5) * 2 - this._fireSurge) * Math.min(1, dt * 3.5);
      this._fireCut += ((Math.random() - 0.5) * 2 - this._fireCut) * Math.min(1, dt * 2.2);
      const now0 = this.ctx.currentTime;
      this.fireAM.gain.setTargetAtTime(1 + this._fireSurge * 0.18, now0, 0.08);
      this.fireLP.frequency.setTargetAtTime(360 + size * 160 + this._fireCut * 120, now0, 0.1);
      // Crépitements : cadence liée à la taille et à la proximité
      this._crackAcc += Math.min(26, burning * 0.45) * Math.max(prox, sp.g * 0.5) * dt;
      while (this._crackAcc >= 1) {
        this._crackAcc -= 1;
        const low = Math.random() < 0.2; // parfois un « pop » plus grave
        this._burst(this.busSfx, {
          when: Math.random() * 0.05,
          freq: low ? 500 + Math.random() * 600 : 1900 + Math.random() * 2600,
          q: 1.4,
          peak: (low ? 0.05 : 0.03) * (0.5 + Math.random()) * Math.max(prox, sp.g * 0.6),
          decay: 0.02 + Math.random() * 0.05,
          pan: clamp(sp.pan + (Math.random() - 0.5) * 0.5, -1, 1),
          rate: 0.7 + Math.random() * 0.9,
        });
      }
    } else {
      this._set(this.fireG, null, 0, 0, 0.4);
    }

    // --- Eau : lances (chuintement) et largages (cascade), au débit réel ---
    if (jetRate > 0) {
      const sp = this._spatial(this._jetPos.x, this._jetPos.y, this._jetPos.z, 26);
      this._set(this.jetG, this.jetPan, Math.min(0.16, (jetRate / 600) * 0.16) * (0.35 + 0.65 * sp.g), sp.pan);
    } else {
      this._set(this.jetG, null, 0, 0, 0.05);
    }
    if (bombRate > 0) {
      const sp = this._spatial(this._bombPos.x, this._bombPos.y, this._bombPos.z, 70);
      this._set(this.bombG, this.bombPan, 0.4 * sp.g, sp.pan);
      // Impacts : quelques éclaboussures graves aléatoires pendant la chute
      if (Math.random() < dt * 6) {
        this._burst(this.busSfx, {
          type: 'lowpass', freq: 700, q: 0.7,
          peak: 0.1 * sp.g, decay: 0.12 + Math.random() * 0.1, pan: sp.pan,
        });
      }
    } else {
      this._set(this.bombG, null, 0, 0, 0.12);
    }

    // --- Moteur diesel du camion joueur, calé sur la boîte AUTOMATIQUE du
    // camion (car.rpm / car.gear) : le régime grimpe dans le rapport puis
    // RETOMBE au passage du suivant, exactement comme la conduite et le
    // compte-tours. La charge (accélération lissée) ouvre le filtre et gonfle
    // le volume ; le ralenti erre légèrement. ---
    {
      const sp = this._spatial(s.car.pos.x, s.car.pos.y, s.car.pos.z, 26);
      const v = s.car.speed;
      // Charge : accélération lissée (bornée pour ignorer chocs et resets)
      const rawA = (v - this._prevV) / Math.max(dt, 1e-3);
      this._prevV = v;
      this._engAccel += (clamp(rawA, -8, 8) - this._engAccel) * Math.min(1, dt * 3);
      const load = clamp(0.4 + this._engAccel * 0.22, 0.15, 1);
      // Régime normalisé (0..~1,1) issu de la transmission → fréquence
      // d'allumage : ~30 Hz au ralenti, ~108 Hz en zone rouge. Le compte-tours
      // affiche 0 à l'arrêt, mais le SON garde un plancher de ralenti pour que
      // le moteur ne « meure » pas au point mort.
      const rpm = Math.max(0.13, s.car.rpm != null ? s.car.rpm : 0);
      let ff = 26 + rpm * 82;
      // Ralenti vivant : le régime respire (marche aléatoire lissée), surtout
      // moteur au ralenti - à haut régime la combustion est trop rapide/régulière
      this._wob += ((Math.random() - 0.5) * 8 - this._wob) * Math.min(1, dt * 2.5);
      ff += this._wob * (1 - rpm * 0.85);
      const t = this.ctx.currentTime;
      const tc = 0.16; // inertie : le régime « lâche » en douceur au passage
      // Dérive organique lente de la hauteur tonale (±10 cents) : rien de figé
      this._engDet += ((Math.random() - 0.5) * 20 - this._engDet) * Math.min(1, dt * 1.5);
      this.engSaw1.detune.setTargetAtTime(this._engDet, t, 0.2);
      this.engSaw1.frequency.setTargetAtTime(ff, t, tc);
      this.engSub.frequency.setTargetAtTime(ff / 2, t, tc);
      // Formant de régime : suit la 4e harmonique de FF → un « vroaam » qui
      // monte franchement dans les aigus quand on accélère (le côté vivant)
      this.engGrowl.frequency.setTargetAtTime(clamp(ff * 4, 150, 2200), t, 0.1);
      // Le passe-bas s'ouvre largement avec régime + charge : brillant quand ça
      // pousse, feutré au ralenti - fini le bourdon toujours sombre
      this.engLP.frequency.setTargetAtTime(300 + rpm * 900 + load * 500, t, 0.1);
      this._set(this.engG, this.engPan, (0.05 + rpm * 0.06 + load * 0.05) * sp.g, sp.pan);
      this._set(this.rollG, null, Math.min(0.07, v * 0.0028) * sp.g, 0);

      // Impulsions de combustion (granulaire) : une par allumage, planifiées
      // sur ~0,11 s d'avance, avec jitter de timing (±10 %) et de niveau →
      // le moteur "respire" au lieu de gargariser une modulation parfaite.
      if (this._engT < t) this._engT = t; // (re)synchro après pause/démarrage
      const interval = 1 / ff;
      const puffDecay = Math.min(0.05, interval * 0.85);
      const puffCut = 240 + rpm * 700;
      const puffBase = 0.7 + load * 0.5;
      while (this._engT < t + 0.11) {
        this._enginePuff(
          this._engT,
          puffBase * (0.6 + Math.random() * 0.7),
          puffCut * (0.8 + Math.random() * 0.4),
          puffDecay
        );
        this._engT += interval * (0.9 + Math.random() * 0.2);
      }
    }

    // --- Sirènes deux-tons ---
    // Voix 0 : camion du joueur (touche N, gyros allumés) · voix 1-2 : les
    // escortes de l'unité, en chœur avec le joueur · voix 3 : la colonne du
    // renfort B pendant son APPROCHE seulement - une fois sur site, silence,
    // il ne leur reste que les gyros
    if (s.brigade.active && !this._brigActive) this._brigSirenT = 22;
    if (!s.brigade.active) this._brigSirenT = 0;
    this._brigActive = s.brigade.active;
    this._brigSirenT = Math.max(0, this._brigSirenT - dt);

    const wail = s.car.sirenOn && s.car.beaconsOn;
    const srcs = [null, null, null, null];
    // Timbre PAR VÉHICULE. Standard français (arrêté d'oct. 1987) : pompiers
    // 435/488 Hz, cadence lente (1,05 s/ton) ; SAMU 435/651 Hz (intervalle de
    // quinte), cadence DOUBLE (0,53 s/ton). Toute ambulance - le camion du
    // joueur COMME une escorte de l'unité - joue donc le deux-tons SAMU.
    // Le van banalisé reprend le deux-tons du SAMU (435/651, cadence double) :
    // c'est une unité d'intervention, pas un engin d'incendie.
    const tone = (m) => (m === 'ambu' || m === 'van'
      ? { hiF: 651, per: 0.53 }
      : { hiF: 488, per: 1.05 });
    if (wail) {
      srcs[0] = {
        x: s.car.pos.x, y: s.car.pos.y, z: s.car.pos.z, lvl: 0.1, ref: 30,
        ...tone(s.car.model),
      };
    }
    if (wail && s.convoy.active) {
      s.convoy.trucks.forEach((t2, i) => {
        if (i < 2) {
          srcs[1 + i] = {
            x: t2.pos.x, y: t2.pos.y, z: t2.pos.z, lvl: 0.07, ref: 28,
            ...tone(t2.model),
          };
        }
      });
    }
    // Sirènes des ÉQUIPIERS RÉSEAU : elles occupent le canal 3 s'il est libre,
    // depuis le camion distant le plus proche. Sans ça, un équipier gyros et
    // deux-tons allumés passait à côté de nous en silence complet.
    if (s.peers && s.peers.length && !srcs[3]) {
      let px = 0, py = 0, pz = 0, pm = 'ccf', pd = Infinity;
      for (const q of s.peers) {
        if (!q.siren) continue;
        const d2 = this._dist2(q.x, q.y, q.z);
        if (d2 < pd) { pd = d2; px = q.x; py = q.y; pz = q.z; pm = q.model; }
      }
      if (pd < Infinity) srcs[3] = { x: px, y: py, z: pz, lvl: 0.09, ref: 30, ...tone(pm) };
    }
    if (this._brigSirenT > 0) {
      // La colonne sonne depuis son camion le plus proche de la caméra
      let bx = 0, by = 0, bz = 0, bd = Infinity;
      s.brigade.forEach((t2) => {
        const d2 = this._dist2(t2.pos.x, t2.pos.y, t2.pos.z);
        if (d2 < bd) { bd = d2; bx = t2.pos.x; by = t2.pos.y; bz = t2.pos.z; }
      });
      if (bd < Infinity) {
        srcs[3] = { x: bx, y: by, z: bz, lvl: 0.065 * Math.min(1, this._brigSirenT / 4), ref: 55 };
      }
    }
    for (let i = 0; i < 4; i++) {
      const sir = this.sirens[i];
      const src = srcs[i];
      if (!src) {
        this._set(sir.g, null, 0, 0, 0.05);
        sir.nextT = 0; // le cycle repartira du « pon » (grave) à la réactivation
        continue;
      }
      const sp = this._spatial(src.x, src.y, src.z, src.ref);
      const now = this.ctx.currentTime;
      // Bascule des tons PLANIFIÉE sur l'horloge audio : commutation de
      // fréquence instantanée (setValueAtTime), zéro fondu, zéro glissando -
      // et le niveau fort/faible commute au même instant exact. La poursuite
      // frame par frame d'avant transformait chaque bascule en fondu.
      if (sir.nextT === 0) {
        sir.hi = false; // la sirène démarre sur le ton GRAVE (« pon » 435 Hz)
        sir.nextT = now + sir.off;
        sir.o.frequency.cancelScheduledValues(now);
        sir.toneG.gain.cancelScheduledValues(now);
      }
      const hiF = src.hiF || 488; // aigu : 488 pompiers, 651 SAMU (ambulance)
      const per = src.per || 1.05; // durée d'un ton : 1,05 s pompiers, 0,53 s SAMU
      while (sir.nextT < now + 0.3) {
        // Ton aigu (« pin ») puis grave (« pon » 435 Hz)
        sir.o.frequency.setValueAtTime((sir.hi ? hiF : 435) * sir.det, sir.nextT);
        // « pin » plein, « pon » légèrement en retrait ; 8 ms d'amorti : assez
        // court pour rester net, assez long pour ne pas claquer
        sir.toneG.gain.setTargetAtTime(sir.hi ? 1 : 0.78, sir.nextT, 0.008);
        sir.hi = !sir.hi;
        sir.nextT += per;
      }
      this._set(sir.g, sir.p, src.lvl * sp.g, sp.pan, 0.08);
    }

    // --- Hélico : wop-wop dès qu'il est en vol ---
    if (s.heli.mesh.visible) {
      const sp = this._spatial(s.heli.pos.x, s.heli.pos.y, s.heli.pos.z, 75);
      this._set(this.heliG, this.heliPan, 0.5 * sp.g, sp.pan, 0.15);
    } else {
      this._set(this.heliG, null, 0, 0, 0.3);
    }

    // --- Canadairs : un seul bourdon partagé, calé sur le plus proche des
    // appareils en vol (gains sommés, plafonnés). L'absorption d'air remplace
    // le Doppler : étouffé au loin, brillant au passage - le « swoosh » du
    // survol sans jamais toucher au pitch ---
    {
      let gv = 0, pv = 0, best = 0;
      for (const c of s.canadairs) {
        if (!c.mesh.visible) continue;
        const sp = this._spatial(c.pos.x, c.pos.y, c.pos.z, 110);
        gv += 0.6 * sp.g;
        if (sp.g > best) { best = sp.g; pv = sp.pan; }
      }
      if (best > 0) {
        this.droneLP.frequency.setTargetAtTime(300 + 900 * best, this.ctx.currentTime, 0.25);
      }
      this._set(this.droneG, this.dronePan, Math.min(0.7, gv), pv, 0.2);
    }

    // --- Vent : la force audible suit le vent de la simulation du feu ---
    this.windG.gain.setTargetAtTime(0.02 + s.fire.windSpeed * 0.055, this.ctx.currentTime, 0.6);

    // --- Vie ambiante selon l'heure : oiseaux le jour, grillons au soir,
    // grillons + chouette la nuit. Le feu proche fait taire les oiseaux. ---
    const amb = s.ambiance;
    const fireNear = burning > 0 && s.fire.info.dist < 90;
    if ((amb === 'jour' || amb === 'doree') && !fireNear) {
      this._birdIn -= dt;
      if (this._birdIn <= 0) {
        this._birdIn = (amb === 'jour' ? 1.5 : 3) + Math.random() * 5;
        this._bird();
      }
    }
    if (amb === 'crepuscule' || amb === 'nuit' || amb === 'doree') {
      this._cricketIn -= dt;
      if (this._cricketIn <= 0) {
        this._cricketIn = (amb === 'doree' ? 2.5 : 0.7) + Math.random() * 1.6;
        this._cricket();
      }
    }
    if (amb === 'nuit') {
      this._owlIn -= dt;
      if (this._owlIn <= 0) {
        this._owlIn = 20 + Math.random() * 25;
        this._owl();
      }
    }
  }
}
