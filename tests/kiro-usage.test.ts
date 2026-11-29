import assert from "node:assert/strict";
import test from "node:test";
import { CACHE_MS, UsageClient, kiroUsageProvider, parseKiroUsage } from "../usage.ts";

const raw = { nextDateReset: 2_000_000_000, usageBreakdownList: [{ resourceType: "CREDIT", currentUsage: 20, usageLimit: 100,
  freeTrialInfo: { freeTrialStatus: "ACTIVE", currentUsage: 5, usageLimit: 50 } }] };

test("Kiro credit allowance includes active trial and rejects invalid responses", () => {
  const snapshot = parseKiroUsage(raw, 100);
  assert.equal(snapshot.windows[0].used, 25 / 150 * 100);
  assert.equal(snapshot.windows[0].resetAt, 2_000_000_000_000);
  assert.throws(() => parseKiroUsage({}, 0));
});

test("Kiro ignores out-of-range reset dates and always schedules a future display change", () => {
  const now = 1_800_000_000_000;
  const client = new UsageClient({ now: () => now, fetch });
  for (const nextDateReset of [1e30, 8.64e12 + 1, -1, "invalid"]) {
    client.snapshot = parseKiroUsage({ ...raw, nextDateReset }, now);
    assert.equal(client.snapshot.windows[0].resetAt, undefined);
    assert.equal(client.nextDisplayChangeAt(now), now + CACHE_MS);
  }
  client.snapshot = parseKiroUsage({ ...raw, nextDateReset: (now + 61_000) / 1000 }, now);
  assert.equal(client.nextDisplayChangeAt(now), now + 1_000);
});

test("Kiro rejects overflowing credit totals", () => {
  const huge = { currentUsage: 1e308, usageLimit: 1e308 };
  assert.throws(() => parseKiroUsage({ usageBreakdown: { resourceType: "CREDIT", ...huge,
    freeTrialInfo: { freeTrialStatus: "ACTIVE", ...huge } } }, 0), /unsupported response/);
});

test("Kiro uses its regional API and resolved provider token, never ChatGPT", async () => {
  const urls: string[] = [];
  const client = new UsageClient({ now: () => 100, fetch: (async (url, init) => {
    urls.push(String(url));
    assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer kiro-token");
    return Response.json(urls.length === 1 ? { profiles: [{ arn: "test-profile" }] } : raw);
  }) as typeof fetch }, { provider: "kiro", region: "eu-central-1" });
  await client.refresh(async () => ({ auth: { apiKey: "kiro-token" } }));
  assert.equal(client.failure, undefined);
  assert.equal(client.label, "Kiro");
  assert.equal(urls[0], "https://management.eu-central-1.kiro.dev/List-Available-Profiles");
  assert.match(urls[1], /Get-Usage-Limits\?profileArn=test-profile/);
  assert.ok(client.snapshot);
  client.dispose();
});

test("Kiro rejects proxy overrides before sending credentials", async () => {
  let calls = 0;
  const client = new UsageClient({ now: () => 0, fetch: (async () => { calls++; return Response.json(raw); }) as typeof fetch }, { provider: "kiro" });
  await client.refresh(async () => ({ auth: { apiKey: "kiro-token", baseUrl: "https://example.invalid" } }));
  assert.equal(calls, 0);
  assert.equal(client.failure, "unsupported auth");
  client.dispose();
});

test("Kiro uses the configured profile before discovery, but preserves explicit model metadata", async () => {
  const model = { baseUrl: "https://runtime.eu-central-1.kiro.dev/" };
  assert.equal(kiroUsageProvider({ ...model, kiroProfileArn: "model-profile" }, "configured-profile")?.profileArn, "model-profile");
  assert.equal(kiroUsageProvider(model, "   ")?.profileArn, undefined);
  const provider = kiroUsageProvider(model, " configured-profile ");
  assert.ok(provider);
  const requests: URL[] = [];
  const client = new UsageClient({ now: () => 100, fetch: async url => {
    requests.push(new URL(String(url)));
    return Response.json(raw);
  } }, provider);
  await client.refresh(async () => ({ auth: { apiKey: "kiro-token" } }));
  assert.ok(client.snapshot);
  assert.deepEqual(requests.map(url => [url.pathname, url.searchParams.get("profileArn")]),
    [["/Get-Usage-Limits", "configured-profile"]]);
  client.dispose();
});

test("Kiro validates the HTTPS runtime origin and derives its region", () => {
  assert.deepEqual(kiroUsageProvider({ baseUrl: "https://runtime.eu-central-1.kiro.dev/path", kiroProfileArn: "profile" }),
    { provider: "kiro", region: "eu-central-1", profileArn: "profile" });
  for (const baseUrl of [undefined, "/", "http://runtime.us-east-1.kiro.dev", "https://runtime.us-east-1.kiro.dev:444",
    "https://user:password@runtime.us-east-1.kiro.dev", "https://runtime.us-east-1.kiro.dev.example.invalid"])
    assert.equal(kiroUsageProvider({ baseUrl, kiroRegion: "us-east-1" }), undefined, baseUrl);
  assert.equal(kiroUsageProvider({ baseUrl: "https://runtime.eu-central-1.kiro.dev", kiroRegion: "us-east-1" }), undefined);
});
