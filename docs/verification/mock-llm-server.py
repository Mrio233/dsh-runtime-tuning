#!/usr/bin/env python3
import json, re, time, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOG = '/tmp/mock-llm-requests.jsonl'
SCENARIO_RE = re.compile(r'__SCENARIO__:([A-Za-z0-9_]+)')
counts = {}
lock = threading.Lock()

def log(entry):
    with open(LOG, 'a', encoding='utf-8') as f:
        f.write(json.dumps(entry, ensure_ascii=False) + '\n')

def scenario_of(raw):
    m = SCENARIO_RE.search(raw.decode('utf-8', 'replace'))
    return m.group(1) if m else 'default'

def attempt_for(key):
    with lock:
        counts[key] = counts.get(key, 0) + 1
        return counts[key]

def sse(handler, events):
    handler.send_response(200)
    handler.send_header('Content-Type', 'text/event-stream; charset=utf-8')
    handler.send_header('Cache-Control', 'no-cache')
    handler.send_header('Connection', 'close')
    handler.end_headers()
    for ev in events:
        if isinstance(ev, tuple):
            name, data = ev
            chunk = f'event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n'
        else:
            chunk = f'data: {ev if isinstance(ev, str) else json.dumps(ev, ensure_ascii=False)}\n\n'
        handler.wfile.write(chunk.encode('utf-8'))
        handler.wfile.flush()

def json_response(handler, status, body):
    data = json.dumps(body, ensure_ascii=False).encode('utf-8')
    handler.send_response(status)
    handler.send_header('Content-Type', 'application/json')
    handler.send_header('Content-Length', str(len(data)))
    handler.send_header('Connection', 'close')
    handler.end_headers()
    handler.wfile.write(data)
    handler.wfile.flush()

def completion_chunks(text, model='mock-llm'):
    return [
        {'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': int(time.time()),
         'model': model, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': text}, 'finish_reason': None}]},
        {'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': int(time.time()),
         'model': model, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}],
         'usage': {'prompt_tokens': 20, 'completion_tokens': 10, 'total_tokens': 30}},
        '[DONE]',
    ]

def tool_call_chunks(command, model='mock-llm'):
    args = json.dumps({'command': command, 'description': 'mock overflow test tool'})
    return [
        {'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': int(time.time()),
         'model': model, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'tool_calls': [
             {'index': 0, 'id': 'call_mock_overflow_1', 'type': 'function',
              'function': {'name': 'bash', 'arguments': args}}]}, 'finish_reason': None}]},
        {'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': int(time.time()),
         'model': model, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'tool_calls'}],
         'usage': {'prompt_tokens': 40, 'completion_tokens': 20, 'total_tokens': 60}},
        '[DONE]',
    ]

def responses_events(text, model='mock-llm'):
    return [
        ('response.created', {'type': 'response.created', 'sequence_number': 0,
            'response': {'id': 'resp_mock', 'object': 'response', 'created_at': int(time.time()), 'status': 'in_progress',
                         'model': model, 'output': [], 'usage': None}}),
        ('response.output_text.delta', {'type': 'response.output_text.delta', 'sequence_number': 1,
            'item_id': 'msg_mock', 'output_index': 0, 'content_index': 0, 'delta': text}),
        ('response.output_item.done', {'type': 'response.output_item.done', 'sequence_number': 2,
            'output_index': 0, 'item': {'id': 'msg_mock', 'type': 'message', 'role': 'assistant', 'status': 'completed',
                                        'content': [{'type': 'output_text', 'text': text, 'annotations': []}]}}),
        ('response.completed', {'type': 'response.completed', 'sequence_number': 3,
            'response': {'id': 'resp_mock', 'object': 'response', 'created_at': int(time.time()), 'status': 'completed',
                         'model': model, 'output': [{'id': 'msg_mock', 'type': 'message', 'role': 'assistant', 'status': 'completed',
                                                     'content': [{'type': 'output_text', 'text': text, 'annotations': []}]}],
                         'usage': {'input_tokens': 20, 'output_tokens': 10, 'total_tokens': 30,
                                   'input_tokens_details': {'cached_tokens': 0}, 'output_tokens_details': {'reasoning_tokens': 0}}}}),
    ]

NORMAL_TEXT = 'Normal answer: upstream_error gateway_concurrency_limit PI_AI_ERROR {"error":{"code":"upstream_error"}} (just text, not an API error).'
OVERFLOW_MSG = "This model's maximum context length is 272000 tokens. However, you requested 280000 tokens in the messages."

class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        log({'ts': time.time(), 'method': 'GET', 'path': self.path})
        json_response(self, 404, {'error': {'message': 'not found', 'code': 'not_found'}})

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('Content-Length', '0')))
        raw_text = raw.decode('utf-8', 'replace')
        scenario = scenario_of(raw)
        path = self.path
        try:
            body = json.loads(raw_text)
        except Exception:
            body = {}
        model = body.get('model') or 'mock-llm'
        is_responses = path.rstrip('/').endswith('/responses')
        is_summary = 'CONTEXT CHECKPOINT COMPACTION' in raw_text
        is_overflow_step = scenario == 'overflow_recovery' and 'mock-overflow-tool' in raw_text and not is_summary

        if is_summary:
            attempt = attempt_for(('summary', scenario))
        elif is_overflow_step:
            attempt = attempt_for(('overflow_step', scenario))
        else:
            attempt = attempt_for((path, scenario))

        entry = {'ts': time.time(), 'method': 'POST', 'path': path, 'scenario': scenario,
                 'kind': 'summary' if is_summary else ('overflow_step' if is_overflow_step else 'normal'),
                 'attempt': attempt, 'model': model, 'stream': body.get('stream')}
        if is_summary:
            msgs = body.get('messages') or []
            last_user = ''
            for m in reversed(msgs):
                if m.get('role') == 'user':
                    c = m.get('content')
                    last_user = c if isinstance(c, str) else json.dumps(c, ensure_ascii=False)
                    break
            entry['summary'] = {
                'max_tokens': body.get('max_tokens'), 'max_completion_tokens': body.get('max_completion_tokens'),
                'reasoning_effort': body.get('reasoning_effort'),
                'enhanced': 'ADDITIONAL CHECKPOINT RETENTION REQUIREMENTS' in last_user,
                'message_count': len(msgs),
                'last_user_excerpt': last_user[-400:],
            }
        log(entry)

        if scenario == 'default':
            scenario = 'normal'

        if scenario == 'multi_retry':
            if attempt <= 4:
                sse(self, ['{"error":{"message":"gateway_concurrency_limit: multi retry test","type":"upstream_error","code":"gateway_concurrency_limit"}}', '[DONE]'])
            else:
                sse(self, completion_chunks(f'RECOVERED:multi_retry:attempt-{attempt}', model))
            return

        if is_summary:
            if scenario == 'overflow_recovery' and attempt == 1:
                json_response(self, 200, {'error': {'message': 'upstream_error: summary first attempt failed', 'type': 'upstream_error', 'code': 'upstream_error'}})
                return
            sse(self, completion_chunks('Checkpoint summary: the bash tool ran mock-overflow-tool successfully; the next step is to answer the final request.', model))
            return

        if is_overflow_step:
            if attempt == 1:
                json_response(self, 400, {'error': {'message': OVERFLOW_MSG, 'type': 'invalid_request_error', 'code': 'context_length_exceeded'}})
                return
            sse(self, completion_chunks(f'RECOVERED:{scenario}:final', model))
            return

        if scenario == 'overflow_recovery':
            sse(self, tool_call_chunks('echo mock-overflow-tool', model))
            return

        if is_responses:
            if scenario == 'resp_protocol' and attempt == 1:
                sse(self, [('error', {'type': 'error', 'code': 'gateway_concurrency_limit', 'message': 'upstream_error from protocol layer'})])
                return
            if scenario == 'resp_failed' and attempt == 1:
                sse(self, [('response.failed', {'type': 'response.failed', 'sequence_number': 0,
                    'response': {'id': 'resp_mock', 'object': 'response', 'created_at': int(time.time()), 'status': 'failed',
                                 'model': model, 'output': [], 'error': {'code': 'upstream_error', 'message': 'gateway_concurrency_limit'}}})])
                return
            if scenario == 'resp_200_json_error' and attempt == 1:
                json_response(self, 200, {'error': {'message': 'upstream_error nested in HTTP 200 JSON', 'type': 'upstream_error', 'code': 'gateway_concurrency_limit'}})
                return
            text = NORMAL_TEXT if scenario == 'normal' else f'RECOVERED:{scenario}:resp'
            sse(self, responses_events(text, model))
            return

        if scenario == 'unknown_code' and attempt == 1:
            json_response(self, 500, {'error': {'message': 'unexpected gateway failure', 'type': 'internal_error', 'code': 'SOMETHING_UNKNOWN_XYZ'}})
            return
        if scenario == 'upstream_error' and attempt == 1:
            sse(self, ['{"error":{"message":"upstream_error: upstream channel failed","type":"upstream_error","code":"upstream_error"}}', '[DONE]'])
            return
        if scenario == 'gateway_concurrency_limit' and attempt == 1:
            sse(self, ['{"error":{"message":"gateway_concurrency_limit","type":"upstream_error","code":"gateway_concurrency_limit"}}', '[DONE]'])
            return
        if scenario == 'pi_ai_error' and attempt == 1:
            sse(self, [('error', {'error': {'message': 'PI_AI_ERROR: adapter stream failed', 'type': 'pi_ai_error', 'code': 'PI_AI_ERROR'}})])
            return
        if scenario == 'protocol_error' and attempt == 1:
            json_response(self, 200, {'error': {'message': 'Error Code gateway_concurrency_limit: upstream_error in HTTP 200 JSON body', 'type': 'upstream_error', 'code': 'gateway_concurrency_limit'}})
            return
        if scenario == 'http_429' and attempt == 1:
            json_response(self, 429, {'error': {'message': 'rate limit exceeded', 'type': 'rate_limit_error', 'code': 'rate_limit_exceeded'}})
            return
        if scenario == 'empty_response' and attempt == 1:
            sse(self, completion_chunks('', model))
            return
        if scenario == 'truncated_stream' and attempt == 1:
            sse(self, [{'id': 'chatcmpl-mock', 'object': 'chat.completion.chunk', 'created': int(time.time()),
                        'model': model, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': 'partial before cut'}, 'finish_reason': None}]}])
            return
        text = NORMAL_TEXT if scenario == 'normal' else f'RECOVERED:{scenario}:completions'
        sse(self, completion_chunks(text, model))

if __name__ == '__main__':
    open(LOG, 'w').close()
    ThreadingHTTPServer(('127.0.0.1', 18991), Handler).serve_forever()