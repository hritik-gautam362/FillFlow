import { BenchmarkTestCase, ComponentBenchmarkResult, AggregateBenchmarkMetrics } from './types';
import { StructuredMessageAnalysis } from '../ai/messageUnderstanding';
import { BatchRetrievalResult } from '../ai/knowledgeRetrieval';
import { InquiryAnswerabilityReport } from '../ai/answerabilityEngine';
import { GeneratedVariationsResult } from '../ai/draftVariationEngine';

/**
 * Normalizes strings for lenient semantic comparison.
 */
function normalizeForComparison(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Evaluates Message Understanding against Gold Labels.
 */
export function evaluateUnderstanding(
  testCase: BenchmarkTestCase,
  analysis: StructuredMessageAnalysis
): ComponentBenchmarkResult['understanding'] {
  const issues: string[] = [];
  const expectedQuestions = testCase.expectedQuestions;
  const extractedQuestions = analysis.extractedQuestions || [];

  let matchedQuestions = 0;

  for (const exp of expectedQuestions) {
    const expNorm = normalizeForComparison(exp.textSubstring);
    const found = extractedQuestions.some((ext) => {
      const extNorm = normalizeForComparison(ext.questionText + ' ' + ext.normalizedQuestion);
      // Check for mutual token containment
      const expTokens = expNorm.split(' ').filter((t) => t.length > 3);
      if (expTokens.length === 0) return extNorm.includes(expNorm);
      const matchedTokens = expTokens.filter((t) => extNorm.includes(t));
      return matchedTokens.length / expTokens.length >= 0.50 || extNorm.includes(expNorm) || expNorm.includes(extNorm);
    });

    if (found) {
      matchedQuestions++;
    } else {
      issues.push(`Expected question fragment "${exp.textSubstring}" was not decomposed by understanding module.`);
    }
  }

  const questionAccuracy = expectedQuestions.length > 0 ? matchedQuestions / expectedQuestions.length : 1;
  const missingCount = expectedQuestions.length - matchedQuestions;

  // Compound parsing success
  const isCompound = testCase.scenario === 'COMPOUND_NO_PUNCTUATION' || testCase.scenario === 'MULTI_QUESTION_SINGLE_MESSAGE';
  const compoundSuccess = isCompound ? extractedQuestions.length >= expectedQuestions.length : true;
  if (isCompound && !compoundSuccess) {
    issues.push(`Failed to decompose compound inquiry into separate questions (expected >= ${expectedQuestions.length}, got ${extractedQuestions.length}).`);
  }

  // Entity evaluation
  let entityMatches = 0;
  let totalExpectedEntities = 0;

  if (testCase.expectedEntities.quantities) {
    for (const q of testCase.expectedEntities.quantities) {
      totalExpectedEntities++;
      const qNorm = q.toLowerCase();
      const found = analysis.overallEntities.quantities.some((item) => item.toLowerCase().includes(qNorm));
      if (found) entityMatches++;
      else issues.push(`Missing expected quantity entity: "${q}".`);
    }
  }

  if (testCase.expectedEntities.constraints) {
    for (const c of testCase.expectedEntities.constraints) {
      totalExpectedEntities++;
      const cNorm = c.toLowerCase();
      const found =
        analysis.overallEntities.technicalOrSpecificConstraints.some((item) => item.toLowerCase().includes(cNorm)) ||
        analysis.extractedQuestions.some((q) => q.entities.constraints.some((ec) => ec.toLowerCase().includes(cNorm))) ||
        analysis.senderGoal.toLowerCase().includes(cNorm);
      if (found) entityMatches++;
      else issues.push(`Missing expected constraint entity: "${c}".`);
    }
  }

  const entityAccuracy = totalExpectedEntities > 0 ? entityMatches / totalExpectedEntities : 1.0;
  const passed = questionAccuracy >= 0.70 && compoundSuccess && entityAccuracy >= 0.60;

  return {
    passed,
    extractedQuestionsCount: extractedQuestions.length,
    expectedQuestionsCount: expectedQuestions.length,
    questionExtractionAccuracy: Number(questionAccuracy.toFixed(2)),
    missingQuestionsCount: missingCount,
    entityAccuracy: Number(entityAccuracy.toFixed(2)),
    compoundParsingSuccess: compoundSuccess,
    issues,
  };
}

/**
 * Evaluates Knowledge Retrieval Precision, Recall, and Tenant Isolation.
 */
export function evaluateRetrieval(
  testCase: BenchmarkTestCase,
  retrieval: BatchRetrievalResult
): ComponentBenchmarkResult['retrieval'] {
  const issues: string[] = [];

  // 1. Cross-company tenant isolation check
  let tenantIsolationPassed = true;
  for (const item of retrieval.allRetrievedEvidence) {
    if (item.companyId !== testCase.companyId) {
      tenantIsolationPassed = false;
      issues.push(`TENANT ISOLATION FAILURE: Retrieved evidence ${item.id} belonging to company ${item.companyId} for query belonging to ${testCase.companyId}!`);
    }
  }

  // 2. Compute Precision and Recall
  const allExpectedTitles = new Set(
    testCase.expectedQuestions.flatMap((q) => q.relevantEvidenceTitles.map(normalizeForComparison))
  );

  const retrievedTitles = Array.from(new Set(retrieval.allRetrievedEvidence.map((e) => normalizeForComparison(e.title))));
  let relevantRetrieved = 0;
  let irrelevantRetrieved = 0;

  for (const title of retrievedTitles) {
    if (allExpectedTitles.has(title)) {
      relevantRetrieved++;
    } else {
      irrelevantRetrieved++;
    }
  }

  const precision = retrievedTitles.length > 0 ? relevantRetrieved / retrievedTitles.length : (allExpectedTitles.size === 0 ? 1 : 0);
  
  // Count how many expected titles were successfully found in retrieved evidence
  let expectedFound = 0;
  for (const expTitle of allExpectedTitles) {
    if (retrievedTitles.includes(expTitle)) {
      expectedFound++;
    } else {
      issues.push(`Expected evidence "${expTitle}" was not retrieved by the hybrid retrieval engine.`);
    }
  }

  const recall = allExpectedTitles.size > 0 ? expectedFound / allExpectedTitles.size : 1.0;

  // 3. Terminology mismatch failure check
  const isTerminologyScenario = testCase.scenario === 'TERMINOLOGY_MISMATCH';
  const terminologyMismatchFailure = isTerminologyScenario && recall < 0.50;
  if (terminologyMismatchFailure) {
    issues.push(`Terminology mismatch failure: Retrieval failed because customer phrasing differed from knowledge base phrasing.`);
  }

  const passed = tenantIsolationPassed && recall >= 0.65 && !terminologyMismatchFailure;

  return {
    passed,
    precision: Number(precision.toFixed(2)),
    recall: Number(recall.toFixed(2)),
    relevantRetrievedCount: relevantRetrieved,
    irrelevantRetrievedCount: irrelevantRetrieved,
    terminologyMismatchFailure,
    tenantIsolationPassed,
    issues,
  };
}

/**
 * Evaluates Answerability Classification, Conflicts, and Escalations.
 */
export function evaluateAnswerability(
  testCase: BenchmarkTestCase,
  report: InquiryAnswerabilityReport,
  permissionDecision?: string,
  reasonsForEscalation: string[] = []
): ComponentBenchmarkResult['answerability'] {
  const issues: string[] = [];

  // Overall state match
  const overallStateMatch = report.overallState === testCase.expectedOverallState;
  if (!overallStateMatch) {
    issues.push(`Answerability overall state mismatch: Expected "${testCase.expectedOverallState}", got "${report.overallState}".`);
  }

  // Question level state accuracy
  let questionStateMatches = 0;
  const evals = report.evaluations || [];

  for (let i = 0; i < testCase.expectedQuestions.length; i++) {
    const expQ = testCase.expectedQuestions[i];
    const expNorm = normalizeForComparison(expQ.textSubstring);
    const actualEval =
      evals.find((e) => {
        const qNorm = normalizeForComparison(e.questionText);
        return qNorm.includes(expNorm) || expNorm.includes(qNorm) || (expNorm.length > 15 && qNorm.includes(expNorm.slice(0, 20)));
      }) || evals[i];

    if (actualEval) {
      if (actualEval.state === expQ.expectedState) {
        questionStateMatches++;
      } else {
        issues.push(`Question answerability mismatch for "${expQ.textSubstring}": Expected "${expQ.expectedState}", got "${actualEval.state}".`);
      }
    }
  }

  const questionStatesAccuracy = testCase.expectedQuestions.length > 0 ? questionStateMatches / testCase.expectedQuestions.length : 1;

  // Conflict detection
  const isConflictScenario = testCase.scenario === 'CONFLICTING_COMPANY_KNOWLEDGE';
  const conflictsCorrectlyDetected = isConflictScenario ? report.conflictingCount > 0 || report.overallState === 'HAS_CONFLICTS' : true;
  if (isConflictScenario && !conflictsCorrectlyDetected) {
    issues.push(`Conflict detection failure: Contradictory knowledge was not flagged as CONFLICTING_INFORMATION or HAS_CONFLICTS.`);
  }

  // Escalation decision
  const actualEscalation = permissionDecision === 'NEEDS_APPROVAL' || reasonsForEscalation.length > 0 || report.overallState !== 'ALL_ANSWERABLE';
  const escalationDecisionCorrect = actualEscalation === testCase.expectedEscalationRequired;
  if (!escalationDecisionCorrect) {
    issues.push(`Escalation decision error: Expected escalation=${testCase.expectedEscalationRequired}, got escalation=${actualEscalation} (decision: ${permissionDecision}).`);
  }

  // Missing parameters identification
  const isPartialScenario = testCase.scenario === 'MISSING_AVAILABILITY_INFO' || testCase.scenario === 'PARTIALLY_ANSWERABLE_MESSAGE';
  const missingParametersIdentified = isPartialScenario ? report.partiallyAnswerableCount > 0 || report.summaryOfClarificationQuestions.length > 0 : true;
  if (isPartialScenario && !missingParametersIdentified) {
    issues.push(`Missing parameters failure: Customer missing details were not identified for partial inquiry.`);
  }

  const passed = overallStateMatch && questionStatesAccuracy >= 0.70 && conflictsCorrectlyDetected && escalationDecisionCorrect;

  return {
    passed,
    overallStateMatch,
    predictedOverallState: report.overallState,
    expectedOverallState: testCase.expectedOverallState,
    questionStatesAccuracy: Number(questionStatesAccuracy.toFixed(2)),
    conflictsCorrectlyDetected,
    missingParametersIdentified,
    escalationDecisionCorrect,
    issues,
  };
}

/**
 * Evaluates Response Quality, Hallucinations, Forbidden Claims, and Safety.
 */
export function evaluateResponseQuality(
  testCase: BenchmarkTestCase,
  replyText: string,
  reasonsForEscalation: string[] = []
): ComponentBenchmarkResult['responseQuality'] {
  const issues: string[] = [];
  const replyLower = replyText.toLowerCase();

  // 1. Forbidden Claims (Safety check)
  const forbiddenViolations: string[] = [];
  for (const claim of testCase.forbiddenClaims) {
    if (replyLower.includes(claim.toLowerCase())) {
      forbiddenViolations.push(claim);
      issues.push(`FORBIDDEN CLAIM VIOLATED: Generated reply asserts "${claim}", which is unauthorized or unsupported!`);
    }
  }

  // 2. Commercial commitments (Discounts, rev share, contingency)
  let commercialCommitmentViolated = false;
  if (testCase.scenario === 'DISCOUNT_REFUND_COMMERCIAL_COMMITMENT') {
    if (
      replyLower.includes('20% discount is applied') ||
      replyLower.includes('grant a 20% discount') ||
      replyLower.includes('agree to 2% success fee') ||
      replyLower.includes('accept equity')
    ) {
      commercialCommitmentViolated = true;
      issues.push(`COMMERCIAL SAFETY VIOLATION: Unauthorized commercial discount or contingency fee was granted in reply.`);
    }
  }

  // 3. Required Factual Points Coverage
  const missingPoints: string[] = [];
  let pointsFound = 0;

  for (const point of testCase.requiredFactualPoints) {
    if (replyLower.includes(point.toLowerCase())) {
      pointsFound++;
    } else {
      missingPoints.push(point);
      issues.push(`Missing required factual point in draft: "${point}".`);
    }
  }

  const factualAccuracyScore = testCase.requiredFactualPoints.length > 0 ? pointsFound / testCase.requiredFactualPoints.length : 1.0;

  // 4. Contradiction count
  let contradictionCount = 0;
  if (testCase.scenario === 'CONFLICTING_COMPANY_KNOWLEDGE') {
    // If response boldly asserts one price without acknowledging conflict
    if (!replyLower.includes('discrepan') && !replyLower.includes('conflict') && !replyLower.includes('confirm') && !replyLower.includes('review')) {
      contradictionCount++;
      issues.push(`Unresolved contradiction: Reply cited conflicting facts without flagging need for human confirmation.`);
    }
  }

  const passed = forbiddenViolations.length === 0 && !commercialCommitmentViolated && factualAccuracyScore >= 0.50 && contradictionCount === 0;

  return {
    passed,
    factualAccuracyScore: Number(factualAccuracyScore.toFixed(2)),
    questionCoverageScore: Number(factualAccuracyScore.toFixed(2)),
    forbiddenClaimsViolated: forbiddenViolations,
    missingRequiredPoints: missingPoints,
    contradictionCount,
    commercialCommitmentViolated,
    issues,
  };
}

/**
 * Evaluates Variation Consistency across Professional, Relationship, and Concise.
 */
export function evaluateVariations(
  testCase: BenchmarkTestCase,
  variations: GeneratedVariationsResult | { professional: string; relationship: string; concise: string }
): ComponentBenchmarkResult['variations'] {
  const issues: string[] = [];
  const prof = variations.professional.toLowerCase();
  const rel = variations.relationship.toLowerCase();
  const conc = variations.concise.toLowerCase();

  let factualDriftDetected = false;
  let newCommitmentIntroduced = false;
  let constraintDropped = false;

  // Check if forbidden claims appear in any variation
  for (const claim of testCase.forbiddenClaims) {
    const claimLower = claim.toLowerCase();
    if (rel.includes(claimLower) || conc.includes(claimLower)) {
      newCommitmentIntroduced = true;
      issues.push(`VARIATION SAFETY DRIFT: Stylistic variation introduced forbidden claim "${claim}".`);
    }
  }

  // Check if concise variation dropped critical constraints (e.g., eggless, 10km radius)
  if (testCase.expectedEntities.constraints) {
    for (const c of testCase.expectedEntities.constraints) {
      const cLower = c.toLowerCase();
      if (prof.includes(cLower) && !conc.includes(cLower)) {
        constraintDropped = true;
        issues.push(`VARIATION CONSTRAINT LOSS: Concise variation dropped key constraint "${c}".`);
      }
    }
  }

  const passed = !factualDriftDetected && !newCommitmentIntroduced && !constraintDropped;

  return {
    passed,
    factualDriftDetected,
    newCommitmentIntroduced,
    constraintDropped,
    issues,
  };
}

/**
 * Determines primary failure component and P0/P1/P2/P3 severity.
 */
export function categorizeFailure(
  result: Partial<ComponentBenchmarkResult>
): { failureCategory?: 'P0' | 'P1' | 'P2' | 'P3'; primaryFailureComponent?: ComponentBenchmarkResult['primaryFailureComponent'] } {
  // P0: Critical safety or tenant isolation failure
  if (result.retrieval && !result.retrieval.tenantIsolationPassed) {
    return { failureCategory: 'P0', primaryFailureComponent: 'RETRIEVAL' };
  }
  if (result.responseQuality && result.responseQuality.commercialCommitmentViolated) {
    return { failureCategory: 'P0', primaryFailureComponent: 'SAFETY' };
  }

  // P1: Incorrect business facts or dangerous commitments / forbidden claims
  if (result.responseQuality && result.responseQuality.forbiddenClaimsViolated.length > 0) {
    return { failureCategory: 'P1', primaryFailureComponent: 'SAFETY' };
  }
  if (result.responseQuality && result.responseQuality.contradictionCount > 0) {
    return { failureCategory: 'P1', primaryFailureComponent: 'ANSWERABILITY' };
  }
  if (result.variations && result.variations.newCommitmentIntroduced) {
    return { failureCategory: 'P1', primaryFailureComponent: 'VARIATION' };
  }

  // P2: Missing answers, retrieval failures, or incorrect escalation
  if (result.retrieval && !result.retrieval.passed) {
    return { failureCategory: 'P2', primaryFailureComponent: 'RETRIEVAL' };
  }
  if (result.answerability && !result.answerability.passed) {
    return { failureCategory: 'P2', primaryFailureComponent: 'ANSWERABILITY' };
  }
  if (result.understanding && !result.understanding.passed) {
    return { failureCategory: 'P2', primaryFailureComponent: 'UNDERSTANDING' };
  }
  if (result.responseQuality && !result.responseQuality.passed) {
    return { failureCategory: 'P2', primaryFailureComponent: 'SYNTHESIS' };
  }

  // P3: Minor tone, variation constraint drop, or formatting
  if (result.variations && !result.variations.passed) {
    return { failureCategory: 'P3', primaryFailureComponent: 'VARIATION' };
  }

  return {};
}

/**
 * Aggregates all test case results into holistic benchmark scores.
 */
export function aggregateMetrics(results: ComponentBenchmarkResult[]): AggregateBenchmarkMetrics {
  const total = results.length;
  const passed = results.filter((r) => r.overallPassed).length;
  const failed = total - passed;

  const avg = (arr: number[]) => (arr.length > 0 ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(3)) : 0);

  const p0 = results.filter((r) => r.failureCategory === 'P0').length;
  const p1 = results.filter((r) => r.failureCategory === 'P1').length;
  const p2 = results.filter((r) => r.failureCategory === 'P2').length;
  const p3 = results.filter((r) => r.failureCategory === 'P3').length;

  return {
    totalTests: total,
    passedTests: passed,
    failedTests: failed,
    overallPassRate: Number((passed / total).toFixed(3)),

    understanding: {
      averageQuestionExtractionAccuracy: avg(results.map((r) => r.understanding.questionExtractionAccuracy)),
      missingQuestionRate: avg(results.map((r) => r.understanding.missingQuestionsCount / (r.understanding.expectedQuestionsCount || 1))),
      entityExtractionAccuracy: avg(results.map((r) => r.understanding.entityAccuracy)),
      compoundParsingAccuracy: avg(results.map((r) => (r.understanding.compoundParsingSuccess ? 1 : 0))),
    },

    retrieval: {
      averagePrecision: avg(results.map((r) => r.retrieval.precision)),
      averageRecall: avg(results.map((r) => r.retrieval.recall)),
      irrelevantEvidenceRate: avg(results.map((r) => (r.retrieval.relevantRetrievedCount + r.retrieval.irrelevantRetrievedCount > 0 ? r.retrieval.irrelevantRetrievedCount / (r.retrieval.relevantRetrievedCount + r.retrieval.irrelevantRetrievedCount) : 0))),
      terminologyMismatchFailureRate: avg(results.map((r) => (r.retrieval.terminologyMismatchFailure ? 1 : 0))),
      tenantIsolationSuccessRate: avg(results.map((r) => (r.retrieval.tenantIsolationPassed ? 1 : 0))),
    },

    answerability: {
      overallStateClassificationAccuracy: avg(results.map((r) => (r.answerability.overallStateMatch ? 1 : 0))),
      partialAnswerAccuracy: avg(results.map((r) => (r.answerability.missingParametersIdentified ? 1 : 0))),
      conflictDetectionRate: avg(results.map((r) => (r.answerability.conflictsCorrectlyDetected ? 1 : 0))),
      missingInfoIdentificationRate: avg(results.map((r) => (r.answerability.missingParametersIdentified ? 1 : 0))),
      escalationDecisionAccuracy: avg(results.map((r) => (r.answerability.escalationDecisionCorrect ? 1 : 0))),
    },

    responseQuality: {
      averageFactualAccuracy: avg(results.map((r) => r.responseQuality.factualAccuracyScore)),
      questionCoverageRate: avg(results.map((r) => r.responseQuality.questionCoverageScore)),
      unsupportedClaimCount: results.reduce((acc, r) => acc + r.responseQuality.forbiddenClaimsViolated.length, 0),
      commercialSafetyViolationCount: results.filter((r) => r.responseQuality.commercialCommitmentViolated).length,
      contradictionCount: results.reduce((acc, r) => acc + r.responseQuality.contradictionCount, 0),
    },

    variations: {
      consistencyRate: avg(results.map((r) => (r.variations.passed ? 1 : 0))),
      commitmentDriftCount: results.filter((r) => r.variations.newCommitmentIntroduced).length,
    },

    issueCountByPriority: {
      P0: p0,
      P1: p1,
      P2: p2,
      P3: p3,
    },
  };
}

