// Reads Meross MTS100 thermostat valves through the Meross cloud's MQTT broker.
//
// The broker carries the same {header, payload} messages the hub accepts on its local HTTP API:
// a request goes to /appliance/<hub>/subscribe, and the reply comes back on a topic of our own,
// named in header.from. Logging in to the broker needs only the account's user id and key, which
// don't change, so there is no Meross login (and no rate limit to worry about) here.
// Background and field notes: meross-experiment's CLOUD.md and PROTOCOL.md.

import { MqttClient, type MqttOptions } from "./mqtt";

export interface MerossConfig {
  userId: string;
  key: string;
  broker: string;
  hubUuid: string;
}

/** One valve report, in thermo's units. A field the report lacks a usable value for is null. */
export interface ThermostatReading {
  id: string;
  /** The valve's own report time (unix seconds), not the time we asked. */
  ts: number;
  /** Room temperature, °C. */
  current: number | null;
  /** Target temperature, °C. */
  set: number | null;
  heating: boolean | null;
}

export interface SessionOptions {
  /** How long to wait for each reply. An offline or unknown hub doesn't answer at all. */
  replyTimeoutMs?: number;
  openSocket?: MqttOptions["openSocket"];
}

const BROKER_PORT = 443;
const REPLY_TIMEOUT_MS = 10_000;

interface Message {
  header: { messageId: string; namespace: string; method: string };
  payload: unknown;
}

interface SystemAll {
  all: { digest: { hub: { subdevice: { id: string }[] } } };
}

// Typed loosely: report fields are checked before use, so a malformed report can't store garbage.
interface ValveReport {
  id?: unknown;
  online?: { status?: unknown; lastActiveTime?: unknown };
  temperature?: { room?: unknown; currentSet?: unknown; heating?: unknown };
}

interface Mts100All {
  all: (ValveReport | null)[];
}

/** The latest report of every valve on the hub that is online. */
export async function readThermostats(config: MerossConfig, options: SessionOptions = {}): Promise<ThermostatReading[]> {
  const session = await MerossSession.open(config, options);
  try {
    const system = await session.get<SystemAll>("Appliance.System.All");
    const ids = system.all.digest.hub.subdevice.map((s) => ({ id: s.id }));
    const valves = await session.get<Mts100All>("Appliance.Hub.Mts100.All", { all: ids });
    return valves.all.map(toReading).filter((r) => r !== null);
  } finally {
    await session.close();
  }
}

/** A report as a reading, or null if the valve is offline or the report has no usable id or time. */
export function toReading(report: ValveReport | null): ThermostatReading | null {
  const { id, online, temperature } = report ?? {};
  const ts = online?.lastActiveTime;
  // after a hub restart, valves read status 2 and time 0 until they check in again
  if (online?.status !== 1 || typeof id !== "string" || !id || !isPositiveInteger(ts)) return null;
  return {
    id,
    ts,
    current: tenths(temperature?.room),
    set: tenths(temperature?.currentSet),
    heating: temperature?.heating === 1 ? true : temperature?.heating === 0 ? false : null,
  };
}

const isPositiveInteger = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0;

/** Meross temperatures are integer tenths of a °C. */
const tenths = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x / 10 : null);

class MerossSession {
  private constructor(
    private readonly config: MerossConfig,
    private readonly mqtt: MqttClient,
    private readonly replyTopic: string,
    private readonly replyTimeoutMs: number,
  ) {}

  static async open(config: MerossConfig, options: SessionOptions): Promise<MerossSession> {
    // The broker allows one connection per client id, so use a fresh one: overlapping runs then can't kick each other off.
    const appId = randomHex(16);
    const mqtt = await MqttClient.connect({
      host: config.broker,
      port: BROKER_PORT,
      clientId: `app:${appId}`,
      username: config.userId,
      password: await md5(config.userId + config.key),
      openSocket: options.openSocket,
    });
    const replyTopic = `/app/${config.userId}-${appId}/subscribe`;
    try {
      await mqtt.subscribe(replyTopic);
    } catch (e) {
      mqtt.close();
      throw e;
    }
    return new MerossSession(config, mqtt, replyTopic, options.replyTimeoutMs ?? REPLY_TIMEOUT_MS);
  }

  /** Sends a GET to the hub and returns the reply's payload. */
  async get<P>(namespace: string, payload: object = {}): Promise<P> {
    const messageId = randomHex(16);
    const timestamp = Math.floor(Date.now() / 1000);
    const request = {
      header: {
        messageId,
        namespace,
        method: "GET",
        payloadVersion: 1,
        from: this.replyTopic,
        timestamp,
        sign: await md5(messageId + this.config.key + timestamp),
      },
      payload,
    };
    await this.mqtt.publish(`/appliance/${this.config.hubUuid}/subscribe`, JSON.stringify(request));

    const reply = await withTimeout(this.replyTo(messageId), this.replyTimeoutMs, () => {
      this.mqtt.close(); // unblocks the pending read
      return new Error(`Meross: no reply to ${namespace} from hub ${this.config.hubUuid} (offline?)`);
    });
    if (reply.header.method !== "GETACK")
      throw new Error(`Meross: ${namespace} failed: ${reply.header.method} ${JSON.stringify(reply.payload)}`);
    return reply.payload as P;
  }

  close(): Promise<void> {
    return this.mqtt.disconnect();
  }

  private async replyTo(messageId: string): Promise<Message> {
    for (;;) {
      const { topic, payload } = await this.mqtt.receive();
      if (topic !== this.replyTopic) continue;
      const message = parseMessage(payload);
      if (message?.header?.messageId === messageId) return message as Message;
    }
  }
}

/** A message, or null if it isn't JSON. Its shape is checked by whoever uses it. */
function parseMessage(payload: Uint8Array): Partial<Message> | null {
  try {
    return JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return null;
  }
}

async function md5(s: string): Promise<string> {
  // MD5 is a Workers extension to WebCrypto; Meross uses it for both the broker password and message signatures
  const digest = await crypto.subtle.digest("MD5", new TextEncoder().encode(s));
  return hex(new Uint8Array(digest));
}

const randomHex = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)));

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  promise.catch(() => {}); // after a timeout it may still reject; that's expected, not unhandled
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
