import { expect, test } from "bun:test";
import { DEPENDS_ON, PACKAGE_NAME } from "./index.ts";

test("engine package is wired up and resolves core", () => {
  expect(PACKAGE_NAME).toBe("@herdr-board/engine");
  expect(DEPENDS_ON).toEqual(["@herdr-board/core"]);
});
