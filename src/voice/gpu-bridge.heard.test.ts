// feedAudio's `onHeard`: the sidecar handles commands in order, so its answer to a ping
// sent after a frame comes after every event that frame caused.
import { afterEach, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { createGPUBridge, type GPUBridge } from "./gpu-bridge.js";

let server: WebSocketServer | undefined;
let bridge: GPUBridge | undefined;
afterEach(() => { bridge?.close(); server?.close(); });

it("runs onHeard after the events of the audio before it", async () => {
  server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise((r) => server!.once("listening", r));
  server.on("connection", (ws: WebSocket) => {
    const say = (msg: object) => ws.send(JSON.stringify(msg));
    ws.on("message", (raw) => {
      const { cmd } = JSON.parse(raw.toString()) as { cmd: string };
      if (cmd === "init") say({ type: "ready", gpu: "test" });
      if (cmd === "audio") say({ type: "final", text: "hi", ms: 1 });
      if (cmd === "ping") say({ type: "pong" });
    });
  });
  const seen: string[] = [];
  bridge = createGPUBridge({ onFinal: (text) => { seen.push(text); } }, (server.address() as AddressInfo).port);
  await bridge.ready();
  bridge.feedAudio(new Int16Array(320));
  await new Promise<void>((resolve) => {
    bridge!.feedAudio(new Int16Array(320), () => { seen.push("heard"); resolve(); });
  });
  expect(seen).toEqual(["hi", "hi", "heard"]);
});
