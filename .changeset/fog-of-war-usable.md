---
"@faultline/protocol": minor
"@faultline/sim": minor
"@faultline/devkit": patch
"@faultline/client": minor
---

Fog of war is playable (ADR-0033). `MatchDescriptor.rules.fog` is new and required (protocol 3 is unreleased); the api
takes a `fog` lobby option. The sim worker posts the local team's visibility, and the client hides what the team cannot
see. No sim behaviour change.
