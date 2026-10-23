import { describe, expect, it } from "vitest";
import { trustedTeamsServiceUrl } from "./chat-sdk-runtime.js";

const tenant = "ca3836ee-726f-4ba0-a4db-42ff8e6efee4";

describe("trustedTeamsServiceUrl", () => {
  it.each([
    "https://smba.trafficmanager.net/amer/",
    "https://smba.trafficmanager.net/teams",
    `https://smba.trafficmanager.net/au/${tenant}`,
    `https://smba.trafficmanager.net/au/${tenant}/`,
  ])("accepts Microsoft connector URL %s", (value) => {
    expect(() => trustedTeamsServiceUrl(value, null)).not.toThrow();
  });

  it.each([
    "https://evil.example.com/au/" + tenant,
    "https://smba.trafficmanager.net/au/not-a-tenant-id",
    `https://smba.trafficmanager.net/au/${tenant}/extra`,
    `https://smba.trafficmanager.net/au/${tenant}?x=1`,
    "http://smba.trafficmanager.net/au/" + tenant,
  ])("refuses %s", (value) => {
    expect(() => trustedTeamsServiceUrl(value, null)).toThrow(/service URL/);
  });
});
