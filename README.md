# scraper-registry-ny

NY Home Care Registry scraper: a service that queues lookups and answers on a webhook, plus the CLI it grew from.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run scrape:registry -- 1100622` | Standalone CLI lookup for one registry number. |
| `npm run build` | Compiles `scripts/` into `dist-scripts/`. |
| `npm run start:service` | Runs the built service (`dist-scripts/service/main.js`). |
| `npm run surfshark:switch` | Switches Surfshark to the next US city in the round-robin (see below). |
| `npm run surfshark:switch -- "New York"` | Connects Surfshark to a specific US city. |

## Surfshark: automatic city switching

The NY Registry sometimes refuses the request ("We were unable to verify your request") or the
PC's name resolution dies through the current Surfshark exit. When that happens the service
rotates the Surfshark VPN to the next US city and retries the lookup, until one works:

- `scripts/service/connectionWatchdog.ts` — when the Registry stops answering, rotates Surfshark and
  rechecks instead of just waiting.
- `scripts/service/registryNyLookup.ts` — on a site block or DNS/network error during a lookup,
  rotates Surfshark and retries with a fresh browser.
- `scripts/service/surfshark.ts` — `SurfsharkController`: rotates cities, serializes switches,
  and drives the Surfshark Windows app's own UI via PowerShell (the app has no CLI).
- `scripts/service/surfshark-switch.ps1` — the editable PowerShell script that clicks through
  the Surfshark app; the same script is embedded in `surfshark.ts`.

Configuration (all optional; see `ecosystem.config.example.js`):

| Env var | Default | Meaning |
| --- | --- | --- |
| `SURFSHARK_ENABLED` | `true` | Turn the rotation off (`false`). |
| `SURFSHARK_US_CITIES` | a 12-city US list | Comma-separated cities to rotate through, in order. |
| `SURFSHARK_MAX_ROTATIONS` | number of cities | Cities one lookup may try before giving up. |
| `SURFSHARK_WINDOW_TITLE` | `Surfshark` | Window title the PowerShell script looks for. |
| `SURFSHARK_CONNECT_TIMEOUT_SECONDS` | `30` | Limit for the PowerShell switch. |
| `SURFSHARK_SETTLE_SECONDS` | `8` | How long to wait for the new tunnel to come up. |
| `SURFSHARK_PS_PATH` | — | External `.ps1` to override the embedded script (for tuning). |

## Connection failures

Each time the connection check or a lookup cannot reach the Registry,
`scripts/service/connectionFailureLog.ts` takes a snapshot of the PC's connection before the VPN moves
and appends it to `output/logs/connection-failures-<New York day>.log`: date and time, Surfshark city,
public IP and its location, name servers and what each one answers, network adapters, and the answer
(status and headers) of a request to the Registry and to a neutral address.

The connection check probes the Registry itself (an HTTP request to `home.action`), not just name
resolution: a name server that answers slowly is not an outage while the site still responds. The same
goes to Slack as one alert, at most one every 5 minutes. With the connection down Slack is out of reach
too, so the alert waits in memory and goes out once `slack.com` resolves again.

### Testing the city switch by hand

This has to run on the **Windows PC** (where Surfshark is installed): it uses `powershell.exe`
and the Surfshark app, so it does nothing on macOS.

```powershell
# connect to the next city in the round-robin
npm run surfshark:switch

# connect to a specific city
npm run surfshark:switch -- "New York"
```

Each run really moves the VPN, and prints `[surfshark] done: connected to <city>.` when it
worked. To inspect what the PowerShell automation sees in the app (and tune the selectors if
needed):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\service\surfshark-switch.ps1 -City "New York" -Discover
```

## Reachability check

`GET /reach` answers only whether the Registry answers right now, from a request the endpoint
makes itself. It touches nothing else: no watchdog, no VPN move, no connection-failure log.
It takes the `x-api-key` header, like `/stats`.

```json
// reachable
{ "url": "https://healthapps.health.ny.gov/...", "reachable": true, "status": 200, "milliseconds": 1234 }

// not reachable
{ "url": "https://healthapps.health.ny.gov/...", "reachable": false, "error": "no answer in 10 s", "milliseconds": 10000 }
```
