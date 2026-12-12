import { describe, expect, it } from "vitest";
import { readThermostats, toReading, type MerossConfig } from "../src/meross";
import { PacketType } from "../src/mqtt";
import { connack, connectStrings, decodePublish, fakeBroker, publish, suback } from "./fake-broker";

const config: MerossConfig = { userId: "976700", key: "k3y", broker: "mqtt.example", hubUuid: "hub1" };

const md5 = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("MD5", new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const valve = (id: string, room: number, currentSet: number, heating: number, lastActiveTime: number, status = 1) => ({
  id,
  online: { status, lastActiveTime },
  temperature: { room, currentSet, heating, comfort: 235 },
});

type Reply = { method?: string; payload: unknown } | "ignore";

/** A broker with a hub behind it that answers GETs by namespace. */
function fakeHub(answer: (namespace: string) => Reply, extraBefore: (replyTopic: string) => Uint8Array[] = () => []) {
  const requests: { topic: string; message: any }[] = [];
  const broker = fakeBroker((p) => {
    if (p.type === PacketType.Connect) return [connack()];
    if (p.type === PacketType.Subscribe) return [suback((p.body[0] << 8) | p.body[1])];
    if (p.type !== PacketType.Publish) return [];
    const { topic, payload } = decodePublish(p);
    const message = JSON.parse(payload);
    requests.push({ topic, message });
    const reply = answer(message.header.namespace);
    if (reply === "ignore") return [];
    const header = { ...message.header, method: reply.method ?? "GETACK" };
    return [...extraBefore(message.header.from), publish(message.header.from, JSON.stringify({ header, payload: reply.payload }))];
  });
  return { broker, requests };
}

const healthyHub = (namespace: string): Reply =>
  namespace === "Appliance.System.All"
    ? { payload: { all: { digest: { hub: { subdevice: [{ id: "0100A83A" }, { id: "0100B6BA" }] } } } } }
    : {
        payload: {
          all: [valve("0100A83A", 205, 155, 0, 1797078025), valve("0100B6BA", 195, 175, 1, 1797077979)],
        },
      };

describe("readThermostats", () => {
  it("logs in, asks the hub for its valves and converts their reports", async () => {
    const { broker, requests } = fakeHub(healthyHub);

    const readings = await readThermostats(config, { openSocket: broker.openSocket });

    expect(readings).toEqual([
      { id: "0100A83A", ts: 1797078025, current: 20.5, set: 15.5, heating: false },
      { id: "0100B6BA", ts: 1797077979, current: 19.5, set: 17.5, heating: true },
    ]);
    const [clientId, username, password] = connectStrings(broker.received[0]);
    expect(clientId).toMatch(/^app:[0-9a-f]{32}$/);
    expect(username).toBe("976700");
    expect(password).toBe(await md5("976700k3y"));

    expect(requests.map((r) => [r.topic, r.message.header.namespace])).toEqual([
      ["/appliance/hub1/subscribe", "Appliance.System.All"],
      ["/appliance/hub1/subscribe", "Appliance.Hub.Mts100.All"],
    ]);
    expect(requests[1].message.payload).toEqual({ all: [{ id: "0100A83A" }, { id: "0100B6BA" }] });
    for (const { message } of requests) {
      const { messageId, timestamp, sign, from, method } = message.header;
      expect(method).toBe("GET");
      expect(from).toBe(`/app/976700-${clientId.slice(4)}/subscribe`);
      expect(sign).toBe(await md5(messageId + "k3y" + timestamp));
    }
  });

  it("skips other traffic and malformed messages while waiting for the reply", async () => {
    const { broker } = fakeHub(healthyHub, (replyTopic) => [
      publish(replyTopic, "not json"),
      publish(replyTopic, JSON.stringify({ header: { messageId: "someone else's" }, payload: {} })),
      publish("/app/976700/subscribe", "{}"),
    ]);
    const readings = await readThermostats(config, { openSocket: broker.openSocket });
    expect(readings).toHaveLength(2);
  });

  it("fails when the hub answers with an error", async () => {
    const { broker } = fakeHub((ns) =>
      ns === "Appliance.System.All" ? healthyHub(ns) : { method: "ERROR", payload: { error: { code: 5000 } } },
    );
    await expect(readThermostats(config, { openSocket: broker.openSocket })).rejects.toThrow(
      'Appliance.Hub.Mts100.All failed: ERROR {"error":{"code":5000}}',
    );
  });

  it("gives up when the hub doesn't answer", async () => {
    const { broker } = fakeHub(() => "ignore");
    await expect(readThermostats(config, { openSocket: broker.openSocket, replyTimeoutMs: 50 })).rejects.toThrow(
      "no reply to Appliance.System.All from hub hub1",
    );
  });
});

describe("toReading", () => {
  it("skips offline valves, and valves without an id or a report time", () => {
    expect(toReading(valve("a", 200, 150, 0, 1797078025, 2))).toBeNull(); // offline
    expect(toReading(valve("a", 200, 150, 0, 0))).toBeNull(); // hub just restarted, valve hasn't checked in
    expect(toReading({ ...valve("a", 200, 150, 0, 1797078025), id: 7 })).toBeNull();
    expect(toReading({ online: { status: 1, lastActiveTime: "soon" } })).toBeNull();
    expect(toReading(null)).toBeNull();
  });

  it("nulls fields without a usable value instead of storing garbage", () => {
    expect(toReading({ id: "a", online: { status: 1, lastActiveTime: 1797078025 } })).toEqual({
      id: "a",
      ts: 1797078025,
      current: null,
      set: null,
      heating: null,
    });
    expect(
      toReading({
        id: "a",
        online: { status: 1, lastActiveTime: 1797078025 },
        temperature: { room: "warm", currentSet: Number.NaN, heating: 2 },
      }),
    ).toMatchObject({ current: null, set: null, heating: null });
  });
});
