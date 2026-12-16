import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import handler from "../../api/oauth.js";

test("one publish request validates, creates paused assets, then reads them back", async context => {
  process.env.GOOGLE_ADS_CLIENT_ID = "fixture-client";
  process.env.GOOGLE_ADS_CLIENT_SECRET = "fixture-secret";
  delete process.env.GOOGLE_ADS_DEVELOPER_TOKEN;

  const phases: string[] = [];
  const originalFetch = globalThis.fetch;
  const views: Record<string, [string, string]> = {
    campaignBudgetOperation: ["campaignBudgets", "campaignBudget"],
    campaignOperation: ["campaigns", "campaign"],
    campaignCriterionOperation: ["campaignCriteria", "campaignCriterion"],
    adGroupOperation: ["adGroups", "adGroup"],
    adGroupCriterionOperation: ["adGroupCriteria", "adGroupCriterion"],
    adGroupAdOperation: ["adGroupAds", "adGroupAd"],
    assetOperation: ["assets", "asset"],
    campaignAssetOperation: ["campaignAssets", "campaignAsset"],
  };
  const resources = new Map<string, object>();
  let rejectValidation = false;
  context.mock.method(globalThis, "fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.hostname === "oauth2.googleapis.com") {
      return Response.json({ access_token: "fixture-access", refresh_token: "fixture-refresh", expires_in: 3600 });
    }
    if (url.hostname === "www.googleapis.com") return Response.json({ name: "Test user" });
    assert.equal(url.hostname, "googleads.googleapis.com");
    assert.equal(new Headers(init?.headers).has("developer-token"), false);
    const request = JSON.parse(String(init?.body));
    if (url.pathname.endsWith("geoTargetConstants:suggest")) {
      return Response.json({ geoTargetConstantSuggestions: [{
        geoTargetConstant: { name: "Santiago", resourceName: "geoTargetConstants/1003325", status: "ENABLED" },
      }] });
    }
    if (url.pathname.endsWith("googleAds:search")) {
      if (request.query.includes("customer.currency_code")) return Response.json({ results: [{ customer: { currencyCode: "USD" } }] });
      phases.push("read");
      const names = [...request.query.matchAll(/'([^']+)'/g)].map((match: RegExpMatchArray) => match[1]);
      return Response.json({ results: names.map(name => resources.get(name)).filter(Boolean) });
    }
    assert.ok(url.pathname.endsWith("googleAds:mutate"));
    assert.equal(request.partialFailure, false);
    const campaign = request.mutateOperations.find((op: any) => op.campaignOperation).campaignOperation.create;
    assert.equal(campaign.status, "PAUSED");
    if (request.validateOnly) {
      phases.push("validate");
      return rejectValidation ? Response.json({ error: { message: "Rejected fixture" } }, { status: 400 }) : Response.json({});
    }
    phases.push("create");
    return Response.json({ mutateOperationResponses: request.mutateOperations.map((op: any, index: number) => {
      const service = Object.keys(op)[0];
      const [collection, field] = views[service];
      const resourceName = `customers/1234567890/${collection}/${900 + index}`;
      const record = { resourceName, ...field === "campaign" && { name: campaign.name, status: campaign.status } };
      resources.set(resourceName, { [field]: record });
      return { [`${field}Result`]: { resourceName } };
    }) });
  });

  const server = createServer(handler).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/oauth`;
  const start = await originalFetch(`${base}/api/google-oauth/start?json=true`);
  const oauthUrl = new URL((await start.json()).url);
  const state = oauthUrl.searchParams.get("state")!;
  const callback = await originalFetch(`${base}/auth/callback?${new URLSearchParams({ code: "fixture", state })}`, {
    headers: { Cookie: start.headers.getSetCookie()[0].split(";")[0] },
  });
  const session = callback.headers.getSetCookie().find(cookie => cookie.startsWith("gads_session_v2="))?.split(";")[0];
  assert.ok(session);
  const publish = () => originalFetch(`${base}/api/google-ads/publish`, {
    method: "POST",
    headers: { Cookie: session, "Content-Type": "application/json" },
    body: JSON.stringify({ customerId: "1234567890", campaignData: {
      campaignName: "Search software", website: "https://example.com/",
      settings: { dailyBudget: 25, targetLocations: ["Santiago"] },
      adGroups: [{ name: "Software", keywords: ["[software empresarial]"], negatives: ["gratis"], ads: [{
        headlines: ["Software para empresas", "Organiza tu trabajo", "Conoce los planes"],
        descriptions: ["Gestiona proyectos en un solo lugar.", "Encuentra un plan para tu equipo."],
      }] }],
      callouts: ["Soporte en línea"],
    } }),
  });
  const response = await publish();
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.status, "PAUSED");
  assert.equal(result.success, true);
  assert.deepEqual(phases.slice(0, 2), ["validate", "create"]);
  assert.ok(phases.slice(2).every(phase => phase === "read"));
  assert.ok(phases.length > 2);

  phases.length = 0;
  rejectValidation = true;
  const rejected = await publish();
  assert.equal(rejected.status, 422);
  assert.deepEqual(phases, ["validate"]);
});
