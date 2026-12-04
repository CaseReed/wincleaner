import { describe, it, expect, beforeEach } from "vitest";
import {
  AUTO_CHECK_KEY,
  LAST_NOTIFIED_KEY,
  PENDING_UPDATE_KEY,
  autoCheckAnswered,
  installErrorKey,
  markPendingUpdate,
  progressPercent,
  takeFailedUpdate,
  markNotified,
  readAutoCheck,
  readLastNotified,
  shouldNotify,
  toPlainText,
  updateErrorKey,
  writeAutoCheck,
} from "./updates";

describe("toPlainText", () => {
  it("leaves ordinary prose and bullets untouched", () => {
    expect(toPlainText("- One thing\n- Another thing")).toBe("- One thing\n- Another thing");
  });

  it("drops the hashes of a markdown heading", () => {
    expect(toPlainText("### Added\n- A thing")).toBe("Added\n- A thing");
    expect(toPlainText("# 0.3.0")).toBe("0.3.0");
  });

  it("keeps the label of a link and drops its target", () => {
    expect(toPlainText("See [the docs](https://example.com/x) for more")).toBe(
      "See the docs for more",
    );
  });

  /// The reason notes are never rendered as markdown: a spoofed release body
  /// must not be able to smuggle a clickable target past the reader. The
  /// nested parenthesis leaves a stray ")" behind — deliberately not worth a
  /// markdown parser, since what matters is that the target is gone and that
  /// the result is text either way.
  it("neutralises a javascript: link into its label", () => {
    const flattened = toPlainText("[Click me](javascript:alert(1))");
    expect(flattened).toBe("Click me)");
    expect(flattened).not.toContain("javascript:");
  });

  it("removes backticks around inline code", () => {
    expect(toPlainText("Run `npm test` first")).toBe("Run npm test first");
    expect(toPlainText("```\ncode\n```")).toBe("\ncode\n");
  });

  it("leaves markup characters as literal text, never as HTML", () => {
    // Nothing here is parsed: the string comes out as text, and the component
    // renders it as text.
    expect(toPlainText("<script>alert(1)</script>")).toBe("<script>alert(1)</script>");
  });

  it("handles an empty body", () => {
    expect(toPlainText("")).toBe("");
  });
});

describe("shouldNotify", () => {
  it("announces a version never announced before", () => {
    expect(shouldNotify(null, "0.3.0")).toBe(true);
  });

  it("stays quiet for a version already announced", () => {
    expect(shouldNotify("0.3.0", "0.3.0")).toBe(false);
  });

  it("announces again when a newer version appears", () => {
    expect(shouldNotify("0.3.0", "0.4.0")).toBe(true);
  });

  it("has nothing to announce without a version", () => {
    expect(shouldNotify(null, null)).toBe(false);
    expect(shouldNotify("0.3.0", null)).toBe(false);
  });
});

describe("updateErrorKey", () => {
  it("gives each backend code its own key", () => {
    expect(updateErrorKey("offline")).toBe("updates.error.offline");
    expect(updateErrorKey("not-available")).toBe("updates.error.not-available");
    expect(updateErrorKey("rate-limited")).toBe("updates.error.rate-limited");
    expect(updateErrorKey("malformed")).toBe("updates.error.malformed");
  });

  it("falls back to the offline key for an unknown code", () => {
    expect(updateErrorKey("something else")).toBe("updates.error.offline");
  });
});

describe("localStorage accessors", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("defaults automatic checking to off", () => {
    expect(readAutoCheck()).toBe(false);
  });

  it("round-trips the automatic-check choice", () => {
    writeAutoCheck(true);
    expect(localStorage.getItem(AUTO_CHECK_KEY)).toBe("true");
    expect(readAutoCheck()).toBe(true);
    writeAutoCheck(false);
    expect(readAutoCheck()).toBe(false);
  });

  it("reads anything but \"true\" as off", () => {
    localStorage.setItem(AUTO_CHECK_KEY, "yes");
    expect(readAutoCheck()).toBe(false);
  });

  it("round-trips the last announced version", () => {
    expect(readLastNotified()).toBeNull();
    markNotified("0.3.0");
    expect(localStorage.getItem(LAST_NOTIFIED_KEY)).toBe("0.3.0");
    expect(readLastNotified()).toBe("0.3.0");
  });
});

describe("installErrorKey", () => {
  it("gives each install failure its own sentence", () => {
    expect(installErrorKey("operation-in-progress")).toBe("updates.install.error.busy");
    for (const code of ["not-installable", "no-package", "changed", "offline", "signature"]) {
      expect(installErrorKey(code)).toBe(`updates.install.error.${code}`);
    }
  });

  it("reads an unknown code as a plain failure", () => {
    expect(installErrorKey("invalid-version")).toBe("updates.install.error.failed");
    expect(installErrorKey("")).toBe("updates.install.error.failed");
  });
});

describe("progressPercent", () => {
  it("is a whole percentage, capped at 100", () => {
    expect(progressPercent(0, 200)).toBe(0);
    expect(progressPercent(99, 200)).toBe(49);
    expect(progressPercent(200, 200)).toBe(100);
    expect(progressPercent(300, 200)).toBe(100);
  });

  it("is unknown without a size", () => {
    expect(progressPercent(100, null)).toBeNull();
    expect(progressPercent(100, 0)).toBeNull();
  });
});

describe("first-launch consent and install marker", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("asks until the user answers either way", () => {
    expect(autoCheckAnswered()).toBe(false);
    writeAutoCheck(false);
    expect(autoCheckAnswered()).toBe(true);
    writeAutoCheck(true);
    expect(autoCheckAnswered()).toBe(true);
  });

  it("reports an install that left the old version in place, once", () => {
    markPendingUpdate("0.3.0");
    expect(takeFailedUpdate("0.2.0")).toBe("0.3.0");
    expect(localStorage.getItem(PENDING_UPDATE_KEY)).toBeNull();
    expect(takeFailedUpdate("0.2.0")).toBeNull();
  });

  it("stays quiet after an install that worked, or when none was attempted", () => {
    expect(takeFailedUpdate("0.3.0")).toBeNull();
    markPendingUpdate("0.3.0");
    expect(takeFailedUpdate("0.3.0")).toBeNull();
    expect(localStorage.getItem(PENDING_UPDATE_KEY)).toBeNull();
  });
});
