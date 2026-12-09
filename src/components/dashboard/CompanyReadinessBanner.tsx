'use client';

import * as React from 'react';
import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  CheckCircle2,
  AlertTriangle,
  MinusCircle,
  ArrowRight,
  ShieldCheck,
  Mail,
  Sparkles,
} from 'lucide-react';
import type {
  CompanyAutomationReadiness,
  CompanySectionKey,
  CompanySectionStatus,
} from '@/lib/services/companyProfileCompletionService';

interface CompanyReadinessBannerProps {
  companyId: string;
  variant?: 'dashboard' | 'email' | 'settings';
  onReadinessLoaded?: (readiness: CompanyAutomationReadiness) => void;
  onAddKnowledgeCategory?: (category: string) => void;
}

export function notifyCompanyReadinessUpdated(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event('fillflow:company-readiness-updated'));
  }
}

export function CompanyReadinessBanner({
  companyId,
  variant = 'dashboard',
  onReadinessLoaded,
  onAddKnowledgeCategory,
}: CompanyReadinessBannerProps) {
  const [readiness, setReadiness] = React.useState<CompanyAutomationReadiness | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [updatingKey, setUpdatingKey] = React.useState<string | null>(null);
  const [errorMsg, setErrorMsg] = React.useState<string | null>(null);

  const fetchReadiness = React.useCallback(async () => {
    if (!companyId) return;
    try {
      const res = await fetch(
        `/api/companies/${companyId}/automations/email/activation?t=${Date.now()}`,
        { cache: 'no-store' }
      );
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.data) {
          const data = json.data as CompanyAutomationReadiness;
          setReadiness(data);
          onReadinessLoaded?.(data);
        }
      }
    } catch {
      // Non-blocking UI fetch failure
    } finally {
      setLoading(false);
    }
  }, [companyId, onReadinessLoaded]);

  React.useEffect(() => {
    fetchReadiness();
  }, [fetchReadiness]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const handler = () => {
      fetchReadiness();
    };
    window.addEventListener('fillflow:company-readiness-updated', handler);
    return () => window.removeEventListener('fillflow:company-readiness-updated', handler);
  }, [fetchReadiness]);

  const handleToggleNotApplicable = async (section: CompanySectionStatus) => {
    if (!readiness || !section.canMarkNotApplicable) return;
    try {
      setUpdatingKey(section.key);
      setErrorMsg(null);
      const current = new Set<CompanySectionKey>(readiness.notApplicableSections || []);
      if (section.status === 'not_applicable') {
        current.delete(section.key);
      } else {
        current.add(section.key);
      }

      const res = await fetch(`/api/companies/${companyId}/automations/email/activation`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notApplicableSections: Array.from(current),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Failed to update section applicability.');
      }
      setReadiness(json.data as CompanyAutomationReadiness);
      onReadinessLoaded?.(json.data as CompanyAutomationReadiness);
      notifyCompanyReadinessUpdated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update applicability.');
    } finally {
      setUpdatingKey(null);
    }
  };

  const handleToggleActivation = async (enabled: boolean) => {
    try {
      setUpdatingKey('__activation__');
      setErrorMsg(null);
      const res = await fetch(`/api/companies/${companyId}/automations/email/activation`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Failed to update email automation.');
      }
      setReadiness(json.data as CompanyAutomationReadiness);
      onReadinessLoaded?.(json.data as CompanyAutomationReadiness);
      notifyCompanyReadinessUpdated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to update activation status.');
    } finally {
      setUpdatingKey(null);
    }
  };

  if (loading || !readiness) {
    return null;
  }

  const getSectionActionHref = (section: CompanySectionStatus): string => {
    if (section.key === 'companyDetails' || section.key === 'supportInformation') {
      return '/dashboard/settings';
    }
    return `/dashboard?addKnowledge=${encodeURIComponent(section.recommendedCategory)}#ai-control-center`;
  };

  return (
    <Card
      className={`p-5 rounded-2xl border backdrop-blur-xl space-y-4 ${
        readiness.effectiveAutomationActive
          ? 'border-emerald-500/25 bg-emerald-950/10'
          : !readiness.companyInfoComplete
            ? 'border-amber-500/30 bg-amber-950/10'
            : 'border-indigo-500/25 bg-[#0c1222]/90'
      }`}
    >
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {readiness.effectiveAutomationActive ? (
              <ShieldCheck className="h-4 w-4 text-emerald-400 shrink-0" />
            ) : !readiness.companyInfoComplete ? (
              <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0" />
            ) : (
              <Sparkles className="h-4 w-4 text-indigo-400 shrink-0" />
            )}
            <h2 className="text-sm font-semibold text-white">
              {readiness.dynamicHeadline}
            </h2>
            <Badge
              variant="outline"
              className={`text-[10px] ${
                readiness.effectiveAutomationActive
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                  : !readiness.companyInfoComplete
                    ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                    : readiness.outboundPaused
                      ? 'border-rose-500/30 bg-rose-500/10 text-rose-300'
                      : 'border-indigo-500/30 bg-indigo-500/10 text-indigo-300'
              }`}
            >
              {readiness.completedRequiredCount}/{readiness.applicableRequiredCount} Required Sections Completed (
              {readiness.completionPercentage}%)
            </Badge>
          </div>
          <p className="text-xs text-slate-300">{readiness.dynamicMessage}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!readiness.companyInfoComplete && !readiness.onboardingCompleted && (
            <Link href="/onboarding">
              <Button size="sm" variant="glow" className="text-xs rounded-xl">
                Continue Setup Wizard <ArrowRight className="h-3.5 w-3.5 ml-1" />
              </Button>
            </Link>
          )}

          {readiness.companyInfoComplete && !readiness.channelConnected && variant !== 'email' && (
            <Link href="/dashboard/automations/email">
              <Button size="sm" variant="glow" className="text-xs rounded-xl">
                <Mail className="h-3.5 w-3.5 mr-1.5" />
                Connect Gmail
              </Button>
            </Link>
          )}

          {readiness.canEnableAutomation && (
            <Button
              type="button"
              size="sm"
              disabled={updatingKey === '__activation__'}
              onClick={() => handleToggleActivation(!readiness.automationEnabledByCompany)}
              variant={readiness.automationEnabledByCompany ? 'outline' : 'glow'}
              className={`text-xs rounded-xl ${
                readiness.automationEnabledByCompany
                  ? 'border-rose-500/30 text-rose-300 hover:bg-rose-500/10'
                  : ''
              }`}
            >
              {updatingKey === '__activation__'
                ? 'Updating...'
                : readiness.automationEnabledByCompany
                  ? 'Disable Email Automation'
                  : 'Enable Email Automation'}
            </Button>
          )}
        </div>
      </div>

      {readiness.connectionCutoffWarning && (
        <div className="p-3 rounded-xl bg-amber-500/15 border border-amber-500/40 text-amber-200 text-xs flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold text-amber-100">Gmail Connection Timestamp Warning (Fail-Closed)</p>
            <p className="text-amber-200/90 mt-0.5">{readiness.connectionCutoffWarning}</p>
          </div>
        </div>
      )}

      {/* Progress Bar */}
      <div className="w-full h-1.5 rounded-full bg-slate-800/80 overflow-hidden">
        <div
          className={`h-full transition-all duration-300 rounded-full ${
            readiness.companyInfoComplete ? 'bg-emerald-500' : 'bg-amber-500'
          }`}
          style={{ width: `${readiness.completionPercentage}%` }}
        />
      </div>

      {errorMsg && (
        <div className="p-2.5 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs">
          {errorMsg}
        </div>
      )}

      {/* 6 Dynamic Database-Driven Sections */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
        {readiness.sections.map((section) => {
          const isComplete = section.status === 'completed';
          const isNA = section.status === 'not_applicable';

          return (
            <div
              key={section.key}
              className={`p-3 rounded-xl border text-xs flex flex-col justify-between gap-2 ${
                isComplete
                  ? 'border-emerald-500/20 bg-emerald-950/10'
                  : isNA
                    ? 'border-slate-800 bg-slate-950/40 opacity-80'
                    : 'border-amber-500/30 bg-amber-950/15'
              }`}
            >
              <div className="space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-semibold text-white">
                    {isComplete ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400 shrink-0" />
                    ) : isNA ? (
                      <MinusCircle className="h-3.5 w-3.5 text-slate-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-400 shrink-0" />
                    )}
                    <span>{section.label}</span>
                  </div>
                  <Badge
                    variant="outline"
                    className={`text-[10px] py-0 px-1.5 ${
                      isComplete
                        ? 'border-emerald-500/30 text-emerald-300'
                        : isNA
                          ? 'border-slate-700 text-slate-400'
                          : 'border-amber-500/30 text-amber-300'
                    }`}
                  >
                    {isComplete ? 'Completed' : isNA ? 'Not Applicable' : 'Missing'}
                  </Badge>
                </div>
                <p className="text-[11px] text-slate-400 leading-snug">{section.summary}</p>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                {!isComplete && !isNA && (
                  onAddKnowledgeCategory &&
                  section.key !== 'companyDetails' &&
                  section.key !== 'supportInformation' ? (
                    <button
                      type="button"
                      onClick={() => onAddKnowledgeCategory(section.recommendedCategory)}
                      className="text-[11px] font-medium text-amber-300 hover:text-amber-200 underline underline-offset-2"
                    >
                      Add {section.label} →
                    </button>
                  ) : (
                    <Link
                      href={getSectionActionHref(section)}
                      className="text-[11px] font-medium text-amber-300 hover:text-amber-200 underline underline-offset-2"
                    >
                      {section.key === 'companyDetails' || section.key === 'supportInformation'
                        ? variant === 'settings'
                          ? 'Edit below ↓'
                          : 'Complete in Settings →'
                        : `Add ${section.label} →`}
                    </Link>
                  )
                )}

                {isComplete && (
                  <span className="text-[10px] text-emerald-400/80">Saved in dataset</span>
                )}

                {section.canMarkNotApplicable && (
                  <button
                    type="button"
                    disabled={updatingKey === section.key}
                    onClick={() => handleToggleNotApplicable(section)}
                    className="text-[10px] text-slate-400 hover:text-white underline underline-offset-2 ml-auto disabled:opacity-50"
                  >
                    {updatingKey === section.key
                      ? 'Saving...'
                      : isNA
                        ? 'Mark required'
                        : isComplete
                          ? ''
                          : 'Not applicable'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
