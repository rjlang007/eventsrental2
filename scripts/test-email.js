require('dotenv').config();

const recipient = process.argv[2];
if (!recipient) {
  console.error('Usage: npm run email:test -- recipient@example.com');
  process.exit(1);
}

const { sendEmail, verifySmtpConfig } = require('../services/notify');

(async () => {
  const status = await verifySmtpConfig();
  if (!status.ok) {
    console.error(`Email test stopped: ${status.error || 'No email provider is configured.'}`);
    process.exit(1);
  }

  const result = await sendEmail(
    recipient,
    'Test email - Backyard Event Rentals',
    'SMTP is configured and working for Backyard Event Rentals.'
  );
  if (!result.sent) {
    console.error(`Email test failed: ${result.error || result.skipped || 'unknown error'}`);
    process.exit(1);
  }
  console.log(`Test email sent to ${recipient}.`);
})().catch((error) => {
  console.error(`Email test failed: ${error.message}`);
  process.exit(1);
});