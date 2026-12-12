import { readThermostats, type MerossConfig } from "./meross";

interface Env {
  DB: D1Database;
  PUSH_TOKEN: string;
  LATITUDE: string;
  LONGITUDE: string;
  GAP_SECONDS: string;
  OPEN_METEO_URL?: string; // override for local testing
  // Meross thermostats, read through the Meross cloud (all four, or none to rely on pushes)
  MEROSS_USER_ID?: string;
  MEROSS_KEY?: string;
  MEROSS_BROKER?: string;
  MEROSS_HUB?: string;
}

// must match "triggers.crons" in wrangler.jsonc
const WEATHER_CRON = "*/15 * * * *";
const THERMOSTAT_CRON = "*/2 * * * *"; // faster than the valves' ~180 s reports, so none is missed

const WEATHER_ID = "outside";
const WEATHER_GAP = 3600; // Open-Meteo "current" updates every 15 min
const SYNC_PAGE = 10000;
const MAX_BATCH = 100;

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, { status, headers });

export default {
  async fetch(req, env): Promise<Response> {
    const url = new URL(req.url);
    try {
      if (url.pathname === "/api/readings" && req.method === "POST") return await push(req, env);
      if (url.pathname === "/api/sensors" && req.method === "GET") return await sensors(env);
      if (url.pathname === "/api/sync" && req.method === "GET") return await sync(url, env);
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: "internal error" }, 500);
    }
  },

  async scheduled(ctrl, env, ctx): Promise<void> {
    if (ctrl.cron === WEATHER_CRON) ctx.waitUntil(pollWeather(env));
    else if (ctrl.cron === THERMOSTAT_CRON) ctx.waitUntil(pollThermostats(env));
    else console.error(`no job for cron "${ctrl.cron}"`);
  },
} satisfies ExportedHandler<Env>;

// ---------- push ----------

async function authorized(req: Request, env: Env): Promise<boolean> {
  const got = req.headers.get("Authorization") ?? "";
  if (!env.PUSH_TOKEN) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(got)),
    crypto.subtle.digest("SHA-256", enc.encode(`Bearer ${env.PUSH_TOKEN}`)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b);
}

type Push = { id: string; current: number | null; set: number | null; heating: number | null; ts: number };

function parseItem(x: unknown, now: number): Push | string {
  if (typeof x !== "object" || x === null) return "item is not an object";
  const o = x as Record<string, unknown>;
  if (typeof o.id !== "string" || !/^[\w.:-]{1,64}$/.test(o.id)) return "bad id";
  const num = (v: unknown) => (v == null ? null : typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const current = num(o.current), set = num(o.set);
  if (current === undefined) return `bad current for ${o.id}`;
  if (set === undefined) return `bad set for ${o.id}`;
  let heating: number | null;
  if (o.heating == null) heating = null;
  else if (typeof o.heating === "boolean") heating = o.heating ? 1 : 0;
  else if (o.heating === 0 || o.heating === 1) heating = o.heating;
  else return `bad heating for ${o.id}`;
  let ts = now;
  if (o.ts != null) {
    if (typeof o.ts !== "number" || !Number.isInteger(o.ts) || o.ts > now + 300 || o.ts < now - 30 * 86400)
      return `bad ts for ${o.id}`;
    ts = o.ts;
  }
  return { id: o.id, current, set, heating, ts };
}

async function push(req: Request, env: Env): Promise<Response> {
  if (!(await authorized(req, env))) return json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
  if (!Array.isArray(body) || body.length === 0 || body.length > MAX_BATCH)
    return json({ error: `expected a non-empty array of at most ${MAX_BATCH} readings` }, 400);

  const now = Math.floor(Date.now() / 1000);
  const items: Push[] = [];
  for (const x of body) {
    const p = parseItem(x, now);
    if (typeof p === "string") return json({ error: p }, 400);
    items.push(p);
  }

  return json({ stored: await storeReadings(env, items) });
}

/**
 * Stores thermostat readings, creating thermostats on first sight. Returns the number of rows written.
 * A reading with the same (id, ts) as a stored one replaces it, or with `overwrite: false` is skipped.
 */
async function storeReadings(env: Env, readings: Push[], { overwrite = true } = {}): Promise<number> {
  if (readings.length === 0) return 0; // D1 rejects an empty batch
  const newSensor = env.DB.prepare(
    "INSERT INTO sensor (id, kind) VALUES (?1, 'thermostat') ON CONFLICT DO NOTHING",
  );
  // the EXISTS guard keeps pushes from writing into a non-thermostat sensor (e.g. "outside")
  const insert = env.DB.prepare(
    `INSERT OR ${overwrite ? "REPLACE" : "IGNORE"} INTO reading (sensor_id, ts, current, setpoint, heating)
     SELECT ?1, ?2, ?3, ?4, ?5 WHERE EXISTS (SELECT 1 FROM sensor WHERE id = ?1 AND kind = 'thermostat')`,
  );
  const res = await env.DB.batch(
    readings.flatMap((p) => [
      newSensor.bind(p.id),
      insert.bind(p.id, p.ts, p.current, p.set, p.heating),
    ]),
  );
  return res.filter((_, i) => i % 2 === 1).reduce((n, r) => n + r.meta.changes, 0);
}

// ---------- read ----------

type SensorRow = { id: string; kind: string; name: string | null; color: string | null };

async function sensors(env: Env): Promise<Response> {
  const { results } = await env.DB.prepare("SELECT id, kind, name, color FROM sensor ORDER BY kind DESC, id").all<SensorRow>();
  const gap = Number(env.GAP_SECONDS) || 600;
  return json(
    { sensors: results.map((s) => ({ ...s, gap: s.kind === "weather" ? WEATHER_GAP : gap })) },
    200,
    { "Cache-Control": "no-store" },
  );
}

// Rows stored after a cursor, in (received_at, sensor_id, ts) order, for clients that keep a copy.
// GET /api/sync?r=<received_at>&s=<sensor_id>&t=<ts>   (omit all three for everything)
// -> { rows: [[sensor_id, ts, current, setpoint, heating], …], cursor: [r, s, t], more: bool }
async function sync(url: URL, env: Env): Promise<Response> {
  const r = Number(url.searchParams.get("r") ?? -1);
  const sid = url.searchParams.get("s") ?? "";
  const t = Number(url.searchParams.get("t") ?? -1);
  if (!Number.isInteger(r) || !Number.isInteger(t)) return json({ error: "bad cursor" }, 400);
  const results = await env.DB.prepare(
    `SELECT sensor_id, ts, current, setpoint, heating, received_at FROM reading
     WHERE (received_at, sensor_id, ts) > (?1, ?2, ?3)
     ORDER BY received_at, sensor_id, ts LIMIT ?4`,
  )
    .bind(r, sid, t, SYNC_PAGE)
    .raw<[string, number, number | null, number | null, number | null, number]>();
  const last = results.at(-1);
  return json(
    {
      rows: results.map(([s, ts, c, p, h]) => [s, ts, c, p, h]),
      cursor: last ? [last[5], last[0], last[1]] : [r, sid, t],
      more: results.length === SYNC_PAGE,
    },
    200,
    { "Cache-Control": "no-store" },
  );
}

// ---------- Meross thermostats ----------

async function pollThermostats(env: Env): Promise<void> {
  const config = merossConfig(env);
  if (!config) return;
  const readings = await readThermostats(config);
  // Each poll sees the latest report again until the valve sends a new one. Skip such repeats
  // rather than overwrite them: rewriting a row bumps its received_at, so clients would download it again.
  await storeReadings(
    env,
    readings.map((r) => ({ ...r, heating: r.heating === null ? null : Number(r.heating) })),
    { overwrite: false },
  );
}

function merossConfig(env: Env): MerossConfig | null {
  const { MEROSS_USER_ID: userId, MEROSS_KEY: key, MEROSS_BROKER: broker, MEROSS_HUB: hubUuid } = env;
  if (!userId && !key && !broker && !hubUuid) return null;
  if (!userId || !key || !broker || !hubUuid)
    throw new Error("Meross: set all of MEROSS_USER_ID, MEROSS_KEY, MEROSS_BROKER and MEROSS_HUB, or none");
  return { userId, key, broker, hubUuid };
}

// ---------- weather ----------

async function pollWeather(env: Env): Promise<void> {
  if (!env.LATITUDE || !env.LONGITUDE) throw new Error("LATITUDE and LONGITUDE secrets are not set");
  const u = new URL(env.OPEN_METEO_URL || "https://api.open-meteo.com/v1/forecast");
  u.searchParams.set("latitude", env.LATITUDE);
  u.searchParams.set("longitude", env.LONGITUDE);
  u.searchParams.set("current", "temperature_2m");
  u.searchParams.set("timeformat", "unixtime");
  const r = await fetch(u, { headers: { "User-Agent": "thermo-logger" } });
  if (!r.ok) throw new Error(`open-meteo: HTTP ${r.status}: ${await r.text()}`);
  const body = (await r.json()) as { current?: { time?: number; temperature_2m?: number } };
  const t = body.current?.time, temp = body.current?.temperature_2m;
  if (typeof t !== "number" || typeof temp !== "number") throw new Error(`open-meteo: unexpected body ${JSON.stringify(body)}`);
  await env.DB.prepare("INSERT OR IGNORE INTO reading (sensor_id, ts, current) VALUES (?1, ?2, ?3)")
    .bind(WEATHER_ID, t, temp)
    .run();
}
