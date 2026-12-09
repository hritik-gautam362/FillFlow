import { GoogleGenerativeAI } from '@google/generative-ai';
import { prisma } from '@/lib/prisma';
import { getAiModel } from '@/lib/ai/gemini';
import { CompanyContext } from '@/lib/ai/types';
import { CompanyKnowledgeItem } from '@/lib/ai/permissionTypes';
import {
  retrieveKnowledgeForInquiry,
  detectEvidenceConflicts,
  tokenizeText,
  RawKnowledgeCandidate,
  RetrievedEvidenceItem,
} from '@/lib/ai/knowledgeRetrieval';
import { validateCommercialClaims } from '@/lib/ai/commercialClaimValidator';
import { ExtractedQuestion, QuestionIntentCategory } from '@/lib/ai/messageUnderstanding';
import { DomainControlRegistry, BusinessDomain } from '@/lib/ai/orchestration/domainRegistry';
import { isCourtesyClosing } from '@/lib/ai/responseValidator';

export type FixedEmailTopicLabel =
  | 'company'
  | 'services'
  | 'pricing'
  | 'policy'
  | 'faq'
  | 'support'
  | 'human_request'
  | 'unclear';

export const ALLOWED_TOPIC_LABELS: readonly FixedEmailTopicLabel[] = [
  'company',
  'services',
  'pricing',
  'policy',
  'faq',
  'support',
  'human_request',
  'unclear',
] as const;

export interface SimpleEmailReplyInput {
  companyId: string;
  companyContext: CompanyContext;
  subject: string;
  messageText: string;
  senderEmail: string;
  senderName?: string;
  supportEmail?: string;
  intent?: string;
  isSameThread?: boolean;
  priorMessages?: Array<{ sender: string; text: string; createdAt?: Date }>;
}

export interface SimpleEmailReplyOutput {
  reply: string;
  requiresReply: boolean;
  templateType:
    | 'COURTESY_NO_REPLY'
    | 'COMPANY_DATASET_MATCHED'
    | 'PARTIAL_MATCH_WITH_CONTACT'
    | 'NOT_COVERED_WITH_CONTACT'
    | 'UNCLEAR_CLARIFICATION'
    | 'HUMAN_REQUEST_ESCALATION';
  topics: FixedEmailTopicLabel[];
  escalationRequired?: boolean;
  matchedKnowledgeIds: string[];
  matchedCategories: string[];
  usedAiWordingPolish: boolean;
  polishFallbackReason?: string;
}

interface StructuredProfileSnippet {
  id: string;
  title: string;
  topic: FixedEmailTopicLabel;
  content: string;
}

const TOPIC_SECTION_CATEGORIES: Record<Exclude<FixedEmailTopicLabel, 'unclear' | 'human_request'>, Set<string>> = {
  company: new Set(['company', 'about', 'general', 'overview']),
  services: new Set([
    'services',
    'service',
    'products',
    'product',
    'packages',
    'capabilities',
    'company_capabilities',
    'technologies',
    'technology',
    'portfolio',
  ]),
  pricing: new Set(['pricing', 'pricing_rules', 'commercial', 'packages', 'plans']),
  policy: new Set([
    'policies',
    'policy',
    'commercial_policies',
    'delivery_policies',
    'refunds',
    'returns',
    'shipping',
    'terms',
    'legal',
  ]),
  faq: new Set([
    'faq',
    'faqs',
    'communication',
    'communication_preferences',
    'custom_instructions',
    'partnerships',
  ]),
  support: new Set([
    'support',
    'customer_support',
    'communication',
    'communication_preferences',
    'company',
  ]),
};

const FUZZY_TOPIC_STEMS: Array<{ stem: string; topic: FixedEmailTopicLabel }> = [
  { stem: 'services', topic: 'services' },
  { stem: 'service', topic: 'services' },
  { stem: 'products', topic: 'services' },
  { stem: 'product', topic: 'services' },
  { stem: 'offerings', topic: 'services' },
  { stem: 'capabilities', topic: 'services' },
  { stem: 'solutions', topic: 'services' },
  { stem: 'pricing', topic: 'pricing' },
  { stem: 'prices', topic: 'pricing' },
  { stem: 'price', topic: 'pricing' },
  { stem: 'quotation', topic: 'pricing' },
  { stem: 'packages', topic: 'pricing' },
  { stem: 'policies', topic: 'policy' },
  { stem: 'policy', topic: 'policy' },
  { stem: 'refund', topic: 'policy' },
  { stem: 'refunds', topic: 'policy' },
  { stem: 'returns', topic: 'policy' },
  { stem: 'cancellation', topic: 'policy' },
  { stem: 'warranty', topic: 'policy' },
  { stem: 'delivery', topic: 'policy' },
  { stem: 'shipping', topic: 'policy' },
  { stem: 'support', topic: 'support' },
  { stem: 'contact', topic: 'support' },
  { stem: 'address', topic: 'support' },
  { stem: 'location', topic: 'support' },
  { stem: 'company', topic: 'company' },
  { stem: 'questions', topic: 'faq' },
];

const GENERIC_NON_SUBJECT_TOKENS = new Set([
  'hi', 'hello', 'hey', 'dear', 'team', 'sir', 'madam', 'please', 'pls', 'plz', 'thanks', 'thank',
  'thx', 'thnx', 'regards', 'best', 'sincerely', 'what', 'wat', 'wht', 'which', 'who', 'where',
  'when', 'why', 'how', 'much', 'many', 'does', 'dos', 'doss', 'do', 'did', 'you', 'your', 'yours',
  'ur', 'we', 'our', 'us', 'can', 'could', 'would', 'will', 'shall', 'should', 'is', 'are', 'was',
  'were', 'be', 'been', 'have', 'has', 'had', 'the', 'and', 'but', 'for', 'with', 'about', 'abt',
  'from', 'into', 'this', 'that', 'these', 'those', 'any', 'all', 'some', 'tell', 'share', 'send',
  'give', 'know', 'need', 'want', 'looking', 'help', 'assist', 'assistance', 'explain', 'confirm',
  'let', 'get', 'got', 'find', 'more', 'info', 'information', 'details', 'currently', 'available',
  'general', 'inquiry', 'question', 'questions', 'company', 'cmpany', 'cmpny', 'business',
  'organization', 'services', 'service', 'srvcs', 'srvces', 'srvc', 'products', 'product',
  'solutions', 'solution', 'soln', 'solns', 'soltions', 'offer', 'offers', 'offering', 'offerings',
  'provide', 'provides', 'providing', 'sell', 'selling', 'catalog', 'catalogue', 'price', 'prices',
  'pricing', 'cost', 'costs', 'fee', 'fees', 'charge', 'charges', 'plan', 'plans', 'package',
  'packages', 'tier', 'tiers', 'rate', 'rates', 'quote', 'quotation', 'estimate', 'policy',
  'policies', 'terms', 'condition', 'conditions', 'faq', 'faqs', 'support', 'contact', 'hours',
  'timing', 'timings', 'schedule', 'open', 'close',
]);

const FORBIDDEN_PHRASE_PATTERNS: RegExp[] = [
  /\b(?:our|the)\s+team\s+is\s+(?:currently\s+)?reviewing\b/i,
  /\breviewing\s+your\s+(?:request|inquiry|message|details)\b/i,
  /\b(?:forwarded|forwarding)\s+(?:this|your\s+(?:request|inquiry|message|email)|it)\s+to\b/i,
  /\b(?:we\s+)?will\s+get\s+back\s+to\s+you(?:\s+shortly|\s+soon)?\b/i,
  /\b(?:we\s+are\s+investigating|we\s+(?:have\s+)?started\s+an\s+investigation)\b/i,
  /\b(?:ticket\s*#|case\s*#)\b/i,
  /\b(?:a\s+human|a\s+representative|our\s+team|owner)\s+(?:has\s+been\s+notified|was\s+notified|will\s+reach\s+out)\b/i,
];

function cleanCustomerFirstName(senderName?: string): string | null {
  if (!senderName || senderName.includes('@')) return null;
  const first = senderName.replace(/["'<>]/g, '').trim().split(/\s+/)[0];
  if (first && first.length >= 2 && first.length <= 24 && /^[a-zA-Z][a-zA-Z'-]*$/.test(first)) {
    return first;
  }
  return null;
}

function boundedLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 2) return 3;
  const dp: number[] = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

/**
 * Deterministic keyword & typo-tolerant classifier mapping email text into fixed topic labels.
 */
export function classifyTopicsDeterministically(
  subject: string,
  body: string,
  intentHint?: string
): FixedEmailTopicLabel[] {
  const combined = `${subject || ''} ${body || ''}`.toLowerCase();
  const bodyClean = (body || '')
    .replace(/^(hi|hello|hey|dear\s+team|greetings|good\s+(?:morning|afternoon|evening))[,!.\s]*/i, '')
    .trim();

  const found = new Set<FixedEmailTopicLabel>();

  if (
    /\b(?:speak|talk|connect|transfer|chat|escalat\w*)\b[^.?]{0,40}\b(?:human|person|representative|agent|manager|owner|someone|real\s+person)\b/i.test(combined) ||
    /\b(?:human\s+(?:support|agent|help|representative)|live\s+agent|talk\s+to\s+someone)\b/i.test(combined)
  ) {
    found.add('human_request');
  }

  if (
    /\b(?:what|which|tell\s+me\s+about|share)\b[^?!.]{0,35}\b(?:service\w*|serv\w*|product\w*|capabilit\w*|solution\w*|offering\w*)\b/i.test(combined) ||
    /\b(?:what\s+(?:do|does)\s+(?:you|your\s+comp\w*)\s+(?:do|provid\w*|offer\w*|build\w*|make\w*|sell\w*|manufactur\w*|suppl\w*))\b/i.test(combined) ||
    /\bdo\s+(?:you|u)\s+(?:provide|offer|build|make|sell|manufactur\w*|suppl\w*)\b/i.test(combined) ||
    /\b(?:product|products|service|services|catalog|catalogue|menu|packages?|solutions?|software|website|mobile\s+app|cake|cakes|crm|feature|features|available)\b/i.test(combined)
  ) {
    found.add('services');
  }

  if (
    /\b(?:price|prices|pricing|cost|costs|how\s+much|fee|fees|charge|charges|quotation|quote|estimate|rates?|plan|plans|tier|tiers|budget|discount|offer\s+price|billing)\b/i.test(combined)
  ) {
    found.add('pricing');
  }

  if (
    /\b(?:polic\w*|refund\w*|return\w*|replace\w*|exchange|cancel\w*|warranty|guarante\w*|shipping|deliver\w*|terms|condition\w*|sla|payment\s+terms?|privacy|legal)\b/i.test(combined)
  ) {
    found.add('policy');
  }

  if (
    /\b(?:faq\w*|frequently\s+asked|how\s+long|turnaround|lead\s+time|advance\s+notice|do\s+you\s+(?:accept|allow|have|offer|build|develop|support)|customiz\w*|eggless|vegan|allergen)\b/i.test(combined)
  ) {
    found.add('faq');
  }

  if (
    /\b(?:customer\s+support|tech(?:nical)?\s+support|support\s+(?:hours?|email|phone|number|team|line|contact)|(?:contact|reach|need)\s+support|help\s*desk|contact(?:\s+details|\s+info|\s+us)?|email\s+address|phone(?:\s+number)?|call\s+number|reach\s+you|(?:working|business|operating|open(?:ing)?|support)\s+hours?|timing\w*|open\s+and\s+close|location|address|office|website|url|locked\s+out|unable\s+to\s+log\s*in|account\s+issue)\b/i.test(combined)
  ) {
    found.add('support');
  }

  if (
    /\b(?:about\s+(?:your\s+)?company|who\s+(?:are\s+you|is)|tell\s+me\s+about\s+your\s+(?:company|business)|company\s+(?:details|info|information|overview)|founded|industry)\b/i.test(combined)
  ) {
    found.add('company');
  }

  // Fuzzy stem pass to handle spelling mistakes (e.g. "servces", "prcing", "polcy", "proivde")
  if (found.size === 0) {
    const tokens = combined.split(/[^a-z0-9]+/).filter((t) => t.length >= 4 && t.length <= 16);
    for (const tok of tokens) {
      for (const { stem, topic } of FUZZY_TOPIC_STEMS) {
        if (Math.abs(tok.length - stem.length) <= 2 && boundedLevenshtein(tok, stem) <= 2) {
          found.add(topic);
        }
      }
    }
    if (
      found.size === 0 &&
      /\b(?:what|wat|tell)\b/.test(combined) &&
      tokens.some((t) => boundedLevenshtein(t, 'provide') <= 2 || boundedLevenshtein(t, 'offer') <= 1 || boundedLevenshtein(t, 'company') <= 2)
    ) {
      found.add('services');
    }
  }

  if (found.size === 0 && intentHint) {
    const h = intentHint.toLowerCase();
    if (h.includes('pricing') || h.includes('quot')) found.add('pricing');
    else if (h.includes('service') || h.includes('product') || h.includes('project')) found.add('services');
    else if (h.includes('support') || h.includes('complaint')) found.add('support');
    else if (h.includes('information')) found.add('company');
  }

  // Detect ambiguous/unclear emails with no identifiable question or very vague short message
  const meaningfulTokens = bodyClean
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !new Set(['the', 'and', 'for', 'you', 'help', 'info', 'please', 'can', 'this', 'that', 'need', 'want']).has(t));

  const looksLikeVaguePrompt =
    bodyClean.length < 4 ||
    meaningfulTokens.length === 0 ||
    /^(?:can you help\??|help\??|i have a question\.?|just checking in\.?|interested\.?|more info\??|details please\??|ping\.?)$/i.test(bodyClean);

  if (found.size === 0 || (looksLikeVaguePrompt && !found.has('human_request'))) {
    if (found.size === 0) {
      return ['unclear'];
    }
  }

  return Array.from(found);
}

/**
 * Job (a) for AI: classify the customer email into fixed JSON topic labels only (temp 0.1).
 * Never sees or supplies company facts; falls back to keyword classification on any AI failure.
 */
async function classifyEmailTopicsWithAi(params: {
  subject: string;
  body: string;
  priorMessages?: Array<{ sender: string; text: string }>;
  intentHint?: string;
}): Promise<FixedEmailTopicLabel[]> {
  const { subject, body, priorMessages, intentHint } = params;
  const fallbackTopics = classifyTopicsDeterministically(subject, body, intentHint);

  const apiKey = process.env.AI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return fallbackTopics;
  }

  const threadSnippet =
    priorMessages && priorMessages.length > 0
      ? `\nRecent thread context:\n${priorMessages
          .slice(-2)
          .map((m) => `${m.sender === 'agent' ? 'Company' : 'Customer'}: ${m.text.slice(0, 200)}`)
          .join('\n')}`
      : '';

  try {
    const genAI = new GoogleGenerativeAI(apiKey.trim());
    const model = genAI.getGenerativeModel({
      model: getAiModel(),
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.1,
      },
    });

    const prompt = `Classify the customer's email into one or more fixed topic labels.
Return STRICT JSON matching this exact schema:
{
  "topics": ["company" | "services" | "pricing" | "policy" | "faq" | "support" | "human_request" | "unclear"]
}

Rules:
- Choose ONLY from the 8 allowed labels above.
- "services": asking what services/products the company offers, catalog, capabilities, or asking about a specific service/product (even with typos).
- "pricing": asking about costs, rates, fees, plans, tiers, packages, or quotations.
- "policy": asking about refunds, cancellations, returns, warranty, delivery, shipping, SLA, or payment terms.
- "faq": questions asking "Do you support/allow/accept/offer/include X?", technical/API/SSO/security compatibility, turnaround/lead times, requirements, or FAQ questions.
- "support": asking for support email/phone/website/address/working hours or technical/account help.
- "company": asking about the company itself (description, industry, overview).
- "human_request": explicitly asking to speak/connect with a human person/agent/team member.
- "unclear": ambiguous greeting or vague message with no clear question or topic.

Subject: ${subject.slice(0, 200)}
Body: ${body.slice(0, 1000)}${threadSnippet}`;

    const res = await Promise.race([
      model.generateContent(prompt),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('AI topic classification timeout')), 7500)),
    ]);

    const parsed = JSON.parse(res.response.text()) as { topics?: unknown };
    const allowedSet = new Set<string>(ALLOWED_TOPIC_LABELS);
    const valid = Array.isArray(parsed.topics)
      ? parsed.topics
          .map((t) => String(t).toLowerCase().trim())
          .filter((t): t is FixedEmailTopicLabel => allowedSet.has(t))
      : [];

    if (valid.length === 0) {
      return fallbackTopics;
    }

    // If AI only tagged 'unclear', trust keyword fallback if it detected concrete topical keywords
    if (valid.length === 1 && valid[0] === 'unclear' && !fallbackTopics.includes('unclear')) {
      return fallbackTopics;
    }

    // Merge clear deterministic human_request if customer explicitly asked for a human
    const merged = new Set<FixedEmailTopicLabel>(valid);
    if (fallbackTopics.includes('human_request')) {
      merged.add('human_request');
    }
    return Array.from(merged);
  } catch {
    // AI failure: never produce generic missing-info error; use keyword fallback cleanly
    return fallbackTopics;
  }
}

function mapTopicToQuestionCategory(topic: FixedEmailTopicLabel): QuestionIntentCategory {
  switch (topic) {
    case 'pricing':
      return 'PRICING';
    case 'policy':
      return 'POLICY_OR_TERMS';
    case 'services':
      return 'SERVICE_SCOPE';
    case 'support':
    case 'company':
      return 'AVAILABILITY';
    default:
      return 'GENERAL_INQUIRY';
  }
}

function isValidEmailFormat(value?: string | null): value is string {
  return Boolean(value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()));
}

function buildSupportContactDetails(companyContext: CompanyContext, supportEmail?: string): {
  clause: string;
  parts: string[];
} {
  const parts: string[] = [];
  if (companyContext.phone?.trim()) parts.push(`phone at ${companyContext.phone.trim()}`);
  if (isValidEmailFormat(supportEmail)) parts.push(`email at ${supportEmail.trim()}`);
  if (companyContext.website?.trim()) parts.push(`our website (${companyContext.website.trim()})`);
  if (parts.length === 0) return { clause: '', parts: [] };
  if (parts.length === 1) return { clause: ` via ${parts[0]}`, parts };
  return { clause: ` via ${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`, parts };
}

function buildStructuredProfileSnippets(
  companyContext: CompanyContext,
  supportEmail?: string
): StructuredProfileSnippet[] {
  const snippets: StructuredProfileSnippet[] = [];

  if (companyContext.description?.trim() || companyContext.industry?.trim()) {
    const bits: string[] = [];
    if (companyContext.industry?.trim()) bits.push(`Industry: ${companyContext.industry.trim()}.`);
    if (companyContext.description?.trim()) bits.push(companyContext.description.trim());
    if (companyContext.website?.trim()) bits.push(`Website: ${companyContext.website.trim()}.`);
    snippets.push({
      id: 'profile-company',
      title: `About ${companyContext.name}`,
      topic: 'company',
      content: bits.join(' '),
    });
  }

  if (Array.isArray(companyContext.services) && companyContext.services.length > 0) {
    snippets.push({
      id: 'profile-services',
      title: 'Services Offered',
      topic: 'services',
      content: `${companyContext.name} offers: ${companyContext.services.join(', ')}.`,
    });
  }

  if (companyContext.pricingPolicy?.trim()) {
    snippets.push({
      id: 'profile-pricing',
      title: 'Pricing Overview',
      topic: 'pricing',
      content: companyContext.pricingPolicy.trim(),
    });
  }

  const supportBits: string[] = [];
  if (isValidEmailFormat(supportEmail)) supportBits.push(`Support Email: ${supportEmail.trim()}`);
  if (companyContext.phone?.trim()) supportBits.push(`Phone: ${companyContext.phone.trim()}`);
  if (companyContext.website?.trim()) supportBits.push(`Website: ${companyContext.website.trim()}`);
  if (companyContext.businessHours?.trim()) supportBits.push(`Working Hours: ${companyContext.businessHours.trim()}`);
  if (companyContext.address?.trim()) supportBits.push(`Address: ${companyContext.address.trim()}`);
  if (supportBits.length > 0) {
    snippets.push({
      id: 'profile-support',
      title: 'Support & Contact Information',
      topic: 'support',
      content: supportBits.join(' | '),
    });
  }

  return snippets;
}

function extractSpecificQueryTerms(
  text: string,
  companyName?: string,
  senderName?: string
): string[] {
  const companyTokens = new Set(
    `${companyName || ''} ${senderName || ''}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2)
  );
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((t) => t.length >= 3);

  const specific: string[] = [];
  for (const tok of raw) {
    if (companyTokens.has(tok) || GENERIC_NON_SUBJECT_TOKENS.has(tok)) continue;
    // Also filter fuzzy variants of generic words like "servces", "provde", "prcing", "polcy"
    if (
      [
        'services', 'service', 'products', 'product', 'solutions', 'solution',
        'offerings', 'offering', 'capabilities', 'capability', 'packages', 'package',
        'features', 'feature', 'provide', 'provides', 'offer', 'offers',
        'company', 'business', 'pricing', 'price', 'prices', 'policy', 'policies',
        'support', 'contact', 'what', 'which', 'where', 'when', 'please', 'could', 'would', 'about',
      ].some(
        (g) => Math.abs(tok.length - g.length) <= 2 && boundedLevenshtein(tok, g) <= 2
      )
    ) {
      continue;
    }
    specific.push(tok);
  }
  return Array.from(new Set(specific));
}

function countTitleOrContentTermOverlap(
  terms: string[],
  candidateTitle: string,
  candidateContent: string
): number {
  const titleTokens = new Set(tokenizeText(candidateTitle).unigrams);
  const contentTokens = new Set(tokenizeText(candidateContent).unigrams);
  const haystackLower = `${candidateTitle} ${candidateContent}`.toLowerCase();

  let hits = 0;
  for (const term of terms) {
    if (haystackLower.includes(term)) {
      hits += titleTokens.has(term) ? 2 : 1;
      continue;
    }
    // Check fuzzy stem overlap for single-letter spelling mistakes
    const allTokens = [...titleTokens, ...contentTokens];
    if (allTokens.some((candTok) => term.length >= 4 && Math.abs(candTok.length - term.length) <= 1 && boundedLevenshtein(candTok, term) <= 1)) {
      hits += 1;
    }
  }
  return hits;
}

function isGenericSectionAsk(
  topic: FixedEmailTopicLabel,
  bodyOrEffectiveQuery: string,
  companyName?: string,
  senderName?: string
): boolean {
  const specificTerms = extractSpecificQueryTerms(bodyOrEffectiveQuery, companyName, senderName);
  if (topic === 'services' || topic === 'company' || topic === 'support') {
    return specificTerms.length === 0;
  }
  if (topic === 'pricing') {
    return specificTerms.length === 0;
  }
  return false;
}

const INTERNAL_INSTRUCTION_HEADER_RE =
  /^(?:[-*#•\s]*)?(?:product\s+information\s+rules|service\s+rules|ai\s+(?:rules|guidelines|instructions)|(?:agent|assistant|bot|reply|response|support)\s+(?:rules|guidelines|instructions)|internal\s+(?:rules|notes|guidelines|instructions))\s*:?\s*$/i;

const INTERNAL_INSTRUCTION_LINE_RES: RegExp[] = [
  /\b(?:do\s+not|don't|never)\s+(?:invent|hallucinate|fabricate|guess|assume|promise)\b/i,
  /\b(?:do\s+not|don't|never)\s+claim\b[^.\n]{0,90}\b(?:without\s+checking|current\s+availability)\b/i,
  /\b(?:use\s+only|rely\s+only\s+on|only\s+use)\b[^.\n]{0,90}\b(?:verified\s+knowledge|knowledge\s+base|saved\s+company|order\s+records)\b/i,
  /\b(?:ask\s+the\s+customer\s+for\s+clarification\s+or\s+escalate|escalat(?:e|ion)\s+to\s+(?:a\s+)?human)\b/i,
  /\b(?:if\s+a\s+(?:product\s+)?detail\s+is\s+missing|if\s+(?:the\s+)?information\s+is\s+missing)\b[^.\n]{0,80}\b(?:ask|escalate|respond)\b/i,
  /\b(?:as\s+an\s+ai|system\s+prompt|assistant\s+instruction|internal\s+guideline)\b/i,
];

/**
 * Strips internal AI/agent guidelines/instructions from saved knowledge text
 * before formatting customer-facing replies.
 */
export function sanitizeCustomerFacingKnowledgeContent(raw: string): string {
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let inInternalSection = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (!inInternalSection && kept.length > 0 && kept[kept.length - 1] !== '') {
        kept.push('');
      }
      continue;
    }

    if (INTERNAL_INSTRUCTION_HEADER_RE.test(trimmed)) {
      inInternalSection = true;
      continue;
    }

    // Any section header outside internal rules ends the internal rules block
    if (inInternalSection && /^[A-Z][A-Za-z0-9\s,&/-]{2,50}:\s*$/.test(trimmed)) {
      inInternalSection = false;
    }

    if (inInternalSection) {
      continue;
    }

    if (INTERNAL_INSTRUCTION_LINE_RES.some((re) => re.test(trimmed))) {
      continue;
    }

    kept.push(trimmed);
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Trims long text cleanly at a complete sentence boundary without dangling ellipsis ("...").
 */
export function trimAtSentenceBoundary(text: string, maxChars = 900): string {
  const clean = text.trim();
  if (!clean || clean.length <= maxChars) return clean;

  const slice = clean.slice(0, maxChars);
  let lastSentenceEnd = -1;
  const matcher = /[.!?](?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = matcher.exec(slice)) !== null) {
    if (slice.slice(Math.max(0, m.index - 2), m.index + 1) === '...') continue;
    lastSentenceEnd = m.index;
  }

  if (lastSentenceEnd >= Math.floor(maxChars * 0.35)) {
    return slice.slice(0, lastSentenceEnd + 1).trim();
  }

  const lastNewline = slice.lastIndexOf('\n');
  if (lastNewline >= Math.floor(maxChars * 0.4)) {
    const lineCut = slice.slice(0, lastNewline).trim();
    return /[.!?]$/.test(lineCut) ? lineCut : `${lineCut}.`;
  }

  const lastSpace = slice.lastIndexOf(' ');
  const wordCut = (lastSpace > 40 ? slice.slice(0, lastSpace) : slice).trim().replace(/[,;:\s]+$/, '');
  return /[.!?]$/.test(wordCut) ? wordCut : `${wordCut}.`;
}

function resolveEffectiveRetrievalQuery(subject: string, body: string): string {
  const cleanBody = (body || '').trim();
  const cleanSubject = (subject || '').trim();
  if (!cleanBody) {
    return cleanSubject;
  }

  const bodyTopics = classifyTopicsDeterministically('', cleanBody, undefined);
  const bodyHasConcreteQuestion =
    cleanBody.includes('?') || bodyTopics.some((t) => t !== 'unclear');

  // Use BODY alone whenever it contains an actual question/topic so subject words never suppress a generic ask.
  // Use Subject only when the body is empty or has no identifiable question.
  if (bodyHasConcreteQuestion) {
    return cleanBody;
  }

  return `${cleanSubject} ${cleanBody}`.trim();
}

async function selectSectionRecordsByTopic(params: {
  companyId: string;
  companyName: string;
  senderName?: string;
  topic: Exclude<FixedEmailTopicLabel, 'unclear' | 'human_request'>;
  queryText: string;
  sectionCandidates: RawKnowledgeCandidate[];
  sectionProfileSnippets: StructuredProfileSnippet[];
}): Promise<{
  facts: Array<{ id?: string; title: string; content: string; category: string }>;
  knowledgeEvidence: RetrievedEvidenceItem[];
}> {
  const { companyId, companyName, senderName, topic, queryText, sectionCandidates, sectionProfileSnippets } = params;
  const specificTerms = extractSpecificQueryTerms(queryText, companyName, senderName);
  const genericAsk = isGenericSectionAsk(topic, queryText, companyName, senderName);

  const facts: Array<{ id?: string; title: string; content: string; category: string }> = [];
  const knowledgeEvidence: RetrievedEvidenceItem[] = [];

  if (sectionCandidates.length > 0) {
    const extractedQ: ExtractedQuestion = {
      id: `q_${topic}`,
      questionText: queryText,
      normalizedQuestion: queryText.toLowerCase(),
      intentCategory: mapTopicToQuestionCategory(topic),
      entities: {
        productsOrServices: [],
        quantities: [],
        pricesOrBudgets: [],
        datesOrTimelines: [],
        constraints: [],
      },
      missingInformation: [],
      rawFragment: queryText,
    };

    const retrieval = await retrieveKnowledgeForInquiry(companyId, [extractedQ], {
      limit: 6,
      minScoreThreshold: 0.01,
      includeUnverified: true,
      inMemoryCandidates: sectionCandidates,
    });

    const scored = (retrieval.questionsResults[0]?.topEvidence || []).filter(
      (ev) => !ev.isExpired && !ev.isNotYetEffective
    );

    if (genericAsk) {
      // Only for generic catalog/company/pricing/support asks: include saved items in that section (never dump unrelated sections)
      for (const cand of sectionCandidates.slice(0, 6)) {
        const matchEv = scored.find((s) => s.knowledgeId === cand.id);
        facts.push({ id: cand.id, title: cand.title, content: cand.content.trim(), category: cand.category });
        if (matchEv) {
          knowledgeEvidence.push(matchEv);
        }
      }
    } else {
      // Specific FAQ / policy / product / pricing question:
      // Match strictly inside the section by title/keyword overlap or hybrid lexical/synonym match.
      // Never dump an entire section or an unrelated entry!
      const rankedMatches = sectionCandidates
        .map((cand) => {
          const ev = scored.find((s) => s.knowledgeId === cand.id);
          const overlapScore = countTitleOrContentTermOverlap(specificTerms, cand.title, cand.content);
          const lexicalHits = ev ? ev.matchedKeywords.filter((k) => !GENERIC_NON_SUBJECT_TOKENS.has(k.toLowerCase())).length : 0;
          const totalMatchScore = overlapScore * 2 + lexicalHits;
          return { cand, ev, totalMatchScore };
        })
        .filter((x) => x.totalMatchScore > 0)
        .sort((a, b) => b.totalMatchScore - a.totalMatchScore);

      for (const item of rankedMatches.slice(0, 4)) {
        facts.push({
          id: item.cand.id,
          title: item.cand.title,
          content: item.cand.content.trim(),
          category: item.cand.category,
        });
        if (item.ev) {
          knowledgeEvidence.push(item.ev);
        }
      }
    }
  }

  // Evaluate structured company profile fields strictly within this topic
  for (const snippet of sectionProfileSnippets) {
    if (genericAsk || specificTerms.length === 0) {
      facts.push({ title: snippet.title, content: snippet.content, category: topic });
      continue;
    }
    const profileOverlap = countTitleOrContentTermOverlap(specificTerms, snippet.title, snippet.content);
    if (profileOverlap > 0 || (topic === 'support' && /\b(hour|email|phone|call|website|address|location)\b/i.test(queryText))) {
      facts.push({ title: snippet.title, content: snippet.content, category: topic });
    }
  }

  return { facts, knowledgeEvidence };
}

function extractCriticalFactTokens(text: string): {
  numbersAndMoney: string[];
  emails: string[];
  urls: string[];
} {
  const moneyOrNums = text.match(/(?:[$₹€£]\s*\d[\d,]*(?:\.\d+)?|\d+(?:\.\d+)?%|\b\d[\d,]*(?:\.\d+)?\b)/g) || [];
  const emails = text.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
  const urls = text.match(/https?:\/\/[^\s),]+/gi) || [];
  return {
    numbersAndMoney: Array.from(new Set(moneyOrNums.map((s) => s.toLowerCase().replace(/\s+/g, '')))),
    emails: Array.from(new Set(emails.map((s) => s.toLowerCase()))),
    urls: Array.from(new Set(urls.map((s) => s.toLowerCase().replace(/[.,]+$/, '')))),
  };
}

/**
 * Code-side verifier ensuring AI wording polish never introduces forbidden promises
 * and leaves company name, prices, numbers, and contact info untouched.
 */
export function verifyPolishedReplyPreservesFacts(params: {
  candidate: string;
  templateDraft: string;
  allowedFactsCorpus: string;
  companyName: string;
  knowledgeItems: CompanyKnowledgeItem[];
  companyContext: CompanyContext;
  domain: BusinessDomain;
  customerMessage: string;
}): { ok: boolean; reason?: string } {
  const {
    candidate,
    templateDraft,
    allowedFactsCorpus,
    companyName,
    knowledgeItems,
    companyContext,
    domain,
    customerMessage,
  } = params;

  for (const forbidden of FORBIDDEN_PHRASE_PATTERNS) {
    if (forbidden.test(candidate)) {
      return { ok: false, reason: `Forbidden phrase detected by policy guard: ${forbidden.source}` };
    }
  }

  // Ensure company name remains intact when template referenced it
  if (companyName && templateDraft.toLowerCase().includes(companyName.toLowerCase())) {
    if (!candidate.toLowerCase().includes(companyName.toLowerCase())) {
      return { ok: false, reason: `Company name "${companyName}" omitted or altered by AI polish` };
    }
  }

  // Ensure zero invented OR dropped numbers, prices, emails, and URLs
  const templateTokens = extractCriticalFactTokens(templateDraft);
  const candidateTokens = extractCriticalFactTokens(candidate);
  const corpusLower = `${templateDraft}\n${allowedFactsCorpus}`.toLowerCase().replace(/\s+/g, '');

  for (const tok of candidateTokens.numbersAndMoney) {
    if (!corpusLower.includes(tok)) {
      return { ok: false, reason: `AI polish introduced ungrounded number/price "${tok}"` };
    }
  }
  for (const tok of templateTokens.numbersAndMoney) {
    if (!candidateTokens.numbersAndMoney.includes(tok)) {
      return { ok: false, reason: `AI polish altered or dropped saved number/price "${tok}"` };
    }
  }
  for (const em of candidateTokens.emails) {
    if (!templateTokens.emails.includes(em) && !allowedFactsCorpus.toLowerCase().includes(em)) {
      return { ok: false, reason: `AI polish introduced ungrounded email "${em}"` };
    }
  }
  for (const em of templateTokens.emails) {
    if (!candidateTokens.emails.includes(em)) {
      return { ok: false, reason: `AI polish altered or dropped saved email "${em}"` };
    }
  }
  for (const u of candidateTokens.urls) {
    if (!templateTokens.urls.includes(u) && !allowedFactsCorpus.toLowerCase().includes(u)) {
      return { ok: false, reason: `AI polish introduced ungrounded URL "${u}"` };
    }
  }
  for (const u of templateTokens.urls) {
    if (!candidateTokens.urls.includes(u)) {
      return { ok: false, reason: `AI polish altered or dropped saved URL "${u}"` };
    }
  }

  const claimCheck = validateCommercialClaims(candidate, {
    companyKnowledge: knowledgeItems,
    companyContext,
    answerSummaries: allowedFactsCorpus.split('\n').filter(Boolean),
  });
  if (!claimCheck.isValid) {
    return { ok: false, reason: `Commercial claim check failed: ${claimCheck.issues.join('; ')}` };
  }

  const domainCheck = DomainControlRegistry.verifyResponseDomainPurity(domain, candidate, customerMessage);
  if (!domainCheck.isPure) {
    return { ok: false, reason: `Domain purity check failed: ${domainCheck.violations.join('; ')}` };
  }

  return { ok: true };
}

/**
 * Job (b) for AI (optional): smooth the wording of a pre-built template reply ONLY.
 * Strictly returns the unpolished template if Gemini fails, times out, or alters any fact.
 */
async function polishTemplateReplyWithAi(params: {
  templateDraft: string;
  allowedFactsCorpus: string;
  companyName: string;
  tone?: string;
  knowledgeItems: CompanyKnowledgeItem[];
  companyContext: CompanyContext;
  domain: BusinessDomain;
  customerMessage: string;
}): Promise<{ text: string; usedAiPolish: boolean; fallbackReason?: string }> {
  const { templateDraft } = params;
  const apiKey = process.env.AI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return { text: templateDraft, usedAiPolish: false };
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey.trim());
    const model = genAI.getGenerativeModel({
      model: getAiModel(),
      generationConfig: { temperature: 0.2 },
    });

    const prompt = `Polish ONLY the wording and readability of the template email reply below for ${params.companyName} in a ${params.tone || 'professional'} tone.

STRICT RULES:
1. Keep EVERY company name, product/service name, number, price, percentage, timeframe, URL, phone number, email address, and signature IDENTICAL.
2. Do NOT add any new facts, promises, or information not already in the template.
3. Do NOT remove any stated limitation or missing-information note.
4. NEVER use phrases like "our team is reviewing", "forwarded to", "we will get back to you", or claim a human was notified.
5. Return plain text body only (no subject line).

TEMPLATE REPLY TO POLISH:
${templateDraft}`;

    const res = await Promise.race([
      model.generateContent(prompt),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('AI reply polish timeout')), 7500)),
    ]);

    const candidate = res.response.text().trim();
    if (!candidate || candidate.length < 20) {
      return { text: templateDraft, usedAiPolish: false, fallbackReason: 'Empty polish output' };
    }

    const verified = verifyPolishedReplyPreservesFacts({
      candidate,
      templateDraft,
      allowedFactsCorpus: params.allowedFactsCorpus,
      companyName: params.companyName,
      knowledgeItems: params.knowledgeItems,
      companyContext: params.companyContext,
      domain: params.domain,
      customerMessage: params.customerMessage,
    });

    if (!verified.ok) {
      return { text: templateDraft, usedAiPolish: false, fallbackReason: verified.reason };
    }

    const normalizedCandidate = candidate.trim();
    const endedAbruptly =
      normalizedCandidate.endsWith('...') && !params.templateDraft.trim().endsWith('...');
    if (endedAbruptly) {
      return {
        text: params.templateDraft,
        usedAiPolish: false,
        fallbackReason: 'AI polish cut off text with ellipsis',
      };
    }
    if (INTERNAL_INSTRUCTION_LINE_RES.some((re) => re.test(normalizedCandidate))) {
      return {
        text: params.templateDraft,
        usedAiPolish: false,
        fallbackReason: 'AI polish re-introduced internal guideline text',
      };
    }

    return { text: candidate, usedAiPolish: true };
  } catch (err) {
    return {
      text: templateDraft,
      usedAiPolish: false,
      fallbackReason: (err as Error).message,
    };
  }
}

/**
 * Normal, deterministic, company-dataset email responder:
 * AI topic classification (JSON fixed labels, keyword fallback) -> Code retrieval by companyId ->
 * Deterministic template builder -> Optional AI wording polish + code fact verification.
 */
export async function generateSimpleCompanyEmailReply(
  input: SimpleEmailReplyInput
): Promise<SimpleEmailReplyOutput> {
  const {
    companyId,
    companyContext,
    subject,
    messageText,
    senderName,
    supportEmail,
    intent,
    isSameThread,
    priorMessages,
  } = input;

  const trimmedBody = (messageText || '').trim();

  if (isSameThread && trimmedBody && isCourtesyClosing(trimmedBody)) {
    return {
      reply: '',
      requiresReply: false,
      templateType: 'COURTESY_NO_REPLY',
      topics: [],
      matchedKnowledgeIds: [],
      matchedCategories: [],
      usedAiWordingPolish: false,
    };
  }

  const firstName = cleanCustomerFirstName(senderName);
  const greeting = firstName ? `Hi ${firstName},` : 'Hello,';
  const signatureBlock =
    companyContext.signatureEnabled && companyContext.signature?.trim()
      ? `\n\n${companyContext.signature.trim()}`
      : `\n\nBest regards,\n${companyContext.name} Team`;

  // 1. Load STRICTLY THIS COMPANY'S enabled knowledge base (DB errors propagate for queue retry)
  const dbKnowledge = await prisma.companyKnowledge.findMany({
    where: {
      companyId,
      enabled: true,
    },
    orderBy: [{ verified: 'desc' }, { updatedAt: 'desc' }],
  });

  // 2. AI Job (a): Classify customer questions into fixed topic labels only (+ keyword fallback)
  const topics = await classifyEmailTopicsWithAi({
    subject,
    body: trimmedBody,
    priorMessages,
    intentHint: intent,
  });

  const { clause: supportContactClause } = buildSupportContactDetails(companyContext, supportEmail);
  const hasHumanRequest = topics.includes('human_request');

  // Handle pure unclear intent with one short clarification question
  if (topics.length === 1 && topics[0] === 'unclear') {
    const reply = `${greeting}\n\nThank you for contacting ${companyContext.name}. Could you please share which product, service, pricing detail, or question you would like help with?${signatureBlock}`;
    return {
      reply,
      requiresReply: true,
      templateType: 'UNCLEAR_CLARIFICATION',
      topics,
      escalationRequired: false,
      matchedKnowledgeIds: [],
      matchedCategories: ['unclear'],
      usedAiWordingPolish: false,
    };
  }

  const rawCandidates: RawKnowledgeCandidate[] = dbKnowledge.map((k) => ({
    id: k.id,
    companyId: k.companyId,
    category: k.category,
    title: k.title,
    content: k.content,
    verified: Boolean(k.verified || k.status === 'VERIFIED'),
    status: k.status,
    enabled: k.enabled,
  }));
  const allProfileSnippets = buildStructuredProfileSnippets(companyContext, supportEmail);

  // 3. Code retrieves matching company records per classified topic (isolated by companyId)
  const informationalTopics = topics.filter(
    (t): t is Exclude<FixedEmailTopicLabel, 'unclear' | 'human_request'> =>
      t !== 'unclear' && t !== 'human_request'
  );

  const collectedFacts: Array<{ id?: string; title: string; content: string; category: string }> = [];
  const collectedEvidenceMap = new Map<string, RetrievedEvidenceItem>();
  const answeredTopics: FixedEmailTopicLabel[] = [];
  const missingTopics: FixedEmailTopicLabel[] = [];

  const retrievalQueryText = resolveEffectiveRetrievalQuery(subject, trimmedBody);

  for (const topic of informationalTopics) {
    const allowedCats = TOPIC_SECTION_CATEGORIES[topic];
    const sectionCandidates = rawCandidates.filter((c) =>
      allowedCats.has((c.category || '').toLowerCase().trim())
    );
    const sectionProfiles = allProfileSnippets.filter((p) => p.topic === topic);

    const sectionMatch = await selectSectionRecordsByTopic({
      companyId,
      companyName: companyContext.name,
      senderName,
      topic,
      queryText: retrievalQueryText,
      sectionCandidates,
      sectionProfileSnippets: sectionProfiles,
    });

    if (sectionMatch.facts.length > 0) {
      answeredTopics.push(topic);
      for (const f of sectionMatch.facts) {
        if (!collectedFacts.some((existing) => existing.title === f.title && existing.content === f.content)) {
          collectedFacts.push(f);
        }
      }
      for (const ev of sectionMatch.knowledgeEvidence) {
        collectedEvidenceMap.set(ev.knowledgeId, ev);
      }
    } else {
      missingTopics.push(topic);
    }
  }

  // Cross-check strict specific-term FAQ matches if 'faq' wasn't classified (never dumps whole FAQ or marks missing)
  const specificFaqTerms = extractSpecificQueryTerms(retrievalQueryText, companyContext.name, senderName);
  if (!informationalTopics.includes('faq') && specificFaqTerms.length > 0) {
    const faqCats = TOPIC_SECTION_CATEGORIES.faq;
    const faqCandidates = rawCandidates.filter((c) => faqCats.has((c.category || '').toLowerCase().trim()));
    if (faqCandidates.length > 0) {
      const faqMatch = await selectSectionRecordsByTopic({
        companyId,
        companyName: companyContext.name,
        senderName,
        topic: 'faq',
        queryText: retrievalQueryText,
        sectionCandidates: faqCandidates,
        sectionProfileSnippets: [],
      });
      const strongFaqFacts = faqMatch.facts.filter(
        (f) => countTitleOrContentTermOverlap(specificFaqTerms, f.title, f.content) >= 2
      );
      if (strongFaqFacts.length > 0) {
        for (const f of strongFaqFacts) {
          if (!collectedFacts.some((existing) => existing.title === f.title && existing.content === f.content)) {
            collectedFacts.push(f);
          }
        }
        for (const ev of faqMatch.knowledgeEvidence) {
          if (strongFaqFacts.some((sf) => sf.id === ev.knowledgeId)) {
            collectedEvidenceMap.set(ev.knowledgeId, ev);
          }
        }
        if (!answeredTopics.includes('faq')) {
          answeredTopics.push('faq');
        }
      }
    }
  }

  // Check evidence conflicts across retrieved items
  const evidenceList = Array.from(collectedEvidenceMap.values());
  const conflictCheck = detectEvidenceConflicts(evidenceList);
  const hasEvidenceConflict = conflictCheck.hasConflicts;
  const safeFacts = hasEvidenceConflict ? [] : collectedFacts;

  const topicLabelNames: Record<FixedEmailTopicLabel, string> = {
    company: 'company details',
    services: 'products and services',
    pricing: 'pricing details',
    policy: 'policies',
    faq: 'FAQ details',
    support: 'support information',
    human_request: 'speaking with a team member',
    unclear: 'your request',
  };

  // Handle human_request directly or combined with retrieved company facts
  if (hasHumanRequest && safeFacts.length === 0) {
    const contactSentence = supportContactClause
      ? ` You can reach our support team directly${supportContactClause}.`
      : '';
    const reply = `${greeting}\n\nThank you for reaching out to ${companyContext.name}. Your request to connect with a team member has been flagged in this conversation for our team.${contactSentence}${signatureBlock}`;
    return {
      reply,
      requiresReply: true,
      templateType: 'HUMAN_REQUEST_ESCALATION',
      topics,
      escalationRequired: true,
      matchedKnowledgeIds: [],
      matchedCategories: topics,
      usedAiWordingPolish: false,
    };
  }

  // 4. Deterministic template assembly
  if (safeFacts.length === 0 || hasEvidenceConflict) {
    const contactLine = supportContactClause
      ? ` Please reach out to our team${supportContactClause} for further assistance.`
      : '';
    const conflictPrefix = hasEvidenceConflict
      ? 'We currently have multiple differing rules on file for this request, so we cannot confirm the exact details automatically. '
      : '';

    const fallbackReply = `${greeting}\n\nThank you for contacting ${companyContext.name}. ${conflictPrefix}We do not currently have verified information available for this question.${contactLine}${signatureBlock}`;
    return {
      reply: fallbackReply,
      requiresReply: true,
      templateType: 'NOT_COVERED_WITH_CONTACT',
      topics,
      escalationRequired: hasHumanRequest,
      matchedKnowledgeIds: [],
      matchedCategories: topics,
      usedAiWordingPolish: false,
    };
  }

  const factLines = safeFacts
    .slice(0, 6)
    .map((f) => {
      const sanitized = sanitizeCustomerFacingKnowledgeContent(f.content);
      if (!sanitized) return null;
      const compact = trimAtSentenceBoundary(sanitized, 900);
      return compact ? `- ${f.title}: ${compact}` : null;
    })
    .filter((line): line is string => Boolean(line));

  if (factLines.length === 0) {
    const contactLine = supportContactClause
      ? ` Please reach out to our team${supportContactClause} for further assistance.`
      : '';
    const fallbackReply = `${greeting}\n\nThank you for contacting ${companyContext.name}. We do not currently have verified information available for this question.${contactLine}${signatureBlock}`;
    return {
      reply: fallbackReply,
      requiresReply: true,
      templateType: 'NOT_COVERED_WITH_CONTACT',
      topics,
      escalationRequired: hasHumanRequest,
      matchedKnowledgeIds: [],
      matchedCategories: topics,
      usedAiWordingPolish: false,
    };
  }

  const isPartialCoverage = missingTopics.length > 0;
  const templateType: SimpleEmailReplyOutput['templateType'] = hasHumanRequest
    ? 'HUMAN_REQUEST_ESCALATION'
    : isPartialCoverage
      ? 'PARTIAL_MATCH_WITH_CONTACT'
      : 'COMPANY_DATASET_MATCHED';

  const missingLabels = missingTopics.map((t) => topicLabelNames[t]).join(', ');
  const contactPart = supportContactClause
    ? ` Please contact our team${supportContactClause} for assistance with those details.`
    : '';
  const partialNote = isPartialCoverage
    ? `\n\nWe do not currently have saved information available regarding ${missingLabels}.${contactPart}`
    : '';
  const humanNote = hasHumanRequest
    ? `\n\nYour request to connect with a team member has also been flagged on this conversation.${supportContactClause ? ` You can also reach us directly${supportContactClause}.` : ''}`
    : '';

  const closingLine = isPartialCoverage || hasHumanRequest ? '' : '\n\nPlease let us know if you have any other questions.';
  const templateReply = `${greeting}\n\nThank you for contacting ${companyContext.name}. Based on our saved company information:\n\n${factLines.join('\n')}${partialNote}${humanNote}${closingLine}${signatureBlock}`;

  // 5. Optional AI Job (b): Wording polish with strict code fact preservation verifier
  const validatorKnowledgeItems: CompanyKnowledgeItem[] = dbKnowledge.map((k) => ({
    id: k.id,
    companyId: k.companyId,
    category: (k.category as CompanyKnowledgeItem['category']) || 'company',
    title: k.title,
    content: k.content,
    verified: Boolean(k.verified || k.status === 'VERIFIED'),
    createdAt: k.createdAt.toISOString(),
    updatedAt: k.updatedAt.toISOString(),
  }));

  const allowedFactsCorpus = [
    ...factLines,
    supportEmail ? `Support Email: ${supportEmail}` : '',
    companyContext.phone ? `Phone: ${companyContext.phone}` : '',
    companyContext.website ? `Website: ${companyContext.website}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const activeDomain = DomainControlRegistry.resolveDomainForIntent(intent || 'general_inquiry');
  const polishRes = await polishTemplateReplyWithAi({
    templateDraft: templateReply,
    allowedFactsCorpus,
    companyName: companyContext.name,
    tone: companyContext.tone || undefined,
    knowledgeItems: validatorKnowledgeItems,
    companyContext,
    domain: activeDomain,
    customerMessage: trimmedBody,
  });

  let finalReply = polishRes.text;
  if (
    companyContext.signatureEnabled &&
    companyContext.signature?.trim() &&
    !finalReply.includes(companyContext.signature.trim())
  ) {
    finalReply = `${finalReply.trim()}\n\n${companyContext.signature.trim()}`;
  }

  return {
    reply: finalReply,
    requiresReply: true,
    templateType,
    topics,
    escalationRequired: hasHumanRequest,
    matchedKnowledgeIds: evidenceList.map((e) => e.knowledgeId),
    matchedCategories: answeredTopics,
    usedAiWordingPolish: polishRes.usedAiPolish,
    polishFallbackReason: polishRes.fallbackReason,
  };
}
