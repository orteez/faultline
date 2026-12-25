---
"@faultline/client": patch
---

A first connection that drops before `welcome` is retried for up to 60 s, and the relay lets the same ticket claim its
slot again until the client there has spoken (ADR-0037). One dropped player no longer stops the match from starting.
The client sends nothing but `hello` until `welcome` has arrived, also on a resume.
