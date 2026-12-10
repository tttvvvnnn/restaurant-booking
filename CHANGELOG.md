# Changelog

## [0.2.0](https://github.com/tttvvvnnn/restaurant-booking/compare/v0.1.0...v0.2.0) (2026-12-10)


### Новое

* add notification diagnostics and preserve booking edit delivery ([1818129](https://github.com/tttvvvnnn/restaurant-booking/commit/18181293232acacf6a1c1577f1a72cede0ff70e1))
* close bookings for venue events and highlight conflicts ([b64fbe8](https://github.com/tttvvvnnn/restaurant-booking/commit/b64fbe8b16c002f130340a9dfb9e772d42cc815c))
* configure Telegram notifications for booking events by venue ([fe8c16f](https://github.com/tttvvvnnn/restaurant-booking/commit/fe8c16f2aaf9eba624a48212795b7e8279fb9412))
* format Telegram notifications and expand venue preferences ([ebdcbf9](https://github.com/tttvvvnnn/restaurant-booking/commit/ebdcbf94fb511009d12d782e8abafdfa63e850b2))
* persist guest profiles and release database locks before Telegram delivery ([25679e4](https://github.com/tttvvvnnn/restaurant-booking/commit/25679e430e8dd790d718692df3d62b2c5b78b28a))


### Исправления

* improve booking screens and clear data on access loss ([ce06239](https://github.com/tttvvvnnn/restaurant-booking/commit/ce06239cd9a2001a61b18a2bcd9ba39103463ed9))
* keep guest names tied to the correct booking phone ([a9b7a69](https://github.com/tttvvvnnn/restaurant-booking/commit/a9b7a691b7967a6f22f1862e37edc8b932408cdf))
* keep notification configuration errors visible without restart spam ([ae2e3eb](https://github.com/tttvvvnnn/restaurant-booking/commit/ae2e3ebe7367479bae7ff6345b16b2fa1e728e76))
* protect booking drafts and keep the booking UI current ([45dac70](https://github.com/tttvvvnnn/restaurant-booking/commit/45dac70786b1b5e12ae01af16a4d850ccb05af11))
* recover edited booking drafts after a creation replay conflict ([cb8f991](https://github.com/tttvvvnnn/restaurant-booking/commit/cb8f991c445328ee345af8eb0f11b69a3f96b9cf))
* resolve concurrent booking edits without losing staff changes ([dc8a1d6](https://github.com/tttvvvnnn/restaurant-booking/commit/dc8a1d672d2f5ac0fd5c7d0d27d384e1ea9752ea))
* resolve concurrent venue settings and booking contact edits ([607b2c4](https://github.com/tttvvvnnn/restaurant-booking/commit/607b2c433096e9c5863e3c1f3ed10b4f8b0680f6))
* send complete booking notification preferences ([dee48d3](https://github.com/tttvvvnnn/restaurant-booking/commit/dee48d3ead67c8a4d91160f3d167818740f8eb3c))
* validate booking creation replays against the original audit ([7335c99](https://github.com/tttvvvnnn/restaurant-booking/commit/7335c9962ba4642dac6636e75da16f200dd8e877))
* validate queued booking events against current booking and audit ([ae24d7e](https://github.com/tttvvvnnn/restaurant-booking/commit/ae24d7e4ff8e7be687be41ebd4059959e8e45f81))
* verify committed OpenAPI and TypeScript contracts in CI ([7f78d3a](https://github.com/tttvvvnnn/restaurant-booking/commit/7f78d3ac91a1edc534212070d09db2f122e2faa2))

## 0.1.0 (2026-12-04)


### Новое

* manage GitHub SemVer releases and staging build versions ([8a1cd34](https://github.com/tttvvvnnn/restaurant-booking/commit/8a1cd342fb5a7040a79edb3b2b645d28548473e0))


### Исправления

* start GitHub releases at 0.1.0 ([fc2639e](https://github.com/tttvvvnnn/restaurant-booking/commit/fc2639e0f8a49b77fb8c6b81ff69ead55696e49d))
