// Loads the app with the REAL Google GSI/gapi scripts (fresh profile, onboarding
// screen) and reports any CSP refusals. Usage: node csp-real-google.cjs <html> <out.json>
const { chromium } = require('playwright'); const fs = require('fs'); const http = require('http');
const [, , file, out] = process.argv; const html = fs.readFileSync(file);
const srv = http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/html' }); r.end(html); }).listen(0, '127.0.0.1');
(async () => {
  await new Promise(r => srv.once('listening', r));
  const b = await chromium.launch({ executablePath: process.env.XSS_BROWSER || undefined });
  const p = await b.newPage(); const csp = [], errs = [];
  p.on('console', m => { if (/Content Security Policy|Refused to/i.test(m.text())) csp.push(m.text().slice(0, 240)); });
  p.on('pageerror', e => errs.push(e.message.slice(0, 200)));
  await p.goto(`http://127.0.0.1:${srv.address().port}/`); await p.waitForTimeout(5000);
  const g = await p.evaluate(() => ({ gsi: !!(window.google && google.accounts && google.accounts.oauth2), gapi: !!window.gapi, three: !!window.THREE }));
  const res = { at: new Date().toISOString(), loaded: g, cspViolations: csp, pageErrors: errs };
  fs.writeFileSync(out, JSON.stringify(res, null, 2)); console.log(JSON.stringify(res)); await b.close(); srv.close();
})();
