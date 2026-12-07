# Changelog

## 0.2.0

- Bundle WorkBuddy, Trae, NoTrack and LightVela adapters and account-management tabs in one installable DSH package.
- Provide a local OpenAI-compatible gateway with ordered per-model platform pools, separate API/admin keys, cooldowns and explicit exhaustion errors.
- Discover platform model catalogs automatically and offer model selection without overwriting existing pools.
- Preserve stream boundaries: fail over before content starts and report interruptions after output begins.
- Include local simulated gateway tests and embedded artifact integrity tests.
