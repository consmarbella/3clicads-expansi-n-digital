import { test } from "node:test";
import assert from "node:assert/strict";
import { toGenerationSpec } from "../src/utils/generationSpecBridge.js";
import { exportToGoogleAdsEditorCSV } from "../src/utils/googleAdsUtils.js";
import type { CampaignStrategy } from "../src/types.js";
import { runPreflight, runSpecTests, toBulkMutateRequest } from "../src/utils/google-ads-search-manual-cpc-spec-v3.js";

test("existing specification regression suite", () => {
  const failures = runSpecTests().filter(t => !t.pass);
  assert.deepEqual(failures, []);
});

test("complete campaign: budget, targeting, two groups, keywords, RSA and assets", () => {
  const ad = { headlines: Array.from({ length: 15 }, (_, index) => `Software empresarial ${index + 1}`), descriptions: ["Descubre las funciones de nuestra plataforma.", "Consulta los planes y las características.", "Organiza tus proyectos en un solo lugar.", "Programa una demostración para tu equipo."], path1: "software", path2: "equipos", finalUrl: "https://example.com/producto" };
  const cd = {
    campaignName: "Search integration test", website: "https://example.com/",
    settings: { dailyBudget: 25, resolvedLocations: [{ geoTargetConstantResourceName: "geoTargetConstants/2840", negative: false }] },
    campaignNegativeKeywords: ["[gratis]"],
    sitelinks: [{ text: "Planes", finalUrl: "https://example.com/planes", description1: "Compara los planes", description2: "Consulta las funciones" }],
    callouts: ["Soporte en línea"],
    structuredSnippets: [{ header: "Servicios", values: ["Implementación", "Capacitación", "Asistencia"] }],
    adGroups: [
      { name: "Software", keywords: ["[software empresarial]", {text:"software de gestión",matchType:"PHRASE"}], negatives: ["gratis"], ads: [ad] },
      { name: "Proyectos", keywords: ["[gestión de proyectos]"], negatives: [], ads: [ad] },
    ],
  };
  const spec = toGenerationSpec(cd, { customerId: "1234567890", currencyCode: "USD" });
  const pre = runPreflight(spec);
  assert.equal(pre.publishable, true, JSON.stringify(pre.blockingIssues));
  assert.equal(pre.omittedItems.length, 0, JSON.stringify(pre.omittedItems));
  const bulk = toBulkMutateRequest(pre.plan!);
  const ops = bulk.mutateOperations as any[];
  const creates = (field: string) => ops.filter(op => op[field]).map(op => op[field].create);
  assert.equal(bulk.partialFailure, false);
  assert.equal(creates("campaignBudgetOperation").length, 1);
  const campaign = creates("campaignOperation")[0];
  assert.equal(campaign.status, "PAUSED");
  assert.equal(campaign.campaignBudget, creates("campaignBudgetOperation")[0].resourceName);
  assert.equal(creates("campaignCriterionOperation").length, 2);
  assert.equal(creates("adGroupOperation").length, 2);
  assert.equal(creates("adGroupCriterionOperation").length, 4);
  assert.equal(creates("adGroupAdOperation").length, 2);
  assert.equal(creates("assetOperation").length, 3);
  assert.equal(creates("campaignAssetOperation").length, 3);
  assert.deepEqual(creates("assetOperation")[2].structuredSnippetAsset, cd.structuredSnippets[0]);
  assert.equal(creates("assetOperation")[0].finalUrls[0], "https://example.com/planes");
  assert.equal(creates("adGroupAdOperation")[0].ad.finalUrls[0], ad.finalUrl);
  assert.deepEqual(creates("adGroupAdOperation")[0].ad.responsiveSearchAd.headlines.map((item: { text: string }) => item.text), ad.headlines);
  assert.equal(creates("adGroupAdOperation")[0].ad.responsiveSearchAd.descriptions.length, 4);
  const ids = ops.flatMap(op => Object.values(op).map((v: any) => v.create?.resourceName).filter(Boolean));
  assert.equal(new Set(ids.map(v => String(v).split("/").pop())).size, ids.length);
  assert.equal(ops.length, 18);
});

test("Editor CSV keeps ad fields and negative match types in distinct columns", () => {
  const csv = exportToGoogleAdsEditorCSV({
    campaignName: 'Demostración "local"', website: "https://example.com/",
    settings: { dailyBudget: 25, targetLocations: ["Santiago"] }, sitelinks: [], callouts: [],
    adGroups: [{ name: "Equipos", keywords: ["[software equipos]"], negatives: ['-"trabajo gratis"'], ads: [{
      finalUrl: "https://example.com/equipos", headlines: ["Software para equipos"], descriptions: ["Explora los planes"], path1: "equipos", path2: "planes",
    }] }],
  } as CampaignStrategy);
  assert.match(csv.split("\r\n")[0], /Keyword,Criterion Type,.*Headline 1,Headline 2,.*Description 4,Final URL,Path 1,Path 2/);
  assert.match(csv, /"Search","Paused","25","Manual CPC"/);
  assert.match(csv, /"trabajo gratis","Negative phrase"/);
  assert.match(csv, /"https:\/\/example\.com\/equipos","equipos","planes"/);
  assert.match(csv, /"Demostración ""local"""/);
});

test("negative-only group cannot publish", () => {
  const spec = toGenerationSpec({
    campaignName:"Invalid group", website:"https://example.com/", settings:{dailyBudget:25},
    adGroups:[{name:"Group", keywords:[], negatives:["gratis"], ads:[{headlines:["Uno","Dos","Tres"],descriptions:["Primera descripción","Segunda descripción"]}]}]
  }, {customerId:"1234567890",currencyCode:"USD"});
  assert.equal(runPreflight(spec).publishable, false);
});
