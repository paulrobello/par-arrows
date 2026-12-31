import assert from "node:assert/strict";
import type { Browser, BrowserContext, Page, Route } from "playwright";

import { generateLevel, GENERATOR_VERSION } from "../src/content/procedural";
import {
  applyMove,
  createGameState,
  simulateMove,
} from "../src/core/game-state";
import { solveLevelTargets } from "../src/core/validation";
import { activate, campaignRow, savedRow } from "./powerup-browser-fixtures";
import { LEVELS, waitForReady } from "./runtime-fixtures";

const DB_ORIGIN = "https://saves.example.test";

interface RemoteSave {
  _id: string;
  revision: number;
  payload: string;
  updatedAt: number;
}

interface Account {
  signedIn: boolean;
  denied: boolean;
}

function json(route: Route, value: unknown, status = 200): Promise<void> {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: {
      "access-control-allow-origin": route.request().headers().origin ?? "*",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "content-type",
    },
    body: JSON.stringify(value),
  });
}

async function mockCloud(
  route: Route,
  pageOrigin: string,
  account: Account,
  remote: { value: RemoteSave | null },
  stats: {
    requests: number;
    mutations: number;
    failDelete: boolean;
    offline: boolean;
  },
): Promise<void> {
  const request = route.request();
  const target = new URL(request.url());
  if (target.origin === pageOrigin) return route.continue();
  if (target.origin === "https://accounts.google.com") {
    return route.fulfill({
      contentType: "text/html",
      body: "<title>Google mock</title><script>window.close()</script>",
    });
  }
  if (target.origin !== DB_ORIGIN) return route.abort();
  if (stats.offline) return route.abort();
  if (request.method() === "OPTIONS") return json(route, {});
  stats.requests++;
  const user = account.denied
    ? { userId: "denied-user", email: "other.account@example.test" }
    : { userId: "approved-user", email: "approved@example.test" };
  if (target.pathname === "/auth/google/begin") {
    assert.equal(target.searchParams.get("origin"), pageOrigin);
    assert.equal(target.searchParams.get("mode"), "cookie");
    return json(route, {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth?mock=1",
      state: "par-arrows-test-state",
    });
  }
  if (target.pathname === "/auth/state") {
    account.signedIn = true;
    return json(route, { status: "complete", user });
  }
  if (target.pathname === "/auth/me")
    return account.signedIn
      ? json(route, { user })
      : json(route, { error: { message: "unauthorized" } }, 401);
  if (target.pathname === "/auth/logout") {
    account.signedIn = false;
    return json(route, { ok: true });
  }
  if (account.denied && target.pathname.startsWith("/api/"))
    return json(route, { error: { code: "FORBIDDEN" } }, 403);
  assert.equal(request.postDataJSON().db, "par_arrows_test");
  if (target.pathname === "/api/query")
    return json(route, {
      result: remote.value
        ? { ...remote.value, userId: "approved-user", game: "par-arrows" }
        : null,
    });
  if (target.pathname !== "/api/mutate") return route.abort();
  stats.mutations++;
  const body = JSON.parse(request.postData() ?? "{}") as {
    txn?: { steps?: Array<{ op?: string; doc?: Record<string, unknown> }> };
  };
  const step = body.txn?.steps?.at(-1);
  if (step?.op === "delete") {
    if (stats.failDelete) return json(route, {}, 503);
    remote.value = null;
    return json(route, { results: [null, null] });
  }
  if ((step?.op === "replace" || step?.op === "insert") && step.doc) {
    assert.equal(step.doc.userId, user.userId);
    assert.equal(step.doc.game, "par-arrows");
    const revision = Number(step.doc.revision ?? 1);
    if (
      step.op === "replace" &&
      remote.value &&
      revision <= remote.value.revision
    )
      return json(route, { error: { code: "CONFLICT" } }, 409);
    remote.value = {
      _id: remote.value?._id ?? "save-1",
      revision,
      payload: String(step.doc.payload ?? ""),
      updatedAt: Number(step.doc.updatedAt ?? Date.now()),
    };
  }
  return json(route, { results: [{ id: remote.value?._id ?? "save-1" }] });
}

/** Reproduce iPhone sign-in focus loss and a cloud response arriving mid-move. */
async function assertCloudActivationAndRapidPlay(
  browser: Browser,
  url: string,
): Promise<void> {
  const cloud: { value: RemoteSave | null } = { value: null };
  const stats = {
    requests: 0,
    mutations: 0,
    failDelete: false,
    offline: false,
  };
  const account: Account = { signedIn: false, denied: false };
  const context = await browser.newContext({
    viewport: { width: 440, height: 956 },
    hasTouch: true,
    isMobile: true,
  });
  const level = generateLevel(46);
  await context.addInitScript(
    (row) => {
      if (!localStorage.getItem("par-arrows:campaign:v1"))
        localStorage.setItem("par-arrows:campaign:v1", row);
      if (!localStorage.getItem("par-arrows:settings:v1"))
        localStorage.setItem(
          "par-arrows:settings:v1",
          JSON.stringify({
            tutorialSeenLevels: [
              1, 5, 11, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60,
            ],
            installPromptDismissed: true,
          }),
        );
      Reflect.set(window, "cloudTestFocused", true);
      Object.defineProperty(document, "hasFocus", {
        value: () => Reflect.get(window, "cloudTestFocused") === true,
      });
    },
    JSON.stringify({
      ...JSON.parse(campaignRow(level)),
      generatorVersion: GENERATOR_VERSION,
    }),
  );
  const page = await context.newPage();
  let holdUpload = false;
  let intercepted = false;
  let releaseUpload = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  async function until(
    predicate: () => boolean | Promise<boolean>,
    label: string,
  ) {
    for (let attempt = 0; attempt < 150; attempt++) {
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(label);
  }
  try {
    await context.route("**/*", async (route) => {
      const target = new URL(route.request().url());
      if (target.origin === DB_ORIGIN && target.pathname === "/auth/state") {
        await page.evaluate(() =>
          Reflect.set(window, "cloudTestFocused", false),
        );
      }
      if (
        holdUpload &&
        target.origin === DB_ORIGIN &&
        target.pathname === "/api/mutate"
      ) {
        holdUpload = false;
        intercepted = true;
        await gate;
      }
      await mockCloud(route, new URL(url).origin, account, cloud, stats);
    });
    await page.goto(url);
    await waitForReady(page);
    await page.click("#settings-button");
    await page.locator('[data-cloud="signin"]').click();
    await page
      .getByText(/Signed in to Google.*cloud save not set up yet/)
      .waitFor({ timeout: 5000 });
    assert.equal(cloud.value, null);
    assert.equal(stats.mutations, 0);
    assert.equal(await page.getByText(/Last saved/).count(), 0);
    await page.bringToFront();
    await page.evaluate(() => Reflect.set(window, "cloudTestFocused", true));
    await page.locator('[data-cloud="sync"]').click();
    await page.getByText(/No cloud save yet/).waitFor();
    assert.equal(
      stats.mutations,
      0,
      "first upload still requires explicit choice",
    );
    await page.locator('[data-cloud="local"]').click();
    await page.getByText(/Last saved/).waitFor();
    assert.equal(JSON.parse(cloud.value!.payload).value.currentLevelId, 46);
    await page.click("#settings-button");
    await page.clock.install({ time: new Date("2026-12-31T12:00:00Z") });
    await page.clock.pauseAt(new Date("2026-12-31T13:00:00Z"));
    const [first, second] = solveLevelTargets(level) ?? [];
    assert.ok(first && second);
    let expected = createGameState(level);
    holdUpload = true;
    await activate(page, first.arrowId, first.endpoint);
    expected = applyMove(
      level,
      expected,
      simulateMove(level, expected, first.arrowId, first.endpoint),
    );
    await page.clock.runFor(1000);
    await until(() => intercepted, "first gameplay upload was not dispatched");
    await activate(page, second.arrowId, second.endpoint, false);
    expected = applyMove(
      level,
      expected,
      simulateMove(level, expected, second.arrowId, second.endpoint),
    );
    releaseUpload();
    await until(
      () => cloud.value?.revision === 2,
      "first gameplay upload not committed",
    );
    await until(
      async () =>
        await page.evaluate(() => {
          const key = Object.keys(localStorage).find((k) =>
            k.startsWith("par-arrows:cloud:v1:"),
          );
          return (
            !!key &&
            JSON.parse(localStorage.getItem(key) ?? "{}").revision === 2
          );
        }),
      "mid-move upload was not acknowledged",
    );
    await page.evaluate(() => window.advanceTime?.(10000));
    await page.clock.runFor(2000);
    await until(
      () => cloud.value?.revision === 3,
      "newer local move never reached the cloud",
    );
    assert.deepEqual(JSON.parse(cloud.value!.payload).value.state, expected);
    assert.deepEqual((await savedRow(page)).state, expected);
    assert.equal(
      Number(await page.locator("#arrows-label").textContent()),
      expected.remainingIds.length,
    );
    await page.click("#settings-button");
    await page.getByText(/Linked to Google/).waitFor();
    console.log(
      "PASS cloud activation after focus loss and rapid-play upload acknowledgement",
    );
  } finally {
    releaseUpload();
    await context.close();
  }
}

export async function assertCloudSaves(
  browser: Browser,
  url: string,
): Promise<void> {
  await assertCloudActivationAndRapidPlay(browser, url);
  const cloud: { value: RemoteSave | null } = { value: null };
  const stats = {
    requests: 0,
    mutations: 0,
    failDelete: false,
    offline: false,
  };
  const contextA = await browser.newContext({ colorScheme: "light" });
  const contextB = await browser.newContext({
    hasTouch: true,
    viewport: { width: 360, height: 740 },
    colorScheme: "dark",
  });
  const errors: string[] = [];
  async function open(context: BrowserContext) {
    const account: Account = { signedIn: false, denied: false };
    await context.route("**/*", (route) =>
      mockCloud(route, new URL(url).origin, account, cloud, stats),
    );
    const page = await context.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(10000);
    await page.goto(url);
    await waitForReady(page);
    await page.click("#settings-button");
    await page.waitForSelector("[data-cloud=signin]");
    return { page, account };
  }
  const click = async (page: Page, action: string) => {
    await page.bringToFront();
    await page.locator(`[data-cloud="${action}"]`).click();
  };
  const ready = async (page: Page) => {
    await page
      .locator("#cloud-saves")
      .getByText(/Linked to Google/)
      .waitFor();
  };
  try {
    const level = LEVELS[1];
    assert.ok(level);
    await contextA.addInitScript((row) => {
      if (!localStorage.getItem("par-arrows:campaign:v1"))
        localStorage.setItem("par-arrows:campaign:v1", row);
    }, campaignRow(level));
    const { page: a } = await open(contextA);
    await a.evaluate(async () => {
      const test = window.__PAR_ARROWS_TEST__;
      const arrow = test?.getLevel().arrows[0];
      if (!test || !arrow) throw new Error("Missing campaign arrow");
      await test.activate(arrow.id);
      window.advanceTime?.(10000);
    });
    const original = await savedRow(a);
    assert.ok(original.undo);
    assert.equal(original.economy.coins, 200);
    assert.equal(stats.requests, 0);
    await a.screenshot({ path: "test-results/browser/cloud-guest.png" });
    await click(a, "signin");
    await a.waitForSelector("[data-cloud=local]");
    assert.equal(stats.mutations, 0);
    await click(a, "local");
    await ready(a);
    assert.ok(cloud.value);
    assert.equal(
      JSON.parse(cloud.value.payload).value.undo.id,
      original.undo.id,
    );
    const { page: b, account } = await open(contextB);
    const beforeDenied = stats.mutations;
    account.denied = true;
    await click(b, "signin");
    await b.getByText("other.account@example.test").waitFor();
    await click(b, "preview");
    await b.getByText(/Cloud access denied/i).waitFor();
    assert.equal(await b.locator("[data-cloud=logout]").isVisible(), true);
    assert.equal(stats.mutations, beforeDenied);
    account.denied = false;
    await click(b, "signin");
    await b.waitForSelector("[data-cloud=cloud]");
    await b.screenshot({ path: "test-results/browser/cloud-choice.png" });
    await click(b, "cloud");
    await ready(b);
    const restored = await savedRow(b);
    assert.deepEqual(restored.state, original.state);
    assert.deepEqual(restored.economy, original.economy);
    assert.deepEqual(restored.undo, original.undo);
    assert.equal(
      await b.evaluate(() => window.__PAR_ARROWS_TEST__?.getLevel().id),
      2,
    );
    assert.equal(
      await b.evaluate(
        () =>
          JSON.parse(
            localStorage.getItem("par-arrows:campaign:recovery:v1") ?? "{}",
          ).currentLevelId,
      ),
      1,
    );

    await click(b, "preview");
    await b.waitForSelector("[data-cloud=cancel-load]");
    const beforeCancel = stats.mutations;
    await click(b, "cancel-load");
    await ready(b);
    assert.equal(stats.mutations, beforeCancel);
    await click(b, "preview");
    await b.waitForSelector("[data-cloud=cancel-load]");
    cloud.value.revision++;
    await click(b, "cloud");
    await b.getByText(/Another device saved first/).waitFor();
    assert.equal(stats.mutations, beforeCancel);
    await click(b, "sync");
    await ready(b);

    stats.offline = true;
    await click(b, "sync");
    await b.getByText(/Couldn’t sync/).waitFor();
    stats.offline = false;
    await b.evaluate(() => window.dispatchEvent(new Event("online")));
    await ready(b);
    await b.evaluate(() => window.__PAR_ARROWS_TEST__?.resetProgress());
    await b.locator("#cloud-saves summary").waitFor();
    assert.equal(JSON.parse(cloud.value.payload).value.currentLevelId, 1);
    await a.bringToFront();
    await a.evaluate(() => window.dispatchEvent(new Event("online")));
    await a.waitForFunction(
      () => window.__PAR_ARROWS_TEST__?.getLevel().id === 1,
    );
    assert.equal((await savedRow(a)).economy.coins, 0);
    await b.bringToFront();
    await b.locator("#cloud-saves summary").click();
    b.once("dialog", (d) => d.accept());
    await click(b, "0");
    await ready(b);
    assert.deepEqual((await savedRow(b)).state, original.state);
    await a.bringToFront();
    await a.evaluate(() => window.dispatchEvent(new Event("online")));
    await a.waitForFunction(
      () => window.__PAR_ARROWS_TEST__?.getLevel().id === 2,
    );
    await click(a, "logout");
    await click(a, "delete");
    await click(a, "cancel");
    assert.ok(cloud.value);
    await click(a, "logout");
    await click(a, "keep");
    await a.waitForSelector("[data-cloud=signin]");
    assert.ok(cloud.value);
    assert.deepEqual((await savedRow(a)).state, original.state);
    await b.bringToFront();
    await ready(b);
    for (const fail of [true, false]) {
      stats.failDelete = fail;
      await click(b, "logout");
      await click(b, "delete");
      await click(b, "confirm-delete");
      if (fail) await b.getByText(/Couldn.t confirm deletion/i).waitFor();
    }
    await b.waitForSelector("[data-cloud=signin]");
    assert.equal(cloud.value, null);
    assert.deepEqual((await savedRow(b)).state, original.state);
    const requests = stats.requests;
    await b.goto(`${url}&level=5`);
    await waitForReady(b);
    await b.click("#settings-button");
    assert.equal(await b.locator("#cloud-saves").isVisible(), false);
    assert.equal(stats.requests, requests);
    assert.deepEqual(errors, []);
    console.log(
      "PASS cloud saves: guest, wallet and Undo restore, account switching, preview, revision guard, offline, recovery, logout, deletion and preview isolation",
    );
  } finally {
    await contextA.close();
    await contextB.close();
  }
}
