# RMV in the village bus viewer

The viewer uses Transitous for the timetable, 3D bus movement and simulated clock. With RMV enabled, riders can expand a departure for onward stops and see delays, cancellations, platform changes and service notices when available.

On the live clock the RMV logo stays in the footer while the viewer checks for updates. **Live** and a timestamp mean a fresh RMV response matches a displayed departure or supplies a relevant alert. An on-time match counts even without a prediction. **Timetable only** means the board had no relevant match. **Unavailable** means the request failed or the Worker has RMV disabled. Simulated time is labelled separately.

## Setup

- For local use, add `RMV_ACCESS_ID=your-key` to the ignored `.dev.vars` in the project root and run `pnpm cf:dev` with the village data built. Restart Wrangler when changing the key. Vite alone and the standalone file use Transitous.
- For production use a Cloudflare Worker secret named `RMV_ACCESS_ID`. Check the release requirements below first. Never prefix the key with `VITE_`. Without a key or the BUS binding the route returns 204 and the viewer keeps the timetable.
- Local and production Durable Objects have separate budgets. If the same key is active elsewhere, account for the combined traffic.

## What we actually received

On 15 December 2026 at about 15:46 CET, we compared three RMV boards with Transitous for the same 100 minutes starting at 15:36. We made four authenticated RMV requests in total, including one journey detail. The [RMV station download](https://opendata.rmv.de/) dated 27 May 2026 gives the mapping below.

| Stop | DELFI station DHID | RMV HAFAS `id` | Matched departures |
| --- | --- | --- | --- |
| Hanauer Straße | `de:06440:26052` | `3026052` | 7 of 7 |
| Rathaus | `de:06440:26053` | `3026053` | 7 of 7 |
| Gießener Straße | `de:06440:26054` | `3026054` | 7 of 7 |

- All 21 stop calls on FB-70 and FB-71 agreed on line, scheduled minute and destination. These include the same runs at different stops. Transitous reported `realTime: false` throughout. RMV returned `planRtTs` at board level but **zero departures with `rtTime`**. There were no cancellations, local platform updates or disruption messages in the sample. The next bus was still 12 minutes away. This leaves coverage during a run through the village, FB-40 and Sunday FB-75 open.
- `departureBoard` worked with `id`, `type=DEP_STATION`, `passlist=1`, `rtMode=SERVER_DEFAULT`, `format=json`, local `date` and `time`, and `duration=100`. Each row included `ProductAtStop.line`, `direction`, `Stops.Stop`, `Notes`, `Occupancy` and `JourneyDetailRef.ref`. At Rathaus the next village stop distinguished Gießener Straße from Hanauer Straße. The station ID alone gives no side of the road.
- One FB-70 `journeyDetail` with `poly=1` returned a 21-stop list, `PolylineGroup` and `lastPos`. It had no `lastPosReported`, realtime arrivals or realtime departures. A coordinate alone cannot establish when or how a vehicle was located.

A subsequent Worker test at Rathaus returned seven departure rows with onward stops and no predicted departures. A village-wide `himsearch` succeeded with no messages. Occupancy and position fields remain unused because the sample lacked a reliable load value or timestamped position.

## Matching and clock behaviour

[The viewer](../web/src/features/buses/rmv.js) matches each station's board on normalized line, full destination and scheduled minute, requiring a unique row in both feeds. The [Worker](../worker/rmv.js) converts Berlin wall times including date changes and skips ambiguous or nonexistent minutes at DST transitions. A missing row never implies cancellation. Transitous supplies the platform and trip ID. RMV supplies onward times, boarding changes and notices. Only shared notices with an explicit station match are used. The viewer filters notices by time and line and renders their German text as plain text.

[Departures](../web/src/features/buses/index.js) use the expected time before sorting and filtering so a late bus stays on the board. The LED, stop tab and next-bus summary use the same departure times where available. Confirmed cancellations are skipped when choosing the next bus. Jumping to a bus enters simulation at its scheduled arrival. RMV outages leave the Transitous connection status alone.

## Cache and budget

| Layer | Behaviour |
| --- | --- |
| Viewer | A visible open popover on the live clock requests `GET /api/bus/rmv?stop=26053`. Close, hide, pan away or switch clocks to stop polling. Both platforms share a board in memory until expiry. |
| [Worker](../worker/index.js) | Accept only 26052, 26053 or 26054. Limit clients at the edge to 30 requests per minute per IP. Cache a canonical answer for up to 30 seconds, capped by remaining freshness. Send `no-store` to the browser. |
| Durable Object | The separate `rmv` instance of BUS coalesces simultaneous misses per key. Keep the latest board per station for 120 seconds, or 5 minutes if empty. One `himsearch` covering all three stops lasts 15 minutes. No prewarming or per-journey requests. |
| RMV | The server fixes the language, station identifiers and time window. The board starts 10 minutes ago and spans 100 minutes. The upstream `accessId` stays out of client requests, cache keys, application logs and error responses. |

Before each attempt, a [synchronous SQLite transaction](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#transactionsync) checks per-key spacing, cooldowns and rolling limits of **120/hour and 2,500/day**. It records attempt timestamps before network I/O, including failures. On errors, apply exponential backoff and respect HTTP 429 `Retry-After` across stations. HTTP 401/403 pauses calls for an hour. On expiry the viewer falls back to Transitous. See [tests](../tests/rmv.test.mjs).

At maximum demand, three boards every two minutes cost **90 requests/hour and 2,160/day** for the whole site. The shared disruption query every 15 minutes brings that to **94/hour and 2,256/day**. With no open panels the cost is zero. A 60-second interval for all three boards would consume 4,320/day before any other calls.

## Before public release

- [RMV terms](https://www.rmv.de/s/de/rmv-open-data/nutzungsbedingung) §§4–7 set **600 individual queries/hour and 5,000/day**. Access is per licensee across projects. They allow storage for passenger information and restrict systematic collection and bulk access. Keep the use within the registered purpose. Confirm with RMV before using the data for ambient animation beyond passenger information.
- Provide RMV with a working test version before first use or distribution, credit RMV visibly with its logo, and coordinate presentation of supplied deep links. The current H stop symbol and Transitous footer alone do not provide that attribution.
- Confirm acceptance of the pixel adaptation of the RMV mark. If RMV requires the official asset, use that version for attribution.

## API references

[HAFAS endpoints](https://www.rmv.de/hapi/) · [Swagger UI](https://www.rmv.de/hapi/swagger-ui) · [API specification v2.39.1](https://www.rmv.de/hapi/api-doc) · [field definitions](https://www.rmv.de/hapi/xsd/rest-2.39.xsd)
