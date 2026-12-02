import { expect, test } from "bun:test";
import { DEPENDS_ON, PACKAGE_NAME } from "./index.ts";

test("cli package is wired up and resolves core and engine", () => {
  expect(PACKAGE_NAME).toBe("@herdr-board/cli");
  expect(DEPENDS_ON).toEqual(["@herdr-board/core", "@herdr-board/engine"]);
});
