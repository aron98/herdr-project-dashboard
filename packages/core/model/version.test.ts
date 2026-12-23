import { describe, expect, test } from "bun:test";
import {
  compareVersions,
  contractSkew,
  describeContractRange,
  engineVersionLine,
  healthContract,
  isPrerelease,
  parseContractHeader,
  parseEngineVersionLine,
  parseVersionLine,
  versionLine,
  versionOfOutput,
} from "./version.ts";

describe("the version contract (§4.6)", () => {
  test("which side is older", () => {
    const range = { contract: 3, min_contract: 2 };
    expect(contractSkew(1, range)).toBe("client_old");
    expect(contractSkew(2, range)).toBeUndefined();
    expect(contractSkew(3, range)).toBeUndefined();
    expect(contractSkew(4, range)).toBe("engine_old");
  });

  test("an engine's health from before the contract speaks 1", () => {
    expect(healthContract({})).toEqual({ contract: 1, min_contract: 1 });
    expect(healthContract({ contract: 3, min_contract: 2 })).toEqual({
      contract: 3,
      min_contract: 2,
    });
  });

  test("the Board-Contract header: none is 1; anything but a whole number ≥ 1 is invalid", () => {
    expect(parseContractHeader(null)).toBe(1);
    expect(parseContractHeader(undefined)).toBe(1);
    expect(parseContractHeader("2")).toBe(2);
    expect(parseContractHeader(" 7 ")).toBe(7);
    for (const bad of ["", "0", "-1", "01", "1.0", "two", "1e3", "9999999999"]) {
      expect(parseContractHeader(bad)).toBeUndefined();
    }
  });

  test("ranges read as one number or two", () => {
    expect(describeContractRange({ contract: 2, min_contract: 2 })).toBe("2");
    expect(describeContractRange({ contract: 3, min_contract: 1 })).toBe("1–3");
  });

  test("--version lines are written and read back", () => {
    expect(versionLine("0.13.1", 2)).toBe("0.13.1 contract 2");
    expect(engineVersionLine("0.13.1", { contract: 3, min_contract: 2 })).toBe(
      "0.13.1 contract 2-3",
    );
    expect(parseVersionLine("0.13.1 contract 2")).toEqual({
      version: "0.13.1",
      contract: 2,
      min_contract: 2,
    });
    expect(parseVersionLine("0.13.1 contract 2-3 data-format 4")).toEqual({
      version: "0.13.1",
      contract: 3,
      min_contract: 2,
    });
    // A build from before the contract prints only its version.
    expect(parseVersionLine("0.12.0")).toEqual({ version: "0.12.0", contract: 1, min_contract: 1 });
    expect(parseVersionLine("")).toBeUndefined();
    expect(parseVersionLine("0.13.1 contract x")).toBeUndefined();
    expect(parseVersionLine("0.13.1 contract 3-2")).toBeUndefined();
  });

  test("an update's --version line needs every part (Trust step 4)", () => {
    const line = engineVersionLine("0.14.0", { contract: 3, min_contract: 2 }, 4);
    const parsed = { version: "0.14.0", contract: 3, min_contract: 2, data_format: 4 };
    expect(parseEngineVersionLine(line)).toEqual(parsed);
    expect(parseEngineVersionLine(`${line} more 1`)).toEqual(parsed);
    for (const bad of [
      "",
      "0.14.0",
      "0.14.0 contract 2-3",
      "0.14.0 data-format 4",
      "0.14.0 contract 2 data-format 4",
      "0.14.0 contract 3-2 data-format 4",
      "0.14.0 contract 2-3 data-format 0",
      "0.14.0 contract 2-3 data-format 4x",
    ]) {
      expect(parseEngineVersionLine(bad)).toBeUndefined();
    }
  });

  test("the version of a binary's output", () => {
    expect(versionOfOutput("0.13.1 contract 1-1\n")).toBe("0.13.1");
    expect(versionOfOutput("0.12.0\n")).toBe("0.12.0");
    expect(versionOfOutput("(no version)")).toBe("(no version)");
    expect(versionOfOutput("")).toBe("");
  });

  test("a pre-release is a hyphen before any build metadata", () => {
    for (const v of ["0.14.0-rc.1", "0.14.0-1", "0.14.0-rc.1+b"])
      expect(isPrerelease(v)).toBe(true);
    for (const v of ["0.14.0", "0.14.0+build-1"]) expect(isPrerelease(v)).toBe(false);
  });

  test("versions compare by semver precedence", () => {
    expect(compareVersions("0.10.0", "0.5.0")).toBeGreaterThan(0);
    expect(compareVersions("0.5.0-rc1", "0.5.0")).toBeLessThan(0);
    expect(compareVersions("v1.2.3+build", "1.2.3")).toBe(0);
  });
});
