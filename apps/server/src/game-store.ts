import { createHash, randomInt, randomUUID } from 'node:crypto';
import * as classic from '@bang/game-core';
import type {
  CoreGameView,
  CreateMatchInput,
  GameIntent,
  GameStatus,
  RandomSource,
  TransitionResult,
} from '@bang/game-core';
import type { GameCommandResult, GameErrorCode } from '@bang/contracts';
import type { Pool, PoolClient } from 'pg';
import type { SeatSession } from './lobby-store.js';
import {
  parseGameAbort,
  parseGameCommand,
  parseGameStart,
  SERVER_COMMAND_PREFIX,
} from './game-validation.js';

export interface EngineSnapshot {
  matchId: string;
  revision: number;
  status: GameStatus;
}

/** Injectable pure rules boundary; production uses the classic engine, never a fallback. */
export interface GameEngine<State extends EngineSnapshot> {
  createMatch(input: CreateMatchInput, random: RandomSource): State;
  applyIntent(
    state: State,
    actorSeatId: string,
    intent: GameIntent,
    random: RandomSource,
  ): TransitionResult<State>;
  projectMatch(state: State, viewerSeatId: string): CoreGameView;
  decodeMatch(raw: unknown): State;
  recoverSheriffVictory?(state: State): State | null;
  abortMatch(state: State, hostActorSeatId: string): TransitionResult<State>;
  /** Decision kinds the engine can settle for an absent owner, read from `state.pending.kind`. */
  readonly OVERDUE_DECISION_KINDS: readonly string[];
  overdueIntent(state: State): { actorSeatId: string; intent: GameIntent } | null;
}

export type StoredGameResult =
  { ok: true; roomCode: string; game: CoreGameView } | { ok: false; error: GameErrorCode };
export interface GameStore {
  start(session: SeatSession, request: unknown): Promise<GameCommandResult>;
  command(session: SeatSession, request: unknown): Promise<GameCommandResult>;
  abort(session: SeatSession, request: unknown): Promise<GameCommandResult>;
  sync(session: SeatSession, matchId?: string): Promise<StoredGameResult>;
  /**
   * Applies the engine default to decisions left unanswered for `graceMs` since the last
   * accepted change. Returns the room IDs whose match advanced.
   */
  resolveOverdue(graceMs: number): Promise<string[]>;
}

interface RoomRow {
  id: string;
  code: string;
  status: string;
  revision: number;
  host_seat_id: string | null;
}
interface MatchRow {
  id: string;
  revision: number;
  status: GameStatus;
  state: unknown;
}
type SuccessReceipt = Extract<GameCommandResult, { ok: true }>;
type Operation = 'start' | 'command' | 'abort';
const failure = (error: GameErrorCode): GameCommandResult => ({ ok: false, error });

function fingerprint(operation: Operation, request: unknown): string {
  // Parsers construct canonical key order and preserve semantically significant arrays.
  return createHash('sha256').update(JSON.stringify({ operation, request })).digest('hex');
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** All paths lock room first, then check current membership, then lock the match. */
async function authenticateLocked(
  client: PoolClient,
  session: SeatSession,
): Promise<RoomRow | undefined> {
  const room = (
    await client.query<RoomRow>(
      'SELECT id, code, status, revision, host_seat_id FROM rooms WHERE id = $1 FOR UPDATE',
      [session.roomId],
    )
  ).rows[0];
  if (room === undefined || room.code !== session.roomCode) return undefined;
  const member = await client.query('SELECT 1 FROM seats WHERE room_id = $1 AND id = $2', [
    room.id,
    session.seatId,
  ]);
  return member.rowCount === 1 ? room : undefined;
}

async function lockMatch(client: PoolClient, roomId: string): Promise<MatchRow | undefined> {
  return (
    await client.query<MatchRow>(
      'SELECT id, revision, status, state FROM matches WHERE room_id = $1 FOR UPDATE',
      [roomId],
    )
  ).rows[0];
}

async function participant(client: PoolClient, roomId: string, seatId: string) {
  return (
    (
      await client.query('SELECT 1 FROM match_participants WHERE room_id = $1 AND seat_id = $2', [
        roomId,
        seatId,
      ])
    ).rowCount === 1
  );
}

async function retry(
  client: PoolClient,
  session: SeatSession,
  commandId: string,
  hash: string,
): Promise<GameCommandResult | undefined> {
  const row = (
    await client.query<{ fingerprint: string; receipt: SuccessReceipt }>(
      'SELECT fingerprint, receipt FROM game_command_receipts WHERE room_id = $1 AND actor_seat_id = $2 AND command_id = $3',
      [session.roomId, session.seatId, commandId],
    )
  ).rows[0];
  if (row === undefined) return undefined;
  if (row.fingerprint !== hash) return failure('command_conflict');
  const receipt = row.receipt;
  if (
    receipt?.ok !== true ||
    receipt.commandId !== commandId ||
    typeof receipt.matchId !== 'string' ||
    !Number.isSafeInteger(receipt.revision) ||
    receipt.revision < 1 ||
    !['active', 'finished', 'aborted'].includes(receipt.status) ||
    Object.keys(receipt).sort().join(',') !== 'commandId,matchId,ok,revision,status'
  )
    throw new Error('Invalid durable game receipt.');
  return receipt;
}

export function createPostgresGameStore<State extends EngineSnapshot>(
  pool: Pool,
  engine: GameEngine<State>,
  options: { random?: RandomSource; beforeCommit?: (client: PoolClient) => Promise<void> } = {},
): GameStore {
  const random = options.random ?? { int: (maxExclusive: number) => randomInt(maxExclusive) };

  function decode(row: MatchRow, room: RoomRow): State {
    const state = engine.decodeMatch(row.state);
    if (
      state.matchId !== row.id ||
      state.revision !== row.revision ||
      state.status !== row.status ||
      room.status !== row.status
    )
      throw new Error('Inconsistent durable match envelope.');
    return state;
  }

  async function save(
    client: PoolClient,
    roomId: string,
    actorSeatId: string,
    state: State,
    commandId: string,
    hash: string,
  ): Promise<SuccessReceipt> {
    const receipt: SuccessReceipt = {
      ok: true,
      commandId,
      revision: state.revision,
      matchId: state.matchId,
      status: state.status,
    };
    await client.query(
      'UPDATE matches SET revision = $2, status = $3, state = $4::jsonb, updated_at = now() WHERE id = $1',
      [state.matchId, state.revision, state.status, JSON.stringify(state)],
    );
    await client.query(
      'UPDATE rooms SET status = $2, revision = revision + 1, updated_at = now() WHERE id = $1',
      [roomId, state.status],
    );
    await client.query(
      'INSERT INTO game_command_receipts (room_id, actor_seat_id, command_id, match_id, fingerprint, receipt) VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
      [roomId, actorSeatId, commandId, state.matchId, hash, JSON.stringify(receipt)],
    );
    await options.beforeCommit?.(client);
    return receipt;
  }

  async function restore(client: PoolClient, match: MatchRow, room: RoomRow): Promise<State> {
    const state = decode(match, room);
    const recovered = engine.recoverSheriffVictory?.(state);
    if (!recovered) return state;
    await save(
      client,
      room.id,
      room.host_seat_id!,
      recovered,
      `${SERVER_COMMAND_PREFIX}victory-${state.revision}`,
      fingerprint('command', { sheriffVictory: state.revision }),
    );
    return recovered;
  }

  async function mutate(
    operation: 'command' | 'abort',
    session: SeatSession,
    raw: unknown,
  ): Promise<GameCommandResult> {
    const commandRequest = operation === 'command' ? parseGameCommand(raw) : undefined;
    const request = operation === 'command' ? commandRequest : parseGameAbort(raw);
    if (request === undefined) return failure('invalid_request');
    const hash = fingerprint(operation, request);
    return transaction(pool, async (client) => {
      const room = await authenticateLocked(client, session);
      if (room === undefined) return failure('not_attached');
      if (!(await participant(client, room.id, session.seatId))) return failure('forbidden');
      const previous = await retry(client, session, request.commandId, hash);
      if (previous !== undefined) return previous;
      const match = await lockMatch(client, room.id);
      if (match === undefined || match.id !== request.matchId) return failure('match_not_found');
      if (operation === 'abort' && room.host_seat_id !== session.seatId)
        return failure('forbidden');
      const state = await restore(client, match, room);
      if (match.revision !== request.expectedRevision)
        return { ok: false, error: 'stale_revision', revision: state.revision, matchId: match.id };
      if (state.status !== 'active') return failure('match_ended');
      const result =
        commandRequest !== undefined
          ? engine.applyIntent(state, session.seatId, commandRequest.intent, random)
          : engine.abortMatch(state, session.seatId);
      if (!result.ok) return failure(result.error);
      const next = engine.decodeMatch(result.state);
      if (next.matchId !== match.id || next.revision !== state.revision + 1)
        throw new Error('Invalid engine transition envelope.');
      return save(client, session.roomId, session.seatId, next, request.commandId, hash);
    });
  }

  return {
    async start(session, raw) {
      const request = parseGameStart(raw);
      if (request === undefined) return failure('invalid_request');
      const hash = fingerprint('start', request);
      return transaction(pool, async (client) => {
        const room = await authenticateLocked(client, session);
        if (room === undefined) return failure('not_attached');
        const previous = await retry(client, session, request.commandId, hash);
        if (previous !== undefined) return previous;
        if (room.host_seat_id !== session.seatId) return failure('forbidden');
        if (room.status !== 'lobby') return failure('room_closed');
        if (room.revision !== request.expectedRevision) return failure('stale_revision');
        const seats = (
          await client.query<{
            id: string;
            display_name: string;
            seat_index: number;
            ready: boolean;
          }>(
            'SELECT id, display_name, seat_index, ready FROM seats WHERE room_id = $1 ORDER BY seat_index',
            [room.id],
          )
        ).rows;
        if (!classic.canStartClassicMatch(seats.map((seat) => seat.ready)))
          return failure('not_ready');
        const matchId = randomUUID();
        const state = engine.decodeMatch(
          engine.createMatch(
            {
              matchId,
              participants: seats.map((seat) => ({
                seatId: seat.id,
                name: seat.display_name,
                seatIndex: seat.seat_index,
              })),
              hostSeatId: session.seatId,
              rulesetVersion: classic.CLASSIC_RULESET_ID,
            },
            random,
          ),
        );
        if (state.matchId !== matchId || state.revision !== 1 || state.status !== 'active')
          throw new Error('Invalid initial match envelope.');
        await client.query(
          'INSERT INTO matches (id, room_id, revision, status, state) VALUES ($1, $2, $3, $4, $5::jsonb)',
          [matchId, room.id, state.revision, state.status, JSON.stringify(state)],
        );
        for (const seat of seats)
          await client.query(
            'INSERT INTO match_participants (match_id, room_id, seat_id) VALUES ($1, $2, $3)',
            [matchId, room.id, seat.id],
          );
        return save(client, session.roomId, session.seatId, state, request.commandId, hash);
      });
    },
    command: (session, request) => mutate('command', session, request),
    async resolveOverdue(graceMs) {
      const kinds = engine.OVERDUE_DECISION_KINDS;
      if (kinds.length === 0) return [];
      const seconds = graceMs / 1000;
      const candidates = (
        await pool.query<{ room_id: string }>(
          "SELECT room_id FROM matches WHERE status = 'active' AND updated_at <= now() - make_interval(secs => $1) AND state->'pending'->>'kind' = ANY($2::text[]) ORDER BY updated_at LIMIT 20",
          [seconds, kinds],
        )
      ).rows;
      const advanced: string[] = [];
      for (const { room_id: roomId } of candidates) {
        const done = await transaction(pool, async (client) => {
          const room = (
            await client.query<RoomRow>(
              'SELECT id, code, status, revision, host_seat_id FROM rooms WHERE id = $1 FOR UPDATE',
              [roomId],
            )
          ).rows[0];
          if (room === undefined) return false;
          const match = (
            await client.query<MatchRow & { overdue: boolean }>(
              'SELECT id, revision, status, state, updated_at <= now() - make_interval(secs => $2) AS overdue FROM matches WHERE room_id = $1 FOR UPDATE',
              [roomId, seconds],
            )
          ).rows[0];
          // A command may have landed between the scan and the lock.
          if (match === undefined || match.status !== 'active' || !match.overdue) return false;
          const state = await restore(client, match, room);
          if (state.status === 'finished') return true;
          const overdue = engine.overdueIntent(state);
          if (overdue === null) return false;
          const result = engine.applyIntent(state, overdue.actorSeatId, overdue.intent, random);
          if (!result.ok) throw new Error('The engine rejected its own overdue default.');
          const next = engine.decodeMatch(result.state);
          if (next.matchId !== match.id || next.revision !== state.revision + 1)
            throw new Error('Invalid engine transition envelope.');
          // One receipt per settled revision; client command IDs never use this prefix.
          const commandId = `${SERVER_COMMAND_PREFIX}${state.revision}`;
          const hash = fingerprint('command', { overdue: state.revision });
          await save(client, room.id, overdue.actorSeatId, next, commandId, hash);
          return true;
        });
        if (done) advanced.push(roomId);
      }
      return advanced;
    },
    abort: (session, request) => mutate('abort', session, request),
    async sync(session, matchId) {
      return transaction(pool, async (client) => {
        const room = await authenticateLocked(client, session);
        if (room === undefined) return { ok: false, error: 'not_attached' };
        if (!(await participant(client, room.id, session.seatId)))
          return { ok: false, error: 'match_not_found' };
        const match = await lockMatch(client, room.id);
        if (match === undefined || (matchId !== undefined && matchId !== match.id))
          return { ok: false, error: 'match_not_found' };
        const state = await restore(client, match, room);
        const game = engine.projectMatch(state, session.seatId);
        if (
          game.matchId !== state.matchId ||
          game.revision !== state.revision ||
          game.status !== state.status ||
          game.ownSeatId !== session.seatId
        )
          throw new Error('Invalid engine projection envelope.');
        return { ok: true, roomCode: room.code, game };
      });
    },
  };
}
