import {
  EmailProvider,
  SendEmailParams,
  SendEmailResult,
  VerifyWebhookParams,
  ParsedInboundEmail,
  ParsedDeliveryEvent,
} from './EmailProvider';

export interface GoogleProviderConfig {
  companyId?: string;
  accessToken?: string;
  refreshToken?: string;
  tokenExpiry?: number; // epoch milliseconds
  connectedEmail?: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  simulated?: boolean;
  scope?: string;
  onTokenRefreshed?: (newTokens: { accessToken: string; tokenExpiry: number }) => Promise<void>;
}

export interface GmailMessagePayload {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  historyId?: string;
  internalDate?: string;
  payload?: {
    partId?: string;
    mimeType?: string;
    filename?: string;
    headers?: Array<{ name: string; value: string }>;
    body?: {
      size?: number;
      data?: string;
    };
    parts?: Array<GmailMessagePayload['payload']>;
  };
}

/**
 * Google Gmail & Google Workspace Email Provider.
 * Implements the standard EmailProvider interface using the official Gmail REST API v1.
 */
export class GoogleProvider implements EmailProvider {
  readonly providerType = 'google';
  private config: GoogleProviderConfig;
  private simulatedRepliedThreads = new Set<string>();
  private simulatedReadMessages = new Set<string>();
  private fetchedMessageBodyIds = new Set<string>();
  private simulatedMessages = new Map<
    string,
    Partial<ParsedInboundEmail> & { internalDate?: number; labelIds?: string[]; snippet?: string }
  >();
  private simulatedHistoryExpired = false;
  private simulatedHistoryResponse: { messageIds: string[]; latestHistoryId: string } | null = null;

  constructor(config?: GoogleProviderConfig) {
    const isSimulated =
      config?.simulated ??
      (Boolean(config?.accessToken?.startsWith('sim-')) ||
        (!config?.accessToken && !process.env.GOOGLE_CLIENT_ID) ||
        process.env.GOOGLE_CLIENT_ID === 'simulated');

    this.config = {
      clientId: (config?.clientId || process.env.GOOGLE_CLIENT_ID || '').trim().replace(/^["']|["']$/g, ''),
      clientSecret: (config?.clientSecret || process.env.GOOGLE_CLIENT_SECRET || '').trim().replace(/^["']|["']$/g, ''),
      redirectUri: (config?.redirectUri || process.env.GOOGLE_REDIRECT_URI || '').trim().replace(/^["']|["']$/g, ''),
      ...config,
      simulated: isSimulated,
    };
  }

  /**
   * Checks whether the provider is operating in simulated mode.
   */
  isSimulated(): boolean {
    return Boolean(this.config.simulated);
  }

  /**
   * Checks whether the current Google connection was granted a specific OAuth scope.
   */
  hasScope(scopeName: string): boolean {
    if (this.config.simulated) return true;
    if (!this.config.scope) return false;
    return this.config.scope.includes(scopeName);
  }

  /**
   * Retrieves a valid Google access token, automatically refreshing via refresh_token
   * if expired or close to expiry (within 60 seconds).
   */
  async getValidAccessToken(): Promise<string> {
    const now = Date.now();
    const expiry = this.config.tokenExpiry || 0;

    // Refresh if expired or expiring within 60s
    if (expiry && now >= expiry - 60000) {
      if (!this.config.refreshToken && !this.config.simulated) {
        throw new Error('Google access token is expired and no refresh token is available.');
      }

      await this.refreshAccessToken();
    } else if (this.config.simulated && !this.config.accessToken) {
      return 'simulated-google-access-token';
    }

    return this.config.accessToken || 'simulated-google-access-token';
  }

  /**
   * Performs an OAuth 2.0 token refresh request against Google's token endpoint.
   */
  async refreshAccessToken(): Promise<{ accessToken: string; tokenExpiry: number }> {
    if (this.config.simulated) {
      const newExpiry = Date.now() + 3600 * 1000;
      this.config.accessToken = 'simulated-refreshed-token';
      this.config.tokenExpiry = newExpiry;
      if (this.config.onTokenRefreshed) {
        await this.config.onTokenRefreshed({ accessToken: this.config.accessToken, tokenExpiry: newExpiry });
      }
      return { accessToken: this.config.accessToken, tokenExpiry: newExpiry };
    }

    const response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.config.clientId || '',
        client_secret: this.config.clientSecret || '',
        refresh_token: this.config.refreshToken || '',
        grant_type: 'refresh_token',
      }).toString(),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to refresh Google OAuth token (${response.status}): ${errorText}`);
    }

    const data = await response.json();
    const newAccessToken = data.access_token as string;
    const expiresIn = (data.expires_in as number) || 3600;
    const newExpiry = Date.now() + expiresIn * 1000;

    this.config.accessToken = newAccessToken;
    this.config.tokenExpiry = newExpiry;

    if (this.config.onTokenRefreshed) {
      await this.config.onTokenRefreshed({
        accessToken: newAccessToken,
        tokenExpiry: newExpiry,
      });
    }

    return { accessToken: newAccessToken, tokenExpiry: newExpiry };
  }

  /**
   * Sends an outbound email message via Gmail REST API v1.
   */
  async sendMessage(params: SendEmailParams): Promise<SendEmailResult> {
    const startTime = Date.now();
    if (this.config.simulated) {
      const mockId = `sim-gmail-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
      if (params.metadata?.gmailThreadId) {
        this.simulatedRepliedThreads.add(params.metadata.gmailThreadId as string);
      }
      if (params.inReplyTo) {
        this.simulatedRepliedThreads.add(params.inReplyTo);
      }
      if (params.metadata?.incomingGmailMessageId) {
        this.simulatedRepliedThreads.add(params.metadata.incomingGmailMessageId as string);
      }
      if (process.env.NODE_ENV !== 'production') {
        console.log(
          `[GoogleProvider] Simulated sendMessage to ${params.to} | Subject: "${params.subject}" | mockId: ${mockId}`
        );
      }
      return {
        success: true,
        providerMessageId: mockId,
        simulated: true,
      };
    }

    try {
      let accessToken = await this.getValidAccessToken();
      const sender = params.from || this.config.connectedEmail;

      if (!sender) {
        return {
          success: false,
          error: 'Missing sender address for Gmail outbound message.',
        };
      }

      // 1. Build standard RFC 2822 MIME message
      const boundary = `----=_Part_${Date.now()}_${Math.random().toString(36).substring(2)}`;
      const headers: string[] = [
        `From: ${sender}`,
        `To: ${params.to}`,
        `Subject: =?UTF-8?B?${Buffer.from(params.subject, 'utf-8').toString('base64')}?=`,
        `Date: ${new Date().toUTCString()}`,
        `MIME-Version: 1.0`,
      ];

      if (params.inReplyTo) {
        const formattedInReplyTo = params.inReplyTo.trim().startsWith('<')
          ? params.inReplyTo.trim()
          : `<${params.inReplyTo.trim()}>`;
        headers.push(`In-Reply-To: ${formattedInReplyTo}`);
      }
      if (params.references) {
        const formattedReferences = params.references
          .split(/\s+/)
          .map((r) => r.trim())
          .filter(Boolean)
          .map((r) => (r.startsWith('<') ? r : `<${r}>`))
          .join(' ');
        headers.push(`References: ${formattedReferences}`);
      }

      let rawMime: string;

      if (params.html) {
        headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
        rawMime = `${headers.join('\r\n')}\r\n\r\n` +
          `--${boundary}\r\n` +
          `Content-Type: text/plain; charset=UTF-8\r\n` +
          `Content-Transfer-Encoding: base64\r\n\r\n` +
          `${Buffer.from(params.text, 'utf-8').toString('base64')}\r\n\r\n` +
          `--${boundary}\r\n` +
          `Content-Type: text/html; charset=UTF-8\r\n` +
          `Content-Transfer-Encoding: base64\r\n\r\n` +
          `${Buffer.from(params.html, 'utf-8').toString('base64')}\r\n\r\n` +
          `--${boundary}--`;
      } else {
        headers.push(`Content-Type: text/plain; charset=UTF-8`);
        headers.push(`Content-Transfer-Encoding: base64`);
        rawMime = `${headers.join('\r\n')}\r\n\r\n${Buffer.from(params.text, 'utf-8').toString('base64')}`;
      }

      // Convert to URL-safe base64
      const base64Url = Buffer.from(rawMime, 'utf-8')
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

      const requestBody: { raw: string; threadId?: string } = {
        raw: base64Url,
      };

      if (params.metadata?.gmailThreadId) {
        const rawThreadId = String(params.metadata.gmailThreadId).trim();
        // Gmail thread IDs are hexadecimal strings (e.g. "18c5e0a12b456789" or "1a15f3a39881b2f0")
        // Don't send synthetic IDs like "gmail-thread-1790..." which cause 400 Invalid thread_id value
        if (/^[0-9a-fA-F]{8,32}$/.test(rawThreadId)) {
          requestBody.threadId = rawThreadId;
        }
      }

      let response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      });

      // Automatic retry once on 401 Unauthorized if refresh token is available
      if (response.status === 401 && this.config.refreshToken && !this.config.simulated) {
        if (process.env.NODE_ENV !== 'production') {
          console.warn('[GoogleProvider] 401 received on sendMessage, refreshing access token and retrying...');
        }
        const refreshed = await this.refreshAccessToken();
        accessToken = refreshed.accessToken;
        response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        });
      }

      if (!response.ok) {
        let errText = await response.text();
        
        // Resilience: If Gmail API rejects with 400 due to non-existent or invalid thread_id on new messages,
        // retry send as a clean new thread without the invalid threadId parameter.
        if (response.status === 400 && requestBody.threadId && /Invalid thread_id value/i.test(errText)) {
          if (process.env.NODE_ENV !== 'production') {
            console.warn(`[GoogleProvider] Gmail rejected threadId ${requestBody.threadId} with 400. Retrying send without threadId...`);
          }
          delete requestBody.threadId;
          response = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(requestBody),
          });

          if (response.ok) {
            const data = await response.json();
            const durationMs = Date.now() - startTime;
            if (process.env.NODE_ENV !== 'production') {
              console.log(
                `[GoogleProvider] Outbound email sent successfully without threadId in ${durationMs}ms: providerMessageId=${data.id}, to=${params.to}`
              );
            }
            return {
              success: true,
              providerMessageId: data.id,
              statusCode: response.status,
            };
          }
          errText = await response.text();
        }

        if (process.env.NODE_ENV !== 'production') {
          console.error(
            `[GoogleProvider] Gmail API send failed (${response.status}) for recipient: ${params.to} | Thread: ${params.metadata?.gmailThreadId || 'none'}. Error: ${errText}`
          );
        }
        return {
          success: false,
          error: `Gmail API send failed (${response.status}): ${errText}`,
          statusCode: response.status,
        };
      }

      const data = await response.json();
      const durationMs = Date.now() - startTime;

      if (process.env.NODE_ENV !== 'production') {
        console.log(
          `[GoogleProvider] Outbound email sent successfully in ${durationMs}ms: providerMessageId=${data.id}, to=${params.to}, threadId=${requestBody.threadId || 'none'}`
        );
      }

      return {
        success: true,
        providerMessageId: data.id,
      };
    } catch (err) {
      if (process.env.NODE_ENV !== 'production') {
        console.error('[GoogleProvider] Unexpected error sending email through Gmail API:', (err as Error).message);
      }
      return {
        success: false,
        error: (err as Error).message || 'Unexpected error sending email through Gmail API',
      };
    }
  }

  /**
   * Diagnostic test helpers for verifying that message bodies are NOT fetched for historical emails.
   */
  wasMessageBodyFetched(messageId: string): boolean {
    return this.fetchedMessageBodyIds.has(messageId);
  }

  getFetchedMessageBodyIds(): string[] {
    return Array.from(this.fetchedMessageBodyIds);
  }

  clearFetchedMessageBodyIds(): void {
    this.fetchedMessageBodyIds.clear();
  }

  setSimulatedMessage(
    id: string,
    msg: Partial<ParsedInboundEmail> & { internalDate?: number; labelIds?: string[]; snippet?: string }
  ): void {
    this.simulatedMessages.set(id, msg);
  }

  clearSimulatedMessages(): void {
    this.simulatedMessages.clear();
  }

  setSimulatedHistory(history: { messageIds: string[]; latestHistoryId: string } | null): void {
    this.simulatedHistoryResponse = history;
  }

  setSimulatedHistoryExpired(expired: boolean): void {
    this.simulatedHistoryExpired = expired;
  }

  /**
   * Fetches lightweight Gmail message metadata (format=minimal) to inspect internalDate and labels
   * WITHOUT fetching or downloading full message bodies, HTML, or attachments.
   */
  async getMessageMetadata(messageId: string): Promise<{
    id: string;
    threadId: string;
    internalDate?: number;
    labelIds?: string[];
    snippet?: string;
  }> {
    if (this.config.simulated) {
      const mock = this.simulatedMessages.get(messageId);
      if (mock) {
        const iDate =
          mock.internalDate ??
          (typeof mock.timestamp === 'number' ? mock.timestamp : undefined);
        return {
          id: messageId,
          threadId: (mock.metadata?.gmailThreadId as string) || `thread-${messageId}`,
          internalDate: iDate,
          labelIds: mock.labelIds || ['INBOX'],
          snippet: mock.snippet || (mock.text ? mock.text.slice(0, 100) : ''),
        };
      }
      return {
        id: messageId,
        threadId: `thread-${messageId}`,
        internalDate: Date.now(),
        labelIds: ['INBOX'],
      };
    }

    let accessToken = await this.getValidAccessToken();
    let res = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=minimal`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
      const refreshed = await this.refreshAccessToken();
      accessToken = refreshed.accessToken;
      res = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=minimal`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );
    }

    if (!res.ok) {
      const err = await res.text();
      console.error(`[GoogleProvider] Failed to fetch message metadata for ${messageId} (${res.status}): ${err}`);
      throw new Error(`Failed to fetch message metadata for ${messageId} (${res.status})`);
    }

    const data = await res.json();
    const internalDate =
      data.internalDate && !isNaN(Number(data.internalDate)) && Number(data.internalDate) > 0
        ? Number(data.internalDate)
        : undefined;

    return {
      id: data.id,
      threadId: data.threadId,
      internalDate,
      labelIds: data.labelIds,
      snippet: data.snippet,
    };
  }

  /**
   * Queries messages using Gmail search query syntax (e.g. `after:<unix_seconds>`).
   * Returns message IDs and thread IDs matching the query.
   */
  async listMessages(options: {
    query: string;
    maxResults?: number;
    pageToken?: string;
  }): Promise<{ messages: Array<{ id: string; threadId: string }>; nextPageToken?: string }> {
    const { query, maxResults = 20, pageToken } = options;

    if (this.config.simulated) {
      let matchedMessages = Array.from(this.simulatedMessages.entries()).map(([id, m]) => ({
        id,
        threadId: (m.metadata?.gmailThreadId as string) || `thread-${id}`,
        internalDate: m.internalDate ?? (typeof m.timestamp === 'number' ? m.timestamp : Date.now()),
      }));

      const afterMatch = query.match(/after:(\d+)/);
      if (afterMatch) {
        const afterMs = parseInt(afterMatch[1], 10) * 1000;
        matchedMessages = matchedMessages.filter((m) => m.internalDate >= afterMs);
      }

      return {
        messages: matchedMessages.map((m) => ({ id: m.id, threadId: m.threadId })),
      };
    }

    let accessToken = await this.getValidAccessToken();
    const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/messages');
    url.searchParams.set('q', query);
    url.searchParams.set('maxResults', String(maxResults));
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }

    let res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
      const refreshed = await this.refreshAccessToken();
      accessToken = refreshed.accessToken;
      res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    }

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Failed to list Gmail messages (${res.status}): ${err}`);
    }

    const data = await res.json();
    return {
      messages: (data.messages as Array<{ id: string; threadId: string }>) || [],
      nextPageToken: data.nextPageToken,
    };
  }

  /**
   * Fetches and parses a single Gmail message by ID.
   * Records message ID in fetchedMessageBodyIds for observability and testing.
   */
  async fetchMessage(messageId: string): Promise<ParsedInboundEmail> {
    this.fetchedMessageBodyIds.add(messageId);

    if (this.config.simulated) {
      const mock = this.simulatedMessages.get(messageId);
      if (mock) {
        const iDate =
          mock.internalDate ??
          (typeof mock.timestamp === 'number' ? mock.timestamp : Date.now());
        return {
          messageId,
          sender: mock.sender || 'client@example.com',
          senderName: mock.senderName || 'Simulated Client',
          recipient: mock.recipient || this.config.connectedEmail || 'company@workspace.com',
          subject: mock.subject || 'Inquiry regarding services',
          text: mock.text || 'Hi, we are looking for services.',
          html: mock.html,
          inReplyTo: mock.inReplyTo,
          references: mock.references,
          timestamp: iDate,
          rawHeaders: mock.rawHeaders || {},
          metadata: {
            gmailMessageId: messageId,
            gmailThreadId: (mock.metadata?.gmailThreadId as string) || `thread-${messageId}`,
            internalDate: iDate,
            ...(mock.metadata || {}),
          },
        };
      }
      return {
        messageId,
        sender: 'client@example.com',
        senderName: 'Simulated Client',
        recipient: this.config.connectedEmail || 'company@workspace.com',
        subject: 'Inquiry regarding software development services',
        text: 'Hi, we are looking to build a modern SaaS customer portal. Budget is around ₹5,00,000 and we want it launched in 3 months.',
        timestamp: Date.now(),
      };
    }

    let accessToken = await this.getValidAccessToken();
    let res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
      const refreshed = await this.refreshAccessToken();
      accessToken = refreshed.accessToken;
      res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    }

    if (!res.ok) {
      const err = await res.text();
      console.error(`[GoogleProvider] Failed to fetch message ${messageId} (${res.status}): ${err}`);
      throw new Error(`Failed to fetch message ${messageId} from Gmail API (${res.status})`);
    }

    const payload = await res.json();
    const parsed = this.parseInboundMessage(payload);

    if (process.env.NODE_ENV !== 'production') {
      console.log(
        `[GoogleProvider] Inbound message retrieved: id=${messageId}, sender=${parsed.sender}, subject="${parsed.subject}", threadId=${parsed.metadata?.gmailThreadId || 'none'}`
      );
    }

    return parsed;
  }

  /**
   * Fetches the user's Gmail profile, including the current historyId.
   */
  async getProfile(): Promise<{ emailAddress: string; historyId: string }> {
    if (this.config.simulated) {
      return {
        emailAddress: this.config.connectedEmail || 'connected@gmail.com',
        historyId: this.simulatedHistoryResponse?.latestHistoryId || '100001',
      };
    }

    let accessToken = await this.getValidAccessToken();
    let res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });

    if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
      const refreshed = await this.refreshAccessToken();
      accessToken = refreshed.accessToken;
      res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
    }

    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to fetch Gmail profile (${res.status}): ${errText}`);
    }

    const data = await res.json();
    return {
      emailAddress: data.emailAddress || this.config.connectedEmail || '',
      historyId: data.historyId || '1',
    };
  }

  /**
   * Lists message history since a specified history ID.
   * Throws an error with isExpiredHistoryId: true if HTTP 404 (history ID expired/invalid).
   */
  async listHistory(
    startHistoryId: string,
    initialPageToken?: string
  ): Promise<{ messageIds: string[]; latestHistoryId: string; hasMorePages: boolean; nextPageToken?: string }> {
    if (this.config.simulated) {
      if (this.simulatedHistoryExpired) {
        const err = new Error(`Gmail historyId ${startHistoryId} is expired or invalid (404)`);
        (err as unknown as { isExpiredHistoryId: boolean; statusCode: number }).isExpiredHistoryId = true;
        (err as unknown as { isExpiredHistoryId: boolean; statusCode: number }).statusCode = 404;
        throw err;
      }
      if (this.simulatedHistoryResponse) {
        return {
          messageIds: this.simulatedHistoryResponse.messageIds,
          latestHistoryId: this.simulatedHistoryResponse.latestHistoryId,
          hasMorePages: false,
        };
      }
      return { messageIds: [], latestHistoryId: startHistoryId, hasMorePages: false };
    }

    let accessToken = await this.getValidAccessToken();
    const messageIds = new Set<string>();
    let pageToken: string | undefined = initialPageToken;
    let latestHistoryId = startHistoryId;
    let pageCount = 0;
    const MAX_PAGES = 25;

    do {
      pageCount++;
      const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/history');
      url.searchParams.set('startHistoryId', startHistoryId);
      url.searchParams.set('historyTypes', 'messageAdded');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      let res = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
        const refreshed = await this.refreshAccessToken();
        accessToken = refreshed.accessToken;
        res = await fetch(url.toString(), {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
      }

      if (res.status === 404) {
        const err = new Error(`Gmail historyId ${startHistoryId} is expired or invalid (404)`);
        (err as unknown as { isExpiredHistoryId: boolean; statusCode: number }).isExpiredHistoryId = true;
        (err as unknown as { isExpiredHistoryId: boolean; statusCode: number }).statusCode = 404;
        throw err;
      }

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Failed to fetch Gmail history (${res.status}): ${errText}`);
      }

      const data = await res.json();
      if (data.historyId) {
        latestHistoryId = data.historyId;
      }

      if (Array.isArray(data.history)) {
        for (const item of data.history) {
          if (Array.isArray(item.messagesAdded)) {
            for (const added of item.messagesAdded) {
              if (added.message?.id) {
                messageIds.add(added.message.id);
              }
            }
          }
          if (Array.isArray(item.labelsAdded)) {
            for (const lAdded of item.labelsAdded) {
              if (lAdded.message?.id && Array.isArray(lAdded.labelIds) && lAdded.labelIds.includes('INBOX')) {
                messageIds.add(lAdded.message.id);
              }
            }
          }
        }
      }

      pageToken = data.nextPageToken;
    } while (pageToken && pageCount < MAX_PAGES);

    return {
      messageIds: Array.from(messageIds),
      latestHistoryId,
      hasMorePages: Boolean(pageToken),
      nextPageToken: pageToken,
    };
  }

  /**
   * Registers a Cloud Pub/Sub watch on the mailbox for push notifications.
   */
  async setupWatch(topicName: string): Promise<{ historyId: string; expiration: string }> {
    if (this.config.simulated) {
      if (process.env.NODE_ENV !== 'production') {
        console.log(`[GoogleProvider] Simulated watch setup on topic ${topicName}`);
      }
      return { historyId: '100001', expiration: (Date.now() + 7 * 24 * 3600 * 1000).toString() };
    }

    let accessToken = await this.getValidAccessToken();
    let res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/watch', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        topicName,
        labelIds: ['INBOX'],
      }),
    });

    if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
      const refreshed = await this.refreshAccessToken();
      accessToken = refreshed.accessToken;
      res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/watch', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          topicName,
          labelIds: ['INBOX'],
        }),
      });
    }

    if (!res.ok) {
      const errText = await res.text();
      let diagnosticError = `Failed to set up Gmail watch (${res.status}): ${errText}`;
      if (res.status === 403 && errText.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
        diagnosticError = `Gmail API 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT: Account lacks required permissions ('https://www.googleapis.com/auth/gmail.readonly'). The workspace must be reauthorized via OAuth.`;
      } else if (
        (res.status === 404 || res.status === 400) &&
        (errText.includes('Resource not found') || errText.includes('PubSub') || errText.includes('gmail-inbound'))
      ) {
        diagnosticError = `Google Cloud Pub/Sub topic '${topicName}' not found or service account gmail-api-push@system.gserviceaccount.com lacks Pub/Sub Publisher role in Google Cloud Console project automation-508113.`;
      }
      console.error(`[GoogleProvider] ${diagnosticError}`);
      throw new Error(diagnosticError);
    }

    const data = await res.json();
    if (process.env.NODE_ENV !== 'production') {
      console.log(
        `[GoogleProvider] Gmail watch created: topic=${topicName}, historyId=${data.historyId}, expiration=${data.expiration}`
      );
    }
    return {
      historyId: data.historyId,
      expiration: data.expiration,
    };
  }

  /**
   * Cancels active push notification watch.
   */
  async stopWatch(): Promise<void> {
    if (this.config.simulated) return;

    const accessToken = await this.getValidAccessToken();
    await fetch('https://gmail.googleapis.com/gmail/v1/users/me/stop', {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  }

  /**
   * Verifies incoming Google Cloud Pub/Sub webhook authenticity.
   * Can verify via bearer verification token or query secret.
   */
  verifyWebhook(params: VerifyWebhookParams): boolean {
    const expectedToken = process.env.GMAIL_PUBSUB_VERIFICATION_TOKEN;
    if (!expectedToken) {
      // If no verification token configured, accept in development
      return true;
    }
    return params.token === expectedToken;
  }

  /**
   * Marks a message as read in Gmail by removing the UNREAD label.
   * Gracefully skips if the optional gmail.modify scope is not granted.
   */
  async markAsRead(messageId: string): Promise<void> {
    if (this.config.simulated) {
      this.simulatedReadMessages.add(messageId);
      return;
    }

    // Least-privilege guard: if gmail.modify scope was not granted, skip modifying Gmail labels.
    // Database deduplication (ChatMessage and metadata.processedEmailIds) guarantees idempotency.
    if (!this.hasScope('gmail.modify')) {
      return;
    }

    try {
      let accessToken = await this.getValidAccessToken();
      let res = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/modify`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            removeLabelIds: ['UNREAD'],
          }),
        }
      );

      // Handle 401 by refreshing token and retrying once
      if (res.status === 401 && this.config.refreshToken && !this.config.simulated) {
        const refreshed = await this.refreshAccessToken();
        accessToken = refreshed.accessToken;
        res = await fetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}/modify`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              removeLabelIds: ['UNREAD'],
            }),
          }
        );
      }

      if (!res.ok) {
        const err = await res.text();
        if (res.status === 403 && err.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT')) {
          console.error(
            `[GoogleProvider] 403 ACCESS_TOKEN_SCOPE_INSUFFICIENT: Account lacks 'https://www.googleapis.com/auth/gmail.modify' scope. The workspace must be reauthorized via OAuth to grant modify permissions.`
          );
        } else {
          console.error(`[GoogleProvider] Failed to mark message ${messageId} as read (${res.status}): ${err}`);
        }
      } else if (process.env.NODE_ENV !== 'production') {
        console.log(`[GoogleProvider] Successfully marked message ${messageId} as read (UNREAD label removed).`);
      }
    } catch (err) {
      console.error(`[GoogleProvider] Error marking message ${messageId} as read:`, (err as Error).message);
    }
  }

  /**
   * Checks whether an outbound reply from the connected account already exists for a specific incoming message in the thread.
   * Reconciles using both Gmail message IDs and RFC 2822 Message-IDs across In-Reply-To, References, and chronological thread sequence.
   */
  async hasOutboundReply(threadId: string, incomingMessageId?: string): Promise<boolean> {
    if (this.config.simulated) {
      if (incomingMessageId) {
        return this.simulatedRepliedThreads.has(incomingMessageId);
      }
      return false;
    }

    try {
      const accessToken = await this.getValidAccessToken();
      const res = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}?format=metadata&metadataHeaders=from&metadataHeaders=in-reply-to&metadataHeaders=references&metadataHeaders=message-id`,
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        }
      );

      if (!res.ok) {
        return false;
      }

      const data = await res.json();
      const messages = (data.messages as Array<{
        id: string;
        payload?: { headers?: Array<{ name: string; value: string }> };
      }>) || [];

      const connectedEmail = (this.config.connectedEmail || '').toLowerCase();
      const cleanIncomingId = (incomingMessageId || '').trim().replace(/^<|>$/g, '');

      // 1. Locate incoming message and its RFC Message-ID in the thread
      let incomingIndex = -1;
      let incomingRfcId = '';

      if (cleanIncomingId) {
        for (let i = 0; i < messages.length; i++) {
          const m = messages[i];
          if (m.id === cleanIncomingId) {
            incomingIndex = i;
          }
          const headers = m.payload?.headers || [];
          for (const h of headers) {
            if (h.name.toLowerCase() === 'message-id') {
              const rfcVal = h.value.trim().replace(/^<|>$/g, '');
              if (m.id === cleanIncomingId || rfcVal === cleanIncomingId) {
                incomingIndex = i;
                incomingRfcId = rfcVal;
              }
            }
          }
          if (incomingIndex !== -1 && incomingRfcId) break;
        }
      }

      // 2. Scan thread messages for outbound reply from connected account
      for (let i = 0; i < messages.length; i++) {
        const m = messages[i];
        const headers = m.payload?.headers || [];
        let fromHeader = '';
        let inReplyTo = '';
        let references = '';

        for (const h of headers) {
          const name = h.name.toLowerCase();
          if (name === 'from') fromHeader = h.value.toLowerCase();
          if (name === 'in-reply-to') inReplyTo = h.value;
          if (name === 'references') references = h.value;
        }

        const isFromConnectedAccount = connectedEmail ? fromHeader.includes(connectedEmail) : false;

        if (isFromConnectedAccount) {
          // If message explicitly references incoming message ID or RFC ID
          if (cleanIncomingId) {
            if (
              inReplyTo.includes(cleanIncomingId) ||
              references.includes(cleanIncomingId) ||
              (incomingRfcId && (inReplyTo.includes(incomingRfcId) || references.includes(incomingRfcId)))
            ) {
              return true;
            }
            // If message appears AFTER the incoming message in chronological thread order
            if (incomingIndex !== -1 && i > incomingIndex) {
              // Confirm this outbound message is a response to this incoming message,
              // and no intervening customer message arrived between incomingIndex and i
              let customerIntervened = false;
              for (let k = incomingIndex + 1; k < i; k++) {
                const prevM = messages[k];
                const prevHeaders = prevM.payload?.headers || [];
                let prevFrom = '';
                for (const h of prevHeaders) {
                  if (h.name.toLowerCase() === 'from') prevFrom = h.value.toLowerCase();
                }
                const prevIsOutbound = connectedEmail ? prevFrom.includes(connectedEmail) : false;
                if (!prevIsOutbound) {
                  customerIntervened = true;
                  break;
                }
              }
              if (!customerIntervened) {
                return true;
              }
            }
          } else {
            // General outbound message exists in thread
            return true;
          }
        }
      }

      return false;
    } catch (err) {
      console.error('[GoogleProvider] Error checking outbound reply on thread:', (err as Error).message);
      return false;
    }
  }

  /**
   * Parses raw Gmail message object into normalized ParsedInboundEmail.
   */
  parseInboundMessage(rawPayload: unknown): ParsedInboundEmail {
    const msg = rawPayload as GmailMessagePayload;
    const headersMap = new Map<string, string>();
    const rawHeadersRecord: Record<string, string> = {};

    const rawHeaders = msg.payload?.headers || [];
    for (const h of rawHeaders) {
      headersMap.set(h.name.toLowerCase(), h.value);
      rawHeadersRecord[h.name] = h.value;
    }

    // Extract Sender and Name
    const fromHeader = headersMap.get('from') || '';
    const { email: senderEmail, name: senderName } = this.extractEmailAndName(fromHeader);

    // Extract Recipient
    const toHeader = headersMap.get('to') || this.config.connectedEmail || '';
    const { email: recipientEmail } = this.extractEmailAndName(toHeader);

    // Extract Subject & Threading Headers
    const subject = headersMap.get('subject') || 'No Subject';
    const messageId = headersMap.get('message-id') || msg.id || `gmail-${Date.now()}`;
    const inReplyTo = headersMap.get('in-reply-to') || undefined;
    const references = headersMap.get('references') || undefined;
    const internalDate =
      msg.internalDate && !isNaN(Number(msg.internalDate)) && Number(msg.internalDate) > 0
        ? Number(msg.internalDate)
        : undefined;

    // Extract Plain Text and HTML Body
    const { text, html } = this.extractBodyParts(msg.payload);
    const normalizedText = this.normalizeMessage(text || html || '');

    return {
      messageId,
      sender: senderEmail.toLowerCase(),
      senderName,
      recipient: recipientEmail.toLowerCase(),
      subject,
      text: normalizedText,
      html: html || undefined,
      inReplyTo,
      references,
      timestamp: internalDate ?? 0,
      rawHeaders: rawHeadersRecord,
      metadata: {
        gmailMessageId: msg.id,
        gmailThreadId: msg.threadId,
        historyId: msg.historyId,
        labelIds: msg.labelIds,
        internalDate,
      },
    };
  }

  /**
   * Strips quoted previous messages and email signatures.
   */
  normalizeMessage(text: string): string {
    if (!text) return '';

    // Remove HTML tags if accidentally passed
    let cleaned = text.replace(/<[^>]*>/g, ' ');

    // Cut off common reply quote markers (including multi-line Gmail headers)
    const replySeparators = [
      /^-{2,}\s*Original Message\s*-{2,}/im,
      /^_{2,}/m,
      /\r?\nOn (?:[^\n]+\r?\n){0,3}[^\n]+wrote:\s*/im,
      /^On .+ wrote:/im,
      /^At .+, .+ wrote:/im,
      /^From:\s+.+[\r\n]+Sent:\s+.+/im,
      /\r?\nFrom:\s+[^\n]+[\r\n]+(?:Date|To|Subject):/im,
    ];

    for (const sep of replySeparators) {
      const match = cleaned.search(sep);
      if (match !== -1) {
        cleaned = cleaned.substring(0, match);
      }
    }

    // Filter out leading quote arrows ('> ...') and empty leading/trailing lines
    const lines = cleaned.split(/\r?\n/);
    const filteredLines = lines.filter((line) => !line.trim().startsWith('>'));

    return filteredLines.join('\n').trim();
  }

  /**
   * Parses delivery event if any (not strictly applicable to standard Gmail API, but fulfills interface).
   */
  parseDeliveryEvent(): ParsedDeliveryEvent | null {
    return null;
  }

  /**
   * Helper: Extracts display name and email address from "Alice Smith <alice@example.com>"
   */
  private extractEmailAndName(header: string): { email: string; name?: string } {
    if (!header) return { email: '' };

    const angleMatch = header.match(/^(.*?)\s*<([^>]+)>/);
    if (angleMatch) {
      const name = angleMatch[1].trim().replace(/^["']|["']$/g, '');
      return {
        name: name || undefined,
        email: angleMatch[2].trim(),
      };
    }

    return { email: header.trim() };
  }

  /**
   * Recursively extracts plain text and HTML from Gmail MIME parts.
   */
  private extractBodyParts(payload?: GmailMessagePayload['payload']): { text: string; html: string } {
    let text = '';
    let html = '';

    if (!payload) return { text, html };

    if (payload.body?.data) {
      const decoded = this.decodeBase64Url(payload.body.data);
      if (payload.mimeType === 'text/html') {
        html = decoded;
      } else {
        text = decoded;
      }
    }

    if (Array.isArray(payload.parts)) {
      for (const part of payload.parts) {
        const sub = this.extractBodyParts(part);
        if (sub.text && !text) text = sub.text;
        if (sub.html && !html) html = sub.html;
      }
    }

    return { text, html };
  }

  private decodeBase64Url(data: string): string {
    const base64 = data.replace(/-/g, '+').replace(/_/g, '/');
    return Buffer.from(base64, 'base64').toString('utf-8');
  }
}
