---
"@faultline/devkit": patch
---

`fl versions check` accepts a fix inside the Go codec without a `PROTOCOL_VERSION` bump when it is the only wire file
changed, its commits carry the `Wire-Format: unchanged` trailer, and the wire vectors and their tests are untouched.
