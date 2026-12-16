import { Server } from 'partyserver';
import { hex, sha256 } from './http.mjs';
import { chooseColor, MAX_PLAYERS, parseRaceMessage, publicPlayer, RACE_ROOM, TICKET, TICKET_MS } from './multiplayer.mjs';

const ROOM_STATE = 'race';
const OPEN_ROOM = 'open-room';
const SESSION_PREFIX = 'matched:';
const RESERVATION_MS = 25_000;
const LOBBY_IDLE_MS = 120_000;
const FILL_WINDOW_MS = 2200;
const START_LEAD_MS = 3000;
const RECONNECT_MS = 45_000;
const MATCH_MS = 45 * 60_000;
const FINISH_RETENTION_MS = 90_000;
const RELAY_INTERVAL_MS = 125;
const DIRECTORY_SWEEP_MS = 60 * 60_000;

function emptyRace(now) {
  return { members: [], openedAt: now, countdownAt: null, startAt: null, seed: null, endedAt: null };
}

const connected = state => state.members.filter(member => member.connectionId);
const sessionKey = id => SESSION_PREFIX + id;

function nextDeadline(state, now) {
  if (state.endedAt !== null) {
    return state.members.length ? Math.max(now + 1, state.endedAt + FINISH_RETENTION_MS) : null;
  }
  if (state.startAt !== null) {
    const reconnect = state.members.filter(member => !member.connectionId && member.disconnectedAt !== null && !member.departed)
      .map(member => member.disconnectedAt + RECONNECT_MS);
    return Math.max(now + 1, Math.min(state.startAt + MATCH_MS, ...reconnect));
  }
  const reservations = state.members.filter(member => !member.connectionId).map(member => member.reservedUntil);
  return Math.max(now + 1, Math.min(state.openedAt + LOBBY_IDLE_MS,
    state.countdownAt === null ? Infinity : state.countdownAt - START_LEAD_MS, ...reservations));
}

export class RaceRelay extends Server {
  static options = { hibernate: true };
  #lastRelayAt = new Map();
  #lastState = new Map();

  async reserveRoom(difficulty, player, color) {
    if (this.ctx.id.name !== 'queue-' + difficulty) return null;
    const { kv } = this.ctx.storage;
    const key = sessionKey(player.id);
    const previous = kv.get(key);
    if (previous?.expiresAt > Date.now()) {
      const existing = await this.env.RaceRelay.getByName(previous.room).reservePlayer(player, color, true);
      if (existing) return existing;
      if (kv.get(key)?.room === previous.room) kv.delete(key);
    } else if (previous) kv.delete(key);

    for (let attempt = 0; attempt < 4; attempt++) {
      let room = kv.get(OPEN_ROOM);
      if (!room) {
        room = `${difficulty}-${crypto.randomUUID()}`;
        kv.put(OPEN_ROOM, room);
      }
      const reserved = await this.env.RaceRelay.getByName(room).reservePlayer(player, color, false);
      if (reserved) {
        kv.put(key, { room, expiresAt: Date.now() + MATCH_MS + LOBBY_IDLE_MS });
        if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + DIRECTORY_SWEEP_MS);
        return reserved;
      }
      if (kv.get(OPEN_ROOM) === room) kv.delete(OPEN_ROOM);
    }
    return null;
  }

  async reservePlayer(player, preferredColor, existingOnly) {
    const room = this.ctx.id.name;
    if (!RACE_ROOM.test(room)) return null;
    const ticket = 'race_' + hex(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await sha256(ticket);
    const now = Date.now();
    const state = this.#read() ?? emptyRace(now);
    if (state.endedAt !== null || (state.startAt === null && now >= state.openedAt + LOBBY_IDLE_MS)) return null;
    if (state.startAt === null) this.#pruneReservations(state, now);
    let member = state.members.find(candidate => candidate.id === player.id);
    if (!member) {
      if (existingOnly || state.startAt !== null || state.members.length >= MAX_PLAYERS) return null;
      member = { ...player, color: chooseColor(preferredColor, state.members), connectionId: null,
        disconnectedAt: null, departed: false, finishedAt: null };
      state.members.push(member);
    } else if (this.#isDeparted(state, member, now)) return null;
    member.ticketHash = hash;
    member.ticketExpiresAt = now + TICKET_MS;
    member.reservedUntil = now + RESERVATION_MS;
    await this.#save(state, now);
    return { ticket, room };
  }

  async fetch(request) {
    const url = new URL(request.url);
    const ticket = url.searchParams.get('ticket');
    if (!TICKET.test(ticket ?? '')) return this.#rejectTicket();
    const hash = await sha256(ticket);
    const state = this.#read();
    const now = Date.now();
    const member = state?.members.find(candidate => candidate.ticketHash === hash);
    if (!this.#canConnect(state, member, now)) return this.#rejectTicket();

    // PartyServer stores the connection URI with its hibernation attachment.
    url.search = '';
    const prepared = new Request(url, request);
    prepared.headers.set('X-Race-Player', member.id);
    prepared.headers.set('X-Race-Ticket-Hash', hash);
    return super.fetch(prepared);
  }

  async onConnect(connection, { request }) {
    const now = Date.now();
    const state = this.#read();
    const member = state?.members.find(candidate => candidate.id === request.headers.get('X-Race-Player') &&
      candidate.ticketHash === request.headers.get('X-Race-Ticket-Hash'));
    if (!this.#canConnect(state, member, now)) {
      this.#send(connection, { type: 'error', message: 'This multiplayer ticket has expired.' });
      connection.close(4401, 'Ticket expired');
      return;
    }
    const replaced = member.connectionId;
    member.connectionId = connection.id;
    member.disconnectedAt = null;
    connection.setState({ playerId: member.id });
    this.#updateCountdown(state, now);
    await this.#save(state, now);

    if (replaced && replaced !== connection.id) {
      for (const other of this.getConnections()) if (other.id === replaced) other.close(4409, 'Connection replaced');
    }
    if (state.startAt === null) this.#sendLobby(state, now);
    else {
      this.#sendStart(connection, state, now);
      for (const [id, player] of this.#lastState) {
        if (id !== member.id) this.#send(connection, { type: 'state', player });
      }
      this.#send(connection, { type: 'standings', standings: this.#standings(state) });
    }
  }

  async onMessage(connection, raw) {
    const playerId = connection.state?.playerId;
    if (!playerId) return;
    const now = Date.now();
    const message = parseRaceMessage(raw);
    const earliest = (this.#lastRelayAt.get(connection.id) ?? 0) + RELAY_INTERVAL_MS;
    const finishing = message?.type === 'state' && message.status === 'finished';
    if (now < earliest && !finishing) return;
    this.#lastRelayAt.set(connection.id, now);
    if (!message) {
      this.#send(connection, { type: 'error', message: 'Invalid race message.' });
      return;
    }
    if (message.type === 'ping') {
      this.#send(connection, { type: 'pong', now });
      return;
    }
    const state = this.#read();
    const member = state?.members.find(candidate => candidate.id === playerId && candidate.connectionId === connection.id);
    if (!member || state.startAt === null || state.startAt > now || state.endedAt !== null || member.finishedAt !== null) return;
    const { type, ...position } = message;
    const player = { ...publicPlayer(member), ...position };
    this.#lastState.set(playerId, player);
    this.#sendOthers(connection, { type, player });
    if (finishing) {
      member.finishedAt = now;
      this.#finishIfDone(state, now);
      await this.#save(state, now);
      this.#sendToRace(state, { type: 'standings', standings: this.#standings(state) });
    }
  }

  async onClose(connection) {
    this.#lastRelayAt.delete(connection.id);
    const state = this.#read();
    const member = state?.members.find(candidate => candidate.id === connection.state?.playerId &&
      candidate.connectionId === connection.id);
    if (!member) return;
    const now = Date.now();
    member.connectionId = null;
    member.disconnectedAt = now;
    member.reservedUntil = now + RESERVATION_MS;
    this.#lastState.delete(member.id);
    this.#updateCountdown(state, now);
    this.#finishIfDone(state, now);
    await this.#save(state, now);
    this.#sendToRace(state, { type: 'leave', id: member.id });
    if (state.startAt === null) this.#sendLobby(state, now);
  }

  async onAlarm() {
    const now = Date.now();
    if (this.ctx.id.name.startsWith('queue-')) {
      const { kv } = this.ctx.storage;
      const expired = [];
      let pending = false;
      for (const [key, session] of kv.list({ prefix: SESSION_PREFIX })) {
        if (session.expiresAt <= now) expired.push(key);
        else pending = true;
      }
      for (const key of expired) kv.delete(key);
      if (pending) await this.ctx.storage.setAlarm(now + DIRECTORY_SWEEP_MS);
      return;
    }
    const state = this.#read();
    if (!state) return;
    if ((state.endedAt !== null && now >= state.endedAt + FINISH_RETENTION_MS) ||
        (state.startAt === null && now >= state.openedAt + LOBBY_IDLE_MS) ||
        (state.startAt !== null && now >= state.startAt + MATCH_MS)) {
      await this.#closeRoom(state, now);
      return;
    }
    if (state.startAt === null) {
      this.#pruneReservations(state, now);
      this.#updateCountdown(state, now);
      if (state.countdownAt !== null && now >= state.countdownAt - START_LEAD_MS) {
        state.members = connected(state);
        state.startAt = Math.max(state.countdownAt, now + START_LEAD_MS);
        state.seed = crypto.getRandomValues(new Uint32Array(1))[0];
        state.countdownAt = null;
        await this.#save(state, now);
        for (const connection of this.getConnections()) this.#sendStart(connection, state, now);
        return;
      }
      this.#sendLobby(state, now);
    } else {
      for (const member of state.members) if (this.#isDeparted(state, member, now)) member.departed = true;
      this.#finishIfDone(state, now);
    }
    await this.#save(state, now);
  }

  #read() { return this.ctx.storage.kv.get(ROOM_STATE); }

  async #save(state, now) {
    this.ctx.storage.kv.put(ROOM_STATE, state);
    const deadline = nextDeadline(state, now);
    if (deadline === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(deadline);
  }

  #rejectTicket() {
    return Response.json({ error: { code: 'invalid_race_ticket', message: 'Provide a current multiplayer ticket.' } },
      { status: 401, headers: { 'Cache-Control': 'no-store' } });
  }

  #canConnect(state, member, now) {
    return Boolean(state && member && state.endedAt === null && member.ticketExpiresAt > now &&
      (state.startAt !== null || member.connectionId || member.reservedUntil > now) && !this.#isDeparted(state, member, now));
  }

  #pruneReservations(state, now) {
    state.members = state.members.filter(member => member.connectionId || member.reservedUntil > now);
  }

  #isDeparted(state, member, now) {
    return member.departed || (state.startAt !== null && !member.connectionId && member.disconnectedAt !== null &&
      now >= member.disconnectedAt + RECONNECT_MS);
  }

  #updateCountdown(state, now) {
    if (state.startAt !== null) return;
    if (connected(state).length < 2) state.countdownAt = null;
    else state.countdownAt ??= now + FILL_WINDOW_MS + START_LEAD_MS;
  }

  #finishIfDone(state, now) {
    if (state.startAt !== null && state.endedAt === null &&
        state.members.every(member => member.finishedAt !== null || member.departed)) state.endedAt = now;
  }

  async #closeRoom(state, now) {
    this.#sendToRace(state, { type: 'error', message: 'This multiplayer room has closed.' });
    for (const connection of this.getConnections()) connection.close(1000, 'Room closed');
    await this.#save({ ...emptyRace(now), endedAt: now }, now);
  }

  #standings(state) {
    return state.members.filter(member => member.finishedAt !== null)
      .sort((a, b) => a.finishedAt - b.finishedAt || a.id.localeCompare(b.id))
      .map((member, index) => ({ ...publicPlayer(member), place: index + 1, finishedAt: member.finishedAt }));
  }

  #send(connection, message) {
    if (connection.readyState === WebSocket.OPEN) connection.send(JSON.stringify(message));
  }

  #sendOthers(sender, message) {
    for (const connection of this.getConnections()) {
      if (connection.id !== sender.id && connection.state?.playerId) this.#send(connection, message);
    }
  }

  #sendToRace(state, message) {
    const recipients = new Set(connected(state).map(member => member.connectionId));
    for (const connection of this.getConnections()) if (recipients.has(connection.id)) this.#send(connection, message);
  }

  #sendLobby(state, now) {
    const players = connected(state).map(publicPlayer);
    for (const connection of this.getConnections()) {
      const selfId = connection.state?.playerId;
      if (selfId) this.#send(connection, { type: 'lobby', players, selfId, countdownAt: state.countdownAt, now });
    }
  }

  #sendStart(connection, state, now) {
    const selfId = connection.state?.playerId;
    if (selfId) this.#send(connection, { type: 'start', seed: state.seed, startAt: state.startAt,
      players: state.members.map(publicPlayer), selfId, now });
  }
}
