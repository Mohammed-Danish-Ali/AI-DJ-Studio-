import { useEffect, useState } from 'react';
import { Disc3, ShieldCheck, Radio, Users } from 'lucide-react';
import type { UserRole } from '../../shared/types';
import { api, ApiError, type AuthSession } from '../lib/apiClient';

interface AuthGateProps {
  onAuthenticated: (session: AuthSession) => void;
}

export function AuthGate({ onAuthenticated }: AuthGateProps) {
  const [mode, setMode] = useState<'login' | 'register' | 'admin'>('login');
  const [email, setEmail] = useState('host@aidj.studio');
  const [password, setPassword] = useState('HostDemo2026!');
  const [displayName, setDisplayName] = useState('');
  const [role, setRole] = useState<UserRole>('listener');
  const [adminClaimed, setAdminClaimed] = useState(false);
  const [adminEnvOverride, setAdminEnvOverride] = useState(false);
  const [adminEmail, setAdminEmail] = useState('admin@aidj.studio');
  const [adminPassword, setAdminPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .adminStatus()
      .then((res) => {
        setAdminClaimed(res.adminClaimed);
        setAdminEnvOverride(Boolean(res.envOverride));
      })
      .catch(() => {});
  }, []);

  const handleQuickDemoLogin = async (demoEmail: string, demoPassword: string) => {
    setError(null);
    setLoading(true);
    try {
      const session = await api.login(demoEmail, demoPassword);
      onAuthenticated(session);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to sign in.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      if (mode === 'login') {
        const session = await api.login(email.trim(), password);
        onAuthenticated(session);
      } else if (mode === 'register') {
        if (displayName.trim().length < 2) {
          setError('Display name must be at least 2 characters.');
          setLoading(false);
          return;
        }
        const session = await api.register({
          email: email.trim(),
          displayName: displayName.trim(),
          password,
          role,
        });
        onAuthenticated(session);
      } else {
        if (adminClaimed) {
          const session = await api.login(adminEmail.trim(), adminPassword);
          onAuthenticated(session);
        } else {
          const session = await api.claimAdmin({
            email: adminEmail.trim(),
            displayName: 'Studio Admin',
            password: adminPassword,
          });
          onAuthenticated(session);
        }
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Authentication failed.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#0B0D10] text-[#F1F5F9] flex flex-col">
      <header className="h-16 px-6 lg:px-10 border-b border-white/8 flex items-center justify-between gap-8">
        <span className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0">
          AI DJ Studio
        </span>
        <span className="text-xs text-slate-400 hidden sm:inline">
          Collaborative Live Queue &amp; Sentiment-Aware Audio Engine
        </span>
      </header>

      <main className="flex-1 max-w-6xl w-full mx-auto px-6 py-12 lg:py-16 grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-12 items-stretch">
        {/* Left Studio Overview & Role Quick Entry */}
        <section className="lg:col-span-7 flex flex-col justify-between bg-[#13161B] border border-white/8 rounded-xl p-8">
          <div className="space-y-6">
            <div className="space-y-3">
              <p className="text-xs font-medium text-[#1DB954] tracking-wide">
                Real-Time Queue Orchestration &amp; Acoustic Intelligence
              </p>
              <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-white leading-tight">
                Live collaborative DJ lounges driven by harmonic rules and crowd sentiment.
              </h1>
              <p className="text-sm sm:text-base text-slate-400 leading-relaxed max-w-xl">
                Every segue obeys strict BPM tolerance and 24-key Camelot Wheel rules, reacts to live chat energy, and narrates transitions strictly from indexed track metadata.
              </p>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-5 pt-4 border-t border-white/8">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-slate-200 text-sm font-medium">
                  <Radio className="w-4 h-4 text-[#1DB954] shrink-0" />
                  <span>Live State Sync</span>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Vote-reordered queues, Soundclash battles, and presence synced via Socket.io.
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-slate-200 text-sm font-medium">
                  <Disc3 className="w-4 h-4 text-[#1DB954] shrink-0" />
                  <span>Harmonic Rules</span>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Hard ±8% BPM &amp; Camelot compatibility plus 50/30/20 weighted segue ranking.
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 text-slate-200 text-sm font-medium">
                  <ShieldCheck className="w-4 h-4 text-[#1DB954] shrink-0" />
                  <span>4-Tier RBAC</span>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  JWT auth &amp; Listener, Co-DJ, Host, and Admin permissions enforced server-side.
                </p>
              </div>
            </div>
          </div>

          {/* Instant Demo Role Switcher */}
          <div className="mt-8 pt-6 border-t border-white/8 space-y-3">
            <div className="flex items-center justify-between gap-4">
              <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                <Users className="w-4 h-4 text-slate-400" />
                <span>Quick Studio Session Entry</span>
              </h2>
              <span className="text-xs text-slate-500">Demo personas</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button
                type="button"
                disabled={loading}
                onClick={() => handleQuickDemoLogin('host@aidj.studio', 'HostDemo2026!')}
                className="text-left px-4 py-3 rounded-lg bg-[#1A1E25] hover:bg-[#222730] border border-white/8 transition-colors disabled:opacity-50"
              >
                <div className="text-sm font-semibold text-white">Enter as Host</div>
                <div className="text-xs text-slate-400 mt-0.5">Elena Vance · Create &amp; moderate</div>
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => handleQuickDemoLogin('codj@aidj.studio', 'CoDjDemo2026!')}
                className="text-left px-4 py-3 rounded-lg bg-[#1A1E25] hover:bg-[#222730] border border-white/8 transition-colors disabled:opacity-50"
              >
                <div className="text-sm font-semibold text-white">Enter as Co-DJ</div>
                <div className="text-xs text-slate-400 mt-0.5">Marcus Chen · Segues &amp; battles</div>
              </button>
              <button
                type="button"
                disabled={loading}
                onClick={() => handleQuickDemoLogin('listener@aidj.studio', 'ListenerDemo2026!')}
                className="text-left px-4 py-3 rounded-lg bg-[#1A1E25] hover:bg-[#222730] border border-white/8 transition-colors disabled:opacity-50"
              >
                <div className="text-sm font-semibold text-white">Enter as Listener</div>
                <div className="text-xs text-slate-400 mt-0.5">Priya Nair · Vote, chat &amp; Q&amp;A</div>
              </button>
            </div>
          </div>
        </section>

        {/* Right Auth Form */}
        <section className="lg:col-span-5 bg-[#13161B] border border-white/8 rounded-xl p-8 flex flex-col justify-between">
          <div>
            <div
              className="grid grid-cols-3 gap-1 p-1 bg-[#0B0D10] rounded-lg border border-white/8 mb-6"
              role="tablist"
              aria-label="Authentication mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'login'}
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={`py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'login' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'register'}
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={`py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'register' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                Register
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'admin'}
                onClick={() => {
                  setMode('admin');
                  setError(null);
                }}
                className={`py-2 px-3 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'admin' ? 'bg-[#1A1E25] text-white' : 'text-slate-400 hover:text-white'
                }`}
              >
                Admin
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === 'admin' ? (
                <>
                  <div className="space-y-1">
                    <h2 className="text-lg font-semibold text-white">
                      {adminClaimed ? 'Admin Sign In' : 'First-Run Admin Setup'}
                    </h2>
                    <p className="text-xs text-slate-400 leading-relaxed">
                      {adminEnvOverride
                        ? 'Enter your configured Studio Admin passcode (ADMIN_PASSCODE) to manage track acoustic profiles.'
                        : adminClaimed
                        ? 'Authenticate with your Studio Admin credentials to manage track acoustic profiles.'
                        : 'No Admin account has been claimed yet. Choose a password (min 8 chars) to initialize Studio Admin access.'}
                    </p>
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="admin-email" className="block text-xs font-medium text-slate-300">
                      Admin Email
                    </label>
                    <input
                      id="admin-email"
                      type="email"
                      required
                      value={adminEmail}
                      onChange={(e) => setAdminEmail(e.target.value)}
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label htmlFor="admin-password" className="block text-xs font-medium text-slate-300">
                      {adminClaimed ? 'Admin Password' : 'New Admin Password (min 8 chars)'}
                    </label>
                    <input
                      id="admin-password"
                      type="password"
                      required
                      minLength={8}
                      value={adminPassword}
                      onChange={(e) => setAdminPassword(e.target.value)}
                      placeholder="Enter secure password"
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                    />
                  </div>
                </>
              ) : (
                <>
                  {mode === 'register' && (
                    <div className="space-y-1.5">
                      <label htmlFor="reg-name" className="block text-xs font-medium text-slate-300">
                        Display Name
                      </label>
                      <input
                        id="reg-name"
                        type="text"
                        required
                        minLength={2}
                        value={displayName}
                        onChange={(e) => setDisplayName(e.target.value)}
                        placeholder="Alex Rivera"
                        className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                      />
                    </div>
                  )}

                  <div className="space-y-1.5">
                    <label htmlFor="auth-email" className="block text-xs font-medium text-slate-300">
                      Email Address
                    </label>
                    <input
                      id="auth-email"
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder="you@studio.local"
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="auth-password" className="block text-xs font-medium text-slate-300">
                      Password
                    </label>
                    <input
                      id="auth-password"
                      type="password"
                      required
                      minLength={8}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Minimum 8 characters"
                      className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                    />
                  </div>

                  {mode === 'register' && (
                    <div className="space-y-1.5">
                      <label htmlFor="reg-role" className="block text-xs font-medium text-slate-300">
                        Studio Role
                      </label>
                      <select
                        id="reg-role"
                        value={role}
                        onChange={(e) => setRole(e.target.value as UserRole)}
                        className="w-full px-3.5 py-2.5 text-sm rounded-lg bg-[#0B0D10] border border-white/10 text-white focus:outline-none focus:border-[#1DB954]"
                      >
                        <option value="listener">Listener — Vote, chat, Soundclash &amp; AI Q&amp;A</option>
                        <option value="co_dj">Co-DJ — Trigger segues, override queue &amp; run battles</option>
                        <option value="host">Host — Create, configure &amp; moderate DJ Lounges</option>
                      </select>
                    </div>
                  )}
                </>
              )}

              {error && (
                <div
                  role="alert"
                  className="text-xs text-red-300 bg-red-950/50 border border-red-500/30 rounded-lg px-3.5 py-2.5"
                >
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full py-2.5 px-4 rounded-lg bg-[#1DB954] hover:bg-[#1ed760] text-[#05130A] font-semibold text-sm transition-colors disabled:opacity-50"
              >
                {loading
                  ? 'Authenticating...'
                  : mode === 'login'
                  ? 'Sign In to Studio'
                  : mode === 'register'
                  ? 'Create Studio Account'
                  : adminClaimed
                  ? 'Sign In as Admin'
                  : 'Claim & Initialize Admin'}
              </button>
            </form>
          </div>

          <p className="text-[11px] text-slate-500 mt-6 pt-4 border-t border-white/8">
            Short-lived JWT access tokens (45 min) with rotating refresh tokens kept strictly in memory.
          </p>
        </section>
      </main>
    </div>
  );
}
