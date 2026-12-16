// What the companion page shows over the Deck when its link is not up, styled by
// the real stylesheet so the revoked screen is judged on computed values.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as sharedCompanion from "../desktop/src/shared/companion.ts";
import type { Root } from "../desktop/tests-support/react-test-harness";
import { mockStore, storeMockStubs } from "./_store-mock";

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

mock.module("@shared/companion", () => sharedCompanion);

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

const fakeUseDeck = create<{ dict: Record<string, string>; remote: boolean; remoteLink: string }>(() => ({
  dict: {},
  remote: true,
  remoteLink: "connected",
}));
mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const { RemoteLinkOverlay } = await import("../desktop/src/renderer/src/components/RemoteLinkOverlay");

const sheet = document.createElement("style");
sheet.textContent = readFileSync(join(import.meta.dir, "..", "desktop", "src", "renderer", "src", "styles.css"), "utf8");
document.head.appendChild(sheet);
document.documentElement.setAttribute("data-theme", "dark");

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

async function show(remoteLink: string) {
  fakeUseDeck.setState({ remoteLink });
  const el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
  await act(async () => root!.render(React.createElement(RemoteLinkOverlay)));
  const overlay = el.querySelector<HTMLElement>(".remote-overlay")!;
  return {
    title: el.querySelector("h2")?.textContent ?? "",
    hint: el.querySelector("p")?.textContent ?? "",
    buttons: el.querySelectorAll("button").length,
    blur: getComputedStyle(overlay).backdropFilter,
    background: getComputedStyle(overlay).background,
  };
}

test("a revoked device reads so, is offered no retry, and sees nothing of the Deck behind", async () => {
  const shown = await show("revoked");
  expect(shown.title).toBe("companion.revoked");
  expect(shown.hint).toBe("companion.revokedHint");
  expect(shown.buttons, "retrying cannot bring a revoked device back").toBe(0);
  expect(shown.blur, "no blurred picture of the Deck").toBe("none");
  expect(shown.background, "the background is the opaque theme colour").toBe("#181818");
});

test("a lost host keeps its retry and the translucent curtain", async () => {
  const shown = await show("disconnected");
  expect(shown.title).toBe("companion.hostGone");
  expect(shown.hint).toBe("companion.hostGoneHint");
  expect(shown.buttons).toBe(1);
  expect(shown.blur).toBe("blur(3px)");
});
