/**
 * Shared Customer-Support Question Qualification, Safe Explanations & Completeness Checks.
 * Ensures single-source handling across Answerability, Deterministic Resolution, Synthesis,
 * Validation, and Completeness Invariant evaluation without duplicating logic.
 */

export type SupportNeedKind =
  | 'MISSING_ITEM_CAUSE'
  | 'DELIVERY_OR_REFUND'
  | 'REPLACEMENT_PROCESS'
  | 'RETURN_REQUIREMENT'
  | 'ORDER_STATUS_GENERAL';

export interface SupportQuestionClassification {
  isOrderSupport: boolean;
  kind: SupportNeedKind | null;
  asksWhyMissing: boolean;
  asksDeliveryOrRefund: boolean;
  asksReplacementProcess: boolean;
  asksReturnRequirement: boolean;
}

const ORDER_CONTEXT_REGEX =
  /\b(?:my\s+(?:order|package|parcel|shipment|delivery|payment|charge|refund)|order[,:\s#-]*[a-z0-9-]{3,}|missing\s+(?:item|product|parts?)|not\s+included\s+in\s+(?:my|the)\s+package|incorrect(?:[\s-]colou?r)?\s+(?:product|item)|wrong\s+(?:colou?r|item|product|size)|charged\s+for|refund\s+(?:its|my|the)\s+(?:cost|amount|money|payment)|where\s+is\s+my\s+(?:money|order|refund)|replacement|return\s+the\s+(?:incorrect|wrong|damaged|defective))\b/i;

export function classifyCustomerSupportNeed(
  questionText: string,
  fullMessageText?: string
): SupportQuestionClassification {
  const qLower = questionText.toLowerCase();
  const hasMessageOrderContext = fullMessageText ? ORDER_CONTEXT_REGEX.test(fullMessageText) : false;

  const asksWhyMissing =
    /\b(?:why\s+was\s+(?:the\s+|my\s+)?(?:\w+\s+){0,3}(?:not\s+included|missing|left\s+out|omitted)|where\s+is\s+(?:my|the)\s+(?:missing|third|second|remaining)\s+(?:item|product|package)|what\s+happened\s+to\s+(?:the\s+|my\s+)?(?:missing|third)\s+(?:item|product))\b/i.test(
      qLower
    );

  const asksReturnRequirement =
    /\b(?:(?:need|have)\s+to\s+return|return\s+(?:the\s+|my\s+)?(?:incorrect|wrong|damaged|defective|original)?\s*(?:product|item)?\s*(?:first|before)|before\s+receiving\s+(?:a\s+)?replacement|return\s+(?:policy|requirement)s?\s+(?:for|before)\s+(?:a\s+)?replacement)\b/i.test(
      qLower
    );

  const asksReplacementProcess =
    !asksReturnRequirement &&
    /\b(?:(?:how|steps|process)\s+[^\n?.]{0,35}(?:replac(?:e|ed|ement)|exchange)|(?:get|receive)\s+(?:the\s+|my\s+)?(?:incorrect|wrong|damaged|defective)[^\n?.]{0,30}(?:replaced|replacement|exchanged)|(?:incorrect|wrong)[\s-]colou?r\s+(?:product|item))\b/i.test(
      qLower
    );

  const asksDeliveryOrRefund =
    /\b(?:(?:arrange|send|schedule)\s+(?:delivery|shipping|dispatch)\s+of\s+(?:the\s+)?missing|refund\s+(?:its|the|my)?\s*(?:cost|amount|money|payment|order)|where\s+is\s+my\s+(?:money|refund)|(?:issue|process|get)\s+(?:a\s+)?refund|charged\s+for)\b/i.test(
      qLower
    );

  const isQuestionOrderSupport =
    asksWhyMissing ||
    asksReturnRequirement ||
    asksReplacementProcess ||
    asksDeliveryOrRefund ||
    ORDER_CONTEXT_REGEX.test(qLower) ||
    (hasMessageOrderContext &&
      /\b(?:missing|item|product|package|refund|return|replace|replacement|incorrect|wrong|delivery|order|charged)\b/i.test(qLower));

  let kind: SupportNeedKind | null = null;
  if (asksWhyMissing) kind = 'MISSING_ITEM_CAUSE';
  else if (asksReturnRequirement) kind = 'RETURN_REQUIREMENT';
  else if (asksDeliveryOrRefund) kind = 'DELIVERY_OR_REFUND';
  else if (asksReplacementProcess) kind = 'REPLACEMENT_PROCESS';
  else if (isQuestionOrderSupport) kind = 'ORDER_STATUS_GENERAL';

  return {
    isOrderSupport: isQuestionOrderSupport,
    kind,
    asksWhyMissing,
    asksDeliveryOrRefund,
    asksReplacementProcess,
    asksReturnRequirement,
  };
}

export function extractOrderReference(text: string): string | undefined {
  const m = text.match(/\border(?:\s+(?:number|no\.?|id|#))?[,:\s#-]*([A-Z]{1,6}-\d{3,10}|#?[A-Z0-9]{2,6}\d{3,10}|\d{4,10})\b/i);
  return m?.[1];
}

/**
 * Generates an honest, helpful customer-facing explanation + next step for a customer-support
 * question when order records or exact return/refund policy eligibility are unavailable.
 */
export function buildCustomerSupportQualificationAnswer(params: {
  questionText: string;
  kind: SupportNeedKind;
  hasVerifiedSupportScope?: boolean;
  orderRef?: string;
}): string {
  const orderLabel = params.orderRef ? `order ${params.orderRef}` : 'your order';

  switch (params.kind) {
    case 'MISSING_ITEM_CAUSE':
      return (
        `We cannot determine from here why the missing item was omitted from your package, because shipment and packing records for ${orderLabel} must be reviewed first. ` +
        `Next step: our support team is checking the warehouse dispatch and packing logs for ${orderLabel} and will confirm what occurred.`
      );

    case 'DELIVERY_OR_REFUND':
      return (
        `${params.hasVerifiedSupportScope ? 'Our support team handles delivery follow-ups and refund requests once order and payment details are verified, though ' : 'To assist with either sending the missing item or issuing a refund, '}` +
        `we cannot confirm shipment or guarantee a refund before reviewing the fulfillment status and payment record for ${orderLabel}. ` +
        `Next step: our team will verify your order and transaction details and confirm the available options—either dispatching the missing item or processing an eligible refund.`
      );

    case 'REPLACEMENT_PROCESS':
      return (
        `${params.hasVerifiedSupportScope ? 'We assist with replacement requests for incorrect products received, though ' : ''}` +
        `exact replacement instructions and eligibility depend on reviewing ${orderLabel} and applicable store policy rather than assuming the outcome upfront. ` +
        `Next step: our team is inspecting your order record for the item you received and will send you the specific steps to arrange a replacement.`
      );

    case 'RETURN_REQUIREMENT':
      return (
        `Return eligibility and whether the incorrect item must be sent back before a replacement is dispatched cannot be confirmed without checking ${orderLabel} and our verified return policy. ` +
        `Next step: once our team completes that check, we will confirm whether a return is required first and share clear return instructions if needed.`
      );

    case 'ORDER_STATUS_GENERAL':
    default:
      return (
        `Your order and payment records for ${orderLabel} must be checked before we can confirm status, eligibility, or timelines. ` +
        `Next step: our support team is reviewing your order details and will follow up with a clear update.`
      );
  }
}

/**
 * Evaluates whether verified evidence explicitly defers to confirmation / verification
 * or merely lists general support capabilities without concrete rules (e.g., return-first steps,
 * refund amounts/timelines, or order records).
 */
export function evidenceRequiresOrderOrPolicyVerification(combinedAuthTextLower: string): boolean {
  return /\b(?:must\s+be\s+(?:confirmed|verified)|do\s+not\s+guarantee|without\s+checking\s+eligibility|without\s+checking\s+its\s+current\s+availability|without\s+verified\s+information|verify\s+payment\s+status|check\s+the\s+actual\s+order\s+status|clearly\s+communicate\s+the\s+limitation\s+and\s+escalate|customers\s+may\s+contact\s+support\s+regarding|if\s+a\s+product\s+detail\s+is\s+missing)\b/i.test(
    combinedAuthTextLower
  );
}

/**
 * Detects customer-support response quality defects:
 * - Internal jargon leaks ("in our knowledge base", "in our system")
 * - Misapplied catalog-pricing fallback copy on order support queries
 * - Unverified guarantees/promises (saying "Yes, our policy covers..." or "refund has been issued" when unsupported)
 */
export function findCustomerSupportDraftIssues(params: {
  draftReply: string;
  customerMessage: string;
  verifiedEvidenceText?: string;
}): string[] {
  const issues: string[] = [];
  const lowerDraft = params.draftReply.toLowerCase();
  const lowerEvidence = (params.verifiedEvidenceText || '').toLowerCase();
  const customerHasOrderSupport = ORDER_CONTEXT_REGEX.test(params.customerMessage);

  // 1. Internal system / knowledge-base phrasing leaks
  if (
    /\b(?:in\s+(?:the|our)\s+(?:company\s+)?knowledge\s+base|from\s+(?:the|our)\s+knowledge\s+base|on\s+file\s+in\s+our\s+system|our\s+system\s+lacks|retrieval\s+failed|not\s+in\s+(?:the|our)\s+database)\b/i.test(
      lowerDraft
    )
  ) {
    issues.push('Response leaks internal system/knowledge-base phrasing instead of explaining customer-facing order or policy verification.');
  }

  // 2. Catalog pricing fallback misapplied to order support
  if (
    customerHasOrderSupport &&
    /\bverified\s+product\s+details\s+and\s+pricing\s+are\s+not\s+currently\s+on\s+file\b/i.test(lowerDraft)
  ) {
    issues.push('Response uses generic product-catalog fallback text instead of addressing the customer order support request.');
  }

  // 3. Unverified return/replacement/refund policy or status guarantees when KB forbids guaranteeing or lacks transaction evidence
  const kbForbidsUnverifiedGuarantee =
    /\b(?:do\s+not\s+guarantee|must\s+be\s+(?:confirmed|verified)|never\s+claim\s+that\s+a\s+refund|never\s+assume\s+an\s+order)\b/i.test(
      lowerEvidence
    );

  if (customerHasOrderSupport) {
    if (
      /\b(?:your\s+)?refund\s+(?:has\s+been|was|is\s+now)\s+(?:initiated|processed|issued|completed)\b/i.test(lowerDraft) &&
      !/\brefund\s+(?:has\s+been|was)\s+(?:initiated|processed|issued|completed)\b/i.test(lowerEvidence)
    ) {
      issues.push('Response claims a refund was initiated or completed without verified transaction evidence.');
    }

    if (
      (/\byes,\s+(?:our\s+)?(?:return|replacement|refund)(?:\s+and\s+(?:return|replacement))?\s+policy\s+covers\b/i.test(lowerDraft) ||
        /\byes,\s+(?:brownbox|[a-z]+)\s+handles\b/i.test(lowerDraft)) &&
      (kbForbidsUnverifiedGuarantee || !/\bpolicy\s+covers\b/i.test(lowerEvidence))
    ) {
      issues.push('Response opens with an unqualified "Yes" policy/coverage assurance where order and policy eligibility verification is required.');
    }
  }

  return issues;
}

const STOPWORDS = new Set([
  'about', 'after', 'again', 'also', 'before', 'being', 'between', 'could', 'doing', 'does',
  'during', 'explain', 'first', 'follow', 'further', 'having', 'please', 'should', 'since',
  'still', 'their', 'there', 'these', 'thing', 'things', 'those', 'through', 'under', 'until',
  'where', 'whether', 'which', 'while', 'would', 'could', 'confirm', 'check', 'thank', 'thanks',
  'hello', 'regarding', 'question', 'questions', 'inquiry', 'issue', 'issues', 'help', 'know',
  'tell', 'need', 'want', 'like', 'have', 'with', 'this', 'that', 'what', 'when', 'your', 'from',
  'into', 'just', 'make', 'more', 'some', 'very', 'will', 'only',
]);

function normalizeStem(word: string): string {
  return word
    .toLowerCase()
    .replace(/colour/g, 'color')
    .replace(/(?:ing|ed|es|s|ment|tion)$/g, '');
}

function isQuestionCoveredInText(questionText: string, draftBodyLower: string): boolean {
  const supportClass = classifyCustomerSupportNeed(questionText);

  if (supportClass.asksWhyMissing) {
    const mentionsMissingSubject = /\b(?:third\s+item|missing\s+item|not\s+included|left\s+out|omitted|missing\s+product|package|packing)\b/i.test(
      draftBodyLower
    );
    const mentionsAction = /\b(?:check(?:ing|ed)?|verify(?:ing)?|verified|review(?:ing|ed)?|investigat(?:e|ed|es|ing|ion)|confirm(?:ed|ing)?|look\s+into|warehouse|dispatch|shipment|records?|unavailable|follow\s+up)\b/i.test(
      draftBodyLower
    );
    return mentionsMissingSubject && mentionsAction;
  }

  if (supportClass.asksDeliveryOrRefund) {
    const qAsksDelivery = /\b(?:deliver|delivery|shipping|ship|dispatch|sending)\b/i.test(questionText);
    const qAsksRefund = /\b(?:refund|cost|money|charge|billing|payment|reimburs)/i.test(questionText);
    const mentionsDeliveryOrMissing = /\b(?:deliver(?:y|ed)?|dispatch(?:ed)?|ship(?:ping|ped)?|missing\s+item|send(?:ing)?)\b/i.test(
      draftBodyLower
    );
    const mentionsRefundOrCost = /\b(?:refund(?:s|ed|ing)?|cost|billing|payment|transaction|reimburs(?:e|ed|es|ing|ement)|charge)\b/i.test(
      draftBodyLower
    );
    if (qAsksDelivery && !mentionsDeliveryOrMissing) return false;
    if (qAsksRefund && !mentionsRefundOrCost) return false;
    return mentionsDeliveryOrMissing || mentionsRefundOrCost;
  }

  if (supportClass.asksReplacementProcess) {
    const mentionsItemIssue = /\b(?:incorrect|wrong|colou?r|white|black|defective|damaged)\b/i.test(draftBodyLower);
    const mentionsReplacement = /\b(?:replac(?:e|ed|es|ing|ement)s?|exchange(?:d|s)?|swap|correct\s+(?:one|product|item|colou?r))\b/i.test(draftBodyLower);
    return mentionsItemIssue && mentionsReplacement;
  }

  if (supportClass.asksReturnRequirement) {
    const mentionsReturn = /\b(?:return|send\s+back|sent\s+back)\b/i.test(draftBodyLower);
    const mentionsTimingOrReplacement = /\b(?:before|prior|first|replacement|eligibility|instructions?|guidance|whether)\b/i.test(draftBodyLower);
    return mentionsReturn && mentionsTimingOrReplacement;
  }

  // Semantic equivalence checks for common single-aspect FAQ questions (hours, pricing, location, phone/contact)
  if (/\b(?:hours?|timings?|open|schedule|availability|when\s+(?:are|do)\s+you)\b/i.test(questionText)) {
    const mentionsScheduleOrHours = /\b(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekdays?|weekends?|24\/7|hours?|schedule|open|operat(?:e|es|ing)|available)\b/i.test(
      draftBodyLower
    );
    if (mentionsScheduleOrHours) return true;
  }

  if (/\b(?:price|pricing|cost|how\s+much|rates?|fee|quote)\b/i.test(questionText)) {
    const mentionsPricingOrConfirmation =
      /(?:[\$€£₹]|usd|inr|rs\.?|\bprice\b|\bpricing\b|\bcost\b|\brate\b|\bfee\b|\bquote\b|\bconfirm\b)/i.test(draftBodyLower);
    if (mentionsPricingOrConfirmation) return true;
  }

  if (/\b(?:phone|telephone|mobile|contact\s+number|call)\b/i.test(questionText)) {
    const mentionsPhone = /\b(?:phone|telephone|mobile|call)\b|\+?\d[\d\s()-]{6,}/i.test(draftBodyLower);
    if (mentionsPhone) return true;
  }

  if (/\b(?:sla|uptime|service\s+level|availability\s+guarantee)\b/i.test(questionText)) {
    const mentionsSlaOrReview = /\b(?:sla|uptime|service\s+level|availability|99\.\d+%|agreement|custom\s+contract|confirm|review)\b/i.test(
      draftBodyLower
    );
    if (mentionsSlaOrReview) return true;
  }

  // Generic question token-overlap check across non-support & general inquiries
  const rawWords = questionText
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => (w.length >= 4 || /^(?:sla|api|nda|sso|aws|gcp|roi)$/i.test(w)) && !STOPWORDS.has(w));

  const stems = Array.from(new Set(rawWords.map(normalizeStem).filter((s) => s.length >= 3)));
  if (stems.length === 0) return true;

  // Normalize draft text into stems as well for accurate comparison
  const draftNormalized = draftBodyLower
    .replace(/colour/g, 'color')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map(normalizeStem);
  const draftStemSet = new Set(draftNormalized);

  let matches = 0;
  for (const s of stems) {
    if (draftStemSet.has(s) || draftBodyLower.includes(s)) {
      matches++;
    }
  }

  const requiredMatches = stems.length <= 2 ? stems.length : Math.max(2, Math.ceil(stems.length * 0.4));
  return matches >= requiredMatches;
}

export interface QuestionCompletenessResult {
  totalQuestions: number;
  addressedQuestions: string[];
  unaddressedQuestions: string[];
  unaddressedCount: number;
}

/**
 * Computes how many extracted customer questions are actually addressed in the drafted reply.
 * Prevents false "unanswered" failures when a partial answer honestly qualifies order/policy
 * gaps with next steps, while catching omitted questions and generic empty apologies.
 */
export function evaluateDraftQuestionCompleteness(
  questions: Array<{ questionText: string }>,
  draftReply: string
): QuestionCompletenessResult {
  if (!questions || questions.length === 0) {
    return {
      totalQuestions: 0,
      addressedQuestions: [],
      unaddressedQuestions: [],
      unaddressedCount: 0,
    };
  }

  // Strip trailing sign-off and opening greeting line to evaluate only substantive reply body
  const body = (draftReply || '')
    .replace(/^(?:hi|hello|dear)[^\n]*\n+/i, '')
    .replace(/\n*(?:best\s+regards|warm\s+regards|sincerely|regards|thanks(?:\s+and\s+regards)?),?[\s\S]*$/i, '')
    .trim();
  const bodyLower = body.toLowerCase();

  // Single generic apology without substantive specifics never counts as answering questions
  const isPureGenericApology =
    body.length < 180 &&
    /\b(?:apologize\s+for\s+the\s+inconvenience|sorry\s+for\s+the\s+inconvenience|looking\s+into\s+(?:your\s+)?(?:issue|request)|get\s+back\s+to\s+you)\b/i.test(
      bodyLower
    ) &&
    !/\b(?:1\.|2\.|missing|refund|return|replace|replacement|colou?r)\b/i.test(bodyLower);

  if (!body || isPureGenericApology) {
    return {
      totalQuestions: questions.length,
      addressedQuestions: [],
      unaddressedQuestions: questions.map((q) => q.questionText),
      unaddressedCount: questions.length,
    };
  }

  const addressedQuestions: string[] = [];
  const unaddressedQuestions: string[] = [];

  for (const q of questions) {
    if (isQuestionCoveredInText(q.questionText, bodyLower)) {
      addressedQuestions.push(q.questionText);
    } else {
      unaddressedQuestions.push(q.questionText);
    }
  }

  return {
    totalQuestions: questions.length,
    addressedQuestions,
    unaddressedQuestions,
    unaddressedCount: unaddressedQuestions.length,
  };
}
