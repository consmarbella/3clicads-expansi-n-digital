import express from "express";
import { randomUUID, randomBytes, hkdfSync, createCipheriv, createDecipheriv } from "node:crypto";
import path from "path";
import "dotenv/config";
import cookieParser from "cookie-parser";
import { GoogleGenAI, Type } from "@google/genai";
import {
  DEFAULT_SPEC_CONFIG,
  runPreflight,
  toBulkMutateRequest,
  validateAndNormalizeRSA,
} from "./src/utils/google-ads-search-manual-cpc-spec-v3.js";
import type {
  MutationRequest,
  ValidationIssue,
  OmittedItem,
} from "./src/utils/google-ads-search-manual-cpc-spec-v3.js";
import { toGenerationSpec } from "./src/utils/generationSpecBridge.js";
import { resolveBillableUnitMicros } from "./src/utils/googleAdsManualSearchAdapter.js";

const __dirname = process.cwd();

const app = express();
const PORT = 3000;

app.use(express.json({ limit: "10mb" }));
app.use(cookieParser());
// Accept the same API and callback routes when mounted beneath /oauth.
// Strip only the known prefix; unrelated site paths remain untouched.
app.use((req, _res, next) => {
  if (/^\/oauth\/(api\/|auth\/callback(?:\/|\?|$))/.test(req.url)) {
    req.url = req.url.slice("/oauth".length);
  }
  next();
});
const CANONICAL_REDIRECT_URI = process.env.GOOGLE_ADS_REDIRECT_URI?.trim()
  || "https://www.3clicads.com/oauth/auth/callback";

// In-Memory store for active authenticated Google Ads OAuth sessions
interface GoogleAdsSession {
  sessionId: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  // Scope con el que se consintió el token. Las sesiones creadas antes de este
  // campo (sin scope adwords) se invalidan en getSessionFromRequest.
  scopeKey?: string;
  userInfo?: {
    email?: string;
    name?: string;
    picture?: string;
  };
}

// Authenticated encrypted cookie, independent of a serverless instance.
const SESSION_COOKIE = "gads_session_v2";
const SESSION_TTL = 24 * 60 * 60 * 1000;
function sessionKey(): Buffer {
  const secret = process.env.GOOGLE_ADS_SESSION_SECRET || process.env.GOOGLE_ADS_CLIENT_SECRET;
  if (!secret) throw new Error("Falta configuración de cifrado de sesión OAuth.");
  return Buffer.from(hkdfSync("sha256", secret, "3clicads-oauth-v2", "session-cookie", 32));
}
function writeSessionCookie(res: express.Response, session: GoogleAdsSession) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", sessionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify({
    ...session, sessionExpiresAt: Date.now() + SESSION_TTL
  }), "utf8"), cipher.final()]);
  const sealed = Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64url");
  if (sealed.length > 3800) throw new Error("La sesión OAuth supera el tamaño de cookie permitido.");
  res.cookie(SESSION_COOKIE, sealed, {
    httpOnly: true, secure: true, sameSite: "lax", path: "/oauth", maxAge: SESSION_TTL
  });
}
function getSessionFromRequest(req: express.Request): GoogleAdsSession | null {
  const sealed = req.cookies?.[SESSION_COOKIE];
  if (typeof sealed !== "string" || sealed.length > 3800) return null;
  try {
    const raw = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", sessionKey(), raw.subarray(0,12));
    decipher.setAuthTag(raw.subarray(12,28));
    const session = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
    if (!session.sessionId || !session.accessToken || session.sessionExpiresAt < Date.now() || !isSessionScopeValid(session)) return null;
    return session;
  } catch { return null; }
}

// Google Ads API configuration
const GOOGLE_ADS_API_VERSION = "v25";

// Scope exacto que /api/google-oauth/start solicita. Debe incluir adwords o
// MutateCampaignBudgets responde 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT.
const REQUIRED_OAUTH_SCOPE =
  "https://www.googleapis.com/auth/adwords openid email profile";

function isSessionScopeValid(session: GoogleAdsSession): boolean {
  return session.scopeKey === REQUIRED_OAUTH_SCOPE;
}

async function safeGoogleAdsJson(res: any): Promise<{ ok: boolean; status: number; data: any }> {
  try {
    const text = await res.text();
    try {
      const data = JSON.parse(text);
      return { ok: res.ok, status: res.status, data };
    } catch {
      return {
        ok: false,
        status: res.status,
        data: {
          error: {
            message: `Google Ads API respondió con status ${res.status} (no JSON). Verifica que el Customer ID pertenezca a la cuenta autorizada y que el proyecto OAuth tenga acceso a la API.`,
          },
        },
      };
    }
  } catch (err: any) {
    return {
      ok: false,
      status: 500,
      data: { error: { message: err?.message || "Error al procesar respuesta de Google Ads API." } },
    };
  }
}

async function getValidAccessToken(session: GoogleAdsSession, res: express.Response): Promise<string> {
  // If token expires in less than 2 minutes and refresh_token exists, refresh it
  if (Date.now() > session.expiresAt - 120000 && session.refreshToken) {
    const clientId = process.env.GOOGLE_ADS_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET;
    if (clientId && clientSecret) {
      try {
        const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_id: clientId,
            client_secret: clientSecret,
            refresh_token: session.refreshToken,
            grant_type: "refresh_token",
          }),
        });
        if (tokenResponse.ok) {
          const data = await tokenResponse.json();
          session.accessToken = data.access_token;
          session.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
          writeSessionCookie(res, session);
        }
      } catch (err) {
        console.warn("Error refreshing Google Ads access token:", err);
      }
    }
  }
  if (session.expiresAt <= Date.now()) throw new Error("La sesión de Google expiró; vuelve a conectar la cuenta.");
  return session.accessToken;
}

// Candidate models for maximum resilience: if one has 503/429/quota spike, fallback to next
const CANDIDATE_MODELS = [
  "gemini-2.5-flash",
  "gemini-3.8-flash",
  "gemini-3.1-flash-lite",
  "gemini-flash-latest",
];

const OPENROUTER_MODEL = "google/gemini-3.8-flash";

// Provider selection stays on the server. Keep the existing Gemini path for deployments
// that still use a direct Google API key.
async function generateWithModelFallback(params: {
  contents: string;
  config?: any;
}) {
  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  if (openRouterKey) {
    const { responseSchema, responseMimeType, systemInstruction } = params.config ?? {};
    // Gemini's native schema uses uppercase enum names. OpenRouter uses JSON Schema.
    const schema = responseSchema && JSON.parse(JSON.stringify(responseSchema, (key, value) =>
      key === "type" && typeof value === "string" ? value.toLowerCase() : value
    ));
    const result = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${openRouterKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model: OPENROUTER_MODEL,
        messages: [
          ...(systemInstruction ? [{ role: "system", content: systemInstruction }] : []),
          { role: "user", content: params.contents },
        ],
        max_tokens: 12000,
        provider: { require_parameters: true },
        response_format: schema ? { type: "json_schema", json_schema: { name: "campaign", schema } }
          : responseMimeType === "application/json" ? { type: "json_object" } : undefined,
      }),
      signal: AbortSignal.timeout(55000),
    });
    if (!result.ok) throw new Error(`OpenRouter respondió con HTTP ${result.status}.`);
    const body = await result.json();
    const choice = body.choices?.[0];
    const text = choice?.message?.content;
    if (typeof text !== "string" || !text.trim() || choice.finish_reason === "length") {
      throw new Error("OpenRouter devolvió una respuesta vacía o incompleta.");
    }
    return { response: { text }, modelUsed: OPENROUTER_MODEL };
  }
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing. Please configure it in Settings > Secrets.");
  }
  const ai = new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });

  let lastError: any = null;
  for (const model of CANDIDATE_MODELS) {
    try {
      console.log(`[Google GenAI] Generando con modelo: ${model}...`);
      const response = await ai.models.generateContent({
        model,
        contents: params.contents,
        config: params.config,
      });
      if (response && response.text) {
        console.log(`[Google GenAI] ✓ Generación completada con éxito usando ${model}`);
        return { response, modelUsed: model };
      }
    } catch (err: any) {
      console.warn(`[Google GenAI] ⚠️ Modelo ${model} no disponible (${err?.message || err}). Intentando siguiente candidato...`);
      lastError = err;
    }
  }
  throw lastError || new Error("Todos los modelos candidatos de Gemini fallaron.");
}

function cleanAndParseJSON(rawText: string): any {
  let cleaned = (rawText || "").trim();
  if (cleaned.startsWith("```")) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  }
  return JSON.parse(cleaned);
}

// System prompt enforcing Google Ads Certified Master Architect & Premier Partner Rules
const STRATEGIST_SYSTEM_INSTRUCTION = `
You are the World's Foremost Google Ads Certified Master Architect & Premier Partner with 15+ years of verified mastery managing over $50M+ in ad spend across Google Search, Performance Max, Display, and YouTube.

YOU HOLD ELITE CERTIFICATIONS:
1. Google Ads Search Certification (Advanced Single-Theme Ad Groups - STAG, Bidding Calibration, Quality Score Optimization)
2. Google Ads Measurement & Conversion Certification (Google Tag, Enhanced Conversions / Conversiones Mejoradas, Consent Mode v2, Value-Based Bidding)
3. Google Ads AI & Smart Bidding Mastery (tCPA, tROAS, Broad Match + Smart Bidding synergy, Learning Period management)

CORE GOOGLE ADS CERTIFIED MANDATES:

1. QUALITY SCORE (1-10) MASTERY:
   Align campaign structure with the factors that Google evaluates:
   - Expected CTR (CTR Esperado): High-impact hooks, emotional & rational balance, numbers, social proof, high contrast with SERP competitors.
   - Ad Relevance (Relevancia del Anuncio): Extreme alignment between intent keywords, ad headlines (at least 3-4 headlines carrying exact core queries), and user search intent.
   - Landing Page Experience (Experiencia en la Página): Intent-matched messaging, transparent value prop, fast conversion paths, mobile optimization.

2. AD STRENGTH (EFICACIA DEL ANUNCIO) "EXCELENTE" RIGOROUS COMPLIANCE:
   - Aim for 15 distinct headlines per ad (3 to 15, at most 30 characters each).
     * 4 Search-Term Anchors (exact queries users type)
     * 4 Pain-Point Solvers & Risk Reversals (e.g., Sin Costos Ocultos, Garantía Total)
     * 4 Social Proof & Authority Triggers (e.g., +15 Años, Líderes Certificados)
     * 3 High-Urgency Call-To-Actions (e.g., Agenda Hoy Mismo, Consulta Sin Costo)
   - Aim for 4 distinct descriptions per ad (2 to 4, at most 90 characters each).
     * Diverse angles: Problem + Solution + Risk Reversal + Direct CTA.
   - Display Paths: 2 relevant keyword slugs (≤ 15 chars each).
   - NO Dynamic Keyword Insertion {KeyWord:...} placeholders — write real, persuasive, high-converting copy.
   - NO spammy punctuation (no "!!!" or "???"), no unverified superlatives without disclaimer, no random ALL CAPS.
   - Do not invent guarantees, credentials, years, prices or performance. Use only landing URLs supplied in the brief.
   - Include a sitelink only when a distinct and relevant landing URL was supplied. Include both optional descriptions or neither.
   - Use structured snippets only when the brief supports 3 to 10 distinct values, each at most 25 characters.

3. SINGLE-THEME AD GROUP (STAG) ARCHITECTURE:
   - Separate Ad Groups strictly by User Intent (e.g. "Transaccional / Urgencia", "Comercial / Comparativa", "Servicio Específico").
   - Keywords formatted with certified match type logic:
     * High-intent Exact Match: [keyword]
     * Qualified Phrase Match: "keyword"
     * Clean, intent-cleared negatives: -keyword

4. PREMIER PARTNER CRITICAL SAFETY SETTINGS:
   - Networks: Search Network ONLY. DISABLE "Google Display Network" (Red de Display) on Search campaigns.
   - Locations: Target "Presencia: Personas que se encuentran o suelen encontrarse en tus ubicaciones" (NEVER default "Presencia o Interés", which bleeds money to accidental international clicks).
   - Negative Keyword Vault: Minimum 15-25 strategic negatives across universal waste (gratis, empleo, sueldo, cv, que es, wikipedia, curso, login, pdf, casero, etc.) and industry-specific exclusions.

5. ADVANCED MEASUREMENT & DATA PRIVACY PLAN:
   - Google Tag (gtag.js / GTM container) configuration.
   - Enhanced Conversions (Conversiones Mejoradas): Hashed first-party customer data (SHA-256).
   - Consent Mode v2: Full compliance with European and global privacy signals.
   - Offline Conversion Tracking (OCT) with GCLID mapping.

6. CULTURAL & PSYCHOLOGICAL LOCALIZATION:
   - USA: Direct, assertive, power words, immediate ROI, speed.
   - UK: Sophisticated, understated authority, trust badges, subtle compliance.
   - LATAM / Spain: High empathy, personal connection, clarity on value, localized idiomatic Spanish.
   - EU / Global: Formal accuracy, data safety, clear pricing guarantees.

Return ONLY raw JSON matching the required schema.
`;

app.post("/api/generate-campaign", async (req, res) => {
  try {
    const {
      businessName,
      website,
      mainProduct,
      location,
      dailyBudget,
      brandTone,
      clientType,
      coreValueProp,
      primaryGoal,
      excludedServices,
      languagePreference,
      customNotes,
    } = req.body;

    if (!businessName || !mainProduct || !location) {
      return res.status(400).json({ error: "Missing required campaign parameters (Business Name, Main Product, Location)." });
    }

    const landingUrls = new Set<string>();
    const additionalUrls = Array.from(String(customNotes ?? "").matchAll(/https?:\/\/[^\s<>"']+/g), ([url]) => url);
    for (const candidate of [website, ...additionalUrls]) {
      try {
        const url = new URL(candidate ?? "");
        if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password) landingUrls.add(url.href);
      } catch { /* The brief may contain incomplete URLs. */ }
    }
    const primaryUrl = landingUrls.values().next().value;
    if (!primaryUrl) return res.status(400).json({ error: "El briefing requiere una URL final HTTP o HTTPS válida." });

    const userPrompt = `
REALIZA UN ANÁLISIS ESTRATÉGICO PROFUNDO Y GENERA LA ESTRUCTURA COMPLETA DE GOOGLE ADS EN FORMATO JSON PARA ESTE NEGOCIO:

- Nombre del Negocio: ${businessName}
- Sitio Web: ${primaryUrl}
- URLs finales disponibles: ${JSON.stringify([...landingUrls])}
- Servicio/Producto Principal: ${mainProduct}
- Ubicación (Ciudad/País): ${location}
- Presupuesto Diario (USD): ${dailyBudget || 150}
- Tono de Marca: ${brandTone || "Profesional, Asertivo y Enfocado en Conversión"}
- Tipo de Cliente (B2B/B2C/Lujo/SaaS/Servicio Local): ${clientType || "B2C"}
- Propuesta de Valor Única: ${coreValueProp || "No informada. Evita afirmaciones comerciales sin respaldo."}
- Objetivo Principal: ${primaryGoal || "Generación de leads cualificados de alta intención"}
- Servicios/Keywords a Excluir: ${excludedServices || "Servicios gratuitos, empleo, tutoriales, bajo presupuesto"}
- Idioma Preferido de los Anuncios: ${languagePreference || "Español (o adaptar a la ubicación)"}
${customNotes ? `- Notas Adicionales del Cliente: ${customNotes}` : ""}

RECUERDA LAS REGLAS ESTRICTAS DE CARACTERES:
- headlines: [15 cadenas exactas, CADA UNA ≤ 30 CARACTERES]
- descriptions: [4 cadenas exactas, CADA UNA ≤ 90 CARACTERES]
- sitelinks: [4 objetos exactos: text ≤ 25 chars, description1 ≤ 35 chars, description2 ≤ 35 chars]
- negatives: [Mínimo 10 palabras clave negativas estratégicas en frase o exacta]

Devuelve la respuesta strictly en formato JSON según el esquema especificado.
`;

    let campaignData: any;

    try {
      const { response } = await generateWithModelFallback({
        contents: userPrompt,
        config: {
          systemInstruction: STRATEGIST_SYSTEM_INSTRUCTION,
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              campaignName: { type: Type.STRING },
              campaignGoal: { type: Type.STRING },
              campaignOverview: { type: Type.STRING },
              strategicRationale: { type: Type.STRING },
              culturalAnalysis: { type: Type.STRING },
              language: { type: Type.STRING },
              settings: {
                type: Type.OBJECT,
                properties: {
                  dailyBudget: { type: Type.NUMBER },
                  bidStrategyType: { type: Type.STRING },
                  targetLanguages: { type: Type.ARRAY, items: { type: Type.STRING } },
                  targetLocations: { type: Type.ARRAY, items: { type: Type.STRING } },
                  locationPresenceMode: { type: Type.STRING },
                  networkSettings: {
                    type: Type.OBJECT,
                    properties: {
                      searchNetwork: { type: Type.BOOLEAN },
                      searchPartners: { type: Type.BOOLEAN },
                      displayNetwork: { type: Type.BOOLEAN },
                    },
                    required: ["searchNetwork", "searchPartners", "displayNetwork"],
                  },
                },
                required: ["dailyBudget", "bidStrategyType", "targetLanguages", "targetLocations"],
              },
              qualityScoreAudit: {
                type: Type.OBJECT,
                properties: {
                  predictedScore: { type: Type.NUMBER },
                  expectedCtr: { type: Type.STRING },
                  adRelevance: { type: Type.STRING },
                  landingPageExperience: { type: Type.STRING },
                  keyFactors: { type: Type.ARRAY, items: { type: Type.STRING } },
                },
                required: ["predictedScore", "expectedCtr", "adRelevance", "landingPageExperience", "keyFactors"],
              },
              adStrengthAudit: {
                type: Type.OBJECT,
                properties: {
                  rating: { type: Type.STRING },
                  scorePercent: { type: Type.NUMBER },
                  checks: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        label: { type: Type.STRING },
                        passed: { type: Type.BOOLEAN },
                        detail: { type: Type.STRING },
                      },
                      required: ["label", "passed", "detail"],
                    },
                  },
                },
                required: ["rating", "scorePercent", "checks"],
              },
              measurementPlan: {
                type: Type.OBJECT,
                properties: {
                  primaryConversions: { type: Type.ARRAY, items: { type: Type.STRING } },
                  enhancedConversions: { type: Type.BOOLEAN },
                  consentModeV2: { type: Type.BOOLEAN },
                  googleTagSetupGuide: { type: Type.STRING },
                },
                required: ["primaryConversions", "enhancedConversions", "consentModeV2", "googleTagSetupGuide"],
              },
              certifiedTips: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    category: { type: Type.STRING },
                    title: { type: Type.STRING },
                    recommendation: { type: Type.STRING },
                    impactBadge: { type: Type.STRING },
                  },
                  required: ["category", "title", "recommendation", "impactBadge"],
                },
              },
              bentoStats: {
                type: Type.OBJECT,
                properties: {
                  consultancyValue: { type: Type.STRING },
                  wastedSpendProtected: { type: Type.STRING },
                  estimatedCtrUplift: { type: Type.STRING },
                  adStrengthScore: { type: Type.STRING },
                },
                required: ["consultancyValue", "wastedSpendProtected", "estimatedCtrUplift", "adStrengthScore"],
              },
              sitelinks: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    text: { type: Type.STRING, description: "Max 25 characters" },
                    finalUrl: { type: Type.STRING, description: "A distinct landing URL explicitly provided in the brief" },
                    description1: { type: Type.STRING, description: "Max 35 characters" },
                    description2: { type: Type.STRING, description: "Max 35 characters" },
                  },
                  required: ["text", "finalUrl"],
                },
              },
              callouts: { type: Type.ARRAY, items: { type: Type.STRING } },
              campaignNegativeKeywords: { type: Type.ARRAY, items: { type: Type.STRING } },
              structuredSnippets: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    header: { type: Type.STRING, enum: ["Brands", "Types", "Models", "Service catalog", "Marcas", "Tipos", "Modelos", "Servicios"] },
                    values: { type: Type.ARRAY, items: { type: Type.STRING }, minItems: 3, maxItems: 10 },
                  },
                  required: ["header", "values"],
                },
              },
              adGroups: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    userIntent: { type: Type.STRING },
                    keywords: { type: Type.ARRAY, items: { type: Type.STRING } },
                    negatives: { type: Type.ARRAY, items: { type: Type.STRING } },
                    ads: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          finalUrl: { type: Type.STRING, description: "One of the URLs provided in the brief" },
                          headlines: {
                            type: Type.ARRAY,
                            items: { type: Type.STRING },
                            description: "Exactly 15 headlines, max 30 chars each",
                          },
                          descriptions: {
                            type: Type.ARRAY,
                            items: { type: Type.STRING },
                            description: "Exactly 4 descriptions, max 90 chars each",
                          },
                          path1: { type: Type.STRING },
                          path2: { type: Type.STRING },
                        },
                        required: ["headlines", "descriptions", "path1", "path2"],
                      },
                    },
                  },
                  required: ["name", "userIntent", "keywords", "negatives", "ads"],
                },
              },
              manualConfigInstructions: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: [
              "campaignName",
              "campaignGoal",
              "campaignOverview",
              "strategicRationale",
              "language",
              "settings",
              "sitelinks",
              "callouts",
              "adGroups",
              "manualConfigInstructions",
            ],
          },
        },
      });

      campaignData = cleanAndParseJSON(response.text || "{}");
    } catch (error) {
      console.warn("Falló la generación de campaña:", error instanceof Error ? error.name : "Error");
      return res.status(503).json({ error: "El proveedor de generación no está disponible. Vuelve a intentarlo." });
    }

    // El schema del LLM no incluye website y el publish lo exige para finalUrls:
    // se estampa del brief (vía Gemini o engine, mismo valor).
    campaignData.website = primaryUrl;

    // Sanitization & double safety for character limits
    if (campaignData.sitelinks && Array.isArray(campaignData.sitelinks)) {
      const usedUrls = new Set<string>();
      campaignData.sitelinks = campaignData.sitelinks.filter((s: any) => {
        if (!landingUrls.has(s.finalUrl) || usedUrls.has(s.finalUrl) || s.finalUrl === primaryUrl) return false;
        usedUrls.add(s.finalUrl);
        return true;
      }).map((s: any) => ({
        text: (s.text || "").slice(0, 25),
        description1: (s.description1 || "").slice(0, 35),
        description2: (s.description2 || "").slice(0, 35),
        finalUrl: s.finalUrl,
      }));
    }

    if (!Array.isArray(campaignData.adGroups) || !campaignData.adGroups.length ||
        campaignData.adGroups.some((group: any) => !Array.isArray(group.ads) || !group.ads.length)) {
      return res.status(422).json({ error: "La generación no produjo anuncios válidos. Ajusta el briefing y vuelve a intentarlo." });
    }
    const cfg = { ...DEFAULT_SPEC_CONFIG, rsa: { ...DEFAULT_SPEC_CONFIG.rsa, truncateText: false } };
    const textAssets = (values: unknown) => Array.isArray(values)
      ? values.filter((value): value is string => typeof value === "string").map(text => ({ text })) : [];
    for (const group of campaignData.adGroups) {
      for (const ad of group.ads) {
        const finalUrl = landingUrls.has(ad.finalUrl) ? ad.finalUrl : primaryUrl;
        const { ad: validated } = validateAndNormalizeRSA({
          finalUrls: [finalUrl], headlines: textAssets(ad.headlines), descriptions: textAssets(ad.descriptions),
          path1: ad.path1, path2: ad.path2,
        }, { cfg, issues: [] });
        if (!validated) return res.status(422).json({
          error: `El grupo «${group.name}» necesita 3 titulares y 2 descripciones válidos y diferentes. Vuelve a generar la campaña.`,
        });
        Object.assign(ad, {
          finalUrl, path1: validated.path1 ?? "", path2: validated.path2 ?? "",
          headlines: validated.headlines.map(item => item.text), descriptions: validated.descriptions.map(item => item.text),
        });
      }
    }

    delete campaignData.qualityScoreAudit;
    delete campaignData.adStrengthAudit;
    delete campaignData.bentoStats;

    if (!campaignData.measurementPlan) {
      campaignData.measurementPlan = {
        primaryConversions: [
          "Envío de Formulario de Lead Cualificado (Acción Principal / Bidding)",
          "Llamada Telefónica desde el Sitio Web / Extensión (≥ 60 seg duración)",
          "Clic en WhatsApp / Chat de Venta Directa",
        ],
        enhancedConversions: true,
        consentModeV2: true,
        googleTagSetupGuide: "Instalar Google Tag (gtag.js) o contenedor GTM en todas las páginas. Activar 'Conversiones Mejoradas' enviando datos de usuario (email, teléfono con hash SHA-256) y configurar Consent Mode v2 con parámetros ad_storage y ad_user_data.",
      };
    }

    if (!campaignData.certifiedTips || !Array.isArray(campaignData.certifiedTips)) {
      campaignData.certifiedTips = [
        {
          category: "Políticas & Compliance",
          title: "Desactivar Red de Display en Campañas de Búsqueda",
          recommendation: "Desactiva 'Incluir la Red de Display de Google'.",
          impactBadge: "Crítico",
        },
        {
          category: "Negativas & Ahorro",
          title: "Ubicaciones: Cambiar de 'Presencia o Interés' a 'Solo Presencia'",
          recommendation: "Google selecciona por defecto 'Presencia o Interés'. Cámbialo inmediatamente a 'Presencia: personas que se encuentran o suelen encontrarse en tus ubicaciones' para evitar clics fuera de tu país.",
          impactBadge: "Crítico",
        },
        {
          category: "Smart Bidding",
          title: "Fase de Aprendizaje de 14 Días",
          recommendation: "Durante los primeros 14 días o hasta alcanzar 30 conversiones, utiliza 'Maximizar Conversiones' sin tCPA estricto para que los algoritmos de IA de Google identifiquen patrones de compra.",
          impactBadge: "Alto",
        },
        {
          category: "Medición",
          title: "Conversiones Mejoradas (Enhanced Conversions)",
          recommendation: "Complementa la medición enviando el email/teléfono hasheado (SHA-256) en la página de agradecimiento.",
          impactBadge: "Alto",
        },
        {
          category: "Quality Score",
          title: "Simetría de Mensaje (Message Match)",
          recommendation: "Asegúrate de que el titular H1 de la landing page refleje los titulares ganadores del anuncio.",
          impactBadge: "Alto",
        },
      ];
    }

    if (!campaignData.settings.locationPresenceMode) {
      campaignData.settings.locationPresenceMode = "Presencia física: personas que se encuentran en tus ubicaciones objetivo";
    }

    if (!campaignData.settings.networkSettings) {
      campaignData.settings.networkSettings = {
        searchNetwork: true,
        searchPartners: true,
        displayNetwork: false, // Certified rule
      };
    }

    return res.json({ success: true, data: campaignData });
  } catch (error: any) {
    console.error("Error generating campaign:", error);
    return res.status(500).json({
      error: error.message || "Failed to generate Google Ads campaign strategy.",
    });
  }
});

/**
 * Corta de forma estricta al límite exacto de Google Ads para evitar errores de la API.
 * Equivalente de sanitize_google_ads_payload(headlines, descriptions)
 */
function sanitizeGoogleAdsPayload(
  headlines: string[],
  descriptions: string[]
): { cleanHeadlines: string[]; cleanDescriptions: string[] } {
  // Corta de forma estricta al límite exacto de Google Ads para evitar errores de la API
  const cleanHeadlines = (headlines || [])
    .map((h) => (typeof h === "string" ? h.slice(0, 30).trim() : ""))
    .filter((h) => h.length > 0);

  const cleanDescriptions = (descriptions || [])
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

// Endpoint to audit or regenerate individual ad copies or check policy
app.post("/api/audit-copy", async (req, res) => {
  try {
    const { headline = "", description = "", targetNiche = "General", region = "USA" } = req.body;

    const prompt = `
Act as a Senior Google Ads Copy Editor & Policy Specialist.
Analyze and enhance this ad copy component:
Headline: "${headline}"
Description: "${description}"
Industry/Niche: ${targetNiche}
Target Location: ${region}

Check constraints:
- Headline MUST BE ≤ 30 chars
- Description MUST BE ≤ 90 chars
- No forbidden symbols, trademark issues, or false promises

Return a JSON with:
{
  "isValidHeadline": boolean,
  "headlineCharCount": number,
  "isValidDescription": boolean,
  "descriptionCharCount": number,
  "headlineSuggestions": ["3 alternative headlines under 30 chars"],
  "descriptionSuggestions": ["3 alternative descriptions under 90 chars"],
  "marketingAnalysis": "Brief feedback on angle, urgency, call-to-action, and power words used."
}
`;

    try {
      const { response } = await generateWithModelFallback({
        contents: prompt,
        config: {
          responseMimeType: "application/json",
        },
      });

      return res.json({ success: true, audit: cleanAndParseJSON(response.text || "{}") });
    } catch (modelErr: any) {
      console.warn("Audit copy AI model fallback activated:", modelErr?.message || modelErr);
      // Heuristic audit fallback
      const hLen = (headline || "").trim().length;
      const dLen = (description || "").trim().length;
      return res.json({
        success: true,
        audit: {
          isValidHeadline: hLen > 0 && hLen <= 30,
          headlineCharCount: hLen,
          isValidDescription: dLen > 0 && dLen <= 90,
          descriptionCharCount: dLen,
          headlineSuggestions: [
            `${headline.slice(0, 20)} Hoy`.slice(0, 30),
            `Expertos en ${targetNiche}`.slice(0, 30),
            `Atención Inmediata 24/7`.slice(0, 30),
          ],
          descriptionSuggestions: [
            `${description.slice(0, 50)}. Consulta sin costo hoy mismo con garantía de satisfacción.`.slice(0, 90),
            `Servicio líder en ${region}. Atención rápida y transparente sin costos ocultos.`.slice(0, 90),
            `Comunícate ahora y recibe asesoría inmediata de profesionales certificados en tu zona.`.slice(0, 90),
          ],
          marketingAnalysis: "Texto analizado con reglas heurísticas de Google Ads Premier Partner. Respeta límites de caracteres y enfoque a conversión.",
        },
      });
    }
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Endpoint to strictly sanitize Google Ads payloads (30 chars headlines, 90 chars descriptions)
app.post("/api/sanitize-payload", (req, res) => {
  try {
    const { headlines = [], descriptions = [] } = req.body;
    const { cleanHeadlines, cleanDescriptions } = sanitizeGoogleAdsPayload(headlines, descriptions);
    return res.json({
      success: true,
      cleanHeadlines,
      cleanDescriptions,
      countHeadlines: cleanHeadlines.length,
      countDescriptions: cleanDescriptions.length,
    });
  } catch (err: any) {
    return res.status(400).json({
      success: false,
      error: err.message || "Error al sanitizar payload de Google Ads",
    });
  }
});

// ==============================================================================
// Google Ads OAuth 2.0 & Real Google Ads API Endpoints
// ==============================================================================

// Endpoint to check backend environment variables status
app.get("/api/google-ads/env-status", (req, res) => {
  const clientId = process.env.GOOGLE_ADS_CLIENT_ID || "";
  const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET || "";
  const redirectUri = CANONICAL_REDIRECT_URI;

  const missingVariables: string[] = [];
  if (!clientId) missingVariables.push("GOOGLE_ADS_CLIENT_ID");
  if (!clientSecret) missingVariables.push("GOOGLE_ADS_CLIENT_SECRET");

  return res.json({
    success: true,
    missingVariables,
    allReadyForPublish: missingVariables.length === 0,
    variables: {
      GOOGLE_ADS_CLIENT_ID: {
        configured: !!clientId,
        preview: clientId ? `${clientId.slice(0, 16)}...${clientId.slice(-12)}` : "",
        required: true,
        label: "OAuth Client ID (Google Cloud)",
        help: "Configurado en Google Cloud Console > Clientes OAuth.",
      },
      GOOGLE_ADS_CLIENT_SECRET: {
        configured: !!clientSecret,
        preview: clientSecret ? "Configurado" : "",
        required: true,
        label: "OAuth Client Secret (Google Cloud)",
        help: "Secreto de cliente Web de Google Cloud Console.",
      },
      GOOGLE_ADS_REDIRECT_URI: {
        configured: !!redirectUri,
        preview: redirectUri,
        required: true,
        label: "URI de Redirección Autorizada",
        help: "Debe estar registrada exactamente en Google Cloud Console.",
      },
    },
  });
});

// Endpoint: /api/google-oauth/start - Generates and returns/redirects to Google OAuth authorization URL
app.get("/api/google-oauth/start", (req, res) => {
  try {
    const clientId = process.env.GOOGLE_ADS_CLIENT_ID;
    if (!clientId) {
      return res.status(400).json({
        success: false,
        error: "Falta la variable de entorno GOOGLE_ADS_CLIENT_ID en el backend.",
      });
    }

    // Only the server configuration selects the registered callback.
    const callback = new URL(CANONICAL_REDIRECT_URI);
    if (callback.protocol !== "https:" || callback.pathname !== "/oauth/auth/callback" ||
        callback.username || callback.password || callback.search || callback.hash) {
      return res.status(503).json({ success: false, error: "La URI OAuth del servidor no es válida." });
    }
    if (typeof req.query.origin === "string" && req.query.origin !== callback.origin) {
      return res.status(409).json({ success: false,
        error: "Este entorno requiere una URI de retorno registrada en Google Cloud que use su mismo dominio." });
    }
    const redirectUri = CANONICAL_REDIRECT_URI;

    const stateObj = {
      nonce: randomUUID(),
      redirectUri,
      timestamp: Date.now(),
    };
    const state = Buffer.from(JSON.stringify(stateObj)).toString("base64");
    res.cookie("gads_oauth_state", state, { httpOnly: true, secure: true, sameSite: "lax", maxAge: 10 * 60 * 1000, path: "/" });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: REQUIRED_OAUTH_SCOPE,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state,
    });

    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;

    if (req.query.json === "true" || req.headers.accept?.includes("application/json")) {
      return res.json({
        success: true,
        url: authUrl,
        redirectUri,
        availableRedirectUris: {
          appUrl: redirectUri,
          envConfigured: redirectUri,
          hostUrl: redirectUri,
          customVercel: CANONICAL_REDIRECT_URI,
        },
      });
    }

    return res.redirect(authUrl);
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint: Manual authorization code / URL exchange (Fallback for 404 pages or blocked popups)
app.post("/api/google-oauth/exchange-code", async (req, res) => {
  try {
    let { code, redirectUri, rawUrl } = req.body;

    if (rawUrl) {
      try {
        const parsed = new URL(rawUrl.trim());
        const extractedCode = parsed.searchParams.get("code");
        if (extractedCode) code = extractedCode;

        const stateParam = parsed.searchParams.get("state");
        if (stateParam && !redirectUri) {
          try {
            const decoded = JSON.parse(Buffer.from(stateParam, "base64").toString("utf-8"));
            if (decoded.redirectUri) redirectUri = decoded.redirectUri;
          } catch {}
        }
      } catch {}
    }

    if (!code || typeof code !== "string" || !code.trim()) {
      return res.status(400).json({
        success: false,
        error: "Por favor proporciona un código de autorización o la URL completa con '?code=' generada por Google.",
      });
    }

    const cleanCode = code.trim();
    const clientId = process.env.GOOGLE_ADS_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET;

    if (!clientId || !clientSecret) {
      return res.status(400).json({
        success: false,
        error: "Falta GOOGLE_ADS_CLIENT_ID o GOOGLE_ADS_CLIENT_SECRET en las variables de entorno del backend.",
      });
    }

    // Try multiple possible redirect URIs in order to maximize success
    const candidateUris: string[] = [];
    if (redirectUri) candidateUris.push(redirectUri.trim());
    if (process.env.APP_URL) candidateUris.push(`${process.env.APP_URL}/auth/callback`);
    if (process.env.GOOGLE_ADS_REDIRECT_URI) candidateUris.push(process.env.GOOGLE_ADS_REDIRECT_URI.trim());
    candidateUris.push(CANONICAL_REDIRECT_URI);
    candidateUris.push(`${req.protocol}://${req.get("host")}/auth/callback`);

    // Remove duplicates
    const uniqueUris = Array.from(new Set(candidateUris.filter(Boolean)));

    let lastError = "";
    let tokenData: any = null;
    let matchedUri = "";

    for (const testUri of uniqueUris) {
      try {
        const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code: cleanCode,
            client_id: clientId,
            client_secret: clientSecret,
            redirect_uri: testUri,
            grant_type: "authorization_code",
          }),
        });

        const data = await tokenRes.json();
        if (tokenRes.ok && data.access_token) {
          tokenData = data;
          matchedUri = testUri;
          break;
        } else {
          lastError = data.error_description || data.error || "Código no válido para esta URI.";
        }
      } catch (err: any) {
        lastError = err.message;
      }
    }

    if (!tokenData) {
      return res.status(400).json({
        success: false,
        error: `Error al intercambiar el código con Google OAuth: ${lastError}. Asegúrate de que el código no haya expirado y pertenezca al Client ID configurado.`,
      });
    }

    // Fetch user profile
    let userInfo: any = null;
    try {
      const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (userRes.ok) {
        userInfo = await userRes.json();
      }
    } catch (e) {
      console.warn("Could not fetch user profile info:", e);
    }

    const sessionId = "gads_" + randomUUID();
    writeSessionCookie(res, {
      sessionId,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000,
      scopeKey: REQUIRED_OAUTH_SCOPE,
      userInfo: userInfo
        ? { email: userInfo.email, name: userInfo.name, picture: userInfo.picture }
        : undefined,
    });

    return res.json({
      success: true,
      sessionId,
      user: userInfo || { email: "Google Account Conectada" },
      matchedUri,
      message: "¡Cuenta de Google conectada con éxito!",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Endpoint: Direct Refresh Token or Access Token linking
app.post("/api/google-oauth/set-token", async (req, res) => {
  try {
    const { refreshToken, accessToken } = req.body;
    if (!refreshToken && !accessToken) {
      return res.status(400).json({
        success: false,
        error: "Debes ingresar al menos un Refresh Token o un Access Token válido de Google.",
      });
    }

    const clientId = process.env.GOOGLE_ADS_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET;

    let finalAccessToken = (accessToken || "").trim();
    let finalRefreshToken = (refreshToken || "").trim();
    let expiresAt = Date.now() + 3600 * 1000;

    if (finalRefreshToken && clientId && clientSecret) {
      const refreshRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          refresh_token: finalRefreshToken,
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: "refresh_token",
        }),
      });

      const data = await refreshRes.json();
      if (!refreshRes.ok) {
        return res.status(400).json({
          success: false,
          error: `Error al validar el Refresh Token: ${data.error_description || data.error || "Token inválido"}.`,
        });
      }
      finalAccessToken = data.access_token;
      expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
    }

    let userInfo: any = null;
    try {
      const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${finalAccessToken}` },
      });
      if (userRes.ok) {
        userInfo = await userRes.json();
      }
    } catch {}

    const sessionId = "gads_" + randomUUID();
    writeSessionCookie(res, {
      sessionId,
      accessToken: finalAccessToken,
      refreshToken: finalRefreshToken || undefined,
      expiresAt,
      scopeKey: REQUIRED_OAUTH_SCOPE,
      userInfo: userInfo
        ? { email: userInfo.email, name: userInfo.name, picture: userInfo.picture }
        : undefined,
    });

    return res.json({
      success: true,
      sessionId,
      user: userInfo || { email: "Google Account Conectada" },
      message: "¡Token vinculado exitosamente!",
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// OAuth Callback handler: /auth/callback and /auth/callback/
const handleOAuthCallback = async (req: express.Request, res: express.Response) => {
  const { code, error, error_description } = req.query;

  if (error) {
    const errMsg = "Google no completó la autorización. Vuelve a conectar la cuenta.";
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><meta charset="utf-8"><title>Error de Autenticación Google Ads</title></head>
        <body style="font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 1rem;">
          <div style="background: #0f172a; padding: 2.5rem; border-radius: 1.25rem; border: 1px solid #7f1d1d; text-align: center; max-width: 440px; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);">
            <div style="font-size: 2.5rem; margin-bottom: 1rem;">❌</div>
            <h2 style="color: #ef4444; margin: 0 0 0.5rem; font-size: 1.25rem;">Error en Autenticación Google</h2>
            <p style="color: #94a3b8; font-size: 0.875rem; margin-bottom: 1.5rem; line-height: 1.5;">${errMsg}</p>
            <script>
              if (window.opener && !window.opener.closed) {
                window.opener.postMessage({ type: 'GOOGLE_ADS_AUTH_ERROR', error: ${JSON.stringify(errMsg)} }, window.location.origin);
                setTimeout(() => window.close(), 4000);
              }
            </script>
          </div>
        </body>
      </html>
    `);
  }

  if (!code) {
    return res.status(400).send("Falta el parámetro 'code' de autorización en la redirección de Google.");
  }
  if (typeof req.query.state !== "string" || req.query.state !== req.cookies?.gads_oauth_state) {
    return res.status(400).send("Estado OAuth inválido o expirado. Inicia la conexión nuevamente desde /oauth.");
  }
  res.clearCookie("gads_oauth_state", { path: "/" });

  const clientId = process.env.GOOGLE_ADS_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_ADS_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    const missingVarMsg = "Falta GOOGLE_ADS_CLIENT_ID o GOOGLE_ADS_CLIENT_SECRET en las variables de entorno del backend.";
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><meta charset="utf-8"><title>Configuración Incompleta</title></head>
        <body style="font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0;">
          <div style="background: #0f172a; padding: 2.5rem; border-radius: 1.25rem; border: 1px solid #92400e; text-align: center; max-width: 440px;">
            <div style="font-size: 2.5rem; margin-bottom: 1rem;">⚠️</div>
            <h2 style="color: #f59e0b; margin: 0 0 0.5rem; font-size: 1.25rem;">Credenciales Incompletas</h2>
            <p style="color: #94a3b8; font-size: 0.875rem;">${missingVarMsg}</p>
          </div>
        </body>
      </html>
    `);
  }

  try {
    const redirectUri = CANONICAL_REDIRECT_URI;
    const state = JSON.parse(Buffer.from(req.query.state as string, "base64").toString("utf8"));
    if (state.redirectUri !== redirectUri || !Number.isFinite(state.timestamp) ||
        Date.now() - state.timestamp > 10 * 60 * 1000 || state.timestamp > Date.now() + 5000) {
      return res.status(400).send("Estado OAuth inválido o expirado.");
    }

    // Exchange authorization code for OAuth tokens
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code: code as string,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok) {
      const tokenError = tokenData.error_description || tokenData.error || "Fallo al intercambiar el código por tokens en Google OAuth.";
      throw new Error(tokenError);
    }

    // Fetch user profile info
    let userInfo: any = null;
    try {
      const userRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      if (userRes.ok) {
        userInfo = await userRes.json();
      }
    } catch (e) {
      console.warn("Could not fetch user profile from Google:", e);
    }

    const sessionId = "gads_" + randomUUID();
    writeSessionCookie(res, {
      sessionId,
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000,
      scopeKey: REQUIRED_OAUTH_SCOPE,
      userInfo: userInfo
        ? { email: userInfo.email, name: userInfo.name, picture: userInfo.picture }
        : undefined,
    });

    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><meta charset="utf-8"><title>Conexión Exitosa con Google Ads</title></head>
        <body style="font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; padding: 1rem;">
          <div style="background: #0f172a; padding: 2.5rem; border-radius: 1.25rem; border: 1px solid #1e293b; text-align: center; max-width: 440px; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.5);">
            <div style="width: 56px; height: 56px; border-radius: 50%; background: rgba(16,185,129,0.15); display: flex; align-items: center; justify-content: center; margin: 0 auto 1.25rem; color: #10b981; font-size: 28px;">✓</div>
            <h2 style="margin: 0 0 0.5rem; font-size: 1.25rem; font-weight: 600; color: #f8fafc;">¡Google Ads Vinculado!</h2>
            <p style="color: #94a3b8; font-size: 0.875rem; margin: 0 0 1.5rem; line-height: 1.5;">
              Cuenta vinculada correctamente: <strong style="color: #38bdf8;">Cuenta autorizada</strong>.<br/>
              Regresando al panel de campaña...
            </p>
            <div style="color: #64748b; font-size: 0.75rem; margin-bottom: 1.25rem;">Esta ventana se cerrará en <span id="countdown">3</span> segundos...</div>
            <button onclick="window.close()" style="background: #1e293b; color: #f8fafc; border: 1px solid #334155; padding: 0.5rem 1.25rem; border-radius: 0.5rem; cursor: pointer; font-size: 0.8125rem;">Cerrar ventana ahora</button>
          </div>
          <script>
            const authPayload = {
              type: 'GOOGLE_ADS_AUTH_SUCCESS',
              sessionId: '${sessionId}',
              user: ${JSON.stringify(userInfo ? {email: userInfo.email, name: userInfo.name, picture: userInfo.picture} : null).replace(/</g, "\\u003c")}
            };
            try {
              localStorage.setItem('gads_session_id', '${sessionId}');
              if (authPayload.user) {
                localStorage.setItem('gads_user_info', JSON.stringify(authPayload.user));
              }
            } catch(e) {}

            if (window.opener && !window.opener.closed) {
              window.opener.postMessage(authPayload, window.location.origin);
              let seconds = 3;
              const timer = setInterval(() => {
                seconds--;
                const el = document.getElementById('countdown');
                if (el) el.textContent = seconds;
                if (seconds <= 0) {
                  clearInterval(timer);
                  try { window.close(); } catch(e) {}
                }
              }, 1000);
            } else {
              window.location.href = '/oauth?auth=success';
            }
          </script>
        </body>
      </html>
    `);
  } catch (err: any) {
    return res.send(`
      <!DOCTYPE html>
      <html>
        <head><meta charset="utf-8"><title>Error al vincular</title></head>
        <body style="font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #f8fafc; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0;">
          <div style="background: #0f172a; padding: 2.5rem; border-radius: 1.25rem; border: 1px solid #7f1d1d; text-align: center; max-width: 440px;">
            <div style="font-size: 2.5rem; margin-bottom: 1rem;">⚠️</div>
            <h3 style="color: #ef4444; margin: 0 0 0.5rem; font-size: 1.25rem;">Fallo al Intercambiar Tokens</h3>
            <p style="color: #94a3b8; font-size: 0.875rem; margin-bottom: 1.5rem; line-height: 1.5;">No se pudo completar la autorización.</p>
            <script>
              if (window.opener && !window.opener.closed) {
                window.opener.postMessage({ type: 'GOOGLE_ADS_AUTH_ERROR', error: "No se pudo completar la autorización." }, window.location.origin);
              }
            </script>
          </div>
        </body>
      </html>
    `);
  }
};

app.get("/auth/callback", handleOAuthCallback);
app.get("/auth/callback/", handleOAuthCallback);

// Endpoint: Check active Google Ads session
app.get("/api/google-ads/session", (req, res) => {
  const session = getSessionFromRequest(req);
  if (!session) {
    return res.json({ authenticated: false, user: null });
  }
  return res.json({
    authenticated: true,
    sessionId: session.sessionId,
    user: session.userInfo || null,
  });
});

// Endpoint: Disconnect Google Ads session
app.post("/api/google-ads/disconnect", (req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: "/oauth", secure: true, sameSite: "lax" });
  return res.json({ success: true, message: "Sesión de Google Ads desconectada con éxito." });
});

// Endpoint: /api/google-ads/accounts - List accessible Google Ads accounts
export async function discoverAdvertisers(roots: string[], headers: Record<string,string>, target?: string) {
  const accounts = new Map<string, {customerId:string; id:string; name:string; resourceName:string; managers:string[]; direct:boolean}>();
  const add = (id:string, name:string, manager?:string) => {
    if (!/^\d{10}$/.test(id)) return;
    const entry = accounts.get(id) ?? {
      customerId:id, id:id.replace(/^(\d{3})(\d{3})(\d{4})$/, "$1-$2-$3"),
      name:"Cuenta Google Ads", resourceName:"customers/"+id, managers:[] as string[], direct:false
    };
    if (name) entry.name = name;
    if (!manager) entry.direct = true;
    else if (!entry.managers.includes(manager)) entry.managers.push(manager);
    accounts.set(id, entry);
  };
  const queue = [...new Set(roots.filter(r => /^customers\/\d{10}$/.test(r)))];
  async function worker() {
    while (queue.length) {
      const root = queue.shift()!.split("/")[1];
      let identified = false;
      try {
        let pageToken: string | undefined;
        do {
          const query = "SELECT customer_client.id, customer_client.manager, customer_client.descriptive_name, customer_client.status FROM customer_client" +
            (target ? " WHERE customer_client.id = " + target : "");
          const response = await fetch(`https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${root}/googleAds:search`, {
            method:"POST", headers:{...headers, "login-customer-id":root},
            body:JSON.stringify({query, pageToken}), signal:AbortSignal.timeout(8000)
          });
          const {ok,data} = await safeGoogleAdsJson(response);
          if (!ok) break;
          for (const row of data.results ?? []) {
            const client = row.customerClient;
            if (!client) continue;
            const id = String(client.id);
            if (id === root) identified = true;
            if (client.manager || (client.status && client.status !== "ENABLED")) continue;
            add(id, client.descriptiveName, id === root ? undefined : root);
          }
          pageToken = data.nextPageToken;
        } while (pageToken);
      } catch { /* Another direct account may still be accessible. */ }
      if (!identified && !target) add(root, "");
    }
  }
  await Promise.all(Array.from({length:Math.min(queue.length, 4)}, worker));
  return accounts;
}

export async function resolveAdvertiserCurrency(id:string, headers:Record<string,string>) {
  const direct = await fetchAccountCurrencyCode(id, headers);
  if (!direct.viaFallback) return direct;
  // Discover the access path using this OAuth session only. Never change the destination.
  const response = await fetch(`https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers:listAccessibleCustomers`, {headers});
  const {ok,data} = await safeGoogleAdsJson(response);
  if (!ok) return direct;
  const advertisers = await discoverAdvertisers(data.resourceNames ?? [], headers, id);
  for (const manager of advertisers.get(id)?.managers ?? []) {
    const lookup = await fetchAccountCurrencyCode(id, {...headers, "login-customer-id":manager});
    if (!lookup.viaFallback) {
      headers["login-customer-id"] = manager;
      return lookup;
    }
  }
  return direct;
}

app.get("/api/google-ads/accounts", async (req, res) => {
  const session = getSessionFromRequest(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      authenticated: false,
      error: "No se ha detectado una sesión activa de Google. Por favor, conéctate primero.",
    });
  }

  try {
    const accessToken = await getValidAccessToken(session, res);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };


    const gadsRes = await fetch(`https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers:listAccessibleCustomers`, {
      headers,
    });

    const { ok: gadsOk, status: gadsStatus, data: gadsData } = await safeGoogleAdsJson(gadsRes);
    if (!gadsOk) {
      const errorMsg =
        gadsData.error?.details?.[0]?.errors?.[0]?.message ||
        gadsData.error?.message ||
        "Error al consultar cuentas accesibles en Google Ads API.";
      return res.status(gadsStatus).json({
        success: false,
        authenticated: true,
        user: session.userInfo,
        error: errorMsg,
        googleError: gadsData.error,
        accounts: [],
      });
    }

    const resourceNames: string[] = gadsData.resourceNames || [];
    const advertisers = await discoverAdvertisers(resourceNames, headers);
    const accounts = Array.from(advertisers.values(), ({customerId,id,name,resourceName}) => ({customerId,id,name,resourceName}));

    return res.json({
      success: true,
      authenticated: true,
      user: session.userInfo,
      accounts,
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      authenticated: true,
      error: err.message || "Error al conectar con la API de Google Ads.",
    });
  }
});

// --- Traductor publish campaignData -> Google Ads API (etapa por etapa) ---
// Funciones puras a nivel de módulo para poder probar el mapeo con conteos
// reales sin llamar a Google.
export type PublishStage = {
  stage: "budget" | "campaign" | "campaignCriteria" | "adGroups" | "criteria" | "ads" | "assets" | "unknown";
  attempted: boolean;
  ok: boolean;
  created: number;
  failed: number;
  requestId?: string | null;
  error?: string;
};

// Servicio del plan (spec v3) -> etapa lógica del reporte.
const BULK_SERVICE_TO_STAGE: Record<string, PublishStage["stage"]> = {
  CampaignBudgetService: "budget",
  CampaignService: "campaign",
  CampaignCriterionService: "campaignCriteria",
  AdGroupService: "adGroups",
  AdGroupCriterionService: "criteria",
  AdGroupAdService: "ads",
  AssetService: "assets",
  CampaignAssetService: "assets",
};

const RESOURCE_VIEWS: Record<MutationRequest["service"], [string, string]> = {
  CampaignBudgetService: ["campaign_budget", "campaignBudget"],
  CampaignService: ["campaign", "campaign"],
  CampaignCriterionService: ["campaign_criterion", "campaignCriterion"],
  AdGroupService: ["ad_group", "adGroup"],
  AdGroupCriterionService: ["ad_group_criterion", "adGroupCriterion"],
  AdGroupAdService: ["ad_group_ad", "adGroupAd"],
  AssetService: ["asset", "asset"],
  CampaignAssetService: ["campaign_asset", "campaignAsset"],
};

async function verifyPublishedResources(
  customerId: string,
  headers: Record<string, string>,
  resources: Map<MutationRequest["service"], string[]>,
  campaignName: string,
): Promise<boolean> {
  const url = `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${customerId}/googleAds:search`;
  try {
    for (const [service, names] of resources) {
      const [view, jsonKey] = RESOURCE_VIEWS[service];
      const field = `${view}.resource_name`;
      const fields = view === "campaign" ? `${field}, campaign.name, campaign.status` : field;
      const unique = [...new Set(names)];
      for (let offset = 0; offset < unique.length; offset += 100) {
        const batch = unique.slice(offset, offset + 100);
        if (batch.some(name => !/^customers\/\d+\/[A-Za-z]+\/[\d~A-Z_]+$/.test(name))) return false;
        const query = `SELECT ${fields} FROM ${view} WHERE ${field} IN (${batch.map(name => `'${name}'`).join(", ")})`;
        const response = await fetch(url, { method: "POST", headers, body: JSON.stringify({ query }), signal: AbortSignal.timeout(8000) });
        const { ok, data } = await safeGoogleAdsJson(response);
        if (!ok) return false;
        const found = new Set((data?.results ?? []).map((row: Record<string, any>) => {
          const resource = row[jsonKey];
          if (view === "campaign" && (resource?.status !== "PAUSED" || resource?.name !== campaignName)) return null;
          return resource?.resourceName;
        }));
        if (batch.some(name => !found.has(name))) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

// Familia de errorCode -> etapa lógica. Sin match confiable: "unknown" (nunca se inventa).
const ERROR_FAMILY_TO_STAGE: Array<{ match: RegExp; stage: PublishStage["stage"] }> = [
  { match: /CAMPAIGNBUDGET|_BUDGET/i, stage: "budget" },
  { match: /CAMPAIGN_CRITERION|CAMPAIGNCRITERION/i, stage: "campaignCriteria" },
  { match: /CAMPAIGN(?!_CRITERION|CRITERION)/i, stage: "campaign" },
  { match: /ADGROUPCRITERION|AD_GROUP_CRITERION/i, stage: "criteria" },
  { match: /ADGROUPAD|AD_GROUP_AD/i, stage: "ads" },
  { match: /KEYWORD|CRITERION/i, stage: "criteria" },
  { match: /ADGROUP(?!AD|CRITERION)/i, stage: "adGroups" },
  { match: /\bAD[A-Z_]/i, stage: "ads" },
  { match: /ASSET/i, stage: "assets" },
];

function collectErrorCodes(data: any): string[] {
  const codes: string[] = [];
  try {
    const details = data?.error?.details || [];
    const walk = (o: any) => {
      if (!o || typeof o !== "object") return;
      for (const [k, v] of Object.entries(o)) {
        // Claves (ej: campaignError, adGroupAdError) y valores
        // (ej: CUSTOMER_NOT_ENABLED): la familia puede venir en cualquiera.
        if (typeof v === "string" && /error/i.test(k)) {
          codes.push(k);
          codes.push(v);
        } else if (typeof v === "object") walk(v);
      }
    };
    details.forEach(walk);
  } catch {}
  return codes;
}

function attributeStage(codes: string[]): PublishStage["stage"] | "unknown" {
  const joined = codes.join(" ");
  for (const { match, stage } of ERROR_FAMILY_TO_STAGE) {
    if (match.test(joined)) return stage;
  }
  return "unknown";
}

export function gadsErrorMsg(data: any, fallback: string): string {
  try {
    const details = data?.error?.details?.[0]?.errors || [];
    const msgs = details.map((e: any) => e.message).filter(Boolean);
    if (msgs.length > 0) return msgs.join(" | ");
  } catch {}
  return data?.error?.message || fallback;
}

// requestId de Google (viene en error.details[].requestId) para soporte.
export function gadsRequestId(data: any): string | null {
  try {
    const details = data?.error?.details || [];
    for (const d of details) {
      if (d?.requestId) return d.requestId;
      for (const e of d?.errors || []) {
        if (e?.requestId) return e.requestId;
      }
    }
  } catch {}
  return data?.error?.requestId || null;
}

// (Movidos a src/utils/googleAdsCompat.ts: parseCriterion, buildCriteriaOperations,
// buildAdOperations, buildAssetCreates — única fuente del mapeo)

// (buildAdOperations y buildAssetCreates también viven en googleAdsCompat.ts)

// Moneda real de la cuenta vía GAQL (para normalizar bids a la billable unit).
// Si falla, fallback USD registrado como corrección (no ciego).
async function fetchAccountCurrencyCode(
  customerId: string,
  headers: Record<string, string>
): Promise<{ currencyCode: string; viaFallback: boolean }> {
  try {
    const r = await fetch(
      `https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/customers/${customerId}/googleAds:search`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "SELECT customer.currency_code FROM customer LIMIT 1" }),
      }
    );
    const { ok, data } = await safeGoogleAdsJson(r);
    const code = data?.results?.[0]?.customer?.currencyCode;
    if (ok && code) return { currencyCode: String(code).toUpperCase(), viaFallback: false };
  } catch {}
  return { currencyCode: "USD", viaFallback: true };
}

// Endpoint: /api/google-ads/publish - Real Google Ads API Mutation in PAUSED status
app.post("/api/google-ads/publish", async (req, res) => {
  try {
    const session = getSessionFromRequest(req);
    if (!session) {
      return res.status(401).json({
        success: false,
        error: "Debes conectar tu cuenta de Google antes de publicar en Google Ads.",
      });
    }

    let { campaignData, customerId: rawCustomerId } = req.body;
    if (!campaignData || !campaignData.campaignName) {
      return res.status(400).json({
        success: false,
        error: "Faltan datos requeridos de la campaña para publicar.",
      });
    }

    if (!rawCustomerId) {
      return res.status(400).json({
        success: false,
        error: "Debes seleccionar o ingresar un ID de cuenta de Google Ads (Customer ID).",
      });
    }

    const cleanCustomerId = String(rawCustomerId).replace(/[^0-9]/g, "");
    if (cleanCustomerId.length !== 10) {
      return res.status(400).json({
        success: false,
        error: `El Customer ID "${rawCustomerId}" no tiene el formato numérico válido de Google Ads (ej: 123-456-7890).`,
      });
    }

    const accessToken = await getValidAccessToken(session, res);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    };

    // 0. Spec v3 como única fuente: currency real -> cfg -> bridge -> preflight.
    // Nada se muta antes de que runPreflight declare publishable.
    const currencyLookup = await resolveAdvertiserCurrency(cleanCustomerId, headers);
    if (currencyLookup.viaFallback) {
      return res.status(422).json({ success: false, error: "No se pudo verificar la moneda real de la cuenta de Google Ads. No se publicó nada." });
    }
    const currencyCode = currencyLookup.currencyCode;
    const unitMicros = resolveBillableUnitMicros(currencyCode);
    const preflightNotes: Array<{ area: string; field: string; before: string; after: string; reason: string }> = [];
    if (currencyLookup.viaFallback) {
      preflightNotes.push({
        area: "account",
        field: "currencyCode",
        before: "GAQL fallido",
        after: "USD (fallback)",
        reason: "No se pudo leer la moneda: default registrado, no ciego",
      });
    }
    const specCfg = {
      ...DEFAULT_SPEC_CONFIG,
      money: { billableUnitMicros: unitMicros, defaultAdGroupBidMicros: unitMicros },
    };
    // Resolve target names against Google's own catalogue. Never silently target the world.
    const targetNames: string[] = [...new Set<string>((Array.isArray(campaignData.settings?.targetLocations)
      ? campaignData.settings.targetLocations : []).map((v: unknown) => String(v).trim()).filter(Boolean))];
    if (!targetNames.length) return res.status(422).json({ success: false, error: "Faltan ubicaciones objetivo. No se publicó nada." });
    const resolvedLocations: Array<{geoTargetConstantResourceName: string; negative: boolean}> = [];
    for (const name of targetNames) {
      const r = await fetch(`https://googleads.googleapis.com/${GOOGLE_ADS_API_VERSION}/geoTargetConstants:suggest`, {
        method: "POST", headers, body: JSON.stringify({ locale: "es", locationNames: { names: [name] } }),
      });
      const lookup = await safeGoogleAdsJson(r);
      const normalize = (v: unknown) => String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase();
      const wanted = normalize(name);
      const matches = (lookup.data?.geoTargetConstantSuggestions || [])
        .map((s: any) => s.geoTargetConstant)
        .filter((g: any) => g?.status === "ENABLED" &&
          [g.name, g.canonicalName].some(v => normalize(v) === wanted));
      const ids = [...new Set<string>(matches.map((g: any) => String(g.resourceName)).filter((v: string) => /^geoTargetConstants\/\d+$/.test(v)))];
      if (!lookup.ok || ids.length !== 1) {
        return res.status(422).json({ success: false, error: `Ubicación no resuelta de forma inequívoca: ${name}. Selecciona el nombre oficial de Google Ads.`, googleError: lookup.data?.error || null });
      }
      if (!resolvedLocations.some(x => x.geoTargetConstantResourceName === ids[0]))
        resolvedLocations.push({ geoTargetConstantResourceName: ids[0], negative: false });
    }
    campaignData = { ...campaignData, settings: { ...campaignData.settings, resolvedLocations } };
    const genSpec = toGenerationSpec(campaignData, {
      customerId: cleanCustomerId,
      currencyCode,
      // Fallback para campañas generadas antes del stamp de website en generate-campaign
      website: (req.body as any)?.website || campaignData?.website,
    });
    const pre = runPreflight(genSpec, specCfg);

    const toCompatCorrection = (i: ValidationIssue) => ({
      area: i.field,
      field: i.rule,
      before: i.before ?? "",
      after: i.after ?? "",
      reason: `${i.errorCode} [${i.tier}/${i.errorClass}]`,
    });
    const toCompatOmission = (o: OmittedItem) => ({
      area: o.kind,
      item: o.ref,
      reason: `${o.reason} (${o.errorCode})`,
    });
    const correctionsApplied = [...preflightNotes, ...pre.correctionsApplied.map(toCompatCorrection)];
    const omittedItems = pre.omittedItems.map(toCompatOmission);

    if (!pre.publishable || !pre.plan) {
      // TRACE TEMPORAL de debugging (quitar tras identificar la causa):
      // input/output de preflight SOLO para el grupo STAG_CupoDolar_Transaccional.
      // Sin tokens, sin customerId completo, sin datos OAuth.
      const TRACE_MATCH = "cupodolar";
      const maskedCustomerId = `******${cleanCustomerId.slice(-4)}`;
      const srcGroups = Array.isArray(campaignData?.adGroups) ? campaignData.adGroups : [];
      const matchedInput = srcGroups.filter((g: any) =>
        String(g?.name || "").toLowerCase().includes(TRACE_MATCH)
      );
      const matchedOutput = pre.normalizedSpec.adGroups.filter((g: any) =>
        String(g?.adGroup?.name || "").toLowerCase().includes(TRACE_MATCH)
      );
      const debugPreflightTrace = {
        note: "TRACE TEMPORAL - remover tras el diagnóstico",
        customerIdMasked: maskedCustomerId,
        websitePresent: Boolean(campaignData?.website),
        matchedGroups: matchedInput.map((g: any) => {
          const out = matchedOutput.find(
            (o: any) => o?.adGroup?.name === g?.name
          );
          const inKw = Array.isArray(g?.keywords) ? g.keywords : [];
          const inNeg = Array.isArray(g?.negatives) ? g.negatives : [];
          const inAds = Array.isArray(g?.ads) ? g.ads : [];
          return {
            name: g?.name,
            input: {
              keywords: inKw,
              negatives: inNeg,
              ads: inAds.map((a: any) => ({
                headlines: a?.headlines,
                descriptions: a?.descriptions,
                path1: a?.path1,
                path2: a?.path2,
              })),
              headlinesCount: inAds.map((a: any) => (Array.isArray(a?.headlines) ? a.headlines.length : 0)),
              descriptionsCount: inAds.map((a: any) => (Array.isArray(a?.descriptions) ? a.descriptions.length : 0)),
              website: campaignData?.website || null,
            },
            preflight: {
              sobrevive: Boolean(out),
              keywordsIn: inKw.length + inNeg.length,
              keywordsOut: out ? out.keywords.length : 0,
              keywordsSurviving: out ? out.keywords.map((k: any) => `${k.negative ? "-" : ""}[${k.matchType}] ${k.text}`) : [],
              adsIn: inAds.length,
              adsOut: out ? out.ads.length : 0,
            },
            omittedItems: pre.omittedItems.filter(
              (o: any) =>
                String(o?.ref || "").toLowerCase().includes(TRACE_MATCH) ||
                String(o?.ref || "") === g?.name
            ),
          };
        }),
        availableGroups: srcGroups.map((g: any) => g?.name),
        blockingIssues: pre.blockingIssues,
      };
      return res.status(422).json({
        success: false,
        partialSuccess: false,
        publishable: false,
        blockingIssues: pre.blockingIssues,
        correctionsApplied,
        omittedItems,
        debugPreflightTrace,
        error: `Preflight bloqueó el publish: ${pre.blockingIssues.map((b) => `${b.field}: ${b.errorCode}`).join(" | ") || "estructura no publicable"}`,
        customerId: cleanCustomerId,
        stages: [],
      });
    }

    const substantiveOmissions = pre.omittedItems.filter(o => o.errorCode !== "DistinctError.DUPLICATE_ELEMENT");
    if (substantiveOmissions.length) {
      return res.status(422).json({ success: false, partialSuccess: false, publishable: false,
        error: "La campaña contiene elementos incompatibles. Corrígelos antes de publicar.", correctionsApplied, omittedItems, stages: [] });
    }
    const bulk = toBulkMutateRequest(pre.plan);
    // validateOnly: SOLO flag de prueba/debug (?validateOnly=true). Respuesta
    // DEBUG separada; jamás mezclada con la forma normal de publish.
    const isValidateOnly = req.query.validateOnly === "true";

    // Ejecutor bulk: un solo POST googleAds:mutate, partialFailure:false.
    async function postBulk(validateOnly: boolean) {
      const body: Record<string, unknown> = {
        mutateOperations: bulk.mutateOperations,
        partialFailure: false,
      };
      if (validateOnly) body.validateOnly = true;
      const r = await fetch(`https://googleads.googleapis.com${bulk.restPath}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return safeGoogleAdsJson(r);
    }

    const LOGICAL_ORDER: PublishStage["stage"][] = [
      "budget",
      "campaign",
      "campaignCriteria",
      "adGroups",
      "criteria",
      "ads",
      "assets",
    ];
    const stageOfOp = (i: number): PublishStage["stage"] => BULK_SERVICE_TO_STAGE[bulk.opServices[i]];
    const opCountOf = (st: PublishStage["stage"]) =>
      bulk.opServices.filter((s) => BULK_SERVICE_TO_STAGE[s] === st).length;

    // (Mutates secuenciales budget/campaign reemplazados por el bulk único más abajo)

    // Ejecución bulk única (reemplaza etapas secuenciales 1-6)
    const validation = await postBulk(true);
    if (!isValidateOnly && !validation.ok) {
      return res.status(422).json({ success: false, partialSuccess: false, publishable: false,
        error: gadsErrorMsg(validation.data, "Google Ads rechazó la validación previa; no se publicó nada."),
        googleError: validation.data?.error || null, requestId: gadsRequestId(validation.data),
        correctionsApplied, omittedItems, stages: [] });
    }
    let mutation;
    try {
      mutation = isValidateOnly ? validation : await postBulk(false);
    } catch {
      return res.status(502).json({ success: false, verificationPending: true,
        error: "Se perdió la conexión durante la publicación. Revisa la cuenta por nombre de campaña antes de reintentar." });
    }
    const { ok: bulkOk, status: bulkStatus, data: bulkData } = mutation;
    if (!isValidateOnly && (bulkStatus >= 500 || bulkStatus === 408)) {
      return res.status(502).json({ success: false, verificationPending: true, requestId: gadsRequestId(bulkData),
        error: "Google Ads no confirmó el resultado. Revisa la cuenta por nombre de campaña antes de reintentar." });
    }
    const bulkRequestId = gadsRequestId(bulkData);
    console.log("[Google Ads] bulk mutate:", JSON.stringify({ ops: bulk.mutateOperations.length, ok: bulkOk, status: bulkStatus }));

    // validateOnly: respuesta DEBUG separada. Nunca la forma normal de publish.
    if (isValidateOnly) {
      return res.status(bulkOk ? 200 : 422).json({
        validateOnly: true,
        success: bulkOk,
        publishable: bulkOk,
        error: bulkOk ? undefined : gadsErrorMsg(bulkData, "Google Ads rechazó la validación."),
        customerId: cleanCustomerId,
        currencyCode,
        operationsSent: bulk.mutateOperations.length,
        opServices: bulk.opServices,
        googleOk: bulkOk,
        googleStatus: bulkStatus,
        googleError: (bulkData as any)?.error || null,
        requestId: bulkRequestId,
        correctionsApplied,
        omittedItems,
      });
    }

    const responses: any[] =
      (bulkData as any)?.mutateOperationResponses || (bulkData as any)?.results || [];

    if (bulkOk) {
      const createdByStage: Record<string, number> = {};
      const resourcesByStage: Record<string, string[]> = {};
      const resourcesByService = new Map<MutationRequest["service"], string[]>();
      responses.forEach((r: any, i: number) => {
        const st = stageOfOp(i);
        createdByStage[st] = (createdByStage[st] || 0) + 1;
        const rn = r?.resourceName || Object.values(r || {}).map((v: any) => v?.resourceName)
          .find((v: any) => typeof v === "string" && v.startsWith("customers/"));
        if (rn) {
          (resourcesByStage[st] = resourcesByStage[st] || []).push(String(rn));
          const service = bulk.opServices[i];
          const names = resourcesByService.get(service) ?? [];
          names.push(rn);
          resourcesByService.set(service, names);
        }
      });
      const stages: PublishStage[] = LOGICAL_ORDER.map((st) => {
        const attempted = opCountOf(st);
        return { stage: st, attempted: attempted > 0, ok: true, created: createdByStage[st] || 0, failed: 0 };
      });
      const campaignRn = (resourcesByStage["campaign"] || [])[0] || "";
      const campaignId = campaignRn.split("/").pop() || "";
      const budgetRn = (resourcesByStage["budget"] || [])[0] || "";
      const campaignName = pre.normalizedSpec.campaign.name;
      const verifiedResponse = responses.length === bulk.mutateOperations.length && Boolean(campaignId) &&
        LOGICAL_ORDER.every(st => (resourcesByStage[st] || []).length === opCountOf(st));
      if (!verifiedResponse) return res.status(502).json({
        success: false, partialSuccess: true, verificationPending: true, campaignId,
        error: "Google respondió OK, pero no confirmó todos los recursos. Revisa la cuenta antes de reintentar.",
        stages, correctionsApplied, omittedItems
      });
      if (!(await verifyPublishedResources(cleanCustomerId, headers, resourcesByService, campaignName))) {
        return res.status(502).json({
          success: false, partialSuccess: true, verificationPending: true, campaignId,
          error: "Google Ads recibió la publicación, pero la lectura posterior no confirmó todos los recursos. Revisa la campaña antes de reintentar.",
          stages, correctionsApplied, omittedItems,
        });
      }
      return res.json({
        success: true,
        partialSuccess: false,
        publishable: true,
        blockingIssues: [],
        failedStage: null,
        requestId: null,
        status: "PAUSED",
        bidding: "MANUAL_CPC",
        customerId: cleanCustomerId,
        campaignName,
        campaignResourceName: campaignRn,
        campaignId,
        budgetResourceName: budgetRn,
        adGroupsCount: createdByStage["adGroups"] || 0,
        message: `¡Campaña "${campaignName}" publicada con éxito en Google Ads en estado PAUSED!`,
        googleAdsUrl: campaignId ? `https://ads.google.com/aw/campaigns?campaignId=${campaignId}` : null,
        timestamp: new Date().toISOString(),
        correctionsApplied,
        omittedItems,
        stages,
      });
    }

    // partialFailure:false => rollback atómico: nada persistió.
    const bulkErrors: any[] = (bulkData as any)?.error?.details?.[0]?.errors || [];
    const grouped = new Map<string, string[]>();
    for (const e of bulkErrors) {
      const codes: string[] = [];
      for (const [k, v] of Object.entries((e as any)?.errorCode || {})) {
        codes.push(k);
        if (typeof v === "string") codes.push(v);
      }
      const st = codes.length > 0 ? attributeStage(codes) : "unknown";
      const arr = grouped.get(st) || [];
      if ((e as any)?.message) arr.push(String((e as any).message));
      grouped.set(st, arr);
    }
    if (grouped.size === 0) {
      grouped.set("unknown", [(bulkData as any)?.error?.message || "Error desconocido de Google Ads"]);
    }
    const stages: PublishStage[] = LOGICAL_ORDER.filter((st) => opCountOf(st) > 0).map((st) => {
      const msgs = grouped.get(st) || [];
      return {
        stage: st,
        attempted: true,
        ok: false,
        created: 0,
        failed: opCountOf(st),
        requestId: bulkRequestId,
        error: msgs.length > 0 ? msgs.join(" | ") : "No persistido (rollback atómico, partialFailure:false)",
      };
    });
    if (grouped.has("unknown")) {
      const msgs = grouped.get("unknown")!;
      stages.push({
        stage: "unknown",
        attempted: true,
        ok: false,
        created: 0,
        failed: msgs.length,
        requestId: bulkRequestId,
        error: msgs.join(" | "),
      });
    }
    const failedStage = (LOGICAL_ORDER.find((st) => grouped.has(st)) || "unknown") as PublishStage["stage"];
    const firstMsgs = grouped.get(failedStage) || [];
    return res.status(bulkStatus).json({
      success: false,
      partialSuccess: false,
      publishable: true,
      blockingIssues: [],
      failedStage,
      requestId: bulkRequestId,
      error: `Google Ads rechazó el bulk mutate: ${firstMsgs.join(" | ") || (bulkData as any)?.error?.message || "error desconocido"}`,
      googleDetails: (bulkData as any)?.error || null,
      customerId: cleanCustomerId,
      operationsSent: bulk.mutateOperations.length,
      opServices: bulk.opServices,
      correctionsApplied,
      omittedItems,
      stages,
    });
  } catch (err: any) {
    console.error("Error publishing campaign to Google Ads:", err);
    return res.status(500).json({
      success: false,
      partialSuccess: false,
      failedStage: null,
      requestId: null,
      error: err.message || "Error al procesar la publicación en Google Ads.",
    });
  }
});

async function startServer() {
  if (process.env.VERCEL) {
    return;
  }
  if (process.env.NODE_ENV !== "production") {
    // Lazy-load vite solo en dev local: import estático revienta el bundle serverless de Vercel (FUNCTION_INVOCATION_FAILED)
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Google Ads Strategist Server running at http://0.0.0.0:${PORT}`);
  });
}

if (!process.env.VERCEL && process.env.OAUTH_LOCAL_SERVER === "true") {
  startServer();
}

export { app };
export default app;
