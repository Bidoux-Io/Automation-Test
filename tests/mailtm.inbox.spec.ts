import { createServer, type Server } from 'node:http';
import { mock } from 'node:test';
import { expect, test } from '@playwright/test';
import type { MailTmInbox } from '../pages/mailtm.inbox';

let server: Server;
let apiUrl: string;
let Inbox: typeof MailTmInbox;
let inboxReads: number;
let mode: 'delivered' | 'rate-limited' | 'empty' | 'missing-link';
let readTimes: number[];
let retryAfter = '1';

test.beforeAll(async () => {
  server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json');
    switch (request.url) {
      case '/domains':
        response.end(JSON.stringify({ 'hydra:member': [{ domain: 'example.test', isActive: true, isPrivate: false }] }));
        break;
      case '/accounts':
        response.writeHead(201).end('{}');
        break;
      case '/token':
        response.end(JSON.stringify({ token: 'test-token' }));
        break;
      case '/messages':
        inboxReads++;
        readTimes.push(performance.now());
        if (mode === 'rate-limited' && inboxReads === 1) {
          response.writeHead(429, { 'Retry-After': retryAfter }).end('{}');
        } else {
          response.end(JSON.stringify({
            'hydra:member': mode === 'empty' || (mode === 'delivered' && inboxReads === 1)
              ? [] : [{ id: 'verification', subject: 'Verify Email' }],
          }));
        }
        break;
      case '/messages/verification':
        response.end(JSON.stringify({
          html: [mode === 'missing-link' ? '<p>No link</p>' : `<a href="${apiUrl}/confirmed">CONFIRM</a>`],
        }));
        break;
      case '/confirmed':
        response.setHeader('Content-Type', 'text/html');
        response.end('<h1>Create New Organization</h1>');
        break;
      default:
        response.writeHead(404).end('{}');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('The mailbox test server has no TCP address.');
  }
  apiUrl = `http://127.0.0.1:${address.port}`;
  process.env.MAILBOX_PROVIDER = 'mail.tm';
  process.env.MAILTM_API_URL = apiUrl;
  ({ MailTmInbox: Inbox } = await import('../pages/mailtm.inbox.js'));
});

test.beforeEach(() => {
  inboxReads = 0;
  readTimes = [];
  mode = 'delivered';
  retryAfter = '1';
});

test.afterEach(() => mock.restoreAll());

test.afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

test('waits below the mail.tm rate limit and confirms a delivered email', async ({ page }) => {
  const inbox = new Inbox(page);
  await expect(inbox.createMailbox()).resolves.toMatch(/@example\.test$/);
  const confirmedPage = await inbox.confirmAccount();
  expect(inboxReads).toBe(2);
  expect(readTimes[1] - readTimes[0]).toBeGreaterThanOrEqual(7_000);
  await expect(confirmedPage.getByRole('heading', { name: 'Create New Organization' })).toBeVisible();
});

test('honors Retry-After before retrying a rate-limited inbox', async ({ page }) => {
  mode = 'rate-limited';
  retryAfter = '2';
  const inbox = new Inbox(page);
  await inbox.createMailbox();
  await inbox.confirmAccount();
  expect(inboxReads).toBe(2);
  expect(readTimes[1] - readTimes[0]).toBeGreaterThanOrEqual(2_000);
});

test('reports missing email when the shared polling deadline expires', async ({ page }) => {
  mode = 'empty';
  const inbox = new Inbox(page);
  await inbox.createMailbox();
  const now = Date.now.bind(Date);
  mock.method(Date, 'now', () => now() + (inboxReads > 0 ? 180_001 : 0));
  await expect(inbox.confirmAccount()).rejects.toThrow(/verification email did not arrive.*within 3 minutes/);
  expect(inboxReads).toBe(1);
});

test('does not retry a rate-limited request after the polling deadline', async ({ page }) => {
  mode = 'rate-limited';
  const inbox = new Inbox(page);
  await inbox.createMailbox();
  const now = Date.now.bind(Date);
  mock.method(Date, 'now', () => now() + (inboxReads > 0 ? 180_001 : 0));
  await expect(inbox.confirmAccount()).rejects.toThrow(/verification email did not arrive.*within 3 minutes/);
  expect(inboxReads).toBe(1);
});

test('reports browser closure rather than a waitForTimeout failure', async ({ page }) => {
  const inbox = new Inbox(page);
  await inbox.createMailbox();
  await page.close();
  await expect(inbox.confirmAccount()).rejects.toThrow(/browser page was closed while waiting/);
  expect(inboxReads).toBe(0);
});

test('reports an email without a confirmation link', async ({ page }) => {
  mode = 'missing-link';
  const inbox = new Inbox(page);
  await inbox.createMailbox();
  await expect(inbox.confirmAccount()).rejects.toThrow(/has no CONFIRM link/);
});
