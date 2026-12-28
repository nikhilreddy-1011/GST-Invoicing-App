import nodemailer from 'nodemailer';
import { AppError } from './errors.js';

/**
 * Sends email through the SMTP server from the settings. Without one, a code is written to
 * the terminal instead, so that the app can be tried on one computer. On a hosted copy
 * nobody could read that terminal, so there `usable` is false until SMTP is set up.
 */
export class Mailer {
  constructor({ smtp, from, hosted }, { logger, transport } = {}) {
    this.from = from;
    this.logger = logger;
    this.transport = transport ?? (smtp ? nodemailer.createTransport(smtp) : null);
    this.usable = Boolean(this.transport) || !hosted;
  }

  /** True when messages really leave this computer. */
  get sends() {
    return Boolean(this.transport);
  }

  async send(message) {
    if (!this.transport) throw new AppError(503, 'Email is not set up on this server. The README explains how to add an SMTP server.');
    try {
      await this.transport.sendMail({ from: this.from, ...message });
    } catch (error) {
      this.logger.error('An email could not be sent', { error: error.message });
      throw new AppError(502, 'The email could not be sent. Check the address and try again in a few minutes.');
    }
  }

  async sendCode(email, purpose, code) {
    if (!this.usable) throw new AppError(503, 'This server cannot send email yet, so it cannot confirm your address. Ask the person who runs it.');
    if (!this.transport) {
      this.logger.warn(`Email is not set up. The code for ${email} is ${code}`);
      return;
    }
    const reason = {
      'sign-up': 'to create your GST Invoicing account',
      'change-email': 'to confirm this address for your GST Invoicing account',
      'reset-password': 'to choose a new password for GST Invoicing',
    }[purpose];
    await this.send({
      to: email,
      subject: `${code} is your GST Invoicing code`,
      text: `Enter this code ${reason}:\n\n${code}\n\nIt works for 10 minutes. Nobody from GST Invoicing will ever ask you for it.\nIf you did not ask for a code, you can ignore this email.`,
    });
  }
}
