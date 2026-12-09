import asyncio
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from .agy_profile import AgyPrivateProfile, agy_executable, agy_onboarding, fetch_agy_usage
from .paths import PROJECT
from .providers import ProviderError


@unittest.skipUnless(os.name == 'nt', 'agy profiles are currently Windows-only')
class AgyProfileTests(unittest.TestCase):
    def test_child_cannot_inherit_api_login_or_other_cli_state(self):
        inherited = dict.fromkeys((
            'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
            'AGY_ADC_AUTH', 'OPENAI_API_KEY', 'ANTIGRAVITY_MIC', 'CODEX_HOME',
        ), 'synthetic')
        with patch.dict(os.environ, inherited):
            profile = AgyPrivateProfile()
        self.addCleanup(profile.close)

        self.assertFalse(profile.root.is_relative_to(PROJECT))
        self.assertFalse(inherited.keys() & profile.env.keys())
        self.assertEqual(profile.app_data.parent, profile.gemini)
        self.assertFalse(profile.gemini.exists())
        self.assertEqual(list(profile.workspace.iterdir()), [])
        for key in ('USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'):
            self.assertTrue(Path(profile.env[key]).is_relative_to(profile.root))
        profile.close()
        self.assertFalse(profile.root.exists())

    def test_temp_inside_repository_is_rejected(self):
        with patch('server.agy_profile.agy_setup_root', return_value=PROJECT / 'synthetic-setup'):
            with self.assertRaises(ProviderError):
                AgyPrivateProfile()

    def test_only_setup_completion_flags_are_reused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / 'profile' / '.gemini' / 'antigravity-cli' / 'cache' / 'onboarding.json'
            state.parent.mkdir(parents=True)
            # Path.resolve() may also expand a Windows short name without following a link.
            alias = root / '..' / root.name
            with patch('server.agy_profile.agy_setup_root', return_value=alias):
                with self.assertRaises(ProviderError):
                    agy_onboarding()
                state.write_text(json.dumps({'consumerOnboardingComplete': True, 'other': 'synthetic'}))
                self.assertEqual(agy_onboarding(), {'consumerOnboardingComplete': True})

    def test_agy_executable_supports_override_and_rejects_shell_wrappers(self):
        with tempfile.TemporaryDirectory() as directory:
            exe = Path(directory) / 'agy.exe'
            exe.write_text('binary', encoding='utf-8')
            with patch.dict(os.environ, {'TUTOR_AGY_EXECUTABLE': str(exe)}):
                self.assertEqual(agy_executable(), exe.resolve())
            with patch.dict(os.environ, {'TUTOR_AGY_EXECUTABLE': '', 'LOCALAPPDATA': directory}), \
                 patch('server.agy_profile.shutil.which', return_value=str(Path(directory) / 'agy.cmd')):
                with self.assertRaises(ProviderError):
                    agy_executable()

    def test_fetch_agy_usage_parses_verified_buckets(self):
        sample = json.dumps({
            'status': 'SUCCESS',
            'command': {
                'name': 'usage',
                'data': {
                    'groups': [{
                        'name': 'Gemini Models',
                        'buckets': [
                            {'id': 'gemini-5h', 'window': '5h', 'remaining_fraction': 0.912, 'reset_time': '2026-12-09T06:00:00Z'},
                        ],
                    }],
                },
            },
        }).encode('utf-8')
        fake_proc = type('Proc', (), {
            'returncode': 0,
            'communicate': AsyncMock(return_value=(sample, b'')),
            'kill': lambda self: None,
            'wait': AsyncMock(return_value=0),
        })()
        with patch('server.agy_profile.agy_executable', return_value=Path('agy.exe')), \
             patch('server.agy_profile.asyncio.create_subprocess_exec', AsyncMock(return_value=fake_proc)):
            usage = asyncio.run(fetch_agy_usage())
        self.assertEqual(usage, {
            'Gemini Models': [{'id': 'gemini-5h', 'window': '5h', 'remaining_percent': 91.2, 'reset_time': '2026-12-09T06:00:00Z'}],
        })
