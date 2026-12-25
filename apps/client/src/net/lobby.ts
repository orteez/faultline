/**
 * Private lobby (ADR-0028): create or join, pick a leader and slot, ready up, host launch. The lobby is polled until a
 * member's poll carries the grant. A launched lobby lasts 60 s, so the timer must keep running in hidden tabs.
 */
import {
  type ApiClient,
  ApiError,
  apiErrorMessage,
  type CreateMatchOptions,
  type Grant,
  type GuestSession,
  grantOf,
  isServerBusy,
  type JoinMatchOptions,
  type Lobby,
} from "./api-client.ts";
import { QUEUE_POLL_MS, type QueueTimer, workerTimer } from "./queue.ts";
import type { StorageLike } from "./relay-client.ts";

export const LOBBY_SEAT_STORAGE_KEY = "faultline.lobbySeat";
const DEFAULT_BUSY_WAIT_S = 5;
const MAX_CONSECUTIVE_FAILURES = 20;

export interface LobbyControllerOptions {
  api: Pick<
    ApiClient,
    | "ensureGuest"
    | "currentGuest"
    | "useGuest"
    | "createMatch"
    | "joinMatch"
    | "getMatch"
    | "pickSlot"
    | "setBot"
    | "setReady"
    | "leaveLobby"
    | "launchMatch"
  >;
  timer?: QueueTimer;
  /** Per tab (sessionStorage): the guest holding our seat, for a reload. */
  seatStore?: StorageLike | null;
  onLobby: (lobby: Lobby) => void;
  /** Launched: connect to the relay. Called once, after which polling stops. */
  onGrant: (lobby: Lobby, grant: Grant) => void;
  /** A request failed; the lobby is still there unless `closed`. */
  onError: (message: string, closed: boolean) => void;
}

export class LobbyController {
  private readonly opts: LobbyControllerOptions;
  private readonly timer: QueueTimer;
  private cancelTimer: (() => void) | null = null;
  private code: string | null = null;
  private failures = 0;
  /** Changes whenever we enter or leave a lobby: replies for an earlier one are dropped. */
  private generation = 0;
  /** Changes with every action, so that a poll sent before it cannot overwrite its reply. */
  private revision = 0;

  constructor(opts: LobbyControllerOptions) {
    this.opts = opts;
    this.timer = opts.timer ?? workerTimer();
  }

  get joinCode(): string | null {
    return this.code;
  }

  create(request: CreateMatchOptions, displayName = ""): Promise<void> {
    return this.enter("create", displayName, () => this.opts.api.createMatch(request));
  }

  /** Joining a lobby we are already in returns it, so a reload comes back to the same seat. */
  join(code: string, request: JoinMatchOptions, displayName = ""): Promise<void> {
    const seated = this.seatedGuest(code);
    return this.enter("join", seated ? seated : displayName, () => this.opts.api.joinMatch(code, request));
  }

  /**
   * Whether an invite link may be taken up without asking: we have a name to play under, or this tab already holds a
   * seat there (a reload). Otherwise the player gets to type a name first, as they cannot change it once seated.
   */
  joinsAtOnce(code: string, savedName: string): boolean {
    return savedName !== "" || this.seatedGuest(code.toUpperCase()) !== null;
  }

  pick(pick: { leader?: string; slot?: number }): Promise<void> {
    return this.act((code) => this.opts.api.pickSlot(code, pick));
  }

  setBot(slot: number, bot: string): Promise<void> {
    return this.act((code) => this.opts.api.setBot(code, slot, bot));
  }

  ready(ready: boolean): Promise<void> {
    return this.act((code) => this.opts.api.setReady(code, ready));
  }

  launch(): Promise<void> {
    return this.act((code) => this.opts.api.launchMatch(code));
  }

  /** Stop polling and give up the slot. */
  leave(): void {
    const code = this.code;
    this.stop();
    if (code) this.forgetSeat();
    if (code) void this.opts.api.leaveLobby(code).catch(() => {});
  }

  /** Stop polling but keep the slot. */
  stop(): void {
    this.generation++;
    this.code = null;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** The guest this tab sat down with, in this lobby. Another tab may have changed the name, and the stored guest. */
  private seatedGuest(code: string): GuestSession | null {
    try {
      const seat = JSON.parse(this.opts.seatStore?.getItem(LOBBY_SEAT_STORAGE_KEY) ?? "null");
      const guest: GuestSession | undefined = seat?.code === code ? seat.guest : undefined;
      return typeof guest?.token === "string" && typeof guest.accountId === "string" ? guest : null;
    } catch {
      return null;
    }
  }

  private keepSeat(code: string): void {
    try {
      const guest = this.opts.api.currentGuest();
      this.opts.seatStore?.setItem(LOBBY_SEAT_STORAGE_KEY, JSON.stringify({ code, guest }));
    } catch {
      // Ignore storage quota or security restrictions.
    }
  }

  private forgetSeat(): void {
    try {
      this.opts.seatStore?.removeItem(LOBBY_SEAT_STORAGE_KEY);
    } catch {
      // Ignore storage errors.
    }
  }

  /** `who` is the name to play under, or the guest already seated. */
  private async enter(
    action: "create" | "join",
    who: string | GuestSession,
    request: () => Promise<Lobby>,
  ): Promise<void> {
    this.leave();
    const generation = this.generation;
    try {
      if (typeof who === "string") await this.opts.api.ensureGuest(who);
      else this.opts.api.useGuest(who);
      const lobby = await request();
      if (generation !== this.generation) {
        void this.opts.api.leaveLobby(lobby.joinCode).catch(() => {});
        return;
      }
      this.code = lobby.joinCode;
      this.keepSeat(lobby.joinCode);
      this.accept(lobby, generation);
    } catch (err) {
      if (generation === this.generation) this.opts.onError(apiErrorMessage(err, action), true);
    }
  }

  private async act(request: (code: string) => Promise<Lobby>): Promise<void> {
    const code = this.code;
    if (!code) return;
    const generation = this.generation;
    this.revision++;
    try {
      const lobby = await request(code);
      if (generation !== this.generation) return;
      this.revision++;
      this.accept(lobby, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      // The next poll tells whether the lobby is gone.
      this.opts.onError(apiErrorMessage(err, "lobby"), false);
    }
  }

  private accept(lobby: Lobby, generation: number): void {
    this.failures = 0;
    this.opts.onLobby(lobby);
    const grant = grantOf(lobby);
    if (lobby.status === "launched" && grant) {
      this.stop();
      this.opts.onGrant(lobby, grant);
      return;
    }
    this.later(QUEUE_POLL_MS, generation);
  }

  private async poll(generation: number): Promise<void> {
    const code = this.code;
    if (!code || generation !== this.generation) return;
    const revision = this.revision;
    try {
      const lobby = await this.opts.api.getMatch(code);
      if (generation !== this.generation) return;
      if (revision !== this.revision) {
        this.later(QUEUE_POLL_MS, generation);
        return;
      }
      this.accept(lobby, generation);
    } catch (err) {
      if (generation !== this.generation) return;
      const gone = err instanceof ApiError && err.status === 404;
      if (gone || ++this.failures >= MAX_CONSECUTIVE_FAILURES) {
        this.stop();
        this.opts.onError(apiErrorMessage(err, "lobby"), true);
        return;
      }
      if (isServerBusy(err)) {
        this.opts.onError(apiErrorMessage(err, "lobby"), false);
        this.later((err.retryAfterSeconds ?? DEFAULT_BUSY_WAIT_S) * 1000, generation);
        return;
      }
      this.later(QUEUE_POLL_MS, generation);
    }
  }

  private later(ms: number, generation: number): void {
    this.cancelTimer?.();
    this.cancelTimer = this.timer(() => void this.poll(generation), ms);
  }
}
