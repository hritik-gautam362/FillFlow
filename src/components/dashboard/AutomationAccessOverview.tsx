'use client';

import * as React from 'react';
import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Globe,
  MessageSquare,
  Mail,
  Lock,
  CheckCircle2,
  AlertTriangle,
  ArrowRight,
  ShieldCheck,
  ExternalLink,
  Settings,
} from 'lucide-react';

export interface AutomationStatus {
  automationType: 'web' | 'whatsapp' | 'email';
  enabled: boolean;
  activatedAt: string | null;
  expiresAt: string | null;
}

export interface AutomationConnectionStatus {
  automationType: 'web' | 'whatsapp' | 'email';
  status: 'not_connected' | 'pending' | 'connected' | 'disconnected' | 'error';
  provider?: string | null;
  domain?: string | null;
  displayName?: string | null;
  readiness?: {
    companyInfoComplete: boolean;
    completedRequiredCount: number;
    applicableRequiredCount: number;
    effectiveAutomationActive: boolean;
    automationEnabledByCompany: boolean;
    gmailConnected: boolean;
    outboundPaused: boolean;
    connectionCutoffWarning?: string | null;
    dynamicHeadline: string;
  };
}

interface AutomationAccessOverviewProps {
  companyId: string;
}

export function AutomationAccessOverview({ companyId }: AutomationAccessOverviewProps) {
  const [automations, setAutomations] = React.useState<AutomationStatus[]>([
    { automationType: 'web', enabled: true, activatedAt: null, expiresAt: null },
    { automationType: 'whatsapp', enabled: false, activatedAt: null, expiresAt: null },
    { automationType: 'email', enabled: true, activatedAt: null, expiresAt: null },
  ]);
  const [connections, setConnections] = React.useState<Record<string, AutomationConnectionStatus>>({});
  const [loading, setLoading] = React.useState(true);

  const fetchOverview = React.useCallback(async () => {
    if (!companyId) return;
    try {
      // 1. Fetch access status
      const accessRes = await fetch(`/api/companies/${companyId}/automations`);
      if (accessRes.ok) {
        const json = await accessRes.json();
        if (json.success && Array.isArray(json.data)) {
          setAutomations(json.data);
        }
      }

      // 2. Fetch connection statuses
      const connMap: Record<string, AutomationConnectionStatus> = {};
      for (const type of ['web', 'whatsapp', 'email']) {
        try {
          const connRes = await fetch(`/api/companies/${companyId}/automations/${type}/connection`);
          if (connRes.ok) {
            const connJson = await connRes.json();
            if (connJson.success && connJson.data) {
              connMap[type] = connJson.data;
            }
          }
        } catch {
          // Channel connection unconfigured
        }
      }
      setConnections(connMap);
    } catch (err) {
      console.error('[AutomationAccessOverview] Fetch error:', err);
    } finally {
      setLoading(false);
    }
  }, [companyId]);

  React.useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const onUpdated = () => {
      fetchOverview();
    };
    window.addEventListener('fillflow:company-readiness-updated', onUpdated);
    return () => window.removeEventListener('fillflow:company-readiness-updated', onUpdated);
  }, [fetchOverview]);

  const moduleConfigs = [
    {
      type: 'web' as const,
      title: 'Web Automation',
      description: 'AI-driven requirement discovery chat widget & instant scoping for your prospective clients.',
      icon: Globe,
      color: 'text-indigo-400 border-indigo-500/20 bg-indigo-500/10',
      manageHref: '/dashboard/automations/web',
    },
    {
      type: 'whatsapp' as const,
      title: 'WhatsApp Automation',
      description: 'Meta WhatsApp Cloud API integration for 24/7 client discovery, qualification scoring & briefs.',
      icon: MessageSquare,
      color: 'text-emerald-400 border-emerald-500/20 bg-emerald-500/10',
      manageHref: '/dashboard/automations/whatsapp',
    },
    {
      type: 'email' as const,
      title: 'Email Automation',
      description: 'Autonomous inbound RFP and requirement parsing directly from prospective client email briefs.',
      icon: Mail,
      color: 'text-purple-400 border-purple-500/20 bg-purple-500/10',
      manageHref: '/dashboard/automations/email',
    },
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-4 w-4 text-indigo-400" />
          <h2 className="text-sm font-semibold text-white tracking-tight">Automation Channels</h2>
        </div>
        <span className="text-[11px] text-slate-400">Access & Connection Status</span>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {moduleConfigs.map((cfg) => {
          const status = automations.find((a) => a.automationType === cfg.type);
          const isAccessActive = status ? status.enabled : (cfg.type === 'web' || cfg.type === 'email');
          const connection = connections[cfg.type];
          const connStatus = connection?.status || 'not_connected';
          const isConnected = connStatus === 'connected';
          const Icon = cfg.icon;

          if (cfg.type === 'whatsapp') {
            return (
              <Card
                key={cfg.type}
                className="p-5 rounded-2xl border border-[#9671F6]/30 bg-[#0c1222]/85 backdrop-blur-xl shadow-[0_0_32px_rgba(108,68,217,0.14)] hover:border-[#9671F6]/50 transition-all duration-200 flex flex-col justify-between space-y-3"
              >
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="p-2 rounded-xl bg-[#6C44D9]/25 border border-[#9671F6]/35 text-[#BCA6FF] shrink-0">
                        <Icon className="h-4 w-4" />
                      </div>
                      <h3 className="text-sm font-semibold text-white truncate">
                        WhatsApp Automation
                      </h3>
                    </div>
                    <Badge
                      variant="outline"
                      className="border-[#BCA6FF]/60 bg-[#6C44D9]/35 text-[#DDD0FF] text-[10px] font-bold tracking-wider uppercase px-2 py-0.5 shrink-0"
                    >
                      COMING SOON
                    </Badge>
                  </div>

                  <p className="text-xs font-semibold text-[#DDD0FF]">
                    Your Conversations. Smarter Automation.
                  </p>

                  <p className="text-xs text-slate-300/90 leading-relaxed">
                    Bring your customer conversations to WhatsApp. We&apos;re preparing intelligent automation to help your business manage incoming enquiries, respond faster and handle customer interactions more efficiently — all powered by FillFlow AI 2.2.
                  </p>
                </div>
              </Card>
            );
          }

          return (
            <Card
              key={cfg.type}
              className={`p-5 rounded-2xl border transition-all duration-200 flex flex-col justify-between ${
                isAccessActive
                  ? 'border-white/[0.08] bg-[#0c1222]/85 shadow-xl shadow-black/25 hover:border-white/15 hover:-translate-y-0.5'
                  : 'border-white/[0.05] bg-[#080d1a]/60 opacity-80'
              }`}
            >
              <div>
                {/* Header: Icon + Badges */}
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div className={`p-2.5 rounded-xl border ${cfg.color} shadow-sm`}>
                    <Icon className="h-4 w-4" />
                  </div>

                  <div className="flex flex-col items-end gap-1.5">
                    {/* Access Status Badge */}
                    {loading ? (
                      <Badge variant="outline" className="text-[10px] animate-pulse">
                        Checking...
                      </Badge>
                    ) : isAccessActive ? (
                      <Badge variant="success" className="text-[10px] flex items-center gap-1 font-semibold py-0.5 px-2.5">
                        <CheckCircle2 className="h-3 w-3" /> ACTIVE
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[10px] flex items-center gap-1 text-slate-400 border-white/10 bg-slate-900/60 py-0.5 px-2.5">
                        <Lock className="h-3 w-3 text-amber-400" /> LOCKED
                      </Badge>
                    )}

                    {/* Connection Status Badge (Only shown if access is active) */}
                    {isAccessActive && !loading && (
                      <div>
                        {connStatus === 'connected' ? (
                          <span className="text-[10px] text-emerald-300 font-medium flex items-center gap-1 bg-emerald-950/50 border border-emerald-500/25 px-2.5 py-0.5 rounded-full shadow-sm">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse" />
                            Connected
                          </span>
                        ) : connStatus === 'pending' ? (
                          <span className="text-[10px] text-sky-300 font-medium flex items-center gap-1 bg-sky-950/50 border border-sky-500/25 px-2.5 py-0.5 rounded-full shadow-sm">
                            <span className="h-1.5 w-1.5 rounded-full bg-sky-400 animate-pulse" />
                            Pending Setup
                          </span>
                        ) : connStatus === 'disconnected' ? (
                          <span className="text-[10px] text-slate-400 font-medium flex items-center gap-1 bg-slate-900/60 border border-white/10 px-2.5 py-0.5 rounded-full">
                            Disconnected
                          </span>
                        ) : connStatus === 'error' ? (
                          <span className="text-[10px] text-rose-300 font-medium flex items-center gap-1 bg-rose-950/50 border border-rose-500/25 px-2.5 py-0.5 rounded-full">
                            <AlertTriangle className="h-3 w-3" /> Error
                          </span>
                        ) : (
                          <span className="text-[10px] text-amber-300 font-medium flex items-center gap-1 bg-amber-950/50 border border-amber-500/25 px-2.5 py-0.5 rounded-full">
                            ⚠️ Not connected
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Automation Info */}
                <div className="space-y-1.5 mb-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-semibold text-white flex items-center gap-1.5">
                      {cfg.title}
                    </h3>
                    {cfg.type === 'email' && (
                      <span className="text-[10px] font-medium text-purple-300 bg-purple-950/50 border border-purple-500/30 px-2 py-0.5 rounded-full">
                        {connection?.provider ? (connection.provider.toLowerCase() === 'google' ? 'Google' : 'Mailgun') : 'Google / Mailgun'}
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-400 leading-relaxed min-h-[36px]">
                    {cfg.description}
                  </p>
                  {cfg.type === 'email' && connection?.displayName && (
                    <div className="text-[11px] text-purple-300 font-mono pt-1 truncate">
                      Sender: {connection.displayName}
                    </div>
                  )}
                  {cfg.type === 'email' && connection?.readiness && (
                    <div
                      className={`text-[11px] pt-1 font-medium ${
                        connection.readiness.effectiveAutomationActive
                          ? 'text-emerald-300'
                          : !connection.readiness.companyInfoComplete
                            ? 'text-amber-300'
                            : 'text-indigo-300'
                      }`}
                    >
                      {connection.readiness.effectiveAutomationActive
                        ? 'Automation ON'
                        : connection.readiness.connectionCutoffWarning
                          ? 'OFF — Missing connectedAt Cutoff (Fail Closed)'
                          : !connection.readiness.companyInfoComplete
                            ? `${connection.readiness.completedRequiredCount}/${connection.readiness.applicableRequiredCount} sections — complete info to activate`
                            : connection.readiness.outboundPaused
                              ? 'OFF — Outbound Paused'
                              : connection.readiness.gmailConnected
                                ? 'OFF — Ready to Enable'
                                : 'OFF — Connect Gmail'}
                    </div>
                  )}
                </div>
              </div>

              {/* Single Clear Primary Action */}
              <div className="pt-3 border-t border-white/[0.08]">
                {isAccessActive ? (
                  <Link href={cfg.manageHref} className="block w-full">
                    {isConnected ? (
                      <Button
                        variant="outline"
                        size="sm"
                        className="w-full text-xs flex items-center justify-center gap-1.5 border-white/10 bg-white/[0.04] hover:bg-white/[0.08] rounded-xl"
                      >
                        <Settings className="h-3.5 w-3.5 text-indigo-400" />
                        <span>Manage {cfg.title.replace(' Automation', '')}</span>
                      </Button>
                    ) : (
                      <Button
                        variant="glow"
                        size="sm"
                        className="w-full text-xs flex items-center justify-center gap-1.5 rounded-xl shadow-md"
                      >
                        <span>Connect {cfg.title.replace(' Automation', '')}</span>
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </Link>
                ) : (
                  <div className="flex items-center justify-between text-xs py-1">
                    <span className="text-slate-500 flex items-center gap-1.5">
                      <Lock className="h-3.5 w-3.5 text-slate-500" />
                      Not activated
                    </span>
                    <Link
                      href="mailto:support@fillflow.io?subject=Request%20Automation%20Activation"
                      className="text-indigo-400 hover:text-indigo-300 font-medium flex items-center gap-1 text-[11px]"
                    >
                      Contact Admin <ExternalLink className="h-3 w-3" />
                    </Link>
                  </div>
                )}
              </div>
            </Card>
          );
        })}
      </div>
    </div>
  );
}
