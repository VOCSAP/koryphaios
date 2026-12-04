import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();

afterAll(async () => {
  await GlobalRegistrator.unregister();
});

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Root } from "../desktop/tests-support/react-test-harness";
import { mockStore, storeMockStubs } from "./_store-mock";
import type { AppConfig, SessionSkillSettings } from "../desktop/src/shared/types.ts";
import { DEFAULT_CONFIG } from "../desktop/src/main/store-defaults.ts";

const { act, React, createRoot, create } = await import("../desktop/tests-support/react-test-harness");

for (const name of ["models", "palette", "spawn-cap-limits", "link-policy", "graph", "ttsr-types", "broker-panel", "context-thresholds"]) {
  const real = await import(`../desktop/src/shared/${name}.ts`);
  mock.module(`@shared/${name}`, () => real);
}

interface FakeDeckState {
  config: AppConfig;
  dict: Record<string, string>;
  availableLocales: string[];
  pickContextPrompt: boolean;
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
  openSettings: () => void;
  setPickContextPrompt: (value: boolean) => void;
}

let updateConfigCalls: Array<Partial<AppConfig>> = [];
let reportedErrors: Array<[string, string]> = [];
type ModOffer = string | { name: string; globallyActive: boolean };

let listModsImpl: () => Promise<ModOffer[]> = () => Promise.resolve([]);
type ThalposStatusReply = { usable: true; maxHours: number } | { usable: false; reason: string };
const THALPOS_USABLE: ThalposStatusReply = { usable: true, maxHours: 12 };
let thalposStatusImpl: () => Promise<ThalposStatusReply> = () => Promise.resolve(THALPOS_USABLE);
const KORY_STORAGE = { mode: "kory", instructions: "" } as const;
const NO_COMMANDS: SessionSkillSettings["commands"] = { start: [], end: [], stop: [] };
const NO_SKILLS: SessionSkillSettings = { version: 3, addendum: { start: "", end: "", stop: "" }, storage: KORY_STORAGE, commands: NO_COMMANDS };
let getSkillsImpl: () => Promise<SessionSkillSettings> = () => Promise.resolve(NO_SKILLS);
let setSkillsImpl: (value: SessionSkillSettings) => Promise<SessionSkillSettings> = (value) => Promise.resolve(value);
let setSkillsCalls: SessionSkillSettings[] = [];

function deckState(enabledMods: unknown): FakeDeckState {
  return {
    config: { ...DEFAULT_CONFIG, enabledMods: enabledMods as AppConfig["enabledMods"] },
    dict: {},
    availableLocales: [],
    pickContextPrompt: true,
    updateConfig: (patch) => {
      updateConfigCalls.push(patch);
      return Promise.resolve();
    },
    openSettings: () => {},
    setPickContextPrompt: () => {},
  };
}

const fakeUseDeck = create<FakeDeckState>(() => deckState(DEFAULT_CONFIG.enabledMods));
mockStore({ useDeck: fakeUseDeck, ...storeMockStubs });

const rendererDep = join(resolve(import.meta.dir, ".."), "desktop", "node_modules", "qrcode-generator");
if (!existsSync(rendererDep)) throw new Error(`SettingsView imports NotificationChannels, which needs ${rendererDep}: run npm install in desktop/ first`);

const { SettingsView } = await import("../desktop/src/renderer/src/components/SettingsView.tsx");

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  updateConfigCalls = [];
  reportedErrors = [];
  listModsImpl = () => Promise.resolve([]);
  thalposStatusImpl = () => Promise.resolve(THALPOS_USABLE);
  getSkillsImpl = () => Promise.resolve(NO_SKILLS);
  setSkillsImpl = (value) => Promise.resolve(value);
  setSkillsCalls = [];
  (globalThis as unknown as { window: { api: Record<string, unknown> } }).window.api = {
    listMods: () => listModsImpl(),
    getThalposStatus: () => thalposStatusImpl(),
    getSessionSkills: () => getSkillsImpl(),
    setSessionSkills: (value: SessionSkillSettings) => {
      setSkillsCalls.push(value);
      return setSkillsImpl(value);
    },
    getLaunchConfig: () => Promise.resolve({ launchCommand: "", presets: [], models: [], worktreeInit: undefined }),
    modelCatalogs: () => Promise.resolve([]),
    onModelsChanged: () => () => {},
    approvalChannels: () => Promise.resolve([]),
    reportError: (scope: string, msg: string) => {
      reportedErrors.push([scope, msg]);
    },
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function mount(enabledMods: unknown, offered: ModOffer[]): Promise<void> {
  fakeUseDeck.setState(deckState(enabledMods), true);
  listModsImpl = () => Promise.resolve(offered.map((mod) => typeof mod === "string" ? { name: mod, globallyActive: false } : mod));
  await act(async () => {
    root.render(React.createElement(SettingsView));
    await Promise.resolve();
    await Promise.resolve();
  });
}

function modCheckbox(name: string): HTMLInputElement | undefined {
  const label = [...container.querySelectorAll("label.field-check")].find((l) => l.textContent === name);
  return label?.querySelector("input[type=checkbox]") as HTMLInputElement | undefined;
}

async function click(box: HTMLInputElement): Promise<void> {
  await act(async () => {
    box.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    await Promise.resolve();
  });
}

test("terminal copy normalization is enabled by default and can be disabled", async () => {
  await mount(DEFAULT_CONFIG.enabledMods, []);
  const checkbox = modCheckbox("settings.normalizeTerminalCopy");

  expect(checkbox, "the copy normalization switch must be visible").not.toBeUndefined();
  expect(checkbox!.checked).toBe(true);
  await click(checkbox!);
  expect(updateConfigCalls).toEqual([{ normalizeTerminalCopy: false }]);
});

test("the notification sound switch follows the stored choice and saves its opposite", async () => {
  await mount(DEFAULT_CONFIG.enabledMods, []);
  const checkbox = modCheckbox("settings.notifySound");

  expect(checkbox, "the notification sound switch must be visible").not.toBeUndefined();
  expect(checkbox!.checked, "on by default").toBe(true);
  await click(checkbox!);
  expect(updateConfigCalls).toEqual([{ notifySound: false }]);

  await act(async () => {
    fakeUseDeck.setState({ config: { ...DEFAULT_CONFIG, notifySound: false } });
    await Promise.resolve();
  });
  expect(modCheckbox("settings.notifySound")!.checked, "a stored off reads unticked").toBe(false);
  await click(modCheckbox("settings.notifySound")!);
  expect(updateConfigCalls.at(-1)).toEqual({ notifySound: true });
});

test("the appearance page shows the stored look of the row counts and saves the other one", async () => {
  await mount(DEFAULT_CONFIG.enabledMods, []);
  const item = [...container.querySelectorAll(".settings-tree-item")].find((b) => b.textContent === "settings.catAppearance");
  await act(async () => {
    (item as HTMLButtonElement).click();
  });
  const select = () =>
    [...container.querySelectorAll("label.field")].find((l) => l.querySelector("span")?.textContent === "settings.countBadgeStyle")
      ?.querySelector("select") as HTMLSelectElement | undefined;
  expect(select(), "the count look must be offered under Appearance").not.toBeUndefined();
  expect(select()!.value, "the tinted glyph is the default").toBe("glyph");
  expect([...select()!.options].map((o) => o.value)).toEqual(["glyph", "pill"]);
  await act(async () => {
    select()!.value = "pill";
    select()!.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(updateConfigCalls).toEqual([{ countBadgeStyle: "pill" }]);
  await act(async () => {
    fakeUseDeck.setState({ config: { ...DEFAULT_CONFIG, countBadgeStyle: "pill" } });
  });
  expect(select()!.value, "a stored pill reads back as pill").toBe("pill");
});

test("with the default configuration every offered mod is shown unchecked", async () => {
  await mount(DEFAULT_CONFIG.enabledMods, ["alpha", "beta"]);
  expect(modCheckbox("alpha"), "alpha must be offered as a switch").not.toBeUndefined();
  expect(modCheckbox("alpha")!.checked, "no mod may read as enabled without an operator gesture").toBe(false);
  expect(modCheckbox("beta")!.checked, "no mod may read as enabled without an operator gesture").toBe(false);
});

test("a globally active mod disables only its activation switch", async () => {
  await mount({}, [
    { name: "prosopon", globallyActive: true },
    { name: "mitos", globallyActive: false }
  ]);

  const globallyActive = modCheckbox("prosopon");
  const deckManaged = modCheckbox("mitos");
  expect(globallyActive, "the globally active mod must remain identifiable in settings").not.toBeUndefined();
  expect(globallyActive!.disabled, "a global plugin must own its activation state").toBe(true);
  expect(globallyActive!.title).toBe("settings.enabledModGlobalHelp");
  expect(deckManaged!.disabled, "an inactive global plugin remains controlled by the Deck").toBe(false);
});

test("a mod stored as true reads as checked and its neighbour stays unchecked", async () => {
  await mount({ alpha: true }, ["alpha", "beta"]);
  expect(modCheckbox("alpha")!.checked, "the stored true of alpha must show as on").toBe(true);
  expect(modCheckbox("beta")!.checked, "beta has no stored value and must show as off").toBe(false);
});

test("truthy non-boolean values never read as checked", async () => {
  await mount({ alpha: "true", beta: 1, gamma: {}, delta: [true] }, ["alpha", "beta", "gamma", "delta"]);
  for (const name of ["alpha", "beta", "gamma", "delta"]) {
    expect(modCheckbox(name)!.checked, `${name} holds a truthy value that is not the boolean true`).toBe(false);
  }
});

test("a stored mod absent from the offered list is not rendered", async () => {
  await mount({ alpha: true, ghost: true }, ["alpha"]);
  expect(modCheckbox("ghost"), "a name outside the lock must not become a switch").toBeUndefined();
  expect(modCheckbox("alpha")!.checked).toBe(true);
});

test.each([
  ["null", null],
  ["undefined", undefined],
  ["a string", "alpha"],
  ["an array", [true]],
  ["a number", 7],
] as Array<[string, unknown]>)("enabledMods holding %s renders every offered mod unchecked", async (_label, hostile) => {
  await mount(hostile, ["alpha", "beta"]);
  expect(modCheckbox("alpha")?.checked, `enabledMods=${JSON.stringify(hostile)} must still render alpha as off`).toBe(false);
  expect(modCheckbox("beta")?.checked, `enabledMods=${JSON.stringify(hostile)} must still render beta as off`).toBe(false);
});

test.each([
  ["enabling alpha", "alpha", { alpha: false, beta: false, gamma: true, ghost: true }],
  ["disabling gamma", "gamma", { alpha: false, beta: true, gamma: true, ghost: true }],
] as Array<[string, string, Record<string, boolean>]>)(
  "%s writes enabledMods once and changes only that entry",
  async (_label, clicked, before) => {
    await mount(before, ["alpha", "beta", "gamma"]);
    await click(modCheckbox(clicked)!);
    expect(updateConfigCalls.length, "one click is one config write").toBe(1);
    expect(
      updateConfigCalls[0],
      `the write must keep every other entry and flip only ${clicked}`
    ).toEqual({ enabledMods: { ...before, [clicked]: !before[clicked] } });
  }
);

test.each([
  ["a string", "abc"],
  ["null", null],
  ["an array", [true, false]],
] as Array<[string, unknown]>)("a click over an enabledMods holding %s writes a record carrying only the clicked entry", async (_label, hostile) => {
  await mount(hostile, ["alpha"]);
  await click(modCheckbox("alpha")!);
  expect(updateConfigCalls, `the corrupt value ${JSON.stringify(hostile)} must not be spread into the written record`).toEqual([
    { enabledMods: { alpha: true } },
  ]);
});

interface DeferredWrite {
  patch: Partial<AppConfig>;
  apply: () => void;
  refuse: () => void;
}

async function deferConfigWrites(): Promise<DeferredWrite[]> {
  const writes: DeferredWrite[] = [];
  await act(async () => {
    fakeUseDeck.setState({
      updateConfig: (patch) =>
        new Promise<void>((resolve) => {
          writes.push({
            patch,
            apply: () => {
              fakeUseDeck.setState((state) => ({ config: { ...state.config, ...patch } }));
              resolve();
            },
            refuse: () => resolve(),
          });
        }),
    });
  });
  return writes;
}

async function settle(...actions: Array<() => void>): Promise<void> {
  await act(async () => {
    for (const action of actions) action();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function changeStoredMods(enabledMods: Record<string, boolean>): Promise<void> {
  await act(async () => {
    fakeUseDeck.setState((state) => ({ config: { ...state.config, enabledMods } }));
  });
}

test("two clicks made while the first config write is still unresolved both survive in the stored config", async () => {
  await mount({}, ["alpha", "beta"]);
  const writes = await deferConfigWrites();
  await click(modCheckbox("alpha")!);
  await click(modCheckbox("beta")!);
  expect(writes.length, "each click is one config write").toBe(2);
  await settle(...writes.map((write) => write.apply));
  expect(
    fakeUseDeck.getState().config.enabledMods,
    "the second write was computed from the config captured at render, so it overwrote the first choice"
  ).toEqual({ alpha: true, beta: true });
});

test("a click made after the first of two pending config writes settled still carries the second choice", async () => {
  await mount({}, ["alpha", "beta", "gamma"]);
  const writes = await deferConfigWrites();
  await click(modCheckbox("alpha")!);
  await click(modCheckbox("beta")!);
  await settle(writes[0]!.apply);
  await click(modCheckbox("gamma")!);
  await settle(...writes.slice(1).map((write) => write.apply));
  expect(
    fakeUseDeck.getState().config.enabledMods,
    "the config echo of the first write reset the requested choices, so the third write dropped the second"
  ).toEqual({ alpha: true, beta: true, gamma: true });
});

test("a config change made elsewhere after a settled write is carried by the next write", async () => {
  await mount({}, ["alpha", "beta", "gamma"]);
  const writes = await deferConfigWrites();
  await click(modCheckbox("alpha")!);
  await settle(writes[0]!.apply);
  await changeStoredMods({ alpha: true, beta: true });
  await click(modCheckbox("gamma")!);
  expect(
    writes[1]?.patch,
    "the requested choices must follow the stored config once no write is in flight, or a change made elsewhere is overwritten"
  ).toEqual({ enabledMods: { alpha: true, beta: true, gamma: true } });
});

test("a write that settles without changing the stored config leaves no hidden choice for the next click", async () => {
  await mount({}, ["alpha", "beta"]);
  const writes = await deferConfigWrites();
  await click(modCheckbox("alpha")!);
  await settle(writes[0]!.refuse);
  expect(modCheckbox("alpha")!.checked, "the refused choice is not shown as on").toBe(false);
  await click(modCheckbox("beta")!);
  expect(
    writes[1]?.patch,
    "the refused alpha is invisible on screen, so the next write must carry the visible state plus its own choice only"
  ).toEqual({ enabledMods: { beta: true } });
});

test("a write that settles after the stored config changed elsewhere resumes from the stored config", async () => {
  await mount({}, ["alpha", "beta"]);
  const writes = await deferConfigWrites();
  await click(modCheckbox("alpha")!);
  await changeStoredMods({ gamma: true });
  await settle(writes[0]!.refuse);
  await click(modCheckbox("beta")!);
  expect(
    writes[1]?.patch,
    "the choices to send must be re-read from the stored config at settlement, not from the render the click was made in"
  ).toEqual({ enabledMods: { gamma: true, beta: true } });
});

async function mountThalpos(status: () => Promise<ThalposStatusReply>, config: Partial<AppConfig> = {}): Promise<void> {
  fakeUseDeck.setState({ ...deckState({}), config: { ...DEFAULT_CONFIG, ...config } }, true);
  thalposStatusImpl = status;
  await act(async () => {
    root.render(React.createElement(SettingsView));
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

const thalposBox = (): HTMLInputElement => modCheckbox("settings.thalposAutostart")!;
const thalposHelp = (): string => thalposBox().closest("label")!.nextElementSibling!.textContent ?? "";

test("a pending thalpos status keeps the box greyed and says it is checking", async () => {
  let resolveStatus: (status: ThalposStatusReply) => void = () => {};
  const pending = new Promise<ThalposStatusReply>((resolve) => { resolveStatus = resolve; });
  await mountThalpos(() => pending);
  expect(thalposBox().disabled).toBe(true);
  expect(thalposHelp()).toBe("settings.thalposChecking");
  resolveStatus(THALPOS_USABLE);
  await flush();
  expect(thalposHelp()).toBe("settings.thalposAutostartHelp");
});

test("the thalpos box is unchecked by default and a click writes the choice when thalpos is usable", async () => {
  await mountThalpos(() => Promise.resolve(THALPOS_USABLE));
  expect(thalposBox(), "the thalpos switch must be visible").not.toBeUndefined();
  expect(thalposBox().checked).toBe(false);
  expect(thalposBox().disabled).toBe(false);
  expect(thalposHelp()).toBe("settings.thalposAutostartHelp");
  await click(thalposBox());
  expect(updateConfigCalls).toEqual([{ thalposAutostart: true }]);
});

test.each([
  ["disabled", "settings.thalposReason.disabled"],
  ["not-installed", "settings.thalposReason.not-installed"],
  ["plugin-too-old", "settings.thalposReason.plugin-too-old"],
  ["cli-too-old", "settings.thalposReason.cli-too-old"],
  ["autostart-off", "settings.thalposReason.autostart-off"],
  ["settings-unreadable", "settings.thalposReason.settings-unreadable"],
  ["installed-unreadable", "settings.thalposReason.installed-unreadable"]
])("an unusable thalpos (%s) greys the box, says why and ignores a click", async (reason, key) => {
  await mountThalpos(() => Promise.resolve({ usable: false, reason }));
  expect(thalposBox().disabled).toBe(true);
  expect(thalposHelp()).toBe(key);
  await click(thalposBox());
  expect(updateConfigCalls).toEqual([]);
});

test("a stored thalpos choice stays shown as checked while the box is greyed", async () => {
  await mountThalpos(() => Promise.resolve({ usable: false, reason: "disabled" }), { thalposAutostart: true });
  expect(thalposBox().checked).toBe(true);
  expect(thalposBox().disabled).toBe(true);
});

test("a failing thalpos status leaves the box greyed, explains the failure and traces it", async () => {
  await mountThalpos(() => Promise.reject(new Error("status unreadable")));
  expect(thalposBox().disabled).toBe(true);
  expect(thalposHelp()).toBe("settings.thalposReason.status-unavailable");
  expect(reportedErrors.filter(([scope, message]) => scope === "settings" && message.includes("status unreadable"))).toHaveLength(1);
});

test("no mod section is rendered when the lock offers nothing", async () => {
  await mount({ alpha: true }, []);
  expect(container.textContent).not.toContain("settings.enabledMods");
  expect(modCheckbox("alpha")).toBeUndefined();
});

test("a failing mods:list leaves the page rendered with no mod switch and traces the failure", async () => {
  fakeUseDeck.setState(deckState({}), true);
  listModsImpl = () => Promise.reject(new Error("lock unreadable"));
  await act(async () => {
    root.render(React.createElement(SettingsView));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(container.textContent).not.toContain("settings.enabledMods");
  expect(container.querySelector("input[type=checkbox]"), "the rest of the General page must still render").not.toBeNull();
  expect(
    reportedErrors.filter(([scope, message]) => scope === "settings" && message.includes("lock unreadable")),
    "a rejected mods:list is a failure shown to nobody unless it is traced with its cause in the settings scope"
  ).toHaveLength(1);
  expect(reportedErrors, "no other call of the page may report an error on this mount").toHaveLength(1);
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  });
}

async function openSkills(): Promise<HTMLElement> {
  await mount({}, []);
  const item = [...container.querySelectorAll(".settings-tree-item")].find((b) => b.textContent === "settings.catSkills");
  expect(item, "Settings must offer a Skills category").not.toBeUndefined();
  await act(async () => {
    (item as HTMLButtonElement).click();
  });
  await flush();
  return container.querySelector(".settings-panel") as HTMLElement;
}

function skillsRoot(panel: HTMLElement): HTMLElement {
  return panel.querySelector(".skills-settings") as HTMLElement;
}

function momentArea(panel: HTMLElement, command: string): HTMLTextAreaElement | undefined {
  const section = [...panel.querySelectorAll("section")].find(
    (s) => s.querySelector("code")?.textContent === command
  );
  return section?.querySelector("textarea") ?? undefined;
}

async function typeInto(area: HTMLTextAreaElement, text: string): Promise<void> {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (!nativeSetter) throw new Error("textarea has no native value setter");
  await act(async () => {
    nativeSetter.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function clickSave(panel: HTMLElement): Promise<void> {
  const save = panel.querySelector(".skills-actions button") as HTMLButtonElement | null;
  expect(save, "the Skills page must offer a save button").not.toBeNull();
  await act(async () => {
    save!.click();
  });
  await flush();
}

const MOMENT_COMMANDS = ["/kory-session-start", "/kory-session-end", "/kory-session-stop"] as const;

test("a skills file that cannot be read stays an invalid state with no field to type into", async () => {
  getSkillsImpl = () => Promise.reject(new Error("session-skills.json: unexpected token at line 3"));
  const panel = await openSkills();

  expect(skillsRoot(panel).dataset.state, "an unreadable file must be shown as invalid, not as loading or empty").toBe("invalid");
  expect(panel.querySelectorAll("textarea"), "an unreadable file must not fall back to empty, editable fields").toHaveLength(0);
  expect(panel.querySelector(".skills-actions"), "no save may be offered over a file nobody could read").toBeNull();
  expect(panel.querySelector("[role=alert]")?.textContent, "the cause must be visible to the operator").toContain(
    "unexpected token at line 3"
  );
  expect(
    reportedErrors.filter(([scope, message]) => scope === "settings" && message.includes("unexpected token at line 3")),
    "the failed read must be traced with its cause"
  ).toHaveLength(1);

  getSkillsImpl = () => Promise.resolve({ version: 3, addendum: { start: "S", end: "", stop: "" }, storage: KORY_STORAGE, commands: NO_COMMANDS });
  const retry = panel.querySelector(".skills-invalid button") as HTMLButtonElement;
  await act(async () => {
    retry.click();
  });
  await flush();
  expect(skillsRoot(panel).dataset.state, "a retry that reads the file must leave the invalid state").not.toBe("invalid");
  expect(momentArea(panel, "/kory-session-start")?.value).toBe("S");
});

test("a refused save keeps the typed text and shows the refusal as an error state", async () => {
  setSkillsImpl = () => Promise.reject(new Error("addendum.stop exceeds 16 KiB"));
  const panel = await openSkills();
  await typeInto(momentArea(panel, "/kory-session-stop")!, "hand the roster over");
  await clickSave(panel);

  expect(setSkillsCalls, "one click is one write").toHaveLength(1);
  expect(skillsRoot(panel).dataset.state, "a refused write must leave the page in its error state").toBe("error");
  expect(momentArea(panel, "/kory-session-stop")!.value, "the refused text must stay where the operator typed it").toBe(
    "hand the roster over"
  );
  expect(panel.querySelector("[role=alert]")?.textContent, "the refusal reason must be visible").toContain(
    "addendum.stop exceeds 16 KiB"
  );
  expect(panel.textContent, "a refused write must never read as saved").not.toContain("skills.saved");
  expect(
    (panel.querySelector(".skills-actions button") as HTMLButtonElement).disabled,
    "the operator must be able to retry the save"
  ).toBe(false);
  expect(
    reportedErrors.filter(([scope, message]) => scope === "settings" && message.includes("exceeds 16 KiB")),
    "the refused write must be traced with its cause"
  ).toHaveLength(1);
});

test("each moment shows its own stored text and saves into its own field", async () => {
  getSkillsImpl = () => Promise.resolve({ version: 3, addendum: { start: "S0", end: "E0", stop: "P0" }, storage: KORY_STORAGE, commands: NO_COMMANDS });
  const panel = await openSkills();

  expect(MOMENT_COMMANDS.map((c) => momentArea(panel, c)?.value), "each field must be seeded from its own moment").toEqual([
    "S0",
    "E0",
    "P0",
  ]);
  expect(panel.querySelectorAll("textarea"), "one text area per moment").toHaveLength(3);
  expect(
    panel.querySelectorAll("input:not([type=radio])"),
    "an empty command list offers no command row until the operator adds one"
  ).toHaveLength(0);

  await typeInto(momentArea(panel, "/kory-session-start")!, "S1");
  await typeInto(momentArea(panel, "/kory-session-end")!, "E1");
  await typeInto(momentArea(panel, "/kory-session-stop")!, "P1");
  expect(skillsRoot(panel).dataset.state).toBe("dirty");
  await clickSave(panel);

  expect(setSkillsCalls, "each moment's text must land in its own field of the one document").toEqual([
    { version: 3, addendum: { start: "S1", end: "E1", stop: "P1" }, storage: KORY_STORAGE, commands: NO_COMMANDS },
  ]);
  expect(skillsRoot(panel).dataset.state, "an accepted write must show the saved state").toBe("saved");
  expect(panel.querySelector("[role=status]")?.textContent).toContain("skills.saved");
});

test("the Skills page states its global scope, warns against secrets and marks an empty document", async () => {
  const panel = await openSkills();
  const text = panel.textContent ?? "";
  expect(text, "the scope must be stated as global to the Deck").toContain("skills.scope");
  expect(text, "the operator must be told the text enters the conversation").toContain("skills.secretTitle");
  expect(text, "an empty document must say the skills run their native protocol alone").toContain("skills.empty");
  expect(
    (panel.querySelector(".skills-actions button") as HTMLButtonElement).disabled,
    "nothing to save until the operator types"
  ).toBe(true);
  expect(storageRadio(panel, "kory").checked, "a document with Kory storage must show Kory chosen").toBe(true);
  expect(storageArea(panel), "Kory storage offers no instructions to type").toBeUndefined();
});

function storageRadio(panel: HTMLElement, mode: "kory" | "custom"): HTMLInputElement {
  const radio = panel.querySelector(`[role=radiogroup] input[type=radio][value=${mode}]`) as HTMLInputElement | null;
  expect(radio, `the handoff storage choice must offer ${mode}`).not.toBeNull();
  return radio!;
}

function storageArea(panel: HTMLElement): HTMLTextAreaElement | undefined {
  return panel.querySelector("[role=radiogroup]")?.closest("section")?.querySelector("textarea") ?? undefined;
}

async function choose(radio: HTMLInputElement): Promise<void> {
  await act(async () => {
    radio.click();
  });
}

test("custom handoff storage with blank instructions cannot be saved and says why", async () => {
  const panel = await openSkills();
  await choose(storageRadio(panel, "custom"));
  const save = panel.querySelector(".skills-actions button") as HTMLButtonElement;

  expect(storageArea(panel), "choosing custom storage must offer the instructions field").not.toBeUndefined();
  expect(save.disabled, "custom storage with no instructions must not be savable").toBe(true);
  expect(panel.querySelector(".skills-actions")?.textContent, "the refusal must say why").toContain("skills.storageEmpty");

  await typeInto(storageArea(panel)!, "   \n ");
  expect(save.disabled, "whitespace is not instructions").toBe(true);
  await clickSave(panel);
  expect(setSkillsCalls, "no write may leave for a custom storage nobody described").toHaveLength(0);

  await typeInto(storageArea(panel)!, "kleos-cli handoff dump --content <handoff>");
  expect(save.disabled, "described custom storage must become savable").toBe(false);
  await clickSave(panel);
  expect(setSkillsCalls.map((v) => v.storage)).toEqual([
    { mode: "custom", instructions: "kleos-cli handoff dump --content <handoff>" },
  ]);
});

// 5461 three-byte characters plus one ASCII byte: exactly 16384 UTF-8 bytes for 5462 characters.
const AT_LIMIT = "€".repeat(5461) + "a";
const OVER_LIMIT = AT_LIMIT + "é";

test("every skills text is accepted at exactly 16 KiB of UTF-8 and refused two bytes over, naming the field", async () => {
  expect(new TextEncoder().encode(AT_LIMIT).length).toBe(16384);
  expect(new TextEncoder().encode(OVER_LIMIT).length).toBe(16386);
  const panel = await openSkills();
  await act(async () => {
    fakeUseDeck.setState({ dict: { "skills.tooLarge": "TOO:{limit}:{fields}" } });
  });
  await choose(storageRadio(panel, "custom"));
  await typeInto(storageArea(panel)!, "kleos-cli handoff dump");
  const save = panel.querySelector(".skills-actions button") as HTMLButtonElement;
  const status = (): string => panel.querySelector(".skills-actions .skills-status")?.textContent ?? "";
  const fields: Array<[string, () => HTMLTextAreaElement, string]> = [
    ["skills.storageTitle", () => storageArea(panel)!, "kleos-cli handoff dump"],
    ...MOMENT_COMMANDS.map((c, i): [string, () => HTMLTextAreaElement, string] => [
      ["skills.startTitle", "skills.endTitle", "skills.stopTitle"][i]!,
      () => momentArea(panel, c)!,
      "",
    ]),
  ];

  for (const [title, area, rest] of fields) {
    await typeInto(area(), AT_LIMIT);
    expect(save.disabled, `${title}: exactly 16 KiB is within the limit main accepts`).toBe(false);
    expect(status(), `${title}: no size refusal at the limit`).not.toContain("TOO:");

    await typeInto(area(), OVER_LIMIT);
    expect(save.disabled, `${title}: two bytes over the limit main refuses must not be savable`).toBe(true);
    expect(status(), `${title}: the refusal must name the field and the limit`).toBe(`TOO:16:${title}`);
    expect(area().getAttribute("aria-invalid"), `${title}: the oversized field must be marked invalid`).toBe("true");
    await clickSave(panel);
    expect(setSkillsCalls, `${title}: no write may leave over the limit`).toHaveLength(0);
    await typeInto(area(), rest);
  }

  await typeInto(storageArea(panel)!, OVER_LIMIT);
  await typeInto(momentArea(panel, "/kory-session-end")!, OVER_LIMIT);
  expect(status(), "every oversized field must be named").toBe("TOO:16:skills.storageTitle, skills.endTitle");

  await typeInto(storageArea(panel)!, AT_LIMIT);
  await typeInto(momentArea(panel, "/kory-session-end")!, "");
  await clickSave(panel);
  expect(setSkillsCalls.map((v) => v.storage.instructions), "a text at the limit must leave as typed").toEqual([AT_LIMIT]);
});

test("switching the handoff storage back to Kory is a change the save keeps, with the typed text", async () => {
  const custom = { mode: "custom", instructions: "kleos-cli handoff latest" } as const;
  getSkillsImpl = () => Promise.resolve({ version: 3, addendum: { start: "S0", end: "", stop: "" }, storage: custom, commands: NO_COMMANDS });
  const panel = await openSkills();

  expect(storageRadio(panel, "custom").checked, "the stored custom mode must be shown chosen").toBe(true);
  expect(storageArea(panel)?.value).toBe("kleos-cli handoff latest");

  await choose(storageRadio(panel, "kory"));
  expect(skillsRoot(panel).dataset.state, "a mode switch alone must count as a change").toBe("dirty");
  expect(storageArea(panel), "Kory storage hides the instructions field").toBeUndefined();
  await clickSave(panel);

  expect(setSkillsCalls, "the switch must reach the one document, the addendum untouched").toEqual([
    {
      version: 3,
      addendum: { start: "S0", end: "", stop: "" },
      storage: { mode: "kory", instructions: "kleos-cli handoff latest" },
      commands: NO_COMMANDS,
    },
  ]);
  expect(skillsRoot(panel).dataset.state).toBe("saved");
  expect(storageRadio(panel, "kory").checked, "the saved mode must stay chosen after the write").toBe(true);

  await choose(storageRadio(panel, "custom"));
  expect(storageArea(panel)?.value, "the text typed for custom storage must survive a round trip through Kory").toBe(
    "kleos-cli handoff latest"
  );
});

test("a late save reply replaces untouched command lists with main's, and never a row added while it was pending", async () => {
  const stored = { start: ["/kleos-session-start"], end: ["/compact", "/note x"], stop: ["/wrap-up"] };
  getSkillsImpl = () => Promise.resolve({ version: 3, addendum: { start: "", end: "", stop: "" }, storage: KORY_STORAGE, commands: stored });
  let reply: (() => void) | null = null;
  setSkillsImpl = (value) =>
    new Promise((resolve) => {
      reply = () => resolve({ ...value, commands: { ...value.commands, start: ["/from-main"] } });
    });
  const answer = async (): Promise<void> => {
    expect(reply, "a save must be pending").not.toBeNull();
    await act(async () => {
      reply!();
    });
    reply = null;
    await flush();
  };
  const panel = await openSkills();
  const start = momentSection(panel, "/kory-session-start");
  const end = momentSection(panel, "/kory-session-end");

  await typeInto(momentArea(panel, "/kory-session-start")!, "S1");
  await clickSave(panel);
  await answer();
  expect(lineTexts(start), "an untouched list must show what main stored").toEqual(["/from-main"]);

  await typeInto(momentArea(panel, "/kory-session-end")!, "E1");
  await clickSave(panel);
  await press(addCommandButton(end));
  await typeLine(rowInput(commandRows(end)[2]!), "   ");
  await answer();

  expect(setSkillsCalls.map((v) => v.version), "the screen writes the current schema").toEqual([3, 3]);
  expect(setSkillsCalls[0]!.commands, "the first save must carry the stored lists intact").toEqual(stored);
  expect(setSkillsCalls[1]!.commands, "the next save must carry what main returned, not the first read").toEqual({
    ...stored,
    start: ["/from-main"],
  });
  expect(lineTexts(end), "a row added while the reply was pending must stay on screen").toEqual(["/compact", "/note x", "   "]);
});

function momentSection(panel: HTMLElement, command: string): HTMLElement {
  const section = [...panel.querySelectorAll("section")].find((s) => s.querySelector("code")?.textContent === command);
  expect(section, `the ${command} moment must be shown`).not.toBeUndefined();
  return section as HTMLElement;
}

function commandItems(section: HTMLElement): HTMLLIElement[] {
  return [...section.querySelectorAll(".skills-command-list > li")] as HTMLLIElement[];
}

function commandRows(section: HTMLElement): HTMLLIElement[] {
  return commandItems(section).filter((li) => !li.hasAttribute("data-native"));
}

function rowInput(row: HTMLLIElement): HTMLInputElement {
  return row.querySelector("input") as HTMLInputElement;
}

function rowButton(row: HTMLLIElement, label: string): HTMLButtonElement {
  return row.querySelector(`button[aria-label="${label}"]`) as HTMLButtonElement;
}

function addCommandButton(section: HTMLElement): HTMLButtonElement {
  return section.querySelector(".skills-command-add button") as HTMLButtonElement;
}

async function typeLine(input: HTMLInputElement, text: string): Promise<void> {
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!nativeSetter) throw new Error("input has no native value setter");
  await act(async () => {
    nativeSetter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(button: HTMLButtonElement): Promise<void> {
  await act(async () => {
    button.click();
  });
}

const lineTexts = (section: HTMLElement): string[] => commandRows(section).map((r) => rowInput(r).value);

test("added, moved and removed command lines reach the save in the order shown, trimmed and without blank lines", async () => {
  getSkillsImpl = () =>
    Promise.resolve({ ...NO_SKILLS, commands: { start: ["/first", "/second"], end: [], stop: [] } });
  const panel = await openSkills();
  const start = momentSection(panel, "/kory-session-start");
  expect(lineTexts(start), "the stored lines must be shown in their stored order").toEqual(["/first", "/second"]);

  await press(addCommandButton(start));
  await typeLine(rowInput(commandRows(start)[2]!), "  /third some args  ");
  await press(addCommandButton(start));
  expect(commandRows(start), "each add must offer one more row").toHaveLength(4);
  expect(rowButton(commandRows(start)[0]!, "skills.commandUp").disabled, "the first row cannot move up").toBe(true);
  expect(rowButton(commandRows(start)[3]!, "skills.commandDown").disabled, "the last row cannot move down").toBe(true);

  const moved = commandRows(start)[2]!;
  await press(rowButton(moved, "skills.commandUp"));
  expect(lineTexts(start), "moving up must swap the row with the one above it").toEqual(["/first", "  /third some args  ", "/second", ""]);
  expect(commandRows(start)[1] === moved, "the moved row must be the same element, so focus and typing follow it").toBe(true);
  await press(rowButton(commandRows(start)[0]!, "skills.commandDown"));
  expect(lineTexts(start), "moving down must swap the row with the one below it").toEqual(["  /third some args  ", "/first", "/second", ""]);
  expect(commandRows(start)[0] === moved, "the row moved twice must still be the same element").toBe(true);
  await press(rowButton(commandRows(start)[1]!, "skills.commandRemove"));
  expect(skillsRoot(panel).dataset.state).toBe("dirty");
  await clickSave(panel);

  expect(setSkillsCalls.map((v) => v.commands), "the save must carry the lines as shown, trimmed, the blank one dropped").toEqual([
    { start: ["/third some args", "/second"], end: [], stop: [] },
  ]);
  expect(lineTexts(start), "after the save the blank row is gone and the typed rows stay").toEqual(["  /third some args  ", "/second"]);
  expect(skillsRoot(panel).dataset.state).toBe("saved");
});

test("a refused command line says why, blocks the save, and a valid line names how the Deck will finish it", async () => {
  const panel = await openSkills();
  await act(async () => {
    fakeUseDeck.setState({
      dict: { "skills.commandRefused": "REFUSED:{lines}", "skills.commandRefusedAt": "{moment}#{line}", "skills.endTitle": "End" },
    });
  });
  const end = momentSection(panel, "/kory-session-end");
  const save = panel.querySelector(".skills-actions button") as HTMLButtonElement;
  const status = (): string => panel.querySelector(".skills-actions .skills-status")?.textContent ?? "";

  const refused: Array<[string, string]> = [
    ["/login", "skills.refusalDialogue"],
    ["/model", "skills.refusalDialogue"],
    ["note this", "skills.refusalSlash"],
    ["/", "skills.refusalEmpty"],
  ];
  await press(addCommandButton(end));
  await typeLine(rowInput(commandRows(end)[0]!), "/kept-first");
  await press(addCommandButton(end));
  const row = (): HTMLLIElement => commandRows(end)[1]!;
  for (const [line, reason] of refused) {
    await typeLine(rowInput(row()), line);
    expect(row().dataset.state, `${line}: the row must be marked refused`).toBe("refused");
    expect(rowInput(row()).getAttribute("aria-invalid"), `${line}: the input must be marked invalid`).toBe("true");
    expect(row().querySelector(".skills-command-error")?.textContent, `${line}: the row must say why`).toBe(reason);
    expect(save.disabled, `${line}: a refused line must not be savable`).toBe(true);
    expect(status(), `${line}: the action bar must name the moment and the displayed line number`).toBe("REFUSED:End#2");
    await clickSave(panel);
    expect(setSkillsCalls, `${line}: no write may leave with a refused line`).toHaveLength(0);
  }

  const accepted: Array<[string, string]> = [
    ["/compact", "skills.classCompact"],
    ["/clear", "skills.classLocale"],
    ["/my-plugin:recall last week", "skills.classSkill"],
  ];
  for (const [line, label] of accepted) {
    await typeLine(rowInput(row()), line);
    expect(row().dataset.state, `${line}: the row must be valid`).toBe("valid");
    expect(row().querySelector(".skills-command-note")?.textContent, `${line}: the row must name its class`).toBe(label);
    expect(save.disabled, `${line}: a valid line must be savable`).toBe(false);
  }
  await clickSave(panel);
  expect(setSkillsCalls.map((v) => v.commands.end)).toEqual([["/kept-first", "/my-plugin:recall last week"]]);
});

test("the built-in skill is shown after the start list and before the end and stop lists", async () => {
  getSkillsImpl = () => Promise.resolve({ ...NO_SKILLS, commands: { start: ["/s"], end: ["/e"], stop: ["/p"] } });
  const panel = await openSkills();
  const placement = (command: string): string[] =>
    commandItems(momentSection(panel, command)).map((li) =>
      li.hasAttribute("data-native") ? `native:${li.querySelector("code")?.textContent}` : rowInput(li).value
    );

  expect(placement("/kory-session-start"), "start types the list, then its own skill").toEqual(["/s", "native:/kory-session-start"]);
  expect(placement("/kory-session-end"), "end types its own skill, then the list").toEqual(["native:/kory-session-end", "/e"]);
  expect(placement("/kory-session-stop"), "stop types its own protocol, then the list").toEqual(["native:/kory-session-stop", "/p"]);
  expect(
    panel.querySelectorAll("[data-native] input"),
    "the built-in row is never editable"
  ).toHaveLength(0);
});

test("a moment already holding the most lines main accepts cannot take another, and says so", async () => {
  const full = Array.from({ length: 8 }, (_, i) => `/step-${i + 1}`);
  getSkillsImpl = () => Promise.resolve({ ...NO_SKILLS, commands: { start: [], end: [], stop: full } });
  const panel = await openSkills();
  const stop = momentSection(panel, "/kory-session-stop");

  expect(addCommandButton(stop).disabled, "a full list must not offer one more row").toBe(true);
  expect(stop.querySelector(".skills-command-add")?.textContent, "the limit must be stated").toContain("skills.commandMax");
  await press(addCommandButton(stop));
  expect(commandRows(stop), "a click on the disabled add must change nothing").toHaveLength(8);

  await press(rowButton(commandRows(stop)[7]!, "skills.commandRemove"));
  expect(addCommandButton(stop).disabled, "one row under the limit must be addable again").toBe(false);
  expect(addCommandButton(momentSection(panel, "/kory-session-start")).disabled, "the limit is per moment").toBe(false);
});

const STORED_THRESHOLDS = { warn: 300_000, high: 600_000, critical: 900_000 };

async function mountThresholds(thresholds: AppConfig["contextAlertThresholds"]): Promise<void> {
  const state = deckState(DEFAULT_CONFIG.enabledMods);
  fakeUseDeck.setState(
    {
      ...state,
      dict: { "settings.contextThresholdValue": "{k} k tokens" },
      config: { ...state.config, contextAlertThresholds: thresholds },
    },
    true,
  );
  await act(async () => {
    root.render(React.createElement(SettingsView));
    await Promise.resolve();
    await Promise.resolve();
  });
}

function thresholdHandle(name: string): HTMLElement {
  const handle = [...container.querySelectorAll<HTMLElement>("[role=slider]")].find(
    (el) => el.getAttribute("aria-label") === name,
  );
  if (!handle) throw new Error(`no slider handle named ${name}`);
  return handle;
}

async function keyOn(el: HTMLElement, key: string): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function thresholdReset(): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === "settings.contextThresholdsReset",
  );
  if (!button) throw new Error("no threshold reset button");
  return button;
}

test("the three threshold handles show the stored thresholds, each bounded by its neighbours", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const warn = thresholdHandle("settings.contextThresholdWarn");
  const high = thresholdHandle("settings.contextThresholdHigh");
  const critical = thresholdHandle("settings.contextThresholdCritical");
  expect([warn, high, critical].map((h) => h.getAttribute("aria-valuenow"))).toEqual(["300000", "600000", "900000"]);
  expect(warn.getAttribute("aria-valuemax"), "warn may not reach high").toBe("590000");
  expect(high.getAttribute("aria-valuemin"), "high may not reach warn").toBe("310000");
  expect(high.getAttribute("aria-valuemax"), "high may not reach critical").toBe("890000");
});

test("an arrow key on a handle saves all three thresholds with that handle moved one step", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  await keyOn(thresholdHandle("settings.contextThresholdHigh"), "ArrowRight");
  expect(updateConfigCalls).toEqual([{ contextAlertThresholds: { warn: 300_000, high: 610_000, critical: 900_000 } }]);
});

test("two arrow presses made before the stored config changes both count", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const high = thresholdHandle("settings.contextThresholdHigh");
  await keyOn(high, "ArrowRight");
  await keyOn(high, "ArrowRight");
  expect(updateConfigCalls.at(-1), "the second press must chain on the first, not on the stored value").toEqual({
    contextAlertThresholds: { warn: 300_000, high: 620_000, critical: 900_000 },
  });
});

test("a handle against its neighbour ignores a key toward it and saves nothing", async () => {
  await mountThresholds({ warn: 590_000, high: 600_000, critical: 900_000 });
  await keyOn(thresholdHandle("settings.contextThresholdWarn"), "ArrowUp");
  expect(updateConfigCalls).toEqual([]);
});

test("the restore button saves the default thresholds, and is disabled once they are in place", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  expect(thresholdReset().disabled).toBe(false);
  await press(thresholdReset());
  expect(updateConfigCalls).toEqual([{ contextAlertThresholds: { warn: 400_000, high: 700_000, critical: 850_000 } }]);
  expect(thresholdReset().disabled, "the restore button must turn off once the defaults show").toBe(true);
});

// happy-dom has no layout: the track is given a 950 px box at x=0, so clientX N maps to 50k + N*1000 tokens.
function stubTrackGeometry(): HTMLElement {
  const track = container.querySelector<HTMLElement>(".ctx-thr-track");
  if (!track) throw new Error("no threshold track");
  track.getBoundingClientRect = () =>
    ({ left: 0, x: 0, top: 0, y: 0, width: 950, height: 6, right: 950, bottom: 6, toJSON: () => ({}) }) as DOMRect;
  track.setPointerCapture = () => {};
  return track;
}

async function pointer(el: HTMLElement, type: string, clientX: number, pointerId = 1): Promise<void> {
  await act(async () => {
    el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX, button: 0, pointerId }));
  });
}

test("a pointer drag saves the three thresholds once, on release, and nothing while moving", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const track = stubTrackGeometry();
  const warn = thresholdHandle("settings.contextThresholdWarn");
  await pointer(warn, "pointerdown", 250);
  await pointer(track, "pointermove", 400);
  expect(warn.getAttribute("aria-valuenow"), "the handle follows the pointer").toBe("450000");
  expect(updateConfigCalls, "nothing is saved before the pointer is released").toEqual([]);
  await pointer(track, "pointerup", 400);
  expect(updateConfigCalls).toEqual([{ contextAlertThresholds: { warn: 450_000, high: 600_000, critical: 900_000 } }]);
});

test("a cancelled pointer drag saves nothing and puts the handle back on the stored value", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const track = stubTrackGeometry();
  const warn = thresholdHandle("settings.contextThresholdWarn");
  await pointer(warn, "pointerdown", 250);
  await pointer(track, "pointermove", 400);
  await pointer(track, "pointercancel", 400);
  expect(updateConfigCalls, "a cancelled gesture must not be persisted").toEqual([]);
  expect(warn.getAttribute("aria-valuenow"), "the handle returns to the stored threshold").toBe("300000");
});

test("a second pointer can neither steer, end, cancel nor take over a drag owned by the first", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const track = stubTrackGeometry();
  const warn = thresholdHandle("settings.contextThresholdWarn");
  const high = thresholdHandle("settings.contextThresholdHigh");
  await pointer(warn, "pointerdown", 250, 1);
  await pointer(track, "pointermove", 400, 1);
  await pointer(high, "pointerdown", 550, 2);
  await pointer(track, "pointermove", 700, 2);
  await pointer(track, "pointerup", 700, 2);
  await pointer(track, "pointercancel", 700, 2);
  await pointer(track, "lostpointercapture", 700, 2);
  expect(updateConfigCalls, "the second pointer must not save anything").toEqual([]);
  expect([warn, high].map((h) => h.getAttribute("aria-valuenow")), "only the first pointer's handle moved").toEqual(["450000", "600000"]);
  await pointer(track, "pointerup", 400, 1);
  await pointer(track, "lostpointercapture", 400, 1);
  expect(updateConfigCalls).toEqual([{ contextAlertThresholds: { warn: 450_000, high: 600_000, critical: 900_000 } }]);
  expect(warn.getAttribute("aria-valuenow"), "the capture loss that follows a release must not undo it").toBe("450000");
});

test("a drag whose pointer capture is lost saves nothing and puts the handle back on the stored value", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const track = stubTrackGeometry();
  const warn = thresholdHandle("settings.contextThresholdWarn");
  await pointer(warn, "pointerdown", 250);
  await pointer(track, "pointermove", 400);
  await pointer(track, "lostpointercapture", 400);
  expect(updateConfigCalls, "a lost capture must not be persisted").toEqual([]);
  expect(warn.getAttribute("aria-valuenow"), "the handle returns to the stored threshold").toBe("300000");
  await pointer(track, "pointermove", 600);
  expect(warn.getAttribute("aria-valuenow"), "the gesture is over: later moves do nothing").toBe("300000");
});

test("a pointer release with no drag in progress saves nothing", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  const track = stubTrackGeometry();
  await pointer(track, "pointerup", 400);
  expect(updateConfigCalls).toEqual([]);
});

test("each handle names its value in thousands of tokens for a screen reader", async () => {
  await mountThresholds(STORED_THRESHOLDS);
  expect(thresholdHandle("settings.contextThresholdWarn").getAttribute("aria-valuetext")).toBe("300 k tokens");
});
