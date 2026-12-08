import { AlertTriangle, CheckCircle2, Clock, XCircle, Bot, Zap, MessageSquare } from 'lucide-react';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';

export function ProblemSolution() {
  return (
    <section className="py-16 md:py-24 border-y border-white/[0.06] relative bg-[#070b16]/60 backdrop-blur-sm">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        
        {/* Section Header */}
        <div className="text-center max-w-3xl mx-auto space-y-4 mb-14 md:mb-16">
          <Badge variant="purple" className="px-3.5 py-1 text-xs shadow-sm">
            The Fundamental Agency Bottleneck
          </Badge>
          <h2 className="text-3xl sm:text-4xl font-bold tracking-tight text-white">
            Why IT Service Companies Lose Inbound Leads
          </h2>
          <p className="text-slate-400 text-sm sm:text-base leading-relaxed">
            When a prospective client reaches out after hours, delayed replies allow high-intent leads to look elsewhere. Here is how FillFlow streamlines inquiry intake and requirement capture.
          </p>
        </div>

        {/* Before vs After Grid */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8 items-stretch">
          
          {/* Old Manual Way */}
          <Card className="border border-rose-500/20 bg-[#0c101c]/80 p-6 sm:p-8 space-y-6 relative overflow-hidden rounded-2xl shadow-xl">
            <div className="absolute top-0 right-0 px-3.5 py-1.5 bg-rose-500/10 border-b border-l border-rose-500/20 text-rose-400 text-xs font-semibold rounded-bl-2xl flex items-center gap-1.5">
              <XCircle className="h-4 w-4" /> Traditional Manual Flow
            </div>

            <div className="space-y-4 pt-4">
              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-rose-500/10 text-rose-400 shrink-0 border border-rose-500/20">
                  <Clock className="h-4 w-4" />
                </div>
                <div>
                  <h4 className="font-semibold text-white text-sm sm:text-base">10:30 PM — Lead Reaches Out</h4>
                  <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                    Prospect sends &quot;Hi, we need a web portal + mobile app, what is the cost?&quot; on WhatsApp or email.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-amber-500/10 text-amber-400 shrink-0 border border-amber-500/20">
                  <AlertTriangle className="h-4 w-4" />
                </div>
                <div>
                  <h4 className="font-semibold text-white text-sm sm:text-base">9:30 AM Next Day — Delayed Reply</h4>
                  <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                    Sales representative sees the message 11 hours later: &quot;Hi, which location & budget?&quot;.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-rose-500/10 text-rose-400 shrink-0 border border-rose-500/20">
                  <XCircle className="h-4 w-4" />
                </div>
                <div>
                  <h4 className="font-semibold text-white text-sm sm:text-base">Lead Went Cold & Unqualified</h4>
                  <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                    The client has already contacted other agencies. Requirements notes are scattered and missing key details.
                  </p>
                </div>
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-rose-950/30 border border-rose-500/20 text-xs text-rose-300">
              <strong className="block mb-0.5 text-rose-200">Result:</strong> Lost deal, delayed sales cycles, and incomplete project specifications.
            </div>
          </Card>

          {/* New FillFlow Way */}
          <Card className="border border-purple-500/30 bg-[#0c1224]/85 p-6 sm:p-8 space-y-6 relative overflow-hidden shadow-[0_12px_40px_rgba(99,102,241,0.18)] rounded-2xl">
            <div className="absolute top-0 right-0 px-3.5 py-1.5 bg-emerald-500/10 border-b border-l border-emerald-500/30 text-emerald-400 text-xs font-semibold rounded-bl-2xl flex items-center gap-1.5">
              <CheckCircle2 className="h-4 w-4" /> FillFlow Flow
            </div>

            <div className="space-y-4 pt-4">
              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-indigo-500/15 text-indigo-400 shrink-0 border border-indigo-500/25">
                  <Bot className="h-4 w-4" />
                </div>
                <div>
                  <h4 className="font-semibold text-white text-sm sm:text-base">10:30 PM — Instant Automated Engagement</h4>
                  <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                    AI Agent immediately acknowledges the inquiry on WhatsApp or Gmail and initiates structured project discovery.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-purple-500/15 text-purple-400 shrink-0 border border-purple-500/25">
                  <Zap className="h-4 w-4" />
                </div>
                <div>
                  <h4 className="font-semibold text-white text-sm sm:text-base">10:35 PM — Scope & Budget Qualified</h4>
                  <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                    AI extracts technical stack requirements, timeline, budget expectations in INR, and core features interactively.
                  </p>
                </div>
              </div>

              <div className="flex items-start gap-3.5">
                <div className="p-2.5 rounded-xl bg-emerald-500/15 text-emerald-400 shrink-0 border border-emerald-500/25">
                  <CheckCircle2 className="h-4 w-4" />
                </div>
                <div>
                  <h4 className="font-semibold text-white text-sm sm:text-base">9:00 AM — Project Brief & Excel Ready</h4>
                  <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                    Your team opens the dashboard to find a complete structured Project Brief with Excel download available.
                  </p>
                </div>
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-emerald-950/30 border border-emerald-500/30 text-xs text-emerald-300 flex items-center justify-between">
              <div>
                <strong className="block text-emerald-200">Result:</strong> Qualified inquiry with structured project specifications ready for proposal.
              </div>
              <MessageSquare className="h-5 w-5 text-emerald-400 shrink-0" />
            </div>
          </Card>

        </div>
      </div>
    </section>
  );
}
