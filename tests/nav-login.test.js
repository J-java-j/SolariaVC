import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

// The main site's header carries a way into the Team Portal (Johnson, 2026-11-29: "add a login button on top right of
// our main website"): one link in the bar's right-hand group, after "Pitch us", so it is the last thing in the bar on
// a wide screen, and never inside the section links.
let server;
after(async () => { await server?.close(); });

test('the header bar ends with a Log in link to the Team Portal', async () => {
  server = await createServer({ configFile: false, cacheDir: 'node_modules/.vite-nav-tests', server: { middlewareMode: true }, appType: 'custom', esbuild: { jsx: 'automatic' } });
  const { default: Nav } = await server.ssrLoadModule('/src/components/Nav.tsx');
  const html = renderToStaticMarkup(createElement(Nav));
  const links = [...html.matchAll(/<a\b([^>]*)>(.*?)<\/a>/g)].map(([, attrs, inner]) => ({
    href: /href="([^"]*)"/.exec(attrs)?.[1], cls: /class="([^"]*)"/.exec(attrs)?.[1] || '', text: inner.replace(/<[^>]+>/g, '').trim(), at: html.indexOf(attrs),
  }));
  const login = links.filter((link) => link.href === '/staff');
  assert.equal(login.length, 1, 'one link to the portal while the menu is shut');
  assert.equal(login[0].text, 'Log in');
  assert.match(login[0].cls, /\bbtn\b/, 'drawn as a button');
  assert.match(login[0].cls, /\bsite-header__login\b/);
  const pitch = links.find((link) => link.text === 'Pitch us');
  const lastSection = links.filter((link) => /\bnav-link\b/.test(link.cls)).at(-1);
  assert.ok(pitch && lastSection);
  assert.ok(login[0].at > pitch.at && login[0].at > lastSection.at, 'after the section links and after Pitch us');
  assert.ok(!/target=/.test(html.slice(login[0].at - 200, login[0].at + 200).match(/<a\b[^>]*href="\/staff"[^>]*>/)[0]), 'opens in the same tab');
});
