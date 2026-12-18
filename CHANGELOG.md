# Changelog

All notable changes to this project are documented here. Entries are written by
[semantic-release](https://github.com/semantic-release/semantic-release) from the
conventional commits on `main`; versions stay below 1.0.0 until the public API is stable.

## [0.12.0](https://github.com/issamYahiaoui/callsift/compare/v0.11.0...v0.12.0) (2026-12-18)

### Features

* **api:** trace each batch Workflow step ([a32a90a](https://github.com/issamYahiaoui/callsift/commit/a32a90a07bcd022560a76988dc32d680ae4aed61))
* **api:** write a GenAI span per verdict collected from a batch job ([271aa2d](https://github.com/issamYahiaoui/callsift/commit/271aa2d06a54c6b8a5fc541923e4a0895459d084))

## [0.11.0](https://github.com/issamYahiaoui/callsift/compare/v0.10.0...v0.11.0) (2026-12-17)

### Features

* **api:** return each file's fusion notes with the batch detail ([559a75a](https://github.com/issamYahiaoui/callsift/commit/559a75adf65f10aefe5b02e7307ed9627d477e6e))
* **web:** confidence-ranked review queue in the batch view ([e93435f](https://github.com/issamYahiaoui/callsift/commit/e93435f9d713dc103cdfd5133650a05c10546257))

### Bug Fixes

* **web:** wrap long batch ids so the batch view never scrolls sideways on a phone ([5241b95](https://github.com/issamYahiaoui/callsift/commit/5241b95e745098e3c62545d2edd72b27983d0a9e))

## [0.10.0](https://github.com/issamYahiaoui/callsift/compare/v0.9.0...v0.10.0) (2026-12-16)

### Features

* **eval:** add seven generated spoken prompt-injection fixtures ([9cfc31b](https://github.com/issamYahiaoui/callsift/commit/9cfc31b917a354cf2529acf64262db08b5b1bdd0))
* **eval:** check every injected field and add an --injection run ([f370e41](https://github.com/issamYahiaoui/callsift/commit/f370e41fbb15954d22c4523afae2c04a5f147cbb))

## [0.9.0](https://github.com/issamYahiaoui/callsift/compare/v0.8.0...v0.9.0) (2026-12-15)

### Features

* **api:** run the acoustic sidecar on dashboard batches ([c9d30fa](https://github.com/issamYahiaoui/callsift/commit/c9d30fafe3b1de56c7d3d3eeae0c566b6d026fa7))
* **core:** fit the acoustic sidecar thresholds on the probe set ([9d3f5db](https://github.com/issamYahiaoui/callsift/commit/9d3f5db300ba1d7b05a1ff32956d79e7f37d56b9))
* **eval:** measure the probe clips with the acoustic sidecar ([00044ca](https://github.com/issamYahiaoui/callsift/commit/00044ca50876e6025a3b59a7e0185d030c9d3bef))

## [0.8.0](https://github.com/issamYahiaoui/callsift/compare/v0.7.0...v0.8.0) (2026-12-14)

### Features

* **api:** make the Batch API path the default for dashboard batches ([39dada8](https://github.com/issamYahiaoui/callsift/commit/39dada8e36636f6296e3b500d114c1444bd4fe59))
* **api:** submit one Gemini Batch job per dashboard batch ([276a422](https://github.com/issamYahiaoui/callsift/commit/276a42257c355c34e4dd76a68c800ac735c58c1e))
* **eval:** report the probe run's cost at Batch API rates ([ac7f722](https://github.com/issamYahiaoui/callsift/commit/ac7f722765ec4114800b61a75e003b8ffa0e1b95))

## [0.7.0](https://github.com/issamYahiaoui/callsift/compare/v0.6.0...v0.7.0) (2026-12-11)

### Features

* **web:** link the walkthrough video from the sign-in page ([65fa9db](https://github.com/issamYahiaoui/callsift/commit/65fa9db997e83a173f662c1e2702c2b910f02226))
* **web:** ship the walkthrough video with the site at /walkthrough.mp4 ([3b07a69](https://github.com/issamYahiaoui/callsift/commit/3b07a699c10eeacdb4bd1db9a3f9d8f14f31e807))

## [0.6.0](https://github.com/issamYahiaoui/callsift/compare/v0.5.0...v0.6.0) (2026-12-09)

### Features

* **api:** fake engines report deterministic token usage ([002f6c3](https://github.com/issamYahiaoui/callsift/commit/002f6c3775f37d3cf18bcc57ab221889707bc703))
* **eval:** send probe scores as gen_ai.evaluation.result events ([a83fcb1](https://github.com/issamYahiaoui/callsift/commit/a83fcb114da63c79ef6cfb2fc1ceff945af4306b))
* **obs:** derive GenAI metrics from the Worker's spans in the collector ([aa478da](https://github.com/issamYahiaoui/callsift/commit/aa478da22687bb5788b50ee270332eac98b88b43))
* **obs:** provision a Grafana dashboard with demo traffic and a metrics check ([8760edd](https://github.com/issamYahiaoui/callsift/commit/8760eddd2923452cf0f06b645ec8ead0dd469cce))

### Bug Fixes

* **obs:** drop the wildcard CORS origin from the collector config ([e7559ec](https://github.com/issamYahiaoui/callsift/commit/e7559ec92af909a0351fdf9d65dcbf5747471785))

## [0.5.0](https://github.com/issamYahiaoui/callsift/compare/v0.4.1...v0.5.0) (2026-12-08)

### Features

* **web:** link all projects from the header and log out with an icon ([7e49c48](https://github.com/issamYahiaoui/callsift/commit/7e49c4823d738f05d7014913c1434135562d9fb2))
* **web:** show code, JSON and tables with the shared blocks ([0a41976](https://github.com/issamYahiaoui/callsift/commit/0a4197628447970b1cb1e188db4c1378e67080c3))

### Bug Fixes

* **web:** give primary buttons and focus rings the shared accent ([880b345](https://github.com/issamYahiaoui/callsift/commit/880b34593b0d2b77c05a4e6cacbdc5f252e2fd33))
* **web:** put batch headings on the page edge and engine details in blocks ([f5bd19a](https://github.com/issamYahiaoui/callsift/commit/f5bd19a898353d01b6367d9c67a26e5166d5c99d))
* **web:** stop spinners and loading pulses under reduced motion ([0557cd5](https://github.com/issamYahiaoui/callsift/commit/0557cd53118543fb32a9697d4fbb773154cde619))

## [0.4.1](https://github.com/issamYahiaoui/callsift/compare/v0.4.0...v0.4.1) (2026-12-06)

### Bug Fixes

* take the shared stylesheet with the violet accent ([9df169a](https://github.com/issamYahiaoui/callsift/commit/9df169ac0d74903e4eaa17b2eb154507c4fe7256))

## [0.4.0](https://github.com/issamYahiaoui/callsift/compare/v0.3.0...v0.4.0) (2026-12-04)

### Features

* **web:** restyle every page in black, white and grey ([2f273ea](https://github.com/issamYahiaoui/callsift/commit/2f273eabf462e5dce1877e009fbc091464efa1c0))

### Bug Fixes

* **web:** keep the playground result table scrolling inside its block on phones ([b2451d4](https://github.com/issamYahiaoui/callsift/commit/b2451d45c052764a2725d19ba12144ecc1ee9d94))

## [0.3.0](https://github.com/issamYahiaoui/callsift/compare/v0.2.0...v0.3.0) (2026-12-03)

### Features

* **web:** public playground that runs the fusion rules in the browser ([b60cf8e](https://github.com/issamYahiaoui/callsift/commit/b60cf8e38deee08c8003065c2c1e2da810ce2aa4))

## [0.2.0](https://github.com/issamYahiaoui/callsift/compare/v0.1.0...v0.2.0) (2026-12-02)

### Features

* **api:** OpenTelemetry GenAI traces and JSON logs with trace ids ([6cd2de6](https://github.com/issamYahiaoui/callsift/commit/6cd2de6944022597d7806772af6d3268d76966b4))
* **core:** report provider token usage on engine outcomes ([d332ce0](https://github.com/issamYahiaoui/callsift/commit/d332ce0ced3aed5dd8760b64b00bfc14ac1b6201))
* **eval:** record the commit, engine mode and date of each probe run in its results and report ([420e549](https://github.com/issamYahiaoui/callsift/commit/420e5493e72ba08f0b0370a7d0976cb4191b975b))
* **stats:** name the probe run's commit in the numbers table ([13aa289](https://github.com/issamYahiaoui/callsift/commit/13aa2895fdce0ae6910162c5b1570dddca12abdb))

### Bug Fixes

* **scripts:** allow the otel-lgtm compose host and npmjs.com in the leak scan ([204a12f](https://github.com/issamYahiaoui/callsift/commit/204a12fcbd5c37776ced07f816f067b91ceff52f))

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
