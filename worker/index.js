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
    this.state.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment(id);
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
