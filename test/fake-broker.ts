// An in-memory stand-in for an MQTT broker: a socket for MqttClient whose other end is a script.

import { PacketReader, PacketType, type Packet, type SocketLike } from "../src/mqtt";

/** Answers one client packet with zero or more raw packets. */
export type Script = (packet: Packet) => Uint8Array[] | Promise<Uint8Array[]>;

export interface FakeBroker {
  /** Pass as MqttOptions.openSocket. */
  openSocket: () => SocketLike;
  /** Every packet the client sent, in order. */
  received: Packet[];
  /** Pushes raw bytes to the client, e.g. a packet split across reads. */
  sendRaw(bytes: Uint8Array): Promise<void>;
  /** Closes the connection from the broker's side. */
  hangUp(): Promise<void>;
}

export function fakeBroker(script: Script): FakeBroker {
  const toBroker = new TransformStream<Uint8Array, Uint8Array>();
  const toClient = new TransformStream<Uint8Array, Uint8Array>();
  const writer = toClient.writable.getWriter();
  const received: Packet[] = [];
  const hangUp = () => writer.close().catch(() => {});

  (async () => {
    const packets = new PacketReader(toBroker.readable);
    for (;;) {
      const packet = await packets.next(); // throws once the client closes: the broker is done
      received.push(packet);
      for (const bytes of await script(packet)) await writer.write(bytes);
    }
  })().catch(() => {});

  return {
    openSocket: () => ({
      readable: toClient.readable,
      writable: toBroker.writable,
      close: hangUp,
    }),
    received,
    sendRaw: (bytes) => writer.write(bytes),
    hangUp,
  };
}

// Packet encoders, written independently of the client's so they can check it.

export const connack = (code = 0) => bytes(0x20, 2, 0, code);

export const suback = (packetId: number, code = 0) => bytes(0x90, 3, packetId >> 8, packetId & 0xff, code);

export function publish(topic: string, payload: string): Uint8Array {
  const t = new TextEncoder().encode(topic);
  const p = new TextEncoder().encode(payload);
  const body = [t.length >> 8, t.length & 0xff, ...t, ...p];
  return bytes(0x30, ...remainingLength(body.length), ...body);
}

/** The topic and payload of a PUBLISH the client sent. */
export function decodePublish(packet: Packet): { topic: string; payload: string } {
  if (packet.type !== PacketType.Publish) throw new Error(`not a PUBLISH: type ${packet.type}`);
  const length = (packet.body[0] << 8) | packet.body[1];
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  return { topic: text(packet.body.subarray(2, 2 + length)), payload: text(packet.body.subarray(2 + length)) };
}

/** Reads the length-prefixed strings at the end of a CONNECT: client id, user name, password. */
export function connectStrings(packet: Packet): string[] {
  const out: string[] = [];
  let i = 10; // after protocol name (6), level (1), flags (1) and keepalive (2)
  while (i < packet.body.length) {
    const length = (packet.body[i] << 8) | packet.body[i + 1];
    out.push(new TextDecoder().decode(packet.body.subarray(i + 2, i + 2 + length)));
    i += 2 + length;
  }
  return out;
}

const bytes = (...b: number[]) => new Uint8Array(b);

function remainingLength(n: number): number[] {
  const out: number[] = [];
  do {
    out.push((n % 128) | (n >= 128 ? 0x80 : 0));
    n = Math.floor(n / 128);
  } while (n > 0);
  return out;
}
