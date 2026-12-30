import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AnimatePresence } from 'motion/react';
import { Plus } from 'lucide-react';
import { api, query } from '../api.js';
import { useAction, useFilters, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Empty, FilterBar, Loaded, Money, PageHeader, TableScroll } from '../components/display.jsx';
import { DeleteDialog } from '../components/DeleteDialog.jsx';
import { FormActions, FormError, SelectField, StateField, TextField } from '../components/forms.jsx';
import { gstinProblem, isStateCode, stateName, STATES } from '../../../shared/gst.js';
import { isOverseasOrSez, SUPPLY_LOCATIONS, UNSUPPORTED } from '../../../shared/support.js';

const EMPTY = { name: '', gstin: '', stateCode: '', address: '', city: '', pincode: '', phone: '', email: '', supplyLocation: '' };

export function CustomersPage() {
  useTitle('Customers');
  const toast = useToast();
  const { filters, setFilter, clear, active } = useFilters(['q', 'state', 'registration', 'archived']);
  const list = useLoad(`/customers${query({ q: filters.q, state: filters.state, registration: filters.registration, archived: filters.archived })}`);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const archive = useAction(async (customer) => {
    await api.post(`/customers/${customer.id}/${customer.archived ? 'restore' : 'archive'}`);
    toast(customer.archived ? `${customer.name} restored.` : `${customer.name} archived.`);
    list.reload();
  });

  return (
    <>
      <PageHeader title="Customers">
        <button type="button" className="button primary" onClick={() => setEditing(EMPTY)}>
          <Plus aria-hidden="true" />
          Add customer
        </button>
      </PageHeader>
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Name, GSTIN, phone or city" dates={false}>
        <label>
          <span>State</span>
          <select value={filters.state} onChange={(event) => setFilter('state', event.target.value)}>
            <option value="">All states</option>
            {STATES.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Registration</span>
          <select value={filters.registration} onChange={(event) => setFilter('registration', event.target.value)}>
            <option value="">All customers</option>
            <option value="registered">With GSTIN</option>
            <option value="unregistered">Without GSTIN</option>
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={filters.archived === '1'} onChange={(event) => setFilter('archived', event.target.checked ? '1' : '')} />
          <span>Show archived</span>
        </label>
      </FilterBar>
      <FormError error={archive.error} />
      <Loaded state={list}>
        {(customers) =>
          customers.length === 0 ? (
            <Empty title={active ? 'No customer matches these filters' : 'No customers yet'}>
              <p>Add a customer once and choose them on every invoice.</p>
            </Empty>
          ) : (
            <TableScroll label="Customers">
              <table className="ledger">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>GSTIN</th>
                    <th>State</th>
                    <th>Phone</th>
                    <th className="num">Owes</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {customers.map((customer) => (
                    <tr key={customer.id}>
                      <td>
                        <Link to={`/invoices?customerId=${customer.id}`}>{customer.name}</Link>
                      </td>
                      <td className="nowrap">{customer.gstin || 'Unregistered'}</td>
                      <td>{stateName(customer.stateCode)}</td>
                      <td className="nowrap">{customer.phone}</td>
                      <td className="num">
                        <Money value={customer.due} />
                      </td>
                      <td className="row-actions">
                        <button type="button" className="link" aria-label={`Edit ${customer.name}`} onClick={() => setEditing(customer)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className="link"
                          aria-label={`${customer.archived ? 'Restore' : 'Archive'} ${customer.name}`}
                          disabled={archive.busy}
                          onClick={() => archive.run(customer)}
                        >
                          {customer.archived ? 'Restore' : 'Archive'}
                        </button>
                        <button type="button" className="link" aria-label={`Delete ${customer.name}`} onClick={() => setDeleting(customer)}>
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )
        }
      </Loaded>
      <AnimatePresence>
        {deleting && (
          <DeleteDialog
            key="delete"
            path={`/customers/${deleting.id}`}
            name={deleting.name}
            explanation="Only a customer with no invoices or quotations can be deleted."
            onClose={() => setDeleting(null)}
            onDone={() => {
              setDeleting(null);
              list.reload();
            }}
          />
        )}
        {editing && (
          <Dialog title={editing.id ? 'Edit customer' : 'Add customer'} onClose={() => setEditing(null)}>
            <CustomerForm
              customer={editing}
              onClose={() => setEditing(null)}
              onSaved={() => {
                setEditing(null);
                list.reload();
              }}
            />
          </Dialog>
        )}
      </AnimatePresence>
    </>
  );
}

export function CustomerForm({ customer = EMPTY, onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState(() => Object.fromEntries(Object.keys(EMPTY).map((name) => [name, customer[name]])));
  const change = (values) => {
    setForm((previous) => ({ ...previous, ...values }));
    save.clearErrors(Object.keys(values));
  };
  const save = useAction(async () => {
    const saved = customer.id ? await api.put(`/customers/${customer.id}`, form) : await api.post('/customers', form);
    toast(`${saved.name} saved.`);
    await onSaved(saved);
  });
  const fields = save.error?.fields ?? {};
  const typedGstinProblem = form.gstin.length === 15 ? gstinProblem(form.gstin) : null;

  const changeGstin = (value) => {
    const gstin = value.toUpperCase().trim();
    const code = gstin.slice(0, 2);
    change(isStateCode(code) ? { gstin, stateCode: code } : { gstin });
  };

  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        save.run();
      }}
    >
      <div className="form-grid two">
        <TextField label="Name" className="span-2" value={form.name} onChange={(name) => change({ name })} error={fields.name} autoFocus />
        <TextField
          label="GSTIN"
          optional
          maxLength={15}
          value={form.gstin}
          onChange={changeGstin}
          error={typedGstinProblem ?? fields.gstin}
          hint="Leave empty for a customer who is not registered."
        />
        <StateField label="State" value={form.stateCode} onChange={(stateCode) => change({ stateCode })} error={fields.stateCode} />
        <SelectField
          label="Where they are"
          value={form.supplyLocation}
          onChange={(supplyLocation) => change({ supplyLocation })}
          error={fields.supplyLocation}
          hint={isOverseasOrSez(form.supplyLocation) ? UNSUPPORTED.exportSez : 'Needed before you can make an invoice or a quotation.'}
        >
          <option value="">Choose</option>
          {SUPPLY_LOCATIONS.map(({ code, name }) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </SelectField>
        <TextField
          label="Address"
          className="span-2"
          optional={!form.gstin}
          value={form.address}
          onChange={(address) => change({ address })}
          error={fields.address}
        />
        <TextField label="City" optional value={form.city} onChange={(city) => change({ city })} error={fields.city} />
        <TextField
          label="PIN code"
          optional
          inputMode="numeric"
          maxLength={6}
          value={form.pincode}
          onChange={(pincode) => change({ pincode })}
          error={fields.pincode}
        />
        <TextField label="Phone" optional type="tel" value={form.phone} onChange={(phone) => change({ phone })} error={fields.phone} />
        <TextField label="Email" optional type="email" value={form.email} onChange={(email) => change({ email })} error={fields.email} />
      </div>
      {customer.id && <p className="muted">Invoices you already issued keep the old details.</p>}
      {Object.keys(fields).length === 0 && <FormError error={save.error} />}
      <FormActions busy={save.busy} submitLabel="Save customer" onCancel={onClose} />
    </form>
  );
}
