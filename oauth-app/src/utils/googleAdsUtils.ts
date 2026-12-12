import type { CampaignStrategy, Sitelink } from "../types.js";
import { parseCriterion } from "./googleAdsCompat.js";
import { charLen } from "./google-ads-search-manual-cpc-spec-v3.js";

export interface ValidationItem {
  text: string;
  charCount: number;
  maxAllowed: number;
  isValid: boolean;
  hasDKI: boolean;
}

export function validateHeadline(text: string): ValidationItem {
  const maxAllowed = 30;
  const charCount = charLen(text);
  const hasDKI = /{KeyWord:?/i.test(text);
  return {
    text,
    charCount,
    maxAllowed,
    isValid: charCount <= maxAllowed && !hasDKI,
    hasDKI,
  };
}

export function validateDescription(text: string): ValidationItem {
  const maxAllowed = 90;
  const charCount = charLen(text);
  const hasDKI = /{KeyWord:?/i.test(text);
  return {
    text,
    charCount,
    maxAllowed,
    isValid: charCount <= maxAllowed && !hasDKI,
    hasDKI,
  };
}

/**
 * Corta de forma estricta al límite exacto de Google Ads para evitar errores de la API.
 * Equivalente TypeScript de sanitize_google_ads_payload(headlines, descriptions)
 */
export function sanitizeGoogleAdsPayload(
  headlines: string[],
  descriptions: string[]
): { cleanHeadlines: string[]; cleanDescriptions: string[] } {
  // Corta de forma estricta al límite exacto de Google Ads para evitar errores de la API
  const cleanHeadlines = headlines
    .map((h) => (typeof h === "string" ? h.slice(0, 30).trim() : ""))
    .filter((h) => h.length > 0);

  const cleanDescriptions = descriptions
    .map((d) => (typeof d === "string" ? d.slice(0, 90).trim() : ""))
    .filter((d) => d.length > 0);

  // Asegurar mínimos obligatorios si faltan
  if (cleanHeadlines.length < 3) {
    throw new Error("Se requieren al menos 3 titulares válidos.");
  }
  if (cleanDescriptions.length < 2) {
    throw new Error("Se requieren al menos 2 descripciones válidas.");
  }

  return { cleanHeadlines, cleanDescriptions };
}

export function validateSitelink(sitelink: Sitelink) {
  const textCount = charLen(sitelink.text.trim());
  const desc1Count = charLen(sitelink.description1.trim());
  const desc2Count = charLen(sitelink.description2.trim());
  const textValid = textCount > 0 && textCount <= 25;
  const desc1Valid = desc1Count <= 35;
  const desc2Valid = desc2Count <= 35;
  return {
    textValid, textCount, desc1Valid, desc1Count, desc2Valid, desc2Count,
    isFullyValid: textValid && desc1Valid && desc2Valid && Boolean(desc1Count) === Boolean(desc2Count),
  };
}

export function exportToGoogleAdsEditorCSV(campaign: CampaignStrategy): string {
  const headlineColumns = Array.from({ length: 15 }, (_, i) => "Headline " + (i + 1));
  const descriptionColumns = Array.from({ length: 4 }, (_, i) => "Description " + (i + 1));
  const columns = [
    "Campaign", "Campaign Type", "Campaign Status", "Budget", "Bid Strategy Type",
    "Ad Group", "Ad Group Status", "Ad Type", "Status", "Keyword", "Criterion Type",
    "Location", "Link Text", "Callout Text", ...headlineColumns, ...descriptionColumns,
    "Final URL", "Path 1", "Path 2",
  ];
  const rows: Record<string, string | number>[] = [];
  const base = { Campaign: campaign.campaignName };
  rows.push({
    ...base, "Campaign Type": "Search", "Campaign Status": "Paused",
    Budget: campaign.settings.dailyBudget, "Bid Strategy Type": "Manual CPC",
  });

  for (const location of campaign.settings.targetLocations) rows.push({ ...base, Location: location });
  for (const raw of campaign.campaignNegativeKeywords ?? []) {
    const keyword = parseCriterion(raw);
    if (!keyword) continue;
    let notation = keyword.text;
    if (keyword.matchType === "EXACT") notation = "[" + notation + "]";
    if (keyword.matchType === "PHRASE") notation = '"' + notation + '"';
    rows.push({ ...base, Keyword: notation, "Criterion Type": "Campaign negative" });
  }

  for (const group of campaign.adGroups) {
    const groupFields = { ...base, "Ad Group": group.name };
    rows.push({ ...groupFields, "Ad Group Status": "Enabled" });
    for (const ad of group.ads) {
      const row: Record<string, string> = {
        ...groupFields, "Ad Type": "Responsive search ad", Status: "Enabled",
        "Final URL": ad.finalUrl || group.finalUrl || campaign.website || "",
        "Path 1": ad.path1, "Path 2": ad.path2,
      };
      headlineColumns.forEach((column, i) => { row[column] = ad.headlines[i] ?? ""; });
      descriptionColumns.forEach((column, i) => { row[column] = ad.descriptions[i] ?? ""; });
      rows.push(row);
    }
    for (const [keywords, negative] of [[group.keywords, false], [group.negatives, true]] as const) {
      for (const raw of keywords) {
        const keyword = parseCriterion(raw);
        if (!keyword) continue;
        const match = keyword.matchType.toLowerCase();
        rows.push({ ...groupFields, Keyword: keyword.text, "Criterion Type": negative || keyword.negative ? "Negative " + match : match });
      }
    }
  }

  for (const sitelink of campaign.sitelinks) {
    const url = sitelink.finalUrl || campaign.website;
    if (url) rows.push({
      ...base, "Link Text": sitelink.text, "Final URL": url,
      "Description 1": sitelink.description1, "Description 2": sitelink.description2,
    });
  }
  for (const callout of campaign.callouts) rows.push({ ...base, "Callout Text": callout });

  const cell = (value: string | number = "") => '"' + String(value).replaceAll('"', '""') + '"';
  return [columns.join(","), ...rows.map(row => columns.map(column => cell(row[column])).join(","))].join("\r\n");
}

export function downloadFile(filename: string, content: string, contentType: string) {
  const blob = new Blob([content], { type: contentType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
