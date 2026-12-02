# Changelog

All notable changes to this project are documented here. Entries are written by
[semantic-release](https://github.com/semantic-release/semantic-release) from the
conventional commits on `main`; versions stay below 1.0.0 until the public API is stable.

## [0.1.0](https://github.com/issamYahiaoui/callsift/compare/v0.0.0...v0.1.0) (2026-12-02)

### Features

* **api:** deterministic fake engines, ENGINE_MODE switch and Gemini base URL ([6d69e6f](https://github.com/issamYahiaoui/callsift/commit/6d69e6fe18cc1d25806fb296d2dfd3ec0dd6ab57))
* **demo:** accept an installed Chromium through DEMO_CHROMIUM ([3d0865b](https://github.com/issamYahiaoui/callsift/commit/3d0865bb791db660f25bfa3a76a16a4f5cca1763))
* **scripts:** add repository-wide leak scan ([40e5e23](https://github.com/issamYahiaoui/callsift/commit/40e5e23c4d75caad1857cc8a7c7382bf7842831d))

### Bug Fixes

* **docker:** install CA certificates so workerd starts in the dev image ([226f31b](https://github.com/issamYahiaoui/callsift/commit/226f31b1af8388089fd02d82d96b45805d179ddd))
* **docker:** keep the sidecar Dockerfile in the compose build context ([ce5d87d](https://github.com/issamYahiaoui/callsift/commit/ce5d87d717a56d995c461c8e597a6035ac4d39bd))
* **lint:** keep let for partially reassigned destructure ([1708665](https://github.com/issamYahiaoui/callsift/commit/1708665fadf0557700afbe9282946909bc248ae0))
* **scripts:** stop the leak scan flagging lockfiles, placeholders and generated ids ([35478a3](https://github.com/issamYahiaoui/callsift/commit/35478a3703187a448b883521f1843f09f1d8f456))
* **stats:** measure the Worker bundle without a dashboard build ([983b474](https://github.com/issamYahiaoui/callsift/commit/983b47450c1a1ec39a4738394fddfc5b78a8d2ab))
* **web:** stop usePolling re-fetching every render without isDone ([8d44467](https://github.com/issamYahiaoui/callsift/commit/8d444672a78453c46f1a8db43fcdf685dd6d91a7))
