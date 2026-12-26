---
"@faultline/client": minor
---

Quality tiers (ADR-0040): a new Quality setting offers Auto, Low, Medium and High, which set the pixel ratio, the
ground shader and the shadows. Auto does what the game did before. Shadows stays as an override, and its "Auto" is now
called "Match quality". `?quality=low|med|high|auto` holds for one page load, `?bench=` without it means `med`, software
renderers start at the lowest rung, a move to a screen with another pixel ratio is followed, and the F3 panel and the
local log name the tier drawn.
