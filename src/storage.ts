import {
  GENERATOR_VERSION,
  MAX_LEVEL_ID,
  seedForLevel,
} from "./content/procedural";
import { hasStatefulSpots, spotStates } from "./core/directionals";
import { fragileKeys } from "./core/fragile";
import { closedGateKeys } from "./core/locks";
import { createGameState } from "./core/game-state";
import { overlappingArrowIds } from "./core/overlap";
import {
  arrowTrack,
  maximumOffset,
  settledPathOf,
  stopKeys,
} from "./core/stops";
import { cellKey } from "./core/topology";
import { linkHeading } from "./core/wormholes";
import type {
  Cell,
  GameState,
  Heading,
  LevelDefinition,
  MoveTarget,
} from "./core/types";
import { deleteArrowState, verifiesDeleteFinish } from "./core/delete-arrow";
import {
  canUndo,
  gameStateKey,
  undoState,
  type UndoSnapshot,
} from "./core/undo";
import {
  type Economy,
  emptyEconomy,
  isEconomy,
  migrateEconomy,
  rewardCompletion,
  spendHint,
  spendCoins,
  UNDO_COST,
  DELETE_COST,
} from "./economy";

const STORAGE_KEY = "par-arrows:campaign:v1";
const SETTINGS_KEY = "par-arrows:settings:v1";
const CONTENT_VERSION = 18;

export interface CampaignSave {
  readonly currentLevelId: number;
  readonly unlockedLevelId: number;
  readonly state: GameState;
  readonly tutorialComplete: boolean;
  /** `layoutFingerprint` of the current level; a current save resumes only on a match. */
  readonly layout?: string;
  readonly undo?: UndoSnapshot | null;
  readonly tutorialStep?: number;
}

/** The complete campaign row exchanged with the optional cloud-save adapter. */
export interface CloudCampaign extends CampaignSave {
  readonly economy: Economy;
  readonly contentVersion: typeof CONTENT_VERSION;
  readonly generatorVersion: typeof GENERATOR_VERSION;
  readonly seed: string;
  readonly layout: string;
  readonly undo: UndoSnapshot | null;
}

export interface LoadedCampaign extends CampaignSave {
  readonly undo: UndoSnapshot | null;
  /** Undefined means a malformed wallet was preserved and purchases are blocked. */
  readonly economy: Economy | undefined;
  /** Resolved for this session only. It is never written to local storage. */
  readonly level: LevelDefinition;
}

export interface PlayerSettings {
  readonly gridLines: boolean;
  /** Where interior grid lines sit: between cells (lane) or through centers (line). */
  readonly gridAlignment: "lane" | "line";
  readonly reducedMotion: boolean;
  readonly theme: "system" | "light" | "dark";
  /** Intro levels whose interactive walkthrough has already been shown. */
  readonly tutorialSeenLevels: readonly number[];
  /** Set once the player closes the mobile install dialog. */
  readonly installPromptDismissed?: true;
}

export interface StorageResult<T> {
  readonly value: T | undefined;
  readonly recovered: boolean;
  readonly contentUpdated: boolean;
}

type StoredCampaign = Omit<Partial<CampaignSave>, "layout" | "undo"> & {
  readonly undo?: unknown;
  readonly economy?: unknown;
  readonly contentVersion?: unknown;
  readonly seed?: unknown;
  readonly layout?: unknown;
};

function consistentMetadata(value: unknown): value is StoredCampaign & {
  currentLevelId: number;
  unlockedLevelId: number;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as StoredCampaign;
  return (
    isLevelId(row.currentLevelId) &&
    isLevelId(row.unlockedLevelId) &&
    row.unlockedLevelId >= row.currentLevelId
  );
}

function economyOf(stored: StoredCampaign | undefined): Economy | undefined {
  if (stored && Object.hasOwn(stored, "economy"))
    return isEconomy(stored.economy) ? stored.economy : undefined;
  return consistentMetadata(stored)
    ? migrateEconomy(stored.unlockedLevelId)
    : emptyEconomy();
}

/** Read-only refresh for wallet changes made by another tab. */
export function campaignEconomy(): Economy | undefined {
  try {
    const raw = getStore()?.getItem(STORAGE_KEY);
    return economyOf(raw ? (JSON.parse(raw) as StoredCampaign) : undefined);
  } catch {
    return undefined;
  }
}

const DEFAULT_SETTINGS: PlayerSettings = {
  gridLines: true,
  gridAlignment: "lane",
  reducedMotion: false,
  theme: "system",
  tutorialSeenLevels: [],
};

function getStore(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function isLevelId(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= MAX_LEVEL_ID
  );
}

function sha1Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const words: number[] = [];
  for (let index = 0; index < bytes.length; index += 1) {
    words[index >> 2] =
      (words[index >> 2] ?? 0) |
      ((bytes[index] as number) << (24 - (index % 4) * 8));
  }
  const bitLength = bytes.length * 8;
  words[bitLength >> 5] =
    (words[bitLength >> 5] ?? 0) | (0x80 << (24 - (bitLength % 32)));
  words[(((bitLength + 64) >> 9) << 4) + 15] = bitLength;
  let a = 0x67452301;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;
  let e = 0xc3d2e1f0;
  const w = new Int32Array(80);
  for (let block = 0; block < words.length; block += 16) {
    for (let t = 0; t < 80; t += 1) {
      if (t < 16) {
        w[t] = words[block + t] ?? 0;
      } else {
        const x =
          (w[t - 3] as number) ^
          (w[t - 8] as number) ^
          (w[t - 14] as number) ^
          (w[t - 16] as number);
        w[t] = (x << 1) | (x >>> 31);
      }
    }
    let aa = a;
    let bb = b;
    let cc = c;
    let dd = d;
    let ee = e;
    for (let t = 0; t < 80; t += 1) {
      let f: number;
      let k: number;
      if (t < 20) {
        f = (bb & cc) | (~bb & dd);
        k = 0x5a827999;
      } else if (t < 40) {
        f = bb ^ cc ^ dd;
        k = 0x6ed9eba1;
      } else if (t < 60) {
        f = (bb & cc) | (bb & dd) | (cc & dd);
        k = 0x8f1bbcdc;
      } else {
        f = bb ^ cc ^ dd;
        k = 0xca62c1d6;
      }
      const temp =
        (((aa << 5) | (aa >>> 27)) + f + ee + k + (w[t] as number)) | 0;
      ee = dd;
      dd = cc;
      cc = (bb << 30) | (bb >>> 2);
      bb = aa;
      aa = temp;
    }
    a = (a + aa) | 0;
    b = (b + bb) | 0;
    c = (c + cc) | 0;
    d = (d + dd) | 0;
    e = (e + ee) | 0;
  }
  return [a, b, c, d, e]
    .map((word) => (word >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

/** Level definitions are never mutated, so a level's fingerprint is fixed. */
const FINGERPRINTS = new WeakMap<LevelDefinition, string>();

/** A short identity for a resolved level's exact layout. */
export function layoutFingerprint(level: LevelDefinition): string {
  let fingerprint = FINGERPRINTS.get(level);
  if (fingerprint === undefined) {
    fingerprint = sha1Hex(JSON.stringify(level)).slice(0, 16);
    FINGERPRINTS.set(level, fingerprint);
  }
  return fingerprint;
}

/**
 * Parked offsets must name remaining arrows only, stay inside each arrow's
 * track, and move a shared-tail group as one.
 */
function hasValidOffsets(
  value: unknown,
  level: LevelDefinition,
  remainingIds: ReadonlySet<string>,
  overlapGroups: ReadonlyMap<string, readonly string[]>,
): value is Readonly<Record<string, number>> {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const offsets = value as Record<string, unknown>;
  for (const [id, offset] of Object.entries(offsets)) {
    const arrow = level.arrows.find((candidate) => candidate.id === id);
    if (
      !arrow ||
      !remainingIds.has(id) ||
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > maximumOffset(level, arrow)
    ) {
      return false;
    }
  }
  const at = (id: string): number => {
    const offset = offsets[id];
    return typeof offset === "number" ? offset : 0;
  };
  for (const group of overlapGroups.values()) {
    if (group.some((id) => at(id) !== at(group[0] as string))) return false;
  }
  return true;
}

/**
 * No two remaining arrows may settle onto the same cell, whether an arrow is
 * parked by offset or by an exact settled path.
 */
function hasDisjointSettledArrows(
  level: LevelDefinition,
  remainingIds: ReadonlySet<string>,
  offsets: Readonly<Record<string, number>>,
  settledPaths: Readonly<Record<string, readonly Cell[]>>,
): boolean {
  // Shared-tail group members legitimately share cells; anyone else may not.
  const occupied = new Map<string, string>();
  for (const arrow of level.arrows) {
    if (!remainingIds.has(arrow.id)) continue;
    const group = overlappingArrowIds(level, arrow.id);
    for (const cell of settledPathOf(level, { offsets, settledPaths }, arrow)) {
      const key = cellKey(cell);
      const owner = occupied.get(key);
      if (owner !== undefined && !group.includes(owner)) return false;
      occupied.set(key, arrow.id);
    }
  }
  return true;
}

function isCell(value: unknown, gridSize: number): value is Cell {
  if (!value || typeof value !== "object") return false;
  const cell = value as Partial<Cell>;
  return (
    ["front", "back", "right", "left", "top", "bottom"].includes(
      cell.face ?? "",
    ) &&
    Number.isSafeInteger(cell.x) &&
    Number.isSafeInteger(cell.y) &&
    (cell.x ?? -1) >= 0 &&
    (cell.y ?? -1) >= 0 &&
    (cell.x ?? gridSize) < gridSize &&
    (cell.y ?? gridSize) < gridSize
  );
}

function reachableSettledPath(
  level: LevelDefinition,
  arrowId: string,
  expected: readonly Cell[],
): boolean {
  const arrow = level.arrows.find((candidate) => candidate.id === arrowId);
  if (!arrow || arrow.kind !== "double") return false;
  const wanted = expected.map(cellKey).join("|");
  const tracks = [
    arrowTrack(level, arrow),
    arrowTrack(level, { ...arrow, path: [...arrow.path].reverse() }),
  ];
  return tracks.some((track) =>
    Array.from(
      { length: Math.max(0, track.length - arrow.path.length + 1) },
      (_, start) => track.slice(start, start + arrow.path.length),
    ).some((path) => path.map(cellKey).join("|") === wanted),
  );
}

function hasValidSettledPaths(
  value: unknown,
  level: LevelDefinition,
  remainingIds: ReadonlySet<string>,
  groupedIds: ReadonlySet<string>,
): value is Readonly<Record<string, readonly Cell[]>> {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const statefulLevel = hasStatefulSpots(level);
  for (const [id, pathValue] of Object.entries(value)) {
    const arrow = level.arrows.find((candidate) => candidate.id === id);
    // A shared-tail group parks by one offset shared across its members.
    if (
      !arrow ||
      groupedIds.has(id) ||
      (arrow.kind !== "double" && !statefulLevel) ||
      !remainingIds.has(id) ||
      !Array.isArray(pathValue) ||
      pathValue.length !== arrow.path.length ||
      !pathValue.every((cell) => isCell(cell, level.gridSize))
    ) {
      return false;
    }
    const path = pathValue as readonly Cell[];
    if (new Set(path.map(cellKey)).size !== path.length) return false;
    for (let index = 1; index < path.length; index += 1) {
      const previous = path[index - 1];
      const current = path[index];
      if (
        !previous ||
        !current ||
        // A parked path may straddle a wormhole, so consecutive cells may
        // be a portal jump rather than an adjacency.
        !linkHeading(level, previous, current)
      ) {
        return false;
      }
    }
    if (arrow.kind === "double") {
      if (!reachableSettledPath(level, id, path)) return false;
    } else {
      // Flip- and rotor-level tracks depend on spot state, so a parked single is checked structurally and must rest on a stop.
      const head = path[path.length - 1];
      if (!head || !stopKeys(level).has(cellKey(head))) return false;
    }
  }
  return true;
}

/**
 * Stored spot directions may name only flip and rotor spots, each holding one
 * of the directions it cycles through: a flip its own axis, a rotor any
 * quarter-turn.
 */
function hasValidSpotHeadings(value: unknown, level: LevelDefinition): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const [key, heading] of Object.entries(value)) {
    const spot = (level.directionals ?? []).find(
      (entry) => cellKey(entry.cell) === key,
    );
    if (spot?.kind !== "flip" && spot?.kind !== "rotor") return false;
    if (!spotStates(spot).includes(heading as Heading)) return false;
  }
  return true;
}

/**
 * Collapsed cells must be distinct authored fragile cells that no remaining
 * arrow sits on: an arrow can never rest over a hole, and a cell under a
 * parked body is still pending.
 */
function hasValidCollapsed(
  value: unknown,
  level: LevelDefinition,
  covered: ReadonlySet<string>,
): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    return false;
  const fragile = fragileKeys(level);
  return value.every(
    (key) => typeof key === "string" && fragile.has(key) && !covered.has(key),
  );
}

/**
 * Fallen arrows are removed arrows. A shared-tail group falls as one, so its
 * members are all present or all absent.
 */
function hasValidFallenIds(
  value: unknown,
  level: LevelDefinition,
  remainingIds: ReadonlySet<string>,
): value is readonly string[] {
  if (value === undefined) return true;
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    return false;
  if (value.length > 0 && !(level.fragile?.length ?? 0)) return false;
  const fallen = new Set<string>();
  for (const id of value) {
    if (typeof id !== "string" || remainingIds.has(id)) return false;
    if (!level.arrows.some((arrow) => arrow.id === id)) return false;
    fallen.add(id);
  }
  return [...fallen].every((id) =>
    overlappingArrowIds(level, id).every((member) => fallen.has(member)),
  );
}

/**
 * Opened locks must be distinct authored lock ids. An unlock never costs a
 * life, so it takes no part in the lives check.
 */
function hasValidUnlocked(value: unknown, level: LevelDefinition): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    return false;
  const ids = new Set((level.locks ?? []).map((lock) => lock.id));
  return value.every((id) => typeof id === "string" && ids.has(id));
}

function hasValidFailedPositions(
  value: unknown,
  level: LevelDefinition,
): value is readonly string[] {
  if (value === undefined) return true;
  if (!Array.isArray(value) || new Set(value).size !== value.length)
    return false;
  const doubles = level.arrows
    .filter((arrow) => arrow.kind === "double")
    .sort((left, right) => right.id.length - left.id.length);
  return value.every((key) => {
    if (typeof key !== "string") return false;
    const arrow = doubles.find((candidate) =>
      key.startsWith(`${candidate.id}:`),
    );
    if (!arrow) return false;
    const encoded = key.slice(arrow.id.length + 1);
    const path = encoded.split("|").map((part): Cell | undefined => {
      const [face, x, y] = part.split(":");
      const candidate = { face, x: Number(x), y: Number(y) };
      return isCell(candidate, level.gridSize) ? candidate : undefined;
    });
    return (
      path.length === arrow.path.length &&
      path.every((cell): cell is Cell => cell !== undefined) &&
      reachableSettledPath(level, arrow.id, path)
    );
  });
}

function isState(value: unknown, level: LevelDefinition): value is GameState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<GameState>;
  const ids = level.arrows.map((arrow) => arrow.id);
  const remaining = candidate.remainingIds;
  const failed = candidate.failedIds;
  const lives = candidate.lives;
  const revision = candidate.revision;
  if (typeof lives !== "number" || typeof revision !== "number") return false;
  if (
    !Array.isArray(remaining) ||
    !Array.isArray(failed) ||
    remaining.length > level.arrows.length ||
    failed.length > level.arrows.length
  ) {
    return false;
  }
  const validIds = (values: unknown[]): boolean =>
    values.every((id) => typeof id === "string" && ids.includes(id));
  const unique = (values: unknown[]): boolean =>
    new Set(values).size === values.length;
  const remainingIds = new Set(remaining as string[]);
  const failedIds = new Set(failed as string[]);
  const overlapGroups = new Map<string, readonly string[]>();
  for (const id of ids) {
    const group = overlappingArrowIds(level, id);
    if (group.length > 1) overlapGroups.set(group[0] as string, group);
  }
  const completeForGroups = (values: ReadonlySet<string>): boolean =>
    [...overlapGroups.values()].every((group) => {
      const membersPresent = group.filter((id) => values.has(id)).length;
      return membersPresent === 0 || membersPresent === group.length;
    });
  if (!completeForGroups(remainingIds) || !completeForGroups(failedIds))
    return false;
  const groupedIds = new Set([...overlapGroups.values()].flat());
  const removedLogicalCount =
    ids.filter((id) => !groupedIds.has(id) && !remainingIds.has(id)).length +
    [...overlapGroups.values()].filter(
      (group) => !remainingIds.has(group[0] as string),
    ).length;
  const fallen = candidate.fallenIds;
  if (!hasValidFallenIds(fallen, level, remainingIds)) return false;
  const fallenIds = new Set(fallen ?? []);
  // Every fall costs one life, counted once per group like a failure.
  const fallenLogicalCount =
    [...fallenIds].filter((id) => !groupedIds.has(id)).length +
    [...overlapGroups.values()].filter((group) =>
      fallenIds.has(group[0] as string),
    ).length;
  const failedLogicalCount =
    (failed as string[]).filter((id) => !groupedIds.has(id)).length +
    [...overlapGroups.values()].filter((group) =>
      failedIds.has(group[0] as string),
    ).length +
    (candidate.failedPositions?.length ?? 0) +
    fallenLogicalCount;
  const offsets = candidate.offsets;
  if (!hasValidOffsets(offsets, level, remainingIds, overlapGroups)) {
    return false;
  }
  const settledPaths = candidate.settledPaths;
  if (!hasValidSettledPaths(settledPaths, level, remainingIds, groupedIds)) {
    return false;
  }
  if (
    !hasDisjointSettledArrows(
      level,
      remainingIds,
      offsets ?? {},
      settledPaths ?? {},
    )
  ) {
    return false;
  }
  if (!hasValidFailedPositions(candidate.failedPositions, level)) {
    return false;
  }
  if (!hasValidSpotHeadings(candidate.spotHeadings, level)) {
    return false;
  }
  const covered = new Set<string>();
  for (const arrow of level.arrows) {
    if (!remainingIds.has(arrow.id)) continue;
    for (const cell of settledPathOf(
      level,
      { offsets: offsets ?? {}, settledPaths: settledPaths ?? {} },
      arrow,
    )) {
      covered.add(cellKey(cell));
    }
  }
  if (!hasValidCollapsed(candidate.collapsed, level, covered)) return false;
  if (!hasValidUnlocked(candidate.unlocked, level)) return false;
  // No arrow ever rests on a closed gate: a head only reaches one after its
  // key has opened it.
  for (const key of closedGateKeys(level, candidate.unlocked)) {
    if (covered.has(key)) return false;
  }
  // A fall that spends the last life loses even when it empties the board;
  // otherwise an empty board is won.
  const expectedStatus =
    lives === 0 && (remaining?.length !== 0 || fallenLogicalCount > 0)
      ? "lost"
      : remaining?.length === 0
        ? "won"
        : lives === 0
          ? "lost"
          : "playing";
  return (
    candidate.levelId === level.id &&
    validIds(remaining) &&
    validIds(failed) &&
    unique(remaining) &&
    unique(failed) &&
    Number.isSafeInteger(lives) &&
    lives >= 0 &&
    lives <= level.lives &&
    lives === level.lives - failedLogicalCount &&
    !(remaining.length === 0 && lives === 0 && fallenLogicalCount === 0) &&
    Number.isSafeInteger(revision) &&
    // A fall is one move that both removes and costs, so it counts once.
    revision >= removedLogicalCount + failedLogicalCount - fallenLogicalCount &&
    candidate.status === expectedStatus
  );
}

function readUndo(
  value: unknown,
  level: LevelDefinition,
  current: GameState,
): UndoSnapshot | null {
  try {
    if (!value || typeof value !== "object") return null;
    const record = value as Partial<UndoSnapshot>;
    if (
      record.version !== 1 ||
      typeof record.id !== "string" ||
      !record.id.length ||
      record.id.length > 128 ||
      typeof record.tutorialComplete !== "boolean" ||
      (record.kind !== undefined &&
        !["move", "delete"].includes(record.kind)) ||
      (record.tutorialStep !== undefined &&
        (!Number.isSafeInteger(record.tutorialStep) ||
          record.tutorialStep < 0 ||
          record.tutorialStep > 100)) ||
      !record.target ||
      typeof record.target.arrowId !== "string" ||
      !["head", "tail"].includes(record.target.endpoint) ||
      !isState(record.before, level)
    )
      return null;
    return canUndo(level, current, record as UndoSnapshot)
      ? (record as UndoSnapshot)
      : null;
  } catch {
    return null;
  }
}

export function hasCloudCampaignShape(value: unknown): value is CloudCampaign {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Partial<CloudCampaign>;
  return (
    consistentMetadata(row) &&
    typeof row.layout === "string" &&
    typeof row.seed === "string" &&
    row.contentVersion === CONTENT_VERSION &&
    row.generatorVersion === GENERATOR_VERSION &&
    !!row.state &&
    typeof row.state === "object" &&
    !Array.isArray(row.state) &&
    typeof row.tutorialComplete === "boolean" &&
    isEconomy(row.economy) &&
    (row.undo === null ||
      (typeof row.undo === "object" && !Array.isArray(row.undo))) &&
    (row.tutorialStep === undefined ||
      (Number.isSafeInteger(row.tutorialStep) &&
        row.tutorialStep >= 0 &&
        row.tutorialStep <= 100))
  );
}

/** Read the authoritative persisted campaign row for cloud synchronization. */
export function readCloudCampaign(): CloudCampaign {
  const raw = getStore()?.getItem(STORAGE_KEY);
  if (!raw) throw new Error("Campaign save is missing");
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new Error("Campaign save is malformed");
  }
  if (!hasCloudCampaignShape(decoded))
    throw new Error("Campaign save is malformed");
  return decoded;
}

/** Validate a cloud row against the exact current level without generating content. */
export function validCloudCampaign(
  value: unknown,
  level: LevelDefinition,
): value is CloudCampaign {
  try {
    if (!hasCloudCampaignShape(value)) return false;
    if (
      value.currentLevelId !== level.id ||
      value.layout !== layoutFingerprint(level) ||
      value.seed !== seedForLevel(level.id) ||
      !isState(value.state, level)
    )
      return false;
    return value.undo === null || !!readUndo(value.undo, level, value.state);
  } catch {
    return false;
  }
}

/** Replace the local row only when the caller still owns the expected revision. */
export function replaceCloudCampaign(
  value: CloudCampaign,
  expected: string,
  valid: () => boolean,
): Promise<boolean> {
  return campaignWrite(() => {
    try {
      if (!valid()) return false;
      const store = getStore();
      if (!store) return false;
      const previous = store.getItem(STORAGE_KEY);
      if (previous !== expected) return false;
      store.setItem("par-arrows:campaign:recovery:v1", previous);
      store.setItem(STORAGE_KEY, JSON.stringify(value));
      return true;
    } catch {
      return false;
    }
  });
}

function sameAttempt(
  stored: StoredCampaign | undefined,
  value: CampaignSave,
): boolean {
  return (
    consistentMetadata(stored) &&
    stored.currentLevelId === value.currentLevelId &&
    stored.contentVersion === CONTENT_VERSION &&
    stored.layout === value.layout &&
    stored.seed === seedForLevel(value.currentLevelId) &&
    !!stored.state &&
    gameStateKey(stored.state, true) === gameStateKey(value.state, true)
  );
}

/** Refresh only history belonging to this exact persisted attempt. */
export function campaignUndo(
  level: LevelDefinition,
  value: CampaignSave,
): UndoSnapshot | null {
  try {
    const raw = getStore()?.getItem(STORAGE_KEY);
    const stored = raw ? (JSON.parse(raw) as StoredCampaign) : undefined;
    return sameAttempt(stored, value)
      ? readUndo(stored?.undo, level, value.state)
      : null;
  } catch {
    return null;
  }
}

function removeStoredCampaign(store: Storage): void {
  try {
    store.removeItem(STORAGE_KEY);
  } catch {
    // Storage can be unavailable in private or embedded browser contexts.
  }
}

/**
 * The saved campaign's furthest unlocked cube, or 1 when no consistent save
 * exists. Reads the metadata only — the state, layout and seed are not
 * validated here, because the settings guide only needs the unlock to pick
 * which mechanics have been met, and a save that fails this cheap check is
 * the same one loadCampaign would recover to a fresh start.
 */
export function campaignUnlockedLevelId(): number {
  const store = getStore();
  if (!store) return 1;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return 1;
    const decoded: unknown = JSON.parse(raw);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      return 1;
    }
    const parsed = decoded as {
      currentLevelId?: unknown;
      unlockedLevelId?: unknown;
    };
    const { currentLevelId, unlockedLevelId } = parsed;
    if (
      !isLevelId(currentLevelId) ||
      !isLevelId(unlockedLevelId) ||
      unlockedLevelId < currentLevelId
    ) {
      return 1;
    }
    return unlockedLevelId;
  } catch {
    return 1;
  }
}

/**
 * Restores persisted metadata then resolves the level. This does not write after
 * awaiting the resolver, so callers can discard stale results before persisting.
 */
export async function loadCampaign(
  resolveLevel: (id: number) => Promise<LevelDefinition>,
): Promise<StorageResult<LoadedCampaign>> {
  const store = getStore();
  if (!store) {
    return { value: undefined, recovered: true, contentUpdated: false };
  }

  let parsed: StoredCampaign | undefined;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) {
      return { value: undefined, recovered: false, contentUpdated: false };
    }
    const decoded: unknown = JSON.parse(raw);
    if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
      removeStoredCampaign(store);
      return { value: undefined, recovered: true, contentUpdated: false };
    }
    parsed = decoded as StoredCampaign;
  } catch {
    removeStoredCampaign(store);
    return { value: undefined, recovered: true, contentUpdated: false };
  }

  const { currentLevelId, unlockedLevelId } = parsed;
  if (
    !isLevelId(currentLevelId) ||
    !isLevelId(unlockedLevelId) ||
    unlockedLevelId < currentLevelId
  ) {
    removeStoredCampaign(store);
    return { value: undefined, recovered: true, contentUpdated: false };
  }

  const level = await resolveLevel(currentLevelId);
  if (level.id !== currentLevelId) {
    throw new Error(
      `Resolved level ${level.id} does not match ${currentLevelId}`,
    );
  }

  const layout = layoutFingerprint(level);
  const storedLayout = parsed.layout;
  const sameContent =
    parsed.contentVersion === CONTENT_VERSION &&
    typeof storedLayout === "string" &&
    storedLayout === layout &&
    parsed.seed === seedForLevel(currentLevelId);
  const compatible = sameContent && isState(parsed.state, level);
  const restored = parsed.state as GameState | undefined;
  const value: LoadedCampaign = compatible
    ? {
        currentLevelId,
        unlockedLevelId,
        state: {
          ...(restored as GameState),
          offsets: restored?.offsets ?? {},
          settledPaths: restored?.settledPaths ?? {},
          failedPositions: restored?.failedPositions ?? [],
          spotHeadings: restored?.spotHeadings ?? {},
          collapsed: restored?.collapsed ?? [],
          fallenIds: restored?.fallenIds ?? [],
          unlocked: restored?.unlocked ?? [],
        },
        tutorialComplete: parsed.tutorialComplete === true,
        layout,
        level,
        economy: economyOf(parsed),
        undo: readUndo(parsed.undo, level, restored as GameState),
        ...(Number.isSafeInteger(parsed.tutorialStep)
          ? { tutorialStep: parsed.tutorialStep as number }
          : {}),
      }
    : {
        currentLevelId,
        unlockedLevelId,
        state: createGameState(level),
        tutorialComplete: parsed.tutorialComplete === true,
        layout,
        level,
        economy: economyOf(parsed),
        undo: null,
      };

  return {
    value,
    recovered: !compatible,
    contentUpdated: !sameContent,
  };
}

/**
 * Persists the campaign with the concurrent-tab conflict policy: the writing
 * tab's attempt (current level, state, tutorial completion) becomes the
 * selected resume state — last writer wins — while unlockedLevelId merges
 * monotonically, so no tab can regress progress another tab already earned.
 * The merge only adopts a stored unlock from a structurally consistent save
 * (both ids valid, unlocked >= current), so a corrupt stored row can never
 * promote progress the player has not earned.
 */
export interface CampaignCommit {
  readonly saved: boolean;
  readonly economy: Economy | undefined;
  readonly error?:
    | "storage"
    | "wallet"
    | "funds"
    | "cancelled"
    | "delivery"
    | "delete"
    | "undo";
}

interface CommitOptions {
  readonly level?: LevelDefinition;
  /** Only an actual new gameplay move may create history. */
  readonly captureUndo?: boolean;
  readonly purchaseHint?: boolean;
  /** Checked inside the write lock, immediately before any debit. */
  readonly valid?: () => boolean;
  /** Synchronous delivery after a successful durable debit, inside the lock. */
  readonly delivered?: (economy: Economy) => void;
}

function writeCampaign(
  value: CampaignSave,
  options: CommitOptions = {},
): CampaignCommit {
  if (options.valid && !options.valid())
    return { saved: false, economy: undefined, error: "cancelled" };
  try {
    const store = getStore();
    if (!store || !consistentMetadata(value))
      return { saved: false, economy: undefined, error: "storage" };
    let stored: StoredCampaign | undefined;
    const raw = store.getItem(STORAGE_KEY);
    if (raw) {
      try {
        const decoded: unknown = JSON.parse(raw);
        if (decoded && typeof decoded === "object" && !Array.isArray(decoded))
          stored = decoded as StoredCampaign;
      } catch {
        // An unreadable save contributes neither progress nor wallet credit.
      }
    }
    const unlockedLevelId = consistentMetadata(stored)
      ? Math.max(stored.unlockedLevelId, value.unlockedLevelId)
      : value.unlockedLevelId;
    let economy = economyOf(stored);
    const priorEconomy = economy;
    if (options.purchaseHint) {
      if (!sameAttempt(stored, value))
        return { saved: false, economy, error: "cancelled" };
      if (value.state.status !== "playing" || value.state.lives <= 0)
        return { saved: false, economy, error: "cancelled" };
      if (!economy) return { saved: false, economy, error: "wallet" };
      const spent = spendHint(economy);
      if (!spent) return { saved: false, economy, error: "funds" };
      economy = spent;
    } else if (
      economy &&
      value.state.status === "won" &&
      value.state.levelId === value.currentLevelId &&
      value.state.lives > 0 &&
      value.state.remainingIds.length === 0
    ) {
      economy = rewardCompletion(economy, value.currentLevelId);
    }
    let undo: UndoSnapshot | null = null;
    if (options.level && value.undo) {
      const existing = readUndo(stored?.undo, options.level, value.state);
      if (existing?.id === value.undo.id) undo = existing;
      else if (
        options.captureUndo &&
        sameAttempt(stored, { ...value, state: value.undo.before })
      )
        undo = readUndo(value.undo, options.level, value.state);
    }
    store.setItem(
      STORAGE_KEY,
      JSON.stringify({
        currentLevelId: value.currentLevelId,
        unlockedLevelId,
        state: value.state,
        tutorialComplete: value.tutorialComplete,
        contentVersion: CONTENT_VERSION,
        generatorVersion: GENERATOR_VERSION,
        seed: seedForLevel(value.currentLevelId),
        layout: value.layout,
        undo,
        ...(value.tutorialStep === undefined
          ? {}
          : { tutorialStep: value.tutorialStep }),
        // A damaged wallet never becomes a second legacy migration or erases progress.
        economy: economy ?? stored?.economy ?? null,
      }),
    );
    if (options.purchaseHint && economy) {
      try {
        options.delivered?.(economy);
      } catch {
        // Delivery and debit share the lock; no intervening write is lost.
        if (raw === null) store.removeItem(STORAGE_KEY);
        else store.setItem(STORAGE_KEY, raw);
        return { saved: false, economy: priorEconomy, error: "delivery" };
      }
    }
    return { saved: true, economy };
  } catch {
    return { saved: false, economy: undefined, error: "storage" };
  }
}

/** Synchronous compatibility API. Runtime writes use commitCampaign's lock. */
export function saveCampaign(value: CampaignSave): boolean {
  return writeCampaign(value).saved;
}

let campaignWrites: Promise<unknown> = Promise.resolve();

/** Serialize local writes and, where supported, writes from other tabs. */
function campaignWrite<T>(write: () => T): Promise<T> {
  const next = campaignWrites.then(() => {
    if (typeof navigator !== "undefined" && navigator.locks)
      return navigator.locks.request("par-arrows:campaign", write);
    return write();
  });
  campaignWrites = next.catch(() => undefined);
  return next;
}

export async function commitCampaign(
  value: CampaignSave,
  options: CommitOptions = {},
): Promise<CampaignCommit> {
  try {
    return await campaignWrite(() => writeCampaign(value, options));
  } catch {
    return { saved: false, economy: undefined, error: "storage" };
  }
}

/** Debit, restore and consume history together under the existing save lock. */
export async function purchaseUndo(
  level: LevelDefinition,
  value: CampaignSave,
  options: {
    readonly valid: () => boolean;
    readonly delivered: (restored: CampaignSave, economy: Economy) => void;
  },
): Promise<CampaignCommit> {
  try {
    return await campaignWrite(() => {
      if (!options.valid())
        return {
          saved: false,
          economy: undefined,
          error: "cancelled",
        } as const;
      try {
        const store = getStore();
        const raw = store?.getItem(STORAGE_KEY);
        if (!store || !raw)
          return {
            saved: false,
            economy: undefined,
            error: "storage",
          } as const;
        const stored = JSON.parse(raw) as StoredCampaign;
        const economy = economyOf(stored);
        const entry =
          consistentMetadata(value) &&
          sameAttempt(stored, value) &&
          isState(stored.state, level)
            ? readUndo(stored.undo, level, value.state)
            : null;
        if (!entry || entry.id !== value.undo?.id)
          return { saved: false, economy, error: "undo" } as const;
        if (!economy)
          return { saved: false, economy, error: "wallet" } as const;
        const spent = spendCoins(economy, UNDO_COST);
        if (!spent) return { saved: false, economy, error: "funds" } as const;
        const restored: CampaignSave = {
          currentLevelId: value.currentLevelId,
          unlockedLevelId: Math.max(
            value.unlockedLevelId,
            stored.unlockedLevelId ?? 1,
          ),
          state: undoState(value.state, entry),
          tutorialComplete: entry.tutorialComplete,
          ...(value.layout === undefined ? {} : { layout: value.layout }),
          ...(entry.tutorialStep === undefined
            ? {}
            : { tutorialStep: entry.tutorialStep }),
          undo: null,
        };
        store.setItem(
          STORAGE_KEY,
          JSON.stringify({
            ...stored,
            ...restored,
            tutorialStep: entry.tutorialStep,
            economy: spent,
          }),
        );
        try {
          options.delivered(restored, spent);
        } catch {
          store.setItem(STORAGE_KEY, raw);
          return { saved: false, economy, error: "delivery" } as const;
        }
        return { saved: true, economy: spent } as const;
      } catch {
        return { saved: false, economy: undefined, error: "storage" } as const;
      }
    });
  } catch {
    return { saved: false, economy: undefined, error: "storage" };
  }
}

/** A worker proof is replayed against the authoritative attempt before spending. */
export async function purchaseDelete(
  level: LevelDefinition,
  value: CampaignSave,
  target: MoveTarget,
  certificate: readonly MoveTarget[],
  options: {
    readonly id: string;
    readonly valid: () => boolean;
    readonly delivered: (completed: CampaignSave, economy: Economy) => void;
  },
): Promise<CampaignCommit> {
  try {
    return await campaignWrite(() => {
      if (!options.valid())
        return {
          saved: false,
          economy: undefined,
          error: "cancelled",
        } as const;
      try {
        const store = getStore();
        const raw = store?.getItem(STORAGE_KEY);
        if (!store || !raw)
          return {
            saved: false,
            economy: undefined,
            error: "storage",
          } as const;
        const stored = JSON.parse(raw) as StoredCampaign;
        const economy = economyOf(stored);
        if (
          !consistentMetadata(value) ||
          !sameAttempt(stored, value) ||
          !isState(stored.state, level) ||
          typeof options.id !== "string" ||
          !options.id ||
          options.id.length > 128
        )
          return { saved: false, economy, error: "delete" } as const;
        const state = deleteArrowState(level, value.state, target);
        if (
          !state ||
          !isState(state, level) ||
          !verifiesDeleteFinish(level, state, certificate)
        )
          return { saved: false, economy, error: "delete" } as const;
        if (!economy)
          return { saved: false, economy, error: "wallet" } as const;
        let spent = spendCoins(economy, DELETE_COST);
        if (!spent) return { saved: false, economy, error: "funds" } as const;
        if (state.status === "won") spent = rewardCompletion(spent, level.id);
        const undo: UndoSnapshot = {
          version: 1,
          id: options.id,
          kind: "delete",
          before: value.state,
          target,
          tutorialComplete: value.tutorialComplete,
          ...(value.tutorialStep === undefined
            ? {}
            : { tutorialStep: value.tutorialStep }),
        };
        const completed: CampaignSave = {
          ...value,
          state,
          undo,
          tutorialComplete:
            value.tutorialComplete ||
            (level.id === 1 && state.status === "won"),
          unlockedLevelId: Math.max(
            value.unlockedLevelId,
            stored.unlockedLevelId ?? 1,
            state.status === "won"
              ? Math.min(MAX_LEVEL_ID, level.id + 1)
              : level.id,
          ),
        };
        store.setItem(
          STORAGE_KEY,
          JSON.stringify({ ...stored, ...completed, economy: spent }),
        );
        try {
          options.delivered(completed, spent);
        } catch {
          store.setItem(STORAGE_KEY, raw);
          return { saved: false, economy, error: "delivery" } as const;
        }
        return { saved: true, economy: spent } as const;
      } catch {
        return { saved: false, economy: undefined, error: "storage" } as const;
      }
    });
  } catch {
    return { saved: false, economy: undefined, error: "storage" };
  }
}

/** Reset joins the same queue so an older pending write cannot resurrect coins. */
export function resetCampaign(): Promise<void> {
  return campaignWrite(() => clearCampaign());
}

export function loadSettings(): PlayerSettings {
  try {
    const raw = getStore()?.getItem(SETTINGS_KEY);
    const parsed = raw
      ? (JSON.parse(raw) as Partial<PlayerSettings>)
      : undefined;
    const theme = parsed?.theme;
    const seen = Array.isArray(parsed?.tutorialSeenLevels)
      ? parsed.tutorialSeenLevels
      : [];
    const tutorialSeenLevels: number[] = [];
    for (const levelId of seen)
      if (isLevelId(levelId) && !tutorialSeenLevels.includes(levelId))
        tutorialSeenLevels.push(levelId);
    return {
      gridLines: parsed?.gridLines !== false,
      gridAlignment: parsed?.gridAlignment === "line" ? "line" : "lane",
      reducedMotion: parsed?.reducedMotion === true,
      theme:
        theme === "light" || theme === "dark" || theme === "system"
          ? theme
          : "system",
      tutorialSeenLevels,
      ...(parsed?.installPromptDismissed === true
        ? { installPromptDismissed: true as const }
        : {}),
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function saveSettings(settings: PlayerSettings): boolean {
  try {
    getStore()?.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return Boolean(getStore());
  } catch {
    return false;
  }
}

export function clearCampaign(): void {
  try {
    getStore()?.removeItem(STORAGE_KEY);
  } catch {
    // No recovery action is available when storage is denied.
  }
}
