import { afterEach, beforeEach, expect, test } from "bun:test";
import { LEVEL_ONE } from "../src/content/intro";
import { createGameState } from "../src/core/game-state";
import { emptyEconomy, rewardCompletion } from "../src/economy";
import {
  layoutFingerprint,
  readCloudCampaign,
  replaceCloudCampaign,
  saveCampaign,
  validCloudCampaign,
  type CloudCampaign,
} from "../src/storage";

const KEY = "par-arrows:campaign:v1";
const RECOVERY_KEY = "par-arrows:campaign:recovery:v1";
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
let entries: Map<string, string>;

beforeEach(() => {
  entries = new Map();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => entries.set(key, value),
        removeItem: (key: string) => entries.delete(key),
      },
    },
  });
});

afterEach(() => {
  if (originalWindow)
    Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

function campaign(): CloudCampaign {
  expect(
    saveCampaign({
      currentLevelId: LEVEL_ONE.id,
      unlockedLevelId: LEVEL_ONE.id,
      state: createGameState(LEVEL_ONE),
      tutorialComplete: true,
      layout: layoutFingerprint(LEVEL_ONE),
    }),
  ).toBe(true);
  return readCloudCampaign();
}

test("cloud rows round-trip economy and undo fields and reject malformed data", () => {
  const value = campaign();
  expect(value.economy).toEqual(emptyEconomy());
  expect(value.undo).toBeNull();
  expect(validCloudCampaign(value, LEVEL_ONE)).toBe(true);
  for (const bad of [
    { economy: { ...value.economy, coins: 10 } },
    { state: { ...value.state, remainingIds: ["unknown"] } },
    { undo: { version: 1 } },
    { layout: "obsolete" },
    { seed: "wrong-level" },
    { tutorialStep: -1 },
    { unlockedLevelId: 0 },
  ])
    expect(validCloudCampaign({ ...value, ...bad }, LEVEL_ONE)).toBe(false);
  entries.set(KEY, "not json");
  expect(() => readCloudCampaign()).toThrow();
});

test("replacement is stale-safe and preserves recovery before exact replacement", async () => {
  const current = campaign();
  const expected = JSON.stringify(current);
  const replacement: CloudCampaign = {
    ...current,
    unlockedLevelId: 2,
    economy: rewardCompletion(current.economy, 1),
  };
  expect(await replaceCloudCampaign(replacement, "stale", () => true)).toBe(
    false,
  );
  expect(await replaceCloudCampaign(replacement, expected, () => false)).toBe(
    false,
  );
  expect(await replaceCloudCampaign(replacement, expected, () => true)).toBe(
    true,
  );
  expect(JSON.parse(entries.get(KEY) ?? "null")).toEqual(replacement);
  expect(JSON.parse(entries.get(RECOVERY_KEY) ?? "null")).toEqual(current);
});
