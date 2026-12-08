import Link from 'next/link';
import { ArrowRight, Bot, Sparkles, Zap } from 'lucide-react';
import { Button } from '@/components/ui/button';

export function CTASection() {
  return (
    <section className="py-20 md:py-28 relative overflow-hidden">
      {/* Ambient glowing radial lights */}
      <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[700px] h-[350px] bg-gradient-to-r from-purple-600/20 via-indigo-600/25 to-cyan-500/15 blur-[120px] pointer-events-none rounded-full" />

      <div className="relative mx-auto max-w-5xl px-4 sm:px-6 lg:px-8">
        <div className="rounded-3xl border border-white/10 bg-[#090f1d]/85 backdrop-blur-2xl p-8 sm:p-14 text-center space-y-6 shadow-[0_20px_50px_rgba(0,0,0,0.6)] relative overflow-hidden">
          <div className="absolute top-0 inset-x-0 h-[1px] bg-gradient-to-r from-transparent via-purple-500/40 to-transparent" />
          
          <div className="inline-flex items-center gap-2 rounded-full border border-purple-500/30 bg-purple-500/10 px-4 py-1.5 text-xs text-purple-300 shadow-sm">
            <Bot className="h-4 w-4 text-purple-400" />
            <span>Ready to Automate Inbound Requirement Collection?</span>
          </div>

          <h2 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold text-white tracking-tight max-w-3xl mx-auto leading-tight">
            Capture and Structure Inbound Client Inquiries Automatically.
          </h2>

          <p className="text-slate-300/90 text-sm sm:text-base max-w-2xl mx-auto leading-relaxed">
            Connect your Gmail or WhatsApp to start extracting project scopes, timelines, and budgets into structured briefs.
          </p>

          <div className="flex flex-col sm:flex-row items-center justify-center gap-4 pt-4">
            <Link href="/signup">
              <Button variant="pill" size="pill" className="w-full sm:w-auto flex items-center justify-center gap-2 text-sm px-8 shadow-[0_0_24px_rgba(139,92,246,0.4)]">
                <Sparkles className="h-4 w-4" />
                <span>Get Started Free</span>
                <ArrowRight className="h-4 w-4" />
              </Button>
            </Link>

            <Link href="/dashboard">
              <Button variant="outline" size="pill" className="w-full sm:w-auto flex items-center justify-center gap-2 border-slate-700/80 bg-[#0c1222]/80 text-slate-200 hover:bg-[#141e36] hover:text-white px-8">
                <Zap className="h-4 w-4 text-amber-400" />
                <span>Open Agency Dashboard</span>
              </Button>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
