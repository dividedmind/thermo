// A minimal MQTT 3.1.1 client over a Workers TCP socket, for short request/response sessions:
// connect, subscribe, publish, read the next message, disconnect. QoS 0 only, no keepalive pings,
// no reconnects. A session is expected to last seconds, well within the keepalive interval.

import { connect } from "cloudflare:sockets";

/** The parts of a Workers socket the client uses. */
export type SocketLike = Pick<Socket, "readable" | "writable" | "close">;

export interface MqttOptions {
  host: string;
  port: number;
  clientId: string;
  username: string;
  password: string;
  /** Seconds. The broker drops a client that is silent for 1.5× this long. */
  keepAlive?: number;
  /** Opens the TLS connection; replaceable for tests. */
  openSocket?: (host: string, port: number) => SocketLike;
}

export interface MqttMessage {
  topic: string;
  payload: Uint8Array;
}

export const enum PacketType {
  Connect = 1,
  ConnAck = 2,
  Publish = 3,
  PubAck = 4,
  Subscribe = 8,
  SubAck = 9,
  Disconnect = 14,
}

export interface Packet {
  type: PacketType;
  flags: number;
  body: Uint8Array;
}

const CONNACK_ERRORS = [
  "",
  "unacceptable protocol version",
  "client id rejected",
  "server unavailable",
  "bad user name or password",
  "not authorized",
];

export class MqttClient {
  private nextPacketId = 1;

  private constructor(
    private readonly socket: SocketLike,
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>,
    private readonly packets: PacketReader,
  ) {}

  /** Opens a TLS connection and logs in. Rejects if the broker refuses the login. */
  static async connect(opts: MqttOptions): Promise<MqttClient> {
    const socket = (opts.openSocket ?? openTls)(opts.host, opts.port);
    const client = new MqttClient(socket, socket.writable.getWriter(), new PacketReader(socket.readable));
    try {
      await client.send(PacketType.Connect, 0, [
        str("MQTT"),
        new Uint8Array([4, 0b1100_0010]), // protocol level 4 (3.1.1); flags: user name, password, clean session
        u16(opts.keepAlive ?? 30),
        str(opts.clientId),
        str(opts.username),
        str(opts.password),
      ]);
      const ack = await client.packets.next();
      if (ack.type !== PacketType.ConnAck) throw new Error(`MQTT: expected CONNACK, got packet type ${ack.type}`);
      const code = ack.body[1];
      if (code !== 0) throw new Error(`MQTT: connection refused: ${CONNACK_ERRORS[code] ?? `code ${code}`}`);
      return client;
    } catch (e) {
      client.close();
      throw e;
    }
  }

  /** Subscribes to topics at QoS 0 and waits for the broker to confirm. */
  async subscribe(...topics: string[]): Promise<void> {
    const id = this.packetId();
    await this.send(PacketType.Subscribe, 0b0010, [u16(id), ...topics.flatMap((t) => [str(t), new Uint8Array([0])])]);
    // the broker may deliver messages before the SUBACK; for our sessions nothing is expected yet
    for (;;) {
      const p = await this.packets.next();
      if (p.type !== PacketType.SubAck) continue;
      if (p.body.subarray(2).some((code) => code === 0x80)) throw new Error(`MQTT: subscription refused: ${topics}`);
      return;
    }
  }

  async publish(topic: string, payload: string): Promise<void> {
    await this.send(PacketType.Publish, 0, [str(topic), encoder.encode(payload)]);
  }

  /** The next message on any subscribed topic. */
  async receive(): Promise<MqttMessage> {
    for (;;) {
      const p = await this.packets.next();
      if (p.type !== PacketType.Publish) continue;
      const qos = (p.flags >> 1) & 3;
      const topicLength = (p.body[0] << 8) | p.body[1];
      const topic = decoder.decode(p.body.subarray(2, 2 + topicLength));
      let rest = p.body.subarray(2 + topicLength);
      if (qos > 0) {
        // we subscribe at QoS 0, so this shouldn't happen; acknowledge anyway so the broker doesn't resend
        await this.send(PacketType.PubAck, 0, [rest.subarray(0, 2)]);
        rest = rest.subarray(2);
      }
      return { topic, payload: rest };
    }
  }

  /** Disconnects politely if possible. Safe to call more than once. */
  async disconnect(): Promise<void> {
    await this.send(PacketType.Disconnect, 0, []).catch(() => {});
    this.close();
  }

  close(): void {
    this.socket.close().catch(() => {});
  }

  private packetId(): number {
    const id = this.nextPacketId;
    this.nextPacketId = (id % 0xffff) + 1;
    return id;
  }

  private send(type: PacketType, flags: number, parts: Uint8Array[]): Promise<void> {
    const body = concat(parts);
    return this.writer.write(concat([new Uint8Array([(type << 4) | flags]), varint(body.length), body]));
  }
}

/** Splits a byte stream into MQTT packets. */
export class PacketReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer: Uint8Array = new Uint8Array(0);

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async next(): Promise<Packet> {
    for (;;) {
      const packet = this.parse();
      if (packet) return packet;
      const { value, done } = await this.reader.read();
      if (done) throw new Error("MQTT: connection closed by the broker");
      this.buffer = concat([this.buffer, value]);
    }
  }

  /** Takes one complete packet off the buffer, or returns null if it hasn't all arrived. */
  private parse(): Packet | null {
    const b = this.buffer;
    let length = 0;
    for (let i = 1; i <= 4; i++) {
      if (i >= b.length) return null;
      length += (b[i] & 0x7f) << (7 * (i - 1));
      if (b[i] & 0x80) continue;
      const end = i + 1 + length;
      if (b.length < end) return null;
      this.buffer = b.subarray(end);
      return { type: b[0] >> 4, flags: b[0] & 0x0f, body: b.subarray(i + 1, end) };
    }
    throw new Error("MQTT: malformed packet length");
  }
}

const openTls = (host: string, port: number) => connect({ hostname: host, port }, { secureTransport: "on", allowHalfOpen: false });

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const u16 = (n: number) => new Uint8Array([n >> 8, n & 0xff]);

/** A length-prefixed UTF-8 string. */
const str = (s: string) => {
  const bytes = encoder.encode(s);
  return concat([u16(bytes.length), bytes]);
};

/** MQTT's "remaining length": 7 bits per byte, least significant first. */
function varint(n: number): Uint8Array {
  const out: number[] = [];
  do {
    const byte = n & 0x7f;
    n >>= 7;
    out.push(n > 0 ? byte | 0x80 : byte);
  } while (n > 0);
  return new Uint8Array(out);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}
