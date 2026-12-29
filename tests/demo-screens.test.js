// What the code screens show in the public demo. The screens are built the way the app builds
// them and drawn to HTML, without a browser.
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { ROOT } from '../server/config.js';

const HELPER = 'Use OTP 123456 to verify phone number. SMS OTP delivery is coming soon. No actual SMS will be sent.';

const LARGE_NOTICE = /demo-notice|DEMO MODE|demonstration website/i;

describe('The demo code on screen', () => {
  let vite;
  let CodeForm;
  let AccessPage;
  let phoneStepIntro;
  let PhoneFields;
  before(async () => {
    vite = await createServer({ root: path.join(ROOT, 'client'), server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' });
    ({ CodeForm } = await vite.ssrLoadModule('/src/components/CodeForm.jsx'));
    ({ AccessPage, phoneStepIntro } = await vite.ssrLoadModule('/src/pages/Access.jsx'));
    ({ PhoneFields } = await vite.ssrLoadModule('/src/pages/Account.jsx'));
  });
  after(() => vite.close());

  const draw = (delivery, sms) =>
    renderToStaticMarkup(
      createElement(CodeForm, { sms, request: { delivery, phone: '98******10', resendAfterSeconds: 30, expiresInSeconds: 600 }, email: 'a@example.com', onConfirm() {} }),
    );
  const text = (html) => html.replaceAll(/<[^>]+>/g, ' ').replaceAll(/\s+/g, ' ');

  it('is one line of helper text below the boxes for the SMS code', () => {
    const html = draw('demo', true);
    const marked = HELPER.replace('123456', '<span class="otp-helper-code">123456</span>');
    assert.ok(html.includes(`<p class="otp-helper">${marked}</p>`));
    assert.ok(html.indexOf('class="otp-helper"') > html.lastIndexOf('<input'), 'the line comes after the boxes');
    assert.doesNotMatch(text(html), /demo/i);
    assert.equal(text(html).split('123456').length, 2, 'the code is said once');
  });

  const signUp = (demoMode) =>
    renderToStaticMarkup(createElement(AccessPage, { session: { hasAccounts: false, allowSignUp: true, demoMode }, onDone() {} }));
  const DISCLAIMER = 'Please use sample information only. Test accounts and records may be cleared when the server restarts.';

  it('words the phone step for the demo only', () => {
    assert.equal(phoneStepIntro('demo'), 'Your account is created after you verify your phone number.');
    assert.equal(phoneStepIntro('sms'), 'Your account is created as soon as you enter the SMS code.');
  });

  it('words the phone hint and the disclaimer for the demo only', () => {
    const demo = signUp(true);
    assert.match(demo, /You(&#x27;|')ll verify your phone number after email verification\./);
    assert.doesNotMatch(demo, /We send it a code by SMS/);
    assert.ok(demo.includes(`<p class="signup-note">${DISCLAIMER}</p>`));
    assert.ok(demo.indexOf('signup-note') > demo.lastIndexOf('<button'), 'the disclaimer is at the bottom of the form');

    const real = signUp(false);
    assert.match(real, /We send it a code by SMS\./);
    assert.doesNotMatch(real, /after email verification|signup-note/);
  });

  it('adds no large notice to the signup details screen', () => {
    const html = signUp(true);
    assert.match(html, /Create your account/);
    assert.doesNotMatch(html, LARGE_NOTICE);
    assert.doesNotMatch(html, /123456|otp-helper/);
  });

  it('adds no large notice to the phone settings', () => {
    const user = { demoMode: true, phone: '98******10', phoneVerified: true };
    const html = renderToStaticMarkup(createElement(PhoneFields, { user, onVerified() {} }));
    assert.match(html, /Send SMS code/);
    assert.doesNotMatch(html, LARGE_NOTICE);
    assert.doesNotMatch(html, /123456|otp-helper/);
  });

  it('is never shown for an email code or a real SMS', () => {
    for (const [delivery, sms] of [['email', false], ['terminal', false], ['development', false], ['sms', true], ['development', true]]) {
      assert.doesNotMatch(draw(delivery, sms), /otp-helper|SMS OTP delivery is coming soon/, `${delivery} ${sms}`);
    }
  });
});
