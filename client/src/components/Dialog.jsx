import { useEffect, useId, useRef } from 'react';
import { motion } from 'motion/react';

/**
 * A modal window. The browser's own <dialog> handles focus and the Escape key.
 * Put it inside <AnimatePresence>, so that it can also animate when it closes.
 */
export function Dialog({ title, onClose, children }) {
  const ref = useRef(null);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className="dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <motion.div className="dialog-shade" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} />
      <motion.div
        className="dialog-panel"
        initial={{ opacity: 0, y: 40, scale: 0.95 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 20, scale: 0.97, transition: { duration: 0.16 } }}
      >
        <h2 id={titleId}>{title}</h2>
        {children}
      </motion.div>
    </dialog>
  );
}
