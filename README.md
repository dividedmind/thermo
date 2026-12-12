# thermo

Logs indoor thermostat readings (pushed over HTTP) and the outside temperature (polled from
[Open-Meteo](https://open-meteo.com/)) into SQLite (Cloudflare D1), and shows them on a pan/zoom
time chart.

- `src/index.ts`: Cloudflare Worker with the push API, the read API and a 15-minute cron that polls the weather
- `public/`: the chart page (ECharts from jsDelivr)
- `migrations/`: D1 schema

## Pushing readings

```
POST /api/readings
Authorization: Bearer <PUSH_TOKEN>
Content-Type: application/json

[
  {"id": "0df23", "current": 20.5, "set": 18, "heating": false},
  {"id": "a91c0", "current": 19.1, "set": 19.5, "heating": true}
]
```

- `id`: any `[A-Za-z0-9_.:-]{1,64}`. Unknown ids create a thermostat on first push.
- `current`, `set`: °C as numbers, or `null`.
- `heating`: boolean or `0`/`1` or `null`.
- `ts` (optional): unix seconds. It defaults to the time the server receives the push and may be at most 30 days old.
- At most 100 items per request. Response: `{"stored": n}`. A repeated `(id, ts)` overwrites the earlier reading.

Push each thermostat report once, as it happens: the Meross MTS100 valves report every ~180 s.
A thermostat's line breaks when readings are more than `GAP_SECONDS` apart (default 600 = 3 missed
reports), so raise it for thermostats that report less often.

## Reading

- `GET /api/sensors`: the list of sensors, with each one's gap threshold.
- `GET /api/sync?r=<received_at>&s=<sensor_id>&t=<ts>`: rows stored after that cursor, in pages of
  10 000: `{rows: [[sensor_id, ts, current, set, heating], …], cursor: [r, s, t], more}`. Leave out the cursor to get everything.

Every row has a `received_at` (when the server stored it; manual inserts and `UPDATE`s set it too).
The page keeps a copy of all readings in IndexedDB and on each visit and refresh asks only for rows
stored since its last sync (re-reading a 2-minute overlap). It does all bucketing for zoomed-out views itself.
Deleted rows don't propagate: after deleting data, open the page once with `?resync` to download everything again.

Display names and colors:

```sh
npx wrangler d1 execute thermo --remote --command \
  "UPDATE sensor SET name = 'Living room', color = '#257de0' WHERE id = '0df23'"
```

## Deploy

```sh
npm install
npx wrangler login
npm run deploy                         # first deploy also creates the D1 database "thermo"
npm run migrate:remote                 # also after pulling changes that add migrations
npx wrangler secret put PUSH_TOKEN     # e.g. `openssl rand -hex 32`
npx wrangler secret put LATITUDE       # outside-temperature location, kept out of the repo
npx wrangler secret put LONGITUDE
```

`wrangler.jsonc` has no `database_id`. Wrangler finds the database by name, and deploys reuse the one bound to the Worker.

## Local development

```sh
printf 'PUSH_TOKEN=devtoken\nLATITUDE=52.23\nLONGITUDE=21.01\n' > .dev.vars
npm run migrate:local
npx wrangler dev --test-scheduled
curl 'localhost:8787/__scheduled?cron=*/15+*+*+*+*'   # trigger a weather poll
```

## Export

```sh
npx wrangler d1 export thermo --remote --output thermo.sql
sqlite3 thermo.db < thermo.sql            # then e.g. `datasette thermo.db`
```

## Backfilling outside temperature

Missed polls (or other variables) can be fetched later from Open-Meteo's
historical-forecast API (`historical-forecast-api.open-meteo.com/v1/forecast` with
`start_date`, `end_date`, `minutely_15=temperature_2m` or `hourly=…`, `timeformat=unixtime`)
and inserted as `INSERT OR IGNORE INTO reading (sensor_id, ts, current) VALUES ('outside', …)`.

## License

[Unlicense](LICENSE) (public domain).
