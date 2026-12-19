// Local test only: one origin for the webmail and Stalwart's JMAP, as https would give on Alf.
// Bulwark's CSP lets the browser reach JMAP over https or its own origin, so on plain
// http://localhost the JMAP paths have to come from the webmail's address.
const http = require('node:http');
const to = (host, port) => (req, res) => {
  const up = http.request({ host, port, path: req.url, method: req.method, headers: req.headers }, (r) => {
    res.writeHead(r.statusCode, r.headers);
    r.pipe(res);
  });
  up.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(up);
};
const stalwart = to('stalwart', 8080), webmail = to('webmail', 3000);
http.createServer((req, res) => (/^\/(jmap|\.well-known\/jmap)/.test(req.url) ? stalwart : webmail)(req, res)).listen(80);
