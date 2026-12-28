import { useState } from 'react';
import { AnimatePresence } from 'motion/react';
import { LockKeyhole, LockKeyholeOpen } from 'lucide-react';
import { api } from '../api.js';
import { useAction, useLoad } from '../hooks.js';
import { addDays, addMonths, formatDate, formatMonth } from '../../../shared/dates.js';
import { Dialog } from './Dialog.jsx';
import { FormError } from './forms.jsx';
import { useToast } from './Toast.jsx';

/** Shows whether a month is locked, and locks or opens it. All earlier months follow. */
export function MonthLock({ month }) {
  const toast = useToast();
  const business = useLoad('/business');
  const [asking, setAsking] = useState(false);
  const lastDay = addDays(`${addMonths(month, 1)}-01`, -1);
  const change = useAction(async (lockedUntil) => {
    await api.put('/business/lock', { lockedUntil });
    toast(lockedUntil === lastDay ? `${formatMonth(month)} is locked.` : `${formatMonth(month)} is open again.`);
    setAsking(false);
    business.reload();
  });

  if (!business.data?.business || lastDay >= business.data.today) return null;
  const { lockedUntil } = business.data.business;
  const isLocked = lockedUntil >= lastDay;
  const dayBefore = addDays(`${month}-01`, -1);

  return (
    <div className={isLocked ? 'month-lock locked' : 'month-lock'}>
      {isLocked ? <LockKeyhole aria-hidden="true" /> : <LockKeyholeOpen aria-hidden="true" />}
      <p>
        {isLocked
          ? `Your books are locked until ${formatDate(lockedUntil)}. Invoices and credit notes in this time cannot be added or cancelled.`
          : `Filed the return for ${formatMonth(month)}? Lock the month, so that its figures cannot change by mistake.`}
      </p>
      <button type="button" className="button" onClick={() => setAsking(true)}>
        {isLocked ? 'Unlock month' : 'Lock month'}
      </button>
      <AnimatePresence>
        {asking && (
          <Dialog title={isLocked ? `Unlock ${formatMonth(month)}` : `Lock ${formatMonth(month)}`} onClose={() => setAsking(false)}>
            <p>
              {isLocked
                ? `${formatMonth(month)} and all later months can be changed again. If you already filed the return, your books may no longer match it.`
                : `Invoices and credit notes dated until ${formatDate(lastDay)} can no longer be added or cancelled. Payments still can. You can unlock the month later.`}
            </p>
            <FormError error={change.error} />
            <div className="form-actions">
              <button
                type="button"
                className={isLocked ? 'button danger' : 'button primary'}
                disabled={change.busy}
                onClick={() => change.run(isLocked ? dayBefore : lastDay)}
              >
                {isLocked ? 'Unlock month' : 'Lock month'}
              </button>
              <button type="button" className="button" onClick={() => setAsking(false)}>
                Close
              </button>
            </div>
          </Dialog>
        )}
      </AnimatePresence>
    </div>
  );
}
