"""端到端验证：真浏览器跑完整链路（示例 PDF → 切字 → 排版 → 出 PDF）。
运行：/Users/mac/.local/share/uv/tools/playwright/bin/python e2e.py
"""
import json, os, sys, threading, functools, http.server, socketserver, time
from playwright.sync_api import sync_playwright

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'public')
PORT = 8905
errors, checks = [], []

def check(name, ok, detail=''):
    checks.append((name, bool(ok), detail))
    print(('PASS ' if ok else 'FAIL ') + name + (('  ' + str(detail)) if detail else ''))

def serve():
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=ROOT)
    socketserver.TCPServer.allow_reuse_address = True
    httpd = socketserver.TCPServer(('127.0.0.1', PORT), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd

def main():
    httpd = serve()
    time.sleep(0.4)
    with sync_playwright() as p:
        br = p.chromium.launch(args=['--no-sandbox'])
        pg = br.new_page(viewport={'width': 1280, 'height': 900})
        pg.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
        pg.on('pageerror', lambda e: errors.append(str(e)))

        # 1) 自检：完整管线
        pg.goto(f'http://127.0.0.1:{PORT}/?selftest=1', wait_until='domcontentloaded')
        pg.wait_for_function('window.__selftest !== undefined', timeout=180000)
        st = pg.evaluate('window.__selftest')
        print('selftest =', json.dumps(st, ensure_ascii=False))
        check('自检流程无异常', st.get('ok'), st.get('error', ''))
        check('切出字数 > 10', (st.get('cells') or 0) > 10, st.get('cells'))
        check('产出 PDF > 20KB', (st.get('bytes') or 0) > 20000, st.get('bytes'))

        # 2) 界面链路：载入示例 → 预览出图
        pg.goto(f'http://127.0.0.1:{PORT}/', wait_until='domcontentloaded')
        pg.click('#sample')
        pg.wait_for_function("document.getElementById('fileinfo').textContent.includes('页') && !document.getElementById('preview').disabled",
                             timeout=60000)
        check('示例载入后可预览', True, pg.text_content('#fileinfo').strip())
        check('每页字数文案正确', '字／页' in pg.text_content('#f-per'),
              pg.text_content('#f-per').strip())

        pg.click('#preview')
        pg.wait_for_selector('#view img', timeout=180000)
        pg.wait_for_function("document.querySelector('#view img').naturalWidth > 300", timeout=60000)
        w = pg.evaluate("document.querySelector('#view img').naturalWidth")
        check('预览图已渲染', w > 300, f'{w}px')

        pg.screenshot(path=os.path.join(os.path.dirname(ROOT), 'e2e-shot.png'), full_page=True)

        # 3) 生成整册
        pg.click('#gen')
        pg.wait_for_selector('#dlbox a.dl', timeout=300000)
        txt = pg.text_content('#dlbox a.dl')
        href = pg.get_attribute('#dlbox a.dl', 'href')
        check('生成并给出下载链接', bool(href) and 'pdf' in (pg.get_attribute('#dlbox a.dl','download') or '').lower(), txt.strip())

        br.close()
    httpd.shutdown()

    real_errors = [e for e in errors if 'favicon' not in e.lower()]
    check('无 JS 报错', not real_errors, real_errors[:3])

    ok = sum(1 for _, o, _ in checks if o)
    lines = [f'{"PASS" if o else "FAIL"}\t{n}\t{d}' for n, o, d in checks]
    lines.append(f'\n{ok}/{len(checks)} passed')
    open(os.path.join(os.path.dirname(ROOT), 'e2e-report.txt'), 'w').write('\n'.join(lines))
    print(f'\n{ok}/{len(checks)} passed')
    sys.exit(0 if ok == len(checks) else 1)

main()
