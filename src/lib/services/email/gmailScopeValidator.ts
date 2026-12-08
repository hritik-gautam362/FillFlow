export interface GmailScopeCheckResult {
  hasRead: boolean;
  hasSend: boolean;
  isFullyAuthorized: boolean;
  missingScope: 'gmail.readonly' | 'gmail.send' | null;
}

/**
 * Authoritatively validates Google OAuth granted scopes according to strict capability requirements:
 * - gmail.readonly satisfies read requirement.
 * - gmail.modify satisfies read requirement, but NOT send requirement.
 * - gmail.send satisfies send requirement.
 * - mail.google.com satisfies both read and send requirements.
 * - Only fully authorized if both read and send capabilities are satisfied.
 */
export function validateGmailScopes(grantedScope: string): GmailScopeCheckResult {
  const scopes = (grantedScope || '').split(/\s+/).filter(Boolean);

  // mail.google.com satisfies both read and send requirements
  const hasFullMail = scopes.some(
    (s) => s === 'https://mail.google.com/' || s === 'https://mail.google.com' || s.includes('mail.google.com')
  );

  // Read requirement: satisfied by gmail.readonly, gmail.modify, or mail.google.com
  const hasReadonly = scopes.some((s) => s.includes('gmail.readonly'));
  const hasModify = scopes.some((s) => s.includes('gmail.modify'));
  const hasRead = hasFullMail || hasModify || hasReadonly;

  // Send requirement: satisfied ONLY by gmail.send or mail.google.com (gmail.modify does NOT satisfy send)
  const hasSendScope = scopes.some((s) => s.includes('gmail.send'));
  const hasSend = hasFullMail || hasSendScope;

  const isFullyAuthorized = hasRead && hasSend;
  const missingScope = !hasRead ? 'gmail.readonly' : !hasSend ? 'gmail.send' : null;

  return {
    hasRead,
    hasSend,
    isFullyAuthorized,
    missingScope,
  };
}

