---
"@faultline/protocol": minor
"@faultline/client": patch
---

`PROTOCOL_VERSION` 3 contract (ADR-0026, 0028, 0029, 0030): `MatchDescriptor` v1 with canonical encoding and hash,
`welcome` carries `descriptor` and `resumeToken` instead of `seed`/`playerCount`, `hello.resumeToken`, new reject
reasons, `resumeState` (always sent) replaces `resumeSnapshot`, and `snapshotRejected`, `matchResult` and `matchEnd`.
