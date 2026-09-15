const fs = require('fs');
const path = require('path');

test('customer admin phone button starts hidden until help is needed', () => {
  const html = fs.readFileSync(path.join(__dirname, '../../public/index.html'), 'utf8');
  expect(html).toContain('id="call-admin-toggle"');
  expect(html).toContain('class="call-admin-toggle phone-action-link hidden"');
});
