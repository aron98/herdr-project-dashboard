/** The web board (§3.4), built into the engine binary. */
import { PACKAGE_NAME as CORE } from "@herdr-board/core";

export const PACKAGE_NAME = "@herdr-board/web";
export const DEPENDS_ON: readonly string[] = [CORE];

export {
  ASSETS_DIR,
  buildWebBundle,
  buildWebBundleSync,
  ICON,
  INDEX,
  indexHtml,
  MANIFEST,
  mediaType,
  STATIC_FILES,
  type WebBundle,
  type WebFile,
} from "./bundle.ts";
