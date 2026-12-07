// Public site pages served by the gateway: home/pricing, legal policies, and the billing return page.
// Operator details come from configuration so the text never hard-codes personal information.

export const EFFECTIVE_DATE = 'December 6, 2026';

const escapeHtml = value => String(value).replace(/[&<>"']/g, char =>
  ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);

export function siteConfigFromEnv(env) {
  const operatorName = (env.ORBIT_OPERATOR_NAME || 'Orbit').trim().slice(0, 120);
  const supportEmail = env.ORBIT_SUPPORT_EMAIL?.trim() || '';
  if (supportEmail && !/^[^\s@<>"']+@[^\s@<>"']+\.[A-Za-z]{2,}$/.test(supportEmail)) {
    throw new Error('ORBIT_SUPPORT_EMAIL must be a plain email address.');
  }
  const jurisdiction = (env.ORBIT_LEGAL_JURISDICTION || '').trim().slice(0, 120);
  let downloadUrl = '';
  if (env.ORBIT_DOWNLOAD_URL) {
    let url;
    try { url = new URL(env.ORBIT_DOWNLOAD_URL); } catch { throw new Error('ORBIT_DOWNLOAD_URL must be an HTTPS URL.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('ORBIT_DOWNLOAD_URL must be an HTTPS URL.');
    downloadUrl = url.href;
  }
  const httpsUrl = (value, name) => {
    if (!value) return '';
    let url;
    try { url = new URL(value); } catch { throw new Error(`${name} must be an HTTPS URL.`); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${name} must be an HTTPS URL.`);
    return url.href;
  };
  const supportUrl = httpsUrl(env.ORBIT_SUPPORT_URL?.trim(), 'ORBIT_SUPPORT_URL');
  // The support form posts to Netlify Forms, so it is only rendered by the static export.
  const supportForm = env.ORBIT_SUPPORT_FORM === '1';
  // Public Cloudflare Turnstile site key; the desktop app opens /verify when Supabase asks for a CAPTCHA.
  const captchaSiteKey = env.ORBIT_CAPTCHA_SITE_KEY?.trim() || '';
  if (captchaSiteKey && !/^[0-9A-Za-z_-]{8,100}$/.test(captchaSiteKey)) {
    throw new Error('ORBIT_CAPTCHA_SITE_KEY must be a Turnstile site key.');
  }
  const sourceUrl = httpsUrl(env.ORBIT_SOURCE_URL?.trim(), 'ORBIT_SOURCE_URL');
  return {operatorName, supportEmail, supportUrl, supportForm, captchaSiteKey, sourceUrl, jurisdiction, downloadUrl};
}

const STYLE = `
:root{color-scheme:light dark;--bg:#f6f8f9;--bg-deep:#eaf1f2;--fg:#15212a;--soft:#33434d;--muted:#55666f;--line:#d9e2e6;
--card:#fff;--accent:#0f7a63;--accent-strong:#0a5f4d;--accent-ink:#fff;--glow:rgb(15 122 99 / 14%);--shadow:0 18px 40px -24px rgb(16 40 48 / 35%)}
@media (prefers-color-scheme:dark){:root{--bg:#0b1218;--bg-deep:#070c10;--fg:#e8f0f2;--soft:#c3d2d7;--muted:#97aab3;--line:#22323b;
--card:#111c23;--accent:#8fe0c8;--accent-strong:#b6efdc;--accent-ink:#0b1c17;--glow:rgb(143 224 200 / 12%);--shadow:0 22px 48px -26px rgb(0 0 0 / 80%)}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%;scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 "Segoe UI Variable Text","Segoe UI",ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-underline-offset:3px}a:hover{color:var(--accent-strong)}
:focus-visible{outline:2px solid var(--accent);outline-offset:3px;border-radius:4px}
.wrap{max-width:68rem;margin:0 auto;padding:0 1.5rem}
.top{display:flex;align-items:center;justify-content:space-between;gap:1rem 2rem;padding-top:1.4rem;padding-bottom:1.4rem;flex-wrap:wrap}
.brand{display:inline-flex;align-items:center;gap:.6rem;font:650 1.15rem/1 "Segoe UI Variable Display","Segoe UI",system-ui,sans-serif;letter-spacing:-.01em;color:var(--fg);text-decoration:none}
.brand svg{width:30px;height:30px}
nav{display:flex;gap:.25rem 1.25rem;flex-wrap:wrap;font-size:.92rem}nav a{color:var(--muted);text-decoration:none;padding:.25rem 0}
nav a:hover,nav a[aria-current]{color:var(--fg)}nav a[aria-current]{box-shadow:inset 0 -2px var(--accent)}
h1,h2,h3{font-family:"Segoe UI Variable Display","Segoe UI",system-ui,sans-serif;text-wrap:balance}
.doc{padding-bottom:5rem}.doc>*{max-width:44rem}
.doc h1{font-size:clamp(2rem,4.5vw,2.75rem);line-height:1.1;letter-spacing:-.025em;margin:2.5rem 0 .4rem}
.doc h2{font-size:1.15rem;letter-spacing:-.005em;margin:2.6rem 0 .4rem}.doc p,.doc li{color:var(--soft)}
.doc ul{padding-left:1.2rem}.doc li{margin:.3rem 0}.doc strong{color:var(--fg)}
.muted{color:var(--muted)}
.hero{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,.85fr);align-items:center;gap:2rem;padding-top:3.5rem;padding-bottom:4.5rem}
.hero h1{font-size:clamp(2.6rem,6.2vw,4.6rem);line-height:1.02;letter-spacing:-.035em;margin:0 0 1.2rem;font-weight:700}
.lede{font-size:clamp(1.08rem,1.6vw,1.25rem);color:var(--soft);max-width:34rem;margin:0}
.ctas{display:flex;align-items:center;gap:1rem 1.4rem;flex-wrap:wrap;margin-top:2rem}
.button{display:inline-flex;align-items:center;gap:.5rem;background:var(--accent);color:var(--accent-ink);padding:.85rem 1.4rem;border-radius:999px;text-decoration:none;font-weight:650;box-shadow:0 10px 24px -12px var(--accent);transition:transform .2s cubic-bezier(.2,.8,.2,1),background .2s}
.button:hover{color:var(--accent-ink);background:var(--accent-strong);transform:translateY(-1px)}
.textlink{font-weight:600;text-decoration:none}.textlink:hover{text-decoration:underline}
.fine{margin-top:1.1rem;font-size:.88rem;color:var(--muted)}
.stage{position:relative;aspect-ratio:1;max-width:26rem;justify-self:center;width:100%}
.stage::before{content:"";position:absolute;inset:12%;border-radius:50%;background:radial-gradient(circle,var(--glow),transparent 68%)}
.stage svg{position:relative;width:100%;height:100%;overflow:visible}
.moon-live{display:none}
@media (prefers-reduced-motion:no-preference){.moon-live{display:inline}.moon-still{display:none}}
.section{padding-top:4.5rem;padding-bottom:1rem;border-top:1px solid var(--line)}
.section>h2{font-size:clamp(1.7rem,3.2vw,2.3rem);letter-spacing:-.025em;line-height:1.1;margin:0 0 .6rem;max-width:30rem}
.section>p{color:var(--soft);max-width:38rem;margin:0}
.abilities{list-style:none;padding:0;margin:2.2rem 0 0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 3rem}
.abilities li{padding:1.4rem 0;border-top:1px solid var(--line)}
.abilities h3{margin:0 0 .35rem;font-size:1.12rem;letter-spacing:-.01em}.abilities p{margin:0;color:var(--soft)}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(13.5rem,1fr));gap:1rem;margin:2.2rem 0 1.2rem}
.plan{position:relative;background:var(--card);border:1px solid var(--line);border-radius:18px;padding:1.5rem;box-shadow:var(--shadow);display:flex;flex-direction:column}
.plan.featured{border-color:var(--accent)}
.plan h3{margin:0;font-size:1rem;color:var(--soft);font-weight:600}
.price{font:700 2.2rem/1.1 "Segoe UI Variable Display","Segoe UI",system-ui,sans-serif;letter-spacing:-.03em;margin:.5rem 0 .4rem;font-variant-numeric:tabular-nums}
.price small{font-size:.95rem;font-weight:500;color:var(--muted);letter-spacing:0}
.plan p{margin:0;color:var(--soft);font-size:.95rem}
.note{color:var(--muted);font-size:.93rem;max-width:44rem}
.foot{margin-top:5rem;padding-bottom:2.4rem;font-size:.86rem;color:var(--muted)}.foot>div{border-top:1px solid var(--line);padding-top:1.6rem;display:grid;gap:.6rem}
.foot nav a{font-size:.86rem}
.form{display:grid;gap:1.2rem;margin:2rem 0 1.5rem;padding:1.6rem;background:var(--card);border:1px solid var(--line);border-radius:18px;box-shadow:var(--shadow)}
.field{display:grid;gap:.4rem}.field label{font-weight:600;font-size:.95rem}
.form input,.form select,.form textarea{font:inherit;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:12px;padding:.7rem .85rem;width:100%}
.form textarea{resize:vertical;min-height:9rem}
.form input:focus-visible,.form select:focus-visible,.form textarea:focus-visible{outline:2px solid var(--accent);outline-offset:1px;border-color:transparent}
.form .button{justify-self:start;border:0;cursor:pointer;font:inherit;font-weight:650}
.hint{font-size:.86rem;color:var(--muted)}.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
@media (max-width:760px){.hero{grid-template-columns:1fr;padding-top:1.5rem;gap:1rem}.stage{max-width:15rem;order:-1}.abilities{grid-template-columns:1fr}}
@media print{nav,.foot,.stage{display:none}}`;

const NAV = [['/', 'Home'], ['/legal/terms', 'Terms'], ['/legal/privacy', 'Privacy'],
  ['/legal/refunds', 'Refunds'], ['/legal/acceptable-use', 'Acceptable use']];

// The Orbit mark: a pearl planet inside a tilted teal ring with one moon. `animated` adds the orbiting moon.
export function orbitMark({animated = false, label = ''} = {}) {
  const ring = 'M5 32a27 13.5 0 1 0 54 0a27 13.5 0 1 0-54 0';
  const moon = animated
    ? `<circle class="moon-still" cx="59" cy="32" r="3.6" fill="url(#om-moon)"/><circle class="moon-live" r="3.6" fill="url(#om-moon)"><animateMotion dur="14s" repeatCount="indefinite" path="${ring}"/></circle>`
    : '<circle cx="59" cy="32" r="3.6" fill="url(#om-moon)"/>';
  return `<svg viewBox="0 0 64 64" ${label ? `role="img" aria-label="${escapeHtml(label)}"` : 'aria-hidden="true"'} xmlns="http://www.w3.org/2000/svg">
<defs><radialGradient id="om-pearl" cx="38%" cy="32%" r="70%"><stop offset="0" stop-color="#ffffff"/><stop offset=".55" stop-color="#e2edef"/><stop offset="1" stop-color="#9fc4c9"/></radialGradient>
<linearGradient id="om-ring" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9af0d9"/><stop offset=".5" stop-color="#35b59c"/><stop offset="1" stop-color="#1a7f78"/></linearGradient>
<radialGradient id="om-moon" cx="35%" cy="35%" r="70%"><stop offset="0" stop-color="#d9fff3"/><stop offset="1" stop-color="#3fbfa3"/></radialGradient></defs>
<circle cx="32" cy="32" r="11.5" fill="url(#om-pearl)" stroke="#6fa7ae" stroke-opacity=".45" stroke-width=".6"/>
<g transform="rotate(-32 32 32)"><path d="${ring}" fill="none" stroke="url(#om-ring)" stroke-width="3.4"/>${moon}</g></svg>`;
}

const FAVICON = `data:image/svg+xml,${encodeURIComponent(orbitMark())}`;

function contactHtml(site) {
  if (site.supportEmail) return `<a href="mailto:${escapeHtml(site.supportEmail)}">${escapeHtml(site.supportEmail)}</a>`;
  if (site.supportUrl) return `<a href="${escapeHtml(site.supportUrl)}">the Orbit support form</a>`;
  return 'the support address on your Orbit payment receipt';
}

function page(site, path, title, body, {doc = true} = {}) {
  const links = site.supportUrl ? NAV.concat([[site.supportUrl, 'Support']]) : NAV;
  const nav = links.map(([href, label]) =>
    `<a href="${escapeHtml(href)}"${href === path || (label === 'Support' && path === '/support') ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Orbit</title>
<meta name="description" content="Orbit is a Windows AI assistant that can chat, code, and work across your desktop and browser.">
<meta name="theme-color" content="#0b1218" media="(prefers-color-scheme: dark)"><meta name="theme-color" content="#f6f8f9" media="(prefers-color-scheme: light)">
<link rel="icon" href="${FAVICON}"><style>${STYLE}</style></head><body>
<header class="wrap top"><a class="brand" href="/">${orbitMark()}Orbit</a><nav aria-label="Site">${nav}</nav></header>
<main class="wrap${doc ? ' doc' : ''}">${body}</main>
<footer class="wrap foot"><div><span>${site.operatorName === 'Orbit' ? '' : `Orbit is operated by ${escapeHtml(site.operatorName)}. `}Contact: ${contactHtml(site)}.</span>
${site.sourceUrl ? `<span>Orbit is free and open source under the MIT License. <a href="${escapeHtml(site.sourceUrl)}">View the source code</a>.</span>\n` : ''}<span>Orbit is built on the open-source OpenCode project and is not affiliated with or endorsed by OpenCode, Anthropic, Amazon, or other model providers.</span></div></footer></body></html>`;
}

function money(amount, currency) {
  return new Intl.NumberFormat('en-US', {style: 'currency', currency: currency.toUpperCase(),
    minimumFractionDigits: amount % 100 ? 2 : 0}).format(amount / 100);
}

function home(site, {plans, freeDailyLimit}) {
  const cards = [`<div class="plan"><h3>Free</h3><div class="price">$0</div><p>${freeDailyLimit} credits a day (about ${freeDailyLimit} quick replies). No card needed.</p></div>`]
    .concat(plans.map(plan => `<div class="plan${plan.id === 'pro' ? ' featured' : ''}"><h3>${escapeHtml(plan.name)}</h3>
<div class="price">${money(plan.amount, plan.currency)}${plan.interval ? ` <small>/ ${escapeHtml(plan.interval)}</small>` : ' <small>once</small>'}</div>
<p>${escapeHtml(plan.description || (plan.mode === 'subscription' ? `${plan.dailyLimit} credits a day.` : `${plan.credits} credits.`))}</p></div>`)).join('');
  const primary = site.downloadUrl
    ? `<a class="button" href="${escapeHtml(site.downloadUrl)}">Download for Windows</a><a class="textlink" href="#pricing">See pricing</a>`
    : '<a class="button" href="#pricing">See pricing</a>';
  return page(site, '/', 'AI that works on your PC', `<section class="hero">
<div><h1>An AI that can actually use your computer.</h1>
<p class="lede">Orbit chats, writes code, and, when you ask, takes the wheel of your browser and desktop to get real work done. Make an account and start. No API keys, no setup.</p>
<div class="ctas">${primary}</div><p class="fine">For Windows 10 and 11. Free every day; paid plans from $8 a month.</p></div>
<div class="stage">${orbitMark({animated: true})}</div></section>
<section class="section" aria-labelledby="does"><h2 id="does">Ask it. Or hand it the work.</h2>
<p>One app for thinking things through and for getting them done.</p>
<ul class="abilities">
<li><h3>Talk it through</h3><p>Chat with leading AI models. Answers come back formatted, with code, tables, and files you can use.</p></li>
<li><h3>Hand off the busywork</h3><p>When you ask, Orbit opens your browser, clicks, types, and moves between desktop apps to finish the task.</p></li>
<li><h3>Stay in charge</h3><p>Orbit asks before it runs a command or edits a file, and you can stop it at any moment.</p></li>
<li><h3>Private by default</h3><p>Your conversations and files stay on your PC. Orbit's servers pass messages to the model and keep no chat history.</p></li></ul></section>
<section class="section" id="pricing" aria-labelledby="pricing-title"><h2 id="pricing-title">Generous free tier. Fair paid plans.</h2>
<p>Orbit runs on efficient models, so the free plan covers real daily use and paid plans cost a fraction of the usual $20 a month. Upgrade inside the app from <strong>Settings → Orbit account</strong> when you need more.</p>
<div class="plans">${cards}</div>
<p class="note">Prices in USD. Subscriptions renew monthly until cancelled and can be cancelled any time from <strong>Manage billing</strong>. Usage is counted in credits: one credit is about one quick reply on our efficient models, while long answers, large files, and coding sessions on bigger models use more. Credit packs are one-time purchases used after your daily allowance runs out. See the <a href="/legal/refunds">refund policy</a>.</p></section>
<section class="section" aria-labelledby="help"><h2 id="help">Need a hand?</h2><p>Questions, billing, or account deletion: ${contactHtml(site)}.</p></section>`, {doc: false});
}

function terms(site) {
  const law = site.jurisdiction
    ? `the laws of ${escapeHtml(site.jurisdiction)} and applicable United States federal law, without regard to conflict-of-law rules`
    : 'the laws of the U.S. state in which the operator resides and applicable United States federal law, without regard to conflict-of-law rules';
  return page(site, '/legal/terms', 'Terms of Service', `<h1>Terms of Service</h1><p class="muted">Effective ${EFFECTIVE_DATE}</p>
<p>These terms are an agreement between you and ${escapeHtml(site.operatorName)} ("we", "us") covering the Orbit desktop app, the Orbit account and model service, and this website (together, "Orbit"). By creating an account or using Orbit you agree to these terms, the <a href="/legal/privacy">Privacy Policy</a>, the <a href="/legal/acceptable-use">Acceptable Use Policy</a>, and the <a href="/legal/refunds">Refund Policy</a>.</p>
<h2>1. Eligibility and accounts</h2><p>You must be at least 13 years old to use Orbit, and at least 18 (or have a parent or guardian's permission) to make purchases. You are responsible for activity under your account and for keeping your password secure. One person per account; accounts may not be shared, resold, or used to give others access to the model service.</p>
<h2>2. The service</h2><p>Orbit sends your messages to third-party AI models through our gateway and returns their replies. Usage is measured in credits based on the amount of text processed and the model used. Free accounts receive a daily credit allowance; paid plans and credit packs raise it. Allowances, available models, and features may change, and models may be temporarily unavailable. We may apply reasonable fair-use and abuse limits to protect the service.</p>
<h2>3. AI output</h2><p>AI replies can be wrong, incomplete, or offensive, and may resemble existing material. Do not rely on Orbit for medical, legal, financial, safety-critical, or other professional decisions without independent verification. You are responsible for how you use output, including code you run.</p>
<h2>4. Desktop, browser, and file control</h2><p>Orbit can read files in folders you choose and, when you enable it, operate your mouse, keyboard, windows, and web browser. These actions run on your own device and act with your permissions. Review what Orbit is about to do, keep backups of important data, and do not let it act on accounts, systems, or data you are not authorized to use. You are responsible for actions taken on your device at your direction.</p>
<h2>5. Plans, billing, and renewal</h2><p>Payments are processed by Stripe. Subscriptions are billed in advance each month and renew automatically until you cancel. You can cancel any time from <strong>Settings → Orbit account → Manage billing</strong>; cancellation takes effect at the end of the current billing period, and you keep paid access until then. Credit packs are one-time purchases. Credits have no cash value, are not transferable, and do not expire while Orbit operates. Prices may change; we will give notice before a change applies to an existing subscription. Applicable taxes may be added. Refunds are covered by the <a href="/legal/refunds">Refund Policy</a>.</p>
<h2>6. Your content</h2><p>As between you and us, you keep your rights in what you submit and in the output you receive, to the extent the law and the model providers' terms allow. You give us permission to transmit and process your content only as needed to provide Orbit. We do not use your content to train models. Model providers process content under their own terms.</p>
<h2>7. Third-party services and software</h2><p>Orbit relies on third parties including Supabase (accounts), Amazon Web Services (hosting and models), Stripe (payments), and other model providers. Their terms may also apply. Orbit includes open-source software, including OpenCode, under their own licenses; see the notices included with the app.</p>
<h2>8. Suspension and termination</h2><p>You may stop using Orbit and delete your account at any time by contacting us. We may suspend or terminate access for violation of these terms, fraud, chargeback abuse, security risk, or legal requirement. Where reasonable we will tell you why.</p>
<h2>9. Disclaimers</h2><p>Orbit is provided "as is" and "as available". To the fullest extent permitted by law, we disclaim all warranties, express or implied, including merchantability, fitness for a particular purpose, and non-infringement, and we do not warrant that Orbit will be uninterrupted, error-free, or secure.</p>
<h2>10. Limitation of liability</h2><p>To the fullest extent permitted by law, we are not liable for indirect, incidental, special, consequential, or punitive damages, or for lost profits, data, or goodwill. Our total liability for any claim relating to Orbit is limited to the greater of the amount you paid us in the 12 months before the claim or US$50. Some jurisdictions do not allow these limits, so they may not fully apply to you.</p>
<h2>11. Indemnity</h2><p>You will defend and indemnify us against third-party claims arising from your misuse of Orbit or your violation of these terms or the law.</p>
<h2>12. Governing law and disputes</h2><p>These terms are governed by ${law}. Before filing a claim, please contact us so we can try to resolve it informally. Nothing in these terms limits rights you have under consumer protection laws that cannot be waived.</p>
<h2>13. Changes</h2><p>We may update these terms. We will post the new version here with a new effective date and, for material changes, notify you in the app or by email. Continuing to use Orbit after a change takes effect means you accept it.</p>
<h2>14. Contact</h2><p>${contactHtml(site)}</p>`);
}

function privacy(site) {
  return page(site, '/legal/privacy', 'Privacy Policy', `<h1>Privacy Policy</h1><p class="muted">Effective ${EFFECTIVE_DATE}</p>
<p>This policy explains what ${escapeHtml(site.operatorName)} ("we") collects when you use Orbit and how it is used. The short version: your chats and files stay on your PC, our servers keep only what is needed for your account, usage limits, and billing, and we do not sell your data.</p>
<h2>What stays on your device</h2><p>Conversations, attachments, settings, imported chat history, screenshots taken during desktop control, and any provider keys you add yourself are stored locally on your PC. Saved credentials are encrypted with Windows data protection. The app does not send analytics or telemetry.</p>
<h2>What we collect</h2><ul>
<li><strong>Account:</strong> your email address and sign-in records, managed by Supabase. Passwords are stored by Supabase in hashed form; we never see them.</li>
<li><strong>Messages for processing:</strong> when you send a message, it passes through our gateway to the AI model that generates the reply. The gateway does not store or log message content.</li>
<li><strong>Usage and billing records:</strong> an account identifier, daily credit usage, your plan, credit balance, and Stripe customer and subscription IDs.</li>
<li><strong>Payments:</strong> handled by Stripe. We receive payment status and the last details Stripe shares (such as the card brand and last four digits), never your full card number.</li>
<li><strong>Technical data:</strong> IP addresses and request metadata are processed by our hosting to deliver the service and prevent abuse.</li></ul>
<h2>How we use it</h2><p>To provide and secure Orbit, enforce usage limits, process payments, respond to support requests, prevent fraud and abuse, and meet legal obligations. We do not sell or rent personal information, share it for cross-context behavioral advertising, or use your content to train AI models.</p>
<h2>Service providers</h2><p>We share data only with providers that process it on our behalf: Supabase (accounts), Amazon Web Services (hosting and Amazon Bedrock models), Stripe (payments), Netlify (website hosting and support messages you send us), and, when you choose their models, other AI model providers named in the app. Amazon Bedrock does not store prompts or replies or use them to train models. Other providers handle content under their own policies. We may disclose information if required by law or to protect rights and safety.</p>
<h2>Retention</h2><p>Account, usage, and billing records are kept while your account exists, and afterwards only as long as needed for tax, accounting, fraud-prevention, or legal reasons. Local data stays on your PC until you delete it or uninstall Orbit.</p>
<h2>Your choices and rights</h2><p>You can request access to, correction of, or deletion of your personal information, or ask us to close your account, by contacting us through ${contactHtml(site)}. Depending on where you live (for example California, or the EU and UK), you may have additional rights, including portability and the right to complain to a regulator. We will not discriminate against you for exercising them, and we will verify requests using your account email.</p>
<h2>Children</h2><p>Orbit is not directed to children under 13, and we do not knowingly collect their personal information. If you believe a child has created an account, contact us and we will delete it.</p>
<h2>Security</h2><p>Traffic is encrypted in transit, server secrets are kept out of the app and stored with restricted access, and access to production systems is limited. No system is perfectly secure; tell us promptly if you suspect unauthorized access to your account.</p>
<h2>International transfers</h2><p>Orbit is operated from the United States, and data is processed there and wherever our providers operate.</p>
<h2>Changes</h2><p>We will post updates here with a new effective date and notify you of material changes.</p>
<h2>Contact</h2><p>${contactHtml(site)}</p>`);
}

function refunds(site) {
  return page(site, '/legal/refunds', 'Refund Policy', `<h1>Refund Policy</h1><p class="muted">Effective ${EFFECTIVE_DATE}</p>
<h2>Subscriptions</h2><ul><li>Cancel any time from <strong>Settings → Orbit account → Manage billing</strong>. You keep paid access until the end of the period you paid for, and you will not be charged again.</li>
<li>New subscribers: if Orbit isn't right for you, ask within 7 days of your first subscription payment for a full refund of that payment.</li>
<li>Renewals are otherwise non-refundable, and we do not give partial refunds for unused days, except where the law requires.</li></ul>
<h2>Credit packs</h2><ul><li>Unused credit packs can be refunded in full within 14 days of purchase.</li>
<li>Once credits from a pack have been used, the pack is non-refundable.</li></ul>
<h2>Always refunded</h2><ul><li>Duplicate charges, charges made in error, and charges after a confirmed cancellation.</li>
<li>Paid time lost to an extended outage on our side may be credited or refunded in proportion.</li></ul>
<h2>How to request</h2><p>Contact us through ${contactHtml(site)} using your account email, with the date and amount of the charge. Approved refunds go back to the original payment method through Stripe, usually within 5–10 business days. Contacting us first is the fastest way to resolve a billing problem; accounts with abusive chargebacks may be suspended.</p>`);
}

function acceptableUse(site) {
  return page(site, '/legal/acceptable-use', 'Acceptable Use Policy', `<h1>Acceptable Use Policy</h1><p class="muted">Effective ${EFFECTIVE_DATE}</p>
<p>Use Orbit lawfully and responsibly. You may not use Orbit, or direct it, to:</p><ul>
<li>Create, request, or distribute sexual content involving minors, or content that sexualizes, grooms, or exploits children.</li>
<li>Harass, threaten, defame, or incite violence against people, or promote terrorism or violent extremism.</li>
<li>Develop or deploy malware, ransomware, credential stealers, or exploits; gain unauthorized access to systems, accounts, or data; or run denial-of-service attacks.</li>
<li>Use desktop or browser control on devices, accounts, or websites you are not authorized to use, or to bypass CAPTCHAs, paywalls, or other access controls.</li>
<li>Provide meaningful help building chemical, biological, radiological, nuclear, or explosive weapons.</li>
<li>Commit fraud, phishing, impersonation, or identity theft; create spam; or run deceptive influence or election-manipulation campaigns.</li>
<li>Infringe intellectual-property or privacy rights, or collect personal data unlawfully.</li>
<li>Generate content that violates the usage policies of the model providers serving your request.</li>
<li>Share, resell, or automate access to your account; circumvent usage limits; or probe, overload, or reverse-engineer our servers.</li></ul>
<p>We may block requests, limit, suspend, or close accounts that violate this policy, and report illegal activity to authorities. Report abuse or security issues through ${contactHtml(site)}.</p>`);
}

function support(site) {
  return page(site, '/support', 'Support', `<h1>How can we help?</h1>
<p>Questions about your account, billing, refunds, or a bug: send us a note and we\u2019ll reply by email, usually within one business day. Use the email address on your Orbit account so we can find it.</p>
<form class="form" name="support" method="POST" action="/support/sent" data-netlify="true" netlify-honeypot="company">
<input type="hidden" name="form-name" value="support">
<p class="trap" aria-hidden="true"><label>Leave this empty <input name="company" tabindex="-1" autocomplete="off"></label></p>
<div class="field"><label for="s-email">Your account email</label><input id="s-email" name="email" type="email" autocomplete="email" maxlength="320" required></div>
<div class="field"><label for="s-topic">Topic</label><select id="s-topic" name="topic" required>
<option value="">Choose a topic</option><option>Billing or refund</option><option>Signing in or my account</option><option>Delete my account or data</option><option>Something isn\u2019t working</option><option>Report abuse or a security issue</option><option>Something else</option></select></div>
<div class="field"><label for="s-message">Message</label><textarea id="s-message" name="message" rows="7" maxlength="5000" required></textarea>
<span class="hint">For a charge, include its date and amount. Never send your password.</span></div>
<button class="button" type="submit">Send message</button></form>
<p class="muted">Messages are handled as described in our <a href="/legal/privacy">Privacy Policy</a>.</p>`);
}

function supportSent(site) {
  return page(site, '/support/sent', 'Message sent', `<h1>Message sent</h1>
<p>Thanks. We\u2019ll reply to the email you gave, usually within one business day.</p><p><a class="textlink" href="/">Back to Orbit \u2192</a></p>`);
}

// Opened by the desktop app in a sandboxed window; verify.js hands the token back through the page title.
function verify(site) {
  return page(site, '/verify', 'Quick check', `<h1>Quick check</h1>
<p>Confirm you\u2019re a person to finish signing in to Orbit. This window closes by itself.</p>
<div class="cf-turnstile" data-sitekey="${escapeHtml(site.captchaSiteKey)}" data-callback="orbitVerified" data-error-callback="orbitVerifyFailed" data-expired-callback="orbitVerifyExpired" data-theme="auto"></div>
<script src="/verify.js"></script>
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>`);
}

export const VERIFY_SCRIPT = `window.orbitVerified = function (token) { document.title = 'orbit-verified:' + token; };
window.orbitVerifyFailed = function () { document.title = 'orbit-verify-failed'; };
window.orbitVerifyExpired = function () { document.title = 'Quick check'; };
`;

function complete(site) {
  return page(site, '/billing/complete', 'Billing', `<h1>You\u2019re all set</h1>
<p>Return to Orbit. Your plan updates within a minute; open <strong>Settings \u2192 Orbit account</strong> and choose <strong>Refresh plan &amp; usage</strong> if it has not changed yet.</p><p class="muted">You can close this tab.</p>`);
}

export const SITE_PATHS = new Set(['/', '/legal', '/legal/terms', '/legal/privacy', '/legal/refunds',
  '/legal/acceptable-use', '/billing/complete', '/support', '/support/sent', '/verify', '/.well-known/security.txt']);

// Returns {status, type, body} for a public site path, or null when the path is not a site page.
export async function renderSite(path, site, context) {
  if (!SITE_PATHS.has(path)) return null;
  const html = body => ({status: 200, type: 'text/html; charset=utf-8', body});
  switch (path) {
    case '/': {
      let plans = [];
      try { plans = context.plans ? await context.plans() : []; } catch { plans = []; }
      return html(home(site, {plans, freeDailyLimit: context.freeDailyLimit}));
    }
    case '/legal': case '/legal/terms': return html(terms(site));
    case '/legal/privacy': return html(privacy(site));
    case '/legal/refunds': return html(refunds(site));
    case '/legal/acceptable-use': return html(acceptableUse(site));
    case '/billing/complete': return html(complete(site));
    case '/support': return site.supportForm ? html(support(site)) : null;
    case '/support/sent': return site.supportForm ? html(supportSent(site)) : null;
    case '/verify': return site.captchaSiteKey ? html(verify(site)) : null;
    case '/.well-known/security.txt': {
      const contact = site.supportEmail ? `mailto:${site.supportEmail}` : site.supportUrl;
      if (!contact) return null;
      const expires = new Date(Date.now() + 180 * 86400000).toISOString();
      return {status: 200, type: 'text/plain; charset=utf-8',
        body: `Contact: ${contact}\nExpires: ${expires}\nPreferred-Languages: en\n`};
    }
  }
  return null;
}
