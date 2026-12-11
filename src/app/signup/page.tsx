'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Building2,
  User,
  Mail,
  Lock,
  ArrowRight,
  AlertCircle,
  Eye,
  EyeOff,
  RefreshCw,
  ChevronDown,
  Sparkles,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import { Logo } from '@/components/ui/Logo';

export default function SignupPage() {
  const router = useRouter();
  const [name, setName] = React.useState('');
  const [companyName, setCompanyName] = React.useState('');
  const [industry, setIndustry] = React.useState('Software Consulting');
  const [teamSize, setTeamSize] = React.useState('1-10');
  const [email, setEmail] = React.useState('');
  const [password, setPassword] = React.useState('');
  const [showPassword, setShowPassword] = React.useState(false);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const res = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          companyName,
          industry,
          teamSize,
          email,
          password,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to create workspace account.');
      }

      // Redirect immediately to company onboarding wizard
      router.push('/onboarding');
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

  return (
    <div className="min-h-screen bg-[#060913] text-slate-100 flex flex-col lg:grid lg:grid-cols-12 relative overflow-x-clip selection:bg-purple-500 selection:text-white">
      {/* ========================================================= */}
      {/* LEFT SECTION: Branding & Immersive Visual Experience      */}
      {/* ========================================================= */}
      <div className="relative hidden lg:flex lg:col-span-5 flex-col justify-between p-8 xl:p-12 overflow-hidden m-3 lg:m-4 rounded-3xl bg-gradient-to-br from-[#060814] via-[#090d22] to-[#0c102a] border border-white/[0.08] shadow-[0_20px_60px_rgba(0,0,0,0.8)]">
        {/* Luminous flowing neon ribbons & waves background */}
        <div className="absolute inset-0 pointer-events-none overflow-hidden">
          {/* Ambient background glows */}
          <div className="absolute -top-32 -left-32 w-[550px] h-[550px] bg-gradient-to-br from-purple-600/25 via-indigo-600/15 to-transparent rounded-full blur-[100px]" />
          <div className="absolute -bottom-40 -right-20 w-[600px] h-[600px] bg-gradient-to-tl from-cyan-500/20 via-blue-600/15 to-transparent rounded-full blur-[110px]" />
          <div className="absolute top-1/2 left-1/3 -translate-y-1/2 w-[400px] h-[400px] bg-gradient-to-tr from-pink-600/15 via-purple-600/10 to-transparent rounded-full blur-[90px]" />

          {/* SVG Wave Ribbons matching reference visual identity */}
          <svg
            className="absolute inset-0 w-full h-full object-cover opacity-90"
            viewBox="0 0 700 800"
            fill="none"
            preserveAspectRatio="none"
          >
            <defs>
              <linearGradient id="signup_ribbon_main" x1="0%" y1="100%" x2="100%" y2="0%">
                <stop offset="0%" stopColor="#06b6d4" stopOpacity="0.95" />
                <stop offset="30%" stopColor="#3b82f6" stopOpacity="0.9" />
                <stop offset="65%" stopColor="#8b5cf6" stopOpacity="0.95" />
                <stop offset="100%" stopColor="#ec4899" stopOpacity="0.9" />
              </linearGradient>

              <linearGradient id="signup_ribbon_secondary" x1="100%" y1="100%" x2="0%" y2="0%">
                <stop offset="0%" stopColor="#7c3aed" stopOpacity="0.85" />
                <stop offset="45%" stopColor="#d946ef" stopOpacity="0.9" />
                <stop offset="100%" stopColor="#06b6d4" stopOpacity="0.8" />
              </linearGradient>

              <linearGradient id="signup_cyan_glow" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#38bdf8" />
                <stop offset="100%" stopColor="#818cf8" />
              </linearGradient>

              <filter id="signup_blur_glow" x="-20%" y="-20%" width="140%" height="140%">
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
              fill="url(#signup_ribbon_main)"
              opacity="0.25"
              filter="url(#signup_blur_glow)"
            />

            {/* Primary thick ribbon curve */}
            <path
              d="M-60 480 C 110 510, 210 270, 380 320 C 520 360, 590 200, 760 130"
              stroke="url(#signup_ribbon_main)"
              strokeWidth="56"
              strokeLinecap="round"
              fill="none"
              className="opacity-90 drop-shadow-[0_0_30px_rgba(139,92,246,0.7)]"
            />

            {/* Secondary ribbon curve */}
            <path
              d="M-40 540 C 130 570, 230 310, 400 365 C 540 410, 610 180, 760 160"
              stroke="url(#signup_ribbon_secondary)"
              strokeWidth="32"
              strokeLinecap="round"
              fill="none"
              className="opacity-95 drop-shadow-[0_0_22px_rgba(236,72,153,0.75)]"
            />

            {/* Electric cyan dynamic thin edge */}
            <path
              d="M-30 440 C 110 470, 210 240, 370 290 C 510 330, 580 150, 760 100"
              stroke="url(#signup_cyan_glow)"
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

          {/* Twinkling star particles */}
          <div className="absolute top-1/4 right-1/4 w-1.5 h-1.5 rounded-full bg-white shadow-[0_0_10px_2px_rgba(255,255,255,0.9)] animate-pulse" />
          <div className="absolute top-20 left-1/3 w-2 h-2 rounded-full bg-cyan-300 shadow-[0_0_12px_3px_rgba(6,182,212,0.8)] animate-pulse" />
          <div className="absolute bottom-1/3 right-1/3 w-1.5 h-1.5 rounded-full bg-purple-300 shadow-[0_0_8px_2px_rgba(168,85,247,0.8)] animate-pulse" />
          <div className="absolute bottom-24 left-1/4 w-2 h-2 rounded-full bg-pink-300 shadow-[0_0_10px_2px_rgba(236,72,153,0.8)]" />

          {/* Top-right floating frosted sphere */}
          <div className="absolute -top-12 -right-12 w-52 h-52 rounded-full bg-gradient-to-bl from-white/[0.14] via-purple-900/35 to-transparent backdrop-blur-2xl border border-white/20 shadow-[0_20px_50px_rgba(0,0,0,0.5)] pointer-events-none" />

          {/* Bottom-right floating frosted sphere */}
          <div className="absolute -bottom-16 -right-10 w-64 h-64 rounded-full bg-gradient-to-tl from-white/[0.12] via-indigo-900/30 to-cyan-900/20 backdrop-blur-2xl border border-white/20 shadow-[0_20px_50px_rgba(0,0,0,0.5)] pointer-events-none" />
        </div>

        {/* Central Frosted Glass Showcase Sphere */}
        <div className="relative z-10 my-auto mx-auto max-w-[420px] w-full aspect-square rounded-full p-8 sm:p-10 flex flex-col justify-center bg-gradient-to-br from-white/[0.10] via-[#0e142c]/80 to-[#080d20]/90 backdrop-blur-3xl border border-white/20 shadow-[0_30px_70px_rgba(0,0,0,0.75),inset_0_1px_2px_rgba(255,255,255,0.4)] overflow-hidden transition-all duration-300 hover:scale-[1.01]">
          {/* Subtle perimeter ring highlight */}
          <div className="absolute -inset-[1px] rounded-full bg-gradient-to-tr from-purple-500/30 via-transparent to-cyan-400/30 -z-10 pointer-events-none" />

          {/* FillFlow Logo */}
          <div className="mb-6">
            <Logo variant="full" size="md" href="/" />
          </div>

          {/* Headline */}
          <h1 className="text-2xl xl:text-3xl font-extrabold text-white tracking-tight leading-[1.15]">
            Scale your agency <br />
            with FillFlow.
          </h1>

          {/* Supporting Description */}
          <p className="mt-3 text-slate-300/90 text-xs sm:text-sm leading-relaxed max-w-xs font-normal">
            Bring your clients, automated workflows, and team operations into one unified workspace.
          </p>
          <p className="mt-2 text-[11px] font-mono text-[#BCA6FF]">
            Powered by FillFlow AI 2.2
          </p>

          {/* Highlights */}
          <div className="mt-5 space-y-2 pt-3 border-t border-white/[0.08]">
            <div className="flex items-center gap-2 text-[11px] text-slate-200">
              <Zap className="h-3.5 w-3.5 text-cyan-400 shrink-0" />
              <span>Admin-governed multi-channel integrations</span>
            </div>
            <div className="flex items-center gap-2 text-[11px] text-slate-200">
              <ShieldCheck className="h-3.5 w-3.5 text-purple-400 shrink-0" />
              <span>Enterprise role & client separation</span>
            </div>
          </div>
        </div>

        {/* Bottom micro branding watermark */}
        <div className="relative z-10 flex items-center justify-between text-[11px] text-slate-400 font-mono pt-4 border-t border-white/[0.06]">
          <span>FillFlow Workspace Setup</span>
          <span className="flex items-center gap-1">
            <Sparkles className="h-3 w-3 text-cyan-400" /> B2B Suite v2.4
          </span>
        </div>
      </div>

      {/* ========================================================= */}
      {/* RIGHT SECTION: Registration Form Panel                    */}
      {/* ========================================================= */}
      <div className="flex-1 lg:col-span-7 flex flex-col justify-center items-center px-4 sm:px-8 lg:px-10 py-10 lg:py-8 relative z-10 w-full max-w-2xl mx-auto">
        {/* Subtle ambient light glow for right section */}
        <div className="absolute top-1/4 left-1/2 -translate-x-1/2 w-[450px] h-[350px] bg-gradient-to-tr from-purple-600/10 via-indigo-600/10 to-transparent blur-[120px] pointer-events-none rounded-full" />

        {/* Form Header */}
        <div className="w-full max-w-lg text-center mb-6 relative z-10">
          {/* Mobile logo on screens where left section is hidden */}
          <div className="flex justify-center mb-6 lg:hidden">
            <Logo variant="full" size="md" href="/" />
          </div>

          <h2 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Create your company workspace
          </h2>
          <p className="mt-2 text-xs sm:text-sm text-slate-400">
            Already have an account?{' '}
            <Link
              href="/login"
              className="font-medium text-purple-400 hover:text-purple-300 hover:underline transition-colors"
            >
              Sign in
            </Link>
          </p>
        </div>

        {/* Form Card Container */}
        <div className="w-full max-w-lg rounded-2xl sm:rounded-3xl border border-white/[0.08] bg-[#0c1222]/85 backdrop-blur-2xl p-6 sm:p-8 shadow-[0_20px_50px_rgba(0,0,0,0.7)] relative overflow-hidden z-10">
          {/* Top subtle highlight border */}
          <div className="absolute top-0 inset-x-0 h-[1px] bg-gradient-to-r from-transparent via-purple-500/40 to-transparent pointer-events-none" />

          {/* Error Message */}
          {error && (
            <div className="mb-5 p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2.5 animate-in fade-in duration-200">
              <AlertCircle className="h-4 w-4 shrink-0 text-rose-400" />
              <span>{error}</span>
            </div>
          )}

          <form className="space-y-4" onSubmit={handleSubmit}>
            {/* Company / Agency Name */}
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Company / Agency Name
              </label>
              <div className="relative">
                <Building2 className="absolute left-3.5 top-3 h-4 w-4 text-slate-500 pointer-events-none" />
                <Input
                  type="text"
                  required
                  placeholder="Acme Digital Agency"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  className="pl-10 h-11 bg-[#060a16] border-white/10 text-white placeholder:text-slate-600 focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] rounded-xl transition-all"
                />
              </div>
            </div>

            {/* Industry & Team Size Dropdowns */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Industry
                </label>
                <div className="relative">
                  <select
                    value={industry}
                    onChange={(e) => setIndustry(e.target.value)}
                    className="w-full h-11 appearance-none rounded-xl border border-white/10 bg-[#060a16] pl-3.5 pr-9 text-xs text-slate-200 focus:outline-none focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] cursor-pointer transition-all"
                  >
                    <option value="Software Consulting" className="bg-[#0c1222] text-white">Software Consulting</option>
                    <option value="Web & Mobile Dev" className="bg-[#0c1222] text-white">Web & Mobile Dev</option>
                    <option value="Design & Product" className="bg-[#0c1222] text-white">Design & Product</option>
                    <option value="IT Services" className="bg-[#0c1222] text-white">IT Services</option>
                  </select>
                  <ChevronDown className="absolute right-3 top-3.5 h-4 w-4 text-slate-400 pointer-events-none" />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Team Size
                </label>
                <div className="relative">
                  <select
                    value={teamSize}
                    onChange={(e) => setTeamSize(e.target.value)}
                    className="w-full h-11 appearance-none rounded-xl border border-white/10 bg-[#060a16] pl-3.5 pr-9 text-xs text-slate-200 focus:outline-none focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] cursor-pointer transition-all"
                  >
                    <option value="1-10" className="bg-[#0c1222] text-white">1-10 members</option>
                    <option value="11-50" className="bg-[#0c1222] text-white">11-50 members</option>
                    <option value="51-200" className="bg-[#0c1222] text-white">51-200 members</option>
                    <option value="200+" className="bg-[#0c1222] text-white">200+ members</option>
                  </select>
                  <ChevronDown className="absolute right-3 top-3.5 h-4 w-4 text-slate-400 pointer-events-none" />
                </div>
              </div>
            </div>

            {/* Your Full Name */}
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Your Full Name
              </label>
              <div className="relative">
                <User className="absolute left-3.5 top-3 h-4 w-4 text-slate-500 pointer-events-none" />
                <Input
                  type="text"
                  required
                  placeholder="Sarah Connor"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="pl-10 h-11 bg-[#060a16] border-white/10 text-white placeholder:text-slate-600 focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] rounded-xl transition-all"
                />
              </div>
            </div>

            {/* Work Email */}
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Work Email
              </label>
              <div className="relative">
                <Mail className="absolute left-3.5 top-3 h-4 w-4 text-slate-500 pointer-events-none" />
                <Input
                  type="email"
                  required
                  placeholder="sarah@agency.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="pl-10 h-11 bg-[#060a16] border-white/10 text-white placeholder:text-slate-600 focus:border-purple-500/60 focus:ring-2 focus:ring-purple-500/20 focus:shadow-[0_0_15px_rgba(168,85,247,0.25)] rounded-xl transition-all"
                />
              </div>
            </div>

            {/* Password with Visibility Toggle */}
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                Password
              </label>
              <div className="relative">
                <Lock className="absolute left-3.5 top-3 h-4 w-4 text-slate-500 pointer-events-none" />
                <Input
                  type={showPassword ? 'text' : 'password'}
                  required
                  placeholder="At least 6 characters"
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
            </div>

            {/* Create Workspace Button */}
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
                    Creating Workspace...
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5">
                    Create Workspace <ArrowRight className="h-3.5 w-3.5" />
                  </span>
                )}
              </Button>
            </div>

            {/* Informational Status Panel */}
            <div className="mt-4 p-3.5 rounded-xl border border-white/[0.08] bg-[#070b16]/90 text-[11px] text-slate-400 space-y-1.5">
              <div className="flex items-center gap-2 text-indigo-400 font-medium">
                <span className="relative flex h-2 w-2">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-indigo-400 opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-indigo-500"></span>
                </span>
                <ShieldCheck className="h-3.5 w-3.5" /> Admin-authorized integration security
              </div>
              <p className="text-slate-400/90 leading-relaxed pl-4">
                Gmail, Web Chat, and WhatsApp integrations are protected and activated by your platform administrator.
              </p>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}
