'use client';

import * as React from 'react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { ShieldCheck, Clock } from 'lucide-react';

export type SendState = 'Draft' | 'Selected' | 'Edited' | 'Validated' | 'Sending' | 'Sent' | 'Failed';

interface AiApprovalQueueSectionProps {
  companyId: string;
}

/**
 * Temporarily disabled in active workflow per simplified automation specification.
 * All backend approval records, database structures, and API routes remain preserved.
 */
export function AiApprovalQueueSection({ companyId }: AiApprovalQueueSectionProps) {
  const [aiApprovalEnabled, setAiApprovalEnabled] = React.useState(false);

  React.useEffect(() => {
    if (!companyId) return;
    let cancelled = false;
    fetch(`/api/companies/${companyId}/automations/email/activation?t=${Date.now()}`, {
      cache: 'no-store',
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (!cancelled && json?.success && typeof json.data?.aiApprovalEnabled === 'boolean') {
          setAiApprovalEnabled(json.data.aiApprovalEnabled);
        }
      })
      .catch(() => {
        // Default false: AI Approval stays Coming Soon unless AI_APPROVAL_ENABLED=true
      });
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  if (!companyId) return null;

  return (
    <Card className="p-5 border border-white/[0.08] bg-[#0c1222]/85 backdrop-blur-xl rounded-2xl shadow-xl">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 border border-indigo-500/30 text-indigo-300">
            <ShieldCheck className="h-5 w-5" />
          </div>
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <h3 className="text-base font-semibold text-white">
                {aiApprovalEnabled ? 'AI Approval Queue' : 'AI Approval — Coming Soon'}
              </h3>
              <Badge
                variant="outline"
                className={`text-[10px] uppercase tracking-wider px-2 ${
                  aiApprovalEnabled
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                }`}
              >
                <Clock className="h-3 w-3 mr-1" />
                {aiApprovalEnabled ? 'Feature Flag Enabled' : 'Coming Soon'}
              </Badge>
            </div>
            <p className="text-xs text-slate-400 leading-relaxed max-w-2xl">
              {aiApprovalEnabled
                ? 'AI_APPROVAL_ENABLED is enabled for this environment. Approval records remain stored in PostgreSQL.'
                : 'AI Approval is temporarily unavailable in the simplified email automation workflow (AI_APPROVAL_ENABLED=false). Incoming non-advertisement emails are handled directly using your saved company information, while outbound pause, tenant isolation, and quota limits remain enforced.'}
            </p>
          </div>
        </div>
      </div>
    </Card>
  );
}
