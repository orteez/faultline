/**
 * Separates peers that cannot work together. Bump on every wire change, except the cases in WIRE.md §5 (ADR-0013 §2).
 * Mirrored in server/internal/protocol.
 */
export const PROTOCOL_VERSION = 4;
/** Used only when a caller does not supply the real CONTENT_VERSION from @faultline/content. */
export const CONTENT_VERSION_PLACEHOLDER = 0;
