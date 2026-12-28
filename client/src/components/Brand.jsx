export function Brand({ large }) {
  return (
    <span className={large ? 'brand large' : 'brand'}>
      <img src="/icon.svg" alt="" width="48" height="48" />
      GST Invoicing
    </span>
  );
}
