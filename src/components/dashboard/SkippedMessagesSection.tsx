'use client';

import * as React from 'react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Mail,
  Search,
  RefreshCw,
  Eye,
  CheckCircle2,
  AlertTriangle,
  UserCheck,
  RotateCw,
  X,
  ChevronLeft,
  ChevronRight,
  Shield,
  HelpCircle,
  Clock,
  Sparkles,
} from 'lucide-react';
import { formatDate } from '@/lib/formatters';

export interface SkippedMessageItem {
  id: string;
  messageId: string;
  threadId?: string;
  sender: string;
  senderName: string;
  recipient?: string;
  subject: string;
  snippet?: string;
  text: string;
  receivedAt: string;
  classification: string;
  skipReason: string;
  confidence?: number;
  status: 'skipped' | 'needs_review' | 'marked_relevant' | 'reprocessed';
  reprocessedAt?: string;
  reprocessedResult?: string;
  headers?: Record<string, string>;
  allowlisted?: boolean;
}

interface SkippedMessagesSectionProps {
  companyId: string;
  activeFilter?: 'ALL' | 'NEWSLETTER' | 'SPAM' | 'IRRELEVANT' | 'NEEDS_REVIEW';
  onFilterChange?: (filter: 'ALL' | 'NEWSLETTER' | 'SPAM' | 'IRRELEVANT' | 'NEEDS_REVIEW') => void;
  onRefreshStats?: () => void;
}

export function SkippedMessagesSection({
  companyId,
  activeFilter = 'ALL',
  onFilterChange,
  onRefreshStats,
}: SkippedMessagesSectionProps) {
  const [filter, setFilter] = React.useState<'ALL' | 'NEWSLETTER' | 'SPAM' | 'IRRELEVANT' | 'NEEDS_REVIEW'>(
    activeFilter
  );
  const [search, setSearch] = React.useState('');
  const [page, setPage] = React.useState(1);
  const [limit] = React.useState(15);
  const [items, setItems] = React.useState<SkippedMessageItem[]>([]);
  const [total, setTotal] = React.useState(0);
  const [totalPages, setTotalPages] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [counts, setCounts] = React.useState({
    all: 0,
    newsletter: 0,
    spam: 0,
    irrelevant: 0,
    needsReview: 0,
  });

  const [viewingEmail, setViewingEmail] = React.useState<SkippedMessageItem | null>(null);
  const [actionInProgress, setActionInProgress] = React.useState<{ id: string; action: string } | null>(null);
  const [feedback, setFeedback] = React.useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Sync external filter changes
  React.useEffect(() => {
    if (activeFilter && activeFilter !== filter) {
      setFilter(activeFilter);
      setPage(1);
    }
  }, [activeFilter, filter]);

  const loadSkipped = React.useCallback(async () => {
    if (!companyId) return;
    try {
      setLoading(true);
      const queryParams = new URLSearchParams({
        page: page.toString(),
        limit: limit.toString(),
        filter,
      });
      if (search.trim()) {
        queryParams.set('search', search.trim());
      }

      const res = await fetch(`/api/companies/${companyId}/automations/email/skipped?${queryParams.toString()}`, {
        cache: 'no-store',
      });
      const json = await res.json();
      if (json.success && json.data) {
        setItems(json.data.items || []);
        setTotal(json.data.total || 0);
        setTotalPages(json.data.totalPages || 1);
        if (json.data.counts) {
          setCounts(json.data.counts);
        }
      }
    } catch {
      // Non-critical fetch error
    } finally {
      setLoading(false);
    }
  }, [companyId, page, limit, filter, search]);

  React.useEffect(() => {
    loadSkipped();
  }, [loadSkipped]);

  const handleFilterSelect = (newFilter: 'ALL' | 'NEWSLETTER' | 'SPAM' | 'IRRELEVANT' | 'NEEDS_REVIEW') => {
    setFilter(newFilter);
    setPage(1);
    if (onFilterChange) onFilterChange(newFilter);
  };

  const handleAction = async (item: SkippedMessageItem, action: 'mark_relevant' | 'reprocess' | 'allowlist') => {
    try {
      setActionInProgress({ id: item.messageId, action });
      setFeedback(null);

      const res = await fetch(
        `/api/companies/${companyId}/automations/email/skipped/${encodeURIComponent(item.messageId)}/action`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action,
            senderEmail: item.sender,
          }),
        }
      );

      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || `Failed to perform ${action}`);
      }

      const actionLabels: Record<string, string> = {
        mark_relevant: 'Email marked as relevant inquiry',
        reprocess: `Reprocess completed with status: ${json.data?.result?.status || 'processed'}`,
        allowlist: `Sender ${item.sender} allowlisted successfully`,
      };

      setFeedback({ type: 'success', text: actionLabels[action] || 'Action completed successfully' });

      // Refresh list and parent stats
      await loadSkipped();
      if (onRefreshStats) onRefreshStats();

      // Update modal if currently viewing
      if (viewingEmail && viewingEmail.messageId === item.messageId) {
        if (action === 'mark_relevant') {
          setViewingEmail((prev) => (prev ? { ...prev, status: 'marked_relevant', classification: 'CUSTOMER_INQUIRY' } : null));
        } else if (action === 'reprocess') {
          setViewingEmail((prev) => (prev ? { ...prev, status: 'reprocessed' } : null));
        } else if (action === 'allowlist') {
          setViewingEmail((prev) => (prev ? { ...prev, allowlisted: true } : null));
        }
      }
    } catch (err) {
      setFeedback({ type: 'error', text: err instanceof Error ? err.message : 'Action failed' });
    } finally {
      setActionInProgress(null);
    }
  };

  const getClassificationBadge = (classification: string, status: string) => {
    if (status === 'reprocessed') {
      return (
        <Badge variant="outline" className="border-emerald-500/40 text-emerald-400 bg-emerald-950/30 text-[10px]">
          Reprocessed
        </Badge>
      );
    }
    if (status === 'marked_relevant' || classification === 'CUSTOMER_INQUIRY') {
      return (
        <Badge variant="outline" className="border-cyan-500/40 text-cyan-400 bg-cyan-950/30 text-[10px]">
          Marked Relevant
        </Badge>
      );
    }
    if (status === 'needs_review' || classification === 'NEEDS_REVIEW') {
      return (
        <Badge variant="outline" className="border-amber-500/40 text-amber-300 bg-amber-950/30 text-[10px]">
          Needs Review
        </Badge>
      );
    }
    if (classification === 'NEWSLETTER') {
      return (
        <Badge variant="outline" className="border-purple-500/40 text-purple-300 bg-purple-950/30 text-[10px]">
          Newsletter
        </Badge>
      );
    }
    if (classification === 'SPAM') {
      return (
        <Badge variant="outline" className="border-rose-500/40 text-rose-300 bg-rose-950/30 text-[10px]">
          Spam
        </Badge>
      );
    }
    return (
      <Badge variant="outline" className="border-slate-700 text-slate-300 bg-slate-900 text-[10px]">
        {classification || 'Irrelevant'}
      </Badge>
    );
  };

  return (
    <div id="skipped-messages-section" className="space-y-4 pt-2">
      {/* Header and Filter Tabs */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-white/[0.08] pb-4">
        <div>
          <h3 className="text-lg font-semibold text-white flex items-center gap-2">
            <Mail className="h-5 w-5 text-purple-400" />
            Skipped Messages (Advertisements Only)
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Displays genuine advertisements and promotional blasts skipped by automation. Customer questions, complaints, automated notices, and unfamiliar messages are always processed cleanly.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={loadSkipped}
            disabled={loading}
            className="text-xs border-white/[0.1] bg-white/[0.03] text-slate-300 hover:text-white"
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-1.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Feedback Alert */}
      {feedback && (
        <div
          className={`p-3 rounded-xl border text-xs flex items-center justify-between transition-all ${
            feedback.type === 'success'
              ? 'bg-emerald-950/40 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-950/40 border-rose-500/30 text-rose-300'
          }`}
        >
          <div className="flex items-center gap-2">
            {feedback.type === 'success' ? (
              <CheckCircle2 className="h-4 w-4 shrink-0" />
            ) : (
              <AlertTriangle className="h-4 w-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-slate-400 hover:text-white p-1"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Filter Tabs & Search Bar */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => handleFilterSelect('ALL')}
            className={`text-xs px-3 py-1.5 rounded-full font-medium transition-all ${
              filter === 'ALL'
                ? 'bg-purple-600/30 border border-purple-500/50 text-white shadow-sm'
                : 'text-slate-400 hover:text-slate-200 border border-transparent hover:bg-white/[0.04]'
            }`}
          >
            All Advertisements ({counts.all})
          </button>
          <button
            type="button"
            onClick={() => handleFilterSelect('IRRELEVANT')}
            className={`text-xs px-3 py-1.5 rounded-full font-medium transition-all ${
              filter === 'IRRELEVANT'
                ? 'bg-purple-600/30 border border-purple-500/50 text-purple-200 shadow-sm'
                : 'text-slate-400 hover:text-purple-200 border border-transparent hover:bg-white/[0.04]'
            }`}
          >
            Promotional ({counts.irrelevant})
          </button>
          <button
            type="button"
            onClick={() => handleFilterSelect('SPAM')}
            className={`text-xs px-3 py-1.5 rounded-full font-medium transition-all ${
              filter === 'SPAM'
                ? 'bg-rose-500/20 border border-rose-500/50 text-rose-200 shadow-sm'
                : 'text-slate-400 hover:text-rose-200 border border-transparent hover:bg-white/[0.04]'
            }`}
          >
            Spam Ads ({counts.spam})
          </button>
        </div>

        {/* Search */}
        <div className="relative w-full sm:w-64">
          <Search className="absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
          <Input
            type="text"
            placeholder="Search sender, subject..."
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            className="pl-8 h-8 text-xs bg-[#0c1222]/80 border-white/[0.08] text-white rounded-lg focus:border-purple-500"
          />
        </div>
      </div>

      {/* Messages Table Card */}
      <Card className="border border-white/[0.08] bg-[#0c1222]/80 backdrop-blur-xl rounded-2xl overflow-hidden shadow-xl">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.08] bg-white/[0.02] text-slate-400 font-medium">
                <th className="py-3 px-4">Sender</th>
                <th className="py-3 px-4">Email Subject &amp; Preview</th>
                <th className="py-3 px-4">Received</th>
                <th className="py-3 px-4">Processing Status</th>
                <th className="py-3 px-4">Reason for Skipping</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.04]">
              {loading && items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    <RefreshCw className="h-5 w-5 animate-spin mx-auto mb-2 text-purple-400" />
                    Loading skipped messages...
                  </td>
                </tr>
              ) : items.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-12 text-center text-slate-400">
                    <Shield className="h-8 w-8 mx-auto mb-2 text-slate-600" />
                    No skipped messages found matching the selected filter.
                  </td>
                </tr>
              ) : (
                items.map((item) => (
                  <tr
                    key={item.id}
                    className="hover:bg-white/[0.02] transition-colors group"
                  >
                    {/* Sender */}
                    <td className="py-3 px-4 max-w-[200px]">
                      <div className="font-medium text-white truncate flex items-center gap-1.5">
                        {item.senderName || item.sender}
                        {item.allowlisted && (
                          <span title="Allowlisted Sender">
                            <UserCheck className="h-3 w-3 text-emerald-400 shrink-0" />
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 font-mono truncate">{item.sender}</div>
                    </td>

                    {/* Subject & Snippet */}
                    <td className="py-3 px-4 max-w-[280px]">
                      <div className="font-medium text-slate-200 truncate">{item.subject}</div>
                      <div className="text-[11px] text-slate-500 truncate">{item.snippet || item.text}</div>
                    </td>

                    {/* Received */}
                    <td className="py-3 px-4 whitespace-nowrap text-slate-400">
                      <div className="flex items-center gap-1">
                        <Clock className="h-3 w-3 text-slate-500" />
                        {formatDate(item.receivedAt, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                      </div>
                    </td>

                    {/* Classification */}
                    <td className="py-3 px-4 whitespace-nowrap">
                      {getClassificationBadge(item.classification, item.status)}
                    </td>

                    {/* Confidence & Reason */}
                    <td className="py-3 px-4 max-w-[220px]">
                      <div className="flex items-center gap-2 mb-0.5">
                        {item.confidence !== undefined && (
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-white/[0.04] text-slate-300">
                            {Math.round(item.confidence * 100)}% conf
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-400 truncate" title={item.skipReason}>
                        {item.skipReason}
                      </div>
                    </td>

                    {/* Actions */}
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <div className="flex items-center justify-end gap-1.5">
                        {/* View Email Button */}
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setViewingEmail(item)}
                          className="h-7 px-2 text-xs text-slate-300 hover:text-white hover:bg-white/[0.06]"
                          title="View complete email content"
                        >
                          <Eye className="h-3.5 w-3.5 mr-1 text-cyan-400" />
                          View
                        </Button>

                        {/* Mark as Relevant */}
                        {item.status !== 'marked_relevant' && item.status !== 'reprocessed' && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={actionInProgress?.id === item.messageId}
                            onClick={() => handleAction(item, 'mark_relevant')}
                            className="h-7 px-2 text-xs text-cyan-300 hover:text-cyan-200 hover:bg-cyan-950/30"
                            title="Mark as relevant customer inquiry"
                          >
                            <CheckCircle2 className="h-3.5 w-3.5 mr-1" />
                            Relevant
                          </Button>
                        )}

                        {/* Reprocess */}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={actionInProgress?.id === item.messageId}
                          onClick={() => handleAction(item, 'reprocess')}
                          className="h-7 px-2 text-xs text-purple-300 hover:text-purple-200 hover:bg-purple-950/30"
                          title="Reprocess message through AI discovery and auto-reply pipeline"
                        >
                          <RotateCw
                            className={`h-3.5 w-3.5 mr-1 ${
                              actionInProgress?.id === item.messageId && actionInProgress.action === 'reprocess'
                                ? 'animate-spin'
                                : ''
                            }`}
                          />
                          Reprocess
                        </Button>

                        {/* Allowlist Sender */}
                        {!item.allowlisted && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={actionInProgress?.id === item.messageId}
                            onClick={() => handleAction(item, 'allowlist')}
                            className="h-7 px-2 text-xs text-emerald-300 hover:text-emerald-200 hover:bg-emerald-950/30"
                            title="Allowlist sender for future emails"
                          >
                            <UserCheck className="h-3.5 w-3.5 mr-1" />
                            Allowlist
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-white/[0.08] bg-white/[0.01] text-xs text-slate-400">
            <div>
              Showing page {page} of {totalPages} ({total} total messages)
            </div>
            <div className="flex items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="h-7 px-2 text-xs border-white/[0.1] bg-white/[0.02]"
              >
                <ChevronLeft className="h-3.5 w-3.5 mr-1" /> Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page >= totalPages || loading}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="h-7 px-2 text-xs border-white/[0.1] bg-white/[0.02]"
              >
                Next <ChevronRight className="h-3.5 w-3.5 ml-1" />
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Modal: View Full Email Content */}
      {viewingEmail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm animate-in fade-in duration-200">
          <div className="w-full max-w-2xl bg-[#0c1222] border border-white/[0.1] rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
            {/* Modal Header */}
            <div className="p-5 border-b border-white/[0.08] flex items-start justify-between gap-4 bg-white/[0.02]">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <h3 className="text-base font-semibold text-white">{viewingEmail.subject}</h3>
                  {getClassificationBadge(viewingEmail.classification, viewingEmail.status)}
                </div>
                <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span>
                    <strong>From:</strong> {viewingEmail.senderName} &lt;{viewingEmail.sender}&gt;
                  </span>
                  <span>
                    <strong>Date:</strong> {formatDate(viewingEmail.receivedAt)}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setViewingEmail(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg hover:bg-white/[0.05]"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="p-5 overflow-y-auto space-y-4 flex-1 text-xs">
              {/* Skip Reason & Confidence Callout */}
              <div className="p-3 rounded-xl bg-purple-950/30 border border-purple-500/20 text-purple-200 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[11px] text-purple-300 flex items-center gap-1.5">
                    <Sparkles className="h-3.5 w-3.5" /> Skip Reason & AI Evaluation
                  </span>
                  {viewingEmail.confidence !== undefined && (
                    <span className="font-mono text-[10px] bg-purple-900/60 px-2 py-0.5 rounded text-purple-200">
                      Confidence: {Math.round(viewingEmail.confidence * 100)}%
                    </span>
                  )}
                </div>
                <p className="text-xs leading-relaxed">{viewingEmail.skipReason}</p>
                {viewingEmail.reprocessedResult && (
                  <p className="text-[11px] text-emerald-300 pt-1">
                    Reprocess result: <strong>{viewingEmail.reprocessedResult}</strong> (at {formatDate(viewingEmail.reprocessedAt)})
                  </p>
                )}
              </div>

              {/* Full Email Body */}
              <div className="space-y-2">
                <label className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider block">
                  Email Content
                </label>
                <div className="p-4 rounded-xl bg-[#060913] border border-white/[0.06] text-slate-200 font-mono text-xs whitespace-pre-wrap leading-relaxed select-text max-h-[300px] overflow-y-auto">
                  {viewingEmail.text || viewingEmail.snippet || '(No body text)'}
                </div>
              </div>

              {/* Headers Accordion / Snippet */}
              {viewingEmail.headers && Object.keys(viewingEmail.headers).length > 0 && (
                <details className="text-[11px] text-slate-400 space-y-1">
                  <summary className="cursor-pointer text-slate-400 hover:text-slate-300 font-medium select-none">
                    View Raw Email Headers ({Object.keys(viewingEmail.headers).length} headers)
                  </summary>
                  <pre className="p-3 mt-1 rounded bg-[#060913] border border-white/[0.04] text-[10px] font-mono text-slate-400 overflow-x-auto max-h-32">
                    {JSON.stringify(viewingEmail.headers, null, 2)}
                  </pre>
                </details>
              )}
            </div>

            {/* Modal Actions Footer */}
            <div className="p-4 border-t border-white/[0.08] bg-white/[0.02] flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                {!viewingEmail.allowlisted && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={actionInProgress?.id === viewingEmail.messageId}
                    onClick={() => handleAction(viewingEmail, 'allowlist')}
                    className="text-xs border-white/[0.1] text-emerald-300 hover:text-emerald-200 hover:bg-emerald-950/30"
                  >
                    <UserCheck className="h-3.5 w-3.5 mr-1.5" />
                    Allowlist Sender
                  </Button>
                )}
                {viewingEmail.status !== 'marked_relevant' && viewingEmail.status !== 'reprocessed' && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={actionInProgress?.id === viewingEmail.messageId}
                    onClick={() => handleAction(viewingEmail, 'mark_relevant')}
                    className="text-xs border-cyan-500/30 text-cyan-300 hover:text-cyan-200 hover:bg-cyan-950/30"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5 mr-1.5" />
                    Mark as Relevant
                  </Button>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Button
                  variant="glow"
                  size="sm"
                  disabled={actionInProgress?.id === viewingEmail.messageId}
                  onClick={() => handleAction(viewingEmail, 'reprocess')}
                  className="text-xs"
                >
                  <RotateCw
                    className={`h-3.5 w-3.5 mr-1.5 ${
                      actionInProgress?.id === viewingEmail.messageId ? 'animate-spin' : ''
                    }`}
                  />
                  Reprocess Email
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setViewingEmail(null)}
                  className="text-xs text-slate-400 hover:text-white"
                >
                  Close
                </Button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
