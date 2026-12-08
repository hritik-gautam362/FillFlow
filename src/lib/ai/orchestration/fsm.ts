/**
 * Concept 1: Finite State Machine (FSM)
 *
 * Implements a controlled processing lifecycle for inbound email & message automation.
 *
 * States:
 *   RECEIVED -> UNDERSTANDING -> INTENT_RESOLVED -> KNOWLEDGE_RETRIEVAL ->
 *   ANSWERABILITY_CHECK -> RESPONSE_GENERATION -> RESPONSE_VALIDATION ->
 *   (READY_TO_SEND | NEEDS_APPROVAL | SKIPPED | FAILED) -> (SENT | terminal)
 */

export type FSMState =
  | 'RECEIVED'
  | 'UNDERSTANDING'
  | 'INTENT_RESOLVED'
  | 'KNOWLEDGE_RETRIEVAL'
  | 'ANSWERABILITY_CHECK'
  | 'RESPONSE_GENERATION'
  | 'RESPONSE_VALIDATION'
  | 'READY_TO_SEND'
  | 'NEEDS_APPROVAL'
  | 'SENT'
  | 'SKIPPED'
  | 'FAILED';

export interface FSMTransitionRecord {
  from: FSMState;
  to: FSMState;
  timestamp: string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export class InvalidStateTransitionError extends Error {
  public from: FSMState;
  public to: FSMState;

  constructor(from: FSMState, to: FSMState, reason?: string) {
    super(`Invalid FSM transition: cannot transition from ${from} to ${to}.${reason ? ` Reason: ${reason}` : ''}`);
    this.name = 'InvalidStateTransitionError';
    this.from = from;
    this.to = to;
  }
}

/**
 * Valid FSM transition graph.
 * Downstream components cannot skip mandatory intermediate states.
 * Terminal states (SENT, SKIPPED) cannot transition further.
 */
const VALID_TRANSITIONS: Record<FSMState, FSMState[]> = {
  RECEIVED: ['UNDERSTANDING', 'SKIPPED', 'FAILED'],
  UNDERSTANDING: ['INTENT_RESOLVED', 'FAILED'],
  INTENT_RESOLVED: ['KNOWLEDGE_RETRIEVAL', 'NEEDS_APPROVAL', 'FAILED'],
  KNOWLEDGE_RETRIEVAL: ['ANSWERABILITY_CHECK', 'FAILED'],
  ANSWERABILITY_CHECK: ['RESPONSE_GENERATION', 'NEEDS_APPROVAL', 'FAILED'],
  RESPONSE_GENERATION: ['RESPONSE_VALIDATION', 'FAILED'],
  RESPONSE_VALIDATION: ['READY_TO_SEND', 'NEEDS_APPROVAL', 'FAILED'],
  READY_TO_SEND: ['SENT', 'NEEDS_APPROVAL', 'FAILED'],
  NEEDS_APPROVAL: [], // Terminal for automated flow (hands off to human staff queue)
  SENT: [], // Terminal
  SKIPPED: [], // Terminal
  FAILED: ['RECEIVED'], // Safe retry allows resetting back to RECEIVED for subsequent attempts
};

export class EmailProcessingFSM {
  private _state: FSMState = 'RECEIVED';
  private _history: FSMTransitionRecord[] = [];
  public readonly messageId: string;
  public readonly companyId: string;

  constructor(messageId: string, companyId: string) {
    this.messageId = messageId;
    this.companyId = companyId;
    this._history.push({
      from: 'RECEIVED',
      to: 'RECEIVED',
      timestamp: new Date().toISOString(),
      reason: 'FSM initialized for inbound message',
    });
  }

  public get currentState(): FSMState {
    return this._state;
  }

  public get history(): ReadonlyArray<FSMTransitionRecord> {
    return this._history;
  }

  public isTerminal(): boolean {
    return this._state === 'SENT' || this._state === 'SKIPPED' || this._state === 'NEEDS_APPROVAL';
  }

  public transitionTo(nextState: FSMState, reason?: string, metadata?: Record<string, unknown>): void {
    const allowed = VALID_TRANSITIONS[this._state];
    if (!allowed || !allowed.includes(nextState)) {
      const err = new InvalidStateTransitionError(this._state, nextState, reason);
      // Record failure transition
      this._history.push({
        from: this._state,
        to: 'FAILED',
        timestamp: new Date().toISOString(),
        reason: `Illegal transition attempted: ${this._state} -> ${nextState}. ${reason || ''}`,
        metadata,
      });
      this._state = 'FAILED';
      throw err;
    }

    const record: FSMTransitionRecord = {
      from: this._state,
      to: nextState,
      timestamp: new Date().toISOString(),
      reason,
      metadata,
    };

    this._state = nextState;
    this._history.push(record);
  }

  /**
   * Safe fail helper that transitions to FSM state FAILED without throwing,
   * recording the error details for auditability.
   */
  public fail(errorMessage: string, metadata?: Record<string, unknown>): void {
    if (this._state === 'FAILED') return;
    this._history.push({
      from: this._state,
      to: 'FAILED',
      timestamp: new Date().toISOString(),
      reason: errorMessage,
      metadata,
    });
    this._state = 'FAILED';
  }
}
