import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { requireApiUser } from "@/lib/auth";
import { sendEmail, emailVerificationEmail } from "@/lib/email";
import { notifyAdmins } from "@/lib/adminNotifications";
import { generateEmailVerificationToken } from "@/lib/emailVerification";

// POST /api/auth/resend-verification
//
// Requires an authenticated session — we only resend to the email on the
// user's own User row, never an arbitrary address (that would be a spam
// vector). If the user is already verified we no-op with 200 so the UI
// can render a "you're good" message.

// Prefer the configured public URL, but never put localhost in an email: fall
// back to the host the request actually came in on.
function siteOrigin(req: Request): string {
  const configured = (process.env.NEXT_PUBLIC_APP_URL ?? "").replace(/\/$/, "");
  if (configured && !/localhost|127\.0\.0\.1/.test(configured)) return configured;
  return new URL(req.url).origin;
}

export async function POST(req: Request) {
  const guard = await requireApiUser();
  if ("error" in guard) return guard.error;

  const me = await prisma.user.findUnique({
    where: { id: guard.session.sub },
    select: { id: true, name: true, email: true, emailVerifiedAt: true },
  });
  if (!me) return NextResponse.json({ error: "Not found" }, { status: 404 });

  if (me.emailVerifiedAt) {
    return NextResponse.json({ ok: true, alreadyVerified: true });
  }

  // Fresh token. The old one (if any) is overwritten — we never want two
  // valid links floating around for the same account.
  const verification = generateEmailVerificationToken();
  await prisma.user.update({
    where: { id: me.id },
    data: {
      emailVerificationToken: verification.token,
      emailVerificationTokenExpiresAt: verification.expiresAt,
    },
  });

  const tpl = emailVerificationEmail({
    name: me.name,
    verificationLink: `${siteOrigin(req)}/verify-email?token=${verification.token}`,
  });
  const result = await sendEmail({ to: me.email, ...tpl });
  if (!result.ok) {
    console.error("[email:verify] resend failed", { userId: me.id, code: result.code, error: result.error });
    // Setup problems won't fix themselves in a minute: say so, and tell admins.
    const setupProblem = result.code && result.code !== "OTHER";
    if (setupProblem) {
      void notifyAdmins({
        kind: "Verification emails failing",
        summary: `Resend error ${result.code}: ${result.error ?? ""} Check RESEND_API_KEY and that EMAIL_FROM is on a verified domain.`,
        link: "/admin/email",
      }).catch(() => {});
    }
    return NextResponse.json(
      {
        ok: false,
        error: setupProblem
          ? "We're having a problem sending emails and the team has been told. Please try again later."
          : "We couldn't send the email right now. Try again in a minute.",
        code: result.code,
      },
      { status: 502 },
    );
  }

  return NextResponse.json({ ok: true });
}
