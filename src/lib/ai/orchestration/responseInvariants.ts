/**
 * Concept 7: Response Contracts and Invariants
 *
 * Implements deterministic pre-send verification across all 9 core safety invariants:
 *   1. INVARIANT_INTENT_MATCH: Response addresses the customer's actual resolved intent.
 *   2. INVARIANT_DOMAIN_PURITY: Response contains zero prohibited or cross-domain terms.
 *   3. INVARIANT_EVIDENCE_GROUNDED: All factual claims backed by eligible company knowledge.
 *   4. INVARIANT_NO_INVENTED_PRICING: No fabricated prices, unverified discounts, or ungrounded quotes.
 *   5. INVARIANT_COMPLETENESS: All answerable customer questions addressed without omission.
 *   6. INVARIANT_AI_ACCESS_PERMITTED: AI Access is in AUTO mode and topic permissions allow auto-send.
 *   7. INVARIANT_OUTBOUND_UNPAUSED: Emergency outbound automation is NOT paused.
 *   8. INVARIANT_IDEMPOTENT: No duplicate reply has already been recorded or dispatched.
 *   9. INVARIANT_LEASE_VALID: Distributed lease token is held and unexpired.
 *
 * Rule: If ANY invariant fails, autonomous sending is strictly blocked.
 * The system transitions to NEEDS_APPROVAL and records the exact failure reasons.
 */

import { BusinessDomain, DomainControlRegistry } from './domainRegistry';

export interface InvariantCheckInput {
  customerMessage: string;
  resolvedIntent: string;
  resolvedDomain: BusinessDomain;
  draftReply: string;
  isFullyGrounded: boolean;
  hasFabricatedPrice: boolean;
  hasFabricatedTimeline: boolean;
  answerabilityState: string;
  unansweredQuestionsCount: number;
  aiAccessMode: 'AUTO' | 'APPROVAL' | 'DISABLED';
  permissionDecision: 'SAFE_AUTO_REPLY' | 'NEEDS_APPROVAL' | 'BLOCKED' | 'INFORMATION_ONLY';
  outboundPaused: boolean;
  alreadyReplied: boolean;
  leaseHeld: boolean;
  validationIssues?: string[];
}

export interface InvariantEvaluationResult {
  allInvariantsPassed: boolean;
  eligibleForAutonomousSend: boolean;
  passedInvariants: string[];
  failedInvariants: string[];
  failureReasons: string[];
}

export class ResponseInvariantEnforcer {
  public static verifyAllInvariants(input: InvariantCheckInput): InvariantEvaluationResult {
    const passedInvariants: string[] = [];
    const failedInvariants: string[] = [];
    const failureReasons: string[] = [];

    const reply = input.draftReply || '';
    const replyLower = reply.toLowerCase();

    // 1. INVARIANT_INTENT_MATCH
    let intentMatchFailed = false;
    if (input.resolvedIntent === 'product_inquiry') {
      if (
        /\b(?:help\s+you\s+with\s+your\s+professional\s+website|website\s+scope|features,\s*functionality,\s*and\s*scope)\b/i.test(reply)
      ) {
        intentMatchFailed = true;
        failureReasons.push('Invariant 1 Failed: Response addressed website development scoping instead of product inquiry.');
      }
    } else if (input.resolvedIntent === 'complaint') {
      if (
        /\b(?:we\s+would\s+be\s+happy\s+to\s+help\s+you\s+with\s+your\s+professional\s+website|our\s+rates\s+start\s+at)\b/i.test(reply)
      ) {
        intentMatchFailed = true;
        failureReasons.push('Invariant 1 Failed: Response offered sales pitch or website scoping to an upset customer complaint.');
      }
    }

    if (intentMatchFailed) {
      failedInvariants.push('INVARIANT_INTENT_MATCH');
    } else {
      passedInvariants.push('INVARIANT_INTENT_MATCH');
    }

    // 2. INVARIANT_DOMAIN_PURITY
    const domainViolations = DomainControlRegistry.findDomainPurityViolations(
      input.resolvedDomain,
      reply,
      input.customerMessage
    );
    if (domainViolations.length > 0) {
      failedInvariants.push('INVARIANT_DOMAIN_PURITY');
      failureReasons.push(...domainViolations.map((v) => `Invariant 2 Failed: ${v}`));
    } else {
      passedInvariants.push('INVARIANT_DOMAIN_PURITY');
    }

    // 3. INVARIANT_EVIDENCE_GROUNDED
    if (!input.isFullyGrounded || input.answerabilityState !== 'ALL_ANSWERABLE') {
      failedInvariants.push('INVARIANT_EVIDENCE_GROUNDED');
      failureReasons.push(`Invariant 3 Failed: Response is not fully grounded in verified evidence (answerabilityState=${input.answerabilityState}).`);
    } else {
      passedInvariants.push('INVARIANT_EVIDENCE_GROUNDED');
    }

    // 4. INVARIANT_NO_INVENTED_PRICING
    if (input.hasFabricatedPrice || input.hasFabricatedTimeline) {
      failedInvariants.push('INVARIANT_NO_INVENTED_PRICING');
      failureReasons.push('Invariant 4 Failed: Response contains fabricated pricing or ungrounded timeline commitments.');
    } else {
      passedInvariants.push('INVARIANT_NO_INVENTED_PRICING');
    }

    // 5. INVARIANT_COMPLETENESS
    if (input.unansweredQuestionsCount > 0) {
      failedInvariants.push('INVARIANT_COMPLETENESS');
      failureReasons.push(`Invariant 5 Failed: ${input.unansweredQuestionsCount} customer question(s) remained unanswered or unaddressed.`);
    } else {
      passedInvariants.push('INVARIANT_COMPLETENESS');
    }

    // 6. INVARIANT_AI_ACCESS_PERMITTED
    if (input.aiAccessMode !== 'AUTO' || input.permissionDecision !== 'SAFE_AUTO_REPLY') {
      failedInvariants.push('INVARIANT_AI_ACCESS_PERMITTED');
      failureReasons.push(`Invariant 6 Failed: AI Access requires approval (mode=${input.aiAccessMode}, decision=${input.permissionDecision}).`);
    } else {
      passedInvariants.push('INVARIANT_AI_ACCESS_PERMITTED');
    }

    // 7. INVARIANT_OUTBOUND_UNPAUSED
    if (input.outboundPaused) {
      failedInvariants.push('INVARIANT_OUTBOUND_UNPAUSED');
      failureReasons.push('Invariant 7 Failed: Outbound email automation is currently paused.');
    } else {
      passedInvariants.push('INVARIANT_OUTBOUND_UNPAUSED');
    }

    // 8. INVARIANT_IDEMPOTENT
    if (input.alreadyReplied) {
      failedInvariants.push('INVARIANT_IDEMPOTENT');
      failureReasons.push('Invariant 8 Failed: An outbound response has already been sent for this message.');
    } else {
      passedInvariants.push('INVARIANT_IDEMPOTENT');
    }

    // 9. INVARIANT_LEASE_VALID
    if (!input.leaseHeld) {
      failedInvariants.push('INVARIANT_LEASE_VALID');
      failureReasons.push('Invariant 9 Failed: Distributed lease for this message is invalid or expired.');
    } else {
      passedInvariants.push('INVARIANT_LEASE_VALID');
    }

    // Check upstream validation issues if any
    if (input.validationIssues && input.validationIssues.length > 0) {
      for (const issue of input.validationIssues) {
        if (!failureReasons.includes(issue)) {
          failureReasons.push(`Validation Issue: ${issue}`);
        }
      }
    }

    const allInvariantsPassed = failedInvariants.length === 0;
    const eligibleForAutonomousSend = allInvariantsPassed && failureReasons.length === 0;

    return {
      allInvariantsPassed,
      eligibleForAutonomousSend,
      passedInvariants,
      failedInvariants,
      failureReasons,
    };
  }
}
