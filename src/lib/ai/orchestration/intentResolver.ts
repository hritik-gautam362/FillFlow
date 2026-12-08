/**
 * Concept 2: Priority-Based Intent Resolution
 *
 * Implements deterministic 5-level priority-based intent resolution:
 *   Level 1: Explicit Customer Objective
 *   Level 2: Explicit Requested Action
 *   Level 3: Relevant Conversation Context
 *   Level 4: Supporting Contextual Keywords
 *   Level 5: Generic Keyword Matches & Incidental Modifiers
 *
 * Invariant:
 * Explicit intent (Level 1 / Level 2) CANNOT be overridden by incidental words (Level 5).
 * "Purchase your product and share its price listed on your website" -> PRODUCT_INQUIRY.
 * "Website" in a prepositional phrase ("on your website") is Level 5 and cannot mutate Level 1.
 */

export interface PriorityResolutionCandidate {
  intent: string;
  level: 1 | 2 | 3 | 4 | 5;
  sourcePattern: string;
  matchedText: string;
  rationale: string;
}

export interface IntentResolutionResult {
  resolvedIntent: string;
  confidence: number;
  priorityLevel: 1 | 2 | 3 | 4 | 5;
  candidatesConsidered: PriorityResolutionCandidate[];
  conflictDetected: boolean;
  conflictResolutionRationale: string;
  isProductInquiry: boolean;
  isWebsiteDevelopmentInquiry: boolean;
  isSoftwareServiceInquiry: boolean;
  isComplaint: boolean;
  isSupport: boolean;
  isPartnership: boolean;
}

export class PriorityIntentResolver {
  /**
   * Deterministically resolves customer intent based on strict 5-level hierarchy.
   */
  public static resolveIntent(params: {
    messageText: string;
    subject?: string;
    previousThreadIntent?: string;
    classifiedIntent?: string;
    isSameThread?: boolean;
  }): IntentResolutionResult {
    const rawText = params.messageText || '';
    const subject = params.subject || '';
    const combined = `${subject} ${rawText}`.trim();
    const lower = combined.toLowerCase();

    const candidates: PriorityResolutionCandidate[] = [];

    // =========================================================================
    // LEVEL 1: Explicit Customer Objective
    // =========================================================================

    // 1.1 Product purchase / product inquiry
    const productPurchaseMatch = lower.match(
      /\b(?:purchas(?:e|ing)|buy(?:ing)?|order(?:ing)?|want\s+to\s+buy|looking\s+to\s+buy)\s+(?:one\s+of\s+your\s+|some\s+of\s+your\s+|your\s+|a\s+|an\s+)?products?\b/i
    );
    const productCatalogMatch = lower.match(
      /\b(?:product\s+(?:catalog|catalogue|details|pricing|price|specifications|specs|availability|inquiry|list)|(?:price|pricing|details|specs|specifications)\s+(?:for|of)\s+(?:your\s+)?(?:the\s+)?(?:widget\s*[a-z0-9_\-]*|hardware|sensor|device|gadget|unit|item))\b/i
    );
    const hardwareProductMatch = lower.match(/\b(?:widget\s*[a-z0-9_\-]*|hardware\s+sensor|iot\s+sensor|physical\s+product)\b/i);

    if (productPurchaseMatch || productCatalogMatch || hardwareProductMatch) {
      candidates.push({
        intent: 'product_inquiry',
        level: 1,
        sourcePattern: 'EXPLICIT_PRODUCT_OBJECTIVE',
        matchedText: (productPurchaseMatch || productCatalogMatch || hardwareProductMatch)![0],
        rationale: 'Customer explicitly stated objective to purchase a product or inquired about product details/catalog/item.',
      });
    }

    // 1.2 Customer Complaint / Dissatisfaction
    const complaintMatch = lower.match(
      /\b(?:extremely\s+disappointed|unhappy\s+with|dissatisfied|file\s+a\s+complaint|poor\s+service|unacceptable\s+delay|terrible\s+experience|where\s+(?:is|went)\s+my\s+(?:order|money)|status\s+update\s+on\s+my\s+order|second\s+contact.*no\s+update)\b/i
    );
    if (complaintMatch) {
      candidates.push({
        intent: 'complaint',
        level: 1,
        sourcePattern: 'EXPLICIT_COMPLAINT_OBJECTIVE',
        matchedText: complaintMatch[0],
        rationale: 'Customer explicitly voiced severe dissatisfaction, complaint, or missing order investigation.',
      });
    }

    // 1.3 Business Partnership / Collaboration
    const partnershipMatch = lower.match(
      /\b(?:partner(?:ship)?\s+(?:with|proposal|opportunity)|partner\s+with\s+(?:you|your\s+company)|explore\s+(?:a\s+)?partnership|business\s+collaboration|integrate\s+our\s+(?:platforms|solutions)|co-marketing\s+proposal)\b/i
    );
    if (partnershipMatch) {
      candidates.push({
        intent: 'partnership',
        level: 1,
        sourcePattern: 'EXPLICIT_PARTNERSHIP_OBJECTIVE',
        matchedText: partnershipMatch[0],
        rationale: 'Customer explicitly proposed a business or integration partnership.',
      });
    }

    // 1.4 Technical / Account / Order Customer Support
    const supportMatch = lower.match(
      /\b(?:unable\s+to\s+(?:log\s*in|access)|cannot\s+log\s*in|can'?t\s+log\s*in|locked\s+out|password\s+reset|verification\s+code\s+not\s+received|bug\s+report|system\s+error|missing\s+(?:item|product|parts?|pieces?)|(?:wrong|incorrect)\s+(?:item|product|colou?r|size|charge)|not\s+included\s+in\s+(?:my\s+|the\s+)?(?:package|order|delivery)|damaged\s+(?:item|product|package)|(?:defective|broken)\s+(?:item|product)|replacement\s+(?:for|of)\s+(?:the\s+|my\s+)?(?:incorrect|wrong|damaged|defective|missing)|charged\s+for\s+(?:all\s+)?\d+\s+items?|return\s+(?:the\s+)?(?:incorrect|wrong|damaged|defective)\s+(?:product|item))\b/i
    );
    if (supportMatch) {
      candidates.push({
        intent: 'customer_support',
        level: 1,
        sourcePattern: 'EXPLICIT_SUPPORT_OBJECTIVE',
        matchedText: supportMatch[0],
        rationale: 'Customer explicitly reported technical, account, or post-purchase order support issues.',
      });
    }

    // 1.5 Explicit Website Development (Creation / Redesign)
    const websiteDevMatch = lower.match(
      /\b(?:build|develop(?:ing)?|create|need|want|design(?:ing)?|redesign|revamp|launch)\s+(?:(?:a|an|our|new|professional|custom|simple|responsive)\s+)*(?:website|web\s*site|landing\s+page)\b/i
    ) || lower.match(/\b(?:website|web\s*site|landing\s*page)\s+(?:development|developed|design(?:ed)?|redesign(?:ed)?|revamp(?:ed)?|build|built|creation)\b/i);

    if (websiteDevMatch) {
      candidates.push({
        intent: 'website_development',
        level: 1,
        sourcePattern: 'EXPLICIT_WEBSITE_CREATION_OBJECTIVE',
        matchedText: websiteDevMatch[0],
        rationale: 'Customer explicitly requested building, designing, or revamping a website.',
      });
    }

    // 1.6 Explicit Software Engineering / Cloud Migration Services
    const softwareDevMatch = lower.match(
      /\b(?:software\s+development\s+services?|custom\s+software\s+development|cloud\s+migration\s+services?|devops\s+consulting|hire\s+(?:software\s+)?developers)\b/i
    );
    if (softwareDevMatch) {
      candidates.push({
        intent: 'service_inquiry',
        level: 1,
        sourcePattern: 'EXPLICIT_SOFTWARE_SERVICE_OBJECTIVE',
        matchedText: softwareDevMatch[0],
        rationale: 'Customer explicitly requested software engineering or cloud migration services.',
      });
    }

    // =========================================================================
    // LEVEL 2: Explicit Requested Action
    // =========================================================================
    const sharePriceMatch = lower.match(
      /\b(?:share|send|provide|give\s+me)\s+(?:the\s+|your\s+)?(?:product\s+details|price|pricing|catalog|quote|cost)\b/i
    );
    if (sharePriceMatch) {
      const isAboutProducts = /\b(?:product|widget|hardware|sensor|device|gadget|unit|item|equipment|specs|specifications)\b/i.test(lower);
      candidates.push({
        intent: isAboutProducts ? 'product_inquiry' : 'pricing_request',
        level: 2,
        sourcePattern: 'REQUESTED_ACTION_DETAILS_OR_PRICE',
        matchedText: sharePriceMatch[0],
        rationale: `Customer asked for ${sharePriceMatch[0]}.`,
      });
    }

    const refundActionMatch = lower.match(/\b(?:issue\s+a\s+refund|refund\s+my\s+money|money\s+back)\b/i);
    if (refundActionMatch) {
      candidates.push({
        intent: 'refund_request',
        level: 2,
        sourcePattern: 'REQUESTED_ACTION_REFUND',
        matchedText: refundActionMatch[0],
        rationale: 'Customer explicitly requested a refund.',
      });
    }

    // =========================================================================
    // LEVEL 3: Relevant Conversation Context
    // =========================================================================
    if (params.isSameThread && params.previousThreadIntent && candidates.length === 0) {
      candidates.push({
        intent: params.previousThreadIntent,
        level: 3,
        sourcePattern: 'CONVERSATION_THREAD_CONTINUITY',
        matchedText: params.previousThreadIntent,
        rationale: 'Follow-up message in active thread inherits previous confirmed thread intent.',
      });
    }

    // =========================================================================
    // LEVEL 4: Supporting Contextual Keywords
    // =========================================================================
    if (/\b(?:flavor|flavour|icing|vegan|eggless|gluten-free|bakery|cake)\b/i.test(lower)) {
      candidates.push({
        intent: 'product_inquiry',
        level: 4,
        sourcePattern: 'CONTEXTUAL_PRODUCT_KEYWORDS',
        matchedText: 'food/product attributes',
        rationale: 'Supporting product attributes present in message.',
      });
    }

    // =========================================================================
    // LEVEL 5: Generic Keyword Matches & Incidental Modifiers
    // =========================================================================
    // Check for passive prepositional references to "website" (channel/medium, not objective!)
    const passiveWebsiteMatch = lower.match(
      /(?:on|from|at|see|check|listed\s+on|found\s+on|browse|visiting|browsing|visit)\s+(?:the\s+|your\s+)?(?:website|web\s*site)\b/i
    );
    if (passiveWebsiteMatch) {
      candidates.push({
        intent: 'website_incidental_modifier',
        level: 5,
        sourcePattern: 'INCIDENTAL_WEBSITE_MODIFIER',
        matchedText: passiveWebsiteMatch[0],
        rationale: 'Incidental reference to company website as a medium/catalog, NOT an inquiry to build a website.',
      });
    }

    // Check for generic pricing words
    const genericPriceMatch = lower.match(/\b(?:price|pricing|cost|how\s+much|rates?|quote)\b/i);
    if (genericPriceMatch && !candidates.some((c) => c.intent === 'pricing_request' || c.intent === 'product_inquiry')) {
      candidates.push({
        intent: 'pricing_request',
        level: 5,
        sourcePattern: 'GENERIC_PRICE_KEYWORD',
        matchedText: genericPriceMatch[0],
        rationale: 'Generic pricing keyword detected without explicit domain verb.',
      });
    }

    // If classifier already provided an intent and no level 1 candidate found
    if (params.classifiedIntent && !candidates.some((c) => c.level === 1)) {
      candidates.push({
        intent: params.classifiedIntent,
        level: 4,
        sourcePattern: 'UPSTREAM_CLASSIFIER_INPUT',
        matchedText: params.classifiedIntent,
        rationale: 'Upstream classifier suggestion.',
      });
    }

    // =========================================================================
    // DETERMINISTIC CONFLICT RESOLUTION
    // =========================================================================
    // Sort candidates by priority level ascending (Level 1 is highest priority)
    candidates.sort((a, b) => a.level - b.level);

    if (candidates.length === 0) {
      return {
        resolvedIntent: 'general_inquiry',
        confidence: 0.70,
        priorityLevel: 5,
        candidatesConsidered: [],
        conflictDetected: false,
        conflictResolutionRationale: 'No explicit intent patterns matched. Defaulted to general_inquiry.',
        isProductInquiry: false,
        isWebsiteDevelopmentInquiry: false,
        isSoftwareServiceInquiry: false,
        isComplaint: false,
        isSupport: false,
        isPartnership: false,
      };
    }

    const winner = candidates[0];
    const hasLevel5Website = candidates.some((c) => c.intent === 'website_incidental_modifier');
    const hasLevel1Product = candidates.some((c) => c.intent === 'product_inquiry' && c.level <= 2);
    const hasLevel1Website = candidates.some((c) => c.intent === 'website_development' && c.level === 1);

    let conflictDetected = false;
    let conflictRationale = `Resolved to ${winner.intent} via Priority Level ${winner.level} (${winner.rationale})`;

    if (hasLevel5Website && hasLevel1Product) {
      conflictDetected = true;
      conflictRationale = `CRITICAL CONFLICT RESOLVED: Customer inquiry contained incidental phrase "${passiveWebsiteMatch ? passiveWebsiteMatch[0] : 'on your website'}" (Level 5), but explicitly expressed objective to purchase/inquire about a product (Level 1/2). Prepositional modifier discarded; resolved authoritatively to product_inquiry.`;
    }

    const finalIntent = (winner.intent === 'website_incidental_modifier')
      ? 'general_inquiry'
      : winner.intent;

    return {
      resolvedIntent: finalIntent,
      confidence: winner.level === 1 ? 0.98 : winner.level === 2 ? 0.92 : 0.85,
      priorityLevel: winner.level,
      candidatesConsidered: candidates,
      conflictDetected,
      conflictResolutionRationale: conflictRationale,
      isProductInquiry: finalIntent === 'product_inquiry',
      isWebsiteDevelopmentInquiry: finalIntent === 'website_development' || (finalIntent === 'service_inquiry' && hasLevel1Website),
      isSoftwareServiceInquiry: finalIntent === 'service_inquiry' || finalIntent === 'software_consulting',
      isComplaint: finalIntent === 'complaint',
      isSupport: finalIntent === 'customer_support',
      isPartnership: finalIntent === 'partnership',
    };
  }
}
