import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from .providers import ProviderError, codex_command


class CodexCommandTests(unittest.TestCase):
    def test_explicit_executable_is_passed_as_a_single_argument(self):
        executable = 'C:/Program Files/Codex/codex.exe'
        with patch.dict('os.environ', {'TUTOR_CODEX_EXECUTABLE': executable}), \
             patch('server.providers.shutil.which', return_value=executable):
            self.assertEqual(codex_command(), [str(Path(executable).resolve())])

    def test_rejects_invalid_explicit_executable(self):
        for resolved in (None, 'C:/Program Files/Codex/codex.cmd'):
            with self.subTest(resolved=resolved), \
                 patch.dict('os.environ', {'TUTOR_CODEX_EXECUTABLE': 'custom-codex'}), \
                 patch('server.providers.shutil.which', return_value=resolved):
                with self.assertRaises(ProviderError):
                    codex_command()

    def test_does_not_run_shell_wrappers(self):
        with tempfile.TemporaryDirectory() as directory:
            wrapper = str(Path(directory) / 'codex.cmd')
            with patch.dict('os.environ', {'TUTOR_CODEX_EXECUTABLE': '', 'APPDATA': directory, 'npm_config_prefix': ''}), \
                 patch('server.providers.shutil.which', side_effect=lambda name: wrapper if name in ('codex', 'codex.cmd') else None):
                with self.assertRaises(ProviderError):
                    codex_command()

    def test_resolves_global_npm_codex_script_without_shell_wrapper(self):
        with tempfile.TemporaryDirectory() as directory:
            npm_root = Path(directory) / 'npm'
            script = npm_root / 'node_modules' / '@openai' / 'codex' / 'bin' / 'codex.js'
            script.parent.mkdir(parents=True)
            script.write_text('// global codex entrypoint\n', encoding='utf-8')
            wrapper = str(npm_root / 'codex.cmd')
            node = str(Path(directory) / 'node.exe')

            def which(name):
                if name == 'node':
                    return node
                if name in ('codex', 'codex.cmd'):
                    return wrapper
                if name == 'codex.exe':
                    return str(Path(directory) / 'other' / 'codex.exe')
                return None

            with patch.dict('os.environ', {'TUTOR_CODEX_EXECUTABLE': '', 'APPDATA': directory, 'npm_config_prefix': ''}), \
                 patch('server.providers.shutil.which', side_effect=which):
                self.assertEqual(codex_command(), [node, str(script.resolve())])

    def test_resolves_global_native_codex_executable(self):
        with tempfile.TemporaryDirectory() as directory:
            native = Path(directory) / ('codex.exe' if os.name == 'nt' else 'codex')
            native.write_text('binary', encoding='utf-8')
            expected_name = 'codex.exe' if os.name == 'nt' else 'codex'
            with patch.dict('os.environ', {'TUTOR_CODEX_EXECUTABLE': ''}), \
                 patch('server.providers.shutil.which', side_effect=lambda name: str(native) if name == expected_name else None):
                self.assertEqual(codex_command(), [str(native.resolve())])
