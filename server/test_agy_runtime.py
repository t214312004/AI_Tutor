import asyncio
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock

from .agy_runtime import AgyLiveRuntime
from .agy_voice import AgyAudioEvent, MIC_FRAME_BYTES
from .tutor import TutorSession


class TestAgyRuntime(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        root = root / '..' / root.name
        self.events, self.records, self.peers = [], [], []
        self.observer = type('Observer', (), {'workspace': root, 'vision_only': True,
            'turn': AsyncMock(return_value='相片上的唯一代號 A19'), 'close': AsyncMock()})()

        async def emit(event):
            self.events.append(event)

        def connect(generation, rules, _hook, *, on_mcp_tool, mcp_tools):
            class Peer:
                conversation = '72482e65-c35f-4baa-b8dd-a90b6a3fd55e'

                def __init__(self):
                    self.media = asyncio.Queue()
                    self.bridge = self
                    self.sent = []
                    self.closed = False
                    self.write = AsyncMock()
                    self.on_mcp_tool = on_mcp_tool
                    self.mcp_tools = list(mcp_tools)

                async def start(self):
                    pass

                async def close(self):
                    self.closed = True

                async def receive(self):
                    return await self.media.get()

                def feed_microphone(self, data, *, generation):
                    self.sent.append((data, generation))

                def clear_microphone(self, *, generation):
                    self.sent.clear()

            peer = Peer()
            self.peers.append(peer)
            return peer

        session = TutorSession('synthetic', 2, basic_workflow=True, input_speaker='student')
        self.runtime = AgyLiveRuntime(session, self.observer, emit,
            lambda kind, data: self.records.append((kind, data)), connection_factory=connect)
        self.addAsyncCleanup(self.runtime.close)
        await self.runtime.connect_voice('first')
        await asyncio.sleep(0)

    async def test_queued_text_expires_even_after_switching_back(self):
        self.runtime.accept_text('舊的文字')
        await self.runtime.interaction_control('unchanged', 'parent')
        await self.runtime.interaction_control('unchanged', 'student')
        await asyncio.gather(*self.runtime.voice_tasks)
        self.assertFalse(self.runtime.session.heard_history)

    async def test_typed_parent_request_cannot_be_relabelled_as_student_evidence(self):
        peer = self.peers[0]
        schema = next(t['inputSchema'] for t in peer.mcp_tools if t['name'] == 'record_learning_attempt')
        self.assertIn('verified_text_input.text', schema['properties']['response']['description'])
        self.runtime.session.input_speaker = 'parent'
        await self.runtime.send_text(peer, '今天要先寫英文')
        self.assertIn('"speaker": "parent"', peer.write.call_args.args[0])
        self.assertEqual(self.runtime.current_verified_input()['speaker'], 'parent')
        self.runtime.session.input_speaker = 'student'
        self.assertIsNone(self.runtime.current_verified_input())

    async def test_unsent_and_retired_text_is_never_current_input(self):
        peer = self.peers[0]
        async def fail_write(_):
            self.assertIsNone(self.runtime.current_verified_input())
            raise OSError('synthetic')
        peer.write.side_effect = fail_write
        await self.runtime.send_text(peer, '未送達')
        self.assertFalse(self.runtime.session.heard_history)
        peer.write.side_effect = None
        await self.runtime.send_text(peer, '舊問題')
        await self.runtime.connect_voice('next')
        self.assertEqual(self.runtime.context()['current_utterance'], '')
        self.assertIsNone(self.runtime.current_verified_input())

    async def test_speaker_change_during_send_keeps_original_attribution(self):
        peer = self.peers[0]
        await self.runtime.interaction_control('unchanged', 'parent')

        async def switch_speaker(_message):
            await self.runtime.interaction_control('unchanged', 'student')

        peer.write.side_effect = switch_speaker
        await self.runtime.send_text(peer, '家長打字')
        self.assertEqual(self.runtime.session.native_history[-1]['speaker'], 'parent')
        self.assertIsNone(self.runtime.current_verified_input())
        self.assertEqual(self.runtime.context()['current_utterance'], '')
        await self.runtime.close()
        summary = next(data for kind, data in self.records if kind == 'learning_summary')
        self.assertEqual(summary['student_questions'], [])

    async def test_old_media_is_revoked_and_restart_keeps_mic_setting(self):
        self.runtime.set_mic(True)
        self.runtime.accept_media(bytes(MIC_FRAME_BYTES), 'first')
        self.runtime.accept_media(bytes(MIC_FRAME_BYTES), 'wrong')
        self.assertEqual(len(self.peers[0].sent), 1)
        self.peers[0].media.put_nowait(AgyAudioEvent('audio', 1, b'\x01\x00'))
        await asyncio.sleep(0)
        self.assertTrue(any(e['type'] == 'agy_pcm' and e['rtc_id'] == 'first' for e in self.events))
        self.runtime.set_mic(False)
        await self.runtime.interrupt()
        self.assertTrue(self.peers[0].closed)
        await self.runtime.connect_voice('second')
        await asyncio.sleep(0)
        self.runtime.accept_media(bytes(MIC_FRAME_BYTES), 'first')
        self.runtime.accept_media(bytes(MIC_FRAME_BYTES), 'second')
        self.assertEqual(self.peers[1].sent, [])
        self.assertFalse(self.runtime.mic_enabled)

    async def test_photo_uses_hook_and_board_waits_for_user_confirmation(self):
        peer = self.peers[0]
        self.runtime.accept_frame('data:image/jpeg;base64,/9j/c3ludGhldGlj')
        await self.runtime.observations.task
        await self.runtime.photo_update_task
        self.assertFalse(any(e['type'] == 'agy_pcm' for e in self.events))
        peer.write.assert_not_called()
        photo = self.runtime.context()['photo']
        first_hook = await self.runtime.handle_hook(peer, 0)
        self.assertIn(photo['ref'], first_hook)
        self.assertNotIn('A19', first_hook)
        ok_read, read_result = await self.runtime.handle_mcp_tool(peer, 'get_photo_observation', {'ref': photo['ref']})
        self.assertTrue(ok_read)
        self.assertIn('A19', json.dumps(read_result, ensure_ascii=False))
        ok_missing, missing = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {'photo_ref': '', 'lines': ['2 + 3 = 5']})
        self.assertFalse(ok_missing)
        self.assertIn('請提供本次核對的照片索引', missing['message'])
        self.assertIsNone(self.runtime.pending_tool)
        ok_board, board_res = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {'photo_ref': photo['ref'], 'lines': ['2 + 3 = 5']})
        self.assertTrue(ok_board)
        self.assertIn('等待使用者', board_res['message'])
        self.assertFalse(any(e['type'] == 'board' for e in self.events))
        proposal = next(e['id'] for e in self.events if e['type'] == 'agy_classroom_proposal')
        await self.runtime.confirm_tool(proposal, True)
        await self.runtime.confirm_tool(proposal, True)
        self.assertEqual(sum(e['type'] == 'board' for e in self.events), 1)
        receipt_hook = await self.runtime.handle_hook(peer, 0)
        self.assertIn('已由使用者確認', receipt_hook)
        self.assertNotIn('A19', receipt_hook)
        unrelated_ok, unrelated = await self.runtime.handle_mcp_tool(
            peer, 'update_whiteboard', {'lines': ['下一個問題：3 + 4 = 7']},
        )
        self.assertTrue(unrelated_ok)
        self.assertTrue(unrelated['pending_confirmation'])

    async def test_withdrawn_photo_does_not_reappear_in_mcp_result(self):
        peer = self.peers[0]
        self.runtime.accept_frame('data:image/jpeg;base64,/9j/c3ludGhldGlj')
        await self.runtime.observations.task
        photo = self.runtime.context()['photo']
        ok_read, read_result = await self.runtime.handle_mcp_tool(peer, 'get_photo_observation', {'ref': photo['ref']})
        self.assertTrue(ok_read)
        self.assertIn('A19', json.dumps(read_result, ensure_ascii=False))
        self.runtime.set_camera(False)
        ok_board, res = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {'photo_ref': photo['ref'], 'lines': ['2 + 3 = 5']})
        self.assertFalse(ok_board)
        self.assertNotIn('A19', json.dumps(res, ensure_ascii=False))
        self.assertIsNone(self.runtime.pending_tool)

    async def test_homework_edit_uses_confirmation_and_no_inferred_completion(self):
        peer = self.peers[0]
        await self.runtime.handle_hook(peer, 0)
        ok, _ = await self.runtime.handle_mcp_tool(peer, 'update_homework_plan', {
            'tasks': [{'id': 'math', 'title': '數學習作第 10 頁'}],
        })
        self.assertTrue(ok)
        self.assertEqual(self.runtime.session.tasks, [])
        proposal = next(e for e in self.events if e['type'] == 'agy_classroom_proposal')
        await self.runtime.confirm_tool(proposal['id'], True)
        self.assertFalse(self.runtime.session.plan_confirmed)
        self.assertEqual(self.runtime.session.tasks[0]['status'], 'todo')

    async def test_mcp_tools_support_inspect_photo_html_whiteboard_and_queued_confirmations(self):
        peer = self.peers[0]
        self.runtime.accept_frame('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')
        await self.runtime.observations.task
        ok, ctx = await self.runtime.handle_mcp_tool(peer, 'get_lesson_context', {})
        self.assertTrue(ok)
        self.assertEqual(ctx['speaker'], 'student')
        self.assertIsNotNone(ctx['photo'])

        self.observer.turn.return_value = '定向確認：第二句寫的是 monter 漏了 s。'
        ok, inspected = await self.runtime.handle_mcp_tool(peer, 'inspect_homework_photo', {
            'question': '請核對第二句 monster 拼字', 'fresh': False,
        })
        self.assertTrue(ok)
        self.assertTrue(inspected['committed'])
        self.assertIn('monter', inspected['observation'])
        self.assertEqual(inspected['current_utterance'], '')
        self.assertIn('請核對第二句', self.observer.turn.call_args.args[0])
        photo_ref = inspected['inspected_photo']['ref']

        # Queue homework plan AND HTML whiteboard in the same turn without overwriting.
        ok1, p1 = await self.runtime.handle_mcp_tool(peer, 'update_homework_plan', {
            'tasks': [{'id': 'eng-1', 'title': '3-Word Challenge 學習單'}],
        })
        ok2, p2 = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {
            'lines': ['文字備案'],
            'html': '<section><h2>修改重點</h2><p>monter → monster</p></section>',
            'photo_ref': photo_ref,
        })
        self.assertTrue(ok1 and p1['pending_confirmation'])
        self.assertTrue(ok2 and p2['pending_confirmation'])
        self.assertEqual(len(self.runtime.pending_tools), 2)

        first_event = [e for e in self.events if e['type'] == 'agy_classroom_proposal'][-1]
        self.assertEqual(first_event['tool'], 'update_homework_plan')
        await self.runtime.confirm_tool(first_event['id'], True)
        self.assertEqual(self.runtime.session.tasks[0]['id'], 'eng-1')

        # Second queued proposal automatically surfaces and succeeds even after plan_revision bumped.
        second_event = [e for e in self.events if e['type'] == 'agy_classroom_proposal'][-1]
        self.assertEqual(second_event['tool'], 'update_whiteboard')
        self.assertIn('修改重點', second_event['lines'])
        self.assertNotIn('文字備案', second_event['lines'])
        await self.runtime.confirm_tool(second_event['id'], True)
        receipts = await self.runtime.handle_hook(peer, 0)
        self.assertIn('作業清單已由使用者確認', receipts)
        self.assertIn('白板已由使用者確認', receipts)
        self.assertNotIn('已由使用者確認', await self.runtime.handle_hook(peer, 0))
        boards = [e for e in self.events if e['type'] == 'board']
        self.assertEqual(len(boards), 1)
        self.assertIn('<h2>修改重點</h2>', boards[0]['html'])

        # Closing whiteboard and switching interaction mode via MCP also work cleanly.
        ok3, _ = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {'lines': [], 'photo_ref': '', 'close': True})
        self.assertTrue(ok3)
        close_event = [e for e in self.events if e['type'] == 'agy_classroom_proposal'][-1]
        await self.runtime.confirm_tool(close_event['id'], True)
        self.assertTrue([e for e in self.events if e['type'] == 'board'][-1]['close'])

        ok4, _ = await self.runtime.handle_mcp_tool(peer, 'set_teaching_interaction', {'mode': 'listening', 'reason': '學生要朗讀'})
        self.assertTrue(ok4)
        self.assertEqual(self.runtime.session.interaction_mode, 'listening')

    async def test_agy_mcp_stdio_bridge_executes_authenticated_tool_calls(self):
        import sys
        token = 'test-mcp-secret'
        received = []

        async def handle(reader, writer):
            raw = await reader.readline()
            req = json.loads(raw)
            received.append(req)
            if req.get('token') == token and req.get('tool') == 'get_lesson_context':
                reply = {'ok': True, 'data': {'speaker': 'student', 'context_version': '0:0:0'}}
            else:
                reply = {'ok': False, 'data': {'reason': 'denied'}}
            writer.write(json.dumps(reply, ensure_ascii=False).encode('utf-8') + b'\n')
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        server = await asyncio.start_server(handle, '127.0.0.1', 0)
        _, port = server.sockets[0].getsockname()
        try:
            with tempfile.TemporaryDirectory() as folder:
                cfg = Path(folder) / 'mcp-channel.json'
                cfg.write_text(json.dumps({
                    'token': token, 'port': port,
                    'tools': [{'name': 'get_lesson_context', 'description': '取得課堂狀態', 'inputSchema': {'type': 'object', 'properties': {}}}],
                }, ensure_ascii=False), encoding='utf-8')
                proc = await asyncio.create_subprocess_exec(
                    sys.executable, '-I', '-u', str(Path(__file__).with_name('agy_mcp.py')), str(cfg),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                )
                async def rpc(msg):
                    proc.stdin.write((json.dumps(msg, ensure_ascii=False) + '\n').encode('utf-8'))
                    await proc.stdin.drain()
                    return json.loads((await asyncio.wait_for(proc.stdout.readline(), 5)).decode('utf-8'))

                init = await rpc({'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2024-11-05'}})
                self.assertEqual(init['result']['serverInfo']['name'], 'classroom')
                listed = await rpc({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'})
                self.assertEqual([t['name'] for t in listed['result']['tools']], ['get_lesson_context'])
                called = await rpc({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {'name': 'get_lesson_context', 'arguments': {}}})
                self.assertFalse(called['result']['isError'])
                self.assertIn('"speaker": "student"', called['result']['content'][0]['text'])
                omitted = await rpc({'jsonrpc': '2.0', 'id': 4, 'method': 'tools/call', 'params': {'name': 'get_lesson_context'}})
                self.assertFalse(omitted['result']['isError'])
                bad_args = await rpc({'jsonrpc': '2.0', 'id': 5, 'method': 'tools/call', 'params': {'name': 'get_lesson_context', 'arguments': 'not-an-object'}})
                self.assertTrue(bad_args['result']['isError'])
                proc.stdin.close()
                await asyncio.wait_for(proc.wait(), 5)
                self.assertEqual(len(received), 2)
        finally:
            server.close()
            await server.wait_closed()

    async def test_mcp_whiteboard_accepts_html_without_lines_and_reports_extra_fields(self):
        peer = self.peers[0]
        ok_bad, bad = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {'html': '<p>提示</p>', 'title': '不支援'})
        self.assertFalse(ok_bad)
        self.assertIn('title', bad['message'])
        ok_blank, _ = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {'html': '   \n\t  '})
        self.assertFalse(ok_blank)
        ok_good, good = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {
            'html': '<main><p>第 3 句注意冠詞</p><img src="https://upload.wikimedia.org/wikipedia/commons/a/a7/React-icon.svg" alt="示意圖" /></main>',
        })
        self.assertTrue(ok_good)
        self.assertTrue(good['pending_confirmation'])
        prop_id = self.runtime.pending_tools[0][0]
        await self.runtime.confirm_tool(prop_id, True)
        self.assertTrue(any(e.get('type') == 'board' and 'https://upload.wikimedia.org/' in e.get('html', '') for e in self.events))

    async def test_mcp_rejects_unknown_tool_and_tool_field_spoofing(self):
        peer = self.peers[0]
        self.runtime.accept_frame('data:image/jpeg;base64,/9j/c3ludGhldGlj')
        await self.runtime.observations.task
        photo = self.runtime.context()['photo']
        ok_spoof, spoof = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {
            'tool': 'get_photo_observation', 'ref': photo['ref'],
        })
        self.assertFalse(ok_spoof)
        self.assertNotIn('A19', json.dumps(spoof, ensure_ascii=False))
        ok_unknown, _ = await self.runtime.handle_mcp_tool(peer, 'shell_exec', {'cmd': 'whoami'})
        self.assertFalse(ok_unknown)

    async def test_camera_off_clears_photo_read_ref_so_text_whiteboard_succeeds(self):
        peer = self.peers[0]
        self.runtime.accept_frame('data:image/jpeg;base64,/9j/c3ludGhldGlj')
        await self.runtime.observations.task
        photo = self.runtime.context()['photo']
        ok_read, _ = await self.runtime.handle_mcp_tool(peer, 'get_photo_observation', {'ref': photo['ref']})
        self.assertTrue(ok_read)
        self.assertEqual(self.runtime.photo_read_ref, photo['ref'])
        self.runtime.set_camera(False)
        self.assertIsNone(self.runtime.photo_read_ref)
        ok_board, res = await self.runtime.handle_mcp_tool(peer, 'update_whiteboard', {
            'lines': ['2 + 3 = 5'], 'photo_ref': '',
        })
        self.assertTrue(ok_board)
        self.assertTrue(res['pending_confirmation'])

    async def test_mcp_interaction_resume_and_connection_close_do_not_deadlock(self):
        from .agy_live import AgyLiveConnection
        entered = asyncio.Event()
        release = asyncio.Event()

        async def on_tool(conn, name, args, call_id):
            if name == 'slow_tool':
                entered.set()
                await release.wait()
                return True, {'done': True}
            return await self.runtime.handle_mcp_tool(conn, name, args, call_id)

        conn = AgyLiveConnection(1, 'rules', lambda *a: '', on_mcp_tool=on_tool, mcp_tools=[])
        conn.mcp_server = await asyncio.start_server(conn.handle_mcp, '127.0.0.1', 0)
        _, port = conn.mcp_server.sockets[0].getsockname()
        self.runtime.connection = conn
        self.runtime.connected = True

        async def send_mcp(tool_name, arguments):
            reader, writer = await asyncio.open_connection('127.0.0.1', port)
            try:
                payload = {'token': conn.mcp_token, 'tool': tool_name, 'arguments': arguments, 'call_id': 'c1'}
                writer.write(json.dumps(payload, ensure_ascii=False).encode('utf-8') + b'\n')
                await writer.drain()
                raw = await asyncio.wait_for(reader.readline(), 3)
                return json.loads(raw.decode('utf-8'))
            finally:
                writer.close()
                await writer.wait_closed()

        try:
            r1 = await send_mcp('set_teaching_interaction', {'mode': 'listening', 'reason': '學生要朗讀'})
            self.assertTrue(r1['ok'])
            self.assertEqual(self.runtime.session.interaction_mode, 'listening')
            # Switching back to normal over the live MCP socket must not deadlock mcp_server.wait_closed().
            r2 = await send_mcp('set_teaching_interaction', {'mode': 'normal', 'reason': '學生唸完了'})
            self.assertTrue(r2['ok'])
            self.assertEqual(self.runtime.session.interaction_mode, 'normal')
            self.assertFalse(conn.closed)

            # Closing the connection while an MCP handler is blocked must cancel it cleanly without hanging.
            slow_task = asyncio.create_task(send_mcp('slow_tool', {}))
            await asyncio.wait_for(entered.wait(), 2)
            await asyncio.wait_for(conn.close(), 2)
            await asyncio.gather(slow_task, return_exceptions=True)
            self.assertTrue(conn.closed)
        finally:
            release.set()
            await conn.close()

    async def test_hook_script_emits_system_message_and_deduplicates_unchanged_notices(self):
        import sys
        peer = self.peers[0]
        first = await self.runtime.handle_hook(peer, 0)
        self.assertIn('目前課堂照片索引', first)
        # Subsequent invocation with identical state returns empty string to avoid bloating history.
        self.assertEqual(await self.runtime.handle_hook(peer, 1), '')
        self.assertEqual(await self.runtime.handle_hook(peer, 0), '')
        self.runtime.accept_frame('data:image/jpeg;base64,/9j/c3ludGhldGlj')
        await self.runtime.observations.task
        updated = await self.runtime.handle_hook(peer, 1)
        self.assertIn('obs://', updated)

        # Verify agy_hook.py translates notice to modern systemMessage (not deprecated ephemeralMessage).
        token = 'hook-test-token'

        async def serve_hook(reader, writer):
            req = json.loads(await reader.readline())
            reply = '測試課堂背景' if req.get('token') == token else ''
            writer.write(json.dumps(reply, ensure_ascii=False).encode('utf-8') + b'\n')
            await writer.drain()
            writer.close()
            await writer.wait_closed()

        srv = await asyncio.start_server(serve_hook, '127.0.0.1', 0)
        _, port = srv.sockets[0].getsockname()
        try:
            with tempfile.TemporaryDirectory() as folder:
                cfg = Path(folder) / 'hook-channel.json'
                cfg.write_text(json.dumps({'token': token, 'port': port}), encoding='utf-8')
                proc = await asyncio.create_subprocess_exec(
                    sys.executable, '-I', str(Path(__file__).with_name('agy_hook.py')), str(cfg),
                    stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                )
                stdout, _ = await asyncio.wait_for(
                    proc.communicate(json.dumps({
                        'conversationId': peer.conversation, 'invocationNum': 0,
                    }).encode('utf-8')),
                    timeout=5,
                )
                output = json.loads(stdout.decode('utf-8'))
                self.assertEqual(output, {'injectSteps': [{'systemMessage': {'systemMessage': '測試課堂背景'}}]})
        finally:
            srv.close()
            await srv.wait_closed()

    async def test_agy_close_reports_verified_quota_when_available(self):
        peer = self.peers[0]
        peer.fetch_usage = AsyncMock(return_value={
            'Gemini Models': [{'id': 'gemini-5h', 'window': '5h', 'remaining_percent': 94.5}],
        })
        result = await self.runtime.close()
        self.assertTrue(result['quota_usage_verified'])
        self.assertEqual(result['quota']['Gemini Models'][0]['remaining_percent'], 94.5)
