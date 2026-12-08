/**
 * Concept 3: HashMap / HashSet-Based Domain Control
 *
 * Fast O(1) domain resolution, compatibility verification, knowledge eligibility,
 * and response-type purity enforcement.
 */

export type BusinessDomain =
  | 'PRODUCT'
  | 'SOFTWARE_SERVICE'
  | 'WEBSITE_DEVELOPMENT'
  | 'SUPPORT'
  | 'BILLING'
  | 'PARTNERSHIP'
  | 'GENERAL';

/**
 * 1. Intent-to-Domain Mapping: O(1) HashMap lookup
 */
const INTENT_TO_DOMAIN_MAP = new Map<string, BusinessDomain>([
  ['product_inquiry', 'PRODUCT'],
  ['product_catalog', 'PRODUCT'],
  ['product_pricing', 'PRODUCT'],
  ['product_availability', 'PRODUCT'],
  ['order_inquiry', 'PRODUCT'],
  ['website_development', 'WEBSITE_DEVELOPMENT'],
  ['website_inquiry', 'WEBSITE_DEVELOPMENT'],
  ['web_design', 'WEBSITE_DEVELOPMENT'],
  ['service_inquiry', 'SOFTWARE_SERVICE'],
  ['software_consulting', 'SOFTWARE_SERVICE'],
  ['pricing_request', 'SOFTWARE_SERVICE'], // Default software service pricing if general
  ['cloud_migration', 'SOFTWARE_SERVICE'],
  ['customer_support', 'SUPPORT'],
  ['account_issue', 'SUPPORT'],
  ['technical_support', 'SUPPORT'],
  ['complaint', 'SUPPORT'],
  ['billing_inquiry', 'BILLING'],
  ['refund_request', 'BILLING'],
  ['invoice_question', 'BILLING'],
  ['partnership', 'PARTNERSHIP'],
  ['business_proposal', 'PARTNERSHIP'],
  ['general_inquiry', 'GENERAL'],
  ['information_request', 'GENERAL'],
]);

/**
 * 2. Domain Compatibility Matrix: O(1) HashSet lookups
 * Defines which domains can cross-pollinate and which are strictly incompatible.
 */
const DOMAIN_COMPATIBILITY_MATRIX = new Map<BusinessDomain, Set<BusinessDomain>>([
  [
    'PRODUCT',
    new Set<BusinessDomain>(['PRODUCT', 'SUPPORT', 'BILLING', 'GENERAL']),
  ],
  [
    'WEBSITE_DEVELOPMENT',
    new Set<BusinessDomain>(['WEBSITE_DEVELOPMENT', 'SOFTWARE_SERVICE', 'SUPPORT', 'GENERAL']),
  ],
  [
    'SOFTWARE_SERVICE',
    new Set<BusinessDomain>(['SOFTWARE_SERVICE', 'WEBSITE_DEVELOPMENT', 'SUPPORT', 'GENERAL']),
  ],
  [
    'SUPPORT',
    new Set<BusinessDomain>(['SUPPORT', 'PRODUCT', 'SOFTWARE_SERVICE', 'WEBSITE_DEVELOPMENT', 'BILLING', 'GENERAL']),
  ],
  [
    'BILLING',
    new Set<BusinessDomain>(['BILLING', 'PRODUCT', 'SOFTWARE_SERVICE', 'SUPPORT', 'GENERAL']),
  ],
  [
    'PARTNERSHIP',
    new Set<BusinessDomain>(['PARTNERSHIP', 'GENERAL']),
  ],
  [
    'GENERAL',
    new Set<BusinessDomain>(['GENERAL', 'PRODUCT', 'SOFTWARE_SERVICE', 'WEBSITE_DEVELOPMENT', 'SUPPORT', 'BILLING', 'PARTNERSHIP']),
  ],
]);

/**
 * 3. Eligible Knowledge Categories per Domain: O(1) Set lookups
 */
const DOMAIN_KNOWLEDGE_CATEGORIES = new Map<BusinessDomain, Set<string>>([
  [
    'PRODUCT',
    new Set<string>([
      'products',
      'product',
      'catalog',
      'catalogue',
      'menu',
      'bakery',
      'pricing',
      'shipping',
      'delivery',
      'availability',
      'orders',
      'faq',
      'general',
      'policies',
    ]),
  ],
  [
    'WEBSITE_DEVELOPMENT',
    new Set<string>([
      'services',
      'web_development',
      'web_design',
      'portfolio',
      'pricing',
      'rates',
      'scoping',
      'process',
      'faq',
      'general',
      'policies',
    ]),
  ],
  [
    'SOFTWARE_SERVICE',
    new Set<string>([
      'services',
      'capabilities',
      'engineering',
      'cloud',
      'devops',
      'consulting',
      'pricing',
      'rates',
      'tech_stack',
      'faq',
      'general',
      'policies',
    ]),
  ],
  [
    'SUPPORT',
    new Set<string>([
      'support',
      'troubleshooting',
      'faq',
      'operations',
      'policies',
      'policy',
      'returns',
      'return',
      'refunds',
      'refund',
      'orders',
      'order',
      'shipping',
      'delivery',
      'products',
      'product',
      'services',
      'company',
      'commercial',
      'pricing',
      'billing',
      'payments',
      'communication',
      'general',
    ]),
  ],
  [
    'BILLING',
    new Set<string>([
      'billing',
      'invoicing',
      'payments',
      'refunds',
      'pricing',
      'policies',
      'terms',
      'general',
    ]),
  ],
  [
    'PARTNERSHIP',
    new Set<string>([
      'partnership',
      'company_overview',
      'leadership',
      'integrations',
      'general',
    ]),
  ],
  [
    'GENERAL',
    new Set<string>([
      'general',
      'faq',
      'about',
      'hours',
      'location',
      'contact',
      'policies',
    ]),
  ],
]);

/**
 * 4. Incompatible Response Signals / Prohibited Patterns per Domain:
 * If an inquiry belongs to Domain X, the generated response MUST NOT contain phrases from incompatible domains.
 */
const DOMAIN_PROHIBITED_RESPONSE_PATTERNS = new Map<BusinessDomain, RegExp[]>([
  [
    'PRODUCT',
    [
      /\b(?:help\s+(?:you\s+)?with\s+(?:your\s+|a\s+)?(?:professional\s+|new\s+|custom\s+)?website|website\s+(?:development|design|redesign|build|relaunch))\b/i,
      /\b(?:build(?:ing)?|develop(?:ing)?|design(?:ing)?|redesign(?:ing)?|revamp(?:ing)?|creat(?:e|ing)|launch(?:ing)?)\s+(?:a\s+|an\s+|the\s+|your\s+|you\s+a\s+)?(?:new\s+|custom\s+|modern\s+|responsive\s+|full\s+|professional\s+){0,2}(?:website|web\s*site|web\s+presence)\b/i,
      /\b(?:custom\s+software\s+development|software\s+development(?:\s+services?)?|software\s+engineering(?:\s+engagement)?|application\s+development|mobile\s+app\s+development|web\s+(?:application|app)\s+development)\b/i,
      /\b(?:build(?:ing)?|develop(?:ing)?|design(?:ing)?|architect(?:ing)?|engineer(?:ing)?)\s+(?:a\s+|an\s+|the\s+|your\s+|you\s+a\s+)?(?:custom\s+|new\s+|scalable\s+|bespoke\s+)?(?:software|web\s+app(?:lication)?|mobile\s+app(?:lication)?|saas\s+platform|custom\s+platform)\b/i,
      /\b(?:it\s+consulting|information\s+technology\s+consulting|technology\s+consulting|technical\s+consulting|software\s+consulting|cloud\s+consulting|devops\s+pipeline|cloud\s+architecture\s+audit|digital\s+transformation\s+(?:consulting|advisory)|systems\s+integration\s+consulting)\b/i,
      /\b(?:scoping\s+requirements|scope\s+requirements|features,\s*functionality,\s*and\s*scope|project\s+scoping|website\s+scoping|scoping\s+(?:call|session|phase|proposal)|scope\s+(?:out\s+)?(?:the\s+|your\s+)?features(?:\s+for\s+(?:your\s+|a\s+|the\s+)?(?:website|web\s+app|software|platform|project))?|scope\s+(?:out\s+)?(?:a\s+|the\s+|your\s+)?(?:website|software|web\s+app|application|project))\b/i,
    ],
  ],
  [
    'WEBSITE_DEVELOPMENT',
    [
      /\b(?:add\s+to\s+cart|proceed\s+to\s+checkout|per\s+kilogram|flavor\s+selection|icing\s+options)\b/i,
      /\b(?:chocolate\s+truffle\s+cake|bakery\s+delivery)\b/i,
    ],
  ],
  [
    'SUPPORT',
    [
      /\b(?:we\s+would\s+be\s+happy\s+to\s+help\s+you\s+with\s+your\s+professional\s+website)\b/i,
      /\b(?:our\s+rates\s+start\s+at\s+[\$€£₹]\d+)\b/i, // Don't upsell someone who is filing a complaint or report
    ],
  ],
  [
    'PARTNERSHIP',
    [
      /\b(?:help\s+you\s+with\s+your\s+professional\s+website)\b/i,
      /\b(?:project\s+intake|scope\s+scoping\s+call)\b/i,
    ],
  ],
]);

export class DomainControlRegistry {
  /**
   * Resolves the primary business domain for a given intent string.
   */
  public static resolveDomainForIntent(intent: string | null | undefined): BusinessDomain {
    if (!intent) return 'GENERAL';
    const normalized = intent.toLowerCase().trim();
    return INTENT_TO_DOMAIN_MAP.get(normalized) || 'GENERAL';
  }

  /**
   * Checks whether two domains are compatible according to the compatibility matrix.
   */
  public static areDomainsCompatible(sourceDomain: BusinessDomain, targetDomain: BusinessDomain): boolean {
    if (sourceDomain === targetDomain) return true;
    const compatibleSet = DOMAIN_COMPATIBILITY_MATRIX.get(sourceDomain);
    return compatibleSet ? compatibleSet.has(targetDomain) : false;
  }

  /**
   * Checks whether a knowledge category is eligible for a given domain.
   */
  public static isCategoryEligibleForDomain(domain: BusinessDomain, category: string): boolean {
    const eligibleCategories = DOMAIN_KNOWLEDGE_CATEGORIES.get(domain);
    if (!eligibleCategories) return true; // Fail open for general domains
    const catLower = category.toLowerCase().trim();
    // Direct match or substring match
    for (const eligible of eligibleCategories) {
      if (catLower.includes(eligible) || eligible.includes(catLower)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Strips email quote blocks and quoted inline passages so customer-authored text
   * echoed in a reply does not trigger false-positive domain purity violations.
   */
  private static stripQuotedPassages(text: string): string {
    const withoutEmailThread = text
      .split(/\r?\n/)
      .filter((line) => !/^\s*>/.test(line))
      .join('\n')
      .replace(/\bOn\s+[^\n]{10,120}\bwrote:\s*[\s\S]*$/i, '')
      .replace(/-----Original Message-----[\s\S]*$/i, '');

    // Remove inline quoted snippets attributed to the customer ("..." or '...')
    return withoutEmailThread.replace(/(["'])([^"'\n]{4,140})\1/g, ' ');
  }

  /**
   * Determines whether a matched prohibited phrase inside a sentence is an explicit
   * company service decline/negation or a passive attribution to the customer's own context
   * (without any assistant pitch or offer), preventing false positives.
   */
  private static isBenignCustomerContextOrNegation(
    sentence: string,
    matchedPhrase: string,
    customerMessage?: string
  ): boolean {
    const offersUnrelatedService =
      /\b(?:we(?:'d|\s+would)?\s+(?:be\s+)?(?:happy|glad|love|able|available)\s+to|we\s+(?:can|could|will|offer|provide|specialize\s+in|assist\s+(?:you\s+)?with|help\s+(?:you\s+)?(?:with|build|develop|design|scope)?)|our\s+(?:team|services?|engineers?|developers?|consultants?)\s+(?:can|will|offer|provide|handle|help|specialize)|let\s+us\s+(?:help|build|develop|design|scope|discuss)|(?:be\s+)?happy\s+to\s+(?:help|build|develop|design|scope|assist)|i(?:'d|\s+would)\s+(?:be\s+happy|love|recommend)\s+to\s+(?:help|scope|discuss)|schedule\s+a\s+(?:scoping|discovery)\s+call|with\s+us)\b/i.test(
        sentence
      );

    // Explicit company boundary / decline (only safe when not immediately followed by an offer)
    const isExplicitDecline =
      /\b(?:we\s+(?:do\s+not|don't|cannot|can't|aren't\s+able\s+to)\s+(?:offer|provide|handle|do|assist\s+with|build|develop|design|scope)|(?:outside|beyond)\s+(?:our|the)\s+scope|do\s+not\s+provide\s+(?:website|software|it\s+consulting|scoping)|not\s+(?:something\s+we\s+offer|an?\s+service\s+we\s+provide|in\s+our\s+scope))\b/i.test(
        sentence
      );

    if (isExplicitDecline && !/\b(?:however|but)\s+we\s+(?:can|will|offer|provide)\b/i.test(sentence)) {
      return true;
    }

    if (offersUnrelatedService) {
      return false;
    }

    const hasCustomerAttribution =
      /\b(?:you\s+(?:mentioned|noted|asked|wrote|said|indicated|referenced|brought\s+up|are\s+(?:working|planning|looking|trying))|as\s+you\s+(?:mentioned|noted|asked)|regarding\s+your\s+(?:question|note|comment|mention|plan|effort|goal)\s+(?:about|to|on|regarding)|when\s+you\s+(?:build|develop|design|scope|launch)|while\s+you\s+(?:build|develop|design|scope|work)|if\s+you\s+(?:are\s+)?(?:planning|looking|going|trying|working)\s+to|before\s+you\s+(?:build|develop|design|scope)|your\s+(?:own\s+)?(?:plan|team|question|effort)\s+to)\b/i.test(
        sentence
      );

    if (hasCustomerAttribution) {
      return true;
    }

    // If the customer's inbound message already raised the exact topic phrase and this sentence
    // carries no company pitch/offer, check for conservative pronoun-normalized echo context.
    if (customerMessage) {
      const normalize = (s: string) =>
        s
          .toLowerCase()
          .replace(/\b(my|our)\b/g, 'your')
          .replace(/[^\w\s]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      const normMatch = normalize(matchedPhrase);
      const normCustomer = normalize(customerMessage);
      const isBareImperative = new RegExp(`^\\s*${normMatch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i').test(
        normalize(sentence)
      );
      if (
        !isBareImperative &&
        normMatch.length >= 8 &&
        normCustomer.includes(normMatch) &&
        /\b(?:your|you|question|inquiry|note|context|requirement|timeline|use\s+case)\b/i.test(sentence)
      ) {
        return true;
      }
    }

    return false;
  }

  /**
   * Checks domain purity of a generated response against the expected business domain.
   * Returns list of prohibited pattern matches found.
   */
  public static findDomainPurityViolations(
    domain: BusinessDomain,
    responseText: string,
    customerMessage?: string
  ): string[] {
    const violations: string[] = [];
    const prohibitedPatterns = DOMAIN_PROHIBITED_RESPONSE_PATTERNS.get(domain);
    if (!prohibitedPatterns || !responseText) return violations;

    const cleanedText = this.stripQuotedPassages(responseText);
    const sentences = cleanedText
      .split(/(?<=[.!?])\s+|\r?\n+/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const pattern of prohibitedPatterns) {
      let violated = false;
      for (const sentence of sentences) {
        const match = pattern.exec(sentence);
        if (match && !this.isBenignCustomerContextOrNegation(sentence, match[0], customerMessage)) {
          violated = true;
          break;
        }
      }
      if (violated) {
        violations.push(`Response contains terminology prohibited for domain ${domain} (matched: ${pattern.source})`);
      }
    }
    return violations;
  }

  /**
   * Verifies domain purity of a generated response, returning a structured pass/fail object.
   */
  public static verifyResponseDomainPurity(
    domain: BusinessDomain,
    responseText: string,
    customerMessage?: string
  ): { isPure: boolean; violations: string[] } {
    const violations = this.findDomainPurityViolations(domain, responseText, customerMessage);
    return { isPure: violations.length === 0, violations };
  }
}
