// Shared animation settings, so that everything in the app moves the same way.

export const SPRING = { type: 'spring', stiffness: 420, damping: 36, mass: 0.9 };

const EASE_OUT = [0.22, 1, 0.36, 1];

/** A screen leaves quickly and the next one rises into place. */
export const SCREEN = {
  initial: { opacity: 0, y: 18, scale: 0.992 },
  animate: { opacity: 1, y: 0, scale: 1, transition: { duration: 0.42, ease: EASE_OUT } },
  exit: { opacity: 0, y: -8, transition: { duration: 0.14, ease: 'easeIn' } },
};

/** For parts that replace each other inside a card, such as Sign in and Sign up. */
export const SWAP = {
  initial: { opacity: 0, x: 24 },
  animate: { opacity: 1, x: 0, transition: { duration: 0.32, ease: EASE_OUT } },
  exit: { opacity: 0, x: -24, transition: { duration: 0.14, ease: 'easeIn' } },
};

/** Put GROUP on a container and GROUP_ITEM on its children to let them appear one after another. */
export const GROUP = { animate: { transition: { staggerChildren: 0.06 } } };
export const GROUP_ITEM = {
  initial: { opacity: 0, y: 16 },
  animate: { opacity: 1, y: 0, transition: { duration: 0.45, ease: EASE_OUT } },
};

/** Notices that push the content below them down. */
export const REVEAL = {
  initial: { opacity: 0, height: 0 },
  animate: { opacity: 1, height: 'auto' },
  exit: { opacity: 0, height: 0 },
};
