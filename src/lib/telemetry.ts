/// Anonymous usage statistics: the preference and the install identifier,
/// kept pure so the rules can be tested without rendering anything. What is
/// sent is decided in Rust (`src-tauri/src/telemetry.rs`); this side only
/// decides whether to ask for it.
///
/// On by default, but never before the user has been told: the first launch
/// shows a card and sends nothing unless it is acknowledged; every later
/// launch sends one signal, until the user turns it off.

export const TELEMETRY_KEY = "wincleaner.telemetry";
export const INSTALL_ID_KEY = "wincleaner.installId";

/// `null`: never shown the card (first launch, or storage was cleared).
/// `notified`: shown the card, which went unanswered: on, as announced.
/// `on` / `off`: an explicit answer, on the card or with the Settings switch.
export type TelemetryState = null | "notified" | "on" | "off";

export function readTelemetry(): TelemetryState {
  try {
    const value = localStorage.getItem(TELEMETRY_KEY);
    return value === "notified" || value === "on" || value === "off" ? value : null;
  } catch {
    // Unreadable storage: a card that can never be remembered would come
    // back at every start, and an identifier that cannot be kept would count
    // a new user per launch. Off is the only answer that holds.
    return "off";
  }
}

/// What the Settings switch shows: on unless the user said no.
export function telemetryEnabled(state: TelemetryState): boolean {
  return state !== "off";
}

/// Whether this start may send its signal without asking: only once the
/// card has been shown at least once.
export function mayReportAtStartup(state: TelemetryState): boolean {
  return state === "on" || state === "notified";
}

export function writeTelemetry(state: Exclude<TelemetryState, null>): void {
  try {
    localStorage.setItem(TELEMETRY_KEY, state);
    // Turning it off forgets the identifier: if it is ever turned back on,
    // the copy starts over as a stranger.
    if (state === "off") localStorage.removeItem(INSTALL_ID_KEY);
  } catch {
    // Nothing to do: the choice still holds for this session.
  }
}

/// The identifier this copy sends, hashed, with its signals: random, made on
/// this PC, derived from nothing about it or its user. `isNew` until a
/// signal carrying it has been accepted: an identifier is only kept once the
/// install has been counted, so a first start without a connection counts
/// the install the next time instead of losing it.
export function installId(): { id: string; isNew: boolean } {
  try {
    const stored = localStorage.getItem(INSTALL_ID_KEY);
    if (stored && isInstallId(stored)) return { id: stored, isNew: false };
  } catch {
    // Fall through: a fresh identifier, which will not be kept.
  }
  return { id: crypto.randomUUID(), isNew: true };
}

export function keepInstallId(id: string): void {
  try {
    localStorage.setItem(INSTALL_ID_KEY, id);
  } catch {
    // Nothing to do: the next start counts as new again.
  }
}

/// The shape `report_launch` accepts: a lowercase UUID, which is what
/// `crypto.randomUUID()` returns.
export function isInstallId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}
