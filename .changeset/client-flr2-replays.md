---
"@faultline/client": minor
"@faultline/sim": minor
---

The browser client records, stores, shares and plays FLR2 replays (ADR-0027), including server replays. Playback is
refused for another version triple or map hash, checks tick 0 and every checkpoint (in the sim worker host, also while
seeking) and stops with a message on a mismatch. `faultline-golden@1` JSON replays from v0.2–v0.4 are labelled as
unsupported. The worker's replay export now says whether its turn history is complete.
