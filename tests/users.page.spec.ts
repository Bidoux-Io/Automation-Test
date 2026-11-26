import { mock } from 'node:test';
import { expect, test } from '@playwright/test';
import { UsersPage } from '../pages/users.page';

test.afterEach(() => mock.restoreAll());

for (const roles of [['Viewer'], ['Administrator', 'Viewer'], ['Administrator', 'Power User', 'Viewer', 'Custom Role', 'Auditor']]) {
  test(`invites with a randomly selected role from ${roles.length} available roles`, async ({ page }) => {
    mock.method(Math, 'random', () => 0.999);
    await page.setContent(invitationPage(roles));
    const users = new UsersPage(page);
    const selectedRole = await users.inviteUser('invitee@example.test');
    expect(selectedRole).toBe(roles.at(-1));
    await expect(users.userRow('invitee@example.test')).toContainText(selectedRole);
  });
}

test('excludes disabled roles from random selection', async ({ page }) => {
  mock.method(Math, 'random', () => 0.999);
  await page.setContent(invitationPage(['Viewer', 'Administrator'], 'Administrator'));
  const users = new UsersPage(page);
  expect(await users.inviteUser('invitee@example.test')).toBe('Viewer');
});

function invitationPage(roles: string[], disabledRole?: string): string {
  return `
    <button>Refresh</button>
    <button id="open">Invite new user</button>
    <table><tbody id="users"><tr><td><a href="#">Owner</a></td><td>owner@example.test</td></tr></tbody></table>
    <div role="dialog" aria-label="Invite New User" id="dialog" hidden>
      <label>Email<input id="email"></label>
      <input role="combobox" aria-label="Role" aria-haspopup="listbox" aria-expanded="false" id="role" readonly>
      <button id="invite">Invite User</button>
      <button id="close">Close</button>
      <div id="confirmation"></div>
    </div>
    <div role="listbox" id="options" hidden>
      ${roles.map((role) => `<div role="option" aria-disabled="${role === disabledRole}">${role}</div>`).join('')}
    </div>
    <script>
      const dialog = document.getElementById('dialog');
      const role = document.getElementById('role');
      const options = document.getElementById('options');
      document.getElementById('open').onclick = () => { dialog.hidden = false; };
      role.onclick = () => { options.hidden = false; role.setAttribute('aria-expanded', 'true'); };
      options.onclick = (event) => {
        if (event.target.getAttribute('role') !== 'option' || event.target.getAttribute('aria-disabled') === 'true') return;
        role.value = event.target.textContent;
        options.hidden = true;
        role.setAttribute('aria-expanded', 'false');
      };
      document.getElementById('invite').onclick = () => {
        if (!role.value) throw new Error('Select a role before inviting.');
        const email = document.getElementById('email').value;
        document.getElementById('confirmation').replaceChildren();
        for (const text of ['Invitation sent to', email]) {
          const paragraph = document.createElement('p');
          paragraph.textContent = text;
          document.getElementById('confirmation').append(paragraph);
        }
        const row = document.getElementById('users').insertRow();
        const link = document.createElement('a');
        link.href = '#';
        link.textContent = email;
        row.insertCell().append(link);
        row.insertCell().textContent = role.value;
      };
      document.getElementById('close').onclick = () => { dialog.hidden = true; };
    </script>`;
}
