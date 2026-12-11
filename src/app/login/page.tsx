'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Mail,
  Lock,
  ArrowRight,
  AlertCircle,
  Eye,
  EyeOff,
  RefreshCw,
  CheckCircle2,
  X,
} from 'lucide-react';
import { Logo } from '@/components/ui/Logo';

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Forgot password modal state
  const [showForgotPassword, setShowForgotPassword] = React.useState(false);
  const [forgotEmail, setForgotEmail] = React.useState('');
  const [forgotSubmitted, setForgotSubmitted] = React.useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Invalid credentials.');
      }

      if (data.data?.user?.role === 'platform_admin') {
        router.push('/admin/companies');
      } else if (data.data?.company?.onboardingCompleted === false) {
        router.push('/onboarding');
      } else {
        router.push('/dashboard');
      }
    } catch (err: unknown) {
      if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('An unexpected error occurred.');
      }
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPasswordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setForgotSubmitted(true);
  };

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex flex-col lg:grid lg:grid-cols-2 relative overflow-x-clip selection:bg-purple-500 selection:text-white">
      {/* LEFT PANEL: Branding & Visual Experience */}
      <div className="relative hidden lg:flex flex-col justify-between p-8 xl:p-12 overflow-hidden m-3 lg:m-4 rounded-3xl bg-gradient-to-br from-[#060814] via-[#090d22] to-[#0c102a] border border-white/[0.08] shadow-[0_20px_60px_rgba(0,0,0,0.8)]">
        {/* Luminous flowing neon ribbons & waves background */}
        <div className="absolute inset-0 pointer-events-none overflow-hidden">
          {/* Ambient background glows */}
          <div className="absolute -top-32 -left-32 w-[550px] h-[550px] bg-gradient-to-br from-purple-600/25 via-indigo-600/15 to-transparent rounded-full blur-[100px]" />
          <div className="absolute -bottom-40 -right-20 w-[600px] h-[600px] bg-gradient-to-tl from-cyan-500/20 via-blue-600/15 to-transparent rounded-full blur-[110px]" />
          <div className="absolute top-1/2 left-1/3 -translate-y-1/2 w-[400px] h-[400px] bg-gradient-to-tr from-pink-600/15 via-purple-600/10 to-transparent rounded-full blur-[90px]" />

          {/* SVG Wave Ribbons matching reference */}
          <svg
            className="absolute inset-0 w-full h-full object-cover opacity-90"
            viewBox="0 0 700 800"
            fill="none"
            preserveAspectRatio="none"
          >
            <defs>
              <linearGradient id="neon_ribbon_main" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#06b6d4" stopOpacity="0.95" />
                <stop offset="30%" stopColor="#3b82f6" stopOpacity="0.9" />
                <stop offset="65%" stopColor="#8b5cf6" stopOpacity="0.95" />
                <stop offset="100%" stopColor="#ec4899" stopOpacity="0.9" />
              </linearGradient>

              <linearGradient id="neon_ribbon_secondary" x1="100%" y1="100%" x2="0%" y2="0%">
                <stop offset="0%" stopColor="#7c3aed" stopOpacity="0.85" />
                <stop offset="45%" stopColor="#d946ef" stopOpacity="0.9" />
                <stop offset="100%" stopColor="#06b6d4" stopOpacity="0.8" />
              </linearGradient>

              <linearGradient id="neon_cyan_glow" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#38bdf8" />
                <stop offset="100%" stopColor="#818cf8" />
              </linearGradient>

              <filter id="svg_blur_glow" x="-20%" y="-20%" width="140%" height="140%">
                <feGaussianBlur stdDeviation="16" result="blur" />
                <feMerge>
                  <feMergeNode in="blur" />
                  <feMergeNode in="SourceGraphic" />
                </feMerge>
              </filter>
            </defs>

            {/* Deep glow layer */}
            <path
              d="M-50 520 C 120 540, 220 320, 380 370 C 520 410, 580 230, 750 170 L 750 850 L -50 850 Z"
              fill="url(#neon_ribbon_main)"
              opacity="0.25"
              filter="url(#svg_blur_glow)"
            />

            {/* Primary thick ribbon curve */}
            <path
              d="M-60 480 C 110 510, 210 270, 380 320 C 520 360, 590 200, 760 130"
              stroke="url(#neon_ribbon_main)"
              strokeWidth="56"
              strokeLinecap="round"
              fill="none"
              className="opacity-90 drop-shadow-[0_0_30px_rgba(139,92,246,0.7)]"
            />

            {/* Secondary ribbon curve */}
            <path
              d="M-40 540 C 130 570, 230 310, 400 365 C 540 410, 610 180, 760 160"
              stroke="url(#neon_ribbon_secondary)"
              strokeWidth="32"
              strokeLinecap="round"
              fill="none"
              className="opacity-95 drop-shadow-[0_0_22px_rgba(236,72,153,0.75)]"
            />

            {/* Electric cyan dynamic thin edge */}
            <path
              d="M-30 440 C 110 470, 210 240, 370 290 C 510 330, 580 150, 760 100"
              stroke="url(#neon_cyan_glow)"
              strokeWidth="10"
              strokeLinecap="round"
              fill="none"
              className="opacity-85 drop-shadow-[0_0_15px_rgba(6,182,212,0.9)]"
            />

            {/* Dotted starlight path */}
            <path
              d="M-20 500 C 120 530, 220 290, 390 340 C 530 380, 600 170, 760 120"
              stroke="#ffffff"
              strokeWidth="3.5"
              strokeDasharray="4 16"
              strokeLinecap="round"
              fill="none"
              className="opacity-60"
            />
          </svg>

          {/* Twinkling star particle dots */}
          <div className="absolute top-1/4 right-1/4 w-1.5 h-1.5 rounded-full bg-white shadow-[0_0_10px_2px_rgba(255,255,255,0.9)] animate-pulse" />
          <div className="absolute top-20 left-1/3 w-2 h-2 rounded-full bg-cyan-300 shadow-[0_0_12px_3px_rgba(6,182,212,0.8)] animate-pulse" />
          <div className="absolute bottom-1/3 right-1/3 w-1.5 h-1.5 rounded-full bg-purple-300 shadow-[0_0_8px_2px_rgba(168,85,247,0.8)] animate-pulse" />
          <div className="absolute bottom-24 left-1/4 w-2 h-2 rounded-full bg-pink-300 shadow-[0_0_10px_2px_rgba(236,72,153,0.8)]" />
          <div className="absolute top-1/2 right-12 w-1 h-1 rounded-full bg-cyan-200 shadow-[0_0_8px_2px_rgba(56,189,248,0.8)] animate-ping" style={{ animationDuration: '4s' }} />

          {/* Secondary top-right floating frosted glass sphere */}
          <div className="absolute -top-12 -right-12 w-52 h-52 rounded-full bg-gradient-to-bl from-white/[0.14] via-purple-900/35 to-transparent backdrop-blur-2xl border border-white/20 shadow-[0_20px_50px_rgba(0,0,0,0.5)] pointer-events-none" />

          {/* Tertiary bottom-right floating frosted glass sphere */}
          <div className="absolute -bottom-16 -right-10 w-64 h-64 rounded-full bg-gradient-to-tl from-white/[0.12] via-indigo-900/30 to-cyan-900/20 backdrop-blur-2xl border border-white/20 shadow-[0_20px_50px_rgba(0,0,0,0.5)] pointer-events-none" />

          {/* Bottom-left subtle orb */}
          <div className="absolute -bottom-16 -left-16 w-52 h-52 rounded-full bg-gradient-to-tr from-cyan-500/15 via-purple-500/10 to-transparent backdrop-blur-2xl border border-cyan-400/20 pointer-events-none" />
        </div>

        {/* Central Frosted Glass Showcase Sphere */}
        <div className="relative z-10 my-auto mx-auto max-w-[420px] w-full aspect-square rounded-full p-8 sm:p-12 flex flex-col justify-center bg-gradient-to-br from-white/[0.10] via-[#0e142c]/80 to-[#080d20]/90 backdrop-blur-3xl border border-white/20 shadow-[0_30px_70px_rgba(0,0,0,0.75),inset_0_1px_2px_rgba(255,255,255,0.4)] overflow-hidden transition-all duration-300 hover:scale-[1.01]">
          {/* Subtle perimeter ring highlight */}
          <div className="absolute -inset-[1px] rounded-full bg-gradient-to-tr from-purple-500/30 via-transparent to-cyan-400/30 -z-10 pointer-events-none" />

          {/* FillFlow Logo */}
          <div className="mb-6">
            <Logo variant="full" size="md" href="/" />
          </div>

          {/* Headline */}
          <h1 className="text-3xl xl:text-4xl font-extrabold text-white tracking-tight leading-[1.15]">
            Streamline <br />
            your workflow.
          </h1>

          {/* Supporting Description */}
          <p className="mt-4 text-slate-300/90 text-xs sm:text-sm leading-relaxed max-w-xs font-normal">
            Bring your agency&apos;s operations into one beautiful workspace.
          </p>
        </div>

        {/* Bottom micro branding watermark */}
        <div className="relative z-10 flex items-center justify-between text-[11px] text-slate-400 font-mono pt-4 border-t border-white/[0.06]">
          <span>FillFlow B2B Platform</span>
          <span className="text-[#BCA6FF]">Powered by FillFlow AI 2.2</span>
        </div>
      </div>

      {/* RIGHT PANEL: Authentication Form */}
      <div className="flex-1 flex flex-col justify-center items-center px-4 sm:px-8 lg:px-12 py-10 relative z-10 w-full max-w-xl mx-auto">
        {/* Subtle ambient light glow for right section */}
        <div className="absolute top-1/3 left-1/2 -translate-x-1/2 w-[400px] h-[300px] bg-gradient-to-tr from-purple-600/10 via-indigo-600/10 to-transparent blur-[100px] pointer-events-none rounded-full" />

        <div className="w-full max-w-[420px] text-center mb-6 relative z-10">
          {/* Mobile logo on screens where left section is hidden */}
          <div className="flex justify-center mb-6 lg:hidden">
            <Logo variant="full" size="md" href="/" />
          </div>

          <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Sign in to your company
          </h2>
          <p className="mt-2 text-xs sm:text-sm text-slate-400">
            New agency?{' '}
            <Link
              href="/signup"
              className="font-medium text-purple-400 hover:text-purple-300 hover:underline transition-colors"
            >
              Create a workspace
            </Link>
          </p>
        </div>

        {/* Form Card Container */}
        <div className="w-full max-w-[420px] rounded-2xl sm:rounded-3xl border border-white/[0.08] bg-[#0c1222]/85 backdrop-blur-2xl p-6 sm:p-8 shadow-[0_20px_50px_rgba(0,0,0,0.7)] relative overflow-hidden z-10">
          {/* Top subtle highlight border */}
          <div className="absolute top-0 inset-x-0 h-[1px] bg-gradient-to-r from-transparent via-purple-500/40 to-transparent pointer-events-none" />

          {error && (
            <div className="mb-5 p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2.5">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          <form className="space-y-4" onSubmit={handleSubmit}>
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Email Address
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-3 h-4 w-4 text-slate-500" />
                <Input
                  type="email"
                  required
                  placeholder="admin@agency.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="pl-10 h-11 bg-[#060a16] border-white/10 text-white placeholder:text-slate-600 focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] rounded-xl transition-all"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3.5 top-3 h-4 w-4 text-slate-500" />
                <Input
                  type={showPassword ? 'text' : 'password'}
                  required
                  placeholder="Your password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="pl-10 pr-10 h-11 bg-[#060a16] border-white/10 text-white placeholder:text-slate-600 focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] rounded-xl transition-all"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3.5 top-3 text-slate-400 hover:text-white transition-colors"
                  tabIndex={-1}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                </button>
              </div>

              {/* Forgot password link */}
              <div className="flex justify-end pt-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setShowForgotPassword(true);
                    setForgotSubmitted(false);
                    setForgotEmail(email);
                  }}
                  className="text-xs text-indigo-400 hover:text-indigo-300 hover:underline transition-colors"
                >
                  Forgot password?
                </button>
              </div>
            </div>

            {/* Submit button */}
            <div className="pt-2">
              <Button
                type="submit"
                variant="glow"
                className="w-full h-11 flex items-center justify-center gap-2 rounded-xl text-xs font-semibold shadow-lg shadow-purple-600/30 transition-all duration-200"
                disabled={loading}
              >
                {loading ? (
                  <span className="flex items-center gap-2">
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    Signing in...
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5">
                    Sign In <ArrowRight className="h-3.5 w-3.5" />
                  </span>
                )}
              </Button>
            </div>
          </form>
        </div>
      </div>

      {/* Forgot Password Modal */}
      {showForgotPassword && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#050814]/80 backdrop-blur-md animate-in fade-in duration-200">
          <div className="relative w-full max-w-md rounded-2xl border border-white/[0.08] bg-[#0c1222] p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between border-b border-white/[0.08] pb-3">
              <h3 className="text-base font-bold text-white">Reset your password</h3>
              <button
                type="button"
                onClick={() => setShowForgotPassword(false)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {forgotSubmitted ? (
              <div className="space-y-4 py-2">
                <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs flex items-center gap-2.5">
                  <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0" />
                  <span>
                    If an active account exists for <strong>{forgotEmail}</strong>, instructions to reset your password have been dispatched.
                  </span>
                </div>
                <div className="flex justify-end pt-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setShowForgotPassword(false)}
                    className="rounded-full text-xs"
                  >
                    Close
                  </Button>
                </div>
              </div>
            ) : (
              <form onSubmit={handleForgotPasswordSubmit} className="space-y-4">
                <p className="text-xs text-slate-400">
                  Enter your registered agency email address and we will provide password recovery guidance.
                </p>
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Email Address
                  </label>
                  <Input
                    type="email"
                    required
                    placeholder="admin@agency.com"
                    value={forgotEmail}
                    onChange={(e) => setForgotEmail(e.target.value)}
                    className="bg-[#060a16] border-white/10 text-white rounded-xl text-xs h-10"
                  />
                </div>
                <div className="flex items-center justify-end gap-2.5 pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowForgotPassword(false)}
                    className="text-xs rounded-full text-slate-400 hover:text-white"
                  >
                    Cancel
                  </Button>
                  <Button
                    type="submit"
                    variant="glow"
                    size="sm"
                    className="text-xs rounded-full px-4"
                  >
                    Send Recovery Link
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
