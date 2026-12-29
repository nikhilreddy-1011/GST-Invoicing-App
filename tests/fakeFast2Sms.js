// Stands in for Fast2SMS in tests. No request leaves the computer.
export function fakeFast2Sms() {
  const requests = [];
  const codes = new Map();
  let next = 100000;
  const answer = (ok, message, status = ok ? 200 : 400) =>
    new Response(JSON.stringify({ return: ok, status_code: ok ? 200 : 400, message }), { status });
  const fake = {
    requests,
    /** Set to a function that returns a Response, or throws, to make the next requests fail. */
    failure: null,
    lastCode: (phone) => codes.get(phone.slice(-10)),
    async fetch(url, options) {
      const action = String(url).split('/').pop();
      const body = JSON.parse(options.body);
      requests.push({ url: String(url), action, headers: options.headers, body });
      if (fake.failure) return fake.failure(action, answer);
      if (action === 'send') codes.set(body.mobile, String(next++));
      if (action !== 'verify') return answer(true, 'OTP sent successfully');
      if (!codes.has(body.mobile)) return answer(false, 'OTP not found or already verified');
      if (codes.get(body.mobile) !== body.otp) return answer(false, 'Invalid OTP');
      codes.delete(body.mobile);
      return answer(true, 'OTP verified successfully');
    },
  };
  return fake;
}
