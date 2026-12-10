import { NextRequest } from 'next/server';
import { prisma } from '@/lib/prisma';
import { requireCompanyAuth } from '@/lib/auth/session';
import { successResponse, errorResponse, handleApiError } from '@/lib/api-response';
import { isNonEmptyString } from '@/lib/validators';

import { AutomationType } from '@prisma/client';

export const dynamic = 'force-dynamic';

type RouteContext = {
  params: Promise<{ id: string }>;
};

export interface EmailConversationMessageItem {
  id: string;
  sender: 'client' | 'agent' | 'system';
  senderLabel: string;
  senderEmail?: string;
  recipient: string;
  text: string;
  subject?: string;
  timestamp: string;
  gmailMessageId?: string;
  outboundMessageId?: string;
  status?: string;
  isHeldOrDraft?: boolean;
  humanEscalationRequested?: boolean;
}

export interface EmailConversationThread {
  threadKey: string;
  gmailThreadId: string | null;
  leadId: string;
  customerName: string;
  customerEmail: string;
  recipient: string;
  subject: string;
  incomingCount: number;
  outgoingCount: number;
  lastIncomingSnippet: string;
  lastReplySnippet: string | null;
  receivedAt: string;
  lastActivityAt: string;
  status:
    | 'replied'
    | 'outbound_paused'
    | 'send_failed'
    | 'needs_owner_attention'
    | 'no_reply_needed'
    | 'received';
  failureReason?: string;
  humanEscalationRequested?: boolean;
  messages: EmailConversationMessageItem[];
}

const HELD_OR_UNSENT_STATUSES = new Set([
  'held',
  'draft',
  'pending',
  'pending_approval',
  'needs_approval',
  'outbound_paused',
  'send_failed',
  'error',
  'failed',
  'automation_disabled',
]);

function normalizeEmailSubject(subj?: string | null): string {
  if (!subj) return '';
  return subj.replace(/^(re|fwd?):\s*/gi, '').trim();
}

/**
 * GET /api/companies/[id]/automations/email/conversations
 * Returns real PostgreSQL email conversations grouped strictly by Gmail thread ID.
 */
export async function GET(request: NextRequest, context: RouteContext) {
  try {
    const { id: companyId } = await context.params;
    if (!isNonEmptyString(companyId)) {
      return errorResponse('Company ID is required.', 400);
    }

    await requireCompanyAuth(companyId, request);

    const search = (new URL(request.url).searchParams.get('search') || '').trim().toLowerCase();

    const emailConn = await prisma.automationConnection.findUnique({
      where: {
        companyId_automationType: {
          companyId,
          automationType: AutomationType.email,
        },
      },
      select: { displayName: true, metadata: true },
    });
    const emailConnMeta = (emailConn?.metadata as Record<string, unknown>) || {};
    const companyMailboxEmail =
      (typeof emailConnMeta.googleEmail === 'string' && emailConnMeta.googleEmail.trim()) ||
      (typeof emailConnMeta.inboundEmail === 'string' && emailConnMeta.inboundEmail.trim()) ||
      (typeof emailConn?.displayName === 'string' && emailConn.displayName.trim()) ||
      '';

    const rawMessages = await prisma.chatMessage.findMany({
      where: {
        lead: { companyId },
        OR: [
          { lead: { channel: 'email' } },
          { extractedDataSnapshot: { path: ['channel'], equals: 'email' } },
        ],
      },
      include: {
        lead: {
          select: {
            id: true,
            clientName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
      take: 1000,
    });

    const threadMap = new Map<
      string,
      {
        threadKey: string;
        gmailThreadId: string | null;
        leadId: string;
        customerName: string;
        customerEmail: string;
        recipient: string;
        subject: string;
        seenMessageKeys: Set<string>;
        messages: EmailConversationMessageItem[];
        lastRawStatus?: string;
        lastFailureReason?: string;
        firstReceivedAt?: string;
        lastActivityAt: string;
        humanEscalationRequested?: boolean;
      }
    >();

    for (const msg of rawMessages) {
      const snap = (msg.extractedDataSnapshot as Record<string, unknown>) || {};
      const snapChannel = typeof snap.channel === 'string' ? snap.channel : undefined;
      if (snapChannel && snapChannel !== 'email') continue;

      const gmailThreadId =
        (typeof snap.gmailThreadId === 'string' && snap.gmailThreadId.trim()) ||
        (typeof snap.threadId === 'string' && snap.threadId.trim()) ||
        null;

      const msgSubject = typeof snap.subject === 'string' ? snap.subject.trim() : '';
      const normSubject = normalizeEmailSubject(msgSubject);
      const threadKey =
        gmailThreadId ||
        `lead_${msg.leadId}_${normSubject ? normSubject.toLowerCase().slice(0, 80) : msg.id}`;

      const gmailMessageId =
        typeof snap.gmailMessageId === 'string' ? snap.gmailMessageId.trim() : undefined;
      const outboundMessageId =
        typeof snap.outboundMessageId === 'string' ? snap.outboundMessageId.trim() : undefined;
      const inReplyToGmailMessageId =
        typeof snap.inReplyToGmailMessageId === 'string'
          ? snap.inReplyToGmailMessageId.trim()
          : undefined;

      // Deduplicate repeated message captures within the same thread
      const dedupeKey =
        msg.sender === 'agent'
          ? `agent:${outboundMessageId || inReplyToGmailMessageId || msg.id}`
          : `client:${gmailMessageId || msg.id}`;

      let thread = threadMap.get(threadKey);
      if (!thread) {
        const snapName =
          typeof snap.senderName === 'string' && snap.senderName.trim()
            ? snap.senderName.trim()
            : '';
        const snapEmail =
          typeof snap.senderEmail === 'string' && snap.senderEmail.trim()
            ? snap.senderEmail.trim()
            : '';
        const snapRecipient =
          typeof snap.recipient === 'string' && snap.recipient.trim()
            ? snap.recipient.trim()
            : companyMailboxEmail;
        thread = {
          threadKey,
          gmailThreadId,
          leadId: msg.leadId,
          customerName: snapName || msg.lead.clientName || 'Customer',
          customerEmail: snapEmail || msg.lead.email || '',
          recipient: snapRecipient || '',
          subject: normSubject || msgSubject || 'Customer Email',
          seenMessageKeys: new Set<string>(),
          messages: [],
          lastActivityAt: msg.createdAt.toISOString(),
          humanEscalationRequested: Boolean(snap.humanEscalationRequested),
        };
        threadMap.set(threadKey, thread);
      }

      if (thread.seenMessageKeys.has(dedupeKey)) {
        continue;
      }
      thread.seenMessageKeys.add(dedupeKey);

      if (msg.sender === 'client') {
        const sName =
          typeof snap.senderName === 'string' && snap.senderName.trim()
            ? snap.senderName.trim()
            : undefined;
        if (sName && thread.customerName === 'Customer') {
          thread.customerName = sName;
        }
        const sEmail =
          typeof snap.senderEmail === 'string' && snap.senderEmail.trim()
            ? snap.senderEmail.trim()
            : undefined;
        if (sEmail && !thread.customerEmail) {
          thread.customerEmail = sEmail;
        }
        const sRecipient =
          typeof snap.recipient === 'string' && snap.recipient.trim()
            ? snap.recipient.trim()
            : companyMailboxEmail;
        if (sRecipient && !thread.recipient) {
          thread.recipient = sRecipient;
        }
      }

      if (snap.humanEscalationRequested === true) {
        thread.humanEscalationRequested = true;
      }

      if (normSubject && (thread.subject === 'Customer Email' || !thread.subject)) {
        thread.subject = normSubject;
      }

      const receivedTs =
        msg.sender === 'client' && typeof snap.receivedAt === 'string'
          ? snap.receivedAt
          : msg.sender === 'agent' && typeof snap.sentAt === 'string'
          ? snap.sentAt
          : msg.createdAt.toISOString();

      if (msg.sender === 'client' && !thread.firstReceivedAt) {
        thread.firstReceivedAt = receivedTs;
      }

      const itemStatus = typeof snap.status === 'string' ? snap.status : undefined;
      if (itemStatus) {
        thread.lastRawStatus = itemStatus;
      }
      if (typeof snap.failureReason === 'string' && snap.failureReason.trim()) {
        thread.lastFailureReason = snap.failureReason.trim();
      }

      if (new Date(receivedTs).getTime() >= new Date(thread.lastActivityAt).getTime()) {
        thread.lastActivityAt = receivedTs;
      }

      const isHeldOrDraft =
        msg.sender === 'agent' &&
        (snap.replySent === false ||
          Boolean(snap.isHoldingResponse) ||
          (itemStatus ? HELD_OR_UNSENT_STATUSES.has(itemStatus.toLowerCase()) : false));

      const msgRecipient =
        (typeof snap.recipient === 'string' && snap.recipient.trim()) ||
        (msg.sender === 'agent' ? thread.customerEmail : thread.recipient || companyMailboxEmail) ||
        '';

      thread.messages.push({
        id: msg.id,
        sender: msg.sender,
        senderLabel: msg.sender === 'agent'
          ? isHeldOrDraft
            ? 'FillFlow Draft (Not Sent)'
            : 'FillFlow Auto Reply'
          : thread.customerName || thread.customerEmail,
        senderEmail: msg.sender === 'agent' ? companyMailboxEmail : thread.customerEmail,
        recipient: msgRecipient,
        text: msg.text,
        subject: msgSubject || undefined,
        timestamp: receivedTs,
        gmailMessageId,
        outboundMessageId,
        status: itemStatus,
        isHeldOrDraft,
        humanEscalationRequested: Boolean(snap.humanEscalationRequested),
      });
    }

    let threads: EmailConversationThread[] = Array.from(threadMap.values()).map((t) => {
      t.messages.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      const incomingMsgs = t.messages.filter((m) => m.sender === 'client');
      const sentOutgoingMsgs = t.messages.filter((m) => m.sender === 'agent' && !m.isHeldOrDraft);
      const lastIncoming = incomingMsgs[incomingMsgs.length - 1];
      const lastSentOutgoing = sentOutgoingMsgs[sentOutgoingMsgs.length - 1];

      let status: EmailConversationThread['status'] = 'received';
      if (
        sentOutgoingMsgs.length > 0 &&
        lastSentOutgoing &&
        new Date(lastSentOutgoing.timestamp).getTime() >= new Date(lastIncoming?.timestamp || 0).getTime()
      ) {
        status = 'replied';
      } else if (t.lastRawStatus === 'outbound_paused') {
        status = 'outbound_paused';
      } else if (t.lastRawStatus === 'needs_owner_attention') {
        status = 'needs_owner_attention';
      } else if (t.lastRawStatus === 'error' || t.lastRawStatus === 'failed' || t.lastRawStatus === 'send_failed') {
        status = 'send_failed';
      } else if (
        t.lastRawStatus === 'processed_no_reply' ||
        t.lastRawStatus === 'no_reply_needed' ||
        t.lastRawStatus === 'automation_disabled' ||
        t.lastRawStatus === 'no_reply_pre_activation'
      ) {
        status = 'no_reply_needed';
      } else if (sentOutgoingMsgs.length > 0) {
        status = 'replied';
      }

      return {
        threadKey: t.threadKey,
        gmailThreadId: t.gmailThreadId,
        leadId: t.leadId,
        customerName: t.customerName,
        customerEmail: t.customerEmail,
        recipient: t.recipient || companyMailboxEmail,
        subject: t.subject,
        incomingCount: incomingMsgs.length,
        outgoingCount: sentOutgoingMsgs.length,
        lastIncomingSnippet: lastIncoming?.text?.slice(0, 140) || t.messages[0]?.text?.slice(0, 140) || '',
        lastReplySnippet: lastSentOutgoing?.text?.slice(0, 140) || null,
        receivedAt: t.firstReceivedAt || t.messages[0]?.timestamp || t.lastActivityAt,
        lastActivityAt: t.lastActivityAt,
        status,
        failureReason: status === 'needs_owner_attention' ? t.lastFailureReason : undefined,
        humanEscalationRequested: t.humanEscalationRequested,
        messages: t.messages,
      };
    });

    if (search) {
      threads = threads.filter(
        (t) =>
          t.customerName.toLowerCase().includes(search) ||
          t.customerEmail.toLowerCase().includes(search) ||
          t.recipient.toLowerCase().includes(search) ||
          t.subject.toLowerCase().includes(search) ||
          t.lastIncomingSnippet.toLowerCase().includes(search) ||
          (t.lastReplySnippet || '').toLowerCase().includes(search)
      );
    }

    threads.sort(
      (a, b) => new Date(b.lastActivityAt).getTime() - new Date(a.lastActivityAt).getTime()
    );

    return successResponse(
      {
        threads,
        total: threads.length,
      },
      200
    );
  } catch (error) {
    return handleApiError(error);
  }
}
