// Verifies SMTP connectivity + auth WITHOUT sending an email.
// Mirrors EmailService's transport (incl. family:4 IPv4 pin).
//   node scripts/verify-smtp.mjs   (run from backend/)
import { config } from 'dotenv';
import { fileURLToPath } from 'node:url';
import nodemailer from 'nodemailer';

config({ path: fileURLToPath(new URL('../.env', import.meta.url)) });

const host = process.env.EMAIL_SMTP_HOST;
const port = Number(process.env.EMAIL_SMTP_PORT);
const secure = process.env.EMAIL_SMTP_SECURE === 'true';

const transporter = nodemailer.createTransport({
  host,
  port,
  secure,
  auth: { user: process.env.EMAIL_SMTP_USER, pass: process.env.EMAIL_SMTP_PASS },
  family: 4,
});

console.log(`Verifying ${host}:${port} secure=${secure} family=4 user=${process.env.EMAIL_SMTP_USER} ...`);
try {
  await transporter.verify();
  console.log('SMTP_VERIFY=OK — connection + login succeeded, ready to send.');
} catch (e) {
  console.log('SMTP_VERIFY=FAIL:', e.message);
} finally {
  transporter.close();
}
