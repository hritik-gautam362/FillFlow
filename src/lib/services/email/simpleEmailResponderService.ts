import { GoogleGenerativeAI } from '@google/generative-ai';
import { CompanyContext } from '@/lib/ai/types';
import { getAiModel } from '@/lib/ai/gemini';
import {
  retrieveKnowledgeForInquiry,
  RawKnowledgeCandidate,
  RetrievedEvidenceItem,
} from '@/lib/ai/knowledgeRetrieval';
import { validateCommercialClaims } from '@/lib/ai/commercialClaimValidator';
import { ExtractedQuestion, QuestionIntentCategory } from '@/lib/ai/messageUnderstanding';
import { DomainControlRegistry, BusinessDomain } from '@/lib/ai/orchestration/domainRegistry';
import { isCourtesyClosing } from '@/lib/ai/responseValidator';
import { prisma } from '@/lib/prisma';
import { CompanyKnowledgeItem } from '@/lib/ai/permissionTypes';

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
    | 'NOT_COVERED_WITH_CONTACT';
  matchedKnowledgeIds: string[];
  matchedCategories: string[];
  usedAiWordingPolish: boolean;
  polishFallbackReason?: string;
  aiConfidenceWarning?: string;
}

interface ParsedQuestionTopic {
  questionText: string;
  intentCategory: QuestionIntentCategory;
  categoryBucket: 'companyDetails' | 'productsAndServices' | 'pricing' | 'policies' | 'faqAndSupport';
}

function cleanCustomerFirstName(senderName?: string, senderEmail?: string): string | null {
  if (senderName && !senderName.includes('@')) {
    const first = senderName
      .replace(/["'<>]/g, '')
      .trim()
      .split(/\s+/)[0];
    if (first && first.length >= 2 && first.length <= 24 && /^[a-zA-Z][a-zA-Z'-]*$/.test(first)) {
      return first;
    }
  }
  return null;
}

function classifyQuestionTopic(text: string, fallbackIntent?: string): ParsedQuestionTopic['categoryBucket'] {
  const lower = text.toLowerCase();
  if (/\b(price|pricing|cost|how\s+much|fee|fees|charges?|package|plan|tier|discount|offer|quote|quotation|payment|pay|billing|invoice)\b/.test(lower)) {
    return 'pricing';
  }
  if (/\b(refund|return|replace|replacement|exchange|cancel|cancellation|warranty|guarantee|shipping|deliver|delivery|terms|condition|policy|policies)\b/.test(lower)) {
    return 'policies';
  }
  if (/\b(product|products|service|services|feature|features|spec|specification|offerings?|catalog|available|availability|stock|size|colour|color|model|do\s+you\s+do)\b/.test(lower)) {
    return 'productsAndServices';
  }
  if (/\b(hours?|open|close|timing|address|location|office|website|url|phone|contact|about\s+your\s+company|who\s+are\s+you)\b/.test(lower)) {
    return 'companyDetails';
  }
  if (fallbackIntent?.includes('pricing')) return 'pricing';
  if (fallbackIntent?.includes('service') || fallbackIntent?.includes('product') || fallbackIntent?.includes('project')) {
    return 'productsAndServices';
  }
  return 'faqAndSupport';
}

const GENERIC_INQUIRY_TOKENS = new Set([
  'hi', 'hello', 'hey', 'dear', 'team', 'sir', 'madam', 'please', 'thanks', 'thank', 'regards',
  'what', 'which', 'who', 'where', 'when', 'how', 'much', 'many', 'does', 'do', 'you', 'your',
  'yours', 'we', 'our', 'can', 'could', 'would', 'will', 'is', 'are', 'was', 'were', 'be',
  'have', 'has', 'had', 'the', 'a', 'an', 'and', 'or', 'for', 'with', 'about', 'from', 'into',
  'this', 'that', 'these', 'those', 'any', 'all', 'some', 'tell', 'share', 'send', 'give',
  'know', 'need', 'want', 'looking', 'help', 'assist', 'assistance', 'explain', 'confirm',
  'company', 'business', 'organization', 'services', 'service', 'products', 'product', 'offer',
  'offers', 'offering', 'offerings', 'provide', 'provides', 'sell', 'catalog', 'price', 'pricing',
  'cost', 'costs', 'fee', 'fees', 'charges', 'plan', 'plans', 'package', 'packages', 'tier',
  'tiers', 'quote', 'quotation', 'policy', 'policies', 'refund', 'refunds', 'return', 'returns',
  'exchange', 'shipping', 'delivery', 'warranty', 'guarantee', 'terms', 'condition', 'conditions',
  'hours', 'working', 'open', 'close', 'schedule', 'timing', 'location', 'address', 'office',
  'phone', 'email', 'website', 'contact', 'info', 'information', 'details', 'faq', 'faqs',
  'question', 'questions', 'inquiry', 'general', 'more', 'currently', 'available',
]);

function extractSpecificUnmatchedTopics(subject: string, body: string, companyName?: string): string[] {
  const companyWords = new Set(
    (companyName || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 2)
  );
  const rawTokens = `${subject} ${body}`
    .toLowerCase()
    .split(/[^a-z0-9-]+/)
    .filter((w) => w.length >= 3);

  const specific: string[] = [];
  for (const tok of rawTokens) {
    if (GENERIC_INQUIRY_TOKENS.has(tok) || companyWords.has(tok)) continue;
    specific.push(tok);
  }
  return Array.from(new Set(specific));
}

function mapBucketToQuestionCategory(bucket: ParsedQuestionTopic['categoryBucket']): QuestionIntentCategory {
  switch (bucket) {
    case 'pricing':
      return 'PRICING';
    case 'policies':
      return 'POLICY_OR_TERMS';
    case 'productsAndServices':
      return 'SERVICE_SCOPE';
    case 'companyDetails':
      return 'AVAILABILITY';
    default:
      return 'GENERAL_INQUIRY';
  }
}

function splitCustomerQuestions(subject: string, body: string, fallbackIntent?: string): ParsedQuestionTopic[] {
  const rawBody = (body || '').trim();
  const cleanLines = rawBody
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^(hi|hello|hey|dear|thanks|thank you|regards|best|sincerely)[,!.]?$/i.test(l));

  const candidateSentences: string[] = [];
  for (const line of cleanLines) {
    const parts = line
      .split(/(?<=[?!])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 6);
    for (const part of parts) {
      candidateSentences.push(part);
    }
  }

  const questionLike = candidateSentences.filter(
    (s) =>
      s.includes('?') ||
      /^(what|how|do|does|can|could|would|will|is|are|when|where|which|please|tell|share|explain|send|let\s+me\s+know)/i.test(
        s.replace(/^[-*\d.)]+\s*/, '')
      ) ||
      /\b(price|pricing|cost|refund|return|replace|missing|wrong|broken|damaged|policy|shipping|delivery|service|product|partner|order|cancel|hours|contact)\b/i.test(
        s
      )
  );

  const selected = questionLike.length > 0 ? questionLike.slice(0, 5) : [`${subject} ${rawBody}`.trim()];

  return selected.map((qText) => {
    const cleanQ = qText.replace(/^[-*\d.)]+\s*/, '').trim();
    const bucket = classifyQuestionTopic(`${subject} ${cleanQ}`, fallbackIntent);
    return {
      questionText: cleanQ,
      intentCategory: mapBucketToQuestionCategory(bucket),
      categoryBucket: bucket,
    };
  });
}

async function runLightweightUnderstandingIfNeeded(
  subject: string,
  body: string,
  topics: ParsedQuestionTopic[]
): Promise<ParsedQuestionTopic['categoryBucket'][]> {
  const uniqueBuckets = Array.from(new Set(topics.map((t) => t.categoryBucket)));
  // Only invoke lightweight AI understanding if deterministic classifier landed solely on generic faqAndSupport
  if (uniqueBuckets.length > 1 || (uniqueBuckets.length === 1 && uniqueBuckets[0] !== 'faqAndSupport')) {
    return uniqueBuckets;
  }

  const apiKey = process.env.AI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return uniqueBuckets;
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey.trim());
    const model = genAI.getGenerativeModel({
      model: getAiModel(),
      generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    });
    const prompt = `Identify which company information categories are relevant to this customer email.
Return JSON: {"categories": ["companyDetails"|"productsAndServices"|"pricing"|"policies"|"faqAndSupport"]}
Subject: ${subject}
Body: ${body.slice(0, 600)}`;

    const res = await Promise.race([
      model.generateContent(prompt),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('AI understanding timeout')), 5000)),
    ]);
    const parsed = JSON.parse(res.response.text()) as { categories?: unknown };
    if (Array.isArray(parsed.categories)) {
      const valid = parsed.categories.filter(
        (c): c is ParsedQuestionTopic['categoryBucket'] =>
          typeof c === 'string' &&
          ['companyDetails', 'productsAndServices', 'pricing', 'policies', 'faqAndSupport'].includes(c)
      );
      if (valid.length > 0) return Array.from(new Set(valid));
    }
  } catch {
    // Non-critical fallback to deterministic categories
  }

  return uniqueBuckets;
}

function buildSupportContactText(companyContext: CompanyContext, supportEmail?: string): string {
  const parts: string[] = [];
  if (companyContext.phone?.trim()) parts.push(`phone at ${companyContext.phone.trim()}`);
  if (supportEmail?.trim()) parts.push(`email at ${supportEmail.trim()}`);
  if (companyContext.website?.trim()) parts.push(`our website (${companyContext.website.trim()})`);
  if (parts.length === 0) return '';
  if (parts.length === 1) return ` via ${parts[0]}`;
  return ` via ${parts.slice(0, -1).join(', ')} or ${parts[parts.length - 1]}`;
}

function buildStructuredCompanyInfoSnippets(
  companyContext: CompanyContext,
  requestedBuckets: Set<ParsedQuestionTopic['categoryBucket']>,
  fullText: string
): Array<{ title: string; content: string; id: string; category: string }> {
  const lower = fullText.toLowerCase();
  const snippets: Array<{ title: string; content: string; id: string; category: string }> = [];

  if (
    (requestedBuckets.has('companyDetails') || /\b(hours?|open|close|time|schedule|timezone)\b/.test(lower)) &&
    companyContext.businessHours
  ) {
    snippets.push({
      id: 'profile-business-hours',
      title: 'Working Hours',
      category: 'companyDetails',
      content: `Our working hours are ${companyContext.businessHours}.`,
    });
  }

  if (
    (requestedBuckets.has('companyDetails') || /\b(address|location|office|where|city|located)\b/.test(lower)) &&
    companyContext.address
  ) {
    snippets.push({
      id: 'profile-address',
      title: 'Company Location',
      category: 'companyDetails',
      content: `Our office address is ${companyContext.address}.`,
    });
  }

  if (
    (requestedBuckets.has('companyDetails') || /\b(phone|call|contact|website|url|reach)\b/.test(lower)) &&
    (companyContext.phone || companyContext.website)
  ) {
    const contactBits: string[] = [];
    if (companyContext.phone) contactBits.push(`Phone: ${companyContext.phone}`);
    if (companyContext.website) contactBits.push(`Website: ${companyContext.website}`);
    snippets.push({
      id: 'profile-contact',
      title: 'Contact Information',
      category: 'companyDetails',
      content: contactBits.join(' | '),
    });
  }

  if (requestedBuckets.has('companyDetails') && companyContext.description) {
    snippets.push({
      id: 'profile-description',
      title: `About ${companyContext.name}`,
      category: 'companyDetails',
      content: companyContext.description.trim(),
    });
  }

  if (requestedBuckets.has('productsAndServices') && Array.isArray(companyContext.services) && companyContext.services.length > 0) {
    snippets.push({
      id: 'profile-services',
      title: 'Services Offered',
      category: 'productsAndServices',
      content: `Services offered by ${companyContext.name}: ${companyContext.services.join(', ')}.`,
    });
  }

  return snippets;
}

function extractFactTokensToVerify(text: string): string[] {
  const matches = new Set<string>();
  const patterns = [
    /(?:[$₹€£]\s*\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s*(?:usd|inr|eur|gbp|rs))/gi,
    /\b\d+(?:\.\d+)?%/g,
    /\b\d+\s*(?:business\s+)?(?:days?|weeks?|months?|years?|hours?)\b/gi,
    /https?:\/\/[^\s)]+/gi,
    /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,
  ];
  for (const p of patterns) {
    const found = text.match(p);
    if (found) {
      for (const f of found) {
        matches.add(f.toLowerCase().trim());
      }
    }
  }
  return Array.from(matches);
}

function normalizeTextForInclusionCheck(value: string): string {
  return value.toLowerCase().replace(/[, ]+/g, '');
}

async function polishReplyWordingSafely(params: {
  templateDraft: string;
  allowedFactsText: string;
  knowledgeItems: CompanyKnowledgeItem[];
  tone?: string;
  domain: BusinessDomain;
  customerMessage: string;
}): Promise<{ text: string; polished: boolean; fallbackReason?: string }> {
  const { templateDraft, allowedFactsText, knowledgeItems, tone, domain, customerMessage } = params;

  const apiKey = process.env.AI_API_KEY;
  if (!apiKey || apiKey === 'your_gemini_api_key_here') {
    return { text: templateDraft, polished: false };
  }

  try {
    const genAI = new GoogleGenerativeAI(apiKey.trim());
    const model = genAI.getGenerativeModel({
      model: getAiModel(),
      generationConfig: { temperature: 0.15 },
    });

    const prompt = `You are a careful business communication editor.
Rewrite the draft reply below ONLY to improve phrasing, grammar, and natural flow in a ${tone || 'professional'} tone.

STRICT RULES:
1. Treat the SAVED COMPANY FACTS and DRAFT REPLY as the single source of truth.
2. NEVER add any price, discount, refund promise, timeline, delivery date, policy, product spec, service offering, URL, phone number, email, or commitment that is not already explicitly present in the draft or saved facts.
3. If the draft states that some information is not currently available, preserve that statement clearly and honestly.
4. Keep the reply concise and helpful. Return ONLY the plain-text email reply body (no subject line).

DRAFT REPLY:
${templateDraft}

SAVED COMPANY FACTS:
${allowedFactsText.slice(0, 2200)}
`;

    const res = await Promise.race([
      model.generateContent(prompt),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('AI wording timeout')), 6500)),
    ]);

    const candidate = res.response.text().trim();
    if (!candidate || candidate.length < 25) {
      return { text: templateDraft, polished: false, fallbackReason: 'Empty AI polish output' };
    }

    // Check 1: No newly invented numbers, currencies, percentages, timeframes, URLs, or emails
    const sourceCorpus = normalizeTextForInclusionCheck(`${templateDraft}\n${allowedFactsText}`);
    const candidateFacts = extractFactTokensToVerify(candidate);
    for (const factToken of candidateFacts) {
      if (!sourceCorpus.includes(normalizeTextForInclusionCheck(factToken))) {
        return {
          text: templateDraft,
          polished: false,
          fallbackReason: `Rejected ungrounded factual token "${factToken}"`,
        };
      }
    }

    // Check 2: Commercial claim validator against verified knowledge
    const claimCheck = validateCommercialClaims(candidate, {
      companyKnowledge: knowledgeItems,
    });
    if (!claimCheck.isValid) {
      return {
        text: templateDraft,
        polished: false,
        fallbackReason: `Commercial validator rejected wording: ${claimCheck.issues.join('; ')}`,
      };
    }

    // Check 3: Prevent unrelated service pitches in PRODUCT / GENERAL domains
    const domainCheck = DomainControlRegistry.verifyResponseDomainPurity(domain, candidate, customerMessage);
    if (!domainCheck.isPure) {
      return {
        text: templateDraft,
        polished: false,
        fallbackReason: `Domain purity guard rejected wording: ${domainCheck.violations.join('; ')}`,
      };
    }

    return { text: candidate, polished: true };
  } catch (err) {
    return {
      text: templateDraft,
      polished: false,
      fallbackReason: (err as Error).message,
    };
  }
}

/**
 * Simple, deterministic, company-dataset-driven email responder:
 * Company Information -> Question Understanding -> Tenant-Isolated Dataset Retrieval ->
 * Deterministic Reply Template -> Strict Optional Language Polish -> Fact Integrity Check.
 */
export async function generateSimpleCompanyEmailReply(
  input: SimpleEmailReplyInput
): Promise<SimpleEmailReplyOutput> {
  const {
    companyId,
    companyContext,
    subject,
    messageText,
    senderEmail,
    senderName,
    supportEmail,
    intent,
    isSameThread,
  } = input;

  const trimmedBody = (messageText || '').trim();

  // Only suppress pure closing thank-yous when continuing an active already-replied thread
  if (isSameThread && trimmedBody && isCourtesyClosing(trimmedBody)) {
    return {
      reply: '',
      requiresReply: false,
      templateType: 'COURTESY_NO_REPLY',
      matchedKnowledgeIds: [],
      matchedCategories: [],
      usedAiWordingPolish: false,
    };
  }

  const firstName = cleanCustomerFirstName(senderName, senderEmail);
  const greeting = firstName ? `Hi ${firstName},` : 'Hello,';

  // 1. Understand customer questions & identify relevant information categories
  const parsedQuestions = splitCustomerQuestions(subject, trimmedBody, intent);
  const resolvedBuckets = await runLightweightUnderstandingIfNeeded(subject, trimmedBody, parsedQuestions);
  const bucketSet = new Set(resolvedBuckets);

  // 2. Load STRICTLY THIS COMPANY'S saved dataset from PostgreSQL (zero cross-tenant mixing)
  const dbKnowledge = await prisma.companyKnowledge.findMany({
    where: {
      companyId,
      enabled: true,
    },
    orderBy: [{ verified: 'desc' }, { updatedAt: 'desc' }],
  });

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

  const structuredSnippets = buildStructuredCompanyInfoSnippets(
    companyContext,
    bucketSet,
    `${subject} ${trimmedBody}`
  );

  // Convert company knowledge items for reuse with commercialClaimValidator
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

  // 3. Retrieve relevant verified records using existing knowledgeRetrieval module
  const extractedQuestions: ExtractedQuestion[] = parsedQuestions.map((q, idx) => ({
    id: `q_${idx + 1}`,
    questionText: q.questionText,
    normalizedQuestion: q.questionText.toLowerCase(),
    intentCategory: q.intentCategory,
    entities: {
      productsOrServices: [],
      quantities: [],
      pricesOrBudgets: [],
      datesOrTimelines: [],
      constraints: [],
    },
    missingInformation: [],
    rawFragment: q.questionText,
  }));

  let retrievedItems: RetrievedEvidenceItem[] = [];
  let hasEvidenceConflict = false;
  let unaddressedQuestionCount = 0;

  if (rawCandidates.length > 0) {
    const retrieval = await retrieveKnowledgeForInquiry(companyId, extractedQuestions, {
      limit: 4,
      minScoreThreshold: 0.22,
      includeUnverified: true,
      inMemoryCandidates: rawCandidates,
    });

    const seenKnowledgeIds = new Set<string>();
    for (const qRes of retrieval.questionsResults) {
      if (qRes.hasConflicts) hasEvidenceConflict = true;
      // Pick top non-conflicted items above meaningful relevance threshold
      const goodMatches = qRes.topEvidence.filter(
        (ev) => ev.similarityScore >= 0.25 && !ev.isExpired && !ev.isNotYetEffective
      );
      if (goodMatches.length === 0) {
        unaddressedQuestionCount++;
      } else {
        for (const match of goodMatches.slice(0, 2)) {
          if (!seenKnowledgeIds.has(match.knowledgeId)) {
            seenKnowledgeIds.add(match.knowledgeId);
            retrievedItems.push(match);
          }
        }
      }
    }

    // Category fallback: ONLY when lexical overlap missed AND either:
    //  (a) the inquiry is a generic catalog/overview question ("What pricing plans do you have?"), OR
    //  (b) at least one specific topic word overlaps with the category item's title/content.
    // Never substitute unrelated product pricing (e.g. "Widget Pro") when asked about an unsupported service/item!
    if (retrievedItems.length === 0 && bucketSet.size > 0) {
      const categoryFilterMap: Record<ParsedQuestionTopic['categoryBucket'], string[]> = {
        pricing: ['pricing', 'pricing_rules', 'commercial', 'packages', 'plans'],
        policies: ['policies', 'policy', 'commercial_policies', 'delivery_policies', 'refunds', 'returns', 'shipping', 'terms', 'legal'],
        productsAndServices: ['services', 'service', 'products', 'product', 'packages', 'capabilities'],
        companyDetails: ['company', 'about', 'general', 'overview'],
        faqAndSupport: ['communication', 'communication_preferences', 'faq', 'faqs', 'support', 'partnerships', 'company'],
      };
      const wantedCats = new Set<string>();
      for (const b of bucketSet) {
        for (const c of categoryFilterMap[b] || []) wantedCats.add(c);
      }
      const specificTopics = extractSpecificUnmatchedTopics(subject, trimmedBody, companyContext.name);
      const isGenericCatalogAsk = specificTopics.length === 0;
      const catMatched = rawCandidates.filter((c) => {
        if (!wantedCats.has((c.category || '').toLowerCase())) return false;
        if (isGenericCatalogAsk) return true;
        const haystack = `${c.title} ${c.content}`.toLowerCase();
        return specificTopics.some((t) => haystack.includes(t));
      });
      for (const c of catMatched.slice(0, 3)) {
        retrievedItems.push({
          id: `cat_${c.id}`,
          knowledgeId: c.id,
          companyId: c.companyId,
          title: c.title,
          category: c.category,
          excerptText: c.content.slice(0, 400),
          fullContentSnippet: c.content.slice(0, 600),
          similarityScore: 0.5,
          lexicalScore: 0.5,
          semanticScore: 0,
          verified: c.verified,
          enabled: true,
          status: c.status || 'VERIFIED',
          isExpired: false,
          isNotYetEffective: false,
          isUnverified: !c.verified,
          isConflicted: false,
          matchedKeywords: [],
        });
      }
    }
  }

  // Filter out contradictory items cleanly so we never pick an arbitrary conflicting rule
  const cleanRetrieved = retrievedItems.filter((item) => !item.isConflicted);
  const supportContactClause = buildSupportContactText(companyContext, supportEmail);
  const signatureBlock =
    companyContext.signatureEnabled && companyContext.signature?.trim()
      ? `\n\n${companyContext.signature.trim()}`
      : `\n\nBest regards,\n${companyContext.name} Team`;

  // 4. Select Reply Template & Insert Verified Information
  const matchedFactsParagraphs: string[] = [];
  for (const s of structuredSnippets) {
    matchedFactsParagraphs.push(`- ${s.title}: ${s.content}`);
  }
  for (const ev of cleanRetrieved.slice(0, 4)) {
    const rawCandidate = rawCandidates.find((c) => c.id === ev.knowledgeId);
    const factBody = (rawCandidate?.content || ev.fullContentSnippet || ev.excerptText).trim();
    const compactFact = factBody.length > 480 ? `${factBody.slice(0, 477)}...` : factBody;
    matchedFactsParagraphs.push(`- ${ev.title}: ${compactFact}`);
  }

  let templateType: SimpleEmailReplyOutput['templateType'];
  let templateReply: string;

  if (matchedFactsParagraphs.length === 0 || hasEvidenceConflict) {
    templateType = 'NOT_COVERED_WITH_CONTACT';
    const conflictNote = hasEvidenceConflict
      ? 'We currently have multiple policies on file for this topic that require confirmation by our team.'
      : `The specific information you requested is not currently available in ${companyContext.name}'s saved company records.`;
    const contactSentence = supportContactClause
      ? `Please contact our support team${supportContactClause}, and a team member will follow up with the accurate details.`
      : `A member of our team will review your message and follow up directly with accurate details.`;
    templateReply = `${greeting}\n\nThank you for reaching out to ${companyContext.name}.\n\n${conflictNote} ${contactSentence}${signatureBlock}`;
  } else if (unaddressedQuestionCount > 0 && parsedQuestions.length > 1) {
    templateType = 'PARTIAL_MATCH_WITH_CONTACT';
    const contactSentence = supportContactClause
      ? `For any specific details not covered above (such as order-specific updates or unlisted items), that information is not currently available here — please contact our support team${supportContactClause} so we can assist you directly.`
      : `For any specific details not covered above, that information is not currently available in our saved company records and a team member will assist you directly.`;
    templateReply = `${greeting}\n\nThank you for contacting ${companyContext.name}. Here is the information we have on file:\n\n${matchedFactsParagraphs.join('\n')}\n\n${contactSentence}${signatureBlock}`;
  } else {
    templateType = 'COMPANY_DATASET_MATCHED';
    templateReply = `${greeting}\n\nThank you for contacting ${companyContext.name}. Based on our company information:\n\n${matchedFactsParagraphs.join('\n')}\n\nPlease let us know if you have any other questions.${signatureBlock}`;
  }

  // 5. Optional lightweight AI wording improvement (ONLY when verified facts were matched, strictly fact-checked)
  let finalReply = templateReply;
  let usedAiWordingPolish = false;
  let polishFallbackReason: string | undefined;

  if (templateType !== 'NOT_COVERED_WITH_CONTACT' && matchedFactsParagraphs.length > 0) {
    const allowedFactsText = [
      ...structuredSnippets.map((s) => `${s.title}: ${s.content}`),
      ...cleanRetrieved.map((ev) => {
        const rawCandidate = rawCandidates.find((c) => c.id === ev.knowledgeId);
        return `${ev.title}: ${rawCandidate?.content || ev.fullContentSnippet}`;
      }),
      supportEmail || '',
      companyContext.phone || '',
      companyContext.website || '',
    ].join('\n');

    const activeDomain = DomainControlRegistry.resolveDomainForIntent(intent || 'general_inquiry');
    const polishRes = await polishReplyWordingSafely({
      templateDraft: templateReply,
      allowedFactsText,
      knowledgeItems: validatorKnowledgeItems,
      tone: companyContext.tone || undefined,
      domain: activeDomain,
      customerMessage: trimmedBody,
    });
    finalReply = polishRes.text;
    usedAiWordingPolish = polishRes.polished;
    polishFallbackReason = polishRes.fallbackReason;
  }

  // Ensure configured signature remains intact if polish altered closing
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
    matchedKnowledgeIds: cleanRetrieved.map((item) => item.knowledgeId),
    matchedCategories: Array.from(bucketSet),
    usedAiWordingPolish,
    polishFallbackReason,
  };
}
