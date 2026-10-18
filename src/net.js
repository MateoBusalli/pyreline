// Multijoueur coopératif : salons privés relayés par un Durable Object
// Cloudflare (worker/index.js). Architecture « chacun son camion » : chaque
// client simule SON véhicule et diffuse position/cap/état ~12 fois par
// seconde ; les équipiers sont rendus par INTERPOLATION entre snapshots
// (~150 ms dans le passé, voir INTERP_DELAY) puis posés via Car.netDrive,
// qui rejoue tout le pipeline visuel local - suspension, assiette, roues,
// gyros, traces et poussière - sans physique ni poursuite. Le FEU est synchronisé en HOST-AUTORITAIRE : le host (désigné
// par le relais) fait tourner l'automate cellulaire et diffuse chaque
// transition ('fx'), le vent ('wd') et un snapshot aux arrivants ('fs') ;
// les clients coupent leur CA local (fire.netMode 2) et font remonter leur
// eau ('dz'), torche ('tc'), foudre ('ig') et tranchées ('dg') - voir
// _onFireEvent pour la règle d'autorité complète. Les unités de soutien de
// chaque joueur (convoi, brigade, Canadairs, hélico) sont diffusées à 6 Hz
// ('au') et rendues chez les équipiers en FANTÔMES interpolés - camions via
// Car.netDrive, aéronefs via CanadairGhost/HeliGhost - leur eau y est
// cosmétique, l'effet autoritaire passant par les 'dz' de leur propriétaire.

import * as THREE from 'three';
import { Car, stripRealLights } from './car.js';
import { wrapAngle } from './ai.js';
import { jetElevation } from './water.js';
import { CanadairGhost } from './canadair.js';
import { HeliGhost } from './heli.js';
import { toVolumeLayer } from './volpass.js';

const SEND_HZ = 12;      // cadence d'envoi de notre état
const STALE_MS = 6000;   // plus de nouvelles : camion masqué (pas supprimé)
const TELEPORT_D = 25;   // saut énorme entre deux snapshots : vrai téléport (R)
// Les équipiers sont rendus ~150 ms dans le passé (≈ 2 périodes d'envoi) :
// on interpole toujours ENTRE deux snapshots reçus - positions et cap exacts,
// virages compris - au lieu de courir après le dernier connu
const INTERP_DELAY = 0.15;
// Unités de soutien (brigade, convoi, Canadairs, hélico) : diffusées à
// SEND_HZ/2 → délai de rendu doublé, et masquées après 2 s sans nouvelles
const AUX_DELAY = 0.3;

// Échantillonne un buffer de snapshots {t, x, y?, z, h, v?, s?} à l'instant
// rt : interpolation entre les deux qui l'encadrent (cap par plus court arc),
// brève extrapolation à sec, saut immédiat sur les vrais téléports. Remplit
// `out` avec la pose et les vitesses déduites de la pente (assiette, élan de
// l'eau larguée). Buffer non vide requis.
function sampleBuf(buf, rt, out) {
  while (buf.length >= 2 && buf[1].t <= rt) buf.shift();
  const a = buf[0];
  const b = buf[1];
  out.vx = 0;
  out.vy = 0;
  out.vz = 0;
  if (b) {
    const span = Math.max(1e-3, b.t - a.t);
    const u = Math.max(0, Math.min(1, (rt - a.t) / span));
    if (Math.hypot(b.x - a.x, b.z - a.z) > TELEPORT_D) {
      out.x = b.x; out.y = b.y || 0; out.z = b.z;
      out.h = b.h; out.v = b.v || 0; out.s = b.s || 0;
    } else {
      out.x = a.x + (b.x - a.x) * u;
      out.y = (a.y || 0) + ((b.y || 0) - (a.y || 0)) * u;
      out.z = a.z + (b.z - a.z) * u;
      out.h = a.h + wrapAngle(b.h - a.h) * u;
      out.v = (a.v || 0) + ((b.v || 0) - (a.v || 0)) * u;
      out.s = (a.s || 0) + ((b.s || 0) - (a.s || 0)) * u;
      out.vx = (b.x - a.x) / span;
      out.vy = ((b.y || 0) - (a.y || 0)) / span;
      out.vz = (b.z - a.z) / span;
    }
  } else {
    // Buffer à sec (à-coup réseau) : brève extrapolation le long du cap
    const age = Math.max(0, Math.min(rt - a.t, 0.25));
    const v = rt - a.t > 0.25 ? 0 : (a.v || 0);
    out.x = a.x + Math.sin(a.h) * (a.v || 0) * age;
    out.y = a.y || 0;
    out.z = a.z + Math.cos(a.h) * (a.v || 0) * age;
    out.h = a.h;
    out.v = v;
    out.s = a.s || 0;
    out.vx = Math.sin(a.h) * v;
    out.vz = Math.cos(a.h) * v;
  }
}
const POSE = { x: 0, y: 0, z: 0, h: 0, v: 0, s: 0, vx: 0, vy: 0, vz: 0, drop: false };

// Adresse du relais : en dev Vite (5173), `wrangler dev` tourne à côté sur
// 8787 ; en prod le Worker sert le jeu ET le WebSocket sur la même origine.
function wsBase() {
  if (location.port === '5173') return 'ws://localhost:8787';
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host;
}

// Codes de salon : 4 lettres/chiffres sans caractères ambigus (0/O, 1/I)
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomCode() {
  let c = '';
  for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  return c;
}

// Les camions distants roulent sans PointLights/SpotLights (stripRealLights,
// même règle que la brigade) : le compte de lumières visibles ne change
// jamais → aucune recompilation de shaders en pleine partie.

// Codes de modèle des unités auxiliaires (bits 4-6 des flags, voir _sendAux)
// Codes INDEXÉS sur le réseau : on n'ajoute qu'À LA FIN, jamais au milieu —
// un client d'une version antérieure décoderait sinon tous les véhicules de
// travers. (Le code 4 fut celui du van banalisé, retiré : un vieux client qui
// l'enverrait encore est décodé en CCF par codeModel.)
const MODEL_CODES = ['ccf', 'pickup', 'vtp', 'ambu'];
const modelCode = (m) => Math.max(0, MODEL_CODES.indexOf(m));
const codeModel = (c) => MODEL_CODES[c] || 'ccf';

const AIM = new THREE.Vector3();       // visée de lance d'un équipier
const BASE = new THREE.Vector3();
const TIP = new THREE.Vector3();
const DIR = new THREE.Vector3();

export class Multiplayer {
  constructor(scene, terrain, water, fire, units = {}) {
    this.scene = scene;
    this.terrain = terrain;
    this.water = water;
    this.fire = fire;
    this.units = units;       // { convoy, brigade, canadairs: [...], heli } : NOS unités, diffusées aux équipiers
    this.ws = null;
    this.id = null;
    this.code = null;
    this.hostId = null;
    this.nick = '';           // pseudo affiché au-dessus de NOTRE fantôme, chez les autres
    this.peers = new Map();   // id → { car, state, recv, buf, aux }
    this._pool = [];          // camions fantômes rendus, prêts à resservir
    this._planePool = [];     // idem Canadairs / hélicos fantômes
    this._heliPool = [];
    this._auxTick = false;    // les unités partent un envoi sur deux (6 Hz)
    this._auxHadUnits = false;
    this._sendT = 0;
    this._windT = 0;          // host : cadence d'envoi du vent (1 Hz)
    this._evI = [];           // host : allumages à diffuser (outbox)
    this._evO = [];           // host : extinctions à diffuser
    this._car = null;         // notre camion (posé à chaque update, pour le regroupement)
    this._spawnNearHost = false; // à la connexion : se placer à côté du host
    this.onEvent = null;      // message radio (arrivée/départ d'un équipier)
    this.onTeleport = null;   // (x, z, heading) → placement du joueur (main.js)
    // Le host n'abandonne un feu lointain que s'il est loin de TOUS les joueurs
    fire.netPeerPos = () => {
      const out = [];
      for (const rp of this.peers.values()) out.push(rp.car.pos);
      return out;
    };
    this._buildUI();
    // ?salon=CODE dans l'URL : on rejoint direct (lien partageable)
    const auto = new URLSearchParams(location.search).get('salon');
    if (auto) {
      this._codeInput.value = auto.toUpperCase();
      this.join(auto);
    }
  }

  get connected() {
    return !!this.ws && this.ws.readyState === 1;
  }

  get isHost() {
    return this.connected && this.id !== null && this.id === this.hostId;
  }

  // Le renfort global (touche B) est réservé au chef de salon : c'est lui qui
  // fait autorité sur le feu, sa brigade est la seule dont l'arrosage soit
  // direct. En solo, aucune restriction. (Le convoi C reste ouvert à tous.)
  // Étiquette de pseudo au-dessus d'un équipier. Peinte au canvas, billboardée
  // vers la caméra dans update(). On n'en met JAMAIS au-dessus de soi-même :
  // le but est de savoir qui est qui en face.
  _setNick(rp, name) {
    if (!name) { if (rp.label) rp.label.visible = false; return; }
    if (!rp.label) {
      const cv = document.createElement('canvas');
      cv.width = 256; cv.height = 64;
      rp.labelCv = cv;
      const tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      rp.label = new THREE.Sprite(new THREE.SpriteMaterial({
        map: tex, transparent: true, depthWrite: false, depthTest: false,
      }));
      rp.label.renderOrder = 900;
      toVolumeLayer(rp.label); // lisible à travers flammes et fumée (volpass.js)
      rp.label.scale.set(3.4, 0.85, 1);
      this.scene.add(rp.label);
    }
    const g = rp.labelCv.getContext('2d');
    g.clearRect(0, 0, 256, 64);
    g.fillStyle = 'rgba(28,22,16,0.62)';
    g.beginPath();
    const r = 16;
    g.moveTo(r, 4); g.arcTo(252, 4, 252, 60, r); g.arcTo(252, 60, 4, 60, r);
    g.arcTo(4, 60, 4, 4, r); g.arcTo(4, 4, 252, 4, r); g.closePath(); g.fill();
    g.fillStyle = '#f3ead6';
    g.font = 'bold 30px system-ui, sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(String(name).slice(0, 14), 128, 34);
    rp.label.material.map.needsUpdate = true;
    rp.label.visible = true;
  }

  // Équipiers audibles : position, modèle et sirène. Consommé par audio.js.
  peerAudio(out) {
    out.length = 0;
    for (const rp of this.peers.values()) {
      if (!rp.car || !rp.car.mesh.visible) continue;
      out.push({ x: rp.car.pos.x, y: rp.car.pos.y, z: rp.car.pos.z,
                 model: rp.car.model, siren: !!rp.siren });
    }
    return out;
  }

  get canBrigade() {
    return !this.connected || this.isHost;
  }

  // Configure fire.js selon notre rôle. Appelé à chaque `host|` reçu et à la
  // déconnexion (retour au solo : netMode 0, l'état synchronisé reste jouable).
  _applyRole() {
    const fire = this.fire;
    if (!this.connected) {
      fire.netMode = 0;
      fire.onCA = null;
      fire.netSend = null;
      return;
    }
    fire.netSend = (e, payload) => {
      if (!this.connected) return;
      if (e === 'sn') this.ws.send(JSON.stringify({ e, x: payload[0], z: payload[1], r: payload[2] }));
      else if (e === 'ig') this.ws.send(JSON.stringify({ e, x: payload[0], z: payload[1] }));
      else this.ws.send(JSON.stringify({ e, c: payload })); // 'dg' / 'tc'
    };
    if (this.isHost) {
      this._spawnNearHost = false; // le host ne se téléporte sur personne
      fire.netMode = 1;
      // Chaque transition du CA part dans l'outbox, flushée à la cadence d'envoi
      fire.onCA = (t, c) => {
        if (t === 'i') this._evI.push([c.ix, c.iz, c.ctrl ? 1 : 0]);
        else this._evO.push([c.ix, c.iz, +(c.wet || 0).toFixed(2)]);
      };
    } else {
      fire.netMode = 2;
      fire.onCA = null;
      // Brigade réservée au host : si elle était engagée avant la connexion
      // (ou avant une passation de host), on la renvoie
      const bg = this.units.brigade;
      if (bg && bg.active) {
        bg.toggle(this.fire, { x: 0, z: 0 }); // désengagement : la position est ignorée
        if (this.onEvent) this.onEvent('Renfort global rendu au chef de salon');
      }
    }
  }

  join(code) {
    this.leave();
    const c = (code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
    if (c.length < 2) return;
    this.code = c;
    this._spawnNearHost = true; // au premier état du host reçu : on se place à côté
    this._setStatus('Connexion…');
    const ws = new WebSocket(`${wsBase()}/ws/${c}`);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this._setStatus();
      this._btn.classList.add('on');
    };
    ws.onmessage = (e) => {
      if (this.ws === ws) this._onMessage(e.data);
    };
    // Refus (salon plein) ou coupure réseau : on retombe proprement hors ligne
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this._teardown();
      this._setStatus('Déconnecté (salon plein ou relais injoignable)');
    };
  }

  leave() {
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(); } catch { /* déjà fermée */ }
    }
    this._teardown();
    this._setStatus();
  }

  _teardown() {
    this.ws = null;
    this.id = null;
    this.hostId = null;
    this._spawnNearHost = false;
    this._evI.length = 0;
    this._evO.length = 0;
    for (const id of [...this.peers.keys()]) this._dropPeer(id, false);
    this._btn.classList.remove('on');
    this._applyRole(); // retour au solo : le feu redevient 100 % local
  }

  _onMessage(s) {
    const i = s.indexOf('|');
    if (i < 0) return;
    const head = s.slice(0, i);
    const body = s.slice(i + 1);
    if (head === 'you') { this.id = body; this._setStatus(); return; }
    if (head === 'host') {
      this.hostId = body;
      this._applyRole();
      this._setStatus();
      return;
    }
    if (head === 'leave') {
      this._dropPeer(body, true);
      return;
    }
    let data;
    try { data = JSON.parse(body); } catch { return; }
    if (data.e === 'au') {
      this._onAux(head, data);
      return;
    }
    if (data.e) {
      this._onFireEvent(data);
      return;
    }
    if (typeof data.x !== 'number' || typeof data.z !== 'number') return;
    this._peerState(head, data);
  }

  // Événements de simulation (feu, eau, tranchées). Règle d'autorité : le
  // host applique au CA ce qui vient des clients ('dz'/'ig'/'tc') ; les
  // clients appliquent ce qui vient du host ('fx'/'wd'/'fs') ; les actions
  // purement visuelles ('dg'/'sn') s'appliquent partout.
  _onFireEvent(d) {
    const fire = this.fire;
    switch (d.e) {
      case 'fx':
        if (this.isHost) break;
        for (const [ix, iz, ct] of d.i || []) fire.netIgnite(ix, iz, ct);
        for (const [ix, iz, w] of d.o || []) fire.netBurnOut(ix, iz, w);
        break;
      case 'wd':
        if (!this.isHost) fire._nw = { x: d.x, z: d.z, s: d.s };
        break;
      case 'fs':
        if (this.isHost || d.to !== this.id) break;
        if (d.k === 0) fire.netReset();
        fire.netApplySnapshot(d.c);
        break;
      case 'dz':
        if (this.isHost) for (const [ix, iz, q] of d.c) fire.netDouseCell(ix, iz, q);
        break;
      case 'ig':
        if (this.isHost) fire.ignite(d.x, d.z);
        break;
      case 'tc':
        if (this.isHost) fire.netTorch(d.c);
        break;
      case 'dg':
        fire.netDig(d.c);
        break;
      case 'sn':
        fire.snuffAt(d.x, d.z, d.r, true);
        break;
    }
  }

  // Snapshot complet du feu vers un client qui rejoint (en morceaux : le
  // relais plafonne la taille des trames). Toujours au moins un morceau,
  // même vide - c'est lui qui déclenche le netReset du nouveau venu.
  _sendSnapshot(toId) {
    if (!this.connected) return;
    const cells = this.fire.netSnapshot();
    const CHUNK = 300;
    const n = Math.max(1, Math.ceil(cells.length / CHUNK));
    for (let k = 0; k < n; k++) {
      this.ws.send(JSON.stringify({
        e: 'fs', to: toId, k, n,
        c: cells.slice(k * CHUNK, (k + 1) * CHUNK),
      }));
    }
  }

  _peerState(id, data) {
    let rp = this.peers.get(id);
    if (!rp) {
      const car = this._pool.pop() || new Car(this.scene, data.m || 'ccf');
      car.ghost = true;
      if (car.model !== (data.m || 'ccf')) car.setModel(data.m || 'ccf');
      // Dépouillé À CHAQUE remplacement de mesh, dans le MÊME tour : ajoutées
      // puis retirées avant le rendu, les lumières ne sont jamais comptées et
      // aucun matériau n'est recompilé.
      stripRealLights(car);
      car.onTransform = () => stripRealLights(car);
      car.mesh.visible = true;
      car.placeAt(data.x, data.z, data.h || 0);
      rp = { car, state: null, recv: 0, buf: [] };
      this.peers.set(id, rp);
      this._setStatus();
      if (this.onEvent) this.onEvent('Un équipier rejoint le secteur');
      // Host : le nouveau venu reçoit l'état complet du feu
      if (this.isHost) this._sendSnapshot(id);
    }
    rp.state = data;
    rp.recv = performance.now();
    // Buffer d'interpolation : horodaté à la réception, borné (le rendu ne
    // regarde que ~150 ms en arrière)
    rp.buf.push({ t: rp.recv / 1000, x: data.x, z: data.z, h: data.h || 0, v: data.v || 0, s: data.s || 0 });
    if (rp.buf.length > 10) rp.buf.shift();
    // On vient de rejoindre : dès la première position du host, on se place à
    // côté de lui (le host, lui, reste où il est)
    if (this._spawnNearHost && !this.isHost && id === this.hostId) {
      this._spawnNearHost = false;
      this._tpNear(data);
      if (this.onEvent) this.onEvent('Regroupement sur le chef de salon');
    }
  }

  _dropPeer(id, announce) {
    const rp = this.peers.get(id);
    if (!rp) return;
    this.peers.delete(id);
    rp.car.mesh.visible = false;
    rp.car.setTorch && rp.car.setTorch(false);
    this._pool.push(rp.car);
    if (rp.label) { this.scene.remove(rp.label); rp.label.material.map.dispose(); rp.label.material.dispose(); rp.label = null; }
    if (rp.aux) for (const g of rp.aux.values()) this._releaseGhost(g);
    this._setStatus();
    if (announce && this.onEvent) this.onEvent('Un équipier a quitté le secteur');
  }

  // État local diffusé aux équipiers. En pause on continue d'émettre (sinon
  // ils nous voient figé puis disparu) mais avec une vitesse nulle pour que
  // personne n'extrapole notre camion gelé.
  _localState(ctx) {
    const c = ctx.car;
    const vF = ctx.paused ? 0
      : c.vel.x * Math.sin(c.heading) + c.vel.y * Math.cos(c.heading);
    const st = {
      x: +c.pos.x.toFixed(2),
      z: +c.pos.z.toFixed(2),
      h: +c.heading.toFixed(3),
      v: +vF.toFixed(2),
      s: +c.steer.toFixed(2), // braquage : les roues avant de mon fantôme tournent
      m: c.model,
      b: c.beaconsOn ? 1 : 0,
      l: c.lightsOn ? 1 : 0,
      t: c.torchOn ? 1 : 0,
      // Sirène et équipe débarquée : sans elles, un équipier voyait un camion
      // muet et portes closes alors qu'il déployait son équipe à côté de lui.
      w: (c.sirenOn && c.beaconsOn) ? 1 : 0,
      d: ctx.squadOut ? 1 : 0,
    };
    if (this.nick) st.n = this.nick;
    if (!ctx.paused && ctx.aimValid && c.cannon) {
      st.a = [+ctx.aimPoint.x.toFixed(1), +ctx.aimPoint.y.toFixed(1), +ctx.aimPoint.z.toFixed(1)];
      st.f = ctx.firing ? 1 : 0;
    }
    return st;
  }

  // À appeler chaque frame, HORS pause comprise : les équipiers continuent de
  // jouer pendant que notre menu est ouvert, leurs camions doivent vivre.
  update(dt, ctx) {
    this._car = ctx.car;
    if (this.connected) {
      this._sendT += dt;
      if (this._sendT >= 1 / SEND_HZ) {
        this._sendT = 0;
        this.ws.send(JSON.stringify(this._localState(ctx)));
        this._flushFire(dt);
        this._auxTick = !this._auxTick;
        if (this._auxTick) this._sendAux(ctx);
      }
    }

    const now = performance.now();
    for (const rp of this.peers.values()) {
      const car = rp.car;
      const p = rp.state;
      const stale = !p || now - rp.recv > STALE_MS;
      car.mesh.visible = !stale;
      if (rp.label) rp.label.visible = !stale && !!rp.nick;
      if (stale) continue;
      if (rp.label) rp.label.position.set(car.pos.x, car.pos.y + 3.9, car.pos.z);

      // Changement de véhicule : même animation squash/rebond que la roue Tab
      // Changement de modèle d'un équipier. Le dépouillement des lumières se
      // fait DANS le même tour que le remplacement du mesh (hook onTransform,
      // posé à la création du fantôme) : trois.js recompile TOUS les matériaux
      // dès que le nombre de lumières visibles change, et faire l'ajout à une
      // image puis le retrait à la suivante en provoquait DEUX à chaque fois -
      // le gel qu'on ressentait dès qu'un équipier changeait de véhicule.
      // Ajoutées et retirées avant le rendu, elles ne sont jamais comptées.
      if (p.m && p.m !== car.model && !car._swap) car.swapTo(p.m);

      // --- Interpolation : rendu ~150 ms dans le passé, entre les deux
      // snapshots qui encadrent cet instant. Position et cap sont EXACTS
      // (demi-tours et marche arrière compris) - fini la poursuite. ---
      sampleBuf(rp.buf, now / 1000 - INTERP_DELAY, POSE);
      car.netDrive(dt, POSE.x, POSE.z, POSE.h, POSE.v, POSE.s);

      // États lumineux et torche du pick-up
      if (!!p.b !== car.beaconsOn) car.setBeacons(!!p.b);
      car.lightsOn = !!p.l;
      car.setTorch(!!p.t);
      // Porte d'équipe : elle suit l'état débarqué de l'équipier (le VTP et
      // l'ambulance ouvrent en déployant), sinon ses portes restaient closes.
      car.doorOpen = !!p.d;
      rp.siren = !!p.w;
      if (p.n !== undefined && rp.nick !== p.n) { rp.nick = p.n; this._setNick(rp, p.n); }

      // Lance : même chemin que la brigade (visée balistique + jet). L'eau
      // émise agit sur NOTRE feu local - approximation assumée tant que le
      // feu n'est pas synchronisé.
      if (p.a && car.cannon) {
        AIM.set(p.a[0], p.a[1], p.a[2]);
        car.cannon.base.getWorldPosition(BASE);
        const R = Math.hypot(AIM.x - BASE.x, AIM.z - BASE.z);
        car.updateCannon(dt, AIM, jetElevation(R, AIM.y - BASE.y));
        if (p.f && !ctx.paused) {
          car.cannon.tip.getWorldPosition(TIP);
          car.cannon.tip.getWorldDirection(DIR);
          // remote=true : eau cosmétique - l'effet sur le feu est porté par
          // la machine de l'équipier (événements 'dz'), jamais compté ici
          this.water.emit(TIP, DIR, dt, 140, true);
        }
      } else {
        car.updateCannon(dt, null);
      }
    }

    this._updateAux(dt, ctx, now);
  }

  // --- Unités de soutien des équipiers : fantômes interpolés comme les
  // joueurs, masqués après 2 s sans nouvelles, rendus au pool après 10 s ---
  _updateAux(dt, ctx, now) {
    const rtAux = now / 1000 - AUX_DELAY;
    for (const rp of this.peers.values()) {
      if (!rp.aux) continue;
      for (const [id, g] of rp.aux) {
        const age = now / 1000 - g.seen;
        if (age > 10) {
          this._releaseGhost(g);
          rp.aux.delete(id);
          continue;
        }
        const visible = age < 2 && g.buf.length > 0;
        if (g.kind !== 't') {
          if (!visible) { g.obj.hide(); continue; }
          sampleBuf(g.buf, rtAux, POSE);
          POSE.drop = g.drop && !ctx.paused;
          g.obj.pose(dt, POSE, this.water);
          continue;
        }
        const car = g.car;
        car.mesh.visible = visible;
        if (!visible) continue;
        // Modèle piloté par les bits 4-6 (voir MODEL_CODES)
        const model = codeModel((g.fl >> 4) & 7);
        if (car.model !== model && !car._swap) {
          car.setModel(model);
          stripRealLights(car); // même tour : pas de recompilation de shaders
        }
        sampleBuf(g.buf, rtAux, POSE);
        car.netDrive(dt, POSE.x, POSE.z, POSE.h, POSE.v, 0);
        car.setBeacons(!!(g.fl & 1));
        car.lightsOn = !!(g.fl & 2);
        car.setTorch(!!(g.fl & 8));
        if ((g.fl & 4) && g.aim && car.cannon) {
          car.cannon.base.getWorldPosition(BASE);
          const R = Math.hypot(g.aim.x - BASE.x, g.aim.z - BASE.z);
          car.updateCannon(dt, g.aim, jetElevation(R, g.aim.y - BASE.y));
          if (!ctx.paused) {
            car.cannon.tip.getWorldPosition(TIP);
            car.cannon.tip.getWorldDirection(DIR);
            this.water.emit(TIP, DIR, dt, 110, true); // cosmétique (voir douse)
          }
        } else {
          car.updateCannon(dt, null);
        }
      }
    }
  }

  _releaseGhost(g) {
    if (g.kind === 't') {
      g.car.mesh.visible = false;
      g.car.setTorch(false);
      this._pool.push(g.car);
    } else {
      g.obj.hide();
      (g.kind === 'a' ? this._planePool : this._heliPool).push(g.obj);
    }
  }

  // Flush réseau du feu, à la cadence d'envoi de l'état (~12 Hz).
  // Host : transitions du CA + vent (1 Hz). Client : eau accumulée ('dz').
  _flushFire(dt) {
    const fire = this.fire;
    if (this.isHost) {
      if (this._evI.length || this._evO.length) {
        this.ws.send(JSON.stringify({ e: 'fx', i: this._evI, o: this._evO }));
        this._evI = [];
        this._evO = [];
      }
      this._windT -= 1 / SEND_HZ;
      if (this._windT <= 0) {
        this._windT = 1;
        this.ws.send(JSON.stringify({
          e: 'wd',
          x: +fire.windX.toFixed(3),
          z: +fire.windZ.toFixed(3),
          s: +fire.windSpeed.toFixed(2),
        }));
      }
    } else if (fire._dzOut.size) {
      const c = [];
      for (const [key, q] of fire._dzOut) {
        const p = key.indexOf(',');
        c.push([+key.slice(0, p), +key.slice(p + 1), +q.toFixed(3)]);
      }
      fire._dzOut.clear();
      this.ws.send(JSON.stringify({ e: 'dz', c }));
    }
  }

  // Nos unités de soutien, diffusées aux équipiers (un envoi sur deux, 6 Hz).
  // Camions : [id, x, z, h, v, flags(gyros|phares|tir<<2)] + cible de lance si
  // tir ; aéronefs : [id, x, y, z, cap, largage]. Un dernier message VIDE part
  // quand tout a disparu (les fantômes d'en face se masquent sans attendre).
  _sendAux(ctx) {
    const u = [];
    const truck = (id, t, aim, firing) => {
      const vF = t.vel.x * Math.sin(t.heading) + t.vel.y * Math.cos(t.heading);
      const fire = firing && aim ? 4 : 0;
      // Bits : gyros | phares<<1 | tir<<2 | torche<<3 | modèle<<4 (3 bits,
      // voir MODEL_CODES) - le fantôme distant suit le modèle piloté
      const fl = (t.beaconsOn ? 1 : 0) | (t.lightsOn ? 2 : 0) | fire
        | (t.torchOn ? 8 : 0) | (modelCode(t.model) << 4);
      const e = [id, +t.pos.x.toFixed(1), +t.pos.z.toFixed(1), +t.heading.toFixed(2), +vF.toFixed(1), fl];
      if (fire) e.push(+aim.x.toFixed(1), +aim.y.toFixed(1), +aim.z.toFixed(1));
      u.push(e);
    };
    const un = this.units;
    if (un.convoy && un.convoy.active) {
      un.convoy.trucks.forEach((t, i) => {
        if (!t.mesh.visible || t.parked) return;
        // Ordre individuel : sa cible propre ; sinon miroir de notre visée
        const aim = t.aiHasWater ? t.aiWater : (ctx.aimValid ? ctx.aimPoint : null);
        truck('c' + i, t, aim, !!t._fireLatch);
      });
    }
    if (un.brigade && un.brigade.active) {
      for (let i = 0; i < un.brigade.n; i++) {
        const t = un.brigade.trucks[i];
        if (!t.mesh.visible) continue;
        truck('b' + i, t, t.aiWater, t.aiHasWater && t.aiLance && (t._fireLatch || t.cannonAligned));
      }
    }
    (un.canadairs || []).forEach((c, i) => {
      if (!c.busy) return;
      u.push(['a' + i, +c.pos.x.toFixed(1), +c.pos.y.toFixed(1), +c.pos.z.toFixed(1),
        +Math.atan2(c.dir.x, c.dir.z).toFixed(2), c.state === 'dropping' ? 1 : 0]);
    });
    const h = un.heli;
    if (h && h.busy) {
      u.push(['h0', +h.pos.x.toFixed(1), +h.pos.y.toFixed(1), +h.pos.z.toFixed(1),
        +Math.atan2(h.dir.x, h.dir.z).toFixed(2), h.state === 'dropping' && h._dump ? 1 : 0]);
    }
    if (u.length || this._auxHadUnits) this.ws.send(JSON.stringify({ e: 'au', u }));
    this._auxHadUnits = u.length > 0;
  }

  // Unités reçues d'un équipier : création/mise à jour de ses fantômes
  _onAux(fromId, d) {
    const rp = this.peers.get(fromId);
    if (!rp || !Array.isArray(d.u)) return;
    if (!rp.aux) rp.aux = new Map();
    const now = performance.now() / 1000;
    for (const e of d.u) {
      const id = String(e[0]);
      const kind = id[0] === 'a' ? 'a' : id[0] === 'h' ? 'h' : 't';
      let g = rp.aux.get(id);
      if (!g) {
        if (kind === 'a') {
          g = { kind, obj: this._planePool.pop() || new CanadairGhost(this.scene), buf: [] };
        } else if (kind === 'h') {
          g = { kind, obj: this._heliPool.pop() || new HeliGhost(this.scene), buf: [] };
        } else {
          const model = codeModel(((e[5] || 0) >> 4) & 7);
          const car = this._pool.pop() || new Car(this.scene, model);
          if (car.model !== model) car.setModel(model);
          stripRealLights(car);
          car.onTransform = () => stripRealLights(car);
          car.ghost = true;
          car.mesh.visible = true;
          car.placeAt(e[1], e[2], e[3]);
          g = { kind: 't', car, buf: [], fl: 0, aim: null };
        }
        rp.aux.set(id, g);
      }
      g.seen = now;
      if (g.kind === 't') {
        g.buf.push({ t: now, x: e[1], z: e[2], h: e[3], v: e[4] });
        g.fl = e[5] || 0;
        if (g.fl & 4) {
          g.aim = g.aim || new THREE.Vector3();
          g.aim.set(e[6], e[7], e[8]);
        }
      } else {
        g.buf.push({ t: now, x: e[1], y: e[2], z: e[3], h: e[4] });
        g.drop = !!e[5];
      }
      if (g.buf.length > 8) g.buf.shift();
    }
  }

  // Camions d'équipiers visibles (traces de roues + poussière dans main.js) -
  // leurs unités de soutien fantômes comprises
  forEach(cb) {
    for (const rp of this.peers.values()) {
      if (rp.car.mesh.visible) cb(rp.car);
      if (rp.aux) {
        for (const g of rp.aux.values()) {
          if (g.kind === 't' && g.car.mesh.visible) cb(g.car);
        }
      }
    }
  }

  // --- Interface : bouton à gauche de l'engrenage, petit panneau salon ---
  _buildUI() {
    const btn = document.createElement('button');
    btn.id = 'mpBtn';
    // Icône « équipiers » dessinée dans le style des curseurs cosy du jeu :
    // crème sur liseré brun chaud, coéquipier en retrait légèrement ombré
    btn.innerHTML = `<svg viewBox="0 0 32 32" aria-hidden="true">
      <g stroke="#2a1f3d" stroke-width="2.4" stroke-linejoin="round">
        <circle cx="21.5" cy="11.6" r="4.4" fill="#ffcf33"/>
        <path d="M14.8 26.6 a6.8 6 0 0 1 13.6 0 Z" fill="#ffcf33"/>
        <circle cx="11" cy="13" r="5.1" fill="#e5372a"/>
        <path d="M3.5 28.2 a7.5 6.6 0 0 1 15 0 Z" fill="#e5372a"/>
      </g>
    </svg>`;
    btn.title = 'Multijoueur';
    document.body.appendChild(btn);
    this._btn = btn;

    const panel = document.createElement('div');
    panel.id = 'mpPanel';
    panel.innerHTML = `
      <div class="settings-title">Multijoueur</div>
      <div class="mp-row">
        <input id="mpNick" maxlength="14" placeholder="PSEUDO" spellcheck="false" autocomplete="off">
      </div>
      <div class="mp-row">
        <input id="mpCode" maxlength="8" placeholder="CODE" spellcheck="false" autocomplete="off">
        <button id="mpJoin" class="mp-act">Rejoindre</button>
      </div>
      <button id="mpCreate" class="mp-act mp-wide">Créer un salon</button>
      <div id="mpStatus">Hors ligne</div>
      <button id="mpTp" class="mp-act mp-wide" style="display:none">Rejoindre l'équipier</button>
      <button id="mpLeave" class="mp-act mp-wide" style="display:none">Quitter le salon</button>
    `;
    document.body.appendChild(panel);
    this._panel = panel;
    this._codeInput = panel.querySelector('#mpCode');
    // Pseudo : mémorisé d'une partie sur l'autre, et diffusé aussitôt aux
    // équipiers déjà connectés (il part avec chaque état).
    this._nickInput = panel.querySelector('#mpNick');
    try { this.nick = localStorage.getItem('pyrNick') || ''; } catch (e) { this.nick = ''; }
    this._nickInput.value = this.nick;
    this._nickInput.addEventListener('input', () => {
      this.nick = this._nickInput.value.trim().slice(0, 14);
      try { localStorage.setItem('pyrNick', this.nick); } catch (e) { /* mode privé */ }
    });
    this._statusEl = panel.querySelector('#mpStatus');
    this._leaveBtn = panel.querySelector('#mpLeave');
    this._tpBtn = panel.querySelector('#mpTp');
    this._tpBtn.addEventListener('click', () => this._teleportToPeer());

    btn.addEventListener('click', () => panel.classList.toggle('show'));
    panel.querySelector('#mpJoin').addEventListener('click', () => this.join(this._codeInput.value));
    this._codeInput.addEventListener('keydown', (e) => {
      e.stopPropagation(); // taper ZQSD dans le champ ne conduit pas le camion
      if (e.key === 'Enter') this.join(this._codeInput.value);
    });
    this._codeInput.addEventListener('keyup', (e) => e.stopPropagation());
    panel.querySelector('#mpCreate').addEventListener('click', () => {
      const c = randomCode();
      this._codeInput.value = c;
      this.join(c);
    });
    this._leaveBtn.addEventListener('click', () => this.leave());
  }

  _setStatus(text) {
    const on = this.connected;
    this._leaveBtn.style.display = on ? '' : 'none';
    this._tpBtn.style.display = on && this.peers.size > 0 ? '' : 'none';
    if (text) {
      this._statusEl.textContent = text;
      return;
    }
    const n = this.peers.size + 1;
    this._statusEl.textContent = on
      ? `Salon ${this.code} · ${n} joueur${n > 1 ? 's' : ''}`
      : 'Hors ligne';
  }

  // --- Regroupement : téléportation à côté d'un équipier ---
  // Le placement effectif (placeAt + convoi + pré-génération du terrain) est
  // fait par main.js via onTeleport.
  _tpNear(s) {
    if (!this.onTeleport) return;
    // 7 m sur le flanc droit du camion cible, même cap : côte à côte
    this.onTeleport(s.x + Math.cos(s.h || 0) * 7, s.z - Math.sin(s.h || 0) * 7, s.h || 0);
  }

  _teleportToPeer() {
    const me = this._car;
    let best = null;
    let bd = Infinity;
    for (const rp of this.peers.values()) {
      if (!rp.state) continue;
      const d = me ? Math.hypot(rp.state.x - me.pos.x, rp.state.z - me.pos.z) : 0;
      if (d < bd) { bd = d; best = rp.state; }
    }
    if (best) this._tpNear(best);
  }
}
