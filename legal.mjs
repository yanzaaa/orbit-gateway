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
  return {operatorName, supportEmail, jurisdiction, downloadUrl};
}

const STYLE = `
:root{color-scheme:light dark;--bg:#fbfaf8;--fg:#1c1b19;--muted:#5f5b55;--line:#e6e2dc;--card:#fff;--accent:#c2551f}
@media (prefers-color-scheme:dark){:root{--bg:#161513;--fg:#ecebe8;--muted:#a29d95;--line:#2e2c28;--card:#1e1d1a;--accent:#f08a4b}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 ui-sans-serif,system-ui,"Segoe UI",sans-serif}
a{color:var(--accent);text-underline-offset:2px}a:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:2px}
header,main,footer{max-width:46rem;margin:0 auto;padding:0 1.5rem}
header{display:flex;align-items:center;justify-content:space-between;gap:1rem;padding-top:1.5rem;padding-bottom:1.5rem;flex-wrap:wrap}
.brand{font-weight:650;letter-spacing:-.01em;color:var(--fg);text-decoration:none;font-size:1.1rem}
nav{display:flex;gap:1.1rem;flex-wrap:wrap;font-size:.92rem}nav a{color:var(--muted);text-decoration:none}nav a:hover,nav a[aria-current]{color:var(--fg)}
main{padding-bottom:4rem}h1{font-size:clamp(1.8rem,4vw,2.4rem);line-height:1.15;letter-spacing:-.02em;margin:1.5rem 0 .5rem}
h2{font-size:1.15rem;margin:2.2rem 0 .4rem}p,li{color:var(--fg)}.muted{color:var(--muted)}ul{padding-left:1.2rem}li{margin:.25rem 0}
.lede{font-size:1.15rem;color:var(--muted);max-width:36rem}
.plans{display:grid;grid-template-columns:repeat(auto-fit,minmax(12rem,1fr));gap:1rem;margin:1.5rem 0}
.plan{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:1.2rem}
.plan h3{margin:0;font-size:1rem}.price{font-size:1.6rem;font-weight:650;margin:.3rem 0}.price small{font-size:.9rem;font-weight:400;color:var(--muted)}
.plan p{margin:.3rem 0 0;color:var(--muted);font-size:.93rem}
.button{display:inline-block;background:var(--fg);color:var(--bg);padding:.7rem 1.2rem;border-radius:999px;text-decoration:none;font-weight:600;margin-top:1rem}
footer{border-top:1px solid var(--line);padding-top:1.2rem;padding-bottom:2rem;font-size:.85rem;color:var(--muted)}
footer a{color:var(--muted)}
@media print{nav,footer{display:none}}`;

const NAV = [['/', 'Home'], ['/legal/terms', 'Terms'], ['/legal/privacy', 'Privacy'],
  ['/legal/refunds', 'Refunds'], ['/legal/acceptable-use', 'Acceptable use']];

function contactHtml(site) {
  return site.supportEmail
    ? `<a href="mailto:${escapeHtml(site.supportEmail)}">${escapeHtml(site.supportEmail)}</a>`
    : 'the support address on your Orbit payment receipt';
}

function page(site, path, title, body) {
  const nav = NAV.map(([href, label]) =>
    `<a href="${href}"${href === path ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)} · Orbit</title>
<meta name="description" content="Orbit is a Windows AI assistant that can chat, code and work across your desktop and browser.">
<style>${STYLE}</style></head><body><header><a class="brand" href="/">Orbit</a><nav aria-label="Site">${nav}</nav></header>
<main>${body}</main><footer>${site.operatorName === 'Orbit' ? '' : `Orbit is operated by ${escapeHtml(site.operatorName)}. `}Contact: ${contactHtml(site)}.
Orbit is built on the open-source OpenCode project and is not affiliated with or endorsed by OpenCode, Anthropic, Amazon, or other model providers.</footer></body></html>`;
}

function money(amount, currency) {
  return new Intl.NumberFormat('en-US', {style: 'currency', currency: currency.toUpperCase(),
    minimumFractionDigits: amount % 100 ? 2 : 0}).format(amount / 100);
}

function home(site, {plans, freeDailyLimit}) {
  const cards = [`<div class="plan"><h3>Free</h3><div class="price">$0</div><p>${freeDailyLimit} messages a day. No card needed.</p></div>`]
    .concat(plans.map(plan => `<div class="plan"><h3>${escapeHtml(plan.name)}</h3>
<div class="price">${money(plan.amount, plan.currency)}${plan.interval ? ` <small>/ ${escapeHtml(plan.interval)}</small>` : ' <small>once</small>'}</div>
<p>${escapeHtml(plan.description || (plan.mode === 'subscription' ? `${plan.dailyLimit} messages a day.` : `${plan.credits} credits.`))}</p></div>`)).join('');
  return page(site, '/', 'AI that works on your PC', `<h1>An AI assistant that can actually use your computer.</h1>
<p class="lede">Orbit chats, writes code, and, when you ask, controls your browser and desktop to get work done. Create an account and start; there are no API keys to set up.</p>
${site.downloadUrl ? `<a class="button" href="${escapeHtml(site.downloadUrl)}">Download for Windows</a>` : ''}
<h2 id="pricing">Pricing</h2><div class="plans">${cards}</div>
<p class="muted">Prices in USD. Subscriptions renew monthly until cancelled and can be cancelled any time from <strong>Settings → Orbit account → Manage billing</strong>. Credit packs are one-time purchases; one credit covers one message beyond your daily allowance. See the <a href="/legal/refunds">refund policy</a>.</p>
<h2>What Orbit does</h2><ul><li>Chat with leading AI models, with formatted answers, code, and tables.</li>
<li>Browser and desktop control that you start, watch, and can stop at any time.</li>
<li>Your conversations and files stay on your PC; Orbit's servers do not store your chats.</li></ul>
<h2>Support</h2><p>Questions, billing, or account deletion: ${contactHtml(site)}.</p>`);
}

function terms(site) {
  const law = site.jurisdiction
    ? `the laws of ${escapeHtml(site.jurisdiction)} and applicable United States federal law, without regard to conflict-of-law rules`
    : 'the laws of the U.S. state in which the operator resides and applicable United States federal law, without regard to conflict-of-law rules';
  return page(site, '/legal/terms', 'Terms of Service', `<h1>Terms of Service</h1><p class="muted">Effective ${EFFECTIVE_DATE}</p>
<p>These terms are an agreement between you and ${escapeHtml(site.operatorName)} ("we", "us") covering the Orbit desktop app, the Orbit account and model service, and this website (together, "Orbit"). By creating an account or using Orbit you agree to these terms, the <a href="/legal/privacy">Privacy Policy</a>, the <a href="/legal/acceptable-use">Acceptable Use Policy</a>, and the <a href="/legal/refunds">Refund Policy</a>.</p>
<h2>1. Eligibility and accounts</h2><p>You must be at least 13 years old to use Orbit, and at least 18 (or have a parent or guardian's permission) to make purchases. You are responsible for activity under your account and for keeping your password secure. One person per account; accounts may not be shared, resold, or used to give others access to the model service.</p>
<h2>2. The service</h2><p>Orbit sends your messages to third-party AI models through our gateway and returns their replies. Free accounts receive a daily message allowance; paid plans and credits raise it. Allowances, available models, and features may change, and models may be temporarily unavailable. We may apply reasonable fair-use and abuse limits to protect the service.</p>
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
<li><strong>Usage and billing records:</strong> an account identifier, daily message counts, your plan, credit balance, and Stripe customer and subscription IDs.</li>
<li><strong>Payments:</strong> handled by Stripe. We receive payment status and the last details Stripe shares (such as the card brand and last four digits), never your full card number.</li>
<li><strong>Technical data:</strong> IP addresses and request metadata are processed by our hosting to deliver the service and prevent abuse.</li></ul>
<h2>How we use it</h2><p>To provide and secure Orbit, enforce message limits, process payments, respond to support requests, prevent fraud and abuse, and meet legal obligations. We do not sell or rent personal information, share it for cross-context behavioral advertising, or use your content to train AI models.</p>
<h2>Service providers</h2><p>We share data only with providers that process it on our behalf: Supabase (accounts), Amazon Web Services (hosting and Amazon Bedrock models), Stripe (payments), and, when you choose their models, other AI model providers named in the app. Amazon Bedrock does not store prompts or replies or use them to train models. Other providers handle content under their own policies. We may disclose information if required by law or to protect rights and safety.</p>
<h2>Retention</h2><p>Account, usage, and billing records are kept while your account exists, and afterwards only as long as needed for tax, accounting, fraud-prevention, or legal reasons. Local data stays on your PC until you delete it or uninstall Orbit.</p>
<h2>Your choices and rights</h2><p>You can request access to, correction of, or deletion of your personal information, or ask us to close your account, by emailing ${contactHtml(site)}. Depending on where you live (for example California, or the EU and UK), you may have additional rights, including portability and the right to complain to a regulator. We will not discriminate against you for exercising them, and we will verify requests using your account email.</p>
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
<h2>How to request</h2><p>Email ${contactHtml(site)} from your account email with the date and amount of the charge. Approved refunds go back to the original payment method through Stripe, usually within 5–10 business days. Contacting us first is the fastest way to resolve a billing problem; accounts with abusive chargebacks may be suspended.</p>`);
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
<li>Share, resell, or automate access to your account; circumvent message limits; or probe, overload, or reverse-engineer our servers.</li></ul>
<p>We may block requests, limit, suspend, or close accounts that violate this policy, and report illegal activity to authorities. Report abuse or security issues to ${contactHtml(site)}.</p>`);
}

function complete(site) {
  return page(site, '/billing/complete', 'Billing', `<h1>You\u2019re all set</h1>
<p>Return to Orbit. Your plan updates within a minute; open <strong>Settings \u2192 Orbit account</strong> and choose <strong>Refresh plan &amp; usage</strong> if it has not changed yet.</p><p class="muted">You can close this tab.</p>`);
}

export const SITE_PATHS = new Set(['/', '/legal', '/legal/terms', '/legal/privacy', '/legal/refunds',
  '/legal/acceptable-use', '/billing/complete', '/.well-known/security.txt']);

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
    case '/.well-known/security.txt': {
      if (!site.supportEmail) return null;
      const expires = new Date(Date.now() + 180 * 86400000).toISOString();
      return {status: 200, type: 'text/plain; charset=utf-8',
        body: `Contact: mailto:${site.supportEmail}\nExpires: ${expires}\nPreferred-Languages: en\n`};
    }
  }
  return null;
}
