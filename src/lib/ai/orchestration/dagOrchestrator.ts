/**
 * Concept 4: DAG-Based Orchestration
 *
 * Implements a strict dependency graph for email & message processing:
 *
 * Stage 1: Input & Normalization
 * Stage 2: Message Understanding (extract questions, goals, entities)
 * Stage 3: Priority Intent Resolution (5-level hierarchy, resolving incidental conflicts)
 * Stage 4: Domain Resolution (Domain Control Registry lookup)
 * Stage 5: Domain-Bounded Knowledge Retrieval (filter incompatible categories before ranking)
 * Stage 6: Evidence Evaluation & Answerability Check (ALL_ANSWERABLE vs UNSUPPORTED / PARTIAL)
 * Stage 7: Response Generation (Deterministic Contract vs Evidence-Grounded LLM vs Fallback)
 * Stage 8: Comprehensive Invariant & Validation Enforcement (Contract, Claim, Domain, Intent)
 * Stage 9: AI Access & Authorization Evaluation
 * Stage 10: Final Execution Decision (READY_TO_SEND vs NEEDS_APPROVAL)
 *
 * Invariant: No downstream node can mutate or overwrite an upstream resolved intent or domain.
 */

import { EmailProcessingFSM, FSMState } from './fsm';
import { BusinessDomain, DomainControlRegistry } from './domainRegistry';
import { PriorityIntentResolver, IntentResolutionResult } from './intentResolver';
import { ResponseInvariantEnforcer, InvariantEvaluationResult } from './responseInvariants';
import { AuditRecordManager, ProcessingAuditRecord } from './auditRecord';
import { understandCustomerMessage, StructuredMessageAnalysis } from '../messageUnderstanding';
import { retrieveKnowledgeForInquiry, BatchRetrievalResult, RawKnowledgeCandidate } from '../knowledgeRetrieval';
import { evaluateInquiryAnswerability, InquiryAnswerabilityReport } from '../answerabilityEngine';
import { generateUniversalResponse, ResponseSynthesisResult } from '../responseSynthesisEngine';
import { CompanyContext } from '../types';
import { evaluateDraftQuestionCompleteness } from '../supportQualification';

export interface DAGExecutionInput {
  companyId: string;
  messageId: string;
  threadId?: string;
  senderEmail: string;
  senderName?: string;
  subject?: string;
  messageText: string;
  history?: Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
  companyContext?: CompanyContext;
  aiAccessMode?: 'AUTO' | 'APPROVAL' | 'DISABLED';
  outboundPaused?: boolean;
  isSameThread?: boolean;
  previousThreadIntent?: string;
  classifiedIntent?: string;
  leaseHeld?: boolean;
  alreadyReplied?: boolean;
}

export interface DAGExecutionResult {
  fsm: EmailProcessingFSM;
  resolvedIntent: string;
  resolvedDomain: BusinessDomain;
  intentResolution: IntentResolutionResult;
  structuredAnalysis: StructuredMessageAnalysis;
  retrievalResult: BatchRetrievalResult;
  answerabilityReport: InquiryAnswerabilityReport;
  universalSynthesisResult?: ResponseSynthesisResult;
  generatedReply: string;
  usedFallback: boolean;
  fallbackReason?: string;
  invariantsResult: InvariantEvaluationResult;
  permissionDecision: 'SAFE_AUTO_REPLY' | 'NEEDS_APPROVAL' | 'BLOCKED' | 'INFORMATION_ONLY';
  requiresApproval: boolean;
  finalFSMState: FSMState;
  auditRecord: ProcessingAuditRecord;
}

export class DAGOrchestrator {
  public static async execute(input: DAGExecutionInput): Promise<DAGExecutionResult> {
    const fsm = new EmailProcessingFSM(input.messageId, input.companyId);

    // Stage 1: Input & Normalization
    const trimmedMessage = (input.messageText || '').trim();
    const subject = (input.subject || '').trim();
    const history = input.history || [];

    // Stage 2: Message Understanding (FSM: UNDERSTANDING)
    fsm.transitionTo('UNDERSTANDING', 'Starting structured message analysis');
    const structuredAnalysis = await understandCustomerMessage({
      latestMessage: trimmedMessage,
      conversationHistory: history,
      companyContext: input.companyContext
        ? {
            companyId: input.companyContext.companyId,
            name: input.companyContext.name,
            industry: input.companyContext.industry || undefined,
            servicesOffered: input.companyContext.services,
          }
        : undefined,
    });

    // Stage 3: Priority-Based Intent Resolution (FSM: INTENT_RESOLVED)
    fsm.transitionTo('INTENT_RESOLVED', 'Resolving customer intent using 5-level hierarchy');
    const intentResolution = PriorityIntentResolver.resolveIntent({
      messageText: trimmedMessage,
      subject,
      previousThreadIntent: input.previousThreadIntent,
      classifiedIntent: input.classifiedIntent,
      isSameThread: input.isSameThread,
    });
    const resolvedIntent = intentResolution.resolvedIntent;

    // Stage 4: Domain Resolution (via DomainControlRegistry)
    const resolvedDomain = DomainControlRegistry.resolveDomainForIntent(resolvedIntent);

    // Stage 5: Domain-Bounded Knowledge Retrieval (FSM: KNOWLEDGE_RETRIEVAL)
    fsm.transitionTo('KNOWLEDGE_RETRIEVAL', `Retrieving knowledge bounded by domain ${resolvedDomain}`);
    const inMemCandidates = input.companyContext?.companyKnowledge
      ? (input.companyContext.companyKnowledge as unknown as RawKnowledgeCandidate[])
      : undefined;

    const retrievalResult = await retrieveKnowledgeForInquiry(
      input.companyId,
      structuredAnalysis.extractedQuestions,
      {
        inMemoryCandidates: inMemCandidates,
        targetDomain: resolvedDomain,
      }
    );

    // Stage 6: Evidence Evaluation & Answerability Check (FSM: ANSWERABILITY_CHECK)
    fsm.transitionTo('ANSWERABILITY_CHECK', 'Evaluating question answerability against retrieved evidence');
    const answerabilityReport = evaluateInquiryAnswerability(
      input.companyId,
      structuredAnalysis,
      retrievalResult
    );

    // Stage 7: Response Generation (FSM: RESPONSE_GENERATION)
    fsm.transitionTo('RESPONSE_GENERATION', 'Synthesizing evidence-grounded response');
    let universalSynthesisResult: ResponseSynthesisResult | undefined;
    let generatedReply = '';
    let usedFallback = false;
    let fallbackReason: string | undefined;

    try {
      universalSynthesisResult = await generateUniversalResponse({
        companyId: input.companyId,
        customerMessage: trimmedMessage,
        history,
        companyContext: input.companyContext,
        channel: 'email',
        skipPersistence: false,
        customerSenderEmail: input.senderEmail,
        subject,
      });

      generatedReply = universalSynthesisResult.reply || '';
      usedFallback = Boolean(universalSynthesisResult.usedFallback);
      fallbackReason = universalSynthesisResult.fallbackReason;
    } catch (genErr) {
      usedFallback = true;
      fallbackReason = `SYNTHESIS_ERROR: ${(genErr as Error)?.message || 'Generation failed'}`;
      generatedReply = 'Thank you for reaching out. We have received your inquiry and our team will review the details to provide you with an accurate response.';
    }

    // Stage 8: Comprehensive Invariant & Validation Enforcement (FSM: RESPONSE_VALIDATION)
    fsm.transitionTo('RESPONSE_VALIDATION', 'Executing 9-invariant safety contract checks');

    const questionCompleteness = evaluateDraftQuestionCompleteness(
      answerabilityReport.evaluations.map((e) => ({ questionText: e.questionText })),
      generatedReply
    );
    const unansweredCount = questionCompleteness.unaddressedCount;

    const aiAccessMode = input.aiAccessMode || 'APPROVAL';
    const outboundPaused = input.outboundPaused ?? false;
    const leaseHeld = input.leaseHeld ?? true;
    const alreadyReplied = input.alreadyReplied ?? false;

    const permissionDecision = universalSynthesisResult?.permissionDecision || 'NEEDS_APPROVAL';

    const invariantsResult = ResponseInvariantEnforcer.verifyAllInvariants({
      customerMessage: trimmedMessage,
      resolvedIntent,
      resolvedDomain,
      draftReply: generatedReply,
      isFullyGrounded: universalSynthesisResult?.isFullyGrounded ?? false,
      hasFabricatedPrice: universalSynthesisResult?.validationResult?.hasFabricatedPrice ?? false,
      hasFabricatedTimeline: universalSynthesisResult?.validationResult?.hasFabricatedTimeline ?? false,
      answerabilityState: answerabilityReport.overallState,
      unansweredQuestionsCount: unansweredCount,
      aiAccessMode,
      permissionDecision,
      outboundPaused,
      alreadyReplied,
      leaseHeld,
      validationIssues: universalSynthesisResult?.validationResult?.issues,
    });

    // Stage 9 & 10: Final Execution Decision & FSM State Transition
    let finalFSMState: FSMState;
    let requiresApproval = true;

    if (invariantsResult.eligibleForAutonomousSend) {
      fsm.transitionTo('READY_TO_SEND', 'All 9 invariants passed. Ready for autonomous outbound send.');
      finalFSMState = 'READY_TO_SEND';
      requiresApproval = false;
    } else {
      fsm.transitionTo(
        'NEEDS_APPROVAL',
        `Routed to AI Approval Queue: ${invariantsResult.failureReasons.join('; ')}`
      );
      finalFSMState = 'NEEDS_APPROVAL';
      requiresApproval = true;
    }

    // Observability: Build & log audit record
    const retrievedEvidenceTraces = retrievalResult.allRetrievedEvidence.map((e) => ({
      knowledgeId: e.knowledgeId,
      title: e.title,
      category: e.category,
      similarityScore: e.similarityScore,
      isAuthoritative: e.similarityScore >= 0.70 && (e.verified || e.status === 'VERIFIED'),
    }));

    const auditRecord: ProcessingAuditRecord = {
      timestamp: new Date().toISOString(),
      messageId: input.messageId,
      threadId: input.threadId,
      companyId: input.companyId,
      senderDomain: input.senderEmail.includes('@') ? input.senderEmail.split('@')[1] : 'unknown',
      originalDetectedIntent: input.classifiedIntent,
      finalResolvedIntent: resolvedIntent,
      priorityLevel: intentResolution.priorityLevel,
      conflictDetected: intentResolution.conflictDetected,
      conflictResolutionRationale: intentResolution.conflictResolutionRationale,
      selectedDomain: resolvedDomain,
      retrievedEvidence: retrievedEvidenceTraces,
      answerabilityDecision: answerabilityReport.overallState,
      generatedResponseSnippet: generatedReply.slice(0, 150),
      usedFallback,
      fallbackReason,
      validationPassed: invariantsResult.allInvariantsPassed,
      invariantsPassed: invariantsResult.passedInvariants,
      invariantsFailed: invariantsResult.failedInvariants,
      aiAccessMode,
      aiAccessDecision: permissionDecision,
      finalFSMState,
      finalStatus: requiresApproval ? 'needs_review' : 'processed',
      finalReason: requiresApproval
        ? invariantsResult.failureReasons.join('; ')
        : 'Autonomous outbound response sent',
      fsmTransitions: [...fsm.history],
    };

    AuditRecordManager.createAndLogRecord(auditRecord);

    return {
      fsm,
      resolvedIntent,
      resolvedDomain,
      intentResolution,
      structuredAnalysis,
      retrievalResult,
      answerabilityReport,
      universalSynthesisResult,
      generatedReply,
      usedFallback,
      fallbackReason,
      invariantsResult,
      permissionDecision,
      requiresApproval,
      finalFSMState,
      auditRecord,
    };
  }
}
