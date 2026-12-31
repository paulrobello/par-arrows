import type { GameSaves, Status } from "@paulrobello/game-saves";
import type { CloudCampaign } from "./storage";

const messages: Record<Status, string> = {
  deleteFailed:
    "Couldn’t confirm deletion. You’re still connected. Check your connection and try again.",
  guest:
    "Sign in to sync your progress across devices. You can also keep playing offline.",
  busy: "Checking your cloud save…",
  offline:
    "Couldn’t sync. Your local game is safe. Check your connection and try again.",
  expired: "Your Google session changed. Sign in again to resume syncing.",
  denied:
    "Cloud access denied. Try a verified Google account. Your progress stays on this device.",
  ready: "Linked to Google. Cloud sync checks for changes while you play.",
  preview:
    "Review the cloud copy. Loading it replaces progress on this device.",
  changed: "Another device saved first. Load again to review the latest copy.",
  conflict: "Choose which progress to keep. This replaces the other copy.",
  invalid: "This save is incompatible or too large. Sync stopped.",
  logoutFailed:
    "Sync is off. Reconnect and retry sign out to close the server session.",
};

function text(
  parent: Element,
  tag: string,
  value: string,
  className?: string,
): HTMLElement {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.textContent = value;
  parent.append(element);
  return element;
}

function button(
  parent: Element,
  command: string,
  label: string,
  kind = "",
): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.dataset.cloud = command;
  if (kind) element.className = kind;
  element.textContent = label;
  parent.append(element);
  return element;
}

function date(value: number): string {
  return Number.isFinite(value) && value > 0
    ? new Date(value).toLocaleString()
    : "Unknown date";
}

function summary(value: CloudCampaign | undefined): string {
  if (!value) return "No campaign saved on this device.";
  return `Cube ${value.currentLevelId} · ${value.state.remainingIds.length} arrows left · ${value.unlockedLevelId} unlocked · ${value.economy.coins.toLocaleString()} coins`;
}

function comparison(
  parent: Element,
  local: CloudCampaign | undefined,
  remote: CloudCampaign | undefined,
  remoteAt: number | undefined,
): void {
  const compare = text(parent, "div", "", "cloud-compare");
  text(compare, "p", `This device · ${summary(local)}`);
  if (remote) {
    text(compare, "p", `Cloud · ${summary(remote)}`);
    text(compare, "small", `Saved ${date(remoteAt ?? 0)}`);
  }
}

function confirmation(section: HTMLElement, prompt: "logout" | "delete"): void {
  section.replaceChildren();
  if (prompt === "logout") {
    text(section, "h3", "Sign out of cloud saves?");
    text(
      section,
      "p",
      "Your game stays on this device. Other apps using this session may also sign out.",
    );
    const actions = text(section, "div", "", "buttons");
    button(actions, "cancel", "Cancel", "secondary");
    button(actions, "keep", "Keep cloud save & sign out");
    button(actions, "delete", "Delete cloud save…", "danger");
  } else {
    text(section, "h3", "Delete cloud save?");
    text(
      section,
      "p",
      "This permanently deletes your cloud save and all its recovery copies. Local progress and your Google account stay intact.",
    );
    const actions = text(section, "div", "", "buttons");
    button(actions, "cancel", "Cancel", "secondary");
    button(actions, "confirm-delete", "Delete & sign out", "danger");
  }
}

export function renderCloudPanel(
  section: HTMLElement,
  saves: GameSaves<CloudCampaign>,
  email: string | null,
  local: CloudCampaign | undefined,
  prompt: "logout" | "delete" | undefined,
): void {
  section.classList.add("cloud-panel");
  if (prompt) {
    confirmation(section, prompt);
    return;
  }
  section.replaceChildren();
  text(section, "h3", "Cloud saves");
  if (email && saves.connected) text(section, "bdi", email, "cloud-account");
  const hasCloudSave =
    typeof saves.updatedAt === "number" &&
    Number.isFinite(saves.updatedAt) &&
    saves.updatedAt > 0;
  const status = text(
    section,
    "p",
    saves.status === "conflict" && !saves.other
      ? "No cloud save yet. Upload this campaign to start syncing."
      : saves.status === "ready" && !hasCloudSave
        ? "Signed in to Google, but cloud save not set up yet. Tap Sync now, then confirm which progress to keep."
        : messages[saves.status],
    "cloud-status",
  );
  status.setAttribute("role", "status");
  if (saves.status === "ready" && hasCloudSave && saves.updatedAt)
    status.append(
      document.createTextNode(` · Last saved ${date(saves.updatedAt)}`),
    );

  const choice = saves.status === "conflict";
  const preview = saves.status === "preview";
  if (choice || preview)
    comparison(section, local, saves.other, saves.cloudUpdatedAt);

  const actions = text(section, "div", "", "buttons");
  if (saves.status !== "busy") {
    if (!saves.connected || saves.status === "expired")
      button(actions, "signin", "Sign in with Google");
    if (saves.status === "denied") {
      button(actions, "signin", "Switch Google account");
      button(actions, "preview", "Retry access", "secondary");
    } else if (preview) {
      button(actions, "cancel-load", "Cancel", "secondary");
      button(actions, "cloud", "Load cloud save");
    } else if (choice) {
      if (saves.other) button(actions, "cloud", "Load cloud save");
      button(
        actions,
        "local",
        saves.other ? "Keep this device" : "Save to cloud",
      );
      if (!saves.other) button(actions, "preview", "Check again", "secondary");
    } else if (saves.connected && saves.status !== "expired") {
      button(actions, "preview", "Load cloud save", "secondary");
      button(actions, "sync", "Sync now");
    }
    if (saves.status === "logoutFailed")
      button(actions, "retry", "Retry sign out", "secondary");
    else if (saves.connected && !preview)
      button(actions, "logout", "Sign out", "secondary");
  }

  if (saves.status === "ready" && saves.history.length) {
    const details = document.createElement("details");
    const summaryElement = document.createElement("summary");
    summaryElement.textContent = "Save history";
    details.append(summaryElement);
    saves.history.forEach((copy, index) => {
      const historyActions = text(details, "div", "", "buttons");
      button(
        historyActions,
        String(index),
        `Restore · ${date(copy.time)} · ${summary(copy.value)}`,
        "secondary",
      );
    });
    section.append(details);
  }
}
