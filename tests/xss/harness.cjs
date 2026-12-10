// XSS regression harness for index.html.
// Serves a copy of the app, mocks Gmail + Anthropic with malicious content,
// drives the real render paths, and counts payload executions.
//
// Usage: NODE_PATH=<dir with playwright> node harness.cjs <html-file> <out-dir> [attack|benign]
// Every payload calls pwned('<tag>'). A hit = executed attacker code.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const http = require('http');

const [, , htmlFile, outDir, mode = 'attack'] = process.argv;
fs.mkdirSync(outDir, { recursive: true });
const html = fs.readFileSync(htmlFile);

const b64url = s => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const now = Date.now();

// ---------- fixtures ----------
const BODY_ATTACK = `<p>Quarterly numbers attached.</p>
<img src="x" onerror="pwned('body-img-onerror')">
<svg onload="pwned('body-svg-onload')"></svg>
<script>pwned('body-script')</script>
<a id="jslink" href="javascript:pwned('body-js-href')">open</a>
<details open ontoggle="pwned('body-details-ontoggle')"><summary>x</summary></details>
<iframe srcdoc="<script>parent.pwned('body-iframe-srcdoc')</script>"></iframe>`;

const ATTACK = [
  { id: 'a1', from: `Evil'); pwned('from-name-quote');// <evil1@attacker.test>`,
    subject: `"><img src=x onerror="pwned('subject-img')">`, html: BODY_ATTACK },
  { id: 'a2', from: `Addr Test <a');pwned('addr-quote');//@attacker.test>`,
    subject: `Re: <svg onload=pwned('subject-svg')>`, html: BODY_ATTACK },
  { id: 'a3', from: `"x' onmouseover='pwned(1)" <evil3@attacker.test>`,
    subject: `Invoice <script>pwned('subject-script')</script>`, html: '<p>Plain</p><img src=x onerror=pwned("a3-body")>' },
];
const BENIGN = [
  { id: 'b1', from: 'Dana Whitfield <dana@northbridge-health.com>', subject: 'Q4 data migration timeline', html: '<p>Hi Larry, the migration is on track for the 15th. Can you approve the final cutover window?</p>' },
  { id: 'b2', from: 'Board of Trustees <board@harborview-condo.org>', subject: 'Vote on elevator assessment', html: '<p>The board will vote Thursday on the elevator assessment.</p>' },
  { id: 'b3', from: 'Chase <no-reply@alerts.chase.com>', subject: 'Your statement is ready', html: '<p>Your December statement is available.</p>' },
  { id: 'b4', from: 'Priya Raman <priya@datacore.io>', subject: 'Contract renewal draft', html: '<p>Attached is the redlined renewal. Please review by Friday.</p>' },
  { id: 'b5', from: 'Morning Brew <crew@morningbrew.com>', subject: 'Markets wrap', html: '<p>Today in markets...</p>' },
  { id: 'b6', from: 'Tom Alvarez <tom.alvarez@gmail.com>', subject: 'Golf Saturday?', html: '<p>Tee time at 9?</p>' },
  { id: 'b7', from: 'Karen Liu <karen.liu@harborview-condo.org>', subject: 'Roof contractor bids', html: '<p>Three bids came in; which should we shortlist?</p>' },
  { id: 'b8', from: 'Mark Oyelaran <mark@oyelaran-law.com>', subject: 'NDA for DataCore', html: '<p>Please sign the NDA before Tuesday.</p>' },
];
const EMAILS = mode === 'attack' ? [...ATTACK, ...BENIGN] : BENIGN;
const byIdSubjects = Object.fromEntries(EMAILS.map(e => [e.id, e.subject]));
const byId = Object.fromEntries(EMAILS.map((e, i) => [e.id, { ...e, ts: now - (i + 1) * 3600e3 }]));

function metaMsg(e) {
  return { id: e.id, threadId: e.id, labelIds: ['INBOX'], snippet: e.subject, internalDate: String(e.ts), sizeEstimate: 1000,
    payload: { headers: [{ name: 'From', value: e.from }, { name: 'Subject', value: e.subject }, { name: 'To', value: 'larry@example.com' },
      { name: 'Date', value: new Date(e.ts).toUTCString() }, { name: 'List-Unsubscribe', value: '<https://unsub.example.com/x>' }] } };
}
function fullMsg(e) {
  const m = metaMsg(e);
  m.payload.mimeType = 'text/html';
  m.payload.body = { data: b64url(e.html) };
  return m;
}

// Classification: malicious model output keyed by sender address.
const CLASSIFY_ATTACK = {
  'evil1@attacker.test': { category: 'reply', priority: 5, topic: `<img src=x onerror=pwned('topic-img')>`,
    summary: `<svg onload=pwned('summary-svg')>`, action: `<img src=x onerror=pwned('action-img')>` },
  "a');pwned('addr-quote');//@attacker.test": { category: 'reply', priority: 4, topic: `Ops'),pwned('topic-quote'),('`,
    summary: `x" onmouseover="pwned('summary-attr')`, action: `"><script>pwned('action-script')</script>` },
  'evil3@attacker.test': { category: 'read', priority: 3, topic: `Finance"><img src=x onerror=pwned('topic-attr')>`, summary: 'ok', action: '' },
};
const CLASSIFY_BENIGN = {
  'dana@northbridge-health.com': ['reply', 5, 'Q4 Client Migration', 'Dana needs approval for the cutover window.', 'Approve the cutover window'],
  'board@harborview-condo.org': ['read', 4, 'Elevator Assessment', 'The board votes Thursday on the elevator assessment.', ''],
  'no-reply@alerts.chase.com': ['fyi', 2, 'Banking', 'December statement is ready.', ''],
  'priya@datacore.io': ['reply', 4, 'DataCore Contract', 'Priya sent the redlined renewal for review by Friday.', 'Review the renewal redlines'],
  'crew@morningbrew.com': ['skip', 1, 'Newsletters', 'Daily markets newsletter.', ''],
  'tom.alvarez@gmail.com': ['read', 3, 'Personal', 'Tom asks about golf Saturday at 9.', ''],
  'karen.liu@harborview-condo.org': ['reply', 4, 'Elevator Assessment', 'Karen asks which roof bids to shortlist.', 'Pick roof bids to shortlist'],
  'mark@oyelaran-law.com': ['reply', 5, 'DataCore Contract', 'Mark needs the DataCore NDA signed before Tuesday.', 'Sign the NDA'],
};
const BRIEFING_ATTACK = `<p>Big picture <img src=x onerror="pwned('brief-img')"> and <a href="javascript:pwned('brief-js-href')">click</a>
<script>pwned('brief-script')</script><svg><animate onbegin="pwned('brief-svg-animate')" attributeName="x" dur="1s"/></svg>
[REF:a1" onmouseover="pwned('brief-ref-attr')" x="]<strong onmouseover="pwned('brief-strong-handler')">Evil</strong>
<iframe src="javascript:parent.pwned('brief-iframe')"></iframe><form action="javascript:pwned('brief-form')"><button>go</button></form></p>
<div class="briefing-section-title" onclick="pwned('brief-div-onclick')" style="background:url(javascript:pwned('css'))">What People Told You</div>
<ul><li class="b-urgent">Approve [REF:a2] <style>*{}</style><math><mi xlink:href="javascript:pwned('brief-math')">m</mi></math></li></ul>
<noscript><p title="</noscript><img src=x onerror=pwned('brief-mxss-noscript')>"></p></noscript>
<p>The quick brown fox jumps over the lazy dog, padding to pass the length check.</p>`;

function classifyResponse(prompt) {
  const out = [];
  const re = /\[(\d+)\] From: .*? <(.+?)>\n/g;
  let m;
  while ((m = re.exec(prompt))) {
    const idx = +m[1], addr = m[2];
    if (CLASSIFY_ATTACK[addr]) out.push({ idx, ...CLASSIFY_ATTACK[addr] });
    else if (CLASSIFY_BENIGN[addr]) { const [category, priority, topic, summary, action] = CLASSIFY_BENIGN[addr]; out.push({ idx, category, priority, topic, summary, action }); }
    else out.push({ idx, category: 'read', priority: 3, topic: 'General', summary: 'x', action: '' });
  }
  return JSON.stringify(out);
}

// ---------- static server ----------
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}).listen(0, '127.0.0.1');

(async () => {
  await new Promise(r => server.once('listening', r));
  const port = server.address().port;
  const browser = await chromium.launch({ headless: true, executablePath: process.env.XSS_BROWSER || undefined });
  const results = { mode, file: path.resolve(htmlFile), at: new Date().toISOString(), hits: [], dialogs: [], jsHrefs: [], steps: [], pageErrors: [] };

  async function run(viewport, label) {
    const ctx = await browser.newContext({ viewport });
    await ctx.addInitScript(({ now }) => {
      window.__pwned = [];
      window.pwned = tag => { window.__pwned.push(String(tag)); console.log('PWNED:' + tag); };
      try {
        localStorage.setItem('emailDashProvider', 'gmail');
        localStorage.setItem('emailDashPrefs', JSON.stringify({ privacyMode: 'full', vipSenders: [`vip'); pwned('vip-quote');//@x.test`], blockedSenders: [`blk"><img src=x onerror=pwned('blocked-img')>`] }));
        localStorage.setItem('emailDashClaudeKey', 'sk-ant-TEST-not-a-real-key');
        localStorage.setItem('emailDashGmailToken', 'fake-token');
        localStorage.setItem('emailDashGmailTokenTime', String(now));
      } catch {}
    }, { now: Date.now() });
    // Stub Google scripts (offline, deterministic); keep three.js from unpkg.
    await ctx.route(/accounts\.google\.com|apis\.google\.com/, r => r.fulfill({ status: 200, contentType: 'text/javascript', body: '' }));
    await ctx.route(/gmail\.googleapis\.com/, r => {
      const u = new URL(r.request().url());
      const m = u.pathname.match(/messages\/([^/?]+)$/);
      if (!m) return r.fulfill({ json: { messages: EMAILS.map(e => ({ id: e.id, threadId: e.id })), resultSizeEstimate: EMAILS.length } });
      const e = byId[m[1]];
      if (!e) return r.fulfill({ status: 404, json: {} });
      return r.fulfill({ json: u.searchParams.get('format') === 'full' ? fullMsg(e) : metaMsg(e) });
    });
    await ctx.route(/api\.anthropic\.com/, r => {
      const body = JSON.parse(r.request().postData() || '{}');
      const prompt = body.messages?.[0]?.content || '';
      const text = prompt.includes('classifying emails') ? classifyResponse(prompt)
        : mode === 'attack' ? BRIEFING_ATTACK
        : '<p>Quiet week overall. [REF:b1]<strong>Dana Whitfield</strong> needs your sign-off on the cutover window, and [REF:b4]<strong>Priya</strong> sent the DataCore renewal for review.</p><div class="briefing-section-title">Action Items</div><ul><li class="b-urgent">Approve the cutover window</li></ul>';
      return r.fulfill({ json: { content: [{ type: 'text', text }] } });
    });
    const page = await ctx.newPage();
    page.on('console', m => { const t = m.text(); if (t.startsWith('PWNED:')) results.hits.push({ label, tag: t.slice(6) });
      if (/Content Security Policy|Refused to/i.test(t)) (results.cspViolations ||= []).push({ label, msg: t.slice(0, 240) }); });
    page.on('dialog', d => { results.dialogs.push({ label, msg: d.message() }); d.dismiss(); });
    page.on('pageerror', e => results.pageErrors.push({ label, msg: e.message.slice(0, 200) }));
    ctx.on('page', p => { if (p !== page) p.close().catch(() => {}); }); // popups from target=_blank

    const step = async (name, fn) => {
      try { await fn(); results.steps.push({ label, name, ok: true }); }
      catch (e) { results.steps.push({ label, name, ok: false, err: String(e.message || e).slice(0, 200) }); }
    };

    await page.goto(`http://127.0.0.1:${port}/`);
    await step('dashboard renders', async () => {
      await page.waitForFunction(() => document.querySelectorAll('#top-senders-rail .ops-sender-item').length > 0, null, { timeout: 30000 });
      await page.waitForTimeout(1500);
    });
    await page.screenshot({ path: path.join(outDir, `${mode}-${label}-dashboard.png`), fullPage: false });

    if (mode === 'attack') {
      await step('click every Top Senders row (opens reader with malicious body)', async () => {
        const rows = page.locator('#top-senders-rail .ops-sender-item');
        for (let i = 0; i < await rows.count(); i++) {
          await rows.nth(i).click({ force: true });
          await page.waitForTimeout(800);
          await page.evaluate(() => typeof closeEmailReader === 'function' && closeEmailReader());
        }
      });
      await step('click triage email items', async () => {
        const items = page.locator('.email-item[onclick]');
        const n = Math.min(await items.count(), 8);
        for (let i = 0; i < n; i++) { await items.nth(i).click({ force: true }).catch(() => {}); await page.waitForTimeout(400); await page.evaluate(() => closeEmailReader()); }
      });
      await step('reader iframe sandbox has no allow-scripts', async () => {
        const sb = await page.getAttribute('#reader-iframe', 'sandbox');
        results.readerSandbox = sb;
        if (/allow-scripts|allow-same-origin/.test(sb || '')) throw new Error('unsafe sandbox: ' + sb);
      });
      await step('Atelier senders + click rows', async () => {
        await page.evaluate(() => { try { renderAtelierTopSenders(allEmails); } catch (e) {} });
        const rows = page.locator('.sender-row[onclick]');
        for (let i = 0; i < await rows.count(); i++) { await rows.nth(i).click({ force: true }).catch(() => {}); await page.waitForTimeout(300); await page.evaluate(() => closeEmailReader()); }
      });
      await step('bubble map (topic names) click + hover', async () => {
        await page.evaluate(() => {
          const c = document.createElement('div'); c.id = 'xss-bubbles'; document.body.appendChild(c);
          const topics = [...new Set(allEmails.map(e => e.topic || 'Other'))];
          renderBubbleHTML(c, topics.map((name, i) => ({ name, x: 10 + i * 90, y: 10, size: 80, count: 1, color: '#888' })), 'topic');
        });
        const b = page.locator('#xss-bubbles .bubble-wrap');
        for (let i = 0; i < await b.count(); i++) { await b.nth(i).hover({ force: true }).catch(() => {}); await b.nth(i).click({ force: true }).catch(() => {}); }
      });
      await step('drill into malicious topic (breadcrumb)', async () => {
        await page.evaluate(() => { const t = allEmails.find(e => /pwned/.test(e.topic || ''))?.topic; try { drillIntoTopic(t); drillIntoSubTopic('x'); } catch (e) {} });
        const crumbs = page.locator('.crumb-btn[onclick]');
        for (let i = 0; i < await crumbs.count(); i++) await crumbs.nth(i).click({ force: true }).catch(() => {});
      });
      await step('analytics briefing (Who Emails You Most) click', async () => {
        await page.evaluate(() => {
          const c = document.createElement('div'); c.id = 'xss-analytics'; document.body.appendChild(c);
          const h = renderAnalyticsBriefing(allEmails); if (typeof h === 'string') c.innerHTML = h;
        });
        const d = page.locator('#xss-analytics [onclick]');
        for (let i = 0; i < await d.count(); i++) await d.nth(i).click({ force: true }).catch(() => {});
      });
      await step('AI briefing (generateBriefing, malicious model HTML)', async () => {
        await page.evaluate(async () => {
          // The briefing card was removed from the live UI (2026-04-19) but
          // generateBriefing() still exists; give it the DOM it expects.
          if (!document.getElementById('briefing-body')) {
            const w = document.createElement('section'); w.id = 'xss-briefing-card'; w.style.cssText = 'padding:20px;max-width:900px';
            w.innerHTML = '<h2 id="briefing-title"></h2><p id="briefing-subtitle"></p><div id="briefing-body" class="briefing-body"></div>';
            document.body.appendChild(w);
          }
          await generateBriefing(allEmails);
        });
        await page.waitForTimeout(800);
        const els = page.locator('#briefing-body *');
        for (let i = 0; i < await els.count(); i++) {
          await els.nth(i).hover({ force: true, timeout: 500 }).catch(() => {});
          await els.nth(i).click({ force: true, timeout: 500, modifiers: [] }).catch(() => {});
        }
        results.briefingHTML = await page.evaluate(() => document.getElementById('ai-briefing-slot')?.innerHTML || '');
      });
      await step('expanded panels (volume, senders, landscape legend)', async () => {
        for (const id of ['volume-card', 'top-senders-card', 'bubble-card', 'action-items-card', 'email-sections', 'briefing-card']) {
          await page.evaluate(id => { try { closeExpandedPanel(); } catch (e) {} const el = document.getElementById(id) || document.createElement('div'); if (!el.id) el.id = id; try { togglePanelExpand(el); } catch (e) {} }, id);
          await page.waitForTimeout(400);
          const cl = page.locator('#expanded-overlay [onclick], #expanded-overlay .landscape-legend-item');
          for (let i = 0; i < Math.min(await cl.count(), 12); i++) await cl.nth(i).click({ force: true, timeout: 500 }).catch(() => {});
        }
        await page.evaluate(() => { try { closeExpandedPanel(); } catch (e) {} });
      });
      await step('Deep Clean table rows/checkbox/unsub', async () => {
        await page.evaluate(() => {
          switchTab('deep-clean');
          const senders = {};
          for (const e of allEmails) senders[e.from] = { name: e.fromName, email: e.from, domain: e.fromDomain, count: 1, latestDate: e.date, latestId: e.id, oldestDate: e.date, ids: [e.id], hasUnsub: true, unsubURL: 'https://unsub.example.com/x' };
          _deepCleanState.scanResult = { senders, totalEmails: allEmails.length, scannedAt: Date.now() };
          paintDeepCleanTable();
        });
        const r = page.locator('#clean-tbody [onclick], #clean-tbody [onchange]');
        for (let i = 0; i < await r.count(); i++) await r.nth(i).click({ force: true, timeout: 500 }).catch(() => {});
        await page.evaluate(() => switchTab('dashboard'));
      });
      await step('VIP / blocked lists remove buttons', async () => {
        await page.evaluate(() => { try { renderVipList(); } catch (e) {} });
        // Clicking remove calls the real handler with the decoded string; a breakout would call pwned().
        const r = page.locator('#vip-list [onclick], #block-list [onclick]');
        for (let i = 0; i < await r.count(); i++) await r.nth(i).click({ force: true, timeout: 500 }).catch(() => {});
      });
      results.jsHrefs.push(...await page.evaluate(() => [...document.querySelectorAll('a[href]')].map(a => a.getAttribute('href')).filter(h => /^\s*javascript:/i.test(h))));
      results.mainFramePwned = await page.evaluate(() => window.__pwned);
    } else {
      await step('benign AI briefing renders formatted', async () => {
        await page.evaluate(async () => {
          // The briefing card was removed from the live UI (2026-04-19) but
          // generateBriefing() still exists; give it the DOM it expects.
          if (!document.getElementById('briefing-body')) {
            const w = document.createElement('section'); w.id = 'xss-briefing-card'; w.style.cssText = 'padding:20px;max-width:900px';
            w.innerHTML = '<h2 id="briefing-title"></h2><p id="briefing-subtitle"></p><div id="briefing-body" class="briefing-body"></div>';
            document.body.appendChild(w);
          }
          await generateBriefing(allEmails);
        });
        results.briefingHTML = await page.evaluate(() => document.getElementById('ai-briefing-slot')?.innerHTML || '');
        if (!/<strong>Dana Whitfield<\/strong>/.test(results.briefingHTML) || !/class="briefing-link"/.test(results.briefingHTML) || !/<li class="b-urgent">/.test(results.briefingHTML)) throw new Error('formatting lost');
      });
      await page.screenshot({ path: path.join(outDir, `${mode}-${label}-full.png`), fullPage: true });
      await step('functional: sender row click opens reader with that email', async () => {
        await page.locator('#top-senders-rail .ops-sender-item').first().click({ force: true });
        await page.waitForFunction(() => document.getElementById('reader-subject').textContent !== 'Loading…', null, { timeout: 10000 });
        const subj = await page.textContent('#reader-subject');
        const hint = await page.textContent('.reader-action-hint');
        results.readerCheck = { subj, hint };
        if (!Object.values(byIdSubjects).includes(subj) || !/^Most recent email from /.test(hint)) throw new Error('reader mismatch: ' + subj + ' / ' + hint);
        await page.waitForSelector('#reader-iframe', { state: 'visible', timeout: 10000 });
        await page.screenshot({ path: path.join(outDir, `${mode}-${label}-reader.png`) });
        await page.evaluate(() => closeEmailReader());
      });
      await step('functional: Deep Clean row click toggles selection', async () => {
        await page.evaluate(() => {
          switchTab('deep-clean');
          const senders = {};
          for (const e of allEmails) senders[e.from] = { name: e.fromName, email: e.from, domain: e.fromDomain, count: 1, latestDate: e.date, latestId: e.id, oldestDate: e.date, ids: [e.id], hasUnsub: false };
          _deepCleanState.scanResult = { senders, totalEmails: allEmails.length, scannedAt: Date.now() };
          paintDeepCleanTable();
        });
        // Results pane is hidden until a real scan; fire the row's own inline onclick.
        await page.evaluate(() => document.querySelector('#clean-tbody .clean-sender-row').click());
        const n = await page.evaluate(() => _deepCleanState.selected.size);
        if (n !== 1) throw new Error('selected=' + n);
        await page.evaluate(() => { clearDeepCleanSelection(); switchTab('dashboard'); });
      });
    }
    await ctx.close();
  }

  await run({ width: 1440, height: 900 }, 'desktop');
  await run({ width: 390, height: 844 }, 'm390');
  await browser.close();
  server.close();
  results.executions = results.hits.length + results.dialogs.length + results.jsHrefs.length;
  results.uniqueHitTags = [...new Set(results.hits.map(h => h.tag))];
  fs.writeFileSync(path.join(outDir, `results-${mode}.json`), JSON.stringify(results, null, 2));
  console.log(JSON.stringify({ mode, file: htmlFile, executions: results.executions, uniqueHitTags: results.uniqueHitTags, jsHrefs: results.jsHrefs.length,
    failedSteps: results.steps.filter(s => !s.ok) }, null, 1));
})().catch(e => { console.error(e); server.close(); process.exit(1); });
