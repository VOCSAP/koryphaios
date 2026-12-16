import { expect, test } from "bun:test";
import { applyAppMenu } from "../desktop/src/main/app-menu.ts";

test("every after-apply callback runs once the menu is set, before the call returns", () => {
  const log: string[] = [];
  applyAppMenu("deck-menu", (menu) => log.push(`set ${menu}`), [() => log.push("first"), () => log.push("second")]);
  expect(log, "a window that drops the menu must do it after the menu reached it").toEqual(["set deck-menu", "first", "second"]);
});
