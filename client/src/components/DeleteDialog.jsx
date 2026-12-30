import { api } from '../api.js';
import { useAction } from '../hooks.js';
import { useToast } from './Toast.jsx';
import { Dialog } from './Dialog.jsx';
import { FormError } from './forms.jsx';

export function DeleteDialog({ path, name, explanation, onClose, onDone }) {
  const toast = useToast();
  const remove = useAction(async () => {
    await api.remove(path);
    toast(`${name} deleted.`);
    onDone();
  });
  return (
    <Dialog title={`Delete ${name}`} onClose={onClose}>
      <p>{explanation} This cannot be undone.</p>
      <FormError error={remove.error} />
      <div className="form-actions">
        <button type="button" className="button danger" disabled={remove.busy} onClick={() => remove.run()}>
          Delete
        </button>
        <button type="button" className="button" onClick={onClose}>
          Close
        </button>
      </div>
    </Dialog>
  );
}
