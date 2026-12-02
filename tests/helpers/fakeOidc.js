// Test utility: a local stand-in for Google's OAuth token endpoint and OpenID userinfo endpoint.
// Code "code-<key>" exchanges for token "tok-<key>", whose userinfo is users[<key>].
const http = require('node:http');

async function startFakeOidc(users) {
  const tokenRequests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url, 'http://fake');
    const json = (status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (req.method === 'POST' && url.pathname === '/token') {
      const f = Object.fromEntries(new URLSearchParams(body));
      tokenRequests.push(f);
      const key = /^code-(\w+)$/.exec(f.code || '');
      if (f.grant_type !== 'authorization_code' || !key || !users[key[1]]) return json(400, { error: 'invalid_grant' });
      return json(200, { access_token: `tok-${key[1]}`, expires_in: 3599, token_type: 'Bearer', scope: 'openid email profile' });
    }
    if (req.method === 'GET' && url.pathname === '/userinfo') {
      const key = /^Bearer tok-(\w+)$/.exec(req.headers.authorization || '');
      if (!key || !users[key[1]]) return json(401, { error: 'invalid_token' });
      return json(200, users[key[1]]);
    }
    json(404, { error: 'not_found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    endpoints: { auth: 'https://accounts.example/auth', token: `${base}/token`, userinfo: `${base}/userinfo` },
    tokenRequests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

module.exports = { startFakeOidc };
