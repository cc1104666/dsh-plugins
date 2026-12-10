# Changelog

## 0.3.0

- Embed dsh-teleai 0.2.0 with login, account management, model catalog and signed relay support.
- Add the TeleAI tab and a one-time platform migration without changing existing pools, ordering or keys.
- Reuse existing TeleAI accounts and disable the standalone bundle during local installation.
- Request TeleAI daily-login rewards once per enabled account per Beijing calendar day while DSH runs; persist attempts before sending to avoid duplicate claims after restarts or timeouts.
- Test signed requests, account rotation, cross-platform exhaustion fallback and migration using local mocks only.

## 0.2.0

- Bundle WorkBuddy, Trae, NoTrack and LightVela adapters and account-management tabs in one installable DSH package.
- Provide a local OpenAI-compatible gateway with ordered per-model platform pools, separate API/admin keys, cooldowns and explicit exhaustion errors.
- Discover platform model catalogs automatically and offer model selection without overwriting existing pools.
- Preserve stream boundaries: fail over before content starts and report interruptions after output begins.
- Include local simulated gateway tests and embedded artifact integrity tests.
