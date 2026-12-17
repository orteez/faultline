---

## "@faultline/sim": minor

Hierarchical pathfinding (FL-016, FL-017, FL-018; ADR-0009), `SIM_VERSION` 3. Ground units now steer by cached
per-(destination, chunk) flow fields over a chunk portal graph (HPA*) per movement class, instead of straight lines.
Fields live in a 1,024-slot set-associative LRU cache. Terrain edits patch only the edited chunks' portals.
Stale fields stay in use until their time-sliced rebuild runs, under a fixed per-tick budget (3,072 cells, 4 re-routes).
Pathing state is part of the state hash. New exports: `Pathing`, `PortalGraph`, `FlowCache`, `MoveClass`.
