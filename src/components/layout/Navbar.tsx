'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import {
  LayoutDashboard,
  Settings,
  Shield,
  LogOut,
  Sparkles,
  ChevronDown,
  Layers,
  Menu,
  X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Logo } from '@/components/ui/Logo';

interface UserProfile {
  id: string;
  name: string;
  email: string;
  role: string;
}

interface CompanyProfile {
  id: string;
  name: string;
}

export function Navbar() {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = React.useState<UserProfile | null>(null);
  const [company, setCompany] = React.useState<CompanyProfile | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [automationsMenuOpen, setAutomationsMenuOpen] = React.useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = React.useState(false);
  const [isScrolled, setIsScrolled] = React.useState(false);

  React.useEffect(() => {
    const handleScroll = () => {
      setIsScrolled(window.scrollY > 15);
    };
    handleScroll();
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  React.useEffect(() => {
    let isMounted = true;
    async function checkAuth() {
      try {
        const res = await fetch('/api/auth/me');
        if (res.ok) {
          const json = await res.json();
          if (isMounted && json.success && json.data) {
            setUser(json.data.user);
            setCompany(json.data.company);
          }
        }
      } catch {
        // Not logged in or network error
      } finally {
        if (isMounted) setLoading(false);
      }
    }
    checkAuth();
    return () => {
      isMounted = false;
    };
  }, []);

  const handleLogout = async () => {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
      setUser(null);
      setCompany(null);
      router.push('/login');
    } catch (err) {
      console.error('Logout error:', err);
    }
  };

  const isPlatformAdmin = user?.role === 'platform_admin';
  const userInitials = user?.name
    ? user.name
        .split(' ')
        .filter(Boolean)
        .map((n) => n[0])
        .join('')
        .slice(0, 2)
        .toUpperCase()
    : 'PF';

  return (
    <header className="sticky top-0 z-50 w-full pt-2.5 pb-2 sm:pt-3 sm:pb-2.5 px-3 sm:px-6 pointer-events-none transition-all duration-300">
      <div
        className={`pointer-events-auto mx-auto max-w-[1075px] rounded-full border relative transition-all duration-300 ${
          isScrolled
            ? 'border-white/15 bg-[#090e1d]/95 backdrop-blur-2xl shadow-[0_16px_45px_rgba(0,0,0,0.8)]'
            : 'border-white/10 bg-[#090e1d]/85 backdrop-blur-2xl shadow-[0_10px_35px_rgba(0,0,0,0.6)]'
        }`}
      >
        {/* Subtle dual-color ambient border glow: purple on left, cyan on right */}
        <div
          className={`absolute -inset-[1px] rounded-full bg-gradient-to-r from-purple-500/25 via-transparent to-cyan-400/25 -z-10 pointer-events-none transition-opacity duration-300 ${
            isScrolled ? 'opacity-100' : 'opacity-80'
          }`}
        />

        <div className="flex h-14 items-center justify-between px-3 sm:px-5">
          {/* Brand Logo & Company Scope */}
          <div className="flex items-center gap-2">
            <Logo
              variant="full"
              size="sm"
              href="/"
              companyName={company?.name}
              subtitle="B2B AI Discovery & Onboarding"
            />
          </div>

          {/* Primary Navigation Links (Center Capsule Tabs) */}
          <nav className="hidden md:flex items-center gap-1.5 text-xs">
            <Link
              href="/dashboard"
              className={`px-3.5 py-1.5 rounded-full flex items-center gap-1.5 transition-all duration-200 ${
                pathname === '/dashboard'
                  ? 'bg-[#18233a] text-white font-medium border border-indigo-500/30 shadow-[0_0_14px_rgba(99,102,241,0.25)]'
                  : 'text-slate-300 hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              <LayoutDashboard className="h-3.5 w-3.5 text-indigo-400" />
              <span>Dashboard</span>
            </Link>

            {/* Automations Dropdown */}
            <div className="relative">
              <button
                onClick={() => setAutomationsMenuOpen(!automationsMenuOpen)}
                className={`px-3.5 py-1.5 rounded-full flex items-center gap-1.5 transition-all duration-200 cursor-pointer ${
                  pathname.startsWith('/dashboard/automations')
                    ? 'bg-[#18233a] text-white font-medium border border-cyan-500/30 shadow-[0_0_14px_rgba(6,182,212,0.2)]'
                    : 'text-slate-300 hover:text-white hover:bg-white/[0.06]'
                }`}
              >
                <Layers className="h-3.5 w-3.5 text-cyan-400" />
                <span>Automations</span>
                <ChevronDown className={`h-3 w-3 text-slate-400 transition-transform ${automationsMenuOpen ? 'rotate-180' : ''}`} />
              </button>

              {automationsMenuOpen && (
                <div
                  className="absolute left-1/2 -translate-x-1/2 mt-2 w-56 rounded-2xl border border-white/10 bg-[#0c1224]/95 backdrop-blur-2xl shadow-2xl py-1.5 z-50 overflow-hidden"
                  onMouseLeave={() => setAutomationsMenuOpen(false)}
                >
                  <Link
                    href="/dashboard/automations/email"
                    onClick={() => setAutomationsMenuOpen(false)}
                    className="block px-4 py-2.5 text-xs text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                  >
                    <div className="font-semibold text-white flex items-center gap-1.5">
                      <span className="h-1.5 w-1.5 rounded-full bg-purple-400" />
                      Email Automation
                    </div>
                    <div className="text-[10px] text-slate-400 pl-3">Inbound Gmail & Workspace triage</div>
                  </Link>
                  <Link
                    href="/dashboard/automations/whatsapp"
                    onClick={() => setAutomationsMenuOpen(false)}
                    className="block px-4 py-2.5 text-xs text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                  >
                    <div className="font-semibold text-white flex items-center gap-1.5">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                      WhatsApp Automation
                    </div>
                    <div className="text-[10px] text-slate-400 pl-3">Meta Cloud API discovery</div>
                  </Link>
                  <Link
                    href="/dashboard/automations/web"
                    onClick={() => setAutomationsMenuOpen(false)}
                    className="block px-4 py-2.5 text-xs text-slate-300 hover:bg-white/[0.06] hover:text-white transition-colors"
                  >
                    <div className="font-semibold text-white flex items-center gap-1.5">
                      <span className="h-1.5 w-1.5 rounded-full bg-cyan-400" />
                      Web Automation
                    </div>
                    <div className="text-[10px] text-slate-400 pl-3">Website embeddable widget</div>
                  </Link>
                </div>
              )}
            </div>

            <Link
              href="/dashboard/settings"
              className={`px-3.5 py-1.5 rounded-full flex items-center gap-1.5 transition-all duration-200 ${
                pathname === '/dashboard/settings'
                  ? 'bg-[#18233a] text-white font-medium border border-indigo-500/30'
                  : 'text-slate-300 hover:text-white hover:bg-white/[0.06]'
              }`}
            >
              <Settings className="h-3.5 w-3.5 text-slate-400" />
              <span>Settings</span>
            </Link>

            {/* Platform Admin link */}
            {isPlatformAdmin && (
              <Link
                href="/admin/companies"
                className={`px-3.5 py-1.5 rounded-full flex items-center gap-1.5 transition-all duration-200 ${
                  pathname.startsWith('/admin')
                    ? 'bg-purple-900/60 text-purple-200 border border-purple-500/40 font-medium'
                    : 'text-purple-300 hover:text-purple-200 hover:bg-purple-950/40'
                }`}
              >
                <Shield className="h-3.5 w-3.5 text-purple-400" />
                <span>Admin</span>
              </Link>
            )}
          </nav>

          {/* User Account / Auth Actions & Mobile Hamburger */}
          <div className="flex items-center gap-2">
            {loading ? (
              <div className="h-7 w-16 bg-slate-800/60 rounded-full animate-pulse" />
            ) : user ? (
              <div className="flex items-center gap-2">
                {/* Avatar Initial Circle */}
                <div
                  className="h-7 w-7 rounded-full bg-[#1b253b] border border-white/15 text-slate-200 text-[11px] font-semibold flex items-center justify-center shadow-inner"
                  title={user.email}
                >
                  {userInitials}
                </div>

                {/* Logout Button */}
                <button
                  onClick={handleLogout}
                  className="p-1.5 rounded-full text-slate-400 hover:text-rose-400 hover:bg-rose-950/20 transition-colors ml-0.5"
                  title="Sign out"
                >
                  <LogOut className="h-3.5 w-3.5" />
                </button>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 sm:gap-2">
                <Link href="/login">
                  <Button variant="ghost" size="sm" className="text-xs h-7 px-2.5 text-slate-300 hover:text-white rounded-full">
                    Sign In
                  </Button>
                </Link>
                <Link href="/signup">
                  <Button variant="glow" size="sm" className="text-xs h-7 px-3 rounded-full flex items-center gap-1">
                    <Sparkles className="h-3 w-3" />
                    <span>Get Started</span>
                  </Button>
                </Link>
              </div>
            )}

            {/* Mobile Menu Hamburger Button */}
            <button
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              className="md:hidden p-1.5 rounded-full border border-white/10 bg-white/[0.05] text-slate-300 hover:text-white hover:bg-white/[0.1] transition-colors"
              aria-label="Toggle navigation menu"
            >
              {mobileMenuOpen ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
            </button>
          </div>
        </div>

        {/* Mobile Navigation Drawer (Contained inside floating capsule aesthetic) */}
        {mobileMenuOpen && (
          <div className="md:hidden border-t border-white/[0.08] px-4 pt-3 pb-4 space-y-2 rounded-b-3xl bg-[#090e1d]/95 backdrop-blur-2xl">
            <Link
              href="/dashboard"
              onClick={() => setMobileMenuOpen(false)}
              className={`px-3 py-2 rounded-xl flex items-center gap-2 text-xs font-medium transition-colors ${
                pathname === '/dashboard' ? 'bg-[#18233a] text-white border border-indigo-500/30' : 'text-slate-300 hover:text-white hover:bg-white/[0.05]'
              }`}
            >
              <LayoutDashboard className="h-4 w-4 text-indigo-400" />
              <span>Dashboard</span>
            </Link>

            <div className="pl-3 py-1 space-y-1 border-l border-white/10 ml-2">
              <span className="text-[10px] uppercase font-mono tracking-wider text-slate-500 block px-2">Automations</span>
              <Link
                href="/dashboard/automations/email"
                onClick={() => setMobileMenuOpen(false)}
                className={`block px-2 py-1.5 rounded-lg text-xs transition-colors ${
                  pathname === '/dashboard/automations/email' ? 'text-purple-300 font-semibold bg-purple-950/40' : 'text-slate-400 hover:text-white'
                }`}
              >
                Email Automation
              </Link>
              <Link
                href="/dashboard/automations/whatsapp"
                onClick={() => setMobileMenuOpen(false)}
                className={`block px-2 py-1.5 rounded-lg text-xs transition-colors ${
                  pathname === '/dashboard/automations/whatsapp' ? 'text-emerald-300 font-semibold bg-emerald-950/40' : 'text-slate-400 hover:text-white'
                }`}
              >
                WhatsApp Automation
              </Link>
              <Link
                href="/dashboard/automations/web"
                onClick={() => setMobileMenuOpen(false)}
                className={`block px-2 py-1.5 rounded-lg text-xs transition-colors ${
                  pathname === '/dashboard/automations/web' ? 'text-cyan-300 font-semibold bg-cyan-950/40' : 'text-slate-400 hover:text-white'
                }`}
              >
                Web Automation
              </Link>
            </div>

            <Link
              href="/dashboard/settings"
              onClick={() => setMobileMenuOpen(false)}
              className={`px-3 py-2 rounded-xl flex items-center gap-2 text-xs font-medium transition-colors ${
                pathname === '/dashboard/settings' ? 'bg-[#18233a] text-white' : 'text-slate-300 hover:text-white hover:bg-white/[0.05]'
              }`}
            >
              <Settings className="h-4 w-4 text-slate-400" />
              <span>Company Settings</span>
            </Link>

            {isPlatformAdmin && (
              <Link
                href="/admin/companies"
                onClick={() => setMobileMenuOpen(false)}
                className="px-3 py-2 rounded-xl flex items-center gap-2 text-xs font-medium bg-purple-950/40 text-purple-300 border border-purple-500/30"
              >
                <Shield className="h-4 w-4 text-purple-400" />
                <span>Platform Admin</span>
              </Link>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
