/**
 * Shell wiring for the minimal Capacitor web console: deep-link launch and
 * resume, share controls on session/artifact views, and the offline message
 * composer backed by the persisted outbound queue. Plain DOM, no framework,
 * all platform access injectable.
 */

import {
  createBrowserConnectivity,
  detectDeepLinkAppAdapter,
  probeShareCapability,
  type DeepLinkAppAdapter,
} from "./adapters";
import {
  createDeepLinkRouter,
  renderUnrecognizedLink,
  type DeepLink,
  type HandleLinkResult,
} from "./deep-links";
import {
  OfflineOutboundQueue,
  renderOutboundQueue,
  type OutboundConnectivity,
  type OutboundQueueScheduler,
  type OutboundQueueStorage,
  type OutboundQueueViewState,
  type OutboundTransport,
} from "./offline-queue";
import {
  createShareSheet,
  type ArtifactShareSource,
  type ClipboardLike,
  type SessionShareSource,
  type ShareNavigatorLike,
  type ShareOutcome,
  type ShareSource,
} from "./share-sheet";

export type ShellView = SessionShareSource | ArtifactShareSource;

export interface MobileShellOptions {
  /** Defaults to the Capacitor App plugin when present, else browser events. */
  adapter?: DeepLinkAppAdapter;
  transport: OutboundTransport;
  storage?: OutboundQueueStorage | null;
  connectivity?: OutboundConnectivity;
  scheduler?: OutboundQueueScheduler;
  now?: () => number;
  createId?: () => string;
  retryBaseMs?: number;
  retryFactor?: number;
  retryMaxMs?: number;
  maxAttempts?: number;
  navigator?: ShareNavigatorLike | null;
  clipboard?: ClipboardLike | null;
  extraSecrets?: readonly string[];
  getSession?: (
    sessionId: string,
  ) => { title?: string; summary?: string; url?: string } | undefined;
  getArtifact?: (
    link: Extract<DeepLink, { kind: "file" }>,
  ) =>
    | { name?: string; summary?: string; url?: string; content?: string }
    | undefined;
  defaultSessionId?: string;
}

export interface MobileShell {
  readonly element: HTMLElement;
  start(): Promise<void>;
  stop(): void;
  handleUrl(raw: unknown): HandleLinkResult;
  showSession(source: SessionShareSource): void;
  showArtifact(source: ArtifactShareSource): void;
  getView(): ShellView | null;
  getQueueState(): OutboundQueueViewState;
}

let shellSequence = 0;

function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function createMobileShell(
  root: HTMLElement,
  options: MobileShellOptions,
): MobileShell {
  const doc = root.ownerDocument;
  const seq = ++shellSequence;

  const adapter = options.adapter ?? detectDeepLinkAppAdapter();
  const connectivity = options.connectivity ?? createBrowserConnectivity();
  const queue = new OfflineOutboundQueue({
    transport: options.transport,
    storage: options.storage,
    connectivity,
    scheduler: options.scheduler,
    now: options.now,
    createId: options.createId,
    retryBaseMs: options.retryBaseMs,
    retryFactor: options.retryFactor,
    retryMaxMs: options.retryMaxMs,
    maxAttempts: options.maxAttempts,
  });
  const shareSheet = createShareSheet({
    navigator: options.navigator,
    clipboard: options.clipboard,
  });

  root.replaceChildren();
  const app = el(doc, "div", "m4-app m4-mobile-shell");
  const heading = el(doc, "h1", "m4-shell-title", "Dirgha");
  app.appendChild(heading);

  const linkHost = el(doc, "div", "m4-link-host");
  app.appendChild(linkHost);

  const viewHost = el(doc, "main", "m4-shell-view");
  viewHost.setAttribute("aria-label", "Current view");
  viewHost.tabIndex = -1;
  app.appendChild(viewHost);

  const shareStatus = el(doc, "p", "m4-share-status");
  shareStatus.setAttribute("role", "status");
  shareStatus.setAttribute("aria-live", "polite");
  app.appendChild(shareStatus);

  const shareError = el(doc, "p", "m4-share-error");
  shareError.setAttribute("role", "alert");
  shareError.hidden = true;
  app.appendChild(shareError);

  const composerSection = el(doc, "section", "m4-composer");
  composerSection.setAttribute("aria-label", "Message composer");
  const composerHeading = el(doc, "h2", "m4-composer-heading", "Message");
  composerSection.appendChild(composerHeading);

  const composerForm = el(doc, "form", "m4-composer-form");
  const composerLabel = el(doc, "label", "m4-composer-label", "Message");
  composerLabel.htmlFor = `m4-composer-input-${seq}`;
  composerForm.appendChild(composerLabel);
  const composerInput = el(doc, "textarea", "m4-composer-input");
  composerInput.id = `m4-composer-input-${seq}`;
  composerInput.name = "message";
  composerInput.rows = 3;
  composerInput.setAttribute("aria-label", "Message");
  composerForm.appendChild(composerInput);
  const composerButton = el(doc, "button", "m4-composer-send", "Send message");
  composerButton.type = "submit";
  composerButton.setAttribute("aria-label", "Send message");
  composerForm.appendChild(composerButton);
  composerSection.appendChild(composerForm);

  const connectivityStatus = el(doc, "p", "m4-composer-connectivity");
  connectivityStatus.setAttribute("role", "status");
  connectivityStatus.setAttribute("aria-live", "polite");
  composerSection.appendChild(connectivityStatus);

  const composerStatus = el(doc, "p", "m4-composer-status");
  composerStatus.setAttribute("role", "status");
  composerStatus.setAttribute("aria-live", "polite");
  composerSection.appendChild(composerStatus);

  const composerError = el(doc, "p", "m4-composer-error");
  composerError.setAttribute("role", "alert");
  composerError.hidden = true;
  composerSection.appendChild(composerError);
  app.appendChild(composerSection);

  const editorSection = el(doc, "section", "m4-queue-editor");
  editorSection.setAttribute("aria-label", "Edit queued message");
  editorSection.hidden = true;
  const editorHeading = el(doc, "h2", "m4-queue-editor-heading", "Edit queued message");
  editorSection.appendChild(editorHeading);
  const editorForm = el(doc, "form", "m4-queue-editor-form");
  const editorLabel = el(doc, "label", "m4-queue-editor-label", "Message");
  editorLabel.htmlFor = `m4-queue-editor-input-${seq}`;
  editorForm.appendChild(editorLabel);
  const editorInput = el(doc, "textarea", "m4-queue-editor-input");
  editorInput.id = `m4-queue-editor-input-${seq}`;
  editorInput.name = "queued-message";
  editorInput.rows = 3;
  editorInput.setAttribute("aria-label", "Edit queued message");
  editorForm.appendChild(editorInput);
  const editorSave = el(doc, "button", "m4-queue-editor-save", "Save changes");
  editorSave.type = "submit";
  editorSave.setAttribute("aria-label", "Save queued message changes");
  editorForm.appendChild(editorSave);
  const editorDiscard = el(doc, "button", "m4-queue-editor-discard", "Discard changes");
  editorDiscard.type = "button";
  editorDiscard.setAttribute("aria-label", "Discard queued message changes");
  editorForm.appendChild(editorDiscard);
  editorSection.appendChild(editorForm);
  const editorError = el(doc, "p", "m4-queue-editor-error");
  editorError.setAttribute("role", "alert");
  editorError.hidden = true;
  editorSection.appendChild(editorError);
  app.appendChild(editorSection);

  const queueHost = el(doc, "div", "m4-outbound-host");
  app.appendChild(queueHost);

  root.appendChild(app);

  let currentView: ShellView | null = null;
  let artifactIncludeContent = false;
  let editingId: string | null = null;
  let shareInFlight = false;
  let started = false;
  let stopAdapter: (() => void) | undefined;
  let stopQueue: (() => void) | undefined;
  let unsubscribeQueue: (() => void) | undefined;

  const setComposerFeedback = (
    message: string,
    tone: "status" | "alert",
  ): void => {
    if (tone === "alert") {
      composerStatus.textContent = "";
      composerError.textContent = message;
      composerError.hidden = false;
    } else {
      composerError.textContent = "";
      composerError.hidden = true;
      composerStatus.textContent = message;
    }
  };

  const clearShareFeedback = (): void => {
    shareStatus.textContent = "";
    shareError.textContent = "";
    shareError.hidden = true;
  };

  const currentSessionId = (): string => {
    if (currentView?.kind === "session") return currentView.id;
    if (currentView?.kind === "artifact" && currentView.workspaceId) {
      return currentView.workspaceId;
    }
    return options.defaultSessionId ?? "local";
  };

  const refreshConnectivity = (online: boolean): void => {
    connectivityStatus.textContent = online
      ? "Online."
      : "Offline. Messages are queued on this device and send when you reconnect.";
    const label = online ? "Send message" : "Queue message";
    composerButton.textContent = label;
    composerButton.setAttribute("aria-label", label);
  };

  const openEditor = (id: string, body: string): void => {
    editingId = id;
    editorInput.value = body;
    editorError.textContent = "";
    editorError.hidden = true;
    editorSection.hidden = false;
    editorInput.focus?.();
  };

  const closeEditor = (): void => {
    editingId = null;
    editorSection.hidden = true;
    editorError.textContent = "";
    editorError.hidden = true;
    editorInput.value = "";
  };

  const handleQueueState = (state: OutboundQueueViewState): void => {
    renderOutboundQueue(queueHost, state, {
      onEdit: (id, body) => openEditor(id, body),
      onCancel: (id) => {
        const result = queue.cancel(id);
        if (result.status === "rejected") {
          setComposerFeedback(result.message, "alert");
          return;
        }
        if (editingId === id) closeEditor();
        setComposerFeedback("Message cancelled.", "status");
      },
      onRetry: (id) => {
        const result = queue.retry(id);
        if (result.status === "rejected") {
          setComposerFeedback(result.message, "alert");
          return;
        }
        setComposerFeedback("Retrying message.", "status");
        if (queue.getViewState().online) void queue.drain();
      },
    });
    refreshConnectivity(state.online);
    if (editingId !== null) {
      const stillQueued =
        state.pending.some((item) => item.id === editingId) ||
        state.sending.some((item) => item.id === editingId) ||
        state.failed.some((item) => item.id === editingId);
      if (!stillQueued) closeEditor();
    }
  };

  const performShare = async (
    source: ShareSource,
    includeContent: boolean,
  ): Promise<ShareOutcome | null> => {
    if (shareInFlight) return null;
    shareInFlight = true;
    try {
      const outcome = await shareSheet.share(source, {
        includeContent: source.kind === "artifact" ? includeContent : false,
        extraSecrets: options.extraSecrets,
      });
      // Cancelling the platform sheet is a deliberate no-op.
      if (outcome.status === "cancelled") return outcome;
      if (outcome.status === "shared") {
        shareError.hidden = true;
        shareError.textContent = "";
        shareStatus.textContent = "Shared.";
      } else if (outcome.status === "copied") {
        shareError.hidden = true;
        shareError.textContent = "";
        shareStatus.textContent = "Copied to clipboard.";
      } else {
        shareStatus.textContent = "";
        shareError.textContent = outcome.message;
        shareError.hidden = false;
      }
      return outcome;
    } catch {
      shareStatus.textContent = "";
      shareError.textContent = "The share sheet could not complete.";
      shareError.hidden = false;
      return {
        status: "failed",
        code: "share-failed",
        message: "The share sheet could not complete.",
      };
    } finally {
      shareInFlight = false;
    }
  };

  const renderShareControl = (container: HTMLElement, source: ShareSource): void => {
    const capability = probeShareCapability(options.navigator, options.clipboard);
    const action = el(doc, "div", "m4-share-actions");
    const button = el(
      doc,
      "button",
      "m4-share-button",
      source.kind === "session" ? "Share session" : "Share artifact",
    );
    button.type = "button";
    button.setAttribute(
      "aria-label",
      source.kind === "session" ? "Share session" : "Share artifact",
    );
    if (!capability.available) {
      button.disabled = true;
      const hintId = `m4-share-hint-${seq}`;
      button.setAttribute("aria-describedby", hintId);
      const hint = el(
        doc,
        "p",
        "m4-share-hint",
        capability.reason ?? "Sharing and copying are not available on this device.",
      );
      hint.id = hintId;
      action.append(button, hint);
    } else {
      button.addEventListener("click", () => {
        void performShare(
          source,
          source.kind === "artifact" ? artifactIncludeContent : false,
        );
      });
      action.appendChild(button);
    }
    container.appendChild(action);
  };

  const renderView = (): void => {
    viewHost.replaceChildren();
    if (!currentView) {
      const empty = el(
        doc,
        "p",
        "m4-shell-empty",
        "Open a session or artifact to get started.",
      );
      empty.setAttribute("role", "note");
      viewHost.appendChild(empty);
      return;
    }

    if (currentView.kind === "session") {
      const view = currentView;
      const section = el(doc, "section", "m4-session-view");
      section.setAttribute("aria-label", "Session view");
      const title = el(
        doc,
        "h2",
        "m4-session-title",
        view.title?.trim() || `Dirgha session ${view.id}`,
      );
      section.appendChild(title);
      const idLine = el(doc, "p", "m4-session-id", `Session ID: ${view.id}`);
      section.appendChild(idLine);
      if (view.summary?.trim()) {
        const summary = el(doc, "p", "m4-session-summary", view.summary.trim());
        section.appendChild(summary);
      }
      renderShareControl(section, view);
      viewHost.appendChild(section);
      return;
    }

    const view = currentView;
    const section = el(doc, "section", "m4-artifact-view");
    section.setAttribute("aria-label", "Artifact view");
    const title = el(doc, "h2", "m4-artifact-name", view.name);
    section.appendChild(title);
    const metaParts: string[] = [];
    if (view.path) metaParts.push(view.path);
    if (view.workspaceId) metaParts.push(`Workspace: ${view.workspaceId}`);
    if (metaParts.length > 0) {
      section.appendChild(el(doc, "p", "m4-artifact-meta", metaParts.join(" · ")));
    }
    if (view.summary?.trim()) {
      section.appendChild(el(doc, "p", "m4-artifact-summary", view.summary.trim()));
    }
    if (typeof view.content === "string" && view.content !== "") {
      const choice = el(doc, "label", "m4-artifact-include");
      const checkbox = el(doc, "input", "m4-artifact-include-input");
      checkbox.type = "checkbox";
      checkbox.checked = artifactIncludeContent;
      checkbox.setAttribute("aria-label", "Include file contents in share");
      checkbox.addEventListener("change", () => {
        artifactIncludeContent = checkbox.checked;
      });
      choice.append(checkbox, doc.createTextNode(" Include file contents in share"));
      section.appendChild(choice);
    }
    renderShareControl(section, view);
    viewHost.appendChild(section);
  };

  const showSession = (source: SessionShareSource): void => {
    currentView = { ...source, kind: "session" };
    artifactIncludeContent = false;
    linkHost.replaceChildren();
    clearShareFeedback();
    renderView();
  };

  const showArtifact = (source: ArtifactShareSource): void => {
    currentView = { ...source, kind: "artifact" };
    artifactIncludeContent = false;
    linkHost.replaceChildren();
    clearShareFeedback();
    renderView();
  };

  const navigateLink = (link: DeepLink): void => {
    if (link.kind === "session") {
      const extra = options.getSession?.(link.sessionId);
      showSession({ kind: "session", id: link.sessionId, ...(extra ?? {}) });
      return;
    }
    const extra = options.getArtifact?.(link);
    const artifact: ArtifactShareSource = {
      kind: "artifact",
      name: extra?.name ?? link.path,
      path: link.path,
      workspaceId: link.workspaceId,
    };
    if (extra?.summary !== undefined) artifact.summary = extra.summary;
    if (extra?.url !== undefined) artifact.url = extra.url;
    if (extra?.content !== undefined) artifact.content = extra.content;
    showArtifact(artifact);
  };

  const router = createDeepLinkRouter({
    navigate: navigateLink,
    now: options.now,
  });

  const handleUrl = (raw: unknown): HandleLinkResult => {
    const result = router.handleLink(raw);
    if (result.status === "unrecognized") {
      renderUnrecognizedLink(
        linkHost,
        { code: result.code, message: result.message },
        { onDismiss: () => linkHost.replaceChildren() },
      );
    } else if (result.status === "navigated" || result.status === "deferred") {
      linkHost.replaceChildren();
    }
    return result;
  };

  composerForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const body = composerInput.value;
    if (body.trim() === "") {
      setComposerFeedback("Type a message before sending.", "alert");
      composerInput.focus?.();
      return;
    }
    const result = queue.enqueue({ sessionId: currentSessionId(), body });
    if (result.status === "rejected") {
      setComposerFeedback(result.message, "alert");
      return;
    }
    if (result.status === "duplicate") {
      setComposerFeedback("This message is already queued.", "alert");
      return;
    }
    composerInput.value = "";
    const online = queue.getViewState().online;
    if (online) {
      setComposerFeedback("Sending message.", "status");
    } else {
      setComposerFeedback(
        "Queued while offline. It will send when you are back online.",
        "status",
      );
    }
    if (online) void queue.drain();
  });

  editorForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (editingId === null) return;
    const result = queue.edit(editingId, editorInput.value);
    if (result.status === "rejected") {
      editorError.textContent = result.message;
      editorError.hidden = false;
      return;
    }
    const online = queue.getViewState().online;
    closeEditor();
    setComposerFeedback("Message updated.", "status");
    if (online) void queue.drain();
  });

  editorDiscard.addEventListener("click", () => closeEditor());
  editorSection.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeEditor();
    }
  });

  const start = async (): Promise<void> => {
    if (started) return;
    started = true;
    unsubscribeQueue = queue.subscribe(handleQueueState);
    handleQueueState(queue.getViewState());
    stopQueue = queue.start();

    try {
      stopAdapter = adapter.subscribe((url) => {
        handleUrl(url);
      });
    } catch {
      stopAdapter = undefined;
    }

    let launchUrl: string | null = null;
    try {
      launchUrl = await adapter.getLaunchUrl();
    } catch {
      launchUrl = null;
    }
    if (!started) return;
    if (typeof launchUrl === "string" && launchUrl !== "") handleUrl(launchUrl);
    router.markReady();
  };

  const stop = (): void => {
    started = false;
    try {
      stopAdapter?.();
    } catch {
      /* ignore listener cleanup failures */
    }
    stopAdapter = undefined;
    try {
      stopQueue?.();
    } catch {
      /* ignore queue teardown failures */
    }
    stopQueue = undefined;
    if (unsubscribeQueue) {
      unsubscribeQueue();
      unsubscribeQueue = undefined;
    }
    queue.dispose();
    if (editingId !== null) closeEditor();
  };

  const getView = (): ShellView | null =>
    currentView ? { ...currentView } : null;

  const getQueueState = (): OutboundQueueViewState => queue.getViewState();

  return {
    element: app,
    start,
    stop,
    handleUrl,
    showSession,
    showArtifact,
    getView,
    getQueueState,
  };
}
