---
"@faultline/devkit": patch
---

`fl versions check` now watches `control.ts`, and accepts a new relay → client message without a `PROTOCOL_VERSION` bump
when its commits carry the `Wire-Format: ignorable-message` trailer and every old vector is kept. The
`Wire-Format: unchanged` trailer now also covers `control.go` and `control.ts`.
