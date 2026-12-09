"""Isolated stdio MCP server bridge for agy Live classroom tools.

Spawned by agy CLI from its private profile. Forwards only structured MCP tool
calls to the local authenticated loopback server owned by AgyLiveConnection.
"""

import json
import socket
import sys


TOOL_SOCKET_TIMEOUT = 150
MAX_RESPONSE_BYTES = 1_048_576


def _send(message):
    sys.stdout.write(json.dumps(message, ensure_ascii=False) + '\n')
    sys.stdout.flush()


def _call_backend(auth, name, arguments, call_id):
    payload = {
        'token': auth['token'],
        'tool': name,
        'arguments': arguments,
        'call_id': str(call_id),
    }
    with socket.create_connection(('127.0.0.1', auth['port']), timeout=TOOL_SOCKET_TIMEOUT) as conn:
        conn.settimeout(TOOL_SOCKET_TIMEOUT)
        conn.sendall(json.dumps(payload, ensure_ascii=False).encode('utf-8') + b'\n')
        with conn.makefile('rb') as stream:
            raw = stream.readline(MAX_RESPONSE_BYTES)
    if not raw:
        return False, {'committed': False, 'reason': '課堂工具暫時無法連線，請稍後再試。'}
    response = json.loads(raw.decode('utf-8'))
    if not isinstance(response, dict):
        return False, {'committed': False, 'reason': '課堂工具回傳格式異常。'}
    return bool(response.get('ok')), response.get('data', {})


def main():
    for stream in (sys.stdin, sys.stdout):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8', errors='replace')
    config_path, = sys.argv[1:]
    with open(config_path, encoding='utf-8') as source:
        auth = json.load(source)
    tools = auth.get('tools', [])
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            continue
        if not isinstance(message, dict):
            continue
        req_id = message.get('id')
        method = message.get('method', '')
        params = message.get('params') or {}
        if method == 'initialize':
            if req_id is None:
                continue
            version = params.get('protocolVersion') if isinstance(params, dict) else None
            _send({
                'jsonrpc': '2.0',
                'id': req_id,
                'result': {
                    'protocolVersion': version if isinstance(version, str) and version else '2024-11-05',
                    'capabilities': {'tools': {}},
                    'serverInfo': {'name': 'classroom', 'version': '0.2'},
                },
            })
        elif method in ('notifications/initialized', 'notifications/cancelled'):
            continue
        elif method == 'ping':
            if req_id is not None:
                _send({'jsonrpc': '2.0', 'id': req_id, 'result': {}})
        elif method == 'tools/list':
            if req_id is None:
                continue
            _send({'jsonrpc': '2.0', 'id': req_id, 'result': {'tools': tools}})
        elif method == 'tools/call':
            if req_id is None:
                continue
            name = params.get('name', '') if isinstance(params, dict) else ''
            raw_arguments = params.get('arguments') if isinstance(params, dict) else None
            arguments = {} if raw_arguments is None else raw_arguments
            if not isinstance(arguments, dict):
                ok = False
                data = {'committed': False, 'reason': '工具參數必須為 JSON 物件。'}
            else:
                try:
                    ok, data = _call_backend(auth, name, arguments, req_id)
                except (OSError, ValueError, TypeError, TimeoutError):
                    ok = False
                    data = {'committed': False, 'reason': '課堂工具連線逾時或已中斷，請稍後再試。'}
            text = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)
            _send({
                'jsonrpc': '2.0',
                'id': req_id,
                'result': {
                    'content': [{'type': 'text', 'text': text}],
                    'isError': not ok,
                },
            })
        elif req_id is not None:
            _send({
                'jsonrpc': '2.0',
                'id': req_id,
                'error': {'code': -32601, 'message': f'Unsupported method: {method}'},
            })


if __name__ == '__main__':
    try:
        main()
    except (KeyboardInterrupt, BrokenPipeError):
        pass
