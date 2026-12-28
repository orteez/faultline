/** What a match that must be the same for everyone, or from run to run, uses when the URL names no seed. */
export const DEFAULT_SEED = 20261216;

/**
 * The seed of the match this page boots. `?seed=` wins. A local single-player match gets a new one every load; an
 * online proposal, a replay and the bench scene keep the default. (A replay or an online match then plays the seed of
 * its own descriptor.)
 */
export function resolveSeed(params: URLSearchParams, random: () => number = Math.random): number {
  const seed = Number.parseInt(params.get("seed") ?? "", 10);
  if (Number.isFinite(seed)) return seed >>> 0;
  const fixed =
    Boolean(params.get("match")) ||
    Boolean(params.get("replayId")) ||
    params.get("replay") === "1" ||
    params.get("bench") === "units300";
  return fixed ? DEFAULT_SEED : Math.floor(random() * 1_000_000);
}
