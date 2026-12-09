// Encrypts a page with a password and writes a locked index.html.
// Usage: node tools/lock.js <source.html> <output.html>   (password read from LOCK_PASSWORD env var)
// To get the source back: node tools/lock.js --unlock <locked.html> <source.html>
const fs = require('fs');
const { webcrypto: crypto } = require('crypto');
const ITER = 600000;

async function keyFrom(password, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
const b64 = u => Buffer.from(u).toString('base64');
const unb64 = s => new Uint8Array(Buffer.from(s, 'base64'));

(async () => {
  const password = process.env.LOCK_PASSWORD;
  if (!password) { console.error('Set LOCK_PASSWORD'); process.exit(1); }
  const args = process.argv.slice(2);
  if (args[0] === '--unlock') {
    const html = fs.readFileSync(args[1], 'utf8');
    const data = JSON.parse(html.match(/<script id="locked" type="application\/json">([^<]+)<\/script>/)[1]);
    const key = await keyFrom(password, unb64(data.salt));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(data.iv) }, key, unb64(data.ct));
    fs.writeFileSync(args[2], Buffer.from(plain));
    return console.log('Unlocked to ' + args[2]);
  }
  const [src, out] = args;
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await keyFrom(password, salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(fs.readFileSync(src, 'utf8')));
  const payload = JSON.stringify({ salt: b64(salt), iv: b64(iv), ct: b64(new Uint8Array(ct)), iter: ITER });
  const tpl = fs.readFileSync(__dirname + '/lock-template.html', 'utf8');
  fs.writeFileSync(out, tpl.replace('__PAYLOAD__', payload));
  console.log('Locked page written to ' + out);
})();
