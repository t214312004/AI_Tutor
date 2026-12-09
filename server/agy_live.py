"""One isolated Windows terminal, hook channel and PCM connection per Live generation."""

import asyncio
import hmac
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import threading

from .agy_profile import AgyPrivateProfile, agy_executable, agy_onboarding, fetch_agy_usage
from .agy_voice import AgyAudioBridge
from .diagnostics import report_failure
from .providers import ProviderError


_VT = re.compile(r'\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)')
_CONVERSATION = re.compile(r'[0-9a-f-]{36}\Z', re.IGNORECASE)


class AgyLiveConnection:
    def __init__(self, generation, instructions, on_hook, on_mcp_tool, mcp_tools):
        self.generation = generation
        self.instructions = instructions
        self.on_hook = on_hook
        self.on_mcp_tool = on_mcp_tool
        self.mcp_tools = list(mcp_tools)
        self.profile = self.bridge = self.server = self.mcp_server = self.terminal = self.reader = None
        self.output = ''
        self.conversation = None
        self.token = secrets.token_urlsafe(32)
        self.mcp_token = secrets.token_urlsafe(32)
        self.closed = False
        self.cleaned = False
        self.started_voice = False
        self.early_events = []
        self._close_lock = asyncio.Lock()
        self._mcp_tasks = set()
        self._mcp_writers = set()

    async def start(self):
        onboarding = await asyncio.to_thread(agy_onboarding)
        try:
            from winpty import PtyProcess
        except ImportError as error:
            raise ProviderError('請先執行專案安裝以啟用 agy Live。') from error
        prepare = asyncio.create_task(asyncio.to_thread(AgyPrivateProfile))
        try:
            self.profile = profile = await asyncio.shield(prepare)
        except asyncio.CancelledError:
            self.profile = await prepare
            raise
        self.bridge = await AgyAudioBridge.open(self.generation)
        self.server = await asyncio.start_server(self.handle_hook, '127.0.0.1', 0, limit=2048)
        _, port = self.server.sockets[0].getsockname()
        self.mcp_server = await asyncio.start_server(self.handle_mcp, '127.0.0.1', 0, limit=1_048_576)
        _, mcp_port = self.mcp_server.sockets[0].getsockname()
        settings_path = await asyncio.to_thread(self._write_files, onboarding, port, mcp_port)
        launch = asyncio.create_task(asyncio.to_thread(PtyProcess.spawn, [
            str(agy_executable()), '--sandbox', '--settings', str(settings_path), '--log-file', os.devnull,
        ], cwd=str(profile.workspace), env={**profile.env, 'ANTIGRAVITY_MIC': self.bridge.address}, dimensions=(38, 150)))
        try:
            self.terminal = await asyncio.shield(launch)
        except asyncio.CancelledError:
            self.terminal = await launch
            raise
        self.reader = threading.Thread(target=self.read_terminal, daemon=True)
        self.reader.start()
        async with asyncio.timeout(25):
            while self.terminal.isalive() and '? for shortcuts' not in self.output:
                if 'Terms of Service & Data Use' in self.output:
                    raise ProviderError('agy 仍需完成首次設定，請在專用設定視窗完成選擇。')
                await asyncio.sleep(.1)
            if not self.terminal.isalive():
                raise ProviderError('agy 未能啟動。請檢查 CLI 安裝及訂閱登入。')
            # The shortcut footer can be rendered before the input composer accepts a command.
            await asyncio.sleep(2)
            await self.write('/voice live')
            media_ready = voice_selected = False
            while True:
                if media_ready and 'Started voice chat' in self.output:
                    self.started_voice = True
                    return
                if not voice_selected and re.search(r'Choose Antigravity[’\']s Voice', self.output, re.IGNORECASE):
                    voice_selected = True
                    await self.write('')
                if not self.terminal.isalive():
                    raise ProviderError('agy 語音啟動前已關閉。')
                try:
                    event = await asyncio.wait_for(self.bridge.receive(), .2)
                except TimeoutError:
                    continue
                if event.kind == 'ready':
                    media_ready = True
                elif event.kind in ('audio', 'clear'):
                    if len(self.early_events) < 32:
                        self.early_events.append(event)
                elif event.kind in ('closed', 'disconnected'):
                    raise ProviderError('agy 語音音訊連線中斷。')

    def _write_files(self, onboarding, port, mcp_port):
        profile = self.profile
        config = profile.root / 'hook-channel.json'
        config.write_text(json.dumps({'token': self.token, 'port': port}), encoding='utf-8')
        command = subprocess.list2cmdline([sys.executable, '-I', str(Path(__file__).with_name('agy_hook.py')), str(config)])
        hooks = profile.workspace / '.agents'
        hooks.mkdir()
        (hooks / 'hooks.json').write_text(json.dumps({'classroom': {
            'PreInvocation': [{'command': command, 'timeout': 4}],
        }}), encoding='utf-8')
        (profile.workspace / 'AGENTS.md').write_text(self.instructions, encoding='utf-8')
        cache = profile.app_data / 'cache'
        cache.mkdir(parents=True)
        (cache / 'onboarding.json').write_text(json.dumps(onboarding), encoding='utf-8')
        mcp_channel = profile.root / 'mcp-channel.json'
        mcp_channel.write_text(json.dumps({
            'token': self.mcp_token, 'port': mcp_port, 'tools': self.mcp_tools,
        }, ensure_ascii=False), encoding='utf-8')
        mcp_dir = profile.gemini / 'config'
        mcp_dir.mkdir(parents=True, exist_ok=True)
        (mcp_dir / 'mcp_config.json').write_text(json.dumps({
            'mcpServers': {
                'classroom': {
                    'command': sys.executable,
                    'args': ['-I', '-u', str(Path(__file__).with_name('agy_mcp.py')), str(mcp_channel)],
                    'tools': {tool['name']: {'eager': True} for tool in self.mcp_tools},
                }
            }
        }, ensure_ascii=False), encoding='utf-8')
        permissions = {
            'allow': [f'mcp(classroom/{tool["name"]})' for tool in self.mcp_tools] + ['read_url(*)'],
            'deny': ['command(*)', 'read_file(*)', 'write_file(*)', 'execute_url(*)'],
        }
        settings = {
            'agentMode': '', 'modelProvider': '', 'colorScheme': 'terminal', 'altScreenMode': 'never',
            'toolPermission': 'request-review', 'trustedWorkspaces': [str(profile.workspace)],
            'showTips': False, 'showFeedbackSurvey': False,
            'permissions': permissions,
        }
        settings_path = profile.root / 'settings.json'
        settings_path.write_text(json.dumps(settings), encoding='utf-8')
        return settings_path

    def read_terminal(self):
        try:
            while self.terminal.isalive() and not self.closed:
                chunk = self.terminal.read(65536)
                if not chunk:
                    break
                if not self.started_voice:
                    self.output = (self.output + _VT.sub('', chunk))[-16_000:]
        except (OSError, EOFError):
            pass

    async def fetch_usage(self):
        env = self.profile.env if self.profile else None
        return await fetch_agy_usage(env=env)

    async def write(self, text):
        await asyncio.to_thread(self.terminal.write, text + '\r')

    async def handle_hook(self, reader, writer):
        try:
            async with asyncio.timeout(2):
                payload = json.loads(await reader.readline())
                token, conversation, invocation = (payload.get(k) for k in ('token', 'conversation', 'invocation'))
                if (not self.closed and isinstance(token, str) and hmac.compare_digest(self.token, token)
                        and isinstance(conversation, str) and _CONVERSATION.fullmatch(conversation)
                        and type(invocation) is int and 0 <= invocation < 100_000
                        and self.conversation in (None, conversation)):
                    self.conversation = conversation
                    notice = await self.on_hook(self, invocation)
                    writer.write(json.dumps(notice, ensure_ascii=False).encode() + b'\n')
                    await writer.drain()
        except (OSError, ValueError, AttributeError, TimeoutError):
            pass
        finally:
            writer.close()
            try:
                await asyncio.wait_for(writer.wait_closed(), 1)
            except (OSError, TimeoutError):
                pass

    async def handle_mcp(self, reader, writer):
        task = asyncio.current_task()
        if task is not None:
            self._mcp_tasks.add(task)
        self._mcp_writers.add(writer)
        try:
            async with asyncio.timeout(145):
                raw = await reader.readline()
                payload = json.loads(raw)
                token = payload.get('token')
                tool_name = payload.get('tool')
                arguments = payload.get('arguments')
                call_id = payload.get('call_id', '')
                if (not self.closed and self.on_mcp_tool is not None
                        and isinstance(token, str) and hmac.compare_digest(self.mcp_token, token)
                        and isinstance(tool_name, str) and isinstance(arguments, dict)):
                    try:
                        ok, data = await self.on_mcp_tool(self, tool_name, arguments, str(call_id))
                        response = {'ok': bool(ok), 'data': data}
                    except asyncio.CancelledError:
                        raise
                    except Exception as error:
                        report_failure('agy_mcp_tool', error)
                        response = {'ok': False, 'data': {'committed': False, 'reason': '這次課堂工具執行未完成，請稍後重試。'}}
                else:
                    response = {'ok': False, 'data': {'committed': False, 'reason': '未授權的課堂工具呼叫。'}}
                writer.write(json.dumps(response, ensure_ascii=False).encode('utf-8') + b'\n')
                await writer.drain()
        except (OSError, ValueError, AttributeError, TimeoutError):
            pass
        finally:
            if task is not None:
                self._mcp_tasks.discard(task)
            self._mcp_writers.discard(writer)
            writer.close()
            try:
                await asyncio.wait_for(writer.wait_closed(), 1)
            except (OSError, TimeoutError):
                pass

    async def close(self):
        async with self._close_lock:
            if self.cleaned:
                return
            self.closed = True
            try:
                if self.bridge:
                    await self.bridge.close()
                if self.mcp_server:
                    self.mcp_server.close()
                    current = asyncio.current_task()
                    active_tasks = [t for t in list(self._mcp_tasks) if t is not current and not t.done()]
                    for active_task in active_tasks:
                        active_task.cancel()
                    for active_writer in list(self._mcp_writers):
                        try:
                            active_writer.close()
                        except OSError:
                            pass
                    if active_tasks:
                        await asyncio.gather(*active_tasks, return_exceptions=True)
                    try:
                        await asyncio.wait_for(self.mcp_server.wait_closed(), 2)
                    except TimeoutError:
                        pass
                if self.server:
                    self.server.close()
                    try:
                        await asyncio.wait_for(self.server.wait_closed(), 2)
                    except TimeoutError:
                        pass
                terminal = self.terminal
                if terminal and terminal.isalive():
                    try:
                        await asyncio.to_thread(subprocess.run, [
                            str(Path(os.environ['SystemRoot']) / 'System32' / 'taskkill.exe'),
                            '/PID', str(terminal.pid), '/T', '/F',
                        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                            creationflags=subprocess.CREATE_NO_WINDOW, timeout=8)
                    except (OSError, subprocess.TimeoutExpired):
                        pass
                    try:
                        await asyncio.to_thread(terminal.close)
                    except Exception:
                        pass
                    deadline = asyncio.get_running_loop().time() + 2
                    while terminal.isalive() and asyncio.get_running_loop().time() < deadline:
                        await asyncio.sleep(.05)
                    if terminal.isalive():
                        raise ProviderError('agy 舊程序仍在關閉中，請結束本次陪讀。')
                elif terminal:
                    try:
                        await asyncio.to_thread(terminal.close)
                    except Exception:
                        pass
            finally:
                if self.reader:
                    await asyncio.to_thread(self.reader.join, 2)
            if self.profile:
                await asyncio.to_thread(self.profile.close)
            self.cleaned = True
