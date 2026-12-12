import { describe, expect, it } from "vitest";
import { MqttClient, PacketType, type MqttOptions } from "../src/mqtt";
import { connack, connectStrings, decodePublish, fakeBroker, publish, suback, type Script } from "./fake-broker";

const options = (broker: { openSocket: MqttOptions["openSocket"] }): MqttOptions => ({
  host: "broker.example",
  port: 443,
  clientId: "app:abc",
  username: "123",
  password: "secret",
  openSocket: broker.openSocket,
});

/** A broker that accepts the login and every subscription. */
const accepting: Script = (p) => {
  if (p.type === PacketType.Connect) return [connack()];
  if (p.type === PacketType.Subscribe) return [suback((p.body[0] << 8) | p.body[1])];
  return [];
};

describe("MqttClient", () => {
  it("logs in with a 3.1.1 CONNECT carrying the client id and credentials", async () => {
    const broker = fakeBroker(accepting);
    const client = await MqttClient.connect(options(broker));

    const connect = broker.received[0];
    expect(connect.type).toBe(PacketType.Connect);
    expect([...connect.body.subarray(0, 10)]).toEqual([0, 4, 77, 81, 84, 84, 4, 0b1100_0010, 0, 30]); // "MQTT", 3.1.1, flags, 30 s
    expect(connectStrings(connect)).toEqual(["app:abc", "123", "secret"]);
    await client.disconnect();
  });

  it("reports a refused login", async () => {
    const broker = fakeBroker(() => [connack(4)]);
    await expect(MqttClient.connect(options(broker))).rejects.toThrow("bad user name or password");
  });

  it("subscribes, publishes and receives", async () => {
    const broker = fakeBroker((p) => {
      if (p.type === PacketType.Publish) {
        const { payload } = decodePublish(p);
        return [publish("/reply", `echo: ${payload}`)];
      }
      return accepting(p);
    });
    const client = await MqttClient.connect(options(broker));
    await client.subscribe("/reply");
    await client.publish("/request", "hello");

    const message = await client.receive();
    expect(message.topic).toBe("/reply");
    expect(new TextDecoder().decode(message.payload)).toBe("echo: hello");
    expect(decodePublish(broker.received.at(-1)!)).toEqual({ topic: "/request", payload: "hello" });
    await client.disconnect();
  });

  it("reassembles packets split across reads, and splits packets that share one", async () => {
    const broker = fakeBroker(accepting);
    const client = await MqttClient.connect(options(broker));
    const long = "x".repeat(300); // a two-byte remaining length
    const both = new Uint8Array([...publish("/a", long), ...publish("/b", "short")]);

    // in the background: each write waits for the client to read the previous one
    const sending = (async () => {
      for (const [from, to] of [[0, 1], [1, 200], [200, both.length]]) await broker.sendRaw(both.subarray(from, to)); // even the length is split
    })();

    const first = await client.receive();
    expect(first.topic).toBe("/a");
    expect(new TextDecoder().decode(first.payload)).toBe(long);
    expect((await client.receive()).topic).toBe("/b");
    await sending;
    await client.disconnect();
  });

  it("fails a read when the broker closes the connection", async () => {
    const broker = fakeBroker(accepting);
    const client = await MqttClient.connect(options(broker));
    await broker.hangUp();
    await expect(client.receive()).rejects.toThrow("connection closed");
  });
});
