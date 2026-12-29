// The two ways to prove a phone number. Fast2SMS makes, sends and checks real codes. The mock
// sends nothing and accepts one fixed code, only for a browser on the developer's own computer.
// Which one is used is chosen with SMS_PROVIDER, never guessed from the keys that are set.
import { AppError } from './errors.js';
import { isLocalRequest } from './localRequest.js';
import { silentLogger } from './logger.js';

export const SMS_MINUTES = 5;
/** Only for SMS_PROVIDER=mock. */
export const MOCK_SMS_CODE = '123456';

const BASE = 'https://www.fast2sms.com/dev/otp';
const TIMEOUT_MS = 10_000;

const notConfigured = () => new AppError(503, 'This server cannot send SMS codes yet. Ask the person who runs it.');
const unavailable = () => new AppError(502, 'The SMS service did not answer as expected. Try again in a few minutes.');

/** Used when SMS_PROVIDER is not set: every SMS step is refused, nothing is assumed to be proved. */
export const noSms = {
  name: null,
  delivery: 'sms',
  assertReady() {
    throw notConfigured();
  },
  async send() {
    throw notConfigured();
  },
  async resend() {
    throw notConfigured();
  },
  async verify() {
    throw notConfigured();
  },
};

function mockSms() {
  const assertReady = (req) => {
    if (!isLocalRequest(req)) throw new AppError(403, 'Test SMS codes work only in a browser on the computer that runs the app.');
  };
  return {
    name: 'mock',
    delivery: 'development',
    assertReady,
    async send(_phone, req) {
      assertReady(req);
    },
    async resend(_phone, req) {
      assertReady(req);
    },
    async verify(_phone, code, req) {
      assertReady(req);
      return code === MOCK_SMS_CODE ? 'ok' : 'wrong';
    },
  };
}

function fast2Sms({ apiKey, otpId }, { fetch, logger }) {
  const assertReady = () => {
    if (!apiKey || !otpId) throw notConfigured();
  };
  /** One request, never repeated by itself. The key and the code are never logged. */
  const call = async (action, body) => {
    assertReady();
    let response;
    let answer;
    try {
      response = await fetch(`${BASE}/${action}`, {
        method: 'POST',
        headers: { authorization: apiKey, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        redirect: 'error',
      });
      answer = await response.json();
    } catch (error) {
      logger.warn('Fast2SMS could not be reached', { action, reason: error.name });
      throw unavailable();
    }
    return { ok: response.ok && answer?.return === true, status: response.status, code: answer?.status_code, message: String(answer?.message ?? '') };
  };
  const failed = (action, result) => {
    logger.warn('Fast2SMS refused a request', { action, status: result.status, statusCode: result.code });
    return unavailable();
  };
  // Fast2SMS takes the ten digits of an Indian mobile number.
  const mobile = (phone) => phone.slice(-10);

  return {
    name: 'fast2sms',
    delivery: 'sms',
    assertReady,
    async send(phone) {
      const result = await call('send', { mobile: mobile(phone), otp_id: otpId, otp_length: 6, otp_expiry: SMS_MINUTES });
      if (!result.ok) throw failed('send', result);
    },
    async resend(phone) {
      const result = await call('resend', { mobile: mobile(phone) });
      if (!result.ok) throw failed('resend', result);
    },
    /** 'ok', 'wrong' for a mistyped code, or 'dead' when this code can no longer be used. */
    async verify(phone, otp) {
      const result = await call('verify', { mobile: mobile(phone), otp });
      if (result.ok) return 'ok';
      if (/expired|not found|already verified|maximum/i.test(result.message)) return 'dead';
      if (/invalid otp(?! id)|incorrect otp|wrong otp/i.test(result.message)) return 'wrong';
      throw failed('verify', result);
    },
  };
}

/**
 * The public demo: the mock for any visitor. It keeps the name `mock`, so that a number proved
 * here counts for nothing once the app uses Fast2SMS.
 */
function demoSms() {
  return {
    name: 'mock',
    demo: true,
    delivery: 'demo',
    assertReady() {},
    async send() {},
    async resend() {},
    async verify(_phone, code) {
      return code === MOCK_SMS_CODE ? 'ok' : 'wrong';
    },
  };
}

export function createSms({ provider, apiKey, otpId, demo } = {}, { fetch = globalThis.fetch, logger = silentLogger } = {}) {
  if (provider === 'mock') return demo ? demoSms() : mockSms();
  if (provider === 'fast2sms') return fast2Sms({ apiKey, otpId }, { fetch, logger });
  return noSms;
}
