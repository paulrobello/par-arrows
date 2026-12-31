import "@fontsource-variable/manrope";

import { type CloudControls, setupCloud } from "./cloud";
import { LEVEL_ONE, WRAP_INTRO_LEVEL } from "./content/intro";
import { LevelLoader } from "./content/level-loader";
import { DIRECTIONAL_INTRO_LEVEL } from "./content/directional-intro";
import { OVERLAP_INTRO_LEVEL } from "./content/overlap-intro";
import { STOP_INTRO_LEVEL } from "./content/stop-intro";
import {
  parseLevelPreview,
  resolveLevelPreview,
} from "./content/level-preview";
import {
  GENERATOR_VERSION,
  MAX_LEVEL_ID,
  seedForLevel,
} from "./content/procedural";
import { spotHeadingAt } from "./core/directionals";
import { pendingCollapseKeys } from "./core/fragile";
import { applyMove, createGameState, simulateMove } from "./core/game-state";
import {
  canUndo,
  changesGameplay,
  fatalCollisionForUndo,
  type UndoSnapshot,
} from "./core/undo";
import { deleteTargetUnavailable } from "./core/delete-arrow";
import { DeletePlanner } from "./delete-planner";
import { settledPathOf } from "./core/stops";
import { resolvePick } from "./pick";
import { overlappingArrowIds } from "./core/overlap";
import { cellKey } from "./core/topology";
import type {
  GameState,
  LevelDefinition,
  MoveKind,
  MoveResult,
  MoveTarget,
} from "./core/types";
import { PointerInput } from "./input";
import {
  type Economy,
  emptyEconomy,
  HINT_COST,
  UNDO_COST,
  DELETE_COST,
  COMPLETION_REWARD,
} from "./economy";
import {
  detectInstallContext,
  installSteps,
  PwaInstallPrompt,
  runningStandalone,
} from "./pwa";
import {
  arrowAnimationProgress,
  arrowMotionDuration,
  type MotionPhase,
  PuzzleRenderer,
} from "./render/renderer";
import {
  campaignEconomy,
  campaignUndo,
  commitCampaign,
  purchaseUndo,
  purchaseDelete,
  resetCampaign,
  type CampaignSave,
  type LoadedCampaign,
  layoutFingerprint,
  loadCampaign,
  campaignUnlockedLevelId,
  loadSettings,
  type PlayerSettings,
  type StorageResult,
  saveSettings,
} from "./storage";
import { TutorialRunner, scriptForLevel } from "./tutorial";
import { encounteredMechanics, MECHANIC_HELP, mechanicImagePath } from "./help";
import {
  APP_VERSION,
  markVersionReloaded,
  VersionWatcher,
} from "./version-watcher";

interface Motion {
  readonly result: MoveResult;
  readonly phase: MotionPhase;
  readonly duration: number;
  /** Lead-in beat before a detected life-losing move starts to travel. */
  readonly anticipation: number;
  elapsed: number;
  impactShown: boolean;
}

interface Celebration {
  elapsed: number;
}

interface Hint {
  readonly target: MoveTarget;
  phase: "rotating" | "flashing";
  elapsed: number;
  lit: boolean;
  delivering: boolean;
}

interface DeleteSelection {
  readonly id: string;
  phase: "selecting" | "checking" | "purchasing";
}

const CELEBRATION_DURATION = 2080;
const CONFETTI_COUNT = 56;
const HINT_FOCUS_DURATION = 600;
const HINT_FLASH_DURATION = 2400;
const HINT_FLASH_HALF_PULSE = 400;
const TUTORIAL_NUDGE_MS = 450;
const LIFE_LOST_FLASH_MS = 900;
const GAME_OVER_DELAY_MS = 2000;
/** Only a fatal collision retains its deliberate anticipation beat. */
const DOOMED_ANTICIPATION_MS = 240;
const MOUSE_PICK_MARGIN_PX = 6;
const TOUCH_PICK_MARGIN_PX = 44;

export class ParArrowsApp {
  private readonly root: HTMLElement;
  private readonly renderer: PuzzleRenderer;
  private readonly input: PointerInput<MoveTarget>;
  private readonly stage: HTMLElement;
  private readonly livesLabel: HTMLElement;
  private readonly arrowsLabel: HTMLElement;
  private readonly message: HTMLElement;
  private readonly levelForm: HTMLFormElement;
  private readonly levelInput: HTMLInputElement;
  private readonly levelSubmit: HTMLButtonElement;
  private readonly tutorial: HTMLElement;
  private readonly tutorialTitle: HTMLElement;
  private readonly tutorialCopy: HTMLElement;
  private readonly installDialog: HTMLDialogElement;
  private readonly installNow: HTMLButtonElement;
  private readonly installContext = detectInstallContext({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints ?? 0,
    standalone: runningStandalone(),
  });
  private readonly settingsButton: HTMLButtonElement;
  private readonly hintButton: HTMLButtonElement;
  private readonly undoButton: HTMLButtonElement;
  private readonly deleteButton: HTMLButtonElement;
  private readonly hintStatus: HTMLElement;
  private readonly gridLines: HTMLInputElement;
  private readonly gridAlignmentSelect: HTMLSelectElement;
  private readonly reducedMotion: HTMLInputElement;
  private readonly themeSelect: HTMLSelectElement;
  private readonly celebrationLayer: HTMLElement;
  private readonly loadingLayer: HTMLElement;
  private readonly previewBanner: HTMLElement;
  private readonly previewStatus: HTMLElement;
  private readonly previewExit: HTMLAnchorElement;
  private readonly loader = new LevelLoader();
  private readonly versionWatcher = new VersionWatcher((version) => {
    this.updateAvailable = version;
  });
  private readonly preview = resolveLevelPreview(
    parseLevelPreview(window.location.search),
  );
  private readonly systemMotionPreference = window.matchMedia(
    "(prefers-reduced-motion: reduce)",
  );
  private readonly systemThemePreference = window.matchMedia(
    "(prefers-color-scheme: dark)",
  );
  private level: LevelDefinition = LEVEL_ONE;
  private state: GameState = createGameState(LEVEL_ONE);
  private displayedState: GameState = this.state;
  private unlockedLevelId = 1;
  private economy: Economy | undefined = emptyEconomy();
  private savingAvailable = true;
  private campaignEpoch = 0;
  private cloud: CloudControls | undefined;
  private pendingSaves = 0;
  private tutorialComplete = false;
  private settings: PlayerSettings = loadSettings();
  private motion: Motion | undefined;
  private heldCollision: MoveResult | undefined;
  private gameOverDelay:
    | { readonly state: GameState; remaining: number; updatedAt: number }
    | undefined;
  private tutorialMove:
    | { arrowId: string; endpoint: MoveTarget["endpoint"]; kind: MoveKind }
    | undefined;
  private tutorialRunner: TutorialRunner | undefined;
  private tutorialNudgeMs = 0;
  private tutorialFocusTarget: MoveTarget | undefined;
  private tutorialFocusMs = 0;
  private lifeLostFlashMs = 0;
  private readonly pendingTaps: MoveTarget[] = [];
  private celebration: Celebration | undefined;
  private hint: Hint | undefined;
  private undo: UndoSnapshot | null = null;
  private undoBuying = false;
  private deletion: DeleteSelection | undefined;
  private deleteMessage = "";
  private readonly deletePlanner = new DeletePlanner();
  private animationFrame = 0;
  private lastTimestamp = 0;
  private appliedTheme: "light" | "dark" | undefined;
  private loading = true;
  private loadingError: string | undefined;
  private requestedLevelId = 1;
  private previewResolvedLevelId: number | undefined;
  private loadRequest = 0;
  private disposed = false;
  private updateAvailable: string | undefined;
  private retryPurpose: "restore" | "level" | undefined;

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <main class="app-shell">
        <aside class="preview-banner" id="preview-banner" hidden>
          <span id="preview-status">Test mode · Campaign progress is unchanged.</span>
          <a id="preview-exit" href="/">Return to campaign</a>
        </aside>
        <p class="wrap-intro" id="wrap-intro" hidden>Yellow edges carry arrows onto the next face. Try an arrow pointing toward the yellow line.</p>
        <header class="hud" aria-label="Puzzle status">
          <div class="brand"><span class="brand-mark">↗</span><span>Par Arrows</span></div>
          <div class="status-chip" role="status" aria-live="polite" aria-atomic="true"><strong id="arrows-label">0</strong><span class="arrows-caption">Arrows left</span></div>
          <div class="lives" aria-live="polite"><span class="lives-caption">LIVES</span><strong id="lives-label">5</strong></div>
        </header>
        <section class="game-stage" id="game-stage" aria-label="Interactive cube puzzle">
          <aside class="delete-selection" id="delete-selection" aria-label="Delete Arrow selection" hidden>
            <p id="delete-selection-copy" role="status" aria-live="polite">Choose an arrow to delete.</p>
            <button id="delete-cancel" data-action="delete-cancel" type="button">Cancel</button>
          </aside>
          <div class="tutorial-card" id="tutorial" aria-live="polite">
            <div class="tutorial-kicker">HOW IT WORKS</div>
            <h1 id="tutorial-title">Find the open way.</h1>
            <p id="tutorial-copy">A blocked arrow returns and turns red.</p>
            <p class="rotate-hint">Drag anywhere to rotate the cube.</p>
          </div>
          <div class="celebration-layer" id="celebration-layer" aria-hidden="true"></div>
          <div class="generation-layer" id="generation-layer" role="status" aria-live="polite" aria-atomic="true" hidden>
            <div class="generation-card"><strong id="generation-status">Preparing cube…</strong><button class="primary-button" data-action="generation-retry" type="button" hidden>Try again</button></div>
          </div>
          <div class="state-card" id="state-card" hidden>
            <div class="tutorial-kicker" id="state-kicker">CLEAR</div>
            <div class="victory-emblem" aria-hidden="true">★</div>
            <h2 id="state-title">Path complete</h2>
            <p id="state-copy">The next cube is ready.</p>
            <button class="primary-button" id="state-button" type="button">Next Level</button>
            <button class="primary-button" id="recovery-undo" data-action="undo" type="button" aria-describedby="undo-help coin-balance" hidden>Undo · ${UNDO_COST} coins</button>
          </div>
        </section>
        <nav class="control-dock" aria-label="Puzzle controls">
          <button class="dock-button" data-action="reset" type="button" aria-label="Reset camera view">⌖<span>View</span></button>
          <button class="dock-button" id="hint-button" data-action="hint" type="button" aria-label="Hint" aria-describedby="hint-price hint-help coin-balance">✦<span>Hint</span><span class="hint-price" id="hint-price">${HINT_COST} coins</span></button>
          <button class="dock-button" id="undo-button" data-action="undo" type="button" aria-label="Undo" aria-describedby="undo-price undo-help coin-balance">↶<span>Undo</span><span class="hint-price" id="undo-price">${UNDO_COST} coins</span></button>
          <button class="dock-button" id="delete-button" data-action="delete" type="button" aria-label="Delete Arrow" aria-describedby="delete-price delete-help coin-balance">⌫<span>Delete</span><span class="hint-price" id="delete-price">${DELETE_COST} coins</span></button>
          <button class="dock-button" data-action="retry" type="button">↻<span>Retry</span></button>
          <form class="level-picker" id="level-form"><label for="level-input">Cube</label><span class="coin-balance" id="coin-balance" aria-live="polite">0 coins</span><div><input id="level-input" aria-label="Choose an unlocked cube" inputmode="numeric" min="1" step="1" type="number" /><button type="submit">Go</button></div></form>
          <button class="dock-button" id="settings-button" type="button" aria-expanded="false">☼<span>Settings</span></button>
        </nav>
        <aside class="settings-panel" id="settings-panel" hidden>
          <label><input id="grid-lines" type="checkbox" /> Show grid lines</label>
          <label>Grid alignment<select id="grid-alignment"><option value="lane">Lanes</option><option value="line">Lines</option></select></label>
          <label><input id="reduced-motion" type="checkbox" /> Reduce movement</label>
          <label>Theme<select id="theme-select"><option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option></select></label>
          <button id="install-help-button" type="button">How to install</button>
          <section class="power-up-help" aria-label="Power-up information">
            <h3>Power-ups</h3>
            <p class="hint-help" id="hint-help"></p>
            <p class="hint-help" id="undo-help"></p>
            <p class="hint-help" id="delete-help"></p>
          </section>
          <section id="cloud-saves" hidden></section>
          <div class="mechanics-help">
            <h3>How mechanics work</h3>
            <ul id="mechanics-list"></ul>
            <p id="mechanics-more" hidden>
              Clear more cubes to meet new mechanics.
            </p>
          </div>
        </aside>
        <dialog class="install-dialog" id="install-dialog" aria-labelledby="install-title">
          <h2 id="install-title">Play full screen</h2>
          <p>Par Arrows looks best installed as an app: it runs full screen, without browser bars, and opens straight from your home screen.</p>
          <ol id="install-steps"></ol>
          <div class="install-actions">
            <button class="primary-button" id="install-now" type="button" hidden>Install now</button>
            <button id="install-close" type="button">Not now</button>
          </div>
        </dialog>
        <dialog class="mechanics-dialog" id="mechanics-dialog" aria-labelledby="mechanics-dialog-title">
          <img id="mechanics-dialog-image" alt="" />
          <h3 id="mechanics-dialog-title"></h3>
          <p id="mechanics-dialog-copy"></p>
          <button id="mechanics-dialog-close" type="button">Close</button>
        </dialog>
        <p class="gesture-help">Drag to orbit · <span class="zoom-help-mouse">Mouse wheel to zoom</span><span class="zoom-help-touch">Pinch to zoom</span> · press an exposed arrow to move it</p>
        <p class="screenreader-status" id="hint-status" aria-live="polite"></p>
        <p class="screenreader-status" id="undo-status" aria-live="polite"></p>
        <p class="screenreader-status" id="delete-status" aria-live="polite"></p>
        <div class="storage-note" id="storage-note" role="status"></div>
      </main>`;
    this.stage = this.requireElement("game-stage");
    this.livesLabel = this.requireElement("lives-label");
    this.arrowsLabel = this.requireElement("arrows-label");
    this.message = this.requireElement("storage-note");
    this.levelForm = this.requireElement("level-form") as HTMLFormElement;
    this.levelInput = this.requireElement("level-input") as HTMLInputElement;
    this.levelSubmit = this.levelForm.querySelector(
      "button",
    ) as HTMLButtonElement;
    if (!this.levelSubmit)
      throw new Error("Missing cube picker submit button.");
    this.tutorial = this.requireElement("tutorial");
    this.tutorialTitle = this.requireElement("tutorial-title");
    this.tutorialCopy = this.requireElement("tutorial-copy");
    this.installDialog = this.requireElement(
      "install-dialog",
    ) as HTMLDialogElement;
    this.installNow = this.requireElement("install-now") as HTMLButtonElement;
    this.settingsButton = this.requireElement(
      "settings-button",
    ) as HTMLButtonElement;
    this.hintButton = this.requireElement("hint-button") as HTMLButtonElement;
    this.undoButton = this.requireElement("undo-button") as HTMLButtonElement;
    this.deleteButton = this.requireElement(
      "delete-button",
    ) as HTMLButtonElement;
    this.hintStatus = this.requireElement("hint-status");
    this.gridLines = this.requireElement("grid-lines") as HTMLInputElement;
    this.gridAlignmentSelect = this.requireElement(
      "grid-alignment",
    ) as HTMLSelectElement;
    this.reducedMotion = this.requireElement(
      "reduced-motion",
    ) as HTMLInputElement;
    this.themeSelect = this.requireElement("theme-select") as HTMLSelectElement;
    this.celebrationLayer = this.requireElement("celebration-layer");
    this.loadingLayer = this.requireElement("generation-layer");
    this.previewBanner = this.requireElement("preview-banner");
    this.previewStatus = this.requireElement("preview-status");
    this.previewExit = this.requireElement("preview-exit") as HTMLAnchorElement;
    this.gridLines.checked = this.settings.gridLines;
    this.gridAlignmentSelect.value = this.settings.gridAlignment;
    this.reducedMotion.checked = this.settings.reducedMotion;
    this.themeSelect.value = this.settings.theme;
    this.renderer = new PuzzleRenderer(this.stage);
    this.renderer.setGridLines(this.settings.gridLines);
    this.renderer.setGridAlignment(this.settings.gridAlignment);
    this.applyTheme();
    this.input = new PointerInput<MoveTarget>(this.renderer.canvas, {
      pick: (x, y, pointerType) =>
        this.loading || this.loadingError
          ? undefined
          : this.resolvePick(x, y, pointerType),
      onPress: (id, committingTap) => {
        this.cancelHint();
        if (this.deletion && this.deletion.phase !== "selecting") return;
        // A confirmed tap clears its highlight in the launch render. Avoid
        // drawing the entire unchanged cube again before starting the move.
        if (committingTap && !this.deletion) return;
        const target =
          this.motion ||
          this.undoBuying ||
          id === undefined ||
          (!this.deletion && !this.gateAllows(id))
            ? undefined
            : id;
        if (
          target === undefined &&
          this.renderer.selectedArrowId() === undefined
        )
          return;
        this.renderer.setSelected(target, true, this.deletion !== undefined);
      },
      onTap: (id) => {
        if (this.motion?.phase === "rewind" || this.undoBuying) return;
        if (this.motion) {
          // Queue distinct targets in tap order; legality is evaluated against
          // the settled board when each target's turn actually arrives.
          if (
            this.state.status === "playing" &&
            this.state.remainingIds.includes(id.arrowId) &&
            !this.pendingTaps.some(
              (target) =>
                target.arrowId === id.arrowId &&
                target.endpoint === id.endpoint,
            )
          ) {
            this.pendingTaps.push(id);
          }
        } else {
          this.attempt(id);
          if (
            !this.motion &&
            !this.deletion &&
            this.renderer.selectedArrowId() !== undefined
          ) {
            this.renderer.setSelected(undefined);
          }
        }
      },
      onOrbit: (x, y) => {
        this.cancelHint();
        this.renderer.cancelFlightFollow();
        this.renderer.orbit(x, y);
      },
      onZoom: (amount) => {
        this.cancelHint();
        this.renderer.cancelFlightFollow();
        this.renderer.zoom(amount);
      },
    });
    this.bindControls();
    window.addEventListener("storage", this.handleWalletStorage);
    window.addEventListener("keydown", this.handleDeleteKey);
    this.systemMotionPreference.addEventListener(
      "change",
      this.handleMotionPreference,
    );
    this.systemThemePreference.addEventListener(
      "change",
      this.handleThemePreference,
    );
    this.renderer.setLevel(this.level, this.state);
    if (this.preview.active) {
      this.tutorialComplete = true;
      this.unlockedLevelId = MAX_LEVEL_ID;
      this.requestedLevelId =
        this.preview.requestedLevelId ?? this.preview.resolvedLevelId ?? 1;
      if (this.preview.error || this.preview.resolvedLevelId === undefined) {
        this.showPreviewError(
          this.preview.error ?? "No matching test cube was found.",
          this.requestedLevelId,
        );
      } else {
        void this.loadLevel(this.preview.resolvedLevelId);
      }
    } else {
      void this.restore();
    }
    this.installPrompt = new PwaInstallPrompt((available) =>
      this.updateInstallPrompt(available),
    );
    this.maybePromptInstall();
    this.installDebugApi();
    this.versionWatcher.start();
    this.renderUi();
    this.renderer.render();
    this.animationFrame = requestAnimationFrame(this.tick);
  }

  dispose(): void {
    this.disposed = true;
    this.cloud?.dispose();
    this.setHeldCollision(undefined);
    this.deletion = undefined;
    this.deletePlanner.cancel();
    window.removeEventListener("storage", this.handleWalletStorage);
    window.removeEventListener("keydown", this.handleDeleteKey);
    this.loadRequest += 1;
    cancelAnimationFrame(this.animationFrame);
    this.systemMotionPreference.removeEventListener(
      "change",
      this.handleMotionPreference,
    );
    this.systemThemePreference.removeEventListener(
      "change",
      this.handleThemePreference,
    );
    this.clearCelebration();
    this.cancelHint();
    this.input.dispose();
    this.loader.dispose();
    this.versionWatcher.dispose();
    this.renderer.dispose();
  }

  advanceTime(milliseconds: number): void {
    const steps = Math.max(1, Math.ceil(milliseconds / (1000 / 60)));
    for (let index = 0; index < steps; index += 1) {
      this.update(milliseconds / steps, milliseconds / steps);
    }
  }

  diagnosticText(): string {
    return JSON.stringify({
      mode: this.preview.active ? "preview" : "campaign",
      level: { id: this.level.id, title: this.level.title },
      pwaPrompt: {
        open: this.installDialog.open,
        browser: this.installContext.browser,
        mobile: this.installContext.mobile,
      },
      selectedArrowId: this.renderer.selectedArrowId(),
      selectedEndpoint: this.renderer.selectedEndpoint(),
      preview: {
        active: this.preview.active,
        ...(this.preview.active
          ? {
              requestedLevelId: this.requestedLevelId,
              ...(this.previewResolvedLevelId === undefined
                ? {}
                : { resolvedLevelId: this.previewResolvedLevelId }),
              ...(this.preview.feature
                ? { feature: this.preview.feature }
                : {}),
              ...(this.preview.wraps === undefined
                ? {}
                : { wraps: this.preview.wraps }),
              ...(this.loadingError ? { error: this.loadingError } : {}),
            }
          : {}),
      },
      wrappingEdges: this.renderer.wrappingEdgeCount(),
      wrappingEdgeOpacities: this.renderer.wrappingEdgeOpacities(),
      stops: (this.level.stops ?? []).map((cell) => cellKey(cell)),
      wormholes: this.level.wormholes?.map((hole, color) => ({
        id: hole.id,
        a: hole.a,
        b: hole.b,
        color,
      })),
      directionals: (this.level.directionals ?? []).map((spot) => ({
        cell: cellKey(spot.cell),
        heading: spot.heading,
        kind: spot.kind ?? "static",
        current: spotHeadingAt(
          this.level,
          spot.cell,
          this.displayedState.spotHeadings,
        ),
      })),
      // Flip and rotor spots a remaining arrow still covers: each advances
      // once that arrow moves off it.
      pendingFlips: (this.level.directionals ?? [])
        .filter((spot) => spot.kind === "flip" || spot.kind === "rotor")
        .map((spot) => cellKey(spot.cell))
        .filter((key) =>
          this.level.arrows.some(
            (arrow) =>
              this.displayedState.remainingIds.includes(arrow.id) &&
              settledPathOf(this.level, this.displayedState, arrow).some(
                (cell) => cellKey(cell) === key,
              ),
          ),
        ),
      spotGlyphTurns: this.renderer.spotGlyphTurns(),
      // Fragile cells, whether each has collapsed into a hole, and those a
      // remaining arrow still covers: each collapses once that arrow moves
      // off it. `fragileGlyphCollapse` is how far each hole currently shows.
      fragile: (this.level.fragile ?? []).map((cell) => ({
        cell: cellKey(cell),
        collapsed: (this.displayedState.collapsed ?? []).includes(
          cellKey(cell),
        ),
      })),
      pendingCollapses: [
        ...pendingCollapseKeys(this.level, this.displayedState),
      ],
      fragileGlyphCollapse: this.renderer.fragileCollapseProgress(),
      fallenIds: this.displayedState.fallenIds ?? [],
      // Each lock's gate and key and whether it is open; `lockGlyphOpen` is
      // how far each gate currently shows open.
      locks: (this.level.locks ?? []).map((lock, color) => ({
        id: lock.id,
        key: cellKey(lock.key),
        lock: cellKey(lock.lock),
        open: (this.displayedState.unlocked ?? []).includes(lock.id),
        color,
      })),
      unlockedIds: this.displayedState.unlocked ?? [],
      lockGlyphOpen: this.renderer.lockOpenProgress(),
      mirrors: (this.level.mirrors ?? []).map((mirror) => ({
        cell: cellKey(mirror.cell),
        orientation: mirror.orientation,
      })),
      leaps: (this.level.leaps ?? []).map((pad) => cellKey(pad)),
      parkedOffsets: Object.fromEntries(
        Object.entries(this.displayedState.offsets).filter(
          ([, offset]) => offset > 0,
        ),
      ),
      lives: this.displayedState.lives,
      coins: this.economy?.coins ?? null,
      hintCost: HINT_COST,
      undoCost: UNDO_COST,
      undoPurchasing: this.undoBuying,
      deleteCost: DELETE_COST,
      deletion: this.deletion ? { phase: this.deletion.phase } : null,
      undo: this.undo
        ? {
            available: this.undoUnavailable() === undefined,
            purchasing: this.undoBuying,
            target: this.undo.target,
          }
        : null,
      remainingIds: this.displayedState.remainingIds,
      failedIds: this.displayedState.failedIds,
      settledPaths: this.displayedState.settledPaths ?? {},
      renderedHeads: Object.fromEntries(
        this.state.remainingIds.map((id) => [
          id,
          this.renderer.arrowHeadPosition(id),
        ]),
      ),
      failedPositions: this.displayedState.failedPositions ?? [],
      overlappingGroups: this.level.arrows
        .map((arrow) => overlappingArrowIds(this.level, arrow.id))
        .filter(
          (ids, index) =>
            ids.length > 1 && ids[0] === this.level.arrows[index]?.id,
        ),
      moving: this.motion
        ? {
            arrowId: this.motion.result.arrowId,
            kind: this.motion.result.kind,
            phase: this.motion.phase,
            members: (this.motion.result.members ?? [this.motion.result]).map(
              (member) => ({
                arrowId: member.arrowId,
                headFace: this.renderer.arrowHeadFace(member.arrowId),
                headPosition: this.renderer.arrowHeadPosition(member.arrowId),
              }),
            ),
            headFace: this.renderer.arrowHeadFace(this.motion.result.arrowId),
            headPosition: this.renderer.arrowHeadPosition(
              this.motion.result.arrowId,
            ),
            elapsed: Math.round(this.motion.elapsed),
            duration: this.motion.duration,
            anticipation: this.motion.anticipation,
            speed: this.motionSpeed(),
          }
        : null,
      heldCollision: this.heldCollision
        ? {
            arrowId: this.heldCollision.arrowId,
            members: (this.heldCollision.members ?? [this.heldCollision]).map(
              (member) => ({
                arrowId: member.arrowId,
                headPosition: this.renderer.arrowHeadPosition(member.arrowId),
              }),
            ),
          }
        : null,
      gameOverDelayMs:
        this.gameOverDelay?.state === this.state
          ? Math.ceil(this.gameOverDelay.remaining)
          : 0,
      celebration: this.celebration
        ? {
            active: true,
            elapsed: Math.round(this.celebration.elapsed),
            duration: CELEBRATION_DURATION,
          }
        : { active: false, elapsed: 0, duration: CELEBRATION_DURATION },
      hint: this.hint
        ? {
            arrowId: this.hint.target.arrowId,
            endpoint: this.hint.target.endpoint,
            phase: this.hint.phase,
            elapsed: Math.round(this.hint.elapsed),
            lit: this.hint.lit,
            purchasing: this.hint.delivering && this.hint.phase === "rotating",
          }
        : null,
      loading: this.loading,
      loadingError: this.loadingError,
      generation:
        this.level.id >= 1
          ? {
              version: GENERATOR_VERSION,
              seed: seedForLevel(this.level.id),
            }
          : null,
      theme: {
        preference: this.settings.theme,
        resolved: this.resolvedTheme(),
      },
      gridLines: {
        enabled: this.settings.gridLines,
        alignment: this.settings.gridAlignment,
        visibleSegments: this.renderer.visibleGridLineCount(),
      },
      version: {
        current: APP_VERSION,
        updateAvailable: this.updateAvailable !== undefined,
      },
      camera: this.renderer.cameraDiagnostics(),
      keyFlights: this.renderer.keyFlightDiagnostics(),
      visibleProjectedArrowPositions: this.renderer
        .projectedArrows()
        .filter((arrow) => arrow.visible),
      coordinateSystem:
        "screen x grows right and y grows down from the canvas top-left",
    });
  }

  async loadLevel(levelId: number): Promise<void> {
    if (
      !Number.isSafeInteger(levelId) ||
      levelId < 1 ||
      levelId > MAX_LEVEL_ID
    ) {
      if (this.preview.active) {
        this.showPreviewError(
          `Level must be a whole number from 1 through ${MAX_LEVEL_ID}.`,
          levelId,
        );
      }
      return;
    }
    let targetLevelId = levelId;
    if (this.preview.active) {
      const selection = resolveLevelPreview(this.preview, levelId);
      if (selection.resolvedLevelId === undefined || selection.error) {
        this.showPreviewError(
          selection.error ?? "No matching test cube was found.",
          levelId,
        );
        return;
      }
      targetLevelId = selection.resolvedLevelId;
    }
    const request = ++this.loadRequest;
    this.requestedLevelId = levelId;
    this.cancelDelete();
    this.retryPurpose = "level";
    this.settleMotion();
    this.loading = true;
    this.loadingError = undefined;
    this.motion = undefined;
    this.undo = null;
    this.cancelHint();
    this.clearCelebration();
    this.renderUi();
    try {
      const level = await this.loader.load(targetLevelId);
      if (this.disposed || request !== this.loadRequest) return;
      this.level = level;
      this.state = createGameState(level);
      this.displayedState = this.state;
      this.tutorialRunner = undefined;
      this.unlockedLevelId = Math.max(this.unlockedLevelId, level.id);
      this.renderer.setLevel(level, this.state);
      if (this.preview.active) {
        this.previewResolvedLevelId = level.id;
        this.updatePreviewUrl(level.id);
      }
      await this.persist();
    } catch (error) {
      if (this.disposed || request !== this.loadRequest) return;
      this.loadingError =
        error instanceof Error ? error.message : "Could not prepare this cube.";
    } finally {
      if (!this.disposed && request === this.loadRequest) {
        this.loading = false;
        this.renderUi();
      }
    }
  }

  resetProgress(): void {
    if (this.preview.active) {
      void this.loadLevel(this.previewResolvedLevelId ?? this.requestedLevelId);
      return;
    }
    this.loadRequest += 1;
    this.cancelDelete();
    this.requestedLevelId = 1;
    this.retryPurpose = undefined;
    this.campaignEpoch += 1;
    this.undo = null;
    this.economy = emptyEconomy();
    this.savingAvailable = true;
    const resetting = resetCampaign();
    this.level = LEVEL_ONE;
    this.state = createGameState(LEVEL_ONE);
    this.displayedState = this.state;
    this.tutorialComplete = false;
    this.tutorialRunner = undefined;
    this.unlockedLevelId = 1;
    this.motion = undefined;
    this.setHeldCollision(undefined);
    this.pendingTaps.length = 0;
    this.tutorialNudgeMs = 0;
    this.lifeLostFlashMs = 0;
    this.clearLifeLostFlash();
    this.cancelHint();
    this.clearCelebration();
    this.loading = false;
    this.loadingError = undefined;
    this.renderer.setLevel(LEVEL_ONE, this.state);
    this.renderUi();
    if (this.cloud?.connected()) {
      const epoch = this.campaignEpoch;
      void resetting.then(async () => {
        if (this.disposed || epoch !== this.campaignEpoch) return;
        await this.persist();
        this.cloud?.saved(true);
      });
    }
  }

  private readonly tick = (timestamp: number): void => {
    const delta =
      this.lastTimestamp === 0
        ? 0
        : Math.min(50, timestamp - this.lastTimestamp);
    this.lastTimestamp = timestamp;
    this.update(delta);
    this.animationFrame = requestAnimationFrame(this.tick);
  };

  private update(delta: number, advancePresentationBy?: number): void {
    const delay = this.gameOverDelay;
    if (delay) {
      if (
        this.disposed ||
        this.loading ||
        this.state !== delay.state ||
        this.state.status !== "lost" ||
        !this.heldCollision
      ) {
        this.gameOverDelay = undefined;
      } else {
        // Physics caps slow frames; this pause still measures real time from
        // the rendered impact. advanceTime supplies controlled presentation time.
        const now = performance.now();
        const elapsed = Math.max(
          0,
          advancePresentationBy ?? now - delay.updatedAt,
        );
        delay.updatedAt = now;
        delay.remaining = Math.max(0, delay.remaining - elapsed);
        if (delay.remaining === 0) {
          this.gameOverDelay = undefined;
          this.renderUi();
        }
      }
    }
    if (this.tutorialNudgeMs > 0) {
      this.tutorialNudgeMs = Math.max(0, this.tutorialNudgeMs - delta);
      this.renderer.setTutorialNudge(this.tutorialNudgeMs > 0);
    }
    if (this.lifeLostFlashMs > 0) {
      this.lifeLostFlashMs = Math.max(0, this.lifeLostFlashMs - delta);
      if (this.lifeLostFlashMs === 0) this.clearLifeLostFlash();
    }
    if (this.updateAvailable && !this.loading && !this.motion) {
      markVersionReloaded(this.updateAvailable);
      this.updateAvailable = undefined;
      window.location.reload();
      return;
    }
    if (this.celebration) {
      this.celebration.elapsed += delta;
      if (this.celebration.elapsed >= CELEBRATION_DURATION) {
        this.clearCelebration();
        this.renderUi();
      }
    }
    if (this.tutorialFocusMs > 0 && !this.motion && !this.hint) {
      this.tutorialFocusMs += delta;
      const progress = Math.min(1, this.tutorialFocusMs / HINT_FOCUS_DURATION);
      this.renderer.animateHintFocus(progress);
      if (progress === 1) this.tutorialFocusMs = 0;
    }
    if (this.motion) {
      // Catch up with fast players without changing the serial game rules.
      // Keep stops, collisions, falls, guided lessons and key flights at
      // their normal presentation speed.
      this.motion.elapsed += delta * this.motionSpeed();
      // The anticipation beat holds the arrow still before a doomed move's
      // travel begins, so the slowdown reads as starting before the arrow.
      const travel = Math.max(
        0,
        this.motion.elapsed - this.motion.anticipation,
      );
      const progress = Math.min(1, travel / this.motion.duration);
      this.renderer.advanceFlights(delta, progress);
      this.renderer.animate(
        this.motion.result.arrowId,
        this.motion.result,
        arrowAnimationProgress(progress, this.motion.phase),
        this.motion.phase !== "move",
      );
      // A fall costs its life as the head turns into the hole, which the
      // track reaches at its surface share of travel.
      const impactAt =
        this.motion.phase === "rewind"
          ? undefined
          : this.motion.result.kind === "blocked"
            ? this.motion.phase === "impact"
              ? 1
              : 0.5
            : this.motion.result.kind === "fall"
              ? this.fallImpactProgress(this.motion.result)
              : undefined;
      if (
        impactAt !== undefined &&
        !this.motion.impactShown &&
        progress >= impactAt
      ) {
        this.motion.impactShown = true;
        this.displayedState = this.state;
        // A falling arrow is already off the board in `state`, but it keeps
        // diving until the move settles, so only a rebound restyles it here.
        if (this.motion.result.kind === "blocked")
          this.renderer.updateState(this.state);
        this.renderUi();
        this.flashLifeLost();
      }
      if (progress === 1) {
        this.finishMotion(this.motion.result.arrowId);
      }
      return;
    }
    if (this.hint) {
      this.updateHint(delta);
      return;
    }
    if (this.renderer.hasKeyFlights()) {
      this.renderer.advanceFlights(delta);
    }
  }

  private motionSpeed(): number {
    return this.pendingTaps.length > 0 &&
      this.motion?.phase === "move" &&
      this.motion.result.kind === "exit" &&
      !this.tutorialRunner &&
      !this.renderer.hasKeyFlights()
      ? 2.5
      : 1;
  }

  /** The share of a fall's travel at which its head reaches the hole. */
  private fallImpactProgress(result: MoveResult): number {
    const total = this.renderer.motionDistance(result.arrowId, result);
    const surface = ((result.route.length - 1) * 2) / this.level.gridSize;
    return total > 0 ? Math.min(1, surface / total) : 1;
  }

  /** One-shot HUD and stage flash marking the moment a life is lost. */
  private flashLifeLost(): void {
    this.lifeLostFlashMs = LIFE_LOST_FLASH_MS;
    const lives = this.livesLabel.closest(".lives");
    lives?.classList.add("life-lost");
    if (!this.shouldReduceMotion()) lives?.classList.add("life-lost-motion");
    this.requireElement("game-stage").classList.add("life-lost");
  }

  private clearLifeLostFlash(): void {
    this.lifeLostFlashMs = 0;
    document
      .querySelector(".lives")
      ?.classList.remove("life-lost", "life-lost-motion");
    this.requireElement("game-stage").classList.remove("life-lost");
  }

  /** During a scripted walkthrough, only the current step's arrows respond. */
  private gateAllows(target: MoveTarget): boolean {
    const gate = this.tutorialRunner?.gateTarget;
    if (!gate) return true;
    if (gate.endpoint !== undefined && gate.endpoint !== target.endpoint) {
      return false;
    }
    return overlappingArrowIds(this.level, target.arrowId).some((id) =>
      gate.arrowIds.has(id),
    );
  }

  /** Returns the queued save so automation can await a durable move. */
  private attempt(target: MoveTarget): Promise<void> | undefined {
    if (this.deletion) return this.chooseDeleteTarget(target);
    const { arrowId, endpoint } = target;
    this.cancelHint();
    // A new move must never begin while a gate still shows its padlock to
    // arrows that may legally pass it.
    this.renderer.snapKeyFlights();
    if (this.loading || this.loadingError || this.motion || this.undoBuying) {
      return;
    }
    if (!this.gateAllows(target)) {
      this.tutorialNudgeMs = TUTORIAL_NUDGE_MS;
      return;
    }
    const result = simulateMove(this.level, this.state, arrowId, endpoint);
    const next = applyMove(this.level, this.state, result);
    if (result.kind === "invalid" || next === this.state) {
      return;
    }
    const before = this.state;
    const useful = changesGameplay(before, next);
    if (!this.preview.active && useful) {
      this.undo = {
        version: 1,
        id: crypto.randomUUID(),
        before,
        target,
        tutorialComplete: this.tutorialComplete,
        ...(this.tutorialRunner
          ? { tutorialStep: this.tutorialRunner.stepIndex }
          : {}),
      };
    }
    this.state = next;
    this.setHeldCollision(undefined);
    this.tutorialMove = { arrowId, endpoint, kind: result.kind };
    if (next.status === "won") {
      this.unlockedLevelId = Math.max(
        this.unlockedLevelId,
        Math.min(MAX_LEVEL_ID, this.level.id + 1),
      );
    }
    const persisted = this.persist(useful);
    const phase: MotionPhase =
      result.kind === "blocked" && next.lives === 0 && before.lives > next.lives
        ? "impact"
        : "move";
    this.motion = {
      result,
      phase,
      elapsed: 0,
      impactShown: false,
      anticipation:
        phase === "impact" && !this.shouldReduceMotion()
          ? DOOMED_ANTICIPATION_MS
          : 0,
      duration: arrowMotionDuration(
        this.renderer.motionDistance(arrowId, result, phase === "impact"),
        result.kind,
        phase === "impact"
          ? this.shouldReduceMotion()
          : this.settings.reducedMotion,
        phase,
      ),
    };
    this.hintButton.disabled = true;
    this.undoButton.disabled = true;
    // One render launches the move: clearing the selection alone draws
    // nothing new, so it rides the animate pass instead of paying its own.
    this.renderer.setSelected(undefined, false);
    this.renderer.animate(arrowId, result, 0, phase === "impact");
    if (!this.settings.reducedMotion) {
      this.renderer.beginKeyFlights(result, this.motion.duration);
    }
    return persisted;
  }

  private finishMotion(arrowId: string): void {
    const motion = this.motion;
    this.motion = undefined;
    // One render lands the move: updateState applies the settled state and
    // settle re-lays the moved arrow, so the render rides settle's pass.
    this.renderer.updateState(this.state, false);
    if (motion?.phase === "impact") {
      this.renderer.animate(arrowId, motion.result, 0.5, true);
      this.setHeldCollision(motion.result);
    } else {
      this.renderer.settle(arrowId);
    }
    this.displayedState = this.state;
    if (motion?.phase === "rewind") {
      this.pendingTaps.length = 0;
      this.requireElement("undo-status").textContent =
        `Last move restored. ${UNDO_COST} coins spent.`;
      this.renderUi();
      return;
    }
    const move = this.tutorialMove;
    this.tutorialMove = undefined;
    if (move) this.tutorialRunner?.onMove(move);
    if (move && this.tutorialRunner && this.state.status !== "won")
      void this.persist();
    if (this.state.status === "won") {
      if (this.level.id === 1) this.tutorialComplete = true;
      this.tutorialRunner?.onWon();
      if (this.tutorialRunner) {
        this.markTutorialSeen(this.level.id);
        this.tutorialRunner = undefined;
      }
      this.unlockedLevelId = Math.max(
        this.unlockedLevelId,
        Math.min(MAX_LEVEL_ID, this.level.id + 1),
      );
      this.persist();
      this.startCelebration();
    }
    this.renderUi();
    if (this.state.status !== "playing") {
      this.pendingTaps.length = 0;
      return;
    }
    while (this.pendingTaps.length && !this.motion) {
      const target = this.pendingTaps.shift();
      if (target && this.state.remainingIds.includes(target.arrowId)) {
        this.attempt(target);
      }
    }
  }

  /** Records that a scripted intro level's walkthrough has been completed. */
  private markTutorialSeen(levelId: number): void {
    if (this.settings.tutorialSeenLevels.includes(levelId)) return;
    this.settings = {
      ...this.settings,
      tutorialSeenLevels: [...this.settings.tutorialSeenLevels, levelId],
    };
    if (!this.preview.active) saveSettings(this.settings);
  }

  /** Syncs the scripted walkthrough with the current level and board. */
  private attachTutorial(): void {
    const script = scriptForLevel(this.level.id);
    const active =
      !this.preview.active &&
      script !== undefined &&
      (!this.settings.tutorialSeenLevels.includes(this.level.id) ||
        this.tutorialRunner?.levelId === this.level.id) &&
      this.state.status === "playing";
    if (!active || !script) {
      this.tutorialRunner = undefined;
      this.renderer.setTutorialHighlight(undefined);
      this.tutorialFocusTarget = undefined;
      this.tutorialFocusMs = 0;
      return;
    }
    if (!this.tutorialRunner || this.tutorialRunner.levelId !== this.level.id) {
      this.tutorialRunner = new TutorialRunner(script);
      this.tutorialRunner.attach(this.state.remainingIds);
    }
    const highlightId = this.tutorialRunner.done
      ? undefined
      : this.tutorialRunner.current.highlightId;
    const endpoint = this.tutorialRunner.gateTarget?.endpoint ?? "head";
    const highlight = highlightId
      ? { arrowId: highlightId, endpoint }
      : undefined;
    this.renderer.setTutorialHighlight(highlight);
    if (
      highlight?.arrowId !== this.tutorialFocusTarget?.arrowId ||
      highlight?.endpoint !== this.tutorialFocusTarget?.endpoint
    ) {
      this.tutorialFocusTarget = highlight;
      this.tutorialFocusMs = 0;
      if (highlight !== undefined && !this.motion && !this.hint) {
        this.startTutorialFocus(highlight);
      }
    }
  }

  /**
   * Rotates the cube so a freshly highlighted scripted arrow is on screen;
   * a step that names an arrow must never leave it on a hidden face.
   */
  private startTutorialFocus(target: MoveTarget): void {
    if (!this.renderer.focusArrow(target)) return;
    if (this.shouldReduceMotion()) {
      this.renderer.animateHintFocus(1);
      return;
    }
    this.tutorialFocusMs = 0.01;
  }

  private async restore(): Promise<void> {
    if (this.preview.active) return;
    this.setHeldCollision(undefined);
    const request = ++this.loadRequest;
    this.retryPurpose = "restore";
    this.loading = true;
    this.loadingError = undefined;
    this.renderUi();
    let saved: StorageResult<LoadedCampaign>;
    try {
      saved = await loadCampaign((levelId) => {
        this.requestedLevelId = levelId;
        return this.loader.load(levelId);
      });
    } catch (error) {
      if (this.disposed || request !== this.loadRequest) return;
      this.loading = false;
      this.loadingError =
        error instanceof Error
          ? error.message
          : "Saved progress could not be loaded.";
      this.renderUi();
      return;
    }
    if (this.disposed || request !== this.loadRequest) return;
    if (saved.contentUpdated) {
      this.message.textContent =
        "Puzzle layouts were updated. This cube restarted, and your unlocked cubes are still available.";
    } else if (saved.recovered) {
      this.message.textContent =
        "Saved progress was unavailable, so this puzzle started fresh.";
    }
    if (saved.value) this.useCampaign(saved.value);
    // Persist migration even for a legacy save whose tutorial was incomplete.
    await this.persist();
    if (this.disposed || request !== this.loadRequest) return;
    this.showCampaign();
    this.cloud ??= setupCloud(this.requireElement("cloud-saves"), {
      current: () => this.level,
      load: (id) => this.loader.load(id),
      idle: () =>
        !this.disposed &&
        !this.loading &&
        !this.loadingError &&
        !this.pendingSaves &&
        !this.motion &&
        !this.undoBuying &&
        !this.deletion &&
        !this.hint?.delivering &&
        this.savingAvailable,
      restore: (save, level) => {
        this.campaignEpoch++;
        this.loadRequest++;
        this.requestedLevelId = level.id;
        this.pendingTaps.length = 0;
        this.tutorialMove = undefined;
        this.cancelHint();
        this.clearLifeLostFlash();
        this.clearCelebration();
        this.useCampaign({ ...save, level });
        this.showCampaign();
        this.renderMechanicsHelp();
      },
    });
  }

  private useCampaign(saved: LoadedCampaign): void {
    this.level = saved.level;
    this.state = saved.state;
    this.displayedState = this.state;
    this.unlockedLevelId = saved.unlockedLevelId;
    this.tutorialComplete = saved.tutorialComplete;
    this.economy = saved.economy;
    this.undo = saved.undo;
    this.restoreTutorial(saved.tutorialStep);
  }

  private showCampaign(): void {
    this.renderer.setLevel(this.level, this.state);
    const collision = fatalCollisionForUndo(this.level, this.state, this.undo);
    if (collision)
      this.renderer.animate(collision.arrowId, collision, 0.5, true);
    this.setHeldCollision(collision);
    this.loading = false;
    this.renderUi();
  }

  private retry(): void {
    if (this.loading || this.loadingError) {
      return;
    }
    this.cancelDelete();
    this.motion = undefined;
    this.setHeldCollision(undefined);
    this.undo = null;
    this.pendingTaps.length = 0;
    this.tutorialNudgeMs = 0;
    this.lifeLostFlashMs = 0;
    this.clearLifeLostFlash();
    this.tutorialRunner = undefined;
    this.cancelHint();
    this.clearCelebration();
    this.state = createGameState(this.level);
    this.displayedState = this.state;
    this.renderer.setLevel(this.level, this.state);
    this.persist();
    this.renderUi();
  }

  private selectLevel(levelId: number): void {
    if (this.preview.active) {
      if (this.loading) return;
      void this.loadLevel(levelId);
      return;
    }
    if (
      this.loading ||
      this.loadingError !== undefined ||
      !Number.isSafeInteger(levelId) ||
      levelId < 1 ||
      levelId > this.unlockedLevelId
    ) {
      return;
    }
    void this.loadLevel(levelId);
  }

  private campaignSave(): CampaignSave {
    return {
      currentLevelId: this.level.id,
      unlockedLevelId: this.unlockedLevelId,
      state: this.state,
      tutorialComplete: this.tutorialComplete,
      layout: layoutFingerprint(this.level),
      undo: this.undo,
      ...(this.tutorialRunner
        ? { tutorialStep: this.tutorialRunner.stepIndex }
        : {}),
    };
  }

  private async persist(captureUndo = false): Promise<void> {
    if (this.preview.active) return;
    const epoch = this.campaignEpoch;
    const value = this.campaignSave();
    this.pendingSaves++;
    const stored = await commitCampaign(value, {
      level: this.level,
      captureUndo,
      valid: () => !this.disposed && epoch === this.campaignEpoch,
    });
    this.pendingSaves--;
    if (this.disposed || epoch !== this.campaignEpoch) return;
    this.savingAvailable = stored.saved;
    // A later queued purchase may have committed before this continuation.
    if (stored.saved) {
      this.economy = campaignEconomy();
      if (this.state === value.state)
        this.undo = campaignUndo(this.level, value);
      this.cloud?.saved();
    } else {
      this.message.textContent =
        "Progress cannot be saved in this browser session.";
    }
    this.renderUi();
  }

  private readonly handleWalletStorage = (): void => {
    if (this.preview.active || this.loading) return;
    this.economy = campaignEconomy();
    this.undo = campaignUndo(this.level, this.campaignSave());
    this.renderUi();
  };

  private showPreviewError(error: string, requestedLevelId: number): void {
    this.loadRequest += 1;
    this.requestedLevelId = requestedLevelId;
    this.previewResolvedLevelId = undefined;
    this.retryPurpose = undefined;
    this.loading = false;
    this.loadingError = error;
    this.settleMotion();
    this.cancelHint();
    this.clearCelebration();
    this.renderUi();
  }

  private updatePreviewUrl(levelId: number): void {
    const url = new URL(window.location.href);
    url.searchParams.set("level", String(levelId));
    window.history.replaceState(
      window.history.state,
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  }

  private previewReturnHref(): string {
    const url = new URL(window.location.href);
    url.searchParams.delete("level");
    url.searchParams.delete("feature");
    url.searchParams.delete("wraps");
    return `${url.pathname}${url.search}${url.hash}`;
  }

  private renderUi(): void {
    this.attachTutorial();
    this.livesLabel.textContent = String(this.displayedState.lives);
    this.arrowsLabel.textContent = String(
      this.displayedState.remainingIds.length,
    );
    const script =
      this.tutorialRunner && !this.tutorialRunner.done
        ? this.tutorialRunner
        : undefined;
    this.tutorial.hidden = !script;
    if (script) {
      const scriptTitle = scriptForLevel(script.levelId)?.title;
      if (scriptTitle) this.tutorialTitle.textContent = scriptTitle;
      this.tutorialCopy.textContent = script.current.copy;
    }
    const mechanicIntro = this.requireElement("wrap-intro");
    mechanicIntro.textContent =
      this.level.id === OVERLAP_INTRO_LEVEL.id
        ? "Overlapping tails move together. Tap any part. If one is blocked, the whole group returns red."
        : this.level.id === STOP_INTRO_LEVEL.id
          ? "An arrow parks on a green circle until you tap it again. Park one to clear a lane, and it rebounds to the circle if the way ahead is blocked."
          : this.level.id === DIRECTIONAL_INTRO_LEVEL.id
            ? "Cyan chevrons bend any arrow that reaches them onto the chevron's heading. Follow the turn — it may be the only way through."
            : "Yellow edges carry arrows onto the next face. Try an arrow pointing toward the yellow line.";
    mechanicIntro.hidden =
      script !== undefined ||
      (this.level.id !== WRAP_INTRO_LEVEL.id &&
        this.level.id !== STOP_INTRO_LEVEL.id &&
        this.level.id !== OVERLAP_INTRO_LEVEL.id &&
        this.level.id !== DIRECTIONAL_INTRO_LEVEL.id) ||
      this.loading ||
      this.loadingError !== undefined ||
      this.preview.error !== undefined ||
      this.state.status !== "playing";
    const pickerDisabled =
      this.loading ||
      this.preview.error !== undefined ||
      (this.loadingError !== undefined && !this.preview.active);
    this.levelInput.disabled = pickerDisabled;
    this.levelSubmit.disabled = pickerDisabled;
    const hintUnavailable = this.hintUnavailable();
    const balance = this.requireElement("coin-balance");
    const coins = this.economy?.coins;
    const compact = (value: number): string =>
      new Intl.NumberFormat("en", {
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(value);
    balance.textContent = this.preview.active
      ? "Coins unchanged"
      : coins === undefined
        ? "Coins unavailable"
        : `${compact(coins)} coins`;
    balance.title = this.preview.active
      ? "Campaign balance is unchanged"
      : coins === undefined
        ? "Wallet unavailable"
        : `${coins} coins`;
    balance.setAttribute("aria-label", balance.title);
    this.requireElement("hint-help").textContent =
      hintUnavailable ?? `First clear +${COMPLETION_REWARD} coins`;
    this.hintButton.title = hintUnavailable
      ? `Hint costs ${HINT_COST} coins. ${hintUnavailable}.`
      : `Show a safe arrow for ${HINT_COST} coins`;
    this.hintButton.disabled =
      this.loading ||
      this.loadingError !== undefined ||
      this.motion !== undefined ||
      this.hint !== undefined ||
      this.state.status !== "playing" ||
      hintUnavailable !== undefined ||
      this.deletion !== undefined ||
      this.undoBuying;
    const undoUnavailable = this.undoUnavailable();
    this.requireElement("undo-help").textContent =
      `Undo: ${undoUnavailable ?? "Restore the last move"}`;
    this.undoButton.title = `Undo costs ${UNDO_COST} coins. ${undoUnavailable ?? "Restore the last move and its life"}.`;
    this.undoButton.disabled = undoUnavailable !== undefined;
    const recoveryUndo = this.requireElement(
      "recovery-undo",
    ) as HTMLButtonElement;
    recoveryUndo.hidden =
      this.state.status !== "lost" || undoUnavailable !== undefined;
    recoveryUndo.disabled = undoUnavailable !== undefined;
    const deleteUnavailable = this.deleteUnavailable();
    this.stage.classList.toggle("is-deleting", this.deletion !== undefined);
    this.requireElement("hint-help").hidden = this.deletion !== undefined;
    this.requireElement("undo-help").hidden = this.deletion !== undefined;
    this.deleteButton.disabled =
      deleteUnavailable !== undefined || this.deletion !== undefined;
    this.deleteButton.title = `Delete Arrow costs ${DELETE_COST} coins. ${deleteUnavailable ?? "Choose a whole arrow or linked group"}.`;
    this.requireElement("delete-help").textContent =
      `Delete: ${deleteUnavailable ?? "Choose a whole arrow"}`;
    this.requireElement("delete-selection").hidden = !this.deletion;
    this.requireElement("delete-selection-copy").textContent =
      this.deletion?.phase === "checking"
        ? "Checking a safe finish… Cancel is free."
        : this.deletion?.phase === "purchasing"
          ? "Removing the arrow…"
          : this.deleteMessage ||
            `Tap an arrow to delete for ${DELETE_COST} coins. Both heads or linked tails are removed together. Cancel is free.`;
    this.levelInput.value = String(this.level.id);
    this.levelInput.max = String(
      this.preview.active ? MAX_LEVEL_ID : this.unlockedLevelId,
    );
    this.levelInput.setAttribute(
      "aria-label",
      this.preview.active ? "Choose a test cube" : "Choose an unlocked cube",
    );
    this.previewBanner.hidden = !this.preview.active;
    this.previewStatus.textContent =
      "Test mode · Campaign progress is unchanged.";
    this.previewExit.href = this.previewReturnHref();
    const generationStatus = this.requireElement("generation-status");
    const generationRetry = this.root.querySelector<HTMLButtonElement>(
      '[data-action="generation-retry"]',
    );
    this.loadingLayer.hidden = !this.loading && !this.loadingError;
    generationStatus.textContent = this.loading
      ? "Preparing cube…"
      : (this.loadingError ?? "Could not prepare this cube.");
    if (generationRetry) {
      generationRetry.hidden = this.loading || this.retryPurpose === undefined;
    }
    const card = this.requireElement("state-card");
    const title = this.requireElement("state-title");
    const copy = this.requireElement("state-copy");
    const button = this.requireElement("state-button") as HTMLButtonElement;
    const won = this.state.status === "won";
    card.classList.toggle("is-won", won);
    card.classList.toggle(
      "is-celebrating",
      won && this.celebration !== undefined,
    );
    card.hidden =
      this.loading ||
      this.loadingError !== undefined ||
      this.motion !== undefined ||
      this.gameOverDelay?.state === this.state ||
      this.state.status === "playing";
    if (won) {
      this.requireElement("state-kicker").textContent = "NICE WORK";
      title.textContent = "Cube cleared!";
      copy.textContent = `Every arrow is free. First clears earn ${COMPLETION_REWARD} coins.`;
      button.textContent = "Next Level";
      button.dataset.action = "next";
    } else if (this.state.status === "lost") {
      this.requireElement("state-kicker").textContent = "TRY AGAIN";
      title.textContent = "Try that cube again";
      copy.textContent =
        undoUnavailable === undefined
          ? this.heldCollision
            ? "Arrow stopped at the collision. Undo rewinds it and restores your lost life. Or restart for free."
            : "Undo restores your last move and its lost life. Or restart for free."
          : this.heldCollision
            ? "Arrow stopped at the collision. Restart for free to restore all lives."
            : "Restart for free to restore the full set of lives.";
      button.textContent = "Restart · Free";
      button.dataset.action = "retry";
    }
  }

  private bindControls(): void {
    this.root.addEventListener("click", (event) => {
      const target = event.target as HTMLElement;
      const action =
        target.closest<HTMLElement>("[data-action]")?.dataset.action;
      if (action === "reset") this.renderer.resetView();
      if (action === "reset") this.cancelHint();
      if (action === "hint") this.beginHint();
      if (action === "undo") void this.beginUndo();
      if (action === "delete") this.beginDelete();
      if (action === "delete-cancel") this.cancelDelete(true);
      if (action === "retry") this.retry();
      if (action === "next")
        this.selectLevel(Math.min(this.level.id + 1, MAX_LEVEL_ID));
      if (action === "generation-retry") this.retryGeneration();
    });
    this.levelForm.addEventListener("submit", (event) => {
      event.preventDefault();
      this.selectLevel(Number(this.levelInput.value));
    });
    this.settingsButton.addEventListener("click", () => {
      this.cancelDelete();
      const panel = this.requireElement("settings-panel");
      panel.hidden = !panel.hidden;
      this.settingsButton.setAttribute("aria-expanded", String(!panel.hidden));
      this.cloud?.toggle(!panel.hidden);
      if (!panel.hidden) this.renderMechanicsHelp();
    });
    const mechanicsDialog = this.requireElement(
      "mechanics-dialog",
    ) as HTMLDialogElement;
    this.requireElement("mechanics-list").addEventListener("click", (event) => {
      const item = (event.target as HTMLElement).closest<HTMLElement>(
        "li[data-mechanic]",
      );
      if (item?.dataset.mechanic)
        this.openMechanicsDialog(item.dataset.mechanic);
    });
    this.requireElement("mechanics-dialog-close").addEventListener(
      "click",
      () => {
        mechanicsDialog.close();
      },
    );
    // A click that reaches the dialog element itself is the backdrop.
    mechanicsDialog.addEventListener("click", (event) => {
      if (event.target === mechanicsDialog) mechanicsDialog.close();
    });
    this.gridLines.addEventListener("change", () => {
      this.settings = {
        ...this.settings,
        gridLines: this.gridLines.checked,
      };
      saveSettings(this.settings);
      this.renderer.setGridLines(this.settings.gridLines);
    });
    this.gridAlignmentSelect.addEventListener("change", () => {
      const value = this.gridAlignmentSelect.value;
      if (value !== "lane" && value !== "line") {
        this.gridAlignmentSelect.value = this.settings.gridAlignment;
        return;
      }
      this.settings = { ...this.settings, gridAlignment: value };
      saveSettings(this.settings);
      this.renderer.setGridAlignment(value);
    });
    this.reducedMotion.addEventListener("change", () => {
      this.settings = {
        ...this.settings,
        reducedMotion: this.reducedMotion.checked,
      };
      saveSettings(this.settings);
      if (this.shouldReduceMotion()) {
        this.clearCelebration();
        this.snapHintForReducedMotion();
        this.renderUi();
      }
    });
    this.themeSelect.addEventListener("change", () => {
      const theme = this.themeSelect.value;
      if (theme !== "system" && theme !== "light" && theme !== "dark") {
        this.themeSelect.value = this.settings.theme;
        return;
      }
      this.settings = { ...this.settings, theme };
      saveSettings(this.settings);
      this.applyTheme();
    });
    this.requireElement("install-help-button").addEventListener("click", () =>
      this.openInstallDialog(),
    );
    this.installNow.addEventListener("click", () => {
      void this.installPrompt?.prompt();
      this.closeInstallDialog();
    });
    this.requireElement("install-close").addEventListener("click", () =>
      this.closeInstallDialog(),
    );
    // Escape closes the dialog natively; the close event arrives a task later.
    this.installDialog.addEventListener("close", () =>
      this.dismissInstallPrompt(),
    );
    window.addEventListener("keydown", (event) => {
      if (event.key.toLowerCase() === "f") {
        void (document.fullscreenElement
          ? document.exitFullscreen()
          : this.root.requestFullscreen());
      }
    });
  }

  private readonly handleMotionPreference = (): void => {
    if (this.shouldReduceMotion()) {
      this.clearCelebration();
      this.snapHintForReducedMotion();
      this.renderUi();
    }
  };

  private readonly handleThemePreference = (): void => {
    if (this.settings.theme === "system") {
      this.applyTheme();
    }
  };

  private resolvedTheme(): "light" | "dark" {
    if (this.settings.theme === "system") {
      return this.systemThemePreference.matches ? "dark" : "light";
    }
    return this.settings.theme;
  }

  private applyTheme(): void {
    const theme = this.resolvedTheme();
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    const themeColor = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    );
    if (themeColor) {
      themeColor.content = theme === "dark" ? "#101820" : "#e9f4f7";
    }
    if (this.appliedTheme !== theme) {
      this.renderer.setTheme(theme);
      this.appliedTheme = theme;
    }
  }

  private shouldReduceMotion(): boolean {
    return this.settings.reducedMotion || this.systemMotionPreference.matches;
  }

  /**
   * Resolves a press to an arrow, widening the target for finger input. When
   * the zone covers several arrows, one that clears without a collision wins;
   * otherwise the closest arrow does.
   */
  private resolvePick(
    x: number,
    y: number,
    pointerType: string,
  ): MoveTarget | undefined {
    return resolvePick(
      this.renderer.pickCandidates(
        x,
        y,
        pointerType === "touch" ? TOUCH_PICK_MARGIN_PX : MOUSE_PICK_MARGIN_PX,
      ),
      (target) =>
        this.deletion
          ? deleteTargetUnavailable(this.level, this.state, target) ===
            undefined
          : this.isSafeMove(target),
    );
  }

  /** True when tapping this arrow costs no life. */
  private isSafeMove(target: MoveTarget): boolean {
    return ["exit", "paused"].includes(
      simulateMove(this.level, this.state, target.arrowId, target.endpoint)
        .kind,
    );
  }

  private readonly handleDeleteKey = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && this.deletion) {
      event.preventDefault();
      this.cancelDelete(true);
    }
  };

  private deleteUnavailable(): string | undefined {
    if (this.preview.active) return "Campaign only";
    if (this.loading || this.loadingError) return "Wait for the cube";
    if (this.motion) return "Wait for the move to finish";
    if (this.undoBuying) return "Wait for Undo to finish";
    if (this.state.lives <= 0) return "Undo or restart before deleting";
    if (this.state.status !== "playing") return "Start another cube first";
    if (this.tutorialRunner?.gateTarget) return "Finish the guided move first";
    if (!this.savingAvailable) return "Delete needs saved progress";
    if (!this.economy) return "Wallet unavailable";
    if (this.economy.coins < DELETE_COST) {
      const shortfall = DELETE_COST - this.economy.coins;
      return `Need ${shortfall} more ${shortfall === 1 ? "coin" : "coins"}`;
    }
    if (!this.renderer.graphicsAvailable()) return "Graphics unavailable";
    return undefined;
  }

  private beginDelete(): void {
    if (this.deletion || this.deleteUnavailable() !== undefined) return;
    this.cancelHint();
    this.pendingTaps.length = 0;
    this.renderer.snapKeyFlights();
    this.deletion = { id: crypto.randomUUID(), phase: "selecting" };
    this.deleteMessage = "";
    this.requireElement("delete-status").textContent = "";
    this.renderUi();
    this.stage.tabIndex = -1;
    this.stage.focus({ preventScroll: true });
  }

  private cancelDelete(announce = false): void {
    if (!this.deletion) return;
    this.deletion = undefined;
    this.deletePlanner.cancel();
    this.deleteMessage = "";
    this.renderer.setSelected(undefined);
    if (announce)
      this.requireElement("delete-status").textContent =
        "Delete cancelled. No coins spent.";
    this.renderUi();
    if (announce) this.deleteButton.focus({ preventScroll: true });
  }

  private async chooseDeleteTarget(target: MoveTarget): Promise<void> {
    const selection = this.deletion;
    if (selection?.phase !== "selecting") return;
    const reason =
      this.deleteUnavailable() ??
      deleteTargetUnavailable(this.level, this.state, target);
    if (reason) {
      this.deleteMessage = `${reason}. No coins spent.`;
      this.renderUi();
      return;
    }
    const value = this.campaignSave();
    const state = this.state;
    const epoch = this.campaignEpoch;
    const request = this.loadRequest;
    selection.phase = "checking";
    this.renderer.setSelected(target, true, true);
    this.renderUi();
    const plan = await this.deletePlanner.plan(this.level, state, target);
    if (
      this.disposed ||
      this.deletion !== selection ||
      this.state !== state ||
      this.campaignEpoch !== epoch ||
      this.loadRequest !== request
    )
      return;
    if (!plan.eligible) {
      selection.phase = "selecting";
      this.deleteMessage = `${plan.reason}. No coins spent.`;
      this.renderUi();
      return;
    }
    selection.phase = "purchasing";
    this.renderUi();
    const result = await purchaseDelete(
      this.level,
      value,
      target,
      plan.certificate,
      {
        id: selection.id,
        valid: () =>
          !this.disposed &&
          this.deletion === selection &&
          this.state === state &&
          this.campaignEpoch === epoch &&
          this.loadRequest === request &&
          this.deleteUnavailable() === undefined,
        delivered: (completed, economy) => {
          this.renderer.setLevel(this.level, completed.state);
          this.renderer.setSelected(undefined, false);
          this.state = completed.state;
          this.displayedState = this.state;
          this.undo = completed.undo ?? null;
          this.unlockedLevelId = completed.unlockedLevelId;
          this.tutorialComplete = completed.tutorialComplete;
          this.economy = economy;
          this.savingAvailable = true;
          this.deletion = undefined;
          this.deleteMessage = "";
          this.tutorialMove = undefined;
          this.clearLifeLostFlash();
          this.clearCelebration();
          if (this.state.status === "won") {
            this.tutorialRunner?.onWon();
            if (this.tutorialRunner) this.markTutorialSeen(this.level.id);
            this.tutorialRunner = undefined;
            this.startCelebration();
          }
          const count =
            value.state.remainingIds.length - this.state.remainingIds.length;
          this.requireElement("delete-status").textContent =
            `${count > 1 ? `${count} linked arrows` : "Arrow"} deleted. ${DELETE_COST} coins spent.`;
        },
      },
    );
    if (
      this.disposed ||
      this.campaignEpoch !== epoch ||
      this.loadRequest !== request
    )
      return;
    if (!result.saved && this.deletion === selection) {
      this.economy = campaignEconomy();
      this.undo = campaignUndo(this.level, this.campaignSave());
      if (result.error === "storage") this.savingAvailable = false;
      selection.phase = "selecting";
      this.deleteMessage = `${this.deleteUnavailable() ?? "Removal unavailable; choose another arrow or reload"}. No coins spent.`;
    }
    this.renderUi();
    if (result.saved) {
      this.cloud?.saved();
      this.stage.focus({ preventScroll: true });
    }
  }

  private restoreTutorial(step: number | undefined): void {
    this.tutorialRunner = undefined;
    const script = scriptForLevel(this.level.id);
    if (
      script &&
      step !== undefined &&
      Number.isSafeInteger(step) &&
      step >= 0 &&
      step < script.steps.length
    )
      this.tutorialRunner = new TutorialRunner(script, step);
    this.tutorialFocusTarget = undefined;
    this.tutorialFocusMs = 0;
  }

  private undoUnavailable(): string | undefined {
    if (this.preview.active) return "Campaign only";
    if (this.deletion) return "Cancel Delete Arrow first";
    if (this.loading || this.loadingError) return "Wait for the cube";
    if (this.undoBuying) return "Restoring the last move…";
    if (this.motion) return "Wait for the move to finish";
    if (!this.savingAvailable) return "Undo needs saved progress";
    if (!this.economy) return "Wallet unavailable";
    if (!this.undo || !canUndo(this.level, this.state, this.undo))
      return "No move to undo";
    if (this.economy.coins < UNDO_COST) {
      const shortfall = UNDO_COST - this.economy.coins;
      return `Need ${shortfall} more ${shortfall === 1 ? "coin" : "coins"}`;
    }
    if (!this.renderer.graphicsAvailable()) return "Graphics unavailable";
    return undefined;
  }

  private async beginUndo(): Promise<void> {
    if (this.undoUnavailable() !== undefined || !this.undo) return;
    const value = this.campaignSave();
    const state = this.state;
    const entry = this.undo;
    const collision = fatalCollisionForUndo(this.level, state, entry);
    const epoch = this.campaignEpoch;
    const request = this.loadRequest;
    this.cancelHint();
    this.pendingTaps.length = 0;
    this.undoBuying = true;
    this.requireElement("undo-status").textContent = "Restoring the last move…";
    this.renderUi();
    const result = await purchaseUndo(this.level, value, {
      valid: () =>
        !this.disposed &&
        this.campaignEpoch === epoch &&
        this.loadRequest === request &&
        this.state === state &&
        this.undo?.id === entry.id &&
        !this.loading &&
        !this.motion &&
        this.renderer.graphicsAvailable(),
      delivered: (restored, economy) => {
        if (collision) {
          // Keep the impact pose until the durable purchase has succeeded.
          // Reuse the exact trace, including portals, bends and group distance.
          this.renderer.animate(collision.arrowId, collision, 0.5, true);
        } else {
          this.renderer.setLevel(this.level, restored.state);
        }
        this.state = restored.state;
        this.displayedState = this.state;
        this.tutorialComplete = restored.tutorialComplete;
        this.restoreTutorial(restored.tutorialStep);
        this.tutorialMove = undefined;
        this.undo = null;
        this.setHeldCollision(undefined);
        if (collision)
          this.motion = {
            result: collision,
            phase: "rewind",
            elapsed: 0,
            anticipation: 0,
            impactShown: true,
            duration: arrowMotionDuration(
              this.renderer.motionDistance(collision.arrowId, collision, true),
              "blocked",
              this.shouldReduceMotion(),
              "rewind",
            ),
          };
        this.economy = economy;
        this.savingAvailable = true;
        this.clearLifeLostFlash();
        this.clearCelebration();
        this.requireElement("undo-status").textContent = collision
          ? `Rewinding the last move. ${UNDO_COST} coins spent.`
          : `Last move restored. ${UNDO_COST} coins spent.`;
      },
    });
    this.undoBuying = false;
    if (this.disposed) return;
    if (this.campaignEpoch !== epoch || this.loadRequest !== request) {
      this.renderUi();
      return;
    }
    if (!result.saved) {
      if (result.error === "storage") this.savingAvailable = false;
      this.economy = campaignEconomy();
      this.undo = campaignUndo(this.level, this.campaignSave());
      this.requireElement("undo-status").textContent =
        "Undo unavailable. No coins spent.";
    }
    this.renderUi();
    if (result.saved) {
      this.cloud?.saved();
      this.stage.tabIndex = -1;
      this.stage.focus({ preventScroll: true });
    }
  }

  private hintUnavailable(): string | undefined {
    if (this.preview.active) return "Campaign only";
    if (this.deletion) return "Cancel Delete Arrow first";
    if (this.state.lives <= 0) return "Retry before buying a Hint";
    if (!this.savingAvailable) return "Hints need saved progress";
    if (!this.economy) return "Wallet unavailable";
    if (this.economy.coins < HINT_COST)
      return `Need ${HINT_COST - this.economy.coins} more coins`;
    return undefined;
  }

  private beginHint(): void {
    if (
      this.loading ||
      this.loadingError !== undefined ||
      this.motion ||
      this.deletion ||
      this.undoBuying ||
      this.hint ||
      this.hintUnavailable() !== undefined ||
      this.state.status !== "playing"
    ) {
      return;
    }
    const target = this.state.remainingIds
      .flatMap((arrowId): MoveTarget[] => {
        const arrow = this.level.arrows.find(
          (candidate) => candidate.id === arrowId,
        );
        return arrow?.kind === "double"
          ? [
              { arrowId, endpoint: "head" },
              { arrowId, endpoint: "tail" },
            ]
          : [{ arrowId, endpoint: "head" }];
      })
      .filter((candidate) => this.gateAllows(candidate))
      .find((candidate) => this.isSafeMove(candidate));
    if (!target || !this.renderer.beginHint(target)) {
      this.hintStatus.textContent =
        "No safe hint is available. No coins spent.";
      return;
    }
    this.hint = {
      target,
      phase: "rotating",
      elapsed: 0,
      lit: false,
      delivering: false,
    };
    if (this.shouldReduceMotion()) {
      this.renderer.animateHintFocus(1);
      this.deliverHint();
    }
    this.hintStatus.textContent = "Finding a safe arrow…";
    this.renderUi();
  }

  private deliverHint(): void {
    const hint = this.hint;
    if (!hint || hint.delivering || hint.phase === "flashing") return;
    hint.delivering = true;
    const state = this.state;
    const epoch = this.campaignEpoch;
    void commitCampaign(this.campaignSave(), {
      level: this.level,
      purchaseHint: true,
      valid: () =>
        !this.disposed &&
        epoch === this.campaignEpoch &&
        this.hint === hint &&
        this.state === state &&
        !this.loading &&
        !this.motion &&
        state.status === "playing" &&
        state.lives > 0 &&
        this.renderer.canShowHint(hint.target) &&
        this.gateAllows(hint.target) &&
        this.isSafeMove(hint.target),
      delivered: (economy) => {
        this.economy = economy;
        this.savingAvailable = true;
        hint.phase = "flashing";
        hint.elapsed = 0;
        hint.lit = true;
        this.renderer.flashHint(true);
        this.hintStatus.textContent = `Showing a safe arrow. ${HINT_COST} coins spent.`;
        this.renderUi();
      },
    }).then((result) => {
      if (result.saved) this.cloud?.saved();
      if (this.disposed || this.hint !== hint) return;
      if (result.saved) return;
      if (result.economy) this.economy = campaignEconomy();
      if (result.error === "storage") this.savingAvailable = false;
      this.cancelHint();
      this.hintStatus.textContent = "Hint unavailable. No coins spent.";
      this.renderUi();
    });
  }

  private updateHint(delta: number): void {
    const hint = this.hint;
    if (!hint) return;
    hint.elapsed += delta;
    if (hint.phase === "rotating") {
      if (hint.delivering) return;
      const progress = Math.min(1, hint.elapsed / HINT_FOCUS_DURATION);
      this.renderer.animateHintFocus(progress);
      if (progress < 1) return;
      this.deliverHint();
      return;
    }
    const lit = this.shouldReduceMotion()
      ? true
      : Math.floor(hint.elapsed / HINT_FLASH_HALF_PULSE) % 2 === 0;
    if (lit !== hint.lit) {
      hint.lit = lit;
      this.renderer.flashHint(lit);
    }
    if (hint.elapsed >= HINT_FLASH_DURATION) {
      this.cancelHint();
    }
  }

  private snapHintForReducedMotion(): void {
    if (!this.hint) return;
    if (this.hint.phase === "rotating") {
      this.renderer.animateHintFocus(1);
      this.deliverHint();
      return;
    }
    this.hint.phase = "flashing";
    this.hint.elapsed = 0;
    this.hint.lit = true;
    this.renderer.animateHintFocus(1);
    this.renderer.flashHint(true);
  }

  private cancelHint(): void {
    if (!this.hint) return;
    this.hint = undefined;
    this.renderer.clearHint();
    this.hintStatus.textContent = "";
    this.renderUi();
  }

  private startCelebration(): void {
    this.clearCelebration();
    if (this.shouldReduceMotion()) {
      return;
    }
    this.celebration = { elapsed: 0 };
    const colors = [
      "#f05c62",
      "#f4b942",
      "#30a8a1",
      "#496be3",
      "#ca5fbe",
      "#ef7c43",
    ];
    const fragment = document.createDocumentFragment();
    for (let index = 0; index < CONFETTI_COUNT; index += 1) {
      const piece = document.createElement("span");
      const angle = (index * 137.508) % 360;
      const distance = 15 + ((index * 29) % 42);
      piece.className = "confetti-piece";
      piece.style.setProperty("--confetti-angle", `${angle}deg`);
      piece.style.setProperty("--confetti-distance", `${distance}vmin`);
      piece.style.setProperty("--confetti-delay", `${(index % 7) * 19.2}ms`);
      piece.style.setProperty(
        "--confetti-color",
        colors[index % colors.length] as string,
      );
      fragment.append(piece);
    }
    this.celebrationLayer.replaceChildren(fragment);
  }

  private clearCelebration(): void {
    this.celebration = undefined;
    this.celebrationLayer.replaceChildren();
    this.requireElement("state-card").classList.remove("is-celebrating");
  }

  private installPrompt: PwaInstallPrompt | undefined;

  private installAvailable = false;

  private updateInstallPrompt(available: boolean): void {
    this.installAvailable = available;
    this.installNow.hidden = !available;
  }

  /**
   * Fills the settings guide with the mechanics whose intro cubes the
   * campaign has reached, thumbnail and one-line rule each.
   */
  private renderMechanicsHelp(): void {
    const list = this.requireElement("mechanics-list");
    const encountered = encounteredMechanics(campaignUnlockedLevelId());
    const items = encountered.map((mechanic) => {
      const item = document.createElement("li");
      const image = document.createElement("img");
      image.src = mechanicImagePath(mechanic.id);
      image.alt = `${mechanic.title} on its introduction cube`;
      image.loading = "lazy";
      const copy = document.createElement("div");
      copy.className = "mechanics-copy";
      const title = document.createElement("strong");
      title.textContent = mechanic.title;
      const text = document.createElement("p");
      text.textContent = mechanic.description;
      copy.append(title, text);
      item.dataset.mechanic = mechanic.id;
      item.append(image, copy);
      return item;
    });
    list.replaceChildren(...items);
    this.requireElement("mechanics-more").hidden =
      encountered.length === MECHANIC_HELP.length;
  }

  /** Opens one guide entry enlarged, for the small thumbnails on phones. */
  private openMechanicsDialog(id: string): void {
    const mechanic = MECHANIC_HELP.find((entry) => entry.id === id);
    if (!mechanic) return;
    const dialog = this.requireElement("mechanics-dialog") as HTMLDialogElement;
    const image = this.requireElement(
      "mechanics-dialog-image",
    ) as HTMLImageElement;
    image.src = mechanicImagePath(mechanic.id);
    image.alt = `${mechanic.title} on its introduction cube`;
    this.requireElement("mechanics-dialog-title").textContent = mechanic.title;
    this.requireElement("mechanics-dialog-copy").textContent =
      mechanic.description;
    dialog.showModal();
  }

  private openInstallDialog(): void {
    const list = this.requireElement("install-steps");
    list.replaceChildren(
      ...installSteps(this.installContext.browser).map((step) => {
        const item = document.createElement("li");
        item.textContent = step;
        return item;
      }),
    );
    this.installNow.hidden = !this.installAvailable;
    if (!this.installDialog.open) this.installDialog.showModal();
  }

  private closeInstallDialog(): void {
    this.dismissInstallPrompt();
    this.installDialog.close();
  }

  private dismissInstallPrompt(): void {
    if (this.settings.installPromptDismissed || this.preview.active) return;
    this.settings = { ...this.settings, installPromptDismissed: true };
    saveSettings(this.settings);
  }

  /**
   * First-launch prompt: a mobile browser tab, in campaign mode, not yet
   * dismissed. `?test=1` sessions stay quiet unless `pwaPrompt=1` forces it,
   * because a modal dialog makes the page inert for every other suite.
   */
  private maybePromptInstall(): void {
    const params = new URLSearchParams(window.location.search);
    const forced = params.get("pwaPrompt") === "1";
    if (!forced && (params.has("test") || this.preview.active)) return;
    if (this.settings.installPromptDismissed) return;
    if (!this.installContext.shouldPrompt) return;
    this.openInstallDialog();
  }

  private installDebugApi(): void {
    window.render_game_to_text = () => this.diagnosticText();
    window.advanceTime = (milliseconds) => this.advanceTime(milliseconds);
    window.get_tutorial_state = () => {
      const runner = this.tutorialRunner;
      if (!runner || runner.done) return { active: false as const };
      const step = runner.current;
      const gate = runner.gate;
      return {
        active: true as const,
        levelId: runner.levelId,
        stepIndex: runner.stepIndex,
        copy: step.copy,
        ...(step.highlightId === undefined
          ? {}
          : { highlightId: step.highlightId }),
        ...(gate === undefined ? {} : { gate: [...gate].sort() }),
      };
    };
    if (
      import.meta.env.DEV ||
      new URLSearchParams(window.location.search).has("test")
    ) {
      window.__PAR_ARROWS_TEST__ = {
        loadLevel: (id) => this.loadLevel(id),
        resetProgress: () => this.resetProgress(),
        getState: () => this.diagnosticText(),
        getLevel: () => this.level,
        activate: (id, endpoint = "head") =>
          this.attempt({ arrowId: id, endpoint }),
        render: () => this.renderer.render(),
        renderStats: () => this.renderer.renderStats(),
        orbit: (deltaX, deltaY) => this.renderer.orbit(deltaX, deltaY),
      };
    }
  }

  private retryGeneration(): void {
    if (this.loading || !this.loadingError) return;
    if (this.retryPurpose === "restore") {
      void this.restore();
      return;
    }
    void this.loadLevel(this.requestedLevelId);
  }

  private settleMotion(): void {
    this.setHeldCollision(undefined);
    this.pendingTaps.length = 0;
    if (!this.motion) return;
    const arrowId = this.motion.result.arrowId;
    this.motion = undefined;
    this.renderer.updateState(this.state);
    this.renderer.settle(arrowId);
    this.displayedState = this.state;
  }

  /** Only the currently held loss can reveal Game Over; no detached callback survives it. */
  private setHeldCollision(result: MoveResult | undefined): void {
    this.heldCollision = result;
    this.gameOverDelay = result
      ? {
          state: this.state,
          remaining: GAME_OVER_DELAY_MS,
          updatedAt: performance.now(),
        }
      : undefined;
  }

  private requireElement(id: string): HTMLElement {
    const element = this.root.querySelector<HTMLElement>(`#${id}`);
    if (!element) throw new Error(`Missing required interface element: ${id}`);
    return element;
  }
}
