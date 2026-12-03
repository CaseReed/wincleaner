import { screen } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { vi } from "vitest";
import { CONFIRM_ARM_MS } from "@/components/CleanPanel";

/// Confirm ignores a click arriving within `CONFIRM_ARM_MS` of the
/// confirmation appearing: that is the second click of a double-click on
/// Clean. A test clicks it the way a person who read the sentence would, with
/// the clock moved past that delay for the click only.
export async function clickConfirm(user: UserEvent): Promise<void> {
  const button = await screen.findByRole("button", { name: /Confirm cleanup/ });
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_ARM_MS);
  try {
    await user.click(button);
  } finally {
    now.mockRestore();
  }
}
