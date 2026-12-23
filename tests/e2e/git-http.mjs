// 需要 Basic 认证的本地 git smart HTTP 服务（git http-backend），仅监听 127.0.0.1。
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

/** root 下的裸仓库以 /<目录名> 提供；check(user, password) 决定是否放行。 */
export async function startGitHttp(root, check) {
  const backend = path.join(execFileSync('git', ['--exec-path']).toString().trim(), 'git-http-backend');
  const state = { denied: 0, served: 0 };
  const server = http.createServer((req, res) => {
    const [user = '', ...rest] = Buffer.from((req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString().split(':');
    if (!req.headers.authorization || !check(user, rest.join(':'))) {
      if (req.headers.authorization) state.denied++;
      res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
      return;
    }
    state.served++;
    const url = new URL(req.url, 'http://x');
    const p = spawn(backend, [], {
      env: {
        ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: user, PATH_INFO: decodeURIComponent(url.pathname), QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method, CONTENT_TYPE: req.headers['content-type'] ?? '', CONTENT_LENGTH: req.headers['content-length'] ?? '',
        HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    p.stdin.on('error', () => {});
    req.pipe(p.stdin);
    let head = Buffer.alloc(0);
    let sent = false;
    p.stdout.on('data', (d) => {
      if (sent) return void res.write(d);
      head = Buffer.concat([head, d]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers = Object.fromEntries(head.subarray(0, end).toString().split('\r\n').map((l) => [l.slice(0, l.indexOf(':')).toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
      res.writeHead(parseInt(headers.status ?? '200', 10), headers);
      sent = true;
      res.write(head.subarray(end + 4));
    });
    p.on('close', () => res.end());
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, state, stop: () => (server.closeAllConnections(), server.close()) };
}
