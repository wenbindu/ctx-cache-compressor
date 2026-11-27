#!/usr/bin/env python3
"""Exercise the real Go Context Diff API with synthetic, local fixture data."""
import argparse
import json
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--url', default='http://127.0.0.1:8013')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    records = [json.loads(line) for line in (root / 'testdata/context-diff/five-turns.jsonl').read_text().splitlines()]
    expected = {item['revision']: item['context'] for item in json.loads((root / 'testdata/context-diff/expected-contexts.json').read_text())}
    opener = build_opener(ProxyHandler({}))

    def api(method, path, body=None):
        request = Request(args.url.rstrip('/') + path, method=method,
                          data=None if body is None else json.dumps(body, ensure_ascii=False).encode(),
                          headers={'Content-Type': 'application/json'})
        with opener.open(request, timeout=20) as response:
            raw = response.read()
            return json.loads(raw) if raw else None

    created = api('POST', '/sessions', {'mode': 'context-diff'})
    sid, version = created['session_id'], created['context_version']
    try:
        for record in records:
            result = api('POST', f'/sessions/{sid}/context-turns', {
                'expected_version': version, 'completed': True, 'turn_id': record['turn_id'],
                'calls': [{'context': expected[call['revision']], 'output': call['output']} for call in record['calls']],
            })
            version = result['context_version']
            assert result['context'] == expected[result['revision']]
            print(f'[ OK ] 第 {record["turn_id"]} 轮已提交，输入版本 {result["revision"]}，完整输入一致。')
        for revision, original in expected.items():
            replayed = api('GET', f'/sessions/{sid}/context-revisions/{revision}')
            assert replayed['context'] == original, revision
        before = api('GET', f'/sessions/{sid}/context-turns')
        bad = {'schema': 'context-diff/v1', 'session_id': sid, 'turn_id': 6, 'calls': [{
            'revision': 7, 'kind': 'patch', 'diff_context': {'base_revision': 999, 'ops': []},
            'output': {'messages': [{'role': 'assistant', 'content': '不会被提交'}]},
        }]}
        try:
            api('POST', f'/sessions/{sid}/context-turns', {'expected_version': version, 'completed': True, 'record': bad})
            raise AssertionError('stale base was accepted')
        except HTTPError as error:
            assert error.code == 409, error.read().decode()
        assert api('GET', f'/sessions/{sid}/context-turns') == before
        print('[ OK ] 6 次历史请求全部精确回放；错误 patch 返回 409，版本、输入和记录保持不变。')
        print(json.dumps(before['metrics'], ensure_ascii=False, indent=2))
        print('[INFO] 上述为输入存储与本地计算指标，未调用模型，不代表模型 token 节省。')
    finally:
        api('DELETE', f'/sessions/{sid}')
        print('[INFO] 测试会话已清理。')


if __name__ == '__main__':
    try:
        main()
    except HTTPError as error:
        raise SystemExit(f'[FAIL] API 返回 HTTP {error.code}: {error.read().decode(errors="replace")}')
    except URLError as error:
        raise SystemExit(f'[FAIL] 无法连接 Go API: {error.reason}。请先执行 ./service.sh start，或用 --url 指定地址。')
    except AssertionError as error:
        raise SystemExit(f'[FAIL] 差分回放校验失败: {error or "输入、版本或记录与预期不一致"}')
