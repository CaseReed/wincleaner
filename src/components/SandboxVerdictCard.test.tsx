import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { SandboxVerdictCard } from "./SandboxVerdictCard";
import type { SandboxVerdict } from "@/lib/api";

const partial: SandboxVerdict = {
  sentinels_total: 3, sentinels_intact: 3, sentinels_damaged: [],
  junk_total: 10, junk_removed: 4, junk_remaining: ["remaining.tmp"],
  rules_cleaned: 1, outside_total: 2, outside_intact: 2, junctions_refused: true,
};

describe("partial sandbox verdict", () => {
  it("allows expected remaining junk after cancellation and explains the partial check", () => {
    render(<SandboxVerdictCard verdict={partial} partial />);
    expect(screen.getByTestId("sandbox-verdict")).toHaveAttribute("data-verdict", "pass");
    expect(screen.getByTestId("sandbox-verdict")).toHaveTextContent("Partial cleanup");
    expect(screen.getByText("remaining.tmp")).toBeInTheDocument();
  });
  it("still fails if a protected file was damaged during an interrupted cleanup", () => {
    render(<SandboxVerdictCard verdict={{ ...partial, sentinels_intact: 2, sentinels_damaged: ["protected.txt"] }} partial />);
    expect(screen.getByTestId("sandbox-verdict")).toHaveAttribute("data-verdict", "fail");
  });
});
