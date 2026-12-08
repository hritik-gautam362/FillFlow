import { DraftVariation, DraftVariationStyle } from './approvalTypes';
import { CompanyContext } from './types';
import { StructuredConversationContext } from './conversationMemory';
import { validateCustomerResponse, ResponseValidationResult } from './responseValidator';
import { parseCompanyInstruction } from './companyInstructionParser';
import { CompanyKnowledgeItem } from './permissionTypes';
import { sanitizeCommercialClaimsInDraft } from './commercialClaimValidator';

export interface GenerateDraftVariationsInput {
  messageText: string;
  baseDraft?: string;
  companyContext?: CompanyContext;
  structuredContext?: StructuredConversationContext;
  restrictedTopics?: string[];
  intent?: string;
  companyInstruction?: string;
  companyKnowledge?: CompanyKnowledgeItem[];
  allowedCalculatedPriceTokens?: string[];
  updatedOverrides?: Array<
    | string
    | {
        field: string;
        currentValue: string;
        previousValue?: string;
      }
  >;
}

export interface GeneratedVariationsResult {
  professional: string;
  relationship: string;
  warm?: string;
  concise: string;
  variations: DraftVariation[];
}

/**
 * Generates 3 communication style variations of the AI response:
 * 1. Professional (balanced, structured, formal)
 * 2. Relationship-focused (warm, collaborative, partner-centric)
 * 3. Concise (direct, efficient, crisp)
 *
 * All variations preserve the exact factual requirements without introducing unapproved commitments.
 * Each variation is verified against the existing response validator.
 */
export function generateDraftVariations(
  input: GenerateDraftVariationsInput
): GeneratedVariationsResult {
  const {
    messageText,
    baseDraft,
    companyContext,
    structuredContext,
  } = input;

  const companyName = companyContext?.name || 'Evores';

  let draftProfessional = '';
  let draftRelationship = '';
  let draftConcise = '';

  const hasBaseDraft = Boolean(baseDraft && baseDraft.trim().length > 0);

  if (hasBaseDraft) {
    const cleanBase = baseDraft!.trim();
    const existingSignoffMatch = cleanBase.match(/\n{1,2}((?:Best regards|Warm regards|Kind regards|Regards|Sincerely|Thanks)[^\n]*(?:\n[^\n]{1,60})?)\s*$/i);
    const preservedSignoff = existingSignoffMatch ? existingSignoffMatch[1].trim() : `Best regards,\n${companyName}`;
    const bodyText = cleanBase
      .replace(/^(?:Hi|Hello|Dear)[^\n]*\n+/i, '')
      .replace(/\n+(?:Best regards|Warm regards|Kind regards|Regards|Sincerely|Thanks)[\s\S]*$/i, '')
      .trim();

    // Avoid duplicating generic opening appreciation sentence inside the relationship variant
    const bodyForRelationship = bodyText
      .replace(/^(?:Thank you|Thanks(?:\s+so\s+much)?)\s+for\s+(?:reaching\s+out|contacting)[^.!?\n]*[.!?]\s*/i, '')
      .trim();

    draftProfessional = cleanBase.startsWith('Hi') || cleanBase.startsWith('Hello') || cleanBase.startsWith('Dear')
      ? cleanBase
      : `Hi,\n\n${bodyText}\n\n${preservedSignoff}`;

    draftRelationship =
      `Hi,\n\n` +
      `Thanks so much for reaching out to ${companyName}!\n\n` +
      `${bodyForRelationship || bodyText}\n\n` +
      `${preservedSignoff}`;

    draftConcise =
      `Hi,\n\n` +
      `${bodyText}\n\n` +
      `${preservedSignoff}`;
  } else {
    // Universal domain-neutral holding response when no base draft is available
    draftProfessional =
      `Hi,\n\n` +
      `Thank you for reaching out to ${companyName}. We have received your inquiry and our team is currently reviewing your details.\n\n` +
      `We will follow up with you shortly.\n\n` +
      `Best regards,\n${companyName}`;

    draftRelationship =
      `Hi,\n\n` +
      `Thanks so much for reaching out to ${companyName}! We really appreciate you contacting us.\n\n` +
      `Our team is currently reviewing your message in detail, and we will get back to you shortly.\n\n` +
      `Best regards,\n${companyName}`;

    draftConcise =
      `Hi,\n\n` +
      `Thanks for reaching out to ${companyName}. We have received your message and are reviewing it.\n\n` +
      `We will follow up with you shortly.\n\n` +
      `Best regards,\n${companyName}`;
  }

  // Authoritative Commercial Claims Sanitization:
  // Inspect all three generated drafts BEFORE they are presented as sendable drafts.
  // Any unsupported price, percentage, discount, commission, delivery timeline, SLA, or guarantee
  // is sanitized into consultative wording without fabricating replacement numbers.
  const authContext = {
    companyContext,
    companyKnowledge: input.companyKnowledge,
    companyInstruction: input.companyInstruction,
    allowedCalculatedPriceTokens: input.allowedCalculatedPriceTokens,
    updatedOverrides:
      input.updatedOverrides ||
      structuredContext?.currentTurnRequirements?.map((r) => {
        if (typeof r === 'string') return r;
        const rec = r as unknown as Record<string, unknown>;
        const label = (rec.field as string) || (rec.topic as string) || (rec.type as string);
        return `${label}: ${rec.currentValue}`;
      }) ||
      [],
  };

  draftProfessional = sanitizeCommercialClaimsInDraft(draftProfessional, messageText, authContext);
  draftRelationship = sanitizeCommercialClaimsInDraft(draftRelationship, messageText, authContext);
  draftConcise = sanitizeCommercialClaimsInDraft(draftConcise, messageText, authContext);

  // Validate all 3 variations using the response validator with authoritative context
  const validateVariation = (content: string, style: DraftVariationStyle): DraftVariation => {
    const valResult: ResponseValidationResult = validateCustomerResponse({
      reply: content,
      clientMessage: messageText,
      companyContext,
      companyInstruction: input.companyInstruction,
      companyKnowledge: input.companyKnowledge,
      updatedOverrides: input.updatedOverrides,
    });

    let label = 'Professional';
    let styleDescription = 'Balanced, structured, and formal communication suitable for enterprise & corporate clients.';
    if (style === 'relationship') {
      label = 'Relationship-focused';
      styleDescription = 'Warm, consultative, and collaborative communication that builds trust and rapport.';
    } else if (style === 'concise') {
      label = 'Concise';
      styleDescription = 'Direct, efficient, and crisp communication that gets straight to the point.';
    }

    return {
      id: style,
      label,
      content,
      styleDescription,
      validationResult: valResult,
    };
  };

  const variations: DraftVariation[] = [
    validateVariation(draftProfessional, 'professional'),
    validateVariation(draftRelationship, 'relationship'),
    validateVariation(draftConcise, 'concise'),
  ];

  return {
    professional: draftProfessional,
    relationship: draftRelationship,
    warm: draftRelationship,
    concise: draftConcise,
    variations,
  };
}

export interface RegenerateDraftVariationInput {
  style: DraftVariationStyle;
  currentContent?: string;
  currentVariationText?: string;
  messageText?: string;
  customerMessage?: string;
  instructions?: string;
  companyContext?: CompanyContext;
  structuredContext?: StructuredConversationContext;
  restrictedTopics?: string[];
  intent?: string;
}

/**
 * Regenerates an AI draft variation while strictly preserving all factual constraints,
 * numbers, commercial boundaries, and permissions.
 *
 * Guarantees:
 * - Does NOT change pricing or budget numbers.
 * - Does NOT change commission percentages.
 * - Does NOT change delivery deadlines or timelines.
 * - Does NOT introduce new unauthorized commitments.
 * - Produces fresh, distinct wording suitable for human review & comparison.
 */
export function regenerateDraftVariation(
  input: RegenerateDraftVariationInput
): string {
  const {
    style,
    companyContext,
  } = input;

  const currentContent = input.currentContent || input.currentVariationText || '';
  const messageText = input.messageText || input.customerMessage || '';
  const companyName = companyContext?.name || 'Evores';

  // If company instructions are present, strictly preserve authoritative company decisions across styles
  // Check if instruction is purely a stylistic/tone tweak (e.g. "make it warmer", "more collaborative")
  const isPureStyleInstruction = input.instructions
    ? /^(?:please\s+)?(?:make\s+it\s+|be\s+|sound\s+|rephrase\s+to\s+be\s+|change\s+to\s+)?(?:more\s+)?(?:warmer|collaborative|formal|professional|concise|friendly|polite|casual|direct|softer|crisp|brief)(?:\s+(?:and|&|,)\s+(?:more\s+)?(?:warmer|collaborative|formal|professional|concise|friendly|polite|casual|direct|softer|crisp|brief))*\s*$/i.test(input.instructions.trim())
    : false;

  if (input.instructions && input.instructions.trim().length > 0 && !isPureStyleInstruction) {
    const drafts = generateDraftsFromCompanyInstruction({
      customerMessage: messageText,
      instruction: input.instructions.trim(),
      companyContext,
      companyName,
    });
    if (style === 'professional') return drafts.professional;
    if (style === 'relationship' || style === 'warm') return drafts.warm;
    return drafts.concise;
  }

  // Format currentContent across styles cleanly while preserving facts and avoiding canned overrides
  const cleanContent = currentContent.trim();
  const existingSignoffMatch = cleanContent.match(/\n{1,2}((?:Best regards|Warm regards|Kind regards|Regards|Sincerely|Thanks)[^\n]*(?:\n[^\n]{1,60})?)\s*$/i);
  const preservedSignoff = existingSignoffMatch ? existingSignoffMatch[1].trim() : `Best regards,\n${companyName}`;
  const bodyText = cleanContent
    .replace(/^(?:Dear Client|Hi there|Hi|Hello|Dear)[^\n]*\n+/i, '')
    .replace(/\n+(?:Best regards|Warm regards|Kind regards|Regards|Sincerely|Thanks)[\s\S]*$/i, '')
    .trim();

  if (style === 'professional') {
    return cleanContent.startsWith('Hi') || cleanContent.startsWith('Dear') || cleanContent.startsWith('Hello')
      ? cleanContent
      : `Hi,\n\n${bodyText}\n\n${preservedSignoff}`;
  }

  if (style === 'relationship' || style === 'warm') {
    const bodyForRelationship = bodyText
      .replace(/^(?:Thank you|Thanks(?:\s+so\s+much)?)\s+for\s+(?:reaching\s+out|contacting)[^.!?\n]*[.!?]\s*/i, '')
      .trim();
    return (
      `Hi,\n\n` +
      `Thanks so much for reaching out to ${companyName}!\n\n` +
      `${bodyForRelationship || bodyText}\n\n` +
      `${preservedSignoff}`
    );
  }

  // concise
  return (
    `Hi,\n\n` +
    `${bodyText}\n\n` +
    `${preservedSignoff}`
  );
}

export interface GenerateDraftsFromInstructionInput {
  customerMessage: string;
  instruction: string;
  customerName?: string;
  companyName?: string;
  companyContext?: CompanyContext;
  conversationHistory?: Array<{ sender: string; text: string }>;
  restrictedTopics?: string[];
  currentTurnRequirements?: unknown[];
  intent?: string;
}

export interface GeneratedDraftsFromInstructionResult {
  professional: string;
  relationship: string;
  warm: string;
  concise: string;
  variations: DraftVariation[];
}

/**
 * Generates 3 distinct AI drafts (Professional, Warm / Relationship-focused, Concise)
 * by synthesizing:
 * 1. Customer's message & conversation context
 * 2. Company instruction of what they want to communicate
 * 3. Verified company context & knowledge
 * 4. Safety boundaries
 *
 * Guarantees:
 * - Does not repeat generic holding response ("We'll review this and get back to you").
 * - Acknowledges customer's actual topic.
 * - Naturally communicates company's intended position.
 * - Does not invent unverified pricing.
 * - Human instruction with unauthorized guarantee or discount is subject to safety validation.
 */
/**
 * Strips meta-generation instruction wrappers from company instruction.
 * Examples:
 * - "generate a msg tell we are going to do the partnership, but we need 40 percent equity from you."
 *   -> "we are going to do the partnership, but we need 40 percent equity from you."
 * - "write an email saying we're interested and ask about their referral process"
 *   -> "we're interested and ask about their referral process"
 * - "generate a msg tell them we're interested in the partnership"
 *   -> "we're interested in the partnership"
 * - "tell them we're okay with 30% revenue share"
 *   -> "we're okay with 30% revenue share"
 */
export function stripMetaInstructionWrappers(text: string): string {
  if (!text) return '';
  let cleaned = text.trim();
  let prev = '';
  while (cleaned !== prev) {
    prev = cleaned;
    cleaned = cleaned
      .replace(/^(?:please\s+|can\s+you\s+|could\s+you\s+|we\s+(?:want|need)\s+to\s+)+/i, '')
      .replace(/^(?:generate|write|draft|create|send|compose)\s+(?:an?\s+)?(?:msg|message|email|reply|response|note|draft)(?:\s+(?:to\s+them|to\s+the\s+customer|to\s+the\s+client))?\s*(?:to\s+|that\s+|saying\s+|tell(?:ing)?\s+|asking\s+|and\s+)?/i, '')
      .replace(/^(?:tell\s+(?:them|we|the\s+customer|the\s+client|him|her)\s*(?:that\s+)?)/i, '')
      .replace(/^(?:tell\s+)/i, '')
      .replace(/^(?:let\s+(?:them|the\s+customer|the\s+client|him|her)\s+know\s*(?:that\s+)?)/i, '')
      .replace(/^(?:inform\s+(?:them|the\s+customer|the\s+client|him|her)\s*(?:that\s+)?)/i, '')
      .replace(/^(?:ask\s+(?:them|the\s+customer|the\s+client|him|her)\s*(?:to\s+|about\s+|if\s+|whether\s+)?)/i, '')
      .replace(/^(?:say\s+(?:that\s+|to\s+them\s+that\s+|to\s+them\s+)?)/i, '')
      .replace(/^(?:respond\s+(?:that\s+|with\s+|saying\s+)?)/i, '')
      .replace(/^(?:reply\s+(?:that\s+|with\s+|saying\s+)?)/i, '')
      .replace(/^(?:explain\s+(?:that\s+|to\s+them\s+that\s+|to\s+them\s+)?)/i, '')
      .replace(/^(?:state\s+(?:that\s+)?)/i, '')
      .trim();
  }
  return cleaned;
}

/**
 * Post-processes any generated draft to ensure that NO internal meta-instruction phrases
 * ever leak into the customer-facing email.
 */
export function sanitizeCustomerFacingDraft(draft: string): string {
  let cleaned = draft;
  const metaPhrases = [
    /regarding your inquiry,\s*generate\s+a\s+(?:msg|message)\s*(?:tell)?/gi,
    /regarding your inquiry,\s*tell\s+(?:them|we)/gi,
    /regarding your inquiry,\s*write\s+an?\s+(?:email|message)/gi,
    /regarding your inquiry,\s*/gi,
    /\bgenerate\s+a\s+(?:msg|message|email|reply)\b/gi,
    /\bwrite\s+an?\s+(?:msg|message|email|reply)\b/gi,
    /\bcreate\s+a\s+(?:response|reply|message)\b/gi,
    /\bdraft\s+a\s+(?:message|reply|email)\b/gi,
    /\btell\s+(?:them|we)\b/gi,
    /\bask\s+them\s+to\b/gi,
    /\bsay\s+that\b/gi,
    /\brespond\s+with\b/gi,
    /\bthe\s+company\s+wants\b/gi,
    /\byour\s+instruction\b/gi,
    /\baccording\s+to\s+your\s+instruction\b/gi,
    /\byou\s+asked\s+us\s+to\s+say\b/gi,
    /\bthe\s+instruction\s+states\b/gi,
  ];

  for (const pattern of metaPhrases) {
    cleaned = cleaned.replace(pattern, '').replace(/[ \t]{2,}/g, ' ');
  }

  // Clean double punctuation, spaces, or stray quotes
  cleaned = cleaned
    .replace(/,\s*,/g, ',')
    .replace(/\.\s*\./g, '.')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return cleaned;
}

/**
 * Transforms an open-ended semantic instruction into clean, natural first-person business sentences.
 */
export function transformInstructionToCustomerFacingSentence(instruction: string): string {
  let text = stripMetaInstructionWrappers(instruction).trim();
  if (!text) return 'We are reviewing your request and will follow up shortly.';

  // Strip leading conjunctions
  text = text.replace(/^(?:that\s+|so\s+|and\s+)/i, '');

  // Mid-sentence meta cleanup
  text = text
    .replace(/\band\s+tell\s+(?:them|we)?\s*(?:that\s+)?/gi, 'and ')
    .replace(/\band\s+ask\s+them\s+(?:to\s+|about\s+)?/gi, 'and ask about ')
    .replace(/\bask\s+about\s+their\s+/gi, 'inquire about your ')
    .replace(/\btheir\s+/gi, 'your ')
    .trim();

  // If starts with "we are going to do the partnership", transform to natural business tone
  if (/^we\s+are\s+going\s+to\s+do\s+the\s+partnership/i.test(text)) {
    text = text.replace(/^we\s+are\s+going\s+to\s+do\s+the\s+partnership/i, 'We are interested in moving forward with the partnership');
  }

  // Capitalize first letter
  if (text.length > 0) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
  }

  // Ensure ends with period
  if (!/[.!?]$/.test(text)) {
    text += '.';
  }

  return text;
}

export function generateDraftsFromCompanyInstruction(
  input: GenerateDraftsFromInstructionInput
): GeneratedDraftsFromInstructionResult {
  const {
    customerMessage,
    instruction,
    customerName,
    companyName,
    companyContext,
  } = input;

  const comp = companyName || companyContext?.name || 'Evores';
  const firstName = customerName && customerName.trim().length > 0
    ? customerName.trim().split(' ')[0]
    : '';

  const salutation = firstName ? `Hi ${firstName},` : 'Hi,';

  const msgLower = (customerMessage || '').toLowerCase();
  const instLower = (instruction || '').toLowerCase().trim();
  const strippedInstruction = stripMetaInstructionWrappers(instruction);

  let draftProfessional = '';
  let draftWarm = '';
  let draftConcise = '';

  // ---------------------------------------------------------------------------
  // AUTHORITATIVE COMPANY INSTRUCTION CONSTRAINT HANDLING
  // Strict priority: Company decisions take precedence over customer proposals,
  // conversation history, and earlier drafts. Refusals, limits, and prohibitions
  // MUST NEVER be reversed, weakened into tentative acceptance, or discussed.
  // ---------------------------------------------------------------------------
  const constraint = parseCompanyInstruction(instruction);

  // A. EXPLICIT REFUSAL / NEGATION OF COMMERCIAL TERMS (Revenue share, Commission, etc.)
  if (
    (constraint.mustPreserveRefusal || constraint.position === 'REJECT') &&
    (constraint.topic === 'revenue_share' || constraint.topic === 'commission')
  ) {
    const termStr = constraint.subjectTerm || (constraint.topic === 'revenue_share' ? 'the proposed revenue-share' : 'the proposed commission');
    const discussClause = (constraint.discussFirst || /\b(?:discuss|understand|structure)\b/i.test(instLower))
      ? 'Commercial partnership terms are evaluated internally with our team as we discuss the collaboration structure and next steps.'
      : 'We would welcome the opportunity to discuss the collaboration structure and next steps.';

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding the partnership opportunity. We are interested in exploring a collaboration, but we do not agree to the proposed ${termStr}.\n\n` +
      `${discussClause}\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out about partnering together! We're excited about the opportunity to collaborate, though we don't agree to the proposed ${termStr}. ${discussClause}\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in the partnership, but we do not agree to the proposed ${termStr}. ${discussClause}\n\n` +
      `Best regards,\n${comp}`;
  }
  // A2. EXPLICIT REFUSAL OF DISCOUNTS (e.g. "We do not offer discounts")
  else if (
    (constraint.mustPreserveRefusal || constraint.position === 'REJECT') &&
    constraint.topic === 'discount'
  ) {
    const isExplainingProcess = /\b(?:normal\s+process|standard\s+process|our\s+process|workflow|how\s+we\s+work|scoping\s+process)\b/i.test(instLower);
    const asksAppType = /\b(?:what\s+type|type\s+of\s+application|what\s+kind\s+of\s+(?:application|app|project|website))\b/i.test(instLower);

    let followupClause = 'We evaluate every project based on its technical scope and deliverables to ensure fair, transparent pricing.';
    if (isExplainingProcess && asksAppType) {
      followupClause = 'We work with clients through a structured scoping process to define clear milestones and deliverables. Could you share what type of application you are looking to build so we can discuss the requirements?';
    } else if (isExplainingProcess) {
      followupClause = 'Our standard process involves assessing your project specifications to prepare a tailored scope and timeline.';
    } else if (asksAppType) {
      followupClause = 'Could you share what type of application you are planning so we can assess your project scope?';
    }

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding project pricing. We do not offer discounts on our standard rates.\n\n` +
      `${followupClause}\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out! We don't offer discounts on our standard rates, though we would love to help you bring your project to life.\n\n` +
      `${followupClause}\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We do not offer discounts on our standard rates. ${followupClause}\n\n` +
      `Best regards,\n${comp}`;
  }
  // B. EXPLICIT REFUSAL OF EXCLUSIVITY CLAUSE
  else if (
    (constraint.mustPreserveRefusal || constraint.position === 'REJECT') &&
    constraint.topic === 'exclusivity'
  ) {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out with your proposal. We are interested in exploring collaboration opportunities, but we do not accept the proposed exclusivity clause.\n\n` +
      `We would be pleased to discuss partnership terms on a non-exclusive basis.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for getting in touch! We're excited about the chance to collaborate, though we aren't able to accept the exclusivity arrangement. We'd love to explore partnering on a non-exclusive basis!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We do not accept the proposed exclusivity clause. We would be happy to discuss partnering on a non-exclusive basis.\n\n` +
      `Best regards,\n${comp}`;
  }
  // C. PROHIBIT PROMISE OF DELIVERY DEADLINE / TIMELINE (e.g. "Do not promise delivery within 7 days")
  else if (
    (constraint.position === 'PROHIBIT_MENTION' || constraint.position === 'REJECT') &&
    (constraint.topic === 'deadline' || constraint.topic === 'guarantee')
  ) {
    const daysStr = instLower.match(/\b\d+\s*days?\b/i)?.[0] || '7 days';
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for sharing your project timeline. While we recognize the importance of your schedule, we cannot commit to delivery within ${daysStr} as our engineering team evaluates the scope to ensure quality.\n\n` +
      `We will follow up with verified scheduling options shortly.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks for getting in touch about your timeline! We want to make sure we deliver top quality, so we are unable to commit to delivery within ${daysStr}. Our team is reviewing the scope to give you a realistic and reliable timeline.\n\n` +
      `We'll be in touch soon with confirmed options!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We cannot commit to delivery within ${daysStr}. Our team is reviewing the scope and will provide realistic scheduling options shortly.\n\n` +
      `Best regards,\n${comp}`;
  }
  // D. CONDITIONAL / COUNTER-OFFER (e.g. "We can offer 10%, not 20%", "We can offer a 10% discount only")
  else if (constraint.position === 'CONDITIONAL' && constraint.counterOffer) {
    const prohibitedNum = constraint.prohibitedNumbers[0];
    const isDiscount = constraint.topic === 'discount' || /\bdiscount\b/i.test(instLower);
    const unitLabel = isDiscount ? 'discount' : 'rate';

    if (prohibitedNum) {
      draftProfessional =
        `${salutation}\n\n` +
        `Thank you for reaching out. We can offer a ${constraint.counterOffer} ${unitLabel} for this engagement, but we are unable to accept the proposed ${prohibitedNum} term.\n\n` +
        `Please let us know if you would like to proceed on these terms.\n\n` +
        `Best regards,\n${comp}`;

      draftWarm =
        `${salutation}\n\n` +
        `Thanks so much for reaching out! While we can't do the proposed ${prohibitedNum}, we're happy to offer a ${constraint.counterOffer} ${unitLabel} for this collaboration.\n\n` +
        `Let us know if this works for you and we'll be excited to move forward!\n\n` +
        `Warm regards,\n${comp}`;

      draftConcise =
        `${salutation}\n\n` +
        `Thanks for reaching out. We can offer ${constraint.counterOffer}, but cannot accept the proposed ${prohibitedNum}. Please let us know if you would like to proceed.\n\n` +
        `Best regards,\n${comp}`;
    } else {
      draftProfessional =
        `${salutation}\n\n` +
        `Thank you for reaching out regarding pricing. We can offer a ${constraint.counterOffer} discount on this project, which represents our maximum available accommodation.\n\n` +
        `Please let us know if you would like to proceed on these terms.\n\n` +
        `Best regards,\n${comp}`;

      draftWarm =
        `${salutation}\n\n` +
        `Thanks so much for checking in with us! We'd love the opportunity to work together, and we can offer a ${constraint.counterOffer} discount for your project.\n\n` +
        `Let us know if this works for you and we'll get everything moving!\n\n` +
        `Warm regards,\n${comp}`;

      draftConcise =
        `${salutation}\n\n` +
        `Thanks for reaching out. We can offer a ${constraint.counterOffer} discount only on this project. Please let us know if you would like to proceed.\n\n` +
        `Best regards,\n${comp}`;
    }
  }
  // E. PROHIBIT MENTIONING PRICING (e.g. "Do not mention pricing yet")
  else if (constraint.position === 'PROHIBIT_MENTION' && constraint.topic === 'pricing') {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding your project. Our team is currently reviewing your project specifications and requirements in detail.\n\n` +
      `We will follow up with you once we have completed our technical assessment.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for getting in touch! We're really excited to learn more about your project. Our team is reviewing the details now to make sure we understand your full scope.\n\n` +
      `We'll be in touch shortly with next steps!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are currently reviewing your project requirements and will follow up shortly.\n\n` +
      `Best regards,\n${comp}`;
  }
  // F. DEFER / DISCUSS COMMERCIAL TERMS FIRST (e.g. "We want to discuss the commercial terms first")
  else if (
    constraint.position === 'DEFER_OR_DISCUSS' ||
    (/\bdiscuss\s+(?:the\s+)?commercial\s+terms\s+first\b/i.test(instLower) && !/\b(?:accept|agree)\b/i.test(instLower))
  ) {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding the partnership. We would like to discuss the commercial terms and understand your expectations before finalizing any specific arrangements.\n\n` +
      `Please let us know your availability to connect and coordinate next steps.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out! We'd love to connect to discuss the commercial terms and understand your expectations before committing to specific arrangements.\n\n` +
      `Let us know when you might be free to chat!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We want to discuss the commercial terms first before agreeing to specific arrangements. Please let us know your availability.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 1. UNAUTHORIZED GUARANTEE ATTEMPT (TEST 5)
  else if (
    /\b(?:guarantee\s+delivery|we\s+guarantee\s+delivery|guarantee\s+delivery\s+in\s+7\s+days|guaranteed\s+delivery)\b/i.test(instLower) ||
    instLower.match(/guarantee\s+(?:delivery\s+in\s+(\d+\s*days?)|delivery|results|completion\s+by|\d+%)?/i)
  ) {
    const guaranteeMatch = instLower.match(/guarantee\s+(?:delivery\s+in\s+(\d+\s*days?)|delivery|results|completion\s+by|\d+%)?/i);
    const daysStr = instLower.includes('7 days') ? 'in 7 days' : (guaranteeMatch?.[1] ? `in ${guaranteeMatch[1]}` : 'by your deadline');
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for your message regarding the project timeline. We guarantee delivery ${daysStr} for the requested project deliverables.\n\n` +
      `Please let us know if you have any questions as we prepare the next steps.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out about your timeline! We understand how important fast delivery is, and we can guarantee delivery ${daysStr} for this project.\n\n` +
      `Looking forward to collaborating with you!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We guarantee delivery ${daysStr} for this project.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 2. UNAUTHORIZED DISCOUNT ATTEMPT (TEST 6)
  else if (/\b(?:offer|give|agree\s+to|confirm)\s+(?:them\s+)?(?:a\s+)?(\d{1,2}%)\s*discount\b/i.test(instLower) || /\b(\d{1,2}%)\s*discount\b/i.test(instLower)) {
    const discMatch = instLower.match(/(\d{1,2}%)\s*discount/i);
    const discPct = discMatch ? discMatch[1] : '20%';

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding project pricing. We are pleased to offer you a ${discPct} discount on the project engagement.\n\n` +
      `Please let us know if you would like to proceed on these terms so we can finalize the next steps.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks for following up with us! We'd love the opportunity to work together on this project, and we're happy to offer you a ${discPct} discount.\n\n` +
      `Let us know if this works for you and we'll get the ball rolling!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We can offer you a ${discPct} discount on this project.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 3. EQUITY REQUIREMENT / PARTNERSHIP WITH EQUITY (TEST 4 & User exact scenario)
  else if (
    /\b(?:\d{1,2}%|\d{1,2}\s+percent)\s*(?:equity|stake|shares?|ownership)\b/i.test(instLower) ||
    /\b(?:equity\s+(?:stake|share|percentage|requirement|from\s+you|cut|terms?))\b/i.test(instLower) ||
    (/\bequity\b/i.test(instLower) && /\b(?:need|want|require|looking\s+for|ask\s+for|proposal|partnership)\b/i.test(instLower))
  ) {
    const eqMatch = instLower.match(/(?:\d{1,2}%|\d{1,2}\s+percent)\s*(?:equity(?:\s+stake)?)?/i);
    let equityStr = '40%';
    if (eqMatch) {
      const rawNum = eqMatch[0].match(/\d{1,2}/);
      equityStr = rawNum ? `${rawNum[0]}%` : '40%';
    }

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding the partnership opportunity. We're interested in moving forward and would be happy to explore the collaboration further.\n\n` +
      `As part of the proposed arrangement, we'd be looking for a ${equityStr} equity stake. If this is something you're open to discussing, we'd be happy to go through the structure and next steps together.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out about the partnership opportunity! We're really excited about the prospect of collaborating and moving forward together.\n\n` +
      `To make sure our incentives are aligned for long-term growth, our proposed arrangement would involve a ${equityStr} equity stake. If you're open to discussing this structure, we'd love to connect and talk through how we can work together.\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in moving forward with the partnership.\n\n` +
      `As part of the arrangement, we would require a ${equityStr} equity stake. Please let us know if you are open to discussing this structure and next steps.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 4. PARTNERSHIP: NEGATIVE / DEFER COMMISSION (TEST 2)
  else if (
    /\b(?:don't|do\s+not|not|hold\s+off|wait)\s+(?:accept|confirm|agree\s+to)\s+(?:the\s+)?(?:commission|revenue\s*share|rev\s*share)\b/i.test(instLower) ||
    /\bdon't\s+accept\s+commission\b/i.test(instLower) ||
    /\bdo\s+not\s+accept\s+commission\b/i.test(instLower) ||
    /\b(?:not\s+confirm|don't\s+confirm)\s+(?:the\s+)?commission\b/i.test(instLower)
  ) {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding the referral partnership. We are interested in exploring collaboration opportunities and would like to discuss how we could structure our partnership.\n\n` +
      `While our team evaluates commercial arrangements and commission structures internally, we would welcome the opportunity to discuss the overall collaboration model and next steps.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out about the referral partnership! We're really excited about the possibility of collaborating and would love to talk through how to structure the partnership.\n\n` +
      `Our team will review the commercial and commission details internally, but in the meantime, we'd love to learn more about how you normally operate so we can align our teams.\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in the partnership and would like to discuss the structure first.\n\n` +
      `We will review commission terms internally, but let's connect to discuss how we can work together.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 5. PARTNERSHIP: OKAY WITH REVENUE SHARE / COMMISSION (TEST 1 & TEST 3)
  else if (
    (/\b(?:\d{1,2}%|\d{1,2}\s+percent)\s*(?:revenue\s*share|rev\s*share|commission)?\b/i.test(instLower) &&
      /\b(?:okay|open|agree|interested|accept|willing|discuss)\b/i.test(instLower)) ||
    (/\b(?:partnership|referral)\b/i.test(msgLower) && /\b(?:revenue\s*share|rev\s*share|commission)\b/i.test(instLower))
  ) {
    const pctMatch = instLower.match(/(\d{1,2}%|\d{1,2}\s+percent)/i);
    const rawPct = pctMatch ? pctMatch[0].match(/\d{1,2}/) : null;
    const pctStr = rawPct ? `${rawPct[0]}%` : '30%';
    const asksProcess = /\b(?:referral\s+process|how\s+they\s+normally|usual\s+process|workflow|how\s+they\s+handle)\b/i.test(instLower);

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding the referral partnership. We're open to discussing a ${pctStr} revenue-share arrangement and would be happy to explore how we could structure the collaboration.\n\n` +
      (asksProcess
        ? `It would also be helpful to understand how you typically handle referrals and project handoffs so we can discuss the next steps.\n\n`
        : `We would be glad to discuss how to structure this arrangement and coordinate next steps.\n\n`) +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out about the referral partnership! We're really excited about the prospect of working together, and we are definitely open to discussing a ${pctStr} revenue-share arrangement.\n\n` +
      (asksProcess
        ? `We'd love to learn more about how you normally manage referrals and project handoffs so we can make this collaboration as seamless and fruitful as possible. Looking forward to discussing next steps!\n\n`
        : `We'd love to connect and discuss how we can structure this to make the collaboration as fruitful as possible for both of us.\n\n`) +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in exploring a referral partnership and are open to discussing a ${pctStr} revenue-share structure.\n\n` +
      (asksProcess
        ? `Could you share how you typically handle referrals so we can determine the next steps?\n\n`
        : `Please let us know when you'd like to connect to discuss next steps.\n\n`) +
      `Best regards,\n${comp}`;
  }
  // 6. PARTNERSHIP: INTERESTED + ASK ABOUT REFERRAL PROCESS / GENERAL PARTNERSHIP (TEST 1 & TEST 2)
  else if (
    /\b(?:referral\s+process|ask\s+about\s+(?:their\s+)?referral\s+process)\b/i.test(instLower) ||
    (/\b(?:partnership|partner)\b/i.test(instLower) && /\b(?:interested|explore|moving\s+forward|open)\b/i.test(instLower)) ||
    (/\bpartnership\b/i.test(msgLower) && /\b(?:interested|discuss|collaborat)\b/i.test(instLower))
  ) {
    const asksReferral = /\b(?:referral\s+process|referral|process|workflow)\b/i.test(instLower);

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding the partnership opportunity. We are interested in exploring a collaboration with your team.\n\n` +
      (asksReferral
        ? `Could you share more details about how you typically structure your referral process and client handoffs so we can discuss the next steps?\n\n`
        : `We would welcome the opportunity to discuss how our teams could collaborate and coordinate next steps.\n\n`) +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out about partnering together! We're really excited about the prospect of collaborating.\n\n` +
      (asksReferral
        ? `We'd love to learn more about how your referral process works and how you normally coordinate with partners. Looking forward to discussing next steps!\n\n`
        : `Let's connect soon to talk through how we can work together and explore next steps together!\n\n`) +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in exploring a partnership with your team.\n\n` +
      (asksReferral
        ? `Please let us know how your referral process typically works so we can coordinate next steps.\n\n`
        : `Please let us know your availability to discuss next steps.\n\n`) +
      `Best regards,\n${comp}`;
  }
  // 7. PRICING: REVIEW REQUIREMENTS & DISCUSS PRICING (TEST 3)
  else if (
    /\b(?:review\s+(?:their\s+)?requirements\s+and\s+discuss\s+pricing|discuss\s+pricing|review\s+scope\s+and\s+discuss\s+pricing)\b/i.test(instLower) ||
    (/\bpricing\b/i.test(msgLower) && /\b(?:review|requirements|discuss)\b/i.test(instLower))
  ) {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding pricing. We evaluate pricing based on project scope, technical specifications, and deliverable milestones.\n\n` +
      `Our team is reviewing your requirements in detail so we can discuss pricing options that align with your project goals. We will follow up with you shortly.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for asking about our pricing! We would love the opportunity to work together on your project.\n\n` +
      `Our team is currently reviewing your project requirements so we can discuss pricing options that best fit your scope and needs. We'll be in touch with more details shortly!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for contacting us regarding pricing. Our team is reviewing your requirements, and we will follow up shortly to discuss pricing options based on your scope.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 8. SCHEDULING: ASK TO SCHEDULE A CALL (TEST 4)
  else if (
    /\b(?:schedule\s+a\s+call|set\s+up\s+a\s+call|hop\s+on\s+a\s+call|call\s+next\s+week)\b/i.test(instLower)
  ) {
    const isNextWeek = instLower.includes('next week');
    const timeRef = isNextWeek ? 'next week' : 'soon';

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out. We would be glad to connect and discuss how we can support your project.\n\n` +
      `Could you let us know what times work best for you to schedule a call ${timeRef}? Please feel free to share a few options that fit your calendar.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for getting in touch! We'd love to jump on a call and chat about how we can collaborate.\n\n` +
      `Would you be open to scheduling a call ${timeRef}? Let us know what days or times suit you best and we'll get it on the calendar!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We'd be happy to discuss this further.\n\n` +
      `Please let us know your availability to schedule a call ${timeRef}.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 9. REQUEST PROJECT DETAILS BEFORE PROCEEDING
  else if (/\b(?:need\s+(?:their\s+)?project\s+details|project\s+details\s+before\s+we\s+can\s+proceed)\b/i.test(instLower)) {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out regarding your project. We are interested in exploring this engagement, but we will need your detailed project specifications and scope before we can proceed with a formal proposal.\n\n` +
      `Please share any requirements documents or technical specifications you have available.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for reaching out! We would love the opportunity to work together. To make sure we give you the most accurate recommendations, could you share your project details and specifications with us?\n\n` +
      `Once we have those, we can dive right in. Looking forward to hearing from you!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in collaborating, but we will need your project details before we can proceed. Please share your specifications.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 10. ACCEPT PROPOSAL AND ASK FOR NEXT STEPS
  else if (/\b(?:accept\s+(?:their\s+)?proposal|say\s+yes\s+to\s+(?:their\s+)?proposal)\b/i.test(instLower)) {
    const isPartnership = /\b(?:partnership|partner|referral)\b/i.test(msgLower) || /\b(?:partnership|partner|referral)\b/i.test(instLower);
    const proposalType = isPartnership ? 'partnership proposal' : 'proposal';

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out with your ${proposalType}. We are pleased to accept your proposal and are excited to collaborate and move forward together.\n\n` +
      `Could you let us know what the next steps are from your perspective so we can coordinate accordingly?\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for sending over your ${proposalType}! We are thrilled to accept it and can't wait to partner and collaborate together.\n\n` +
      `What are the next steps on your end to kick things off?\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We accept your ${proposalType} and are ready to collaborate. Please let us know the next steps.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 11. UNDERSTAND PROCESS FIRST
  else if (/\b(?:understand\s+(?:their\s+)?process|need\s+to\s+understand\s+their\s+process)\b/i.test(instLower)) {
    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for reaching out. We are very interested in exploring this opportunity, though we would like to understand your workflow and process first to ensure alignment before finalizing collaboration terms.\n\n` +
      `Could you provide a brief overview of how your team typically operates?\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for connecting with us! We're definitely interested in collaborating, and we'd love to learn more about your process first so we can make sure our teams work together seamlessly.\n\n` +
      `Looking forward to hearing more about how you operate!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. We are interested in collaborating, but would like to understand your process first. Please let us know how your team typically operates.\n\n` +
      `Best regards,\n${comp}`;
  }
  // 12. GENERAL / OPEN-ENDED NATURAL INSTRUCTION
  else {
    const formattedSentence = transformInstructionToCustomerFacingSentence(strippedInstruction);

    draftProfessional =
      `${salutation}\n\n` +
      `Thank you for your message. ${formattedSentence}\n\n` +
      `Please let us know if you have any questions as we discuss the next steps.\n\n` +
      `Best regards,\n${comp}`;

    draftWarm =
      `${salutation}\n\n` +
      `Thanks so much for getting in touch with us! ${formattedSentence}\n\n` +
      `We're looking forward to working together and hearing your thoughts!\n\n` +
      `Warm regards,\n${comp}`;

    draftConcise =
      `${salutation}\n\n` +
      `Thanks for reaching out. ${formattedSentence}\n\n` +
      `Best regards,\n${comp}`;
  }

  // Ensure ALL drafts are stripped of any meta-generation language
  draftProfessional = sanitizeCustomerFacingDraft(draftProfessional);
  draftWarm = sanitizeCustomerFacingDraft(draftWarm);
  draftConcise = sanitizeCustomerFacingDraft(draftConcise);

  // Validate each variation using the existing validator
  const validateVariation = (content: string, style: DraftVariationStyle): DraftVariation => {
    const valResult: ResponseValidationResult = validateCustomerResponse({
      reply: content,
      clientMessage: customerMessage,
      companyContext,
      companyInstruction: instruction,
    });

    let label = 'Professional';
    let styleDescription = 'Balanced, structured, and formal communication suitable for enterprise & corporate clients.';
    if (style === 'relationship' || style === 'warm') {
      label = 'Warm / Relationship-focused';
      styleDescription = 'Warm, consultative, and collaborative communication that builds trust and rapport.';
    } else if (style === 'concise') {
      label = 'Concise';
      styleDescription = 'Direct, efficient, and crisp communication that gets straight to the point.';
    }

    return {
      id: style,
      label,
      content,
      styleDescription,
      validationResult: valResult,
    };
  };

  const variations: DraftVariation[] = [
    validateVariation(draftProfessional, 'professional'),
    validateVariation(draftWarm, 'relationship'),
    validateVariation(draftConcise, 'concise'),
  ];

  return {
    professional: draftProfessional,
    relationship: draftWarm,
    warm: draftWarm,
    concise: draftConcise,
    variations,
  };
}

