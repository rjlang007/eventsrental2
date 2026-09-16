// Directory: scripts/bootstrap-admin.js
//
// Creates (or resets the password of) the first admin account in one step,
// instead of the 3 separate manual commands (hash -> psql insert -> check
// it worked). Safe to re-run - it upserts on email, so running it again
// with the same email just resets that account's password.
//
// Usage (run from the project root, with the server NOT required to be
// running - this talks to Postgres directly):
//
//   node scripts/bootstrap-admin.js you@example.com yourpassword
//
// Or run it with no arguments and it will prompt you for both, so the
// password never ends up in your PowerShell command history:
//
//   node scripts/bootstrap-admin.js

require('dotenv').config();
const bcrypt = require('bcrypt');
const readline = require('readline');
const pool = require('../db/pool');

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (!hidden) {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
      return;
    }
    // Minimal masked-input handling so the password isn't echoed to the
    // terminal or saved in PowerShell's command history.
    const stdin = process.stdin;
    process.stdout.write(question);
    let input = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (char) => {
      char = char.toString();
      if (char === '\n' || char === '\r' || char === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        process.stdout.write('\n');
        rl.close();
        resolve(input.trim());
      } else if (char === '\u0003') {
        process.exit(1); // Ctrl+C
      } else if (char === '\u007f') {
        input = input.slice(0, -1); // backspace
      } else {
        input += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  let [, , email, password] = process.argv;

  if (!email) email = await ask('Admin email: ');
  if (!password) password = await ask('Admin password: ', { hidden: true });

  if (!email || !password) {
    console.error('Both email and password are required.');
    process.exitCode = 1;
    return;
  }
  if (password.length < 8) {
    console.error('Password should be at least 8 characters.');
    process.exitCode = 1;
    return;
  }

  const hash = await bcrypt.hash(password, 12);

  const { rows } = await pool.query(
    `INSERT INTO users (role, email, password_hash)
     VALUES ('admin', $1, $2)
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           role = 'admin',
           deleted_at = NULL
     RETURNING id, email, role, created_at`,
    [email, hash]
  );

  console.log('Admin account ready:', rows[0]);
  console.log('Log in at http://localhost:' + (process.env.PORT || 4001) + '/admin');
}

main()
  .catch((err) => {
    console.error('Failed to bootstrap admin account:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
