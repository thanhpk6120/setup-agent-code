/** @jsxImportSource @opentui/solid */
// OpenCode TUI HUD row: live Review Gate progress with a per-second elapsed timer.
// Slot mounting, file polling and formatting live in ./live-core.mjs (shared with tests);
// this file only supplies the JSX renderer.
// Polls `<tmp>/opencode-review-gate-live-<workspaceHash>.json` written by review-gate-run.mjs
// (same file-polling + 1s ticker technique as the OMP hud-activity extension).
import { Plugin } from "@opencode/plugin/tui";
import { mountHudSlot } from "./live-core.mjs";

export default Plugin.define({
  id: "hud-activity",
  setup(context: unknown) {
    return mountHudSlot(context, (text: string) => <text>{text}</text>);
  },
});
