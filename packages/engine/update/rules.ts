/**
 * What an engine and the start script that `board engine install` writes
 * agree on for a switch (spec §4.5, §4.6). Without imports, so the CLI can
 * use it cheaply.
 */

/** The variable the start script names the update rules it follows in. */
export const UPDATE_RULES_ENV = "BOARD_ENGINE_UPDATE_RULES";
/** The update rules this engine follows; a start script naming fewer predates them. */
export const UPDATE_RULES = 1;
/** The start script's name, next to the binary. */
export const START_SCRIPT_NAME = "board-engine-start";
/** The start script's terminal during a switch, and its label. */
export const UPDATE_TERMINAL_NAME = "board-update";
export const UPDATE_LABEL = "board.update";
