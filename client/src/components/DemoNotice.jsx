/** Shown only when the server runs with DEMO_MODE=true. */
export default function DemoNotice() {
  return (
    <div className="notice demo-notice" role="note">
      <p>
        <strong>DEMO MODE: Use OTP 123456. No SMS will be sent. This is a demonstration website. Do not enter real customer data.</strong>
      </p>
      <p>123456 is for the phone step only; the email code is sent to your inbox. Use a made-up phone number. Demo accounts are deleted when the server restarts.</p>
    </div>
  );
}
