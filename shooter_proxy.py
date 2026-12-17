"""اجرای سرور بازی شوتر (Node) کنار ربات و رساندن درخواست‌های /shooter به آن."""
import asyncio
import logging
import os
import shutil

import tornado.httpclient
import tornado.web
import tornado.websocket

logger = logging.getLogger(__name__)
PORT = 3001
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shooter')


async def run_game_server():
    """سرور Node را بالا نگه می‌دارد؛ اگر بسته شد دوباره اجرایش می‌کند."""
    node = shutil.which('node')
    if not node:
        logger.warning('Node.js not found, shooter game is disabled')
        return
    # توکن و رمزهای ربات داده نمی‌شوند؛ فقط متغیرهایی که Node و npm لازم دارند
    env = {k: v for k, v in os.environ.items()
           if k in ('PATH', 'HOME') or k.lower().startswith(('npm_config_', 'node_')) or k.lower().endswith('_proxy')}
    while True:
        # اگر پکیج‌ها موقع build نصب نشده باشند، همین‌جا نصب می‌شوند
        if not os.path.isdir(os.path.join(ROOT, 'node_modules', 'socket.io')):
            npm = shutil.which('npm')
            if not npm:
                logger.error('npm not found, cannot install shooter packages')
                return
            logger.info('Installing shooter packages...')
            install = await asyncio.create_subprocess_exec(npm, 'install', '--omit=dev', cwd=ROOT, env=env)
            if await install.wait() != 0:
                logger.error('npm install failed, retrying in 30s')
                await asyncio.sleep(30)
                continue
        proc = await asyncio.create_subprocess_exec(
            node, 'server.js', cwd=ROOT,
            # فقط متغیرهای لازم: توکن و رمزهای ربات به این پردازه داده نمی‌شوند
            env={**env, 'PORT': str(PORT), 'HOST': '127.0.0.1'},
        )
        try:
            await proc.wait()
        finally:
            if proc.returncode is None:
                proc.terminate()
        logger.error('Shooter server exited with %s, restarting', proc.returncode)
        await asyncio.sleep(3)


class PageHandler(tornado.web.RequestHandler):
    async def get(self):
        path = self.request.path
        if path == '/shooter':
            path = '/shooter/'
        upstream = '/' if path == '/shooter/' else path
        try:
            res = await tornado.httpclient.AsyncHTTPClient().fetch(f'http://127.0.0.1:{PORT}{upstream}')
        except Exception as e:
            logger.error('Shooter proxy error: %s', e)
            self.set_status(503)
            self.set_header('Content-Type', 'text/html; charset=utf-8')
            self.write('<meta http-equiv="refresh" content="5"><p dir="rtl">بازی در حال آماده شدن است...</p>')
            return
        self.set_header('Content-Type', res.headers.get('Content-Type', 'text/html'))
        self.set_header('Cache-Control', 'no-cache')
        self.write(res.body)


class SocketHandler(tornado.websocket.WebSocketHandler):
    upstream = None

    async def open(self):
        url = f'ws://127.0.0.1:{PORT}{self.request.uri}'
        try:
            self.upstream = await tornado.websocket.websocket_connect(url, on_message_callback=self.forward)
        except Exception as e:
            logger.error('Shooter socket error: %s', e)
            self.close()

    def forward(self, message):
        if message is None:
            self.close()
            return
        try:
            self.write_message(message, binary=isinstance(message, bytes))
        except tornado.websocket.WebSocketClosedError:
            pass

    def on_message(self, message):
        if self.upstream:
            try:
                self.upstream.write_message(message, binary=isinstance(message, bytes))
            except tornado.websocket.WebSocketClosedError:
                self.close()

    def on_close(self):
        if self.upstream:
            self.upstream.close()


routes = [
    (r'/shooter/socket\.io/', SocketHandler),
    (r'/shooter/socket\.io/socket\.io\.js', PageHandler),
    (r'/shooter/?', PageHandler),
]
