---
"@faultline/client": minor
---

Frame numbers that include the GPU (ADR-0040): the F3 panel and its graph, the local log's `perf` event and the perf
export now report the time between frames, with CPU time beside it. In the export (now `schemaVersion` 2) and the log,
`frame…` is that interval and `cpu…` is what `frame…` used to be. The log's `perf` event also has the shadow level.
