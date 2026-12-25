---
"@faultline/client": patch
---

A dropped connection no longer rebuilds the match (ADR-0036). The client keeps its sim and receives only the turns it
missed, notices a dead link after 5 s, and retries sooner. While orders would not count it drops them and says why. A
dead sim worker is rebuilt once; after a second failure the match says it could not be restored.
