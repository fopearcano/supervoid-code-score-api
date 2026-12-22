import { Server } from 'partyserver';
import { hex, sha256 } from './http.mjs';
import { chooseColor, MAX_PLAYERS, parseRaceMessage, publicPlayer, RACE_ROOM, TICKET, TICKET_MS } from './multiplayer.mjs';
import { moderationProjection, TERMS_VERSION, visiblePlayerName } from './moderation.mjs';
import { DISTANCE_RULES, distancePacket, rankDistances } from './distance-race.mjs';

const ROOM_STATE = 'race';
const OPEN_ROOM = 'open-room';
const OPEN_ROOM_PREFIX = 'open-room:';
const SESSION_PREFIX = 'matched:';
const MEMBERSHIP_PREFIX = 'member-room:';
const RESERVATION_MS = 25_000;
const LOBBY_IDLE_MS = 120_000;
const FILL_WINDOW_MS = 2200;
const START_LEAD_MS = 3000;
const RECONNECT_MS = 45_000;
const MATCH_MS = 45 * 60_000;
const FINISH_RETENTION_MS = 90_000;
const RELAY_INTERVAL_MS = 125;
const DIRECTORY_SWEEP_MS = 60 * 60_000;
const DIRECTORY_SESSION_MS = MATCH_MS + LOBBY_IDLE_MS + FINISH_RETENTION_MS + TICKET_MS;
const ROOM_ATTEMPTS = 8;

function emptyRace(now) {
  return { members: [], openedAt: now, countdownAt: null, startAt: null, seed: null, endedAt: null };
}

const connected = state => state.members.filter(member => member.connectionId);
const usesDistance = room => room.includes('-distance-');
const sessionKey = id => SESSION_PREFIX + id;
const membershipPrefix = id => MEMBERSHIP_PREFIX + id + ':';
const openRoomKey = room => OPEN_ROOM_PREFIX + room;
const otherPlayers = (state, id) => state.members.filter(member => member.id !== id).map(member => member.id).sort();
const samePlayers = (a, b) => a.length === b.length && a.every((id, index) => id === b[index]);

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
  #lastBoardTick = -1;
  #distanceSamples = new Map();
  #queueOperations = new Map();

  async reserveRoom(difficulty, player, color, rules = null) {
    if (this.ctx.id.name !== 'queue-' + difficulty) return null;
    return this.#withQueuePlayer(player.id, () => this.#reserveRoom(difficulty, player, color, rules === DISTANCE_RULES));
  }

  #withQueuePlayer(playerId, operation) {
    // Deletion and reservation for one account must not interleave across RPC
    // calls. Unrelated accounts can still use the same matchmaking queue.
    const previous = this.#queueOperations.get(playerId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    this.#queueOperations.set(playerId, current);
    return current.finally(() => {
      if (this.#queueOperations.get(playerId) === current) this.#queueOperations.delete(playerId);
    });
  }

  async #reserveRoom(difficulty, player, color, distance) {
    const active = await this.env.DB.prepare('SELECT id FROM players p WHERE p.id = ? AND p.disabled = 0 ' +
      'AND NOT EXISTS (SELECT 1 FROM moderation_session_cleanup c WHERE c.player_id = p.id)')
      .bind(player.id).first();
    if (!active) return null;
    const { kv } = this.ctx.storage;
    const key = sessionKey(player.id);
    const previous = kv.get(key);
    if (previous) {
      // Keep old room references until their normal expiration so the player
      // can move on while finished standings remain visible to other racers.
      // Legacy directory entries are also indexed the next time they are used.
      await this.#rememberRoom(player.id, previous.room);
      if (previous.expiresAt > Date.now() && usesDistance(previous.room) === distance) {
        const existing = await this.env.RaceRelay.getByName(previous.room).reservePlayer(player, color, true);
        if (existing?.ticket) {
          kv.put(key, { room: previous.room, expiresAt: Date.now() + DIRECTORY_SESSION_MS });
          return existing;
        }
      }
      if (kv.get(key)?.room === previous.room) kv.delete(key);
    }

    const tried = new Set();
    for (let attempt = 0; attempt < ROOM_ATTEMPTS; attempt++) {
      // Do not discard a compatible open lobby for everyone else simply
      // because this player has a block relationship with one of its members.
      let room = attempt === ROOM_ATTEMPTS - 1 ? null : this.#openRooms(Date.now())
        .find(name => usesDistance(name) === distance && !tried.has(name));
      if (!room) {
        room = `${difficulty}${distance ? '-distance' : ''}-${crypto.randomUUID()}`;
        kv.put(openRoomKey(room), Date.now() + LOBBY_IDLE_MS);
      }
      tried.add(room);
      // Record the room before the RPC. If the reply is lost after the room
      // commits a player, account erasure still knows where to remove them.
      await this.#rememberRoom(player.id, room);
      const reserved = await this.env.RaceRelay.getByName(room).reservePlayer(player, color, false);
      if (reserved?.ticket) {
        kv.put(key, { room, expiresAt: Date.now() + DIRECTORY_SESSION_MS });
        return reserved;
      }
      if (!reserved?.blocked) kv.delete(openRoomKey(room));
    }
    return null;
  }

  #openRooms(now) {
    const { kv } = this.ctx.storage;
    const legacy = kv.get(OPEN_ROOM);
    if (legacy) {
      // Older queue instances kept just one lobby pointer. Preserve it for
      // unrelated players when upgrading the queue to multiple open rooms.
      if (RACE_ROOM.test(legacy)) kv.put(openRoomKey(legacy), now + LOBBY_IDLE_MS);
      kv.delete(OPEN_ROOM);
    }
    const available = [];
    for (const [key, expiresAt] of kv.list({ prefix: OPEN_ROOM_PREFIX })) {
      if (expiresAt > now) available.push([key.slice(OPEN_ROOM_PREFIX.length), expiresAt]);
      else kv.delete(key);
    }
    return available.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).map(([room]) => room);
  }

  async #rememberRoom(playerId, room) {
    this.ctx.storage.kv.put(membershipPrefix(playerId) + room, Date.now() + DIRECTORY_SESSION_MS);
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + DIRECTORY_SWEEP_MS);
  }

  async erasePlayerSessions(playerId) {
    if (!this.ctx.id.name.startsWith('queue-')) return;
    await this.#withQueuePlayer(playerId, async () => {
      const { kv } = this.ctx.storage;
      const key = sessionKey(playerId);
      const session = kv.get(key);
      const prefix = membershipPrefix(playerId);
      const rooms = new Set([...kv.list({ prefix })].map(([key]) => key.slice(prefix.length)));
      if (session) rooms.add(session.room);
      for (const room of rooms) {
        await this.env.RaceRelay.getByName(room).eraseRoomPlayer(playerId);
        kv.delete(prefix + room);
        if (session?.room === room) kv.delete(key);
      }
    });
  }

  async eraseRoomPlayer(playerId) {
    if (!RACE_ROOM.test(this.ctx.id.name)) return;
    const state = this.#read();
    const member = state?.members.find(candidate => candidate.id === playerId);
    this.#lastState.delete(playerId);
    for (const sample of this.#distanceSamples.values()) sample.delete(playerId);
    if (!member) return;
    const now = Date.now();
    state.members = state.members.filter(candidate => candidate.id !== playerId);
    for (const connection of this.getConnections()) {
      if (connection.id === member.connectionId || connection.state?.playerId === playerId) {
        this.#lastRelayAt.delete(connection.id);
        connection.setState(null);
        connection.close(4401, 'Account unavailable');
      }
    }
    this.#updateCountdown(state, now);
    this.#finishIfDone(state, now);
    await this.#save(state, now);
    const current = this.#read();
    if (!current) return;
    this.#sendToRace(current, { type: 'leave', id: playerId });
    if (current.startAt === null) this.#sendLobby(current, now);
    else this.#sendToRace(current, { type: 'standings', standings: this.#standings(current) });
  }

  async reservePlayer(player, preferredColor, existingOnly) {
    const room = this.ctx.id.name;
    if (!RACE_ROOM.test(room)) return null;
    const ticket = 'race_' + hex(crypto.getRandomValues(new Uint8Array(32)));
    const hash = await sha256(ticket);
    const context = await this.#compatibleState(player.id, true);
    if (!context?.player) return null;
    const { state, now } = context;
    if (state.endedAt !== null || (state.startAt === null && now >= state.openedAt + LOBBY_IDLE_MS)) return null;
    let member = state.members.find(candidate => candidate.id === player.id);
    if (!member && (existingOnly || state.startAt !== null || state.members.length >= MAX_PLAYERS)) return null;
    if (member && this.#isDeparted(state, member, now)) return null;
    if (context.blocked) return { blocked: true };
    if (!member) {
      member = { id: player.id, color: chooseColor(preferredColor, state.members), connectionId: null,
        disconnectedAt: null, departed: false, finishedAt: null };
      state.members.push(member);
    }
    this.#moderateName(member, context.player);
    member.ticketHash = hash;
    member.ticketExpiresAt = now + TICKET_MS;
    member.reservedUntil = now + RESERVATION_MS;
    await this.#save(state, now);
    return { ticket, room };
  }

  #moderateName(member, player) {
    member.name = visiblePlayerName(player);
    member.nameModerationVersion = TERMS_VERSION;
  }

  async #compatibleState(playerId, allowNew = false) {
    // D1 is consulted only on reservation/reconnection. The race's high-rate
    // state stream stays in the room. Any await can interleave with another
    // reservation, so only commit against a snapshot whose membership still
    // matches the IDs we checked. This also preserves the five-player cap.
    for (let attempt = 0; attempt < ROOM_ATTEMPTS; attempt++) {
      const before = Date.now();
      const snapshot = this.#read() ?? (allowNew ? emptyRace(before) : null);
      if (!snapshot) return null;
      if (snapshot.startAt === null) this.#pruneReservations(snapshot, before);
      const ids = otherPlayers(snapshot, playerId);
      const placeholders = ids.map(() => '?').join(',');
      const blocked = ids.length ? `EXISTS(SELECT 1 FROM player_blocks b WHERE
        (b.blocker_id = p.id AND b.blocked_id IN (${placeholders})) OR
        (b.blocked_id = p.id AND b.blocker_id IN (${placeholders}))) OR
        EXISTS(SELECT 1 FROM moderation_session_cleanup c WHERE c.player_id IN (${placeholders}))` : '0';
      const player = await this.env.DB.prepare(
        `SELECT ${moderationProjection('p')}, ${blocked} AS blocked FROM players p WHERE p.id = ? AND p.disabled = 0 ` +
        'AND NOT EXISTS (SELECT 1 FROM moderation_session_cleanup c WHERE c.player_id = p.id)'
      ).bind(...ids, ...ids, ...ids, playerId).first();
      if (!player) return null;
      const now = Date.now();
      const state = this.#read() ?? (allowNew ? emptyRace(now) : null);
      if (!state) return null;
      if (state.startAt === null) this.#pruneReservations(state, now);
      if (samePlayers(ids, otherPlayers(state, playerId))) return { state, now, player, blocked: Boolean(player.blocked) };
    }
    return null;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const ticket = url.searchParams.get('ticket');
    if (!TICKET.test(ticket ?? '')) return this.#rejectTicket();
    const hash = await sha256(ticket);
    const candidate = this.#read()?.members.find(member => member.ticketHash === hash);
    if (!candidate) return this.#rejectTicket();
    const context = await this.#compatibleState(candidate.id);
    const member = context?.state.members.find(member => member.id === candidate.id && member.ticketHash === hash);
    if (context?.blocked || !this.#canConnect(context?.state, member, context?.now)) return this.#rejectTicket();

    // PartyServer stores the connection URI with its hibernation attachment.
    url.search = '';
    const prepared = new Request(url, request);
    prepared.headers.set('X-Race-Player', member.id);
    prepared.headers.set('X-Race-Ticket-Hash', hash);
    return super.fetch(prepared);
  }

  async onConnect(connection, { request }) {
    const playerId = request.headers.get('X-Race-Player');
    const context = await this.#compatibleState(playerId);
    const { state, now, player, blocked } = context ?? {};
    const member = state?.members.find(candidate => candidate.id === request.headers.get('X-Race-Player') &&
      candidate.ticketHash === request.headers.get('X-Race-Ticket-Hash'));
    if (blocked || !this.#canConnect(state, member, now)) {
      this.#send(connection, { type: 'error', message: 'This multiplayer ticket has expired.' });
      connection.close(4401, 'Ticket expired');
      return;
    }
    this.#moderateName(member, player);
    const replaced = member.connectionId;
    member.connectionId = connection.id;
    member.disconnectedAt = null;
    connection.setState({ playerId: member.id });
    this.#updateCountdown(state, now);
    await this.#save(state, now);

    if (replaced && replaced !== connection.id) {
      for (const other of this.getConnections()) if (other.id === replaced) other.close(4409, 'Connection replaced');
    }
    const current = this.#read();
    if (!current?.members.some(candidate => candidate.id === member.id && candidate.connectionId === connection.id)) return;
    if (current.startAt === null) this.#sendLobby(current, now);
    else {
      this.#sendStart(connection, current, now);
      for (const [id, player] of this.#lastState) {
        if (id !== member.id) this.#send(connection, { type: 'state', player });
      }
      this.#send(connection, { type: 'standings', standings: this.#standings(current) });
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
    const distance = usesDistance(this.ctx.id.name);
    let update = message;
    if (distance) {
      // parseRaceMessage already checked the size, JSON and ordinary fields.
      // Validate the clock and distance only in opt-in rooms.
      const previous = this.#lastState.get(playerId) ?? member.lastSample;
      update = distancePacket(JSON.parse(raw), previous, now - state.startAt);
      if (!update) {
        this.#send(connection, { type: 'error', message: 'Invalid race clock or distance.' });
        return;
      }
    }
    const { type, ...position } = update;
    const player = { ...publicPlayer(member), ...position };
    this.#lastState.set(playerId, player);
    this.#sendOthers(connection, { type, player });
    if (distance) this.#recordDistance(state, player);
    if (finishing) {
      member.finishedAt = now;
      if (distance) member.distance = player.distance;
      this.#finishIfDone(state, now);
      await this.#save(state, now);
      const current = this.#read();
      if (current) this.#sendToRace(current, { type: 'standings', standings: this.#standings(current) });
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
    const last = this.#lastState.get(member.id);
    if (last && usesDistance(this.ctx.id.name)) {
      member.lastSample = { distance: last.distance, sampleTick: last.sampleTick };
    }
    this.#lastState.delete(member.id);
    this.#updateCountdown(state, now);
    this.#finishIfDone(state, now);
    await this.#save(state, now);
    const current = this.#read();
    if (!current) return;
    this.#sendToRace(current, { type: 'leave', id: member.id });
    if (current.startAt === null) this.#sendLobby(current, now);
  }

  async onAlarm() {
    const now = Date.now();
    if (this.ctx.id.name.startsWith('queue-')) {
      const { kv } = this.ctx.storage;
      this.#openRooms(now);
      for (const [key, session] of kv.list({ prefix: SESSION_PREFIX })) {
        if (session.expiresAt > now) continue;
        const playerId = key.slice(SESSION_PREFIX.length);
        await this.#withQueuePlayer(playerId, async () => {
          const current = kv.get(key);
          if (!current || current.expiresAt > now) return;
          const roomKey = membershipPrefix(playerId) + current.room;
          if (kv.get(roomKey) === undefined) await this.#rememberRoom(playerId, current.room);
          kv.delete(key);
        });
      }
      // Membership references expire after the longest possible lobby/match
      // lifetime. Erase any unexpected leftover room data before forgetting.
      for (const [key, expiresAt] of kv.list({ prefix: MEMBERSHIP_PREFIX })) {
        if (expiresAt > now) continue;
        const [playerId, room] = key.slice(MEMBERSHIP_PREFIX.length).split(':');
        try {
          await this.#withQueuePlayer(playerId, async () => {
            const current = kv.get(key);
            if (current === undefined || current > now) return;
            await this.env.RaceRelay.getByName(room).eraseRoomPlayer(playerId);
            kv.delete(key);
          });
        } catch { /* Retry on the next scheduled sweep. */ }
      }
      if ([...kv.list({ prefix: SESSION_PREFIX })].length || [...kv.list({ prefix: MEMBERSHIP_PREFIX })].length) {
        await this.ctx.storage.setAlarm(now + DIRECTORY_SWEEP_MS);
      }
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
        const current = this.#read();
        if (current) for (const connection of this.getConnections()) this.#sendStart(connection, current, now);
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

  #rules() {
    return usesDistance(this.ctx.id.name) ? { rules: DISTANCE_RULES } : {};
  }

  #recordDistance(state, player) {
    const tick = player.sampleTick;
    if (tick <= this.#lastBoardTick) return;
    const frame = this.#distanceSamples.get(tick) ?? new Map();
    frame.set(player.id, player.distance);
    this.#distanceSamples.set(tick, frame);
    for (const old of this.#distanceSamples.keys()) {
      if (old < tick - 120) this.#distanceSamples.delete(old);
    }
    // Compare the entire room at one checkpoint. A late state never
    // replaces the order announced for an earlier checkpoint.
    const entries = [];
    for (const member of connected(state)) {
      const last = this.#lastState.get(member.id) ?? member.lastSample;
      const distance = frame.get(member.id);
      if (distance !== undefined) entries.push({ id: member.id, distance });
      else if (tick - (last?.sampleTick ?? 0) > 120) {
        // A sleeping client may keep its socket open. Freeze its position
        // until it returns, without holding up all the other racers.
        entries.push({ id: member.id, distance: last?.distance ?? 0 });
      } else return;
    }
    this.#lastBoardTick = tick;
    this.#sendToRace(state, { type: 'distance-board', tick, standings: rankDistances(entries) });
  }

  #standings(state) {
    if (usesDistance(this.ctx.id.name)) {
      return rankDistances(state.members.filter(member => member.finishedAt !== null)
        .map(member => ({ ...publicPlayer(member), distance: member.distance, finishedAt: member.finishedAt })));
    }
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
      if (selfId) this.#send(connection, { type: 'lobby', ...this.#rules(), players, selfId, countdownAt: state.countdownAt, now });
    }
  }

  #sendStart(connection, state, now) {
    const selfId = connection.state?.playerId;
    if (selfId) this.#send(connection, { type: 'start', ...this.#rules(), seed: state.seed, startAt: state.startAt,
      players: state.members.map(publicPlayer), selfId, now });
  }
}
