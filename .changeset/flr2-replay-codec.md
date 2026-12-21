---
"@faultline/protocol": minor
"@faultline/devkit": minor
---

FLR2 replay container (ADR-0027): `encodeReplay`/`decodeReplay` in `@faultline/protocol` with a Go mirror, and
`simConfigFromDescriptor` (ADR-0026). `fl replay` reads and writes FLR2 and gains `verify` and `dump`. The provisional
FLR1 codec (`encodeFlr`/`decodeFlr`) is removed.
