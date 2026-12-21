/**
 * HTTP client for the Faultline API service (`cmd/api`, ADR-0011).
 *
 * Uses an injectable `fetchImpl` and storage so tests run offline in Node.
 */
import { PROTOCOL_VERSION } from "@faultline/protocol";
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
  expiresAt?: number | string;
}

export interface CreateMatchOptions extends VersionTriple {
  mode?: string;
  mapId?: string;
  maxPlayers?: number;
}

export interface MatchInfo {
  matchId: string;
  joinCode?: string;
  relayUrl: string;
  ticket: string;
  expiresAt?: number | string;
  mode?: string;
  mapId?: string;
  playerCount?: number;
  maxPlayers?: number;
  versions?: { sim: number; protocol: number; content: number };
}

export interface EnterQueueOptions extends VersionTriple {
  mode?: string;
  mapId?: string;
  displayName?: string;
}

export interface QueueTicket {
  status: "queued" | "matched";
  queueId?: string;
  matchId?: string;
  relayUrl?: string;
  ticket?: string;
  opponentName?: string;
  mapId?: string;
  mode?: string;
  maxPlayers?: number;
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
}

/** True when the API asks us to back off (ADR-0031: rate limit or capacity). */
export function isServerBusy(err: unknown): err is ApiError {
  return err instanceof ApiError && (err.status === 429 || err.status === 503);
}

/** Player-facing text for a failed lobby or queue request. */
export function apiErrorMessage(err: unknown, action: "create" | "join" | "queue"): string {
  if (isServerBusy(err)) {
    const wait = err.retryAfterSeconds;
    return `Server busy — try again in ${wait === null ? "a moment" : `${wait} s`}.`;
  }
  if (action === "join" && err instanceof ApiError) {
    if (err.status === 404) {
      return "Lobby code not found or expired (lobbies close after 10 minutes without activity) — ask for a new code.";
    }
    if (err.body.includes("match_full")) return "That lobby is full.";
    if (err.body.includes("version_mismatch")) return "Version mismatch — refresh to update.";
  }
  if (err instanceof Error) return err.message;
  return action === "create" ? "Failed to create lobby" : action === "join" ? "Failed to join lobby" : "Queue failed";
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

  async ensureGuest(displayName?: string): Promise<GuestSession> {
    if (
      this.cachedGuest &&
      isGuestSessionValid(this.cachedGuest, this.now()) &&
      (displayName === undefined || this.cachedGuest.displayName === displayName)
    ) {
      return this.cachedGuest;
    }
    const stored = this.readCachedGuest();
    if (
      stored &&
      isGuestSessionValid(stored, this.now()) &&
      (displayName === undefined || stored.displayName === displayName)
    ) {
      this.cachedGuest = stored;
      return stored;
    }
    const body = displayName === undefined ? {} : { displayName };
    const session = await this.requestJson<GuestSession>("/v1/guests", {
      method: "POST",
      body: JSON.stringify(body),
    });
    this.cachedGuest = session;
    this.writeCachedGuest(session);
    return session;
  }

  createMatch(opts: CreateMatchOptions): Promise<MatchInfo> {
    return this.requestJson<MatchInfo>("/v1/matches", {
      method: "POST",
      body: JSON.stringify({
        mapId: opts.mapId,
        mode: opts.mode,
        maxPlayers: opts.maxPlayers,
        versions: {
          sim: opts.simVersion,
          protocol: opts.protocolVersion ?? PROTOCOL_VERSION,
          content: opts.contentVersion >>> 0,
        },
      }),
    });
  }

  joinMatch(code: string, versions: VersionTriple): Promise<MatchInfo> {
    return this.requestJson<MatchInfo>(`/v1/matches/${encodeURIComponent(code)}/join`, {
      method: "POST",
      body: JSON.stringify({
        versions: {
          sim: versions.simVersion,
          protocol: versions.protocolVersion ?? PROTOCOL_VERSION,
          content: versions.contentVersion >>> 0,
        },
      }),
    });
  }

  getMatch(code: string): Promise<Omit<MatchInfo, "ticket">> {
    return this.requestJson<Omit<MatchInfo, "ticket">>(`/v1/matches/${encodeURIComponent(code)}`, {
      method: "GET",
    });
  }

  enterQueue(opts: EnterQueueOptions): Promise<QueueTicket> {
    return this.requestJson<QueueTicket>("/v1/queue", {
      method: "POST",
      body: JSON.stringify({
        mode: opts.mode,
        mapId: opts.mapId,
        displayName: opts.displayName,
        versions: {
          sim: opts.simVersion,
          protocol: opts.protocolVersion ?? PROTOCOL_VERSION,
          content: opts.contentVersion >>> 0,
        },
      }),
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

  uploadReplay(
    body: Uint8Array | ArrayBuffer | string,
    contentType = "application/octet-stream",
  ): Promise<UploadReplayResult> {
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

  private async requestJson<T>(path: string, init: RequestInit, contentType = "application/json"): Promise<T> {
    const res = await this.send(path, init, contentType);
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

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}
