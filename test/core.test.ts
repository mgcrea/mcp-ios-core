import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { crashKind, crashProcessName, summarizeCrashReport } from "#/crash";
import type { ExecImpl } from "#/exec";
import { MAX_READ_BYTES, readLogFile } from "#/logs";
import { toolNames, type ScreenNaming } from "#/screen";
import { renderScreenshot } from "#/screenshot";
import { createArgs } from "#/tools/args";
import { registerInputTools } from "#/tools/input";
import { CONTROL_PREDICATE } from "#/tools/locator";
import { registerScreenTools } from "#/tools/screen";
import { flattenTree } from "#/ui-tree";
import { WdaClient } from "#/wda/client";
import { TINY_PNG, wdaMock, type WdaRequest } from "#/wda/mock";
import { connect, DISPLAY, fakeHost, sipsMock, SIM_NAMING } from "#test/helpers";

const cfg = (over: Partial<Parameters<typeof registerInputTools>[1]> = {}) => ({
  host: fakeHost(),
  naming: SIM_NAMING,
  maxTreeBytes: 24_000,
  capHint: "raise IOS_SIMULATOR_MAX_TREE_BYTES",
  buttons: ["home"] as [string, ...string[]],
  emptyScreenshotRemedy: "Boot the simulator first.",
  ...over,
});

describe("naming", () => {
  it("derives every tool name from the prefix, and lets one be overridden", () => {
    const names = toolNames(SIM_NAMING);
    expect(names.tap).toBe("ios_simulator_tap");
    expect(names.uiTree).toBe("ios_simulator_ui_tree");
    // `list_devices` has no spelling that reads well in both servers, which is
    // the whole reason `names` is an override rather than a pure derivation.
    expect(names.listTargets).toBe("ios_simulator_list");
  });
});

describe("argument copy", () => {
  it("points cross-references at this server's tools, not the other's", () => {
    const args = createArgs(SIM_NAMING);
    const x = args.xArg.description ?? "";
    expect(x).toContain("ios_simulator_ui_tree");
    expect(x).toContain("ios_simulator_screenshot");
    expect(x).not.toContain("ios_device");
  });

  it("uses the server's own target wording when it supplies one", () => {
    const naming: ScreenNaming = { ...SIM_NAMING, copy: { target: "Which simulator: a UDID." } };
    expect(createArgs(naming).targetArg.description).toBe("Which simulator: a UDID.");
    // …and falls back to a generic sentence that still names the right tool.
    expect(createArgs(SIM_NAMING).targetArg.description).toContain("ios_simulator_list");
  });
});

describe("the shared tool factories", () => {
  it("register under the caller's prefix with no trace of the other server", async () => {
    const harness = await connect((server) => {
      registerScreenTools(server, cfg());
      registerInputTools(server, cfg());
    });
    expect(await harness.names()).toEqual([
      "ios_simulator_get_display_info",
      "ios_simulator_press_button",
      "ios_simulator_screenshot",
      "ios_simulator_swipe",
      "ios_simulator_tap",
      "ios_simulator_tap_element",
      "ios_simulator_type",
      "ios_simulator_ui_tree",
      "ios_simulator_wait_for_element",
    ]);
    // The failure this guards is a tool name left hardcoded in prose: it would
    // send a model to call something that does not exist in this server.
    for (const tool of await harness.tools()) {
      expect(JSON.stringify(tool)).not.toContain("ios_device");
    }
  });

  it("can leave get_display_info out for a server that reports geometry for free", async () => {
    const harness = await connect((server) =>
      registerScreenTools(server, { ...cfg(), includeDisplayInfo: false }),
    );
    expect(await harness.names()).not.toContain("ios_simulator_get_display_info");
    expect(await harness.names()).toContain("ios_simulator_screenshot");
  });

  it("only offers the hardware buttons the target actually has", async () => {
    const harness = await connect((server) => registerInputTools(server, cfg()));
    const button = (await harness.tools()).find((t) => t.name === "ios_simulator_press_button");
    const schema = JSON.stringify(button?.inputSchema);
    expect(schema).toContain("home");
    // A simulator has no volume rocker worth pressing; the device server passes
    // three buttons here and gets three.
    expect(schema).not.toContain("volumeUp");
  });

  it("prefers the host's own capture over WebDriverAgent when it has one", async () => {
    let wdaScreenshots = 0;
    const host = fakeHost({
      fetch: wdaMock({
        "/screenshot": () => {
          wdaScreenshots += 1;
          return new Response(JSON.stringify({ value: TINY_PNG, sessionId: "S1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
      screenshotPng: async () => TINY_PNG,
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_screenshot", {});
    expect(result.hasImage).toBe(true);
    // This is the asymmetry the whole `screenshotPng` member exists for: a
    // simulator screenshots through simctl with no runner installed at all.
    expect(wdaScreenshots).toBe(0);
  });

  it("falls back to WebDriverAgent when the host has no capture lane", async () => {
    let wdaScreenshots = 0;
    const host = fakeHost({
      fetch: wdaMock({
        "/screenshot": () => {
          wdaScreenshots += 1;
          return new Response(JSON.stringify({ value: TINY_PNG, sessionId: "S1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    expect((await harness.call("ios_simulator_screenshot", {})).hasImage).toBe(true);
    expect(wdaScreenshots).toBe(1);
  });

  it("sends a tap as a W3C pointer sequence and reports the resulting screen", async () => {
    const log: { method: string; path: string; body: unknown }[] = [];
    const host = fakeHost({ fetch: wdaMock({}, log) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap", { x: 100, y: 200, settle_ms: 0 });
    expect(result.hasImage).toBe(true);
    const actions = log.find((entry) => entry.path.endsWith("/actions"));
    expect(actions).toBeDefined();
    expect(JSON.stringify(actions?.body)).toContain('"pointerMove"');
  });

  it("holds a drag still with a stationary move, never a pause", async () => {
    // A pause before a move is folded into the move by XCTest, so the finger
    // never rests and iOS starts no drag session (WDA 16.12.3, iOS 27.0).
    const log: { method: string; path: string; body: unknown }[] = [];
    const host = fakeHost({ fetch: wdaMock({}, log) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const sent = async (args: Record<string, unknown>) => {
      log.length = 0;
      await harness.call("ios_simulator_swipe", { ...args, screenshot: false, settle_ms: 0 });
      const body = log.find((entry) => entry.path.endsWith("/actions"))?.body as {
        actions: { actions: Record<string, unknown>[] }[];
      };
      return body.actions[0]!.actions;
    };
    const points = { from_x: 300, from_y: 500, to_x: 100, to_y: 500 };

    expect((await sent(points)).map((a) => a.type)).toEqual([
      "pointerMove",
      "pointerDown",
      "pointerMove",
      "pointerUp",
    ]);

    const held = await sent({ ...points, hold_ms: 700, duration_ms: 1000 });
    expect(held.some((a) => a.type === "pause")).toBe(false);
    expect(held).toEqual([
      { type: "pointerMove", duration: 0, x: 300, y: 500 },
      { type: "pointerDown", button: 0 },
      { type: "pointerMove", duration: 700, x: 300, y: 500 },
      { type: "pointerMove", duration: 1000, x: 100, y: 500 },
      { type: "pointerMove", duration: 300, x: 100, y: 500 },
      { type: "pointerUp", button: 0 },
    ]);
  });
});

describe("the UI tree", () => {
  it('reads WebDriverAgent\'s "1"/"0" strings as booleans', () => {
    // Measured against WDA 16.12.3: `/source` reports booleans as those two
    // strings, not JSON booleans. Reading them the narrow way filtered out
    // every element on the screen.
    const tree = flattenTree(
      {
        type: "Application",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        isVisible: "1",
        children: [
          {
            type: "Button",
            label: "Visible",
            rect: { x: 0, y: 0, width: 50, height: 50 },
            isVisible: "1",
          },
          {
            type: "Button",
            label: "Hidden",
            rect: { x: 0, y: 60, width: 50, height: 50 },
            isVisible: "0",
          },
        ],
      },
      { maxBytes: 24_000 },
    );
    expect(tree.elements.map((e) => e.label)).toEqual(["Visible"]);
  });

  it("matches a `types` filter given in the long XCUIElementType form too", () => {
    // The long form is how predicates spell a type, including the examples in
    // these tools' own descriptions, so a caller copying one is not wrong.
    const tree = flattenTree(
      {
        type: "Application",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        isVisible: "1",
        children: [
          {
            type: "Button",
            label: "Add",
            rect: { x: 0, y: 0, width: 50, height: 50 },
            isVisible: "1",
          },
        ],
      },
      { maxBytes: 24_000, types: ["XCUIElementTypeButton"] },
    );
    expect(tree.elements.map((e) => e.label)).toEqual(["Add"]);
  });

  it("names the caller's own variable when it truncates", () => {
    const tree = flattenTree(
      {
        type: "Application",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        isVisible: "1",
        children: Array.from({ length: 40 }, (_, i) => ({
          type: "Button",
          label: `A button with a long enough label to cost bytes ${i}`,
          rect: { x: 0, y: i * 10, width: 300, height: 40 },
          isVisible: "1",
        })),
      },
      { maxBytes: 400, capHint: "raise IOS_SIMULATOR_MAX_TREE_BYTES" },
    );
    expect(tree.elements.length).toBeLessThan(40);
    expect(tree.truncated).toContain("IOS_SIMULATOR_MAX_TREE_BYTES");
  });

  it("counts what the filters removed, so a filtered screen is not read as a bare one", () => {
    // The shape of a PHPicker over Safari, measured on iOS 26.5 with WDA
    // 16.12.3: the asset grid is in the tree and its cells are tappable — a
    // synthesised tap on one opens the preview — but XCUITest reports every one
    // of them `isVisible: "0"`. Left silent, the default call answers a short,
    // plausible list of chrome and nothing says the photos exist. Measured on
    // the real capture: 11 elements matched, 5 not visible, 40 more labelled.
    const tree = flattenTree(
      {
        type: "Application",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        isVisible: "1",
        children: [
          {
            type: "Button",
            label: "Cancel",
            rect: { x: 20, y: 92, width: 36, height: 36 },
            isVisible: "1",
          },
          ...Array.from({ length: 9 }, (_, i) => ({
            type: "Image",
            label: `Photo, 08 August 2012, 23:${i}`,
            rect: { x: 0, y: 312 + i * 134, width: 133, height: 133 },
            isVisible: "0",
          })),
        ],
      },
      { maxBytes: 24_000 },
    );

    expect(tree.matched).toBe(1);
    // At `interactive` an Image is not a control, so the cells are counted
    // under the detail knob rather than the visibility one — which is the knob
    // the reader has to turn first.
    expect(tree.filtered?.onlyAtWiderDetail).toBe(9);
    expect(tree.filtered?.note).toContain('detail: "labelled"');
  });

  it("names the visibility flag once a wider detail would keep the element", () => {
    const picker = {
      type: "Application",
      rect: { x: 0, y: 0, width: 402, height: 874 },
      isVisible: "1",
      children: Array.from({ length: 9 }, (_, i) => ({
        type: "Image",
        label: `Photo, 08 August 2012, 23:${i}`,
        rect: { x: 0, y: 312 + i * 134, width: 133, height: 133 },
        isVisible: "0",
      })),
    };
    const labelled = flattenTree(picker, { detail: "labelled", maxBytes: 24_000 });
    expect(labelled.matched).toBe(0);
    expect(labelled.filtered?.notVisible).toBe(9);
    expect(labelled.filtered?.note).toContain("include_invisible: true");

    // And the escape hatch it names actually produces them.
    const shown = flattenTree(picker, {
      detail: "labelled",
      includeInvisible: true,
      maxBytes: 24_000,
    });
    expect(shown.matched).toBe(9);
    expect(shown.filtered).toBeUndefined();
  });

  it("stays quiet on a screen where the filters took nothing", () => {
    const tree = flattenTree(
      {
        type: "Application",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        isVisible: "1",
        children: [
          {
            type: "Button",
            label: "Only",
            rect: { x: 0, y: 0, width: 50, height: 50 },
            isVisible: "1",
          },
        ],
      },
      { maxBytes: 24_000 },
    );
    expect(tree.filtered).toBeUndefined();
  });

  it("says nothing about raising a cap when the caller gave no hint", () => {
    const tree = flattenTree(
      {
        type: "Application",
        rect: { x: 0, y: 0, width: 402, height: 874 },
        isVisible: "1",
        children: Array.from({ length: 40 }, (_, i) => ({
          type: "Button",
          label: `A button with a long enough label to cost bytes ${i}`,
          rect: { x: 0, y: i * 10, width: 300, height: 40 },
          isVisible: "1",
        })),
      },
      { maxBytes: 400 },
    );
    expect(tree.truncated).toContain("Narrow it with");
    expect(tree.truncated).not.toContain("undefined");
  });
});

// What sips writes: SOI, a JFIF APP0 segment, then the SOF0 frame header
// carrying height and width.
const jpegOfSize = (width: number, height: number): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08]),
    Buffer.from([height >> 8, height & 0xff, width >> 8, width & 0xff]),
    Buffer.alloc(10),
  ]);

describe("the screenshot renderer", () => {
  it("reports point space when the image and the point size coincide", async () => {
    const rendered = await renderScreenshot({
      pngBase64: TINY_PNG,
      display: DISPLAY,
      sipsPath: "/usr/bin/sips",
      exec: sipsMock(),
      timeoutMs: 5000,
      quality: 70,
    });
    expect(rendered.coordinateSpace).toBe("points");
    expect(rendered.pointsPerPixel).toBe(1);
  });

  it("measures its own JPEG from the header rather than spawning sips again", async () => {
    const calls: string[][] = [];
    const sips = sipsMock();
    const exec: ExecImpl = async (path, args, timeoutMs) => {
      calls.push(args);
      if (args.includes("--out")) {
        await writeFile(args[args.indexOf("--out") + 1] as string, jpegOfSize(402, 874));
        return { stdout: "", stderr: "" };
      }
      return sips(path, args, timeoutMs);
    };
    const rendered = await renderScreenshot({
      pngBase64: TINY_PNG,
      display: DISPLAY,
      sipsPath: "/usr/bin/sips",
      exec,
      timeoutMs: 5000,
      quality: 70,
    });
    expect(rendered).toMatchObject({ width: 402, height: 874, coordinateSpace: "points" });
    expect(calls.filter((args) => args.includes("-g"))).toHaveLength(1);
  });

  it("uses the caller's words when the capture comes back empty", async () => {
    await expect(
      renderScreenshot({
        pngBase64: "",
        display: DISPLAY,
        sipsPath: "/usr/bin/sips",
        exec: sipsMock(),
        timeoutMs: 5000,
        quality: 70,
        emptyRemedy: "Boot the simulator first.",
      }),
    ).rejects.toMatchObject({ remedy: "Boot the simulator first." });
  });
});

/**
 * A `/elements` route that answers from the predicate rather than from the path.
 *
 * `matches` is consulted with the predicate string WDA was sent; whatever it
 * returns becomes the element list. That is the only way to model the screen
 * this whole feature is about — one where a label belongs to a navigation bar
 * *and* to a button, and the two are told apart by type alone.
 */
const elementsBy = (matches: (predicate: string) => string[], log: WdaRequest[] = []) =>
  wdaMock(
    {
      "/elements": (request) => {
        const value = String((request.body as { value?: string })?.value ?? "");
        return new Response(
          JSON.stringify({
            value: matches(value).map((id) => ({ "element-6066-11e4-a52e-4f735466cecf": id })),
            sessionId: "S1",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
    log,
  );

/** The predicate WebDriverAgent was actually sent, for asserting on the narrowing. */
const predicateOf = (request: WdaRequest | undefined): string =>
  String((request?.body as { value?: string } | undefined)?.value ?? "");

/** The reported case: "Identify" is carried by the navigation bar and the button. */
const IDENTIFY = (predicate: string): string[] =>
  predicate.includes("XCUIElementTypeButton") ? ["BUTTON"] : ["NAVBAR", "BUTTON"];

describe("tapping an element by label", () => {
  it("prefers a control over the container that shares its label", async () => {
    const log: WdaRequest[] = [];
    const host = fakeHost({ fetch: elementsBy(IDENTIFY, log) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap_element", {
      label: "Identify",
      settle_ms: 0,
    });

    // The bug this replaces: `findElements` answers depth-first, so the
    // navigation bar came first and a tap on it did nothing while reporting
    // success.
    expect(result.tapped.preferredControl).toBe(true);
    expect(result.tapped.matched).toBe(1);
    const queries = log.filter((entry) => entry.path.endsWith("/elements"));
    expect(queries).toHaveLength(1);
    expect(predicateOf(queries[0])).toContain('type == "XCUIElementTypeButton"');
  });

  it("falls back to the unnarrowed query when no control carries the label", async () => {
    const log: WdaRequest[] = [];
    const host = fakeHost({
      // A screen whose only affordance is a piece of text. Refusing this would
      // be a worse regression than the bug being fixed.
      fetch: elementsBy((p) => (p.includes("XCUIElementTypeButton") ? [] : ["TEXT"]), log),
    });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap_element", {
      label: "Monstera deliciosa",
      settle_ms: 0,
    });
    expect(result.isToolError).toBeFalsy();
    expect(result.tapped.preferredControl).toBeUndefined();
    expect(log.filter((entry) => entry.path.endsWith("/elements"))).toHaveLength(2);
  });

  it("leaves the ordering alone when the caller passes an index", async () => {
    // An explicit index means the caller has read the tree and is counting real
    // positions in it, so narrowing would silently renumber them.
    const log: WdaRequest[] = [];
    const host = fakeHost({ fetch: elementsBy(IDENTIFY, log) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap_element", {
      label: "Identify",
      index: 0,
      settle_ms: 0,
    });
    expect(result.tapped.preferredControl).toBeUndefined();
    expect(result.tapped.matched).toBe(2);
    const query = log.find((entry) => entry.path.endsWith("/elements"));
    expect(predicateOf(query)).not.toContain("XCUIElementType");
  });

  it("says so on the call itself when the choice was still ambiguous", async () => {
    const host = fakeHost({ fetch: elementsBy(() => ["ONE", "TWO", "THREE"]) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap_element", {
      label: "Add",
      settle_ms: 0,
    });
    expect(result.tapped.note).toContain("3 elements matched");
  });

  it("does not narrow an identifier or a predicate the caller wrote", async () => {
    const log: WdaRequest[] = [];
    const host = fakeHost({ fetch: elementsBy(() => ["E1"], log) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    await harness.call("ios_simulator_tap_element", { id: "garden.tab", settle_ms: 0 });
    await harness.call("ios_simulator_tap_element", {
      predicate: 'type == "XCUIElementTypeCell"',
      settle_ms: 0,
    });
    for (const query of log.filter((entry) => entry.path.endsWith("/elements"))) {
      expect(predicateOf(query)).not.toContain(CONTROL_PREDICATE);
    }
  });

  it("reports the caller's own locator, not the twenty-clause narrowed one", async () => {
    // The narrowed predicate is ~700 characters. Echoing it would put that on
    // the result of every tap and every wait, which is a real cost on a long
    // session and tells the caller nothing they did not already write.
    const host = fakeHost({ fetch: elementsBy(IDENTIFY) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap_element", {
      label: "Identify",
      settle_ms: 0,
    });
    expect(result.tapped.value).toBe('label == "Identify" OR name == "Identify"');
    expect(JSON.stringify(result)).not.toContain(CONTROL_PREDICATE);
    // …and the flag is what says the narrowing happened at all.
    expect(result.tapped.preferredControl).toBe(true);
  });

  it("refuses two locators rather than silently letting one win", async () => {
    const harness = await connect((server) => registerInputTools(server, cfg()));
    const result = await harness.call("ios_simulator_tap_element", {
      id: "garden.tab",
      label: "Garden",
    });
    expect(result.isToolError).toBe(true);
    expect(result.remedy).toContain("ios_simulator_ui_tree");
  });
});

describe("waiting for an element", () => {
  it("returns as soon as it appears, reporting what it cost", async () => {
    // Counted on the controls query: a poll that finds no control also asks
    // the non-container fallback, which finds nothing here either.
    let polls = 0;
    const host = fakeHost({
      fetch: elementsBy((p) => {
        if (!p.includes("XCUIElementTypeButton")) return [];
        polls += 1;
        return polls < 3 ? [] : ["E1"];
      }),
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Care sheet",
      poll_ms: 250,
      timeout_ms: 5000,
    });
    expect(result.waited.polls).toBe(3);
    expect(result.waited.matched).toBe(1);
    expect(result.hasImage).toBe(true);
  });

  it("waits for something to go away, which is how a spinner is waited out", async () => {
    let polls = 0;
    const host = fakeHost({
      fetch: elementsBy(() => {
        polls += 1;
        return polls < 2 ? ["SPINNER"] : [];
      }),
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Loading",
      absent: true,
      poll_ms: 250,
      timeout_ms: 5000,
    });
    expect(result.waited.absent).toBe(true);
    expect(result.waited.matched).toBe(0);
  });

  it("finds a label only a StaticText carries, after no control matched", async () => {
    const host = fakeHost({
      fetch: elementsBy((p) => (p.includes("XCUIElementTypeButton") ? [] : ["TEXT"])),
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Welcome back",
      poll_ms: 250,
      timeout_ms: 1000,
    });
    expect(result.isToolError).toBe(false);
    expect(result.waited.matched).toBe(1);
  });

  it("waits out a spinner, which is not a control, until it is really gone", async () => {
    // The fallback query must be the one that sees an ActivityIndicator.
    let polls = 0;
    const host = fakeHost({
      fetch: elementsBy((p) => {
        if (p.includes("XCUIElementTypeButton")) return [];
        polls += 1;
        return polls < 3 ? ["SPINNER"] : [];
      }),
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Loading",
      absent: true,
      poll_ms: 250,
      timeout_ms: 5000,
    });
    expect(result.isToolError).toBe(false);
    expect(result.waited.polls).toBe(3);
  });

  it("does not let a navigation bar carrying the label end a wait for the button", async () => {
    // The fallback excludes containers, which is what the narrowing was for.
    const log: WdaRequest[] = [];
    const host = fakeHost({
      fetch: elementsBy(
        (p) => (p.includes("XCUIElementTypeButton") || p.includes("NOT") ? [] : ["NAVBAR"]),
        log,
      ),
    });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Identify",
      poll_ms: 250,
      timeout_ms: 1000,
    });
    expect(result.isToolError).toBe(true);
    const fallback = log.map(predicateOf).find((p) => p.includes("NOT"));
    expect(fallback).toContain('"XCUIElementTypeNavigationBar"');
  });

  it("fails with the elapsed time and the caller's own tool to check next", async () => {
    const host = fakeHost({ fetch: elementsBy(() => []) });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Never",
      poll_ms: 250,
      timeout_ms: 1000,
    });
    expect(result.isToolError).toBe(true);
    expect(result.error).toContain("polls waiting for");
    expect(result.remedy).toContain("ios_simulator_ui_tree");
  });

  it("gives up at timeout_ms, not up to a whole poll_ms after it", async () => {
    const host = fakeHost({ fetch: elementsBy(() => []) });
    const harness = await connect((server) => registerScreenTools(server, cfg({ host })));
    const started = Date.now();
    const result = await harness.call("ios_simulator_wait_for_element", {
      label: "Never",
      poll_ms: 3000,
      timeout_ms: 1000,
    });
    expect(result.isToolError).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("is a read tool, so it survives a server with writes turned off", async () => {
    const harness = await connect((server) => registerScreenTools(server, cfg()));
    expect(await harness.names()).toContain("ios_simulator_wait_for_element");
    const tool = (await harness.tools()).find((t) => t.name === "ios_simulator_wait_for_element");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
  });
});

describe("typing", () => {
  it("clears the field before typing when clear_first is set", async () => {
    // WebDriverAgent 16.12.3's `POST /element/:uuid/value` types with
    // `shouldClear:NO` (FBElementCommands.m); clearing is its own route.
    const log: WdaRequest[] = [];
    const host = fakeHost({ fetch: wdaMock({}, log) });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_type", {
      id: "name",
      text: "Monstera",
      clear_first: true,
      screenshot: false,
    });
    expect(result.isToolError).toBe(false);
    const paths = log.map((r) => r.path);
    const clear = paths.findIndex((p) => p.endsWith("/element/E1/clear"));
    const value = paths.findIndex((p) => p.endsWith("/element/E1/value"));
    expect(clear).toBeGreaterThan(-1);
    expect(clear).toBeLessThan(value);
  });

  it("focuses the field, not the container that repeats its label", async () => {
    // The same depth-first trap as tap_element: the form row wrapping a field
    // carries its label too, and comes first.
    const log: WdaRequest[] = [];
    const host = fakeHost({
      fetch: elementsBy(
        (p) => (p.includes("XCUIElementTypeTextField") ? ["FIELD"] : ["ROW", "FIELD"]),
        log,
      ),
    });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_type", {
      label: "Name",
      text: "Monstera",
      screenshot: false,
    });
    expect(result.isToolError).toBe(false);
    expect(log.map((r) => r.path)).toContain("/session/S1/element/FIELD/click");
  });

  it("still finds a field only a non-control carries the label of", async () => {
    const log: WdaRequest[] = [];
    const host = fakeHost({
      fetch: elementsBy((p) => (p.includes("XCUIElementTypeTextField") ? [] : ["OTHER"]), log),
    });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_type", {
      label: "Name",
      text: "Monstera",
      screenshot: false,
    });
    expect(result.isToolError).toBe(false);
    expect(log.map((r) => r.path)).toContain("/session/S1/element/OTHER/click");
  });
});

/** WDA answering `/alert/text` with a real alert instead of its usual 404. */
const alerting = () =>
  wdaMock({
    "/alert/text": () =>
      new Response(JSON.stringify({ value: "Allow access to your photos?", sessionId: "S1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });

describe("an alert on screen", () => {
  it("carries the server's hint, because core has no words of its own", async () => {
    const host = fakeHost({ fetch: alerting() });
    const harness = await connect((server) =>
      registerInputTools(
        server,
        cfg({ host, alertHint: "Pre-answer it with ios_simulator_set_environment." }),
      ),
    );
    const result = await harness.call("ios_simulator_tap", { x: 1, y: 1, settle_ms: 0 });
    expect(result.alert).toContain("photos");
    expect(result.alertHint).toContain("ios_simulator_set_environment");
  });

  it("carries the hint on wait_for_element too, which also reports an alert", async () => {
    const host = fakeHost({
      fetch: wdaMock({
        "/alert/text": () =>
          new Response(JSON.stringify({ value: "Allow access to your photos?", sessionId: "S1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        "/elements": () =>
          new Response(
            JSON.stringify({
              value: [{ "element-6066-11e4-a52e-4f735466cecf": "E1" }],
              sessionId: "S1",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      }),
    });
    const harness = await connect((server) =>
      registerScreenTools(
        server,
        cfg({ host, alertHint: "Pre-answer it with ios_simulator_set_environment." }),
      ),
    );
    const result = await harness.call("ios_simulator_wait_for_element", { id: "save" });
    expect(result.alert).toContain("photos");
    expect(result.alertHint).toContain("ios_simulator_set_environment");
  });

  it("asks about an alert while the screenshot renders, not after", async () => {
    // Two independent round trips on every action that returns a screenshot.
    const events: string[] = [];
    const sips = sipsMock();
    const exec: ExecImpl = async (path, args, timeoutMs) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      events.push("sips");
      return sips(path, args, timeoutMs);
    };
    const host = fakeHost({
      exec,
      fetch: wdaMock({
        "/alert/text": () => {
          events.push("alert");
          return new Response(JSON.stringify({ value: null, sessionId: "S1" }), {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        },
      }),
    });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap", { x: 1, y: 1, settle_ms: 0 });
    expect(result.isToolError).toBe(false);
    expect(events.indexOf("alert")).toBeLessThan(events.lastIndexOf("sips"));
  });

  it("says nothing extra when the server supplied no hint", async () => {
    const host = fakeHost({ fetch: alerting() });
    const harness = await connect((server) => registerInputTools(server, cfg({ host })));
    const result = await harness.call("ios_simulator_tap", { x: 1, y: 1, settle_ms: 0 });
    expect(result.alert).toContain("photos");
    expect(result.alertHint).toBeUndefined();
  });
});

const client = (fetchImpl: unknown, remedies = {}) =>
  new WdaClient({
    baseUrl: async () => "http://127.0.0.1:8100",
    timeoutMs: 1000,
    fetch: fetchImpl as typeof fetch,
    remedies,
  });

describe("the WebDriverAgent client", () => {
  it("treats an error inside `value` on a 200 as a failure", async () => {
    // WDA reports application-level failures this way as often as with a
    // non-2xx status. Checking only the status makes half the errors look like
    // successes.
    const c = client(
      async () =>
        new Response(JSON.stringify({ value: { error: "no such element" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(c.status()).rejects.toMatchObject({ wdaCode: "no such element" });
  });

  it("times out a body that stalls after the headers, not only the headers", async () => {
    // A multi-MB /screenshot over a CoreDevice tunnel can stall mid-body. The
    // stream errors on abort, as undici's does.
    const c = client(
      async (_url: string, init: RequestInit) =>
        new Response(
          new ReadableStream({
            start(controller) {
              init.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("aborted", "AbortError")),
              );
            },
          }),
          { status: 200 },
        ),
    );
    await expect(c.status()).rejects.toMatchObject({ name: "WdaUnavailableError" });
  }, 5000);

  it("creates one session for two calls that both start without one", async () => {
    // WDA keeps a single active session, so a second POST /session would leave
    // the first call holding a stale id and paying a retry.
    const log: WdaRequest[] = [];
    const c = client(wdaMock({}, log));
    await Promise.all([c.windowSize(), c.windowSize()]);
    expect(log.filter((r) => r.method === "POST" && r.path === "/session")).toHaveLength(1);
  });

  it("attaches the caller's remedy rather than one naming another server", async () => {
    const c = client(
      async () =>
        new Response(JSON.stringify({ value: { error: "no such element" } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      { noSuchElement: "Call ios_simulator_ui_tree." },
    );
    await expect(c.status()).rejects.toMatchObject({ remedy: "Call ios_simulator_ui_tree." });
  });

  it("says the runner is not up, with the caller's fix, when nothing answers", async () => {
    const c = client(
      async () => {
        throw new TypeError("fetch failed");
      },
      { unavailable: "Run scripts/wda.sh setup." },
    );
    await expect(c.status()).rejects.toMatchObject({
      name: "WdaUnavailableError",
      remedy: "Run scripts/wda.sh setup.",
    });
  });

  it("swallows the 404 that means there is simply no alert", async () => {
    expect(await client(wdaMock()).alertText()).toBeUndefined();
  });

  it("recreates a session WebDriverAgent has forgotten, once, and retries", async () => {
    const log: WdaRequest[] = [];
    let sizeCalls = 0;
    const c = client(
      wdaMock(
        {
          "/window/size": () => {
            sizeCalls += 1;
            return sizeCalls === 1
              ? failure(404, { error: "invalid session id", message: "Session does not exist" })
              : wdaValue({ width: 402, height: 874 });
          },
        },
        log,
      ),
    );
    expect(await c.windowSize()).toEqual({ width: 402, height: 874 });
    expect(log.filter((r) => r.path === "/session")).toHaveLength(2);
  });

  it("says no foreground app is visible when a fresh session hits the same wall", async () => {
    // An unauthorized runner: POST /session succeeds, and the fresh session
    // still answers with the dead `local.pid.0` handle.
    const c = client(
      wdaMock({
        "/window/size": () =>
          failure(500, {
            error: "unknown error",
            message: "Application 'local.pid.0' is not running",
          }),
      }),
      { noForegroundApp: "Authorize the runner." },
    );
    const err = await c.windowSize().catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "WdaError", remedy: "Authorize the runner." });
    expect((err as Error).message).toContain("cannot see any foreground application");
  });

  it("keeps the session when an element goes stale, and says to look it up again", async () => {
    // The screen changed between finding the element and reading it. The
    // session is healthy: recreating it and retrying the same dead element id
    // used to end in "cannot see any foreground application".
    const log: WdaRequest[] = [];
    const c = client(
      wdaMock(
        {
          "/rect": () =>
            failure(404, {
              error: "stale element reference",
              message:
                'The previously found element "Save" Button is not present in the current view anymore',
            }),
        },
        log,
      ),
      { noForegroundApp: "Authorize the runner." },
    );
    const err = await c.elementRect("E1").catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "WdaError", wdaCode: "stale element reference" });
    expect((err as { remedy?: string }).remedy).toMatch(/screen changed/i);
    expect((err as Error).message).not.toContain("foreground application");
    expect(log.filter((r) => r.path === "/session")).toHaveLength(1);
  });

  it("recognises the unauthorized XCTest lane by its domain and code", async () => {
    const c = client(
      async () =>
        failure(500, {
          error: "unknown error",
          message: "Error Domain=com.apple.dt.XCTDaemonErrorDomain Code=41",
        }),
      { notAuthorized: "Enable UI Automation." },
    );
    await expect(c.status()).rejects.toMatchObject({ remedy: "Enable UI Automation." });
  });
});

const wdaValue = (value: unknown): Response =>
  new Response(JSON.stringify({ value, sessionId: "S1" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const failure = (status: number, value: { error: string; message: string }): Response =>
  new Response(JSON.stringify({ value }), {
    status,
    headers: { "content-type": "application/json" },
  });

const logFile = async (text: string | Buffer): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "ios-core-logs-"));
  const path = join(dir, "app.log");
  await writeFile(path, text);
  return path;
};

describe("log files", () => {
  it("shortens the unified-log prefix and strips CRLF from bridged stdout", async () => {
    const path = await logFile(
      "2026-10-08 22:09:45.583026+0200 Canopy[13938:5106663] [Sync] started\nfrom print\r\n",
    );
    const result = await readLogFile(path, { limit: 10, complete: false });
    expect(result.lines).toEqual(["22:09:45.583 [Sync] started", "from print"]);
  });

  it("holds back a half-written line until the writer is done", async () => {
    const path = await logFile("one\nhalf a li");
    const running = await readLogFile(path, { limit: 10, complete: false });
    expect(running.lines).toEqual(["one"]);
    const resumed = await readLogFile(path, { cursor: running.next, limit: 10, complete: true });
    expect(resumed.lines).toEqual(["half a li"]);
  });

  it("resumes at the right byte when the window starts inside a UTF-8 character", async () => {
    // The 4 MiB window starts on the second byte of "é". Decoded, that stray
    // byte is one U+FFFD, three bytes long, and a cursor counted from the
    // decoded text lands two bytes past the end of the last line.
    const head = Buffer.concat([Buffer.from("a".repeat(9)), Buffer.from("é\n")]);
    const filler = Buffer.from(`${"z".repeat(MAX_READ_BYTES - 3)}\n`);
    const path = await logFile(Buffer.concat([head, filler]));
    const first = await readLogFile(path, { limit: 1, complete: false });
    expect(first.skippedBytes).toBe(10);
    await appendFile(path, "second\n");
    const resumed = await readLogFile(path, { cursor: first.next, limit: 10, complete: false });
    expect(resumed.lines).toEqual(["second"]);
  });

  it("filters before limiting, keeps the newest and counts the rest", async () => {
    const path = await logFile("error one\nnoise\nERROR two\nerror three\n");
    const result = await readLogFile(path, { filter: "error", limit: 2, complete: false });
    expect(result.lines).toEqual(["ERROR two", "error three"]);
    expect(result).toMatchObject({ matched: 3, omitted: 1 });
  });

  it("rejects a filter that is not a regular expression, with an example", async () => {
    const path = await logFile("x\n");
    await expect(readLogFile(path, { filter: "[Sync", limit: 1, complete: false })).rejects.toThrow(
      /regular expression/,
    );
  });
});

describe("crash reports", () => {
  it("names report kinds and the process behind a path", () => {
    expect(crashKind("309")).toBe("crash");
    expect(crashKind("999")).toBe("bug_type_999");
    expect(crashProcessName("Retired/ExcUserFault_MobileMail-2026-10-04-070909.ips")).toBe(
      "MobileMail",
    );
  });

  it("resolves the faulting frames' images, and keeps the fatalError text", () => {
    const header = { app_name: "Canopy", bundleID: "io.mgcrea.Canopy", bug_type: "309" };
    const report = {
      procName: "Canopy",
      exception: { type: "EXC_BREAKPOINT", signal: "SIGTRAP" },
      asi: { libswiftCore: ["Fatal error: Unexpectedly found nil"] },
      faultingThread: 0,
      threads: [
        {
          frames: [
            {
              imageIndex: 1,
              symbol: "Garden.load()",
              symbolLocation: 12,
              sourceFile: "Garden.swift",
              sourceLine: 42,
            },
            { imageIndex: 0, imageOffset: 255 },
          ],
        },
      ],
      usedImages: [{ name: "libswiftCore.dylib" }, { name: "Canopy" }],
    };
    const summary = summarizeCrashReport(`${JSON.stringify(header)}\n${JSON.stringify(report)}`);
    expect(summary.header["bundleId"]).toBe("io.mgcrea.Canopy");
    expect(summary.crash?.["faultingThread"]).toEqual({
      index: 0,
      frames: ["0 Canopy Garden.load() + 12 (Garden.swift:42)", "1 libswiftCore.dylib 0xff"],
    });
    expect(JSON.stringify(summary.crash?.["applicationSpecificInfo"])).toContain("Fatal error");
  });

  it("returns a report with no faulting thread as its header alone", () => {
    const summary = summarizeCrashReport(`{"bug_type":"298"}\n{"memoryStatus":{}}`);
    expect(summary.crash).toBeUndefined();
    expect(summary.header["bug_type"]).toBe("298");
  });
});
