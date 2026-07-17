// Worker Cloudflare : sert les assets statiques du jeu ET relaie le
// multijoueur. Un salon = un Durable Object nommé par son code : les clients
// s'y connectent en WebSocket sur /ws/<CODE> et le DO ne fait QUE relayer les
// messages aux autres joueurs du salon - toute la simulation reste côté
// clients. Le DO désigne aussi le HOST (autorité sur le feu, voir src/net.js) :
// premier connecté, promu au suivant quand il part.
//
// Protocole (trames texte uniquement) :
//   serveur → client : "you|<id>"     ton identifiant dans le salon
//                      "host|<id>"    le host actuel (renvoyé à chaque changement)
//                      "leave|<id>"   un équipier est parti
//                      "<id>|<json>"  message d'un équipier, relayé tel quel
//   client → serveur : "<json>"       diffusé aux autres, préfixé de ton id

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/ws\/([A-Za-z0-9]{2,12})$/);
    if (m) {
      const id = env.LOBBY.idFromName(m[1].toUpperCase());
      return env.LOBBY.get(id).fetch(req);
    }
    return env.ASSETS.fetch(req);
  },
};

const LOBBY_MAX = 8;
// Les états courants font < 200 o ; le plafond large laisse passer les
// morceaux de snapshot du feu (~300 cellules par message)
const MSG_MAX = 32768;

export class Lobby {
  constructor(state) {
    this.state = state;
  }

  async fetch(req) {
    if (req.headers.get('Upgrade') !== 'websocket') {
      return new Response('WebSocket attendu', { status: 426 });
    }
    const sockets = this.state.getWebSockets();
    if (sockets.length >= LOBBY_MAX) {
      return new Response('Salon plein', { status: 409 });
    }
    const pair = new WebSocketPair();
    const id = crypto.randomUUID().slice(0, 8);
    // API hibernation : le DO peut être évacué de la RAM entre deux messages
    // sans couper les sockets ; l'id du joueur survit dans l'attachement
    this.state.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(id);
    // Host : le premier arrivé, ou repris si l'ancien n'est plus connecté
    // (id stocké en storage : il survit à l'hibernation du DO)
    let host = await this.state.storage.get('host');
    const live = new Set(sockets.map((w) => w.deserializeAttachment()));
    if (!host || !live.has(host)) {
      host = id;
      await this.state.storage.put('host', id);
      this._broadcast('host|' + id, null); // les autres apprennent le nouveau host
    }
    pair[1].send('you|' + id);
    pair[1].send('host|' + host);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > MSG_MAX) return;
    this._broadcast(ws.deserializeAttachment() + '|' + msg, ws);
  }

  async webSocketClose(ws) { await this._bye(ws); }
  async webSocketError(ws) { await this._bye(ws); }

  async _bye(ws) {
    const from = ws.deserializeAttachment();
    this._broadcast('leave|' + from, ws);
    // Le host part : promotion du plus ancien restant
    const host = await this.state.storage.get('host');
    if (from !== host) return;
    const rest = this.state.getWebSockets().filter((w) => w !== ws);
    if (rest.length === 0) {
      await this.state.storage.delete('host');
      return;
    }
    const nh = rest[0].deserializeAttachment();
    await this.state.storage.put('host', nh);
    this._broadcast('host|' + nh, null);
  }

  _broadcast(msg, except) {
    for (const peer of this.state.getWebSockets()) {
      if (peer === except) continue;
      try { peer.send(msg); } catch { /* socket mourant : close suivra */ }
    }
  }
}
