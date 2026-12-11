'use client';

import * as React from 'react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Mail,
  MessageSquare,
  Search,
  RefreshCw,
  Eye,
  Clock,
  CheckCircle2,
  PauseCircle,
  AlertTriangle,
  Bot,
  User,
  X,
} from 'lucide-react';
import { formatDate, formatDateTime } from '@/lib/formatters';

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

interface EmailConversationsSectionProps {
  companyId: string;
}

export function EmailConversationsSection({ companyId }: EmailConversationsSectionProps) {
  const [threads, setThreads] = React.useState<EmailConversationThread[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [search, setSearch] = React.useState('');
  const [selectedThread, setSelectedThread] = React.useState<EmailConversationThread | null>(null);
  const [showMoreModal, setShowMoreModal] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const loadConversations = React.useCallback(async () => {
    if (!companyId) return;
    try {
      setLoading(true);
      setError(null);
      const q = search.trim() ? `?search=${encodeURIComponent(search.trim())}` : '';
      const res = await fetch(`/api/companies/${companyId}/automations/email/conversations${q}`, {
        cache: 'no-store',
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Failed to load email conversations.');
      }
      const nextThreads = (json.data?.threads || []) as EmailConversationThread[];
      setThreads(nextThreads);
      if (selectedThread) {
        const updated = nextThreads.find((t) => t.threadKey === selectedThread.threadKey);
        if (updated) setSelectedThread(updated);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [companyId, search, selectedThread]);

  React.useEffect(() => {
    loadConversations();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId]);

  const getStatusBadge = (status: EmailConversationThread['status']) => {
    switch (status) {
      case 'replied':
        return (
          <Badge variant="outline" className="border-emerald-500/30 bg-emerald-950/30 text-emerald-300 text-[10px]">
            <CheckCircle2 className="h-3 w-3 mr-1" /> Replied
          </Badge>
        );
      case 'outbound_paused':
        return (
          <Badge variant="outline" className="border-amber-500/30 bg-amber-950/30 text-amber-300 text-[10px]">
            <PauseCircle className="h-3 w-3 mr-1" /> Outbound Paused
          </Badge>
        );
      case 'needs_owner_attention':
        return (
          <Badge variant="outline" className="border-amber-500/40 bg-amber-950/40 text-amber-300 text-[10px]">
            <AlertTriangle className="h-3 w-3 mr-1" /> Needs Owner Attention
          </Badge>
        );
      case 'send_failed':
        return (
          <Badge variant="outline" className="border-rose-500/30 bg-rose-950/30 text-rose-300 text-[10px]">
            <AlertTriangle className="h-3 w-3 mr-1" /> Send Failed
          </Badge>
        );
      case 'no_reply_needed':
        return (
          <Badge variant="outline" className="border-slate-600 bg-slate-900 text-slate-300 text-[10px]">
            No reply needed
          </Badge>
        );
      default:
        return (
          <Badge variant="outline" className="border-indigo-500/30 bg-indigo-950/30 text-indigo-300 text-[10px]">
            Received
          </Badge>
        );
    }
  };

  return (
    <div id="conversations-section" className="space-y-4">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <h3 className="text-lg font-semibold text-white flex items-center gap-2">
            <MessageSquare className="h-5 w-5 text-cyan-400" />
            Email Conversations ({threads.length})
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Real incoming customer messages and FillFlow replies grouped strictly by Gmail thread ID.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative w-56">
            <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
            <Input
              type="text"
              placeholder="Search customer or subject..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') loadConversations();
              }}
              className="pl-8 h-8 text-xs bg-[#0c1222]/80 border-white/[0.08] text-white rounded-lg"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={loadConversations}
            disabled={loading}
            className="text-xs border-white/[0.1] bg-white/[0.03] text-slate-300 hover:text-white"
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-950/30 text-xs text-rose-300 flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      <Card className="border border-white/[0.08] bg-[#0c1222]/80 backdrop-blur-xl rounded-2xl overflow-hidden shadow-xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.08] bg-white/[0.02] text-slate-400 font-medium">
                <th className="py-3 px-4">Sender &amp; Recipient</th>
                <th className="py-3 px-4">Email Subject &amp; Messages</th>
                <th className="py-3 px-4">Time</th>
                <th className="py-3 px-4">Status</th>
                <th className="py-3 px-4 text-right">Thread</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {loading && threads.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-slate-400">
                    <RefreshCw className="h-5 w-5 animate-spin mx-auto mb-2 text-cyan-400" />
                    Loading conversations from database...
                  </td>
                </tr>
              ) : threads.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-10 text-center text-slate-400">
                    <Mail className="h-7 w-7 mx-auto mb-2 text-slate-600" />
                    No email conversations recorded yet.
                  </td>
                </tr>
              ) : (
                threads.slice(0, 8).map((thread) => (
                  <tr
                    key={thread.threadKey}
                    onClick={() => setSelectedThread(thread)}
                    className="hover:bg-white/[0.03] transition-colors cursor-pointer"
                  >
                    <td className="py-3 px-4 max-w-[230px] space-y-0.5">
                      <div className="font-semibold text-white truncate">{thread.customerName}</div>
                      <div className="text-[11px] text-slate-400 font-mono truncate">{thread.customerEmail}</div>
                      {thread.recipient && (
                        <div className="text-[10px] text-slate-500 font-mono truncate">
                          To: {thread.recipient}
                        </div>
                      )}
                      {thread.humanEscalationRequested && (
                        <Badge variant="outline" className="text-[9px] border-amber-500/30 bg-amber-950/20 text-amber-300">
                          Human requested
                        </Badge>
                      )}
                    </td>

                    <td className="py-3 px-4 max-w-[360px] space-y-1">
                      <div className="font-medium text-slate-100 truncate">{thread.subject}</div>
                      <div className="text-[11px] text-slate-400 truncate">
                        <span className="text-slate-500">In ({thread.incomingCount}):</span>{' '}
                        {thread.lastIncomingSnippet || '—'}
                      </div>
                      {thread.lastReplySnippet && (
                        <div className="text-[11px] text-emerald-300/90 truncate">
                          <span className="text-emerald-500">Reply ({thread.outgoingCount}):</span>{' '}
                          {thread.lastReplySnippet}
                        </div>
                      )}
                    </td>

                    <td className="py-3 px-4 whitespace-nowrap text-slate-400">
                      <div className="flex items-center gap-1">
                        <Clock className="h-3 w-3 text-slate-500" />
                        {formatDate(thread.receivedAt, {
                          month: 'short',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </div>
                    </td>

                    <td className="py-3 px-4 whitespace-nowrap">{getStatusBadge(thread.status)}</td>

                    <td className="py-3 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setSelectedThread(thread)}
                        className="h-7 px-2.5 text-xs text-cyan-300 hover:text-white hover:bg-white/[0.06]"
                      >
                        <Eye className="h-3.5 w-3.5 mr-1" />
                        Open
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {threads.length > 8 && (
          <div className="flex items-center justify-center border-t border-white/[0.08] bg-white/[0.02] py-2.5 px-4">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setShowMoreModal(true)}
              className="h-7 px-3 text-xs font-medium text-[#BCA6FF] hover:text-[#DDD0FF] hover:bg-[#6C44D9]/20 border border-[#9671F6]/30 rounded-lg transition-colors"
            >
              More ({threads.length - 8})
            </Button>
          </div>
        )}
      </Card>

      {showMoreModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/75 backdrop-blur-md"
          onClick={() => setShowMoreModal(false)}
        >
          <div
            className="w-full max-w-5xl max-h-[85vh] flex flex-col rounded-2xl bg-[#0c1222]/90 backdrop-blur-2xl border border-[#9671F6]/30 shadow-[0_0_40px_rgba(108,68,217,0.2)] overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 sm:p-5 border-b border-[#9671F6]/20 flex items-center justify-between gap-4 bg-[#4B2E83]/20">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-[#DDD0FF] flex items-center gap-2">
                  <MessageSquare className="h-4 w-4 text-[#9671F6] shrink-0" />
                  More Email Conversations ({threads.length - 8})
                </h3>
                <p className="text-xs text-[#BCA6FF]/70 mt-0.5 truncate">
                  Showing remaining conversations
                </p>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setShowMoreModal(false)}
                aria-label="Close"
                className="h-8 w-8 p-0 text-[#BCA6FF] hover:text-[#DDD0FF] hover:bg-[#6C44D9]/25 rounded-lg shrink-0"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="overflow-y-auto overflow-x-auto flex-1">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-[#0c1222]/95 backdrop-blur-md z-10">
                  <tr className="border-b border-[#9671F6]/20 text-[#BCA6FF]/80 font-medium">
                    <th className="py-3 px-4">Sender &amp; Recipient</th>
                    <th className="py-3 px-4">Email Subject &amp; Messages</th>
                    <th className="py-3 px-4">Time</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-right">Thread</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#9671F6]/10">
                  {threads.slice(8).map((thread) => (
                    <tr
                      key={thread.threadKey}
                      onClick={() => setSelectedThread(thread)}
                      className="hover:bg-[#6C44D9]/15 transition-colors cursor-pointer"
                    >
                      <td className="py-3 px-4 max-w-[230px] space-y-0.5">
                        <div className="font-semibold text-white truncate">{thread.customerName}</div>
                        <div className="text-[11px] text-slate-400 font-mono truncate">{thread.customerEmail}</div>
                        {thread.recipient && (
                          <div className="text-[10px] text-slate-500 font-mono truncate">
                            To: {thread.recipient}
                          </div>
                        )}
                        {thread.humanEscalationRequested && (
                          <Badge variant="outline" className="text-[9px] border-amber-500/30 bg-amber-950/20 text-amber-300">
                            Human requested
                          </Badge>
                        )}
                      </td>

                      <td className="py-3 px-4 max-w-[360px] space-y-1">
                        <div className="font-medium text-slate-100 truncate">{thread.subject}</div>
                        <div className="text-[11px] text-slate-400 truncate">
                          <span className="text-slate-500">In ({thread.incomingCount}):</span>{' '}
                          {thread.lastIncomingSnippet || '—'}
                        </div>
                        {thread.lastReplySnippet && (
                          <div className="text-[11px] text-emerald-300/90 truncate">
                            <span className="text-emerald-500">Reply ({thread.outgoingCount}):</span>{' '}
                            {thread.lastReplySnippet}
                          </div>
                        )}
                      </td>

                      <td className="py-3 px-4 whitespace-nowrap text-slate-400">
                        <div className="flex items-center gap-1">
                          <Clock className="h-3 w-3 text-slate-500" />
                          {formatDate(thread.receivedAt, {
                            month: 'short',
                            day: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </div>
                      </td>

                      <td className="py-3 px-4 whitespace-nowrap">{getStatusBadge(thread.status)}</td>

                      <td className="py-3 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setSelectedThread(thread)}
                          className="h-7 px-2.5 text-xs text-[#BCA6FF] hover:text-[#DDD0FF] hover:bg-[#6C44D9]/25"
                        >
                          <Eye className="h-3.5 w-3.5 mr-1" />
                          Open
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {selectedThread && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div className="w-full max-w-2xl bg-[#0c1222] border border-white/[0.1] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
            <div className="p-5 border-b border-white/[0.08] flex items-start justify-between gap-4 bg-white/[0.02]">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-semibold text-white truncate">{selectedThread.subject}</h3>
                  {getStatusBadge(selectedThread.status)}
                </div>
                <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span>
                    <strong>Sender:</strong> {selectedThread.customerName} &lt;{selectedThread.customerEmail}&gt;
                  </span>
                  {selectedThread.recipient && (
                    <span>
                      <strong>Recipient:</strong> {selectedThread.recipient}
                    </span>
                  )}
                  {selectedThread.humanEscalationRequested && (
                    <Badge variant="outline" className="text-[10px] border-amber-500/30 bg-amber-950/20 text-amber-300">
                      Human Support Requested
                    </Badge>
                  )}
                  {selectedThread.gmailThreadId && (
                    <span className="font-mono text-[10px] text-slate-500">
                      Thread ID: {selectedThread.gmailThreadId}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedThread(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-white/[0.05]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1 bg-[#070b15]">
              {selectedThread.status === 'needs_owner_attention' && selectedThread.failureReason && (
                <div className="p-3 rounded-xl border border-amber-500/30 bg-amber-950/30 text-xs text-amber-200 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-amber-300">Automatic Reply Held — Needs Owner Attention</div>
                    <div className="text-amber-200/80 mt-0.5">{selectedThread.failureReason}</div>
                  </div>
                </div>
              )}
              {selectedThread.messages.map((m) => {
                const isAgent = m.sender === 'agent';
                const isHeld = Boolean(m.isHeldOrDraft);
                return (
                  <div
                    key={m.id}
                    className={`flex flex-col ${isAgent ? 'items-start' : 'items-end'}`}
                  >
                    <div className="flex flex-wrap items-center gap-2 mb-1 px-1 text-[10px]">
                      <span
                        className={`font-semibold flex items-center gap-1 ${
                          isAgent
                            ? isHeld
                              ? 'text-amber-300'
                              : 'text-emerald-400'
                            : 'text-indigo-300'
                        }`}
                      >
                        {isAgent ? <Bot className="h-3 w-3" /> : <User className="h-3 w-3" />}
                        {isAgent
                          ? isHeld
                            ? 'Draft / Held (Not Sent)'
                            : 'FillFlow Reply'
                          : selectedThread.customerName || selectedThread.customerEmail}
                      </span>
                      {m.recipient && (
                        <span className="text-slate-400 font-mono">→ {m.recipient}</span>
                      )}
                      <span className="text-slate-500 font-mono">{formatDateTime(m.timestamp)}</span>
                    </div>
                    <div
                      className={`max-w-[88%] p-3.5 rounded-2xl text-xs whitespace-pre-wrap leading-relaxed ${
                        isAgent
                          ? isHeld
                            ? 'bg-amber-950/30 border border-amber-500/30 text-amber-100 rounded-tl-sm'
                            : 'bg-slate-900 border border-emerald-500/20 text-slate-100 rounded-tl-sm'
                          : 'bg-indigo-600/90 text-white rounded-tr-sm'
                      }`}
                    >
                      {m.text}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="p-4 border-t border-white/[0.08] bg-white/[0.02] flex items-center justify-between text-xs text-slate-400">
              <span>
                {selectedThread.incomingCount} incoming &bull; {selectedThread.outgoingCount} outgoing
              </span>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setSelectedThread(null)}
                className="text-xs text-slate-300 hover:text-white"
              >
                Close
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
