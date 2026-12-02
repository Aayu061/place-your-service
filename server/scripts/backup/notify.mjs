// Optional failure email through the existing Gmail SMTP settings (GMAIL_USER / GMAIL_APP_PASSWORD) to
// BACKUP_NOTIFICATION_EMAIL. The message names the failed stage only: no connection strings, keys or data.
// A failing email never hides the backup failure (the run still exits non-zero; GitHub also emails the owner).
import nodemailer from 'nodemailer';
import { scrub } from './log.mjs';

export async function notifyFailure({ to, gmailUser, gmailPassword }, { stage, message, label, createTransport = nodemailer.createTransport }) {
  if (!to || !gmailUser || !gmailPassword) return { sent: false, reason: 'not configured' };
  try {
    const t = createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: gmailUser, pass: gmailPassword } });
    await t.sendMail({
      from: `${label} backups <${gmailUser}>`,
      to,
      subject: `[${label}] Nightly backup FAILED at "${stage}"`,
      text: `The nightly ${label} database backup failed.\n\nStage: ${stage}\nReason: ${scrub(message).slice(0, 300)}\n\nThe previous verified backups were NOT deleted. See the GitHub Actions run for details.`,
    });
    return { sent: true };
  } catch (err) {
    return { sent: false, reason: err instanceof Error ? err.name : 'error' };
  }
}
