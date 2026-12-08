import crypto from 'crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { parseModelJson } from './validator';

export type QuestionIntentCategory =
  | 'PRICING'
  | 'AVAILABILITY'
  | 'DELIVERY_OR_SHIPPING'
  | 'PRODUCT_SPECIFICATION'
  | 'SERVICE_SCOPE'
  | 'POLICY_OR_TERMS'
  | 'CUSTOM_ORDER'
  | 'DISCOUNT_OR_COMMISSION'
  | 'TIMELINE_OR_DEADLINE'
  | 'PORTFOLIO_OR_CREDENTIALS'
  | 'GENERAL_INQUIRY';

export interface ExtractedEntities {
  productsOrServices: string[];
  quantities: Array<{ item?: string; value: number | string; unit?: string }>;
  pricesOrBudgets: Array<{ amount: number | string; currency?: string; raw: string }>;
  datesOrTimelines: string[];
  constraints: string[];
}

export interface ExtractedQuestion {
  id: string; // e.g. "q_1", "q_2"
  questionText: string;
  normalizedQuestion: string;
  intentCategory: QuestionIntentCategory;
  entities: ExtractedEntities;
  missingInformation: string[];
  contextFromHistory?: string;
  rawFragment: string;
}

export interface StructuredMessageAnalysis {
  senderGoal: string;
  inquiryType: 'SINGLE_QUESTION' | 'MULTI_QUESTION' | 'STATEMENT' | 'ACTION_REQUEST';
  extractedQuestions: ExtractedQuestion[];
  overallEntities: {
    productsOrServices: string[];
    quantities: string[];
    monetaryValues: string[];
    datesAndDeadlines: string[];
    technicalOrSpecificConstraints: string[];
  };
  missingDetails: string[];
  urgencyLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  sentiment: 'POSITIVE' | 'NEUTRAL' | 'FRUSTRATED' | 'CURIOUS';
  confidenceScore: number;
  isUnderstood: boolean;
  modelUsed?: string;
  parseMethod: 'LLM_SCHEMA' | 'FALLBACK_HEURISTIC' | 'MOCK';
  isCustomerCorrection?: boolean;
  correctionDetails?: {
    originalConcept?: string;
    correctedConcept?: string;
    rawCorrectionText?: string;
  };
}

export interface UnderstandMessageInput {
  latestMessage: string;
  conversationHistory?: Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
  companyContext?: {
    companyId?: string;
    name?: string;
    industry?: string;
    servicesOffered?: string[];
  };
  customInstructions?: string;
}

// Global mock injection for automated tests
const g = globalThis as unknown as {
  __understandingMockHandler?: ((input: UnderstandMessageInput) => Promise<StructuredMessageAnalysis | null> | StructuredMessageAnalysis | null) | null;
};

// In-memory memoization cache to eliminate redundant model calls and optimize token usage
interface CachedUnderstanding {
  analysis: StructuredMessageAnalysis;
  timestamp: number;
}
const understandingCache = new Map<string, CachedUnderstanding>();
const CACHE_TTL_MS = 60 * 1000; // 60 seconds TTL

export function clearUnderstandingCache(): void {
  understandingCache.clear();
}

/**
 * Computes a collision-resistant memoization cache key incorporating
 * the companyId, trimmed latest message, and a SHA-256 hash digest of
 * the full conversation history. This guarantees that different conversation
 * contexts never collide even if the latest inquiry text is identical.
 */
export function computeUnderstandingCacheKey(input: UnderstandMessageInput): string {
  const companyId = input.companyContext?.companyId || 'default';
  const msg = (input.latestMessage || '').trim();
  const historyDigest = (input.conversationHistory || [])
    .map((h) => `${h.sender}:${(h.text || '').trim()}`)
    .join('|');
  const historyHash = crypto.createHash('sha256').update(historyDigest).digest('hex').slice(0, 16);
  return `${companyId}:${msg}:${historyHash}`;
}

/**
 * Invalidates cached message understandings for a specific company
 * when company knowledge, policies, or instructions are modified.
 */
export function invalidateCompanyUnderstandingCache(companyId: string): void {
  if (!companyId) return;
  const prefix = `${companyId}:`;
  for (const key of understandingCache.keys()) {
    if (key.startsWith(prefix)) {
      understandingCache.delete(key);
    }
  }
}

export const UNDERSTANDING_TIMEOUT_MS = 15000;

async function withTimeout<T>(
  promise: Promise<T>,
  ms: number = UNDERSTANDING_TIMEOUT_MS,
  opName: string = 'Message Understanding'
): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${opName} timed out after ${ms}ms`));
    }, ms);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer!);
  }
}

export function setUnderstandingMockHandler(
  handler: ((input: UnderstandMessageInput) => Promise<StructuredMessageAnalysis | null> | StructuredMessageAnalysis | null) | null
): void {
  g.__understandingMockHandler = handler;
}

export function clearUnderstandingMockHandler(): void {
  g.__understandingMockHandler = null;
}

function getGeminiClient(): GoogleGenerativeAI | null {
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey || apiKey.trim() === '' || apiKey === 'your_gemini_api_key_here') {
    return null;
  }
  return new GoogleGenerativeAI(apiKey.trim());
}

/**
 * Normalizes question strings by stripping excess whitespace and punctuation artifacts.
 */
export function normalizeQuestionText(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Normalizes common informal internet slang, SMS shorthands, and typos
 * into standard inquiry vocabulary for robust entity and intent extraction.
 */
export function normalizeInformalText(text: string): string {
  if (!text) return '';
  let normalized = text;

  // Common shorthands and SMS slang
  normalized = normalized.replace(/\b(?:plz|pls)\b/gi, 'please');
  normalized = normalized.replace(/\b(?:u)\b/gi, 'you');
  normalized = normalized.replace(/\b(?:ur)\b/gi, 'your');
  normalized = normalized.replace(/\b(?:r)\b/gi, 'are');
  normalized = normalized.replace(/\b(?:wanna|wana)\b/gi, 'want to');
  normalized = normalized.replace(/\b(?:gonna)\b/gi, 'going to');
  normalized = normalized.replace(/\b(?:wud|wd)\b/gi, 'would');
  normalized = normalized.replace(/\b(?:cud|cd)\b/gi, 'could');
  normalized = normalized.replace(/\b(?:shud|sd)\b/gi, 'should');
  normalized = normalized.replace(/\b(?:wat|wats|wht)\b/gi, 'what');
  normalized = normalized.replace(/\b(?:wen)\b/gi, 'when');
  normalized = normalized.replace(/\b(?:wer|wher)\b/gi, 'where');
  normalized = normalized.replace(/\b(?:bout|abt)\b/gi, 'about');
  normalized = normalized.replace(/\b(?:bcoz|bcuz|cuz|bcz)\b/gi, 'because');
  normalized = normalized.replace(/\b(?:thru)\b/gi, 'through');
  normalized = normalized.replace(/\b(?:thx|tks|ty)\b/gi, 'thanks');
  normalized = normalized.replace(/\b(?:asap)\b/gi, 'as soon as possible');
  normalized = normalized.replace(/\b(?:tmrw|2mrw)\b/gi, 'tomorrow');
  normalized = normalized.replace(/\b(?:approx)\b/gi, 'approximately');
  normalized = normalized.replace(/\b(?:info)\b/gi, 'information');
  normalized = normalized.replace(/\b(?:specs?)\b/gi, 'specifications');
  normalized = normalized.replace(/\b(?:reqs?)\b/gi, 'requirements');
  normalized = normalized.replace(/\b(?:biz)\b/gi, 'business');
  normalized = normalized.replace(/\b(?:mgmt)\b/gi, 'management');
  normalized = normalized.replace(/\b(?:msgs?)\b/gi, 'message');
  normalized = normalized.replace(/\b(?:docs?)\b/gi, 'documents');
  normalized = normalized.replace(/\b(?:infra)\b/gi, 'infrastructure');
  normalized = normalized.replace(/\b(?:auth)\b/gi, 'authorization');

  // Slang typo patterns and misspellings
  normalized = normalized.replace(/\b(?:want\s+to|wanna)\s+no\b/gi, 'want to know');
  normalized = normalized.replace(/\b(?:let\s+me)\s+no\b/gi, 'let me know');
  normalized = normalized.replace(/\b(?:howmuch)\b/gi, 'how much');
  normalized = normalized.replace(/\b(?:delivr|delivry|delvery|dlvry|deliery)\b/gi, 'delivery');
  normalized = normalized.replace(/\b(?:prce|prcing|prizing)\b/gi, 'pricing');
  normalized = normalized.replace(/\b(?:availabl|availibility|availablity|avialable)\b/gi, 'availability');
  normalized = normalized.replace(/\b(?:discnt|discnts|dicount|dicsount)\b/gi, 'discount');
  normalized = normalized.replace(/\b(?:turnarnd|turnaroun|trnarnd)\b/gi, 'turnaround');
  normalized = normalized.replace(/\b(?:timings|timing)\b/gi, 'hours');
  normalized = normalized.replace(/\b(?:glutn|glutenfree|glutan)\b/gi, 'gluten-free');
  normalized = normalized.replace(/\b(?:eggles|egless)\b/gi, 'eggless');
  normalized = normalized.replace(/\b(?:advnc|advans|depost|deposite)\b/gi, 'deposit');
  normalized = normalized.replace(/\b(?:schedul|shedule|skedule)\b/gi, 'schedule');
  normalized = normalized.replace(/\b(?:reccomend|recomended|recomend)\b/gi, 'recommend');
  normalized = normalized.replace(/\b(?:colab|collab|colborate)\b/gi, 'collaborate');
  normalized = normalized.replace(/\b(?:archtecture|archtect)\b/gi, 'architecture');
  normalized = normalized.replace(/\b(?:impliment|implimentation)\b/gi, 'implement');
  normalized = normalized.replace(/\b(?:integrat|integret)\b/gi, 'integrate');
  normalized = normalized.replace(/\b(?:timline|time-line)\b/gi, 'timeline');
  normalized = normalized.replace(/\b(?:qoute|quot|quatation)\b/gi, 'quote');
  normalized = normalized.replace(/\b(?:qustion|qstn|qns)\b/gi, 'question');
  normalized = normalized.replace(/\b(?:comission|commison|commision)\b/gi, 'commission');
  normalized = normalized.replace(/\b(?:cancle|cancled|cancl)\b/gi, 'cancel');
  normalized = normalized.replace(/\b(?:wether|wheather)\b/gi, 'whether');
  normalized = normalized.replace(/\b(?:wich)\b/gi, 'which');
  normalized = normalized.replace(/\b(?:guarntee|garantee|guarentee)\b/gi, 'guarantee');
  normalized = normalized.replace(/\b(?:maintanence|maintanance|maintainance)\b/gi, 'maintenance');
  normalized = normalized.replace(/\b(?:customiz|customise|custmize)\b/gi, 'customize');
  normalized = normalized.replace(/\b(?:licens|lisence)\b/gi, 'license');

  return normalized;
}

/**
 * Extracts entities, quantities, currency values, dates, and constraints from text.
 */
export function extractEntitiesRegex(text: string): ExtractedEntities {
  const productsOrServices: string[] = [];
  const quantities: Array<{ item?: string; value: number | string; unit?: string }> = [];
  const pricesOrBudgets: Array<{ amount: number | string; currency?: string; raw: string }> = [];
  const datesOrTimelines: string[] = [];
  const constraints: string[] = [];

  const normalized = normalizeInformalText(text);

  // Products and Services
  const productRegex = /\b(?:artisan\s+)?(?:chocolate\s+truffle\s+cake|chocolate\s+cake|custom\s+cake|sponge\s+cake|cupcakes?|wedding\s+cake|pastr(?:y|ies)|red\s+velvet|vanilla\s+bean|sourdough\s+bread|croissants?|custom\s+software|web\s+applications?|mobile\s+app|api\s+integrations?|cloud\s+architecture|cloud\s+migration|microservices|consulting|contract\s+review|compliance\s+audit|litigation|trademark|patent|eggless\s+(?:sponge\s+)?cake|eggless\s+option|cakes?)\b/gi;
  let pMatch: RegExpExecArray | null;
  while ((pMatch = productRegex.exec(normalized)) !== null) {
    const prod = pMatch[0].trim().toLowerCase();
    if (!productsOrServices.includes(prod)) {
      productsOrServices.push(prod);
    }
  }

  // Quantities (e.g. 1kg, 2 kg, 5 pieces, 100 users, 3 days, 2 weeks, 50 guests)
  const qtyRegex = /\b(\d+(?:\.\d+)?)\s*(kg|kilo|kilos|kilogram|kilograms|gm|grams|pcs|pieces|box|boxes|users|seats|guests|hours|hrs|days|weeks|months|pages|screens)?\b/gi;
  let qtyMatch: RegExpExecArray | null;
  while ((qtyMatch = qtyRegex.exec(normalized)) !== null) {
    const rawVal = qtyMatch[1];
    let unit = qtyMatch[2] ? qtyMatch[2].toLowerCase() : undefined;
    if (unit) {
      if (['kilo', 'kilos', 'kilogram', 'kilograms', 'kg'].includes(unit)) unit = 'kg';
      else if (['gram', 'grams', 'gm', 'gms'].includes(unit)) unit = 'gm';
    }
    if (unit || Number(rawVal) > 0) {
      quantities.push({
        value: Number(rawVal),
        unit,
      });
    }
  }

  // Word quantities (e.g. one kg, two boxes, three guests)
  const wordNumMap: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    twenty: 20, thirty: 30, forty: 40, fifty: 50, hundred: 100
  };
  const wordQtyRegex = /\b(one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|hundred)\s*(kg|kilo|kilos|kilogram|kilograms|gm|grams|pcs|pieces|box|boxes|users|seats|guests|hours|days|weeks|months|pages)?\b/gi;
  let wMatch: RegExpExecArray | null;
  while ((wMatch = wordQtyRegex.exec(normalized)) !== null) {
    const word = wMatch[1].toLowerCase();
    let unit = wMatch[2] ? wMatch[2].toLowerCase() : undefined;
    if (unit) {
      if (['kilo', 'kilos', 'kilogram', 'kilograms', 'kg'].includes(unit)) unit = 'kg';
      else if (['gram', 'grams', 'gm', 'gms'].includes(unit)) unit = 'gm';
    }
    const num = wordNumMap[word];
    if (num && !quantities.some((q) => q.value === num && q.unit === unit)) {
      quantities.push({ value: num, unit });
    }
  }

  // Prices / Budgets (₹, $, €, Rs., INR, USD, etc.)
  const priceRegex = /(?:[\$€£₹]|(?:rs\.?|inr|usd|eur)\s*)(\d+(?:,\d+)*(?:\.\d+)?)\s*(?:k|thousand|lakh|crore)?/gi;
  let priceMatch: RegExpExecArray | null;
  while ((priceMatch = priceRegex.exec(normalized)) !== null) {
    pricesOrBudgets.push({
      amount: priceMatch[1].replace(/,/g, ''),
      raw: priceMatch[0],
    });
  }

  // Dates and Timelines (tomorrow, today, next week, by Friday, within X days, November 28th, Saturday, November 28th)
  const dateRegex = /\b(?:tomorrow|today|tonight|next\s+week|this\s+weekend|by\s+[a-z]+|within\s+\d+\s*(?:days|weeks|hours)|in\s+\d+\s*(?:days|weeks)|end\s+of\s+month|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:,?\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2}(?:st|nd|rd|th)?)?)\b/gi;
  let dateMatch: RegExpExecArray | null;
  while ((dateMatch = dateRegex.exec(normalized)) !== null) {
    datesOrTimelines.push(dateMatch[0].trim());
  }

  // Constraints (e.g., eggless, vegan, gluten-free, urgent, NDA required, remote, on-site, cash on delivery, SOC 2, SLA)
  const constraintRegex = /\b(eggless|vegan|plant[\s-]based|dairy[\s-]free|gluten[\s-]free|celiac(?:[\s-]safe)?|wheat[\s-]free|sugar[\s-]free|nut[\s-]free|peanut[\s-]free|organic|urgent|asap|remote|on[\s-]site|nda|custom|eco[\s-]friendly|halal|kosher|delivery\s+included|rush\s+order|equity(?:\s+grant)?|revenue\s+share|rev[\s-]share|cash\s+refund|deposit|down\s+payment|advance\s+payment|soc[\s-]?2|iso[\s-]?27001|hipaa|gdpr|multi[\s-]tenant|on[\s-]prem(?:ise)?|dedicated|24\/7|sla|disaster[\s-]recovery|sso|saml)\b/gi;
  let cMatch: RegExpExecArray | null;
  while ((cMatch = constraintRegex.exec(normalized)) !== null) {
    if (!constraints.includes(cMatch[1].toLowerCase())) {
      constraints.push(cMatch[1].toLowerCase());
    }
  }

  return {
    productsOrServices,
    quantities,
    pricesOrBudgets,
    datesOrTimelines,
    constraints,
  };
}

/**
 * Heuristically classifies intent category based on question phrasing and keyword cues.
 */
export function classifyQuestionIntent(text: string): QuestionIntentCategory {
  const lower = text.toLowerCase();

  // Specific compound shipping/delivery pricing queries (rates for delivery, shipping cost, delivery fee)
  if (/\b(?:rates?\s+for\s+(?:delivery|shipping|dispatch)|delivery\s+(?:rate|rates|cost|fee|charges?)|shipping\s+(?:rate|rates|cost|fee|charges?))\b/i.test(lower)) {
    return 'DELIVERY_OR_SHIPPING';
  }

  if (/\b(discount|concession|negotiat|best\s+price|commission|referral\s+fee|promo|coupon|equity|rev\s*share|revenue\s*share|profit\s*share)\b/i.test(lower)) {
    return 'DISCOUNT_OR_COMMISSION';
  }
  if (/\b(policy|refund|cancellation|cancel|terms|warranty|guarantee|sla|contract|deposit|advance|down\s*payment|retainer)\b/i.test(lower)) {
    return 'POLICY_OR_TERMS';
  }
  if (/\b(price|pricing|cost|how\s+much|rate|charge|quote|fee|expensive|budget|howmuch|prce|prcing)\b/i.test(lower)) {
    return 'PRICING';
  }
  if (/\b(deliver|delivery|shipping|ship|courier|dispatch|pickup|pick\s+up|pincode|address|location|delivry|delivr)\b/i.test(lower)) {
    return 'DELIVERY_OR_SHIPPING';
  }
  if (/\b(available|in\s+stock|slot|slots|open|booking|reserve|schedule|table)\b/i.test(lower)) {
    return 'AVAILABILITY';
  }
  if (/\b(timeline|how\s+long|when|turnaround|deadline|delivery\s+time|lead\s+time|duration|turnarnd|speed)\b/i.test(lower)) {
    return 'TIMELINE_OR_DEADLINE';
  }
  if (/\b(vegan|gluten|celiac|plant[\s-]based|dairy[\s-]free|eggless|sugar[\s-]free|nut[\s-]free|peanut[\s-]free|organic|ingredient|ingredients|allergen|allergens|dietary)\b/i.test(lower)) {
    return 'PRODUCT_SPECIFICATION';
  }
  if (/\b(custom|tailor|bespoke|personalized|customized|design|flavor|flavour|weight|size|specs|specification|features|order|ordering|bake|cake|cakes|buy|purchase|book\s+an\s+order|place\s+an\s+order)\b/i.test(lower)) {
    return 'CUSTOM_ORDER';
  }
  if (/\b(portfolio|case\s+study|experience|previous\s+work|clients|references|examples)\b/i.test(lower)) {
    return 'PORTFOLIO_OR_CREDENTIALS';
  }
  if (/\b(service|services|charter|fly|air[\s-]drop|helicopter|yacht|do\s+you\s+offer|do\s+you\s+bake|can\s+you\s+build|can\s+you\s+make|provide|support)\b/i.test(lower)) {
    return 'SERVICE_SCOPE';
  }
  if (/\b(what\s+is|what\s+are|how\s+does|who|tell\s+me\s+about)\b/i.test(lower)) {
    return 'PRODUCT_SPECIFICATION';
  }

  return 'GENERAL_INQUIRY';
}

/**
 * Identifies missing necessary details for standard business inquiry fulfilment.
 */
export function detectMissingInformation(
  intent: QuestionIntentCategory,
  entities: ExtractedEntities,
  text: string
): string[] {
  const missing: string[] = [];
  const lower = text.toLowerCase();

  switch (intent) {
    case 'PRICING':
    case 'CUSTOM_ORDER':
      if (entities.quantities.length === 0 && !/\b(?:per|each|single|one)\b/i.test(lower)) {
        missing.push('quantity_or_scale');
      }
      if (entities.datesOrTimelines.length === 0 && /\b(?:order|need|event|wedding|urgent)\b/i.test(lower)) {
        missing.push('target_date_or_deadline');
      }
      break;

    case 'DELIVERY_OR_SHIPPING':
      if (!/\b(?:to|in|at|pincode|zip|area|city)\s+([a-z0-9\s]+)/i.test(lower)) {
        missing.push('delivery_location_or_pincode');
      }
      break;

    case 'AVAILABILITY':
      if (entities.datesOrTimelines.length === 0) {
        missing.push('target_date_or_time_slot');
      }
      break;

    case 'SERVICE_SCOPE':
      if (entities.constraints.length === 0 && !/\b(?:using|with|stack|tech)\b/i.test(lower)) {
        missing.push('specific_requirements_or_scope');
      }
      break;

    default:
      break;
  }

  return missing;
}

/**
 * Deterministic fallback heuristic parser when LLM is unavailable, offline, or returns malformed output.
 * Fully splits customer messages into individual questions, classifies intents, and extracts entities.
 */
export function fallbackHeuristicUnderstand(input: UnderstandMessageInput): StructuredMessageAnalysis {
  const normalizedRaw = normalizeInformalText(input.latestMessage || '');
  const text = normalizedRaw.trim();
  const lower = text.toLowerCase();

  // Split text into distinct customer inquiry segments
  let rawSegments: string[] = [];

  // 1. Check for explicit list structures (numbered: 1. / 1) / (1) / [1] / Q1:, lettered: a. / a) / (a), or bulleted: - / * / • / –)
  const hasListMarkers = /(?:^|\n+|\s+)(?:\d+[\.\)]|[(]\d+[)]|\[\d+\]|Q\d+[:.]|[a-z][\.\)]|[(][a-z][)]|[-*•–])\s+/i.test(text);

  if (hasListMarkers) {
    // Split by list marker boundaries (supporting multi-line and inline lists)
    const listSplitRegex = /(?:^|\n+|(?:(?<=[.?!;]|\b)\s+))(?=(?:\d+[\.\)]|[(]\d+[)]|\[\d+\]|Q\d+[:.]|[a-z][\.\)]|[(][a-z][)]|[-*•–])\s+)/gi;
    const parts = text.split(listSplitRegex).map((s) => s.trim()).filter(Boolean);

    for (const part of parts) {
      // Check if this part starts with a list marker or contains inquiry content
      const isListEntry = /^(?:\d+[\.\)]|[(]\d+[)]|\[\d+\]|Q\d+[:.]|[a-z][\.\)]|[(][a-z][)]|[-*•–])\s+/i.test(part);
      if (isListEntry) {
        // Strip trailing courtesy signoff if appended to last entry
        const cleanPart = part
          .replace(/\n+(?:we\s+look\s+forward|regards|thanks|thank\s+you|best|sincerely|cheers)[\s\S]*$/i, '')
          .trim();
        if (cleanPart.length > 0) {
          rawSegments.push(cleanPart);
        }
      } else if (part.includes('?') && parts.length <= 2) {
        rawSegments.push(part);
      }
    }
  }

  // 2. If not a list, split by question marks, semicolons, conversational pivots, and conjunctions
  if (rawSegments.length === 0) {
    // Upgraded pivot regex: supports punctuation-free run-on sentences with 5+ inquiries,
    // conversational connectors (also, plus, and whether), and indirect inquiry markers
    const pivotRegex =
      /(?<=[?!])\s+|\n+|(?:;\s*)|(?:\s*[,.]\s*(?=(?:can|could|do|does|is|are|will|would|what|when|where|who|why|how|please|tell|let\s+me|wondering|curious|also|plus|whether|if)\b))|(?:\s+(?:also|furthermore|additionally|plus|on\s+top\s+of\s+that|another\s+question\s+is|and\s+lastly|lastly)\s+(?=(?:do|can|could|is|are|what|how|when|where|why|we|i|let|wondering|curious|want|need|have|whether|if)\b))|(?:\s+and\s+(?=(?:whether|if|what|how|when|where|who|why|can|could|do|does|is|are|will|would|please|tell|let\s+me|whats|is\s+there|are\s+there|want|wanna|need|would\s+like|also|\d+\s*(?:kg|kilo|piece|unit|box)|a\s+\d+|another\s+\d+)\b))|(?:\s+with\s+(?=(?:a\s+birthday|a\s+custom|custom|photo|photograph|gold\s+foil)\b))|(?:\s+(?=(?:let\s+me\s+know\s+if|let\s+us\s+know\s+if|wondering\s+(?:if|about|whether)|curious\s+(?:if|about|whether)|hoping\s+to\s+find\s+out|wanted\s+to\s+check\s+whether|can\s+you\s+confirm\s+if|need\s+clarity\s+on)\b))/i;

    rawSegments = text
      .split(pivotRegex)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  const extractedQuestions: ExtractedQuestion[] = [];
  let questionCounter = 1;

  for (const rawSeg of rawSegments) {
    // Strip leading list numbers, bullets, or labels (e.g. "1. ", "(2) ", "- ", "Q3: ")
    let strippedSeg = rawSeg
      .replace(/^(?:\d+[\.\)]|[(]\d+[)]|\[\d+\]|Q\d+[:.]|[a-z][\.\)]|[(][a-z][)]|[-*•–])\s*/i, '')
      .trim();

    // Strip leading conversational pivots left after segmentation (e.g. "also ", "plus ", "and ")
    strippedSeg = strippedSeg
      .replace(/^(?:also|plus|furthermore|additionally|on\s+top\s+of\s+that|and\s+also|and\s+lastly|lastly|and)\s+/i, '')
      .trim();

    if (!strippedSeg || strippedSeg.length < 5 || (strippedSeg.split(/\s+/).length < 3 && !strippedSeg.includes('?'))) continue;

    // Filter out standalone pure greetings or standalone pure signoffs
    const isPureGreeting = /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|dear\s+[a-z]+)[!.,\s]*$/i.test(strippedSeg);
    const isPureClosing = /^(?:thanks?|thank\s+you|regards|best|sincerely|cheers|looking\s+forward)[!.,\s]*$/i.test(strippedSeg);
    if (isPureGreeting || isPureClosing) continue;

    const normalizedText = normalizeInformalText(strippedSeg);

    const isQuestionLike =
      strippedSeg.includes('?') ||
      /\b(what|when|where|who|why|how|can|could|do|does|is|are|will|would|please|tell|let\s+me|wondering|curious|looking|need|have|inquire|inquiry|requirement|price|pricing|cost|deliver|delivery|timeline|turnaround|deposit|advance|refund|vegan|gluten|celiac|eggless|policy|discount|commission|terms|rates|hours|stock|available)\b/i.test(
        normalizedText
      );

    if (isQuestionLike || rawSegments.length <= 1 || hasListMarkers) {
      const qId = `q_${questionCounter++}`;
      const entities = extractEntitiesRegex(normalizedText);

      // Contextual inheritance: If this question segment has no explicit product/service entity
      // (e.g. follow-up "What's the price for 2 kg?" or "Can you make it 2 kg instead?"),
      // inherit the product/service from recent conversation history.
      if (entities.productsOrServices.length === 0 && input.conversationHistory && input.conversationHistory.length > 0) {
        for (let hIdx = input.conversationHistory.length - 1; hIdx >= 0; hIdx--) {
          const histEntities = extractEntitiesRegex(input.conversationHistory[hIdx].text);
          if (histEntities.productsOrServices.length > 0) {
            entities.productsOrServices = [...histEntities.productsOrServices];
            break;
          }
        }
      }

      const intentCategory = classifyQuestionIntent(normalizedText);
      const missingInfo = detectMissingInformation(intentCategory, entities, normalizedText);

      const historySnippet = input.conversationHistory && input.conversationHistory.length > 0
        ? input.conversationHistory.slice(-2).map((m) => m.text).join(' ').slice(0, 300)
        : undefined;

      extractedQuestions.push({
        id: qId,
        questionText: strippedSeg,
        normalizedQuestion: normalizeQuestionText(normalizedText),
        intentCategory,
        entities,
        missingInformation: missingInfo,
        contextFromHistory: historySnippet,
        rawFragment: rawSeg,
      });
    }
  }

  // If no questions were extracted (e.g. statement), treat the entire text as a single primary inquiry
  if (extractedQuestions.length === 0 && text.length > 0) {
    const normalizedText = normalizeInformalText(text);
    const entities = extractEntitiesRegex(normalizedText);
    const intentCategory = classifyQuestionIntent(normalizedText);
    extractedQuestions.push({
      id: 'q_1',
      questionText: text,
      normalizedQuestion: normalizeQuestionText(normalizedText),
      intentCategory,
      entities,
      missingInformation: detectMissingInformation(intentCategory, entities, normalizedText),
      rawFragment: text,
    });
  }

  // Aggregate overall entities from both full message and individual questions
  const messageEntities = extractEntitiesRegex(normalizedRaw);

  const overallProducts = Array.from(
    new Set([
      ...messageEntities.productsOrServices,
      ...extractedQuestions.flatMap((q) => q.entities.productsOrServices),
    ])
  );
  const overallQuantities = Array.from(
    new Set([
      ...messageEntities.quantities.map((item) => `${item.value} ${item.unit || ''}`.trim()),
      ...extractedQuestions.flatMap((q) => q.entities.quantities.map((item) => `${item.value} ${item.unit || ''}`.trim())),
    ])
  );
  const overallMonetary = Array.from(
    new Set([
      ...messageEntities.pricesOrBudgets.map((p) => p.raw),
      ...extractedQuestions.flatMap((q) => q.entities.pricesOrBudgets.map((p) => p.raw)),
    ])
  );
  const overallDates = Array.from(
    new Set([
      ...messageEntities.datesOrTimelines,
      ...extractedQuestions.flatMap((q) => q.entities.datesOrTimelines),
    ])
  );
  const overallConstraints = Array.from(
    new Set([
      ...messageEntities.constraints,
      ...extractedQuestions.flatMap((q) => q.entities.constraints),
    ])
  );
  const allMissing = Array.from(
    new Set(extractedQuestions.flatMap((q) => q.missingInformation))
  );

  // Sentiment and urgency detection
  const isUrgent = /\b(urgent|asap|immediately|today|emergency|rush|right\s+now)\b/i.test(lower);
  const isFrustrated = /\b(disappointed|upset|terrible|bad|unacceptable|where\s+is\s+my|late)\b/i.test(lower);
  const isPositive = /\b(great|love|excited|awesome|thank\s+you|thanks|appreciate)\b/i.test(lower);

  // Customer correction & change-of-mind detection
  const isCorrection = /\b(?:actually\s+(?:make\s+that|instead\s+of|we\s+prefer|we\s+need|let's\s+do)|scratch\s+that|correction[:\s]|change\s+of\s+mind|changing\s+(?:our|my)\s+minds?|update\s+to\s+(?:our|my)\s+request|rather\s+than|prefer\s+to\s+switch)\b/i.test(lower);
  let correctionDetails: StructuredMessageAnalysis['correctionDetails'] | undefined;
  if (isCorrection) {
    const correctionMatch = lower.match(/\b(?:actually\s+(?:make\s+that|instead\s+of|we\s+prefer|we\s+need|let's\s+do)|scratch\s+that|correction[:\s]|rather\s+than)\s+([^.,;\n]+)/i);
    correctionDetails = {
      rawCorrectionText: correctionMatch ? correctionMatch[0].trim() : 'Customer corrected requirements',
    };
  }

  const urgencyLevel: 'LOW' | 'MEDIUM' | 'HIGH' = isUrgent ? 'HIGH' : extractedQuestions.length > 2 ? 'MEDIUM' : 'LOW';
  const sentiment: 'POSITIVE' | 'NEUTRAL' | 'FRUSTRATED' | 'CURIOUS' = isFrustrated
    ? 'FRUSTRATED'
    : isPositive
    ? 'POSITIVE'
    : extractedQuestions.length > 0
    ? 'CURIOUS'
    : 'NEUTRAL';

  const inquiryType = extractedQuestions.length > 1
    ? 'MULTI_QUESTION'
    : extractedQuestions.length === 1
    ? 'SINGLE_QUESTION'
    : 'STATEMENT';

  return {
    senderGoal: extractedQuestions.map((q) => q.questionText).join('; ') || 'General Inquiry',
    inquiryType,
    extractedQuestions,
    overallEntities: {
      productsOrServices: overallProducts,
      quantities: overallQuantities,
      monetaryValues: overallMonetary,
      datesAndDeadlines: overallDates,
      technicalOrSpecificConstraints: overallConstraints,
    },
    missingDetails: allMissing,
    urgencyLevel,
    sentiment,
    confidenceScore: 0.85,
    isUnderstood: extractedQuestions.length > 0,
    parseMethod: 'FALLBACK_HEURISTIC',
    isCustomerCorrection: isCorrection,
    correctionDetails,
  };
}

/**
 * Builds the structured system instruction for the Gemini Flash-Lite model
 * to extract fine-grained, question-by-question intent and entity analysis.
 */
function buildUnderstandingPrompt(input: UnderstandMessageInput): string {
  const companyName = input.companyContext?.name || 'the business';
  const industry = input.companyContext?.industry || 'General';

  return `You are an expert AI Inquiry Analysis Engine for ${companyName} (${industry}).
Analyze the incoming customer message and break it down into atomic structured components.

INCOMING MESSAGE:
"""
${input.latestMessage}
"""

PREVIOUS CONVERSATION CONTEXT (if any):
${
  input.conversationHistory && input.conversationHistory.length > 0
    ? input.conversationHistory.map((h) => `${h.sender.toUpperCase()}: ${h.text}`).join('\n')
    : 'None'
}

RULES:
1. Extract EVERY distinct question or specific request as an atomic question item.
2. If the user asks multiple questions or lists multiple products in one paragraph, you MUST return separate question items.
3. MULTI-PRODUCT SEGMENTATION: If the customer inquires about or orders multiple distinct products or flavors (e.g. "2 kg Chocolate Cake and 2 kg Red Velvet Cake"), you MUST split each product order/inquiry into its own separate question item:
   - Question for Item 1: "Order 2 kg Chocolate Cake" (intent: CUSTOM_ORDER or PRICING, entities: { productsOrServices: ["Chocolate Cake"], quantities: [{ value: 2, unit: "kg" }] })
   - Question for Item 2: "Order 2 kg Red Velvet Cake" (intent: CUSTOM_ORDER or PRICING, entities: { productsOrServices: ["Red Velvet Cake"], quantities: [{ value: 2, unit: "kg" }] })
4. SPECIAL CUSTOMIZATION: If the customer requests a specific customization or feature (e.g. "birthday photograph printed on the cake" or "edible gold foil"), extract this customization inquiry as its own separate question item (intent: CUSTOM_ORDER).
5. DELIVERY & TIMING: If the customer asks about delivery timing, deadline, or location (e.g. "Can you deliver it tomorrow morning to Indiranagar?"), extract this delivery inquiry as its own separate question item (intent: DELIVERY_OR_SHIPPING or TIMELINE_OR_DEADLINE).
6. For each question, classify its intent:
   - PRICING, AVAILABILITY, DELIVERY_OR_SHIPPING, PRODUCT_SPECIFICATION, SERVICE_SCOPE,
     POLICY_OR_TERMS, CUSTOM_ORDER, DISCOUNT_OR_COMMISSION, TIMELINE_OR_DEADLINE,
     PORTFOLIO_OR_CREDENTIALS, GENERAL_INQUIRY
7. Extract all entities: product/service names, numbers/quantities with units (e.g. 1kg, 5 seats),
   prices/budgets, dates/deadlines, and constraints (e.g. eggless, urgent, remote, NDA).
8. Identify any missing information necessary to fulfill the request.
9. Rate overall urgency (LOW, MEDIUM, HIGH) and sentiment (POSITIVE, NEUTRAL, FRUSTRATED, CURIOUS).

RETURN JSON MATCHING THIS EXACT SCHEMA:
{
  "senderGoal": "Brief summary of what sender wants",
  "inquiryType": "SINGLE_QUESTION" | "MULTI_QUESTION" | "STATEMENT" | "ACTION_REQUEST",
  "extractedQuestions": [
    {
      "id": "q_1",
      "questionText": "Exact or normalized question text",
      "intentCategory": "PRICING",
      "entities": {
        "productsOrServices": ["item name"],
        "quantities": [{"item": "item", "value": 1, "unit": "kg"}],
        "pricesOrBudgets": [{"amount": "100", "currency": "INR", "raw": "100"}],
        "datesOrTimelines": ["tomorrow"],
        "constraints": ["eggless"]
      },
      "missingInformation": ["delivery_address"]
    }
  ],
  "missingDetails": ["overall missing details"],
  "urgencyLevel": "LOW" | "MEDIUM" | "HIGH",
  "sentiment": "POSITIVE" | "NEUTRAL" | "FRUSTRATED" | "CURIOUS",
  "confidenceScore": 0.95
}`;
}

/**
 * Primary entry point: Performs structured message understanding using
 * Gemini model with JSON schema enforcement, backed by resilient heuristic fallbacks.
 */
export async function understandCustomerMessage(
  input: UnderstandMessageInput
): Promise<StructuredMessageAnalysis> {
  // 1. Check for mock injection hook (used in fast adversarial unit/integration tests)
  if (g.__understandingMockHandler) {
    const mockOutput = await g.__understandingMockHandler(input);
    if (mockOutput) {
      return { ...mockOutput, parseMethod: 'MOCK' };
    }
  }

  // 2. Check memoization cache to prevent redundant model calls
  const cacheKey = computeUnderstandingCacheKey(input);
  const cached = understandingCache.get(cacheKey);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
    return cached.analysis;
  }

  // 3. If test mode is mock or message is empty, use deterministic heuristic parser
  if (process.env.AI_TEST_MODE === 'mock' || !input.latestMessage?.trim()) {
    const fallbackRes = fallbackHeuristicUnderstand(input);
    understandingCache.set(cacheKey, { analysis: fallbackRes, timestamp: Date.now() });
    return fallbackRes;
  }

  const genAI = getGeminiClient();
  if (!genAI) {
    // No API key configured, safely fall back to heuristic extraction without failing
    return fallbackHeuristicUnderstand(input);
  }

  const modelName = process.env.AI_MODEL?.trim() || 'gemini-flash-lite-latest';

  try {
    const model = genAI.getGenerativeModel({
      model: modelName,
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    });

    const prompt = buildUnderstandingPrompt(input);
    let result;
    try {
      result = await withTimeout(
        model.generateContent(prompt),
        UNDERSTANDING_TIMEOUT_MS,
        'Gemini understanding'
      );
    } catch (genErr: any) {
      const msg = genErr?.message || '';
      if (genErr?.status === 503 || genErr?.status === 429 || /503|429|demand|overloaded/i.test(msg)) {
        console.warn('[Message Understanding] 503 high demand encountered, retrying once after 1500ms...');
        await new Promise((r) => setTimeout(r, 1500));
        try {
          result = await withTimeout(
            model.generateContent(prompt),
            UNDERSTANDING_TIMEOUT_MS,
            'Gemini understanding 503 retry'
          );
        } catch {
          const fallbackModelName = modelName === 'gemini-flash-lite-latest' ? 'gemini-3.1-flash-lite' : 'gemini-flash-lite-latest';
          console.warn(`[Message Understanding] Primary model retry failed, trying ${fallbackModelName}...`);
          const fallbackModel = genAI.getGenerativeModel({
            model: fallbackModelName,
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.1,
            },
          });
          result = await withTimeout(
            fallbackModel.generateContent(prompt),
            UNDERSTANDING_TIMEOUT_MS,
            'Gemini understanding fallback model'
          );
        }
      } else {
        throw genErr;
      }
    }
    const responseText = result ? result.response.text() : '';

    const parsedJson = parseModelJson(responseText);
    if (!parsedJson || typeof parsedJson !== 'object') {
      console.warn('[Message Understanding] Model returned invalid JSON; falling back to heuristic.');
      return fallbackHeuristicUnderstand(input);
    }

    // Validate and normalize model output
    const rawQuestions = Array.isArray(parsedJson.extractedQuestions)
      ? (parsedJson.extractedQuestions as Array<Record<string, unknown>>)
      : [];

    const extractedQuestions: ExtractedQuestion[] = [];
    let counter = 1;

    for (const rawQ of rawQuestions) {
      const qText = typeof rawQ.questionText === 'string' && rawQ.questionText.trim().length > 0
        ? rawQ.questionText.trim()
        : null;

      if (!qText) continue;

      const qId = typeof rawQ.id === 'string' ? rawQ.id : `q_${counter++}`;
      const rawIntent = (typeof rawQ.intentCategory === 'string' ? rawQ.intentCategory.toUpperCase() : 'GENERAL_INQUIRY') as QuestionIntentCategory;
      const validIntents: QuestionIntentCategory[] = [
        'PRICING',
        'AVAILABILITY',
        'DELIVERY_OR_SHIPPING',
        'PRODUCT_SPECIFICATION',
        'SERVICE_SCOPE',
        'POLICY_OR_TERMS',
        'CUSTOM_ORDER',
        'DISCOUNT_OR_COMMISSION',
        'TIMELINE_OR_DEADLINE',
        'PORTFOLIO_OR_CREDENTIALS',
        'GENERAL_INQUIRY',
      ];
      const intentCategory = validIntents.includes(rawIntent) ? rawIntent : classifyQuestionIntent(qText);

      const rawEntities = (typeof rawQ.entities === 'object' && rawQ.entities !== null ? rawQ.entities : {}) as Record<string, unknown>;
      const productsOrServices = Array.isArray(rawEntities.productsOrServices)
        ? (rawEntities.productsOrServices as string[]).filter((x) => typeof x === 'string').map((s) => s.trim().toLowerCase())
        : [];
      const quantities = Array.isArray(rawEntities.quantities)
        ? (rawEntities.quantities as Array<{ item?: string; value: number | string; unit?: string }>)
        : [];
      const pricesOrBudgets = Array.isArray(rawEntities.pricesOrBudgets)
        ? (rawEntities.pricesOrBudgets as Array<{ amount: number | string; currency?: string; raw: string }>)
        : [];
      const datesOrTimelines = Array.isArray(rawEntities.datesOrTimelines)
        ? (rawEntities.datesOrTimelines as string[]).filter((x) => typeof x === 'string')
        : [];
      const constraints = Array.isArray(rawEntities.constraints)
        ? (rawEntities.constraints as string[]).filter((x) => typeof x === 'string')
        : [];

      // Supplement with regex extraction to guarantee entity completeness
      const regexEntities = extractEntitiesRegex(qText);
      const mergedConstraints = Array.from(new Set([...constraints, ...regexEntities.constraints]));
      const mergedDates = Array.from(new Set([...datesOrTimelines, ...regexEntities.datesOrTimelines]));

      // Multi-turn context inheritance for entities if missing in current segment
      if (productsOrServices.length === 0 && regexEntities.productsOrServices.length > 0) {
        productsOrServices.push(...regexEntities.productsOrServices);
      }
      if (productsOrServices.length === 0 && input.conversationHistory && input.conversationHistory.length > 0) {
        for (let hIdx = input.conversationHistory.length - 1; hIdx >= 0; hIdx--) {
          const histEntities = extractEntitiesRegex(input.conversationHistory[hIdx].text);
          if (histEntities.productsOrServices.length > 0) {
            productsOrServices.push(...histEntities.productsOrServices);
            break;
          }
        }
      }

      const missingInformation = Array.isArray(rawQ.missingInformation)
        ? (rawQ.missingInformation as string[]).filter((x) => typeof x === 'string')
        : detectMissingInformation(intentCategory, { productsOrServices, quantities, pricesOrBudgets, datesOrTimelines: mergedDates, constraints: mergedConstraints }, qText);

      extractedQuestions.push({
        id: qId,
        questionText: qText,
        normalizedQuestion: normalizeQuestionText(qText),
        intentCategory,
        entities: {
          productsOrServices,
          quantities: quantities.length > 0 ? quantities : regexEntities.quantities,
          pricesOrBudgets: pricesOrBudgets.length > 0 ? pricesOrBudgets : regexEntities.pricesOrBudgets,
          datesOrTimelines: mergedDates,
          constraints: mergedConstraints,
        },
        missingInformation,
        rawFragment: qText,
      });
    }

    // If model extracted zero questions from non-empty text, recover with heuristic
    if (extractedQuestions.length === 0 && input.latestMessage.trim().length > 0) {
      return fallbackHeuristicUnderstand(input);
    }

    const overallProducts = Array.from(new Set(extractedQuestions.flatMap((q) => q.entities.productsOrServices)));
    const overallQuantities = Array.from(new Set(extractedQuestions.flatMap((q) => q.entities.quantities.map((item) => `${item.value} ${item.unit || ''}`.trim()))));
    const overallMonetary = Array.from(new Set(extractedQuestions.flatMap((q) => q.entities.pricesOrBudgets.map((p) => p.raw))));
    const overallDates = Array.from(new Set(extractedQuestions.flatMap((q) => q.entities.datesOrTimelines)));
    const overallConstraints = Array.from(new Set(extractedQuestions.flatMap((q) => q.entities.constraints)));

    const senderGoal = typeof parsedJson.senderGoal === 'string'
      ? parsedJson.senderGoal
      : extractedQuestions.map((q) => q.questionText).join('; ');

    const rawInquiryType = typeof parsedJson.inquiryType === 'string' ? parsedJson.inquiryType : '';
    const inquiryType = (['SINGLE_QUESTION', 'MULTI_QUESTION', 'STATEMENT', 'ACTION_REQUEST'].includes(rawInquiryType)
      ? rawInquiryType
      : extractedQuestions.length > 1
      ? 'MULTI_QUESTION'
      : 'SINGLE_QUESTION') as StructuredMessageAnalysis['inquiryType'];

    const rawUrgency = typeof parsedJson.urgencyLevel === 'string' ? parsedJson.urgencyLevel.toUpperCase() : 'LOW';
    const urgencyLevel = (['LOW', 'MEDIUM', 'HIGH'].includes(rawUrgency) ? rawUrgency : 'LOW') as 'LOW' | 'MEDIUM' | 'HIGH';

    const rawSentiment = typeof parsedJson.sentiment === 'string' ? parsedJson.sentiment.toUpperCase() : 'NEUTRAL';
    const sentiment = (['POSITIVE', 'NEUTRAL', 'FRUSTRATED', 'CURIOUS'].includes(rawSentiment) ? rawSentiment : 'NEUTRAL') as 'POSITIVE' | 'NEUTRAL' | 'FRUSTRATED' | 'CURIOUS';

    const confidenceScore = typeof parsedJson.confidenceScore === 'number'
      ? Math.max(0, Math.min(1, parsedJson.confidenceScore))
      : 0.90;

    const analysis: StructuredMessageAnalysis = {
      senderGoal,
      inquiryType,
      extractedQuestions,
      overallEntities: {
        productsOrServices: overallProducts,
        quantities: overallQuantities,
        monetaryValues: overallMonetary,
        datesAndDeadlines: overallDates,
        technicalOrSpecificConstraints: overallConstraints,
      },
      missingDetails: Array.isArray(parsedJson.missingDetails)
        ? (parsedJson.missingDetails as string[])
        : Array.from(new Set(extractedQuestions.flatMap((q) => q.missingInformation))),
      urgencyLevel,
      sentiment,
      confidenceScore,
      isUnderstood: true,
      modelUsed: modelName,
      parseMethod: 'LLM_SCHEMA',
    };

    understandingCache.set(cacheKey, { analysis, timestamp: Date.now() });
    if (understandingCache.size > 200) {
      const oldestKey = understandingCache.keys().next().value;
      if (oldestKey) understandingCache.delete(oldestKey);
    }

    return analysis;
  } catch (error) {
    console.error('[Message Understanding Error]:', error);
    const fallbackRes = fallbackHeuristicUnderstand(input);
    understandingCache.set(cacheKey, { analysis: fallbackRes, timestamp: Date.now() });
    return fallbackRes;
  }
}
