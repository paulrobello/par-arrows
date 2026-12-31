import {
  Conflict,
  GameSaves,
  GoogleAuth,
  ParTransport,
  type Snapshot,
  type Transport,
} from "@paulrobello/game-saves";
import { renderCloudPanel } from "./cloud-panel";
import type { LevelDefinition } from "./core/types";
import {
  type CloudCampaign,
  hasCloudCampaignShape,
  readCloudCampaign,
  replaceCloudCampaign,
  validCloudCampaign,
} from "./storage";

interface CampaignHost {
  current: () => LevelDefinition;
  load: (id: number) => Promise<LevelDefinition>;
  idle: () => boolean;
  restore: (save: CloudCampaign, level: LevelDefinition) => void;
}

export interface CloudControls {
  connected: () => boolean;
  saved: (reset?: boolean) => void;
  toggle: (open: boolean) => void;
  dispose: () => void;
}

export function setupCloud(
  section: HTMLElement,
  host: CampaignHost,
): CloudControls | undefined {
  const origin = import.meta.env.VITE_GAME_SAVES_ORIGIN;
  const database = import.meta.env.VITE_GAME_SAVES_DB;
  if (!origin || !database) return;
  const key = `par-arrows:cloud:v1:${origin}:${database}`;
  let storage: Storage;
  try {
    storage = window.localStorage;
    storage.getItem(key);
  } catch {
    return;
  }

  const auth = new GoogleAuth(origin, { selectAccount: true });
  const api = new ParTransport(origin, database, "par-arrows");
  let levels = new Map<number, LevelDefinition>();
  // GameSaves validates synchronously. Resolve only the incoming file's levels
  // on the generation worker before it checks the current and recovery copies.
  async function prepare(snapshot: Snapshot): Promise<void> {
    if (new TextEncoder().encode(snapshot.payload).length > 512 * 1024)
      throw new Error("Oversized cloud save");
    let file: { value?: unknown; history?: { value?: unknown }[] } | null;
    try {
      file = JSON.parse(snapshot.payload);
    } catch {
      return;
    }
    if (!Array.isArray(file?.history) || file.history.length > 3) return;
    const next = new Map<number, LevelDefinition>();
    for (const row of [
      file.value,
      ...file.history.map((copy) => copy?.value),
    ]) {
      if (!hasCloudCampaignShape(row)) return;
      const id = row.currentLevelId;
      if (next.has(id)) continue;
      const level =
        id === host.current().id
          ? host.current()
          : (levels.get(id) ?? (await host.load(id)));
      next.set(id, level);
    }
    levels = next;
  }
  const transport: Transport = {
    async read(user) {
      const snapshot = await api.read(user);
      if (snapshot) await prepare(snapshot);
      return snapshot;
    },
    write: (user, expected, payload) => api.write(user, expected, payload),
    remove: (user, expected) => api.remove(user, expected),
  };
  const levelOf = (id: number): LevelDefinition | undefined =>
    host.current().id === id ? host.current() : levels.get(id);
  const events = new AbortController();
  let prompt: "logout" | "delete" | undefined;
  let expected = "";
  let expectedLink: string | null = null;
  let reviewed: string | undefined;
  let flushing = false;
  let timer: number | undefined;
  let checkpoint = false;
  const active = (): boolean =>
    !events.signal.aborted &&
    host.idle() &&
    (flushing ||
      (document.visibilityState === "visible" && document.hasFocus()));
  const saves: GameSaves<CloudCampaign> = new GameSaves<CloudCampaign>({
    auth,
    transport,
    storage,
    key,
    version: 1,
    active,
    local() {
      const local = readCloudCampaign();
      expected = JSON.stringify(local);
      if (reviewed !== undefined && reviewed !== expected) throw new Conflict();
      expectedLink = storage.getItem(key);
      return local;
    },
    validate(value): value is CloudCampaign {
      if (!hasCloudCampaignShape(value)) return false;
      const level = levelOf(value.currentLevelId);
      return !!level && validCloudCampaign(value, level);
    },
    async apply(value) {
      const level = levelOf(value.currentLevelId);
      if (
        !level ||
        !(await replaceCloudCampaign(
          value,
          expected,
          () => active() && storage.getItem(key) === expectedLink,
        ))
      )
        throw new Conflict();
      host.restore(value, level);
    },
    changed: render,
  });

  function render(): void {
    if (events.signal.aborted) return;
    let local: CloudCampaign | undefined;
    try {
      local = readCloudCampaign();
    } catch {
      // No durable campaign yet, or storage became unavailable.
    }
    if (saves.status !== "busy") {
      reviewed =
        saves.status === "conflict" || saves.status === "preview"
          ? JSON.stringify(local)
          : undefined;
    }
    renderCloudPanel(section, saves, auth.accountEmail, local, prompt);
  }

  function sync(): void {
    if (
      !active() ||
      prompt ||
      !saves.connected ||
      !["ready", "offline"].includes(saves.status)
    )
      return;
    const backup = checkpoint;
    checkpoint = false;
    void saves.sync(backup);
  }
  function saved(reset = false, retries = 5): void {
    if (!saves.connected) return;
    checkpoint ||= reset;
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (saves.status === "busy" || !host.idle()) {
        if (retries > 0 && !document.hidden && document.hasFocus())
          saved(false, retries - 1);
      } else sync();
    }, 700);
  }
  function flush(): void {
    if (prompt || !saves.connected || !host.idle()) return;
    flushing = true;
    void saves.flush().catch(render);
    flushing = false;
  }
  function act(command: string): void {
    if (!active()) return;
    prompt = undefined;
    if (command === "logout" || command === "delete" || command === "cancel") {
      if (command !== "cancel") prompt = command;
      render();
      section
        .querySelector<HTMLButtonElement>(
          prompt ? "[data-cloud=cancel]" : "[data-cloud=logout]",
        )
        ?.focus();
    } else if (command === "signin") {
      void saves.signIn().finally(() => {
        // The OAuth popup can finish while this game is inactive. Check
        // again when idle rather than leaving a signed-in but unlinked save.
        if (saves.connected && !saves.updatedAt) saved();
      });
    } else if (command === "keep" || command === "retry") void saves.signOut();
    else if (command === "confirm-delete")
      void saves.signOut({ deleteCloud: true });
    else if (command === "preview") void saves.preview();
    else if (command === "cancel-load") saves.cancelPreview();
    else if (command === "sync") void saves.sync();
    else if (command === "cloud" || command === "local")
      void saves.resolve(command);
    else if (
      /^[012]$/.test(command) &&
      confirm("Restore this copy on this device and in the cloud?")
    )
      void saves.resolve(Number(command));
  }

  const options = { signal: events.signal };
  section.addEventListener(
    "click",
    (event) => {
      const command = (event.target as Element).closest<HTMLElement>(
        "[data-cloud]",
      )?.dataset.cloud;
      if (command) act(command);
    },
    options,
  );
  window.addEventListener("online", sync, options);
  window.addEventListener("focus", sync, options);
  window.addEventListener("blur", flush, options);
  document.addEventListener(
    "visibilitychange",
    () => (document.hidden ? flush() : sync()),
    options,
  );
  window.addEventListener(
    "storage",
    (event) => {
      if (
        event.key === key &&
        active() &&
        !prompt &&
        saves.status !== "preview"
      )
        void saves.sync();
    },
    options,
  );
  const interval = window.setInterval(sync, 30_000);
  section.hidden = false;
  render();
  sync();
  return {
    connected: () => saves.connected,
    saved,
    toggle(open) {
      prompt = undefined;
      if (!open) saves.cancelPreview();
      if (open) {
        render();
        if (saves.connected && !saves.updatedAt) saved();
      }
    },
    dispose() {
      events.abort();
      clearTimeout(timer);
      clearInterval(interval);
    },
  };
}
