import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { updateAutomationConnection, ConnectionStatus } from '@/lib/services/automationConnectionService';
import { requireAutomationAccess } from '@/lib/services/automationAccessService';
import { AutomationType, Prisma } from '@prisma/client';
import { encryptToken } from '@/lib/security/encryption';
import { setupGmailWatch, getGmailPubSubTopic } from '@/lib/services/email/gmailWatchService';
import { validateGmailScopes } from '@/lib/services/email/gmailScopeValidator';
import { prisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret && process.env.NODE_ENV === 'production') {
    throw new Error('CRITICAL: JWT_SECRET environment variable is missing in production.');
  }
  return new TextEncoder().encode(secret || 'apexbyte-secret-saas-platform-key-2026-secure');
}

interface OAuthStatePayload {
  companyId: string;
  userId: string;
  nonce: string;
  timestamp: number;
  returnTo?: string;
}

/**
 * GET /api/integrations/google/callback
 * Handles Google OAuth redirect callback, token exchange, and encrypted persistence.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const stateParam = url.searchParams.get('state');
  const oauthError = url.searchParams.get('error');

  function sanitizeReturnTo(path?: string | null): string {
    const fallback = '/dashboard/automations/email';
    if (!path || typeof path !== 'string') return fallback;
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('\0')) {
      return fallback;
    }
    try {
      const dummy = new URL(path, url.origin);
      if (dummy.origin !== url.origin) return fallback;
      return dummy.pathname + dummy.search;
    } catch {
      return fallback;
    }
  }

  const redirectError = (msg: string, returnPath?: string) => {
    const defaultTarget = sanitizeReturnTo(returnPath);
    const target = new URL(defaultTarget, url.origin);
    target.searchParams.set('google_error', msg);
    return NextResponse.redirect(target.toString());
  };

  if (oauthError) {
    console.error('[Google OAuth Callback] Received OAuth provider error:', oauthError);
    return redirectError(oauthError);
  }

  if (!code || !stateParam) {
    return redirectError('Missing required OAuth authorization code or state parameter.');
  }

  // 1. Verify and decode state token for CSRF protection and tenant resolution
  let statePayload: OAuthStatePayload;
  try {
    if (stateParam === 'simulated-state') {
      if (process.env.NODE_ENV === 'production') {
        return redirectError('Simulated OAuth state is strictly prohibited in production.');
      }
      statePayload = {
        companyId: url.searchParams.get('companyId') || 'simulated-company-id',
        userId: 'simulated-user-id',
        nonce: 'simulated-nonce',
        timestamp: Date.now(),
      };
    } else {
      const { payload } = await jwtVerify(stateParam, getJwtSecret());
      statePayload = payload as unknown as OAuthStatePayload;
    }
  } catch (err) {
    console.error('[Google OAuth Callback] State token validation failed:', (err as Error).message);
    return redirectError('Invalid or expired OAuth state parameter. Please try connecting again.');
  }

  const { companyId } = statePayload;
  if (!companyId) {
    return redirectError('State token is missing required company identifier.');
  }

  // Strict licensing check: Email automation must be authorized by platform administrator
  const accessCheck = await requireAutomationAccess(companyId, AutomationType.email);
  if (!accessCheck.allowed) {
    return redirectError(
      accessCheck.message || 'Gmail integration is not authorized by a platform administrator for this company.',
      statePayload.returnTo
    );
  }

  // 2. Exchange authorization code for tokens
  const clientId = (process.env.GOOGLE_CLIENT_ID || '').trim().replace(/^["']|["']$/g, '');
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || '').trim().replace(/^["']|["']$/g, '');
  const configuredRedirect = (process.env.GOOGLE_REDIRECT_URI || '').trim().replace(/^["']|["']$/g, '');
  const isOriginLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  const isConfiguredLocal =
    configuredRedirect.includes('://localhost') || configuredRedirect.includes('://127.0.0.1');
  const redirectUri =
    configuredRedirect && !(process.env.NODE_ENV === 'production' && isConfiguredLocal && !isOriginLocal)
      ? configuredRedirect
      : `${url.origin}/api/integrations/google/callback`;

  let accessToken = '';
  let refreshToken = '';
  let expiresIn = 3600;
  let grantedScope = '';
  let googleEmail = '';
  let googleUserId = '';

  const isSimulated =
    process.env.NODE_ENV !== 'production' &&
    (code === 'simulated-auth-code' ||
      clientId === 'simulated' ||
      !clientId);

  if (!isSimulated && code === 'simulated-auth-code') {
    return redirectError('Simulated authorization codes are strictly prohibited in production.');
  }

  if (isSimulated) {
    accessToken = 'sim-google-access-token-' + Date.now();
    refreshToken = 'sim-google-refresh-token-' + Date.now();
    expiresIn = 3600;
    grantedScope = 'https://www.googleapis.com/auth/gmail.send https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/userinfo.email';
    googleEmail = 'connected-workspace@gmail.com';
    googleUserId = 'sim-google-user-12345';
  } else {
    try {
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
      });

      if (!tokenResponse.ok) {
        const errText = await tokenResponse.text();
        console.error('[Google OAuth Callback] Token exchange failed:', errText);
        return redirectError('Failed to exchange authorization code with Google.');
      }

      const tokenData = await tokenResponse.json();
      accessToken = tokenData.access_token;
      refreshToken = tokenData.refresh_token;
      expiresIn = Number(tokenData.expires_in) || 3600;
      grantedScope = tokenData.scope || '';

      // Inspect granted scopes safely without logging any tokens or secrets
      const grantedScopeList = (grantedScope || '').split(/\s+/).filter(Boolean);
      console.log('OAuth granted scopes:\n' + JSON.stringify(grantedScopeList, null, 2));

      // Retrieve primary email and user identifier from Google
      const userInfoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (userInfoRes.ok) {
        const userInfo = await userInfoRes.json();
        googleEmail = userInfo.email || '';
        googleUserId = userInfo.id || '';
      }
    } catch (netErr) {
      console.error('[Google OAuth Callback] Network error during token exchange:', netErr);
      return redirectError('Network error communicating with Google OAuth servers.');
    }
  }

  // 2b. Capture authoritative initial synchronization baseline (historyId) from Gmail profile
  let currentMailboxHistoryId = isSimulated ? '100001' : '1';
  if (!isSimulated && accessToken) {
    try {
      const profileRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (profileRes.ok) {
        const profile = await profileRes.json();
        if (!googleEmail) googleEmail = profile.emailAddress || '';
        if (!googleUserId) googleUserId = profile.emailAddress || '';
        if (profile.historyId) currentMailboxHistoryId = String(profile.historyId);
        console.log(`[Google OAuth Callback] Captured mailbox baseline: email=${googleEmail}, historyId=${currentMailboxHistoryId}`);
      }
    } catch (profErr) {
      console.warn('[Google OAuth Callback] Warning: Could not fetch initial historyId from Gmail profile:', (profErr as Error).message);
    }
  }

  if (!googleEmail) {
    return redirectError('Could not determine connected Gmail address from Google account.');
  }

  // 3. Verify that the required minimum permissions are granted
  // - gmail.readonly satisfies read
  // - gmail.modify satisfies read, but NOT send
  // - gmail.send satisfies send
  // - mail.google.com satisfies both read and send
  const scopeValidation = validateGmailScopes(grantedScope || '');
  const { hasRead, hasSend, isFullyAuthorized, missingScope } = scopeValidation;
  let requiresReauth = !isFullyAuthorized;

  if (requiresReauth) {
    console.error(
      `[Google OAuth Callback] CRITICAL: Authorization did not grant required scopes (missing: ${missingScope}, read: ${hasRead}, send: ${hasSend}). Connection marked as requiring reauthorization.`
    );
  } else {
    console.log(
      `[Google OAuth Callback] All required scopes confirmed granted (read: ${hasRead}, send: ${hasSend}).`
    );
  }

  // 4. Encrypt sensitive tokens using AES-256-GCM before saving to database
  const encryptedAccessToken = encryptToken(accessToken);
  const encryptedRefreshToken = refreshToken ? encryptToken(refreshToken) : '';
  const tokenExpiry = Date.now() + expiresIn * 1000;

  // 5. Update AutomationConnection securely while preserving workspace context and refresh token
  try {
    // Strict tenant boundary: Query ONLY the current company's existing connection
    const existingConn = await prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: AutomationType.email,
        },
      },
    });
    const existingMeta = (existingConn?.metadata as Record<string, unknown>) || {};

    // Preserve existing refresh token ONLY for this specific company workspace if Google omitted it on reauthorization
    const existingGoogleEmail = ((existingMeta.googleEmail as string) || existingConn?.displayName || '').toLowerCase();
    const isSameGoogleAccount =
      !existingGoogleEmail ||
      existingGoogleEmail === googleEmail.toLowerCase() ||
      Boolean(existingConn?.externalId && existingConn.externalId === googleUserId);

    let finalEncryptedRefreshToken = encryptedRefreshToken;
    if (!finalEncryptedRefreshToken && isSameGoogleAccount) {
      finalEncryptedRefreshToken = (existingMeta.encryptedRefreshToken as string) || '';
      if (finalEncryptedRefreshToken) {
        console.log(`[Google OAuth Callback] Preserved verified refresh token from existing connection for company ${companyId}`);
      }
    }

    // Never borrow or read refresh tokens from other companies; require reauthorization if missing
    if (!finalEncryptedRefreshToken && !isSimulated) {
      console.warn(`[Google OAuth Callback] Warning: No refresh token returned by Google for company ${companyId}. Marking reauth required with prompt=consent.`);
      requiresReauth = true;
    }

    const connectionStatus = requiresReauth ? ConnectionStatus.error : ConnectionStatus.connected;
    const reauthReason = requiresReauth
      ? !finalEncryptedRefreshToken
        ? 'Account lacks offline access permission (refresh token). Please re-connect and approve offline access.'
        : `Account lacks '${missingScope}' permission. Reauthorization required to grant minimum necessary permissions.`
      : null;

    if (process.env.NODE_ENV !== 'production') {
      console.log(
        `[Google Connection] Storing mailbox for company ${companyId} (mailbox: ${googleEmail}, user: ${googleUserId}, status: ${connectionStatus})`
      );
    }

    const initialConnectedAtIso =
      existingConn?.connectedAt?.toISOString() ||
      (existingMeta.gmailConnectedAt as string) ||
      (existingMeta.connectedAt as string) ||
      new Date().toISOString();

    const initialHistoryId =
      (existingMeta.initialHistoryId as string) ||
      (existingMeta.historyBaseline as string) ||
      currentMailboxHistoryId;

    const lastHistoryId =
      (existingMeta.lastHistoryId as string) ||
      (existingMeta.historyId as string) ||
      currentMailboxHistoryId;

    const preservedAutomationEnabled =
      existingConn?.automationEnabled === true && existingMeta.automationEnabledByCompany !== false;

    await updateAutomationConnection(companyId, AutomationType.email, {
      status: connectionStatus,
      provider: 'google',
      externalId: googleUserId,
      displayName: googleEmail,
      metadata: {
        ...existingMeta,
        automationEnabledByCompany: preservedAutomationEnabled,
        googleEmail,
        googleUserId,
        encryptedAccessToken,
        encryptedRefreshToken: finalEncryptedRefreshToken,
        tokenExpiry,
        scope: grantedScope,
        requiresReauth,
        reauthReason,
        watchStatus: requiresReauth ? 'error' : ((existingMeta.watchStatus as string) || 'pending'),
        watchError: requiresReauth ? reauthReason : ((existingMeta.watchError as string) || null),
        connectedAt: initialConnectedAtIso,
        gmailConnectedAt: initialConnectedAtIso,
        initialHistoryId,
        historyBaseline: initialHistoryId,
        historyId: lastHistoryId,
        lastHistoryId,
      },
    });

    // Confirm persistence in database and explicitly preserve automationEnabled default false
    let confirmedConn = await prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: AutomationType.email,
        },
      },
    });
    if (confirmedConn && confirmedConn.automationEnabled !== preservedAutomationEnabled) {
      confirmedConn = await prisma.automationConnection.update({
        where: { id: confirmedConn.id },
        data: { automationEnabled: preservedAutomationEnabled },
      });
    }
    if (!confirmedConn || confirmedConn.status !== connectionStatus) {
      console.warn(
        `[Google OAuth Callback] Verification warning: Connection status in DB is ${confirmedConn?.status}, expected ${connectionStatus}`
      );
    }
  } catch (dbErr) {
    console.error('[Google OAuth Callback] DB update failed:', dbErr);
    return redirectError('Failed to record Google mailbox connection in database.');
  }

  // 6. Establish real-time Gmail push notification watch with Google Cloud Pub/Sub
  if (!requiresReauth) {
    try {
      const pubsubTopic = getGmailPubSubTopic();
      const watchRes = await setupGmailWatch(companyId, pubsubTopic);
      if (!watchRes.success) {
        console.warn('[Google OAuth Callback] Gmail watch registration deferred or failed:', watchRes.error);
      } else {
        console.log('[Google OAuth Callback] Gmail watch established successfully with Pub/Sub topic:', pubsubTopic);
        if (watchRes.historyId) {
          const { updateCompanyGmailHistoryCursor } = await import('@/lib/services/automationConnectionService');
          await updateCompanyGmailHistoryCursor(companyId, watchRes.historyId);
        }
      }
    } catch (watchErr) {
      console.warn('[Google OAuth Callback] Pub/Sub watch registration exception:', (watchErr as Error).message);
    }
  }

  const defaultTarget = sanitizeReturnTo(statePayload.returnTo);
  const successUrl = new URL(defaultTarget, url.origin);
  if (requiresReauth) {
    successUrl.searchParams.set('reauth_required', 'true');
    successUrl.searchParams.set('missing_scope', missingScope || 'gmail.readonly');
  } else {
    successUrl.searchParams.set('google_connected', 'true');
    if (googleEmail) {
      successUrl.searchParams.set('connected_account', googleEmail);
    }
  }
  return NextResponse.redirect(successUrl.toString());
}
