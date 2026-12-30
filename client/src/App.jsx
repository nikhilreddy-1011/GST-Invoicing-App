import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Link, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  ChartNoAxesCombined,
  CircleQuestionMark,
  FileMinus,
  FilePen,
  FilePlus,
  FileText,
  Landmark,
  LayoutDashboard,
  LogOut,
  Menu,
  Package,
  Search,
  Settings,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { api, BOOK_CHANGED, SIGNED_OUT } from './api.js';
import { useLoad, useTitle } from './hooks.js';
import { SCREEN } from './motion.js';
import { Brand } from './components/Brand.jsx';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';
import { Empty, Loaded, Skeleton } from './components/display.jsx';
import { SampleNote } from './components/SampleNote.jsx';
import { QuickSearch } from './components/QuickSearch.jsx';
import { AccessPage } from './pages/Access.jsx';
import { ResetPasswordPage } from './pages/ResetPassword.jsx';
import { DashboardPage } from './pages/Dashboard.jsx';

/** Loads the code of a screen only when it is first opened, so that the app itself starts faster. */
const page = (load, name) => lazy(() => load().then((module) => ({ default: module[name] })));
const InvoicesPage = page(() => import('./pages/Invoices.jsx'), 'InvoicesPage');
const InvoiceEditorPage = page(() => import('./pages/InvoiceEditor.jsx'), 'InvoiceEditorPage');
const QuotationEditorPage = page(() => import('./pages/InvoiceEditor.jsx'), 'QuotationEditorPage');
const QuotationPage = page(() => import('./pages/Quotations.jsx'), 'QuotationPage');
const QuotationsPage = page(() => import('./pages/Quotations.jsx'), 'QuotationsPage');
const ReportsPage = page(() => import('./pages/Reports.jsx'), 'ReportsPage');
const InvoicePage = page(() => import('./pages/Invoice.jsx'), 'InvoicePage');
const CreditNotePage = page(() => import('./pages/CreditNotes.jsx'), 'CreditNotePage');
const CreditNotesPage = page(() => import('./pages/CreditNotes.jsx'), 'CreditNotesPage');
const DebitNotePage = page(() => import('./pages/CreditNotes.jsx'), 'DebitNotePage');
const DebitNotesPage = page(() => import('./pages/CreditNotes.jsx'), 'DebitNotesPage');
const PaymentsPage = page(() => import('./pages/Payments.jsx'), 'PaymentsPage');
const CustomersPage = page(() => import('./pages/Customers.jsx'), 'CustomersPage');
const ItemsPage = page(() => import('./pages/Items.jsx'), 'ItemsPage');
const SummaryPage = page(() => import('./pages/Summary.jsx'), 'SummaryPage');
const HelpPage = page(() => import('./pages/Help.jsx'), 'HelpPage');
const SettingsPage = page(() => import('./pages/Settings.jsx'), 'SettingsPage');

const MENU = [
  { to: '/', label: 'Dashboard', Icon: LayoutDashboard },
  { to: '/invoices', label: 'Invoices', Icon: FileText },
  { to: '/quotations', label: 'Quotations', Icon: FilePen },
  { to: '/credit-notes', label: 'Credit notes', Icon: FileMinus },
  { to: '/debit-notes', label: 'Debit notes', Icon: FilePlus },
  { to: '/payments', label: 'Payments', Icon: Wallet },
  { to: '/customers', label: 'Customers', Icon: Users },
  { to: '/items', label: 'Items', Icon: Package },
  { to: '/summary', label: 'GST summary', Icon: Landmark },
  { to: '/reports', label: 'Reports', Icon: ChartNoAxesCombined },
  { to: '/settings', label: 'Settings', Icon: Settings },
  { to: '/help', label: 'Help', Icon: CircleQuestionMark },
];

export function App() {
  const session = useLoad('/session');
  const { reload } = session;
  const location = useLocation();
  const navigate = useNavigate();
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    window.addEventListener(SIGNED_OUT, reload);
    return () => window.removeEventListener(SIGNED_OUT, reload);
  }, [reload]);

  // The link from the email works whether or not someone is signed in on this browser.
  if (location.pathname === '/reset-password') {
    return (
      <ResetPasswordPage
        onDone={(message) => {
          setNotice(message ?? null);
          navigate('/', { replace: true });
          reload();
        }}
      />
    );
  }

  return (
    <Loaded state={session}>
      {(user) => (
        <AnimatePresence mode="wait">
          {user.username && user.emailVerified && user.profileComplete ? (
            <motion.div key={`app-${user.username}`} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.25 }}>
              <Shell name={user.fullName} onSignOut={reload} />
            </motion.div>
          ) : (
            <motion.div key="access" {...SCREEN}>
              <AccessPage
                session={user}
                notice={notice}
                onDone={() => {
                  setNotice(null);
                  reload();
                }}
              />
            </motion.div>
          )}
        </AnimatePresence>
      )}
    </Loaded>
  );
}

function Shell({ name, onSignOut }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [searching, setSearching] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();

  const book = useLoad('/business');
  const { reload: reloadBook } = book;
  useEffect(() => {
    window.addEventListener(BOOK_CHANGED, reloadBook);
    return () => window.removeEventListener(BOOK_CHANGED, reloadBook);
  }, [reloadBook]);

  const main = useRef(null);
  const lastPath = useRef(location.pathname);

  useEffect(() => {
    setMenuOpen(false);
    // A new screen: keyboard and screen reader users continue at its start, not in the menu.
    if (lastPath.current !== location.pathname) main.current?.focus({ preventScroll: true });
    lastPath.current = location.pathname;
  }, [location.pathname]);

  useEffect(() => {
    const openSearch = (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearching(true);
      }
    };
    window.addEventListener('keydown', openSearch);
    return () => window.removeEventListener('keydown', openSearch);
  }, []);

  const signOut = async () => {
    await api.post('/logout').catch(() => {});
    navigate('/');
    onSignOut();
  };

  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <aside className="sidebar">
        <div className="sidebar-top">
          <Link to="/" className="brand-link">
            <Brand />
          </Link>
          <button
            type="button"
            className="icon-button menu-toggle"
            aria-label={menuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={menuOpen}
            aria-controls="menu"
            onClick={() => setMenuOpen(!menuOpen)}
          >
            {menuOpen ? <X /> : <Menu />}
          </button>
        </div>
        <div id="menu" className={menuOpen ? 'menu open' : 'menu'}>
          <button type="button" className="search-open" onClick={() => setSearching(true)}>
            <Search aria-hidden="true" />
            Search
            <kbd>Ctrl K</kbd>
          </button>
          <nav aria-label="Main">
            {MENU.map(({ to, label, Icon }) => (
              <NavLink key={to} to={to} end={to === '/'}>
                {({ isActive }) => (
                  <>
                    {isActive && <motion.span className="menu-highlight" layoutId="menu-highlight" />}
                    <Icon aria-hidden="true" />
                    <span>{label}</span>
                  </>
                )}
              </NavLink>
            ))}
          </nav>
          <div className="sidebar-user">
            <span className="avatar" aria-hidden="true">
              {name.slice(0, 1).toUpperCase()}
            </span>
            <span className="user-name">{name}</span>
            <button type="button" className="icon-button" aria-label="Sign out" title="Sign out" onClick={signOut}>
              <LogOut />
            </button>
          </div>
        </div>
      </aside>

      <main id="main" ref={main} tabIndex={-1}>
        {book.data?.sample && <SampleNote />}
        <AnimatePresence mode="wait" initial={false} onExitComplete={() => window.scrollTo(0, 0)}>
          <motion.div key={location.pathname} {...SCREEN}>
            {/* The location is passed on, so a screen keeps its own address while it leaves. */}
            <ErrorBoundary>
              <Suspense fallback={<Skeleton />}>
                <Routes location={location}>
                  <Route index element={<DashboardPage />} />
                  <Route path="invoices" element={<InvoicesPage />} />
                  <Route path="invoices/new" element={<InvoiceEditorPage />} />
                  <Route path="invoices/:id" element={<InvoicePage />} />
                  <Route path="invoices/:id/edit" element={<InvoiceEditorPage />} />
                  <Route path="quotations" element={<QuotationsPage />} />
                  <Route path="quotations/new" element={<QuotationEditorPage />} />
                  <Route path="quotations/:id" element={<QuotationPage />} />
                  <Route path="quotations/:id/edit" element={<QuotationEditorPage />} />
                  <Route path="credit-notes" element={<CreditNotesPage />} />
                  <Route path="credit-notes/:id" element={<CreditNotePage />} />
                  <Route path="debit-notes" element={<DebitNotesPage />} />
                  <Route path="debit-notes/:id" element={<DebitNotePage />} />
                  <Route path="payments" element={<PaymentsPage />} />
                  <Route path="customers" element={<CustomersPage />} />
                  <Route path="items" element={<ItemsPage />} />
                  <Route path="summary" element={<SummaryPage />} />
                  <Route path="reports" element={<ReportsPage />} />
                  <Route path="settings" element={<SettingsPage />} />
                  <Route path="help" element={<HelpPage />} />
                  <Route path="*" element={<MissingPage />} />
                </Routes>
              </Suspense>
            </ErrorBoundary>
          </motion.div>
        </AnimatePresence>
      </main>
      <AnimatePresence>{searching && <QuickSearch pages={MENU} onClose={() => setSearching(false)} />}</AnimatePresence>
    </div>
  );
}

function MissingPage() {
  useTitle('Page not found');
  return (
    <Empty title="This page does not exist">
      <p>
        <Link to="/">Go to the dashboard</Link>
      </p>
    </Empty>
  );
}
