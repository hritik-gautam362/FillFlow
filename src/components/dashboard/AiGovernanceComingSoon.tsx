'use client';

import * as React from 'react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Sliders, ShieldCheck, Lock, Sparkles } from 'lucide-react';

const GOVERNANCE_FEATURES = [
  {
    title: 'AI Control Center',
    description:
      'Your central command hub. Manage AI access, autonomy and automation controls while keeping every important decision in your hands.',
    icon: Sliders,
  },
  {
    title: 'AI Approval',
    description:
      'Stay in control of important decisions. Review sensitive AI-generated responses and approve critical actions before execution.',
    icon: ShieldCheck,
  },
  {
    title: 'Permission Matrix',
    description:
      'Set clear boundaries for your AI. Define what it can access, understand, answer and execute across your company.',
    icon: Lock,
  },
] as const;

export function AiGovernanceComingSoon() {
  return (
    <Card className="p-5 sm:p-6 border border-[#9671F6]/30 bg-[#0c1222]/85 backdrop-blur-xl rounded-2xl shadow-[0_0_50px_rgba(108,68,217,0.16)] space-y-5">
      <div className="flex flex-col items-start gap-2.5">
        <Badge
          variant="outline"
          className="border-[#BCA6FF]/60 bg-[#6C44D9]/35 text-[#DDD0FF] text-[11px] font-bold tracking-widest uppercase px-3 py-1 shadow-[0_0_20px_rgba(150,113,246,0.4)]"
        >
          <Sparkles className="h-3 w-3 mr-1.5 text-[#DDD0FF]" />
          COMING SOON
        </Badge>
        <h2 className="text-xl sm:text-2xl font-bold tracking-tight bg-gradient-to-r from-[#DDD0FF] via-[#BCA6FF] to-[#9671F6] bg-clip-text text-transparent">
          Your AI. Your Rules. Your Control.
        </h2>
        <p className="text-xs sm:text-sm text-[#BCA6FF]/85 max-w-3xl leading-relaxed">
          Meet your future AI command hub. Take control of how AI works across your company, manage its permissions and stay in charge of every important decision. Powerful automation, with you always in control.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5">
        {GOVERNANCE_FEATURES.map((feature) => {
          const Icon = feature.icon;
          return (
            <div
              key={feature.title}
              className="p-4 rounded-xl border border-[#9671F6]/20 bg-[#4B2E83]/15 backdrop-blur-md flex flex-col justify-between gap-2.5 hover:border-[#9671F6]/45 hover:bg-[#4B2E83]/25 hover:shadow-[0_0_24px_rgba(108,68,217,0.18)] transition-all"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <div className="p-1.5 rounded-lg bg-[#6C44D9]/25 border border-[#9671F6]/35 shrink-0">
                      <Icon className="h-4 w-4 text-[#BCA6FF]" />
                    </div>
                    <h3 className="text-sm font-semibold text-white truncate">
                      {feature.title}
                    </h3>
                  </div>
                  <Badge
                    variant="outline"
                    className="border-[#9671F6]/35 bg-[#6C44D9]/20 text-[#DDD0FF] text-[10px] shrink-0"
                  >
                    Coming Soon
                  </Badge>
                </div>
                <p className="text-xs text-slate-300/90 leading-relaxed">
                  {feature.description}
                </p>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
