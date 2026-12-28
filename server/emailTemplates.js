import { CODE_MINUTES } from './emailCodes.js';
import { RESET_MINUTES } from './passwordResets.js';

const BRAND = 'GST Invoicing';

const escape = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Email programs need tables and inline styles. */
function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body style="margin:0;padding:0;background:#f4f4fb;font-family:Arial,Helvetica,sans-serif;color:#1f2340;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f4fb;padding:24px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;background:#ffffff;border:1px solid #e4e4f2;border-radius:14px;overflow:hidden;">
<tr><td style="background:#4338ca;padding:18px 28px;color:#ffffff;font-size:18px;font-weight:bold;">${BRAND}</td></tr>
<tr><td style="padding:28px;font-size:15px;line-height:1.6;"><h1 style="margin:0 0 12px;font-size:21px;line-height:1.3;">${title}</h1>${body}</td></tr>
<tr><td style="padding:16px 28px;border-top:1px solid #e4e4f2;font-size:12px;color:#6b6f8a;">${BRAND} will never ask you to send a code or password to anyone.</td></tr>
</table></td></tr></table></body></html>`;
}

const codeBox = (code) =>
  `<p style="margin:20px 0;padding:16px;background:#ecebfc;border-radius:10px;text-align:center;font-size:32px;font-weight:bold;letter-spacing:8px;color:#3730a3;">${code}</p>`;

const CODES = {
  'sign-up': {
    subject: `Verify Your Email – ${BRAND}`,
    title: 'Welcome! Verify your email',
    intro: `Welcome to ${BRAND}. Enter this code to verify your email and create your account.`,
    warning: 'If you did not sign up, ignore this email. No account is created without the code.',
  },
  'change-email': {
    subject: `Verify Your Email – ${BRAND}`,
    title: 'Verify your email',
    intro: `Enter this code to use this address for your ${BRAND} account.`,
    warning: 'If you did not ask for this, ignore this email. Nothing changes without the code.',
  },
  login: {
    subject: 'Your Login Verification Code',
    title: 'Confirm your sign in',
    intro: `Enter this code to finish signing in to ${BRAND}.`,
    warning: 'If you did not try to sign in, someone knows your password. Change it now with "Forgot password?" on the sign-in page.',
  },
};

export function codeEmail(purpose, code) {
  const { subject, title, intro, warning } = CODES[purpose];
  const expiry = `The code works for ${CODE_MINUTES} minutes and only once.`;
  return {
    subject,
    text: `${intro}\n\n${code}\n\n${expiry}\n${warning}`,
    html: page(
      title,
      `<p style="margin:0;">${intro}</p>${codeBox(code)}<p style="margin:0 0 12px;">${expiry}</p><p style="margin:0;color:#6b6f8a;font-size:13px;">${warning}</p>`,
    ),
  };
}

export function resetEmail(link) {
  const expiry = `The link works for ${RESET_MINUTES} minutes and only once.`;
  const warning = 'If you did not ask for this, ignore this email. Your password stays as it is.';
  const safe = escape(link);
  return {
    subject: `Reset Your ${BRAND} Password`,
    text: `Open this link to choose a new password for ${BRAND}:\n\n${link}\n\n${expiry}\n${warning}`,
    html: page(
      'Choose a new password',
      `<p style="margin:0;">Someone asked to reset the password of your account.</p>
<p style="margin:22px 0;text-align:center;"><a href="${safe}" style="display:inline-block;padding:13px 26px;background:#4338ca;color:#ffffff;text-decoration:none;border-radius:10px;font-weight:bold;">Reset password</a></p>
<p style="margin:0 0 12px;">${expiry}</p>
<p style="margin:0 0 12px;font-size:13px;">If the button does not work, copy this address into your browser:<br><a href="${safe}" style="color:#4338ca;word-break:break-all;">${safe}</a></p>
<p style="margin:0;color:#6b6f8a;font-size:13px;">${warning}</p>`,
    ),
  };
}
