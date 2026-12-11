/**
 * @file functions/api/contact.ts
 * @description Server-side contact form handler: validates Turnstile CAPTCHA, enforces rate limiting, and sends email.
 *
 * Email provider is chosen from the environment, first match wins:
 *   1. `EMAIL` send_email binding (Workers deploys only; Pages config does not support it)
 *   2. Cloudflare Email Sending REST API (CF_ACCOUNT_ID + CF_EMAIL_API_TOKEN)
 *   3. Mailjet (MAILJET_API_KEY + MAILJET_API_SECRET), kept for existing forks
 * Cloudflare options need CONTACT_FROM_EMAIL on a domain onboarded to Email Sending.
 */
import { rateLimit } from '../../src/lib/rateLimit';

interface SendEmailBinding {
  send(message: {
    from: string | { email: string; name: string };
    to: string | string[];
    subject: string;
    text?: string;
    html?: string;
    replyTo?: string;
  }): Promise<{ messageId: string }>;
}

interface Env {
  TURNSTILE_BYPASS_LOCALHOST?: string;
  EMAIL_BYPASS_LOCALHOST?: string;
  MAILJET_BYPASS_LOCALHOST?: string;
  TURNSTILE_SECRET_KEY?: string;
  EMAIL?: SendEmailBinding;
  CF_ACCOUNT_ID?: string;
  CF_EMAIL_API_TOKEN?: string;
  CONTACT_FROM_EMAIL?: string;
  CONTACT_FROM_NAME?: string;
  CONTACT_TO_EMAIL?: string;
  MAILJET_API_KEY?: string;
  MAILJET_API_SECRET?: string;
  MAILJET_TO_EMAIL?: string;
}

interface OutgoingEmail {
  from: string;
  fromName: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}

type SendResult = { ok: true } | { ok: false; error: string };

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export const onRequestPost: PagesFunction<Env> = async (context) => {
    const { request, env } = context;
    const limited = rateLimit(request, 5, 15 * 60 * 1000);
    if (limited) return limited;

    let isLocalhost = false;
    try {
        const formData = await request.formData();
        const referer = request.headers.get('Referer') || 'none';
        const hostname = new URL(request.url).hostname;
        isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
        const bypassTurnstile =
            (env.TURNSTILE_BYPASS_LOCALHOST === 'true' || env.TURNSTILE_BYPASS_LOCALHOST === '1') &&
            isLocalhost;
        const bypassFlag = env.EMAIL_BYPASS_LOCALHOST ?? env.MAILJET_BYPASS_LOCALHOST;
        const bypassEmail = (bypassFlag === 'true' || bypassFlag === '1') && isLocalhost;

        const formDataJson: Record<string, any> = {};
        formData.forEach((value, key) => {
            formDataJson[key] = value;
        });

        const submittedEmail = String(formDataJson.email || '').trim();
        const replyTo = EMAIL_RE.test(submittedEmail) ? submittedEmail : undefined;
        const turnstileToken = formData.get('cf-turnstile-response');

        if (!turnstileToken && !bypassTurnstile) {
            console.error('Turnstile token is null or undefined');
            return new Response(
                JSON.stringify({ error: 'Turnstile token is missing' }),
                {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' }
                }
            );
        }

        if (!bypassTurnstile && !env.TURNSTILE_SECRET_KEY) {
            console.error('TURNSTILE_SECRET_KEY is not configured');
            return new Response(
                JSON.stringify({ error: 'Turnstile is not configured' }),
                {
                    status: 500,
                    headers: { 'Content-Type': 'application/json' }
                }
            );
        }

        if (bypassEmail) {
            if (referer === 'none') {
                return new Response(
                    JSON.stringify({ success: true, message: 'Message received (email bypassed on localhost)' }),
                    {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' }
                    }
                );
            } else {
                const successReferer = referer.replace('/contact/', '/success/contact/');
                return new Response(null, {
                    status: 302,
                    headers: { 'Location': successReferer }
                });
            }
        }

        const isTurnstileValid = bypassTurnstile
            ? true
            : await validateTurnstileToken(
                turnstileToken as string,
                env.TURNSTILE_SECRET_KEY!
            );

        if (!isTurnstileValid) {
            console.log('Invalid Turnstile token');
            return new Response(
                JSON.stringify({ error: 'Invalid Turnstile token' }),
                {
                    status: 400,
                    headers: { 'Content-Type': 'application/json' }
                }
            );
        }

        const emailSubject = String(formDataJson.email_subject || 'New Contact Form Submission');

        let emailText = '\n';
        let emailHtml = '<br>';

        for (const [key, value] of formData.entries()) {
            if (key !== 'cf-turnstile-response') {
                emailText += `${key}: ${value}\n`;
                emailHtml += `<p>${escapeHtml(key)}: ${escapeHtml(String(value))}</p>`;
            }
        }

        const toEmail = env.CONTACT_TO_EMAIL || env.MAILJET_TO_EMAIL;
        if (!toEmail) {
            console.error('Contact recipient is not configured (set CONTACT_TO_EMAIL)');
            return new Response(
                JSON.stringify({ success: false, error: 'Email delivery is not configured' }),
                {
                    status: 500,
                    headers: { 'Content-Type': 'application/json' }
                }
            );
        }

        const sendResult = await deliver(env, {
            from: env.CONTACT_FROM_EMAIL || '',
            fromName: env.CONTACT_FROM_NAME || 'Contact Form',
            to: toEmail,
            replyTo,
            subject: emailSubject,
            text: emailText,
            html: emailHtml,
        });

        if (sendResult.ok) {
            if (referer === 'none') {
                return new Response(
                    JSON.stringify({ success: true, message: 'Message received' }),
                    {
                        status: 200,
                        headers: { 'Content-Type': 'application/json' }
                    }
                );
            } else {
                console.log('referer', referer);
                const successReferer = referer.replace('/contact/', '/success/contact/');
                return new Response(null, {
                    status: 302,
                    headers: { 'Location': successReferer }
                });
            }
        } else {
            const errorText = sendResult.error;
            console.error('Email sending failed:', errorText);
            return new Response(
                JSON.stringify({
                    success: false,
                    error: 'Failed to send message',
                    ...(isLocalhost ? { detail: errorText } : {})
                }),
                {
                    status: 500,
                    headers: { 'Content-Type': 'application/json' }
                }
            );
        }
    } catch (error) {
        console.error('Error in POST handler:', error);
        const detail =
            error instanceof Error
                ? (error.stack || error.message)
                : String(error);
        return new Response(
            JSON.stringify({
                success: false,
                error: 'Internal server error',
                ...(isLocalhost ? { detail } : {})
            }),
            {
                status: 500,
                headers: { 'Content-Type': 'application/json' }
            }
        );
    }
};

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

async function deliver(env: Env, email: OutgoingEmail): Promise<SendResult> {
    const usesCloudflare = Boolean(env.EMAIL || (env.CF_ACCOUNT_ID && env.CF_EMAIL_API_TOKEN));
    if (usesCloudflare && !email.from) {
        return { ok: false, error: 'CONTACT_FROM_EMAIL is not configured' };
    }
    if (env.EMAIL) return sendViaBinding(env.EMAIL, email);
    if (env.CF_ACCOUNT_ID && env.CF_EMAIL_API_TOKEN) {
        return sendViaCloudflareApi(env.CF_ACCOUNT_ID, env.CF_EMAIL_API_TOKEN, email);
    }
    if (env.MAILJET_API_KEY && env.MAILJET_API_SECRET) {
        return sendViaMailjet(env.MAILJET_API_KEY, env.MAILJET_API_SECRET, email);
    }
    return {
        ok: false,
        error: 'No email provider configured (set CF_ACCOUNT_ID + CF_EMAIL_API_TOKEN, an EMAIL binding, or Mailjet keys)',
    };
}

async function sendViaBinding(binding: SendEmailBinding, email: OutgoingEmail): Promise<SendResult> {
    try {
        await binding.send({
            from: { email: email.from, name: email.fromName },
            to: email.to,
            subject: email.subject,
            text: email.text,
            html: email.html,
            ...(email.replyTo ? { replyTo: email.replyTo } : {}),
        });
        return { ok: true };
    } catch (error: any) {
        return { ok: false, error: `${error?.code || error?.name || 'Error'}: ${error?.message || String(error)}` };
    }
}

async function sendViaCloudflareApi(accountId: string, apiToken: string, email: OutgoingEmail): Promise<SendResult> {
    const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiToken}`,
            },
            body: JSON.stringify({
                from: { address: email.from, name: email.fromName },
                to: email.to,
                subject: email.subject,
                text: email.text,
                html: email.html,
                ...(email.replyTo ? { reply_to: email.replyTo } : {}),
            }),
        }
    );
    const body: any = await response.json().catch(() => null);
    if (response.ok && body?.success) return { ok: true };
    const errors = body?.errors?.map((e: any) => `${e.code} ${e.message}`).join('; ');
    return { ok: false, error: `HTTP ${response.status}: ${errors || 'unknown error'}` };
}

async function sendViaMailjet(apiKey: string, apiSecret: string, email: OutgoingEmail): Promise<SendResult> {
    const response = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': `Basic ${btoa(`${apiKey}:${apiSecret}`)}`,
        },
        body: JSON.stringify({
            Messages: [
                {
                    From: { Email: email.from || 'cloud@hozt.com', Name: email.fromName },
                    To: [{ Email: email.to, Name: 'Recipient' }],
                    ReplyTo: { Email: email.replyTo || email.to },
                    Subject: email.subject,
                    TextPart: email.text,
                    HTMLPart: email.html,
                },
            ],
        }),
    });
    if (response.ok) return { ok: true };
    return { ok: false, error: `HTTP ${response.status}: ${await response.text()}` };
}

async function validateTurnstileToken(token: string, secretKey: string) {
    try {
        const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams({
                secret: secretKey,
                response: token,
            }),
        });

        if (!response.ok) {
            const errorText = await response.text();
            console.error('Error validating Turnstile token:', errorText);
            return false;
        }

        const data = await response.json();
        return (data as any).success;
    } catch (error) {
        console.error('Error in validateTurnstileToken:', error);
        return false;
    }
}
