// The approval page of the hub connector. Supabase sends a person here when their Claude asks for access:
// they sign in with their hub login, see who is asking and for what, and allow it or not. Supabase then sends them back to Claude.
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from '../config.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);      // the same sign-in the hub uses, so someone who is signed in there is known here
const box = document.getElementById('box');
const request = new URLSearchParams(location.search).get('authorization_id') ?? '';
const BACK_TO = ['claude.ai', 'claude.com'];              // the only places this page sends anyone

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function show(title, ...parts) {
  box.replaceChildren(el('img', { src: '../assets/logo-colour.png', alt: 'Qimma' }), el('h1', { textContent: title }), ...parts);
}

function say(title, text, link) {
  show(title, el('p', { textContent: text }), ...(link ? [el('a', { className: 'btn primary', href: link[1], textContent: link[0] })] : []));
}

function goBack(address) {
  let url = null;
  try { url = new URL(address); } catch { /* handled below */ }
  if (!url || url.protocol !== 'https:' || !BACK_TO.includes(url.hostname)) {
    say('This request is not from Claude', 'Nothing was shared. Close this page and tell Humam about it.');
    return;
  }
  say('Going back to Claude…', 'You can close this page if nothing happens.');
  location.assign(url.href);
}

function signIn(message = '') {
  const email = el('input', { className: 'input', type: 'email', id: 'email', required: true, autocomplete: 'username' });
  const password = el('input', { className: 'input', type: 'password', id: 'password', required: true, autocomplete: 'current-password' });
  const button = el('button', { className: 'btn primary', type: 'submit', textContent: 'Sign in' });
  const form = el('form', {}, el('label', { htmlFor: 'email', textContent: 'Hub email' }), email, el('label', { htmlFor: 'password', textContent: 'Password' }), password, button);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    button.disabled = true;
    const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: password.value });
    if (error) signIn(/banned/i.test(error.message) ? 'This account has been deactivated.' : 'Wrong email or password.');
    else start();
  });
  show('Sign in to connect Claude', el('p', { textContent: 'Use your Qimma Hub login.' }), ...(message ? [el('p', { className: 'consent-error', role: 'alert', textContent: message })] : []), form);
  email.focus();
}

function ask(details, me) {
  const allow = el('button', { className: 'btn primary', type: 'button', textContent: 'Allow' });
  const deny = el('button', { className: 'btn', type: 'button', textContent: 'Do not allow' });
  const decide = async (method) => {
    allow.disabled = deny.disabled = true;
    const { data, error } = await sb.auth.oauth[method](request, { skipBrowserRedirect: true });
    if (error || !data?.redirect_url) say('That did not work', 'The request may have expired. Go back to Claude and press Connect again.');
    else goBack(data.redirect_url);
  };
  allow.addEventListener('click', () => decide('approveAuthorization'));
  deny.addEventListener('click', () => decide('denyAuthorization'));
  const other = el('button', { className: 'linkish', type: 'button', textContent: 'Use another account' });
  other.addEventListener('click', async () => { await sb.auth.signOut({ scope: 'local' }); signIn(); });
  let host = '';
  try { host = new URL(details.redirect_uri).hostname; } catch { /* shown as unknown */ }
  show('Let Claude read your hub data?',
    el('p', { textContent: `${details.client?.name || 'An app'} (${host || 'unknown address'}) asks for access to the data folder you see under My data.` }),
    el('ul', {},
      el('li', { textContent: 'It can read your tables and answer questions about them.' }),
      el('li', { textContent: 'It cannot change, upload or delete anything, and it does not see your other hub files.' }),
      el('li', { textContent: 'What Claude reads becomes part of your conversation in your own Claude account.' }),
      el('li', { textContent: 'The hub keeps a record of when you ask, which tables are used and how many rows are returned.' })),
    el('div', { className: 'consent-actions' }, allow, deny),
    el('p', { className: 'consent-who' }, `Signed in as ${me.email}. `, other));
}

async function start() {
  if (window.top !== window.self) { say('Open this page on its own', 'It does not work inside another page.'); return; }
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(request)) {
    say('Start from Claude', 'This page opens by itself when you press Connect on the Qimma Hub connector in Claude.', ['Go to the hub', '../']);
    return;
  }
  const { data: { user } } = await sb.auth.getUser();
  if (!user) { signIn(); return; }
  const { data: me } = await sb.from('hub_users').select('email, is_active, must_change_password').eq('id', user.id).maybeSingle();
  if (!me || !me.is_active) { await sb.auth.signOut({ scope: 'local' }); signIn('This account has no access to the hub.'); return; }
  if (me.must_change_password) { say('Set your own password first', 'Open the hub, choose your password, then press Connect in Claude again.', ['Open the hub', '../']); return; }
  const { data, error } = await sb.auth.oauth.getAuthorizationDetails(request);
  if (error || !data) { say('This request has expired', 'Go back to Claude and press Connect again.'); return; }
  if (!('authorization_id' in data)) { goBack(data.redirect_url); return; }      // allowed before: straight back
  ask(data, me);
}

start().catch(() => say('Something went wrong', 'Reload the page. If it keeps happening, tell Humam.'));
