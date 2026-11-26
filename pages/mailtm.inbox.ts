import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page, APIResponse } from '@playwright/test';

const provider = process.env.MAILBOX_PROVIDER ?? 'mail.tm';
const apiUrl = (provider === 'mail.tm'
  ? process.env.MAILTM_API_URL ?? 'https://api.mail.tm'
  : 'https://api.tempmail.lol/v2').replace(/\/$/, '');

export class MailTmInbox {
  private address = '';
  private token = '';

  constructor(private readonly page: Page) {}

  private verificationTimeout(): Error {
    return new Error(`The ${provider} verification email did not arrive for ${this.address} within 3 minutes.`);
  }

  private async request(
    operation: string,
    send: (timeout: number) => Promise<APIResponse>,
    deadline = Infinity,
  ): Promise<APIResponse> {
    const attempts = 3;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (Date.now() >= deadline) {
        throw this.verificationTimeout();
      }
      let failure: string;
      let retryDelay = 1_000 * 2 ** attempt;
      try {
        const response = await send(Math.max(1, Math.min(10_000, deadline - Date.now())));
        if (response.ok()) {
          return response;
        }
        const status = response.status();
        if (status === 429) {
          const retryAfter = response.headers()['retry-after'];
          const seconds = retryAfter ? Number(retryAfter) : NaN;
          const retryAt = retryAfter ? Date.parse(retryAfter) : NaN;
          retryDelay = Number.isFinite(seconds) && seconds >= 0
            ? seconds * 1_000
            : Number.isFinite(retryAt) ? Math.max(0, retryAt - Date.now()) : 60_000;
        }
        const body = await response.text();
        await response.dispose();
        failure = `HTTP ${status}${body ? `: ${body}` : ''}`;
        if (![429, 500, 502, 503, 504].includes(status)) {
          throw new Error(`${operation} failed at ${apiUrl}: ${failure}`);
        }
      } catch (error) {
        if (this.page.isClosed()) {
          throw new Error(`${operation} stopped because the browser page was closed.`, { cause: error });
        }
        if (error instanceof Error && error.message.startsWith(`${operation} failed at`)) {
          throw error;
        }
        failure = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() >= deadline) {
        throw this.verificationTimeout();
      }
      if (attempt === attempts - 1) {
        throw new Error(`${operation} failed at ${apiUrl} after ${attempts} attempts: ${failure}`);
      }
      await delay(Math.min(retryDelay, deadline - Date.now()));
    }
    throw new Error(`${operation} failed at ${apiUrl}`);
  }

  async createMailbox(): Promise<string> {
    if (!['mail.tm', 'tempmail.lol'].includes(provider)) {
      throw new Error(`Unsupported MAILBOX_PROVIDER: ${provider}`);
    }
    if (provider === 'tempmail.lol') {
      const response = await this.request('Mailbox creation', () =>
        this.page.request.post(`${apiUrl}/inbox/create`, { data: {}, timeout: 10_000 }));
      const mailbox = await response.json() as { address: string; token: string };
      if (!mailbox.address || !mailbox.token) {
        throw new Error('The mailbox provider returned no address or inbox token.');
      }
      this.address = mailbox.address;
      this.token = mailbox.token;
      return this.address;
    }
    const domainsResponse = await this.request('Mailbox domain lookup', () =>
      this.page.request.get(`${apiUrl}/domains`, { timeout: 10_000 }));
    const domains = await domainsResponse.json() as {
      'hydra:member': { domain: string; isActive: boolean; isPrivate: boolean }[];
    };
    const domain = domains['hydra:member'].find((entry) => entry.isActive && !entry.isPrivate)?.domain;
    if (!domain) {
      throw new Error('mail.tm has no available public email domain.');
    }

    const password = randomBytes(24).toString('hex');
    await this.request('Mailbox creation', () => {
      this.address = `at${randomBytes(8).toString('hex')}@${domain}`;
      return this.page.request.post(`${apiUrl}/accounts`, {
        data: { address: this.address, password },
        timeout: 10_000,
      });
    });
    const tokenResponse = await this.request('Mailbox login', () =>
      this.page.request.post(`${apiUrl}/token`, {
        data: { address: this.address, password },
        timeout: 10_000,
      }));
    this.token = (await tokenResponse.json() as { token: string }).token;
    return this.address;
  }

  private async verificationEmail(deadline: number): Promise<string[] | undefined> {
    if (provider === 'tempmail.lol') {
      const response = await this.request('Mailbox inbox lookup', (timeout) =>
        this.page.request.get(`${apiUrl}/inbox`, { params: { token: this.token }, timeout }), deadline);
      const inbox = await response.json() as {
        expired: boolean;
        emails: { subject: string; html?: string | string[]; body?: string }[];
      };
      const verification = inbox.emails.find((message) => /verify email/i.test(message.subject));
      if (verification) {
        const html = verification.html ?? verification.body ?? '';
        return Array.isArray(html) ? html : [html];
      }
      if (inbox.expired) {
        throw new Error('The temporary mailbox expired before the verification email arrived.');
      }
      return undefined;
    }
    const headers = { Authorization: `Bearer ${this.token}` };
    const inboxResponse = await this.request('Mailbox inbox lookup', (timeout) =>
      this.page.request.get(`${apiUrl}/messages`, { headers, timeout }), deadline);
    const inbox = await inboxResponse.json() as {
      'hydra:member': { id: string; subject: string }[];
    };
    const verification = inbox['hydra:member'].find((message) => /verify email/i.test(message.subject));
    if (!verification) {
      return undefined;
    }
    const messageResponse = await this.request('Mailbox message lookup', (timeout) =>
      this.page.request.get(`${apiUrl}/messages/${verification.id}`, { headers, timeout }), deadline);
    const message = await messageResponse.json() as { html?: string[] };
    return message.html ?? [];
  }

  async confirmAccount(): Promise<Page> {
    if (!this.address || !this.token) {
      throw new Error('Create the temporary mailbox before waiting for verification.');
    }
    const deadline = Date.now() + 180_000;

    while (Date.now() < deadline) {
      if (this.page.isClosed()) {
        throw new Error(`The browser page was closed while waiting for the ${provider} verification email for ${this.address}.`);
      }
      const verificationHtml = await this.verificationEmail(deadline);
      if (verificationHtml) {
        const confirmUrl = await this.page.evaluate((html) => {
          const document = new DOMParser().parseFromString(html.join('\n'), 'text/html');
          return Array.from(document.querySelectorAll('a'))
            .find((link) => /^confirm$/i.test(link.textContent?.trim() ?? ''))?.getAttribute('href');
        }, verificationHtml);
        if (!confirmUrl) {
          throw new Error(`The verification email for ${this.address} has no CONFIRM link.`);
        }

        const cloudPage = await this.page.context().newPage();
        await cloudPage.goto(confirmUrl);
        await cloudPage.getByText('Create New Organization', { exact: true }).waitFor({ timeout: 20_000 });
        return cloudPage;
      }
      await delay(Math.max(0, Math.min(provider === 'mail.tm' ? 7_000 : 3_000, deadline - Date.now())));
    }

    throw this.verificationTimeout();
  }
}