import nodemailer from 'nodemailer';
import { Resend } from 'resend';
import { codeEmail, resetEmail } from './emailTemplates.js';
import { AppError } from './errors.js';
import { scrub } from './books/secrets.js';

/** The part of each sender address before the @. Used with Resend. */
const SENDERS = { 'sign-up': 'auth', 'change-email': 'auth', login: 'login', security: 'security', invoice: 'billing' };

const asAddress = (value) => (typeof value === 'object' && value !== null ? value.address : value);

/**
 * Sends email with Resend, or with an SMTP server. Without either, codes and links are
 * written to the terminal so that the app can be tried on one computer. That never happens
 * on a hosted or production copy: there `usable` is false until email is set up.
 */
export class Mailer {
  constructor({ resendApiKey, domain = 'gstinvoice.learniq.study', smtp, from, hosted, production }, { logger, transport, resend } = {}) {
    this.from = from;
    this.domain = domain;
    this.logger = logger;
    this.resend = resend ?? (resendApiKey ? new Resend(resendApiKey) : null);
    this.transport = this.resend ? null : (transport ?? (smtp ? nodemailer.createTransport(smtp) : null));
    this.usable = this.sends || (!hosted && !production);
  }

  /** True when messages really leave this computer. */
  get sends() {
    return Boolean(this.resend || this.transport);
  }

  sender(kind) {
    return this.resend ? `GST Invoicing <${SENDERS[kind]}@${this.domain}>` : this.from;
  }

  async send(message, kind = 'invoice') {
    if (!this.sends) throw new AppError(503, 'Email is not set up on this server. The README explains how to set it up.');
    try {
      if (this.resend) {
        const { replyTo, ...rest } = message;
        // The SDK does not throw: a refusal comes back as `error`.
        const { error } = await this.resend.emails.send({ from: this.sender(kind), ...rest, ...(replyTo && { replyTo: asAddress(replyTo) }) });
        if (error) throw new Error(`${error.name}: ${error.message}`);
      } else {
        await this.transport.sendMail({ from: this.from, ...message });
      }
    } catch (error) {
      this.logger.error('An email could not be sent', { error: scrub(error.message) });
      throw new AppError(502, 'The email could not be sent. Check the address and try again in a few minutes.');
    }
  }

  /** Without email set up on a developer's computer, show what would have been sent. */
  async deliver(to, message, kind, forTerminal) {
    if (!this.usable) throw new AppError(503, 'This server cannot send email yet. Ask the person who runs it.');
    if (!this.sends) {
      this.logger.warn(forTerminal);
      return;
    }
    await this.send({ to, ...message }, kind);
  }

  sendCode(email, purpose, code) {
    return this.deliver(email, codeEmail(purpose, code), purpose, `Email is not set up. The code for ${email} is ${code}`);
  }

  /** For a sign up with an address that already has an account. The screen does not say so. */
  sendAccountExists(email) {
    const subject = 'You already have a GST Invoicing account';
    const text =
      'Someone tried to create an account with this email address. It already has one, so nothing was changed.\n\n' +
      'If this was you, choose "Sign in", or "Forgot password?" if you need a new password. If not, you can ignore this email.';
    return this.deliver(email, { subject, text }, 'sign-up', `Email is not set up. ${email} already has an account, so no code was made.`);
  }

  sendResetLink(email, link) {
    return this.deliver(email, resetEmail(link), 'security', `Email is not set up. The password link for ${email} is ${link}`);
  }
}
