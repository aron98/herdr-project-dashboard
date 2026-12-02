/** The `board` command. */
import { PACKAGE_NAME as CORE } from "@herdr-board/core";
import { PACKAGE_NAME as ENGINE } from "@herdr-board/engine";

export const PACKAGE_NAME = "@herdr-board/cli";
export const DEPENDS_ON: readonly string[] = [CORE, ENGINE];
