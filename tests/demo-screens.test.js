// No screen may show test or demo wording, or a fixed code, whatever the server is set to. The
// screens are built the way the app builds them and drawn to HTML, without a browser.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { ROOT } from '../server/config.js';

const TEST_WORDING = /123456(?!\d)|demo|test (mode|code|account|sign)|testing|development mode|sample information|may be cleared|coming soon|no (actual )?(sms|email) (will be|is) sent/i;

describe('Test and demo wording on screen', () => {
  let vite;
  let CodeForm;
  let AccessPage;
  let PhoneFields;
  before(async () => {
    vite = await createServer({ root: path.join(ROOT, 'client'), server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' });
    ({ CodeForm } = await vite.ssrLoadModule('/src/components/CodeForm.jsx'));
    ({ AccessPage } = await vite.ssrLoadModule('/src/pages/Access.jsx'));
    ({ PhoneFields } = await vite.ssrLoadModule('/src/pages/Account.jsx'));
  });
  after(() => vite.close());

  const text = (html) => html.replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ');

  it('is not on the code screens, however the code is delivered', () => {
    for (const delivery of ['email', 'sms', 'terminal', 'development', 'demo']) {
      for (const sms of [false, true]) {
        const html = renderToStaticMarkup(
          createElement(CodeForm, { sms, request: { delivery, phone: '98******10', resendAfterSeconds: 30, expiresInSeconds: 600 }, email: 'a@example.com', onConfirm() {} }),
        );
        assert.doesNotMatch(text(html), TEST_WORDING, `${delivery} ${sms}`);
      }
    }
  });

  it('is not on the sign up or phone screens, even if the server says demo', () => {
    for (const demoMode of [true, false]) {
      const signUp = renderToStaticMarkup(createElement(AccessPage, { session: { hasAccounts: false, allowSignUp: true, demoMode }, onDone() {} }));
      assert.match(signUp, /Create your account/);
      assert.doesNotMatch(text(signUp), TEST_WORDING);
      const user = { demoMode, phone: '98******10', phoneVerified: true };
      assert.doesNotMatch(text(renderToStaticMarkup(createElement(PhoneFields, { user, onVerified() {} }))), TEST_WORDING);
    }
  });

  it('is nowhere in the text of the screens', () => {
    const src = path.join(ROOT, 'client', 'src');
    for (const name of readdirSync(src, { recursive: true }).filter((file) => /\.jsx?$/.test(file))) {
      const code = readFileSync(path.join(src, name), 'utf8');
      assert.doesNotMatch(code, /Development Mode|DEMO MODE|OTP 123456|Test accounts|sample information|coming soon|test mode\./i, name);
    }
  });
});
