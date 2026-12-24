import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  BookOpen,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  Image as ImageIcon,
  Loader2,
  Lock,
  MessageSquareText,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';

interface FlipboardMagazineDetail {
  id: string;
  name: string;
  slug: string;
  url: string;
}

interface FlipboardAccount {
  id: string;
  name: string;
  status: string;
  magazines: string[];
  magazineDetails?: FlipboardMagazineDetail[];
  createdAt: string;
}

interface SubstackAccount {
  id: string;
  name: string;
  handle?: string;
  status: string;
  createdAt: string;
}

interface MediumAccount {
  id: string;
  name: string;
  username?: string;
  status: string;
  createdAt: string;
}

interface BlueskyAccount {
  id: string;
  name: string;
  handle?: string;
  status: string;
  warmupStartedAt: string;
  warmupDay: number;
  dailyMax: number;
  todayCount: number;
  todayImageCount: number;
  todayLinkCount: number;
  linkUnlocked: boolean;
  linkModeEnabled: boolean;
  phaseLabel: string;
  createdAt: string;
}

interface ConnectedBlog {
  id: string;
  blogUrl: string;
  blogName: string;
  accountId: string;
  magazineName: string;
  flipMode: 1 | 3;
  enabled: boolean;
  createdAt: string;
}

interface SubstackBlog {
  id: string;
  blogUrl: string;
  blogName: string;
  accountId: string;
  startDate: string | null;
  enabled: boolean;
  createdAt: string;
}

interface MediumBlog {
  id: string;
  blogUrl: string;
  blogName: string;
  accountId: string;
  startDate: string | null;
  enabled: boolean;
  createdAt: string;
}

interface BlueskyBlog {
  id: string;
  blogUrl: string;
  blogName: string;
  accountId: string;
  startDate: string | null;
  enabled: boolean;
  createdAt: string;
}

interface ActivityEntry {
  id: string;
  type: 'checking' | 'found' | 'uploaded' | 'waiting' | 'notice';
  message: string;
  timestamp: string;
}

interface LastFlippedPost {
  platform?: string;
  postTitle: string;
  postUrl: string;
  magazineName: string;
  accountName: string;
  flipCount: number;
  maxFlips: number;
  lastFlippedAt: number;
}

interface AppState {
  accounts: FlipboardAccount[];
  blogs: ConnectedBlog[];
  substackAccounts: SubstackAccount[];
  substackBlogs: SubstackBlog[];
  substackQueueCount: number;
  nextSubstackAt: string | null;
  mediumAccounts: MediumAccount[];
  mediumBlogs: MediumBlog[];
  blueskyAccounts: BlueskyAccount[];
  blueskyBlogs: BlueskyBlog[];
  activity: ActivityEntry[];
  startDate: string | null;
  geminiReady: boolean;
  geminiPool?: {
    totalKeys: number;
    availableKeys: number;
    coolingKeys: number;
  };
  geminiFlipboardHashtags: boolean;
  geminiSubstackSummaries: boolean;
  geminiMediumArticles: boolean;
  geminiBlueskyCaptions: boolean;
  queueCount: number;
  nextFlipAt: string | null;
  lastFlipCompletedAt: number | null;
  hasLastFlip: boolean;
  lastFlipUpdatedAt: number | null;
  lastFlippedPost: LastFlippedPost | null;
  isChecking: boolean;
  nextCheckAt: string | null;
}

type ActiveTab = 'setup' | 'activity';

type Feedback = {
  kind: 'error' | 'success';
  text: string;
} | null;

function isSafeExternalUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
  });
}

function extractDateKey(iso: string | null): string {
  if (!iso) return '';
  const trimmed = iso.trim();
  const isoMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/);
  if (isoMatch) return isoMatch[1];
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function formatDateLabel(iso: string): string {
  const key = extractDateKey(iso);
  if (!key) return '';
  const date = new Date(`${key}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function isoToDateInput(iso: string | null): string {
  return extractDateKey(iso);
}

function dateInputToValue(value: string): { ok: true; iso: string | null } | { ok: false } {
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, iso: null };
  const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})$/);
  if (!match) return { ok: false };
  const check = new Date(`${match[1]}T00:00:00.000Z`);
  if (Number.isNaN(check.getTime())) return { ok: false };
  return { ok: true, iso: match[1] };
}

function ActivityIcon({ type }: { type: ActivityEntry['type'] }) {
  switch (type) {
    case 'checking':
      return <Search className="h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />;
    case 'found':
      return <FileText className="h-4 w-4 shrink-0 text-slate-700" aria-hidden="true" />;
    case 'uploaded':
      return <CheckCircle2 className="h-4 w-4 shrink-0 text-[#16A34A]" aria-hidden="true" />;
    case 'notice':
      return <AlertCircle className="h-4 w-4 shrink-0 text-[#D97706]" aria-hidden="true" />;
    case 'waiting':
    default:
      return <Clock className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />;
  }
}

function InlineFeedback({ feedback }: { feedback: Feedback }) {
  if (!feedback) return null;
  return (
    <p
      role="status"
      className={`mt-4 flex items-center gap-2 text-sm ${
        feedback.kind === 'error' ? 'text-[#DC2626]' : 'text-[#16A34A]'
      }`}
    >
      {feedback.kind === 'error' ? (
        <AlertCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
      ) : (
        <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
      )}
      <span>{feedback.text}</span>
    </p>
  );
}

function ToggleSwitch({
  checked,
  onToggle,
  disabled = false,
  label,
}: {
  checked: boolean;
  onToggle: () => void;
  disabled?: boolean;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onToggle}
      className="inline-flex items-center gap-2 rounded-md py-1 text-xs font-medium text-slate-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/40 disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
          checked ? 'bg-[#16A34A]' : 'bg-slate-200'
        }`}
      >
        <span
          className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${
            checked ? 'translate-x-6' : 'translate-x-1'
          }`}
        />
      </span>
      {label !== undefined && <span className="w-7 text-left">{label}</span>}
    </button>
  );
}

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('setup');
  const [state, setState] = useState<AppState>({
    accounts: [],
    blogs: [],
    substackAccounts: [],
    substackBlogs: [],
    substackQueueCount: 0,
    nextSubstackAt: null,
    mediumAccounts: [],
    mediumBlogs: [],
    blueskyAccounts: [],
    blueskyBlogs: [],
    activity: [],
    startDate: null,
    geminiReady: false,
    geminiFlipboardHashtags: true,
    geminiSubstackSummaries: true,
    geminiMediumArticles: true,
    geminiBlueskyCaptions: true,
    queueCount: 0,
    nextFlipAt: null,
    lastFlipCompletedAt: null,
    hasLastFlip: false,
    lastFlipUpdatedAt: null,
    lastFlippedPost: null,
    isChecking: false,
    nextCheckAt: null,
  });
  const [loading, setLoading] = useState(true);

  // Backup & Reset toolbar state
  const [downloadingBackup, setDownloadingBackup] = useState(false);
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resettingData, setResettingData] = useState(false);
  const [backupFeedback, setBackupFeedback] = useState<Feedback>(null);
  const restoreFileInputRef = useRef<HTMLInputElement | null>(null);

  // Box 1: Gemini AI Settings
  const [testingGemini, setTestingGemini] = useState(false);
  const [savingGeminiKey, setSavingGeminiKey] = useState<string | null>(null);
  const [geminiFeedback, setGeminiFeedback] = useState<Feedback>(null);

  // Box 2: Flipboard Cloud Modal state
  const [flipModalOpen, setFlipModalOpen] = useState(false);
  const [flipAccountName, setFlipAccountName] = useState('');
  const [flipModalMagazine, setFlipModalMagazine] = useState('');
  const [cookieText, setCookieText] = useState('');
  const [cookieFile, setCookieFile] = useState<File | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState(false);
  const [verifyingFlipboard, setVerifyingFlipboard] = useState(false);
  const [flipModalError, setFlipModalError] = useState<string | null>(null);
  const [flipboardFeedback, setFlipboardFeedback] = useState<Feedback>(null);
  const dropFileInputRef = useRef<HTMLInputElement | null>(null);

  // Inline "+ Add Magazine" state per Flipboard account
  const [openAddMagAccountId, setOpenAddMagAccountId] = useState<string | null>(null);
  const [manualMagInputs, setManualMagInputs] = useState<Record<string, string>>({});
  const [addingMagAccountId, setAddingMagAccountId] = useState<string | null>(null);

  // Blog-to-Flipboard connection state
  const [blogUrl, setBlogUrl] = useState('');
  const [selectedAccountId, setSelectedAccountId] = useState('');
  const [selectedMagazine, setSelectedMagazine] = useState('');
  const [flipMode, setFlipMode] = useState<1 | 3>(1);
  const [connectingBlog, setConnectingBlog] = useState(false);
  const [blogFeedback, setBlogFeedback] = useState<Feedback>(null);

  // Flipboard Automation start date state
  const [startDateInput, setStartDateInput] = useState('');
  const [startDateDirty, setStartDateDirty] = useState(false);
  const [savingStartDate, setSavingStartDate] = useState(false);
  const [scheduleFeedback, setScheduleFeedback] = useState<Feedback>(null);

  // Box 3: Substack Notes Modal & Blog state
  const [substackModalOpen, setSubstackModalOpen] = useState(false);
  const [substackAccountName, setSubstackAccountName] = useState('');
  const [substackCookieText, setSubstackCookieText] = useState('');
  const [substackCookieFile, setSubstackCookieFile] = useState<File | null>(null);
  const [isDraggingSubstackFile, setIsDraggingSubstackFile] = useState(false);
  const [verifyingSubstack, setVerifyingSubstack] = useState(false);
  const [substackModalError, setSubstackModalError] = useState<string | null>(null);
  const [substackFeedback, setSubstackFeedback] = useState<Feedback>(null);
  const substackFileInputRef = useRef<HTMLInputElement | null>(null);

  const [substackBlogUrl, setSubstackBlogUrl] = useState('');
  const [selectedSubstackAccountId, setSelectedSubstackAccountId] = useState('');
  const [substackStartDateInput, setSubstackStartDateInput] = useState('');
  const [connectingSubstackBlog, setConnectingSubstackBlog] = useState(false);
  const [substackBlogFeedback, setSubstackBlogFeedback] = useState<Feedback>(null);

  // Box 4: Medium Modal & Blog state
  const [mediumModalOpen, setMediumModalOpen] = useState(false);
  const [mediumAccountName, setMediumAccountName] = useState('');
  const [mediumCookieText, setMediumCookieText] = useState('');
  const [mediumCookieFile, setMediumCookieFile] = useState<File | null>(null);
  const [isDraggingMediumFile, setIsDraggingMediumFile] = useState(false);
  const [verifyingMedium, setVerifyingMedium] = useState(false);
  const [mediumModalError, setMediumModalError] = useState<string | null>(null);
  const [mediumFeedback, setMediumFeedback] = useState<Feedback>(null);
  const mediumFileInputRef = useRef<HTMLInputElement | null>(null);

  const [mediumBlogUrl, setMediumBlogUrl] = useState('');
  const [selectedMediumAccountId, setSelectedMediumAccountId] = useState('');
  const [mediumStartDateInput, setMediumStartDateInput] = useState('');
  const [connectingMediumBlog, setConnectingMediumBlog] = useState(false);
  const [mediumBlogFeedback, setMediumBlogFeedback] = useState<Feedback>(null);

  // Box 5: Bluesky Modal & Blog state
  const [blueskyModalOpen, setBlueskyModalOpen] = useState(false);
  const [blueskyAccountName, setBlueskyAccountName] = useState('');
  const [blueskyCredsText, setBlueskyCredsText] = useState('');
  const [blueskyCredsFile, setBlueskyCredsFile] = useState<File | null>(null);
  const [isDraggingBlueskyFile, setIsDraggingBlueskyFile] = useState(false);
  const [verifyingBluesky, setVerifyingBluesky] = useState(false);
  const [blueskyModalError, setBlueskyModalError] = useState<string | null>(null);
  const [blueskyFeedback, setBlueskyFeedback] = useState<Feedback>(null);
  const blueskyFileInputRef = useRef<HTMLInputElement | null>(null);

  const [blueskyBlogUrl, setBlueskyBlogUrl] = useState('');
  const [selectedBlueskyAccountId, setSelectedBlueskyAccountId] = useState('');
  const [blueskyStartDateInput, setBlueskyStartDateInput] = useState('');
  const [connectingBlueskyBlog, setConnectingBlueskyBlog] = useState(false);
  const [blueskyBlogFeedback, setBlueskyBlogFeedback] = useState<Feedback>(null);
  const [blueskyTestFeedback, setBlueskyTestFeedback] = useState<Feedback>(null);
  const [togglingBlueskyLinkId, setTogglingBlueskyLinkId] = useState<string | null>(null);

  // Activity preview & instant Test Post Now state
  const [previewFailed, setPreviewFailed] = useState(false);
  const [triggeringCheck, setTriggeringCheck] = useState(false);
  const [testingPostKey, setTestingPostKey] = useState<string | null>(null);
  const [flipTestFeedback, setFlipTestFeedback] = useState<Feedback>(null);
  const [substackTestFeedback, setSubstackTestFeedback] = useState<Feedback>(null);
  const [mediumTestFeedback, setMediumTestFeedback] = useState<Feedback>(null);
  const [activityTestTarget, setActivityTestTarget] = useState('');
  const [activityTestFeedback, setActivityTestFeedback] = useState<Feedback>(null);

  const fetchState = useCallback(async () => {
    try {
      const response = await fetch('/api/state', { cache: 'no-store', credentials: 'include' });
      if (!response.ok) return;
      const data: Partial<AppState> = await response.json();
      setState((prev) => ({
        ...prev,
        ...data,
        accounts: Array.isArray(data.accounts) ? data.accounts : prev.accounts,
        blogs: Array.isArray(data.blogs) ? data.blogs : prev.blogs,
        substackAccounts: Array.isArray(data.substackAccounts)
          ? data.substackAccounts
          : prev.substackAccounts,
        substackBlogs: Array.isArray(data.substackBlogs) ? data.substackBlogs : prev.substackBlogs,
        mediumAccounts: Array.isArray(data.mediumAccounts)
          ? data.mediumAccounts
          : prev.mediumAccounts,
        mediumBlogs: Array.isArray(data.mediumBlogs) ? data.mediumBlogs : prev.mediumBlogs,
        activity: Array.isArray(data.activity) ? data.activity : prev.activity,
      }));
      if (!startDateDirty && data.startDate !== undefined) {
        setStartDateInput(isoToDateInput(data.startDate));
      }
      setPreviewFailed(false);
    } catch {
      // Retry quietly on next poll
    } finally {
      setLoading(false);
    }
  }, [startDateDirty]);

  useEffect(() => {
    void fetchState();
  }, [fetchState]);

  useEffect(() => {
    const intervalMs = activeTab === 'activity' || state.isChecking ? 4000 : 12000;
    const timer = window.setInterval(() => {
      void fetchState();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [activeTab, state.isChecking, fetchState]);

  // Close open modals on Escape
  useEffect(() => {
    if (
      !flipModalOpen &&
      !substackModalOpen &&
      !mediumModalOpen &&
      !blueskyModalOpen &&
      !resetModalOpen
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (flipModalOpen && !verifyingFlipboard) setFlipModalOpen(false);
      if (substackModalOpen && !verifyingSubstack) setSubstackModalOpen(false);
      if (mediumModalOpen && !verifyingMedium) setMediumModalOpen(false);
      if (blueskyModalOpen && !verifyingBluesky) setBlueskyModalOpen(false);
      if (resetModalOpen && !resettingData) setResetModalOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    flipModalOpen,
    verifyingFlipboard,
    substackModalOpen,
    verifyingSubstack,
    mediumModalOpen,
    verifyingMedium,
    blueskyModalOpen,
    verifyingBluesky,
    resetModalOpen,
    resettingData,
  ]);

  const selectedAccount = useMemo(
    () => state.accounts.find((acc) => acc.id === selectedAccountId) || null,
    [state.accounts, selectedAccountId]
  );

  useEffect(() => {
    if (state.accounts.length === 0) {
      setSelectedAccountId('');
      setSelectedMagazine('');
      return;
    }
    const stillExists = state.accounts.some((acc) => acc.id === selectedAccountId);
    if (!stillExists) {
      const first = state.accounts[0];
      setSelectedAccountId(first.id);
      setSelectedMagazine(first.magazines[0] || '');
    }
  }, [state.accounts, selectedAccountId]);

  useEffect(() => {
    if (!selectedAccount) {
      setSelectedMagazine('');
      return;
    }
    if (!selectedAccount.magazines.includes(selectedMagazine)) {
      setSelectedMagazine(selectedAccount.magazines[0] || '');
    }
  }, [selectedAccount, selectedMagazine]);

  useEffect(() => {
    if (state.substackAccounts.length === 0) {
      setSelectedSubstackAccountId('');
      return;
    }
    if (!state.substackAccounts.some((acc) => acc.id === selectedSubstackAccountId)) {
      setSelectedSubstackAccountId(state.substackAccounts[0].id);
    }
  }, [state.substackAccounts, selectedSubstackAccountId]);

  useEffect(() => {
    if (state.mediumAccounts.length === 0) {
      setSelectedMediumAccountId('');
      return;
    }
    if (!state.mediumAccounts.some((acc) => acc.id === selectedMediumAccountId)) {
      setSelectedMediumAccountId(state.mediumAccounts[0].id);
    }
  }, [state.mediumAccounts, selectedMediumAccountId]);

  const accountsById = useMemo(() => {
    const map = new Map<string, FlipboardAccount>();
    for (const acc of state.accounts) map.set(acc.id, acc);
    return map;
  }, [state.accounts]);

  const substackAccountsById = useMemo(() => {
    const map = new Map<string, SubstackAccount>();
    for (const acc of state.substackAccounts) map.set(acc.id, acc);
    return map;
  }, [state.substackAccounts]);

  const mediumAccountsById = useMemo(() => {
    const map = new Map<string, MediumAccount>();
    for (const acc of state.mediumAccounts) map.set(acc.id, acc);
    return map;
  }, [state.mediumAccounts]);

  const blueskyAccountsById = useMemo(() => {
    const map = new Map<string, BlueskyAccount>();
    for (const acc of state.blueskyAccounts) map.set(acc.id, acc);
    return map;
  }, [state.blueskyAccounts]);

  useEffect(() => {
    if (state.blueskyAccounts.length === 0) {
      setSelectedBlueskyAccountId('');
      return;
    }
    if (!state.blueskyAccounts.some((acc) => acc.id === selectedBlueskyAccountId)) {
      setSelectedBlueskyAccountId(state.blueskyAccounts[0].id);
    }
  }, [state.blueskyAccounts, selectedBlueskyAccountId]);

  // ---------- Backup & Reset ----------

  async function handleDownloadBackup() {
    setBackupFeedback(null);
    setDownloadingBackup(true);
    try {
      const response = await fetch('/api/backup/download', { cache: 'no-store' });
      if (!response.ok) {
        setBackupFeedback({
          kind: 'error',
          text: 'Could not generate backup right now. Please try again.',
        });
        return;
      }
      const blob = await response.blob();
      const disposition = response.headers.get('Content-Disposition') || '';
      const nameMatch = disposition.match(/filename="?([^";]+)"?/i);
      const fileName = nameMatch ? nameMatch[1] : `flipbridge-backup-${new Date().toISOString().slice(0, 10)}.json`;
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = objectUrl;
      anchor.download = fileName;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(objectUrl);
      setBackupFeedback({
        kind: 'success',
        text: `Downloaded backup "${fileName}".`,
      });
    } catch {
      setBackupFeedback({
        kind: 'error',
        text: 'Could not reach the server to download backup.',
      });
    } finally {
      setDownloadingBackup(false);
    }
  }

  async function handleRestoreBackupFile(file: File | null) {
    if (!file) return;
    setBackupFeedback(null);
    setRestoringBackup(true);
    try {
      const formData = new FormData();
      formData.append('backupFile', file);
      const response = await fetch('/api/backup/restore', {
        method: 'POST',
        body: formData,
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBackupFeedback({
          kind: 'error',
          text: data.error || 'Could not restore this backup file.',
        });
        return;
      }
      setStartDateDirty(false);
      await fetchState();
      const summary = data.restored || {};
      setBackupFeedback({
        kind: 'success',
        text: `Backup restored: ${summary.flipboardAccounts ?? 0} Flipboard, ${
          summary.substackAccounts ?? 0
        } Substack, and ${summary.mediumAccounts ?? 0} Medium accounts loaded.`,
      });
    } catch {
      setBackupFeedback({
        kind: 'error',
        text: 'Could not reach the server to restore backup.',
      });
    } finally {
      setRestoringBackup(false);
      if (restoreFileInputRef.current) restoreFileInputRef.current.value = '';
    }
  }

  async function handleConfirmResetAll() {
    setBackupFeedback(null);
    setResettingData(true);
    try {
      const response = await fetch('/api/backup/reset', { method: 'POST' });
      if (!response.ok) {
        setBackupFeedback({
          kind: 'error',
          text: 'Could not reset data right now. Please try again.',
        });
        return;
      }
      setStartDateDirty(false);
      setStartDateInput('');
      setSubstackStartDateInput('');
      setMediumStartDateInput('');
      setBlogUrl('');
      setSubstackBlogUrl('');
      setMediumBlogUrl('');
      setFlipboardFeedback(null);
      setBlogFeedback(null);
      setScheduleFeedback(null);
      setSubstackFeedback(null);
      setSubstackBlogFeedback(null);
      setMediumFeedback(null);
      setMediumBlogFeedback(null);
      setGeminiFeedback(null);
      setPreviewFailed(true);
      setResetModalOpen(false);
      await fetchState();
      setBackupFeedback({
        kind: 'success',
        text: 'All accounts, blogs, and history have been cleared.',
      });
    } catch {
      setBackupFeedback({
        kind: 'error',
        text: 'Could not reach the server. Please try again.',
      });
    } finally {
      setResettingData(false);
    }
  }

  // ---------- Box 1: Gemini AI ----------

  async function handleToggleGeminiSetting(
    field:
      | 'geminiFlipboardHashtags'
      | 'geminiSubstackSummaries'
      | 'geminiMediumArticles'
      | 'geminiBlueskyCaptions'
  ) {
    const nextValue = !state[field];
    setGeminiFeedback(null);
    setSavingGeminiKey(field);
    setState((prev) => ({ ...prev, [field]: nextValue }));
    try {
      const response = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [field]: nextValue }),
      });
      if (!response.ok) {
        setState((prev) => ({ ...prev, [field]: !nextValue }));
        setGeminiFeedback({ kind: 'error', text: 'Could not update this setting.' });
      }
    } catch {
      setState((prev) => ({ ...prev, [field]: !nextValue }));
      setGeminiFeedback({ kind: 'error', text: 'Could not reach the server. Please try again.' });
    } finally {
      setSavingGeminiKey(null);
    }
  }

  async function handleTestGemini() {
    setGeminiFeedback(null);
    setTestingGemini(true);
    try {
      const response = await fetch('/api/gemini/test', { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.ok) {
        setGeminiFeedback({
          kind: 'error',
          text:
            data.error ||
            'Gemini AI is not ready yet. Make sure GEMINI_API_KEY is added in Settings > Secrets.',
        });
        return;
      }
      setState((prev) => ({
        ...prev,
        geminiReady: true,
        ...(data.pool ? { geminiPool: data.pool } : {}),
      }));
      setGeminiFeedback({
        kind: 'success',
        text: data.message || 'Gemini AI is connected and ready.',
      });
    } catch {
      setGeminiFeedback({ kind: 'error', text: 'Could not reach the server. Please try again.' });
    } finally {
      setTestingGemini(false);
    }
  }

  // ---------- Box 2: Flipboard ----------

  function openFlipModal() {
    setFlipAccountName('');
    setFlipModalMagazine('');
    setCookieText('');
    setCookieFile(null);
    setFlipModalError(null);
    setFlipModalOpen(true);
  }

  function closeFlipModal() {
    if (verifyingFlipboard) return;
    setFlipModalOpen(false);
  }

  function handleFlipDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDraggingFile(false);
    const dropped = e.dataTransfer.files?.[0] || null;
    if (dropped) {
      setCookieFile(dropped);
      setFlipModalError(null);
    }
  }

  async function handleConnectFlipboard(e: React.FormEvent) {
    e.preventDefault();
    setFlipModalError(null);

    if (!flipAccountName.trim()) {
      setFlipModalError('Please enter a name for this Flipboard account.');
      return;
    }
    if (!cookieFile && !cookieText.trim()) {
      setFlipModalError('Please paste your Flipboard cookie or drop an exported cookie JSON file.');
      return;
    }

    setVerifyingFlipboard(true);
    try {
      let response: Response;
      if (cookieFile) {
        const formData = new FormData();
        formData.append('accountName', flipAccountName.trim());
        formData.append('cookieFile', cookieFile);
        if (flipModalMagazine.trim()) {
          formData.append('magazineInput', flipModalMagazine.trim());
        }
        response = await fetch('/api/connect-flipboard', {
          method: 'POST',
          body: formData,
        });
      } else {
        response = await fetch('/api/connect-flipboard', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountName: flipAccountName.trim(),
            cookieInput: cookieText.trim(),
            magazineInput: flipModalMagazine.trim() || undefined,
          }),
        });
      }

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setFlipModalError(data.error || 'Could not verify this Flipboard session.');
        return;
      }

      if (Array.isArray(data.accounts)) {
        setState((prev) => ({ ...prev, accounts: data.accounts }));
      }
      setFlipModalOpen(false);
      const magCount = data.account?.magazines?.length || 0;
      if (magCount === 0 && data.account?.id) {
        setOpenAddMagAccountId(data.account.id);
      }
      setFlipboardFeedback({
        kind: 'success',
        text:
          magCount > 0
            ? `Connected "${data.account?.name}" and loaded ${magCount} ${
                magCount === 1 ? 'magazine' : 'magazines'
              }.`
            : `Connected "${data.account?.name}". Paste your Flipboard magazine URL or name below to add your first magazine.`,
      });
      await fetchState();
    } catch {
      setFlipModalError('Could not reach the server. Please try again.');
    } finally {
      setVerifyingFlipboard(false);
    }
  }

  async function handleAddMagazine(accountId: string, e: React.FormEvent) {
    e.preventDefault();
    setFlipboardFeedback(null);
    const value = (manualMagInputs[accountId] || '').trim();
    if (!value) {
      setFlipboardFeedback({
        kind: 'error',
        text: 'Please paste a Flipboard magazine URL or enter a magazine name.',
      });
      return;
    }

    setAddingMagAccountId(accountId);
    try {
      const response = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/magazines`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ magazineInput: value }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setFlipboardFeedback({
          kind: 'error',
          text: data.error || 'Could not add this magazine.',
        });
        return;
      }

      if (Array.isArray(data.accounts)) {
        setState((prev) => ({ ...prev, accounts: data.accounts }));
      }
      setManualMagInputs((prev) => ({ ...prev, [accountId]: '' }));
      setOpenAddMagAccountId(null);
      setFlipboardFeedback({
        kind: 'success',
        text: `Added magazine "${data.magazine?.name}" to "${data.account?.name}".`,
      });
      await fetchState();
    } catch {
      setFlipboardFeedback({
        kind: 'error',
        text: 'Could not reach the server. Please try again.',
      });
    } finally {
      setAddingMagAccountId(null);
    }
  }

  async function handleDeleteFlipboardAccount(id: string) {
    setFlipboardFeedback(null);
    setState((prev) => ({
      ...prev,
      accounts: prev.accounts.filter((a) => a.id !== id),
      blogs: prev.blogs.filter((b) => b.accountId !== id),
    }));
    try {
      await fetch(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleConnectBlog(e: React.FormEvent) {
    e.preventDefault();
    setBlogFeedback(null);

    const targetUrl = blogUrl.trim();
    if (!targetUrl) {
      setBlogFeedback({ kind: 'error', text: 'Please enter a Blogger blog URL.' });
      return;
    }
    if (!selectedAccountId || !selectedMagazine) {
      setBlogFeedback({
        kind: 'error',
        text: 'Please connect a Flipboard account and choose a magazine first.',
      });
      return;
    }

    setConnectingBlog(true);
    try {
      const response = await fetch('/api/blogs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blogUrl: targetUrl,
          accountId: selectedAccountId,
          magazineName: selectedMagazine,
          flipMode,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBlogFeedback({
          kind: 'error',
          text: data.error || 'Could not connect this Blogger blog.',
        });
        return;
      }

      setBlogUrl('');
      setState((prev) => ({ ...prev, blogs: [...prev.blogs, data] }));
      setBlogFeedback({
        kind: 'success',
        text: `Connected "${data.blogName}" to "${data.magazineName}".`,
      });
      await fetchState();
    } catch {
      setBlogFeedback({ kind: 'error', text: 'Could not reach the server. Please try again.' });
    } finally {
      setConnectingBlog(false);
    }
  }

  async function handleToggleBlog(blog: ConnectedBlog) {
    const nextEnabled = !blog.enabled;
    setState((prev) => ({
      ...prev,
      blogs: prev.blogs.map((item) =>
        item.id === blog.id ? { ...item, enabled: nextEnabled } : item
      ),
    }));
    try {
      const response = await fetch(`/api/blogs/${encodeURIComponent(blog.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (!response.ok) await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleDeleteBlog(id: string) {
    setState((prev) => ({
      ...prev,
      blogs: prev.blogs.filter((b) => b.id !== id),
    }));
    try {
      await fetch(`/api/blogs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function saveStartDateValue(nextIso: string | null) {
    setScheduleFeedback(null);
    setSavingStartDate(true);
    try {
      const response = await fetch('/api/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ startDate: nextIso }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setScheduleFeedback({
          kind: 'error',
          text: data.error || 'Could not save the start date.',
        });
        return;
      }
      setStartDateDirty(false);
      setStartDateInput(isoToDateInput(data.startDate || null));
      setState((prev) => ({
        ...prev,
        startDate: data.startDate || null,
        queueCount: typeof data.queueCount === 'number' ? data.queueCount : prev.queueCount,
      }));
      setScheduleFeedback({
        kind: 'success',
        text: data.startDate
          ? `Start date saved: ${formatDateLabel(
              data.startDate
            )} (00:00:00). Older posts published before this date will be skipped.`
          : 'Start date cleared. All new posts will be checked normally.',
      });
      await fetchState();
    } catch {
      setScheduleFeedback({
        kind: 'error',
        text: 'Could not reach the server. Please try again.',
      });
    } finally {
      setSavingStartDate(false);
    }
  }

  async function handleSaveStartDate(e: React.FormEvent) {
    e.preventDefault();
    const parsed = dateInputToValue(startDateInput);
    if (!parsed.ok) {
      setScheduleFeedback({
        kind: 'error',
        text: 'Please choose a valid start date.',
      });
      return;
    }
    await saveStartDateValue(parsed.iso);
  }

  // ---------- Box 3: Substack Notes ----------

  function openSubstackModal() {
    setSubstackAccountName('');
    setSubstackCookieText('');
    setSubstackCookieFile(null);
    setSubstackModalError(null);
    setSubstackModalOpen(true);
  }

  function closeSubstackModal() {
    if (verifyingSubstack) return;
    setSubstackModalOpen(false);
  }

  function handleSubstackDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDraggingSubstackFile(false);
    const dropped = e.dataTransfer.files?.[0] || null;
    if (dropped) {
      setSubstackCookieFile(dropped);
      setSubstackModalError(null);
    }
  }

  async function handleConnectSubstackAccount(e: React.FormEvent) {
    e.preventDefault();
    setSubstackModalError(null);

    if (!substackAccountName.trim()) {
      setSubstackModalError('Please enter a name for this Substack account.');
      return;
    }
    if (!substackCookieFile && !substackCookieText.trim()) {
      setSubstackModalError('Please paste your Substack cookie JSON or drop an exported file.');
      return;
    }

    setVerifyingSubstack(true);
    try {
      let response: Response;
      if (substackCookieFile) {
        const formData = new FormData();
        formData.append('accountName', substackAccountName.trim());
        formData.append('cookieFile', substackCookieFile);
        response = await fetch('/api/substack/accounts', {
          method: 'POST',
          body: formData,
        });
      } else {
        response = await fetch('/api/substack/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountName: substackAccountName.trim(),
            cookieInput: substackCookieText.trim(),
          }),
        });
      }

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setSubstackModalError(data.error || 'Could not verify this Substack session.');
        return;
      }

      if (Array.isArray(data.substackAccounts)) {
        setState((prev) => ({ ...prev, substackAccounts: data.substackAccounts }));
      }
      setSubstackModalOpen(false);
      setSubstackFeedback({
        kind: 'success',
        text: `Connected Substack account "${data.account?.name}".`,
      });
      await fetchState();
    } catch {
      setSubstackModalError('Could not reach the server. Please try again.');
    } finally {
      setVerifyingSubstack(false);
    }
  }

  async function handleDeleteSubstackAccount(id: string) {
    setSubstackFeedback(null);
    setState((prev) => ({
      ...prev,
      substackAccounts: prev.substackAccounts.filter((a) => a.id !== id),
      substackBlogs: prev.substackBlogs.filter((b) => b.accountId !== id),
    }));
    try {
      await fetch(`/api/substack/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleConnectSubstackBlog(e: React.FormEvent) {
    e.preventDefault();
    setSubstackBlogFeedback(null);

    if (!substackBlogUrl.trim()) {
      setSubstackBlogFeedback({ kind: 'error', text: 'Please enter a Blogger blog URL.' });
      return;
    }
    if (!selectedSubstackAccountId) {
      setSubstackBlogFeedback({ kind: 'error', text: 'Please connect a Substack account first.' });
      return;
    }

    const parsedDate = dateInputToValue(substackStartDateInput);
    if (!parsedDate.ok) {
      setSubstackBlogFeedback({ kind: 'error', text: 'Please choose a valid start date.' });
      return;
    }

    setConnectingSubstackBlog(true);
    try {
      const response = await fetch('/api/substack/blogs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blogUrl: substackBlogUrl.trim(),
          accountId: selectedSubstackAccountId,
          startDate: parsedDate.iso,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setSubstackBlogFeedback({
          kind: 'error',
          text: data.error || 'Could not connect this blog to Substack Notes.',
        });
        return;
      }

      setSubstackBlogUrl('');
      setSubstackStartDateInput('');
      setState((prev) => ({ ...prev, substackBlogs: [...prev.substackBlogs, data] }));
      setSubstackBlogFeedback({
        kind: 'success',
        text: `Connected "${data.blogName}" to Substack Notes.`,
      });
      await fetchState();
    } catch {
      setSubstackBlogFeedback({
        kind: 'error',
        text: 'Could not reach the server. Please try again.',
      });
    } finally {
      setConnectingSubstackBlog(false);
    }
  }

  async function handleToggleSubstackBlog(blog: SubstackBlog) {
    const nextEnabled = !blog.enabled;
    setState((prev) => ({
      ...prev,
      substackBlogs: prev.substackBlogs.map((item) =>
        item.id === blog.id ? { ...item, enabled: nextEnabled } : item
      ),
    }));
    try {
      const response = await fetch(`/api/substack/blogs/${encodeURIComponent(blog.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (!response.ok) await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleDeleteSubstackBlog(id: string) {
    setState((prev) => ({
      ...prev,
      substackBlogs: prev.substackBlogs.filter((b) => b.id !== id),
    }));
    try {
      await fetch(`/api/substack/blogs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  // ---------- Box 4: Medium ----------

  function openMediumModal() {
    setMediumAccountName('');
    setMediumCookieText('');
    setMediumCookieFile(null);
    setMediumModalError(null);
    setMediumModalOpen(true);
  }

  function closeMediumModal() {
    if (verifyingMedium) return;
    setMediumModalOpen(false);
  }

  function handleMediumDrop(e: React.DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDraggingMediumFile(false);
    const dropped = e.dataTransfer.files?.[0] || null;
    if (dropped) {
      setMediumCookieFile(dropped);
      setMediumModalError(null);
    }
  }

  async function handleConnectMediumAccount(e: React.FormEvent) {
    e.preventDefault();
    setMediumModalError(null);

    if (!mediumAccountName.trim()) {
      setMediumModalError('Please enter a name for this Medium account.');
      return;
    }
    if (!mediumCookieFile && !mediumCookieText.trim()) {
      setMediumModalError(
        'Please paste your Medium Cookie-Editor JSON (sid & uid) or drop an exported file.'
      );
      return;
    }

    setVerifyingMedium(true);
    try {
      let response: Response;
      if (mediumCookieFile) {
        const formData = new FormData();
        formData.append('accountName', mediumAccountName.trim());
        formData.append('cookieFile', mediumCookieFile);
        response = await fetch('/api/medium/accounts', {
          method: 'POST',
          body: formData,
        });
      } else {
        response = await fetch('/api/medium/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            accountName: mediumAccountName.trim(),
            cookieInput: mediumCookieText.trim(),
          }),
        });
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMediumModalError(data.error || 'Could not verify this Medium session.');
        return;
      }

      if (Array.isArray(data.mediumAccounts)) {
        setState((prev) => ({ ...prev, mediumAccounts: data.mediumAccounts }));
      }
      setMediumCookieText('');
      setMediumCookieFile(null);
      setMediumModalOpen(false);
      setMediumFeedback({
        kind: 'success',
        text: `Connected Medium account "${data.account?.name}".`,
      });
      await fetchState();
    } catch {
      setMediumModalError('Could not reach the server. Please try again.');
    } finally {
      setVerifyingMedium(false);
    }
  }

  async function handleDeleteMediumAccount(id: string) {
    setMediumFeedback(null);
    setState((prev) => ({
      ...prev,
      mediumAccounts: prev.mediumAccounts.filter((a) => a.id !== id),
      mediumBlogs: prev.mediumBlogs.filter((b) => b.accountId !== id),
    }));
    try {
      await fetch(`/api/medium/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleConnectMediumBlog(e: React.FormEvent) {
    e.preventDefault();
    setMediumBlogFeedback(null);

    if (!mediumBlogUrl.trim()) {
      setMediumBlogFeedback({ kind: 'error', text: 'Please enter a Blogger blog URL.' });
      return;
    }
    if (!selectedMediumAccountId) {
      setMediumBlogFeedback({ kind: 'error', text: 'Please connect a Medium account first.' });
      return;
    }

    const parsedDate = dateInputToValue(mediumStartDateInput);
    if (!parsedDate.ok) {
      setMediumBlogFeedback({ kind: 'error', text: 'Please choose a valid start date.' });
      return;
    }

    setConnectingMediumBlog(true);
    try {
      const response = await fetch('/api/medium/blogs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blogUrl: mediumBlogUrl.trim(),
          accountId: selectedMediumAccountId,
          startDate: parsedDate.iso,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setMediumBlogFeedback({
          kind: 'error',
          text: data.error || 'Could not connect this blog to Medium.',
        });
        return;
      }

      setMediumBlogUrl('');
      setMediumStartDateInput('');
      setState((prev) => ({ ...prev, mediumBlogs: [...prev.mediumBlogs, data] }));
      setMediumBlogFeedback({
        kind: 'success',
        text: `Connected "${data.blogName}" to Medium.`,
      });
      await fetchState();
    } catch {
      setMediumBlogFeedback({
        kind: 'error',
        text: 'Could not reach the server. Please try again.',
      });
    } finally {
      setConnectingMediumBlog(false);
    }
  }

  async function handleToggleMediumBlog(blog: MediumBlog) {
    const nextEnabled = !blog.enabled;
    setState((prev) => ({
      ...prev,
      mediumBlogs: prev.mediumBlogs.map((item) =>
        item.id === blog.id ? { ...item, enabled: nextEnabled } : item
      ),
    }));
    try {
      const response = await fetch(`/api/medium/blogs/${encodeURIComponent(blog.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: nextEnabled }),
      });
      if (!response.ok) await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleDeleteMediumBlog(id: string) {
    setState((prev) => ({
      ...prev,
      mediumBlogs: prev.mediumBlogs.filter((b) => b.id !== id),
    }));
    try {
      await fetch(`/api/medium/blogs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  // ---------- Box 5: Bluesky ----------

  function openBlueskyModal() {
    setBlueskyModalError(null);
    setBlueskyAccountName('');
    setBlueskyCredsText('');
    setBlueskyCredsFile(null);
    setIsDraggingBlueskyFile(false);
    setBlueskyModalOpen(true);
  }

  function closeBlueskyModal() {
    if (verifyingBluesky) return;
    setBlueskyModalOpen(false);
    setBlueskyModalError(null);
  }

  async function handleConnectBluesky(e: React.FormEvent) {
    e.preventDefault();
    setBlueskyModalError(null);
    setBlueskyFeedback(null);
    if (!blueskyCredsFile && !blueskyCredsText.trim()) {
      setBlueskyModalError('Please paste your Bluesky JSON credentials or upload a JSON file.');
      return;
    }
    setVerifyingBluesky(true);
    try {
      let response: Response;
      if (blueskyCredsFile) {
        const form = new FormData();
        form.append('name', blueskyAccountName.trim() || 'Bluesky Account');
        form.append('cookieFile', blueskyCredsFile);
        response = await fetch('/api/bluesky/accounts', { method: 'POST', body: form });
      } else {
        response = await fetch('/api/bluesky/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: blueskyAccountName.trim() || 'Bluesky Account',
            credentials: blueskyCredsText.trim(),
          }),
        });
      }
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBlueskyModalError(data?.error || 'Could not connect Bluesky account.');
        return;
      }
      setBlueskyModalOpen(false);
      setBlueskyFeedback({
        kind: 'success',
        text: `Connected ${data?.account?.name || 'Bluesky account'} — Day 1 warm-up started (No Links for 20 days).`,
      });
      await fetchState();
    } catch {
      setBlueskyModalError('Could not reach the server to verify Bluesky credentials.');
    } finally {
      setVerifyingBluesky(false);
    }
  }

  async function handleToggleBlueskyLinkMode(acc: BlueskyAccount) {
    if (!acc.linkUnlocked) return;
    setBlueskyFeedback(null);
    setTogglingBlueskyLinkId(acc.id);
    try {
      const response = await fetch(
        `/api/bluesky/accounts/${encodeURIComponent(acc.id)}/link-mode`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled: !acc.linkModeEnabled }),
        }
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBlueskyFeedback({
          kind: 'error',
          text: data?.error || 'Could not update link mode right now.',
        });
      } else {
        await fetchState();
      }
    } catch {
      setBlueskyFeedback({
        kind: 'error',
        text: 'Could not reach the server right now.',
      });
    } finally {
      setTogglingBlueskyLinkId(null);
    }
  }

  async function handleDeleteBlueskyAccount(id: string) {
    setState((prev) => ({
      ...prev,
      blueskyAccounts: prev.blueskyAccounts.filter((a) => a.id !== id),
      blueskyBlogs: prev.blueskyBlogs.filter((b) => b.accountId !== id),
    }));
    try {
      await fetch(`/api/bluesky/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleConnectBlueskyBlog(e: React.FormEvent) {
    e.preventDefault();
    setBlueskyBlogFeedback(null);
    if (!blueskyBlogUrl.trim() || !selectedBlueskyAccountId) {
      setBlueskyBlogFeedback({
        kind: 'error',
        text: 'Enter a Blogger URL and choose a Bluesky account.',
      });
      return;
    }
    setConnectingBlueskyBlog(true);
    try {
      const response = await fetch('/api/bluesky/blogs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          blogUrl: blueskyBlogUrl.trim(),
          accountId: selectedBlueskyAccountId,
          startDate: blueskyStartDateInput || '',
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBlueskyBlogFeedback({
          kind: 'error',
          text: data?.error || 'Could not connect that blog to Bluesky.',
        });
        return;
      }
      setBlueskyBlogUrl('');
      setBlueskyStartDateInput('');
      setBlueskyBlogFeedback({
        kind: 'success',
        text: `Connected ${data?.blog?.blogName || 'blog'} to Bluesky warm-up automation.`,
      });
      await fetchState();
    } catch {
      setBlueskyBlogFeedback({
        kind: 'error',
        text: 'Could not reach the server to connect that blog.',
      });
    } finally {
      setConnectingBlueskyBlog(false);
    }
  }

  async function handleToggleBlueskyBlog(blog: BlueskyBlog) {
    setState((prev) => ({
      ...prev,
      blueskyBlogs: prev.blueskyBlogs.map((b) =>
        b.id === blog.id ? { ...b, enabled: !b.enabled } : b
      ),
    }));
    try {
      await fetch(`/api/bluesky/blogs/${encodeURIComponent(blog.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !blog.enabled }),
      });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  async function handleDeleteBlueskyBlog(id: string) {
    setState((prev) => ({
      ...prev,
      blueskyBlogs: prev.blueskyBlogs.filter((b) => b.id !== id),
    }));
    try {
      await fetch(`/api/bluesky/blogs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await fetchState();
    } catch {
      await fetchState();
    }
  }

  const allTestableBlogs = useMemo(() => {
    const items: Array<{
      key: string;
      platform: 'flipboard' | 'substack' | 'medium' | 'bluesky';
      id: string;
      label: string;
    }> = [];
    for (const b of state.blogs) {
      items.push({
        key: `flipboard:${b.id}`,
        platform: 'flipboard',
        id: b.id,
        label: `Flipboard — ${b.blogName} (${b.magazineName})`,
      });
    }
    for (const b of state.substackBlogs) {
      items.push({
        key: `substack:${b.id}`,
        platform: 'substack',
        id: b.id,
        label: `Substack Notes — ${b.blogName}`,
      });
    }
    for (const b of state.mediumBlogs) {
      items.push({
        key: `medium:${b.id}`,
        platform: 'medium',
        id: b.id,
        label: `Medium — ${b.blogName}`,
      });
    }
    for (const b of state.blueskyBlogs) {
      items.push({
        key: `bluesky:${b.id}`,
        platform: 'bluesky',
        id: b.id,
        label: `Bluesky — ${b.blogName}`,
      });
    }
    return items;
  }, [state.blogs, state.substackBlogs, state.mediumBlogs, state.blueskyBlogs]);

  useEffect(() => {
    if (allTestableBlogs.length === 0) {
      if (activityTestTarget) setActivityTestTarget('');
      return;
    }
    if (!allTestableBlogs.some((item) => item.key === activityTestTarget)) {
      setActivityTestTarget(allTestableBlogs[0].key);
    }
  }, [allTestableBlogs, activityTestTarget]);

  async function handleTestPost(
    platform: 'flipboard' | 'substack' | 'medium' | 'bluesky',
    blogId: string,
    source: 'setup' | 'activity' = 'setup'
  ) {
    const key = `${platform}:${blogId}`;
    setTestingPostKey(key);
    const setTargetFeedback =
      source === 'activity'
        ? setActivityTestFeedback
        : platform === 'flipboard'
          ? setFlipTestFeedback
          : platform === 'substack'
            ? setSubstackTestFeedback
            : platform === 'bluesky'
              ? setBlueskyTestFeedback
              : setMediumTestFeedback;

    setTargetFeedback(null);
    const endpoint =
      platform === 'flipboard'
        ? `/api/blogs/${encodeURIComponent(blogId)}/test-post`
        : platform === 'substack'
          ? `/api/substack/blogs/${encodeURIComponent(blogId)}/test-post`
          : platform === 'bluesky'
            ? `/api/bluesky/blogs/${encodeURIComponent(blogId)}/test-post`
            : `/api/medium/blogs/${encodeURIComponent(blogId)}/test-post`;

    try {
      const response = await fetch(endpoint, { method: 'POST' });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        setTargetFeedback({
          kind: 'error',
          text: data?.error || 'Could not publish the test post right now.',
        });
      } else {
        setTargetFeedback({
          kind: 'success',
          text: data?.message || 'Test post published successfully!',
        });
      }
      await fetchState();
    } catch {
      setTargetFeedback({
        kind: 'error',
        text: 'Could not reach the server to run the test post.',
      });
    } finally {
      setTestingPostKey(null);
    }
  }

  async function handleCheckNow() {
    setTriggeringCheck(true);
    try {
      await fetch('/api/check-now', { method: 'POST' });
      setActiveTab('activity');
      await fetchState();
    } finally {
      setTriggeringCheck(false);
    }
  }

  const previewSrc =
    state.hasLastFlip && state.lastFlipUpdatedAt
      ? `/last-flip.png?t=${state.lastFlipUpdatedAt}`
      : state.hasLastFlip
        ? '/last-flip.png'
        : null;

  return (
    <div className="min-h-screen bg-[#F8F9FA] text-[#0F172A]">
      {/* Clean 3-zone Top Bar (ONLY 2 Tabs: Setup & Activity) */}
      <header className="sticky top-0 z-20 border-b border-slate-200 bg-white">
        <div className="mx-auto flex h-16 max-w-4xl items-center justify-between gap-8 px-6">
          <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
            <span
              className="flex h-7 w-7 items-center justify-center rounded-md bg-[#E12828] text-sm font-bold text-white"
              aria-hidden="true"
            >
              F
            </span>
            <span className="text-base font-bold tracking-tight text-slate-900">FlipBridge</span>
          </div>

          <nav className="flex items-center gap-6" aria-label="Main navigation">
            <button
              type="button"
              onClick={() => setActiveTab('setup')}
              className={`relative flex h-16 items-center text-sm font-semibold whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/40 ${
                activeTab === 'setup'
                  ? 'text-slate-950'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              1. Setup
              {activeTab === 'setup' && (
                <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-[#E12828]" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('activity')}
              className={`relative flex h-16 items-center text-sm font-semibold whitespace-nowrap shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/40 ${
                activeTab === 'activity'
                  ? 'text-slate-950'
                  : 'text-slate-500 hover:text-slate-900'
              }`}
            >
              2. Activity
              {activeTab === 'activity' && (
                <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-[#E12828]" />
              )}
            </button>
          </nav>

          <button
            type="button"
            onClick={() => void handleCheckNow()}
            disabled={triggeringCheck || state.isChecking}
            className="inline-flex h-10 items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 whitespace-nowrap shrink-0 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/40 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <RefreshCw
              className={`h-4 w-4 ${state.isChecking || triggeringCheck ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            {state.isChecking ? 'Checking...' : 'Check Now'}
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-4xl px-6 py-10">
        {loading ? (
          <div className="space-y-6">
            <div className="h-44 rounded-xl border border-slate-200 bg-white p-6" />
            <div className="h-56 rounded-xl border border-slate-200 bg-white p-6" />
            <div className="h-48 rounded-xl border border-slate-200 bg-white p-6" />
            <div className="h-48 rounded-xl border border-slate-200 bg-white p-6" />
          </div>
        ) : activeTab === 'setup' ? (
          <div className="space-y-8">
            {/* Backup & Reset Toolbar */}
            <section
              aria-label="Backup and reset tools"
              className="rounded-xl border border-slate-200 bg-white px-5 py-4 sm:px-6"
            >
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-slate-900">Backup &amp; Reset</p>
                  <p className="text-xs text-slate-500">
                    Save or restore all connected accounts, cookies, blog mappings, and settings.
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => void handleDownloadBackup()}
                    disabled={downloadingBackup || restoringBackup || resettingData}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/15 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {downloadingBackup ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    Download Backup (.json)
                  </button>

                  <input
                    ref={restoreFileInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={(e) => void handleRestoreBackupFile(e.target.files?.[0] || null)}
                    className="sr-only"
                  />
                  <button
                    type="button"
                    onClick={() => restoreFileInputRef.current?.click()}
                    disabled={downloadingBackup || restoringBackup || resettingData}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3.5 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/15 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {restoringBackup ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {restoringBackup ? 'Restoring...' : 'Restore Backup (.json)'}
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setBackupFeedback(null);
                      setResetModalOpen(true);
                    }}
                    disabled={downloadingBackup || restoringBackup || resettingData}
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-lg border border-red-200 bg-white px-3.5 text-xs font-semibold text-[#DC2626] whitespace-nowrap transition-colors hover:bg-red-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#DC2626]/25 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                    Reset All Data
                  </button>
                </div>
              </div>

              <InlineFeedback feedback={backupFeedback} />
            </section>

            {/* Box 1: Gemini AI Settings (Managed via Settings > Secrets) */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <Sparkles className="h-5 w-5 text-[#E12828]" aria-hidden="true" />
                    <h1 className="text-lg font-semibold tracking-tight text-slate-900">
                      1. Gemini AI Settings
                    </h1>
                    {state.geminiReady ? (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A34A] whitespace-nowrap">
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        Ready
                        {state.geminiPool && state.geminiPool.totalKeys > 0
                          ? ` · ${state.geminiPool.availableKeys}/${state.geminiPool.totalKeys} ${
                              state.geminiPool.totalKeys === 1 ? 'key' : 'keys'
                            } active`
                          : ''}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-xs font-medium text-[#D97706] whitespace-nowrap">
                        <AlertCircle className="h-3.5 w-3.5" aria-hidden="true" />
                        Add key in Settings &gt; Secrets
                      </span>
                    )}
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    Gemini AI runs automatically on the server with multi-key rotation using your
                    environment secrets (GEMINI_API_KEYS, GEMINI_API_KEY_1–5, or GEMINI_API_KEY).
                    Choose which platforms should use AI writing below.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => void handleTestGemini()}
                  disabled={testingGemini}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-800 whitespace-nowrap shrink-0 transition-colors hover:border-slate-300 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/30 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {testingGemini ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles className="h-4 w-4 text-[#E12828]" aria-hidden="true" />
                  )}
                  {testingGemini ? 'Testing...' : 'Test Gemini AI'}
                </button>
              </div>

              <div className="mt-6 divide-y divide-slate-100 border-t border-slate-100">
                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      Flipboard Auto-Hashtags
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Adds 3–5 relevant trending hashtags to the caption before flipping each post.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={state.geminiFlipboardHashtags}
                    disabled={savingGeminiKey === 'geminiFlipboardHashtags'}
                    onToggle={() => void handleToggleGeminiSetting('geminiFlipboardHashtags')}
                    label={state.geminiFlipboardHashtags ? 'On' : 'Off'}
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      Substack Notes Hook &amp; First Comment
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Writes a high-curiosity 5–6 line Note with hashtags (no link in the body),
                      then automatically replies with the direct blog link as the first comment.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={state.geminiSubstackSummaries}
                    disabled={savingGeminiKey === 'geminiSubstackSummaries'}
                    onToggle={() => void handleToggleGeminiSetting('geminiSubstackSummaries')}
                    label={state.geminiSubstackSummaries ? 'On' : 'Off'}
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5">
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      Medium Daily Articles
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Writes a crisp ~300-word article with featured blog image, catchy headline,
                      2–3 short paragraphs, blog link, and 4–5 hashtags.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={state.geminiMediumArticles}
                    disabled={savingGeminiKey === 'geminiMediumArticles'}
                    onToggle={() => void handleToggleGeminiSetting('geminiMediumArticles')}
                    label={state.geminiMediumArticles ? 'On' : 'Off'}
                  />
                </div>

                <div className="flex items-center justify-between gap-4 pt-3.5">
                  <div>
                    <p className="text-sm font-medium text-slate-900">
                      Bluesky Warm-Up Captions &amp; Hashtags
                    </p>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Writes an engaging 2–3 line news caption + 2 hashtags with zero links during
                      Days 1–20, then balances image-only and link-card posts from Day 21+.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={state.geminiBlueskyCaptions}
                    disabled={savingGeminiKey === 'geminiBlueskyCaptions'}
                    onToggle={() => void handleToggleGeminiSetting('geminiBlueskyCaptions')}
                    label={state.geminiBlueskyCaptions ? 'On' : 'Off'}
                  />
                </div>
              </div>

              <InlineFeedback feedback={geminiFeedback} />
            </section>

            {/* Box 2: Flipboard Automation */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="text-lg font-semibold tracking-tight text-slate-900">
                    2. Flipboard Automation
                  </h2>
                  <p className="mt-1 text-sm text-slate-500">
                    Connect Flipboard accounts and Blogger blogs. Posts are checked every 10 minutes
                    and flipped with 3–5 trending Gemini hashtags and a 20-minute safety gap.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={openFlipModal}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[#E12828] px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-[#C81E1E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/40"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Connect Flipboard Account
                </button>
              </div>

              <InlineFeedback feedback={flipboardFeedback} />

              {/* Flipboard Accounts List */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                <h3 className="mb-3 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Flipboard Accounts
                </h3>
                {state.accounts.length === 0 ? (
                  <p className="text-sm text-slate-400">
                    No Flipboard accounts connected yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.accounts.map((acc) => {
                      const showInlineAdd =
                        openAddMagAccountId === acc.id || acc.magazines.length === 0;
                      const isAddingHere = addingMagAccountId === acc.id;
                      return (
                        <li key={acc.id} className="py-3.5 first:pt-0 last:pb-0">
                          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2.5">
                                <p className="truncate text-sm font-medium text-slate-900">
                                  {acc.name}
                                </p>
                                <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A34A] whitespace-nowrap shrink-0">
                                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                  {acc.status || 'Connected'}
                                </span>
                              </div>
                              <p className="mt-0.5 truncate text-xs text-slate-500">
                                {acc.magazines.length}{' '}
                                {acc.magazines.length === 1 ? 'magazine' : 'magazines'}
                                {acc.magazines.length > 0 &&
                                  ` · ${acc.magazines.slice(0, 4).join(', ')}`}
                                {acc.magazines.length > 4
                                  ? ` +${acc.magazines.length - 4} more`
                                  : ''}
                              </p>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <button
                                type="button"
                                onClick={() =>
                                  setOpenAddMagAccountId((prev) =>
                                    prev === acc.id ? null : acc.id
                                  )
                                }
                                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/30"
                              >
                                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                                Add Magazine
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleDeleteFlipboardAccount(acc.id)}
                                aria-label={`Delete ${acc.name}`}
                                className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap shrink-0 transition-colors hover:bg-red-50 hover:text-[#DC2626] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#DC2626]/30"
                              >
                                <Trash2 className="h-4 w-4" aria-hidden="true" />
                                Delete
                              </button>
                            </div>
                          </div>

                          {showInlineAdd && (
                            <form
                              onSubmit={(e) => void handleAddMagazine(acc.id, e)}
                              className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-center"
                            >
                              <input
                                type="text"
                                value={manualMagInputs[acc.id] || ''}
                                onChange={(e) =>
                                  setManualMagInputs((prev) => ({
                                    ...prev,
                                    [acc.id]: e.target.value,
                                  }))
                                }
                                disabled={isAddingHere}
                                placeholder="Paste Flipboard magazine URL (https://flipboard.com/@user/mag-id) or Magazine Name"
                                className="h-10 flex-1 rounded-lg border border-slate-200 bg-slate-50/70 px-3 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:bg-white focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                              />
                              <button
                                type="submit"
                                disabled={isAddingHere}
                                className="inline-flex h-10 items-center justify-center gap-1.5 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
                              >
                                {isAddingHere && (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                                )}
                                {isAddingHere ? 'Adding...' : 'Add'}
                              </button>
                            </form>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>

              {/* Connect Blogs to Flipboard Form */}
              <div className="mt-6 border-t border-slate-100 pt-6">
                <h3 className="mb-4 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Connect Blogs to Flipboard
                </h3>

                <form onSubmit={handleConnectBlog} className="space-y-4">
                  <div>
                    <label
                      htmlFor="blog-url"
                      className="mb-1.5 block text-sm font-medium text-slate-700"
                    >
                      Blogger Blog URL
                    </label>
                    <input
                      id="blog-url"
                      type="text"
                      value={blogUrl}
                      onChange={(e) => setBlogUrl(e.target.value)}
                      placeholder="https://yourblog.blogspot.com"
                      className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                    />
                  </div>

                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="flipboard-account"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Flipboard Account
                      </label>
                      <select
                        id="flipboard-account"
                        value={selectedAccountId}
                        onChange={(e) => setSelectedAccountId(e.target.value)}
                        disabled={state.accounts.length === 0}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {state.accounts.length === 0 ? (
                          <option value="">Connect a Flipboard account first</option>
                        ) : (
                          state.accounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name}
                            </option>
                          ))
                        )}
                      </select>
                    </div>

                    <div>
                      <label
                        htmlFor="flipboard-magazine"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Magazine
                      </label>
                      <select
                        id="flipboard-magazine"
                        value={selectedMagazine}
                        onChange={(e) => setSelectedMagazine(e.target.value)}
                        disabled={!selectedAccount || selectedAccount.magazines.length === 0}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {!selectedAccount || selectedAccount.magazines.length === 0 ? (
                          <option value="">No magazines available</option>
                        ) : (
                          selectedAccount.magazines.map((mag) => (
                            <option key={mag} value={mag}>
                              {mag}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-col gap-4 pt-1 sm:flex-row sm:items-end sm:justify-between">
                    <div>
                      <span className="mb-1.5 block text-sm font-medium text-slate-700">
                        Daily Flip Mode
                      </span>
                      <div className="inline-flex rounded-lg bg-slate-100 p-1">
                        <button
                          type="button"
                          onClick={() => setFlipMode(1)}
                          className={`rounded-md px-3.5 py-2 text-sm font-medium whitespace-nowrap transition-colors ${
                            flipMode === 1
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          1 time per post
                        </button>
                        <button
                          type="button"
                          onClick={() => setFlipMode(3)}
                          className={`rounded-md px-3.5 py-2 text-sm font-medium whitespace-nowrap transition-colors ${
                            flipMode === 3
                              ? 'bg-white text-slate-900 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          3 times per post (every 5 hours)
                        </button>
                      </div>
                    </div>

                    <button
                      type="submit"
                      disabled={connectingBlog || state.accounts.length === 0}
                      className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-[#E12828] px-6 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-[#C81E1E] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E12828]/40 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {connectingBlog && (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      )}
                      {connectingBlog ? 'Connecting...' : 'Connect'}
                    </button>
                  </div>
                </form>

                <InlineFeedback feedback={blogFeedback} />
              </div>

              {/* Start Automation From Date & Safety Rules */}
              <form
                onSubmit={handleSaveStartDate}
                className="mt-6 border-t border-slate-100 pt-5"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <div className="flex-1">
                    <label
                      htmlFor="start-automation-date"
                      className="mb-1.5 block text-sm font-medium text-slate-700"
                    >
                      Start Automation From Date
                    </label>
                    <input
                      id="start-automation-date"
                      type="date"
                      value={startDateInput}
                      onChange={(e) => {
                        setStartDateInput(e.target.value);
                        setStartDateDirty(true);
                        setScheduleFeedback(null);
                      }}
                      disabled={savingStartDate}
                      className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:opacity-60"
                    />
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="submit"
                      disabled={savingStartDate}
                      className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                      {savingStartDate && (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      )}
                      {savingStartDate ? 'Saving...' : 'Save Start Date'}
                    </button>
                    {(state.startDate || startDateInput) && (
                      <button
                        type="button"
                        disabled={savingStartDate}
                        onClick={() => void saveStartDateValue(null)}
                        className="inline-flex h-11 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-600 whitespace-nowrap transition-colors hover:bg-slate-50 hover:text-slate-900 disabled:opacity-60"
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>

                <p className="mt-2 text-xs text-slate-500">
                  Strictly uses each post&apos;s exact publish date: only posts published on or
                  after 00:00:00 of this date are picked. Older posts from previous days are skipped
                  and noted in Activity. Strict 20-minute gap between every flip.
                </p>

                <InlineFeedback feedback={scheduleFeedback} />
              </form>

              {/* Connected Flipboard Blogs */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                {state.blogs.length === 0 ? (
                  <p className="text-sm text-slate-400">No Blogger blogs connected to Flipboard yet.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.blogs.map((blog) => {
                      const account = accountsById.get(blog.accountId);
                      const safeHref = isSafeExternalUrl(blog.blogUrl) ? blog.blogUrl : undefined;
                      return (
                        <li
                          key={blog.id}
                          className="flex flex-col gap-3 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0">
                            {safeHref ? (
                              <a
                                href={safeHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block truncate text-sm font-medium text-slate-900 hover:underline"
                              >
                                {blog.blogName}
                              </a>
                            ) : (
                              <span className="block truncate text-sm font-medium text-slate-900">
                                {blog.blogName}
                              </span>
                            )}
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                              <span>{account ? account.name : 'Removed Account'}</span>
                              <span aria-hidden="true">·</span>
                              <span>{blog.magazineName}</span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {blog.flipMode === 3
                                  ? '3 times per post (every 5 hours)'
                                  : '1 time per post'}
                              </span>
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={testingPostKey !== null}
                              onClick={() => void handleTestPost('flipboard', blog.id, 'setup')}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-55"
                            >
                              {testingPostKey === `flipboard:${blog.id}` ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {testingPostKey === `flipboard:${blog.id}`
                                ? 'Posting...'
                                : 'Test Post Now'}
                            </button>
                            <ToggleSwitch
                              checked={blog.enabled}
                              onToggle={() => void handleToggleBlog(blog)}
                              label={blog.enabled ? 'On' : 'Off'}
                            />
                            <button
                              type="button"
                              onClick={() => void handleDeleteBlog(blog.id)}
                              aria-label={`Delete ${blog.blogName}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap transition-colors hover:bg-red-50 hover:text-[#DC2626] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#DC2626]/30"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                              Delete
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <InlineFeedback feedback={flipTestFeedback} />
              </div>
            </section>

            {/* Box 3: Substack Notes Automation */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <MessageSquareText className="h-5 w-5 text-slate-700" aria-hidden="true" />
                    <h2 className="text-lg font-semibold tracking-tight text-slate-900">
                      3. Substack Notes Automation
                    </h2>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    Auto-publish every 2 hours with a high-curiosity 5–6 line Gemini Note (no URL in
                    the main body) and the blog link posted automatically as the first comment.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={openSubstackModal}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/30"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Connect Substack Account
                </button>
              </div>

              <InlineFeedback feedback={substackFeedback} />

              {/* Substack Accounts List */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                <h3 className="mb-3 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Substack Accounts
                </h3>
                {state.substackAccounts.length === 0 ? (
                  <p className="text-sm text-slate-400">No Substack accounts connected yet.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.substackAccounts.map((acc) => (
                      <li
                        key={acc.id}
                        className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2.5">
                            <p className="truncate text-sm font-medium text-slate-900">
                              {acc.name}
                            </p>
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A34A] whitespace-nowrap shrink-0">
                              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                              {acc.status || 'Connected'}
                            </span>
                          </div>
                          {acc.handle && (
                            <p className="mt-0.5 truncate text-xs text-slate-500">@{acc.handle}</p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteSubstackAccount(acc.id)}
                          aria-label={`Delete ${acc.name}`}
                          className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap shrink-0 transition-colors hover:bg-red-50 hover:text-[#DC2626]"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Connect Blogs to Substack Notes Form */}
              <div className="mt-6 border-t border-slate-100 pt-6">
                <h3 className="mb-4 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Connect Blogs to Substack Notes
                </h3>

                <form onSubmit={handleConnectSubstackBlog} className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="substack-blog-url"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Blogger Blog URL
                      </label>
                      <input
                        id="substack-blog-url"
                        type="text"
                        value={substackBlogUrl}
                        onChange={(e) => setSubstackBlogUrl(e.target.value)}
                        placeholder="https://yourblog.blogspot.com"
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="substack-account"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Substack Account
                      </label>
                      <select
                        id="substack-account"
                        value={selectedSubstackAccountId}
                        onChange={(e) => setSelectedSubstackAccountId(e.target.value)}
                        disabled={state.substackAccounts.length === 0}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {state.substackAccounts.length === 0 ? (
                          <option value="">Connect a Substack account first</option>
                        ) : (
                          state.substackAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label
                        htmlFor="substack-start-date"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Start Date <span className="font-normal text-slate-400">(Optional)</span>
                      </label>
                      <input
                        id="substack-start-date"
                        type="date"
                        value={substackStartDateInput}
                        onChange={(e) => setSubstackStartDateInput(e.target.value)}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={connectingSubstackBlog || state.substackAccounts.length === 0}
                      className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-6 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {connectingSubstackBlog && (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      )}
                      {connectingSubstackBlog ? 'Connecting...' : 'Connect'}
                    </button>
                  </div>
                </form>

                <p className="mt-2 text-xs text-slate-500">
                  Only posts published on or after 00:00:00 of the start date are picked (spaced 2
                  hours apart). Older posts from previous days are strictly skipped.
                </p>

                <InlineFeedback feedback={substackBlogFeedback} />
              </div>

              {/* Connected Substack Blogs */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                {state.substackBlogs.length === 0 ? (
                  <p className="text-sm text-slate-400">
                    No Blogger blogs connected to Substack Notes yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.substackBlogs.map((blog) => {
                      const account = substackAccountsById.get(blog.accountId);
                      const safeHref = isSafeExternalUrl(blog.blogUrl) ? blog.blogUrl : undefined;
                      return (
                        <li
                          key={blog.id}
                          className="flex flex-col gap-3 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0">
                            {safeHref ? (
                              <a
                                href={safeHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block truncate text-sm font-medium text-slate-900 hover:underline"
                              >
                                {blog.blogName}
                              </a>
                            ) : (
                              <span className="block truncate text-sm font-medium text-slate-900">
                                {blog.blogName}
                              </span>
                            )}
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                              <span>{account ? account.name : 'Removed Account'}</span>
                              <span aria-hidden="true">·</span>
                              <span>Every 2 hours</span>
                              {blog.startDate && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>From {formatDateLabel(blog.startDate)}</span>
                                </>
                              )}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={testingPostKey !== null}
                              onClick={() => void handleTestPost('substack', blog.id, 'setup')}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-55"
                            >
                              {testingPostKey === `substack:${blog.id}` ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {testingPostKey === `substack:${blog.id}`
                                ? 'Posting...'
                                : 'Test Post Now'}
                            </button>
                            <ToggleSwitch
                              checked={blog.enabled}
                              onToggle={() => void handleToggleSubstackBlog(blog)}
                              label={blog.enabled ? 'On' : 'Off'}
                            />
                            <button
                              type="button"
                              onClick={() => void handleDeleteSubstackBlog(blog.id)}
                              aria-label={`Delete ${blog.blogName}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap transition-colors hover:bg-red-50 hover:text-[#DC2626]"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                              Delete
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <InlineFeedback feedback={substackTestFeedback} />
              </div>
            </section>

            {/* Box 4: Medium Automation */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <BookOpen className="h-5 w-5 text-slate-700" aria-hidden="true" />
                    <h2 className="text-lg font-semibold tracking-tight text-slate-900">
                      4. Medium Automation
                    </h2>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    Connect Medium accounts with Cookie-Editor JSON (sid &amp; uid) to publish 1
                    latest post per blog per day as a ~300-word Gemini AI article with its featured
                    image, spaced 6 hours apart per account.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={openMediumModal}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900/30"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Connect Medium Account
                </button>
              </div>

              <InlineFeedback feedback={mediumFeedback} />

              {/* Medium Accounts List */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                <h3 className="mb-3 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Medium Accounts
                </h3>
                {state.mediumAccounts.length === 0 ? (
                  <p className="text-sm text-slate-400">No Medium accounts connected yet.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.mediumAccounts.map((acc) => (
                      <li
                        key={acc.id}
                        className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-2.5">
                            <p className="truncate text-sm font-medium text-slate-900">
                              {acc.name}
                            </p>
                            <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A34A] whitespace-nowrap shrink-0">
                              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                              {acc.status || 'Connected'}
                            </span>
                          </div>
                          {acc.username && (
                            <p className="mt-0.5 truncate text-xs text-slate-500">@{acc.username}</p>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleDeleteMediumAccount(acc.id)}
                          aria-label={`Delete ${acc.name}`}
                          className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap shrink-0 transition-colors hover:bg-red-50 hover:text-[#DC2626]"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                          Delete
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Connect Blogs to Medium Form */}
              <div className="mt-6 border-t border-slate-100 pt-6">
                <h3 className="mb-4 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Connect Blogs to Medium
                </h3>

                <form onSubmit={handleConnectMediumBlog} className="space-y-4">
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="medium-blog-url"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Blogger Blog URL
                      </label>
                      <input
                        id="medium-blog-url"
                        type="text"
                        value={mediumBlogUrl}
                        onChange={(e) => setMediumBlogUrl(e.target.value)}
                        placeholder="https://yourblog.blogspot.com"
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="medium-account"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Medium Account
                      </label>
                      <select
                        id="medium-account"
                        value={selectedMediumAccountId}
                        onChange={(e) => setSelectedMediumAccountId(e.target.value)}
                        disabled={state.mediumAccounts.length === 0}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {state.mediumAccounts.length === 0 ? (
                          <option value="">Connect a Medium account first</option>
                        ) : (
                          state.mediumAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label
                        htmlFor="medium-start-date"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Start Date <span className="font-normal text-slate-400">(Optional)</span>
                      </label>
                      <input
                        id="medium-start-date"
                        type="date"
                        value={mediumStartDateInput}
                        onChange={(e) => setMediumStartDateInput(e.target.value)}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={connectingMediumBlog || state.mediumAccounts.length === 0}
                      className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-6 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {connectingMediumBlog && (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      )}
                      {connectingMediumBlog ? 'Connecting...' : 'Connect'}
                    </button>
                  </div>
                </form>

                <p className="mt-2 text-xs text-slate-500">
                  Strictly 1 latest post per blog every 24 hours (on or after 00:00:00 of the start
                  date), never repeating a URL. Posts on the same Medium account are spaced at least
                  6 hours apart to keep your account safe.
                </p>

                <InlineFeedback feedback={mediumBlogFeedback} />
              </div>

              {/* Connected Medium Blogs */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                {state.mediumBlogs.length === 0 ? (
                  <p className="text-sm text-slate-400">
                    No Blogger blogs connected to Medium yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.mediumBlogs.map((blog) => {
                      const account = mediumAccountsById.get(blog.accountId);
                      const safeHref = isSafeExternalUrl(blog.blogUrl) ? blog.blogUrl : undefined;
                      return (
                        <li
                          key={blog.id}
                          className="flex flex-col gap-3 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0">
                            {safeHref ? (
                              <a
                                href={safeHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block truncate text-sm font-medium text-slate-900 hover:underline"
                              >
                                {blog.blogName}
                              </a>
                            ) : (
                              <span className="block truncate text-sm font-medium text-slate-900">
                                {blog.blogName}
                              </span>
                            )}
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                              <span>{account ? account.name : 'Removed Account'}</span>
                              <span aria-hidden="true">·</span>
                              <span>1 latest post daily · 6h gap</span>
                              {blog.startDate && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>From {formatDateLabel(blog.startDate)}</span>
                                </>
                              )}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={testingPostKey !== null}
                              onClick={() => void handleTestPost('medium', blog.id, 'setup')}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-55"
                            >
                              {testingPostKey === `medium:${blog.id}` ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {testingPostKey === `medium:${blog.id}`
                                ? 'Posting...'
                                : 'Test Post Now'}
                            </button>
                            <ToggleSwitch
                              checked={blog.enabled}
                              onToggle={() => void handleToggleMediumBlog(blog)}
                              label={blog.enabled ? 'On' : 'Off'}
                            />
                            <button
                              type="button"
                              onClick={() => void handleDeleteMediumBlog(blog.id)}
                              aria-label={`Delete ${blog.blogName}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap transition-colors hover:bg-red-50 hover:text-[#DC2626]"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                              Delete
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <InlineFeedback feedback={mediumTestFeedback} />
              </div>
            </section>

            {/* Box 5: Bluesky Automation (Smart 30-Day Warm-Up) */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="h-5 w-5 text-sky-600" aria-hidden="true" />
                    <h2 className="text-lg font-semibold tracking-tight text-slate-900">
                      5. Bluesky Automation
                    </h2>
                  </div>
                  <p className="mt-1 text-sm text-slate-500">
                    Smart 30-day warm-up engine: Days 1–2 (2/day), Days 3–7 (3/day), Days 8–20
                    (4–5/day) with image-only posts and zero links. Day 21+ unlocks balanced image
                    and link-card posts spaced 2–3 hours apart.
                  </p>
                </div>

                <button
                  type="button"
                  onClick={openBlueskyModal}
                  className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-sky-600 px-5 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-sky-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-600/30"
                >
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Connect Bluesky Account
                </button>
              </div>

              <InlineFeedback feedback={blueskyFeedback} />

              {/* Bluesky Accounts List */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                <h3 className="mb-3 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Bluesky Accounts
                </h3>
                {state.blueskyAccounts.length === 0 ? (
                  <p className="text-sm text-slate-400">No Bluesky accounts connected yet.</p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.blueskyAccounts.map((acc) => (
                      <li key={acc.id} className="space-y-3 py-3.5 first:pt-0 last:pb-0">
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2.5">
                              <p className="truncate text-sm font-medium text-slate-900">
                                {acc.name}
                              </p>
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-[#16A34A] whitespace-nowrap shrink-0">
                                <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                                {acc.status || 'Connected'}
                              </span>
                            </div>
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                              {acc.handle && <span>@{acc.handle}</span>}
                              {acc.handle && <span aria-hidden="true">·</span>}
                              <span className="font-medium text-slate-700">
                                Day {acc.warmupDay}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>{acc.phaseLabel}</span>
                              <span aria-hidden="true">·</span>
                              <span className="font-mono-tabular">
                                {acc.todayCount}/{acc.dailyMax} today
                              </span>
                            </p>
                          </div>

                          <div className="flex items-center gap-2 shrink-0">
                            <button
                              type="button"
                              onClick={() => void handleDeleteBlueskyAccount(acc.id)}
                              aria-label={`Delete ${acc.name}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap transition-colors hover:bg-red-50 hover:text-[#DC2626]"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                              Remove
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-col gap-2 rounded-lg border border-slate-100 bg-slate-50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="flex items-start gap-2.5">
                            {acc.linkUnlocked ? (
                              <ShieldCheck
                                className="mt-0.5 h-4 w-4 shrink-0 text-[#16A34A]"
                                aria-hidden="true"
                              />
                            ) : (
                              <Lock
                                className="mt-0.5 h-4 w-4 shrink-0 text-slate-400"
                                aria-hidden="true"
                              />
                            )}
                            <div>
                              <p className="text-xs font-semibold text-slate-800">
                                Enable Sending with Link (Day 21+ Mode)
                              </p>
                              <p className="text-xs text-slate-500">
                                {acc.linkUnlocked
                                  ? `Unlocked! Balancing ${acc.todayImageCount}/3 image-only and ${acc.todayLinkCount}/3 link-card posts today.`
                                  : `Locked during warm-up (${Math.max(0, 21 - acc.warmupDay)} ${
                                      21 - acc.warmupDay === 1 ? 'day' : 'days'
                                    } left). Image-only posts keep your account safe.`}
                              </p>
                            </div>
                          </div>
                          <ToggleSwitch
                            checked={acc.linkModeEnabled}
                            disabled={!acc.linkUnlocked || togglingBlueskyLinkId === acc.id}
                            onToggle={() => void handleToggleBlueskyLinkMode(acc)}
                            label={
                              acc.linkUnlocked
                                ? acc.linkModeEnabled
                                  ? 'Balanced'
                                  : 'No Links'
                                : 'Locked'
                            }
                          />
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Connect Blog to Bluesky */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                <h3 className="mb-3 text-xs font-semibold tracking-wide text-slate-500 uppercase">
                  Connect Blogs to Bluesky
                </h3>
                <form onSubmit={(e) => void handleConnectBlueskyBlog(e)} className="space-y-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <label
                        htmlFor="bluesky-blog-url"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Blogger Blog URL
                      </label>
                      <input
                        id="bluesky-blog-url"
                        type="text"
                        value={blueskyBlogUrl}
                        onChange={(e) => setBlueskyBlogUrl(e.target.value)}
                        placeholder="https://yourblog.blogspot.com"
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                      />
                    </div>

                    <div>
                      <label
                        htmlFor="bluesky-account-select"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Bluesky Account
                      </label>
                      <select
                        id="bluesky-account-select"
                        value={selectedBlueskyAccountId}
                        onChange={(e) => setSelectedBlueskyAccountId(e.target.value)}
                        disabled={state.blueskyAccounts.length === 0}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10 disabled:bg-slate-50 disabled:text-slate-400"
                      >
                        {state.blueskyAccounts.length === 0 ? (
                          <option value="">Connect a Bluesky account first</option>
                        ) : (
                          state.blueskyAccounts.map((acc) => (
                            <option key={acc.id} value={acc.id}>
                              {acc.name} {acc.handle ? `(@${acc.handle})` : ''} — Day {acc.warmupDay}
                            </option>
                          ))
                        )}
                      </select>
                    </div>
                  </div>

                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <div className="flex-1">
                      <label
                        htmlFor="bluesky-start-date"
                        className="mb-1.5 block text-sm font-medium text-slate-700"
                      >
                        Start Date <span className="font-normal text-slate-400">(Optional)</span>
                      </label>
                      <input
                        id="bluesky-start-date"
                        type="date"
                        value={blueskyStartDateInput}
                        onChange={(e) => setBlueskyStartDateInput(e.target.value)}
                        className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                      />
                    </div>

                    <button
                      type="submit"
                      disabled={connectingBlueskyBlog || state.blueskyAccounts.length === 0}
                      className="inline-flex h-11 items-center justify-center gap-2 rounded-lg bg-slate-900 px-6 text-sm font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {connectingBlueskyBlog && (
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                      )}
                      {connectingBlueskyBlog ? 'Connecting...' : 'Connect'}
                    </button>
                  </div>
                </form>

                <p className="mt-2 text-xs text-slate-500">
                  Fetches post thumbnails and publishes naturally spaced posts (2–3 hours apart).
                  Days 1–20 strictly send image + caption + 2 hashtags with zero links.
                </p>

                <InlineFeedback feedback={blueskyBlogFeedback} />
              </div>

              {/* Connected Bluesky Blogs */}
              <div className="mt-6 border-t border-slate-100 pt-5">
                {state.blueskyBlogs.length === 0 ? (
                  <p className="text-sm text-slate-400">
                    No Blogger blogs connected to Bluesky yet.
                  </p>
                ) : (
                  <ul className="divide-y divide-slate-100">
                    {state.blueskyBlogs.map((blog) => {
                      const account = blueskyAccountsById.get(blog.accountId);
                      const safeHref = isSafeExternalUrl(blog.blogUrl) ? blog.blogUrl : undefined;
                      return (
                        <li
                          key={blog.id}
                          className="flex flex-col gap-3 py-3.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
                        >
                          <div className="min-w-0">
                            {safeHref ? (
                              <a
                                href={safeHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block truncate text-sm font-medium text-slate-900 hover:underline"
                              >
                                {blog.blogName}
                              </a>
                            ) : (
                              <span className="block truncate text-sm font-medium text-slate-900">
                                {blog.blogName}
                              </span>
                            )}
                            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                              <span>{account ? account.name : 'Removed Account'}</span>
                              {account && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    Day {account.warmupDay} ({account.todayCount}/{account.dailyMax}{' '}
                                    today)
                                  </span>
                                </>
                              )}
                              {blog.startDate && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>From {formatDateLabel(blog.startDate)}</span>
                                </>
                              )}
                            </p>
                          </div>

                          <div className="flex flex-wrap items-center gap-2 shrink-0">
                            <button
                              type="button"
                              disabled={testingPostKey !== null}
                              onClick={() => void handleTestPost('bluesky', blog.id, 'setup')}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 whitespace-nowrap transition-colors hover:border-slate-300 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-55"
                            >
                              {testingPostKey === `bluesky:${blog.id}` ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                              ) : (
                                <Send className="h-3.5 w-3.5" aria-hidden="true" />
                              )}
                              {testingPostKey === `bluesky:${blog.id}`
                                ? 'Posting...'
                                : 'Test Bluesky Post Now'}
                            </button>
                            <ToggleSwitch
                              checked={blog.enabled}
                              onToggle={() => void handleToggleBlueskyBlog(blog)}
                              label={blog.enabled ? 'On' : 'Off'}
                            />
                            <button
                              type="button"
                              onClick={() => void handleDeleteBlueskyBlog(blog.id)}
                              aria-label={`Delete ${blog.blogName}`}
                              className="inline-flex h-9 items-center gap-1.5 rounded-lg px-3 text-sm font-medium text-slate-500 whitespace-nowrap transition-colors hover:bg-red-50 hover:text-[#DC2626]"
                            >
                              <Trash2 className="h-4 w-4" aria-hidden="true" />
                              Delete
                            </button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
                <InlineFeedback feedback={blueskyTestFeedback} />
              </div>
            </section>
          </div>
        ) : (
          <div className="space-y-8">
            {/* Instant Test Post Bar */}
            <section className="rounded-xl border border-slate-200 bg-white p-5 sm:p-6">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Instant Test Post</h2>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Publish one real test post right now to verify Flipboard, Substack Notes (with
                    first comment link), or Medium is working properly.
                  </p>
                </div>

                {allTestableBlogs.length === 0 ? (
                  <p className="text-xs text-slate-400 whitespace-nowrap">
                    Connect a blog in Setup to test posting
                  </p>
                ) : (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <select
                      aria-label="Select blog to test post"
                      value={activityTestTarget}
                      onChange={(e) => setActivityTestTarget(e.target.value)}
                      className="h-10 max-w-xs rounded-lg border border-slate-200 bg-white px-3 text-xs font-medium text-slate-800 focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                    >
                      {allTestableBlogs.map((item) => (
                        <option key={item.key} value={item.key}>
                          {item.label}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={testingPostKey !== null || !activityTestTarget}
                      onClick={() => {
                        const selected = allTestableBlogs.find(
                          (item) => item.key === activityTestTarget
                        );
                        if (selected) {
                          void handleTestPost(selected.platform, selected.id, 'activity');
                        }
                      }}
                      className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-slate-900 px-4 text-xs font-semibold text-white whitespace-nowrap shrink-0 transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-55"
                    >
                      {testingPostKey !== null ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <Send className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {testingPostKey !== null ? 'Posting...' : 'Test Post Now'}
                    </button>
                  </div>
                )}
              </div>
              <InlineFeedback feedback={activityTestFeedback} />
            </section>

            {/* Human-Friendly Activity Feed */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <div className="mb-5 flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                <h1 className="text-lg font-semibold tracking-tight text-slate-900">Activity</h1>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                  {state.queueCount > 0 && state.nextFlipAt && (
                    <span>
                      Next flip at{' '}
                      <span className="font-mono-tabular text-slate-700">
                        {formatTime(state.nextFlipAt)}
                      </span>{' '}
                      ({state.queueCount} queued)
                    </span>
                  )}
                  {state.substackQueueCount > 0 && state.nextSubstackAt && (
                    <span>
                      Next Note at{' '}
                      <span className="font-mono-tabular text-slate-700">
                        {formatTime(state.nextSubstackAt)}
                      </span>{' '}
                      ({state.substackQueueCount} queued)
                    </span>
                  )}
                  {state.nextCheckAt && (
                    <span>
                      Next automatic check at{' '}
                      <span className="font-mono-tabular text-slate-700">
                        {formatTime(state.nextCheckAt)}
                      </span>
                    </span>
                  )}
                </div>
              </div>

              {state.activity.length === 0 ? (
                <p className="text-sm text-slate-400">Waiting for next 10-minute check...</p>
              ) : (
                <ul className="divide-y divide-slate-100">
                  {state.activity.map((item) => (
                    <li
                      key={item.id}
                      className="flex items-start justify-between gap-4 py-3 first:pt-0 last:pb-0"
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <span className="mt-0.5">
                          <ActivityIcon type={item.type} />
                        </span>
                        <p className="text-sm leading-relaxed text-slate-700">{item.message}</p>
                      </div>
                      <time
                        dateTime={item.timestamp}
                        className="font-mono-tabular mt-0.5 text-xs text-slate-400 whitespace-nowrap shrink-0"
                      >
                        {formatTime(item.timestamp)}
                      </time>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            {/* Last Uploaded Post */}
            <section className="rounded-xl border border-slate-200 bg-white p-6 sm:p-8">
              <h2 className="mb-4 text-lg font-semibold tracking-tight text-slate-900">
                Last Uploaded Post
              </h2>

              {state.lastFlippedPost || (previewSrc && !previewFailed) ? (
                <div className="space-y-4">
                  {state.lastFlippedPost && (
                    <div className="rounded-lg border border-slate-200 bg-slate-50 px-5 py-4">
                      <div className="flex items-start justify-between gap-4">
                        <div className="min-w-0">
                          {isSafeExternalUrl(state.lastFlippedPost.postUrl) ? (
                            <a
                              href={state.lastFlippedPost.postUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="block truncate text-sm font-semibold text-slate-900 hover:underline"
                            >
                              {state.lastFlippedPost.postTitle}
                            </a>
                          ) : (
                            <p className="truncate text-sm font-semibold text-slate-900">
                              {state.lastFlippedPost.postTitle}
                            </p>
                          )}
                          <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs text-slate-500">
                            {state.lastFlippedPost.platform && (
                              <>
                                <span className="font-medium text-slate-700">
                                  {state.lastFlippedPost.platform}
                                </span>
                                <span aria-hidden="true">·</span>
                              </>
                            )}
                            {state.lastFlippedPost.accountName && (
                              <>
                                <span>{state.lastFlippedPost.accountName}</span>
                                <span aria-hidden="true">·</span>
                              </>
                            )}
                            {state.lastFlippedPost.magazineName && (
                              <>
                                <span>{state.lastFlippedPost.magazineName}</span>
                                {state.lastFlippedPost.maxFlips > 0 && (
                                  <span aria-hidden="true">·</span>
                                )}
                              </>
                            )}
                            {state.lastFlippedPost.maxFlips > 0 && (
                              <span className="font-mono-tabular">
                                {state.lastFlippedPost.flipCount}/{state.lastFlippedPost.maxFlips}
                              </span>
                            )}
                          </p>
                        </div>
                        {state.lastFlippedPost.lastFlippedAt > 0 && (
                          <time className="font-mono-tabular text-xs text-slate-400 whitespace-nowrap shrink-0">
                            {formatTime(new Date(state.lastFlippedPost.lastFlippedAt).toISOString())}
                          </time>
                        )}
                      </div>
                    </div>
                  )}

                  {previewSrc && !previewFailed && (
                    <div className="overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
                      <img
                        src={previewSrc}
                        alt="Preview of the last post uploaded"
                        referrerPolicy="no-referrer"
                        onError={() => setPreviewFailed(true)}
                        className="block w-full object-contain"
                      />
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-slate-200 bg-slate-50 px-6 py-12 text-center">
                  <ImageIcon className="mb-3 h-7 w-7 text-slate-400" aria-hidden="true" />
                  <p className="text-sm font-medium text-slate-700">No posts uploaded yet</p>
                  <p className="mt-1 max-w-sm text-xs text-slate-500">
                    After your first Blogger post is published to Flipboard, Substack Notes, or
                    Medium, the details will appear here automatically.
                  </p>
                </div>
              )}
            </section>
          </div>
        )}
      </main>

      {/* Connect Flipboard Account Modal */}
      {flipModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connect-flipboard-title"
          onClick={closeFlipModal}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl sm:p-7"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h2
                  id="connect-flipboard-title"
                  className="text-lg font-semibold tracking-tight text-slate-900"
                >
                  Connect Flipboard Account
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  Drag and drop an exported cookie JSON file from Chrome Cookie Editor, or paste
                  your Flipboard session cookie below.
                </p>
              </div>
              <button
                type="button"
                onClick={closeFlipModal}
                disabled={verifyingFlipboard}
                aria-label="Close modal"
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleConnectFlipboard} className="space-y-4">
              <div>
                <label
                  htmlFor="modal-account-name"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Account Name
                </label>
                <input
                  id="modal-account-name"
                  type="text"
                  value={flipAccountName}
                  onChange={(e) => setFlipAccountName(e.target.value)}
                  placeholder="My Flipboard 1"
                  maxLength={100}
                  disabled={verifyingFlipboard}
                  className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              <div>
                <span className="mb-1.5 block text-sm font-medium text-slate-700">
                  Cookie JSON File
                </span>
                <input
                  ref={dropFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => {
                    setCookieFile(e.target.files?.[0] || null);
                    setFlipModalError(null);
                  }}
                  className="sr-only"
                />
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingFile(true);
                  }}
                  onDragLeave={() => setIsDraggingFile(false)}
                  onDrop={handleFlipDrop}
                  onClick={() => dropFileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      dropFileInputRef.current?.click();
                    }
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-6 text-center transition-colors ${
                    isDraggingFile
                      ? 'border-[#E12828] bg-red-50/40'
                      : 'border-slate-300 bg-slate-50 hover:border-slate-400 hover:bg-slate-100/70'
                  }`}
                >
                  <Upload className="mb-2 h-5 w-5 text-slate-500" aria-hidden="true" />
                  {cookieFile ? (
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                      <span>{cookieFile.name}</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setCookieFile(null);
                          if (dropFileInputRef.current) dropFileInputRef.current.value = '';
                        }}
                        className="text-xs font-medium text-slate-500 underline hover:text-[#DC2626]"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <>
                      <p className="text-sm font-medium text-slate-700">
                        Drop cookie JSON file here, or click to browse
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        Works with Chrome Cookie Editor exports
                      </p>
                    </>
                  )}
                </div>
              </div>

              <div>
                <label
                  htmlFor="modal-cookie-text"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Or paste Flipboard cookie (flp_session or JSON)
                </label>
                <textarea
                  id="modal-cookie-text"
                  rows={4}
                  value={cookieText}
                  onChange={(e) => setCookieText(e.target.value)}
                  disabled={verifyingFlipboard}
                  placeholder="Paste flp_session value or exported JSON cookies..."
                  className="w-full rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              <div>
                <label
                  htmlFor="modal-magazine-input"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Magazine URL or Name <span className="font-normal text-slate-400">(Optional)</span>
                </label>
                <input
                  id="modal-magazine-input"
                  type="text"
                  value={flipModalMagazine}
                  onChange={(e) => setFlipModalMagazine(e.target.value)}
                  disabled={verifyingFlipboard}
                  placeholder="https://flipboard.com/@username/my-magazine-id or Magazine Name"
                  className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              {flipModalError && (
                <p role="alert" className="flex items-start gap-2 text-sm text-[#DC2626]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{flipModalError}</span>
                </p>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={closeFlipModal}
                  disabled={verifyingFlipboard}
                  className="inline-flex h-10 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={verifyingFlipboard}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#E12828] px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-[#C81E1E] disabled:cursor-not-allowed disabled:opacity-65"
                >
                  {verifyingFlipboard && (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  )}
                  {verifyingFlipboard ? 'Verifying Session...' : 'Verify & Connect'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Connect Substack Account Modal */}
      {substackModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connect-substack-title"
          onClick={closeSubstackModal}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl sm:p-7"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h2
                  id="connect-substack-title"
                  className="text-lg font-semibold tracking-tight text-slate-900"
                >
                  Connect Substack Account
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  Export your Substack cookies with Chrome Cookie Editor and drop the JSON file or
                  paste it below.
                </p>
              </div>
              <button
                type="button"
                onClick={closeSubstackModal}
                disabled={verifyingSubstack}
                aria-label="Close modal"
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleConnectSubstackAccount} className="space-y-4">
              <div>
                <label
                  htmlFor="substack-modal-account-name"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Account Name
                </label>
                <input
                  id="substack-modal-account-name"
                  type="text"
                  value={substackAccountName}
                  onChange={(e) => setSubstackAccountName(e.target.value)}
                  placeholder="My Substack Newsletter"
                  maxLength={100}
                  disabled={verifyingSubstack}
                  className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              <div>
                <span className="mb-1.5 block text-sm font-medium text-slate-700">
                  Cookie JSON File
                </span>
                <input
                  ref={substackFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => {
                    setSubstackCookieFile(e.target.files?.[0] || null);
                    setSubstackModalError(null);
                  }}
                  className="sr-only"
                />
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingSubstackFile(true);
                  }}
                  onDragLeave={() => setIsDraggingSubstackFile(false)}
                  onDrop={handleSubstackDrop}
                  onClick={() => substackFileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      substackFileInputRef.current?.click();
                    }
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-6 text-center transition-colors ${
                    isDraggingSubstackFile
                      ? 'border-slate-700 bg-slate-100'
                      : 'border-slate-300 bg-slate-50 hover:border-slate-400 hover:bg-slate-100/70'
                  }`}
                >
                  <Upload className="mb-2 h-5 w-5 text-slate-500" aria-hidden="true" />
                  {substackCookieFile ? (
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                      <span>{substackCookieFile.name}</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSubstackCookieFile(null);
                          if (substackFileInputRef.current) substackFileInputRef.current.value = '';
                        }}
                        className="text-xs font-medium text-slate-500 underline hover:text-[#DC2626]"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <>
                      <p className="text-sm font-medium text-slate-700">
                        Drop cookie JSON file here, or click to browse
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        Saved securely on the server
                      </p>
                    </>
                  )}
                </div>
              </div>

              <div>
                <label
                  htmlFor="substack-modal-cookie-text"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Or paste Substack cookie (substack.sid or JSON)
                </label>
                <textarea
                  id="substack-modal-cookie-text"
                  rows={4}
                  value={substackCookieText}
                  onChange={(e) => setSubstackCookieText(e.target.value)}
                  disabled={verifyingSubstack}
                  placeholder="Paste substack.sid value or exported JSON cookies..."
                  className="w-full rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              {substackModalError && (
                <p role="alert" className="flex items-start gap-2 text-sm text-[#DC2626]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{substackModalError}</span>
                </p>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={closeSubstackModal}
                  disabled={verifyingSubstack}
                  className="inline-flex h-10 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={verifyingSubstack}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-65"
                >
                  {verifyingSubstack && (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  )}
                  {verifyingSubstack ? 'Verifying Session...' : 'Verify & Connect'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Connect Medium Account Modal */}
      {mediumModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connect-medium-title"
          onClick={closeMediumModal}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl sm:p-7"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h2
                  id="connect-medium-title"
                  className="text-lg font-semibold tracking-tight text-slate-900"
                >
                  Connect Medium Account
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  Export your Medium cookies (including sid and uid) with Chrome Cookie Editor and
                  drop the JSON file or paste it below.
                </p>
              </div>
              <button
                type="button"
                onClick={closeMediumModal}
                disabled={verifyingMedium}
                aria-label="Close modal"
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleConnectMediumAccount} className="space-y-4">
              <div>
                <label
                  htmlFor="medium-modal-account-name"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Account Name
                </label>
                <input
                  id="medium-modal-account-name"
                  type="text"
                  value={mediumAccountName}
                  onChange={(e) => setMediumAccountName(e.target.value)}
                  placeholder="My Medium Publication"
                  maxLength={100}
                  disabled={verifyingMedium}
                  className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              <div>
                <span className="mb-1.5 block text-sm font-medium text-slate-700">
                  Cookie JSON File
                </span>
                <input
                  ref={mediumFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  onChange={(e) => {
                    setMediumCookieFile(e.target.files?.[0] || null);
                    setMediumModalError(null);
                  }}
                  className="sr-only"
                />
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setIsDraggingMediumFile(true);
                  }}
                  onDragLeave={() => setIsDraggingMediumFile(false)}
                  onDrop={handleMediumDrop}
                  onClick={() => mediumFileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      mediumFileInputRef.current?.click();
                    }
                  }}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-6 text-center transition-colors ${
                    isDraggingMediumFile
                      ? 'border-slate-700 bg-slate-100'
                      : 'border-slate-300 bg-slate-50 hover:border-slate-400 hover:bg-slate-100/70'
                  }`}
                >
                  <Upload className="mb-2 h-5 w-5 text-slate-500" aria-hidden="true" />
                  {mediumCookieFile ? (
                    <div className="flex items-center gap-2 text-sm font-medium text-slate-900">
                      <span>{mediumCookieFile.name}</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMediumCookieFile(null);
                          if (mediumFileInputRef.current) mediumFileInputRef.current.value = '';
                        }}
                        className="text-xs font-medium text-slate-500 underline hover:text-[#DC2626]"
                      >
                        Remove
                      </button>
                    </div>
                  ) : (
                    <>
                      <p className="text-sm font-medium text-slate-700">
                        Drop cookie JSON file here, or click to browse
                      </p>
                      <p className="mt-0.5 text-xs text-slate-500">
                        Exported from medium.com (must include sid &amp; uid)
                      </p>
                    </>
                  )}
                </div>
              </div>

              <div>
                <label
                  htmlFor="medium-modal-cookie-text"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Or paste Medium cookies (JSON or sid / uid)
                </label>
                <textarea
                  id="medium-modal-cookie-text"
                  rows={4}
                  value={mediumCookieText}
                  onChange={(e) => setMediumCookieText(e.target.value)}
                  disabled={verifyingMedium}
                  placeholder="Paste exported Cookie-Editor JSON or sid=...; uid=... cookies..."
                  className="w-full rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-900 placeholder:text-slate-400 transition-colors focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
                <p className="mt-1.5 text-xs text-slate-500">
                  Stored securely on the server and never sent back to your browser.
                </p>
              </div>

              {mediumModalError && (
                <p role="alert" className="flex items-start gap-2 text-sm text-[#DC2626]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{mediumModalError}</span>
                </p>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={closeMediumModal}
                  disabled={verifyingMedium}
                  className="inline-flex h-10 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={verifyingMedium}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-slate-900 px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-65"
                >
                  {verifyingMedium && (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  )}
                  {verifyingMedium ? 'Verifying Session...' : 'Verify & Connect'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Connect Bluesky Account Modal */}
      {blueskyModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="connect-bluesky-title"
          onClick={closeBlueskyModal}
        >
          <div
            className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl sm:p-7"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-5 flex items-start justify-between gap-4">
              <div>
                <h2
                  id="connect-bluesky-title"
                  className="text-lg font-semibold tracking-tight text-slate-900"
                >
                  Connect Bluesky Account
                </h2>
                <p className="mt-1 text-sm text-slate-500">
                  Paste your Bluesky credentials JSON (identifier + App Password or exported session
                  JSON) or drop a `.json` file below.
                </p>
              </div>
              <button
                type="button"
                onClick={closeBlueskyModal}
                disabled={verifyingBluesky}
                aria-label="Close modal"
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={(e) => void handleConnectBluesky(e)} className="space-y-4">
              <div>
                <label
                  htmlFor="bluesky-account-name"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Account Name
                </label>
                <input
                  id="bluesky-account-name"
                  type="text"
                  value={blueskyAccountName}
                  onChange={(e) => setBlueskyAccountName(e.target.value)}
                  placeholder="My Bluesky News"
                  className="h-11 w-full rounded-lg border border-slate-200 bg-white px-3.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingBlueskyFile(true);
                }}
                onDragLeave={() => setIsDraggingBlueskyFile(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingBlueskyFile(false);
                  const dropped = e.dataTransfer.files?.[0];
                  if (dropped) {
                    setBlueskyCredsFile(dropped);
                    setBlueskyModalError(null);
                  }
                }}
                onClick={() => blueskyFileInputRef.current?.click()}
                className={`flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-5 text-center transition-colors ${
                  isDraggingBlueskyFile
                    ? 'border-sky-500 bg-sky-50'
                    : 'border-slate-300 bg-slate-50 hover:border-slate-400'
                }`}
              >
                <input
                  ref={blueskyFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={(e) => {
                    const picked = e.target.files?.[0] || null;
                    setBlueskyCredsFile(picked);
                    setBlueskyModalError(null);
                    e.target.value = '';
                  }}
                />
                {blueskyCredsFile ? (
                  <div className="flex items-center gap-2 text-sm font-medium text-slate-800">
                    <FileText className="h-4 w-4 text-sky-600" aria-hidden="true" />
                    <span>{blueskyCredsFile.name}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setBlueskyCredsFile(null);
                      }}
                      className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                      aria-label="Remove file"
                    >
                      <X className="h-3.5 w-3.5" aria-hidden="true" />
                    </button>
                  </div>
                ) : (
                  <>
                    <Upload className="mb-1.5 h-5 w-5 text-slate-400" aria-hidden="true" />
                    <p className="text-xs font-medium text-slate-700">
                      Click or drop a Bluesky credentials `.json` file
                    </p>
                  </>
                )}
              </div>

              <div>
                <label
                  htmlFor="bluesky-creds-json"
                  className="mb-1.5 block text-sm font-medium text-slate-700"
                >
                  Or Paste JSON Credentials
                </label>
                <textarea
                  id="bluesky-creds-json"
                  rows={4}
                  value={blueskyCredsText}
                  onChange={(e) => {
                    setBlueskyCredsText(e.target.value);
                    setBlueskyModalError(null);
                  }}
                  placeholder='{"identifier": "handle.bsky.social", "password": "app-password"}'
                  className="w-full rounded-lg border border-slate-200 bg-white px-3.5 py-2.5 font-mono text-xs text-slate-900 placeholder:text-slate-400 focus:border-slate-400 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>

              {blueskyModalError && (
                <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-[#DC2626]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{blueskyModalError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-1">
                <button
                  type="button"
                  onClick={closeBlueskyModal}
                  disabled={verifyingBluesky}
                  className="inline-flex h-10 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={verifyingBluesky}
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-sky-600 px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-65"
                >
                  {verifyingBluesky && (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  )}
                  {verifyingBluesky ? 'Verifying...' : 'Verify & Connect'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset All Data Confirmation Popup */}
      {resetModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/45 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-all-data-title"
          onClick={() => {
            if (!resettingData) setResetModalOpen(false);
          }}
        >
          <div
            className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-4 flex items-start justify-between gap-4">
              <div className="flex items-start gap-3">
                <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-red-50 text-[#DC2626]">
                  <AlertCircle className="h-5 w-5" aria-hidden="true" />
                </span>
                <div>
                  <h2
                    id="reset-all-data-title"
                    className="text-base font-semibold tracking-tight text-slate-900"
                  >
                    Reset All Data
                  </h2>
                  <p className="mt-1 text-sm text-slate-600">
                    Are you sure you want to clear all accounts, blogs, and history?
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setResetModalOpen(false)}
                disabled={resettingData}
                aria-label="Close popup"
                className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <p className="mb-5 text-xs leading-relaxed text-slate-500">
              Tip: Click <span className="font-medium text-slate-700">Download Backup (.json)</span>{' '}
              first if you want to restore your setup later.
            </p>

            <div className="flex items-center justify-end gap-3">
              <button
                type="button"
                onClick={() => setResetModalOpen(false)}
                disabled={resettingData}
                className="inline-flex h-10 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmResetAll()}
                disabled={resettingData}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-[#DC2626] px-5 text-sm font-semibold text-white whitespace-nowrap transition-colors hover:bg-[#B91C1C] disabled:cursor-not-allowed disabled:opacity-65"
              >
                {resettingData && (
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                )}
                {resettingData ? 'Resetting...' : 'Yes, Reset All Data'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
