/** The few drawn marks. Each one does a job; none is decoration. */
export const Arrow = ({ to }: { to: 'left' | 'right' }) => (
  <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4">
    <path d={to === 'left' ? 'M11.5 3 5.5 9l6 6' : 'm6.5 3 6 6-6 6'} />
  </svg>
);

export const Alert = () => (
  <svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.4">
    <path d="M12 3 2.5 20.5h19zM12 9.5v5M12 17v1.6" />
  </svg>
);
