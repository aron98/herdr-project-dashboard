import { expect, test } from "bun:test";
import { PACKAGE_NAME } from "./index.ts";

test("core package is wired up", () => {
  expect(PACKAGE_NAME).toBe("@herdr-board/core");
});
