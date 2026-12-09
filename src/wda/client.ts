import { WdaError, WdaUnavailableError } from "#/errors";
import type { Logger } from "#/exec";

/**
 * The four places WebDriverAgent's failures need words that this module cannot
 * know.
 *
 * Every one of them ends in advice about a *runner* — how to start it, how to
 * authorize it, which diagnostics tool reports it — and none of that is the same
 * on a phone and in a simulator: one needs a signed build and a Settings toggle
 * nobody can flip from this Mac, the other needs an `xcodebuild` command and
 * nothing else. The protocol is identical; only the fix differs. So the fixes
 * arrive from the server.
 *
 * All optional. Omitting them costs a remedy, never a wrong one.
 */
export type WdaRemedies = {
  /** WebDriverAgent did not answer at all. */
  unavailable?: string;
  /** It answered, but the XCTest lane is refusing to act. */
  notAuthorized?: string;
  /** It has a session but can see no foreground app — usually the same cause. */
  noForegroundApp?: string;
  /** An element was not found; names the tool that shows what is on screen. */
  noSuchElement?: string;
};

/**
 * WebDriverAgent, over plain HTTP.
 *
 * WDA is an XCTest runner that Apple's own frameworks drive, so it is the only
 * lane that can both *see* the screen (`/screenshot`, `/source`) and *touch* it,
 * with real synthesised events rather than blind pixel pokes. It is an ordinary
 * HTTP server on port 8100 of the device, which is what lets this entire server
 * stay TypeScript: the client is `fetch` and nothing else.
 *
 * Reaching it needs no port forwarding. A device CoreDevice has connected to is
 * already routable at its `tunnelIPAddress` over a `utun` interface, so
 * `http://[fd1f:…::1]:8100` resolves straight from this process. `baseUrl` is a
 * thunk rather than a string because that address is discovered per call and
 * changes when the tunnel is re-established.
 */
export type WdaOptions = {
  baseUrl: () => Promise<string>;
  timeoutMs: number;
  fetch?: typeof fetch;
  logger?: Logger | undefined;
  /** Server-supplied copy for the failures whose fix is target-specific. */
  remedies?: WdaRemedies | undefined;
};

export type WdaRect = { x: number; y: number; width: number; height: number };

/** WDA's own node shape from `GET /source?format=json`. */
export type WdaNode = {
  type?: string;
  name?: string | null;
  label?: string | null;
  value?: string | number | boolean | null;
  rawIdentifier?: string | null;
  rect?: WdaRect;
  isEnabled?: string | boolean;
  isVisible?: string | boolean;
  isAccessible?: string | boolean;
  children?: WdaNode[];
};

/** The W3C element handle key. WDA returns both this and the legacy `ELEMENT`. */
const W3C_ELEMENT_KEY = "element-6066-11e4-a52e-4f735466cecf";

type WdaEnvelope<T> = { value?: T; sessionId?: string | null };

type WdaValueError = { error?: string; message?: string; traceback?: string };

export type Locator =
  | "accessibility id"
  | "class name"
  | "predicate string"
  | "link text"
  | "xpath";

export class WdaClient {
  private readonly baseUrl: () => Promise<string>;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger: Logger | undefined;
  private readonly remedies: WdaRemedies;
  /**
   * One session, created lazily and reused. Creating one per call is what makes
   * a WDA-backed driver feel slow — session setup is the expensive part, and a
   * stale one is cheap to detect and recreate.
   */
  private sessionId: string | undefined;
  /** A `POST /session` in flight, shared so parallel callers create one session, not two. */
  private creating: Promise<string> | undefined;

  constructor(opts: WdaOptions) {
    this.baseUrl = opts.baseUrl;
    this.timeoutMs = opts.timeoutMs;
    this.fetchImpl = opts.fetch ?? fetch;
    this.logger = opts.logger;
    this.remedies = opts.remedies ?? {};
  }

  private async request<T>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<T> {
    const base = await this.baseUrl();
    const url = `${base.replace(/\/$/, "")}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    this.logger?.debug?.("wda", method, path);

    // The timer covers the body as well as the headers: a multi-MB screenshot
    // over a CoreDevice tunnel can stall after the status line, and a read
    // outside the timer would wait on it for ever.
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, {
        method,
        signal: controller.signal,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      });
      text = await res.text();
    } catch (err) {
      // A refused connection and an aborted one mean the same thing to the
      // caller — the runner is not up — and neither is worth a retry, so they
      // are named rather than surfaced as a bare TypeError from undici.
      const cause =
        err instanceof Error
          ? err.name === "AbortError"
            ? `no answer in ${this.timeoutMs}ms`
            : err.message
          : String(err);
      throw new WdaUnavailableError(base, cause, this.remedies.unavailable);
    } finally {
      clearTimeout(timer);
    }

    let envelope: WdaEnvelope<T>;
    try {
      envelope = JSON.parse(text) as WdaEnvelope<T>;
    } catch {
      throw new WdaError(
        `WebDriverAgent returned non-JSON on ${method} ${path}: ${text.slice(0, 300)}`,
        {
          status: res.status,
        },
      );
    }

    // WDA reports application-level failures inside `value` on a 200 as often as
    // it does with a non-2xx status, so both have to be checked or half the
    // errors come back looking like successes.
    const failure = asValueError(envelope.value);
    if (!res.ok || failure) {
      const remedy = this.remedyFor(failure);
      throw new WdaError(
        `WebDriverAgent ${method} ${path} failed: ${failure?.message ?? failure?.error ?? res.statusText}`,
        {
          status: res.status,
          ...(failure?.error ? { wdaCode: failure.error } : {}),
          ...(remedy ? { remedy } : {}),
        },
      );
    }
    if (envelope.sessionId) this.sessionId = envelope.sessionId;
    return envelope.value as T;
  }

  /**
   * The remedy for a failure WDA has already answered with.
   *
   * Takes the whole failure rather than its `error` code, because the one that
   * costs the most time does not have a code worth switching on: an unauthorized
   * XCTest lane comes back as a generic error whose only distinguishing mark is
   * `XCTDaemonErrorDomain Code=41` in the message. Matching the code alone left
   * that case with no remedy at all, which is exactly the field a caller acts on.
   */
  private remedyFor(failure: WdaValueError | undefined): string | undefined {
    if (failure && isNotAuthorized(failure.message)) return this.remedies.notAuthorized;
    switch (failure?.error) {
      case "no such element":
        return this.remedies.noSuchElement;
      case "unexpected alert open":
        return "A system alert is on screen and is swallowing input. Dismiss it before retrying.";
      case "stale element reference":
        return (
          "The screen changed after the element was found, so WebDriverAgent no longer has it. " +
          "Retry the call: it looks the element up again."
        );
      case "invalid element state":
        return "The element exists but cannot accept this action right now (disabled, or off screen).";
      default:
        return undefined;
    }
  }

  /** `GET /status` — session-less, and the one call that says whether WDA is alive. */
  async status(): Promise<Record<string, unknown>> {
    return this.request<Record<string, unknown>>("GET", "/status");
  }

  /**
   * Attach a session to whatever is in the foreground, reusing the cached one.
   * An empty `alwaysMatch` deliberately does not name a bundle id: that would
   * relaunch the app under test and throw away the state we were sent here to
   * look at.
   */
  private async session(): Promise<string> {
    if (this.sessionId) return this.sessionId;
    // WDA keeps one active session: a second creation racing the first would
    // leave the first caller holding an id that is already stale.
    this.creating ??= this.createSession().finally(() => {
      this.creating = undefined;
    });
    return this.creating;
  }

  private async createSession(): Promise<string> {
    const value = await this.request<{ sessionId?: string }>("POST", "/session", {
      capabilities: { alwaysMatch: {} },
    });
    const id = value?.sessionId ?? this.sessionId;
    if (!id) {
      throw new WdaError("WebDriverAgent created a session but returned no session id.", {
        status: 200,
        remedy: "Restart the WebDriverAgent runner on the device.",
      });
    }
    this.sessionId = id;
    return id;
  }

  /**
   * Run a session-scoped call, recreating the session once if WDA has forgotten
   * it. Sessions die when the runner restarts or the device locks, and without
   * this every such event turns into a manual reconnect.
   */
  private async withSession<T>(fn: (sessionId: string) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.session());
    } catch (err) {
      if (!(err instanceof WdaError) || !isStaleSession(err)) throw err;
      this.logger?.warn?.("wda session expired, recreating");
      this.sessionId = undefined;
      try {
        return await fn(await this.session());
      } catch (retry) {
        // A brand-new session hitting the same wall means the handle was never
        // stale. Measured against an unauthorized runner: `POST /session`
        // succeeds, and `/wda/activeAppInfo` on that fresh session still answers
        // `pid: 0, bundleId: "local.pid.0"` — WebDriverAgent cannot see any
        // foreground app, because it is not allowed to look.
        //
        // Left alone this surfaces as "Application local.pid.0 is not running",
        // which reads as a claim about the app under test and sends the reader
        // to relaunch it. The failed retry is what distinguishes the two, so it
        // is the only place the distinction can be drawn.
        if (retry instanceof WdaError && isStaleSession(retry) && retry.remedy === undefined) {
          throw new WdaError(
            `${retry.message} — and a session created fresh for the retry hit the same wall, so ` +
              "this is not a stale handle: WebDriverAgent cannot see any foreground application.",
            {
              status: retry.status,
              ...(retry.wdaCode ? { wdaCode: retry.wdaCode } : {}),
              ...(this.remedies.noForegroundApp ? { remedy: this.remedies.noForegroundApp } : {}),
            },
          );
        }
        throw retry;
      }
    }
  }

  /** Base64 PNG of the whole screen, in device *pixels*. Works without a session. */
  async screenshot(): Promise<string> {
    return this.request<string>("GET", "/screenshot");
  }

  /**
   * The full accessibility hierarchy. Rects are in *points*, not pixels.
   *
   * Routed through `withSession` despite `/source` needing no session id in its
   * path: WDA answers it from the application it has attached to, and when that
   * app has gone it fails with a dead `local.pid.0` handle rather than with
   * anything about the session. Recreating the session re-attaches to whatever
   * is in the foreground now, which is the recovery the caller wanted.
   */
  async source(): Promise<WdaNode> {
    return this.withSession(() => this.request<WdaNode>("GET", "/source?format=json"));
  }

  /** Logical screen size in points — the space every coordinate below is in. */
  async windowSize(): Promise<{ width: number; height: number }> {
    return this.withSession((id) =>
      this.request<{ width: number; height: number }>("GET", `/session/${id}/window/size`),
    );
  }

  /**
   * A single touch, expressed as a W3C pointer action rather than WDA's older
   * `/wda/tap` shortcut. The W3C path is the one that survived every WDA
   * rewrite, and it expresses tap, long-press and swipe as the same primitive
   * with different pauses.
   */
  async pointer(actions: PointerAction[]): Promise<void> {
    await this.withSession((id) =>
      this.request<unknown>("POST", `/session/${id}/actions`, {
        actions: [
          {
            type: "pointer",
            id: "finger1",
            parameters: { pointerType: "touch" },
            actions,
          },
        ],
      }),
    );
  }

  /** Type into whatever currently has keyboard focus. */
  async keys(text: string): Promise<void> {
    await this.withSession((id) =>
      this.request<unknown>("POST", `/session/${id}/wda/keys`, { value: [...text] }),
    );
  }

  async pressButton(name: string): Promise<void> {
    await this.withSession((id) =>
      this.request<unknown>("POST", `/session/${id}/wda/pressButton`, { name }),
    );
  }

  /** Find elements. Returns opaque WDA element uuids, valid until the tree changes. */
  async findElements(using: Locator, value: string): Promise<string[]> {
    const found = await this.withSession((id) =>
      this.request<Record<string, string>[]>("POST", `/session/${id}/elements`, { using, value }),
    );
    return (found ?? [])
      .map((entry) => entry[W3C_ELEMENT_KEY] ?? entry["ELEMENT"])
      .filter((uuid): uuid is string => typeof uuid === "string");
  }

  async elementRect(uuid: string): Promise<WdaRect> {
    return this.withSession((id) =>
      this.request<WdaRect>("GET", `/session/${id}/element/${encodeURIComponent(uuid)}/rect`),
    );
  }

  async click(uuid: string): Promise<void> {
    await this.withSession((id) =>
      this.request<unknown>("POST", `/session/${id}/element/${encodeURIComponent(uuid)}/click`, {}),
    );
  }

  /**
   * Empty a text field. A separate route because `setValue` never clears:
   * WebDriverAgent types its text with `shouldClear:NO` — 16.12.3, and still 16.15.3.
   */
  async clear(uuid: string): Promise<void> {
    await this.withSession((id) =>
      this.request<unknown>("POST", `/session/${id}/element/${encodeURIComponent(uuid)}/clear`, {}),
    );
  }

  async setValue(uuid: string, text: string): Promise<void> {
    await this.withSession((id) =>
      this.request<unknown>("POST", `/session/${id}/element/${encodeURIComponent(uuid)}/value`, {
        value: [...text],
      }),
    );
  }

  /** Whatever alert is on screen, or undefined. Alerts silently eat taps. */
  async alertText(): Promise<string | undefined> {
    try {
      return await this.withSession((id) =>
        this.request<string>("GET", `/session/${id}/alert/text`),
      );
    } catch (err) {
      if (err instanceof WdaError) return undefined;
      throw err;
    }
  }
}

export type PointerAction =
  | { type: "pointerMove"; duration: number; x: number; y: number; origin?: string }
  | { type: "pointerDown"; button: number }
  | { type: "pointerUp"; button: number }
  | { type: "pause"; duration: number };

const asValueError = (value: unknown): WdaValueError | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as WdaValueError;
  return typeof record.error === "string" ? record : undefined;
};

/**
 * Whether the session should be thrown away and remade.
 *
 * The first three are WDA saying it has forgotten the session. The last one is
 * WDA saying it still has one but the app it points at is gone — the
 * `Application 'local.pid.0' is not running` failure, where pid 0 is the tell
 * that the handle is dead. That is not obviously the same condition, but the
 * fix is identical and there is no other route back: without it, every app
 * relaunch left `ui_tree` permanently broken until the runner was restarted by
 * hand.
 *
 * A stale *element* ("is not present in the current view anymore") is not on
 * this list: the session is fine, and recreating it only retries the same dead
 * element id. `remedyFor` answers it instead.
 */
const isStaleSession = (err: WdaError): boolean =>
  err.wdaCode === "invalid session id" ||
  err.wdaCode === "no such session" ||
  err.message.includes("Session does not exist") ||
  /Application .* is not running/.test(err.message);

/**
 * Does this failure mean the XCTest lane is refusing to act?
 *
 * Both spellings, because the domain-and-code form is what WDA passes through
 * verbatim and the localized description is what a future iOS could send on its
 * own. Exported so a server's diagnostics tool classifies its probe with the
 * same rule the tools do, rather than a second one that can disagree with it.
 */
export const isNotAuthorized = (message: string | undefined): boolean =>
  typeof message === "string" &&
  (message.includes("Not authorized for performing UI testing actions") ||
    (message.includes("XCTDaemonErrorDomain") && message.includes("Code=41")));
