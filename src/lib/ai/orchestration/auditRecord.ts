/**
 * Concept 9: Observability and Auditability
 *
 * Traceable decision record for every incoming customer email.
 * Captures message ID, original & resolved intent, selected domain, evidence citations,
 * answerability decisions, validation results, AI access checks, and final FSM transitions.
 */

import { FSMTransitionRecord } from './fsm';
import { BusinessDomain } from './domainRegistry';

export interface RetrievedEvidenceTrace {
  knowledgeId: string;
  title: string;
  category: string;
  similarityScore: number;
  isAuthoritative: boolean;
}

export interface ProcessingAuditRecord {
  timestamp: string;
  messageId: string;
  threadId?: string;
  companyId: string;
  senderDomain: string; // Sanitized sender domain (no PII)
  originalDetectedIntent?: string;
  finalResolvedIntent: string;
  priorityLevel: number;
  conflictDetected: boolean;
  conflictResolutionRationale?: string;
  selectedDomain: BusinessDomain;
  retrievedEvidence: RetrievedEvidenceTrace[];
  answerabilityDecision: string;
  generatedResponseSnippet: string;
  usedFallback: boolean;
  fallbackReason?: string;
  validationPassed: boolean;
  invariantsPassed: string[];
  invariantsFailed: string[];
  aiAccessMode: string;
  aiAccessDecision: string;
  finalFSMState: string;
  finalStatus: string;
  finalReason: string;
  fsmTransitions: FSMTransitionRecord[];
}

export class AuditRecordManager {
  public static createAndLogRecord(record: ProcessingAuditRecord): void {
    // Structured JSON logging
    console.log('[PROCESSING_AUDIT_RECORD]', JSON.stringify({
      timestamp: record.timestamp,
      messageId: record.messageId,
      threadId: record.threadId || 'none',
      companyId: record.companyId,
      originalIntent: record.originalDetectedIntent || 'none',
      resolvedIntent: record.finalResolvedIntent,
      selectedDomain: record.selectedDomain,
      retrievedEvidenceCount: record.retrievedEvidence.length,
      retrievedEvidenceIds: record.retrievedEvidence.map((e) => e.knowledgeId),
      answerability: record.answerabilityDecision,
      validationPassed: record.validationPassed,
      invariantsFailed: record.invariantsFailed,
      aiAccessDecision: record.aiAccessDecision,
      finalFSMState: record.finalFSMState,
      finalStatus: record.finalStatus,
      finalReason: record.finalReason,
    }));
  }
}
