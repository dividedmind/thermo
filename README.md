# thermo

Logs indoor thermostat readings (pushed over HTTP, or read from Meross thermostats through the Meross
cloud) and the outside temperature (polled from
[Open-Meteo](https://open-meteo.com/)) into SQLite (Cloudflare D1), and shows them on a pan/zoom
time chart.

- `src/index.ts`: Cloudflare Worker with the push API, the read API, and crons that poll the weather and the Meross thermostats
- `src/meross.ts`, `src/mqtt.ts`: reading Meross thermostats through the Meross cloud's MQTT broker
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

## Meross thermostats

With the four `MEROSS_*` secrets set, the Worker reads Meross MTS100 valves behind an MSH300 hub
itself, every 2 minutes, through the Meross cloud. No machine at home is needed. Each valve
report is stored once, timestamped with the valve's own report time. The valves report every
~180 s, so polling every 2 minutes never misses one. A valve that is offline (or not yet back after
a hub restart) is skipped, which leaves a gap in its line.

| secret | value |
|--------|-------|
| `MEROSS_USER_ID` | the account's `userid` |
| `MEROSS_KEY` | the account's `key`: it controls every device on the account, so treat it like the password |
| `MEROSS_BROKER` | the MQTT broker, the account's `mqttDomain` (e.g. `mqtt-eu-4.meross.com`) |
| `MEROSS_HUB` | the hub's uuid |

The first three come from a Meross login (meross-experiment's `meross_cloud.py login` stores them,
then `meross_cloud.py logout` drops the token, which isn't needed). The key doesn't change, so this
needs no further logins. The hub's uuid is in `meross_cloud.py devices`, or in the hub's local
`Appliance.System.All` (`hardware.uuid`).

Thermostat ids are the valves' subdevice ids (e.g. `0100A83A`), the same ids meross-experiment's
`meross_pusher.py` pushes. Both can run at once while switching over: they store the same
`(id, ts)` rows.

## Reading

- `GET /api/sensors`: the list of sensors, with each one's gap threshold.
- `GET /api/sync?r=<received_at>&s=<sensor_id>&t=<ts>`: rows stored after that cursor, in pages of
  10 000: `{rows: [[sensor_id, ts, current, set, heating], …], cursor: [r, s, t], more}`. Leave out the cursor to get everything.

Every row has a `received_at` (when the server stored it; manual inserts and `UPDATE`s set it too).
The page keeps a copy of all readings in IndexedDB and on each visit and refresh asks only for rows
stored since its last sync (re-reading a 2-minute overlap). It does all bucketing for zoomed-out views itself.

Thermostat readings, which come in 0.5 °C steps, are drawn de-quantized: a reading of 20 is taken to mean
"somewhere in 19.75–20.25", and the line is the shortest one that passes through every reading's bucket
(the "taut string"). A temperature near a bucket edge no longer bounces between two values, every drawn
value still rounds to the reported one, and a staircase of levels is drawn as a steady slope.
The step is detected from the data: the coarsest of 1, 0.5, 0.25, 0.2 and 0.1 that every reading is a
multiple of. The tooltip shows the reported value next to the drawn one. The outside temperature is drawn
as reported.
The smooth / raw / both buttons switch this (remembered in localStorage): smooth is the default, raw draws
the readings as reported, and both draws the smooth line over a thin step line of the reported values
(while readings are shown one by one; averages are always of the smooth or the raw values).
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
npx wrangler secret put MEROSS_USER_ID # optional, all four: see "Meross thermostats"
npx wrangler secret put MEROSS_KEY
npx wrangler secret put MEROSS_BROKER
npx wrangler secret put MEROSS_HUB
```

`wrangler.jsonc` has no `database_id`. Wrangler finds the database by name, and deploys reuse the one bound to the Worker.

## Local development

```sh
printf 'PUSH_TOKEN=devtoken\nLATITUDE=52.23\nLONGITUDE=21.01\n' > .dev.vars
npm run migrate:local
npx wrangler dev --test-scheduled
curl 'localhost:8787/__scheduled?cron=*/15+*+*+*+*'   # trigger a weather poll
curl 'localhost:8787/__scheduled?cron=*/2+*+*+*+*'    # trigger a Meross poll (MEROSS_* in .dev.vars)
npm test                                              # unit tests, in the Workers runtime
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
