import { beforeEach, describe, expect, it, vi } from "vitest";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
import { spaceExplore, spaceReveal, spaceScan } from "./space-api";

describe("Space IPC handles", () => {
  beforeEach(() => invoke.mockReset().mockResolvedValue(undefined));
  it("sends generation and indexed folder without any path", async () => {
    await spaceExplore(42, "folder", 7, "op-1");
    expect(invoke).toHaveBeenCalledWith("space_explore", { scanId: 42, kind: "folder", index: 7, operationId: "op-1" });
  });
  it("registers a measurement under its operation id so Cancel reaches it", async () => {
    await spaceScan("op-2");
    expect(invoke).toHaveBeenCalledWith("space_scan", { operationId: "op-2" });
  });
  it("binds the reveal index to the result which displayed it", async () => {
    await spaceReveal("file", 3, 43);
    expect(invoke).toHaveBeenCalledWith("space_reveal", { scanId: 43, kind: "file", index: 3 });
  });
});
