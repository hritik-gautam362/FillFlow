'use client';

import * as React from 'react';
import Link from 'next/link';
import { ArrowRight, Bot, CheckCircle2, Sparkles, FileText, FileSpreadsheet, ShieldCheck, Mail, MessageSquare } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card } from '@/components/ui/card';

export function Hero() {
  const [isAuthenticated, setIsAuthenticated] = React.useState(false);

  React.useEffect(() => {
    let active = true;
    fetch('/api/auth/me')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (active && json?.success && json?.data?.user) {
          setIsAuthenticated(true);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return (
    <section className="relative overflow-hidden pt-8 pb-16 md:pt-16 md:pb-24">
      {/* Ambient background glow mesh */}
      <div className="absolute top-0 left-1/4 -translate-x-1/2 w-[700px] h-[450px] bg-gradient-to-tr from-purple-600/20 via-indigo-600/15 to-transparent blur-[140px] pointer-events-none rounded-full" />
      <div className="absolute top-10 right-1/4 w-[600px] h-[400px] bg-gradient-to-bl from-cyan-500/15 via-blue-600/10 to-transparent blur-[130px] pointer-events-none rounded-full" />

      <div className="relative mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-center">
          
          {/* Left Column: Hero Text */}
          <div className="lg:col-span-7 space-y-6 text-left">
            {/* Pill Badge */}
            <div className="inline-flex items-center gap-2 rounded-full border border-purple-500/30 bg-purple-500/10 px-3.5 py-1.5 text-xs font-medium text-purple-200 backdrop-blur-xl shadow-sm">
              <Sparkles className="h-3.5 w-3.5 text-purple-400" />
              <span>AI Inbound Scoping & Lead Qualification</span>
              <span className="h-1 w-1 rounded-full bg-purple-400"></span>
              <span className="text-emerald-400 font-semibold">Multi-Channel Inbound</span>
            </div>

            {/* Main Headline */}
            <h1 className="text-4xl sm:text-5xl lg:text-[54px] font-extrabold tracking-tight text-white leading-[1.08]">
              Turn Messy Client Chats into{' '}
              <span className="bg-gradient-to-r from-indigo-300 via-purple-300 to-cyan-300 bg-clip-text text-transparent">
                Structured Project Briefs
              </span>{' '}
              Automatically.
            </h1>

            {/* Subtitle */}
            <p className="text-base sm:text-lg text-slate-300/90 max-w-xl font-normal leading-[1.65]">
              Never let a prospective lead go cold. FillFlow automatically triages inbound client inquiries across Gmail & WhatsApp, extracts budget and scope with contextual AI, and routes sensitive terms for human review.{' '}
              <span className="text-[#BCA6FF] font-medium">Powered by FillFlow AI 2.2.</span>
            </p>

            {/* Feature Pills Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-slate-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                <span>Event-Driven Gmail & WhatsApp Triage</span>
              </div>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-slate-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                <span>Auto-Extracted Scope, Budget & Tech Stack</span>
              </div>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-slate-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                <span>Approval Queue for Commercial Safeguards</span>
              </div>
              <div className="flex items-center gap-2.5 text-xs sm:text-sm text-slate-200">
                <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                <span>One-Click Excel / CSV Requirements Export</span>
              </div>
            </div>

            {/* Primary Action Button (Capsule Pill) - visible only when unauthenticated */}
            {!isAuthenticated && (
              <div className="flex items-center pt-3">
                <Link href="/signup">
                  <Button
                    variant="pill"
                    size="pill"
                    className="w-full sm:w-auto flex items-center justify-center gap-2.5 text-sm font-semibold bg-gradient-to-r from-[#6C44D9] via-[#9671F6] to-[#6C44D9] text-white border border-[#BCA6FF]/40 shadow-[0_0_28px_rgba(108,68,217,0.45)] hover:shadow-[0_0_36px_rgba(150,113,246,0.6)] hover:brightness-110 transition-all"
                  >
                    <Sparkles className="h-4 w-4 text-[#DDD0FF]" />
                    <span>Get Started Free</span>
                    <ArrowRight className="h-4 w-4 ml-0.5 text-[#DDD0FF]" />
                  </Button>
                </Link>
              </div>
            )}

            {/* Product Capabilities Breakdown */}
            <div className="pt-4 grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-white/[0.08]">
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-white font-semibold text-xs sm:text-sm">
                  <Mail className="h-4 w-4 text-indigo-400" />
                  <span>Real-Time Triage</span>
                </div>
                <p className="text-[11px] text-slate-400 leading-normal">Continuous inbound sync via Gmail OAuth & WhatsApp webhooks</p>
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-purple-300 font-semibold text-xs sm:text-sm">
                  <Bot className="h-4 w-4 text-purple-400" />
                  <span>AI Scoping</span>
                </div>
                <p className="text-[11px] text-slate-400 leading-normal">Contextual extraction of deliverables, tech stack and budgets</p>
              </div>
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-emerald-400 font-semibold text-xs sm:text-sm">
                  <ShieldCheck className="h-4 w-4 text-emerald-400" />
                  <span>Human Oversight</span>
                </div>
                <p className="text-[11px] text-slate-400 leading-normal">Approval queue prevents unauthorized commercial commitments</p>
              </div>
            </div>
          </div>

          {/* Right Column: Dynamic SaaS UI Showcase Preview Card (Direct Match to Screenshot) */}
          <div className="lg:col-span-5 relative">
            {/* Ambient card back glow */}
            <div className="absolute -inset-1 rounded-3xl bg-gradient-to-r from-purple-500/20 via-indigo-500/20 to-cyan-500/20 blur-xl opacity-60 -z-10" />

            <Card className="border border-white/10 bg-[#090e1c]/90 shadow-[0_20px_50px_rgba(0,0,0,0.7)] backdrop-blur-2xl rounded-2xl overflow-hidden">
              {/* Card Window Header */}
              <div className="flex items-center justify-between px-4 py-3 bg-[#060a14] border-b border-white/[0.08]">
                <div className="flex items-center gap-2">
                  <div className="h-2.5 w-2.5 rounded-full bg-red-500/80"></div>
                  <div className="h-2.5 w-2.5 rounded-full bg-amber-500/80"></div>
                  <div className="h-2.5 w-2.5 rounded-full bg-emerald-500/80"></div>
                  <span className="ml-2 text-xs font-medium text-slate-400">Live AI Transformation Engine</span>
                </div>
                <Badge variant="pro" className="py-0.5 px-2.5 text-[10px]">
                  Sample Demo
                </Badge>
              </div>

              <div className="p-4 sm:p-5 space-y-3.5">
                {/* Labeled Sample Customer Input */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-slate-300 font-medium text-[11px]">
                      <MessageSquare className="h-3.5 w-3.5 text-indigo-400" />
                      Sample Inbound Message (Demonstration)
                    </span>
                    <span className="text-emerald-400 font-mono text-[11px]">Inbound Received</span>
                  </div>
                  <div className="p-3 rounded-xl bg-[#060a15] border border-white/[0.06] text-xs text-slate-300 leading-relaxed font-mono">
                    &quot;Hi team, we need a web portal and mobile app for our field logistics team with live GPS and automated WhatsApp notifications. Target budget is ₹5,00,000 with launch in 8 to 10 weeks.&quot;
                  </div>
                </div>

                {/* Scoping Engine Active Pill */}
                <div className="flex items-center justify-center py-0.5">
                  <div className="flex items-center gap-2 px-3.5 py-1 rounded-full bg-indigo-950/60 border border-indigo-500/30 text-xs text-indigo-300 shadow-[0_0_12px_rgba(99,102,241,0.2)]">
                    <Bot className="h-3.5 w-3.5 text-indigo-400 animate-pulse" />
                    <span className="font-medium text-[11px]">AI Scoping Engine Active</span>
                  </div>
                </div>

                {/* Structured Output Card */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1.5 text-slate-300 font-medium text-[11px]">
                      <FileText className="h-3.5 w-3.5 text-purple-400" />
                      Structured Project Brief (Sample Output)
                    </span>
                    <span className="text-indigo-400 font-semibold text-[11px] flex items-center gap-1">
                      <FileSpreadsheet className="h-3.5 w-3.5" /> Ready for Excel
                    </span>
                  </div>

                  <div className="p-3.5 sm:p-4 rounded-xl bg-[#060a16] border border-indigo-500/30 space-y-3 text-xs shadow-inner">
                    <div className="flex items-center justify-between border-b border-white/[0.06] pb-2">
                      <span className="font-semibold text-white">Logistics Management Portal</span>
                      <Badge variant="success" className="text-[10px] py-0 px-2">Scored & Qualified</Badge>
                    </div>

                    <div className="grid grid-cols-2 gap-2 text-[11px]">
                      <div className="p-2 rounded-lg bg-[#0a0f1e] border border-white/[0.06]">
                        <span className="text-slate-400 block text-[10px]">Est. Budget Range</span>
                        <span className="font-semibold text-emerald-400">₹4,00,000 - ₹6,00,000</span>
                      </div>
                      <div className="p-2 rounded-lg bg-[#0a0f1e] border border-white/[0.06]">
                        <span className="text-slate-400 block text-[10px]">Timeline</span>
                        <span className="font-semibold text-white">8 - 10 Weeks</span>
                      </div>
                    </div>

                    <div className="space-y-1">
                      <span className="text-[10px] text-slate-400">Extracted Scope & Requirements:</span>
                      <div className="flex flex-wrap gap-1.5 pt-0.5">
                        <Badge variant="secondary" className="text-[10px] py-0 bg-slate-800/90 text-slate-300 border-white/5">React Native Mobile</Badge>
                        <Badge variant="secondary" className="text-[10px] py-0 bg-slate-800/90 text-slate-300 border-white/5">Next.js Admin Portal</Badge>
                        <Badge variant="secondary" className="text-[10px] py-0 bg-slate-800/90 text-slate-300 border-white/5">GPS Tracking</Badge>
                        <Badge variant="secondary" className="text-[10px] py-0 bg-slate-800/90 text-slate-300 border-white/5">WhatsApp Alerts</Badge>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Card Footer */}
                <div className="flex items-center justify-between text-xs text-slate-400 pt-1 border-t border-white/[0.06]">
                  <span className="flex items-center gap-1.5 text-slate-400 text-[11px]">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" /> Verified via Company Policy
                  </span>
                  <Link href="/dashboard" className="text-indigo-400 hover:text-indigo-300 hover:underline font-medium text-[11px] flex items-center gap-1">
                    View in Dashboard &rarr;
                  </Link>
                </div>
              </div>
            </Card>
          </div>

        </div>
      </div>
    </section>
  );
}
