/**
 * Where the online services are when a link does not say (`?api=`, `?relay=`). A deployed build sets them with
 * `VITE_API_URL` and `VITE_RELAY_URL`; without them the client expects local development servers.
 */
export const DEFAULT_API_URL: string = import.meta.env.VITE_API_URL?.trim() || "http://localhost:8081";
export const DEFAULT_RELAY_URL: string = import.meta.env.VITE_RELAY_URL?.trim() || "ws://localhost:8080/ws";
