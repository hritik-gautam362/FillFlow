import { StructuredAnswerContract, synthesizeFromAnswerContract } from './deterministicResolutionEngine';
import { CompanyContext } from './types';
import {
  classifyCustomerSupportNeed,
  findCustomerSupportDraftIssues,
  evaluateDraftQuestionCompleteness,
} from './supportQualification';

export interface IndependentValidationResult {
  isValid: boolean;
  issues: string[];
  sanitizedReply: string;
  fallbackUsed: boolean;
  fallbackReason?: string;
}

export interface ValidateDraftAgainstContractOptions {
  draft: string;
  contract: StructuredAnswerContract;
  companyContext?: CompanyContext;
  customerName?: string;
  tone?: string;
}

const BAKERY_DOMAINS = ['bakery', 'confectionery', 'cake', 'food', 'dessert', 'pastry'];
const IT_DOMAINS = ['software', 'it', 'cloud', 'engineering', 'technology', 'consulting'];

const IT_SPECIFIC_TERMS = [
  'web portal',
  'software engineering',
  'cloud architecture',
  'api integration',
  'microservices',
  'react',
  'node.js',
  'code repository',
  'sprint planning',
  'agile development',
  'devops',
];

const BAKERY_SPECIFIC_TERMS = [
  'chocolate cake',
  'red velvet',
  'sponge cake',
  'cupcakes',
  'pastry',
  'baking',
  'artisan bakery',
  'frosting',
  'eggless preparation',
];

/**
 * Validates a generated response draft against the deterministic StructuredAnswerContract.
 * Enforces company identity, cross-domain isolation, calculation accuracy,
 * and unverified commitment rejection.
 */
export function validateDraftAgainstContract(
  options: ValidateDraftAgainstContractOptions
): IndependentValidationResult {
  const { draft, contract, companyContext, customerName, tone } = options;
  const issues: string[] = [];

  if (!draft || draft.trim().length === 0) {
    issues.push('Draft reply is empty.');
    return {
      isValid: false,
      issues,
      sanitizedReply: synthesizeFromAnswerContract(contract, { tone, customerName }),
      fallbackUsed: true,
      fallbackReason: 'Draft reply was empty.',
    };
  }

  const draftLower = draft.toLowerCase();
  const companyName = contract.companyName || companyContext?.name || '';
  const industry = (contract.businessType || companyContext?.industry || '').toLowerCase();

  // 1. Company Identity Check
  if (companyName && companyName.length > 2) {
    // Check if draft references an obvious foreign company name from other tenants
    const knownOtherCompanies = ['Sweet Crumbs', 'Apex Cloud Solutions', 'GrowthPulse Digital', 'Sweet Delights']
      .filter((n) => !companyName.toLowerCase().includes(n.toLowerCase()) && !n.toLowerCase().includes(companyName.toLowerCase()));

    for (const other of knownOtherCompanies) {
      if (draftLower.includes(other.toLowerCase())) {
        issues.push(`Foreign company identity detected: Draft mentioned "${other}" instead of authenticated company "${companyName}".`);
      }
    }
  }

  // 2. Cross-Domain Pollution Prevention
  const isBakery = BAKERY_DOMAINS.some((d) => industry.includes(d));
  const isIT = IT_DOMAINS.some((d) => industry.includes(d));

  const isTermNegativeOrUnoffered = (term: string) => {
    // If the term is part of an unoffered service inquiry or resolution
    const inUnoffered = contract.unofferedServiceItems?.some(
      (u) => u.requestedService.toLowerCase().includes(term) || u.questionText.toLowerCase().includes(term)
    );
    if (inUnoffered) return true;

    // Check if the term is negated in the draft (e.g. "do not provide / do not offer")
    const idx = draftLower.indexOf(term);
    if (idx !== -1) {
      const windowBefore = draftLower.slice(Math.max(0, idx - 80), idx);
      const windowAfter = draftLower.slice(idx, Math.min(draftLower.length, idx + term.length + 80));
      if (
        /\b(?:do not\s+(?:provide|offer|handle|do|build)|don't\s+(?:provide|offer|handle|do|build)|not\s+(?:provide|offer|available)|does not\s+(?:provide|offer))\b/i.test(
          windowBefore
        ) ||
        /\b(?:is not\s+(?:offered|provided|available)|are not\s+(?:offered|provided|available))\b/i.test(windowAfter)
      ) {
        return true;
      }
    }
    return false;
  };

  if (isBakery) {
    for (const itTerm of IT_SPECIFIC_TERMS) {
      if (draftLower.includes(itTerm) && !isTermNegativeOrUnoffered(itTerm)) {
        issues.push(`Domain pollution: Bakery response contained unrelated IT Services term "${itTerm}".`);
      }
    }
  } else if (isIT) {
    for (const bakeTerm of BAKERY_SPECIFIC_TERMS) {
      if (draftLower.includes(bakeTerm) && !isTermNegativeOrUnoffered(bakeTerm)) {
        issues.push(`Domain pollution: Software/IT response contained unrelated Bakery term "${bakeTerm}".`);
      }
    }
  }

  // 2B. Intent Consistency Guard: Product Inquiry vs Website Development Pitch
  const contractHasProductInquiry = (contract.resolutions || []).some((r) =>
    /\b(?:product|products|item|items|catalog|catalogue)\b/i.test(r.questionText)
  );
  const draftPitchesWebsiteDev =
    /\b(?:help you with your (?:professional\s+)?website|website\s+(?:development|design|build|scoping)|features,\s+functionality,\s+and\s+scope\s+requirements|scope\s+and\s+milestone\s+outline|primary\s+goals\s+you\s+have\s+in\s+mind\s+for\s+the\s+(?:professional\s+)?website)\b/i.test(
      draftLower
    );

  if (contractHasProductInquiry && draftPitchesWebsiteDev) {
    issues.push('Intent mismatch: Customer inquired about product purchase/details, but draft response pitched website development or custom software scoping.');
  }

  // 3. Calculation and Grand Total Fidelity
  if (contract.grandTotal) {
    const totalNumStr = contract.grandTotal.amount.toString();
    const formattedTotal = contract.grandTotal.amount.toLocaleString('en-IN');
    const hasTotal = draftLower.includes(totalNumStr) || draftLower.includes(formattedTotal);

    // Both the grand total and all individual subtotals must appear when itemized calculations are present
    const hasAllSubtotals = contract.itemizedCalculations.every((item) => {
      const subNum = item.subtotal.toString();
      const subFormatted = item.subtotal.toLocaleString('en-IN');
      return draftLower.includes(subNum) || draftLower.includes(subFormatted);
    });

    if (!hasTotal) {
      issues.push(`Calculation mismatch: Draft did not cite the deterministically calculated total (${contract.grandTotal.currency}${formattedTotal}).`);
    }
    if (!hasAllSubtotals && contract.itemizedCalculations.length > 0) {
      issues.push(`Calculation mismatch: Draft did not cite all itemized subtotals for each product.`);
    }
  }

  // Check that all individual item calculations are accurate
  for (const item of contract.itemizedCalculations) {
    const itemSub = item.subtotal.toString();
    const itemSubFormatted = item.subtotal.toLocaleString('en-IN');
    const itemRate = item.unitPrice.toString();
    const itemRateFormatted = item.unitPrice.toLocaleString('en-IN');

    // If the draft mentions this item, it must not fabricate a different price for it
    const mentionsItem = draftLower.includes(item.item.toLowerCase());
    if (mentionsItem) {
      const citesAccuratePrice =
        draftLower.includes(itemSub) ||
        draftLower.includes(itemSubFormatted) ||
        draftLower.includes(itemRate) ||
        draftLower.includes(itemRateFormatted);

      if (!citesAccuratePrice) {
        issues.push(`Price mismatch: Draft mentioned "${item.item}" without citing verified unit price or calculated total (${item.currency}${itemSubFormatted}).`);
      }
    }
  }

  // 4. Unsupported Confirmation Guard
  // Items in confirmationItems must NOT be promised unconditionally
  for (const r of contract.resolutions) {
    if (r.status === 'REQUIRES_CONFIRMATION') {
      const qLower = r.questionText.toLowerCase();

      // Check delivery timeline promises
      if (/\b(?:tomorrow|today|asap|morning)\b/i.test(qLower)) {
        const promisesDelivery =
          /\b(?:we (?:will|shall|can) deliver (?:tomorrow|today|in the morning)|delivery (?:is|will be) (?:confirmed|guaranteed|scheduled for tomorrow)|ready for delivery tomorrow)\b/i.test(
            draftLower
          );
        const statesConfirmation =
          /\b(?:confirm|check|review|verify|subject to|advance notice|requires confirmation|check with our (?:team|kitchen|bakers?))\b/i.test(
            draftLower
          );

        if (promisesDelivery && !statesConfirmation) {
          issues.push(`Unauthorized commitment: Draft promised delivery on "${r.questionText}" without required advance policy confirmation.`);
        }
      }

      // Check specific customization promises (e.g. photo printing, gold foil)
      if (/\b(?:photo|photograph|picture|image|gold\s+foil)\b/i.test(qLower)) {
        const promisesCustomization =
          /\b(?:we (?:can|will|do) (?:print|add|include|offer) (?:the |your )?(?:photo|photograph|picture|image|gold foil)|photo printing is (?:available|offered|included))\b/i.test(
            draftLower
          );
        const statesConfirmation =
          /\b(?:confirm|check|review|verify|requires confirmation|check with our (?:team|kitchen|bakers?))\b/i.test(
            draftLower
          );

        if (promisesCustomization && !statesConfirmation) {
          issues.push(`Unauthorized capability claim: Draft unconditionally confirmed customization ("${r.questionText}") without team confirmation.`);
        }
      }
    }
  }

  // 4b. Customer-support truthfulness & multi-question completeness guard
  const questionTexts = (contract.resolutions || []).map((r) => r.questionText).join('\n');
  const supportIssues = findCustomerSupportDraftIssues({
    draftReply: draft,
    customerMessage: questionTexts,
    verifiedEvidenceText: (contract.resolutions || []).flatMap((r) => r.verifiedFactsUsed || []).join(' '),
  });
  for (const sIssue of supportIssues) {
    issues.push(sIssue);
  }

  const contractResolutions = contract.resolutions || [];
  const shouldEnforceCompleteness =
    contractResolutions.length > 1 ||
    contractResolutions.some((r) => classifyCustomerSupportNeed(r.questionText).isOrderSupport);
  if (shouldEnforceCompleteness && contractResolutions.length > 0) {
    const completeness = evaluateDraftQuestionCompleteness(
      contractResolutions.map((r) => ({ questionText: r.questionText })),
      draft
    );
    if (completeness.unaddressedCount > 0) {
      issues.push(
        `Incomplete response: ${completeness.unaddressedCount} customer question(s) unaddressed (${completeness.unaddressedQuestions.join(' | ')}).`
      );
    }
  }

  // 5. If issues exist, reject and substitute with deterministic contract fallback
  if (issues.length > 0) {
    const fallbackReply = synthesizeFromAnswerContract(contract, { tone, customerName });
    return {
      isValid: false,
      issues,
      sanitizedReply: fallbackReply,
      fallbackUsed: true,
      fallbackReason: issues.join('; '),
    };
  }

  return {
    isValid: true,
    issues: [],
    sanitizedReply: draft,
    fallbackUsed: false,
  };
}

