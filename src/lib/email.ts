// Email sender + transactional templates.
//
// Provider: Resend (https://resend.com — 3,000 emails / month free).
//
// Stub mode (no RESEND_API_KEY): logs the email to stdout instead of
// sending. Mirrors the Monnify stub pattern so devs can run the whole
// signup / order flow without configuring an email provider.

import { prisma } from "./db";

const SITE = "StreekMart";
const SITE_TAGLINE = "Fashion-first marketplace for materials, ready-to-wear, and designers.";

// Hosting dashboards make it easy to paste a value with surrounding quotes,
// spaces or a trailing newline. Any of those makes Resend reject every send.
function cleanEnv(v: string | undefined): string {
  return (v ?? "").trim().replace(/^["']+|["']+$/g, "").trim();
}

function apiKey(): string {
  return cleanEnv(process.env.RESEND_API_KEY);
}

export function isEmailEnabled(): boolean {
  return apiKey().length > 0;
}

// Resend wants `Name <user@verified-domain>` or a bare `user@verified-domain`.
// Be forgiving about what was pasted into EMAIL_FROM:
//   streekmart.com                → StreekMart <noreply@streekmart.com>
//   hello@streekmart.com          → StreekMart <hello@streekmart.com>
//   StreekMart <hello@streekmart.com> → unchanged
export function fromAddress(): string {
  const raw = cleanEnv(process.env.EMAIL_FROM);
  if (!raw) return "StreekMart <onboarding@resend.dev>";
  if (/<[^<>@\s]+@[^<>\s]+>$/.test(raw)) return raw;
  if (/^[^\s<>@]+@[^\s<>@]+$/.test(raw)) return `${SITE} <${raw}>`;
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(raw)) return `${SITE} <noreply@${raw.toLowerCase()}>`;
  return raw;
}

export type SendArgs = {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  // Optional reply-to override (e.g. for admin broadcasts).
  replyTo?: string;
};

export type SendResult = {
  ok: boolean;
  id?: string;
  error?: string;
  // NOT_CONFIGURED | FROM_NOT_VERIFIED | TESTING_ONLY | INVALID_KEY | BAD_FROM | NETWORK | OTHER
  code?: string;
};

// Turn Resend's error text into something actionable for the operator.
function classify(message: string, status?: number): string {
  const m = message.toLowerCase();
  if (status === 401 || (status === 403 && m.includes("key"))) return "INVALID_KEY";
  if (m.includes("invalid") && m.includes("from")) return "BAD_FROM";
  if (m.includes("only send testing emails") || m.includes("your own email")) return "TESTING_ONLY";
  if (m.includes("domain is not verified") || m.includes("not verified")) return "FROM_NOT_VERIFIED";
  if (m.includes("api key") || m.includes("unauthorized")) return "INVALID_KEY";
  return "OTHER";
}

// Single send. Returns ok=false with a reason on failure so callers can log
// + continue rather than crash the request that triggered the send.
//
// Failure-mode logging happens here at the source so we don't depend on
// every caller wiring its own try/catch. The log line format
// `[email:send] <reason>` is the single grep target for prod incidents.
export async function sendEmail(args: SendArgs): Promise<SendResult> {
  const toList = Array.isArray(args.to) ? args.to : [args.to];

  if (!isEmailEnabled()) {
    // Stub mode — print + pretend we sent. Useful for dev / CI.
    // In prod this line is the smoking gun for "emails not arriving":
    // RESEND_API_KEY isn't set on the Vercel env.
    console.warn(
      "[email:stub] RESEND_API_KEY not set — email NOT sent.",
      { to: toList, subject: args.subject },
    );
    // In production a missing key is a misconfiguration, not a dev convenience:
    // report failure so the UI doesn't tell people an email is on its way.
    if (process.env.NODE_ENV === "production") {
      return { ok: false, error: "Email isn't configured (RESEND_API_KEY is not set).", code: "NOT_CONFIGURED" };
    }
    return { ok: true, id: "stub-" + Date.now() };
  }

  const from = fromAddress();
  if (!cleanEnv(process.env.EMAIL_FROM)) {
    console.warn("[email:send] EMAIL_FROM is not set; using Resend's test sender, which only delivers to your own Resend account email. Verify streekmart.com on Resend and set EMAIL_FROM.");
  }
  try {
    // Talk to Resend's HTTP API directly. No SDK means nothing to go missing
    // from a standalone/Docker build, and Resend's own error text comes back
    // verbatim.
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: toList,
        subject: args.subject,
        html: args.html,
        ...(args.text ? { text: args.text } : {}),
        ...(args.replyTo ? { reply_to: args.replyTo } : {}),
      }),
    });
    const body = (await res.json().catch(() => null)) as
      | { id?: string; message?: string; name?: string }
      | null;
    if (!res.ok) {
      const message = body?.message ?? `Resend returned HTTP ${res.status}`;
      console.error("[email:send] Resend rejected", {
        to: toList,
        subject: args.subject,
        from,
        status: res.status,
        error: body,
      });
      return { ok: false, error: message, code: classify(`${body?.name ?? ""} ${message}`, res.status) };
    }
    console.log("[email:send] ok", { to: toList, subject: args.subject, id: body?.id });
    return { ok: true, id: body?.id };
  } catch (err) {
    console.error("[email:send] threw", {
      to: toList,
      subject: args.subject,
      from,
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, error: err instanceof Error ? err.message : "Unknown email error", code: "NETWORK" };
  }
}

// Resolve a recipient set for an admin broadcast.
//
// SPECIFIC takes an array of User IDs. EMAILS takes an array of email
// addresses — useful when the admin already has the addresses (e.g. CSV
// export, support ticket) and doesn't want to look up IDs first. Unknown
// addresses are still included as send targets so a "blast to my mailing
// list" use case works even for non-users.
export type BroadcastAudience =
  | "ALL"
  | "BUYERS"
  | "SELLERS"
  | "DESIGNERS"
  | "VERIFIED"
  | "SPECIFIC"
  | "EMAILS";

type Recipient = { id: string; email: string; name: string };

export async function resolveAudienceEmails(
  audience: BroadcastAudience,
  specificIds: string[] = [],
  specificEmails: string[] = [],
): Promise<Recipient[]> {
  if (audience === "EMAILS") {
    if (specificEmails.length === 0) return [];
    // Normalise + de-dupe addresses; the form may include duplicates.
    const normalized = Array.from(
      new Set(specificEmails.map((e) => e.trim().toLowerCase()).filter(Boolean)),
    );
    // Pull matching users so the audit row + email envelope have a real
    // name when available. Unknown addresses fall through with id="".
    const users = await prisma.user.findMany({
      where: { email: { in: normalized } },
      select: { id: true, email: true, name: true },
    });
    const byEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));
    return normalized.map((email) => byEmail.get(email) ?? { id: "", email, name: email });
  }

  const where: Record<string, unknown> = {};
  switch (audience) {
    case "ALL":
      break;
    case "BUYERS":
      // "Pure" buyers: no seller / designer flags. Everyone can buy, but
      // this label means accounts that don't also sell.
      where.isSeller = false;
      where.isDesigner = false;
      break;
    case "SELLERS":
      where.isSeller = true;
      break;
    case "DESIGNERS":
      where.isDesigner = true;
      break;
    case "VERIFIED":
      where.OR = [{ sellerVerified: true }, { designerVerified: true }];
      break;
    case "SPECIFIC":
      where.id = { in: specificIds };
      break;
  }
  // Never blast to suspended accounts — they can't sign in or interact
  // with the platform, and sending them content would just generate
  // bounce / unsubscribe noise.
  where.suspendedAt = null;
  const users = await prisma.user.findMany({
    where,
    select: { id: true, email: true, name: true },
  });
  return users;
}

// ---------- Templates ----------

function wrap(content: string): string {
  // Tiny inline-styled wrapper — most email clients strip <head>/<style>
  // tags, so inline is the safest path. Keep this minimal; design lives in
  // the app, not the inbox.
  //
  // Logo is rendered as an absolute-URL <img> because email clients won't
  // resolve relative paths. Height locks the visual size; max-width keeps it
  // from blowing up if a client ignores height. alt text falls back to the
  // brand name when images are blocked (common default in Outlook / Gmail).
  // Square icon (the bag mark) reads better in email clients than the wide
  // wordmark — Gmail/Outlook clamp wide images at narrow widths and the
  // wordmark would end up unreadable. The brand name is in the subject
  // line and the footer, so we don't lose recognition.
  const logoSrc = `${appUrl()}/icon.png`;
  return `<!doctype html>
<html><body style="font-family: -apple-system, Segoe UI, Roboto, sans-serif; background:#f7f7f8; margin:0; padding:24px;">
  <div style="max-width:560px; margin:0 auto; background:#ffffff; border-radius:16px; padding:32px; box-shadow:0 4px 24px rgba(0,0,0,0.04);">
    <img src="${logoSrc}" alt="${SITE}" width="48" height="48" style="display:block; height:48px; width:48px;" />
    <div style="margin-top:16px; color:#262630; line-height:1.55; font-size:15px;">${content}</div>
    <hr style="margin:24px 0; border:none; border-top:1px solid #e4e4e8;" />
    <p style="color:#737378; font-size:11px; line-height:1.4;">
      ${SITE_TAGLINE}<br/>
      You're receiving this because you have a StreekMart account.
    </p>
  </div>
</body></html>`;
}

export function welcomeEmail(name: string): { subject: string; html: string; text: string } {
  return {
    subject: `Welcome to ${SITE}, ${name}!`,
    html: wrap(`
      <p>Hey ${escapeHtml(name)} 👋</p>
      <p>Welcome aboard. ${SITE} is the home for fabrics, ready-to-wear, and independent designers — and you're now part of it.</p>
      <p style="margin-top:24px;"><a href="${appUrl()}" style="display:inline-block; padding:10px 18px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600;">Browse the storefront</a></p>
      <p style="margin-top:24px; color:#525258;">If you signed up to sell or design, head to your dashboard to request verification — it's required before you can list products.</p>
    `),
    text: `Welcome to ${SITE}, ${name}! Visit ${appUrl()} to start browsing. Sellers/designers must verify before listing.`,
  };
}

// Confirm-your-email message. Sent on signup for both password and Google
// sign-ups. The link routes to /verify-email?token=… which marks the User
// row's `emailVerifiedAt`. We send to Google users too — even though Google
// has already vetted the address, having the user click confirms they
// actually received the email and that delivery channel works for future
// transactional messages (order codes, etc.).
export function emailVerificationEmail(opts: {
  name: string;
  verificationLink: string;
}): { subject: string; html: string; text: string } {
  return {
    subject: `Verify your email — ${SITE}`,
    html: wrap(`
      <p>Hey ${escapeHtml(opts.name)},</p>
      <p>One quick step before you're all set: confirm this is your email
        so we can send you order updates, delivery codes, and chat replies.</p>
      <p style="margin-top:24px;">
        <a href="${opts.verificationLink}" style="display:inline-block; padding:10px 18px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600;">Verify my email</a>
      </p>
      <p style="margin-top:16px; font-size:12px; color:#737378;">
        Or paste this URL into your browser:<br/>
        <span style="word-break:break-all;">${escapeHtml(opts.verificationLink)}</span>
      </p>
      <p style="margin-top:24px; color:#525258;">The link expires in 7 days.
        If you didn&rsquo;t sign up for ${SITE}, you can safely ignore this
        email.</p>
    `),
    text: `Verify your email for ${SITE} by visiting: ${opts.verificationLink} (expires in 7 days).`,
  };
}

// Password-reset email. Generated when a user posts to
// /api/auth/forgot-password. Link carries a single-use token consumed by
// /api/auth/reset-password. Expires after 60 minutes -- short window
// because the token is broadcast in cleartext via email.
export function passwordResetEmail(opts: {
  name: string;
  resetLink: string;
}): { subject: string; html: string; text: string } {
  return {
    subject: `Reset your password -- ${SITE}`,
    html: wrap(`
      <p>Hey ${escapeHtml(opts.name)},</p>
      <p>We received a request to reset your password. Tap the button below to choose a new one.</p>
      <p style="margin-top:24px;">
        <a href="${opts.resetLink}" style="display:inline-block; padding:10px 18px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600;">Reset password</a>
      </p>
      <p style="margin-top:16px; font-size:12px; color:#737378;">
        Or paste this URL into your browser:<br/>
        <span style="word-break:break-all;">${escapeHtml(opts.resetLink)}</span>
      </p>
      <p style="margin-top:24px; color:#525258;">The link expires in 60 minutes.
        If you didn&rsquo;t ask for a reset, you can safely ignore this
        email -- your password stays unchanged.</p>
    `),
    text: `Reset your ${SITE} password by visiting: ${opts.resetLink} (expires in 60 minutes).`,
  };
}

export function orderPlacedEmail(opts: {
  name: string;
  orderId: string;
  productName: string;
  deliveryCode: string | null;
  totalDisplay: string;
  /** Pre-formatted "Color: Blue · Size: M" string. Empty when the
   *  product had no buyer-selectable variants. */
  variantSummary?: string;
}): { subject: string; html: string; text: string } {
  const codeBlock = opts.deliveryCode
    ? `<div style="margin-top:24px; padding:16px; background:#f5f3ff; border-radius:12px; text-align:center;">
         <div style="font-size:11px; font-weight:700; color:#6d28d9; letter-spacing:0.18em; text-transform:uppercase;">Delivery code</div>
         <div style="margin-top:8px; font-family:'SF Mono', monospace; font-size:28px; letter-spacing:0.4em; font-weight:700; color:#262630;">${opts.deliveryCode}</div>
         <div style="margin-top:8px; font-size:11px; color:#737378;">Share with the dispatch rider on arrival.</div>
       </div>`
    : "";
  // Variant subline — only renders when the buyer made a real pick.
  // Surfaced as a styled <p> so it reads as a distinct fact rather than
  // floating after the product name.
  const variantBlock = opts.variantSummary
    ? `<p style="margin-top:12px; padding:10px 14px; background:#f5f3ff; border-radius:10px; font-size:13px; color:#5b21b6;">
         <strong>You ordered:</strong> ${escapeHtml(opts.variantSummary)}
       </p>`
    : "";
  return {
    subject: `Order placed — ${opts.productName}`,
    html: wrap(`
      <p>Hi ${escapeHtml(opts.name)},</p>
      <p>Your order for <strong>${escapeHtml(opts.productName)}</strong> is confirmed. Total: <strong>${escapeHtml(opts.totalDisplay)}</strong>.</p>
      ${variantBlock}
      ${codeBlock}
      <p style="margin-top:24px;"><a href="${appUrl()}/account/orders/${opts.orderId}" style="color:#7c3aed; font-weight:600;">Track this order →</a></p>
    `),
    text:
      `Order confirmed: ${opts.productName} · ${opts.totalDisplay}.` +
      (opts.variantSummary ? ` Variant: ${opts.variantSummary}.` : "") +
      ` Delivery code: ${opts.deliveryCode ?? "n/a"}. ` +
      `Track at ${appUrl()}/account/orders/${opts.orderId}`,
  };
}

export function verificationDecisionEmail(opts: {
  name: string;
  kind: "SELLER" | "DESIGNER";
  approved: boolean;
  note?: string | null;
}): { subject: string; html: string; text: string } {
  const role = opts.kind.toLowerCase();
  return {
    subject: opts.approved
      ? `You're a verified ${role} on ${SITE} ✓`
      : `Your ${role} verification needs another look`,
    html: wrap(
      opts.approved
        ? `<p>Hi ${escapeHtml(opts.name)},</p>
           <p>Your ${role} account is now verified. A check-mark badge is showing next to your name, and your listings are eligible for recommendations.</p>
           <p style="margin-top:24px;"><a href="${appUrl()}/${role === "seller" ? "seller" : "designer"}" style="color:#7c3aed; font-weight:600;">Open your dashboard →</a></p>`
        : `<p>Hi ${escapeHtml(opts.name)},</p>
           <p>Our team reviewed your ${role} verification and couldn&rsquo;t approve it as-is.</p>
           ${opts.note ? `<p style="padding:12px; background:#fbeef0; color:#6b1a2a; border-radius:10px;">${escapeHtml(opts.note)}</p>` : ""}
           <p>You can resubmit with updated info from your dashboard.</p>`,
    ),
    text: opts.approved
      ? `You're a verified ${role} on ${SITE}.`
      : `Your ${role} verification needs another look.${opts.note ? " " + opts.note : ""}`,
  };
}

export function roleChangeDecisionEmail(opts: {
  name: string;
  approved: boolean;
  newRoles: string[]; // ["Seller", "Designer"] etc.
  note?: string | null;
}): { subject: string; html: string; text: string } {
  const rolesLabel = opts.newRoles.length === 0 ? "Buyer" : opts.newRoles.join(" · ");
  const dashHref =
    opts.newRoles.includes("Seller")
      ? "/seller"
      : opts.newRoles.includes("Designer")
        ? "/designer"
        : "/account";
  return {
    subject: opts.approved
      ? `Your new role is live — ${rolesLabel}`
      : "Role change request — needs another look",
    html: wrap(
      opts.approved
        ? `<p>Hi ${escapeHtml(opts.name)},</p>
           <p>Your role change has been approved. You now have access as <strong>${escapeHtml(rolesLabel)}</strong>.</p>
           <p style="margin-top:24px;">
             <a href="${appUrl()}${dashHref}" style="display:inline-block; padding:10px 18px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600;">Open my dashboard</a>
           </p>`
        : `<p>Hi ${escapeHtml(opts.name)},</p>
           <p>Our team reviewed your role-change request and couldn&rsquo;t approve it as submitted.</p>
           ${opts.note ? `<p style="padding:12px; background:#fbeef0; color:#6b1a2a; border-radius:10px;">${escapeHtml(opts.note)}</p>` : ""}
           <p>You can submit a new request from your account.</p>`,
    ),
    text: opts.approved
      ? `Your role change is approved: ${rolesLabel}. Open ${appUrl()}${dashHref}`
      : `Your role change wasn't approved.${opts.note ? " " + opts.note : ""}`,
  };
}

// Admin-attention email. Sent to every admin when something lands in a
// queue that needs human action: verifications, business-name changes,
// promotion approvals, etc. Keep the format compact — the subject line
// alone is usually enough for triage.
export function adminAttentionEmail(opts: {
  kind: string;             // e.g. "Verification request"
  summary: string;          // 1-2 line description, plain text
  link: string;             // /admin/... path to deep-link into
  meta?: Array<{ label: string; value: string }>; // optional key-value table
}): { subject: string; html: string; text: string } {
  const metaRows = (opts.meta ?? [])
    .map(
      (m) => `
        <tr>
          <td style="padding:4px 12px 4px 0; color:#737378; font-size:11px; text-transform:uppercase; letter-spacing:0.06em; vertical-align:top;">${escapeHtml(m.label)}</td>
          <td style="padding:4px 0; color:#262630; font-size:13px;">${escapeHtml(m.value)}</td>
        </tr>`,
    )
    .join("");
  return {
    subject: `[Admin] ${opts.kind} — ${opts.summary}`,
    html: wrap(`
      <p style="margin:0; color:#737378; font-size:11px; text-transform:uppercase; letter-spacing:0.18em;">New ${escapeHtml(opts.kind.toLowerCase())}</p>
      <p style="margin:6px 0 14px; font-size:16px; font-weight:600;">${escapeHtml(opts.summary)}</p>
      ${metaRows ? `<table style="border-collapse:collapse; margin-bottom:18px;">${metaRows}</table>` : ""}
      <p style="margin-top:18px;">
        <a href="${appUrl()}${opts.link}" style="display:inline-block; padding:9px 16px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600; font-size:13px;">Review in admin</a>
      </p>
    `),
    text: `[Admin] ${opts.kind} — ${opts.summary}. Review: ${appUrl()}${opts.link}`,
  };
}

export function commissionRequestEmail(opts: {
  designerName: string;
  buyerName: string;
  title: string;
  commissionId: string;
}): { subject: string; html: string; text: string } {
  return {
    subject: `New commission request — ${opts.title}`,
    html: wrap(`
      <p>Hi ${escapeHtml(opts.designerName)},</p>
      <p>${escapeHtml(opts.buyerName)} sent you a commission request:
        <strong>${escapeHtml(opts.title)}</strong>.</p>
      <p>Open it from your dashboard to send a quote or decline.</p>
      <p style="margin-top:24px;"><a href="${appUrl()}/designer/commissions/${opts.commissionId}" style="display:inline-block; padding:10px 18px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600;">View request</a></p>
    `),
    text: `${opts.buyerName} sent a commission request: ${opts.title}. Open ${appUrl()}/designer/commissions/${opts.commissionId} to quote.`,
  };
}

export function commissionStateChangeEmail(opts: {
  name: string;
  title: string;
  body: string;
  commissionTitle: string;
  link: string;
}): { subject: string; html: string; text: string } {
  return {
    subject: `${opts.title} — ${opts.commissionTitle}`,
    html: wrap(`
      <p>Hi ${escapeHtml(opts.name)},</p>
      <p><strong>${escapeHtml(opts.title)}</strong></p>
      <p>${escapeHtml(opts.body)}</p>
      <p style="margin-top:24px;"><a href="${appUrl()}${opts.link}" style="color:#7c3aed; font-weight:600;">Open commission →</a></p>
    `),
    text: `${opts.title}: ${opts.body} (${appUrl()}${opts.link})`,
  };
}

export function tierChangeEmail(opts: {
  name: string;
  kind: "SELLER" | "DESIGNER";
  tier: 1 | 2 | 3;
  previousTier: 1 | 2 | 3 | number;
}): { subject: string; html: string; text: string } {
  const role = opts.kind.toLowerCase();
  const went = opts.tier > opts.previousTier ? "upgraded" : opts.tier < opts.previousTier ? "moved" : "set";
  const tierLabel =
    opts.tier === 3 ? "Tier 3 (Gold ★)"
      : opts.tier === 2 ? "Tier 2 (Blue ✓)"
      : "Tier 1 (Unverified)";
  // Perks copy mirrors the rules in lib/tiers.ts — keep these in sync if the
  // product caps or withdrawal fees change there.
  const perks =
    opts.tier === 3
      ? `<ul style="padding-left:20px; margin:12px 0;">
           <li>List up to <strong>100 products</strong></li>
           <li>Withdrawal fee drops to <strong>1.5%</strong></li>
           <li>Gold badge shows on your storefront and posts</li>
         </ul>`
      : opts.tier === 2
      ? `<ul style="padding-left:20px; margin:12px 0;">
           <li>List up to <strong>30 products</strong></li>
           <li>Withdrawal fee: <strong>3%</strong></li>
           <li>Blue check shows on your storefront and posts</li>
         </ul>`
      : `<p>Your account is now Tier 1 — listings are paused until verification is restored. Reach out to support if this was unexpected.</p>`;
  return {
    subject:
      opts.tier > opts.previousTier
        ? `Your ${role} account is now ${tierLabel}`
        : `Your ${role} tier has changed`,
    html: wrap(`
      <p>Hi ${escapeHtml(opts.name)},</p>
      <p>An admin has ${went} your ${role} account to <strong>${tierLabel}</strong>.</p>
      ${perks}
      <p style="margin-top:20px;"><a href="${appUrl()}/${role === "seller" ? "seller" : "designer"}" style="color:#7c3aed; font-weight:600;">Open your dashboard →</a></p>
    `),
    text: `Your ${role} account has been ${went} to ${tierLabel}.`,
  };
}

export function accountSuspendedEmail(opts: {
  name: string;
  reason?: string | null;
}): { subject: string; html: string; text: string } {
  return {
    subject: `Your ${SITE} account has been suspended`,
    html: wrap(`
      <p>Hi ${escapeHtml(opts.name)},</p>
      <p>Your ${SITE} account has been suspended by an admin. You won&rsquo;t be able to sign in or use the platform until the suspension is lifted.</p>
      ${opts.reason
        ? `<p style="padding:12px; background:#fbeef0; color:#6b1a2a; border-radius:10px;"><strong>Reason:</strong> ${escapeHtml(opts.reason)}</p>`
        : ""}
      <p>If you believe this is a mistake, reply to this email and our team will review.</p>
    `),
    text: `Your ${SITE} account has been suspended.${opts.reason ? " Reason: " + opts.reason : ""}`,
  };
}

export function accountReinstatedEmail(name: string): { subject: string; html: string; text: string } {
  return {
    subject: `Your ${SITE} account is active again`,
    html: wrap(`
      <p>Hi ${escapeHtml(name)},</p>
      <p>Good news — your ${SITE} account has been reinstated. You can sign in and continue where you left off.</p>
      <p style="margin-top:24px;"><a href="${appUrl()}/login" style="display:inline-block; padding:10px 18px; background:#7c3aed; color:#ffffff; text-decoration:none; border-radius:10px; font-weight:600;">Sign in</a></p>
    `),
    text: `Your ${SITE} account is active again. Sign in at ${appUrl()}/login.`,
  };
}

export function adminBroadcastWrap(subject: string, body: string): { subject: string; html: string; text: string } {
  // For admin broadcasts we use the same wrapper but render `body` as
  // already-escaped HTML (the admin authored it). If you want plain-text
  // input you can pre-escape on the server before calling this.
  return {
    subject,
    html: wrap(body),
    text: body.replace(/<[^>]+>/g, ""),
  };
}

function appUrl(): string {
  return (process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
