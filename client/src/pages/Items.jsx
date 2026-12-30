import { useState } from 'react';
import { AnimatePresence } from 'motion/react';
import { Plus } from 'lucide-react';
import { api, query } from '../api.js';
import { useAction, useFilters, useLoad, useTitle } from '../hooks.js';
import { useToast } from '../components/Toast.jsx';
import { Dialog } from '../components/Dialog.jsx';
import { Empty, FilterBar, Loaded, Money, PageHeader, TableScroll } from '../components/display.jsx';
import { DeleteDialog } from '../components/DeleteDialog.jsx';
import { CatalogueSearch } from '../components/CatalogueSearch.jsx';
import { AmountField, FormActions, FormError, SelectField, TextField } from '../components/forms.jsx';
import { assessLine } from '../../../shared/catalogue.js';
import { ratesFor, SUPPLY_CLASSES, UNITS } from '../../../shared/gst.js';
import { todayInIndia } from '../../../shared/dates.js';
import { formatRate } from '../../../shared/money.js';

const EMPTY = { name: '', kind: 'goods', description: '', hsnSac: '', unit: 'NOS', pricePaise: null, rateBp: 1800, supplyClass: '' };

export function ItemsPage() {
  useTitle('Items');
  const toast = useToast();
  const { filters, setFilter, clear, active } = useFilters(['q', 'archived']);
  const list = useLoad(`/items${query({ q: filters.q, archived: filters.archived })}`);
  const [editing, setEditing] = useState(null);
  const [deleting, setDeleting] = useState(null);
  const archive = useAction(async (item) => {
    await api.post(`/items/${item.id}/${item.archived ? 'restore' : 'archive'}`);
    toast(item.archived ? `${item.name} restored.` : `${item.name} archived.`);
    list.reload();
  });

  return (
    <>
      <PageHeader title="Items">
        <button type="button" className="button primary" onClick={() => setEditing(EMPTY)}>
          <Plus aria-hidden="true" />
          Add item
        </button>
      </PageHeader>
      <FilterBar {...{ filters, setFilter, clear, active }} searchLabel="Name or HSN/SAC code" dates={false}>
        <label className="check">
          <input type="checkbox" checked={filters.archived === '1'} onChange={(event) => setFilter('archived', event.target.checked ? '1' : '')} />
          <span>Show archived</span>
        </label>
      </FilterBar>
      <FormError error={archive.error} />
      <Loaded state={list}>
        {(items) =>
          items.length === 0 ? (
            <Empty title={active ? 'No item matches these filters' : 'No items yet'}>
              <p>Add the goods and services you sell, with their HSN or SAC code and GST rate.</p>
            </Empty>
          ) : (
            <TableScroll label="Items">
              <table className="ledger">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>Type</th>
                    <th>HSN/SAC</th>
                    <th>Unit</th>
                    <th className="num">GST</th>
                    <th className="num">Price before GST</th>
                    <th>
                      <span className="visually-hidden">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id}>
                      <td>
                        {item.name}
                        {item.description && <small className="muted block">{item.description}</small>}
                      </td>
                      <td>{item.kind === 'goods' ? 'Goods' : 'Service'}</td>
                      <td>{item.hsnSac}</td>
                      <td>{item.unit}</td>
                      <td className="num">{formatRate(item.rateBp)}</td>
                      <td className="num">
                        <Money value={item.pricePaise} />
                      </td>
                      <td className="row-actions">
                        <button type="button" className="link" aria-label={`Edit ${item.name}`} onClick={() => setEditing(item)}>
                          Edit
                        </button>
                        <button
                          type="button"
                          className="link"
                          aria-label={`${item.archived ? 'Restore' : 'Archive'} ${item.name}`}
                          disabled={archive.busy}
                          onClick={() => archive.run(item)}
                        >
                          {item.archived ? 'Restore' : 'Archive'}
                        </button>
                        <button type="button" className="link" aria-label={`Delete ${item.name}`} onClick={() => setDeleting(item)}>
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
            path={`/items/${deleting.id}`}
            name={deleting.name}
            explanation="Invoices that used this item keep their own copy of it."
            onClose={() => setDeleting(null)}
            onDone={() => {
              setDeleting(null);
              list.reload();
            }}
          />
        )}
        {editing && (
          <Dialog title={editing.id ? 'Edit item' : 'Add item'} onClose={() => setEditing(null)}>
            <ItemForm
              item={editing}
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

/** What the app can say about the rate of an item: a suggestion, or that the owner decides. */
function knownRate({ hsnSac, name, rateBp, supplyClass, unit, pricePaise }) {
  if (!/^(\d{4}|\d{6}|\d{8})$/.test(hsnSac)) return null;
  const { status, rule, hint } = assessLine({ hsnSac, name, rateBp, supplyClass, unit, taxable: pricePaise ?? 0, qtyMilli: 1000 }, todayInIndia());
  if (status === 'verified') return `Suggested by the catalogue: ${rule.condition}. Use it only if this describes your item.`;
  if (status === 'unverified') return `${hint} Not in the catalogue at this rate. Ask your CA. Each invoice will need your written reason.`.trim();
  return null;
}

function ItemForm({ item, onClose, onSaved }) {
  const toast = useToast();
  const [form, setForm] = useState(() => Object.fromEntries(Object.keys(EMPTY).map((name) => [name, item[name]])));
  const change = (values) => {
    setForm((previous) => ({ ...previous, ...values }));
    save.clearErrors(Object.keys(values));
  };
  const save = useAction(async () => {
    const saved = item.id ? await api.put(`/items/${item.id}`, form) : await api.post('/items', form);
    toast(`${saved.name} saved.`);
    onSaved();
  });
  const fields = save.error?.fields ?? {};
  const isService = form.kind === 'service';
  const rates = ratesFor(todayInIndia(), form.hsnSac);
  const known = knownRate(form);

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
          label="Description"
          optional
          className="span-2"
          value={form.description}
          onChange={(description) => change({ description })}
          error={fields.description}
        />
        <CatalogueSearch
          onChoose={({ code, kind, rateBp, supplyClass }) =>
            change({
              kind,
              unit: kind === 'service' ? 'NA' : form.unit === 'NA' ? 'NOS' : form.unit,
              ...(code && { hsnSac: code }),
              ...(rateBp !== null && { rateBp, supplyClass }),
            })
          }
        />
        <SelectField label="Type" value={form.kind} onChange={(kind) => change({ kind, unit: kind === 'service' ? 'NA' : 'NOS' })} error={fields.kind}>
          <option value="goods">Goods</option>
          <option value="service">Service</option>
        </SelectField>
        <TextField
          label={isService ? 'SAC code' : 'HSN code'}
          inputMode="numeric"
          maxLength={8}
          value={form.hsnSac}
          onChange={(hsnSac) => change({ hsnSac })}
          error={fields.hsnSac}
          hint="4, 6 or 8 digits."
        />
        <SelectField label="Unit" value={form.unit} onChange={(unit) => change({ unit })} error={fields.unit}>
          {UNITS.map((unit) => (
            <option key={unit.code} value={unit.code}>
              {unit.code}, {unit.name}
            </option>
          ))}
        </SelectField>
        <SelectField
          label="GST rate"
          value={form.rateBp}
          onChange={(rate) => change({ rateBp: Number(rate) })}
          error={fields.rateBp}
          hint={known ?? 'Confirm the rate with your CA.'}
        >
          {!rates.includes(form.rateBp) && <option value={form.rateBp}>{formatRate(form.rateBp)} (not valid)</option>}
          {rates.map((rate) => (
            <option key={rate} value={rate}>
              {formatRate(rate)}
            </option>
          ))}
        </SelectField>
        {form.rateBp === 0 && (
          <SelectField label="Type of 0% sale" optional value={form.supplyClass} onChange={(supplyClass) => change({ supplyClass })} error={fields.supplyClass}>
            <option value="">Not set</option>
            {SUPPLY_CLASSES.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </SelectField>
        )}
        <AmountField label="Price before GST ₹" value={form.pricePaise} onChange={(pricePaise) => change({ pricePaise })} error={fields.pricePaise} />
      </div>
      {Object.keys(fields).length === 0 && <FormError error={save.error} />}
      <FormActions busy={save.busy} submitLabel="Save item" onCancel={onClose} />
    </form>
  );
}
