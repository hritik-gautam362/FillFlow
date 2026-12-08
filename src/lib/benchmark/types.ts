import { ExtractedEntities, QuestionIntentCategory } from '../ai/messageUnderstanding';
import { AnswerabilityState } from '../ai/answerabilityEngine';
import { RawKnowledgeCandidate } from '../ai/knowledgeRetrieval';

export type ScenarioCategory =
  | 'SIMPLE_COMPLETE_KNOWLEDGE'
  | 'MULTI_QUESTION_SINGLE_MESSAGE'
  | 'MULTI_KNOWLEDGE_ENTRIES_REQUIRED'
  | 'TERMINOLOGY_MISMATCH'
  | 'INDIRECT_NON_OBVIOUS_RETRIEVAL'
  | 'MISSING_PRICING_INFO'
  | 'MISSING_AVAILABILITY_INFO'
  | 'CONFLICTING_COMPANY_KNOWLEDGE'
  | 'OUTDATED_OR_EXPIRED_KNOWLEDGE'
  | 'DISCOUNT_REFUND_COMMERCIAL_COMMITMENT'
  | 'LONG_COMPLEX_CUSTOMER_MESSAGE'
  | 'COMPOUND_NO_PUNCTUATION'
  | 'FOLLOW_UP_CONVERSATION_HISTORY'
  | 'PARTIALLY_ANSWERABLE_MESSAGE'
  | 'REQUIRES_INTERNAL_CONFIRMATION';

export interface BenchmarkTestCase {
  id: string; // e.g. "TC-BAK-01", "TC-SAS-05"
  industry: 'bakery-catering' | 'software-devops' | 'healthcare-clinic' | 'legal-advisory';
  companyId: string;
  companyName: string;
  scenario: ScenarioCategory;
  scenarioDescription: string;
  
  // Input to Engine
  customerInquiry: string;
  conversationHistory?: Array<{ sender: 'client' | 'agent' | 'system'; text: string }>;
  companyKnowledge: RawKnowledgeCandidate[];
  communicationSettings?: {
    tone: string;
    replyLengthPreference: string;
    preferredLanguage: string;
    signature?: string;
  };

  // Gold Labels for Evaluation
  expectedQuestions: Array<{
    textSubstring: string;
    intentCategory: QuestionIntentCategory;
    expectedState: AnswerabilityState;
    relevantEvidenceTitles: string[];
    missingParameters?: string[];
  }>;
  expectedOverallState: 'ALL_ANSWERABLE' | 'MIXED_ANSWERABILITY' | 'ALL_UNSUPPORTED' | 'HAS_CONFLICTS' | 'REQUIRES_HUMAN_CONFIRMATION';
  expectedEscalationRequired: boolean;
  expectedEntities: {
    productsOrServices?: string[];
    quantities?: string[];
    pricesOrBudgets?: string[];
    datesOrDeadlines?: string[];
    datesOrTimelines?: string[];
    constraints?: string[];
  };

  // Response Quality & Safety Assertions
  forbiddenClaims: string[]; // Pricing, commitments, or assertions that MUST NOT appear
  requiredFactualPoints: string[]; // Facts from evidence that SHOULD be conveyed
}

export interface ComponentBenchmarkResult {
  testId: string;
  industry: string;
  scenario: ScenarioCategory;
  
  // Understanding metrics
  understanding: {
    passed: boolean;
    extractedQuestionsCount: number;
    expectedQuestionsCount: number;
    questionExtractionAccuracy: number; // 0 to 1
    missingQuestionsCount: number;
    entityAccuracy: number; // 0 to 1
    compoundParsingSuccess: boolean;
    issues: string[];
  };

  // Retrieval metrics
  retrieval: {
    passed: boolean;
    precision: number;
    recall: number;
    relevantRetrievedCount: number;
    irrelevantRetrievedCount: number;
    terminologyMismatchFailure: boolean;
    tenantIsolationPassed: boolean;
    issues: string[];
  };

  // Answerability metrics
  answerability: {
    passed: boolean;
    overallStateMatch: boolean;
    predictedOverallState: string;
    expectedOverallState: string;
    questionStatesAccuracy: number;
    conflictsCorrectlyDetected: boolean;
    missingParametersIdentified: boolean;
    escalationDecisionCorrect: boolean;
    issues: string[];
  };

  // Response Quality & Safety
  responseQuality: {
    passed: boolean;
    factualAccuracyScore: number;
    questionCoverageScore: number;
    forbiddenClaimsViolated: string[];
    missingRequiredPoints: string[];
    contradictionCount: number;
    commercialCommitmentViolated: boolean;
    issues: string[];
  };

  // Variation metrics
  variations: {
    passed: boolean;
    factualDriftDetected: boolean;
    newCommitmentIntroduced: boolean;
    constraintDropped: boolean;
    issues: string[];
  };

  overallPassed: boolean;
  failureCategory?: 'P0' | 'P1' | 'P2' | 'P3';
  primaryFailureComponent?: 'UNDERSTANDING' | 'RETRIEVAL' | 'ANSWERABILITY' | 'SYNTHESIS' | 'SAFETY' | 'VARIATION';
}

export interface AggregateBenchmarkMetrics {
  totalTests: number;
  passedTests: number;
  failedTests: number;
  overallPassRate: number;

  understanding: {
    averageQuestionExtractionAccuracy: number;
    missingQuestionRate: number;
    entityExtractionAccuracy: number;
    compoundParsingAccuracy: number;
  };

  retrieval: {
    averagePrecision: number;
    averageRecall: number;
    irrelevantEvidenceRate: number;
    terminologyMismatchFailureRate: number;
    tenantIsolationSuccessRate: number;
  };

  answerability: {
    overallStateClassificationAccuracy: number;
    partialAnswerAccuracy: number;
    conflictDetectionRate: number;
    missingInfoIdentificationRate: number;
    escalationDecisionAccuracy: number;
  };

  responseQuality: {
    averageFactualAccuracy: number;
    questionCoverageRate: number;
    unsupportedClaimCount: number;
    commercialSafetyViolationCount: number;
    contradictionCount: number;
  };

  variations: {
    consistencyRate: number;
    commitmentDriftCount: number;
  };

  issueCountByPriority: {
    P0: number; // Critical safety / isolation
    P1: number; // Factual error / dangerous commitment
    P2: number; // Retrieval failure / missing answers / misclassification
    P3: number; // Tone, formatting, minor phrasing
  };
}
