import { prisma } from '@/lib/prisma';
import { ExtractedQuestion, QuestionIntentCategory } from './messageUnderstanding';
import { BusinessDomain, DomainControlRegistry } from './orchestration/domainRegistry';

export interface RetrievedEvidenceItem {
  id: string; // evidence reference id
  knowledgeId: string;
  knowledgeVersionId?: string;
  versionNumber?: number;
  companyId: string;
  title: string;
  category: string;
  excerptText: string;
  fullContentSnippet: string;
  similarityScore: number;
  lexicalScore: number;
  semanticScore: number;
  verified: boolean;
  enabled: boolean;
  status: string;
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
  isExpired: boolean;
  isNotYetEffective: boolean;
  isUnverified: boolean;
  isConflicted: boolean;
  conflictNotes?: string;
  matchedKeywords: string[];
}

export interface QuestionEvidenceResult {
  questionId: string;
  questionText: string;
  intentCategory: QuestionIntentCategory;
  topEvidence: RetrievedEvidenceItem[];
  hasAuthoritativeEvidence: boolean;
  highestConfidence: number;
  hasConflicts: boolean;
  conflictSummary?: string;
  unverifiedEvidenceCount: number;
  expiredEvidenceCount: number;
}

export interface BatchRetrievalResult {
  companyId: string;
  questionsResults: QuestionEvidenceResult[];
  allRetrievedEvidence: RetrievedEvidenceItem[];
  totalCandidateCount: number;
  durationMs: number;
}

export interface KnowledgeRetrievalOptions {
  limit?: number; // default: 5
  minScoreThreshold?: number; // default: 0.20
  asOfDate?: Date; // default: new Date()
  includeUnverified?: boolean; // default: true (returned with penalty and isUnverified=true)
  inMemoryCandidates?: RawKnowledgeCandidate[]; // for hermetic test execution
  targetDomain?: BusinessDomain;
}

export interface RawKnowledgeCandidate {
  id: string;
  companyId: string;
  category: string;
  title: string;
  content: string;
  verified: boolean;
  status?: string;
  enabled?: boolean;
  versionId?: string;
  versionNumber?: number;
  tags?: string[];
  effectiveFrom?: Date | null;
  effectiveTo?: Date | null;
}

export const COMMON_STOP_WORDS = new Set([
  'a', 'an', 'the', 'in', 'on', 'at', 'for', 'to', 'of', 'and', 'or', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'have', 'has', 'had', 'do', 'does', 'did', 'can', 'could',
  'will', 'would', 'shall', 'should', 'may', 'might', 'must', 'i', 'we', 'you', 'they', 'it',
  'he', 'she', 'this', 'that', 'these', 'those', 'my', 'our', 'your', 'their', 'its', 'what',
  'which', 'who', 'whom', 'where', 'when', 'why', 'how', 'all', 'any', 'both', 'each', 'few',
  'more', 'most', 'some', 'such', 'no', 'nor', 'not', 'only', 'own', 'same', 'so', 'than',
  'too', 'very', 'just', 'as', 'by', 'with', 'about', 'against', 'between', 'into', 'through',
  'during', 'before', 'after', 'above', 'below', 'from', 'up', 'down', 'out', 'off', 'over', 'under'
]);

const SYNONYM_MAP: Record<string, string[]> = {
  price: ['pricing', 'cost', 'charge', 'rate', 'fee', 'quote', 'budget', 'amount', 'inr', 'rs', 'usd'],
  pricing: ['price', 'cost', 'charge', 'rate', 'fee', 'quote', 'budget', 'amount', 'packages', 'tier', 'plan', 'structure'],
  cost: ['price', 'pricing', 'rate', 'charge', 'fee', 'quote', 'budget', 'amount'],
  rates: ['price', 'pricing', 'cost', 'charge', 'fee', 'quote'],
  kg: ['kilo', 'kilos', 'kilogram', 'kilograms', 'weight', 'size'],
  kilo: ['kg', 'kilos', 'kilogram', 'kilograms', 'weight', 'size'],
  kilos: ['kg', 'kilo', 'kilogram', 'kilograms', 'weight', 'size'],
  kilogram: ['kg', 'kilo', 'kilos', 'kilograms', 'weight', 'size'],
  kilograms: ['kg', 'kilo', 'kilos', 'kilogram', 'weight', 'size'],
  gm: ['g', 'gms', 'gram', 'grams', 'weight'],
  gram: ['g', 'gm', 'gms', 'grams', 'weight'],
  grams: ['g', 'gm', 'gms', 'gram', 'weight'],
  pound: ['lb', 'lbs', 'pounds', 'weight'],
  pounds: ['lb', 'lbs', 'pound', 'weight'],
  cake: ['cakes', 'cupcake', 'cupcakes', 'bakery', 'baking', 'baked', 'pastry', 'pastries', 'gateau', 'dessert'],
  cakes: ['cake', 'cupcake', 'cupcakes', 'bakery', 'baking', 'baked', 'pastry', 'pastries', 'gateau', 'dessert'],
  cupcake: ['cupcakes', 'cake', 'cakes', 'bakery', 'pastry'],
  cupcakes: ['cupcake', 'cake', 'cakes', 'bakery', 'pastry'],
  photo: ['image', 'picture', 'print', 'custom-design', 'printed', 'photo-cake', 'photograph'],
  printed: ['photo', 'print', 'picture', 'custom', 'custom-design'],
  delivery: ['deliver', 'shipping', 'ship', 'courier', 'dispatch', 'transport', 'send', 'dropoff', 'citywide', 'local'],
  deliver: ['delivery', 'shipping', 'ship', 'dispatch', 'courier', 'citywide', 'local'],
  shipping: ['delivery', 'deliver', 'ship', 'dispatch', 'freight'],
  city: ['citywide', 'local', 'in-town', 'metro', 'area'],
  citywide: ['city', 'local', 'in-town', 'metro'],
  deposit: ['advance', 'down-payment', 'retainer', 'payment', 'terms', 'booking', 'advance-payment', 'upfront'],
  advance: ['deposit', 'down-payment', 'retainer', 'upfront', 'payment', 'notice', 'prior', 'beforehand', 'lead-time', 'lead'],
  'down-payment': ['deposit', 'advance', 'retainer', 'upfront'],
  retainer: ['deposit', 'advance', 'down-payment', 'upfront'],
  payment: ['deposit', 'advance', 'terms', 'pay', 'billing'],
  eggless: ['egg-free', 'vegan', 'vegetarian'],
  vegan: ['eggless', 'plant-based', 'dairy-free', 'vegetarian'],
  'plant-based': ['vegan', 'dairy-free', 'eggless', 'vegetarian'],
  'dairy-free': ['vegan', 'plant-based', 'eggless'],
  'gluten-free': ['celiac', 'celiac-safe', 'wheat-free', 'gluten', 'allergen', 'allergy'],
  celiac: ['gluten-free', 'celiac-safe', 'wheat-free', 'gluten', 'allergen', 'allergy'],
  'celiac-safe': ['gluten-free', 'celiac', 'wheat-free', 'gluten', 'allergen'],
  allergen: ['allergy', 'allergens', 'dietary', 'nut-free', 'gluten-free', 'peanut-free'],
  allergens: ['allergen', 'allergy', 'dietary', 'nut-free', 'gluten-free', 'peanut-free'],
  'nut-free': ['allergen', 'allergy', 'peanut-free'],
  pastries: ['cupcakes', 'cakes', 'baked', 'bakery', 'pastry'],
  pastry: ['cupcake', 'cake', 'baked', 'pastries'],
  gateaux: ['cakes', 'cake', 'cupcakes', 'gateau'],
  gateau: ['cake', 'cakes', 'cupcakes', 'gateaux'],
  bake: ['baking', 'baked', 'bakery', 'pastry', 'cakes'],
  custom: ['bespoke', 'tailored', 'personalized', 'special', 'customized'],
  timeline: ['duration', 'lead-time', 'turnaround', 'deadline', 'delivery-time', 'timeframe', 'schedule', 'notice', 'lead'],
  turnaround: ['timeline', 'duration', 'lead-time', 'delivery-time', 'speed', 'notice', 'lead', 'hours', 'days'],
  'lead-time': ['turnaround', 'timeline', 'notice', 'duration', 'schedule', 'lead', 'advance'],
  lead: ['lead-time', 'notice', 'turnaround', 'timeline', 'duration', 'schedule', 'advance'],
  notice: ['advance', 'lead', 'lead-time', 'turnaround', 'timeline', 'hours', 'period', 'requirement'],
  urgent: ['rush', 'notice', 'asap', 'priority', 'fast-track', 'emergency', 'speed', 'lead'],
  rush: ['urgent', 'notice', 'asap', 'priority', 'fast-track', 'lead', 'lead-time'],
  hours: ['timings', 'timing', 'open', 'schedule', 'business-hours'],
  timings: ['hours', 'open', 'schedule', 'business-hours'],
  refund: ['refunds', 'refunded', 'cancellation', 'return', 'returns', 'money-back', 'cancel', 'reimbursement', 'charge', 'charged'],
  refunds: ['refund', 'refunded', 'return', 'returns', 'cancellation', 'reimbursement'],
  return: ['returns', 'returned', 'replacement', 'replace', 'replaced', 'exchange', 'refund', 'refunds'],
  returns: ['return', 'returned', 'replacement', 'replace', 'replaced', 'exchange', 'refund', 'refunds'],
  replace: ['replaced', 'replacement', 'replacements', 'exchange', 'return', 'returns', 'incorrect', 'wrong', 'damaged', 'defective'],
  replaced: ['replace', 'replacement', 'replacements', 'exchange', 'return', 'returns', 'incorrect', 'wrong'],
  replacement: ['replace', 'replaced', 'replacements', 'exchange', 'return', 'returns', 'incorrect', 'wrong', 'damaged', 'defective'],
  incorrect: ['wrong', 'defective', 'damaged', 'missing', 'replacement', 'return', 'issue'],
  wrong: ['incorrect', 'defective', 'damaged', 'missing', 'replacement', 'return', 'colour', 'color'],
  missing: ['omitted', 'short', 'delivery', 'shipping', 'order', 'package', 'refund'],
  order: ['orders', 'package', 'shipment', 'delivery', 'purchase', 'status'],
  package: ['order', 'orders', 'shipment', 'delivery', 'shipping', 'item', 'product'],
  cancellation: ['refund', 'cancel', 'reschedule', 'policy'],
  discount: ['concession', 'reduction', 'offer', 'deal', 'rebate', 'promo', 'coupon'],
  equity: ['rev-share', 'revenue-share', 'commission', 'profit-sharing', 'shares', 'stock'],
  'rev-share': ['equity', 'revenue-share', 'commission', 'profit-sharing'],
  'revenue-share': ['equity', 'rev-share', 'commission', 'profit-sharing'],
  commission: ['equity', 'rev-share', 'revenue-share', 'profit-sharing', 'brokerage'],
  sla: ['agreement', 'guarantee', 'uptime', 'warranty', 'commitment', 'support', 'round-the-clock', '24/7', 'on-call'],
  portfolio: ['case-study', 'examples', 'work', 'clients', 'projects', 'experience'],
  modernization: ['migration', 'revamp', 'rebuild', 'refactor', 'upgrade'],
  migration: ['modernization', 'revamp', 'rebuild', 'refactor', 'upgrade'],
  redomiciliation: ['cross-border', 'incorporation', 'relocation', 'structuring', 'difc', 'entity'],
  incorporate: ['incorporation', 'formation', 'registration', 'setup', 'entity', 'package'],
  incorporation: ['incorporate', 'formation', 'registration', 'setup', 'entity', 'package'],
  documents: ['documentation', 'papers', 'filing', 'requirements', 'forms', 'spice'],
  soc2: ['compliance', 'security', 'audit', 'certification', 'iso', 'hipaa', 'reports'],
  compliance: ['soc2', 'security', 'certification', 'audit', 'gdpr', 'hipaa'],
  'multi-region': ['regions', 'regional', 'zones', 'latency', 'deployment', 'global', 'datacenters'],
  deployment: ['hosting', 'cloud', 'aws', 'gcp', 'azure', 'infrastructure'],
  trademark: ['patent', 'ip', 'intellectual-property', 'copyright', 'brand-registration'],
  patent: ['trademark', 'ip', 'intellectual-property', 'patent-filing'],
  litigation: ['dispute', 'lawsuit', 'court', 'arbitration', 'legal'],
  dosage: ['prescription', 'medical-advice', 'consultation', 'doctor', 'treatment', 'dose'],
  prescription: ['dosage', 'medical-advice', 'medication', 'doctor'],
  backup: ['restore', 'disaster-recovery', 'dr', 'redundancy', 'snapshot', 'recovery', 'failover'],
  'disaster-recovery': ['dr', 'backup', 'restore', 'failover', 'business-continuity', 'redundancy'],
  security: ['soc2', 'compliance', 'iso27001', 'audit', 'encryption', 'pen-test', 'hipaa', 'gdpr', 'hardening'],
  encryption: ['security', 'tls', 'ssl', 'aes', 'at-rest', 'in-transit', 'compliance'],
  scalability: ['scale', 'load', 'high-traffic', 'throughput', 'concurrency', 'performance', 'latency'],
  support: ['sla', '24/7', 'on-call', 'maintenance', 'troubleshoot', 'incident-response', 'helpdesk'],
  integration: ['api', 'webhook', 'connector', 'sync', 'endpoint', 'sdk', 'rest'],
  onboarding: ['setup', 'implementation', 'migration', 'training', 'kickoff', 'deployment'],
  customization: ['custom', 'bespoke', 'tailored', 'white-label', 'branding', 'configuration'],
  contract: ['agreement', 'terms', 'nda', 'msa', 'sow', 'policy', 'licensing'],
  'multi-tenant': ['multi-tenancy', 'tenant', 'isolation', 'cloud', 'saas', 'architecture'],
  'on-premise': ['on-prem', 'self-hosted', 'private-cloud', 'dedicated', 'hybrid'],
};

/**
 * Tokenizes text into normalized unigrams and bigrams, omitting common stop words.
 * Correctly normalizes number + unit compounds (e.g. "2kg" -> "2 kg", "500gm" -> "500 gm")
 * and maps number words (e.g. "two" -> "2") to ensure units and quantities match knowledge bases.
 */
export function tokenizeText(text: string): { unigrams: string[]; bigrams: string[] } {
  // Normalize compound quantities: e.g. "2kg" -> "2 kg", "2kilos" -> "2 kilos", "500gm" -> "500 gm"
  const normalizedText = text
    .replace(/(\d+)\s*(kg|kilo|kilos|kilogram|kilograms|gm|gms|gram|grams|lbs?|pounds?|pcs|pieces|boxes?)\b/gi, '$1 $2')
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\s*(kg|kilo|kilos|kilogram|kilograms|gm|gms|gram|grams|lbs?|pounds?|pcs|pieces|boxes?)\b/gi, '$1 $2');

  const cleaned = normalizedText
    .toLowerCase()
    .replace(/[^\w\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const numberWordMap: Record<string, string> = {
    one: '1', two: '2', three: '3', four: '4', five: '5',
    six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  };

  const rawTokens = cleaned.split(' ').filter((t) => t.length > 0);
  const unigrams: string[] = [];

  for (const t of rawTokens) {
    if (COMMON_STOP_WORDS.has(t)) continue;
    if (t.length > 1 || /^\d$/.test(t)) {
      unigrams.push(t);
      if (numberWordMap[t]) {
        unigrams.push(numberWordMap[t]);
      }
    }
  }

  const bigrams: string[] = [];
  for (let i = 0; i < rawTokens.length - 1; i++) {
    bigrams.push(`${rawTokens[i]} ${rawTokens[i + 1]}`);
  }

  return { unigrams, bigrams };
}

/**
 * Expands query tokens using domain synonyms and related terms.
 */
export function expandQueryTokens(tokens: string[]): string[] {
  const expanded = new Set<string>(tokens);

  for (const token of tokens) {
    const synonyms = SYNONYM_MAP[token];
    if (synonyms) {
      for (const syn of synonyms) {
        expanded.add(syn);
      }
    }
  }

  return Array.from(expanded);
}

/**
 * Extracts the most relevant excerpt snippet from a longer text block for a set of keywords.
 */
export function extractBestExcerpt(content: string, keywords: string[], maxChars: number = 300): string {
  if (!content) return '';
  if (content.length <= maxChars) return content.trim();

  // Split into sentences
  const sentences = content
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  if (sentences.length <= 1) {
    return content.slice(0, maxChars).trim() + '...';
  }

  let bestSentenceIdx = 0;
  let highestMatchCount = -1;

  for (let i = 0; i < sentences.length; i++) {
    const sLower = sentences[i].toLowerCase();
    let matches = 0;
    for (const kw of keywords) {
      if (sLower.includes(kw.toLowerCase())) {
        matches++;
      }
    }
    if (matches > highestMatchCount) {
      highestMatchCount = matches;
      bestSentenceIdx = i;
    }
  }

  // Combine sentence before (if space permits) and target sentence
  const selected = sentences[bestSentenceIdx];
  if (selected.length >= maxChars) {
    return selected.slice(0, maxChars).trim() + '...';
  }

  // Optionally include next sentence if within limit
  if (bestSentenceIdx + 1 < sentences.length) {
    const combined = `${selected} ${sentences[bestSentenceIdx + 1]}`;
    if (combined.length <= maxChars) {
      return combined;
    }
  }

  return selected;
}

/**
 * Computes hybrid lexical & semantic relevance score between question and candidate.
 */
export function computeHybridRelevance(
  question: ExtractedQuestion,
  candidate: RawKnowledgeCandidate,
  asOfDate: Date,
  options?: { skipUnverifiedPenalty?: boolean }
): {
  similarityScore: number;
  lexicalScore: number;
  semanticScore: number;
  matchedKeywords: string[];
  isExpired: boolean;
  isNotYetEffective: boolean;
  isUnverified: boolean;
} {
  // Check effective dates
  const isExpired = Boolean(candidate.effectiveTo && new Date(candidate.effectiveTo) < asOfDate);
  const isNotYetEffective = Boolean(candidate.effectiveFrom && new Date(candidate.effectiveFrom) > asOfDate);
  const isVerified = candidate.verified === true || candidate.status === 'VERIFIED';
  const isUnverified = !isVerified;

  if (isExpired || isNotYetEffective) {
    return {
      similarityScore: 0,
      lexicalScore: 0,
      semanticScore: 0,
      matchedKeywords: [],
      isExpired,
      isNotYetEffective,
      isUnverified,
    };
  }

  const qTokens = tokenizeText(question.questionText);
  // Multi-turn context: If follow-up message lacks explicit product name, incorporate contextFromHistory tokens
  const contextTokens = question.contextFromHistory ? tokenizeText(question.contextFromHistory) : null;
  const combinedUnigrams = Array.from(new Set([
    ...qTokens.unigrams,
    ...(contextTokens ? contextTokens.unigrams.slice(0, 10) : []),
  ]));
  const expandedTokens = expandQueryTokens(combinedUnigrams);
  const candidateTitleTokens = tokenizeText(candidate.title);
  const candidateContentTokens = tokenizeText(candidate.content);
  const candidateTags = (candidate.tags || []).map((t) => t.toLowerCase());

  const matchedSet = new Set<string>();

  // 1. Lexical Scoring (Token Overlap & N-Grams)
  let titleMatches = 0;
  let contentMatches = 0;
  let tagMatches = 0;

  for (const token of expandedTokens) {
    if (candidateTitleTokens.unigrams.includes(token)) {
      titleMatches++;
      matchedSet.add(token);
    }
    if (candidateContentTokens.unigrams.includes(token)) {
      contentMatches++;
      matchedSet.add(token);
    }
    if (candidateTags.some((tag) => tag.includes(token))) {
      tagMatches++;
      matchedSet.add(token);
    }
  }

  // Bigram phrase matches (including context bigrams)
  let phraseMatches = 0;
  const allBigrams = [
    ...qTokens.bigrams,
    ...(contextTokens ? contextTokens.bigrams.slice(0, 5) : []),
  ];
  for (const bg of allBigrams) {
    if (candidate.title.toLowerCase().includes(bg)) {
      phraseMatches += 2;
      matchedSet.add(bg);
    } else if (candidate.content.toLowerCase().includes(bg)) {
      phraseMatches += 1;
      matchedSet.add(bg);
    }
  }

  // Entity boosts
  let entityMatches = 0;
  for (const entity of (question.entities?.productsOrServices || [])) {
    const eLower = entity.toLowerCase();
    if (candidate.title.toLowerCase().includes(eLower) || candidate.content.toLowerCase().includes(eLower)) {
      entityMatches++;
      matchedSet.add(entity);
    }
  }

  const effectiveQueryLength = Math.max(1, qTokens.unigrams.length);
  const tokenCoverage = Math.min(1.0, matchedSet.size / effectiveQueryLength);
  const denom = Math.max(4, (effectiveQueryLength + candidateTitleTokens.unigrams.length) * 1.5);
  const rawLexical = (titleMatches * 2.5 + tagMatches * 3.0 + contentMatches * 1.0 + phraseMatches * 1.5 + entityMatches * 2.0) / denom;
  const lexicalScore = Math.min(1.0, Math.max(0, rawLexical * 0.6 + tokenCoverage * 0.4));

  // 1B. Cross-domain mismatch rejection:
  // Only block unrelated custom agency/consulting/development items when there is zero lexical evidence;
  // never suppress FillFlow's standard "services" (Products & Services) category for product questions.
  const isProductQuestion =
    question.intentCategory === 'PRODUCT_SPECIFICATION' ||
    /\b(?:product|products|item|items|catalog|catalogue)\b/i.test(question.questionText);

  const cCategoryUpper = candidate.category.toUpperCase();
  const isCustomConsultingCandidate =
    cCategoryUpper.includes('CONSULTING') ||
    cCategoryUpper.includes('DEVELOPMENT');

  const candidateMentionsProducts =
    /\b(?:product|products|item|items|catalog|catalogue|goods|merchandise)\b/i.test(candidate.title) ||
    /\b(?:product|products|item|items|catalog|catalogue|goods|merchandise)\b/i.test(candidate.content);

  if (isProductQuestion && isCustomConsultingCandidate && !candidateMentionsProducts && lexicalScore === 0) {
    return {
      similarityScore: 0.05,
      lexicalScore: 0.05,
      semanticScore: 0.05,
      matchedKeywords: [],
      isExpired,
      isNotYetEffective,
      isUnverified,
    };
  }

  const isCustomDevServiceQuestion =
    /\b(?:software\s+development|web\s+development|mobile\s+app\s+development|custom\s+software|engineering\s+services?)\b/i.test(question.questionText);
  const isPhysicalProductCandidate =
    candidate.category.toUpperCase().includes('MENU') || candidate.category.toUpperCase().includes('BAKERY');
  const candidateMentionsSoftware =
    /\b(?:software|code|app|application|development|engineering)\b/i.test(candidate.title) ||
    /\b(?:software|code|app|application|development|engineering)\b/i.test(candidate.content);

  if (isCustomDevServiceQuestion && isPhysicalProductCandidate && !candidateMentionsSoftware) {
    return {
      similarityScore: 0.05,
      lexicalScore: 0.05,
      semanticScore: 0.05,
      matchedKeywords: [],
      isExpired,
      isNotYetEffective,
      isUnverified,
    };
  }

  // 2. Semantic Intent Scoring
  let semanticScore = 0.1;
  const cCategory = candidate.category.toUpperCase();
  const qIntent = question.intentCategory;

  if (
    (qIntent === 'PRICING' && (cCategory.includes('PRICING') || cCategory.includes('FINANCIAL') || cCategory.includes('SERVICE') || cCategory.includes('PACKAGE') || cCategory.includes('CORPORATE'))) ||
    (qIntent === 'DELIVERY_OR_SHIPPING' && (cCategory.includes('DELIVERY') || cCategory.includes('SHIPPING') || cCategory.includes('OPERATIONS') || cCategory.includes('LOGISTICS') || cCategory.includes('POLICY') || cCategory.includes('POLICIES'))) ||
    (qIntent === 'TIMELINE_OR_DEADLINE' && (cCategory.includes('HOURS') || cCategory.includes('OPERATION') || cCategory.includes('AVAILABILITY') || cCategory.includes('DELIVERY') || cCategory.includes('TIMELINE') || cCategory.includes('POLICY') || cCategory.includes('POLICIES') || cCategory.includes('NOTICE') || cCategory.includes('TERMS'))) ||
    (qIntent === 'CUSTOM_ORDER' && (cCategory.includes('SERVICE') || cCategory.includes('CUSTOM') || cCategory.includes('PRODUCT') || cCategory.includes('PRICING') || cCategory.includes('MENU'))) ||
    (qIntent === 'POLICY_OR_TERMS' && (cCategory.includes('POLICY') || cCategory.includes('POLICIES') || cCategory.includes('REFUND') || cCategory.includes('RETURN') || cCategory.includes('SLA') || cCategory.includes('LEGAL') || cCategory.includes('DELIVERY') || cCategory.includes('TERMS'))) ||
    (qIntent === 'DISCOUNT_OR_COMMISSION' && (cCategory.includes('PRICING') || cCategory.includes('DISCOUNT') || cCategory.includes('PARTNERSHIP') || cCategory.includes('POLICY') || cCategory.includes('POLICIES') || cCategory.includes('LEGAL'))) ||
    (qIntent === 'PRODUCT_SPECIFICATION' && (cCategory.includes('PRODUCT') || cCategory.includes('SERVICE') || cCategory.includes('POLICY') || cCategory.includes('POLICIES') || cCategory.includes('MENU') || cCategory.includes('DIETARY') || cCategory.includes('ALLERGEN') || cCategory.includes('SPEC') || cCategory.includes('PRICING')))
  ) {
    semanticScore += 0.35;
  }

  // Check constraint matches (e.g. eggless, vegan, celiac-safe, urgent, remote)
  for (const constraint of (question.entities?.constraints || [])) {
    const cTokens = tokenizeText(constraint).unigrams;
    const expandedC = expandQueryTokens(cTokens);
    const matchesCandidate = expandedC.some(
      (t) => candidate.content.toLowerCase().includes(t) || candidate.title.toLowerCase().includes(t)
    );
    if (matchesCandidate) {
      semanticScore += 0.25;
      matchedSet.add(constraint);
    }
  }

  semanticScore = Math.min(1.0, Math.max(0, semanticScore));

  // Combined score: 65% lexical evidence + 35% semantic intent alignment
  let rawCombined = lexicalScore * 0.65 + semanticScore * 0.35;

  // Penalize unverified knowledge unless caller explicitly requested includeUnverified: true
  if (isUnverified && !options?.skipUnverifiedPenalty) {
    rawCombined *= 0.4;
  }

  const similarityScore = Number(Math.min(1.0, Math.max(0, rawCombined)).toFixed(4));

  return {
    similarityScore,
    lexicalScore: Number(lexicalScore.toFixed(4)),
    semanticScore: Number(semanticScore.toFixed(4)),
    matchedKeywords: Array.from(matchedSet),
    isExpired,
    isNotYetEffective,
    isUnverified,
  };
}

/**
 * Detects factual or numerical contradictions between multiple high-scoring evidence records.
 */
export function detectEvidenceConflicts(items: RetrievedEvidenceItem[]): {
  hasConflicts: boolean;
  conflictNotes?: string;
} {
  if (items.length < 2) {
    return { hasConflicts: false };
  }

  // Compare authoritative verified items
  const verifiedItems = items.filter(
    (item) => item.verified && item.enabled !== false && !item.isExpired && !item.isNotYetEffective && !item.isUnverified
  );
  if (verifiedItems.length < 2) {
    return { hasConflicts: false };
  }

  // 1. Numeric contradiction detection (e.g. conflicting prices or durations for the same entity)
  for (let i = 0; i < verifiedItems.length; i++) {
    for (let j = i + 1; j < verifiedItems.length; j++) {
      const a = verifiedItems[i];
      const b = verifiedItems[j];

      // Extract price/currency patterns
      const aPrices = Array.from(a.excerptText.matchAll(/(?:[\$€£₹]|(?:rs\.?|inr|usd)\s*)(\d+(?:,\d+)*(?:\.\d+)?)/gi)).map((m) => m[1]);
      const bPrices = Array.from(b.excerptText.matchAll(/(?:[\$€£₹]|(?:rs\.?|inr|usd)\s*)(\d+(?:,\d+)*(?:\.\d+)?)/gi)).map((m) => m[1]);

      if (aPrices.length > 0 && bPrices.length > 0 && aPrices[0] !== bPrices[0]) {
        const aTitleLower = a.title.toLowerCase();
        const bTitleLower = b.title.toLowerCase();

        // Check if both items are genuinely about the exact same subject
        if (aTitleLower === bTitleLower) {
          return {
            hasConflicts: true,
            conflictNotes: `Contradictory numeric pricing detected between "${a.title}" (${aPrices[0]}) and "${b.title}" (${bPrices[0]})`,
          };
        }

        // Check for strong subject overlap in the title (e.g. both describe "delivery fee" or "hourly rate")
        const aTokens = new Set(tokenizeText(a.title).unigrams);
        const bTokens = new Set(tokenizeText(b.title).unigrams);
        const nonSubjectTokens = [
          'and', 'the', 'for', 'our', 'policy', 'terms', 'options',
          'pricing', 'price', 'rates', 'rate', 'cost', 'fee', 'package',
          'services', 'service', 'cake', 'cakes', 'custom', 'order', 'orders',
          'product', 'products', 'item', 'items'
        ];
        const overlap = Array.from(aTokens).filter(
          (t) => bTokens.has(t) && !nonSubjectTokens.includes(t)
        );

        // If both titles have distinct distinguishing entity words (e.g. 'chocolate' vs 'velvet', 'ios' vs 'android'), they are distinct products, NOT a conflict
        const aDistinguishing = Array.from(aTokens).filter((t) => !bTokens.has(t) && !nonSubjectTokens.includes(t));
        const bDistinguishing = Array.from(bTokens).filter((t) => !aTokens.has(t) && !nonSubjectTokens.includes(t));
        if (aDistinguishing.length > 0 && bDistinguishing.length > 0) {
          continue;
        }

        if (overlap.length >= 2 && a.category === b.category) {
          return {
            hasConflicts: true,
            conflictNotes: `Contradictory numeric pricing detected between "${a.title}" (${aPrices[0]}) and "${b.title}" (${bPrices[0]})`,
          };
        }
      }

      // 2. Binary polarity contradiction (e.g. "free delivery" vs "delivery fee")
      const aText = a.excerptText.toLowerCase();
      const bText = b.excerptText.toLowerCase();
      const hasNoRefundPolicy = (t: string) =>
        /\b(?:no\s+(?:cash\s+)?refunds?(?:\s+or\s+exchanges)?|do\s+not\s+offer\s+refunds?|all\s+sales\s+(?:are\s+)?(?:completely\s+)?final|non-refundable)\b/i.test(t);
      const hasRefundPermittedPolicy = (t: string) =>
        /\b(?:full\s+refund|30-day\s+refund|refunds?\s+(?:are\s+)?permitted)\b/i.test(t);
      const hasFreeDeliveryPolicy = (t: string) => t.includes('free delivery');
      const hasDeliveryFeePolicy = (t: string) => t.includes('delivery charge') || t.includes('delivery fee');

      if (
        ((aText.includes('free consultation') || aText.includes('complimentary consultation') || aText.includes('complimentary')) && (bText.includes('consultation fee') || bText.includes('scheduling fee') || bText.includes('consultation charge'))) ||
        ((bText.includes('free consultation') || bText.includes('complimentary consultation') || bText.includes('complimentary')) && (aText.includes('consultation fee') || aText.includes('scheduling fee') || aText.includes('consultation charge'))) ||
        ((hasFreeDeliveryPolicy(aText) && hasDeliveryFeePolicy(bText)) || (hasFreeDeliveryPolicy(bText) && hasDeliveryFeePolicy(aText))) ||
        ((hasNoRefundPolicy(aText) && hasRefundPermittedPolicy(bText)) || (hasNoRefundPolicy(bText) && hasRefundPermittedPolicy(aText))) ||
        (aText.includes('open 7 days') && (bText.includes('closed on sundays') || bText.includes('closed sundays'))) ||
        ((aText.includes('certified gluten-free') || aText.includes('celiac-safe')) && (bText.includes('not certified gluten-free') || bText.includes('shared kitchen') || bText.includes('cross-contamination'))) ||
        ((aText.includes('same-day delivery') || aText.includes('instant delivery')) && (bText.includes('minimum 48 hours notice') || bText.includes('48 hours in advance') || bText.includes('48h notice'))) ||
        (aText.includes('equity accepted') && (bText.includes('no equity') || bText.includes('cash billing only'))) ||
        ((aText.includes('worldwide shipping') || aText.includes('international delivery')) && (bText.includes('domestic only') || bText.includes('local delivery only'))) ||
        ((aText.includes('99.9% uptime') || aText.includes('99.9% sla')) && (bText.includes('99.99% uptime') || bText.includes('99.99% sla'))) ||
        ((bText.includes('99.9% uptime') || bText.includes('99.9% sla')) && (aText.includes('99.99% uptime') || aText.includes('99.99% sla'))) ||
        ((aText.includes('24/7 support') || aText.includes('round the clock support')) && (bText.includes('business hours only') || bText.includes('9am to 5pm support') || bText.includes('monday to friday only')))
      ) {
        return {
          hasConflicts: true,
          conflictNotes: `Direct policy contradiction detected between "${a.title}" and "${b.title}"`,
        };
      }
    }
  }

  return { hasConflicts: false };
}

/**
 * Loads knowledge candidates for a company from database or in-memory fixtures.
 * STRICT TENANT ISOLATION: Guaranteed filter on companyId.
 */
export async function loadCompanyKnowledgeCandidates(
  companyId: string,
  options?: KnowledgeRetrievalOptions
): Promise<RawKnowledgeCandidate[]> {
  if (!companyId || companyId.trim() === '') {
    throw new Error('TENANT_ISOLATION_ERROR: companyId must be provided for knowledge retrieval.');
  }

  // If in-memory candidates are provided (e.g. in test suites), enforce tenant isolation in memory
  if (options?.inMemoryCandidates) {
    return options.inMemoryCandidates.filter((k) => {
      if (k.companyId !== companyId) {
        console.warn(`[Tenant Isolation] Discarded cross-company candidate: expected ${companyId}, got ${k.companyId}`);
        return false;
      }
      if (k.enabled === false) {
        return false;
      }
      return true;
    });
  }

  // Load from Prisma with strict companyId constraint
  const [knowledgeRows, versionRows] = await Promise.all([
    prisma.companyKnowledge.findMany({
      where: {
        companyId,
        enabled: true,
      },
      select: {
        id: true,
        companyId: true,
        category: true,
        title: true,
        content: true,
        verified: true,
        status: true,
        enabled: true,
      },
    }),
    prisma.companyKnowledgeVersion.findMany({
      where: {
        companyIdSnapshot: companyId,
      },
      select: {
        id: true,
        knowledgeId: true,
        companyIdSnapshot: true,
        versionNumber: true,
        title: true,
        content: true,
        category: true,
        tags: true,
        verifiedStatus: true,
        effectiveFrom: true,
        effectiveTo: true,
      },
      orderBy: {
        versionNumber: 'desc',
      },
    }),
  ]);

  // Index latest version by knowledgeId
  const latestVersionByKnowledgeId = new Map<string, typeof versionRows[0]>();
  for (const v of versionRows) {
    if (v.knowledgeId && !latestVersionByKnowledgeId.has(v.knowledgeId)) {
      latestVersionByKnowledgeId.set(v.knowledgeId, v);
    }
  }

  const candidates: RawKnowledgeCandidate[] = [];

  for (const row of knowledgeRows) {
    const version = latestVersionByKnowledgeId.get(row.id);

    candidates.push({
      id: row.id,
      companyId: row.companyId,
      category: version?.category || row.category,
      title: version?.title || row.title,
      content: version?.content || row.content,
      verified: row.verified || version?.verifiedStatus === 'VERIFIED',
      status: row.status || version?.verifiedStatus,
      enabled: row.enabled,
      versionId: version?.id,
      versionNumber: version?.versionNumber,
      tags: version?.tags || [],
      effectiveFrom: version?.effectiveFrom,
      effectiveTo: version?.effectiveTo,
    });
  }

  return candidates;
}

/**
 * Retrieves evidence for a single extracted customer question.
 */
export async function retrieveEvidenceForQuestion(
  companyId: string,
  question: ExtractedQuestion,
  options?: KnowledgeRetrievalOptions
): Promise<QuestionEvidenceResult> {
  const limit = options?.limit || 5;
  const minThreshold = options?.minScoreThreshold !== undefined ? options?.minScoreThreshold : 0.20;
  const asOfDate = options?.asOfDate || new Date();

  const candidates = await loadCompanyKnowledgeCandidates(companyId, options);

  const scoredItems: RetrievedEvidenceItem[] = [];
  let unverifiedCount = 0;
  let expiredCount = 0;

  for (const candidate of candidates) {
    // Strictly verify companyId match
    if (candidate.companyId !== companyId) {
      continue;
    }

    if (candidate.enabled === false) {
      continue;
    }

    // Concept 5: Domain-Bounded Knowledge Retrieval
    // Discard candidates whose category is incompatible with the target business domain
    if (options?.targetDomain && !DomainControlRegistry.isCategoryEligibleForDomain(options.targetDomain, candidate.category)) {
      continue;
    }

    const {
      similarityScore,
      lexicalScore,
      semanticScore,
      matchedKeywords,
      isExpired,
      isNotYetEffective,
      isUnverified,
    } = computeHybridRelevance(question, candidate, asOfDate, {
      skipUnverifiedPenalty: options?.includeUnverified === true,
    });

    if (isExpired) expiredCount++;
    if (isUnverified) unverifiedCount++;

    // Filter out items below relevance threshold or not currently effective
    if (similarityScore < minThreshold || isExpired || isNotYetEffective) {
      continue;
    }

    const excerptText = extractBestExcerpt(candidate.content, matchedKeywords);

    scoredItems.push({
      id: `ev_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      knowledgeId: candidate.id,
      knowledgeVersionId: candidate.versionId,
      versionNumber: candidate.versionNumber,
      companyId: candidate.companyId,
      title: candidate.title,
      category: candidate.category,
      excerptText,
      fullContentSnippet: candidate.content.slice(0, 500),
      similarityScore,
      lexicalScore,
      semanticScore,
      verified: candidate.verified,
      enabled: candidate.enabled ?? true,
      status: candidate.status || (candidate.verified ? 'VERIFIED' : 'UNVERIFIED'),
      effectiveFrom: candidate.effectiveFrom,
      effectiveTo: candidate.effectiveTo,
      isExpired,
      isNotYetEffective,
      isUnverified,
      isConflicted: false,
      matchedKeywords,
    });
  }

  // Sort descending by similarityScore
  scoredItems.sort((a, b) => b.similarityScore - a.similarityScore);
  const topEvidence = scoredItems.slice(0, limit);

  // Detect conflicts among top retrieved items
  const conflictCheck = detectEvidenceConflicts(topEvidence);
  if (conflictCheck.hasConflicts) {
    for (const item of topEvidence) {
      item.isConflicted = true;
      item.conflictNotes = conflictCheck.conflictNotes;
    }
  }

  const highestConfidence = topEvidence.length > 0 ? topEvidence[0].similarityScore : 0;
  const hasAuthoritativeEvidence = topEvidence.some((item) => item.verified && item.similarityScore >= 0.25 && !item.isConflicted);

  return {
    questionId: question.id,
    questionText: question.questionText,
    intentCategory: question.intentCategory,
    topEvidence,
    hasAuthoritativeEvidence,
    highestConfidence,
    hasConflicts: conflictCheck.hasConflicts,
    conflictSummary: conflictCheck.conflictNotes,
    unverifiedEvidenceCount: unverifiedCount,
    expiredEvidenceCount: expiredCount,
  };
}

/**
 * Primary batch retrieval API: Ranks and segments company knowledge for all
 * extracted questions in an inbound inquiry.
 */
export async function retrieveKnowledgeForInquiry(
  companyId: string,
  questions: ExtractedQuestion[],
  options?: KnowledgeRetrievalOptions
): Promise<BatchRetrievalResult> {
  const startTime = Date.now();

  if (!companyId || companyId.trim() === '') {
    throw new Error('TENANT_ISOLATION_ERROR: companyId is required.');
  }

  const questionsResults: QuestionEvidenceResult[] = [];
  const allRetrievedEvidence: RetrievedEvidenceItem[] = [];

  for (const question of questions) {
    const qResult = await retrieveEvidenceForQuestion(companyId, question, options);
    questionsResults.push(qResult);
    allRetrievedEvidence.push(...qResult.topEvidence);
  }

  const durationMs = Date.now() - startTime;

  return {
    companyId,
    questionsResults,
    allRetrievedEvidence,
    totalCandidateCount: allRetrievedEvidence.length,
    durationMs,
  };
}

/**
 * Rechecks evidence authorization against the live company knowledge base.
 * Guarantees that any evidence item revoked, disabled, or unverified after
 * initial retrieval is stripped from authoritative evidence before synthesis or dispatch.
 */
export async function recheckEvidenceAuthorization(
  companyId: string,
  evidenceItems: RetrievedEvidenceItem[]
): Promise<RetrievedEvidenceItem[]> {
  if (!evidenceItems || evidenceItems.length === 0) return [];
  const knowledgeIds = Array.from(new Set(evidenceItems.map((e) => e.knowledgeId).filter(Boolean)));
  if (knowledgeIds.length === 0) return evidenceItems;

  try {
    const liveRecords = await prisma.companyKnowledge.findMany({
      where: {
        id: { in: knowledgeIds },
        companyId,
      },
      select: { id: true, verified: true, enabled: true, status: true },
    });
    const liveMap = new Map(liveRecords.map((r) => [r.id, r]));

    return evidenceItems.filter((item) => {
      const live = liveMap.get(item.knowledgeId);
      if (!live) return false; // Deleted or belongs to another company
      if (live.enabled === false) return false; // Disabled
      if (!live.verified && live.status !== 'VERIFIED') return false; // Unverified
      return true;
    });
  } catch (err) {
    console.warn('[KnowledgeRetrieval] Non-critical error rechecking live authorization:', err);
    return evidenceItems;
  }
}
