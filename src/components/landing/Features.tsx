import { Mail, FileSpreadsheet, Cpu, Layers, BarChart3, ShieldCheck } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

export function Features() {
  const featureList = [
    {
      icon: Mail,
      title: 'Gmail & Google Workspace Native',
      description: 'Connect your company Gmail mailbox via OAuth. Real-time Pub/Sub push synchronization detects new customer inquiries without manual syncing.',
      badge: 'Email Automation',
    },
    {
      icon: Cpu,
      title: 'Contextual AI Scoping Engine',
      description: 'Powered by Gemini AI to classify customer intent, answer technical questions, and determine budget and timeline fit.',
      badge: 'Intent Triage',
    },
    {
      icon: ShieldCheck,
      title: 'Commercial Safety & Approval Queue',
      description: 'Deterministic permission rules prevent unauthorized contractual terms, guarantees, or discounts, routing sensitive requests to leadership.',
      badge: 'Safety Controls',
    },
    {
      icon: Layers,
      title: 'Requirement & Tech Stack Extractor',
      description: 'Automatically categorizes frontend, backend, database, third-party APIs, and security compliance requirements from customer emails.',
      badge: 'Auto Extraction',
    },
    {
      icon: FileSpreadsheet,
      title: 'One-Click Excel / CSV Export',
      description: 'Export all qualified leads, conversation histories, and technical specifications in clean tabular format ready for proposals.',
      badge: 'Excel Ready',
    },
    {
      icon: BarChart3,
      title: 'Agency Leadership Dashboard',
      description: 'Track conversion analytics, active conversations, qualified lead value, and quota consumption with real-time audit logs.',
      badge: 'Analytics',
    },
  ];

  return (
    <section className="py-16 md:py-24 bg-[#070b16]/70 border-t border-white/[0.06] relative">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        
        <div className="text-center max-w-3xl mx-auto space-y-4 mb-14 md:mb-16">
          <Badge variant="purple" className="px-3.5 py-1 text-xs shadow-sm">
            Purpose-Built Feature Suite
          </Badge>
          <h2 className="text-3xl sm:text-4xl font-bold tracking-tight text-white">
            Everything Small IT Companies Need to Scale Onboarding
          </h2>
          <p className="text-slate-400 text-sm sm:text-base leading-relaxed">
            No bloated enterprise features. Just clean, high-conversion AI requirement automation.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 sm:gap-8">
          {featureList.map((f, idx) => {
            const Icon = f.icon;
            return (
              <Card
                key={idx}
                className="p-6 space-y-4 border border-white/[0.08] bg-[#0c1222]/80 hover:bg-[#111a30]/90 hover:border-white/20 transition-all duration-200 hover:-translate-y-1 rounded-2xl shadow-xl shadow-black/30 group"
              >
                <div className="flex items-center justify-between">
                  <div className="p-3 rounded-xl bg-indigo-500/15 border border-indigo-500/25 text-indigo-400 group-hover:scale-105 transition-transform">
                    <Icon className="h-5 w-5" />
                  </div>
                  <Badge variant="secondary" className="text-[11px] py-0.5 px-2.5">
                    {f.badge}
                  </Badge>
                </div>
                <h3 className="text-base sm:text-lg font-semibold text-white tracking-tight">{f.title}</h3>
                <p className="text-xs text-slate-400 leading-relaxed">{f.description}</p>
              </Card>
            );
          })}
        </div>

      </div>
    </section>
  );
}
