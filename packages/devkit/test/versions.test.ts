import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PROTOCOL_VERSION } from "@faultline/protocol";
import { SIM_VERSION } from "@faultline/sim";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeSource } from "../src/strip.ts";
import { checkVersions, isSimSource, isWireSource, packageVersions, readSimVersion } from "../src/versions.ts";
import { ROOT } from "./helpers.ts";

describe("normalizeSource", () => {
  it("ignores comments and formatting but not code or strings", () => {
    const a = "const x = 1; // one\n/* block */ export function f(a, b) { return a+b; }";
    const b = "const x=1;\nexport function f(a,b){\n  // doc\n  return a + b;\n}";
    expect(normalizeSource(a)).toBe(normalizeSource(b));
    expect(normalizeSource("const x = 1;")).not.toBe(normalizeSource("const x = 2;"));
    expect(normalizeSource('const s = "a // b";')).not.toBe(normalizeSource('const s = "a";'));
    expect(normalizeSource("a + +b")).not.toBe(normalizeSource("a ++b"));
  });
});

describe("file classification", () => {
  it("sim sources: sim + fixed code, not the worker host / snapshot / tests / content data", () => {
    expect(isSimSource("packages/sim/src/sim.ts")).toBe(true);
    expect(isSimSource("packages/fixed/src/lut.generated.ts")).toBe(true);
    expect(isSimSource("packages/sim/src/worker.ts")).toBe(false);
    expect(isSimSource("packages/sim/src/snapshot.ts")).toBe(false);
    expect(isSimSource("packages/sim/src/loopback.ts")).toBe(false);
    expect(isSimSource("packages/sim/test/sim.test.ts")).toBe(false);
    expect(isSimSource("packages/content/src/units.ts")).toBe(false);
  });

  it("wire sources: protocol codec + Go mirror, not tests/version file", () => {
    expect(isWireSource("packages/protocol/src/commands.ts")).toBe(true);
    expect(isWireSource("server/internal/protocol/codec.go")).toBe(true);
    expect(isWireSource("packages/protocol/src/control.ts")).toBe(true);
    expect(isWireSource("server/internal/protocol/codec_test.go")).toBe(false);
    expect(isWireSource("server/internal/protocol/replay.go")).toBe(false);
    expect(isWireSource("packages/protocol/src/version.ts")).toBe(false);
  });

  it("reads versions and package list", () => {
    expect(readSimVersion("export const SIM_VERSION = 42;")).toBe(42);
    expect(packageVersions(ROOT).some((p) => p.name === "@faultline/sim")).toBe(true);
  });
});

describe("fl versions check (temp git repo)", () => {
  let dir = "";
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });
  const sh = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  function repo(baseSim: number, baseProto = PROTOCOL_VERSION) {
    dir = mkdtempSync(join(tmpdir(), "fl-test-git-"));
    sh("init", "-q");
    sh("config", "user.email", "t@example.com");
    sh("config", "user.name", "t");
    write("packages/sim/src/constants.ts", `export const SIM_VERSION = ${baseSim};\n`);
    write("packages/sim/src/sim.ts", "export const A = 1;\n");
    write("packages/protocol/src/version.ts", `export const PROTOCOL_VERSION = ${baseProto};\n`);
    write("packages/protocol/src/commands.ts", "export const K = 1;\n");
    sh("add", ".");
    sh("commit", "-qm", "base");
    // Working tree: constants reflect the *running* versions (imported by the checker).
    write("packages/sim/src/constants.ts", `export const SIM_VERSION = ${SIM_VERSION};\n`);
    write("packages/protocol/src/version.ts", `export const PROTOCOL_VERSION = ${PROTOCOL_VERSION};\n`);
  }
  const verdict = (lines: { check: string; verdict: string }[], check: string) =>
    lines.find((l) => l.check === check)?.verdict;

  it("fails when sim code changes without a SIM_VERSION bump", async () => {
    repo(SIM_VERSION);
    write("packages/sim/src/sim.ts", "export const A = 2;\n");
    expect(verdict(await checkVersions({ root: dir, base: "HEAD" }), "SIM_VERSION")).toBe("FAIL");
  });

  it("passes for comment-only sim edits", async () => {
    repo(SIM_VERSION);
    write("packages/sim/src/sim.ts", "// explain\nexport const A = 1;\n");
    expect(verdict(await checkVersions({ root: dir, base: "HEAD" }), "SIM_VERSION")).toBe("PASS");
  });

  it("passes when SIM_VERSION was bumped", async () => {
    repo(SIM_VERSION - 1);
    write("packages/sim/src/sim.ts", "export const A = 2;\n");
    const lines = await checkVersions({ root: dir, base: "HEAD" });
    expect(verdict(lines, "SIM_VERSION")).toBe("PASS");
  });

  it("fails when wire code changes without a PROTOCOL_VERSION bump", async () => {
    repo(SIM_VERSION);
    write("packages/protocol/src/commands.ts", "export const K = 2;\n");
    expect(verdict(await checkVersions({ root: dir, base: "HEAD" }), "PROTOCOL_VERSION")).toBe("FAIL");
  });

  describe("a Go codec change declared to leave the wire unchanged (ADR-0013 §2)", () => {
    const GO = "server/internal/protocol/protocol.go";
    const go = (body: string) => `package protocol\n\nconst ProtocolVersion = ${PROTOCOL_VERSION}\n\n${body}\n`;
    const DECLARED = "fix: guard an allocation\n\nWire-Format: unchanged";
    const commit = (message: string) => {
      sh("add", ".");
      sh("commit", "-qm", message);
    };
    const protocol = async () => verdict(await checkVersions({ root: dir, base: "base-ref" }), "PROTOCOL_VERSION");
    const start = () => {
      repo(SIM_VERSION);
      write(GO, go("var a = 1"));
      write("server/internal/protocol/testdata/golden.json", "[]\n");
      commit("go mirror");
      sh("tag", "base-ref");
      write(GO, go("var a = 2"));
    };

    it("passes when the commit carries the trailer", async () => {
      start();
      commit(DECLARED);
      expect(await protocol()).toBe("PASS");
    });

    it("fails without the trailer, or when only the prose mentions it", async () => {
      start();
      commit("fix: x\n\nWire-Format: unchanged is what I would write.\n\nMore text.");
      expect(await protocol()).toBe("FAIL");
    });

    it("fails when a later commit to the file does not declare it", async () => {
      start();
      commit(DECLARED);
      write(GO, go("var a = 3"));
      commit("fix: something else");
      expect(await protocol()).toBe("FAIL");
    });

    it("fails for an uncommitted edit on top of a declared one", async () => {
      start();
      commit(DECLARED);
      write(GO, go("var a = 3"));
      expect(await protocol()).toBe("FAIL");
    });

    it.each([
      ["another Go codec file", "server/internal/protocol/body.go", "package protocol\n"],
      ["the TypeScript codec", "packages/protocol/src/commands.ts", "export const K = 2;\n"],
      ["the golden vectors", "server/internal/protocol/testdata/golden.json", "[1]\n"],
      ["the vector test", "server/internal/protocol/golden_test.go", "package protocol\n"],
    ])("fails when %s changes too", async (_name, file, text) => {
      start();
      write(file, text);
      commit(DECLARED);
      expect(await protocol()).toBe("FAIL");
    });
  });

  describe("control messages (ADR-0038 §4)", () => {
    const GO = "server/internal/protocol/control.go";
    const TS = "packages/protocol/src/control.ts";
    const VECTORS = "server/internal/protocol/testdata/control.json";
    const GO_TEST = "server/internal/protocol/contract_test.go";
    const IGNORABLE = "feat: a new message\n\nWire-Format: ignorable-message";
    const UNCHANGED = "refactor: rename\n\nWire-Format: unchanged";

    const vector = (name: string, message: object) => ({ name, json: JSON.stringify(message) });
    const oldValid = vector("caught_up", { type: "caughtUp", tick: 1 });
    const oldInvalid = vector("negative_tick", { type: "caughtUp", tick: -1 });
    const added = vector("player_quiet", { type: "playerQuiet", slot: 1 });
    const addedBad = vector("player_quiet_bad_slot", { type: "playerQuiet", slot: 8 });
    const vectors = (valid: object[], invalid: object[] = [oldInvalid]) =>
      `${JSON.stringify({ protocolVersion: PROTOCOL_VERSION, valid, invalid }, null, 2)}\n`;

    const commit = (message: string) => {
      sh("add", ".");
      sh("commit", "-qm", message);
    };
    const protocol = async () => verdict(await checkVersions({ root: dir, base: "base-ref" }), "PROTOCOL_VERSION");
    const start = () => {
      repo(SIM_VERSION);
      write(GO, "package protocol\n\nvar a = 1\n");
      write(TS, "export const a = 1;\n");
      write(VECTORS, vectors([oldValid]));
      write(GO_TEST, "package protocol\n");
      commit("control messages");
      sh("tag", "base-ref");
    };
    const addMessage = (valid: object[] = [oldValid, added]) => {
      write(GO, "package protocol\n\nvar a = 2\n");
      write(TS, "export const a = 2;\n");
      write(VECTORS, vectors(valid, [oldInvalid, addedBad]));
      write(GO_TEST, "package protocol\n\nvar t = 1\n");
    };

    it("passes a new type with its trailer", async () => {
      start();
      addMessage();
      commit(IGNORABLE);
      expect(await protocol()).toBe("PASS");
    });

    it.each([GO, TS])("passes a refactoring of %s declared unchanged", async (file) => {
      start();
      write(file, file === GO ? "package protocol\n\nvar b = 1\n" : "export const b = 1;\n");
      commit(UNCHANGED);
      expect(await protocol()).toBe("PASS");
    });

    it("passes a refactoring declared unchanged next to a new type", async () => {
      start();
      write(TS, "export const b = 1;\n");
      commit(UNCHANGED);
      addMessage();
      commit(IGNORABLE);
      expect(await protocol()).toBe("PASS");
    });

    it("passes a comment in control.ts without a trailer", async () => {
      start();
      write(TS, "// explain\nexport const a = 1;\n");
      commit("docs: explain");
      expect(await protocol()).toBe("PASS");
    });

    it.each([
      ["a new field changes a vector", [vector("caught_up", { type: "caughtUp", tick: 1, extra: 0 }), added]],
      ["a new field comes in an added vector of an old type", [oldValid, vector("more", { type: "caughtUp" }), added]],
      ["a vector is removed", [added]],
      ["an added vector has no type", [oldValid, vector("untyped", {})]],
    ])("fails when %s", async (_name, valid) => {
      start();
      addMessage(valid);
      commit(IGNORABLE);
      expect(await protocol()).toBe("FAIL");
    });

    it.each([
      ["another wire file", "server/internal/protocol/protocol.go", `const ProtocolVersion = ${PROTOCOL_VERSION}\n`],
      ["the TypeScript command codec", "packages/protocol/src/commands.ts", "export const K = 2;\n"],
      ["another vector file", "server/internal/protocol/testdata/golden.json", "[1]\n"],
      ["the Go golden test", "server/internal/protocol/golden_test.go", "package protocol\n"],
      ["the TypeScript contract test", "packages/protocol/test/contract.test.ts", "export {};\n"],
    ])("fails when %s changes too", async (_name, file, text) => {
      start();
      addMessage();
      write(file, text);
      commit(IGNORABLE);
      expect(await protocol()).toBe("FAIL");
    });

    it("fails when vectors change under the unchanged trailer", async () => {
      start();
      addMessage();
      commit(UNCHANGED);
      expect(await protocol()).toBe("FAIL");
    });

    it("fails without a trailer", async () => {
      start();
      addMessage();
      commit("feat: a new message");
      expect(await protocol()).toBe("FAIL");
    });

    it("fails for a control.ts edit alone without a trailer", async () => {
      start();
      write(TS, "export const a = 2;\n");
      commit("feat: x");
      expect(await protocol()).toBe("FAIL");
    });

    it("fails for an uncommitted edit", async () => {
      start();
      addMessage();
      commit(IGNORABLE);
      write(TS, "export const a = 3;\n");
      expect(await protocol()).toBe("FAIL");
    });
  });

  it("fails when golden hashes are rebaselined without a bump", async () => {
    repo(SIM_VERSION);
    const g = (hash: number) =>
      JSON.stringify({
        seed: 1,
        ticks: 10,
        versions: { sim: SIM_VERSION, protocol: 1, content: 5 },
        commands: [],
        checkpoints: [{ tick: 0, hash }],
      });
    write("packages/devkit/golden/a.json", g(1));
    sh("add", ".");
    sh("commit", "-qm", "golden");
    write("packages/devkit/golden/a.json", g(2));
    expect(verdict(await checkVersions({ root: dir, base: "HEAD" }), "golden replays")).toBe("FAIL");
  });
});
