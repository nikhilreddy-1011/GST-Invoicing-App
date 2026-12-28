import { useEffect, useRef } from 'react';

/** The page background: a soft grid that lights up around the pointer, and slowly drifting light. */
export function Backdrop() {
  const ref = useRef(null);

  useEffect(() => {
    let frame = 0;
    const follow = (event) => {
      if (event.pointerType !== 'mouse') return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        ref.current?.style.setProperty('--x', `${event.clientX}px`);
        ref.current?.style.setProperty('--y', `${event.clientY}px`);
      });
    };
    window.addEventListener('pointermove', follow, { passive: true });
    return () => {
      window.removeEventListener('pointermove', follow);
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <div className="backdrop" ref={ref} aria-hidden="true">
      <span className="glow glow-one" />
      <span className="glow glow-two" />
      <span className="grid" />
      <span className="grid grid-lit" />
    </div>
  );
}
