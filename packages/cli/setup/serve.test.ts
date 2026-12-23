/** What a port of the machine serves, from `tailscale serve status --json` (§4.7). */
import { describe, expect, test } from "bun:test";
import { portState, type ServeConfig } from "./serve.ts";

const NAME = "homelab.tailnet.example";
const TARGET = "http://127.0.0.1:7317";
const web = (proxy: string, port = 443, host = NAME): ServeConfig => ({
  TCP: { [port]: { HTTPS: true } },
  Web: { [`${host}:${port}`]: { Handlers: { "/": { Proxy: proxy } } } },
});

describe("portState", () => {
  const cases: [string, ServeConfig | null, string][] = [
    ["nothing served", null, "free"],
    ["an empty config", {}, "free"],
    ["another port only", web("http://127.0.0.1:3000", 8443), "free"],
    ["the engine", web(TARGET), "ours"],
    ["the engine, as localhost", web("http://localhost:7317/"), "ours"],
    ["something else", web("http://127.0.0.1:3000"), "taken"],
    ["another path of the engine", web(`${TARGET}/v1`), "taken"],
    ["another name of the machine", web(TARGET, 443, "old.tailnet.example"), "taken"],
    ["raw TCP", { TCP: { "443": {} } }, "taken"],
    [
      "a folder under a path only",
      { TCP: { "443": { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { "/files": {} } } } },
      "taken",
    ],
    ["one in the foreground", { Foreground: { s1: web(TARGET) } }, "taken"],
    [
      "the engine through Funnel",
      { ...web(TARGET), AllowFunnel: { [`${NAME}:443`]: true } },
      "funnel",
    ],
    [
      "Funnel in the foreground",
      { Foreground: { s1: { ...web(TARGET), AllowFunnel: { [`${NAME}:443`]: true } } } },
      "funnel",
    ],
    [
      "Funnel on another port",
      { ...web(TARGET), AllowFunnel: { [`${NAME}:8443`]: true, [`${NAME}:443`]: false } },
      "ours",
    ],
  ];
  test.each(cases)("%s", (_, config, state) => {
    expect(portState(config, NAME, 443, TARGET)).toBe(state as ReturnType<typeof portState>);
  });
});
