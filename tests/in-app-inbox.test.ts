import { describe, it, expect, vi, afterEach } from "vitest";
import { withInbox } from "@/transport/in-app.js";
import { transportRegistry, type Transport } from "@/transport/index.js";

const inbox = { id: "in-app:u1", channel: "in-app", target: "u1", active: true };

describe("withInbox", () => {
  afterEach(() => vi.restoreAllMocks());

  it("reaches the user's one inbox whatever in-app contacts they have", () => {
    const email = { id: "e", channel: "email", target: "u1@x.com", active: true };
    const stored = [
      email,
      { id: "d1", channel: "in-app", target: "device-1", active: true },
      { id: "d2", channel: "in-app", target: "device-2", active: false },
    ];
    expect(withInbox(stored, "u1")).toEqual([email, inbox]);
    expect(withInbox([], "u1")).toEqual([inbox]);
  });

  it("leaves contacts alone when the app registers its own in-app transport", () => {
    vi.spyOn(transportRegistry, "get").mockReturnValue({ channel: "in-app" } as Transport);
    const stored = [{ id: "d1", channel: "in-app", target: "device-1", active: false }];
    expect(withInbox(stored, "u1")).toBe(stored);
  });
});
