import { afterEach, describe, expect, it, vi } from "vitest";
import { fromAddress, sendEmail } from "../src/lib/email";

const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
  vi.unstubAllGlobals();
});

describe("EMAIL_FROM normalisation", () => {
  it.each([
    ["streekmart.com", "StreekMart <noreply@streekmart.com>"],
    ["hello@streekmart.com", "StreekMart <hello@streekmart.com>"],
    ['"StreekMart <hello@streekmart.com>"', "StreekMart <hello@streekmart.com>"],
    ["  hello@streekmart.com \n", "StreekMart <hello@streekmart.com>"],
  ])("%s", (raw, want) => {
    process.env.EMAIL_FROM = raw;
    expect(fromAddress()).toBe(want);
  });
});

describe("sendEmail via the Resend HTTP API", () => {
  it("sends a cleaned key and returns the id", async () => {
    process.env.RESEND_API_KEY = '  "re_abcdef1234567890"  ';
    process.env.EMAIL_FROM = "hello@streekmart.com";
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "em_1" }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const r = await sendEmail({ to: "a@b.com", subject: "s", html: "<p>x</p>" });
    expect(r).toEqual({ ok: true, id: "em_1" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.headers.Authorization).toBe("Bearer re_abcdef1234567890");
    expect(JSON.parse(init.body).from).toBe("StreekMart <hello@streekmart.com>");
  });
  it("returns Resend's own message and a code on rejection", async () => {
    process.env.RESEND_API_KEY = "re_abcdef1234567890";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ name: "validation_error", message: "The streekmart.com domain is not verified." }), { status: 403 })));
    const r = await sendEmail({ to: "a@b.com", subject: "s", html: "x" });
    expect(r.ok).toBe(false);
    expect(r.code).toBe("FROM_NOT_VERIFIED");
    expect(r.error).toContain("not verified");
  });
});
