# Changelog

## [0.3.0](https://github.com/tttvvvnnn/restaurant-booking/compare/v0.2.0...v0.3.0) (2026-12-29)


### Новое

* add gated Telegram desktop authentication and session management ([b66ffe7](https://github.com/tttvvvnnn/restaurant-booking/commit/b66ffe713af4137be8a2662d1f7b2af65f682022))
* add isolated pilots for both guest sites and domain chooser ([3f5cbef](https://github.com/tttvvvnnn/restaurant-booking/commit/3f5cbef8007b56d0283e7fb481083dce8feda16f))
* add website request lifecycle and working-hour reminders ([9790232](https://github.com/tttvvvnnn/restaurant-booking/commit/97902326346952022abdc512f17645577c1cb08c))
* automate verified PostgreSQL backups and isolated recovery (RB-05) ([9a2aaaf](https://github.com/tttvvvnnn/restaurant-booking/commit/9a2aaaf8e55a8a83ed0f7ee79773db7d46c6961c))
* **cms:** build desktop venue management workspace ([bcc713a](https://github.com/tttvvvnnn/restaurant-booking/commit/bcc713a71340e244048c927e415eb1a4ec260b8e))
* **cms:** edit and preview website content drafts ([be05fb2](https://github.com/tttvvvnnn/restaurant-booking/commit/be05fb2c041067f77519c0e52a9ea998fa60f3b2))
* confirm one calendar reservation per website request ([4209504](https://github.com/tttvvvnnn/restaurant-booking/commit/420950426903d555041966eb78084594fce533b8))
* expose pending website requests to authenticated venue staff ([264667f](https://github.com/tttvvvnnn/restaurant-booking/commit/264667f9c218aa4b37cc27b186033ef62aca0e1d))
* let staff confirm website requests after callback ([c636c3f](https://github.com/tttvvvnnn/restaurant-booking/commit/c636c3ffbc89958e3bf3b4ebfabe2e67b3a7e330))
* persist website booking requests without creating reservations ([c27e158](https://github.com/tttvvvnnn/restaurant-booking/commit/c27e15857c61439a80ed4439ad79b3be3d7bdaa2))
* queue private-safe Telegram alerts with staff request links ([2143e91](https://github.com/tttvvvnnn/restaurant-booking/commit/2143e91886628b5370f7ea660598fac214d9dbd9))
* queue website booking requests for staff confirmation ([a52a7b4](https://github.com/tttvvvnnn/restaurant-booking/commit/a52a7b43d095c79537e18f5078b3a5f16bb213a3))
* show website request queue and call details in Mini App ([934a212](https://github.com/tttvvvnnn/restaurant-booking/commit/934a21261158ab3e7a16ba436dc81a0609386968))
* **staging:** deploy public sites independently by image digest ([382e28a](https://github.com/tttvvvnnn/restaurant-booking/commit/382e28a1817fa6a312398808d394b0b43820d5fa))
* **websites:** integrate independent Astro guest sites ([68a3da3](https://github.com/tttvvvnnn/restaurant-booking/commit/68a3da3927ba664d863a55c305f428c8a1e66ca6))


### Исправления

* **auth:** accept Telegram decimal string ids ([81c4ff2](https://github.com/tttvvvnnn/restaurant-booking/commit/81c4ff2bfadab1b07192723b13d56ac58e1de9cc))
* enforce Mini App request origin and load Desktop venues ([4a90354](https://github.com/tttvvvnnn/restaurant-booking/commit/4a90354d77f24eec263fe5a2ba007979c49ab883))
* preserve forbidden response for revoked Mini App staff ([db23a1d](https://github.com/tttvvvnnn/restaurant-booking/commit/db23a1d216e913c2872aa0fa4aae0796e873db26))
* show website request validation and conflict feedback ([11ff43d](https://github.com/tttvvvnnn/restaurant-booking/commit/11ff43d50816fa445bc2b9716e9b1bd6cce5acf8))
* **staging:** accept digests from the actual GHCR repository ([d2549ec](https://github.com/tttvvvnnn/restaurant-booking/commit/d2549ec97677d9b83be76d39b26c0cb4f53a9a05))
* **staging:** keep deployment retries tied to fresh artifacts ([22108ee](https://github.com/tttvvvnnn/restaurant-booking/commit/22108eef0c17cef1066f52e443fc91480e18a97d))
* **staging:** verify serving component before accepting a release ([400ec89](https://github.com/tttvvvnnn/restaurant-booking/commit/400ec89d03c7f59b7e548c876fff41e00a6d649a))
* verify local retention candidates and monitor the last S3 object (RB-05) ([d64a07e](https://github.com/tttvvvnnn/restaurant-booking/commit/d64a07e2cf8cd5a55c54e47366b2402b2f0c4632))
* **websites:** preserve publication history and immutable media ([715f3d6](https://github.com/tttvvvnnn/restaurant-booking/commit/715f3d68219440e5cde3837b10926c2cd83287b5))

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
