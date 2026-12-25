/**
 * HTTP client for the Faultline API service (`cmd/api`, ADR-0011).
 *
 * Uses an injectable `fetchImpl` and storage so tests run offline in Node.
 */
import { type MatchDescriptor, PROTOCOL_VERSION } from "@faultline/protocol";
import type { DesyncReport, StorageLike } from "./relay-client.ts";

export const GUEST_TOKEN_STORAGE_KEY = "faultline.guestToken";

export interface VersionTriple {
  protocolVersion?: number;
  simVersion: number;
  contentVersion: number;
}

export interface GuestSession {
  accountId: string;
  token: string;
  displayName?: string;
  /** The name we asked for; "" or absent when the server made one up. */
  requestedName?: string;
  expiresAt?: number | string;
}

/** What a client needs to connect to the relay. Tickets live 60 s; every poll returns a fresh one. */
export interface Grant {
  relayUrl: string;
  descriptor: MatchDescriptor;
  ticket: string;
  expiresAt: number | string;
}

export interface LobbySlot {
  slot: number;
  team: number;
  occupied: boolean;
  displayName?: string;
  leader?: string;
  ready: boolean;
  host: boolean;
  /** Difficulty of a bot slot (ADR-0032). */
  bot?: string;
}

/** A lobby as the API shows it to the caller. A launched lobby carries a member's grant. */
export interface Lobby extends Partial<Grant> {
  matchId: string;
  joinCode: string;
  mapId: string;
  mode: string;
  disasters: string;
  fog?: boolean;
  maxPlayers: number;
  playerCount: number;
  status: "open" | "launched";
  slots: LobbySlot[];
  yourSlot: number | null;
}

export interface CreateMatchOptions extends VersionTriple {
  mode?: string;
  mapId?: string;
  maxPlayers?: number;
  disasters?: string;
  fog?: boolean;
  leader?: string;
}

export interface JoinMatchOptions extends VersionTriple {
  leader?: string;
}

export interface EnterQueueOptions extends VersionTriple {
  mode?: string;
  mapId?: string;
  leader?: string;
  displayName?: string;
}

export interface QueueTicket extends Partial<Grant> {
  status: "queued" | "matched";
  queueId?: string;
  matchId?: string;
  slot?: number;
  opponentName?: string;
  /** Names by slot, once matched. */
  slotNames?: string[];
  mapId?: string;
  mode?: string;
  maxPlayers?: number;
}

export interface SpectateGrant extends Grant {
  matchId: string;
}

/** The API refuses guest replay uploads beyond this. */
export const MAX_REPLAY_UPLOAD_BYTES = 2 * 1024 * 1024;

/** The grant inside a lobby or queue reply, or null when it has none yet. */
export function grantOf(reply: Partial<Grant>): Grant | null {
  const { relayUrl, descriptor, ticket, expiresAt } = reply;
  if (!relayUrl || !descriptor || !ticket) return null;
  return { relayUrl, descriptor, ticket, expiresAt: expiresAt ?? 0 };
}

export interface UploadReplayResult {
  id: string;
  url?: string;
  bytes?: number;
}

export interface SubmitDesyncResult {
  id?: string;
  received?: boolean;
}

export class ApiError extends Error {
  override readonly name = "ApiError";
  readonly status: number;
  readonly body: string;
  /** From the `Retry-After` header, in seconds. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, body: string, retryAfterSeconds: number | null = null) {
    super(`API request failed (${status})${body ? `: ${body}` : ""}`);
    this.status = status;
    this.body = body;
    this.retryAfterSeconds = retryAfterSeconds;
  }

  /** The `error` code of an `{"error":"<code>"}` reply. */
  get code(): string | null {
    try {
      const parsed = JSON.parse(this.body) as { error?: unknown };
      return typeof parsed?.error === "string" ? parsed.error : null;
    } catch {
      return null;
    }
  }
}

/** True when the API asks us to back off (ADR-0031: rate limit or capacity). */
export function isServerBusy(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.status === 429 || err.status === 503);
}

export type ApiAction = "create" | "join" | "queue" | "lobby";

const ERROR_TEXT: Readonly<Record<string, string>> = {
  version_mismatch: "Version mismatch — refresh to update.",
  match_full: "That lobby is full.",
  slot_taken: "That slot is taken.",
  not_ready: "Every slot must be filled and ready before launch.",
  not_host: "Only the host can launch.",
  not_a_member: "You are no longer in this lobby.",
  already_launched: "That match has already launched.",
  match_ended: "That match has already ended.",
  unknown_map: "That map cannot be played online.",
  map_too_small: "That map is too small for this mode.",
  replay_too_large: "This replay is too large to share.",
};

const FALLBACK_TEXT: Readonly<Record<ApiAction, string>> = {
  create: "Failed to create lobby",
  join: "Failed to join lobby",
  queue: "Queue failed",
  lobby: "Lobby request failed",
};

/** Player-facing text for a failed lobby or queue request. */
export function apiErrorMessage(err: unknown, action: ApiAction): string {
  if (isServerBusy(err)) {
    const wait = err.retryAfterSeconds;
    return `Server busy — try again in ${wait === null ? "a moment" : `${wait} s`}.`;
  }
  if (err instanceof ApiError) {
    if (err.status === 404 && (action === "join" || action === "lobby")) {
      return "Lobby code not found or expired (lobbies close after 10 minutes without activity) — ask for a new code.";
    }
    const text = ERROR_TEXT[err.code ?? ""];
    if (text) return text;
  }
  if (err instanceof Error) return err.message;
  return FALLBACK_TEXT[action];
}

async function apiError(res: Response): Promise<ApiError> {
  const header = res.headers.get("Retry-After");
  const seconds = header === null ? Number.NaN : Number(header);
  return new ApiError(res.status, await safeText(res), Number.isFinite(seconds) && seconds >= 0 ? seconds : null);
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  storage?: StorageLike | null;
  now?: () => number;
}

function defaultLocalStorage(): StorageLike | null {
  try {
    if (typeof globalThis === "undefined" || !("localStorage" in globalThis)) return null;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function normalizeBaseUrl(url: string | undefined): string {
  if (!url) return "";
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function isGuestSessionValid(session: GuestSession, nowMs: number): boolean {
  if (!session.token || !session.accountId) return false;
  if (session.expiresAt === undefined) return true;
  if (typeof session.expiresAt === "number") {
    const expiresMs = session.expiresAt < 1e12 ? session.expiresAt * 1000 : session.expiresAt;
    return expiresMs > nowMs;
  }
  const expiresMs = Date.parse(session.expiresAt);
  return !Number.isFinite(expiresMs) || expiresMs > nowMs;
}

export class ApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly storage: StorageLike | null;
  private readonly now: () => number;
  private cachedGuest: GuestSession | null = null;

  constructor(opts: ApiClientOptions = {}) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.fetchImpl =
      opts.fetchImpl ??
      ((input, init) => {
        return globalThis.fetch(input, init);
      });
    this.storage = opts.storage === undefined ? defaultLocalStorage() : opts.storage;
    this.now = opts.now ?? (() => Date.now());
    this.cachedGuest = this.readCachedGuest();
  }

  getToken(): string | null {
    return this.cachedGuest?.token ?? null;
  }

  clearGuest(): void {
    this.cachedGuest = null;
    try {
      this.storage?.removeItem(GUEST_TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  /**
   * The guest this client plays as, asking for a new one when there is none or `displayName` names another. A new guest
   * is a new account, so never ask under a new name while seated. Without `displayName` any guest will do; "" wants one
   * the server named.
   */
  async ensureGuest(displayName?: string): Promise<GuestSession> {
    const fits = (guest: GuestSession): boolean =>
      isGuestSessionValid(guest, this.now()) &&
      // The server may have cleaned the name further than we did: what we asked for counts too.
      (displayName === undefined ||
        (guest.requestedName ?? "") === displayName ||
        (displayName !== "" && guest.displayName === displayName));
    if (this.cachedGuest && fits(this.cachedGuest)) return this.cachedGuest;
    const stored = this.readCachedGuest();
    if (stored && fits(stored)) {
      this.cachedGuest = stored;
      return stored;
    }
    const body = displayName ? { displayName } : {};
    const session = await this.requestJson<GuestSession>("/v1/guests", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (displayName) session.requestedName = displayName;
    this.useGuest(session);
    return session;
  }

  /** The guest requests are signed with. */
  currentGuest(): GuestSession | null {
    return this.cachedGuest;
  }

  useGuest(session: GuestSession): void {
    this.cachedGuest = session;
    this.writeCachedGuest(session);
  }

  createMatch(opts: CreateMatchOptions): Promise<Lobby> {
    return this.post<Lobby>("/v1/matches", {
      mapId: opts.mapId,
      mode: opts.mode,
      maxPlayers: opts.maxPlayers,
      disasters: opts.disasters,
      fog: opts.fog,
      leader: opts.leader,
      versions: versionsBody(opts),
    });
  }

  joinMatch(code: string, opts: JoinMatchOptions): Promise<Lobby> {
    return this.post<Lobby>(lobbyPath(code, "join"), { leader: opts.leader, versions: versionsBody(opts) });
  }

  /** The lobby poll. With our guest token it carries `yourSlot` and, after launch, a fresh grant. */
  getMatch(code: string): Promise<Lobby> {
    return this.requestJson<Lobby>(lobbyPath(code), { method: "GET" });
  }

  /** Change leader and/or move to an empty slot. Either clears ready. */
  pickSlot(code: string, pick: { leader?: string; slot?: number }): Promise<Lobby> {
    return this.post<Lobby>(lobbyPath(code, "slot"), pick);
  }

  /** Host only, coop only: put a bot in a free slot, or remove it (`bot: ""`). */
  setBot(code: string, slot: number, bot: string): Promise<Lobby> {
    return this.post<Lobby>(lobbyPath(code, "bots"), { slot, bot });
  }

  setReady(code: string, ready: boolean): Promise<Lobby> {
    return this.post<Lobby>(lobbyPath(code, "ready"), { ready });
  }

  leaveLobby(code: string): Promise<Lobby> {
    return this.post<Lobby>(lobbyPath(code, "leave"), {});
  }

  launchMatch(code: string): Promise<Lobby> {
    return this.post<Lobby>(lobbyPath(code, "launch"), {});
  }

  async spectateMatch(matchId: string): Promise<SpectateGrant> {
    await this.ensureGuest();
    return this.post<SpectateGrant>(`/v1/matches/${encodeURIComponent(matchId)}/spectate`, {});
  }

  enterQueue(opts: EnterQueueOptions): Promise<QueueTicket> {
    return this.post<QueueTicket>("/v1/queue", {
      mode: opts.mode,
      mapId: opts.mapId,
      leader: opts.leader,
      displayName: opts.displayName,
      versions: versionsBody(opts),
    });
  }

  pollQueue(queueId: string): Promise<QueueTicket> {
    return this.requestJson<QueueTicket>(`/v1/queue/${encodeURIComponent(queueId)}`, {
      method: "GET",
    });
  }

  async leaveQueue(queueId: string): Promise<void> {
    const res = await this.send(`/v1/queue/${encodeURIComponent(queueId)}`, {
      method: "DELETE",
    });
    if (!res.ok && res.status !== 204) {
      throw await apiError(res);
    }
  }

  /** Guest replay upload (`POST /v1/replays`, at most 2 MiB). */
  async uploadReplay(
    body: Uint8Array | ArrayBuffer | string,
    contentType = "application/octet-stream",
  ): Promise<UploadReplayResult> {
    const bytes = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
    if (bytes > MAX_REPLAY_UPLOAD_BYTES) throw new ApiError(413, '{"error":"replay_too_large"}');
    await this.ensureGuest();
    return this.requestJson<UploadReplayResult>(
      "/v1/replays",
      {
        method: "POST",
        body: body as unknown as BodyInit,
      },
      contentType,
    );
  }

  async getReplay(id: string): Promise<Uint8Array> {
    const res = await this.send(`/v1/replays/${encodeURIComponent(id)}`, {
      method: "GET",
    });
    if (!res.ok) {
      throw await apiError(res);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  submitDesync(report: DesyncReport | Readonly<Record<string, unknown>>): Promise<SubmitDesyncResult> {
    return this.requestJson<SubmitDesyncResult>("/v1/desync", {
      method: "POST",
      body: JSON.stringify(report),
    });
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.requestJson<T>(path, { method: "POST", body: JSON.stringify(body) });
  }

  private async requestJson<T>(path: string, init: RequestInit, contentType = "application/json"): Promise<T> {
    let res = await this.send(path, init, contentType);
    if (res.status === 401 && path !== "/v1/guests") {
      // The stored guest token is no longer accepted (the api restarted with new keys): get a new one once.
      const name = this.cachedGuest?.requestedName;
      this.clearGuest();
      await this.ensureGuest(name);
      res = await this.send(path, init, contentType);
    }
    if (!res.ok) {
      throw await apiError(res);
    }
    return (await res.json()) as T;
  }

  private send(path: string, init: RequestInit, contentType?: string): Promise<Response> {
    const headers: Record<string, string> = {};
    if (init.headers) {
      const incoming = new Headers(init.headers);
      incoming.forEach((value, key) => {
        headers[key] = value;
      });
    }
    if (contentType && init.body !== undefined) {
      headers["Content-Type"] = contentType;
    }
    const token = this.getToken();
    if (token && !headers.authorization && !headers.Authorization) {
      headers.Authorization = `Bearer ${token}`;
    }
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
    });
  }

  private readCachedGuest(): GuestSession | null {
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(GUEST_TOKEN_STORAGE_KEY);
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.token !== "string" || typeof obj.accountId !== "string") return null;
      const session: GuestSession = {
        accountId: obj.accountId,
        token: obj.token,
      };
      if (typeof obj.displayName === "string") session.displayName = obj.displayName;
      if (typeof obj.requestedName === "string") session.requestedName = obj.requestedName;
      if (typeof obj.expiresAt === "string" || typeof obj.expiresAt === "number") session.expiresAt = obj.expiresAt;
      return isGuestSessionValid(session, this.now()) ? session : null;
    } catch {
      return null;
    }
  }

  private writeCachedGuest(session: GuestSession): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(GUEST_TOKEN_STORAGE_KEY, JSON.stringify(session));
    } catch {
      // Ignore storage quota or security errors.
    }
  }
}

function versionsBody(v: VersionTriple): { sim: number; protocol: number; content: number } {
  return { sim: v.simVersion, protocol: v.protocolVersion ?? PROTOCOL_VERSION, content: v.contentVersion >>> 0 };
}

function lobbyPath(code: string, action?: string): string {
  return `/v1/matches/${encodeURIComponent(code)}${action ? `/${action}` : ""}`;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
